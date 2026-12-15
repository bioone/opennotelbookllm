// T21-A. A portable copy of one notebook: a manifest that previews exactly
// what the copy carries and what it deliberately leaves behind, a round trip
// into a clean workspace where the report and the parse it was written for are
// both readable, and one hard rule — when the current text has moved, the
// citation resolves to its own snapshot and never to the changed text.
import assert from 'node:assert/strict'
import test from 'node:test'
import { createHash } from 'node:crypto'
import { DatabaseSync } from 'node:sqlite'
import path from 'node:path'
import { mockProvider, startCore } from './fixtures.mjs'
import { publishedStudioJob } from './studio-learning-jobs.mjs'
import { validateRequest } from '../apps/desktop/electron/policy.cjs'

const answer = `## 核心结论

样本浓度为 42 mM。[1]

## 对照

样本 B 为 7 mM。[2]
`
const sha256 = bytes => createHash('sha256').update(bytes).digest('hex')

test('portable copy uses the notebook import size limit only on the import routes', t => {
  // Exercise the IPC limit without allocating 256 MiB in the test runner.
  const mib = 1024 * 1024
  for (const [path, limit] of [['/api/import', 256], ['/api/portable-copy/import', 256], ['/api/notes', 32]]) {
    const size = t.mock.method(Buffer, 'byteLength', () => limit * mib)
    try {
      assert.equal(validateRequest('POST', path, {}), '{}')
      size.mock.mockImplementation(() => limit * mib + 1)
      assert.throws(() => validateRequest('POST', path, {}), new RegExp(`${limit} MB`))
    } finally { size.mock.restore() }
  }
})

test('portable import reaches the Rust manifest validator beyond the default 32 MiB limit', async t => {
  const app = await startCore()
  t.after(app.cleanup)
  const json = Buffer.alloc(32 * 1024 * 1024 + 2, 0x20)
  json.write('{}')
  const response = await app.core.fetchResponse('POST', '/api/portable-copy/import', json, AbortSignal.timeout(30_000))
  assert.equal(response.status, 400)
  assert.match((await response.json()).error, /清单/)
})

for (const kind of ['text', 'pdf', 'web']) {
  test(`same-workspace portable copy isolates ${kind} sources, insights and transcripts`, { timeout: 30_000 }, async t => {
    const app = await startCore()
    t.after(app.cleanup)
    const provider = await mockProvider({ reply: body =>
      body.messages.at(-1).content.includes('[2] INSIGHT:') ? '校准结果 [1][2]' : '校准记录 [1]' })
    t.after(provider.close)
    const request = app.core.request.bind(app.core)
    await request('POST', '/api/providers', { name: 'Copy', kind: 'openai', base_url: provider.base_url, chat_model: 'fixture', is_default: true })
    const book = await request('POST', '/api/notebooks', { name: '校准' })
    const text = '潮位计每天校准。'
    const source = await request('POST', '/api/sources', { notebook_id: book.id, title: '潮位计', kind,
      ...(kind === 'web' ? { url: 'https://example.org/gauge' } : {}),
      ...(kind === 'pdf' ? { pages: [{ page: 1, text }] } : { content: text }) })
    const insight = await request('POST', `/api/sources/${source.id}/imported-insights`, { title: '分析', content: '需要每天校准。' })
    const sessions = `/api/notebooks/${book.id}/sources/${source.id}/chat/sessions`
    const chat = await request('POST', sessions, { title: '设备会话' })
    const { turn } = await request('POST', `${sessions}/${chat.id}/messages`, { message: '如何校准？' })
    assert.equal(turn.citations[1].insight_id, insight.id)
    const session = await request('POST', '/api/sessions', { notebook_id: book.id })
    const { message } = await request('POST', '/api/chat', { session_id: session.id, message: '列出洞见', source_context: { [source.id]: 'insights' } })
    assert.equal(message.citations[0].insight_id, insight.id)
    const { note } = await request('POST', `/api/notebooks/${book.id}/messages/${message.id}/save-as-note`, {
      title: '分析记录', request_id: crypto.randomUUID(),
    })
    await request('PATCH', `/api/notes/${note.id}`, { title: '已编辑的分析记录' })

    const copy = await request('POST', `/api/notebooks/${book.id}/portable-copy`)
    const { notebook } = await request('POST', '/api/portable-copy/import', copy)
    const cloned = await request('GET', `/api/notebooks/${notebook.id}/export`)
    const [item] = cloned.sources
    const [newChat] = item.chat_sessions
    const [newTurn] = newChat.turns
    const [newInsight] = item.insights
    assert.notEqual(item.source.id, source.id)
    assert.notEqual(newChat.id, chat.id)
    assert.notEqual(newTurn.id, turn.id)
    assert.notEqual(newInsight.id, insight.id)
    assert.equal(newInsight.source_id, item.source.id)
    assert.equal(newTurn.answer, turn.answer)
    assert.equal(newTurn.citations[0].source_id, item.source.id)
    assert.equal(newTurn.citations[1].insight_id, newInsight.id)
    assert.equal(cloned.sessions[0].messages[1].citations[0].insight_id, newInsight.id)
    const [newNote] = cloned.notes
    assert.equal(newNote.origin.snapshots[0].insight_id, newInsight.id)
    assert.equal(newNote.origin.origin_message_id, cloned.sessions[0].messages[1].id)
    assert.equal(newNote.revisions.length, 2)
    for (const revision of newNote.revisions) {
      assert.equal(revision.origin.snapshots[0].source_id, item.source.id)
      assert.equal(revision.origin.snapshots[0].insight_id, newInsight.id)
      assert.equal(revision.origin.save_request_id, newNote.origin.save_request_id)
    }
    await request('PATCH', `/api/sources/${item.source.id}`, { title: '副本' })
    await request('DELETE', `/api/notebooks/${notebook.id}/sources/${item.source.id}/chat/sessions/${newChat.id}`)
    await request('DELETE', `/api/notebooks/${notebook.id}/sources/${item.source.id}/insights/${newInsight.id}`)
    assert.deepEqual((await request('GET', `/api/notebooks/${book.id}/export`)).sources, copy.bundle.sources)
  })
}

test('v22 report import rejects broken completed views atomically and keeps legacy snapshots', async t => {
  const app = await startCore()
  t.after(app.cleanup)
  const request = app.core.request.bind(app.core)
  const book = await request('POST', '/api/notebooks', { name: '本机研究' })
  const copy = await request('POST', `/api/notebooks/${book.id}/portable-copy`)
  const legacy = {
    blocks: [{ text: '旧记录', citations: [3] }],
    evidence: [{ ref: 3, kind: 'library', source_title: '历史资料', excerpt: '旧记录', hash: sha256('旧记录') }],
    rounds: [], unresolved: [], model: { chat_model: '历史模型' },
  }
  const row = (body, status = 'completed') => ({ question: '历史问题', status, report_json: JSON.stringify(body), candidates: [] })
  const importReports = reports => {
    const bundle = { ...copy.bundle, version: 22, reports }
    const encoded = JSON.stringify(bundle)
    return request('POST', '/api/portable-copy/import', { bundle, manifest: { ...copy.manifest, bundle_version: 22, bundle_sha256: sha256(encoded) } })
  }
  const original = await request('GET', '/api/notebooks')
  for (const invalid of [
    row([]), row('bad', 'failed'), row({}), row({ ...legacy, model: null }),
    row({ ...legacy, rounds: [{ round: 1, query: 'Q', found: {} }] }),
    row({ ...legacy, blocks: [{ text: '错引', citations: [2] }] }),
    row({ ...legacy, evidence: [...legacy.evidence, ...legacy.evidence] }),
    row({ ...legacy, evidence: [{ ...legacy.evidence[0], excerpt_hash: sha256('other') }] }),
    row({ ...legacy, unresolved: [{ kind: 'unsupported', text: {} }] }),
  ]) {
    await assert.rejects(importReports([row(legacy), invalid]), /报告/, invalid.report_json)
    assert.deepEqual(await request('GET', '/api/notebooks'), original)
  }
  const { notebook } = await importReports([
    row(legacy), row({ ...legacy, blocks: [], evidence: [], unresolved: [{ kind: 'unsupported', text: '未找到资料' }] }),
    row({}, 'failed'), row({}, 'interrupted'), row({}, 'running'),
  ])
  const { reports } = await request('GET', `/api/notebooks/${notebook.id}/research-reports`)
  assert.deepEqual(reports.map(item => item.status).sort(), ['completed', 'completed', 'failed', 'interrupted', 'interrupted'])
  for (const item of reports) {
    const detail = await request('GET', `/api/research-reports/${item.id}`)
    assert.equal(detail.access, 'snapshot_only')
  }
})

test('portable copy and JSON import preserve a 501-revision note', { timeout: 30_000 }, async t => {
  const app = await startCore()
  t.after(app.cleanup)
  const request = app.core.request.bind(app.core)
  const book = await request('POST', '/api/notebooks', { name: '历史' })
  const note = await request('POST', '/api/notes', { notebook_id: book.id, title: '每日观察', content: '1' })
  // Seed the older versions via the store so the test needs only one HTTP edit.
  const db = new DatabaseSync(path.join(app.dataDir, 'notebook.sqlite3'))
  try {
    const insert = db.prepare(`INSERT INTO note_revisions(id,note_id,revision,title,content,origin_kind,created_at,content_hash)
      VALUES (?,?,?,?,?,'user',?,?)`)
    db.exec('BEGIN')
    for (let i = 2; i <= 500; i++) insert.run(crypto.randomUUID(), note.id, i, note.title, String(i), note.created_at, sha256(String(i)))
    db.prepare("UPDATE notes SET current_revision=500,content='500' WHERE id=?").run(note.id)
    db.exec('COMMIT')
  } finally { db.close() }
  await request('PATCH', `/api/notes/${note.id}`, { content: '501' })
  const copy = await request('POST', `/api/notebooks/${book.id}/portable-copy`)
  assert.equal(copy.bundle.notes[0].revisions.length, 501)
  const { notebook } = await request('POST', '/api/portable-copy/import', copy)
  const restored = await request('POST', '/api/import', { bundle: copy.bundle })
  for (const other of [notebook, restored]) {
    const exported = await request('GET', `/api/notebooks/${other.id}/export`)
    assert.deepEqual(exported.notes[0].revisions, copy.bundle.notes[0].revisions)
    assert.equal(exported.notes[0].current_revision_id, undefined)
  }
})

test('copy rekeys only valid, distinct records and keeps ordinary JSON relinking', async t => {
  const app = await startCore()
  t.after(app.cleanup)
  const request = app.core.request.bind(app.core)
  const book = await request('POST', '/api/notebooks', { name: '副本身份' })
  const source = await request('POST', '/api/sources', { notebook_id: book.id, kind: 'text', title: '校准说明', content: '每日检验' })
  await request('POST', `/api/notebooks/${book.id}/sources/${source.id}/chat/sessions`, { title: '设备记录' })
  const copy = await request('POST', `/api/notebooks/${book.id}/portable-copy`)
  const normal = await request('POST', '/api/import', { bundle: copy.bundle })
  const normalBook = await request('GET', `/api/notebooks/${normal.id}/workspace`)
  assert.equal(normalBook.sources[0].id, source.id)
  const first = await request('POST', '/api/portable-copy/import', copy)
  const second = await request('POST', '/api/portable-copy/import', copy)
  const ids = [source.id]
  for (const { notebook } of [first, second]) {
    const { sources } = await request('GET', `/api/notebooks/${notebook.id}/workspace`)
    ids.push(sources[0].id)
  }
  assert.equal(new Set(ids).size, 3)
  const before = await request('GET', '/api/notebooks')
  const chats = copy.bundle.sources[0].chat_sessions
  chats.push(structuredClone(chats[0]))
  copy.manifest.bundle_sha256 = sha256(JSON.stringify(copy.bundle))
  await assert.rejects(request('POST', '/api/portable-copy/import', copy), /重复的资料会话 ID/)
  assert.deepEqual(await request('GET', '/api/notebooks'), before)
})

async function seed() {
  const provider = await mockProvider({ reply: () => answer })
  const app = await startCore()
  const request = app.core.request.bind(app.core)
  await request('POST', '/api/providers', { name: 'Copy model', kind: 'openai', base_url: provider.base_url, chat_model: 'copy-model', is_default: true })
  const book = await request('POST', '/api/notebooks', { name: '可复制笔记本' })
  const first = await request('POST', '/api/sources', { notebook_id: book.id, title: '论文甲', kind: 'text', content: '样本 A 的测量值是 42 mM。' })
  const second = await request('POST', '/api/sources', { notebook_id: book.id, title: '论文乙', kind: 'text', content: '样本 B 的测量值是 7 mM。' })
  const report = await request('POST', `/api/notebooks/${book.id}/artifacts`, { kind: 'report', title: '浓度比较' })
  return { provider, app, request, book, first, second, report }
}

test('T21-A: a manifest previews exactly what the copy carries and what it leaves', { timeout: 30_000 }, async () => {
  const fx = await seed()
  try {
    await fx.request('POST', `/api/notebooks/${fx.book.id}/learning-objectives`, { title: '理解样本浓度' })
    const manifest = await fx.request('GET', `/api/notebooks/${fx.book.id}/portable-manifest`)
    assert.equal(manifest.format, 'open-notebook-rs-portable')
    assert.equal(manifest.counts.sources, 2)
    assert.equal(manifest.counts.artifacts, 1)
    assert.equal(manifest.counts.evidence, 2)
    const kinds = manifest.items.map(item => item.kind).sort()
    assert.ok(kinds.includes('source') && kinds.includes('artifact_revision'), kinds)
    assert.ok(manifest.items.every(item => /^[0-9a-f]{64}$/.test(item.sha256)), 'every item carries its own hash')
    const omitted = manifest.omitted.map(item => item.kind)
    for (const kind of ['original_bytes', 'providers', 'settings', 'index', 'jobs', 'other_notebooks', 'connectors']) {
      assert.ok(omitted.includes(kind), `omitted is missing ${kind}: ${omitted}`)
    }
    const learning = manifest.omitted.find(item => item.kind === 'learning_progress')
    assert.ok(learning, 'the manifest must disclose that learning progress stays behind')
    assert.equal(learning.counts.objectives, 1, 'the disclosure counts the goals that stay behind')
    assert.equal(learning.counts.evidence, 0)
    assert.match(learning.reason, /整库备份/, 'the disclosure says how to move it instead')
    assert.deepEqual(manifest.blobs_missing, [], 'text sources have no managed bytes to miss')

    // Previewing twice observes the same notebook, so it reports the same items.
    const again = await fx.request('GET', `/api/notebooks/${fx.book.id}/portable-manifest`)
    assert.deepEqual(again.items, manifest.items)
    assert.deepEqual(again.counts, manifest.counts)

    const copy = await fx.request('POST', `/api/notebooks/${fx.book.id}/portable-copy`)
    assert.equal(copy.bundle.version, 21, 'a bundle that carries parse hashes must say so')
    assert.equal(copy.manifest.bundle_sha256, sha256(JSON.stringify(copy.bundle)))
    assert.deepEqual(copy.manifest.items, manifest.items, 'the copy manifest is the preview manifest')
    assert.deepEqual(copy.manifest.omitted, manifest.omitted, 'the copy carries the same disclosure as the preview')
  } finally { await fx.app.cleanup(); await fx.provider.close() }
})

test('T21-A: the copy reopens the report and resolves the parse it was written for', { timeout: 40_000 }, async () => {
  const fx = await seed()
  const clean = await startCore()
  try {
    const copy = await fx.request('POST', `/api/notebooks/${fx.book.id}/portable-copy`)
    const imported = await clean.core.request('POST', '/api/portable-copy/import', { manifest: copy.manifest, bundle: copy.bundle })
    assert.notEqual(imported.notebook.id, fx.book.id)

    const artifacts = await clean.core.request('GET', `/api/notebooks/${imported.notebook.id}/artifacts`)
    assert.equal(artifacts.length, 1)
    const detail = await clean.core.request('GET', `/api/artifacts/${artifacts[0].id}`)
    assert.equal(detail.revision.revision_number, 1)
    assert.deepEqual(detail.sections.map(section => section.heading), fx.report.sections.map(section => section.heading))
    assert.deepEqual(
      detail.sections.map(section => ({ id: section.id, body: section.body, evidence_ids: section.evidence_ids })),
      fx.report.sections.map(section => ({ id: section.id, body: section.body, evidence_ids: section.evidence_ids })),
    )
    assert.deepEqual(
      detail.evidence.map(item => ({ evidence_id: item.evidence_id, content: item.content, content_hash: item.content_hash })),
      fx.report.evidence.map(item => ({ evidence_id: item.evidence_id, content: item.content, content_hash: item.content_hash })),
    )

    const evidence = detail.evidence[0]
    const resolve = () => clean.core.request('GET', `/api/artifacts/${artifacts[0].id}/revisions/1/evidence/${evidence.evidence_id}/resolve`)
    const before = await resolve()
    assert.equal(before.status, 'current_text_match')
    assert.equal(before.open_current, true)
    assert.equal(before.content, evidence.content, 'the resolution returns the snapshot, not live text')
    assert.equal(before.content_hash, evidence.content_hash)
    assert.equal(before.generation_proven, false, 'a copy carries no answer-time scope, so generation cannot be proven')
    assert.equal(before.open_version, true, 'the parse the report was written for is still readable')
    assert.equal(before.version.text_matches_snapshot, true)
    assert.ok(Array.isArray(before.version.pages_with_excerpt))

    // The current text moves (a rebuilt parse, simulated at the store the way a
    // refresh would leave it). The old parse stays readable, the claim does not.
    const db = new DatabaseSync(path.join(clean.dataDir, 'notebook.sqlite3'))
    try {
      const changed = '样本 A 的测量值改成了 99 mM。'
      db.prepare('UPDATE chunks SET content=?, content_hash=? WHERE id=?').run(changed, sha256(changed), evidence.chunk_id)
      db.prepare('UPDATE sources SET content=? WHERE id=?').run(changed, evidence.source_id)
    } finally { db.close() }
    const after = await resolve()
    assert.equal(after.status, 'snapshot_only')
    assert.equal(after.open_current, false)
    assert.equal(after.content, evidence.content, 'the changed text must never be returned as the citation')
    assert.ok(!JSON.stringify(after).includes('99 mM'), 'nor may it leak through any other field')
    assert.equal(after.open_version, true, 'the old parse is still there to read')

    // A tampered bundle is refused against the manifest instead of imported.
    const again = await startCore()
    try {
      const tampered = structuredClone(copy.bundle)
      tampered.sources[0].source.title = '被改过的标题'
      await assert.rejects(again.core.request('POST', '/api/portable-copy/import', { manifest: copy.manifest, bundle: tampered }), /清单/)
    } finally { await again.cleanup() }
  } finally { await fx.app.cleanup(); await fx.provider.close(); await clean.cleanup() }
})

test('T21-A: a copy without a manifest is refused', { timeout: 20_000 }, async () => {
  const fx = await seed()
  try {
    const copy = await fx.request('POST', `/api/notebooks/${fx.book.id}/portable-copy`)
    await assert.rejects(fx.request('POST', '/api/portable-copy/import', { bundle: copy.bundle }), /清单/)
    await assert.rejects(fx.request('POST', '/api/portable-copy/import', { manifest: copy.manifest }), /包/)
    await assert.rejects(fx.request('POST', `/api/notebooks/unknown/portable-copy`), { status: 404 })
  } finally { await fx.app.cleanup(); await fx.provider.close() }
})

// R2-T15. A copy carries the deep-research report, the evidence snapshots it
// was written from and the provenance of each inbox candidate; one invalid
// report refuses the whole bundle instead of leaving a half-created notebook.
test('R2-T15: a copy carries reports, their evidence snapshots and candidate provenance', { timeout: 60_000 }, async () => {
  const provider = await mockProvider({
    reply(body) {
      const system = String(body.messages[0]?.content || '')
      if (system.startsWith('你是研究报告助手')) {
        const input = JSON.parse(body.messages.at(-1).content)
        const web = input.evidence.filter(item => item.kind === 'web')
        if (web.length === 0) {
          return JSON.stringify({ blocks: [{ text: '干燥条件下中位响应时间 80 ms。', citations: [1] }], gaps: [{ kind: 'unsupported', text: '湿润条件下的响应时间' }] })
        }
        return JSON.stringify({ blocks: [{ text: '湿润条件下中位响应时间 0.12 s。', citations: [1, 2] }], gaps: [] })
      }
      return answer
    },
  })
  const app = await startCore()
  try {
    const request = app.core.request.bind(app.core)
    await request('POST', '/api/providers', { name: 'Copy model', kind: 'openai', base_url: provider.base_url, chat_model: 'copy-model', is_default: true })
    const book = await request('POST', '/api/notebooks', { name: '带报告的笔记本' })
    await request('POST', '/api/sources', { notebook_id: book.id, title: '干燥记录', kind: 'text', content: '20 °C 干燥条件下中位响应时间 80 ms。' })
    const report = await request('POST', `/api/notebooks/${book.id}/research-reports`, {
      question: '湿润条件下的响应时间是多少？', budget: 1,
      recording: { id: 'r2t15-copy', queries: [{ q: '湿润条件下的响应时间', hits: [{ url: 'https://example.org/wet-copy', title: '湿润条件', excerpt: '湿润条件的检索摘要', readable: true, text: '35 °C 湿润条件下中位响应时间 0.12 s 的完整页面正文。' }] }] },
    })
    const detail = await request('GET', `/api/research-reports/${report.id}`)
    assert.equal(detail.candidates.length, 1)
    assert.equal(detail.candidates[0].round, 1)
    assert.equal(detail.access, undefined, 'a live report is not labelled snapshot_only')

    const copy = await request('POST', `/api/notebooks/${book.id}/portable-copy`)
    assert.equal(copy.bundle.version, 22, 'a bundle that carries reports must say so')
    assert.equal(copy.bundle.reports[0].question, '湿润条件下的响应时间是多少？')
    assert.equal(copy.bundle.reports[0].candidates[0].round, 1)
    assert.equal(copy.manifest.counts.reports, 1)
    assert.ok(copy.manifest.items.some(entry => entry.kind === 'report'), 'the preview names the report')

    const clean = await startCore()
    try {
      const imported = await clean.core.request('POST', '/api/portable-copy/import', { manifest: copy.manifest, bundle: copy.bundle })
      const listed = await clean.core.request('GET', `/api/notebooks/${imported.notebook.id}/research-reports`)
      assert.equal(listed.reports.length, 1)
      const reopened = await clean.core.request('GET', `/api/research-reports/${listed.reports[0].id}`)
      assert.equal(reopened.question, '湿润条件下的响应时间是多少？')
      assert.equal(reopened.access, 'snapshot_only', 'an imported report names its evidence as a carried snapshot')
      assert.deepEqual(reopened.evidence.map(entry => entry.excerpt), detail.evidence.map(entry => entry.excerpt), 'the evidence snapshots travel')
      assert.deepEqual(
        reopened.candidates.map(entry => [entry.round, entry.state, entry.excerpt]),
        detail.candidates.map(entry => [entry.round, entry.state, entry.excerpt]),
        'candidate provenance travels with the report',
      )

      // One invalid report refuses the whole bundle; nothing half-created stays.
      const before = (await clean.core.request('GET', '/api/notebooks')).length
      const broken = structuredClone(copy.bundle)
      broken.reports[0].question = ''
      const brokenManifest = structuredClone(copy.manifest)
      brokenManifest.bundle_sha256 = sha256(JSON.stringify(broken))
      await assert.rejects(clean.core.request('POST', '/api/portable-copy/import', { manifest: brokenManifest, bundle: broken }), /question|报告/)
      const after = (await clean.core.request('GET', '/api/notebooks')).length
      assert.equal(after, before, 'a failed import leaves nothing half-created')
    } finally { await clean.cleanup() }
  } finally { await app.cleanup(); await provider.close() }
})

// T23/R3: personal study state is the part of a copy the user cannot rebuild
// by importing sources again. The manifest must name it before it travels, and
// the mode must decide whether it travels at all, so the preview, the bundle
// and a clean import agree for every category. A unique marker on one wrong
// note proves the actual bytes, not just the counts.
test('T23: the manifest discloses personal progress and the mode chooses what travels', { timeout: 90_000 }, async () => {
  const personalMarker = 'T23-错因-唯一标记-4c1f'
  const cite = (evidence, quote) => ({ ref: evidence.find(item => item.excerpt.includes(quote)).ref, quote })
  const provider = await mockProvider({ reply: body => {
    const system = String(body.messages[0]?.content || '')
    const evidence = JSON.parse(body.messages.at(-1).content).evidence
    if (system.startsWith('Quiz generation.')) {
      return JSON.stringify({ questions: [
        { kind: 'single_choice', prompt: '甲站的读数是多少？', hint: '查看甲站。', options: ['42 mM', '7 mM'],
          correct_option_indexes: [0], explanation: '甲站为 42 mM。', citations: [cite(evidence, '42 mM')] },
        { kind: 'single_choice', prompt: '乙站的读数是多少？', hint: '查看乙站。', options: ['42 mM', '7 mM'],
          correct_option_indexes: [1], explanation: '乙站为 7 mM。', citations: [cite(evidence, '7 mM')] },
        { kind: 'single_choice', prompt: '哪一站没有记录？', hint: '找没有记录的那一站。', options: ['甲站', '丙站'],
          correct_option_indexes: [1], explanation: '丙站没有记录。', citations: [cite(evidence, '丙站没有记录')] },
      ] })
    }
    const ref = evidence[0].ref
    const quote = '42 mM'
    return JSON.stringify({ chapters: [
      { title: '甲站读数', body: '甲站的读数为 42 mM。', question: '甲站读数是多少？',
        citations: [{ ref, quote }], recommended: ['flashcards'] },
      { title: '核对读数', body: '复核甲站记录中的 42 mM。', question: '读数是否一致？',
        citations: [{ ref, quote }], recommended: [] },
    ] })
  } })
  const app = await startCore()
  const clean = await startCore()
  try {
    const request = app.core.request.bind(app.core)
    const restore = clean.core.request.bind(clean.core)
    const model = await request('POST', '/api/providers', { name: 'T23 模型', kind: 'openai', base_url: provider.base_url, chat_model: 't23', is_default: true })
    const book = await request('POST', '/api/notebooks', { name: '个人进度披露' })
    const base = `/api/notebooks/${book.id}`
    const source = await request('POST', '/api/sources', { notebook_id: book.id, title: '甲站', kind: 'text', content: '甲站记录的风速为 42 mM。乙站记录的风速为 7 mM。丙站没有记录。' })

    // Personal progress 1/3: a submitted attempt with one help step and one 错因 note.
    const quiz = await publishedStudioJob(request, `${base}/quizzes`,
      { title: '读数小测', source_ids: [source.id], kinds: ['single_choice'], question_count: 3, provider_id: model.id }, 'quiz', 1)
    const attempts = `${base}/quizzes/${quiz.id}/attempts`
    const attempt = await request('POST', attempts, {})
    const [question] = attempt.questions
    await request('POST', `${attempts}/${attempt.id}/help`, { question_id: question.id, kind: 'hint' })
    const graded = await request('POST', `${attempts}/${attempt.id}/submit`, { base_version: attempt.version,
      answers: attempt.questions.map(item => ({ question_id: item.id, selected_ids: [item.options[0].id] })) })
    const [wrongFeedback] = graded.result.feedback.filter(feedback => !feedback.correct)
    assert.ok(wrongFeedback, 'the fixture submits at least one wrong answer')
    await request('PUT', `${base}/wrong-answers/${attempt.id}/questions/${wrongFeedback.question_id}/note`, { note: personalMarker })

    // Personal progress 2/3: a card self-rating.
    const deck = await request('POST', `${base}/learning-decks`, { title: '读数卡片', cards: [
      { prompt: '读数？', answer: '42 mM', citation: '42 mM', source_id: source.id },
      { prompt: '单位？', answer: 'mM', citation: '7 mM', source_id: source.id },
      { prompt: '站点？', answer: '甲站', citation: '甲站记录的风速', source_id: source.id },
    ] })
    await request('PATCH', `/api/learning-decks/${deck.id}/cards/${deck.cards[0].id}`, { mastery: 'review' })
    // A personal study cursor: the learner stopped at the third card.
    await request('PATCH', `/api/learning-decks/${deck.id}`, { position: 3 })

    // Personal progress 3/3: a learning record with one completed chapter.
    const overview = await publishedStudioJob(request, `${base}/learning-overviews`,
      { title: '读数路线', focus: '读取甲站数值', chapter_count: 2, provider_id: model.id, source_ids: [source.id] }, 'learning_overview')
    await request('PATCH', `${base}/learning-overviews/${overview.id}/progress`,
      { base_version: overview.progress.version, chapter_id: overview.chapters[0].id, action: 'complete', completed: true })

    // The share preview names all three categories and withholds the personal one.
    const sharePreview = await request('GET', `${base}/portable-manifest`)
    assert.equal(sharePreview.mode, 'share')
    assert.equal(sharePreview.personal.included, false)
    assert.deepEqual(sharePreview.personal.withheld_counts,
      { quiz_attempts: 1, wrong_notes: 1, quiz_help: 1, practice_scopes: 0, card_ratings: 1, learning_records: 1 })
    assert.equal(sharePreview.counts.wrong_notes, undefined, 'share counts never claim the withheld note')
    for (const kind of ['quiz_attempt', 'wrong_answer_note', 'quiz_help', 'card_rating', 'learning_record']) {
      assert.ok(!sharePreview.items.some(item => item.kind === kind), `share items must not claim ${kind}`)
    }
    const personalOmission = sharePreview.omitted.find(entry => entry.kind === 'personal_progress')
    assert.ok(personalOmission, 'share mode names personal progress as an omission')
    assert.equal(personalOmission.counts.wrong_notes, 1)
    assert.match(personalOmission.reason, /迁移模式/)
    assert.deepEqual(sharePreview.categories.map(category => [category.kind, category.included]),
      [['content', true], ['personal', false], ['omitted', false]])
    assert.equal(sharePreview.counts.sources, 1, 'content still travels in share mode')

    // The share bundle actually leaves the personal bytes behind and still imports.
    const share = await request('POST', `${base}/portable-copy`)
    assert.equal(share.manifest.mode, 'share')
    assert.equal(share.manifest.bundle_sha256, sha256(JSON.stringify(share.bundle)))
    assert.deepEqual(share.manifest.items, sharePreview.items, 'the copy manifest is the preview manifest')
    assert.deepEqual(share.manifest.counts, sharePreview.counts, 'the copy carries the same counts as the preview')
    assert.ok(!JSON.stringify(share.bundle).includes(personalMarker), 'the marker never travels in share mode')
    assert.deepEqual(share.bundle.quizzes[0].attempts, [], 'a share copy leaves attempts behind')
    assert.ok(!JSON.stringify(share.bundle).includes('quiz_help'), 'help history stays behind')
    assert.equal(share.bundle.learning_decks[0].cards[0].mastery, 'new', 'share copies drop card self-ratings')
    assert.equal(share.bundle.learning_decks[0].position, 1, 'a share copy resets the deck study cursor to the first card')
    assert.deepEqual(share.bundle.learning_decks[0].cards.map(card => card.position), [1, 2, 3],
      'resetting the cursor keeps the authored card order')
    assert.deepEqual(share.bundle.learning_overviews[0].progress.completed_chapter_ids, [])
    assert.equal(share.bundle.sources.length, 1, 'content travels in share mode')
    const importedShare = await restore('POST', '/api/portable-copy/import', share)
    const shareWrong = await restore('GET', `/api/notebooks/${importedShare.notebook.id}/wrong-answers`)
    assert.ok(!shareWrong.entries.some(row => row.note === personalMarker), 'the withheld note is not readable after import')
    const shareWorkspace = await restore('GET', `/api/notebooks/${importedShare.notebook.id}/workspace`)
    assert.equal(shareWorkspace.sources.length, 1, 'the share import still delivers the authored content')
    const shareDeck = await restore('GET', `/api/learning-decks/${shareWorkspace.decks[0].id}`)
    assert.deepEqual(shareDeck.cards.map(card => card.mastery), ['new', 'new', 'new'])
    assert.equal(shareDeck.position, 1, 'the restored share deck starts at the first card')
    assert.deepEqual(shareDeck.cards.map(card => card.position), [1, 2, 3], 'the restored share deck keeps card order')
    const shareOverviews = await restore('GET', `/api/notebooks/${importedShare.notebook.id}/learning-overviews`)
    assert.equal(shareOverviews[0].completed_count, 0, 'learning records do not travel in share mode')

    // Migration is an explicit choice: preview without the bundle, then the copy.
    const migrationPreview = await request('POST', `${base}/portable-copy`, { mode: 'migration', preview: true })
    assert.equal(migrationPreview.bundle, undefined, 'a preview does not carry the bundle')
    const previewManifest = migrationPreview.manifest
    assert.equal(previewManifest.mode, 'migration')
    assert.equal(previewManifest.personal.included, true)
    assert.equal(previewManifest.counts.wrong_notes, 1)
    assert.equal(previewManifest.personal.counts.quiz_attempts, 1)
    assert.equal(previewManifest.personal.counts.quiz_help, 1)
    assert.equal(previewManifest.personal.counts.card_ratings, 1)
    assert.equal(previewManifest.personal.counts.learning_records, 1)
    const migrationKinds = previewManifest.personal.items.map(item => item.kind)
    for (const kind of ['quiz_attempt', 'wrong_answer_note', 'quiz_help', 'card_rating', 'learning_record']) {
      assert.ok(migrationKinds.includes(kind), `migration names ${kind}: ${migrationKinds}`)
    }
    assert.ok(previewManifest.personal.items.every(item => /^[0-9a-f]{64}$/.test(item.sha256)), 'every personal item carries its own hash')
    assert.ok(previewManifest.categories.some(category => category.kind === 'personal' && category.included === true))
    assert.ok(previewManifest.categories.some(category => category.kind === 'omitted' && category.items.some(entry => entry.kind === 'learning_progress')))

    const migration = await request('POST', `${base}/portable-copy`, { mode: 'migration' })
    assert.equal(migration.manifest.mode, 'migration')
    assert.equal(migration.manifest.bundle_sha256, sha256(JSON.stringify(migration.bundle)))
    assert.deepEqual(migration.manifest.personal.items, previewManifest.personal.items, 'the migration preview equals the migration copy')
    assert.ok(JSON.stringify(migration.bundle).includes(personalMarker), 'the marker travels when migration is chosen')
    assert.equal(migration.bundle.quizzes[0].attempts.length, 1)
    assert.equal(migration.bundle.quizzes[0].attempts[0].help_steps.length, 1)
    assert.equal(migration.bundle.learning_decks[0].cards[0].mastery, 'review')
    assert.equal(migration.bundle.learning_decks[0].position, 3, 'migration keeps the original study cursor')
    assert.deepEqual(migration.bundle.learning_overviews[0].progress.completed_chapter_ids, [overview.chapters[0].id])
    const importedMigration = await restore('POST', '/api/portable-copy/import', migration)
    const migrationWrong = await restore('GET', `/api/notebooks/${importedMigration.notebook.id}/wrong-answers`)
    assert.ok(migrationWrong.entries.some(row => row.note === personalMarker), 'the included note is readable after a clean import')
    const migrationWorkspace = await restore('GET', `/api/notebooks/${importedMigration.notebook.id}/workspace`)
    const migrationDeck = await restore('GET', `/api/learning-decks/${migrationWorkspace.decks[0].id}`)
    assert.deepEqual(migrationDeck.cards.map(card => card.mastery), ['review', 'new', 'new'])
    assert.equal(migrationDeck.position, 3, 'migration restores the original study cursor')
    const migrationOverviews = await restore('GET', `/api/notebooks/${importedMigration.notebook.id}/learning-overviews`)
    assert.equal(migrationOverviews[0].completed_count, 1, 'learning records travel in migration mode')

    // An unknown mode is a bad request, never a quiet fallback.
    await assert.rejects(request('POST', `${base}/portable-copy`, { mode: 'everything' }), /模式/)
  } finally { await clean.cleanup(); await app.cleanup(); await provider.close() }
})
