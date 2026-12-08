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
  readSourcePdf: sourceId => invoke('notebook:source-pdf', sourceId),
  readPodcastAudio: episodeId => invoke('notebook:podcast-audio', episodeId),
  exportNotebook: (notebookId) => invoke('notebook:export', notebookId),
  importNotebook: () => invoke('notebook:import'),
  backupWorkspace: () => invoke('notebook:workspace-backup'),
  restoreWorkspace: () => invoke('notebook:workspace-restore'),
  runtime: () => invoke('notebook:runtime'),
}))
