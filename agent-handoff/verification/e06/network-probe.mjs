// Written by scripts/e06-acceptance.mjs. Injected with NODE_OPTIONS=--import,
// mirroring scripts/review-baseline.mjs (T01-B), so that the recorded commands,
// the runners they start and every Node process below them report to
// $ON_NET_PROBE_DIR. It sees Node sockets only: the Rust core opens its own
// connections, which this instrument cannot observe.
import { mkdirSync, writeFileSync } from 'node:fs'
import path from 'node:path'
import net from 'node:net'
import tls from 'node:tls'

const outDir = process.env.ON_NET_PROBE_DIR
const attempts = []

const describe = args => {
  const first = args[0]
  if (first && typeof first === 'object' && !Array.isArray(first)) {
    return { host: first.host || first.hostname || null, port: first.port === undefined ? null : Number(first.port), unix_path: typeof first.path === 'string' ? first.path : null }
  }
  if (typeof first === 'number') return { host: typeof args[1] === 'string' ? args[1] : null, port: Number(first), unix_path: null }
  if (typeof first === 'string') return { host: null, port: null, unix_path: first }
  return { host: null, port: null, unix_path: null }
}

const isLoopback = target => target.unix_path !== null || target.host === null ||
  target.host === 'localhost' || target.host === '::1' || /^127\./.test(target.host) ||
  /^(::ffff:)?0:0:0:0:0:0:0:1$/.test(target.host)

const patch = (holder, name, keep) => {
  const original = holder[name]
  if (typeof original !== 'function') return
  try {
    holder[name] = function (...args) {
      try {
        const target = describe(args)
        if (keep(target)) attempts.push({ ...target, loopback: isLoopback(target) })
      } catch {}
      return original.apply(this, args)
    }
  } catch {}
}

const usable = target => target.host !== null || target.unix_path !== null
patch(net.Socket.prototype, 'connect', usable)
patch(net, 'connect', () => true)
patch(net, 'createConnection', () => true)
patch(tls, 'connect', () => true)

process.on('exit', () => {
  if (!outDir) return
  try {
    mkdirSync(outDir, { recursive: true })
    writeFileSync(path.join(outDir, process.pid + '.json'), JSON.stringify({ pid: process.pid, argv: process.argv.slice(1, 3), attempts }))
  } catch {}
})