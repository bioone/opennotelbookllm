// R4-T13. One report revision, three reading depths, the same required facts.
//
// The test runs on the real HTTP path. The model reply is fixed, the provider
// is the receiver that counts what actually left the core, and every rendered
// view below is produced by the article spec/export code rather than by the
// test reconstructing it. The five acceptance conditions from the card:
//   (a) required facts (claim ids/statements/qualifications) are identical in
//       the brief, core and deep renderings; only explanation/演示 blocks differ;
//   (b) offline readable with zero automatic egress (no provider call, no
//       script/fetch/external reference in the exported page);
//   (c) a legal chart carries its source table and provenance; an illegal or
//       foreign chart is refused or degraded;
//   (d) unknown components and missing caveats are refused or statically
//       degraded, and nothing executable ever reaches the page;
//   (e) claim anchors still resolve to the original passage after a restart.
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { mkdir, writeFile } from 'node:fs/promises'
import path from 'node:path'
import test from 'node:test'
import { mockProvider, startCore, waitForJob } from './fixtures.mjs'

const ANSWER = [
  '## 结论',
  '高频采样把响应时间降到 42 ms [1]，但该结果只来自一台设备，不能外推。',
  '',
  '## 对照',
  '干燥站点在多设备日均值下保持稳定 [2]，两篇资料的差异来自站点与口径，不是谁的数据错。',
  '',
  '## 局限',
  '样本条件限制了结论的适用范围 [1]。',
  '',
].join('\n')

const SOURCE_A = '雨季站点只有一台设备，测得响应时间为 42 ms。该结果只来自一台设备，不能外推。'
const SOURCE_B = '干燥站点使用多台设备，日均值显示低频采样足够。结论仅适用于干燥季节。'

const CELLS = [
  { sheet: 'S', coordinate: 'A1', raw: '名称', unit: null, missing: false },
  { sheet: 'S', coordinate: 'B1', raw: '数值', unit: null, missing: false },
  { sheet: 'S', coordinate: 'A2', raw: '雨季', unit: null, missing: false },
  { sheet: 'S', coordinate: 'B2', raw: '42', unit: 'ms', missing: false },
  { sheet: 'S', coordinate: 'A3', raw: '干燥', unit: null, missing: false },
  { sheet: 'S', coordinate: 'B3', raw: '7', unit: 'ms', missing: false },
]

async function setup(t) {
  const app = await startCore()
  t.after(app.cleanup)
  const provider = await mockProvider({ reply: () => ANSWER })
  t.after(provider.close)
  const request = app.core.request.bind(app.core)
  await request('POST', '/api/providers', {
    name: 'R4-T13 fixture', kind: 'openai', base_url: provider.base_url,
    chat_model: 'r4-13-fixture', is_default: true,
  })
  const book = await request('POST', '/api/notebooks', { name: '阅读本' })
  const sourceA = await request('POST', '/api/sources', { notebook_id: book.id, title: '雨季观测', kind: 'text', content: SOURCE_A })
  const sourceB = await request('POST', '/api/sources', { notebook_id: book.id, title: '干燥站点', kind: 'text', content: SOURCE_B })
  const created = await request('POST', `/api/notebooks/${book.id}/artifacts`, {
    kind: 'report', title: '两种采样策略', question: '干燥条件下哪种采样更可靠？',
    source_ids: [sourceA.id, sourceB.id], purpose: 'learning', depth: 'guided',
  })
  return { app, provider, request, book, created }
}

/** A v2 chart artifact built through the real import/table/analysis path. */
async function chartArtifact(app, request, book) {
  const stage = path.join(app.dataDir, 'import-staging')
  const asset = `${randomUUID()}.xlsx`
  await mkdir(stage, { recursive: true })
  await writeFile(path.join(stage, asset), 'staged grid bytes')
  const [job] = await request('POST', '/api/source-imports', {
    notebook_ids: [book.id], items: [{ kind: 'file', name: 'grid.xlsx', asset }], embed: false,
  })
  const accepted = await request('POST', `/api/source-imports/${job.id}/file`, {
    pages: [{ page: null, text: '名称 数值' }], cells: CELLS,
  })
  const done = await waitForJob(request, accepted)
  assert.equal(done.status, 'completed', done.error)
  const table = await request('POST', `/api/notebooks/${book.id}/data-tables`, {
    title: '采样表', ranges: [{ source_id: done.source_id, sheet: 'S', range: 'A1:B3' }],
  })
  const analysis = await request('POST', `/api/notebooks/${book.id}/data-table-analyses`, {
    table_id: table.table.id,
    steps: [{ op: 'group_by', column: '名称' }, { op: 'aggregate', column: '数值', function: 'mean' }, { op: 'chart', kind: 'bar' }],
  })
  const artifact = await request('POST', `/api/notebooks/${book.id}/interactive-artifacts`, {
    title: '采样对比', analysis_id: analysis.id,
  })
  assert.equal(artifact.data.series_v2.version, 2)
  return artifact
}

const articlePath = (id, revisionId, query = '') =>
  `/api/artifacts/${id}/revisions/${revisionId}/article${query}`
const exportPath = (id, revisionId, query = '') =>
  `/api/artifacts/${id}/revisions/${revisionId}/article-export${query}`

function claimIdsIn(html) {
  return [...html.matchAll(/data-claim-id="([^"]+)"/g)].map(match => match[1])
}
function evidenceIdsIn(html) {
  return [...html.matchAll(/data-evidence-id="([^"]+)"/g)].map(match => match[1])
}
function stripTags(html) {
  return html.replace(/<[^>]+>/g, '').replace(/\s+/g, ' ').trim()
}

test('R4-T13: one revision carries the same required facts through brief/core/deep', { timeout: 90_000 }, async t => {
  const { app, request, book, created } = await setup(t)
  const id = created.artifact.id
  const revisionId = created.revision.id

  const view = await request('GET', articlePath(id, revisionId))
  assert.equal(view.schemaVersion, 'ArticleSpec/v1')
  const article = view.article
  assert.equal(article.schemaVersion, 'ArticleSpec/v1')
  assert.equal(article.articleId, id)
  assert.deepEqual(article.revision, { id: revisionId, number: created.revision.revision_number })
  assert.equal(article.title, created.revision.title)
  assert.ok(article.claims.length >= 3, `expected claim-bearing sentences, got ${article.claims.length}`)
  assert.ok(article.blocks.length >= 1)

  // Every block binds to real claims, every level is registered, and the
  // evidence aliases a claim points at exist in this revision's evidence set.
  const claimById = new Map(article.claims.map(claim => [claim.id, claim]))
  const evidenceIds = new Set(article.evidence.map(item => item.id))
  for (const claim of article.claims) {
    assert.match(claim.id, /^[A-Za-z0-9][A-Za-z0-9_.:-]{0,79}$/)
    assert.ok(claim.statement.trim().length > 0)
    assert.ok(claim.qualification.trim().length > 0, `claim ${claim.id} must carry a qualification`)
    assert.ok(['reported', 'author', 'inference', 'reader', 'demonstration'].includes(claim.type))
    for (const evidenceId of claim.evidenceIds) assert.ok(evidenceIds.has(evidenceId), `${claim.id} -> ${evidenceId}`)
  }
  for (const block of article.blocks) {
    assert.ok(['prose', 'foldDemo', 'selfCheck'].includes(block.kind), `unknown kind leaked into the contract spec: ${block.kind}`)
    assert.ok(block.claimIds.length >= 1)
    for (const claimId of block.claimIds) assert.ok(claimById.has(claimId), `${block.id} -> ${claimId}`)
    assert.ok(block.fallback.trim().length > 0)
    assert.ok(block.levels.every(level => ['brief', 'core', 'deep'].includes(level)))
  }
  // The limitation from the source is visible as a caveat, not averaged away.
  assert.ok(article.claims.some(claim => claim.qualification.includes('不能外推')), 'the source limitation reaches the qualification')

  // The card's documented head route resolves the same revision by query.
  const head = await request('GET', `/api/artifacts/${id}/article?revision_id=${revisionId}`)
  assert.equal(head.article.revision.id, revisionId)
  assert.equal(head.validation.spec_digest, view.validation.spec_digest)

  // The three spec responses must agree fact for fact.
  const byLevel = {}
  for (const level of ['brief', 'core', 'deep']) byLevel[level] = await request('GET', articlePath(id, revisionId, `?level=${level}`))
  assert.deepEqual(byLevel.brief.article.claims, byLevel.core.article.claims)
  assert.deepEqual(byLevel.core.article.claims, byLevel.deep.article.claims)
  assert.deepEqual(byLevel.brief.article.evidence, byLevel.core.article.evidence)
  assert.deepEqual(byLevel.core.article.evidence, byLevel.deep.article.evidence)
  for (const level of ['brief', 'core', 'deep']) assert.equal(byLevel[level].selected.level, level)

  // A legal chart rides along with its source table and provenance.
  const chart = await chartArtifact(app, request, book)
  assert.ok(chart && chart.id, 'chart fixture built')
  const chartPath = `${articlePath(id, revisionId)}?chart_artifact_id=${chart.id}`
  const withChart = await request('GET', chartPath)
  const component = withChart.components.find(item => item.kind === 'chart')
  assert.ok(component, 'the chart component is present')
  assert.equal(component.status, 'rendered')
  assert.deepEqual(component.props.table.columns, chart.data.columns)
  assert.deepEqual(component.props.table.rows, chart.data.rows)
  assert.equal(component.props.provenance.artifactId, chart.id)
  assert.equal(component.props.provenance.analysisId, chart.analysis_id)
  assert.equal(component.props.provenance.inputDigest, chart.input_digest)
  assert.ok(component.claimIds.length >= 1)
  for (const claimId of component.claimIds) assert.ok(claimById.has(claimId), `chart -> ${claimId}`)

  // Levels are real: brief is a subset of core, the chart is not in brief.
  const levels = withChart.levels
  assert.ok(levels.brief.every(blockId => levels.core.includes(blockId)))
  assert.ok(levels.core.every(blockId => levels.deep.includes(blockId)))
  assert.ok(levels.core.includes(component.id))
  assert.ok(!levels.brief.includes(component.id))

  await assert.rejects(
    request('GET', `${articlePath(id, revisionId)}?chart_artifact_id=00000000-0000-4000-8000-0000000000ff`),
    error => error.status === 404,
  )
})

test('R4-T13: the three rendered exports keep identical facts, stay scriptless and call nobody', { timeout: 90_000 }, async t => {
  const { app, provider, request, book, created } = await setup(t)
  const id = created.artifact.id
  const revisionId = created.revision.id
  const chart = await chartArtifact(app, request, book)
  const query = `?chart_artifact_id=${chart.id}`

  const callsBefore = provider.calls.length
  const view = await request('GET', `${articlePath(id, revisionId)}${query}`)
  const rendered = {}
  for (const level of ['brief', 'core', 'deep']) rendered[level] = await request('GET', `${exportPath(id, revisionId)}${query}&level=${level}`)

  const expectedClaims = view.article.claims
  const expectedEvidence = view.article.evidence
  const evidenceOrder = evidenceIdsIn(rendered.brief.html)
  for (const level of ['core', 'deep']) assert.deepEqual(evidenceIdsIn(rendered[level].html), evidenceOrder, `${level} evidence order`)
  for (const level of ['brief', 'core', 'deep']) {
    const output = rendered[level]
    assert.equal(output.revision_id, revisionId)
    assert.equal(output.media_type, 'text/html;charset=utf-8')
    assert.match(output.filename, /\.html$/)
    assert.equal(output.spec_digest, view.validation.spec_digest)

    // Same required facts, in the same order, with the same evidence anchors.
    assert.deepEqual(claimIdsIn(output.html), expectedClaims.map(claim => claim.id), `${level} claim order`)
    assert.equal(evidenceIdsIn(output.html).length, expectedEvidence.length, `${level} evidence count`)
    const text = stripTags(output.html)
    for (const claim of expectedClaims) {
      assert.ok(text.includes(claim.statement), `${level} keeps statement ${claim.id}`)
      assert.ok(text.includes(claim.qualification), `${level} keeps qualification ${claim.id}`)
    }

    // Offline, static, scriptless: no executable text, no bridge, no resource.
    assert.match(output.html, /<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'">/)
    assert.doesNotMatch(output.html, /<script/i)
    assert.doesNotMatch(output.html, /fetch\(|XMLHttpRequest|WebSocket|postMessage\(/i)
    assert.doesNotMatch(output.html, /require\(|window\.electron|process\./i)
    assert.doesNotMatch(output.html, /<link|<iframe|<img|src=/i)
    assert.doesNotMatch(output.html, /https?:\/\//i)
    assert.match(output.html, /@media print/)
  }

  // The chart's source table and provenance survive into core/deep, and brief
  // keeps the facts without turning the chart into a mystery number.
  for (const level of ['core', 'deep']) {
    assert.match(rendered[level].html, /data-component-kind="chart"/)
    assert.ok(rendered[level].html.includes(chart.data.columns[0]))
    assert.ok(rendered[level].html.includes('雨季'))
    assert.ok(rendered[level].html.includes('输入摘要'))
  }
  assert.doesNotMatch(rendered.brief.html, /data-component-kind="chart"/)

  // Nothing in the article path talked to the provider.
  assert.equal(provider.calls.length, callsBefore)

  // A fixed revision prints the same bytes every time.
  const again = await request('GET', `${exportPath(id, revisionId)}${query}&level=deep`)
  assert.equal(again.html, rendered.deep.html)
  assert.equal(again.spec_digest, rendered.deep.spec_digest)
})

test('R4-T13: unknown components, orphan claims and missing caveats are refused or degraded', { timeout: 60_000 }, async t => {
  const { request, created } = await setup(t)
  const id = created.artifact.id
  const revisionId = created.revision.id
  const view = await request('GET', articlePath(id, revisionId))
  const firstClaim = view.article.claims[0].id

  const preview = await request('POST', `${articlePath(id, revisionId)}/preview`, {
    level: 'core',
    claims: [{
      id: 'draft-1', type: 'reported', evidenceIds: [],
      statement: '没有限定的断言', qualification: '',
    }],
    components: [
      { id: 'x-script', kind: 'script', claimIds: [firstClaim], fallback: '<script>alert(1)</script> 任意脚本内容' },
      { id: 'x-orphan', kind: 'prose', claimIds: ['does-not-exist'], fallback: '孤立主张的文本', props: { body: '孤立主张的文本' } },
      { id: 'x-predictor', kind: 'foldDemo', claimIds: [firstClaim], fallback: '任意预测器', props: { devices: 10, folds: 5, recordsPerDevice: 5, predictor: 'runArbitrary()' } },
      { id: 'x-caveat', kind: 'prose', claimIds: ['draft-1'], fallback: '缺少限定的段落', props: { body: '缺少限定的段落' } },
      { id: 'x-chart-broken', kind: 'chart', claimIds: [firstClaim], fallback: '图表缺少原表', props: { series: { version: 2 } } },
      { id: 'x-term', kind: 'term', claimIds: [firstClaim], fallback: '术语回退', props: { title: '采样频率', text: '单位时间内的采集次数。' } },
      { id: 'x-legal-demo', kind: 'foldDemo', claimIds: [firstClaim], fallback: '演示回退', levels: ['core', 'deep'], props: { devices: 10, folds: 5, recordsPerDevice: 5, predictor: 'memorizeElseNegative/v1' } },
    ],
  })

  const disposition = Object.fromEntries(preview.dispositions.map(item => [item.blockId ?? item.claimId, item]))
  assert.equal(preview.ok, false)
  assert.equal(disposition['x-script'].action, 'degraded')
  assert.equal(disposition['x-script'].outputKind, 'prose')
  assert.equal(disposition['x-orphan'].action, 'refused')
  assert.equal(disposition['x-predictor'].action, 'refused')
  assert.equal(disposition['x-chart-broken'].action, 'degraded')
  assert.equal(disposition['x-term'].action, 'rendered')
  assert.equal(disposition['x-legal-demo'].action, 'rendered')
  assert.equal(disposition['draft-1'].action, 'degraded')
  assert.match(disposition['draft-1'].reason, /限定/)

  assert.doesNotMatch(preview.html, /<script/i)
  assert.doesNotMatch(preview.html, /fetch\(|postMessage\(|window\.electron|process\./i)
  assert.doesNotMatch(preview.html, /<iframe|src=/i)
  assert.match(preview.html, /&lt;script&gt;/)
  assert.match(preview.html, /data-degraded="true"/)
  assert.match(preview.html, /data-refused="true"/)
  assert.match(preview.html, /data-missing-caveat="true"/)
  assert.match(preview.html, /data-component-kind="term"/)
  assert.match(preview.html, /回到引用主张/)
})

test('R4-T13: claim anchors still resolve to the original passage after a restart', { timeout: 90_000 }, async t => {
  const { app, request, created } = await setup(t)
  const id = created.artifact.id
  const revisionId = created.revision.id
  const before = await request('GET', articlePath(id, revisionId))
  assert.ok(before.anchors.length >= 1)
  const anchor = before.anchors.find(item => item.claimId && item.evidenceId)
  assert.ok(anchor, 'at least one claim anchor points at evidence')
  const exported = await request('GET', exportPath(id, revisionId))
  assert.ok(exported.html.includes(`id="claim-${anchor.claimId}"`))
  assert.ok(exported.html.includes(`id="evidence-${anchor.evidenceId}"`))
  assert.ok(exported.html.includes(`href="#evidence-${anchor.evidenceId}"`))

  await app.core.stop()
  const reopened = await startCore(app.dataDir)
  try {
    const read = reopened.core.request.bind(reopened.core)
    const after = await read('GET', articlePath(id, revisionId))
    assert.equal(after.validation.spec_digest, before.validation.spec_digest)
    assert.deepEqual(after.article.claims, before.article.claims)
    assert.deepEqual(after.anchors, before.anchors)
    const resolved = await read('GET', `/api/artifacts/${id}/revisions/${anchor.revisionNumber}/evidence/${anchor.evidenceId}/resolve`)
    assert.ok(['current_text_match', 'snapshot_only'].includes(resolved.status))
    assert.ok(resolved.content.includes('42 ms'))
    assert.equal(resolved.evidence_id, anchor.evidenceId)
  } finally {
    await reopened.cleanup()
  }
})

test('R4-T13: a long revision hits the contract caps with visible degradation and still renders', { timeout: 120_000 }, async t => {
  const sections = Array.from({ length: 70 }, (_, index) => [
    `## 小节 ${index + 1}`,
    `第 ${index + 1} 条观测的原始数字是 ${index + 1} ms [1]。该结果只适用于本小节条件，不能外推。`,
    `第二句补充说明采样配置与设备限制 [2]。`,
    `第三句继续说明观测与口径 [1]。`,
    '',
  ].join('\n')).join('\n')
  const app = await startCore()
  t.after(app.cleanup)
  const provider = await mockProvider({ reply: () => sections })
  t.after(provider.close)
  const request = app.core.request.bind(app.core)
  await request('POST', '/api/providers', { name: 'R4-T13 long', kind: 'openai', base_url: provider.base_url, chat_model: 'r4-13-long', is_default: true })
  const book = await request('POST', '/api/notebooks', { name: '长文' })
  const sourceA = await request('POST', '/api/sources', { notebook_id: book.id, title: '观测甲', kind: 'text', content: SOURCE_A })
  const sourceB = await request('POST', '/api/sources', { notebook_id: book.id, title: '观测乙', kind: 'text', content: SOURCE_B })
  const created = await request('POST', `/api/notebooks/${book.id}/artifacts`, {
    kind: 'report', title: '长文容量', source_ids: [sourceA.id, sourceB.id], purpose: 'learning', depth: 'quick',
  })
  const started = performance.now()
  const view = await request('GET', articlePath(created.artifact.id, created.revision.id))
  const folded = performance.now()
  const exported = await request('GET', `${exportPath(created.artifact.id, created.revision.id)}?level=deep`)
  const printed = performance.now()
  assert.ok(view.article.claims.length <= 180, `claims capped: ${view.article.claims.length}`)
  assert.ok(view.article.blocks.length <= 120, `blocks capped: ${view.article.blocks.length}`)
  assert.ok(view.validation.degradations.some(item => item.kind === 'claim_limit'), 'the cap is named, not silent')
  assert.deepEqual(claimIdsIn(exported.html).length, view.article.claims.length, 'every kept claim still renders')
  assert.match(exported.html, /@media print/)
  assert.doesNotMatch(exported.html, /<script|https?:\/\//i)
  console.log(`[R4-T13] long-revision claims=${view.article.claims.length} blocks=${view.article.blocks.length} spec_ms=${Math.round(folded - started)} export_ms=${Math.round(printed - folded)}`)
})
