import { spawn } from 'node:child_process'
import { createRequire } from 'node:module'
import { fileURLToPath } from 'node:url'
import path from 'node:path'
import { run, root } from './run.mjs'
const require = createRequire(import.meta.url)
const cwd = fileURLToPath(root)
await run('cargo', ['build', '-p', 'open-notebook-core'])
const vite = spawn(process.execPath, [path.join(cwd, 'node_modules/vite/bin/vite.js'), '--host', '127.0.0.1'], { cwd: path.join(cwd, 'apps/desktop'), stdio:'inherit' })
let electron
let stopped = false
function stop() { if (stopped) return; stopped = true; vite.kill(); electron?.kill() }
process.on('SIGINT', stop)
process.on('SIGTERM', stop)
process.on('exit', stop)
try {
  for (let count=0; count<100; count++) {
    if (vite.exitCode !== null) throw new Error('Vite failed to start')
    try { const response = await fetch('http://127.0.0.1:5173'); if(response.ok) break } catch {}
    if(count === 99) throw new Error('Vite startup timed out')
    await new Promise(resolve => setTimeout(resolve, 100))
  }
  electron = spawn(require('electron'), ['apps/desktop'], { cwd, stdio:'inherit', env:{...process.env,ON_DEV_URL:'http://127.0.0.1:5173',ON_CORE_BIN:path.join(cwd,'target/debug',`open-notebook-core${process.platform === 'win32'?'.exe':''}`)} })
  electron.on('exit', stop)
  electron.on('error', error => {console.error(error.message); stop()})
} catch(error) {console.error(error.message); stop(); process.exitCode=1}
