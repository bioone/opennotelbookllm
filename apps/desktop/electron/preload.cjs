'use strict'

const { contextBridge, ipcRenderer, webUtils } = require('electron')
async function invoke(channel, ...args) {
  const result = await ipcRenderer.invoke(channel, ...args)
  if (!result || !result.ok) {
    const error = new Error(result?.error || '应用请求失败。')
    // Carry the core's typed code through, so the renderer branches on it
    // instead of matching the wording of a message.
    if (result?.code) error.code = result.code
    throw error
  }
  return result.data
}
contextBridge.exposeInMainWorld('notebook', Object.freeze({
  request: (method, path, body) => invoke('notebook:request', method, path, body),
  openStream: (method, path, body) => invoke('notebook:stream-open', method, path, body),
  readStream: handle => invoke('notebook:stream-read', handle),
  closeStream: handle => invoke('notebook:stream-close', handle),
  pickImportFiles: () => invoke('notebook:pick-import-files'),
  dropImportFiles: files => {
    if (!Array.isArray(files)) throw new Error('无效的拖拽文件列表。')
    const paths = files.map(file => webUtils.getPathForFile(file)).filter(Boolean)
    return invoke('notebook:drop-import-files', paths)
  },
  importFiles: (selection, options) => invoke('notebook:import-files', selection, options),
  reconcileImportExtractions: () => invoke('notebook:reconcile-import-extractions'),
  readSourcePdf: (sourceId, notebookId) => invoke('notebook:source-pdf', sourceId, notebookId),
  readPodcastAudio: (episodeId, notebookId, timelineId) => invoke('notebook:podcast-audio', episodeId, notebookId, timelineId),
  armPodcastMicrophone: async () => {
    if (!navigator.userActivation?.isActive) throw new Error('请点击录音按钮以启用麦克风。')
    await invoke('notebook:arm-podcast-microphone')
  },
  exportNotebook: (notebookId) => invoke('notebook:export', notebookId),
  importNotebook: () => invoke('notebook:import'),
  backupWorkspace: () => invoke('notebook:workspace-backup'),
  restoreWorkspace: () => invoke('notebook:workspace-restore'),
  getDesktopNotificationPreference: () => invoke('notebook:desktop-notifications-get'),
  setDesktopNotificationPreference: enabled => invoke('notebook:desktop-notifications-set', enabled),
  onDesktopNotificationOpen: callback => {
    if (typeof callback !== 'function') throw new TypeError('无效的通知回调。')
    const listener = (_event, jobId) => callback(jobId)
    ipcRenderer.on('notebook:desktop-notification-open', listener)
    return () => ipcRenderer.removeListener('notebook:desktop-notification-open', listener)
  },
  runtime: () => invoke('notebook:runtime'),
}))
