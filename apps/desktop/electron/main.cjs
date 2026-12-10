'use strict'

const { app, BrowserWindow, ipcMain, dialog, safeStorage, protocol, session, Menu, Notification, utilityProcess, shell } = require('electron')
const path = require('node:path')
const fs = require('node:fs/promises')
const { CoreProcess } = require('./core-process.cjs')
const { KeyVault, providerScope } = require('./key-vault.cjs')
const { createFileImports, FILE_EXTENSIONS } = require('./file-imports.cjs')
const { DOCUMENT_EXTENSIONS, extractDocument } = require('./document-imports.cjs')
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

async function extract(filename) {
  const extension = path.extname(filename).slice(1)
  if (DOCUMENT_EXTENSIONS.includes(extension)) return extractDocument(core.binary, filename, extension, documentStop.signal)
  if (extractors.size >= 2) throw new Error('已有文件正在导入，请等待完成。')
  return new Promise((resolve, reject) => {
    const child = utilityProcess.fork(path.join(__dirname, 'extract.mjs'), [], { serviceName: 'Notebook Document Import', stdio: 'pipe' })
    extractors.add(child)
    let settled = false
    const finish = (error, value) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      extractors.delete(child)
      child.kill()
      if (error) reject(error)
      else resolve(value)
    }
    const timer = setTimeout(() => finish(new Error('文件解析超时，请拆分文件后重试。')), extension === 'pdf' ? 600_000 : 120_000)
    child.stdout?.resume()
    child.stderr?.resume()
    child.once('spawn', () => child.postMessage({ filename }))
    child.on('message', result => result?.ok ? finish(null, result.data) : finish(Object.assign(new Error(result?.error || '文件解析失败。'), { extractionFailure: result?.extractionFailure })))
    child.once('exit', () => finish(new Error('文件解析进程意外退出。')))
  })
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
      await runWorkspaceWorker(core.binary, '--workspace-unpack', result.filePaths[0], staging)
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
        await dialog.showMessageBox(window, { type: 'info', message: '工作区已恢复', detail: `恢复前的工作区保存在\n${previousPath}` })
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
if (!app.requestSingleInstanceLock()) app.quit()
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
    const binary = app.isPackaged ? path.join(process.resourcesPath, 'core', `open-notebook-core${process.platform === 'win32' ? '.exe' : ''}`) : (process.env.ON_CORE_BIN || path.join(root, 'target/release', `open-notebook-core${process.platform === 'win32' ? '.exe' : ''}`))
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
