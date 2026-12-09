'use strict'

const { trustedRendererUrl } = require('./policy.cjs')

const GRANT_MS = 5000
const APP_ORIGIN = 'notebook://app'

function createPodcastMicrophone(currentWindow, now = () => performance.now()) {
  let grant

  function revoke() {
    grant = undefined
  }

  function arm() {
    const window = currentWindow()
    const contents = window && !window.isDestroyed() ? window.webContents : undefined
    const frame = contents?.mainFrame
    if (!trustedRendererUrl(frame?.url)) throw new Error('请在桌面应用中启动播客录音。')
    grant = { contents, frame, expiresAt: now() + GRANT_MS }
  }

  function handleRequest(contents, permission, respond, details) {
    const window = currentWindow()
    const allowed = Boolean(grant &&
      permission === 'media' &&
      grant.expiresAt > now() &&
      window && !window.isDestroyed() &&
      window.webContents === contents && grant.contents === contents &&
      contents.mainFrame === grant.frame && trustedRendererUrl(grant.frame.url) &&
      details?.isMainFrame === true && trustedRendererUrl(details.requestingUrl) &&
      (details.securityOrigin === undefined || details.securityOrigin === APP_ORIGIN || details.securityOrigin === APP_ORIGIN + '/') &&
      Array.isArray(details.mediaTypes) && details.mediaTypes.length === 1 && details.mediaTypes[0] === 'audio')
    if (allowed) revoke()
    respond(allowed)
  }

  return { arm, revoke, handleRequest }
}

module.exports = { createPodcastMicrophone }
