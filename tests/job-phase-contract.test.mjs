// The phases the Rust core writes into a job and the renderer's Job.phase union
// have to keep agreeing.
//
// This project already shipped this failure: crates/notebook-core/src/ask.rs
// reports planning / retrieval / answering / synthesis through `ticket.phase`,
// while apps/desktop/src/types.ts did not declare them, so the task centre showed
// an empty status line for every running Ask job. Reading both files carefully is
// not a check.
//
// What this test does: it extracts the phase names written through the two
// `phase(...)` call shapes and through `UPDATE jobs SET ... phase='...'` SQL
// writes in crates/notebook-core/src, reads the declared union from
// apps/desktop/src/types.ts, and fails when the core writes a name the renderer
// does not declare. Only the jobs table's own phase column is part of the
// contract — other tables keep their own `phase` vocabulary (for example the
// lexical index cache's maintenance phase) and must not be dragged into the
// renderer's Job phase union. A lower bound on the extraction keeps a broken
// extractor from passing vacuously, and the rule itself is exercised with a
// planted unknown phase.
//
// What it does not do:
//   * it does not see a phase bound into a positional INSERT or built from a
//     variable (queued/done/legacy are written that way today); those values are
//     not evidence this test checks;
//   * it does not prove the renderer displays a phase, only that it declares it.
//     job-status.ts holds an exhaustive Record<Job['phase'], ...> and falls back
//     for a value that still arrives at runtime.
import assert from 'node:assert/strict'
import test from 'node:test'
import { readFileSync, readdirSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const CORE_SOURCE = path.join(root, 'crates', 'notebook-core', 'src')
const TYPES = path.join(root, 'apps', 'desktop', 'src', 'types.ts')

function coreSources(directory, found = []) {
  for (const entry of readdirSync(directory, { withFileTypes: true })) {
    const file = path.join(directory, entry.name)
    if (entry.isDirectory()) {
      if (entry.name === 'tests') continue // crate-level integration tests are not the writer
      coreSources(file, found)
    } else if (entry.name.endsWith('.rs') && entry.name !== 'tests.rs') {
      found.push(file)
    }
  }
  return found
}

/** A file's production text; an inline #[cfg(test)] module does not write phases. */
function productionText(file) {
  const text = readFileSync(file, 'utf8')
  const cfgTest = text.indexOf('#[cfg(test)]')
  return cfgTest < 0 ? text : text.slice(0, cfgTest)
}

/** phase name -> the source that writes it. */
function writtenPhases() {
  const found = new Map()
  const record = (file, name) => {
    if (!found.has(name)) found.set(name, path.relative(root, file).split(path.sep).join('/'))
  }
  for (const file of coreSources(CORE_SOURCE)) {
    const text = productionText(file)
    for (const match of text.matchAll(/\.phase\(\s*state\s*,\s*"([a-z_]+)"/g)) record(file, match[1])
    for (const match of text.matchAll(/\bphase\(\s*state\s*,\s*ticket\s*,\s*"([a-z_]+)"/g)) record(file, match[1])
    // Only the jobs table's own phase column is the renderer's contract; other
    // tables (the lexical index cache keeps a maintenance phase) are a different
    // vocabulary and must not be dragged into the Job phase union.
    for (const match of text.matchAll(/UPDATE\s+jobs\b[^;]*?\bphase\s*=\s*'([a-z_]+)'/gis)) record(file, match[1])
  }
  return found
}

/** The union declared for Job.phase in the renderer's types. */
function declaredPhases() {
  const text = readFileSync(TYPES, 'utf8')
  const match = text.match(/^\s*phase:\s*([^\n]+)$/m)
  assert.ok(match, 'types.ts no longer declares the Job phase union on its own line')
  return [...match[1].matchAll(/'([a-z_]+)'/g)].map(item => item[1])
}

/** The rule, usable without the filesystem. */
function missingFrom(declared, written) {
  return [...written].filter(name => !declared.includes(name)).sort()
}

test('the rule catches a phase the renderer does not declare', () => {
  assert.deepEqual(
    missingFrom(['planning', 'retrieval'], ['planning', 'retrieval', 'invented_phase']),
    ['invented_phase'],
  )
  assert.deepEqual(missingFrom(['planning'], ['planning']), [])
})

test('the extraction sees the ask phases that once went missing', () => {
  const written = writtenPhases()
  for (const name of ['planning', 'retrieval', 'answering', 'synthesis']) {
    assert.ok(written.has(name), `the extractor lost ${name}`)
  }
})

test('every phase the core writes is declared in the renderer union', () => {
  const written = writtenPhases()
  const files = new Set(written.values())
  assert.ok(
    written.size >= 8 && files.size >= 4,
    `extraction looks broken: ${written.size} phases in ${files.size} files (${[...written.keys()].join(', ')})`,
  )
  const missing = missingFrom(declaredPhases(), [...written.keys()])
  assert.deepEqual(
    missing,
    [],
    `the core writes phases the renderer does not declare: ${missing.join(', ')}`,
  )
})
