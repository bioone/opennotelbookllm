import assert from 'node:assert/strict'
import test from 'node:test'
import { setTimeout as delay } from 'node:timers/promises'
import { readFile } from 'node:fs/promises'
import path from 'node:path'
import { mockProvider, startCore } from './fixtures.mjs'

const sessions = (nb, source) => `/api/notebooks/${nb.id}/sources/${source.id}/chat/sessions`

async function seed(core) {
  const request = (method, url, body) => core.request(method, url, body)
  const notebook = await request('POST', '/api/notebooks', { name: 'Tide stations' })
  const foreign = await request('POST', '/api/notebooks', { name: 'Unlinked notebook' })
  const add = (title, content) => request('POST', '/api/sources', { notebook_id: notebook.id, kind: 'text', title, content })
  const first = await add('Tide gauge', 'ONLY_THIS_GAUGE checks sea level at noon.')
  const other = await add('Weather station', 'OTHER_STATION measures humidity.')
  return { request, notebook, foreign, first, other, add }
}

function useProvider(request, provider, extra = {}) {
  return request('POST', '/api/providers', { name: 'Fixture', kind: 'openai', base_url: provider.base_url, chat_model: 'fixture-chat', ...extra })
}

test('source sessions are independently managed and require a linked source', { timeout: 15_000 }, async () => {
  const app = await startCore()
  try {
    const { request, notebook, foreign, first, other } = await seed(app.core)
    const url = sessions(notebook, first)
    assert.deepEqual(await request('GET', url), [])
    const a = await request('POST', url, { title: 'Calibration' })
    const b = await request('POST', url, {})
    assert.notEqual(a.id, b.id)
    assert.equal(a.source_id, first.id)
    assert.equal((await request('PATCH', `${url}/${a.id}`, { title: 'Recalibration' })).title, 'Recalibration')
    assert.deepEqual((await request('GET', `${url}/${a.id}`)).turns, [])
    assert.equal((await request('GET', url)).length, 2)
    assert.deepEqual(await request('GET', sessions(notebook, other)), [])
    await assert.rejects(request('GET', `/api/sessions/${a.id}`), /不存在/)
    await assert.rejects(request('GET', `${sessions(notebook, other)}/${a.id}`), /不存在/)
    await assert.rejects(request('GET', sessions(foreign, first)), /关联/)
    await assert.rejects(request('POST', sessions(foreign, first), {}), /关联/)
    await assert.rejects(request('POST', url, { source_id: other.id }), /只接受/)
    await assert.rejects(request('PATCH', `${url}/${a.id}`, { title: '   ' }), /title/)
    assert.deepEqual((await request('GET', `/api/notebooks/${notebook.id}/workspace`)).sessions, [])
    await request('DELETE', `${url}/${b.id}`)
    await assert.rejects(request('GET', `${url}/${b.id}`), /不存在/)
    assert.deepEqual((await request('GET', url)).map(s => s.id), [a.id])
  } finally { await app.cleanup() }
})

test('source chat cites only the linked original and insights within the selected model budget', { timeout: 20_000 }, async () => {
  const app = await startCore()
  const provider = await mockProvider({ reply: body => {
    const prompt = body.messages.at(-1).content
    if (body.messages[0].content.includes('你是资料分析助手')) return prompt.includes('OTHER_STATION') ? 'FOREIGN_INSIGHT_SENTINEL' : 'LOCAL_INSIGHT_SENTINEL'
    if (prompt.endsWith('Bad evidence label')) return 'Incorrect [999]'
    if (prompt.endsWith('Not in this source')) return 'There is not enough evidence.'
    return `Answer ${prompt.includes('[2] INSIGHT:') ? '[1][2]' : '[1]'}`
  } })
  let reopened
  try {
    const { request, notebook, foreign, other, add } = await seed(app.core)
    const text = `LONG_GAUGE_PREFIX ${'潮🌊'.repeat(1500)} OMITTED_TAIL`
    const source = await add('Long tide gauge', text)
    await useProvider(request, provider)
    const alternate = await useProvider(request, provider, { chat_model: 'small-window', source_chat_context_tokens: 4096 })
    const note = await request('POST', '/api/notes', { notebook_id: notebook.id, title: 'Private notebook note', content: 'NOTE_OUTSIDE_SOURCE_CHAT' })
    const notebookChat = await request('POST', '/api/sessions', { notebook_id: notebook.id })
    await request('POST', '/api/chat', { session_id: notebookChat.id, message: 'NOTEBOOK_CHAT_ONLY', mode: 'context', source_ids: [other.id], note_ids: [note.id] })
    const template = await request('POST', '/api/transformations', { name: 'Inspection', prompt: 'Extract evidence.' })
    for (const s of [source, other]) {
      let job = await request('POST', `/api/notebooks/${notebook.id}/sources/${s.id}/insights`, { transformation_id: template.id })
      while (['queued', 'running'].includes(job.status)) {
        await delay(25)
        job = await request('GET', `/api/jobs/${job.id}`)
      }
      assert.equal(job.status, 'completed', job.error)
    }
    const url = sessions(notebook, source)
    const active = await request('POST', url, { title: 'Gauges', provider_id: alternate.id })
    const empty = await request('POST', url, { title: 'Later' })
    const ask = (message, more = {}) => request('POST', `${url}/${active.id}/messages`, { message, ...more })
    const before = provider.calls.length
    await assert.rejects(request('POST', `${sessions(foreign, source)}/${active.id}/messages`, { message: 'Unlinked' }), /关联/)
    await assert.rejects(request('POST', `${sessions(notebook, other)}/${active.id}/messages`, { message: 'Wrong source' }), /不存在/)
    await assert.rejects(ask('Try introducing other context', { source_ids: [other.id] }), /只接受/)
    assert.equal(provider.calls.length, before)
    const { turn } = await ask('How was this calibrated?')
    assert.equal(turn.context_truncated, true)
    const payload = provider.calls.at(-1).body
    const prompt = payload.messages.at(-1).content
    assert.equal(payload.model, 'small-window')
    assert.equal(payload.max_tokens, 1024)
    assert(Buffer.byteLength(payload.messages.map(m => m.content).join('')) + payload.max_tokens < 4096)
    assert.match(prompt, /LONG_GAUGE_PREFIX/)
    assert.match(prompt, /LOCAL_INSIGHT_SENTINEL/)
    assert.match(prompt, /截断/)
    assert.doesNotMatch(JSON.stringify(payload), /OMITTED_TAIL|OTHER_STATION|FOREIGN_INSIGHT_SENTINEL|NOTE_OUTSIDE_SOURCE_CHAT|NOTEBOOK_CHAT_ONLY/)
    assert.deepEqual(turn.citations.map(c => c.kind), ['source_excerpt', 'insight'])
    assert(turn.citations.every(c => c.source_id === source.id))
    assert(text.startsWith(turn.citations[0].content))
    assert(!turn.citations[0].content.includes('\uFFFD'))
    await assert.rejects(ask('x'.repeat(4096)), /预算/)
    await assert.rejects(ask('FAIL_PROVIDER'), /认证失败/)
    await assert.rejects(ask('Bad evidence label'), /不在提供的证据中/)
    assert.equal((await request('GET', `${url}/${active.id}`)).turns.length, 1)
    assert.deepEqual((await request('GET', `${url}/${empty.id}`)).turns, [])

    await app.core.stop()
    reopened = await startCore(app.dataDir)
    const sessionUrl = `${url}/${active.id}`
    assert.deepEqual((await reopened.core.request('GET', sessionUrl)).turns, [turn])
    await reopened.core.request('POST', `${sessionUrl}/messages`, { message: 'What did I ask before?' })
    assert(provider.calls.at(-1).body.messages.some(m => m.content === 'How was this calibrated?'))
    await reopened.core.request('PATCH', sessionUrl, { provider_id: null })
    await reopened.core.request('POST', `${sessionUrl}/messages`, { message: 'Try default window' })
    assert.equal(provider.calls.at(-1).body.model, 'fixture-chat')
    assert(!provider.calls.at(-1).body.messages.some(m => m.role === 'assistant'), 'a different evidence slice must not replay old turns')
    const unsupported = await reopened.core.request('POST', `${sessionUrl}/messages`, { message: 'Not in this source' })
    assert.deepEqual(unsupported.turn.citations, [])
  } finally { await reopened?.cleanup(); await app.cleanup(); await provider.close() }
})

test('a completed source-chat transcript restores transactionally, and a plain reply carries the unverified marker', { timeout: 30_000 }, async () => {
  const app = await startCore(), clean = await startCore()
  const provider = await mockProvider({ reply: () => 'Backup answer [1]' })
  try {
    const { request, notebook, add } = await seed(app.core)
    const legacy = await request('GET', `/api/notebooks/${notebook.id}/export`)
    assert.equal(legacy.version, 2)
    await clean.core.request('POST', '/api/import', { bundle: legacy })
    const text = `cliff measurement ${'山🌊'.repeat(8000)} SOURCE_BACKUP_TAIL`
    const source = await add('Cliff station', text)
    const config = await useProvider(request, provider, { source_chat_context_tokens: 100_000, api_key: 'FIXTURE-NOT-A-REAL-CREDENTIAL' })
    const url = sessions(notebook, source)
    const active = await request('POST', url, { title: 'Cliff chat', provider_id: config.id })
    const { turn } = await request('POST', `${url}/${active.id}/messages`, { message: 'Cliff reading?' })
    // R2-T10: an oversized document is read where the question points; the
    // citations are the passages that were sent, not a whole-document blob.
    assert.equal(turn.context_truncated, true)
    assert.ok(turn.citations.length >= 1)
    assert.ok(turn.citations.every(item => Buffer.byteLength(item.content) <= 5_000))
    assert.ok(turn.citations[0].content.includes('cliff measurement'))
    // A plain-text reply carries the unverified marker, so the bundle is v16.
    assert.equal(turn.answer_outcome, 'legacy_unverified')
    const bundle = await request('GET', `/api/notebooks/${notebook.id}/export`)
    assert.equal(bundle.version, 16)
    const saved = bundle.sources.find(s => s.source.id === source.id).chat_sessions[0]
    assert.equal(saved.id, active.id)
    assert.deepEqual(saved.turns, [turn])
    assert.doesNotMatch(JSON.stringify(bundle), /FIXTURE-NOT-A-REAL-CREDENTIAL|provider_id|evidence_scope|source_chat_context_tokens/)

    // A local preference change must not make an otherwise identical transcript conflict.
    await delay(10)
    await request('PATCH', `${url}/${active.id}`, { provider_id: null })
    await request('POST', '/api/import', { bundle })

    const restore = data => clean.core.request('POST', '/api/import', { bundle: data })
    const restored = await restore(bundle)
    await restore(bundle)
    const ws = await clean.core.request('GET', `/api/notebooks/${restored.id}/workspace`)
    assert.deepEqual(ws.sessions, [])
    const mapped = ws.sources.find(s => s.title === source.title)
    assert.notEqual(mapped.id, source.id)
    const mappedUrl = sessions(restored, mapped)
    assert.deepEqual((await clean.core.request('GET', mappedUrl)).map(s => s.id), [active.id])
    const detail = await clean.core.request('GET', `${mappedUrl}/${active.id}`)
    assert.equal(detail.session.provider_id, null)
    // The passage locator is rebound to the restored source's own chunk; the
    // quoted snapshot and its position are the identity that must survive.
    const withoutChunk = citation => { const { chunk_id, ...rest } = citation; return rest }
    assert.deepEqual(
      detail.turns.map(item => ({ ...item, citations: item.citations.map(citation => ({ ...withoutChunk(citation), source_id: mapped.id })) })),
      [{ ...turn, citations: turn.citations.map(citation => ({ ...withoutChunk(citation), source_id: mapped.id })) }],
    )
    assert.ok(detail.turns[0].citations[0].chunk_id, 'the restored citation names its passage in the restored source')

    const before = await clean.core.request('GET', '/api/notebooks')
    const tampered = structuredClone(bundle)
    tampered.sources.find(s => s.source.id === source.id).chat_sessions[0].turns[0].citations[0].source_id = ws.sources[0].id
    await assert.rejects(restore(tampered), /引用/)
    const conflict = structuredClone(bundle)
    conflict.sources.find(s => s.source.id === source.id).chat_sessions[0].title = 'Not the same session'
    await assert.rejects(restore(conflict), /会话.*冲突/)
    assert.deepEqual(await clean.core.request('GET', '/api/notebooks'), before)
    await useProvider((...args) => clean.core.request(...args), provider, { source_chat_context_tokens: 100_000 })
    await clean.core.request('POST', `${mappedUrl}/${active.id}/messages`, { message: 'A new question' })
    assert(!provider.calls.at(-1).body.messages.some(m => m.role === 'assistant'))

    const notebookChat = await request('POST', '/api/sessions', { notebook_id: notebook.id })
    await request('POST', '/api/chat', { session_id: notebookChat.id, source_ids: [source.id], message: 'cliff measurement' })
    await request('DELETE', `/api/notebooks/${notebook.id}/sources/${source.id}`)
    const unlinked = await request('GET', `/api/notebooks/${notebook.id}/export`)
    const citationOnly = unlinked.sources.find(s => s.source.id === source.id)
    assert(citationOnly && !citationOnly.linked && !Object.hasOwn(citationOnly, 'chat_sessions'))
    assert.equal(unlinked.version, 21)
    await app.core.stop()
    const sqlite = await readFile(path.join(app.dataDir, 'notebook.sqlite3'))
    assert(!sqlite.includes(Buffer.from('FIXTURE-NOT-A-REAL-CREDENTIAL')), 'SQLite must not contain provider credentials')
  } finally { await app.cleanup(); await clean.cleanup(); await provider.close() }
})

test('deleted or relinked sessions discard late responses; changed evidence blocks uncited history', { timeout: 20_000 }, async () => {
  const app = await startCore()
  let gate
  const provider = await mockProvider({ reply: async body => {
    if (body.messages[0].content.includes('你是资料分析助手')) return 'UNCITED_INSIGHT_SCOPE'
    const pause = gate
    if (pause) { pause.enter(); await pause.resume }
    return body.messages.at(-1).content.includes('UNCITED_INSIGHT_SCOPE') ? 'Historical UNCITED_INSIGHT_SCOPE [1]' : 'New answer [1]'
  } })
  async function changeWhileWaiting(ask, change, error) {
    const entered = Promise.withResolvers(), resume = Promise.withResolvers()
    gate = { enter: entered.resolve, resume: resume.promise, release: resume.resolve }
    const rejection = assert.rejects(ask(), error)
    try {
      await Promise.race([entered.promise, rejection.then(() => { throw new Error('Request did not reach fixture') })])
      await change()
    } finally { resume.resolve(); gate = undefined }
    await rejection
  }
  try {
    const { request, notebook, foreign, first } = await seed(app.core)
    await useProvider(request, provider)
    const template = await request('POST', '/api/transformations', { name: 'Gauge inspection', prompt: 'Extract facts.' })
    const insightsUrl = `/api/notebooks/${notebook.id}/sources/${first.id}/insights`
    let job = await request('POST', insightsUrl, { transformation_id: template.id })
    for (let i = 0; i < 200 && ['queued', 'running'].includes(job.status); i++) {
      await delay(25)
      job = await request('GET', `/api/jobs/${job.id}`)
    }
    assert.equal(job.status, 'completed', job.error)
    const [insight] = await request('GET', insightsUrl)
    const url = sessions(notebook, first)
    const session = await request('POST', url, {})
    const detail = `${url}/${session.id}`
    const ask = (message, location = detail) => request('POST', `${location}/messages`, { message })
    const { turn } = await ask('Gauge source?')
    assert.deepEqual(turn.citations.map(c => c.kind), ['source_excerpt'])
    assert.match(turn.answer, /UNCITED_INSIGHT_SCOPE/)
    await request('DELETE', `${insightsUrl}/${insight.id}`)
    await ask('Follow-up after removal?')
    assert.doesNotMatch(JSON.stringify(provider.calls.at(-1).body), /Gauge source\?|UNCITED_INSIGHT_SCOPE/)

    const link = `/api/notebooks/${notebook.id}/sources/${first.id}`
    await request('POST', `/api/notebooks/${foreign.id}/sources/${first.id}`, {})
    const shared = `${sessions(foreign, first)}/${session.id}`
    assert.equal((await request('GET', shared)).turns.length, 2)
    await changeWhileWaiting(() => ask('Old link pending'), async () => {
      await assert.rejects(ask('Same session, other notebook', shared), /正在生成/)
      await request('DELETE', link)
      await assert.rejects(request('GET', detail), /关联/)
      await request('POST', link, {})
    }, /关联或会话已改变/)
    assert.equal((await request('GET', detail)).turns.length, 2)
    await changeWhileWaiting(() => ask('Will be deleted'), () => request('DELETE', shared), /会话不存在/)
    assert.deepEqual(await request('GET', url), [])
  } finally { gate?.release(); await app.cleanup(); await provider.close() }
})

test('source chat insight snapshots survive backup after deletion without a false live target', { timeout: 20_000 }, async () => {
  const app = await startCore(), clean = await startCore()
  const provider = await mockProvider({ reply: body => body.messages[0].content.includes('你是资料分析助手')
    ? 'Historical gauge insight.' : 'This was an insight [2].' })
  try {
    const { request, notebook, first } = await seed(app.core)
    await useProvider(request, provider)
    const template = await request('POST', '/api/transformations', { name: 'Previous inspections', prompt: 'Check the gauge.' })
    const insightsUrl = `/api/notebooks/${notebook.id}/sources/${first.id}/insights`
    let job = await request('POST', insightsUrl, { transformation_id: template.id })
    for (let i = 0; i < 200 && ['queued', 'running'].includes(job.status); i++) {
      await delay(25)
      job = await request('GET', `/api/jobs/${job.id}`)
    }
    assert.equal(job.status, 'completed', job.error)
    const [insight] = await request('GET', insightsUrl)
    const url = sessions(notebook, first)
    const session = await request('POST', url, {})
    const { turn } = await request('POST', `${url}/${session.id}/messages`, { message: 'What did the insight say?' })
    assert.equal(turn.citations[0].insight_id, insight.id)
    const backup = () => request('GET', `/api/notebooks/${notebook.id}/export`)
    const live = await backup()
    await request('DELETE', `${insightsUrl}/${insight.id}`)
    const detached = await backup()
    const restore = bundle => clean.core.request('POST', '/api/import', { bundle })
    const tampered = structuredClone(detached)
    tampered.sources.find(s => s.source.id === first.id).chat_sessions[0].turns[0].citations[0].insight_id = 'invalid-insight-id'
    await assert.rejects(restore(tampered), /洞见引用 ID/)
    assert.deepEqual(await clean.core.request('GET', '/api/notebooks'), [])
    const nb = await restore(detached)
    const ws = await clean.core.request('GET', `/api/notebooks/${nb.id}/workspace`)
    const source = ws.sources.find(s => s.title === first.title)
    const history = await clean.core.request('GET', `${sessions(nb, source)}/${session.id}`)
    assert.deepEqual(history.turns[0].citations[0], { ...turn.citations[0], source_id: source.id })
    const restoredInsight = `/api/notebooks/${nb.id}/sources/${source.id}/insights/${insight.id}`
    await assert.rejects(clean.core.request('GET', restoredInsight), /不存在/)
    await restore(live)
    assert.equal((await clean.core.request('GET', restoredInsight)).content, insight.content)
  } finally { await app.cleanup(); await clean.cleanup(); await provider.close() }
})

// R2-T10. A single-source question must reach the passage it names, wherever
// that passage sits in a document too long for the window: the head, the
// middle or the tail. The source stays isolated (another source's same-word
// text never enters the prompt), and reading only part of the document is
// still reported as truncated rather than passed off as the whole.
test('R2-T10: a single-source question reaches the matching passage wherever it sits', { timeout: 60_000 }, async () => {
  const app = await startCore()
  const provider = await mockProvider({ reply: () => JSON.stringify({ outcome: 'insufficient', answer: '', evidence: [] }) })
  try {
    const { request, notebook, add } = await seed(app.core)
    const build = (language, position) => {
      // The filler must not contain the question's own words, or the ranking
      // could not tell the marker passage from the rest.
      const unit = language === 'en'
        ? 'Routine setup details and background notes for the station. '
        : '常规观测记录与背景说明。'
      const filler = unit.repeat(1200)
      const marker = language === 'en'
        ? 'The final calibration code is TAIL_7843.'
        : '最终校准代码 TAIL_中文_7843。'
      const half = Math.floor(filler.length / 2)
      if (position === 'head') return `${marker} ${filler}`
      if (position === 'middle') return `${filler.slice(0, half)}${marker}${filler.slice(half)}`
      return `${filler}${marker}`
    }
    const question = language => language === 'en' ? 'What is the final calibration code?' : '最终校准代码是什么？'
    for (const window of [4096, 8192]) {
      for (const language of ['en', 'zh']) {
        for (const position of ['head', 'middle', 'tail']) {
          const source = await add(`锚点 ${language} ${position}`, build(language, position))
          if (position === 'head') {
            await add('同名干扰', language === 'en' ? `${'The final calibration code is TAIL_7843.'.repeat(30)} OTHER_SOURCE_SENTINEL` : `${'最终校准代码 TAIL_中文_7843。'.repeat(30)} OTHER_SOURCE_SENTINEL`)
          }
          await request('PATCH', `/api/sources/${source.id}`, { title: `锚点 ${language} ${position}` })
          const config = await useProvider(request, provider, { source_chat_context_tokens: window })
          const url = sessions(notebook, source)
          const active = await request('POST', url, { title: `${language} ${position}`, provider_id: config.id })
          const { turn } = await request('POST', `${url}/${active.id}/messages`, { message: question(language) })
          const body = provider.calls.at(-1).body
          assert.ok(JSON.stringify(body.messages).includes(language === 'en' ? 'TAIL_7843' : 'TAIL_中文_7843'),
            `${language}/${position}@${window} must reach the model: ${JSON.stringify(body.messages.at(-1).content).slice(0, 200)}`)
          assert.ok(!JSON.stringify(body.messages).includes('OTHER_SOURCE_SENTINEL'), 'another source must stay out of the prompt')
          assert.equal(turn.context_truncated, true, 'a partially read document must report truncation')
        }
      }
    }
  } finally { await app.cleanup(); await provider.close() }
})
