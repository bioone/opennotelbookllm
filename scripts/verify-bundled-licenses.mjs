// T24-A slice: check one dependency that the packager actually puts into the
// Windows unpacked build. It verifies the packaged version, the location of the
// license/notice file, and the notice digest, and derives every expected value
// from a reviewable source instead of a hand-written constant:
//
//   version      package-lock.json packages["node_modules/tesseract.js"].version
//   notice path  scripts/builder-config.cjs extraResources[].to
//   unpacked dir scripts/builder-config.cjs asarUnpack[] plus the electron-builder
//                asarUnpack convention (not observed in a real artifact; see the
//                expectations[].verified_against_artifact flags in the receipt)
//   digest       the packaged file must be byte-identical to the repository file
//                that scripts/builder-config.cjs copies (node_modules/<dep>/LICENSE.md)
//
// Exit codes: 0 passed, 1 failed, 2 not_run (missing package layout or missing
// sources of truth). A not_run is never a pass.
//
// Deliberately not covered: see the not_covered list printed below and stored in
// the receipt.

import { createHash } from 'node:crypto'
import { mkdir, readFile, readdir, rename, stat, writeFile } from 'node:fs/promises'
import { createRequire } from 'node:module'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const root = fileURLToPath(new URL('../', import.meta.url))
const require = createRequire(import.meta.url)
const USAGE = 'Usage: node scripts/verify-bundled-licenses.mjs [--package-dir <unpacked-directory>] [--out <receipt-directory>]'

// First component of the eventual release dependency inventory. T24 extends this list.
const COMPONENT = 'tesseract.js'
const NOTICE_BASENAME = 'LICENSE.md'

// SPDX identifier to text markers a real license body must contain. An identifier
// that is missing here is reported as not checked, never as passing.
const SPDX_MARKERS = {
  'Apache-2.0': ['Apache License', 'Version 2.0, January 2004'],
  MIT: ['MIT License', 'Permission is hereby granted'],
}

const NOT_COVERED = [
  'Does not produce an SBOM and does not enumerate the dependency tree (Rust crates, Electron/Chromium, React, native modules, fonts, model weights).',
  `Checks exactly one component (${COMPONENT}); every other file in the same package is unverified here.`,
  'Does not check the bundled @tesseract.js-data traineddata weights, which agent-handoff/review/19_OPEN_SOURCE_LICENSE_REVIEW.md still lists as an open gap.',
  'Does not verify license compatibility, SPDX correctness, NOTICE obligations or redistribution rights.',
  'A digest match proves the packaged file is byte-identical to this repository copy; it does not prove upstream published those bytes.',
  'Does not read app.asar, the installer or any signed artifact, and does not prove that the unpacked payload has no extra files.',
  'The bundled-encoder check matches file names; an encoder linked into another binary or renamed would not be seen by it.',
  'Does not check the Electron/Chromium notices that electron-builder adds on its own.',
]

const LABEL = { passed: 'PASS', failed: 'FAIL', not_checked: 'NOTE' }
const checks = []
const notes = []
const blocked = []
const record = (id, status, detail) => {
  checks.push({ id, status, detail })
  console.log(`${LABEL[status]} ${id}: ${detail}`)
}
const pass = (id, detail) => record(id, 'passed', detail)
const fail = (id, detail) => record(id, 'failed', detail)
const skip = detail => { notes.push(detail); console.log(`NOTE ${detail}`) }

const sha256 = data => createHash('sha256').update(data).digest('hex')
const display = filename => path.relative(root, filename).split(path.sep).join('/')
const failList = values => values.join(', ')

// T15 encodes with an ffmpeg that is already on the machine and never bundles
// one, which is what keeps the codec's licence out of the distributable. That
// claim is only worth something if the package can be shown not to carry one, so
// the whole unpacked tree is walked for the names an encoder ships under.
const ENCODER_BINARY = /^(ffmpeg|ffprobe|avcodec|avformat|avutil|swscale|swresample)(-[0-9]+)?(\.exe)?$/i

async function findBundledEncoders(directory, found = []) {
  let entries
  try { entries = await readdir(directory, { withFileTypes: true }) } catch { return found }
  for (const entry of entries) {
    const target = path.join(directory, entry.name)
    if (entry.isDirectory()) await findBundledEncoders(target, found)
    else if (ENCODER_BINARY.test(entry.name)) found.push(display(target))
  }
  return found
}

function readOptions(argv) {
  const options = { packageDir: '', out: '' }
  for (let index = 0; index < argv.length; index++) {
    const name = argv[index]
    const value = argv[index + 1]
    if ((name !== '--package-dir' && name !== '--out') || !value || value.startsWith('--')) {
      throw new Error(`Unexpected argument "${name}". ${USAGE}`)
    }
    if (name === '--package-dir') options.packageDir = value
    else options.out = value
    index++
  }
  return options
}

async function isDirectory(target) {
  try { return (await stat(target)).isDirectory() } catch { return false }
}

async function detectLayout(packageDir) {
  for (const candidate of [
    { id: 'win-linux', resources: path.join(packageDir, 'resources') },
    { id: 'mac', resources: path.join(packageDir, 'Contents', 'Resources') },
  ]) {
    if (await isDirectory(candidate.resources)) return candidate
  }
  return null
}

const options = (() => {
  try { return readOptions(process.argv.slice(2)) }
  catch (error) { console.error(error.message); process.exit(2) }
})()
const packageDirSource = options.packageDir ? 'argument' : process.env.ON_PACKAGED_DIR ? 'ON_PACKAGED_DIR' : 'default'
const packageDir = path.resolve(options.packageDir || process.env.ON_PACKAGED_DIR || path.join(root, 'release', 'win-unpacked'))

let config = {}
let lockEntry = null
let installedMetadata = null
let noticeSource = ''
let noticeSourceBytes = Buffer.alloc(0)
let layout = null
let expectations = []
let componentVersion = ''

try {
  config = require('../scripts/builder-config.cjs')
} catch (error) {
  blocked.push(`scripts/builder-config.cjs could not be read: ${error.message}`)
}
const appDir = config.directories?.app || path.join(root, 'apps/desktop')

const noticeEntry = (config.extraResources || []).find(entry =>
  path.basename(entry.from) === NOTICE_BASENAME && path.basename(path.dirname(path.resolve(entry.from))) === COMPONENT)
const unpackedPattern = (config.asarUnpack || []).find(pattern => pattern.includes(COMPONENT))
if (!noticeEntry) blocked.push(`scripts/builder-config.cjs does not copy a license file for ${COMPONENT}, so there is no declared packaged notice location`)
if (!unpackedPattern) blocked.push(`scripts/builder-config.cjs does not unpack ${COMPONENT}, so no packaged version can be read from the app payload`)

try {
  const lock = JSON.parse(await readFile(path.join(root, 'package-lock.json'), 'utf8'))
  lockEntry = lock.packages?.[`node_modules/${COMPONENT}`] || null
} catch (error) {
  blocked.push(`package-lock.json could not be read: ${error.message}`)
}
if (!blocked.length && !lockEntry?.version) blocked.push(`package-lock.json has no node_modules/${COMPONENT} entry to pin the expected version`)
componentVersion = lockEntry?.version || ''

try {
  installedMetadata = JSON.parse(await readFile(path.join(root, 'node_modules', COMPONENT, 'package.json'), 'utf8'))
} catch (error) {
  blocked.push(`node_modules/${COMPONENT}/package.json could not be read: ${error.message}`)
}
if (noticeEntry) {
  noticeSource = display(path.resolve(noticeEntry.from))
  try { noticeSourceBytes = await readFile(path.resolve(noticeEntry.from)) }
  catch (error) { blocked.push(`${noticeSource} could not be read: ${error.message}`) }
}

layout = await detectLayout(packageDir)
if (!layout) blocked.push(`no unpacked package layout at ${packageDir} (expected resources/ or Contents/Resources/)`)

const licenseExpression = lockEntry?.license || installedMetadata?.license || ''
const unpackedDir = layout ? path.join(layout.resources, 'app.asar.unpacked', 'node_modules', COMPONENT) : ''
const noticeRelative = noticeEntry ? noticeEntry.to.split(path.sep).join('/') : ''
const noticePath = layout && noticeEntry ? path.join(layout.resources, ...noticeRelative.split('/')) : ''
const noticeDisplay = `resources/${noticeRelative}`
const unpackedDisplay = `resources/app.asar.unpacked/node_modules/${COMPONENT}`
const expectedDigest = noticeSourceBytes.length ? sha256(noticeSourceBytes) : ''

expectations = [
  { id: 'component', value: COMPONENT, source_kind: 'packaging-config', source: 'scripts/builder-config.cjs extraResources[].from and asarUnpack[]' },
  { id: 'version', value: componentVersion, source_kind: 'lockfile', source: `package-lock.json packages["node_modules/${COMPONENT}"].version` },
  { id: 'license-expression', value: licenseExpression, source_kind: 'lockfile', source: `package-lock.json packages["node_modules/${COMPONENT}"].license` },
  { id: 'unpacked-dir', value: unpackedDisplay, source_kind: 'packaging-config', verified_against_artifact: false,
    source: `scripts/builder-config.cjs asarUnpack "${unpackedPattern || ''}" plus the electron-builder asarUnpack convention`,
    note: 'No unpacked build exists in this working tree, so this path follows the packaging config and was not observed in a real artifact.' },
  { id: 'notice-path', value: noticeDisplay, source_kind: 'packaging-config', verified_against_artifact: false,
    source: 'scripts/builder-config.cjs extraResources[].to (a posix path relative to resources/)',
    corroboration: 'tests/packaged-smoke.test.mjs asserts the sibling extraResources entry lands at resources/licenses/office_oxide-MIT.txt' },
  { id: 'notice-digest', value: expectedDigest, source_kind: 'installed-package-file',
    source: `${noticeSource} (the exact file scripts/builder-config.cjs copies into the package)` },
  { id: 'declared-range', value: `apps/desktop/package.json dependencies["${COMPONENT}"]`, source_kind: 'packaging-config',
    source: `${display(path.join(appDir, 'package.json'))} dependencies` },
]

const status = async () => {
  const failed = checks.some(check => check.status === 'failed')
  const state = blocked.length ? 'not_run' : failed ? 'failed' : 'passed'
  const receipt = {
    schema: 1, task: 'T24-A', evaluation: 'E24', component: COMPONENT, component_version: componentVersion,
    platform: process.platform, arch: process.arch, node: process.version, recorded_at: new Date().toISOString(),
    package_dir: packageDir, package_dir_source: packageDirSource, resources_dir: layout?.resources || null, layout: layout?.id || null,
    command: ['node', 'scripts/verify-bundled-licenses.mjs', ...process.argv.slice(2)],
    status: state, blocked, expectations, checks, notes, not_covered: NOT_COVERED, model_calls: 0,
  }
  console.log(`not covered: ${NOT_COVERED.length} limits recorded in the receipt${options.out ? '' : ' (pass --out to keep the receipt)'}`)
  for (const line of NOT_COVERED) console.log(`  - ${line}`)
  if (options.out) {
    const out = path.resolve(options.out)
    await mkdir(path.dirname(out), { recursive: true })
    await mkdir(out) // existing receipt directories are never overwritten
    await writeFile(path.join(out, 'receipt.tmp'), JSON.stringify(receipt, null, 2) + '\n')
    await rename(path.join(out, 'receipt.tmp'), path.join(out, 'receipt.json'))
  }
  console.log(`result: ${state}`)
  process.exitCode = state === 'passed' ? 0 : state === 'not_run' ? 2 : 1
}

if (blocked.length) {
  for (const reason of blocked) console.log(`BLOCKED ${reason}`)
  await status()
} else {
  // Version: what the lockfile pins must be what the app payload carries.
  let packagedMetadata = null
  let metadataDetail = ''
  try {
    packagedMetadata = JSON.parse(await readFile(path.join(unpackedDir, 'package.json'), 'utf8'))
    metadataDetail = `read ${unpackedDisplay}/package.json (name ${packagedMetadata.name}, version ${packagedMetadata.version})`
  } catch (error) {
    metadataDetail = `cannot read ${unpackedDisplay}/package.json: ${error.message}`
    packagedMetadata = null
  }
  if (!packagedMetadata || packagedMetadata.name !== COMPONENT) {
    fail('dependency-metadata', `${COMPONENT} package metadata is missing or is not ${COMPONENT} at ${unpackedDisplay}/package.json (expected by asarUnpack "${unpackedPattern}")`)
  } else {
    pass('dependency-metadata', metadataDetail)
  }

  if (installedMetadata.version !== componentVersion) {
    fail('installed-version', `node_modules/${COMPONENT}/package.json is ${installedMetadata.version} but package-lock.json pins ${componentVersion}; the notice digest source is not the locked version`)
  } else {
    pass('installed-version', `node_modules/${COMPONENT}/package.json is ${installedMetadata.version}, matching package-lock.json`)
  }

  const resolvedNamesVersion = String(lockEntry.resolved || '').includes(`/${COMPONENT}-${componentVersion}.tgz`)
  if (!packagedMetadata) {
    fail('dependency-version', `packaged ${COMPONENT} version cannot be read, so it cannot be compared with package-lock.json ${componentVersion}`)
  } else if (packagedMetadata.version !== componentVersion) {
    fail('dependency-version', `packaged ${COMPONENT} is ${packagedMetadata.version} but package-lock.json pins ${componentVersion}`)
  } else if (!resolvedNamesVersion) {
    fail('dependency-version', `package-lock.json resolves ${lockEntry.resolved}, which does not name ${COMPONENT}-${componentVersion}.tgz`)
  } else {
    pass('dependency-version', `${COMPONENT} ${componentVersion} in ${unpackedDisplay} matches package-lock.json and its resolved tarball ${lockEntry.resolved}`)
  }

  // Declared range: the app manifest the packager ships must agree with the lockfile.
  let declared = ''
  try {
    declared = JSON.parse(await readFile(path.join(appDir, 'package.json'), 'utf8')).dependencies?.[COMPONENT] || ''
  } catch (error) {
    skip(`declared-range: ${appDir}/package.json could not be read (${error.message})`)
  }
  if (declared && !/^\d+\.\d+\.\d+$/.test(declared)) {
    skip(`declared-range: ${COMPONENT} is declared as "${declared}", a range; this check only compares exact pins`)
  } else if (declared && declared !== componentVersion) {
    fail('declared-range', `${appDir}/package.json declares ${COMPONENT} ${declared} but package-lock.json pins ${componentVersion}`)
  } else if (declared) {
    pass('declared-range', `${display(path.join(appDir, 'package.json'))} pins ${COMPONENT} ${declared}`)
  } else if (!checks.some(check => check.id === 'declared-range')) {
    fail('declared-range', `${appDir}/package.json does not declare ${COMPONENT} as a dependency`)
  }

  // Notice file: declared location, then byte equality with the shipped source file.
  let packagedNotice = null
  try { packagedNotice = await readFile(noticePath) } catch { packagedNotice = null }
  if (!packagedNotice) {
    fail('notice-file', `${COMPONENT} license file is missing at ${noticeDisplay} (expected by scripts/builder-config.cjs extraResources)`)
    fail('notice-digest', `no digest can be computed for the missing ${noticeDisplay}`)
    fail('notice-text', `no license text can be checked for the missing ${noticeDisplay}`)
  } else {
    pass('notice-file', `${COMPONENT} license file present at ${noticeDisplay}`)
    const actualDigest = sha256(packagedNotice)
    if (actualDigest !== expectedDigest) {
      fail('notice-digest', `${noticeDisplay} is ${actualDigest} but ${noticeSource} hashes to ${expectedDigest}`)
    } else {
      pass('notice-digest', `${noticeDisplay} sha256 ${actualDigest} equals ${noticeSource}`)
    }

    const markers = SPDX_MARKERS[licenseExpression]
    if (!markers) {
      skip(`notice-text: license expression "${licenseExpression}" is not in the marker table, so the notice text was not checked; unknown is not passing`)
    } else {
      const missing = markers.filter(marker => !packagedNotice.includes(marker))
      if (missing.length) fail('notice-text', `${noticeDisplay} is missing the ${licenseExpression} markers: ${failList(missing)}`)
      else pass('notice-text', `${noticeDisplay} contains the ${licenseExpression} markers ${failList(markers)}`)
    }
  }

  // T15/T24: the encoder is the machine's, not the package's.
  const bundledEncoders = await findBundledEncoders(packageDir)
  if (bundledEncoders.length) {
    fail('no-bundled-encoder', `the package carries an encoder (${failList(bundledEncoders)}); T15 uses the ffmpeg already installed on the machine and bundles none, so shipping one changes the licence story this check exists to state`)
  } else {
    pass('no-bundled-encoder', `no encoder binary (ffmpeg, ffprobe, avcodec, avformat, avutil, swscale, swresample) under ${display(packageDir)}`)
  }
  await status()
}
