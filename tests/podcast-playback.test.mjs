import test from 'node:test'
import assert from 'node:assert/strict'
import { startCore, mockProvider, waitForJob } from './fixtures.mjs'

const INTERRUPT_MS = 2_500

async function voicedEpisode(request, bookId, provider) {
  await request('POST', '/api/providers', {
    name: 'Playback fixture', kind: 'openai', base_url: provider.base_url,
    chat_model: 'fixture-chat', embedding_model: '', is_default: true, api_key: 'podcast-key',
  })
  const episode = await request('POST', `/api/notebooks/${bookId}/podcasts`, {
    title: '插话实验',
    briefing: '简报只写了亲和力需要实验测定。',
    speaker_ids: ['speaker-host', 'speaker-researcher'],
  })
  const speak = await waitForJob(request, await request('POST', `/api/notebooks/${bookId}/podcasts/${episode.id}/speak`, {}))
  assert.equal(speak.status, 'completed')
  const voice = await waitForJob(request, await request('POST', `/api/notebooks/${bookId}/podcasts/${episode.id}/voice`, {}))
  assert.equal(voice.status, 'completed')
  const [voiced] = await request('GET', `/api/notebooks/${bookId}/podcasts`)
  assert.equal(voiced.status, 'voiced')
  assert.equal(voiced.lines.length, 2)
  return voiced
}

test('T18-A: interrupting at a fixed millisecond answers with the active line evidence and resumes the same position', { timeout: 25_000 }, async () => {
  const app = await startCore()
  const provider = await mockProvider({
    reply: async body => {
      const system = body.messages[0]?.content ?? ''
      if (system.includes('播客互动主持人')) {
        return '简报写明亲和力需要实验测定，不能跳过实验。[依据] 亲和力需要实验测定'
      }
      if (system.startsWith('你是播客台词编辑')) {
        const prompt = body.messages.at(-1).content
        const lines = [{ speaker_id: 'speaker-host', text: '第一句核对测定。', evidence_excerpt: '亲和力需要实验测定' }]
        if (prompt.includes('speaker-researcher')) {
          lines.push({ speaker_id: 'speaker-researcher', text: '第二句强调实验。', evidence_excerpt: '亲和力需要实验测定' })
        }
        return JSON.stringify({ lines })
      }
      return '## 提纲\n核对亲和力测定。'
    },
  })
  try {
    const request = app.core.request.bind(app.core)
    const book = await request('POST', '/api/notebooks', { name: '播客插话' })
    const episode = await voicedEpisode(request, book.id, provider)
    const path = `/api/notebooks/${book.id}/podcasts/${episode.id}`
    const paused = await request('POST', `${path}/playback/interrupt`, {
      position_ms: INTERRUPT_MS,
      question: '第二句在强调什么？',
    })
    assert.equal(paused.resume_position_ms, INTERRUPT_MS)
    assert.equal(paused.line_position, 1)
    assert.match(paused.answer, /亲和力需要实验测定/)
    assert.equal(paused.evidence_excerpt, '亲和力需要实验测定')
    assert.equal(paused.playback.status, 'paused')
    assert.equal(paused.playback.position_ms, INTERRUPT_MS)
    const kinds = paused.playback.events.map(event => event.kind)
    assert.deepEqual(kinds, ['interrupt', 'answer'])

    await app.core.stop()
    const reopened = await startCore(app.dataDir)
    try {
      const read = reopened.core.request.bind(reopened.core)
      const playback = await read('GET', `${path}/playback`)
      assert.equal(playback.position_ms, INTERRUPT_MS)
      assert.equal(playback.status, 'paused')
      assert.deepEqual(playback.events.map(event => event.kind), ['interrupt', 'answer'])

      const resumed = await read('POST', `${path}/playback/resume`, {})
      assert.equal(resumed.position_ms, INTERRUPT_MS)
      assert.equal(resumed.playback.status, 'playing')
      assert.deepEqual(resumed.playback.events.map(event => event.kind), ['interrupt', 'answer', 'resume'])
      assert.equal(resumed.playback.events[2].position_ms, INTERRUPT_MS)
    } finally { await reopened.cleanup() }
  } finally {
    await provider.close()
    await app.cleanup()
  }
})