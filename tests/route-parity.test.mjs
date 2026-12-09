// The IPC allowlist and the core router have to keep agreeing.
//
// This project has already shipped one user-visible bug of this shape: the
// artifact revision-restore route was registered in the Rust core and reachable
// from the editor, but missing from apps/desktop/electron/policy.cjs, so the
// button could never work and nothing failed until a desktop test asserted that
// exact route by hand. Reading both files carefully is not a check.
//
// What this test does: it extracts every `.route(...)` the core mounts, asks the
// desktop policy module itself (`validateRequest` / `validateStream`) whether a
// renderer request would be allowed, and requires every route that is *not*
// allowed to appear in the exception table below with the mechanism that reaches
// it instead. A route added to the core without a decision therefore fails here,
// and deleting a rule from policy.cjs fails here too.
//
// What it does not do (do not read it as more than it is):
//   * it does not prove the reverse direction — an allowlist entry for a route
//     the core no longer serves is not detected;
//   * it does not prove the controller's parameters are accepted, only that the
//     method+path is (query handling is a separate, narrower allowlist in
//     policy.cjs);
//   * it is a static extraction: a route built from a computed string would be
//     invisible here.
import assert from 'node:assert/strict'
import test from 'node:test'
import { createRequire } from 'node:module'
import { readFileSync, readdirSync, statSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const require = createRequire(import.meta.url)
const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const { validateRequest, validateStream } = require(path.join(root, 'apps/desktop/electron/policy.cjs'))

const CORE_ID = '11111111-1111-1111-1111-111111111111'

/**
 * Routes the renderer cannot reach, and the mechanism that reaches them instead.
 * Every entry here is a decision, not an accident; a new unallowlisted route must
 * be added on purpose with its reason.
 */
const NOT_IN_THE_ALLOWLIST = [
  {
    method: 'POST',
    path: '/api/chat/stream',
    reached_by: 'validateStream (policy.cjs) — streamed notebook chat',
  },
  {
    method: 'GET',
    path: '/api/search/ask/{source_id}/events',
    reached_by: 'validateStream (policy.cjs) — the resumable Ask event stream',
  },
  {
    method: 'POST',
    path: '/api/notebooks/{notebook_id}/sources/{source_id}/chat/sessions/{session_id}/messages/stream',
    reached_by: 'validateStream (policy.cjs) — streamed single-source chat',
  },
  {
    method: 'GET',
    path: '/api/source-imports/{id}/file',
    reached_by: 'the main process only; the renderer never names a managed file',
  },
  {
    method: 'POST',
    path: '/api/source-imports/{id}/file',
    reached_by: 'the main process only; the renderer never names a managed file',
  },
  {
    method: 'POST',
    path: '/api/jobs/scheduler/pause',
    reached_by: 'the main process only; pauses scheduled work before the workspace closes',
  },
  {
    method: 'POST',
    path: '/api/jobs/scheduler/resume',
    reached_by: 'the main process only; resumes scheduling after credentials are loaded or a backup is aborted',
  },
  {
    method: 'POST',
    path: '/api/jobs/notifications/desktop-claim',
    reached_by: 'the main process only; claims receipts for system notifications',
  },
]

function coreSources(directory, found = []) {
  for (const entry of readdirSync(directory, { withFileTypes: true })) {
    const file = path.join(directory, entry.name)
    if (entry.isDirectory()) {
      if (entry.name === 'tests') continue // crate-level integration tests are not the router
      coreSources(file, found)
    } else if (entry.name.endsWith('.rs') && entry.name !== 'tests.rs') {
      found.push(file)
    }
  }
  return found
}

/** Every (method, path) pair the core mounts, as written in the source. */
function mountedRoutes() {
  const routes = []
  for (const file of coreSources(path.join(root, 'crates', 'notebook-core', 'src'))) {
    const text = readFileSync(file, 'utf8')
    // A test module inside a source file can build its own router; it is not
    // part of the mounted surface.
    const cfgTest = text.indexOf('#[cfg(test)]')
    const production = cfgTest < 0 ? text : text.slice(0, cfgTest)
    let from = 0
    for (;;) {
      const at = production.indexOf('.route(', from)
      if (at < 0) break
      from = at + '.route('.length
      const quote = production.indexOf('"', at)
      if (quote < 0) continue
      const end = production.indexOf('"', quote + 1)
      if (end < 0) continue
      const routePath = production.slice(quote + 1, end)
      if (!routePath.startsWith('/api')) continue
      let depth = 1
      let index = at + '.route('.length
      while (index < production.length && depth > 0) {
        if (production[index] === '(') depth++
        else if (production[index] === ')') depth--
        index++
      }
      const chain = production.slice(end, index)
      const methods = [...new Set([...chain.matchAll(/\b(get|post|patch|put|delete)\(/g)].map(m => m[1].toUpperCase()))]
      for (const method of methods.length ? methods : ['GET']) {
        routes.push({ method, path: routePath, file: path.relative(root, file) })
      }
    }
  }
  return routes
}

/** A concrete URL for a route pattern, in the shape policy.cjs validates. */
function concrete(routePath) {
  return routePath.replace(/\{([^}]+)\}/g, (_, name) => {
    if (name === 'row' || name === 'column') return '0'
    return name.toLowerCase().includes('label') ? '1' : CORE_ID
  })
}

/**
 * Route identity for comparison. Parameter *names* are not part of the contract
 * (the core spells the same segment `{id}` in one module and `{source_id}` in
 * another, and the policy module never sees them), so only the shape compares.
 */
const shape = routePath => routePath.replace(/\{[^}]*\}/g, '{}')
const label = route => `${route.method} ${shape(route.path)}`

function verdict(route) {
  try {
    validateRequest(route.method, concrete(route.path), route.method === 'GET' ? undefined : {})
    return 'allowed'
  } catch (error) {
    return String(error.message).includes('不允许的应用请求') ? 'refused' : 'allowed'
  }
}

const routes = mountedRoutes()

test('the oracle can go both ways, so a green parity result means something', () => {
  // Positive control: a real, mounted route the renderer does use.
  assert.doesNotThrow(() => validateRequest('GET', '/api/health', undefined))
  // Negative control: the same call on a path nothing serves must be refused.
  assert.throws(() => validateRequest('GET', '/api/__parity_control_that_nothing_serves__', undefined), /不允许的应用请求/)
  // And the stream validator is a separate oracle: it must accept a stream and
  // refuse a request that is not one.
  assert.doesNotThrow(() => validateStream('POST', '/api/chat/stream', {}))
  assert.throws(() => validateStream('GET', '/api/health', undefined), /不允许的流式请求/)
})

test('the extraction really sees the router', () => {
  const found = routes.map(label)
  assert.ok(routes.length >= 100, `expected the mounted surface to be large, found ${routes.length}`)
  for (const expected of [
    'GET /api/health',
    'GET /api/search/index',
    'PATCH /api/egress-policy',
    'POST /api/notebooks/{}/artifacts',
    'PATCH /api/videos/{}/scenes/{}',
  ]) {
    assert.ok(found.includes(expected), `the extractor missed ${expected}`)
  }
})

test('every mounted route is either allowlisted or a declared exception', () => {
  const refused = routes.filter(route => verdict(route) === 'refused')
  const declared = new Set(NOT_IN_THE_ALLOWLIST.map(entry => `${entry.method} ${shape(entry.path)}`))
  const undeclared = refused.filter(route => !declared.has(label(route)))
  assert.deepEqual(
    undeclared.map(route => `${label(route)}  (${route.file})`),
    [],
    'the core mounts routes the desktop bridge refuses and nothing here declares why',
  )
  const reached = new Set(routes.map(label))
  const stale = [...declared].filter(entry => !reached.has(entry))
  assert.deepEqual(stale, [], 'these exceptions describe routes the core no longer mounts')
})

test('the declared stream exceptions are the ones validateStream accepts', () => {
  for (const entry of NOT_IN_THE_ALLOWLIST.filter(item => item.reached_by.startsWith('validateStream'))) {
    assert.doesNotThrow(
      () => validateStream(entry.method, concrete(entry.path), entry.method === 'GET' ? undefined : {}),
      `${entry.method} ${entry.path} is declared as a stream but validateStream refuses it`,
    )
  }
})

test('the main-process-only exceptions are genuinely not renderer reachable', () => {
  for (const entry of NOT_IN_THE_ALLOWLIST.filter(item => item.reached_by.startsWith('the main process'))) {
    assert.throws(
      () => validateRequest(entry.method, concrete(entry.path), entry.method === 'GET' ? undefined : {}),
      `${entry.method} ${entry.path} is declared main-process-only but the renderer can reach it`,
    )
    assert.throws(
      () => validateStream(entry.method, concrete(entry.path), entry.method === 'GET' ? undefined : {}),
      `${entry.method} ${entry.path} is declared main-process-only but validateStream accepts it`,
    )
  }
})
