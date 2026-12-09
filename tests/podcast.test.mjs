import test from 'node:test'
import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import path from 'node:path'
import { startCore, mockProvider, waitForJob } from './fixtures.mjs'

test('podcast synthesis uses durable receipts, handles cancellation and retry, and preserves unrelated audio', { timeout: 25_000 }, async () => {
  const app = await startCore()
  let pauseScript
  let failScript = false
  const gate = () => ({ started: Promise.withResolvers(), allow: Promise.withResolvers() })
  const provider = await mockProvider({ reply: async body => {
    const system = body.messages[0].content
    if (system.startsWith('你是播客台词编辑')) {
      if (pauseScript) {
        pauseScript.started.resolve()
        await pauseScript.allow.promise
      }
      if (failScript) throw new Error('fixture script failure')
      const prompt = body.messages.at(-1).content
      const lines = [{ speaker_id: 'speaker-host', text: '今天只核对简报里的测定。', evidence_excerpt: '亲和力需要实验测定' }]
      if (prompt.includes('speaker-researcher')) lines.push({ speaker_id: 'speaker-researcher', text: '简报写了亲和力需要实验测定。', evidence_excerpt: '亲和力需要实验测定' })
      return JSON.stringify({ lines })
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
    const speak = () => request('POST', `/api/notebooks/${book.id}/podcasts/${episode.id}/speak`, {})
    const voice = () => request('POST', `/api/notebooks/${book.id}/podcasts/${episode.id}/voice`, {})
    const script = await waitForJob(request, await speak())
    assert.equal(script.status, 'completed')
    assert.equal(provider.calls.filter(call => call.path.endsWith('/audio/speech')).length, 0)
    let [reviewed] = await request('GET', `/api/notebooks/${book.id}/podcasts`)
    assert.equal(reviewed.status, 'needs_review')
    assert.equal(reviewed.lines.length, 2)
    assert.deepEqual(reviewed.lines.map(line => line.evidence_id), ['briefing', 'briefing'])
    const receipt = await voice()
    assert.equal(receipt.kind, 'podcast_speech')
    assert.equal(receipt.status, 'queued')
    assert.equal((await waitForJob(request, receipt)).status, 'completed')
    const [voiced] = await request('GET', `/api/notebooks/${book.id}/podcasts`)
    assert.equal(voiced.status, 'voiced')
    assert.equal(voiced.has_audio, true)
    assert.equal(voiced.speech_job.id, receipt.id)
    assert.equal(voiced.audio_format, 'wav')
    assert.match(voiced.timeline_id, /^[0-9a-f-]{36}$/)
    const audioFile = path.join(app.dataDir, 'assets', 'podcasts', `${voiced.timeline_id}.wav`)
    const audio = await readFile(audioFile)
    assert.equal(audio.toString('ascii', 8, 12), 'WAVE')
    assert.equal(audio.readUInt32LE(40) / (audio.readUInt32LE(24) * 2), 4)
    const sent = provider.calls.map(call => JSON.stringify(call.body)).join('\n')
    assert.match(sent, /简报只写了亲和力需要实验测定/)
    assert.equal(provider.calls.filter(call => call.path.endsWith('/audio/speech')).length, 2)

    const other = await request('POST', '/api/notebooks', { name: '保留课题' })
    const kept = await request('POST', `/api/notebooks/${other.id}/podcasts`, {
      title: '保留节目', briefing: '保留原音频。亲和力需要实验测定。', speaker_ids: ['speaker-host'],
    })
    const keepJob = await request('POST', `/api/notebooks/${other.id}/podcasts/${kept.id}/speak`, {})
    assert.equal((await waitForJob(request, keepJob)).status, 'completed')
    const keepVoice = await request('POST', `/api/notebooks/${other.id}/podcasts/${kept.id}/voice`, {})
    assert.equal((await waitForJob(request, keepVoice)).status, 'completed')
    const [keepAudio] = await request('GET', `/api/notebooks/${other.id}/podcasts`)
    const keepFile = path.join(app.dataDir, 'assets', 'podcasts', `${keepAudio.timeline_id}.wav`)
    const keepBytes = await readFile(keepFile)

    pauseScript = gate()
    const pending = await speak()
    await pauseScript.started.promise
    assert.equal((await speak()).id, pending.id)
    assert.equal((await request('GET', `/api/notebooks/${book.id}/podcasts`))[0].speech_job.status, 'running')
    assert.equal((await request('POST', `/api/jobs/${pending.id}/cancel`, {})).status, 'cancelled')
    pauseScript.allow.resolve()
    pauseScript = undefined
    assert.deepEqual(await readFile(audioFile), audio)

    failScript = true
    const failed = await waitForJob(request, await speak())
    assert.equal(failed.status, 'failed')
    assert.equal(failed.retryable, true)
    failScript = false
    const retry = await request('POST', `/api/jobs/${failed.id}/retry`, {})
    assert.equal(retry.retry_of, failed.id)
    assert.equal((await waitForJob(request, retry)).status, 'completed')
    assert.equal((await request('GET', `/api/notebooks/${book.id}/podcasts`))[0].status, 'needs_review')

    pauseScript = gate()
    const late = await speak()
    await pauseScript.started.promise
    await request('DELETE', `/api/notebooks/${book.id}`)
    await assert.rejects(readFile(audioFile), {code:'ENOENT'})
    pauseScript.allow.resolve()
    assert.equal((await waitForJob(request, late)).status, 'cancelled')
    await assert.rejects(readFile(audioFile), {code:'ENOENT'})
    assert.deepEqual(await readFile(keepFile), keepBytes)
  } finally {
    pauseScript?.allow.resolve()
    await provider.close()
    await app.cleanup()
  }
})

test('T13-A: an invalid script is held for correction and never calls speech synthesis', { timeout: 20_000 }, async () => {
  const app = await startCore()
  const provider = await mockProvider({ reply: body => body.messages[0].content.startsWith('你是播客台词编辑') ? '不是 JSON' : '## 提纲' })
  try {
    const request = app.core.request.bind(app.core)
    await request('POST', '/api/providers', {
      name: 'Bad script', kind: 'openai', base_url: provider.base_url, chat_model: 'fixture-chat', is_default: true,
    })
    const book = await request('POST', '/api/notebooks', { name: '修正课题' })
    const episode = await request('POST', `/api/notebooks/${book.id}/podcasts`, {
      title: '需要修正', briefing: '只有简报。', speaker_ids: ['speaker-host', 'speaker-researcher'],
    })
    const job = await waitForJob(request, await request('POST', `/api/notebooks/${book.id}/podcasts/${episode.id}/speak`, {}))
    assert.equal(job.status, 'completed', job.error)
    const [saved] = await request('GET', `/api/notebooks/${book.id}/podcasts`)
    assert.equal(saved.status, 'needs_correction')
    assert.deepEqual(saved.lines, [])
    assert.equal(provider.calls.filter(call => call.path.endsWith('/audio/speech')).length, 0)
    const voice = await waitForJob(request, await request('POST', `/api/notebooks/${book.id}/podcasts/${episode.id}/voice`, {}))
    assert.equal(voice.status, 'failed')
    assert.match(voice.error, /确认已通过审阅/)
    assert.equal(provider.calls.filter(call => call.path.endsWith('/audio/speech')).length, 0)
  } finally {
    await provider.close()
    await app.cleanup()
  }
})
