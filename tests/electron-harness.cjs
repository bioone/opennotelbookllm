'use strict'
// Test-only adapter: the managed Linux runner forbids Unix-domain sockets,
// which Chromium uses for its single-instance lock. Avoid that OS operation;
// production main.cjs still uses the real lock. Backend, IPC, windows, renderer,
// document extraction and database below are the actual application code.
const { app } = require('electron')
const path = require('node:path')
const fs = require('node:fs')
if (!process.env.ON_DATA_DIR) throw new Error('UI tests require an isolated data directory')
const profile = process.env.ON_TEST_PROFILE_DIR || path.join(process.env.ON_DATA_DIR, 'electron-test-profile')
fs.mkdirSync(profile, {recursive:true})
app.setPath('userData', profile)
app.requestSingleInstanceLock = () => true
if (process.platform === 'linux' && !process.env.DISPLAY) {
  app.disableHardwareAcceleration()
  // No native display exists in headless CI. Keep the real renderer alive offscreen.
  app.on('browser-window-created', (_, window) => { window.show = () => {} })
}
require('../apps/desktop/electron/main.cjs')
