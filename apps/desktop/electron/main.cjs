'use strict'

const { app, BrowserWindow, ipcMain, dialog, safeStorage, protocol, session, Menu, utilityProcess, shell } = require('electron')
const path = require('node:path')
const fs = require('node:fs/promises')
const { CoreProcess } = require('./core-process.cjs')
const { KeyVault } = require('./key-vault.cjs')
const { validateRequest, trustedRenderer } = require('./policy.cjs')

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
const extractors = new Set()
const dataDir = path.resolve(process.env.ON_DATA_DIR || path.join(app.getPath('userData'), 'native'))
// Keep original-file publication and global deletion in the same desktop write lane.
let sourceFileWrites = Promise.resolve()
function withSourceFiles(write) {
  const result = sourceFileWrites.then(write)
  sourceFileWrites = result.catch(() => {})
  return result
}

function register(channel, callback) {
  ipcMain.handle(channel, async (event, ...args) => {
    if (!trustedRenderer(event, window, developmentUrl)) return { ok: false, error: '请求来自未授权页面。' }
    try { return { ok: true, data: await callback(...args) } }
    catch (error) { return { ok: false, error: error.message || '操作失败，请重试。' } }
  })
}

function requireId(value) {
  if (typeof value !== 'string' || !/^[A-Za-z0-9:_-]{1,160}$/.test(value)) throw new Error('笔记本 ID 无效。')
  return value
}

async function extract(filename) {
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
    const timer = setTimeout(() => finish(new Error('文件解析超时，请拆分文件后重试。')), 120000)
    child.stdout?.resume()
    child.stderr?.resume()
    child.once('spawn', () => child.postMessage({ filename }))
    child.on('message', result => result?.ok ? finish(null, result.data) : finish(new Error(result?.error || '文件解析失败。')))
    child.once('exit', () => finish(new Error('文件解析进程意外退出。')))
  })
}

function registerBridge() {
  register('notebook:runtime', () => ({ state: core.state, version: app.getVersion(), error: core.error, key_storage: vault.available ? 'encrypted' : 'memory' }))
  register('notebook:request', async (method, requestPath, body) => {
    validateRequest(method, requestPath, body)
    if (method === 'DELETE' && requestPath.startsWith('/api/sources/')) {
      return withSourceFiles(() => core.request(method, requestPath, body))
    }
    const result = await core.request(method, requestPath, body)
    if (method === 'POST' && requestPath === '/api/providers' && Object.hasOwn(body || {}, 'api_key')) await vault.set(result.id, body.api_key)
    if (method === 'DELETE' && requestPath.startsWith('/api/providers/')) await vault.set(requestPath.split('/').at(-1), '')
    return result
  })
  register('notebook:import-files', async notebookId => {
    if (notebookId !== undefined) requireId(notebookId)
    const picked = await dialog.showOpenDialog(window, { title: '添加研究资料', properties: ['openFile', 'multiSelections'], filters: [{ name: '研究资料', extensions: ['pdf', 'txt', 'md', 'markdown'] }] })
    if (picked.canceled) return { imported: [], errors: [], warnings: [] }
    if (picked.filePaths.length > 20) throw new Error('一次最多导入 20 个文件。')
    const imported = [], errors = [], warnings = []
    for (const filename of picked.filePaths) {
      try {
        const extracted = await extract(filename)
        await withSourceFiles(async () => {
          const source = await core.request('POST', '/api/sources', { notebook_id: notebookId, ...extracted })
          imported.push(source)
          // Preserve the first original, even when an identical extraction is linked again.
          try {
            const assets = path.join(dataDir, 'assets')
            await fs.mkdir(assets, { recursive: true, mode: 0o700 })
            if (await fs.realpath(assets) !== path.join(await fs.realpath(dataDir), 'assets')) throw new Error('Invalid assets directory')
            const target = path.join(assets, `${requireId(source.id)}${path.extname(filename).toLowerCase()}`)
            try { await fs.copyFile(filename, target, require('node:fs').constants.COPYFILE_EXCL) }
            catch (error) { if (error.code !== 'EEXIST' || !(await fs.lstat(target)).isFile()) throw error }
          } catch {
            warnings.push({name:path.basename(filename),error:'资料文本及页码已导入，但原文件本地副本未保存。请保留原文件。'})
          }
        })
      } catch (error) { errors.push({ name: path.basename(filename), error: error.message || '导入失败。' }) }
    }
    return { imported, errors, warnings }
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
      headers.set('Content-Security-Policy', "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; font-src 'self'; connect-src 'none'; object-src 'none'; base-uri 'none'; frame-src 'none'; frame-ancestors 'none'")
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
    session.defaultSession.setPermissionRequestHandler((_, __, callback) => callback(false))
    session.defaultSession.setPermissionCheckHandler(() => false)
    await fs.mkdir(dataDir, {recursive:true,mode:0o700})
    vault = new KeyVault(path.join(dataDir, 'providers.secrets.json'), safeStorage)
    await vault.init()
    const binary = app.isPackaged ? path.join(process.resourcesPath, 'core', `open-notebook-core${process.platform === 'win32' ? '.exe' : ''}`) : (process.env.ON_CORE_BIN || path.join(root, 'target/release', `open-notebook-core${process.platform === 'win32' ? '.exe' : ''}`))
    core = new CoreProcess(binary, dataDir)
    try {
      await core.start()
      const providers = await core.request('GET', '/api/providers')
      for (const provider of providers) {
        const key = await vault.get(provider.id)
        if (key) await core.request('POST', '/api/providers', { ...provider, api_key: key })
      }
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
    await createWindow()
    app.on('activate', () => { if (BrowserWindow.getAllWindows().length === 0) createWindow() })
  }).catch(async () => { await dialog.showMessageBox({type:'error',message:'应用初始化失败，请检查数据目录和安装文件。'}); app.quit() })
  app.on('window-all-closed', () => { if (process.platform !== 'darwin') app.quit() })
  app.on('before-quit', event => {
    if (quitting) return
    event.preventDefault()
    quitting = true
    for (const child of extractors) child.kill()
    Promise.resolve(core?.stop()).finally(() => app.quit())
  })
}
