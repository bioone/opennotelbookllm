// The Rust toolchain is pinned in two places: rust-toolchain.toml for every
// local cargo command, and RUSTUP_TOOLCHAIN in .github/workflows/desktop-build.yml
// for CI. The workflow's environment variable overrides the file, so a bump in
// only one place is invisible from inside CI: it would keep building with the
// old compiler while the repository says otherwise.
//
// What this test does: it reads both declarations and requires the workflow
// toolchain to name the file's channel (allowing the target-triple suffix the
// workflow adds). The comparison itself is exercised with a planted mismatch so
// the check can be shown to fail.
//
// What it does not do: it does not check the toolchain installed on the machine
// running the test, and it does not cover any other workflow or documentation.
import assert from 'node:assert/strict'
import test from 'node:test'
import { readFileSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')

function pinnedChannel() {
  const text = readFileSync(path.join(root, 'rust-toolchain.toml'), 'utf8')
  const match = text.match(/^\s*channel\s*=\s*"([^"]+)"/m)
  assert.ok(match, 'rust-toolchain.toml no longer declares a channel')
  return match[1]
}

function ciToolchain() {
  const text = readFileSync(path.join(root, '.github', 'workflows', 'desktop-build.yml'), 'utf8')
  const match = text.match(/^\s*RUSTUP_TOOLCHAIN:\s*(\S+)\s*$/m)
  assert.ok(match, 'desktop-build.yml no longer pins RUSTUP_TOOLCHAIN')
  return match[1]
}

/** The rule, usable without the filesystem. */
function agrees(channel, workflowToolchain) {
  return workflowToolchain === channel || workflowToolchain.startsWith(`${channel}-`)
}

test('the comparison catches a channel bump applied to only one side', () => {
  assert.equal(agrees('1.100.1', '1.100.1-x86_64-pc-windows-msvc'), true)
  assert.equal(agrees('1.100.1', '1.100.1'), true)
  assert.equal(agrees('1.101.0', '1.100.1-x86_64-pc-windows-msvc'), false)
  assert.equal(agrees('1.100.1', '1.100.10-x86_64-pc-windows-msvc'), false)
})

test('the CI toolchain pin agrees with rust-toolchain.toml', () => {
  const channel = pinnedChannel()
  const workflowToolchain = ciToolchain()
  assert.equal(
    agrees(channel, workflowToolchain),
    true,
    `CI pins ${workflowToolchain} but rust-toolchain.toml declares ${channel}`,
  )
})
