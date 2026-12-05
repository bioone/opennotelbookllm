'use strict'

const ID = '[A-Za-z0-9:_-]{1,160}'
const SOURCE_CHAT = `/api/notebooks/${ID}/sources/${ID}/chat/sessions`
const rules = [
  ['GET', '^/api/(?:health|notebooks|providers|transformations)$'],
  ['POST', '^/api/(?:notebooks|sources|search|notes|sessions|chat|providers|transformations|import)$'],
  ['PATCH', `^/api/(?:notebooks|notes|transformations)/${ID}$`],
  ['DELETE', `^/api/(?:notebooks|notes|sessions|providers|transformations)/${ID}$`],
  ['GET', `^/api/notebooks/${ID}/(?:workspace|export)$`],
  ['GET', `^/api/(?:sources|sessions|jobs|transformations)/${ID}$`],
  ['POST', `^/api/sources/${ID}/embed$`],
  ['POST', `^/api/jobs/${ID}/cancel$`],
  ['POST', `^/api/transformations/${ID}/(?:run|preview)$`],
  ['POST', `^/api/notebooks/${ID}/sources/${ID}$`],
  ['DELETE', `^/api/notebooks/${ID}/sources/${ID}$`],
  ['GET', `^/api/notebooks/${ID}/sources/${ID}/insights(?:/${ID})?$`],
  ['POST', `^/api/notebooks/${ID}/sources/${ID}/insights(?:/${ID}/save-as-note)?$`],
  ['DELETE', `^/api/notebooks/${ID}/sources/${ID}/insights/${ID}$`],
  ['GET', `^${SOURCE_CHAT}(?:/${ID})?$`],
  ['POST', `^${SOURCE_CHAT}(?:/${ID}/messages)?$`],
  ['PATCH', `^${SOURCE_CHAT}/${ID}$`],
  ['DELETE', `^${SOURCE_CHAT}/${ID}$`],
].map(([method, path]) => [method, new RegExp(path)])

function validateRequest(method, path, body) {
  if (typeof method !== 'string' || typeof path !== 'string' || !rules.some(([m, r]) => m === method && r.test(path))) {
    throw new Error('不允许的应用请求。')
  }
  if (path.includes('%') || path.includes('..') || path.includes('?') || path.includes('#')) throw new Error('请求路径无效。')
  if (body !== undefined && (body === null || typeof body !== 'object' || Array.isArray(body))) throw new Error('请求内容必须是对象。')
  const json = body === undefined ? undefined : JSON.stringify(body)
  const limit = path === '/api/import' && method === 'POST' ? 256 : 32
  if (json && Buffer.byteLength(json, 'utf8') > limit * 1024 * 1024) throw new Error(`请求内容超过 ${limit} MB，请分批导入。`)
  return json
}

function trustedRenderer(event, window, developmentUrl) {
  if (!window || window.isDestroyed() || event.sender !== window.webContents || event.senderFrame !== window.webContents.mainFrame) return false
  const actual = event.senderFrame.url
  if (developmentUrl) {
    try { return new URL(actual).origin === new URL(developmentUrl).origin } catch { return false }
  }
  return actual === 'notebook://app/index.html' || actual.startsWith('notebook://app/index.html#')
}

module.exports = { validateRequest, trustedRenderer }
