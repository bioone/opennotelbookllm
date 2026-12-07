'use strict'

const fs = require('node:fs/promises')
const path = require('node:path')
const { randomUUID } = require('node:crypto')

const RECORD_PREFIX = 'open-notebook provider credential v3\n'
const MAX_CIPHERTEXT = 192 * 1024
const validCiphertext = value => typeof value === 'string' && value.length < MAX_CIPHERTEXT
const scopedEntry = value => typeof value?.scope === 'string' && validCiphertext(value.encrypted)

function providerScope(provider) {
  return JSON.stringify([provider.kind, new URL(provider.base_url.trim()).href.replace(/\/+$/, '')])
}

function readKey(value, scope, legacy = false) {
  if (typeof value !== 'string') return undefined
  if (!value.startsWith(RECORD_PREFIX)) return legacy ? value : undefined
  try {
    const record = JSON.parse(value.slice(RECORD_PREFIX.length))
    return record.scope === scope && typeof record.key === 'string' ? record.key : undefined
  } catch { return undefined }
}

class KeyVault {
  constructor(file, safeStorage) {
    this.file = file
    this.safeStorage = safeStorage
    this.encrypted = Object.create(null)
    this.deferred = Object.create(null)
    this.legacy = undefined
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
      if (![1, 2, 3].includes(document.version) || !document.keys || typeof document.keys !== 'object') throw new Error('invalid vault')
      if (document.version < 3 || document.deferred) this.legacy = new Map()
      for (const [id, value] of Object.entries(document.keys)) {
        if (!/^[A-Za-z0-9:_-]{1,160}$/.test(id)) continue
        if (document.version === 1 && validCiphertext(value)) this.legacy.set(id, { encrypted: value })
        if (document.version === 2 && scopedEntry(value)) this.legacy.set(id, value)
        if (document.version === 3 && scopedEntry(value)) this.encrypted[id] = value
      }
      if (document.version === 3 && document.deferred) {
        for (const [id, value] of Object.entries(document.deferred)) {
          if (/^[A-Za-z0-9:_-]{1,160}$/.test(id) && scopedEntry(value)) this.legacy.set(id, value)
        }
      }
    } catch (error) {
      if (error.code !== 'ENOENT') this.readError = true
    }
  }

  async bindLegacy(providers) {
    if (!this.legacy) return
    const encrypted = Object.assign(Object.create(null), this.encrypted)
    const deferred = Object.create(null)
    for (const provider of providers) {
      const { id } = provider
      const entry = this.legacy.get(id)
      if (!entry || encrypted[id]) continue
      const scope = providerScope(provider)
      if (entry.scope !== undefined && entry.scope !== scope) continue
      // Retain opaque legacy bytes when this machine cannot decrypt them.
      const decoded = this.available
        ? await this.safeStorage.decryptStringAsync(Buffer.from(entry.encrypted, 'base64')).catch(() => undefined)
        : undefined
      if (!decoded) {
        deferred[id] = { scope, encrypted: entry.encrypted }
        continue
      }
      const key = readKey(decoded.result, scope, true)
      if (key) encrypted[id] = { scope, encrypted: await this.seal(scope, key) }
    }
    await this.persist(encrypted, deferred)
    this.encrypted = encrypted
    this.deferred = deferred
    this.legacy = undefined
  }

  async seal(scope, key) {
    const record = RECORD_PREFIX + JSON.stringify({ scope, key })
    return (await this.safeStorage.encryptStringAsync(record)).toString('base64')
  }

  async get(provider) {
    const { id } = provider
    const scope = providerScope(provider)
    const saved = this.memory.get(id)
    if (saved?.scope === scope) return saved.key
    const stored = this.encrypted[id]
    if (!this.available || stored?.scope !== scope) return undefined
    try {
      const decoded = await this.safeStorage.decryptStringAsync(Buffer.from(stored.encrypted, 'base64'))
      const key = readKey(decoded.result, scope)
      if (key) this.memory.set(id, { scope, key })
      return key
    } catch { return undefined }
  }

  async set(provider, key) {
    if (typeof key !== 'string' || key.length > 16384) throw new Error('API key 格式无效。')
    const { id } = provider
    const scope = providerScope(provider)
    if (!key) return this.remove(id)
    this.memory.set(id, { scope, key })
    const write = async () => {
      if (this.available) {
        const encrypted = await this.seal(scope, key)
        this.encrypted[id] = { scope, encrypted }
      } else {
        delete this.encrypted[id]
      }
      delete this.deferred[id]
      await this.persist()
    }
    await this.enqueue(write)
  }

  async remove(id) {
    this.memory.delete(id)
    await this.enqueue(async () => {
      delete this.encrypted[id]
      delete this.deferred[id]
      await this.persist()
    })
  }

  async discardOtherEndpoint(provider) {
    const { id } = provider
    const scope = providerScope(provider)
    if ([this.memory.get(id), this.encrypted[id], this.deferred[id]].some(entry => entry && entry.scope !== scope)) {
      await this.remove(id)
    }
  }

  enqueue(write) {
    const result = this.queue.then(write)
    this.queue = result.catch(() => {})
    return result
  }

  async persist(keys = this.encrypted, deferred = this.deferred) {
    if (this.readError) throw new Error('凭据文件无法读取。当前 key 仅在本次运行生效，请备份数据目录后检查凭据文件。')
    await fs.mkdir(path.dirname(this.file), { recursive: true, mode: 0o700 })
    const temporary = `${this.file}.${randomUUID()}.tmp`
    try {
      const data = { version: 3, keys }
      if (Object.keys(deferred).length) data.deferred = deferred
      await fs.writeFile(temporary, JSON.stringify(data), { encoding: 'utf8', mode: 0o600, flag: 'wx' })
      await fs.rename(temporary, this.file)
    } finally { await fs.rm(temporary, {force:true}).catch(() => {}) }
  }
}

module.exports = { KeyVault, providerScope }
