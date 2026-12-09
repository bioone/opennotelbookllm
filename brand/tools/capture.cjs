// Renders brand/build/board.html to a 2x PNG using the project's own Electron,
// so the board is produced by the same Chromium the desktop app runs on.
const { app, BrowserWindow } = require('electron')
const fs = require('node:fs')
const path = require('node:path')

const [, , target, output, widthArg] = process.argv
const width = Number(widthArg || 1600)

app.commandLine.appendSwitch('force-device-scale-factor', '2')
app.commandLine.appendSwitch('high-dpi-support', '1')
app.disableHardwareAcceleration()

app.whenReady().then(async () => {
  const window = new BrowserWindow({
    width,
    height: 1400,
    show: false,
    backgroundColor: '#FAF8F3', // palette.paper -- keep in step with tools/palette.mjs
    webPreferences: { offscreen: false, contextIsolation: true, nodeIntegration: false },
  })
  await window.loadFile(path.resolve(target))
  // The sheet embeds Inter as a data URI; wait for it to actually be usable and
  // for a settled layout instead of guessing with a fixed sleep.
  await window.webContents.executeJavaScript('document.fonts.ready.then(() => true)')
  await new Promise(resolve => setTimeout(resolve, 900))
  const height = await window.webContents.executeJavaScript('document.documentElement.scrollHeight')
  window.setContentSize(width, Math.min(height, 30000))
  await new Promise(resolve => setTimeout(resolve, 700))
  const image = await window.webContents.capturePage()
  fs.writeFileSync(output, image.toPNG())
  console.log('captured', JSON.stringify(image.getSize()), 'from a', width, 'x', height, 'page')
  app.quit()
})
