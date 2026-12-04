import type { DesktopBridge, HttpMethod } from './types'

/** The production renderer has no direct network or filesystem access. */
function desktop(): DesktopBridge | undefined { return window.notebook }

export async function request<T>(method: HttpMethod, path: string, body?: unknown): Promise<T> {
  const bridge = desktop()
  if (bridge) return bridge.request<T>(method, path, body)
  // Explicit development-only escape hatch for local integration work.
  const env = import.meta.env
  if (env.DEV && env.VITE_CORE_URL && env.VITE_CORE_TOKEN) {
    const base = new URL(env.VITE_CORE_URL)
    if (base.protocol !== 'http:' || !['127.0.0.1', 'localhost', '[::1]'].includes(base.hostname)) throw new Error('开发预览只允许连接本机服务。')
    const response = await fetch(new URL(path, base), {
      method,
      headers: { Authorization: `Bearer ${env.VITE_CORE_TOKEN}`, ...(body === undefined ? {} : { 'Content-Type': 'application/json' }) },
      body: body === undefined ? undefined : JSON.stringify(body),
    })
    const value = await response.json()
    if (!response.ok) throw new Error(value.error || '请求失败，请重试。')
    return value as T
  }
  throw new Error('桌面服务尚未连接。请从 Open Notebook 桌面应用启动，或检查本机服务配置。')
}

export function nativeBridge(): DesktopBridge {
  const bridge = desktop()
  if (!bridge) throw new Error('文件选择和导入导出需要在 Open Notebook 桌面应用中使用。')
  return bridge
}

export function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : typeof error === 'string' ? error : '操作未完成，请稍后重试。'
}
