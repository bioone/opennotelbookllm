// A stale core binary is a false result waiting to happen.
//
// The node integration, desktop, video and UI suites all run a prebuilt Rust
// core and never rebuild it. If a production source change was not followed by
// `cargo build --locked -p open-notebook-core`, those suites answer with the
// previous revision's behaviour: a new route fails loudly, but a changed
// behaviour that no Rust unit test covers comes back green. The handoff records
// that this already produced a wrong result once in this project, and the only
// defense was a sentence in AGENT_START_HERE.md.
//
// The rule implemented here: when the caller has not named a binary, the default
// `target/debug` binary must be at least as new as the newest source it was
// built from. `ON_CORE_BIN` is an explicit choice and is never second-guessed —
// the E06 comparison deliberately runs an older build.
//
// Only the comparison lives here; tests/core-freshness.test.mjs exercises it
// against a synthetic tree so the rule itself can fail.
import { readdirSync, statSync } from 'node:fs'
import path from 'node:path'

const IGNORED = new Set(['node_modules', 'target', '.git', 'dist', 'release', 'test-output'])
// The core links these through Cargo path dependencies, so their sources change
// the binary too (crates/notebook-core/Cargo.toml).
const WATCHED_DIRECTORIES = ['crates', 'migration/text-utils/native']
const WATCHED_FILES = ['Cargo.toml', 'Cargo.lock']
const SOURCE_FILE = /\.(rs|toml)$/

function newestUnder(directory, best) {
  let entries
  try {
    entries = readdirSync(directory, { withFileTypes: true })
  } catch {
    return best // a watched root that does not exist cannot be the newest source
  }
  const crateRoot = entries.some(entry => entry.isFile() && entry.name === 'Cargo.toml')
  for (const entry of entries) {
    const file = path.join(directory, entry.name)
    if (entry.isDirectory()) {
      // Cargo integration test targets are compiled separately from the executable.
      if (IGNORED.has(entry.name) || (crateRoot && entry.name === 'tests')) continue
      best = newestUnder(file, best)
      continue
    }
    if (!SOURCE_FILE.test(entry.name)) continue
    const mtimeMs = statSync(file).mtimeMs
    if (!best || mtimeMs > best.mtimeMs) best = { file, mtimeMs }
  }
  return best
}

/** The newest watched source file under `root`, or null when none is readable. */
export function newestSource(root) {
  let best = null
  for (const relative of WATCHED_DIRECTORIES) best = newestUnder(path.join(root, relative), best)
  for (const relative of WATCHED_FILES) {
    const file = path.join(root, relative)
    try {
      const mtimeMs = statSync(file).mtimeMs
      if (!best || mtimeMs > best.mtimeMs) best = { file, mtimeMs }
    } catch {
      // a manifest that is not there cannot be newer than the binary
    }
  }
  return best
}

/**
 * Compares `binary` with the newest watched source.
 *
 * Returns a record describing the comparison, or null when the binary does not
 * exist yet (the spawn error the caller already produces is clearer than a
 * freshness complaint about a file that was never built). Throws when the
 * binary is older than the sources.
 */
export function assertCoreFresh(binary, root) {
  const newest = newestSource(root)
  if (!newest) return null
  let binaryMtime
  try {
    binaryMtime = statSync(binary).mtimeMs
  } catch {
    return null
  }
  const comparison = {
    binary,
    binaryMtime,
    newestSource: newest.file,
    newestSourceMtime: newest.mtimeMs,
    stale: binaryMtime < newest.mtimeMs,
  }
  if (!comparison.stale) return comparison
  throw new Error(
    'the core binary is older than the sources it was built from, so this run would test the previous revision.\n' +
      `  binary: ${binary} (${new Date(binaryMtime).toISOString()})\n` +
      `  source: ${newest.file} (${new Date(newest.mtimeMs).toISOString()})\n` +
      '  Fix: cargo build --locked -p open-notebook-core\n' +
      '  (To run an older binary on purpose, name it with ON_CORE_BIN.)',
  )
}
