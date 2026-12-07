'use strict'

const { execFile } = require('node:child_process')
const fs = require('node:fs/promises')
const path = require('node:path')

function runWorkspaceWorker(binary, ...args) {
  return new Promise((resolve, reject) => {
    execFile(binary, args, { env: {}, windowsHide: true, shell: false, maxBuffer: 128 * 1024 }, (error, _stdout, stderr) => {
      if (error) reject(new Error(stderr.trim() || '工作区备份操作失败，请检查文件和剩余空间。'))
      else resolve()
    })
  })
}

const pendingRestore = dataDir => `${dataDir}.restore-previous`

async function directoryExists(directory) {
  try {
    const info = await fs.lstat(directory)
    if (!info.isDirectory() || path.relative(path.join(await fs.realpath(path.dirname(directory)), path.basename(directory)), await fs.realpath(directory))) {
      throw new Error(`工作区目录无效：${directory}`)
    }
    return true
  } catch (error) {
    if (error.code === 'ENOENT') return false
    throw error
  }
}

async function savePrevious(dataDir) {
  const previous = pendingRestore(dataDir)
  const container = await fs.mkdtemp(`${dataDir}.before-restore-`).catch(() => null)
  if (!container) return previous
  const destination = path.join(container, 'workspace')
  try {
    await fs.rename(previous, destination)
    return destination
  } catch {
    await fs.rmdir(container).catch(() => {})
    return previous
  }
}

async function recoverInterruptedRestore(dataDir) {
  const previous = pendingRestore(dataDir)
  if (!await directoryExists(previous)) return
  if (await directoryExists(dataDir)) await savePrevious(dataDir)
  else await fs.rename(previous, dataDir)
}

async function installWorkspace(dataDir, staging, { reopenRestored, stopRestored, reopenPrevious }) {
  const previous = pendingRestore(dataDir)
  let movedOriginal = false
  let movedRestored = false
  try {
    if (!await directoryExists(dataDir) || await directoryExists(previous)) throw new Error('当前工作区不可替换，请检查工作区目录。')
    await fs.rename(dataDir, previous)
    movedOriginal = true
    await fs.rename(staging, dataDir)
    movedRestored = true
    await reopenRestored()
  } catch (error) {
    if (movedOriginal) {
      try {
        if (movedRestored) {
          await stopRestored()
          await fs.rename(dataDir, staging)
        }
        await fs.rename(previous, dataDir)
      } catch {
        throw new Error(`自动回退失败。原工作区仍位于 ${previous}。`)
      }
    }
    try { await reopenPrevious() }
    catch { throw new Error(`工作区仍在 ${dataDir}，请重新启动应用。`) }
    throw error
  }
  return savePrevious(dataDir)
}

module.exports = { runWorkspaceWorker, recoverInterruptedRestore, installWorkspace }
