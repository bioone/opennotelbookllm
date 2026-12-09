import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { existsSync } from 'node:fs'
import { copyFile, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { root } from './fixtures.mjs'

const require = createRequire(import.meta.url)
const builderConfig = require('../scripts/builder-config.cjs')

// T24-A checks one dependency that the packager actually puts into the Windows
// unpacked build: version, license/notice file location and notice digest.
// Tesseract.js is the first slice because scripts/builder-config.cjs both unpacks
// the package (asarUnpack) and copies its license file into resources/licenses.
const component = 'tesseract.js'
const checker = path.join(root, 'scripts', 'verify-bundled-licenses.mjs')
const installedDir = path.join(root, 'node_modules', component)

// scripts/packaged-smoke.test.mjs resolves the unpacked build the same way.
const realPackageDir = path.resolve(process.env.ON_PACKAGED_DIR || path.join(root, 'release', 'win-unpacked'))

const noticeEntry = (builderConfig.extraResources || []).find(entry =>
  path.basename(entry.from) === 'LICENSE.md' && path.basename(path.dirname(entry.from)) === component)
assert.ok(noticeEntry, 'scripts/builder-config.cjs must copy the Tesseract.js license into the package')
const noticeRelative = noticeEntry.to.split(path.sep).join('/')
const unpackedRelative = ['app.asar.unpacked', 'node_modules', component]
const unpackedDisplay = unpackedRelative.join('/')
assert.ok((builderConfig.asarUnpack || []).some(pattern => pattern.includes(component)),
  'scripts/builder-config.cjs must unpack the Tesseract.js package')

const lockEntry = JSON.parse(await readFile(path.join(root, 'package-lock.json'), 'utf8')).packages[`node_modules/${component}`]
assert.ok(lockEntry?.version, `package-lock.json must lock node_modules/${component}`)
const lockedVersion = lockEntry.version

const realResources = path.join(realPackageDir, 'resources')
const realUnpackedMetadata = path.join(realResources, ...unpackedRelative, 'package.json')
const hasRealPackage = existsSync(realUnpackedMetadata)
// Every case below runs against a copy so that deleting or tampering with files
// never touches dist/ or release/. Without an unpacked build on disk the same
// layout is rebuilt from the repository files that the packaging config names;
// that reconstruction is a stand-in, not evidence about a real installer.
const fixtureOrigin = hasRealPackage
  ? `copy of the unpacked build at ${realPackageDir}`
  : `reconstruction from repository sources; no unpacked build at ${realPackageDir}`

async function assemble(packageDir) {
  const unpacked = path.join(packageDir, 'resources', ...unpackedRelative)
  const notice = path.join(packageDir, 'resources', ...noticeRelative.split('/'))
  await mkdir(unpacked, { recursive: true })
  await mkdir(path.dirname(notice), { recursive: true })
  await copyFile(hasRealPackage ? realUnpackedMetadata : path.join(installedDir, 'package.json'), path.join(unpacked, 'package.json'))
  await copyFile(hasRealPackage ? path.join(realResources, ...noticeRelative.split('/')) : path.join(installedDir, 'LICENSE.md'), notice)
  return { unpacked, notice }
}

function runChecker(...args) {
  const result = spawnSync(process.execPath, [checker, ...args], { cwd: root, encoding: 'utf8', timeout: 60_000, windowsHide: true })
  assert.equal(result.error, undefined, result.error?.message)
  return { status: result.status, output: `${result.stdout || ''}${result.stderr || ''}` }
}

async function withFixture(run) {
  const area = await mkdtemp(path.join(tmpdir(), 'on-bundle-licenses-'))
  try { await run(area, await assemble(area)) }
  finally { await rm(area, { recursive: true, force: true, maxRetries: 5, retryDelay: 250 }) }
}

test('T24-A verifies version, notice location and notice digest of a bundled dependency', async () => {
  await withFixture(async (area, fixture) => {
    const result = runChecker('--package-dir', area, '--out', path.join(area, 'receipt'))
    assert.equal(result.status, 0, result.output)
    assert.match(result.output, /^result: passed$/m)
    assert.match(result.output, new RegExp(`PASS dependency-version: .*${lockedVersion.replace(/\./g, '\\.')}`))
    const receipt = JSON.parse(await readFile(path.join(area, 'receipt', 'receipt.json'), 'utf8'))
    assert.equal(receipt.status, 'passed')
    assert.equal(receipt.component, component)
    assert.equal(receipt.component_version, lockedVersion)
    assert.deepEqual(receipt.checks.filter(check => check.status !== 'passed'), [])
    assert.deepEqual(receipt.expectations.filter(expectation => !expectation.source || !expectation.source_kind), [])
    assert.ok(receipt.not_covered.some(line => /SBOM/.test(line)), 'the receipt must state what it does not cover')
    assert.equal(receipt.expectations.find(expectation => expectation.id === 'version')?.source_kind, 'lockfile')
    assert.equal(receipt.expectations.find(expectation => expectation.id === 'notice-digest')?.source_kind, 'installed-package-file')
    assert.equal(receipt.expectations.find(expectation => expectation.id === 'notice-path')?.verified_against_artifact, false)
    assert.ok(existsSync(fixture.notice))
  })
})

test('T24-A fails with a nonzero exit code when the bundled notice file is deleted', async () => {
  await withFixture(async (area, fixture) => {
    await rm(fixture.notice)
    const result = runChecker('--package-dir', area)
    assert.equal(result.status, 1, result.output)
    assert.match(result.output, new RegExp(`FAIL notice-file: ${component} license file is missing at resources/${noticeRelative}`))
    assert.match(result.output, /^result: failed$/m)
  })
})

test('T24-A fails when the package carries an encoder the app is supposed to leave on the machine', async () => {
  await withFixture(async (area, fixture) => {
    // T15 shells out to the machine's ffmpeg and bundles none; that is what keeps
    // the codec licence out of the distributable, so a package containing one
    // must not be able to pass this check.
    const smuggled = path.join(area, 'resources', 'core', 'ffmpeg.exe')
    await mkdir(path.dirname(smuggled), { recursive: true })
    await writeFile(smuggled, Buffer.from('not really an encoder'))

    const refused = runChecker('--package-dir', area)
    assert.equal(refused.status, 1, refused.output)
    assert.match(refused.output, /FAIL no-bundled-encoder: .*resources\/core\/ffmpeg\.exe/)
    assert.match(refused.output, /^result: failed$/m)

    // And the same directory without the encoder passes, so the failure above is
    // caused by the file and not by the fixture.
    await rm(smuggled)
    const accepted = runChecker('--package-dir', area)
    assert.equal(accepted.status, 0, accepted.output)
    assert.match(accepted.output, /^PASS no-bundled-encoder: /m)
    assert.ok(existsSync(fixture.notice))
  })
})

test('T24-A fails when the bundled notice bytes no longer match the shipped source file', async () => {
  await withFixture(async (area, fixture) => {
    const original = await readFile(fixture.notice)
    await writeFile(fixture.notice, 'Substituted notice text that still says Apache License.\n')
    assert.notDeepEqual(await readFile(fixture.notice), original)
    const result = runChecker('--package-dir', area)
    assert.equal(result.status, 1, result.output)
    assert.match(result.output, /FAIL notice-digest: /)
    assert.match(result.output, /^result: failed$/m)
  })
})

test('T24-A fails when the packaged dependency version differs from the lockfile', async () => {
  await withFixture(async (area, fixture) => {
    const metadataPath = path.join(fixture.unpacked, 'package.json')
    const metadata = JSON.parse(await readFile(metadataPath, 'utf8'))
    metadata.version = '6.9.9'
    await writeFile(metadataPath, JSON.stringify(metadata, null, 2))
    const result = runChecker('--package-dir', area)
    assert.equal(result.status, 1, result.output)
    assert.match(result.output, new RegExp(`FAIL dependency-version: .*6\\.9\\.9.*${lockedVersion.replace(/\./g, '\\.')}`))
  })
})

test('T24-A reports not_run instead of passing when there is no unpacked package to check', async () => {
  const area = await mkdtemp(path.join(tmpdir(), 'on-bundle-licenses-'))
  try {
    const result = runChecker('--package-dir', path.join(area, 'missing'), '--out', path.join(area, 'receipt'))
    assert.equal(result.status, 2, result.output)
    assert.match(result.output, /^result: not_run$/m)
    const receipt = JSON.parse(await readFile(path.join(area, 'receipt', 'receipt.json'), 'utf8'))
    assert.equal(receipt.status, 'not_run')
    assert.ok(receipt.blocked.length >= 1, 'a not_run receipt must name at least one blocked prerequisite')
    assert.ok(receipt.blocked.some(reason => /no unpacked package layout/.test(reason)))
  } finally { await rm(area, { recursive: true, force: true, maxRetries: 5, retryDelay: 250 }) }
})

test('T24-A checks an unpacked build in place when ON_PACKAGED_DIR or release/win-unpacked exists', { skip: hasRealPackage ? false : `no unpacked build at ${realPackageDir}` }, () => {
  const result = runChecker('--package-dir', realPackageDir)
  assert.equal(result.status, 0, result.output)
  assert.match(result.output, /^result: passed$/m)
})

console.log(`T24-A fixture origin: ${fixtureOrigin}`)
console.log(`T24-A layout checked: resources/${unpackedDisplay}/package.json and resources/${noticeRelative}`)
