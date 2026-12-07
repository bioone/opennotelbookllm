import test from 'node:test'
import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import path from 'node:path'
import { startCore, mockProvider } from './fixtures.mjs'

test('podcast outline and multi-speaker audio stay inside the briefing', { timeout: 15_000 }, async () => {
  const app = await startCore()
  const provider = await mockProvider({ reply: body => {
    const system = body.messages[0].content
    if (system.startsWith('你是播客台词编辑')) {
      return JSON.stringify({ lines: [
        { speaker_id: 'speaker-host', text: '今天只核对简报里的测定。' },
        { speaker_id: 'speaker-researcher', text: '简报写了亲和力需要实验测定。' },
      ] })
    }
    return '## 提纲\n只讨论简报中的亲和力测定。'
  } })
  try {
    const request = app.core.request.bind(app.core)
    const unlocked = await request('POST', '/api/credentials/decrypt', { passphrase: 'test-passphrase', values: ['sk-plain-legacy'] })
    assert.deepEqual(unlocked.values, ['sk-plain-legacy'])
    await assert.rejects(request('POST', '/api/credentials/decrypt', { passphrase: 'test-passphrase', values: ['pbkdf2v1:aGk='] }))
    await request('POST', '/api/providers', {
      name: 'Podcast fixture', kind: 'openai', base_url: provider.base_url,
      chat_model: 'fixture-chat', embedding_model: '', is_default: true, api_key: 'podcast-key',
    })
    const book = await request('POST', '/api/notebooks', { name: '播客课题' })
    const speakers = await request('GET', '/api/podcasts/speakers')
    assert.deepEqual(speakers.map(item => item.name), ['主持人', '研究员', '评论员'])
    const episode = await request('POST', `/api/notebooks/${book.id}/podcasts`, {
      title: '亲和力怎么核对',
      briefing: '简报只写了亲和力需要实验测定。',
      speaker_ids: ['speaker-host', 'speaker-researcher'],
    })
    assert.equal(episode.status, 'outlined')
    assert.equal(episode.has_audio, false)
    assert.match(episode.outline, /亲和力测定/)
    const voiced = await request('POST', `/api/notebooks/${book.id}/podcasts/${episode.id}/speak`, {})
    assert.equal(voiced.status, 'voiced')
    assert.equal(voiced.has_audio, true)
    const audio = await readFile(path.join(app.dataDir, 'assets', 'podcasts', `${episode.id}.mp3`))
    assert.equal(audio.includes(Buffer.from('fake-podcast-audio')), true)
    const sent = provider.calls.map(call => JSON.stringify(call.body)).join('\n')
    assert.match(sent, /简报只写了亲和力需要实验测定/)
    assert.equal(provider.calls.filter(call => call.path.endsWith('/audio/speech')).length, 2)
  } finally {
    await provider.close()
    await app.cleanup()
  }
})
