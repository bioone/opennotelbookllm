// R3-T19 reading-experience acceptance, walked through the real Electron shell
// over a temporary workspace and the loopback mock provider only.
//
// The report's stored section carries optional layered explanations in the
// existing `artifact_revisions.sections_json` (no schema change); a second
// report in the same notebook is an old revision without them. Assertions:
//   1. brief/core/deep rendered visible text differs while claims, evidence
//      ids, versions, qualifications and limitations stay byte-identical;
//   2. the reader shows the selected layer in a stable block with a Chinese
//      label and a one-line "本层增加" note, rows jump back to the original
//      sentence, technical hash/utf8_bytes details do not precede the body;
//   3. switching already-generated layers triggers 0 extra provider calls;
//   4. old revisions without layers show an honest empty state and never get
//      invented layer text;
//   5. workspace home puts continue-reading/review/recent results before the
//      collapsible template list.
import assert from 'node:assert/strict'
import { createRequire } from 'node:module'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { _electron as electron } from 'playwright'
import { binary, electronEnv, mockProvider, root, startCore } from './fixtures.mjs'

const require = createRequire(import.meta.url)
const bookName = 'R3-T19 分层阅读'
const layeredTitle = '负载与响应时间的分层报告'
const oldTitle = '旧版无分层报告'
const answer = [
  '## 结论',
  '高负载条件下测得响应时间 73 ms。[1]',
  '低负载条件下测得响应时间 42 ms。[2]',
  '只测了两台设备，不能外推。[1]',
].join('\n')
const sourceA = '高负载条件下测得响应时间 73 ms。只测了两台设备，不能外推。'
const sourceB = '低负载条件下测得响应时间 42 ms。只测了两台设备，不能外推。'
const BRIEF_TEXT = '高负载下测得 73 ms，低负载下为 42 ms。两次读数相差 31 ms，当前资料不足以证明差异全部来自负载。'
const CORE_TEXT = '先把两次读数并排，再判断能否直接比较。'
const CORE_LINK = '读数差异与负载条件同时出现，但缺少同一设备的对照，只能说明相关，不能证明因果。'
const DEEP_MECHANISM = '高负载通过排队或资源竞争推高响应时间。'
const DEEP_ASSUMPTION = '假设两轮测量更换了设备：原结论是否仍成立？还缺少同一设备的交叉对照。'
const DEEP_PROMPT = '合上报告，用自己的话写出：这个结论在什么条件下成立，换设备后需要补哪一组对照？'
const LAYERS = {
  brief: {
    text: BRIEF_TEXT,
    condition: '负载条件不同（高负载 vs 低负载）；只测了两台设备。',
    provenance: '资料 [1] 与 [2] 的原始读数。',
  },
  core: {
    text: CORE_TEXT,
    rows: [
      { label: '高负载', value: '73 ms', quote: '高负载条件下测得响应时间 73 ms' },
      { label: '低负载', value: '42 ms', quote: '低负载条件下测得响应时间 42 ms' },
      { label: '未记录', value: '设备型号与同一设备的轮次对照' },
    ],
    link: CORE_LINK,
  },
  deep: {
    text: '条件变化会改变可比较性：负载与设备差异都可能造成读数差。',
    mechanism: DEEP_MECHANISM,
    counterexample: '若同一台设备在两种负载下也得到 73 ms 与 42 ms，才能把差异归因于负载。',
    changedAssumption: DEEP_ASSUMPTION,
    prompt: DEEP_PROMPT,
  },
}
// The single generation call returns the report sections and, in the same
// reply, the optional layered explanation JSON block. The second report gets
// the plain reply so it stays an old-style revision without layers.
const layeredAnswer = `${answer}\n\n\`\`\`json\n${JSON.stringify({ sections: [{ heading: '结论', layers: LAYERS }] })}\n\`\`\``
const evidenceDir = path.join(root, 'agent-handoff/verification/gates-20261216/r3-t19-desktop/design-read')
await mkdir(evidenceDir, { recursive: true })
const area = await mkdtemp(path.join(tmpdir(), 'on-r3-t19-reading-'))
const dataDir = path.join(area, 'workspace')
let app
let provider

function stripHtml(html) {
  return html
    .replace(/<style[\s\S]*?<\/style>/g, ' ')
    .replace(/<[^>]+>/g, ' ')
    .replace(/深度：(brief|core|deep)/g, '深度：LEVEL')
    .replace(/\b(brief|core|deep)\b/g, 'LEVEL')
    .replace(/\s+/g, ' ')
    .trim()
}
const claimIds = html => [...html.matchAll(/data-claim-id="([^"]+)"/g)].map(match => match[1])
const evidenceIds = html => [...html.matchAll(/data-evidence-id="([^"]+)"/g)].map(match => match[1])

async function launch() {
  const args = [path.join(root, 'tests/electron-harness.cjs')]
  if (process.platform === 'linux' && !process.env.DISPLAY) args.unshift('--headless')
  if (process.getuid?.() === 0) args.unshift('--no-sandbox')
  const env = electronEnv({ ON_DATA_DIR: dataDir, ON_CORE_BIN: binary })
  delete env.ON_DEV_URL
  app = await electron.launch({ executablePath: require('electron'), args, env, timeout: 30_000 })
  const page = await app.firstWindow({ timeout: 30_000 })
  page.setDefaultTimeout(15_000)
  await page.waitForURL('notebook://app/index.html')
  return page
}

const checks = {}
try {
  let generated = 0
  provider = await mockProvider({ reply: () => { generated += 1; return generated === 1 ? layeredAnswer : answer } })
  const seed = await startCore(dataDir)
  let book, layered, old
  try {
    const call = seed.core.request.bind(seed.core)
    await call('POST', '/api/providers', {
      name: 'reading-layers-fixture', kind: 'openai', base_url: provider.base_url,
      chat_model: 'reading-layers-fixture', is_default: true,
    })
    book = await call('POST', '/api/notebooks', { name: bookName })
    const first = await call('POST', '/api/sources', { notebook_id: book.id, title: '高负载记录', kind: 'text', content: sourceA })
    const second = await call('POST', '/api/sources', { notebook_id: book.id, title: '低负载记录', kind: 'text', content: sourceB })
    layered = await call('POST', `/api/notebooks/${book.id}/artifacts`, {
      kind: 'report', title: layeredTitle, question: '不同负载条件下响应时间是否不同？',
      source_ids: [first.id, second.id], purpose: 'learning', depth: 'guided',
    })
    old = await call('POST', `/api/notebooks/${book.id}/artifacts`, {
      kind: 'report', title: oldTitle, question: '不同负载条件下响应时间是否不同？',
      source_ids: [first.id, second.id], purpose: 'learning', depth: 'guided',
    })
  } finally { await seed.core.stop() }

  const prompt = JSON.stringify(provider.calls[0].body.messages)
  assert.ok(prompt.includes('layers') && prompt.includes('changedAssumption') && prompt.includes('brief'),
    'the single generation prompt asks for the optional layered explanation')
  const callsAfterGeneration = provider.calls.length
  assert.equal(callsAfterGeneration, 2, 'two report generations used the loopback provider')

  // Real HTTP projection and exports with explicit level queries, before the
  // Electron shell opens; no provider call may happen on any read.
  const base = `/api/artifacts/${layered.artifact.id}/revisions/${layered.revision.id}`
  const views = {}
  const exportsHtml = {}
  const oldViews = {}
  const oldExports = {}
  const verify = await startCore(dataDir)
  try {
    const call = verify.core.request.bind(verify.core)
    for (const level of ['brief', 'core', 'deep']) {
      views[level] = await call('GET', `${base}/article?level=${level}`)
      exportsHtml[level] = await call('GET', `${base}/article-export?level=${level}`)
      oldViews[level] = await call('GET', `/api/artifacts/${old.artifact.id}/revisions/${old.revision.id}/article?level=${level}`)
      oldExports[level] = await call('GET', `/api/artifacts/${old.artifact.id}/revisions/${old.revision.id}/article-export?level=${level}`)
    }
  } finally { await verify.core.stop() }
  assert.equal(provider.calls.length, callsAfterGeneration, 'reading projections and exports call no provider')

  const claims = views.brief.article.claims
  assert.ok(claims.length >= 3, `expected claims, got ${claims.length}`)
  for (const level of ['brief', 'core', 'deep']) {
    assert.deepEqual(views[level].article.claims, claims, `${level} claims identical`)
    assert.deepEqual(views[level].article.evidence, views.brief.article.evidence, `${level} evidence identical`)
    assert.equal(views[level].validation.spec_digest, views.brief.validation.spec_digest, `${level} digest identical`)
    assert.ok(views[level].article.claims.some(claim => claim.qualification.includes('不能外推')), `${level} keeps the limitation`)
    const section = views[level].sections[0]
    assert.equal(section.layersSource, 'stored')
    assert.equal(section.selectedLayer.level, level, `${level} selected layer`)
    assert.ok(section.layers.brief && section.layers.core && section.layers.deep, 'all three stored layers exposed')
  }
  const coreLayer = views.core.sections[0].layers.core
  assert.equal(coreLayer.rows.length, 3)
  const highClaim = claims.find(claim => claim.statement.includes('高负载条件下'))
  assert.ok(highClaim, 'high-load claim exists')
  assert.equal(coreLayer.rows[0].claimId, highClaim.id, 'row quote resolves to the original claim id')
  assert.deepEqual(coreLayer.rows[2].claimId, undefined, 'unrecorded row has no invented claim link')
  assert.ok(views.brief.levels.brief.every(id => views.brief.levels.core.includes(id)), 'brief subset of core')
  assert.ok(views.brief.levels.core.every(id => views.brief.levels.deep.includes(id)), 'core subset of deep')
  checks.spec_layers_exposed = true

  const digests = {}
  for (const level of ['brief', 'core', 'deep']) {
    const html = exportsHtml[level].html
    assert.deepEqual(claimIds(html), claims.map(claim => claim.id), `${level} export claim order`)
    assert.deepEqual(evidenceIds(html), evidenceIds(exportsHtml.brief.html), `${level} export evidence order`)
    for (const claim of claims) {
      assert.ok(html.includes(claim.statement), `${level} export keeps statement ${claim.id}`)
      assert.ok(html.includes(claim.qualification), `${level} export keeps qualification ${claim.id}`)
    }
    assert.match(html, /data-layer-source="stored"/)
    assert.doesNotMatch(html, /<script/i)
    assert.doesNotMatch(html, /fetch\(|XMLHttpRequest|WebSocket|postMessage\(/i)
    assert.doesNotMatch(html, /<link|<iframe|<img|src=/i)
    assert.doesNotMatch(html, /https?:\/\//i)
    assert.match(html, /@media print/)
    digests[level] = stripHtml(html)
  }
  assert.notEqual(digests.brief, digests.core, 'brief and core visible exports differ')
  assert.notEqual(digests.core, digests.deep, 'core and deep visible exports differ')
  assert.notEqual(digests.brief, digests.deep, 'brief and deep visible exports differ')
  assert.ok(exportsHtml.brief.html.includes(BRIEF_TEXT))
  assert.ok(exportsHtml.core.html.includes(CORE_LINK))
  assert.ok(exportsHtml.deep.html.includes(DEEP_MECHANISM) && exportsHtml.deep.html.includes(DEEP_PROMPT))
  assert.match(exportsHtml.deep.html, /data-demonstration="true"/, 'deep demonstration is separate and skippable')
  checks.exports_differ_facts_identical = true

  // Old revision: honest missing state, no invented layer text, visible texts
  // do not gain fake layers (only the level label differs).
  assert.equal(oldViews.brief.sections[0].layersSource, 'missing')
  assert.equal(oldViews.brief.sections[0].layers, null)
  assert.equal(oldViews.brief.sections[0].selectedLayer, null)
  assert.equal(oldViews.brief.layerProjection.storedSections, 0)
  const oldDigests = new Set(['brief', 'core', 'deep'].map(level => stripHtml(oldExports[level].html)))
  assert.equal(oldDigests.size, 1, 'old revision exports do not invent per-level text')
  for (const level of ['brief', 'core', 'deep']) {
    assert.ok(oldExports[level].html.includes('data-layer="missing"'), `${level} old export says layers are missing`)
    for (const invented of [BRIEF_TEXT, CORE_TEXT, CORE_LINK, DEEP_MECHANISM, DEEP_ASSUMPTION, DEEP_PROMPT]) {
      assert.ok(!oldExports[level].html.includes(invented), `${level} old export has no invented layer text`)
    }
  }
  assert.deepEqual(claimIds(oldExports.brief.html), claimIds(oldExports.deep.html), 'old facts stay identical')
  checks.old_revision_honest_export = true

  const page = await launch()
  await page.getByTitle(bookName, { exact: true }).click()
  await page.getByRole('heading', { name: bookName, exact: true }).waitFor()

  // (5) Workspace home ordering: continue/review/recent work before the
  // collapsible template list; existing selectors stay.
  const home = page.getByTestId('workspace-home')
  await home.waitFor()
  const homeText = await home.innerText()
  assert.ok(homeText.includes('继续上次阅读') && homeText.includes('核对待确认结论') && homeText.includes('近期成果'),
    `workspace home sections present: ${homeText}`)
  const disclosure = page.getByTestId('template-disclosure')
  assert.equal(await disclosure.evaluate(element => element instanceof HTMLDetailsElement && element.open), false,
    'the full built-in template list is collapsed by default')
  const order = await page.evaluate(() => {
    const homeNode = document.querySelector('[data-testid="workspace-home"]')
    const libraryNode = document.querySelector('.artifact-library')
    const disclosureNode = document.querySelector('[data-testid="template-disclosure"]')
    const before = (a, b) => Boolean(a && b && (a.compareDocumentPosition(b) & Node.DOCUMENT_POSITION_FOLLOWING))
    return { homeBeforeLibrary: before(homeNode, libraryNode), libraryBeforeTemplates: before(libraryNode, disclosureNode) }
  })
  assert.ok(order.homeBeforeLibrary && order.libraryBeforeTemplates, `workspace order: ${JSON.stringify(order)}`)
  checks.workspace_home_order = true

  // Reader UI: layered report.
  await page.getByRole('button', { name: `打开研究报告 ${layeredTitle}`, exact: true }).click()
  const editor = page.getByRole('dialog', { name: '结构化作品', exact: true })
  await editor.getByRole('button', { name: '学习阅读', exact: true }).click()
  const reader = editor.getByRole('region', { name: '分层阅读', exact: true })
  await reader.locator('[data-claim-id]').first().waitFor()
  const sectionLayer = reader.getByTestId('section-layer').first()
  await sectionLayer.waitFor()
  assert.equal(await sectionLayer.getAttribute('data-layer'), 'core', 'core is the initial layer')
  let layerText = await sectionLayer.innerText()
  assert.ok(layerText.includes('精读') && layerText.includes('本层增加') && layerText.includes(CORE_TEXT) && layerText.includes(CORE_LINK),
    `core layer block: ${layerText}`)
  assert.equal(await sectionLayer.locator('[data-layer-row]').count(), 3, 'core shows three evidence rows')
  const rowLink = sectionLayer.locator('[data-layer-row] a.reader-layer-back').first()
  assert.ok(rowLink, 'an evidence row links back to the original sentence')
  const rowHref = await rowLink.getAttribute('href')
  assert.match(rowHref, /^#claim-/)
  const targetId = rowHref.slice(1)
  assert.equal(await reader.locator(`[id="${targetId}"]`).count(), 1, 'row link target exists')
  assert.ok((await reader.locator(`[id="${targetId}"]`).innerText()).includes('高负载条件下'), 'row jumps to the original sentence')

  // F16: technical details (digest / utf8_bytes / static note) come after the
  // body and are closed by default.
  const tech = reader.getByTestId('reader-tech-details')
  const techState = await reader.evaluate(element => {
    const techNode = element.querySelector('[data-testid="reader-tech-details"]')
    const firstClaim = element.querySelector('[data-claim-id]')
    return {
      open: techNode instanceof HTMLDetailsElement ? techNode.open : null,
      afterBody: Boolean(techNode && firstClaim && (firstClaim.compareDocumentPosition(techNode) & Node.DOCUMENT_POSITION_FOLLOWING)),
    }
  })
  assert.deepEqual(techState, { open: false, afterBody: true })
  const closedText = await reader.innerText()
  assert.ok(!closedText.includes(views.core.validation.spec_digest), 'spec hash is not visible before the body')
  assert.ok(!closedText.includes('utf8_bytes'), 'byte estimate is not visible before the body')
  assert.equal(await tech.count(), 1)

  // Typography: 16-18px body, 1.7-1.9 line height, ~32-42 full-width chars.
  const typography = await reader.evaluate(element => {
    const statement = element.querySelector('.reader-claim-statement')
    const layerTextNode = element.querySelector('.reader-layer-text')
    const read = node => {
      if (!node) return null
      const style = getComputedStyle(node)
      const size = parseFloat(style.fontSize)
      return {
        size,
        lineRatio: parseFloat(style.lineHeight) / size,
        charsPerLine: Math.round(node.getBoundingClientRect().width / size),
      }
    }
    return { statement: read(statement), layerText: read(layerTextNode) }
  })
  assert.ok(typography.statement.size >= 16 && typography.statement.size <= 18, `body font size: ${JSON.stringify(typography)}`)
  assert.ok(typography.statement.lineRatio >= 1.7 && typography.statement.lineRatio <= 1.9, `line height: ${JSON.stringify(typography)}`)
  assert.ok(typography.statement.charsPerLine >= 28 && typography.statement.charsPerLine <= 42, `line length: ${JSON.stringify(typography)}`)
  checks.typography = typography

  const claimCount = await reader.locator('article[data-claim-id]').count()
  const statementBefore = await reader.locator('article[data-claim-id]').first().innerText()
  assert.ok(statementBefore.includes('不能外推'), 'limit stays visible with the claim')

  // Switch already-generated layers: 0 extra provider calls.
  const callsBeforeSwitch = provider.calls.length
  await reader.getByRole('button', { name: '速读', exact: true }).click()
  await reader.locator('[data-testid="section-layer"][data-layer="brief"]').waitFor()
  layerText = await reader.getByTestId('section-layer').first().innerText()
  assert.ok(layerText.includes('速读') && layerText.includes('本层增加') && layerText.includes(BRIEF_TEXT)
    && layerText.includes('适用条件') && layerText.includes('出处'), `brief layer block: ${layerText}`)
  assert.equal(await reader.locator('article[data-claim-id]').count(), claimCount, 'claims stay at brief')
  assert.ok((await reader.locator('article[data-claim-id]').first().innerText()).includes('不能外推'), 'limit stays at brief')

  await reader.getByRole('button', { name: '深读', exact: true }).click()
  await reader.locator('[data-testid="section-layer"][data-layer="deep"]').waitFor()
  layerText = await reader.getByTestId('section-layer').first().innerText()
  assert.ok(layerText.includes('深读') && layerText.includes('本层增加') && layerText.includes(DEEP_MECHANISM), `deep layer visible: ${layerText}`)
  const demo = reader.getByTestId('section-layer').first().locator('details[data-demonstration="true"]')
  assert.equal(await demo.count(), 1, 'deep demonstration is separate')
  assert.equal(await demo.evaluate(element => element.open), false, 'deep demonstration is skippable')
  assert.ok(!(await demo.innerText()).includes(DEEP_PROMPT), 'collapsed demonstration hides its content')
  await demo.locator('summary').click()
  assert.ok((await demo.innerText()).includes(DEEP_ASSUMPTION) && (await demo.innerText()).includes(DEEP_PROMPT))
  assert.equal(await reader.locator('article[data-claim-id]').count(), claimCount, 'claims stay at deep')
  assert.ok((await reader.locator('article[data-claim-id]').first().innerText()).includes('不能外推'), 'limit stays at deep')
  assert.equal(provider.calls.length, callsBeforeSwitch, 'switching levels makes zero provider calls')
  checks.zero_provider_calls_on_switch = true

  // Screenshots: normal width light, dark, narrow window and zoom.
  await reader.evaluate(element => element.scrollIntoView({ block: 'start', behavior: 'instant' }))
  await page.screenshot({ path: path.join(evidenceDir, 'reader-light.png') })
  await page.emulateMedia({ colorScheme: 'dark' })
  await page.locator('html[data-theme="dark"]').waitFor()
  await reader.evaluate(element => element.scrollIntoView({ block: 'start', behavior: 'instant' }))
  await page.screenshot({ path: path.join(evidenceDir, 'reader-dark.png') })
  await page.emulateMedia({ colorScheme: 'light' })
  await page.locator('html[data-theme="light"]').waitFor()
  await page.setViewportSize({ width: 900, height: 680 })
  await page.waitForTimeout(150)
  const narrowOverflow = await reader.evaluate(element => [element, ...element.querySelectorAll('*')]
    .filter(node => node instanceof HTMLElement && node.clientWidth > 0 && node.scrollWidth > node.clientWidth + 3).length)
  assert.equal(narrowOverflow, 0, 'narrow window does not clip the reader')
  await reader.evaluate(element => element.scrollIntoView({ block: 'start', behavior: 'instant' }))
  await page.screenshot({ path: path.join(evidenceDir, 'reader-narrow.png') })
  await page.setViewportSize({ width: 1280, height: 900 })
  await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].webContents.setZoomFactor(2))
  await page.waitForTimeout(200)
  const zoomOverflow = await reader.evaluate(element => [element, ...element.querySelectorAll('*')]
    .filter(node => node instanceof HTMLElement && node.clientWidth > 0 && node.scrollWidth > node.clientWidth + 3).length)
  assert.equal(zoomOverflow, 0, '200% zoom does not clip the reader')
  await page.screenshot({ path: path.join(evidenceDir, 'reader-zoom200.png') })
  await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].webContents.setZoomFactor(1))
  await page.waitForTimeout(200)
  checks.overflow = { narrow: narrowOverflow, zoom200: zoomOverflow }

  // Old revision reader: honest empty state, no invented layer text, same claims.
  await reader.getByRole('button', { name: '返回作品', exact: true }).click()
  await editor.getByRole('button', { name: '关闭', exact: true }).click()
  await editor.waitFor({ state: 'hidden' })
  await page.getByRole('button', { name: `打开研究报告 ${oldTitle}`, exact: true }).click()
  const oldEditor = page.getByRole('dialog', { name: '结构化作品', exact: true })
  await oldEditor.getByRole('button', { name: '学习阅读', exact: true }).click()
  const oldReader = oldEditor.getByRole('region', { name: '分层阅读', exact: true })
  await oldReader.locator('[data-claim-id]').first().waitFor()
  const oldEmpty = oldReader.getByTestId('layer-empty')
  await oldEmpty.waitFor()
  assert.ok((await oldEmpty.innerText()).includes('没有生成分层讲解'), 'old revision admits no stored layers')
  const oldText = await oldReader.innerText()
  for (const invented of [BRIEF_TEXT, CORE_TEXT, CORE_LINK, DEEP_MECHANISM, DEEP_ASSUMPTION, DEEP_PROMPT]) {
    assert.ok(!oldText.includes(invented), `old reader has no invented layer text: ${invented}`)
  }
  assert.equal(await oldReader.locator('[data-testid="section-layer"]').count(), 0, 'old revision renders no fake layer block')
  assert.ok((await oldReader.locator('article[data-claim-id]').first().innerText()).includes('不能外推'), 'old limits stay visible')
  await oldReader.getByRole('button', { name: '深读', exact: true }).click()
  await oldReader.locator('[data-claim-id]').first().waitFor()
  assert.ok(!(await oldReader.innerText()).includes(DEEP_MECHANISM), 'switching old revision never invents layers')
  await oldReader.evaluate(element => element.scrollIntoView({ block: 'start', behavior: 'instant' }))
  await page.screenshot({ path: path.join(evidenceDir, 'reader-old-revision.png') })
  assert.equal(provider.calls.length, callsBeforeSwitch, 'all reader actions made zero provider calls')
  checks.old_revision_reader = true
  checks.reader_layer_ui = true

  const result = {
    status: 'passed', providerCalls: provider.calls.length, checks,
    specDigest: views.core.validation.spec_digest,
    exportTextDigests: Object.fromEntries(Object.entries(digests).map(([level, text]) => [level, text.length])),
    screenshots: ['reader-light.png', 'reader-dark.png', 'reader-narrow.png', 'reader-zoom200.png', 'reader-old-revision.png'],
  }
  await writeFile(path.join(evidenceDir, 'reading-layers-result.json'), JSON.stringify(result, null, 2) + '\n')
  console.log(JSON.stringify(result, null, 2))
} catch (error) {
  await writeFile(path.join(evidenceDir, 'reading-layers-result.json'),
    JSON.stringify({ status: 'failed', error: error.message, stack: error.stack }, null, 2) + '\n').catch(() => {})
  throw error
} finally {
  try { await app?.close() } finally {
    try { await provider?.close() } finally {
      await rm(area, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 }).catch(() => {})
    }
  }
}
