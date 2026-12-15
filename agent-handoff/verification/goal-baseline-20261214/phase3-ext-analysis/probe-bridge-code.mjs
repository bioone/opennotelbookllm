import { mkdtemp, rm } from 'node:fs/promises'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { _electron as electron } from 'playwright'
import { binary, electronEnv, root, startCore } from '../../../../tests/fixtures.mjs'

const require = createRequire(import.meta.url)
const area = await mkdtemp(path.join(tmpdir(), 'on-probe-'))
const dataDir = path.join(area, 'workspace')
let app
try {
  const seed = await startCore(dataDir)
  let book
  try { book = await seed.core.request('POST', '/api/notebooks', { name: 'probe' }) } finally { await seed.cleanup() }
  const args = [path.join(root, 'tests/electron-harness.cjs')]
  if (process.platform === 'linux' && !process.env.DISPLAY) args.unshift('--headless')
  const env = electronEnv({ ON_DATA_DIR: dataDir, ON_CORE_BIN: binary })
  delete env.ON_DEV_URL
  app = await electron.launch({ executablePath: require('electron'), args, env, timeout: 30_000 })
  const page = await app.firstWindow()
  await page.waitForURL('notebook://app/index.html')
  const probe = await page.evaluate(async id => {
    try {
      await window.notebook.request('POST', `/api/notebooks/${id}/data-table-analyses`, { table_id: 'nope', steps: [{ op: 'group_by', column: 'a' }] })
      return 'no error'
    } catch (error) {
      return {
        message: error.message, code: error.code,
        names: Object.getOwnPropertyNames(error),
        isError: error instanceof Error,
        ctor: error.constructor?.name,
      }
    }
  }, book.id)
  console.log(JSON.stringify(probe, null, 2))
} finally {
  await app?.close()
  await rm(area, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 })
}
