// Diagnostic counterexamples, not repair acceptance tests.
// Run with ON_CORE_BIN pointing to THIS review's freshly built binary and
// ON_PROJECT_ROOT pointing to the uploaded project or an identical work copy.
// Exit 0 means the current defect was observed. Invert the marked assertions
// when turning these cases into repair regression tests.
import assert from 'node:assert/strict'
import test from 'node:test'
import path from 'node:path'
import { pathToFileURL } from 'node:url'
import { DatabaseSync } from 'node:sqlite'
import { createServer } from 'node:http'
import { once } from 'node:events'
import { mkdtemp, writeFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'

if (!process.env.ON_CORE_BIN || !process.env.ON_PROJECT_ROOT) {
  throw new Error('Not Run: set ON_CORE_BIN and ON_PROJECT_ROOT to the reviewed build; do not run against an old binary')
}
const { startCore, mockProvider } = await import(pathToFileURL(path.join(process.env.ON_PROJECT_ROOT, 'tests/fixtures.mjs')))

async function setup(t, reply) {
  const app = await startCore(); t.after(app.cleanup)
  const provider = await mockProvider({ reply }); t.after(provider.close)
  const request = app.core.request.bind(app.core)
  await request('POST', '/api/providers', { name: 'R3 offline fixture', kind: 'openai', base_url: provider.base_url, chat_model: 'r3-counterexample', is_default: true })
  const book = await request('POST', '/api/notebooks', { name: 'R3 isolated diagnostic' })
  return { app, provider, request, book }
}
const noWeb = { id: 'none', queries: [{ q: 'none', hits: [] }] }
const webHit = (url, text) => ({ url, title: 'Fetched sensor record', excerpt: 'Search excerpt', readable: true, text })
const proof = (prompt, quote) => {
  const index = prompt.indexOf(quote); assert.ok(index >= 0)
  const labels = [...prompt.slice(0, index).matchAll(/^\s*\[(\d+)\]/gm)]
  assert.ok(labels.length); return { ref: Number(labels.at(-1)[1]), quote }
}

test('R3 diagnostic: wrong trailing citation borrows the preceding reference number', { timeout: 30_000 }, async t => {
  const a = 'Record A measured an alarm delay of 42 ms.'
  const b = 'Record B measured an alarm delay of 900 ms.'
  const fx = await setup(t, body => {
    const prompt = body.messages.at(-1).content
    const pa = proof(prompt, a), pb = proof(prompt, b)
    return JSON.stringify({ outcome: 'answered', answer: `Record A: 42 ms [${pa.ref}]. Record B: 42 ms [${pb.ref}].`, evidence: [pa, pb] })
  })
  const ids = []
  for (const [title, content] of [['Record A', a], ['Record B', b]]) {
    ids.push((await fx.request('POST', '/api/sources', { notebook_id: fx.book.id, title, content, kind: 'text' })).id)
  }
  const session = await fx.request('POST', '/api/sessions', { notebook_id: fx.book.id, title: 'Counterexample' })
  const result = await fx.request('POST', '/api/chat', { session_id: session.id, message: 'Compare the alarm delays of Record A and Record B.', source_ids: ids, mode: 'context' })
  assert.equal(result.outcome.kind, 'cited', 'DEFECT observed: incorrect B=42ms was published as cited')
  assert.match(result.message.content, /Record B: 42 ms/)
  console.log(JSON.stringify({ probe: 'CORE-NUMERIC-REF-UNION', observed: result.outcome.kind, answer: result.message.content }))
})

test('R3 diagnostic: zero hits for gap A prevent attempting pending gap B', { timeout: 30_000 }, async t => {
  const fx = await setup(t, () => JSON.stringify({ blocks: [{ text: 'The sensor record exists.', citations: [1] }], gaps: [{ kind: 'unsupported', text: 'gap A' }, { kind: 'unsupported', text: 'gap B' }] }))
  await fx.request('POST', '/api/sources', { notebook_id: fx.book.id, title: 'Sensor latency', kind: 'text', content: 'The sensor latency record states 42 ms.' })
  const report = await fx.request('POST', `/api/notebooks/${fx.book.id}/research-reports`, {
    question: 'What are the sensor latency and voltage?', budget: 2,
    recording: { id: 'r3-two-gaps', queries: [{ q: 'gap A', hits: [] }, { q: 'gap B', hits: [webHit('https://example.org/b', 'The voltage is 5 V.')] }] },
  })
  assert.equal(report.stop_reason, 'no_hits'); assert.equal(report.searches_used, 1)
  assert.deepEqual(report.rounds.map(x => x.gap), ['gap A'], 'DEFECT observed: gap B remains untried')
  console.log(JSON.stringify({ probe: 'CORE-GAP-NO-HITS', searched: report.rounds.map(x => x.gap), budget: report.budget, stop: report.stop_reason }))
})

test('R3 diagnostic: approved freshly read candidate resolves to stale same-URL source', { timeout: 60_000 }, async t => {
  const url = 'https://example.org/r3-same-url'
  const oldText = 'OLD_SENSOR_PAGE: sensor latency is 42 ms.'
  const newText = 'NEW_SENSOR_PAGE: sensor latency is 900 ms.'
  const server = createServer((req, res) => { res.setHeader('content-type', 'text/html'); res.end(`<html><title>Sensor</title><body><p>${newText}</p></body></html>`) })
  server.listen(0, '127.0.0.1'); await once(server, 'listening')
  const dir = await mkdtemp(path.join(tmpdir(), 'r3-map-')); const map = path.join(dir, 'map.json')
  await writeFile(map, JSON.stringify({ [url]: `http://127.0.0.1:${server.address().port}/page` }))
  const oldMap = process.env.ON_WEB_FIXTURE_MAP; process.env.ON_WEB_FIXTURE_MAP = map
  t.after(async () => { if (oldMap === undefined) delete process.env.ON_WEB_FIXTURE_MAP; else process.env.ON_WEB_FIXTURE_MAP = oldMap; server.closeAllConnections(); await new Promise(r => server.close(r)); await rm(dir, { recursive: true, force: true }) })
  const fx = await setup(t, body => {
    const input = JSON.parse(body.messages.at(-1).content)
    const web = input.evidence.find(x => x.kind === 'web')
    return JSON.stringify(web ? { blocks: [{ text: 'The updated sensor latency is 900 ms.', citations: [web.ref] }], gaps: [] } : { blocks: [{ text: 'An older sensor record is present.', citations: [1] }], gaps: [{ kind: 'unsupported', text: 'new sensor latency' }] })
  })
  const old = await fx.request('POST', '/api/sources', { notebook_id: fx.book.id, title: 'Sensor page', kind: 'web', url, content: oldText })
  const report = await fx.request('POST', `/api/notebooks/${fx.book.id}/research-reports`, { question: 'What is the new sensor latency?', budget: 1, recording: { id: 'r3-same-url', queries: [{ q: 'new sensor latency', hits: [webHit(url, newText)] }] } })
  const candidate = report.candidates[0]
  await fx.request('POST', `/api/research-reports/${report.id}/candidates/${candidate.id}/read`)
  const approved = await fx.request('POST', `/api/research-reports/${report.id}/candidates/${candidate.id}/approve`)
  const result = approved.candidates.find(x => x.id === candidate.id)
  const source = await fx.request('GET', `/api/sources/${result.source_id}`)
  assert.equal(result.state, 'imported'); assert.equal(result.source_id, old.id)
  assert.match(source.content, /OLD_SENSOR_PAGE/); assert.doesNotMatch(source.content, /NEW_SENSOR_PAGE/, 'DEFECT observed: approved body was discarded')
  console.log(JSON.stringify({ probe: 'CORE-CANDIDATE-SAME-URL-NEW-BODY', state: result.state, source_content: source.content, approved_body: newText }))
})

test('R3 diagnostic: report final-write failure leaves committed inbox candidates', { timeout: 30_000 }, async t => {
  const fx = await setup(t, body => {
    const input = JSON.parse(body.messages.at(-1).content)
    return JSON.stringify(input.evidence.some(x => x.kind === 'web') ? { blocks: [{ text: 'Sensor evidence is present.', citations: [1] }], gaps: [] } : { blocks: [{ text: 'Sensor evidence is present.', citations: [1] }], gaps: [{ kind: 'unsupported', text: 'more evidence' }] })
  })
  await fx.request('POST', '/api/sources', { notebook_id: fx.book.id, title: 'Sensor', kind: 'text', content: 'Sensor evidence reports 42 ms.' })
  // The SQLite handle is closed explicitly before this test returns. On
  // Windows a still-open handle makes the harness cleanup fail with EBUSY and
  // the whole diagnostic run hangs after the assertion already passed.
  const db = new DatabaseSync(path.join(fx.app.dataDir, 'notebook.sqlite3'))
  try {
    db.exec(`CREATE TRIGGER r3_abort_report BEFORE UPDATE ON research_reports WHEN NEW.status='completed' BEGIN SELECT RAISE(ABORT,'R3 injected publish failure'); END;`)
    await assert.rejects(fx.request('POST', `/api/notebooks/${fx.book.id}/research-reports`, { question: 'What does the sensor evidence report?', budget: 1, recording: { id: 'r3-publish', queries: [{ q: 'more', hits: [webHit('https://example.org/r3-fault', 'Sensor evidence reports 42 ms.')] }] } }))
    const report = db.prepare('SELECT id,status,report_json FROM research_reports').get()
    const count = db.prepare('SELECT COUNT(*) n FROM research_candidates WHERE report_id=?').get(report.id).n
    assert.equal(report.status, 'failed'); assert.equal(report.report_json, '{}'); assert.equal(count, 1, 'DEFECT observed: candidate was not rolled back')
    console.log(JSON.stringify({ probe: 'CORE-REPORT-NONATOMIC-PUBLISH', report, candidates_left: count }))
  } finally {
    db.close()
  }
})
