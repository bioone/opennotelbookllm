// SOURCE-MANIFEST.sha256 audit.
//
// docs/parity/README.md says the manifest describes the starting ZIP, not the
// current revision. A stale manifest and a tampered tree look identical if you
// only recompute the hashes, so this file does not stop at "N of M match": for
// every mismatch it asks git whether the recorded digest ever existed as a real
// revision of that path.
//
//   match                 the digest is the file on disk
//   expired_manifest      the digest is a blob this path really had in some
//                         commit of HEAD's history, so the manifest describes an
//                         older revision rather than wrong bytes
//   line_ending_variant   the digest is the same text with the other line
//                         ending (the ZIP and the git blob can disagree here)
//   unexplained           none of the above: the digest never existed in this
//                         repository and is not a line-ending artefact
//
// The test fails while any entry is unexplained. That is the property worth
// pinning: the audit must not be able to wave a fabricated digest through.
//
// What this does NOT prove: that the manifest matches the ZIP it claims to
// describe (the ZIP is not in this repository), or that the current files are
// correct. It also says nothing about files that were added after the import —
// a manifest can only be checked against the paths it lists.

import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { spawnSync } from 'node:child_process'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { root } from './fixtures.mjs'

const MANIFEST_PATH = path.resolve(process.env.ON_SOURCE_MANIFEST || path.join(root, 'SOURCE-MANIFEST.sha256'))
// The commit that imported the starting ZIP; used as a cross-check, never as the
// only source of history.
const IMPORT_COMMIT = '834ef79'
const sha256 = data => createHash('sha256').update(data).digest('hex')

function gitText(args) {
  const result = spawnSync('git', ['-C', root, ...args], { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024, windowsHide: true })
  return result.status === 0 ? result.stdout || '' : null
}

const gitAvailable = gitText(['rev-parse', '--git-dir']) !== null
const needsGit = gitAvailable ? false : 'git is not available on PATH, so no revision history can be checked'

async function parseManifest(manifestPath) {
  const text = await readFile(manifestPath, 'utf8')
  const entries = []
  const problems = []
  for (const [index, raw] of text.split('\n').entries()) {
    const line = raw.trim()
    if (line === '') continue
    const match = /^([0-9a-f]{64}) {2}(.+)$/.exec(line)
    if (!match) {
      problems.push(`line ${index + 1} is not "<64 hex>  <path>": ${line.slice(0, 80)}`)
      continue
    }
    entries.push({ sha256: match[1], path: match[2] })
  }
  return { entries, problems }
}

// One git process for the whole history: which commits touched which paths.
function commitsByPath() {
  const output = gitText(['log', '--format=@@%H', '--name-only', 'HEAD'])
  const map = new Map()
  if (output === null) return map
  let commit = ''
  for (const raw of output.split('\n')) {
    const line = raw.trim()
    if (line.startsWith('@@')) { commit = line.slice(2); continue }
    if (line === '' || !commit) continue
    const current = map.get(line) || []
    current.push(commit)
    map.set(line, current)
  }
  return map
}

// One git process for every "commit:path" lookup. git cat-file --batch answers
// in request order: "<oid> blob <size>\n<bytes>\n" or "<request> missing\n", so
// the replies can be aligned with the requests without keying on the oid.
function batchBlobDigests(requests) {
  const results = requests.map(() => null)
  if (!requests.length) return results
  const result = spawnSync('git', ['-C', root, 'cat-file', '--batch'], {
    input: requests.map(request => `${request}\n`).join(''),
    maxBuffer: 512 * 1024 * 1024,
    windowsHide: true,
  })
  if (result.status !== 0 || !result.stdout) return results
  const out = result.stdout
  let offset = 0
  for (let index = 0; index < requests.length; index++) {
    const newline = out.indexOf(0x0a, offset)
    if (newline < 0) break
    const fields = out.toString('utf8', offset, newline).split(' ')
    offset = newline + 1
    if (fields.length === 3 && fields[1] === 'blob') {
      const size = Number(fields[2])
      if (!Number.isInteger(size) || size < 0) break
      results[index] = sha256(out.subarray(offset, offset + size))
      offset += size + 1
    }
  }
  return results
}

// The ZIP and the committed blob can disagree about line endings, and a BOM or a
// trailing newline can differ the same way. A digest that matches one of these
// variants describes this text, not different bytes.
function textVariants(bytes) {
  const text = bytes.toString('utf8')
  const lf = text.replace(/\r\n/g, '\n')
  return [
    { kind: 'crlf', sha256: sha256(Buffer.from(lf.replace(/\n/g, '\r\n'), 'utf8')) },
    { kind: 'lf', sha256: sha256(Buffer.from(lf, 'utf8')) },
    { kind: 'no-bom', sha256: sha256(Buffer.from(text.replace(/^\uFEFF/, ''), 'utf8')) },
    { kind: 'bom', sha256: sha256(Buffer.from(`\uFEFF${text}`, 'utf8')) },
    { kind: 'no-trailing-newline', sha256: sha256(Buffer.from(text.replace(/\n$/, ''), 'utf8')) },
    { kind: 'trailing-newline', sha256: sha256(Buffer.from(`${text.replace(/\n*$/, '\n')}`, 'utf8')) },
  ]
}

async function audit(manifestPath = MANIFEST_PATH) {
  const { entries, problems } = await parseManifest(manifestPath)
  const touched = commitsByPath()
  const importCommit = (gitText(['rev-parse', '--verify', '--quiet', `${IMPORT_COMMIT}^{commit}`]) || '').trim() || null
  const missing = []
  const mismatches = []
  const requests = []
  const plans = []
  let matched = 0
  for (const entry of entries) {
    let bytes = null
    try { bytes = await readFile(path.join(root, ...entry.path.split('/'))) } catch { /* reported as missing */ }
    if (bytes === null) { missing.push(entry.path); continue }
    if (sha256(bytes) === entry.sha256) { matched++; continue }
    const commits = touched.get(entry.path) || []
    const probes = [...new Set([...commits, importCommit].filter(Boolean))]
    const start = requests.length
    for (const commit of probes) requests.push(`${commit}:${entry.path}`)
    plans.push({ entry, commits, probes, start, bytes })
  }

  const answers = batchBlobDigests(requests)
  for (const plan of plans) {
    const digestAt = new Map(plan.probes.map((commit, index) => [commit, answers[plan.start + index]]))
    const variant = textVariants(plan.bytes).find(candidate => candidate.sha256 === plan.entry.sha256)
    const kind = plan.commits.some(commit => digestAt.get(commit) === plan.entry.sha256)
      ? 'expired_manifest'
      : variant ? 'line_ending_variant' : 'unexplained'
    mismatches.push({
      path: plan.entry.path,
      kind,
      manifest_sha256: plan.entry.sha256,
      observed_sha256: sha256(plan.bytes),
      commits_touching_path: plan.commits,
      // Oldest first, so the reading order matches the repository's history.
      matched_commits: [...plan.commits].reverse().filter(commit => digestAt.get(commit) === plan.entry.sha256),
      matched_at_import_commit: importCommit !== null && digestAt.get(importCommit) === plan.entry.sha256,
      variant: variant?.kind || null,
    })
  }
  const classify = kind => mismatches.filter(mismatch => mismatch.kind === kind).length
  const categories = { expired_manifest: classify('expired_manifest'), line_ending_variant: classify('line_ending_variant'), unexplained: classify('unexplained') }
  return {
    manifest: path.relative(root, manifestPath).split(path.sep).join('/'),
    manifest_sha256: sha256(await readFile(manifestPath)),
    git_head: (gitText(['rev-parse', 'HEAD']) || '').trim() || null,
    import_commit: IMPORT_COMMIT,
    import_commit_resolved: importCommit,
    entries: entries.length,
    matched,
    mismatched: mismatches.length,
    missing,
    problems,
    categories,
    mismatches,
  }
}

let cached = null
const auditOnce = async () => (cached ??= await audit())

test('SOURCE-MANIFEST.sha256 parses, and every path it lists still exists', async () => {
  const { entries, problems } = await parseManifest(MANIFEST_PATH)
  assert.deepEqual(problems, [], 'every line must be "<64 hex>  <path>"')
  assert.ok(entries.length > 0, 'the manifest must list at least one file')
  const duplicates = entries.map(entry => entry.path).filter((entryPath, index, all) => all.indexOf(entryPath) !== index)
  assert.deepEqual(duplicates, [], 'a path must not appear twice')
  const missing = []
  for (const entry of entries) {
    try { await readFile(path.join(root, ...entry.path.split('/'))) } catch { missing.push(entry.path) }
  }
  assert.deepEqual(missing, [], 'the manifest lists paths that no longer exist')
  console.log(`SOURCE-MANIFEST.sha256: ${entries.length} entries, all present on disk`)
})

test('every manifest mismatch is explained by the revision history or by line endings', { skip: needsGit }, async () => {
  const report = await auditOnce()
  assert.deepEqual(report.problems, [])
  assert.deepEqual(report.missing, [])
  assert.equal(report.matched + report.mismatched, report.entries, 'every entry must be either matched or classified')
  const unexplained = report.mismatches.filter(mismatch => mismatch.kind === 'unexplained').map(mismatch => mismatch.path)
  assert.deepEqual(unexplained, [],
    `these digests match neither the file on disk, nor any revision of it, nor a line-ending variant: ${unexplained.join(', ')}`)
  const atImport = report.mismatches.filter(mismatch => mismatch.matched_at_import_commit).length
  console.log(`SOURCE-MANIFEST.sha256 audit at ${report.git_head}: ${report.matched}/${report.entries} match, ${report.mismatched} mismatch ` +
    `(${report.categories.expired_manifest} from an older revision, ${report.categories.line_ending_variant} line-ending artefacts, ${report.categories.unexplained} unexplained)`)
  console.log(`of the ${report.mismatched} mismatches, ${atImport} have a digest equal to the blob that path had at the import commit ${report.import_commit_resolved || report.import_commit}`)
  if (process.env.ON_MANIFEST_AUDIT_OUT) {
    const target = path.resolve(process.env.ON_MANIFEST_AUDIT_OUT)
    await mkdir(path.dirname(target), { recursive: true })
    await writeFile(target, `${JSON.stringify(report, null, 2)}\n`)
    console.log(`SOURCE-MANIFEST.sha256 audit written to ${target}`)
  }
})

test('the audit rejects an invented digest and does not borrow another path\'s history', { skip: needsGit }, async () => {
  const report = await auditOnce()
  const area = await mkdtemp(path.join(tmpdir(), 'on-manifest-audit-'))
  try {
    // Trimmed the same way parseManifest trims, so a CRLF manifest cannot turn
    // the rewrite below into a silent no-op that would make these checks vacuous.
    const lines = (await readFile(MANIFEST_PATH, 'utf8')).split('\n').map(line => line.trim()).filter(line => line !== '')
    // Sanity: on the real manifest this entry already is a stale revision, not
    // an unexplained difference. Without this the two cases below would only
    // prove that the classifier can say "unexplained".
    const mismatched = report.mismatches.find(mismatch => mismatch.kind === 'expired_manifest' && mismatch.matched_at_import_commit)
    assert.ok(mismatched, 'the real manifest must contain an entry whose digest is a real older revision, or this check cannot mean anything')
    const rewrite = (relativePath, digest) => {
      const rewritten = lines.map(line => line.endsWith(`  ${relativePath}`) ? `${digest}  ${relativePath}` : line)
      assert.notDeepEqual(rewritten, lines, `rewriting ${relativePath} changed nothing, so the check below would pass for the wrong reason`)
      return rewritten
    }

    // A digest that never existed anywhere must not be explained away.
    const fabricatedPath = path.join(area, 'fabricated.sha256')
    await writeFile(fabricatedPath, `${rewrite(mismatched.path, '0'.repeat(64)).join('\n')}\n`)
    const fabricated = await audit(fabricatedPath)
    assert.equal(fabricated.mismatches.find(mismatch => mismatch.path === mismatched.path)?.kind, 'unexplained',
      `${mismatched.path} with an invented digest was not reported as unexplained`)

    // A digest that really was some other path's revision must still be
    // unexplained here: the lookup has to be per path, not "this digest existed
    // somewhere in this repository".
    const mismatchPaths = new Set(report.mismatches.map(mismatch => mismatch.path))
    const matchedLine = lines.find(line => !mismatchPaths.has(line.slice(66)))
    assert.ok(matchedLine, 'the manifest must contain at least one matching entry for this check to mean anything')
    const borrowedPath = path.join(area, 'borrowed.sha256')
    await writeFile(borrowedPath, `${rewrite(matchedLine.slice(66), mismatched.manifest_sha256).join('\n')}\n`)
    const borrowed = await audit(borrowedPath)
    assert.equal(borrowed.mismatches.find(mismatch => mismatch.path === matchedLine.slice(66))?.kind, 'unexplained',
      `a revision of ${mismatched.path} was accepted as an explanation for ${matchedLine.slice(66)}`)
  } finally {
    await rm(area, { recursive: true, force: true, maxRetries: 5, retryDelay: 250 })
  }
})
