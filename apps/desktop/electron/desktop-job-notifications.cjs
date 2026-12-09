'use strict'

const fs = require('node:fs/promises')

const JOB_ID = /^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/
const states = { completed: '已完成', failed: '失败', cancelled: '已取消' }

function createDesktopJobNotifications({ Notification, preferenceFile, claim, canPoll, openJob }) {
  let enabled = false
  let generation = 0
  let changing = Promise.resolve()
  let pending = false
  let timer
  const shown = new Set()

  function clear() {
    generation++
    for (const notification of shown) notification.close()
    shown.clear()
  }

  async function refreshPreference() {
    try {
      enabled = (await fs.lstat(preferenceFile)).isFile()
    } catch (error) {
      if (error.code !== 'ENOENT') throw error
      enabled = false
    }
  }

  function setEnabled(next) {
    if (typeof next !== 'boolean') throw new Error('系统通知设置无效。')
    const task = changing.then(async () => {
      if (next && !Notification.isSupported()) throw new Error('当前系统不支持桌面通知。')
      if (next) {
        try {
          await fs.writeFile(preferenceFile, '', { flag: 'wx', mode: 0o600 })
        } catch (error) {
          if (error.code !== 'EEXIST' || !(await fs.lstat(preferenceFile)).isFile()) throw error
        }
      } else {
        try { await fs.unlink(preferenceFile) }
        catch (error) { if (error.code !== 'ENOENT') throw error }
        clear()
      }
      enabled = next
      return enabled
    })
    changing = task.catch(() => {})
    return task
  }

  function show(item, current) {
    if (!item || typeof item.job_id !== 'string' || !JOB_ID.test(item.job_id)
        || typeof item.status !== 'string' || !Object.hasOwn(states, item.status)) return
    const task = item.kind === 'podcast_speech' ? '播客脚本任务' : '工作室生成任务'
    const notification = new Notification({
      title: 'Open Notebook', body: `${task}${states[item.status]}。点击查看任务。`,
    })
    const forget = () => shown.delete(notification)
    notification.once('close', forget)
    notification.once('failed', forget)
    notification.once('click', () => {
      forget()
      if (enabled && generation === current) openJob(item.job_id)
    })
    if (shown.size >= 20) {
      const oldest = shown.values().next().value
      shown.delete(oldest)
      oldest.close()
    }
    shown.add(notification)
    notification.show()
  }

  async function poll() {
    if (pending || !enabled || !canPoll() || !Notification.isSupported()) return
    const current = generation
    pending = true
    try {
      const receipt = await claim()
      if (!enabled || generation !== current || !canPoll() || !Array.isArray(receipt?.notifications)) return
      for (const item of receipt.notifications) show(item, current)
    } finally { pending = false }
  }

  function start() {
    if (timer) return
    timer = setInterval(() => void poll().catch(() => {}), 3000)
    timer.unref()
    void poll().catch(() => {})
  }

  function stop() {
    clearInterval(timer)
    timer = undefined
    clear()
  }

  return { getEnabled: () => enabled, setEnabled, refreshPreference, poll, start, stop, clear }
}

module.exports = { createDesktopJobNotifications }
