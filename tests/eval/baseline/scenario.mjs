import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { grade } from './grade.mjs'
import { stageRevision } from './source-update.mjs'

const sha = content => createHash('sha256').update(content).digest('hex')

async function configure(request, config) {
  if (config.remote) {
    // Only the CLI's explicit remote opt-in permits changing this temporary DB.
    const policy = await request('PATCH', '/api/egress-policy', { audio_egress_policy: 'allow_remote' })
    assert.equal(policy.audio_egress_policy, 'allow_remote')
  }
  await request('POST', '/api/providers', {
    name: 'R3-T10 evaluation', kind: config.kind, base_url: config.url,
    chat_model: config.model, api_key: config.key, is_default: true, source_chat_context_tokens: config.window,
  })
}

async function importSource(request, notebookId, fixture) {
  const { title, content, kind } = fixture
  assert.equal(sha(content), fixture.content_hash)
  const { id } = await request('POST', '/api/sources', { notebook_id: notebookId, title, kind, content })
  const detail = await request('GET', `/api/sources/${id}`)
  assert.equal(detail.content, content)
  assert.ok(detail.source.version_id)
  return { fixture_id: fixture.id, source_id: id, version_id: detail.source.version_id, input_sha256: fixture.content_hash }
}

async function resolveCitations(request, book, message, sources, historical) {
  const results = []
  for (const citation of message.citations) {
    const resolved = await request('GET', `/api/notebooks/${book}/messages/${message.id}/citations/${citation.label}/resolve`)
    const source = sources.find(item => item.source_id === citation.source_id)
    const valid = Boolean(source && resolved.open_version && resolved.version_id === source.version_id
      && resolved.citation.source_id === source.source_id && resolved.citation.content === citation.content
      && resolved.version_chunk?.id === citation.chunk_id && resolved.version_chunk.content.includes(citation.content)
      && citation.content.length && sha(citation.content) === citation.content_hash
      && (!historical || (!resolved.open_current && sha(resolved.version_chunk.content) === source.input_sha256)))
    results.push({
      label: citation.label, source_id: citation.source_id, version_id: citation.version_id,
      chunk_id: citation.chunk_id, quote_sha256: citation.content_hash, valid,
    })
  }
  return results
}

export async function evaluateCase(startCore, config, item, cases, entry) {
  const app = await startCore()
  let reopened
  try {
    let request = app.core.request.bind(app.core)
    const { id: book } = await request('POST', '/api/notebooks', { name: item.id })
    const update = item.class === 'source_update'
    // The frozen update row describes the AFTER state. Its BEFORE record is
    // the original support case with the same question and source alias.
    const seed = update ? cases.find(row => row.class === 'support' && row.question === item.question
      && row.sources[0].id === item.sources[0].id) : item
    assert.ok(seed, 'source_update requires its frozen support case')
    const sources = []
    for (const fixture of seed.sources) sources.push(await importSource(request, book, fixture))
    entry.checks.sources = sources
    if (item.class === 'withdrawal') {
      const removed = sources.find(source => source.fixture_id === 'src-temp')
      await request('DELETE', `/api/notebooks/${book}/sources/${removed.source_id}`)
      entry.checks.withdrawn = removed
      sources.splice(sources.indexOf(removed), 1)
    }
    const workspace = await request('GET', `/api/notebooks/${book}/workspace`)
    const ids = sources.map(source => source.source_id)
    assert.deepEqual(workspace.sources.map(source => source.id).sort(), [...ids].sort())
    await configure(request, config)
    const session = await request('POST', '/api/sessions', { notebook_id: book })
    const started = Date.now()
    const reply = await request('POST', '/api/chat', {
      session_id: session.id, message: item.question, source_ids: ids, mode: 'context',
    })
    entry.output = reply.message.content
    entry.usage = {
      prompt_tokens: reply.usage?.prompt_tokens ?? null, completion_tokens: reply.usage?.completion_tokens ?? null,
      latency_ms: Date.now() - started,
    }
    if (update) {
      await app.core.stop()
      const next = stageRevision(app.dataDir, sources[0], item.sources[0])
      reopened = await startCore(app.dataDir)
      request = reopened.core.request.bind(reopened.core)
      const current = await request('GET', `/api/sources/${sources[0].source_id}`)
      assert.equal(current.source.version_id, next)
      assert.equal(sha(current.content), item.sources[0].content_hash)
      entry.checks.after = { version_id: next, input_sha256: sha(current.content), method: 'sqlite_fixture_then_restart' }
    }
    const history = await request('GET', `/api/sessions/${session.id}`)
    const saved = history.messages.find(row => row.id === reply.message.id && row.role === 'assistant')
    assert.equal(saved.content, entry.output)
    assert.deepEqual(saved.citations, reply.message.citations)
    const references = await resolveCitations(request, book, saved, sources, update)
    const result = grade(item.expected, saved, sources)
    const citation = result.citation && references.every(row => row.valid)
    const passed = citation && result.conclusion
    Object.assign(entry.checks, {
      correct_citation: citation, correct_conclusion: result.conclusion, outcome: saved.answer_outcome?.kind,
      references, failure: passed ? null : 'Published answer did not meet the case contract',
    })
    entry.status = passed ? 'passed' : 'failed'
  } finally {
    try { await reopened?.cleanup() } finally { await app.cleanup() }
  }
}
