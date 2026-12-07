'use strict'

const { execFile } = require('node:child_process')
const fs = require('node:fs/promises')
const path = require('node:path')
const { randomUUID } = require('node:crypto')

function runWorkspaceWorker(binary, ...args) {
  return new Promise((resolve, reject) => {
    execFile(binary, args, { env: {}, windowsHide: true, shell: false, maxBuffer: 128 * 1024 }, (error, _stdout, stderr) => {
      if (error) reject(new Error(stderr.trim() || '工作区备份操作失败，请检查文件和剩余空间。'))
      else resolve()
    })
  })
}

const pendingRestore = dataDir => `${dataDir}.restore-previous`
const restoreJournal = dataDir => `${dataDir}.restore-state`

async function writeRestoreState(dataDir, state) {
  const journal = restoreJournal(dataDir)
  const temporary = `${journal}.${randomUUID()}.tmp`
  try {
    await fs.writeFile(temporary, state, { flag: 'wx', mode: 0o600, flush: true })
    await fs.rename(temporary, journal)
  } finally {
    await fs.rm(temporary, { force: true }).catch(() => {})
  }
}

async function readRestoreState(dataDir) {
  try {
    const state = await fs.readFile(restoreJournal(dataDir), 'utf8')
    if (state !== 'pending' && state !== 'activated') throw new Error('工作区恢复记录无效。')
    return state
  } catch (error) {
    if (error.code === 'ENOENT') return undefined
    throw error
  }
}

const clearRestoreState = dataDir => fs.rm(restoreJournal(dataDir), { force: true }).catch(() => {})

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

async function archiveDirectory(source, prefix) {
  const container = await fs.mkdtemp(prefix)
  const destination = path.join(container, 'workspace')
  try {
    await fs.rename(source, destination)
    return destination
  } catch (error) {
    await fs.rmdir(container).catch(() => {})
    throw error
  }
}

async function savePrevious(dataDir) {
  const previous = pendingRestore(dataDir)
  try {
    const destination = await archiveDirectory(previous, `${dataDir}.before-restore-`)
    await clearRestoreState(dataDir)
    return destination
  } catch {
    return previous
  }
}

async function recoverInterruptedRestore(dataDir) {
  const previous = pendingRestore(dataDir)
  if (!await directoryExists(previous)) {
    await clearRestoreState(dataDir)
    return
  }
  if (await directoryExists(dataDir)) {
    // Absence of a journal is the legacy layout, where a successful restore
    // could leave the previous directory behind if archiving it failed.
    if (await readRestoreState(dataDir) !== 'pending') {
      await savePrevious(dataDir)
      return
    }
    await archiveDirectory(dataDir, `${dataDir}.interrupted-restore-`)
  }
  await fs.rename(previous, dataDir)
  await clearRestoreState(dataDir)
}

async function installWorkspace(dataDir, staging, { reopenRestored, stopRestored, reopenPrevious }) {
  const previous = pendingRestore(dataDir)
  let movedOriginal = false
  let movedRestored = false
  let journalWritten = false
  try {
    if (!await directoryExists(dataDir) || await directoryExists(previous)) throw new Error('当前工作区不可替换，请检查工作区目录。')
    await writeRestoreState(dataDir, 'pending')
    journalWritten = true
    await fs.rename(dataDir, previous)
    movedOriginal = true
    await fs.rename(staging, dataDir)
    movedRestored = true
    await reopenRestored()
    await writeRestoreState(dataDir, 'activated')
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
    if (journalWritten) await clearRestoreState(dataDir)
    try { await reopenPrevious() }
    catch { throw new Error(`工作区仍在 ${dataDir}，请重新启动应用。`) }
    throw error
  }
  return savePrevious(dataDir)
}

async function assertBackupIdle(request, hasDesktopWork) {
  const busy = () => new Error('还有导入、模型请求或后台任务正在进行，请等任务完成或取消后再备份。')
  if (hasDesktopWork()) throw busy()
  const { active } = await request('GET', '/api/jobs/activity')
  if (active || hasDesktopWork()) throw busy()
}

module.exports = { runWorkspaceWorker, recoverInterruptedRestore, installWorkspace, assertBackupIdle }
