import { localCoreResponse } from './api'

type Message = { type: string; message?: string }

/** Consume only the native core's SSE, one IPC read at a time. Closing the
 * handle aborts the HTTP body; it never sends an additional POST. */
export async function* liveEvents<T extends Message>(method: 'GET' | 'POST', path: string, body: unknown, signal: AbortSignal): AsyncGenerator<T> {
  signal.throwIfAborted()
  const bridge = window.notebook
  let read: () => Promise<string | null>
  let close: () => Promise<unknown>
  if (bridge) {
    const handle = await bridge.openStream(method, path, body)
    read = () => bridge.readStream(handle)
    close = () => bridge.closeStream(handle)
  } else {
    const response = await localCoreResponse(method, path, body, signal)
    if (!response.ok || !response.body || !response.headers.get('content-type')?.startsWith('text/event-stream')) {
      await response.body?.cancel()
      throw new Error('本机服务未返回有效的流式响应。')
    }
    const reader = response.body.pipeThrough(new TextDecoderStream('utf-8', { fatal: true })).getReader()
    read = async () => { const result = await reader.read(); return result.done ? null : result.value }
    close = () => reader.cancel()
  }
  let closing: Promise<unknown> | undefined
  const stop = () => { closing ??= close().catch(() => undefined) }
  signal.addEventListener('abort', stop, { once: true })
  try {
    let buffer = ''
    while (true) {
      signal.throwIfAborted()
      const chunk = await read()
      signal.throwIfAborted()
      if (chunk === null) break
      buffer += chunk
      let end: number
      while ((end = buffer.indexOf('\n\n')) !== -1) {
        if (end > 16 * 1024 * 1024) throw new Error('流式事件超过大小限制。')
        const frame = buffer.slice(0, end)
        buffer = buffer.slice(end + 2)
        const data = frame.split('\n').filter(line => line.startsWith('data:')).map(line => line.slice(5).replace(/^ /, '')).join('\n')
        if (data) yield JSON.parse(data) as T
      }
      if (buffer.length > 16 * 1024 * 1024) throw new Error('流式事件超过大小限制。')
    }
    if (buffer.trim()) throw new Error('流式事件未接收完整。')
  } catch (error) {
    signal.throwIfAborted()
    throw error
  } finally {
    signal.removeEventListener('abort', stop)
    stop()
    await closing
  }
}
