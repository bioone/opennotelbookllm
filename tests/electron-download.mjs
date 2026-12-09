import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'

// Capture the same native download that a user saves. Electron's session
// delivers its completion event even when Playwright's page does not.
export async function readElectronDownload(app, button, destination) {
  await app.evaluate(({ session }, file) => {
    globalThis.uiDownload = new Promise(resolve => {
      const timer = setTimeout(() => resolve({ state: 'no completed download' }), 15_000)
      session.defaultSession.once('will-download', (_event, item) => {
        const name = item.getFilename()
        item.setSavePath(file)
        item.once('done', (_doneEvent, state) => {
          clearTimeout(timer)
          resolve({ name, state })
        })
      })
    })
  }, destination)
  await button.click()
  const download = await app.evaluate(() => globalThis.uiDownload)
  assert.equal(download.state, 'completed', 'Electron must finish writing the download')
  return { name: download.name, bytes: await readFile(destination) }
}
