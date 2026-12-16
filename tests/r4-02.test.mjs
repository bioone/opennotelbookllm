// R4-T02 · Derived content may only be bound to the parse version it was
// generated from.
//
// User story: re-import the same PDF whose extracted text changed between two
// parses. The new insight must never be published against the stored text of
// the first parse, with semantic indexing both enabled and disabled; the
// conflict must be reported instead of silently rebinding, must not spend a
// duplicate paid derivation call once the first version already succeeded, and
// no explicit retry may merge the two variants. Search for a string that only
// exists in the second parse must never surface an insight attached to the
// first parse's stored text.
import assert from 'node:assert/strict'
import test from 'node:test'
import { mkdir, readFile, writeFile } from 'node:fs/promises'
import { randomUUID } from 'node:crypto'
import path from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { mockProvider, root, startCore } from './fixtures.mjs'

const PARSE_A = 'Figure 1. Same extracted caption.'
const PARSE_B = 'Figure 1. Same extracted caption. OCR_B_ONLY'
const PDF = path.join(root, 'agent-handoff/fixtures/same-text-bars-a.pdf')

async function finished(request, receipt) {
  for (let tries = 0; tries < 200; tries++) {
    const current = await request('GET', `/api/jobs/${receipt.id}`)
    if (!['queued', 'running'].includes(current.status)) return current
    await delay(20)
  }
  assert.fail(`Import did not finish: ${receipt.id}`)
}

test('R4-T02: a changed re-parse is refused instead of being bound to the stored text', { timeout: 60_000 }, async t => {
  const model = await mockProvider({ reply: payload =>
    payload.messages.at(-1).content.includes('OCR_B_ONLY') ? 'DerivedFromB' : 'DerivedFromA' })
  t.after(model.close)
  const app = await startCore()
  t.after(app.cleanup)
  const request = app.core.request.bind(app.core)
  await request('POST', '/api/providers', {
    name: 'R4-T02 fixture', kind: 'openai', base_url: model.base_url,
    chat_model: 'fixture-chat', embedding_model: 'fixture-embed', is_default: true,
  })
  const book = await request('POST', '/api/notebooks', { name: 'R4-T02 解析版本' })
  const transformation = await request('POST', '/api/transformations', { name: 'R4-T02 provenance', prompt: 'Echo the page label.' })
  const bytes = await readFile(PDF)
  const stage = path.join(app.dataDir, 'import-staging')
  await mkdir(stage, { recursive: true })

  // The real file handoff: stage bytes under a fresh staging UUID, enqueue the
  // import, then submit the extracted pages exactly as the desktop extractor
  // would. Each attempt gets its own copy, like a user picking the file again.
  async function publish(text, embed, withTransformation) {
    const asset = `${randomUUID()}.pdf`
    await writeFile(path.join(stage, asset), bytes)
    const [receipt] = await request('POST', '/api/source-imports', {
      items: [{ kind: 'file', name: 'copy.pdf', asset }],
      notebook_ids: [book.id],
      transformation_ids: withTransformation ? [transformation.id] : [],
      embed,
    })
    assert.equal(receipt.phase, 'extract')
    return await finished(request, await request('POST', `/api/source-imports/${receipt.id}/file`, {
      pages: [{ page: 1, text }],
    }))
  }
  const sourceOf = id => request('GET', `/api/sources/${id}`)
  const insightsOf = id => request('GET', `/api/notebooks/${book.id}/sources/${id}/insights`)
  const search = query => request('POST', '/api/search', {
    query, mode: 'text', notebook_ids: [book.id], explain: true,
  })

  // A first parse exists on its own, without derived content yet.
  const first = await publish(PARSE_A, false, false)
  assert.equal(first.status, 'completed', first.error)
  const sourceA = first.source_id
  assert.ok(sourceA)

  // Control: the identical extracted text reuses the source and its derived
  // content. No second source appears, and the insight is attached to A.
  const callsBeforeControl = model.calls.length
  const control = await publish(PARSE_A, false, true)
  assert.equal(control.status, 'completed', control.error)
  assert.equal(control.source_id, sourceA, 'identical text must reuse the canonical source')
  assert.equal(control.result.created, false)
  assert.equal(model.calls.length, callsBeforeControl + 1, 'the control derivation runs once')
  assert.equal((await sourceOf(sourceA)).content, PARSE_A)
  assert.deepEqual((await insightsOf(sourceA)).map(insight => insight.content), ['DerivedFromA'])
  const controlSearch = await search('DerivedFromA')
  assert.ok(controlSearch.results.some(result => result.kind === 'insight' && result.source_id === sourceA),
    'the control insight must be searchable under its own source')

  // The counterexample, both switch states: parse B arrives under the same
  // original bytes. It must fail, report the conflict, spend no duplicate
  // derivation call, and leave A's stored text and insights untouched.
  const driftRows = []
  for (const embed of [false, true]) {
    const drift = await publish(PARSE_B, embed, true)
    const detail = await sourceOf(sourceA)
    const insights = await insightsOf(sourceA)
    const found = await search('DerivedFromB')
    driftRows.push({ embed, drift, detail, insights, found })
    assert.equal(drift.status, 'failed', `drift import (embed=${embed}) must not complete`)
    assert.match(drift.error ?? '', /解析版本|版本不同/, 'the conflict must be reported, not silently rebound')
    assert.equal(drift.source_id ?? null, null, 'a refused variant must not claim the stored source')
    assert.equal(detail.content, PARSE_A, 'the stored text of A must not change')
    assert.ok(!detail.content.includes('OCR_B_ONLY'))
    assert.deepEqual(insights.map(insight => insight.content), ['DerivedFromA'],
      'the new insight must not be published against the old text')
    assert.equal(found.results.filter(result => result.kind === 'insight').length, 0,
      'search must find no insight carrying the B-only marker')
  }
  assert.equal(model.calls.length, callsBeforeControl + 1,
    'a conflict must not spend a duplicate paid derivation call after the first version succeeded')

  // Boundary at the other end (the R3-T14 contract): a duplicate import that
  // derives nothing is a no-op that keeps the saved parse, but it still must
  // not adopt the changed extraction or make its text searchable.
  const noop = await publish(PARSE_B, false, false)
  assert.equal(noop.status, 'completed', noop.error)
  assert.equal(noop.source_id, sourceA)
  assert.equal(noop.result.created, false)
  assert.equal(noop.result.content_adopted, false, 'the changed extraction must not be adopted')
  assert.equal(model.calls.length, callsBeforeControl + 1, 'a no-op duplicate spends no derivation call')
  assert.equal((await sourceOf(sourceA)).content, PARSE_A)
  assert.deepEqual((await insightsOf(sourceA)).map(insight => insight.content), ['DerivedFromA'])
  assert.equal((await search('DerivedFromB')).results.filter(result => result.kind === 'insight').length, 0)

  // An explicit user action (retry the refused item, re-submit the same parse)
  // must not silently merge the variants either: it stays refused, A remains
  // the only addressable version, and the failure is visible in import history.
  const refused = driftRows.at(-1).drift
  const retryReceipt = await request('POST', `/api/jobs/${refused.id}/retry`, {})
  assert.equal(retryReceipt.status, 'queued')
  assert.equal(retryReceipt.phase, 'extract')
  assert.equal(model.calls.length, callsBeforeControl + 1, 'retrying must not spend a paid call before the parse is submitted')
  const retried = await finished(request, await request('POST', `/api/source-imports/${retryReceipt.id}/file`, {
    pages: [{ page: 1, text: PARSE_B }],
  }))
  assert.equal(retried.status, 'failed', 'an explicit retry must not publish the conflicting variant')
  assert.match(retried.error ?? '', /解析版本|版本不同/)
  assert.equal(model.calls.length, callsBeforeControl + 1, 'the refused retry must still not spend a derivation call')
  assert.equal((await sourceOf(sourceA)).content, PARSE_A)
  assert.deepEqual((await insightsOf(sourceA)).map(insight => insight.content), ['DerivedFromA'])
  const afterRetrySearch = await search('DerivedFromB')
  assert.equal(afterRetrySearch.results.filter(result => result.kind === 'insight').length, 0)
  const history = await request('GET', '/api/source-imports')
  const visible = history.find(job => job.id === retried.id)
  assert.ok(visible, 'the refused item must stay visible in import history')
  assert.equal(visible.status, 'failed')
  assert.match(visible.error ?? '', /解析版本|版本不同/, 'the refusal reason must be shown to the user')
  assert.equal((await request('GET', '/api/sources')).items.length, 1, 'no second variant may be silently created')

  // Performance observation (R4-T02 · perf): ten identical re-imports keep one
  // source and its single stored body, and each requested derivation runs once;
  // no refused parse spends a call.
  const chatCalls = () => model.calls.filter(call => call.path.endsWith('/chat/completions')).length
  const chatBefore = chatCalls()
  for (let i = 0; i < 10; i++) {
    const again = await publish(PARSE_A, false, true)
    assert.equal(again.status, 'completed', again.error)
    assert.equal(again.source_id, sourceA)
    assert.equal(again.result.created, false)
    assert.equal(again.result.content_adopted, true)
  }
  const finalSource = await sourceOf(sourceA)
  const finalSources = (await request('GET', '/api/sources')).items
  console.log('R4-T02 perf', JSON.stringify({
    identical_imports: 10, sources: finalSources.length, stored_text: finalSource.content,
    derivation_calls: chatCalls() - chatBefore,
    embedding_calls: model.calls.filter(call => call.path.endsWith('/embeddings')).length,
  }))
  assert.equal(finalSources.length, 1, 'ten identical re-imports must not create more sources')
  assert.equal(finalSource.content, PARSE_A, 'ten identical re-imports must not move the stored text')
})
