'use strict'

const { spawn } = require('node:child_process')
const { randomBytes } = require('node:crypto')
const { existsSync } = require('node:fs')

class CoreProcess {
  constructor(binary, dataDir, { deferScheduler = false } = {}) {
    this.binary = binary
    this.dataDir = dataDir
    this.token = randomBytes(32).toString('hex')
    this.port = null
    this.child = null
    this.state = 'starting'
    this.error = undefined
    this.stopping = false
    this.deferScheduler = deferScheduler
  }

  async start() {
    if (!existsSync(this.binary)) {
      this.state = 'error'
      this.error = '未找到 Rust 核心。请在源码目录运行 npm run build，或安装完整桌面包。'
      throw new Error(this.error)
    }
    await new Promise((resolve, reject) => {
      let settled = false
      const fail = (message) => {
        this.state = 'error'
        this.error = message
        if (!settled) { settled = true; clearTimeout(timer); reject(new Error(message)) }
      }
      const child = spawn(this.binary, ['--data-dir', this.dataDir], {
        env: { ...process.env, ON_SESSION_TOKEN: this.token, ...(this.deferScheduler && { ON_DEFER_SCHEDULER: '1' }) },
        stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true,
      })
      this.child = child
      const timer = setTimeout(() => {
        fail('Rust 核心启动超时。请检查数据目录是否可写。')
        child.kill()
      }, 30000)
      let buffer = ''
      child.stdout.setEncoding('utf8')
      child.stdout.on('data', (chunk) => {
        buffer += chunk
        if (buffer.length > 65536) { fail('Rust 核心启动协议无效。'); child.kill(); return }
        let index
        while ((index = buffer.indexOf('\n')) >= 0) {
          const line = buffer.slice(0, index)
          buffer = buffer.slice(index + 1)
          try {
            const ready = JSON.parse(line)
            if (!settled && ready.event === 'ready' && Number.isInteger(ready.port) && ready.port > 0 && ready.port <= 65535) {
              this.port = ready.port
              this.state = 'ready'
              settled = true
              clearTimeout(timer)
              resolve()
            }
          } catch { /* Non-protocol output never reaches the renderer. */ }
        }
      })
      // Drain stderr without retaining provider responses or potential secrets.
      child.stderr.resume()
      child.on('error', () => fail('无法运行 Rust 核心。请确认安装包与操作系统及 CPU 架构一致。'))
      child.on('exit', () => {
        this.port = null
        if (!this.stopping) fail('Rust 核心已退出。已保存的数据仍在本机，请重新启动应用。')
      })
    })
    const health = await this.request('GET', '/api/health')
    if (health.runtime !== 'rust') throw new Error('后端身份校验失败。')
    return health
  }

  async fetchResponse(method, path, serialized, signal) {
    if (this.state !== 'ready' || !this.port) throw new Error(this.error || 'Rust 核心尚未就绪。')
    try {
      return await fetch(`http://127.0.0.1:${this.port}${path}`, {
        method,
        headers: { Authorization: `Bearer ${this.token}`, 'Content-Type': 'application/json' },
        body: serialized, signal, redirect: 'error',
      })
    } catch (error) {
      if (error.name === 'TimeoutError') throw new Error('请求超过 3 分钟。请检查模型服务，再刷新会话查看是否已经保存。')
      throw new Error('无法连接 Rust 核心，请重新启动应用。')
    }
  }

  async request(method, path, body) {
    const response = await this.fetchResponse(method, path, body === undefined ? undefined : JSON.stringify(body), AbortSignal.timeout(180000))
    const payload = await response.json().catch(() => ({error: '后端返回了无效数据。'}))
    if (!response.ok) {
      const error = new Error(payload.error || `请求失败（${response.status}）。`)
      error.status = response.status
      // The core's typed code decides behaviour downstream, so it travels with
      // the message rather than being flattened into text the caller must parse.
      if (payload.code) error.code = payload.code
      throw error
    }
    return payload
  }

  async stop() {
    this.stopping = true
    const child = this.child
    if (!child?.pid || child.exitCode !== null || child.signalCode !== null) return
    await new Promise((resolve, reject) => {
      const onExit = () => finish()
      const finish = error => {
        clearTimeout(force)
        clearTimeout(deadline)
        child.off('exit', onExit)
        if (error) reject(error)
        else resolve()
      }
      const kill = () => {
        try { child.kill('SIGKILL') } catch (error) { finish(error) }
      }
      // Sending a kill signal does not mean the process has released its SQLite handles.
      const force = setTimeout(kill, 2_000)
      const deadline = setTimeout(() => finish(new Error('Rust 核心退出超时。')), 5_000)
      child.once('exit', onExit)
      if (child.stdin && !child.stdin.destroyed) child.stdin.end()
      else kill()
    })
  }
}

module.exports = { CoreProcess }
