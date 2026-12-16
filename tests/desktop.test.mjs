import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdir, mkdtemp, readdir, readFile, rename, writeFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { createRequire } from 'node:module'
import { EventEmitter } from 'node:events'
import { extractFile } from '../apps/desktop/electron/extract.mjs'
import { pdfFixture } from './pdf-fixture.mjs'
import { spawnSync } from 'node:child_process'
import { DatabaseSync } from 'node:sqlite'
import { binary, startCore } from './fixtures.mjs'
const require = createRequire(import.meta.url)
const policy = require('../apps/desktop/electron/policy.cjs')
const { validateRequest, trustedRenderer } = policy
const { KeyVault } = require('../apps/desktop/electron/key-vault.cjs')
const { createPodcastMicrophone } = require('../apps/desktop/electron/podcast-microphone.cjs')
const { createDesktopJobNotifications } = require('../apps/desktop/electron/desktop-job-notifications.cjs')
const { installWorkspace, recoverInterruptedRestore, assertBackupIdle } = require('../apps/desktop/electron/workspace-backup.cjs')

test('R3 M2: allow a single job event cursor and scoped review and usage actions', () => {
  const events = '/api/jobs/job-1/events'
  for (const suffix of ['', '?after_seq=0', '?after_seq=123456']) {
    assert.doesNotThrow(() => validateRequest('GET', events + suffix))
  }
  for (const suffix of ['?', '?after_seq=-1', '?after_seq=2.5', '?after_seq=', '?after_seq=0&after_seq=1', '?other=1', '?after_seq=0#x', '?after_seq=9007199254740992']) {
    assert.throws(() => validateRequest('GET', events + suffix))
  }
  assert.throws(() => validateRequest('GET', '/api/jobs/job-1/steps?after_seq=4'))
  assert.throws(() => validateRequest('POST', events + '?after_seq=1', {}))
  assert.doesNotThrow(() => validateRequest('POST', '/api/videos/v1/scenes/1/reviews', {}))
  assert.doesNotThrow(() => validateRequest('GET', '/api/jobs/job-1/usage'))
  assert.doesNotThrow(() => validateRequest('PATCH', '/api/notebooks/n1/usage', { request_limit: 5 }))
  assert.throws(() => validateRequest('PATCH', '/api/jobs/job-1/usage', {}))
})

test('backup refuses active desktop or core work before pausing the workspace', async () => {
  let checked = 0
  const request = async (method, url) => {
    assert.equal(method, 'GET')
    assert.equal(url, '/api/jobs/activity')
    checked++
    return { active: true }
  }
  await assert.rejects(assertBackupIdle(request, () => true), /后台任务正在进行/)
  assert.equal(checked, 0)
  await assert.rejects(assertBackupIdle(request, () => false), /后台任务正在进行/)
  assert.equal(checked, 1)
  await assertBackupIdle(async () => ({ active: false }), () => false)
})

test('native job notices are opt-in, generic, click-scoped and survive restarting the preference reader', async () => {
  const area = await mkdtemp(path.join(tmpdir(), 'on-desktop-job-notices-'))
  const preferenceFile = path.join(area, 'enabled')
  const id = '4c103fb0-3611-4322-8310-7aecaf21f65f'
  const notices = [], opened = []
  let claims = 0
  let canPoll = true
  class Notification extends EventEmitter {
    static isSupported() { return true }
    constructor(options) { super(); this.options = options }
    show() { notices.push(this) }
    close() { this.emit('close') }
  }
  const options = {
    Notification, preferenceFile, canPoll: () => canPoll, openJob: job => opened.push(job),
    claim: async () => {
      claims++
      return { notifications: [
        { job_id: id, status: 'completed', kind: 'artifact_generate', error: 'Private source excerpt' },
        { job_id: '/not-a-job', status: 'completed', kind: 'artifact_generate' },
      ] }
    },
  }
  const bridge = createDesktopJobNotifications(options)
  try {
    await bridge.refreshPreference()
    await bridge.poll()
    assert.equal(claims, 0)
    assert.equal(bridge.getEnabled(), false)
    assert.throws(() => bridge.setEnabled('true'), /通知设置/)
    assert.equal(await bridge.setEnabled(true), true)
    const reopened = createDesktopJobNotifications(options)
    await reopened.refreshPreference()
    assert.equal(reopened.getEnabled(), true)
    canPoll = false
    await reopened.poll()
    assert.equal(claims, 0)
    canPoll = true
    await reopened.poll()
    assert.equal(claims, 1)
    assert.equal(notices.length, 1)
    assert.match(notices[0].options.body, /工作室生成任务已完成/)
    assert.doesNotMatch(notices[0].options.body, /Private source excerpt/)
    notices[0].emit('click')
    assert.deepEqual(opened, [id])
    await reopened.poll()
    assert.equal(await reopened.setEnabled(false), false)
    notices[1].emit('click')
    assert.deepEqual(opened, [id], 'a stale OS notice cannot open a job after opt-out')
    await bridge.refreshPreference()
    assert.equal(bridge.getEnabled(), false)
  } finally { await rm(area, { recursive: true, force: true }) }
})

test('the renderer can schedule Studio work and read notices through exact routes', () => {
  const job = '4c103fb0-3611-4322-8310-7aecaf21f65f'
  const schedule = '/api/notebooks/test-book/artifacts/schedule'
  const read = `/api/jobs/${job}/notification/read`
  assert.doesNotThrow(() => validateRequest('POST', schedule, {}))
  assert.doesNotThrow(() => validateRequest('GET', '/api/jobs/notifications'))
  assert.doesNotThrow(() => validateRequest('POST', read, {}))
  for (const url of ['/api/jobs/notifications/desktop-claim', '/api/jobs/scheduler/pause', '/api/jobs/scheduler/resume']) {
    assert.throws(() => validateRequest('POST', url, {}))
  }
  assert.throws(() => validateRequest('GET', schedule))
  assert.throws(() => validateRequest('POST', `${read}?all=1`, {}))
})

test('workspace restore rolls back failed activation and repairs an interrupted swap', async () => {
  const area = await mkdtemp(path.join(tmpdir(), 'on-restore-rollback-'))
  const current = path.join(area, 'current')
  const incoming = path.join(area, 'incoming')
  const events = []
  try {
    await Promise.all([mkdir(current), mkdir(incoming)])
    await writeFile(path.join(current, 'notebook.sqlite3'), 'original')
    await writeFile(path.join(incoming, 'notebook.sqlite3'), 'restored')
    await assert.rejects(installWorkspace(current, incoming, {
      reopenRestored: async () => { throw new Error('fixture activation failure') },
      stopRestored: async () => { events.push('stop restored') },
      reopenPrevious: async () => { events.push('reopen previous') },
    }), /fixture activation failure/)
    assert.deepEqual(events, ['stop restored', 'reopen previous'])
    assert.equal(await readFile(path.join(current, 'notebook.sqlite3'), 'utf8'), 'original')
    assert.equal(await readFile(path.join(incoming, 'notebook.sqlite3'), 'utf8'), 'restored')

    await rename(current, `${current}.restore-previous`)
    await recoverInterruptedRestore(current)
    assert.equal(await readFile(path.join(current, 'notebook.sqlite3'), 'utf8'), 'original')

    // The second rename made the new files visible, but activation did not finish.
    await rename(current, `${current}.restore-previous`)
    await rename(incoming, current)
    await writeFile(`${current}.restore-state`, 'pending')
    await recoverInterruptedRestore(current)
    assert.equal(await readFile(path.join(current, 'notebook.sqlite3'), 'utf8'), 'original')
    const interrupted = (await readdir(area)).find(name => name.startsWith('current.interrupted-restore-'))
    assert.equal(await readFile(path.join(area, interrupted, 'workspace', 'notebook.sqlite3'), 'utf8'), 'restored')

    await rename(current, `${current}.restore-previous`)
    await mkdir(current)
    await writeFile(path.join(current, 'notebook.sqlite3'), 'activated workspace')
    await writeFile(`${current}.restore-state`, 'activated')
    await recoverInterruptedRestore(current)
    assert.equal(await readFile(path.join(current, 'notebook.sqlite3'), 'utf8'), 'activated workspace')
    const previous = (await readdir(area)).find(name => name.startsWith('current.before-restore-'))
    assert.equal(await readFile(path.join(area, previous, 'workspace', 'notebook.sqlite3'), 'utf8'), 'original')
  } finally { await rm(area, { recursive: true, force: true }) }
})

test('renderer bridge accepts only scoped API methods and rejects arbitrary URLs / traversal / oversize', () => {
  assert.equal(validateRequest('GET', '/api/notebooks'), undefined)
  assert.equal(validateRequest('POST', '/api/chat', {message:'中文'}), '{"message":"中文"}')
  const insights = '/api/notebooks/notebook-1/sources/source-1/insights'
  assert.equal(validateRequest('GET', insights), undefined)
  assert.equal(validateRequest('POST', insights, { transformation_id: 'template-1' }), '{"transformation_id":"template-1"}')
  assert.equal(validateRequest('GET', `${insights}/insight-1`), undefined)
  assert.equal(validateRequest('DELETE', `${insights}/insight-1`), undefined)
  const libraryInsight = '/api/sources/258668e2-b46a-44e9-861f-eb64309fa964/insights/insight-1'
  assert.equal(validateRequest('GET', '/api/notes/note-1'), undefined)
  assert.equal(validateRequest('GET', libraryInsight), undefined)
  for (const method of ['POST', 'PATCH', 'DELETE']) assert.throws(() => validateRequest(method, libraryInsight))
  assert.throws(() => validateRequest('GET', `${libraryInsight}/../note-1`))
  assert.equal(validateRequest('POST', `${insights}/insight-1/save-as-note`, {}), '{}')
  // T08-A: exactly one route saves a committed answer as a note.
  const saveAnswer = '/api/notebooks/book-1/messages/message-1/save-as-note'
  assert.equal(validateRequest('POST', saveAnswer, { title: 't', request_id: 'r' }), '{"title":"t","request_id":"r"}')
  for (const method of ['GET', 'PATCH', 'DELETE']) assert.throws(() => validateRequest(method, saveAnswer))
  assert.throws(() => validateRequest('POST', '/api/notebooks/book-1/messages/message-1/save'))
  assert.throws(() => validateRequest('POST', '/api/messages/message-1/save-as-note'))
  const messageCitation = '/api/notebooks/book-1/messages/message-1/citations/2/resolve'
  const noteCitation = '/api/notebooks/book-1/notes/note-1/citations/2/resolve'
  assert.equal(validateRequest('GET', messageCitation), undefined)
  assert.equal(validateRequest('GET', noteCitation), undefined)
  for (const method of ['POST', 'PATCH', 'DELETE']) assert.throws(() => validateRequest(method, messageCitation))
  assert.throws(() => validateRequest('GET', `${messageCitation}?source_id=source-1`))
  assert.throws(() => validateRequest('GET', '/api/messages/message-1/citations/2/resolve'))
  const tables = '/api/notebooks/book-1/data-tables'
  const table = `${tables}/table-1`
  const version = `${table}/revisions/revision-1`
  assert.equal(validateRequest('GET', tables), undefined)
  assert.equal(validateRequest('POST', tables, { title: '比较表' }), '{"title":"比较表"}')
  assert.equal(validateRequest('GET', table), undefined)
  assert.equal(validateRequest('PATCH', `${table}/cells`, {}), '{}')
  assert.equal(validateRequest('POST', `${table}/restore`, {}), '{}')
  assert.equal(validateRequest('GET', version), undefined)
  assert.equal(validateRequest('GET', `${version}/xlsx`), undefined)
  assert.equal(validateRequest('GET', `${version}/cells/0/1/resolve`), undefined)
  assert.throws(() => validateRequest('POST', `${version}/xlsx`, {}))
  assert.throws(() => validateRequest('GET', `${version}/cells/0/a/resolve`))
  assert.throws(() => validateRequest('GET', `${version}/cells/0/1/resolve?source_id=other-source`))
  const maps = '/api/notebooks/book-1/mind-maps'
  const map = `${maps}/map-1`
  const mapNode = `${map}/nodes/node-1`
  const nodeCitation = `${mapNode}/citations/1/resolve`
  assert.equal(validateRequest('GET', maps), undefined)
  assert.equal(validateRequest('POST', maps, { title: '导图', source_ids: ['source-1'] }), '{"title":"导图","source_ids":["source-1"]}')
  assert.equal(validateRequest('GET', map), undefined)
  assert.equal(validateRequest('PATCH', mapNode, { base_revision: 1, title: '修订' }), '{"base_revision":1,"title":"修订"}')
  assert.equal(validateRequest('GET', nodeCitation), undefined)
  assert.throws(() => validateRequest('POST', nodeCitation, {}))
  assert.throws(() => validateRequest('GET', `${nodeCitation}?source_id=other`))
  assert.throws(() => validateRequest('PATCH', map, {}))
  const quizzes = '/api/notebooks/book-1/quizzes'
  const quiz = `${quizzes}/quiz-1`
  const attempt = `${quiz}/attempts/attempt-1`
  const quizCitation = `${attempt}/questions/question-1/citations/1/resolve`
  assert.equal(validateRequest('GET', quizzes), undefined)
  assert.equal(validateRequest('POST', quizzes, { title: '测验' }), '{"title":"测验"}')
  assert.equal(validateRequest('GET', quiz), undefined)
  assert.equal(validateRequest('POST', `${quiz}/regenerate`, {}), '{}')
  assert.equal(validateRequest('POST', `${quiz}/attempts`, {}), '{}')
  assert.equal(validateRequest('GET', attempt), undefined)
  assert.equal(validateRequest('PATCH', attempt, { base_version: 1, answers: [] }), '{"base_version":1,"answers":[]}')
  assert.equal(validateRequest('POST', `${attempt}/submit`, {}), '{}')
  assert.equal(validateRequest('GET', quizCitation), undefined)
  assert.throws(() => validateRequest('GET', `${attempt}/questions/question-1/key`))
  assert.throws(() => validateRequest('GET', `${quizCitation}?source_id=other`))
  assert.throws(() => validateRequest('PATCH', quizCitation, {}))
  const overviews = '/api/notebooks/book-1/learning-overviews'
  const overview = `${overviews}/overview-1`
  const chapterCitation = `${overview}/chapters/chapter-1/citations/1/resolve`
  assert.equal(validateRequest('GET', overviews), undefined)
  assert.equal(validateRequest('POST', overviews, { title: '学习概览' }), '{"title":"学习概览"}')
  assert.equal(validateRequest('GET', overview), undefined)
  assert.equal(validateRequest('PATCH', `${overview}/progress`, { action: 'visit' }), '{"action":"visit"}')
  assert.equal(validateRequest('GET', chapterCitation), undefined)
  assert.throws(() => validateRequest('GET', `${chapterCitation}?source_id=other`))
  assert.throws(() => validateRequest('POST', chapterCitation, {}))
  assert.throws(() => validateRequest('GET', `${overview}/chapters/chapter-1/citations/acme/resolve`))
  assert.throws(() => validateRequest('DELETE', overview))
  const shorts = '/api/notebooks/book-1/short-videos'
  const short = `${shorts}/short-1`
  const shortCitation = `${short}/scenes/scene-1/citations/1/resolve`
  assert.equal(validateRequest('GET', shorts), undefined)
  assert.equal(validateRequest('POST', shorts, { title: '短视频' }), '{"title":"短视频"}')
  assert.equal(validateRequest('GET', short), undefined)
  assert.equal(validateRequest('PATCH', short, { revision: 1 }), '{"revision":1}')
  assert.equal(validateRequest('POST', `${short}/render`, { revision: 1 }), '{"revision":1}')
  assert.equal(validateRequest('GET', `${short}/media`), undefined)
  assert.equal(validateRequest('GET', shortCitation), undefined)
  assert.throws(() => validateRequest('POST', `${short}/media`, {}))
  assert.throws(() => validateRequest('GET', `${shortCitation}?source_id=other`))
  const infographics = '/api/notebooks/book-1/infographics'
  const graphic = `${infographics}/graphic-1`
  const graphicCitation = `${graphic}/cards/card-1/citations/1/resolve`
  assert.equal(validateRequest('GET', infographics), undefined)
  assert.equal(validateRequest('POST', infographics, { title: '信息图' }), '{"title":"信息图"}')
  assert.equal(validateRequest('GET', graphic), undefined)
  assert.equal(validateRequest('PATCH', graphic, { revision: 1 }), '{"revision":1}')
  assert.equal(validateRequest('GET', graphicCitation), undefined)
  assert.throws(() => validateRequest('POST', graphicCitation, {}))
  assert.throws(() => validateRequest('GET', `${graphicCitation}?source_id=other`))
  const cinematic = '/api/notebooks/book-1/cinematic-videos'
  const film = `${cinematic}/film-1`
  const shot = `${film}/scenes/shot-1`
  assert.equal(validateRequest('GET', cinematic), undefined)
  assert.equal(validateRequest('POST', cinematic, { title: '电影式视频' }), '{"title":"电影式视频"}')
  assert.equal(validateRequest('PATCH', film, { revision: 1 }), '{"revision":1}')
  assert.equal(validateRequest('POST', `${shot}/generate`, { revision: 1 }), '{"revision":1}')
  assert.equal(validateRequest('POST', `${shot}/upload`, {}), '{}')
  assert.equal(validateRequest('POST', `${shot}/approve`, {}), '{}')
  assert.equal(validateRequest('GET', `${shot}/media`), undefined)
  assert.equal(validateRequest('GET', `${shot}/citations/1/resolve`), undefined)
  assert.equal(validateRequest('POST', `${film}/cancel`, {}), '{}')
  assert.throws(() => validateRequest('GET', `${shot}/generate`))
  assert.throws(() => validateRequest('POST', `${shot}/media`, {}))
  assert.throws(() => validateRequest('GET', `${film}/media?filename=other.mp4`))
  const vision = '/api/notebooks/book-1/sources/source-1/visual-answers'
  const visualEvidence = '/api/notebooks/book-1/visual-answers/answer-1/evidence'
  assert.equal(validateRequest('GET', vision), undefined)
  assert.equal(validateRequest('POST', vision, { question: '哪根柱更高？' }), '{"question":"哪根柱更高？"}')
  assert.equal(validateRequest('GET', '/api/notebooks/book-1/sources/source-1/visual-original'), undefined)
  assert.equal(validateRequest('GET', visualEvidence), undefined)
  assert.throws(() => validateRequest('POST', visualEvidence, {}))
  assert.throws(() => validateRequest('GET', `${visualEvidence}?source_id=other`))
  const playback = '/api/notebooks/book-1/podcasts/podcast-1/playback'
  assert.equal(validateRequest('POST', `${playback}/voice-pause`, { position_ms: 2400 }), '{"position_ms":2400}')
  assert.equal(validateRequest('POST', `${playback}/voice-interrupt`, {}), '{}')
  assert.throws(() => validateRequest('GET', `${playback}/voice-interrupt`))
  assert.throws(() => validateRequest('POST', `${playback}/voice-interrupt?source_id=other`, {}))
  assert.throws(() => validateRequest('POST', `${playback}/voice-pause/extra`, {}))
  // T04-A: the anchor lookup is the only other route that may carry a query, and
  // only these three keys.
  assert.equal(validateRequest('GET', '/api/sources/source-1/anchors?page=1&phrase=signal&occurrence=1'), undefined)
  assert.equal(validateRequest('GET', '/api/sources/source-1/cells'), undefined)
  assert.equal(validateRequest('GET', '/api/sources/source-1/anchors?phrase=%E4%B8%AD%E6%96%87'), undefined)
  for (const bad of [
    '/api/sources/source-1/anchors?page=1&evil=1',
    '/api/sources/source-1/anchors?page=1&page=2',
    '/api/sources/source-1/anchors?phrase=a%zz',
    '/api/sources/source-1/anchors?page=1&phrase=a b',
  ]) assert.throws(() => validateRequest('GET', bad), undefined, bad)
  for (const method of ['POST', 'PATCH', 'DELETE']) assert.throws(() => validateRequest(method, '/api/sources/source-1/anchors?page=1'))
  assert.throws(() => validateRequest('GET', '/api/sources/source-1/anchors/../x'))
  assert.throws(() => validateRequest('PATCH', `${insights}/insight-1`, {}))
  assert.throws(() => validateRequest('DELETE', `${insights}/../source-1`))
  for (const [method, target] of [['GET','http://localhost:8000/secrets'], ['GET','/api/notebooks/../providers'], ['GET','/api/sources/%2e%2e'], ['GET','/api/providers?token=x'], ['POST','/api/health'], ['DELETE','/api/sources/all']]) assert.throws(() => validateRequest(method, target))
  assert.throws(() => validateRequest('POST', '/api/chat', []))
  assert.throws(() => validateRequest('POST','/api/sources',{content:'x'.repeat(33 * 1024 * 1024)}))
})

test('IPC verifies both webContents identity and the trusted top-level frame', () => {
  const frame = {url:'notebook://app/index.html'}
  const contents = {mainFrame:frame}
  const window = {isDestroyed:()=>false,webContents:contents}
  assert.equal(trustedRenderer({sender:contents,senderFrame:frame},window),true)
  assert.equal(trustedRenderer({sender:{},senderFrame:frame},window),false)
  assert.equal(trustedRenderer({sender:contents,senderFrame:{url:frame.url}},window),false)
  frame.url='https://attacker.test'
  assert.equal(trustedRenderer({sender:contents,senderFrame:frame},window),false)
})

test('podcast recording allows one short-lived audio-only grant for the trusted top frame', () => {
  const frame = { url: 'notebook://app/index.html' }
  const contents = { mainFrame: frame }
  const window = { webContents: contents, isDestroyed: () => false }
  const audio = { isMainFrame: true, requestingUrl: frame.url, securityOrigin: 'notebook://app', mediaTypes: ['audio'] }
  let now = 1
  const microphone = createPodcastMicrophone(() => window, () => now)
  const request = (details = audio, sender = contents, permission = 'media') => {
    let allowed
    microphone.handleRequest(sender, permission, value => { allowed = value }, details)
    return allowed
  }
  assert.equal(request(), false)
  microphone.arm()
  assert.equal(request({ ...audio, isMainFrame: false }), false)
  assert.equal(request({ ...audio, requestingUrl: 'https://example.test/' }), false)
  assert.equal(request({ ...audio, mediaTypes: ['audio', 'video'] }), false)
  assert.equal(request(audio, { mainFrame: frame }), false)
  assert.equal(request(audio, contents, 'display-capture'), false)
  assert.equal(request(), true)
  assert.equal(request(), false)
  microphone.arm()
  now += 5_000
  assert.equal(request(), false)
  microphone.arm()
  microphone.revoke()
  assert.equal(request(), false)
})

test('stream IPC uses a separate exact allowlist and does not expose ordinary RPC', () => {
  const chat = '/api/chat/stream'
  const source = '/api/notebooks/one/sources/two/chat/sessions/three/messages/stream'
  const ask = '/api/search/ask/49225a48-3540-4530-a49d-1fee926532f1/events'
  for (const route of [chat, source]) assert.equal(policy.validateStream('POST', route, { message: '中文' }), '{"message":"中文"}')
  assert.equal(policy.validateStream('GET', ask), undefined)
  for (const [method, path, body] of [
    ['GET', chat], ['POST', ask, {}], ['GET', ask, {}], ['POST', '/api/providers', {}], ['GET', '/api/health'],
    ['POST', `http://127.0.0.1${chat}`, {}], ['POST', `${source}?test=1`, {}], ['POST', chat, []],
    ['POST', chat, { message: 'x'.repeat(300 * 1024) }], ['GET', '/api/search/ask/unknown/events'],
  ]) assert.throws(() => policy.validateStream(method, path, body), Error)
  assert.throws(() => validateRequest('POST', chat, {}))
  assert.throws(() => validateRequest('GET', ask))
})

test('template IPC exposes only CRUD and explicit preview/run actions', () => {
  const item = '/api/transformations/builtin-dense-summary'
  assert.equal(validateRequest('GET', item), undefined)
  assert.equal(validateRequest('PATCH', item, { description: 'edited' }), '{"description":"edited"}')
  assert.equal(validateRequest('DELETE', item), undefined)
  assert.equal(validateRequest('POST', `${item}/preview`, { input_text: 'example' }), '{"input_text":"example"}')
  assert.equal(validateRequest('GET', '/api/jobs/center'), undefined)
  assert.equal(validateRequest('GET', '/api/jobs/job-1/steps'), undefined)
  assert.equal(validateRequest('GET', '/api/jobs/job-1/events'), undefined)
  assert.equal(validateRequest('POST', '/api/jobs/job-1/resume', {}), '{}')
  assert.equal(validateRequest('POST', '/api/notebooks/book-1/digest-job', { idempotency_key: 'once' }), '{"idempotency_key":"once"}')
  assert.equal(validateRequest('POST', '/api/notebooks/book-1/research-runs', { query: '传感器' }), '{"query":"传感器"}')
  assert.equal(validateRequest('GET', '/api/research-runs/run-1'), undefined)
  assert.equal(validateRequest('POST', '/api/research-runs/run-1/candidates/cand-1/read', {}), '{}')
  assert.equal(validateRequest('POST', '/api/research-runs/run-1/decide', { approved: ['cand-1'], rejected: ['cand-2'] }), '{"approved":["cand-1"],"rejected":["cand-2"]}')
  assert.equal(validateRequest('POST', '/api/notebooks/book-1/artifacts', { kind: 'report' }), '{"kind":"report"}')
  assert.equal(validateRequest('POST', '/api/notebooks/book-1/artifacts/import-markdown', { markdown: '# 标题' }), '{"markdown":"# 标题"}')
  assert.equal(validateRequest('GET', '/api/artifacts/artifact-1'), undefined)
  assert.equal(validateRequest('GET', '/api/artifacts/artifact-1/export-markdown'), undefined)
  assert.equal(validateRequest('GET', '/api/artifacts/artifact-1/revisions/revision-1'), undefined)
  assert.equal(validateRequest('PATCH', '/api/artifacts/artifact-1/sections/section-1', { base_revision_id: 'revision-1', body: '改后的正文' }), '{"base_revision_id":"revision-1","body":"改后的正文"}')
  assert.equal(validateRequest('POST', '/api/artifacts/artifact-1/restore', { revision_id: 'revision-1' }), '{"revision_id":"revision-1"}')
  assert.equal(validateRequest('DELETE', '/api/artifacts/artifact-1'), undefined)
  for (const [method, target] of [['POST', '/api/jobs/center'], ['GET', '/api/artifacts/artifact-1/sections/section-1'], ['PATCH', '/api/artifacts/../sections/section-1', {}]]) {
    assert.throws(() => validateRequest(method, target))
  }
  assert.throws(() => validateRequest('GET', `${item}/preview`))
  assert.throws(() => validateRequest('PATCH', `${item}/run`, {}))
  assert.throws(() => validateRequest('POST', '/api/transformations/%2e%2e/preview', {}))
})

test('renderer bridge permits only the scoped source chat methods', () => {
  const list = '/api/notebooks/notebook-1/sources/source-1/chat/sessions'
  const one = `${list}/session-1`
  const save = `${one}/messages/message-1/save-as-note`
  assert.equal(validateRequest('POST', save, { title: '依据不足' }), '{"title":"依据不足"}')
  assert.throws(() => validateRequest('GET', save))
  assert.throws(() => validateRequest('POST', `${save}?scope=other`, {}))
  for (const [method, path] of [['GET', list], ['POST', list], ['GET', one], ['PATCH', one], ['DELETE', one], ['POST', `${one}/messages`]]) {
    assert.doesNotThrow(() => validateRequest(method, path))
  }
  for (const [method, path] of [['DELETE', list], ['POST', one], ['GET', `${one}/messages`], ['DELETE', `${one}/messages`], ['GET', `${list}/%2e%2e`], ['GET', '/api/sources/source-1/chat/sessions']]) {
    assert.throws(() => validateRequest(method, path))
  }
})

test('library IPC allows only encoded list filters and UUID-scoped mutations', () => {
  const item = '/api/sources/49225a48-3540-4530-a49d-1fee926532f1'
  assert.doesNotThrow(() => validateRequest('GET', '/api/sources?q=%E7%A0%94%E7%A9%B6+100%25&kind=text'))
  for (const path of ['/api/sources?q=x&q=y','/api/sources?url=x','/api/sources?q=%u0000','/api/sources?q=x#x','/api/sources/../providers?q=x']) {
    assert.throws(() => validateRequest('GET', path))
  }
  for (const [method, route] of [['PATCH', item], ['DELETE', item], ['POST', `${item}/reprocess`], ['POST', `${item}/notebooks`]]) {
    assert.doesNotThrow(() => validateRequest(method, route, method === 'DELETE' ? undefined : {}))
  }
  assert.doesNotThrow(() => validateRequest('GET', `${item}/reprocess`))
  assert.throws(() => validateRequest('GET', '/api/sources/other/reprocess'))
})

test('job IPC permits status, cancel and retry only at their exact native methods', () => {
  const job = '/api/jobs/test-job'
  assert.equal(validateRequest('GET', job), undefined)
  for (const action of ['cancel', 'retry']) {
    assert.equal(validateRequest('POST', `${job}/${action}`, {}), '{}')
    assert.throws(() => validateRequest('GET', `${job}/${action}`))
  }
  assert.throws(() => validateRequest('POST', '/api/jobs/test-job%2fretry/retry', {}))
  assert.throws(() => validateRequest('DELETE', job))
})

test('Ask IPC allows exact research and save methods only', () => {
  const ask = '/api/search/ask'
  const id = '49225a48-3540-4530-a49d-1fee926532f1'
  assert.doesNotThrow(() => validateRequest('GET', ask))
  assert.doesNotThrow(() => validateRequest('POST', ask, { question: 'Where?' }))
  assert.doesNotThrow(() => validateRequest('GET', `${ask}/${id}`))
  assert.doesNotThrow(() => validateRequest('POST', `${ask}/${id}/save`, { notebook_ids: ['book'] }))
  for (const [method, route] of [['POST', `${ask}/simple`], ['GET', `${ask}/${id}/save`], ['GET', `${ask}/%2e%2e`], ['POST', `${ask}/${id}/other`], ['DELETE', `${ask}/${id}`]]) {
    assert.throws(() => validateRequest(method, route))
  }
})

test('renderer can read and start a full index rebuild only on the exact native route', () => {
  const index = '/api/search/index'
  assert.equal(validateRequest('GET', index), undefined)
  assert.equal(validateRequest('POST', index, {}), '{}')
  assert.throws(() => validateRequest('PATCH', index, {}))
  assert.throws(() => validateRequest('DELETE', index))
  assert.throws(() => validateRequest('POST', `${index}/retry`, {}))
  assert.throws(() => validateRequest('GET', `${index}?provider_id=other`))
})

test('renderer can submit web/text batches and settings, but cannot hand off files or see staging keys', () => {
  assert.doesNotThrow(() => validateRequest('GET', '/api/source-imports'))
  assert.doesNotThrow(() => validateRequest('POST', '/api/source-imports', { items: [{ kind: 'web', url: 'https://example.com/' }] }))
  assert.doesNotThrow(() => validateRequest('PATCH', '/api/source-import-settings', { default_embedding_option: 'ask' }))
  assert.throws(() => validateRequest('POST', '/api/source-imports', { items: [{ kind: 'file', asset: 'forged.pdf' }] }))
  assert.throws(() => validateRequest('GET', '/api/source-imports/job-id/file'))
  assert.throws(() => validateRequest('POST', '/api/source-imports/job-id/file', { pages: [] }))
})

test('key vault persists only encrypted bytes, rehydrates, and removes deleted credentials', async () => {
  const dir = await mkdtemp(path.join(tmpdir(),'on-vault-'))
  const file = path.join(dir,'secrets.json')
  // A deterministic fake OS encryptor tests the vault contract, not OS cryptography.
  const storage = {
    isAsyncEncryptionAvailable:async()=>true,
    getSelectedStorageBackend:()=>'gnome_libsecret',
    encryptStringAsync:async text=>Buffer.from(text).map(value=>value ^ 123),
    decryptStringAsync:async bytes=>({result:Buffer.from(bytes).map(value=>value ^ 123).toString(),shouldReEncrypt:false}),
  }
  try {
    const vault = new KeyVault(file,storage)
    await vault.init()
    const first = { id: 'provider-1', kind: 'openai', base_url: 'https://first.example/v1' }
    const second = { id: 'provider-2', kind: 'anthropic', base_url: 'https://second.example/v1' }
    await Promise.all([vault.set(first,'private-test-key'),vault.set(second,'other-test-key')])
    assert.equal((await readFile(file,'utf8')).includes('private-test-key'),false)
    const reopened = new KeyVault(file,storage)
    await reopened.init()
    assert.equal(await reopened.get({...first, base_url: first.base_url + '/'}),'private-test-key')
    assert.equal(await reopened.get(second),'other-test-key')
    assert.equal(await reopened.get({...first, kind:'anthropic'}), undefined)
    const moved = {...first, base_url:'https://new.example/v1'}
    assert.equal(await reopened.get(moved), undefined, 'restart before vault cleanup must not reroute a stored key')
    await reopened.discardOtherEndpoint(moved)
    assert.equal(await reopened.get(first), undefined)
    assert.equal(Object.hasOwn(JSON.parse(await readFile(file,'utf8')).keys,'provider-1'),false)
    await reopened.remove(second.id)
    assert.equal(await reopened.get(second), undefined)

    const oldBytes = (await storage.encryptStringAsync('legacy-key')).toString('base64')
    await writeFile(file, JSON.stringify({version:1, keys:{ [first.id]:oldBytes }}))
    const migrating = new KeyVault(file, storage)
    await migrating.init()
    assert.equal(await migrating.get(first), undefined)
    await migrating.bindLegacy([first])
    assert.equal(JSON.parse(await readFile(file, 'utf8')).version, 3)
    const migrated = new KeyVault(file, storage)
    await migrated.init()
    assert.equal(await migrated.get(first), 'legacy-key')
    assert.equal(await migrated.get(moved), undefined)

    const edited = JSON.parse(await readFile(file, 'utf8'))
    edited.keys[first.id].scope = JSON.stringify([moved.kind, moved.base_url])
    await writeFile(file, JSON.stringify(edited))
    const tampered = new KeyVault(file, storage)
    await tampered.init()
    assert.equal(await tampered.get(moved), undefined, 'the outer scope is not authority to decrypt a credential for a new host')
    // Wrapping sealed bytes in the old format cannot bypass the inner check.
    edited.version = 2
    await writeFile(file, JSON.stringify(edited))
    const downgraded = new KeyVault(file, storage)
    await downgraded.init()
    await downgraded.bindLegacy([moved])
    assert.equal(await downgraded.get(moved), undefined)

    await writeFile(file, JSON.stringify({version:2, keys:{ [first.id]: {
      scope: JSON.stringify([first.kind, first.base_url]), encrypted: oldBytes,
    } }}))
    const deferred = new KeyVault(file, {...storage, isAsyncEncryptionAvailable: async()=>false})
    await deferred.init()
    await deferred.bindLegacy([first])
    assert.equal(await deferred.get(first), undefined)
    assert.equal(JSON.parse(await readFile(file, 'utf8')).deferred[first.id].encrypted, oldBytes)
    const recovered = new KeyVault(file, storage)
    await recovered.init()
    await recovered.bindLegacy([first])
    assert.equal(await recovered.get(first), 'legacy-key')
  } finally {await rm(dir,{recursive:true,force:true})}
})

test('unavailable OS encryption never writes plaintext API keys', async () => {
  const dir=await mkdtemp(path.join(tmpdir(),'on-vault-memory-'))
  try {
    const file=path.join(dir,'secrets.json')
    const vault=new KeyVault(file,{isAsyncEncryptionAvailable:async()=>false,getSelectedStorageBackend:()=>'basic_text'})
    await vault.init()
    const provider = { id:'provider-1', kind:'openai', base_url:'https://provider.example/v1' }
    await vault.set(provider,'session-only-secret')
    assert.equal(await vault.get(provider),'session-only-secret')
    assert.equal(await vault.get({...provider, base_url:provider.base_url + '/custom'}), undefined)
    assert.equal((await readFile(file,'utf8')).includes('session-only-secret'),false)
    assert.equal(vault.available,false)
  } finally {await rm(dir,{recursive:true,force:true})}
})

test('document importer preserves UTF-8 text and actual one-based PDF pages', async () => {
  const dir=await mkdtemp(path.join(tmpdir(),'on-import-'))
  try {
    const filename=path.join(dir,'中文资料.md')
    await writeFile(filename,'# 抗体设计\n\n使用实验数据验证，而非只看预测结构。🧬')
    const markdown=await extractFile(filename)
    assert.equal(markdown.kind,'markdown')
    assert.match(markdown.content,/抗体设计/)
    const pdf=path.join(dir,'双页研究资料.pdf')
    await writeFile(pdf,pdfFixture())
    const document=await extractFile(pdf)
    assert.equal(document.kind,'pdf')
    assert.equal(document.pages.length,2)
    assert.equal(document.pages[0].page,1)
    assert.match(document.pages[0].text,/page one/)
    assert.match(document.pages[1].text,/page two/)
    assert.match(document.pages[1].text,/研究备忘/)
    const invalid=path.join(dir,'bad.txt')
    await writeFile(invalid,Buffer.from([0xff,0xfe,0xfd]))
    await assert.rejects(extractFile(invalid),/UTF-8/)
  } finally {await rm(dir,{recursive:true,force:true})}
})

test('workspace backup round-trip keeps learning progress and passes integrity checks', { timeout: 90_000 }, async () => {
  const area = await mkdtemp(path.join(tmpdir(), 'on-workspace-backup-'))
  const dataDir = path.join(area, 'workspace')
  const archive = path.join(area, 'backup.zip')
  const staging = path.join(area, 'staging')
  let cardId
  try {
    // Seed a real workspace through HTTP: a notebook, a source, a card deck
    // with a recorded review event, and a learning objective.
    const seed = await startCore(dataDir)
    try {
      const call = seed.core.request.bind(seed.core)
      const book = await call('POST', '/api/notebooks', { name: '备份验收本' })
      const source = await call('POST', '/api/sources', { notebook_id: book.id, title: '测量记录', kind: 'text', content: '甲地海拔 800 米，乙地海拔 920 米。' })
      const deck = await call('POST', `/api/notebooks/${book.id}/learning-decks`, {
        title: '测量卡组',
        cards: [
          { prompt: '甲地读数', answer: '800', citation: '甲地海拔 800 米', source_id: source.id },
          { prompt: '乙地读数', answer: '920', citation: '乙地海拔 920 米', source_id: source.id },
          { prompt: '测量单位', answer: '米', citation: '甲地海拔 800 米', source_id: source.id },
        ],
      })
      cardId = deck.cards[0].id
      await call('POST', `/api/learning-cards/${cardId}/review-events`, { grade: 'known', request_id: 'backup-roundtrip-1', card_revision: deck.cards[0].revision })
      await call('POST', `/api/notebooks/${book.id}/learning-objectives`, { title: '解释海拔读数' })
    } finally { await seed.cleanup() }

    // Back up through the same CLI the desktop uses, then unpack into an
    // empty staging directory the way installWorkspace expects it.
    const backup = spawnSync(binary, ['--workspace-backup', dataDir, archive])
    assert.equal(backup.status, 0, backup.stderr?.toString())
    await mkdir(staging)
    const unpack = spawnSync(binary, ['--workspace-unpack', archive, staging])
    assert.equal(unpack.status, 0, unpack.stderr?.toString())

    // The unpacked copy is a complete workspace: integrity first, then the
    // learning progress has to be readable through the normal routes.
    const db = new DatabaseSync(path.join(staging, 'notebook.sqlite3'), { readOnly: true })
    try { assert.equal(db.prepare('PRAGMA integrity_check').get().integrity_check, 'ok') } finally { db.close() }
    const restored = await startCore(staging)
    try {
      const call = restored.core.request.bind(restored.core)
      const [book] = await call('GET', '/api/notebooks')
      assert.equal(book.name, '备份验收本')
      const goals = await call('GET', `/api/notebooks/${book.id}/learning-objectives`)
      assert.equal(goals.length, 1, 'the restored workspace keeps its learning objective')
      assert.equal(goals[0].title, '解释海拔读数')
      const workspace = await call('GET', `/api/notebooks/${book.id}/workspace`)
      assert.equal(workspace.decks.length, 1, 'the restored workspace keeps its card deck')
      assert.equal(workspace.decks[0].title, '测量卡组')
      const events = await call('GET', `/api/learning-cards/${cardId}/review-events`)
      assert.equal(events.events.length, 1, 'the recorded review event survives the round trip')
      assert.equal(events.events[0].grade, 'known')
    } finally { await restored.cleanup() }
  } finally { await rm(area, { recursive: true, force: true }) }
})

// R3-T18 follow-up (joint R4-T13/R4-T16/R4-T17): the three renderer paths the
// 2026-12-16 review found blocked at the Electron bridge. Each carries a
// bounded query; every one of them must pass while the neighbouring invalid
// shapes (wrong value, extra key, duplicate key, bad escape, oversized field)
// keep being rejected. This is the policy half; ui-second-citation /
// desktop-audit exercise the real buttons.
test('reader depth, offline export and style rules pass with bounded queries and keep rejecting the rest', () => {
  const book = '/api/notebooks/11111111-1111-1111-1111-111111111111'
  const artifact = '22222222-2222-2222-2222-222222222222'
  const revision = '33333333-3333-3333-3333-333333333333'

  // The exact requests the renderer issues.
  assert.doesNotThrow(() => validateRequest('GET', `${book}/reading-depth?artifact_id=${artifact}&revision_id=${revision}&default_depth=brief`))
  assert.doesNotThrow(() => validateRequest('GET', `${book}/reading-depth?artifact_id=${artifact}&revision_id=${revision}&default_depth=core`))
  assert.doesNotThrow(() => validateRequest('GET', `${book}/reading-depth?artifact_id=${artifact}&revision_id=${revision}&default_depth=deep`))
  assert.doesNotThrow(() => validateRequest('GET', `/api/artifacts/${artifact}/revisions/${revision}/article-export?level=brief`))
  assert.doesNotThrow(() => validateRequest('GET', `/api/artifacts/${artifact}/revisions/${revision}/article-export?level=deep`))
  assert.doesNotThrow(() => validateRequest('GET', `${book}/style-rules?genre=${encodeURIComponent('组会简报')}`))
  // The same routes without a query were already reachable and still are.
  assert.doesNotThrow(() => validateRequest('GET', `${book}/style-rules`))
  assert.doesNotThrow(() => validateRequest('GET', `${book}/reading-depth`))

  // An out-of-range depth or export level, a parameter the route does not
  // declare, a repeated key, an invalid escape and an oversized value all stay
  // refused — the fix must not turn validation off.
  for (const path of [
    `${book}/reading-depth?artifact_id=${artifact}&revision_id=${revision}&default_depth=all`,
    `${book}/reading-depth?artifact_id=${artifact}&revision_id=${revision}&default_depth=brief&extra=1`,
    `${book}/reading-depth?artifact_id=${artifact}&artifact_id=${artifact}&revision_id=${revision}&default_depth=brief`,
    `${book}/reading-depth?artifact_id=%2e%2e&revision_id=${revision}&default_depth=brief`,
    `${book}/style-rules?genre=`,
    `${book}/style-rules?genre=x&other=1`,
    `${book}/style-rules?genre=${'a'.repeat(4096)}`,
    `/api/artifacts/${artifact}/revisions/${revision}/article-export?level=all`,
    `/api/artifacts/${artifact}/revisions/${revision}/article-export?level=brief&verbose=1`,
    `/api/artifacts/${artifact}/revisions/${revision}/article-export?level=%zz`,
  ]) {
    assert.throws(() => validateRequest('GET', path), `expected a rejection for ${path}`)
  }
  // Routes outside the query table keep the strict no-query treatment.
  assert.throws(() => validateRequest('GET', `${book}/learning-objectives?x=1`))
  assert.throws(() => validateRequest('GET', `/api/artifacts/${artifact}/article-export?level=brief`), 'the head export route keeps its stricter treatment')
})

// R3-T19: the calendar export defaults to the due items that were not skipped
// this round; the full schedule is an explicit bounded opt-in. Everything else
// on that route keeps the strict no-query treatment.
test('review-queue export allows only the bounded scope opt-in', () => {
  const book = '/api/notebooks/11111111-1111-1111-1111-111111111111'
  for (const suffix of ['', '?', '?scope=due', '?scope=all', '?scope=%61ll']) {
    assert.doesNotThrow(() => validateRequest('GET', `${book}/review-queue/export${suffix}`))
  }
  for (const suffix of ['?scope=everything', '?scope=', '?scope=all&x=1', '?scope=all&scope=due', '?scope=%zz']) {
    assert.throws(() => validateRequest('GET', `${book}/review-queue/export${suffix}`), `expected a rejection for ${suffix}`)
  }
  assert.throws(() => validateRequest('POST', `${book}/review-queue/export`, {}))
})

// R3-T19 F11: excluding one basis signal of a style rule is a bounded POST on
// the existing edit-signals family; nothing else on that family is opened up.
test('edit-signal exclusion is allowed only at its exact route', () => {
  const book = '/api/notebooks/11111111-1111-1111-1111-111111111111'
  const signal = '22222222-2222-2222-2222-222222222222'
  assert.doesNotThrow(() => validateRequest('POST', `${book}/edit-signals/${signal}/exclude`, {}))
  assert.throws(() => validateRequest('GET', `${book}/edit-signals/${signal}/exclude`))
  assert.throws(() => validateRequest('POST', `${book}/edit-signals/${signal}/exclude/extra`, {}))
  assert.throws(() => validateRequest('POST', `${book}/edit-signals/${signal}/exclude?x=1`, {}))
})
