import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { mkdtemp, rm } from 'node:fs/promises'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import path from 'node:path'
import test from 'node:test'

const require = createRequire(import.meta.url)
const { CoreProcess } = require('../apps/desktop/electron/core-process.cjs')

test('forced core shutdown waits for exit before the SQLite workspace can be removed', { timeout: 9_000 }, async () => {
  const dataDir = await mkdtemp(path.join(tmpdir(), 'on-core-stop-'))
  // An owned process with a real SQLite handle, deliberately ignoring stdin EOF.
  const child = spawn(process.execPath, ['-e', `
    const { DatabaseSync } = require('node:sqlite');
    const db = new DatabaseSync(process.argv[1]);
    db.exec('CREATE TABLE fixture (id INTEGER)');
    setInterval(() => db.exec('SELECT 1'), 100);
    console.log('ready');
  `, path.join(dataDir, 'notebook.sqlite3')], { stdio: ['pipe', 'pipe', 'inherit'], windowsHide: true })
  let exited = false
  const exit = once(child, 'exit', { signal: AbortSignal.timeout(7_000) })
  void exit.then(() => { exited = true }, () => {})
  try {
    await once(child.stdout, 'data', { signal: AbortSignal.timeout(3_000) })
    const core = new CoreProcess(process.execPath, dataDir)
    core.child = child
    await core.stop()
    assert.equal(exited, true, 'stop resolved before the core exit event')
    await rm(dataDir, { recursive: true, force: true })
  } finally {
    if (!exited) child.kill('SIGKILL')
    await exit
    await rm(dataDir, { recursive: true, force: true })
  }
})
