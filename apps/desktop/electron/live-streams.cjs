'use strict'

const { randomUUID } = require('node:crypto')
const { validateStream } = require('./policy.cjs')
const IDLE_MS = 45_000 // Rust heartbeat is 15 s, including while a provider stalls.

function createLiveStreams(fetchResponse) {
  const streams = new Map()
  function close(id, reason) {
    const stream = streams.get(id)
    if (!stream) return
    clearTimeout(stream.timer)
    streams.delete(id)
    stream.controller.abort(reason)
  }
  function arm(id, stream) {
    clearTimeout(stream.timer)
    stream.timer = setTimeout(() => close(id, new Error('流式连接超时。')), IDLE_MS)
    stream.timer.unref()
  }
  function open(method, path, body) {
    const serialized = validateStream(method, path, body)
    if (streams.size >= 8) throw new Error('打开的流式请求过多，请先关闭其他请求。')
    const id = randomUUID()
    const controller = new AbortController()
    const stream = { controller, method, path, serialized, decoder: new TextDecoder('utf-8', { fatal: true }) }
    streams.set(id, stream)
    arm(id, stream)
    return id
  }
  async function read(id) {
    const stream = streams.get(id)
    if (!stream) throw new Error('流式连接已关闭。')
    if (stream.reading) throw new Error('此连接已有挂起的读取。')
    stream.reading = true
    arm(id, stream)
    try {
      if (!stream.reader) {
        const response = await fetchResponse(stream.method, stream.path, stream.serialized, stream.controller.signal)
        if (!response.ok) {
          const error = await response.json().catch(() => null)
          throw new Error(error?.error || `无法打开流式连接（HTTP ${response.status}）。`)
        }
        if (!response.body || !/^text\/event-stream(?:;|$)/i.test(response.headers.get('content-type') || '')) {
          throw new Error('Rust 核心未返回流式事件。')
        }
        stream.reader = response.body.getReader()
      }
      const next = await stream.reader.read()
      stream.controller.signal.throwIfAborted()
      if (next.done) {
        const rest = stream.decoder.decode()
        close(id)
        return rest || null
      }
      arm(id, stream)
      return stream.decoder.decode(next.value, { stream: true })
    } catch (error) {
      const failure = stream.controller.signal.aborted ? stream.controller.signal.reason : error
      close(id)
      throw failure
    } finally { stream.reading = false }
  }
  return { open, read, close, hasOpen: () => streams.size > 0, closeAll: () => { for (const id of streams.keys()) close(id) } }
}

module.exports = { createLiveStreams }
