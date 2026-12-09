// The freshness rule from tests/core-freshness.mjs, checked against a synthetic
// tree so that the rule itself can fail.
//
// Why a test for a guard: the guard exists to stop a stale binary from producing
// a green run, so the guard has to be able to say "stale". Every case below
// plants a real condition and asserts the verdict, and the ignore-list case is a
// negative control for the walker (a build artifact must not make a binary look
// old merely by existing).
import assert from 'node:assert/strict'
import test from 'node:test'
import { mkdir, mkdtemp, rm, utimes, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { assertCoreFresh, newestSource } from './core-freshness.mjs'

// Deliberately not imported from fixtures.mjs: that module fails at load time
// when the local binary is stale, and this file must be runnable regardless.
const repositoryRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')

const at = seconds => new Date(Date.UTC(2026, 11, 8, 10, 0, seconds))

/** A workspace-shaped tree: manifests, core sources, a path dependency, a target dir. */
async function workspace({ binarySeconds, sourceSeconds }) {
  const area = await mkdtemp(path.join(tmpdir(), 'on-freshness-'))
  const core = path.join(area, 'crates', 'notebook-core', 'src')
  const linked = path.join(area, 'migration', 'text-utils', 'native', 'src')
  await mkdir(core, { recursive: true })
  await mkdir(linked, { recursive: true })
  await mkdir(path.join(area, 'crates', 'notebook-core', 'target'), { recursive: true })
  await writeFile(path.join(area, 'Cargo.toml'), '[workspace]\n')
  await writeFile(path.join(area, 'Cargo.lock'), '\n')
  await writeFile(path.join(core, 'lib.rs'), '// core\n')
  await writeFile(path.join(linked, 'lib.rs'), '// linked\n')
  // A build artifact with a very new mtime: the walker must ignore it.
  await writeFile(path.join(area, 'crates', 'notebook-core', 'target', 'generated.rs'), '// built\n')
  const binary = path.join(area, 'target', 'debug', 'open-notebook-core')
  await mkdir(path.dirname(binary), { recursive: true })
  await writeFile(binary, 'binary')

  // Cargo.lock is watched, so pin it to the oldest stamp before staging the rest.
  await utimes(path.join(area, 'Cargo.lock'), at(0), at(0))
  await utimes(path.join(area, 'Cargo.toml'), at(1), at(1))
  const sources = [path.join(core, 'lib.rs'), path.join(linked, 'lib.rs')]
  for (const file of sources) await utimes(file, at(sourceSeconds), at(sourceSeconds))
  await utimes(binary, at(binarySeconds), at(binarySeconds))
  return { area, binary, sources }
}

test('a binary newer than every watched source is accepted', async () => {
  const { area, binary } = await workspace({ binarySeconds: 100, sourceSeconds: 50 })
  try {
    const comparison = assertCoreFresh(binary, area)
    assert.equal(comparison.stale, false)
    assert.equal(path.resolve(comparison.binary), path.resolve(binary))
  } finally {
    await rm(area, { recursive: true, force: true, maxRetries: 5, retryDelay: 250 })
  }
})

test('a binary older than the newest source is refused, and the message says what to run', async () => {
  const { area, binary, sources } = await workspace({ binarySeconds: 50, sourceSeconds: 100 })
  try {
    assert.throws(
      () => assertCoreFresh(binary, area),
      error => {
        assert.match(error.message, /older than the sources/)
        assert.match(error.message, /cargo build --locked -p open-notebook-core/)
        assert.ok(error.message.includes(binary), 'the message must name the binary it rejected')
        assert.ok(
          sources.some(source => error.message.includes(source)),
          'the message must name the source that made it stale',
        )
        return true
      },
    )
  } finally {
    await rm(area, { recursive: true, force: true, maxRetries: 5, retryDelay: 250 })
  }
})

test('a path dependency outside crates/** still makes the binary stale', async () => {
  const { area, binary } = await workspace({ binarySeconds: 50, sourceSeconds: 40 })
  try {
    // Only the linked crate is newer than the binary.
    const linked = path.join(area, 'migration', 'text-utils', 'native', 'src', 'lib.rs')
    await utimes(linked, at(200), at(200))
    assert.throws(() => assertCoreFresh(binary, area), /older than the sources/)
  } finally {
    await rm(area, { recursive: true, force: true, maxRetries: 5, retryDelay: 250 })
  }
})

test('files under an ignored directory do not count as sources', async () => {
  const { area, binary } = await workspace({ binarySeconds: 100, sourceSeconds: 50 })
  try {
    // The planted artifact under target/ is newer than the binary in every case;
    // if the walker counted it, this comparison would be stale.
    const artifact = path.join(area, 'crates', 'notebook-core', 'target', 'generated.rs')
    await utimes(artifact, at(900), at(900))
    const comparison = assertCoreFresh(binary, area)
    assert.equal(comparison.stale, false, 'target/ must not be walked')
  } finally {
    await rm(area, { recursive: true, force: true, maxRetries: 5, retryDelay: 250 })
  }
})

test('editing a Cargo integration test leaves the production executable fresh', async () => {
  const { area, binary } = await workspace({ binarySeconds: 100, sourceSeconds: 50 })
  try {
    const crate = path.join(area, 'crates', 'notebook-core')
    const manifest = path.join(crate, 'Cargo.toml')
    const integration = path.join(crate, 'tests', 'migration.rs')
    await writeFile(manifest, '[package]\nname = "core"\n')
    await utimes(manifest, at(50), at(50))
    await mkdir(path.dirname(integration))
    await writeFile(integration, '// newer migration fixture\n')
    await utimes(integration, at(200), at(200))
    assert.equal(assertCoreFresh(binary, area).stale, false)

    const production = path.join(crate, 'src', 'migration.rs')
    await writeFile(production, '// newer production migration\n')
    await utimes(production, at(200), at(200))
    assert.throws(() => assertCoreFresh(binary, area), /src[\\/]migration\.rs/)
  } finally {
    await rm(area, { recursive: true, force: true, maxRetries: 5, retryDelay: 250 })
  }
})

test('a binary that was never built is left to the spawn error, not reported as stale', async () => {
  const { area } = await workspace({ binarySeconds: 100, sourceSeconds: 50 })
  try {
    const missing = path.join(area, 'target', 'debug', 'open-notebook-core-does-not-exist')
    assert.equal(assertCoreFresh(missing, area), null)
  } finally {
    await rm(area, { recursive: true, force: true, maxRetries: 5, retryDelay: 250 })
  }
})

test('the walker finds this repository\'s own sources', async () => {
  const newest = newestSource(repositoryRoot)
  assert.ok(newest, 'the repository must expose at least one watched source')
  assert.ok(path.resolve(newest.file).startsWith(path.resolve(repositoryRoot)), newest.file)
})
