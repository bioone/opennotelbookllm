// Written by scripts/review-baseline.mjs. Injected with NODE_OPTIONS=--import
// so that the recorded command, the test runner it starts and every Node
// process below them report their connection attempts to $ON_NET_PROBE_DIR.
import { mkdirSync, writeFileSync } from 'node:fs'
import path from 'node:path'
import net from 'node:net'
import tls from 'node:tls'

const outDir = process.env.ON_NET_PROBE_DIR
const attempts = []

const describe = args => {
  const first = args[0]
  if (first && typeof first === 'object' && !Array.isArray(first)) {
    const host = first.host || first.hostname || null
    const unixPath = typeof first.path === 'string' ? first.path : null
    return { host, port: first.port === undefined ? null : Number(first.port), unix_path: unixPath }
  }
  if (typeof first === 'number') return { host: typeof args[1] === 'string' ? args[1] : null, port: Number(first), unix_path: null }
  if (typeof first === 'string') return { host: null, port: null, unix_path: first }
  return { host: null, port: null, unix_path: null }
}

// A loopback or unix-socket destination is a local fixture; anything else is
// an outbound attempt, which is the class a real model provider belongs to.
const isLoopback = target => target.unix_path !== null || target.host === null ||
  target.host === 'localhost' || target.host === '::1' || /^127\./.test(target.host) ||
  /^(::ffff:)?0:0:0:0:0:0:0:1$/.test(target.host)

const record = target => { attempts.push({ ...target, loopback: isLoopback(target) }) }

const patch = (holder, name, keep) => {
  const original = holder[name]
  if (typeof original !== 'function') return
  try {
    holder[name] = function (...args) {
      try {
        const target = describe(args)
        if (keep(target)) record(target)
      } catch {}
      return original.apply(this, args)
    }
  } catch {}
}

const usable = target => target.host !== null || target.unix_path !== null
patch(net.Socket.prototype, 'connect', usable) // direct new Socket().connect()
patch(net, 'connect', () => true)                // net.connect(), and undici/fetch
patch(net, 'createConnection', () => true)       // the alias node:http captured
patch(tls, 'connect', () => true)                // tls.connect(), and https

process.on('exit', () => {
  if (!outDir) return
  try {
    mkdirSync(outDir, { recursive: true })
    writeFileSync(path.join(outDir, process.pid + '.json'), JSON.stringify({ pid: process.pid, argv: process.argv.slice(1, 3), attempts }))
  } catch {}
})