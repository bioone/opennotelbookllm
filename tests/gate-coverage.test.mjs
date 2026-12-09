// A test that no gate runs is a test that only passes on someone's laptop.
//
// The suites are lists in package.json. A new file under tests/ is never run
// because it exists; it runs because one of those lists names it, directly or
// through a file the list already names. The handoff records what happens when
// that step is skipped: tickets T09-A to T18-A each ran their own single test
// file and a missing desktop allowlist entry survived until a full gate ran.
//
// What this test does: it reads the npm scripts and the CI workflows, finds
// every `*.test.mjs` and every `ui-*.mjs` under tests/, and requires each one
// to be reachable from a script. A UI scenario is reachable when a script runs
// it or when another reachable test imports it; the older scenarios are composed
// into ui-smoke.mjs that way. It also refuses a script that names a test file
// which no longer exists.
//
// What it does not do: it does not prove the file asserts anything, only that
// the gate reaches it. A test that was deleted together with its script entry is
// not detected here either.
import assert from 'node:assert/strict'
import test from 'node:test'
import { readdirSync, readFileSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const testsDirectory = path.join(root, 'tests')
const TEST_FILE = /\.test\.mjs$/
const UI_SCENARIO = /^ui-.*\.mjs$/
const PATH_TOKEN = /tests\/[A-Za-z0-9_./-]+?\.mjs/g
// Only a relative specifier that names a sibling file; the core binary and the
// node_modules tree are not scenarios.
const RELATIVE_IMPORT = /from\s+['"](\.{1,2}\/[A-Za-z0-9_./-]+\.mjs)['"]/g

function mjsFiles(directory, found = []) {
  for (const entry of readdirSync(directory, { withFileTypes: true })) {
    const file = path.join(directory, entry.name)
    if (entry.isDirectory()) mjsFiles(file, found)
    else if (entry.name.endsWith('.mjs')) found.push(file)
  }
  return found
}

/**
 * Scenarios and tests that exist for a ticket still being written. Each entry
 * is a promise with a date: the ticket that owns the file wires it into a suite
 * before it closes, and removes the entry here. An entry older than its ticket
 * is a file the gate never runs. Keep this list empty whenever no ticket is open.
 */
const IN_FLIGHT = []

const posix = file => path.relative(root, file).split(path.sep).join('/')

/**
 * The rule itself, without the filesystem, so it can be shown to fail.
 *
 * @param {object} tree
 * @param {string[]} tree.tests  every `*.test.mjs`, relative to the root
 * @param {string[]} tree.scenarios  every `ui-*.mjs`, relative to the root
 * @param {Record<string, string>} tree.imports  scenario -> relative files it imports
 * @param {string[]} tree.wiring  paths a script or workflow names, relative to the root
 * @returns {string[]} every violation, empty when the gate reaches everything
 */
export function gateGaps({ tests, scenarios, imports, wiring }) {
  const named = new Set(wiring)
  const problems = []
  for (const file of tests) {
    if (!named.has(file)) problems.push(`no script runs the test file ${file}`)
  }
  // A scenario composed into another scenario is run when that one is. The walk
  // repeats until it stops growing, so a chain of any length resolves.
  const reached = new Set(scenarios.filter(file => named.has(file)))
  for (let size = -1; size !== reached.size;) {
    size = reached.size
    for (const file of [...reached]) {
      for (const imported of imports[file] ?? []) {
        if (scenarios.includes(imported)) reached.add(imported)
      }
    }
  }
  for (const file of scenarios) {
    if (!reached.has(file)) problems.push(`no script runs or imports the UI scenario ${file}`)
  }
  return problems
}

function readTree() {
  const files = mjsFiles(testsDirectory).map(posix)
  const packageJson = JSON.parse(readFileSync(path.join(root, 'package.json'), 'utf8'))
  const workflows = readdirSync(path.join(root, '.github', 'workflows'))
    .filter(name => name.endsWith('.yml'))
    .map(name => readFileSync(path.join(root, '.github', 'workflows', name), 'utf8'))
  const wiring = [Object.values(packageJson.scripts).join('\n'), ...workflows].join('\n').match(PATH_TOKEN) ?? []
  const imports = {}
  for (const file of files) {
    imports[file] = [...readFileSync(path.join(root, file), 'utf8').matchAll(RELATIVE_IMPORT)]
      .map(match => posix(path.resolve(path.dirname(path.join(root, file)), match[1])))
  }
  return {
    tests: files.filter(file => TEST_FILE.test(file)),
    scenarios: files.filter(file => UI_SCENARIO.test(path.basename(file)) && file.startsWith('tests/')),
    imports,
    wiring: [...new Set(wiring)],
    present: new Set(files),
  }
}

const tree = readTree()

test('the rule fails for each kind of gap it is meant to catch', () => {
  const whole = {
    tests: ['tests/a.test.mjs'],
    scenarios: ['tests/ui-a.mjs', 'tests/ui-b.mjs'],
    imports: { 'tests/ui-a.mjs': ['tests/ui-b.mjs'] },
    wiring: ['tests/a.test.mjs', 'tests/ui-a.mjs'],
  }
  assert.deepEqual(gateGaps(whole), [])
  assert.deepEqual(
    gateGaps({ ...whole, wiring: ['tests/ui-a.mjs'] }),
    ['no script runs the test file tests/a.test.mjs'],
  )
  // A chain resolves however long it is: a scenario imports one that imports another.
  const chain = {
    ...whole,
    scenarios: ['tests/ui-a.mjs', 'tests/ui-b.mjs', 'tests/ui-c.mjs'],
    imports: { 'tests/ui-a.mjs': ['tests/ui-b.mjs'], 'tests/ui-b.mjs': ['tests/ui-c.mjs'] },
  }
  assert.deepEqual(gateGaps(chain), [])
  // A helper only an unreached scenario imports is not run either, and neither
  // is the scenario that would have pulled it in.
  const danglingHelper = {
    ...chain,
    wiring: ['tests/a.test.mjs'],
    imports: { 'tests/ui-c.mjs': ['tests/ui-b.mjs'] },
  }
  assert.deepEqual(
    gateGaps(danglingHelper),
    [
      'no script runs or imports the UI scenario tests/ui-a.mjs',
      'no script runs or imports the UI scenario tests/ui-b.mjs',
      'no script runs or imports the UI scenario tests/ui-c.mjs',
    ],
  )
  assert.deepEqual(
    gateGaps({ ...whole, imports: {} }),
    ['no script runs or imports the UI scenario tests/ui-b.mjs'],
  )
})

test('the gate reaches every test file and UI scenario under tests/', () => {
  assert.ok(tree.tests.length >= 40, `expected a large suite, found ${tree.tests.length} test files`)
  assert.ok(tree.scenarios.length >= 20, `expected many UI scenarios, found ${tree.scenarios.length}`)
  const gaps = gateGaps(tree)
  // An in-flight entry excuses its file and nothing else, and must name a file
  // that exists: a typo here would otherwise hide nothing and mean nothing.
  for (const entry of IN_FLIGHT) assert.ok(tree.present.has(entry.file), `${entry.file} is declared in flight but does not exist`)
  const excused = new Set(IN_FLIGHT.map(entry => entry.file))
  const problems = [
    ...gaps.filter(problem => ![...excused].some(file => problem.endsWith(` ${file}`))),
    ...IN_FLIGHT.filter(entry => !gaps.some(problem => problem.endsWith(` ${entry.file}`)))
      .map(entry => `${entry.file} is already run by a script; remove its in-flight entry`),
  ]
  assert.deepEqual(problems, [], 'a file under tests/ exists that the full gate never runs')
})

test('every test file a script or workflow names still exists', () => {
  const missing = [...tree.wiring].filter(file => !tree.present.has(file))
  assert.deepEqual(missing, [], 'a script names a test file that is no longer in the tree')
})
