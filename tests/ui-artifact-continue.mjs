// phase-3 task-studio-reuse. The artifact editor must show per-unit dependency
// state, let the user continue into another artifact from one evidence row, and
// regenerate one affected unit without moving the other units or the old
// revision. It boots the real Electron shell over a temporary workspace.
import assert from 'node:assert/strict'
import { createHash, randomUUID } from 'node:crypto'
import { createRequire } from 'node:module'
import { mkdir, mkdtemp, rm } from 'node:fs/promises'
import { DatabaseSync } from 'node:sqlite'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { _electron as electron } from 'playwright'
import { binary, electronEnv, mockProvider, root, startCore } from './fixtures.mjs'

const require = createRequire(import.meta.url)
const bookName = '证据续作笔记本'
const title = '依赖工作台'
const alphaBody = '甲站读到 ALPHA-MARKER 42。'
const betaBody = '乙站读到 BETA-MARKER 7。'
const betaRevised = '乙站修订读数 BETA-MARKER-REVISED 仍为 7。'
const answer = `## 甲站结论\n\n${alphaBody} [1]\n\n## 乙站结论\n\n${betaBody} [2]\n`
const regenAnswer = '复核修订后的原文 BETA-MARKER-REVISED 仍为 7。 [1]'
const errors = []
const provider = await mockProvider({ reply: body => {
  const prompt = String(body.messages.at(-1)?.content ?? '')
  if (prompt.includes('只重写')) return prompt.includes('BETA-MARKER-REVISED') ? regenAnswer : 'REGEN-ANSWER。[1]'
  return answer
} })
const area = await mkdtemp(path.join(tmpdir(), 'on-artifact-continue-ui-'))
const dataDir = path.join(area, 'workspace')
await mkdir(dataDir, { recursive: true })
let app

async function launch() {
  const args = [path.join(root, 'tests/electron-harness.cjs')]
  if (process.platform === 'linux' && !process.env.DISPLAY) args.unshift('--headless')
  if (process.getuid?.() === 0) args.unshift('--no-sandbox')
  const env = electronEnv({ ON_DATA_DIR: dataDir, ON_CORE_BIN: binary })
  delete env.ON_DEV_URL
  app = await electron.launch({ executablePath: require('electron'), args, env, timeout: 30_000 })
  const page = await app.firstWindow({ timeout: 30_000 })
  page.setDefaultTimeout(15_000)
  page.on('pageerror', error => errors.push(error.stack || String(error)))
  await page.waitForURL('notebook://app/index.html')
  return page
}

// Publish a newer parse the way the importer would.
function publishNewParse(sourceId, revisedText) {
  const db = new DatabaseSync(path.join(dataDir, 'notebook.sqlite3'))
  try {
    const source = db.prepare('SELECT version_id, pages FROM sources WHERE id=?').get(sourceId)
    const old = db.prepare('SELECT * FROM source_versions WHERE id=?').get(source.version_id)
    const next = randomUUID()
    const pages = JSON.parse(old.pages)
    pages[pages.length - 1].text = revisedText
    const hash = createHash('sha256').update(revisedText).digest('hex')
    const chunks = JSON.parse(old.chunks).map(chunk => ({ ...chunk, content: revisedText, content_hash: hash }))
    db.exec('BEGIN IMMEDIATE')
    db.prepare('INSERT INTO source_versions(id,source_id,kind,content_hash,pages,chunks,created_at) VALUES(?,?,?,?,?,?,?)')
      .run(next, sourceId, old.kind, hash, JSON.stringify(pages), JSON.stringify(chunks), old.created_at)
    db.prepare('UPDATE sources SET version_id=?,pages=?,content_hash=? WHERE id=?')
      .run(next, JSON.stringify(pages), hash, sourceId)
    db.prepare('UPDATE chunks SET content=?,content_hash=? WHERE source_id=?').run(revisedText, hash, sourceId)
    db.exec('COMMIT')
    return next
  } finally { db.close() }
}

try {
  const seed = await startCore(dataDir)
  let bookId
  let artifactId
  let alphaId
  let betaId
  let original
  try {
    const call = seed.core.request.bind(seed.core)
    await call('POST', '/api/providers', { name: 'continuation-fixture', kind: 'openai', base_url: provider.base_url, chat_model: 'continuation-fixture', is_default: true })
    const book = await call('POST', '/api/notebooks', { name: bookName })
    bookId = book.id
    const alpha = await call('POST', '/api/sources', { notebook_id: book.id, title: '论文甲', kind: 'text', content: alphaBody })
    alphaId = alpha.id
    const beta = await call('POST', '/api/sources', { notebook_id: book.id, title: '论文乙', kind: 'text', content: betaBody })
    betaId = beta.id
    original = await call('POST', `/api/notebooks/${book.id}/artifacts`, { kind: 'report', title, source_ids: [alpha.id, beta.id] })
    artifactId = original.artifact.id
    assert.equal(original.sections.length, 2)
    publishNewParse(betaId, betaRevised)
  } finally { await seed.cleanup() }

  const alphaSection = original.sections.find(section => section.evidence.some(item => item.source_id === alphaId))
  const betaSection = original.sections.find(section => section.evidence.some(item => item.source_id === betaId))
  const alphaEvidence = alphaSection.evidence[0]

  const page = await launch()
  const rpc = (method, route, data) => page.evaluate(([verb, url, body]) => window.notebook.request(verb, url, body), [method, route, data])
  const openBook = async name => {
    await page.getByTitle(name, { exact: true }).click()
    await page.getByRole('heading', { name, exact: true }).waitFor()
  }
  const editor = () => page.getByRole('dialog', { name: '结构化作品', exact: true })
  const expandHistory = async () => {
    const toggle = editor().locator('.artifact-history .artifact-history-toggle')
    await toggle.waitFor()
    if ((await toggle.getAttribute('aria-expanded')) !== 'true') await toggle.click()
    assert.equal(await toggle.getAttribute('aria-expanded'), 'true', 'the history disclosure is expanded')
  }

  await openBook(bookName)
  await page.getByRole('button', { name: `打开研究报告 ${title}`, exact: true }).click()
  await expandHistory()
  await editor().getByRole('button', { name: '第 1 版 模型生成', exact: true }).waitFor()

  // Per-unit dependency state: beta moved, alpha did not.
  await editor().locator('article.artifact-section.unit-stale').waitFor()
  assert.equal(await editor().locator('article.artifact-section.unit-current').count(), 1)
  assert.ok((await editor().locator('article.artifact-section.unit-stale').innerText()).includes('依据 · 已变化'))
  assert.ok((await editor().locator('article.artifact-section.unit-current').innerText()).includes('依据 · 当前'))
  assert.ok((await editor().innerText()).includes('有 1 节依据已变化'))

  // Continue into a second artifact from one evidence row.
  await editor().getByRole('button', { name: '用这条证据继续制作：论文甲', exact: true }).click()
  const continueForm = editor().getByRole('group', { name: '用这条证据继续制作' })
  await continueForm.waitFor()
  await continueForm.getByLabel('新作品类型').selectOption('study_guide')
  await continueForm.getByLabel('新作品标题').fill('UI 证据续作')
  await continueForm.getByRole('button', { name: '开始制作', exact: true }).click()
  await editor().getByText(/已从这条证据开始/).waitFor({ timeout: 30_000 })

  const summaries = await rpc('GET', `/api/notebooks/${bookId}/artifacts`)
  const continuedSummary = summaries.find(item => item.title === 'UI 证据续作')
  assert.ok(continuedSummary, 'the continued artifact must be listed')
  const continued = await rpc('GET', `/api/artifacts/${continuedSummary.id}`)
  assert.equal(continued.artifact.kind, 'study_guide')
  assert.equal(continued.sections[0].evidence[0].evidence_id, alphaEvidence.evidence_id, 'same evidence identity, not a copy')
  assert.equal(continued.sections[0].evidence[0].source_version_id, alphaEvidence.source_version_id)
  assert.equal(continued.sections[0].evidence[0].chunk_id, alphaEvidence.chunk_id)
  assert.equal(continued.sections[0].evidence[0].content_hash, alphaEvidence.content_hash)
  const workspaceJobs = await rpc('GET', `/api/notebooks/${bookId}/workspace`)
  const continuedJob = workspaceJobs.jobs.find(job => job.kind === 'artifact_generate' && job.result?.artifact_id === continued.artifact.id)
  assert.equal(continuedJob?.status, 'completed', 'the continued artifact appears through the existing job/result path')
  assert.equal(continuedJob.result.revision_id, continued.revision.id)

  // The return path: opening the evidence lands in the existing source reader
  // and closing it returns to the editor that opened it.
  await editor().getByRole('button', { name: '打开原文：论文甲', exact: true }).click()
  const reader = page.getByRole('dialog').filter({ hasText: alphaBody })
  await reader.waitFor()
  assert.ok((await reader.innerText()).includes('ALPHA-MARKER'))
  await page.getByRole('button', { name: '关闭窗口' }).click()
  await expandHistory()
  await editor().getByRole('button', { name: '第 1 版 模型生成', exact: true }).waitFor()
  assert.ok((await editor().innerText()).includes('UI 证据续作'))

  // Regenerate only the stale unit of the original artifact.
  await editor().getByRole('button', { name: '关闭', exact: true }).click()
  await page.getByRole('button', { name: `打开研究报告 ${title}`, exact: true }).click()
  await editor().locator('article.artifact-section.unit-stale').waitFor()
  await editor().locator('article.artifact-section.unit-stale').getByRole('button', { name: /按证据重做此节/ }).click()
  await editor().getByText(/已只重做/).waitFor({ timeout: 30_000 })

  const updated = await rpc('GET', `/api/artifacts/${artifactId}`)
  assert.equal(updated.revision.revision_number, 2)
  assert.equal(updated.revision.parent_revision_id, original.revision.id)
  const oldRevision = await rpc('GET', `/api/artifacts/${artifactId}/revisions/${original.revision.id}`)
  assert.equal(oldRevision.revision.revision_number, 1)
  assert.ok(oldRevision.sections.find(section => section.id === betaSection.id).body.includes(betaBody))
  const depsBefore = await rpc('GET', `/api/artifacts/${artifactId}/revisions/${original.revision.id}/dependencies`)
  const depsAfter = await rpc('GET', `/api/artifacts/${artifactId}/revisions/${updated.revision.id}/dependencies`)
  const unitOf = (projection, sectionId) => projection.units.find(unit => unit.section_id === sectionId)
  assert.equal(unitOf(depsBefore, alphaSection.id).content_hash, unitOf(depsAfter, alphaSection.id).content_hash,
    'the untouched unit keeps its exact content hash')
  assert.equal(unitOf(depsAfter, alphaSection.id).status, 'current')
  assert.equal(unitOf(depsAfter, betaSection.id).status, 'current', 'the regenerated unit is re-anchored to the current parse')
  assert.notEqual(unitOf(depsAfter, betaSection.id).content_hash, unitOf(depsBefore, betaSection.id).content_hash)
  assert.deepEqual(unitOf(depsAfter, alphaSection.id).dependencies, unitOf(depsBefore, alphaSection.id).dependencies)

  // The old revision still opens in the editor with its own projection, and its
  // evidence still resolves with snapshot semantics instead of the moved text.
  await expandHistory()
  await editor().getByRole('button', { name: '第 1 版 模型生成', exact: true }).click()
  await editor().getByText(/第 1 版.*历史版本（只读）/).waitFor()
  await editor().locator('article.artifact-section.unit-stale').waitFor()
  const viewing = await editor().innerText()
  assert.ok(viewing.includes(betaBody))
  assert.ok(!viewing.includes('BETA-MARKER-REVISED'))
  assert.ok(viewing.includes('依据 · 已变化'))
  await editor().getByRole('button', { name: '打开原文：论文乙', exact: true }).click()
  await editor().getByText(/当前原文不可逐字核对/).waitFor()
  assert.ok((await editor().innerText()).includes('只看报告保存的快照'))
  assert.ok(!(await editor().innerText()).includes('BETA-MARKER-REVISED'), 'the moved text never replaces the saved snapshot')

  assert.deepEqual(errors, [])
  await app.close()
  app = undefined
  console.log('PASS per-unit dependency state, continue-from-evidence identity, single-unit regeneration with history and return path')
} catch (error) {
  const page = app?.windows()[0]
  if (page) console.error((await page.locator('body').innerText()).slice(-5500))
  if (errors.length) console.error(errors.join('\n'))
  throw error
} finally {
  try { await app?.close() } finally {
    await provider.close()
    await rm(area, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 })
  }
}
