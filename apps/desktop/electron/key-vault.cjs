'use strict'

const fs = require('node:fs/promises')
const path = require('node:path')
const { randomUUID } = require('node:crypto')

class KeyVault {
  constructor(file, safeStorage) {
    this.file = file
    this.safeStorage = safeStorage
    this.encrypted = {}
    this.memory = new Map()
    this.available = false
    this.queue = Promise.resolve()
  }

  async init() {
    try {
      this.available = await this.safeStorage.isAsyncEncryptionAvailable()
      // Do not persist keys using Linux's plaintext/basic fallback.
      if (process.platform === 'linux') {
        const backend = this.safeStorage.getSelectedStorageBackend()
        this.available = this.available && ['gnome_libsecret', 'kwallet', 'kwallet5', 'kwallet6'].includes(backend)
      }
    } catch { this.available = false }
    try {
      const document = JSON.parse(await fs.readFile(this.file, 'utf8'))
      if (document.version !== 1 || !document.keys || typeof document.keys !== 'object') throw new Error('invalid vault')
      for (const [id, value] of Object.entries(document.keys)) {
        if (/^[A-Za-z0-9:_-]{1,160}$/.test(id) && typeof value === 'string' && value.length < 65536) this.encrypted[id] = value
      }
    } catch (error) {
      if (error.code !== 'ENOENT') this.readError = true
    }
  }

  async get(id) {
    if (this.memory.has(id)) return this.memory.get(id)
    if (!this.available || !this.encrypted[id]) return undefined
    try {
      const decoded = await this.safeStorage.decryptStringAsync(Buffer.from(this.encrypted[id], 'base64'))
      this.memory.set(id, decoded.result)
      return decoded.result
    } catch { return undefined }
  }

  async set(id, key) {
    if (typeof key !== 'string' || key.length > 16384) throw new Error('API key 格式无效。')
    if (key) this.memory.set(id, key)
    else this.memory.delete(id)
    const write = async () => {
      if (key && this.available) {
        this.encrypted[id] = (await this.safeStorage.encryptStringAsync(key)).toString('base64')
      } else {
        delete this.encrypted[id]
      }
      if (this.readError) throw new Error('凭据文件无法读取。当前 key 仅在本次运行生效，请备份数据目录后检查凭据文件。')
      await fs.mkdir(path.dirname(this.file), { recursive: true, mode: 0o700 })
      const temporary = `${this.file}.${randomUUID()}.tmp`
      try {
        await fs.writeFile(temporary, JSON.stringify({ version: 1, keys: this.encrypted }), { encoding: 'utf8', mode: 0o600, flag: 'wx' })
        await fs.rename(temporary, this.file)
      } finally { await fs.rm(temporary, {force:true}).catch(() => {}) }
    }
    const result = this.queue.then(write, write)
    this.queue = result.catch(() => {})
    await result
  }
}

module.exports = { KeyVault }
