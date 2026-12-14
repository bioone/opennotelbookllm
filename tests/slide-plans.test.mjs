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
    pages: [{ page: null, text: '浓度比较\n42 mM' }],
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
    pages: [{ page: null, text: '浓度比较\n42 mM' }],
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
        facts: [{ text: `${marker} 事实 ${index}`, source_id: sourceId, page: index, quote: `${marker} 原文引用 ${index}` }],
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
    const reviewed = await request('POST', `/api/slides/${deck.id}/plan/review`, {})
    const reviewedAgain = await request('POST', `/api/slides/${deck.id}/plan/review`, {})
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

    // Repair the original with the missing cell filled, then adopt the current
    // value on the affected page. The export opens again.
    await publishCells(request, app.dataDir, book, [...cells, { sheet: '测量', coordinate: 'Z9', raw: '7 mM', unit: 'mM', missing: false }])
    const adopted = await request('PATCH', `/api/slides/${deck.id}/pages/${flagged.id}`, { adopt_source_value: true })
    assert.equal(adopted.pages.find(page => page.id === flagged.id).review_state, 'ready')
    assert.ok((await request('GET', `/api/slides/${deck.id}/pptx`)).base64.length > 0)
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

    const reviewed = await request('POST', `/api/slides/${deck.id}/plan/review`, {})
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
    await request('POST', `/api/slides/${deck.id}/plan/review`, {})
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
    assert.match(pinnedText, /R1 原文引用 2/)
    assert.doesNotMatch(pinnedText, /R2 原文引用 2/)

    await request('POST', `/api/slides/${deck.id}/plan/review`, {})
    const second = await request('POST', `/api/slides/${deck.id}/generate`, {})
    assert.equal(second.plan_review_state, 'reviewed')
    assert.match(Buffer.from((await request('GET', `/api/slides/${deck.id}/pptx`)).base64, 'base64').toString('utf8'), /R2 原文引用 2/)

    // A reparsed source moves the parse version; the review is no longer valid.
    const db = new DatabaseSync(path.join(app.dataDir, 'notebook.sqlite3'))
    try {
      db.prepare('UPDATE sources SET version_id=? WHERE id=?').run('moved-version', sourceId)
    } finally { db.close() }
    const stale = await request('GET', `/api/slides/${deck.id}`)
    assert.equal(stale.plan_review_state, 'stale')
    await assert.rejects(request('GET', `/api/slides/${deck.id}/pptx`), /版本已变化/)
    await assert.rejects(request('POST', `/api/slides/${deck.id}/plan/review`, {}), /版本已变化/)
    assert.equal((await request('GET', `/api/slides/${deck.id}`)).plan_review_state, 'stale')
  } finally { await app.cleanup() }
})

test('R3-T16: reordering and editing one page keep every other page identity and hash', { timeout: 30_000 }, async () => {
  const app = await startCore()
  try {
    const request = app.core.request.bind(app.core)
    const { book, sourceId } = await importedSheet(request, app.dataDir)
    const deck = await request('POST', `/api/notebooks/${book.id}/slide-plans`, planBody(5, sourceId))
    await request('POST', `/api/slides/${deck.id}/plan/review`, {})
    const generated = await request('POST', `/api/slides/${deck.id}/generate`, {})
    const before = hashes(generated)

    // Reorder: positions move, identities and hashes do not.
    const reversed = [...generated.pages].reverse().map(page => page.id)
    const reordered = await request('PATCH', `/api/slides/${deck.id}/pages/order`, { order: reversed })
    assert.deepEqual(reordered.pages.map(page => page.id), reversed)
    assert.deepEqual(reordered.pages.map(page => page.position), [1, 2, 3, 4, 5])
    for (const page of reordered.pages) assert.equal(page.content_hash, before.get(page.id))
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
