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

const answer = `## 核心结论

样本浓度为 42 mM。[1]

## 对照

样本 B 为 7 mM。[2]
`
const sha256 = bytes => createHash('sha256').update(bytes).digest('hex')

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
    assert.deepEqual(manifest.blobs_missing, [], 'text sources have no managed bytes to miss')

    // Previewing twice observes the same notebook, so it reports the same items.
    const again = await fx.request('GET', `/api/notebooks/${fx.book.id}/portable-manifest`)
    assert.deepEqual(again.items, manifest.items)
    assert.deepEqual(again.counts, manifest.counts)

    const copy = await fx.request('POST', `/api/notebooks/${fx.book.id}/portable-copy`)
    assert.equal(copy.bundle.version, 21, 'a bundle that carries parse hashes must say so')
    assert.equal(copy.manifest.bundle_sha256, sha256(JSON.stringify(copy.bundle)))
    assert.deepEqual(copy.manifest.items, manifest.items, 'the copy manifest is the preview manifest')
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
