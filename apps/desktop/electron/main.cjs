'use strict'

const { app, BrowserWindow, ipcMain, dialog, safeStorage, protocol, session, Menu, Notification, utilityProcess, shell } = require('electron')
const path = require('node:path')
const fs = require('node:fs/promises')
const { CoreProcess } = require('./core-process.cjs')
const { execFile } = require('node:child_process')
const { KeyVault, providerScope } = require('./key-vault.cjs')
const { createFileImports, FILE_EXTENSIONS } = require('./file-imports.cjs')
const { DOCUMENT_EXTENSIONS, extractDocument, readUtilityResult } = require('./document-imports.cjs')
const { createLiveStreams } = require('./live-streams.cjs')
const { validateRequest, trustedRenderer } = require('./policy.cjs')
const { createPodcastMicrophone } = require('./podcast-microphone.cjs')
const { createDesktopJobNotifications } = require('./desktop-job-notifications.cjs')
const { runWorkspaceWorker, recoverInterruptedRestore, installWorkspace, assertBackupIdle } = require('./workspace-backup.cjs')

protocol.registerSchemesAsPrivileged([{ scheme: 'notebook', privileges: { standard: true, secure: true, supportFetchAPI: true } }])
const root = path.resolve(__dirname, '../../..')
const developmentUrl = !app.isPackaged && process.env.ON_DEV_URL ? process.env.ON_DEV_URL : undefined
if (developmentUrl) {
  const url = new URL(developmentUrl)
  if (url.protocol !== 'http:' || url.hostname !== '127.0.0.1') throw new Error('ON_DEV_URL must use http://127.0.0.1')
}
let window
let core
let vault
let quitting = false
let workspaceTask
const activeRequests = new Set()
const activeWrites = new Set()
const extractors = new Set()
let documentStop = new AbortController()
const streams = createLiveStreams((...args) => core.fetchResponse(...args))
const dataDir = path.resolve(process.env.ON_DATA_DIR || path.join(app.getPath('userData'), 'native'))
const podcastMicrophone = createPodcastMicrophone(() => workspaceTask || quitting ? undefined : window)
const desktopNotifications = createDesktopJobNotifications({
  Notification,
  preferenceFile: path.join(app.getPath('userData'), 'desktop-job-notifications.enabled'),
  claim: () => core.request('POST', '/api/jobs/notifications/desktop-claim', {}),
  canPoll: () => !workspaceTask && !quitting && core?.state === 'ready' && core.port
    && window && !window.isDestroyed() && !window.webContents.isLoadingMainFrame(),
  openJob: jobId => {
    if (workspaceTask || quitting || !window || window.isDestroyed()) return
    if (window.isMinimized()) window.restore()
    window.show()
    window.focus()
    window.webContents.send('notebook:desktop-notification-open', jobId)
  },
})
const PODCAST_ID = /^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/

// The restore drill contract. The prefix and the handoff format are owned by
// `personalization::repo::REVOKED_PREFIX` and `workspace_backup`'s
// HANDOFF_FORMAT; tests/r4-22.test.mjs reads this file and both sources and
// refuses to pass when the three drift apart.
const REVOCATION_LEDGER_PREFIX = 'personalization.revoked.v1:'
const RESTORE_HANDOFF_FILE = 'restore-ledger.json'
const RESTORE_HANDOFF_FORMAT = 'open-notebook-rust-revocation-handoff'
const RESTORE_DRILL_FORMAT = 'open-notebook-rust-restore-drill'

/** The platform label the release proof carries: the same names Rust's
 *  `std::env::consts::OS` reports, so a proof cannot be signed off on one
 *  platform and used as another's. */
function currentPlatform() {
  return ({ win32: 'windows', darwin: 'macos' })[process.platform] || process.platform
}

function resolveCoreBinary() {
  return app.isPackaged
    ? path.join(process.resourcesPath, 'core', `open-notebook-core${process.platform === 'win32' ? '.exe' : ''}`)
    : (process.env.ON_CORE_BIN || path.join(root, 'target/release', `open-notebook-core${process.platform === 'win32' ? '.exe' : ''}`))
}

/** Run a core workspace worker and keep what it printed. `--workspace-unpack`
 *  answers with one JSON line: the restore drill manifest. */
function runWorkspaceDrill(binary, ...args) {
  return new Promise((resolve, reject) => {
    execFile(binary, args, { env: {}, windowsHide: true, shell: false, maxBuffer: 16 * 1024 * 1024 }, (error, stdout, stderr) => {
      let manifest
      for (const line of String(stdout).split(/\r?\n/)) {
        try {
          const value = JSON.parse(line)
          if (value?.format === RESTORE_DRILL_FORMAT) manifest = value
        } catch { /* not the manifest */ }
      }
      if (error || manifest?.restore?.status !== 'verified') {
        const failure = new Error(stderr.trim() || '工作区恢复校验未通过，未替换当前工作区。')
        failure.manifest = manifest
        reject(failure)
        return
      }
      resolve(manifest)
    })
  })
}

/** The current workspace's deletion ledger, copied row for row out of
 *  `app_settings`. Returns `undefined` when there is no database yet (a new
 *  machine), and an explicit error payload when the ledger exists but cannot be
 *  read: that must stop the restore instead of releasing items the current
 *  workspace deleted. */
async function revocationHandoff(dataDir) {
  const database = path.join(dataDir, 'notebook.sqlite3')
  try {
    if (!(await fs.stat(database)).isFile()) return undefined
  } catch { return undefined }
  let db
  try {
    const { DatabaseSync } = require('node:sqlite')
    db = new DatabaseSync(database, { readOnly: true })
    db.exec('PRAGMA busy_timeout=4000')
    const rows = db.prepare('SELECT key,value FROM app_settings WHERE key LIKE ?').all(`${REVOCATION_LEDGER_PREFIX}%`)
    return {
      format: RESTORE_HANDOFF_FORMAT,
      version: 1,
      ledgers: rows.map(row => ({ notebook_id: String(row.key).slice(REVOCATION_LEDGER_PREFIX.length), value: String(row.value) })),
    }
  } catch (error) {
    return { format: RESTORE_HANDOFF_FORMAT, version: 1, error: String(error?.message || error) }
  } finally { db?.close() }
}

/** Stage the handoff for the worker. The staging directory is created by this
 *  process and is empty, which is exactly what the worker requires. */
async function stageRevocationHandoff(staging, dataDir) {
  if (!dataDir) return false
  const handoff = await revocationHandoff(dataDir)
  if (!handoff) return false
  await fs.writeFile(path.join(staging, RESTORE_HANDOFF_FILE), JSON.stringify(handoff), { encoding: 'utf8', mode: 0o600, flag: 'wx' })
  return true
}

/** What the restore dialog tells the user the drill checked. */
function drillSummary(manifest, staged) {
  const media = manifest.restore.media
  const mediaCount = media.originals + media.podcasts + media.short_videos + media.cinematic + media.render_files
  return [
    `校验：${manifest.restore.files} 个文件，${mediaCount} 个媒体，外键 0 冲突`,
    `${manifest.privacy.sealed} 条个性化记录已隔离待确认`,
    staged ? `已合并当前删除记录 ${manifest.privacy.merged} 条` : '没有当前删除账本，历史记录默认隔离',
  ].join('；')
}

function restoreDrillRequest(env) {
  if (!env.ON_RESTORE_DRILL_ARCHIVE) return undefined
  const archive = path.resolve(env.ON_RESTORE_DRILL_ARCHIVE)
  return {
    archive,
    source: env.ON_RESTORE_DRILL_SOURCE ? path.resolve(env.ON_RESTORE_DRILL_SOURCE) : undefined,
    target: path.resolve(env.ON_RESTORE_DRILL_TARGET || `${archive}.restored-${process.pid}`),
    out: env.ON_RESTORE_DRILL_OUT ? path.resolve(env.ON_RESTORE_DRILL_OUT) : undefined,
    expectPlatform: env.ON_RESTORE_DRILL_EXPECT_PLATFORM || currentPlatform(),
  }
}

/** The replayable release drill, run from the desktop entry without a window:
 *  back the source workspace up (when given), restore it through the same
 *  worker the product uses, and print a release proof that stays on disk for
 *  the next run to compare.
 *
 *  Exit codes: 0 verified, 2 read-only degrade (too old or too new), 1 failed
 *  or a proof that does not belong to the platform this run speaks for. */
async function runDesktopDrill(request) {
  const binary = resolveCoreBinary()
  const report = {
    format: 'open-notebook-rust-desktop-drill',
    version: 1,
    platform: currentPlatform(),
    expected_platform: request.expectPlatform,
    artifact: request.archive,
    status: 'failed',
  }
  let code = 1
  let manifest
  try {
    if (request.source) {
      await runWorkspaceWorker(binary, '--workspace-backup', request.source, request.archive)
      report.backup = 'written'
    }
    await fs.mkdir(request.target, { recursive: true })
    for (const entry of await fs.readdir(request.target)) {
      await fs.rm(path.join(request.target, entry), { recursive: true, force: true })
    }
    report.handoff = await stageRevocationHandoff(request.target, request.source) ? 'staged' : 'absent'
    manifest = await runWorkspaceDrill(binary, '--workspace-unpack', request.archive, request.target)
    Object.assign(report, {
      schema: manifest.schema,
      restore: manifest.restore.status,
      privacy: manifest.privacy,
      checks: manifest.checks,
    })
    if (manifest.platform !== request.expectPlatform) {
      report.error = `此恢复证明来自 ${manifest.platform}，不能作为 ${request.expectPlatform} 的发布证据。`
      code = 1
    } else {
      report.status = 'verified'
      code = 0
    }
  } catch (error) {
    manifest = error.manifest
    report.error = error.message
    if (manifest) {
      Object.assign(report, {
        status: manifest.restore.status === 'read_only' ? 'read_only' : 'failed',
        reason: manifest.restore.reason,
        schema: manifest.schema,
        restore: manifest.restore.status,
        privacy: manifest.privacy,
        checks: manifest.checks,
      })
      code = manifest.restore.status === 'read_only' ? 2 : 1
    }
  }
  report.manifest = manifest || null
  const line = `${JSON.stringify(report)}\n`
  await new Promise(resolve => process.stdout.write(line, resolve))
  if (request.out) await fs.writeFile(request.out, `${JSON.stringify(report, null, 2)}\n`, { encoding: 'utf8' })
  return code
}


function register(channel, callback, workspace = false) {
  ipcMain.handle(channel, async (event, ...args) => {
    if (!trustedRenderer(event, window, developmentUrl)) return { ok: false, error: '请求来自未授权页面。' }
    if (workspaceTask || quitting) return { ok: false, error: '工作区正在备份、恢复或关闭。' }
    const task = Promise.resolve().then(() => callback(...args))
    if (workspace) {
      workspaceTask = task
      podcastMicrophone.revoke()
    } else {
      activeRequests.add(task)
      if (channel === 'notebook:import-files' || channel === 'notebook:import'
          || (channel === 'notebook:request' && args[0] !== 'GET')) activeWrites.add(task)
    }
    try { return { ok: true, data: await task } }
    catch (error) { return { ok: false, error: error.message || '操作失败，请重试。', code: error.code } }
    finally {
      if (workspace) workspaceTask = undefined
      else {
        activeRequests.delete(task)
        activeWrites.delete(task)
      }
    }
  })
}

function requireId(value) {
  if (typeof value !== 'string' || !/^[A-Za-z0-9:_-]{1,160}$/.test(value)) throw new Error('笔记本 ID 无效。')
  return value
}

async function extract(filename, jobSignal) {
  const signal = AbortSignal.any([documentStop.signal, jobSignal])
  signal.throwIfAborted()
  const extension = path.extname(filename).slice(1)
  if (DOCUMENT_EXTENSIONS.includes(extension)) return extractDocument(core.binary, filename, extension, signal)
  if (extractors.size >= 2) throw new Error('已有文件正在导入，请等待完成。')
  const child = utilityProcess.fork(path.join(__dirname, 'extract.mjs'), [], { serviceName: 'Notebook Document Import', stdio: 'pipe' })
  extractors.add(child)
  try {
    return await readUtilityResult(child, filename, signal, extension === 'pdf' ? 600_000 : 120_000)
  } finally { extractors.delete(child) }
}

function registerBridge() {
  const imports = createFileImports({
    dataDir, extract, request: (...args) => core.request(...args),
    pick: () => dialog.showOpenDialog(window, { title: '添加研究资料', properties: ['openFile', 'multiSelections'], filters: [{ name: '研究资料', extensions: FILE_EXTENSIONS }] }),
  })
  async function pauseWorkspace() {
    imports.pause()
    streams.closeAll()
    await Promise.allSettled(activeRequests)
    documentStop.abort()
    for (const child of extractors) child.kill()
    await core.stop()
    await imports.idle()
  }
  function resumeWorkspace() {
    documentStop = new AbortController()
    imports.resume()
  }
  async function reopenWorkspace(nextVault, resumeScheduler = true) {
    core = new CoreProcess(core.binary, dataDir, { deferScheduler: true })
    await startWorkspaceCore(nextVault)
    vault = nextVault
    if (resumeScheduler) await core.request('POST', '/api/jobs/scheduler/resume', {})
  }
  async function withPausedScheduler(action) {
    const runningCore = core
    try {
      await runningCore.request('POST', '/api/jobs/scheduler/pause', {})
      return await action()
    }
    finally {
      if (core === runningCore && runningCore.port) {
        await runningCore.request('POST', '/api/jobs/scheduler/resume', {}).catch(() => {
          console.error('无法恢复任务调度，请重新打开应用。')
        })
      }
    }
  }
  const workspaceFilter = [{ name: 'Open Notebook 工作区备份', extensions: ['onworkspace'] }]
  const checkBackupIdle = () => assertBackupIdle(
    (...args) => core.request(...args),
    // File imports are covered by the submission IPC and then by their
    // persisted jobs. A final desktop poll may outlive a completed job.
    () => activeWrites.size > 0 || streams.hasOpen(),
  )
  register('notebook:workspace-backup', async () => {
    await checkBackupIdle()
    const result = await dialog.showSaveDialog(window, { title: '备份整个工作区', defaultPath: 'Open Notebook.onworkspace', filters: workspaceFilter })
    if (result.canceled || !result.filePath) return false
    return withPausedScheduler(async () => {
      await checkBackupIdle()
      try {
        await pauseWorkspace()
        try { await runWorkspaceWorker(core.binary, '--workspace-backup', dataDir, result.filePath) }
        finally { await reopenWorkspace(vault) }
        return true
      } finally { resumeWorkspace() }
    })
  }, true)
  register('notebook:workspace-restore', async () => {
    const result = await dialog.showOpenDialog(window, { title: '选择工作区备份', properties: ['openFile'], filters: workspaceFilter })
    if (result.canceled || !result.filePaths[0]) return false
    const answer = await dialog.showMessageBox(window, {
      type: 'warning', message: '恢复这个工作区？', detail: '备份将替换当前工作区。恢复前的工作区会另存一份。',
      buttons: ['取消', '恢复工作区'], defaultId: 0, cancelId: 0,
    })
    if (answer.response !== 1) return false
    const staging = await fs.mkdtemp(`${dataDir}.incoming-`)
    try {
      // The current ledger travels with the restore: the worker merges it, so a
      // deletion made after the backup cannot come back, and refuses the whole
      // restore when the ledger exists but cannot be read.
      const staged = await stageRevocationHandoff(staging, dataDir)
      const manifest = await runWorkspaceDrill(core.binary, '--workspace-unpack', result.filePaths[0], staging)
      const previousPath = await withPausedScheduler(async () => {
        await pauseWorkspace()
        desktopNotifications.clear()
        const oldVault = vault
        return installWorkspace(dataDir, staging, {
          reopenRestored: async () => {
            const restoredVault = new KeyVault(path.join(dataDir, 'providers.secrets.json'), safeStorage)
            await restoredVault.init()
            await reopenWorkspace(restoredVault, false)
          },
          stopRestored: () => core.stop(),
          reopenPrevious: () => reopenWorkspace(oldVault),
        })
      })
      await core.request('POST', '/api/jobs/scheduler/resume', {})
      if (window && !window.isDestroyed()) {
        // The previous-workspace path stays the last line: the existing UI test
        // reads it from there, and the drill summary is additive above it.
        await dialog.showMessageBox(window, { type: 'info', message: '工作区已恢复', detail: `${drillSummary(manifest, staged)}\n恢复前的工作区保存在\n${previousPath}` })
      }
    } finally {
      resumeWorkspace()
      await fs.rm(staging, { recursive: true, force: true }).catch(() => {})
    }
    setImmediate(() => { if (window && !window.isDestroyed()) window.webContents.reload() })
    return true
  }, true)
  register('notebook:desktop-notifications-get', desktopNotifications.getEnabled)
  register('notebook:desktop-notifications-set', desktopNotifications.setEnabled)
  register('notebook:runtime', () => ({ state: core.state, version: app.getVersion(), error: core.error, key_storage: vault.available ? 'encrypted' : 'memory' }))
  let providerChanges = Promise.resolve()
  function updateProvider(method, requestPath, body) {
    const task = providerChanges.then(async () => {
      if (vault.legacy || (vault.readError && method === 'POST' && body?.id)) {
        const providers = await core.request('GET', '/api/providers')
        const saved = providers.find(provider => provider.id === body?.id)
        if (vault.readError && saved && providerScope(saved) !== providerScope(body)) {
          throw new Error('凭据文件无法读取，请先检查凭据文件再修改模型服务地址或类型。')
        }
        await vault.bindLegacy(providers)
      }
      const result = await core.request(method, requestPath, body)
      if (method === 'DELETE') await vault.remove(requestPath.split('/').at(-1))
      else if (typeof body?.api_key === 'string') await vault.set(result, body.api_key)
      else await vault.discardOtherEndpoint(result)
      return result
    })
    providerChanges = task.catch(() => {})
    return task
  }
  register('notebook:request', async (method, requestPath, body) => {
    validateRequest(method, requestPath, body)
    if ((method === 'POST' && requestPath === '/api/providers') ||
        (method === 'DELETE' && requestPath.startsWith('/api/providers/'))) {
      return updateProvider(method, requestPath, body)
    }
    const result = await core.request(method, requestPath, body)
    if (method === 'POST' && /^\/api\/jobs\/[^/]+\/retry$/.test(requestPath)) imports.schedule(result)
    if (method === 'POST' && /^\/api\/jobs\/[^/]+\/cancel$/.test(requestPath)) {
      imports.confirmCancellation(requestPath.split('/')[3], result)
    }
    return result
  })
  register('notebook:pick-import-files', imports.pickFiles)
  register('notebook:drop-import-files', imports.acceptFiles)
  register('notebook:stream-open', streams.open)
  register('notebook:stream-read', streams.read)
  register('notebook:stream-close', id => streams.close(id))
  register('notebook:import-files', imports.importFiles)
  // A PDF fetched from an address is staged by the core, so no submission
  // reached this process. The renderer only reports that an item is waiting for
  // extraction; the asset key stays here.
  register('notebook:reconcile-import-extractions', imports.reconcile)
  register('notebook:arm-podcast-microphone', podcastMicrophone.arm)
  register('notebook:podcast-audio', async (episodeId, notebookId, timelineId) => {
    if (typeof episodeId !== 'string' || !PODCAST_ID.test(episodeId)) return null
    try {
      let filename = `${episodeId}.mp3`
      if (notebookId !== undefined || timelineId !== undefined) {
        requireId(notebookId)
        if (timelineId !== null && (typeof timelineId !== 'string' || !PODCAST_ID.test(timelineId))) return null
        const episodes = await core.request('GET', `/api/notebooks/${notebookId}/podcasts`)
        const episode = episodes.find(item => item.notebook_id === notebookId && item.id === episodeId)
        if (!episode?.has_audio || episode.timeline_id !== timelineId) return null
        if (timelineId !== null && episode.audio_format === 'wav') filename = `${timelineId}.wav`
        else if (timelineId !== null || episode.audio_format !== 'mp3') return null
      }
      const directory = path.join(await fs.realpath(dataDir), 'assets', 'podcasts')
      if (await fs.realpath(directory) !== directory) return null
      const candidate = path.join(directory, filename)
      const stat = await fs.lstat(candidate)
      if (!stat.isFile() || stat.size > 24 * 1024 * 1024) return null
      const real = await fs.realpath(candidate)
      if (path.dirname(real) !== directory) return null
      return new Uint8Array(await fs.readFile(real))
    } catch { return null }
  })
  register('notebook:source-pdf', async (sourceId, notebookId) => {
    if (typeof sourceId !== 'string' || !/^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/.test(sourceId)) return null
    try {
      const assetsDir = await fs.realpath(path.join(dataDir, 'assets'))
      const candidate = path.join(assetsDir, `${sourceId}.pdf`)
      const stat = await fs.lstat(candidate)
      if (!stat.isFile() || stat.size > 50 * 1024 * 1024) return null
      const real = await fs.realpath(candidate)
      if (path.dirname(real) !== assetsDir) return null
      const bytes = await fs.readFile(real)
      if (notebookId !== undefined) {
        requireId(notebookId)
        const { source } = await core.request('GET', `/api/sources/${sourceId}`)
        if (source?.kind !== 'pdf' || !source.notebook_ids.includes(notebookId)) return null
      }
      return new Uint8Array(bytes)
    } catch { return null }
  })
  register('notebook:export', async notebookId => {
    requireId(notebookId)
    const bundle = await core.request('GET', `/api/notebooks/${notebookId}/export`)
    const serialized = JSON.stringify(bundle, null, 2)
    if (Buffer.byteLength(serialized, 'utf8') > 256 * 1024 * 1024) throw new Error('该笔记本的 JSON 备份超过 256 MB，请先拆分笔记本。原数据未改动。')
    const result = await dialog.showSaveDialog(window, { title: '导出笔记本', defaultPath: 'notebook-export.json', filters: [{name: 'Notebook JSON', extensions: ['json']}] })
    if (result.canceled || !result.filePath) return false
    await fs.writeFile(result.filePath, serialized, { encoding: 'utf8', mode: 0o600 })
    return true
  })
  register('notebook:import', async () => {
    const result = await dialog.showOpenDialog(window, { title: '导入原生笔记本备份', properties: ['openFile'], filters: [{name:'Notebook JSON', extensions:['json']}] })
    if (result.canceled || !result.filePaths[0]) return null
    const filename = result.filePaths[0]
    if ((await fs.stat(filename)).size > 256 * 1024 * 1024) throw new Error('备份超过 256 MB，请拆分笔记本后导入。')
    let bundle
    try { bundle = JSON.parse(await fs.readFile(filename, 'utf8')) } catch { throw new Error('备份不是有效的 JSON 文件。') }
    return core.request('POST', '/api/import', { bundle })
  })
}

async function startWorkspaceCore(keyVault) {
  await core.start()
  const providers = await core.request('GET', '/api/providers')
  await keyVault.bindLegacy(providers)
  for (const provider of providers) {
    const key = await keyVault.get(provider)
    if (key) await core.request('POST', '/api/providers', { ...provider, api_key: key })
  }
}

async function registerProtocol() {
  const directory = await fs.realpath(path.resolve(__dirname, '../dist'))
  const mime = {'.html':'text/html; charset=utf-8','.js':'text/javascript; charset=utf-8','.css':'text/css; charset=utf-8','.svg':'image/svg+xml','.png':'image/png','.woff2':'font/woff2','.ico':'image/x-icon'}
  protocol.handle('notebook', async request => {
    try {
      const url = new URL(request.url)
      if (url.hostname !== 'app' || request.method !== 'GET') return new Response('Not found', {status:404})
      const relative = decodeURIComponent(url.pathname === '/' ? '/index.html' : url.pathname).slice(1)
      const file = path.resolve(directory, relative)
      if (!file.startsWith(directory + path.sep)) return new Response('Not found', {status:404})
      const real = await fs.realpath(file)
      if (!real.startsWith(directory + path.sep)) return new Response('Not found', {status:404})
      const type = mime[path.extname(real).toLowerCase()]
      if (!type || (await fs.stat(real)).size > 20 * 1024 * 1024) return new Response('Not found', {status:404})
      const headers = new Headers({'Content-Type':type})
      headers.set('Content-Security-Policy', "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; font-src 'self'; media-src 'self' blob:; connect-src 'none'; object-src 'none'; base-uri 'none'; frame-src 'none'; frame-ancestors 'none'")
      headers.set('X-Content-Type-Options', 'nosniff')
      return new Response(await fs.readFile(real), {status:200, headers})
    } catch { return new Response('Not found', {status:404}) }
  })
}

async function createWindow() {
  window = new BrowserWindow({ width: 1480, height: 960, minWidth: 1000, minHeight: 680, show: false, backgroundColor: '#f6f7f4', title: 'Open Notebook · Rust', webPreferences: { preload: path.join(__dirname, 'preload.cjs'), nodeIntegration: false, contextIsolation: true, sandbox: true, webSecurity: true, spellcheck: false } })
  window.webContents.setWindowOpenHandler(({url}) => {
    try {
      const target = new URL(url)
      if (['http:', 'https:'].includes(target.protocol) && !target.username && !target.password) void shell.openExternal(target.href).catch(() => {})
    } catch { /* Never forward unknown schemes to the OS. */ }
    return { action: 'deny' }
  })
  window.webContents.on('will-navigate', event => event.preventDefault())
  const releasePageResources = () => {
    streams.closeAll()
    podcastMicrophone.revoke()
  }
  window.webContents.on('did-start-navigation', details => {
    if (details.isMainFrame && !details.isSameDocument) releasePageResources()
  })
  window.webContents.on('did-navigate', releasePageResources)
  window.webContents.on('render-process-gone', releasePageResources)
  window.webContents.once('destroyed', releasePageResources)
  window.once('ready-to-show', () => window.show())
  window.on('closed', () => { window = null })
  if (developmentUrl) await window.loadURL(developmentUrl)
  else await window.loadURL('notebook://app/index.html')
}

app.on('web-contents-created', (_, contents) => contents.on('will-attach-webview', event => event.preventDefault()))
const restoreDrill = restoreDrillRequest(process.env)
if (restoreDrill) {
  // The release drill runs from this entry without a window and without the
  // user's normal data directory: the only state it touches is what the caller
  // named. See runDesktopDrill for the exit codes.
  app.whenReady().then(async () => {
    const code = await runDesktopDrill(restoreDrill)
    app.exit(code)
  })
} else if (!app.requestSingleInstanceLock()) app.quit()
else {
  app.on('second-instance', () => { if (window) { if (window.isMinimized()) window.restore(); window.focus() } })
  app.whenReady().then(async () => {
    if (process.platform === 'win32') app.setAppUserModelId('org.opennotebook.rust.desktop')
    session.defaultSession.setPermissionRequestHandler(podcastMicrophone.handleRequest)
    // Send media permission through the one-time request handler.
    session.defaultSession.setPermissionCheckHandler(() => false)
    session.defaultSession.setDisplayMediaRequestHandler((_, callback) => callback({}))
    await recoverInterruptedRestore(dataDir)
    await fs.mkdir(dataDir, {recursive:true,mode:0o700})
    vault = new KeyVault(path.join(dataDir, 'providers.secrets.json'), safeStorage)
    await vault.init()
    const binary = resolveCoreBinary()
    core = new CoreProcess(binary, dataDir, { deferScheduler: true })
    try {
      await startWorkspaceCore(vault)
      await core.request('POST', '/api/jobs/scheduler/resume', {})
    } catch (error) {
      core.error = error.message
      if (!core.port) core.state = 'error'
    }
    if (!developmentUrl) await registerProtocol()
    registerBridge()
    Menu.setApplicationMenu(Menu.buildFromTemplate([
      ...(process.platform === 'darwin' ? [{ role: 'appMenu' }] : []),
      { label: '编辑', submenu: [{role:'undo'}, {role:'redo'}, {type:'separator'}, {role:'cut'}, {role:'copy'}, {role:'paste'}, {role:'selectAll'}] },
      { label: '查看', submenu: [{role:'resetZoom'}, {role:'zoomIn'}, {role:'zoomOut'}, {type:'separator'}, {role:'togglefullscreen'}, ...(!app.isPackaged ? [{role:'toggleDevTools'}] : [])] },
    ]))
    await desktopNotifications.refreshPreference().catch(() => {})
    await createWindow()
    desktopNotifications.start()
    app.on('activate', () => { if (BrowserWindow.getAllWindows().length === 0) createWindow() })
  }).catch(async () => { await dialog.showMessageBox({type:'error',message:'应用初始化失败，请检查数据目录和安装文件。'}); app.quit() })
  app.on('window-all-closed', () => { if (process.platform !== 'darwin') app.quit() })
  app.on('before-quit', event => {
    if (quitting) return
    event.preventDefault()
    quitting = true
    desktopNotifications.stop()
    podcastMicrophone.revoke()
    Promise.resolve(workspaceTask).catch(() => {}).then(() => {
      documentStop.abort()
      for (const child of extractors) child.kill()
      return core?.stop()
    }).catch(() => {
      console.error('Rust 核心未在退出期限内关闭。')
    }).finally(() => app.quit())
  })
}
