// R3-T16: a deck is planned, reviewed and only then rendered. The plan keeps
// its source scope and per-page evidence, its revisions are optimistic, and a
// source that was reparsed invalidates the review instead of being silently
// re-cited. Legacy two-page decks are covered by slides.test.mjs.
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { mkdir, writeFile } from 'node:fs/promises'
import { DatabaseSync } from 'node:sqlite'
import path from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import test from 'node:test'
import { startCore } from './fixtures.mjs'

const cells = [
  { sheet: '测量', coordinate: 'B1', raw: '42 mM', unit: 'mM', missing: false },
  { sheet: '测量', coordinate: 'B2', raw: '', unit: null, missing: true },
]

/// The staged table's parse. A spreadsheet has no real page numbers, so every
/// quote the plan fixtures cite lives on its one page; page-number validation
/// is exercised by the text-source plans below.
const materialPages = () => ({
  page: null,
  text: '浓度比较\n42 mM\n原文引用 2。\n原文引用 3。\n原文引用 4。\n原文引用 5。',
})

async function importedSheet(request, dataDir) {
  const book = await request('POST', '/api/notebooks', { name: '内容计划' })
  const stage = path.join(dataDir, 'import-staging')
  const key = `${randomUUID()}.xlsx`
  await mkdir(stage, { recursive: true })
  await writeFile(path.join(stage, key), 'staged spreadsheet bytes')
  const [job] = await request('POST', '/api/source-imports', {
    notebook_ids: [book.id],
    items: [{ kind: 'file', name: '测量.xlsx', asset: key, title: '浓度比较' }],
    embed: false,
  })
  let done = await request('POST', `/api/source-imports/${job.id}/file`, {
    pages: [materialPages()],
    cells,
  })
  for (let attempt = 0; attempt < 100 && ['queued', 'running'].includes(done.status); attempt++) {
    await delay(20)
    done = await request('GET', `/api/jobs/${done.id}`)
  }
  assert.equal(done.status, 'completed', done.error)
  return { book, sourceId: done.source_id }
}

/// Republish the same staged original with another cell set — the desktop
/// re-import path, which replaces cells through the production entry.
async function publishCells(request, dataDir, book, cells) {
  const stage = path.join(dataDir, 'import-staging')
  const key = `${randomUUID()}.xlsx`
  await mkdir(stage, { recursive: true })
  await writeFile(path.join(stage, key), 'staged spreadsheet bytes')
  const [job] = await request('POST', '/api/source-imports', {
    notebook_ids: [book.id],
    items: [{ kind: 'file', name: '测量.xlsx', asset: key, title: '浓度比较' }],
    embed: false,
  })
  let done = await request('POST', `/api/source-imports/${job.id}/file`, {
    pages: [materialPages()],
    cells,
  })
  for (let attempt = 0; attempt < 100 && ['queued', 'running'].includes(done.status); attempt++) {
    await delay(20)
    done = await request('GET', `/api/jobs/${done.id}`)
  }
  assert.equal(done.status, 'completed', done.error)
  return done
}

/// A plan of `count` pages, all unique. Page 1 rests on a measured cell, the
/// rest on quoted facts. `marker` makes one revision distinguishable from the
/// next in a pinned export.
function planBody(count, sourceId, marker = 'R1') {
  const pages = []
  for (let index = 1; index <= count; index++) {
    if (index === 1) {
      pages.push({
        title: `${marker} 指标页`,
        layout: 'metric',
        bullets: [`${marker} 第一页要点`],
        numbers: [{ label: '浓度', value: '42', unit: 'mM', source_cell: '测量!B1' }],
      })
    } else {
      pages.push({
        title: `${marker} 第 ${index} 页`,
        layout: 'note',
        bullets: [`${marker} 要点·第 ${index} 页`],
        facts: [{ text: `${marker} 事实 ${index}`, source_id: sourceId, quote: `原文引用 ${index}` }],
      })
    }
  }
  return { goal: `${marker} 解释实验`, purpose: 'slides', source_ids: [sourceId], pages }
}

test('R3-T16: repeated review and generate are idempotent, and a missing cell blocks export until repaired', { timeout: 30_000 }, async () => {
  const app = await startCore()
  try {
    const request = app.core.request.bind(app.core)
    const { book, sourceId } = await importedSheet(request, app.dataDir)
    const body = planBody(5, sourceId)
    body.pages[0].numbers[0].source_cell = '测量!Z9' // not in the staged sheet yet
    const deck = await request('POST', `/api/notebooks/${book.id}/slide-plans`, body)
    const reviewed = await request('POST', `/api/slides/${deck.id}/plan/review`, { base_revision: 1 })
    const reviewedAgain = await request('POST', `/api/slides/${deck.id}/plan/review`, { base_revision: 1 })
    assert.equal(reviewedAgain.plan_review_state, 'reviewed')
    assert.equal(reviewedAgain.plan.plan_revision, reviewed.plan.plan_revision)

    const first = await request('POST', `/api/slides/${deck.id}/generate`, {})
    const second = await request('POST', `/api/slides/${deck.id}/generate`, {})
    assert.equal(second.pages.length, 5)
    assert.deepEqual(
      second.pages.map(page => page.id),
      first.pages.map(page => page.id),
      'a repeated generate must not churn page identities',
    )
    const flagged = second.pages.find(page => page.position === 1)
    assert.equal(flagged.review_state, 'needs_review')
    await assert.rejects(request('GET', `/api/slides/${deck.id}/pptx`), /重新核对/)

    // The same rule has to hold for a pinned revision: history carries the
    // review conclusion and the evidence flags of the moment it was generated.
    const pinnedBefore = await request('GET', `/api/slides/${deck.id}/pptx?revision=1`).then(() => null, error => error)
    assert.ok([400, 409, 422].includes(pinnedBefore?.status), `unverified history must be refused, got ${pinnedBefore?.status}`)
    const history = (await request('GET', `/api/slides/${deck.id}`)).outline.revisions.find(item => item.revision === 1)
    const historyFirst = history.pages.find(page => page.position === 1)
    assert.equal(historyFirst.review_state, 'needs_review', 'the revision records the review conclusion of each page')
    assert.equal(historyFirst.evidence[0].missing, true, 'the revision records that the cell was absent')

    // Repair the original with the missing cell filled, then adopt the current
    // value on the affected page. The export opens again.
    await publishCells(request, app.dataDir, book, [...cells, { sheet: '测量', coordinate: 'Z9', raw: '7 mM', unit: 'mM', missing: false }])

    // Filling the cell later must not grant the old revision retroactive
    // eligibility; only a newly generated, reviewed revision may export.
    const pinnedAfterRepair = await request('GET', `/api/slides/${deck.id}/pptx?revision=1`).then(() => null, error => error)
    assert.ok([400, 409, 422].includes(pinnedAfterRepair?.status), `a repaired source must not legitimise old history, got ${pinnedAfterRepair?.status}`)

    const adopted = await request('PATCH', `/api/slides/${deck.id}/pages/${flagged.id}`, { adopt_source_value: true })
    assert.equal(adopted.pages.find(page => page.id === flagged.id).review_state, 'ready')
    assert.ok((await request('GET', `/api/slides/${deck.id}/pptx`)).base64.length > 0)

    // A newly approved revision generated from the repaired source exports with
    // the repaired value, while the old revision stays refused.
    const repaired = await request('GET', `/api/slides/${deck.id}`)
    const repairedPages = repaired.plan.pages.map((page, index) => index === 0
      ? { ...page, numbers: [{ ...page.numbers[0], value: '7', unit: 'mM', source_cell: '测量!Z9' }] }
      : page)
    await request('PATCH', `/api/slides/${deck.id}/plan`, {
      base_revision: repaired.plan.plan_revision,
      goal: repaired.plan.goal,
      purpose: repaired.plan.purpose,
      source_ids: repaired.plan.source_ids,
      pages: repairedPages,
    })
    await request('POST', `/api/slides/${deck.id}/plan/review`, { base_revision: repaired.plan.plan_revision + 1 })
    await request('POST', `/api/slides/${deck.id}/generate`, {})
    const fixedExport = Buffer.from((await request('GET', `/api/slides/${deck.id}/pptx?revision=2`)).base64, 'base64')
    assert.match(fixedExport.toString('utf8'), /7/)
    const stillRefused = await request('GET', `/api/slides/${deck.id}/pptx?revision=1`).then(() => null, error => error)
    assert.ok([400, 409, 422].includes(stillRefused?.status), 'a repaired source must not reopen old history')
  } finally { await app.cleanup() }
})

const hashes = deck => new Map(deck.pages.map(page => [page.id, page.content_hash]))

test('R3-T16: 5–8 pages are reviewed before any page or PPTX exists, 4/9 and unsourced facts are rejected', { timeout: 30_000 }, async () => {
  const app = await startCore()
  try {
    const request = app.core.request.bind(app.core)
    const { book, sourceId } = await importedSheet(request, app.dataDir)

    // Page-count boundaries: 4 and 9 are refused with a reason, not padded.
    for (const count of [4, 9]) {
      const error = await request('POST', `/api/notebooks/${book.id}/slide-plans`, planBody(count, sourceId))
        .then(() => null, caught => caught)
      assert.ok(error, `${count} pages must be rejected`)
      assert.match(String(error.message ?? error), /5–8/)
    }
    assert.match(String((await request('POST', `/api/notebooks/${book.id}/slide-plans`, planBody(4, sourceId)).then(() => '', e => e.message))), /不要用重复内容凑页/)

    // An unsourced page is refused unless it is explicitly creative.
    const unsourced = planBody(5, sourceId)
    unsourced.pages[2] = { title: '没有证据', layout: 'note', bullets: ['凭空写的'] }
    await assert.rejects(request('POST', `/api/notebooks/${book.id}/slide-plans`, unsourced), /creative/)
    unsourced.pages[2].creative = true
    const creative = await request('POST', `/api/notebooks/${book.id}/slide-plans`, unsourced)
    assert.equal(creative.plan.pages[2].creative, true)

    // Duplicate pages are padding, and facts outside the selected scope are refused.
    const duplicated = planBody(5, sourceId)
    duplicated.pages[3] = duplicated.pages[2]
    await assert.rejects(request('POST', `/api/notebooks/${book.id}/slide-plans`, duplicated), /不要复制内容凑页/)
    const foreign = planBody(5, sourceId)
    foreign.pages[1].facts[0].source_id = 'another-source'
    await assert.rejects(request('POST', `/api/notebooks/${book.id}/slide-plans`, foreign), /计划来源之外/)

    // Phase zero: the plan exists as a draft, with nothing rendered yet.
    const deck = await request('POST', `/api/notebooks/${book.id}/slide-plans`, { title: '五页简报', ...planBody(5, sourceId) })
    assert.equal(deck.plan_review_state, 'draft')
    assert.equal(deck.plan.plan_revision, 1)
    assert.equal(deck.plan.pages.length, 5)
    assert.deepEqual(deck.pages, [])
    assert.equal(typeof deck.plan.sources[0].version_id, 'string')

    // No media and no pages before the review.
    await assert.rejects(request('POST', `/api/slides/${deck.id}/generate`, {}), /尚未审核通过/)
    await assert.rejects(request('GET', `/api/slides/${deck.id}/pptx`), /尚未审核通过/)

    const reviewed = await request('POST', `/api/slides/${deck.id}/plan/review`, { base_revision: 1 })
    assert.equal(reviewed.plan_review_state, 'reviewed')
    const generated = await request('POST', `/api/slides/${deck.id}/generate`, {})
    assert.equal(generated.pages.length, 5)
    assert.ok(generated.pages.every(page => page.content_hash))
    const fact = generated.pages[1].objects.find(object => object.kind === 'fact')
    assert.match(fact.text, /原文引用/)
    const pptx = Buffer.from((await request('GET', `/api/slides/${deck.id}/pptx`)).base64, 'base64')
    assert.equal(pptx.subarray(0, 2).toString(), 'PK')
    assert.match(pptx.toString('utf8'), /fact:.*原文引用/)
  } finally { await app.cleanup() }
})

test('R3-T16: plan revisions are optimistic, a reparsed source stales the review, and history exports pinned', { timeout: 30_000 }, async () => {
  const app = await startCore()
  try {
    const request = app.core.request.bind(app.core)
    const { book, sourceId } = await importedSheet(request, app.dataDir)
    const deck = await request('POST', `/api/notebooks/${book.id}/slide-plans`, planBody(5, sourceId, 'R1'))
    await request('POST', `/api/slides/${deck.id}/plan/review`, { base_revision: 1 })
    const first = await request('POST', `/api/slides/${deck.id}/generate`, {})
    assert.equal(first.pages.length, 5)

    // Revision two replaces the plan, and the old revision stays exportable.
    const edited = await request('PATCH', `/api/slides/${deck.id}/plan`, { base_revision: 1, ...planBody(5, sourceId, 'R2') })
    assert.equal(edited.plan.plan_revision, 2)
    assert.equal(edited.plan_review_state, 'draft')
    await assert.rejects(request('POST', `/api/slides/${deck.id}/generate`, {}), /尚未审核通过/)
    await assert.rejects(request('GET', `/api/slides/${deck.id}/pptx`), /尚未审核通过/)
    await assert.rejects(request('PATCH', `/api/slides/${deck.id}/plan`, { base_revision: 1, ...planBody(5, sourceId, 'R3') }), /已被更新/)

    const pinned = Buffer.from((await request('GET', `/api/slides/${deck.id}/pptx?revision=1`)).base64, 'base64')
    const pinnedText = pinned.toString('utf8')
    assert.match(pinnedText, /R1 第 2 页/)
    assert.doesNotMatch(pinnedText, /R2 第 2 页/)

    await request('POST', `/api/slides/${deck.id}/plan/review`, { base_revision: 2 })
    const second = await request('POST', `/api/slides/${deck.id}/generate`, {})
    assert.equal(second.plan_review_state, 'reviewed')
    assert.match(Buffer.from((await request('GET', `/api/slides/${deck.id}/pptx`)).base64, 'base64').toString('utf8'), /R2 第 2 页/)

    // A reparsed source moves the parse version; the review is no longer valid.
    const db = new DatabaseSync(path.join(app.dataDir, 'notebook.sqlite3'))
    try {
      db.prepare('UPDATE sources SET version_id=? WHERE id=?').run('moved-version', sourceId)
    } finally { db.close() }
    const stale = await request('GET', `/api/slides/${deck.id}`)
    assert.equal(stale.plan_review_state, 'stale')
    await assert.rejects(request('GET', `/api/slides/${deck.id}/pptx`), /版本已变化/)
    await assert.rejects(request('POST', `/api/slides/${deck.id}/plan/review`, { base_revision: 2 }), /版本已变化/)
    assert.equal((await request('GET', `/api/slides/${deck.id}`)).plan_review_state, 'stale')
  } finally { await app.cleanup() }
})

test('R3-T16: reordering and editing one page keep every other page identity and hash', { timeout: 30_000 }, async () => {
  const app = await startCore()
  try {
    const request = app.core.request.bind(app.core)
    const { book, sourceId } = await importedSheet(request, app.dataDir)
    const deck = await request('POST', `/api/notebooks/${book.id}/slide-plans`, planBody(5, sourceId))
    await request('POST', `/api/slides/${deck.id}/plan/review`, { base_revision: 1 })
    const generated = await request('POST', `/api/slides/${deck.id}/generate`, {})
    const before = hashes(generated)

    // Reorder: positions move, identities and hashes do not.
    const reversed = [...generated.pages].reverse().map(page => page.id)
    const reordered = await request('PATCH', `/api/slides/${deck.id}/pages/order`, { order: reversed })
    assert.deepEqual(reordered.pages.map(page => page.id), reversed)
    assert.deepEqual(reordered.pages.map(page => page.position), [1, 2, 3, 4, 5])
    for (const page of reordered.pages) assert.equal(page.content_hash, before.get(page.id))
    // G57: the plan pages move with the generated pages. The plan view keeps
    // the new order, page N of the plan names the page at position N, and no
    // identity or hash moves.
    assert.deepEqual(reordered.plan.pages.map(page => page.page_id), reversed, 'plan pages follow the reordered pages by identity')
    assert.deepEqual(reordered.plan.pages.map(page => page.position), [1, 2, 3, 4, 5], 'plan pages renumber with the new order')
    const planTitles = generated.plan.pages.map(page => page.title)
    const reopened = await request('GET', `/api/slides/${deck.id}`)
    assert.deepEqual(reopened.plan.pages.map(page => page.title), [...planTitles].reverse(), 'the reopened plan keeps the reordered order')
    assert.deepEqual(reopened.plan.pages.map(page => page.page_id), reversed)
    for (const page of reopened.pages) assert.equal(page.content_hash, before.get(page.id))
    await assert.rejects(request('PATCH', `/api/slides/${deck.id}/pages/order`, { order: reversed.slice(1) }), /正好包含当前全部页面/)

    // One page edit moves only that page's hash.
    const target = reordered.pages[2]
    const edited = await request('PATCH', `/api/slides/${deck.id}/pages/${target.id}`, { title: '改过的标题', bullets: ['只动这一页'] })
    const after = hashes(edited)
    assert.notEqual(after.get(target.id), before.get(target.id))
    for (const page of edited.pages) {
      if (page.id !== target.id) assert.equal(after.get(page.id), before.get(page.id))
    }
    assert.equal((await request('GET', `/api/slides/${deck.id}/pptx`)).base64.length > 0, true)
  } finally { await app.cleanup() }
})

/// Six unique text pages, for the plan/rendered merge boundaries. `marker`
/// makes the plan revision visible in titles; every fact cites its own page.
async function importedSixPages(request, book) {
  const pages = Array.from({ length: 6 }, (_, index) => ({ page: index + 1, text: `第 ${index + 1} 页正文。` }))
  const source = await request('POST', '/api/sources', { notebook_id: book.id, kind: 'pdf', title: '六页材料', pages })
  return source.id
}

function sixPagePlan(sourceId, marker = 'R1') {
  return {
    goal: '六页合并',
    purpose: 'slides',
    source_ids: [sourceId],
    pages: Array.from({ length: 6 }, (_, index) => {
      const n = index + 1
      return {
        title: `${marker} 第 ${n} 页`,
        layout: 'note',
        bullets: [`${marker} 要点 ${n}`],
        facts: [{ text: `${marker} 事实 ${n}`, source_id: sourceId, page: n, quote: `第 ${n} 页正文。` }],
      }
    }),
  }
}

test('R3-T16: regeneration merges by page identity — edits survive, deletions stay deleted, untouched pages keep id and hash', { timeout: 60_000 }, async () => {
  const app = await startCore()
  try {
    const request = app.core.request.bind(app.core)
    const book = await request('POST', '/api/notebooks', { name: '合并计划' })
    const sourceId = await importedSixPages(request, book)
    const deck = await request('POST', `/api/notebooks/${book.id}/slide-plans`, sixPagePlan(sourceId))
    await request('POST', `/api/slides/${deck.id}/plan/review`, { base_revision: 1 })
    const first = await request('POST', `/api/slides/${deck.id}/generate`, {})
    assert.equal(first.pages.length, 6)
    const before = new Map(first.pages.map(page => [page.id, page.content_hash]))

    // Reorder first, then hand edit one page and delete another through the
    // rendered routes. The plan still lists six pages afterwards.
    const reversed = [...first.pages].reverse().map(page => page.id)
    await request('PATCH', `/api/slides/${deck.id}/pages/order`, { order: reversed })
    const editedTarget = first.pages.find(page => page.title === 'R1 第 3 页')
    const deletedTarget = first.pages.find(page => page.title === 'R1 第 5 页')
    await request('PATCH', `/api/slides/${deck.id}/pages/${editedTarget.id}`, { title: 'MY-EDIT-3', bullets: ['MY-LOCAL-BULLET'] })
    await request('DELETE', `/api/slides/${deck.id}/pages/${deletedTarget.id}`)
    const afterEdit = await request('GET', `/api/slides/${deck.id}`)
    assert.equal(afterEdit.pages.length, 5, '6→5')
    assert.equal(afterEdit.plan.pages.length, 6, 'the plan still lists six pages')

    // Edit only plan page 2, re-approve and regenerate. The merge must apply
    // the plan change to that page while keeping the local edit and deletion.
    const plan = afterEdit.plan
    const pages = plan.pages.map(page => page.title === 'R1 第 2 页' ? { ...page, title: 'UPDATED-2' } : page)
    await request('PATCH', `/api/slides/${deck.id}/plan`, {
      base_revision: plan.plan_revision, goal: plan.goal, purpose: plan.purpose, source_ids: plan.source_ids, pages,
    })
    await request('POST', `/api/slides/${deck.id}/plan/review`, { base_revision: plan.plan_revision + 1 })
    const next = await request('POST', `/api/slides/${deck.id}/generate`, {})
    assert.equal(next.pages.length, 5, 'a deleted page must not resurrect')
    assert.deepEqual(
      next.pages.map(page => page.title),
      ['R1 第 6 页', 'R1 第 4 页', 'MY-EDIT-3', 'UPDATED-2', 'R1 第 1 页'],
      'the reordered plan order is kept, with one page updated, the local edit and the deletion surviving',
    )
    assert.ok(next.pages.some(page => (page.outline.bullets ?? []).includes('MY-LOCAL-BULLET')))
    for (const page of next.pages) {
      if (['R1 第 6 页', 'R1 第 4 页', 'R1 第 1 页'].includes(page.title)) {
        assert.equal(page.id, first.pages.find(item => item.title === page.title).id, `${page.title} keeps its id`)
        assert.equal(page.content_hash, before.get(page.id), `${page.title} keeps its hash`)
      }
    }
    // The generated revision history still holds the original six pages.
    const history = (await request('GET', `/api/slides/${deck.id}`)).outline.revisions
    assert.equal(history.find(item => item.revision === 1).pages.length, 6)

    // 5→4: delete another page, change another plan page, regenerate again.
    const head = await request('GET', `/api/slides/${deck.id}`)
    const another = head.pages.find(page => page.title === 'R1 第 6 页')
    await request('DELETE', `/api/slides/${deck.id}/pages/${another.id}`)
    const plan2 = (await request('GET', `/api/slides/${deck.id}`)).plan
    const pages2 = plan2.pages.map(page => page.title === 'R1 第 4 页' ? { ...page, title: 'UPDATED-4' } : page)
    await request('PATCH', `/api/slides/${deck.id}/plan`, {
      base_revision: plan2.plan_revision, goal: plan2.goal, purpose: plan2.purpose, source_ids: plan2.source_ids, pages: pages2,
    })
    await request('POST', `/api/slides/${deck.id}/plan/review`, { base_revision: plan2.plan_revision + 1 })
    const fourth = await request('POST', `/api/slides/${deck.id}/generate`, {})
    assert.equal(fourth.pages.length, 4, '5→4')
    assert.ok(!fourth.pages.some(page => page.title === 'R1 第 5 页' || page.title === 'R1 第 6 页'))
    assert.ok(fourth.pages.some(page => page.title === 'UPDATED-4'))
    assert.ok(fourth.pages.some(page => page.title === 'MY-EDIT-3'))
    // Old window: a save written against an older plan revision is refused.
    const staleSave = await request('PATCH', `/api/slides/${deck.id}/plan`, {
      base_revision: 1, goal: plan2.goal, purpose: plan2.purpose, source_ids: plan2.source_ids, pages: plan2.pages,
    }).then(() => null, error => error)
    assert.equal(staleSave?.status, 409)

    // Manual restore brings the deleted page back from its plan entry, at its
    // plan position, with the same binding identity.
    const restored = await request('POST', `/api/slides/${deck.id}/pages/${deletedTarget.id}/restore`, {})
    const restoredPage = restored.pages.find(page => page.id === deletedTarget.id)
    assert.ok(restoredPage, 'the restored page is back under its original id')
    assert.equal(restoredPage.title, 'R1 第 5 页')
    assert.deepEqual(restored.pages.map(page => page.title), [
      'R1 第 5 页', 'UPDATED-4', 'MY-EDIT-3', 'UPDATED-2', 'R1 第 1 页',
    ], 'the restored page returns at its plan position')
  } finally { await app.cleanup() }
})

test('R3-T16: a page changed in both the plan and the rendered deck is a shown conflict, not a silent overwrite', { timeout: 30_000 }, async () => {
  const app = await startCore()
  try {
    const request = app.core.request.bind(app.core)
    const book = await request('POST', '/api/notebooks', { name: '冲突计划' })
    const sourceId = await importedText(request, book)
    const deck = await request('POST', `/api/notebooks/${book.id}/slide-plans`, textPlan(sourceId))
    await request('POST', `/api/slides/${deck.id}/plan/review`, { base_revision: 1 })
    const first = await request('POST', `/api/slides/${deck.id}/generate`, {})
    const localTarget = first.pages.find(page => page.position === 3)
    await request('PATCH', `/api/slides/${deck.id}/pages/${localTarget.id}`, { title: 'LOCAL-3', bullets: ['LOCAL-BULLET'] })

    const plan = (await request('GET', `/api/slides/${deck.id}`)).plan
    const pages = plan.pages.map((page, index) => index === 2 ? { ...page, title: 'PLAN-3' } : page)
    await request('PATCH', `/api/slides/${deck.id}/plan`, {
      base_revision: plan.plan_revision, goal: plan.goal, purpose: plan.purpose, source_ids: plan.source_ids, pages,
    })
    await request('POST', `/api/slides/${deck.id}/plan/review`, { base_revision: plan.plan_revision + 1 })

    // Both sides changed the same page: the generate refuses and names both
    // versions instead of overwriting the local edit.
    const conflict = await request('POST', `/api/slides/${deck.id}/generate`, {}).then(() => null, error => error)
    assert.equal(conflict?.status, 409)
    assert.match(String(conflict?.message), /LOCAL-3/)
    assert.match(String(conflict?.message), /PLAN-3/)
    const untouched = await request('GET', `/api/slides/${deck.id}`)
    assert.equal(untouched.pages.find(page => page.id === localTarget.id).title, 'LOCAL-3', 'the refused call changes nothing')

    // Resolution path: align the plan page with the generated original again;
    // the local edit is then kept and generation proceeds.
    const aligned = untouched.plan
    const alignedPages = aligned.pages.map((page, index) => index === 2 ? { ...page, title: '分页主题 3' } : page)
    await request('PATCH', `/api/slides/${deck.id}/plan`, {
      base_revision: aligned.plan_revision, goal: aligned.goal, purpose: aligned.purpose, source_ids: aligned.source_ids, pages: alignedPages,
    })
    await request('POST', `/api/slides/${deck.id}/plan/review`, { base_revision: aligned.plan_revision + 1 })
    const resolved = await request('POST', `/api/slides/${deck.id}/generate`, {})
    assert.equal(resolved.pages.find(page => page.id === localTarget.id).title, 'LOCAL-3')
    assert.ok(resolved.pages.find(page => page.id === localTarget.id).outline.bullets.includes('LOCAL-BULLET'))
  } finally { await app.cleanup() }
})

/// A text source with real page numbers. Pages 1 and 2 share a repeated quote,
/// so a fact without a page must be resolved to the occurrence the source can
/// name; pages 3–5 are unique.
async function importedText(request, book) {
  const pages = [
    { page: 1, text: '第 1 页正文。重复引句在此。' },
    { page: 2, text: '第 2 页正文。重复引句在此。' },
    { page: 3, text: '第 3 页正文。' },
    { page: 4, text: '第 4 页正文。' },
    { page: 5, text: '第 5 页正文。' },
  ]
  const source = await request('POST', '/api/sources', { notebook_id: book.id, kind: 'pdf', title: '分页材料', pages })
  const detail = await request('GET', `/api/sources/${source.id}`)
  assert.equal(typeof detail.source.version_id, 'string')
  return source.id
}

/// Five unique pages whose facts cite real content. `factFor(n)` replaces page
/// n's fact when it returns one.
function textPlan(sourceId, factFor = () => null) {
  const pages = Array.from({ length: 5 }, (_, index) => {
    const n = index + 1
    return {
      title: `分页主题 ${n}`,
      layout: 'note',
      bullets: [`分页要点 ${n}`],
      facts: [factFor(n) ?? { text: `分页事实 ${n}`, source_id: sourceId, page: n, quote: `第 ${n} 页正文。` }],
    }
  })
  return { goal: '核对分页证据', purpose: 'slides', source_ids: [sourceId], pages }
}

const rejection = run => run.then(() => null, error => error)

test('R3-T16: facts must exist in the pinned source; page 999 and absent quotes are rejected', { timeout: 30_000 }, async () => {
  const app = await startCore()
  try {
    const request = app.core.request.bind(app.core)
    const book = await request('POST', '/api/notebooks', { name: '证据核对' })
    const sourceId = await importedText(request, book)

    // The source has five pages; 999 does not exist.
    const absentPage = await rejection(request('POST', `/api/notebooks/${book.id}/slide-plans`,
      textPlan(sourceId, n => n === 2 ? { text: '结论', source_id: sourceId, page: 999, quote: '第 2 页正文。' } : null)))
    assert.equal(absentPage?.status, 400)
    assert.match(String(absentPage?.message), /999/)

    // The page exists, but the quote is nowhere in the source.
    const absentQuote = await rejection(request('POST', `/api/notebooks/${book.id}/slide-plans`,
      textPlan(sourceId, n => n === 2 ? { text: '结论', source_id: sourceId, page: 2, quote: 'ABSENT-QUOTE-2' } : null)))
    assert.equal(absentQuote?.status, 400)
    assert.match(String(absentQuote?.message), /引句|原文/)

    // A real quote attributed to the wrong page is refused as well.
    const wrongPage = await rejection(request('POST', `/api/notebooks/${book.id}/slide-plans`,
      textPlan(sourceId, n => n === 2 ? { text: '结论', source_id: sourceId, page: 3, quote: '第 2 页正文。' } : null)))
    assert.equal(wrongPage?.status, 400)
    assert.match(String(wrongPage?.message), /引句|原文/)

    // A quote without a page resolves to the page that carries it; a repeated
    // quote resolves to its first occurrence instead of being accepted blindly.
    const deck = await request('POST', `/api/notebooks/${book.id}/slide-plans`, textPlan(sourceId, n => {
      if (n === 2) return { text: '无页码引句', source_id: sourceId, quote: '第 3 页正文。' }
      if (n === 3) return { text: '重复引句', source_id: sourceId, quote: '重复引句在此。' }
      return null
    }))
    assert.equal(deck.plan.pages[1].facts[0].page, 3)
    assert.equal(deck.plan.pages[2].facts[0].page, 1)
    assert.equal(deck.plan.pages[2].facts[0].quote_occurrence, 1)

    // Creative text is marked, not silently treated as sourced fact, and the
    // mark survives generation.
    const creativeBody = textPlan(sourceId)
    creativeBody.pages[2] = { title: '创作说明', layout: 'note', bullets: ['没有来源的创作文字'], creative: true }
    const creative = await request('POST', `/api/notebooks/${book.id}/slide-plans`, creativeBody)
    assert.equal(creative.plan.pages[2].creative, true)
    await request('POST', `/api/slides/${creative.id}/plan/review`, { base_revision: 1 })
    const generated = await request('POST', `/api/slides/${creative.id}/generate`, {})
    assert.equal(generated.pages[2].outline.creative, true)
  } finally { await app.cleanup() }
})

test('R3-T16: approval names the seen revision, is idempotent and refuses stale or unlinked reviews', { timeout: 30_000 }, async () => {
  const app = await startCore()
  try {
    const request = app.core.request.bind(app.core)
    const book = await request('POST', '/api/notebooks', { name: '审核修订' })
    const sourceId = await importedText(request, book)
    const deck = await request('POST', `/api/notebooks/${book.id}/slide-plans`, textPlan(sourceId))

    // Approval without the revision the reviewer saw is not an approval.
    const missing = await rejection(request('POST', `/api/slides/${deck.id}/plan/review`, {}))
    assert.equal(missing?.status, 400)
    // Approving a revision that is not the head is a conflict, not a stamp.
    const stale = await rejection(request('POST', `/api/slides/${deck.id}/plan/review`, { base_revision: 2 }))
    assert.equal(stale?.status, 409)
    assert.equal((await request('GET', `/api/slides/${deck.id}`)).plan_review_state, 'draft')

    const reviewed = await request('POST', `/api/slides/${deck.id}/plan/review`, { base_revision: 1 })
    assert.equal(reviewed.plan_review_state, 'reviewed')
    assert.equal(reviewed.plan.reviewed_revision, 1)
    const again = await request('POST', `/api/slides/${deck.id}/plan/review`, { base_revision: 1 })
    assert.equal(again.plan_review_state, 'reviewed')

    // Editing produces revision 2; the previous approval must not carry over.
    const edited = await request('PATCH', `/api/slides/${deck.id}/plan`, { base_revision: 1, ...textPlan(sourceId) })
    assert.equal(edited.plan.plan_revision, 2)
    const old = await rejection(request('POST', `/api/slides/${deck.id}/plan/review`, { base_revision: 1 }))
    assert.equal(old?.status, 409)
    assert.equal((await request('GET', `/api/slides/${deck.id}`)).plan_review_state, 'draft')
    await request('POST', `/api/slides/${deck.id}/plan/review`, { base_revision: 2 })

    // Unlinking the source invalidates the approval; export and re-review stop.
    await request('DELETE', `/api/notebooks/${book.id}/sources/${sourceId}`)
    const detail = await request('GET', `/api/slides/${deck.id}`)
    assert.equal(detail.plan_review_state, 'stale')
    const exportError = await rejection(request('GET', `/api/slides/${deck.id}/pptx`))
    assert.equal(exportError?.status, 409)
    const reviewError = await rejection(request('POST', `/api/slides/${deck.id}/plan/review`, { base_revision: 2 }))
    assert.equal(reviewError?.status, 409)
  } finally { await app.cleanup() }
})

test('R3-T16: a stored plan whose facts are not in the source can never be approved or exported', { timeout: 30_000 }, async () => {
  const app = await startCore()
  try {
    const request = app.core.request.bind(app.core)
    const book = await request('POST', '/api/notebooks', { name: '旧计划证据' })
    const sourceId = await importedText(request, book)
    const deck = await request('POST', `/api/notebooks/${book.id}/slide-plans`, textPlan(sourceId))

    // Simulate a plan written before content checks existed: reviewed at
    // revision 1 with a generated snapshot, but page 2 cites page 999 and a
    // quote that is nowhere in the source.
    const current = await request('GET', `/api/slides/${deck.id}`)
    const outline = current.outline
    outline.plan.review_state = 'reviewed'
    outline.plan.reviewed_revision = 1
    outline.plan.pages[1].facts = [{ text: '伪引文', source_id: sourceId, page: 999, quote: 'ABSENT-QUOTE-2' }]
    outline.revisions = [{ revision: 1, saved_at: new Date().toISOString(), pages: [] }]
    const db = new DatabaseSync(path.join(app.dataDir, 'notebook.sqlite3'))
    try {
      db.prepare('UPDATE slide_decks SET outline_json=? WHERE id=?').run(JSON.stringify(outline), deck.id)
    } finally { db.close() }

    // Export refuses instead of serving a file for a plan that claims 999.
    const exported = await rejection(request('GET', `/api/slides/${deck.id}/pptx`))
    assert.equal(exported?.status, 409)
    // Review must not stamp 'reviewed' on evidence that is not in the source.
    const review = await rejection(request('POST', `/api/slides/${deck.id}/plan/review`, { base_revision: 1 }))
    assert.equal(review?.status, 409)
    assert.notEqual((await request('GET', `/api/slides/${deck.id}`)).plan_review_state, 'reviewed')
    const generated = await rejection(request('POST', `/api/slides/${deck.id}/generate`, {}))
    assert.equal(generated?.status, 409)
  } finally { await app.cleanup() }
})
