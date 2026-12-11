// T23-A slice: pin the two env-gated Windows packaging overrides that a candidate
// build needs, without changing what an unconfigured `npm run dist` produces.
//
//   ON_CORE_BIN       the Rust sidecar to copy into <resources>/core. Default stays
//                     target/release/open-notebook-core(.exe), so a build that sets
//                     CARGO_TARGET_DIR (docs/build-windows.md and scripts/build.mjs
//                     both honor it) can still package the core it just built instead
//                     of a stale or missing file under the default target directory.
//   ON_ARTIFACT_NAME  the installer file name. Default stays electron-builder's
//                     "${productName} Setup ${version}.${ext}", so publishing is
//                     unaffected; a candidate build can name the artifact after the
//                     commit it came from instead of overwriting an older installer.
//
// These tests read the real config file through a child process, so they observe the
// module as the packager loads it rather than a copy of its logic.

import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import path from 'node:path'
import test from 'node:test'
import { promisify } from 'node:util'
import { root } from './fixtures.mjs'

const exec = promisify(execFile)
const configPath = path.join(root, 'scripts', 'builder-config.cjs')
const coreFilename = `open-notebook-core${process.platform === 'win32' ? '.exe' : ''}`

async function readConfig(overrides = {}) {
  const script = `process.stdout.write(JSON.stringify(require(${JSON.stringify(configPath)})))`
  const env = { ...process.env, ON_CORE_BIN: '', ON_ARTIFACT_NAME: '', ...overrides }
  for (const [key, value] of Object.entries(env)) if (value === '') delete env[key]
  const { stdout, stderr } = await exec(process.execPath, ['-e', script], { cwd: root, env, windowsHide: true })
  assert.equal(stderr, '', `requiring scripts/builder-config.cjs wrote to stderr: ${stderr}`)
  return JSON.parse(stdout)
}

const coreEntry = config => (config.extraResources || []).find(entry => entry.to.startsWith('core/'))

test('T23-A packaging config keeps its defaults when no override is set', async () => {
  const config = await readConfig()
  assert.equal(config.appId, 'org.opennotebook.rust.desktop')
  assert.deepEqual(config.directories.output, path.join(root, 'release'))
  assert.equal(coreEntry(config).from, path.join(root, 'target', 'release', coreFilename))
  assert.equal(coreEntry(config).to, `core/${coreFilename}`)
  // The other bundled notices must stay declared, and the artifact name must stay
  // electron-builder's default so publishing keeps its current file name.
  // R2-T23: every distributed notice, the SBOM and the corresponding-source
  // offer travel with the package, in one fixed list.
  assert.deepEqual((config.extraResources || []).map(entry => entry.to).sort(),
    ['core/' + coreFilename,
      'licenses/office_oxide-MIT.txt', 'licenses/tesseract-Apache-2.0.txt', 'licenses/tesseract-data-MIT.txt',
      'licenses/symphonia-MPL-2.0.txt', 'licenses/react-MIT.txt', 'licenses/react-dom-MIT.txt',
      'licenses/CORRESPONDING_SOURCE.md', 'licenses/DISTRIBUTED_COMPONENTS.json'].sort())
  assert.equal(Object.hasOwn(config, 'artifactName'), false)
  assert.deepEqual(config.nsis, { oneClick: false, allowToChangeInstallationDirectory: true })
})

test('T23-A packaging config copies the sidecar ON_CORE_BIN names, not target/release', async () => {
  const override = path.join('E:', 'electron', 'cargo-target-release-install', 'release', coreFilename)
  const config = await readConfig({ ON_CORE_BIN: override })
  assert.equal(coreEntry(config).from, path.resolve(override))
  assert.equal(coreEntry(config).to, `core/${coreFilename}`)
  // Inside the package the sidecar still lands at resources/core/<file>, so nothing
  // that reads process.resourcesPath changes.
  const other = (config.extraResources || []).filter(entry => !entry.to.startsWith('core/'))
  assert.deepEqual(other.map(entry => entry.to).sort(),
    ['licenses/office_oxide-MIT.txt', 'licenses/tesseract-Apache-2.0.txt', 'licenses/tesseract-data-MIT.txt',
      'licenses/symphonia-MPL-2.0.txt', 'licenses/react-MIT.txt', 'licenses/react-dom-MIT.txt',
      'licenses/CORRESPONDING_SOURCE.md', 'licenses/DISTRIBUTED_COMPONENTS.json'].sort())
})

test('T23-A packaging config names the artifact ON_ARTIFACT_NAME names, and default otherwise', async () => {
  const named = 'Open Notebook Rust Setup 0.1.0-4f8778a.exe'
  const config = await readConfig({ ON_ARTIFACT_NAME: named })
  assert.equal(config.artifactName, named)
  const plain = await readConfig()
  assert.equal(Object.hasOwn(plain, 'artifactName'), false)
})
