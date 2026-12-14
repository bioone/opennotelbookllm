// R3-T17: the desktop podcast entry must let a reviewer read the grounded
// lines, edit a single line through the PATCH route, and see the cache and
// stale-scope semantics the API exposes. Only the edited line is synthesized
// again (the others reuse their content-addressed clip), and after the source
// parse version moves the server's 409 refusal must be shown while the old
// complete episode stays playable.
import assert from 'node:assert/strict'
import { createRequire } from 'node:module'
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { DatabaseSync } from 'node:sqlite'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { _electron as electron } from 'playwright'
import { wav } from './audio-fixtures.mjs'
import { binary, electronEnv, mockProvider, root, startCore, waitForJob } from './fixtures.mjs'

const require = createRequire(import.meta.url)
const bookName = '台词编辑验收'
const episodeTitle = '三段证据节目'
const sourceTitles = ['选源资料甲', '选源资料乙']
const quotes = ['第一段证据标记甲。', '第二段证据标记乙。', '第三段证据标记丙。']
// One source per evidence quote group, so the scope markers map to real chunks.
const groups = [[0, 1], [2]]
const scriptLines = [
  { speaker_id: 'speaker-host', text: 'A 段先核对第一段证据。', evidence_excerpt: quotes[0] },
  { speaker_id: 'speaker-researcher', text: 'B 段再核对第二段证据。', evidence_excerpt: quotes[1] },
  { speaker_id: 'speaker-host', text: 'C 段收束第三段证据。', evidence_excerpt: quotes[2] },
]
const editedB = 'B 段改过的台词，仍然核对第二段证据。'

const area = await mkdtemp(path.join(tmpdir(), 'on-podcast-lines-ui-'))
const dataDir = path.join(area, 'workspace')

// A per-text tone so a changed line produces different PCM; the marker text
// makes the speech provider fail for one line only.
function toneFor(body) {
  const input = String(body.input ?? '')
  if (input.includes('触发失败')) throw new Error('fixture speech failure')
  let sum = 0
  for (const ch of input) sum = (sum + ch.codePointAt(0)) % 500
  return wav(48_000, 24_000, 240 + sum)
}

const provider = await mockProvider({
  reply: body => String(body.messages[0].content).startsWith('你是播客台词编辑')
    ? JSON.stringify({ lines: scriptLines })
    : '## 提纲\n依次核对三段证据。',
  speechAudio: toneFor,
})

let app
try {
  let book, episode, sourceIds, chunkIds
  {
    const seed = await startCore(dataDir)
    try {
      const request = seed.core.request.bind(seed.core)
      await request('POST', '/api/providers', {
        name: '台词编辑测试模型', kind: 'openai', base_url: provider.base_url,
        chat_model: 'fixture-chat', embedding_model: '', is_default: true,
      })
      book = await request('POST', '/api/notebooks', { name: bookName })
      sourceIds = []
      for (const [index, group] of groups.entries()) {
        const source = await request('POST', '/api/sources', {
          notebook_id: book.id, title: sourceTitles[index], kind: 'text',
          content: '观测原文。' + group.map(quote => quotes[quote]).join(''),
        })
        sourceIds.push(source.id)
      }
      episode = await request('POST', `/api/notebooks/${book.id}/podcasts`, {
        title: episodeTitle, briefing: '请依次核对三段证据。',
        speaker_ids: ['speaker-host', 'speaker-researcher'], source_ids: sourceIds,
      })
      assert.equal(episode.sources.length, 2)
      const spoken = await waitForJob(request, await request('POST', `/api/notebooks/${book.id}/podcasts/${episode.id}/speak`, {}))
      assert.equal(spoken.status, 'completed', spoken.error || JSON.stringify(spoken))
      chunkIds = []
      for (const [index, group] of groups.entries()) {
        const stored = await request('GET', `/api/sources/${sourceIds[index]}`)
        for (const quoteIndex of group) {
          const chunk = stored.chunks.find(item => item.content.includes(quotes[quoteIndex]))
          assert.ok(chunk, `the source chunk contains quote ${quoteIndex}`)
          chunkIds[quoteIndex] = chunk.id
        }
      }
      const [draft] = await request('GET', `/api/notebooks/${book.id}/podcasts`)
      assert.equal(draft.lines.length, 3)
      assert.deepEqual(draft.lines.map(line => line.text), scriptLines.map(line => line.text))
    } finally { await seed.cleanup() }
  }

  const args = [path.join(root, 'tests/electron-harness.cjs')]
  if (process.platform === 'linux' && !process.env.DISPLAY) args.unshift('--headless')
  if (process.getuid?.() === 0) args.unshift('--no-sandbox')
  app = await electron.launch({
    executablePath: require('electron'), args,
    env: electronEnv({ ON_DATA_DIR: dataDir, ON_CORE_BIN: binary }), timeout: 30_000,
  })
  const page = await app.firstWindow()
  page.setDefaultTimeout(15_000)
  await page.waitForURL('notebook://app/index.html')
  await page.getByTitle(bookName, { exact: true }).click()
  await page.getByRole('button', { name: '播客提纲', exact: true }).click()

  const studio = () => page.getByRole('dialog', { name: '播客提纲' })
  const article = () => studio().locator(`article[data-episode-id="${episode.id}"]`)
  const episodesPath = `/api/notebooks/${book.id}/podcasts`
  const read = route => page.evaluate(url => window.notebook.request('GET', url), route)
  const speechCalls = () => provider.calls.filter(call => call.path.endsWith('/audio/speech')).length
  const line = position => article().locator(`[data-line-position="${position}"]`)

  async function speechJob() {
    const list = await read(episodesPath)
    return list.find(item => item.id === episode.id).speech_job
  }
  async function waitForNewSpeechJob(previousId) {
    const deadline = Date.now() + 30_000
    for (;;) {
      const job = await speechJob()
      if (job && job.id !== previousId && ['completed', 'failed', 'cancelled'].includes(job.status)) return job
      if (Date.now() >= deadline) throw new Error(`podcast voice job did not finish: ${JSON.stringify(job)}`)
      await delay(200)
    }
  }

  // 1. The frozen scope and every line's evidence marker are visible.
  await article().waitFor()
  await article().locator('[data-scope-marker]').first().waitFor()
  assert.equal(await article().locator('[data-scope-marker]').allInnerTexts().then(texts => texts.join('|')), sourceTitles.join('|'))
  assert.equal(await article().locator('[data-source-id]').count(), 2)
  assert.equal(await article().locator('[data-line-position]').count(), 3)
  for (const [index, expected] of scriptLines.entries()) {
    const node = line(index)
    assert.equal(await node.locator('[data-evidence-id]').getAttribute('data-evidence-id'), chunkIds[index])
    assert.ok((await node.innerText()).includes(expected.text), `line ${index} text is listed`)
    assert.ok((await node.innerText()).includes(expected.evidence_excerpt), `line ${index} evidence is listed`)
  }
  console.log('PASS the episode lists its three lines with frozen scope sources and per-line evidence markers')

  // 2. First synthesis sends every line; the receipt reports 3 TTS requests.
  const scriptJob = await speechJob()
  await article().getByRole('button', { name: '确认台词并合成', exact: true }).click()
  const firstVoice = await waitForNewSpeechJob(scriptJob.id)
  assert.equal(firstVoice.status, 'completed', JSON.stringify(firstVoice))
  assert.equal(speechCalls(), 3)
  assert.equal(firstVoice.result.tts_requests, 3)
  const firstEpisode = (await read(episodesPath)).find(item => item.id === episode.id)
  const firstTimeline = firstEpisode.timeline_id
  const summary = article().locator('[data-tts-requests]')
  await summary.waitFor()
  assert.equal(await summary.getAttribute('data-tts-requests'), '3')
  assert.match(await summary.innerText(), /全部 3 段/)
  console.log('PASS the first synthesis sends all three lines and the UI reports 3 TTS requests')

  // 3. Editing line B saves through PATCH and returns the episode to review.
  await line(1).getByRole('button', { name: '编辑', exact: true }).click()
  await line(1).getByLabel('第 2 句台词').fill(editedB)
  await line(1).getByRole('button', { name: '保存', exact: true }).click()
  await line(1).locator('[data-line-text]').filter({ hasText: editedB }).waitFor()
  const editedEpisode = (await read(episodesPath)).find(item => item.id === episode.id)
  assert.equal(editedEpisode.status, 'needs_review')
  assert.deepEqual(editedEpisode.lines.map(item => item.text), [scriptLines[0].text, editedB, scriptLines[2].text])
  assert.equal(await line(0).locator('[data-line-text]').innerText(), scriptLines[0].text)
  assert.equal(await line(2).locator('[data-line-text]').innerText(), scriptLines[2].text)
  console.log('PASS editing one line saves it and leaves the other two lines byte-identical')

  // 4. The second synthesis sends only the edited line and the UI reports the
  //    cached reuse from the receipt, not from an invented per-line field.
  const beforeSecond = speechCalls()
  await article().getByRole('button', { name: '确认台词并合成', exact: true }).click()
  const secondVoice = await waitForNewSpeechJob(editedEpisode.speech_job.id)
  assert.equal(secondVoice.status, 'completed', secondVoice.error || JSON.stringify(secondVoice))
  assert.equal(speechCalls(), beforeSecond + 1, 'only the edited line is sent to the speech provider')
  assert.equal(secondVoice.result.tts_requests, 1)
  const secondEpisode = (await read(episodesPath)).find(item => item.id === episode.id)
  assert.notEqual(secondEpisode.timeline_id, firstTimeline)
  await page.waitForFunction(() => document.querySelector('[data-tts-requests]')?.getAttribute('data-tts-requests') === '1')
  assert.equal(await summary.getAttribute('data-tts-total'), '3')
  assert.match(await summary.innerText(), /1 段台词/)
  assert.match(await summary.innerText(), /2 段复用/)
  assert.equal(await line(0).locator('[data-line-text]').innerText(), scriptLines[0].text)
  assert.equal(await line(2).locator('[data-line-text]').innerText(), scriptLines[2].text)
  console.log('PASS only the edited line is re-synthesized; the UI reports 1 sent and 2 reused cached clips')

  // 5. A speech failure keeps the previously published episode visible,
  //    playable and byte-identical on disk.
  const failText = '触发失败的第三段台词。'
  await line(2).getByRole('button', { name: '编辑', exact: true }).click()
  await line(2).getByLabel('第 3 句台词').fill(failText)
  await line(2).getByRole('button', { name: '保存', exact: true }).click()
  await line(2).locator('[data-line-text]').filter({ hasText: failText }).waitFor()
  const guardedEpisode = (await read(episodesPath)).find(item => item.id === episode.id)
  const guardedTimeline = guardedEpisode.timeline_id
  const guardedAudio = await readFile(path.join(dataDir, 'assets', 'podcasts', `${guardedTimeline}.wav`))
  const beforeFailure = speechCalls()
  await article().getByRole('button', { name: '确认台词并合成', exact: true }).click()
  const failed = await waitForNewSpeechJob(guardedEpisode.speech_job.id)
  assert.equal(failed.status, 'failed')
  assert.equal(speechCalls(), beforeFailure + 1, 'only the changed line was attempted')
  const keptEpisode = (await read(episodesPath)).find(item => item.id === episode.id)
  assert.equal(keptEpisode.has_audio, true)
  assert.equal(keptEpisode.timeline_id, guardedTimeline)
  assert.deepEqual(await readFile(path.join(dataDir, 'assets', 'podcasts', `${guardedTimeline}.wav`)), guardedAudio)
  assert.ok(await article().getByRole('button', { name: '播放', exact: true }).isVisible())
  await article().getByRole('alert').filter({ hasText: /播客任务未完成|合成失败/ }).first().waitFor()
  console.log('PASS a failed synthesis keeps the previous complete episode visible and playable')

  // 6. The source parse version moves: the save is written against the stale
  //    scope, and the refused synthesis shows the server's 409 message while
  //    the old episode stays on screen.
  const dbPath = path.join(dataDir, 'notebook.sqlite3')
  for (let attempt = 0; ; attempt += 1) {
    try {
      const db = new DatabaseSync(dbPath)
      try { db.prepare('UPDATE sources SET version_id=? WHERE id=?').run('moved-lines-version', sourceIds[0]) }
      finally { db.close() }
      break
    } catch (error) {
      if (attempt >= 9) throw error
      await delay(150)
    }
  }
  const staleText = '旧版本上改的第三段台词。'
  await line(2).getByRole('button', { name: '编辑', exact: true }).click()
  await line(2).getByLabel('第 3 句台词').fill(staleText)
  await line(2).getByRole('button', { name: '保存', exact: true }).click()
  await line(2).locator('[data-line-text]').filter({ hasText: staleText }).waitFor()
  await article().locator('[data-scope-stale]').waitFor()
  assert.match(await article().locator('[data-scope-stale]').innerText(), /来源资料版本已变化/)
  const beforeStale = speechCalls()
  await article().getByRole('button', { name: '确认台词并合成', exact: true }).click()
  const conflict = article().locator('[data-stale-conflict]')
  await conflict.waitFor()
  assert.match(await conflict.innerText(), /来源资料版本已变化/)
  assert.match(await conflict.innerText(), /重新审阅台词后再合成/)
  assert.equal(speechCalls(), beforeStale, 'a stale episode never reaches the speech provider')
  const finalEpisode = (await read(episodesPath)).find(item => item.id === episode.id)
  assert.equal(finalEpisode.has_audio, true)
  assert.equal(finalEpisode.timeline_id, guardedTimeline)
  assert.ok(await article().getByRole('button', { name: '播放', exact: true }).isVisible())
  console.log('PASS a save against a moved source version warns stale and the refused synthesis shows the 409 message; the old episode stays visible')
  console.log('PASS podcast line editing UI: scope markers, single-line edit, per-line clip reuse, stale 409, failure fallback')
} catch (error) {
  const page = app?.windows()[0]
  if (page) console.error((await page.getByRole('dialog').allInnerTexts().catch(() => [])).join('\n'))
  throw error
} finally {
  try { await app?.close() } finally {
    await provider.close()
    await rm(area, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 })
  }
}
