'use strict'

const { contextBridge, ipcRenderer } = require('electron')
async function invoke(channel, ...args) {
  const result = await ipcRenderer.invoke(channel, ...args)
  if (!result || !result.ok) throw new Error(result?.error || '应用请求失败。')
  return result.data
}
contextBridge.exposeInMainWorld('notebook', Object.freeze({
  request: (method, path, body) => invoke('notebook:request', method, path, body),
  openStream: (method, path, body) => invoke('notebook:stream-open', method, path, body),
  readStream: handle => invoke('notebook:stream-read', handle),
  closeStream: handle => invoke('notebook:stream-close', handle),
  pickImportFiles: () => invoke('notebook:pick-import-files'),
  importFiles: (selection, options) => invoke('notebook:import-files', selection, options),
  exportNotebook: (notebookId) => invoke('notebook:export', notebookId),
  importNotebook: () => invoke('notebook:import'),
  runtime: () => invoke('notebook:runtime'),
}))
