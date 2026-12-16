// Real-Electron acceptance for the style-rule review panel (R3-T19 design line).
// Uses a temporary profile, synthetic workspace data and a loopback-only mock
// provider. No real model is called.
//
// Covers: checkbox/label geometry and click target, single-use authorization
// reset across genre/section/round, stale async response protection,
// loading/failure/empty states with retry, first-use guidance, human-readable
// pair comparison wording without model calls before consent, resume of an
// undecided review without dispatch, focus return to the trigger, narrow/dark/
// zoom layout and optional evidence screenshots + Impeccable detector output.
import assert from 'node:assert/strict'
import { createRequire } from 'node:module'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import net from 'node:net'
import { spawnSync } from 'node:child_process'
import { _electron as electron } from 'playwright'
import { binary, electronEnv, mockProvider, root, startCore } from './fixtures.mjs'

const require = createRequire(import.meta.url)
const DRAFT = '## 判断\n本实验测得延迟 42 ms。[1] 只测了一台设备，不能外推。\n\n## 局限\n只测了一台设备，不能外推。[1]\n'
const CONTROL_BODY = '本实验测得延迟 42 ms。[1] 只测了一台设备，不能外推。'
const ADJUSTED_BODY = '先给判断：这批记录只能代表本次条件。实验测得延迟 42 ms。[1] 只测了一台设备，不能外推。'
const RULE_ACTION = 'lead_with_conclusion'
const RULE_VALUE = '先给可支持的结论，再交代条件'

const evidenceDir = process.env.STYLE_PANEL_EVIDENCE_DIR || ''
const engine = process.env.IMPECCABLE_BIN || ''
if (evidenceDir) await mkdir(evidenceDir, { recursive: true })

function deferred() {
  let resolve
  const promise = new Promise(done => { resolve = done })
  return { promise, resolve }
}

async function reservePort() {
  const socket = net.createServer()
  await new Promise((resolve, reject) => { socket.once('error', reject); socket.listen(0, '127.0.0.1', resolve) })
  const port = socket.address().port
  await new Promise(resolve => socket.close(resolve))
  return port
}

const area = await mkdtemp(path.join(tmpdir(), 'on-style-panel-'))
const dataDir = path.join(area, 'workspace')
const bookName = '文风面板验收'
const artifactTitle = '风格面板试读'
const report = { checks: [], evidence: {} }
let app, page, provider, seed, detectPort
let reviewGate = null

async function step(name, work) {
  await work()
  report.checks.push(name)
  console.log(`PASS ${name}`)
}

// React commits state after the event handler returns. Reading a control's
// state right after an action can race that commit, so a bounded poll waits
// for the expected value instead of assuming it already rendered.
async function settles(reader, expected, label = '', timeout = 3000) {
  const started = Date.now()
  let value = await reader()
  while (value !== expected && Date.now() - started < timeout) {
    await new Promise(resolve => setTimeout(resolve, 25))
    value = await reader()
  }
  assert.equal(value, expected, label)
}

async function capture(name, locator = page) {
  if (!evidenceDir) return
  await locator.screenshot({ path: path.join(evidenceDir, name + '.png') })
}

async function detect(name) {
  if (!engine || !detectPort) return
  const result = spawnSync(engine, ['detect', '--cdp', String(detectPort), '--target', 'notebook://app', '--json'], {
    encoding: 'utf8', timeout: 70_000, windowsHide: true, maxBuffer: 16 * 1024 * 1024, env: { ...process.env, NO_COLOR: '1' },
  })
  let parsed = null
  try { parsed = JSON.parse(result.stdout) } catch { /* recorded below */ }
  report.evidence[name] = { status: result.status, findings: Array.isArray(parsed) ? parsed.length : null, error: result.error?.message ?? result.stderr?.slice(-240) }
  if (evidenceDir) {
    if (parsed) await writeFile(path.join(evidenceDir, name + '.json'), JSON.stringify(parsed, null, 2))
    else await writeFile(path.join(evidenceDir, name + '.txt'), String(result.stdout || '') + '\n' + String(result.stderr || ''))
  }
}

function chatCalls() {
  return provider.calls.filter(call => call.path.endsWith('/chat/completions')).length
}

try {
  provider = await mockProvider({
    reply: async body => {
      const text = JSON.stringify(body)
      if (text.includes('只重写')) {
        if (reviewGate) await reviewGate.promise
        return text.includes(RULE_ACTION) || text.includes(RULE_VALUE) ? ADJUSTED_BODY : CONTROL_BODY
      }
      return DRAFT
    },
  })
  seed = await startCore(dataDir)
  const call = seed.core.request.bind(seed.core)
  await call('POST', '/api/providers', { name: '本机模拟模型', kind: 'openai', base_url: provider.base_url, chat_model: 'fixture-chat', is_default: true })
  const book = await call('POST', '/api/notebooks', { name: bookName })
  const source = await call('POST', '/api/sources', {
    notebook_id: book.id, title: '设备记录', kind: 'text',
    content: '本实验测得延迟 42 ms。只测了一台设备，不能外推。',
  })
  const artifact = await call('POST', `/api/notebooks/${book.id}/artifacts`, {
    kind: 'report', purpose: 'brief', title: artifactTitle, source_ids: [source.id],
  })
  const makeNote = async (title, content) => {
    const note = await call('POST', '/api/notes', { notebook_id: book.id, title, content })
    const history = await call('GET', `/api/notes/${note.id}/revisions`)
    const revision = history.revisions.find(item => item.is_current) ?? history.revisions[0]
    return { note, revision }
  }
  for (let index = 1; index <= 3; index += 1) {
    const { note, revision } = await makeNote(`偏好作品 ${index}`, `第 ${index} 篇自写材料，用来声明这一条编辑偏好。`)
    await call('POST', `/api/notebooks/${book.id}/edit-signals`, { work_id: note.id, intent: 'preference', slot: 'opening', action: RULE_ACTION })
    await call('POST', `/api/notebooks/${book.id}/style-genre`, { work_id: note.id, genre: 'brief' })
    if (index === 1) {
      const admitted = await call('POST', `/api/notebooks/${book.id}/writing-samples`, { work_id: note.id, revision_id: revision.id, declared: true })
      assert.equal(admitted.trusted, true, `fixture sample must be trusted: ${JSON.stringify(admitted)}`)
    }
  }
  const other = await makeNote('综述草稿', '这是另一体裁的自写材料，用来验证不同体裁分别计数。')
  await call('POST', `/api/notebooks/${book.id}/style-genre`, { work_id: other.note.id, genre: 'review' })
  const brief = await call('GET', `/api/notebooks/${book.id}/style-rules?genre=brief`)
  const rule = brief.rules.find(item => item.slot === 'opening' && item.action === RULE_ACTION)
  assert.ok(rule, `fixture rule exists: ${JSON.stringify(brief.rules)}`)
  assert.equal(brief.plan.examples.length, 1, 'fixture sample is exposed as one example pointer')
  await call('POST', `/api/notebooks/${book.id}/style-rules/${rule.id}/decision`, { decision: 'accept' })

  // F11 fixture: three decision reports edited through the real section PATCH
  // with intent=preference, so the decision rule carries real before/after
  // sentences read from the stored revisions (never stored in the signals).
  for (let index = 1; index <= 3; index += 1) {
    const decisionSource = await call('POST', '/api/sources', {
      notebook_id: book.id, title: `决策资料 ${index}`, kind: 'text',
      content: `第 ${index} 份决策资料，实验测得延迟 42 ms。只测了一台设备，不能外推。`,
    })
    const report = await call('POST', `/api/notebooks/${book.id}/artifacts`, {
      kind: 'report', purpose: 'decision', title: `决策备忘 ${index}`, source_ids: [decisionSource.id],
    })
    const current = await call('GET', `/api/artifacts/${report.artifact.id}`)
    const target = current.sections[0]
    await call('PATCH', `/api/artifacts/${report.artifact.id}/sections/${target.id}`, {
      base_revision_id: current.revision.id,
      body: `第 ${index} 篇决策稿先给结论，再交代条件。${target.body}`,
      intent: 'preference',
    })
  }
  const decisionSeed = await call('GET', `/api/notebooks/${book.id}/style-rules?genre=decision`)
  const decisionRule = decisionSeed.rules.find(item => item.action === 'prefer')
  assert.ok(decisionRule, `fixture decision rule exists: ${JSON.stringify(decisionSeed.rules)}`)
  assert.equal(decisionRule.support_works, 3)
  assert.ok(decisionRule.evidence.some(item => item.before && item.after), 'fixture rule carries real before/after evidence')
  // A blocked rule in the same genre so the panel's blocked copy is exercised.
  for (const [title, intent] of [['阻断偏好甲', 'preference'], ['阻断反例乙', 'reject']]) {
    const note = await call('POST', '/api/notes', { notebook_id: book.id, title, content: `${title}的自写材料，用来形成一条被反例阻止的规则。` })
    await call('POST', `/api/notebooks/${book.id}/edit-signals`, { work_id: note.id, intent, slot: 'closing', action: 'lead_with_example' })
    await call('POST', `/api/notebooks/${book.id}/style-genre`, { work_id: note.id, genre: 'decision' })
  }
  const decisionWithBlocked = await call('GET', `/api/notebooks/${book.id}/style-rules?genre=decision`)
  assert.ok(decisionWithBlocked.rules.some(item => item.state === 'blocked'), `fixture blocked rule exists: ${JSON.stringify(decisionWithBlocked.rules)}`)
  // A collecting rule in the same genre so the panel's collecting copy is exercised.
  for (let index = 1; index <= 2; index += 1) {
    const note = await call('POST', '/api/notes', { notebook_id: book.id, title: `收集中作品 ${index}`, content: `第 ${index} 篇自写材料，用来形成一条证据收集中的规则。` })
    await call('POST', `/api/notebooks/${book.id}/edit-signals`, { work_id: note.id, intent: 'preference', slot: 'transition', action: 'explicit_limits' })
    await call('POST', `/api/notebooks/${book.id}/style-genre`, { work_id: note.id, genre: 'decision' })
  }
  const decisionWithCollecting = await call('GET', `/api/notebooks/${book.id}/style-rules?genre=decision`)
  assert.ok(decisionWithCollecting.rules.some(item => item.state === 'collecting'), `fixture collecting rule exists: ${JSON.stringify(decisionWithCollecting.rules)}`)
  await seed.cleanup()
  seed = null

  const args = [path.join(root, 'tests/electron-harness.cjs')]
  if (process.platform === 'linux' && !process.env.DISPLAY) args.unshift('--headless')
  if (process.getuid?.() === 0) args.unshift('--no-sandbox')
  if (engine) {
    detectPort = await reservePort()
    args.unshift('--remote-debugging-address=127.0.0.1', '--remote-debugging-port=' + detectPort)
  }
  const env = electronEnv({ ON_DATA_DIR: dataDir, ON_CORE_BIN: binary, ON_TEST_PROFILE_DIR: path.join(dataDir, 'style-ui-profile') })
  delete env.ON_DEV_URL
  app = await electron.launch({ executablePath: require('electron'), args, env, timeout: 30_000 })
  page = await app.firstWindow({ timeout: 30_000 })
  page.setDefaultTimeout(15_000)
  await page.waitForURL('notebook://app/index.html')
  await page.getByTitle(bookName, { exact: true }).click()
  await page.getByRole('button', { name: '打开研究报告 ' + artifactTitle, exact: true }).click()
  const editor = page.getByRole('dialog', { name: '结构化作品', exact: true })
  const trigger = editor.getByRole('button', { name: '风格规则与盲评', exact: true })
  await trigger.click()
  const panel = editor.getByTestId('rule-review')
  await panel.locator('.rule-list [data-rule-id]').first().waitFor()
  const checkbox = panel.getByRole('checkbox')
  const startButton = panel.locator('.rule-review-start button')
  const originalSize = await (await app.browserWindow(page)).evaluate(win => win.getContentSize())

  // F1/F4/F10/F12: the panel shows rules, plan, limits and complete scoped copy.
  await step('Renders rule, plan limits, readable hints and a 16px checkbox with an adjacent label inside the panel', async () => {
    assert.equal(await trigger.getAttribute('aria-expanded'), 'true')
    assert.equal(await panel.getByRole('alert').count(), 0)
    assert.equal(await panel.getByRole('checkbox').count(), 1, 'the panel has exactly one consent checkbox')
    const geometry = await panel.evaluate(el => {
      const header = el.querySelector('header').getBoundingClientRect()
      const hints = [...el.querySelectorAll('.form-hint')]
      const box = el.querySelector('input[type="checkbox"]')
      const label = box.closest('label')
      const text = [...label.childNodes].find(node => node.nodeType === Node.TEXT_NODE && node.textContent.trim())
      const range = document.createRange()
      range.selectNodeContents(text)
      const panel = el.getBoundingClientRect()
      const boxRect = box.getBoundingClientRect()
      const textRect = range.getBoundingClientRect()
      return {
        panelLeft: panel.left, panelRight: panel.right,
        checkboxWidth: boxRect.width, checkboxHeight: boxRect.height,
        labelHeight: label.getBoundingClientRect().height,
        textLeft: textRect.left, textRight: textRect.right,
        hintTop: hints[0].getBoundingClientRect().top,
        hintHeaderOverlap: Math.max(0, header.bottom - hints[0].getBoundingClientRect().top),
        hintSize: parseFloat(getComputedStyle(hints[0]).fontSize),
        labelWidth: label.getBoundingClientRect().width,
      }
    })
    assert.ok(geometry.checkboxWidth >= 14 && geometry.checkboxWidth <= 32, `checkbox box stays compact: ${JSON.stringify(geometry)}`)
    assert.ok(geometry.checkboxHeight >= 14 && geometry.checkboxHeight <= 32, `checkbox height stays compact: ${JSON.stringify(geometry)}`)
    assert.ok(!(geometry.textLeft >= geometry.panelRight), `label text stays inside the panel: ${JSON.stringify(geometry)}`)
    assert.ok(geometry.textLeft - geometry.panelLeft < 120, `label text starts next to the checkbox: ${JSON.stringify(geometry)}`)
    assert.ok(geometry.labelHeight < 80, `label does not collapse into a tall column: ${JSON.stringify(geometry)}`)
    assert.ok(geometry.hintSize >= 13, `hint text is at least 13px: ${JSON.stringify(geometry)}`)
    assert.equal(geometry.hintHeaderOverlap, 0, 'first hint does not overlap the header')
    report.evidence.geometry = geometry

    const genreOptions = await panel.getByLabel('风格体裁').locator('option').allInnerTexts()
    assert.ok(genreOptions.some(text => text.includes('组会简报（作品 3）')), `human-readable brief label with real works count: ${genreOptions}`)
    assert.ok(genreOptions.some(text => text.includes('文献综述（作品 1）')), `human-readable review label with real works count: ${genreOptions}`)
    assert.ok(genreOptions.every(text => !/\bbrief\b|\breview\b/.test(text)), `raw genre keys stay out of the primary labels: ${genreOptions}`)

    const ruleCard = panel.locator('.rule-list [data-rule-id]').first()
    const ruleText = await ruleCard.innerText()
    assert.match(ruleText, new RegExp(RULE_VALUE))
    assert.match(ruleText, /支持作品 3 篇/)
    assert.match(ruleText, /无反例/)
    assert.match(ruleText, /已进入本次生成计划/)
    const planText = await panel.getByTestId('rule-plan').innerText()
    assert.match(planText, /这次生成会应用 1 条规则/)
    assert.match(planText, /每次最多 3 条/)
    assert.match(planText, /受保护内容：数字、单位、否定、比较对象、证据归属、限制条件/)
    assert.equal(await panel.locator('details').first().locator('summary').innerText(), '计划技术详情')
    assert.ok(await panel.getByText('这个体裁还没有可审阅的规则').count() === 0)
    await capture('panel-rules-light', panel)
    await detect('detect-panel-rules')
  })

  // F1/F6: off-center clicks stay local; single-use consent gates generation.
  await step('Checkbox cannot be toggled from far away and no model call happens before explicit confirmation', async () => {
    const boxes = await panel.evaluate(el => {
      const p = el.getBoundingClientRect()
      const c = el.querySelector('input[type="checkbox"]').getBoundingClientRect()
      return { panelLeft: p.left, panelRight: p.right, boxX: c.left, boxY: c.top, boxHeight: c.height }
    })
    assert.equal(await checkbox.isChecked(), false)
    await page.mouse.click(boxes.panelRight - 14, boxes.boxY + boxes.boxHeight / 2)
    await page.waitForTimeout(120)
    assert.equal(await checkbox.isChecked(), false, 'clicking blank panel space far from the checkbox must not toggle consent')
    const callsBefore = chatCalls()
    assert.equal(await startButton.isDisabled(), true, 'start stays disabled while consent is off')
    await startButton.evaluate(el => el.click())
    await page.waitForTimeout(150)
    assert.equal(chatCalls(), callsBefore, 'disabled start does not dispatch a model call')

    const authText = await panel.getByTestId('review-authorization').innerText()
    assert.match(authText, /本次入选规则/)
    assert.match(authText, new RegExp(RULE_VALUE))
    assert.match(authText, /有 1 段已确认短示范可选，默认不发送/)
    assert.match(authText, /本机模拟模型 · fixture-chat/)
    assert.match(authText, /预计调用模型 2 次/)
    assert.match(authText, /组会简报/)
    assert.match(authText, /判断/)
    assert.match(authText, /第 1 版/)
    assert.match(authText, /事实更正、一次性要求、模型生成文本、未确认的段落/)

    await checkbox.check()
    await settles(() => startButton.isEnabled(), true, 'consent enables the start button')
    assert.equal(chatCalls(), callsBefore, 'checking consent alone does not call the model')
    await panel.getByLabel('是否附上已确认短示范').selectOption('include')
    await settles(() => checkbox.isChecked(), false, 'changing the example scope makes the old consent stale')
    assert.match(await panel.getByTestId('review-authorization').innerText(), /另附 1 段已确认本人短示范/)
    await checkbox.check()
    await settles(() => startButton.isEnabled(), true, 're-confirmed consent enables the start button')
  })

  // F2/F6/F7/F12: genre empty state uses real counts, and stale responses are dropped.
  await step('Consent resets on genre/section changes; empty genre gives first-use guidance with real counts', async () => {
    await panel.getByLabel('风格体裁').selectOption('review')
    const empty = panel.getByTestId('rule-review-empty')
    await empty.waitFor()
    assert.equal(await checkbox.isChecked(), false, 'genre change clears consent')
    assert.equal(await startButton.isDisabled(), true)
    const emptyText = await empty.innerText()
    assert.match(emptyText, /这个体裁还没有可审阅的规则/)
    assert.match(emptyText, /先给这一段标记一种写法/)
    assert.match(emptyText, /已有 1 \/ 3 篇不同作品/, `empty state uses real review-genre works count: ${emptyText}`)
    assert.match(emptyText, /同一篇作品反复修改只算 1 篇/)
    assert.match(emptyText, /待确认/)
    assert.match(emptyText, /启用/)
    assert.match(emptyText, /每次最多 3 条规则/)
    assert.match(emptyText, /事实更正、一次性要求和模型文本/)
    assert.match(await panel.getByTestId('rule-plan').innerText(), /这次生成会应用 0 条规则/)
    assert.equal(await panel.getByRole('button', { name: '编辑此节并标记写法', exact: true }).count(), 1)

    // Stale response: delay the review-genre request, switch away before it answers.
    await app.evaluate((_electron, entry) => {
      const { CoreProcess } = process.getBuiltinModule('module').createRequire(entry)('./core-process.cjs')
      const original = CoreProcess.prototype.request
      CoreProcess.prototype.request = async function (method, url, ...args) {
        if (method === 'GET' && url.includes('/style-rules?')) {
          if (globalThis.__failNextStyleRules) {
            globalThis.__failNextStyleRules = false
            throw new Error('测试：风格规则暂时无法读取')
          }
          const delay = globalThis.__nextStyleRulesDelay || 0
          if (delay) { globalThis.__nextStyleRulesDelay = 0; await new Promise(resolve => setTimeout(resolve, delay)) }
          if (globalThis.__delayReviewGenre && url.includes('genre=review')) await new Promise(resolve => setTimeout(resolve, 900))
        }
        return original.call(this, method, url, ...args)
      }
      globalThis.__restoreStylePanelRequest = () => { CoreProcess.prototype.request = original }
    }, path.join(root, 'apps/desktop/electron/main.cjs'))
    await app.evaluate(() => { globalThis.__delayReviewGenre = true })
    // Switch to review then immediately back to brief while the review request is delayed.
    await panel.getByLabel('风格体裁').selectOption('review')
    await page.waitForTimeout(80)
    await panel.getByLabel('风格体裁').selectOption('brief')
    await panel.locator('.rule-list [data-rule-id]').first().waitFor()
    await page.waitForTimeout(1100)
    assert.equal(await panel.getByLabel('风格体裁').inputValue(), 'brief')
    assert.ok(await panel.locator('.rule-list [data-rule-id]').count() >= 1, 'slow response for the previous genre did not overwrite the current view')
    assert.equal(await panel.getByTestId('rule-review-empty').count(), 0)
    await app.evaluate(() => { globalThis.__delayReviewGenre = false })
    assert.equal(await checkbox.isChecked(), false)

    await checkbox.check()
    await panel.getByLabel('盲评小节').selectOption({ label: '局限' })
    await settles(() => checkbox.isChecked(), false, 'section change clears consent')
    await settles(() => startButton.isDisabled(), true, 'stale consent keeps the start button disabled')
    await panel.getByLabel('盲评小节').selectOption({ label: '判断' })
    await checkbox.check()
    await settles(() => startButton.isEnabled(), true, 'consent for the selected section enables the start button')
  })

  // F8: loading feedback, failure alert and retry.
  await step('Loading and failure states have visible feedback and retry recovers the rules view', async () => {
    await app.evaluate(() => { globalThis.__nextStyleRulesDelay = 650 })
    await panel.getByRole('button', { name: '刷新', exact: true }).click()
    await panel.getByText('正在读取风格规则…').waitFor()
    await panel.locator('.rule-list [data-rule-id]').first().waitFor()
    await panel.getByText('正在读取风格规则…').waitFor({ state: 'hidden' })
    await app.evaluate(() => { globalThis.__failNextStyleRules = true })
    await panel.getByRole('button', { name: '刷新', exact: true }).click()
    const alert = panel.getByRole('alert')
    await alert.waitFor()
    assert.match(await alert.innerText(), /测试：风格规则暂时无法读取/)
    const retry = alert.getByRole('button', { name: '重试', exact: true })
    await retry.click()
    await panel.getByRole('alert').waitFor({ state: 'hidden' })
    await panel.locator('.rule-list [data-rule-id]').first().waitFor()
    assert.equal(await panel.getByLabel('风格体裁').inputValue(), 'brief')
  })

  // F6/F3/F5/F15: generation state, exactly two calls after consent, equal pair layout.
  await step('Consent is consumed after exactly two model calls and pair comparison uses 更喜欢 wording with equal drafts', async () => {
    await checkbox.check()
    await settles(() => startButton.isEnabled(), true, 'consent enables the start button before a review')
    const callsBefore = chatCalls()
    reviewGate = deferred()
    await startButton.click()
    await panel.getByText(/正在调用模型生成两份草稿/).waitFor()
    assert.match(await startButton.innerText(), /正在生成两稿/)
    reviewGate.resolve()
    const blind = panel.getByTestId('blind-review')
    await blind.waitFor()
    await blind.locator('.blind-draft').nth(1).waitFor()
    reviewGate = null
    assert.equal(chatCalls(), callsBefore + 2, 'one blind review spends exactly two model calls, both after consent')
    await settles(() => checkbox.isChecked(), false, 'consent is consumed as soon as the round completes')
    await settles(() => startButton.isDisabled(), true, 'a used consent keeps the start button disabled')
    assert.match(await panel.getByRole('status').filter({ hasText: '两份草稿已生成' }).innerText(), /哪一份应用了风格规则在选择前不会揭晓/)

    const blindText = await blind.innerText()
    assert.match(blindText, /哪一稿更适合这一节？/)
    assert.match(blindText, /不会改动正文/)
    assert.match(blindText, /不会自动提交写作样本/)
    assert.match(blindText, /两稿相当/)
    assert.match(blindText, /跳过并结束本轮/)
    assert.match(blindText, /不写入偏好或反例/)
    assert.match(blindText, /核对依据与技术记录/)
    assert.equal(/保留\s*[AB]/.test(await panel.innerText()), false, 'no "保留 A/B" wording remains')
    const choices = await blind.locator('.blind-choice').allInnerTexts()
    assert.deepEqual(choices, ['更喜欢 A', '更喜欢 B'])
    const layout = await blind.locator('.blind-drafts').evaluate(el => {
      const articles = [...el.querySelectorAll('.blind-draft')]
      return articles.map(article => {
        const style = getComputedStyle(article)
        const rect = article.getBoundingClientRect()
        const body = getComputedStyle(article.querySelector('.blind-draft-body'))
        return {
          label: article.dataset.label, width: rect.width, top: rect.top,
          background: style.backgroundColor, border: style.borderColor,
          fontSize: body.fontSize, fontWeight: body.fontWeight, lineHeight: body.lineHeight,
        }
      })
    })
    assert.equal(layout.length, 2)
    assert.ok(Math.abs(layout[0].width - layout[1].width) < 1.5, `wide drafts have equal width: ${JSON.stringify(layout)}`)
    assert.ok(Math.abs(layout[0].top - layout[1].top) < 1.5, `wide drafts sit side by side: ${JSON.stringify(layout)}`)
    assert.equal(layout[0].background, layout[1].background)
    assert.equal(layout[0].border, layout[1].border)
    assert.equal(layout[0].fontSize, layout[1].fontSize)
    assert.equal(layout[0].fontWeight, layout[1].fontWeight)
    report.evidence.pairLayout = layout
    await capture('panel-pair-light', panel)
    await detect('detect-panel-pair')
  })

  // F15/dark/zoom: narrow tabs retain position; contrast and overflow hold.
  await step('Narrow width switches drafts per tab, dark mode keeps contrast and 200% zoom does not overflow', async () => {
    // Measure the settled theme, not a 150ms colour transition: the app's
    // reduced-motion rule turns transitions off, so the computed colours below
    // are the final dark/light palette on every machine load.
    await page.emulateMedia({ reducedMotion: 'reduce' })
    const contrast = async () => panel.evaluate(el => {
      const rgb = value => value.match(/[\d.]+/g)?.map(Number) ?? []
      const lum = ([r, g, b]) => [r, g, b].map(x => { x /= 255; return x <= 0.04045 ? x / 12.92 : ((x + 0.055) / 1.055) ** 2.4 }).reduce((sum, c, index) => sum + c * [0.2126, 0.7152, 0.0722][index], 0)
      const background = node => {
        for (let current = node; current; current = current.parentElement) {
          const value = getComputedStyle(current).backgroundColor
          const color = rgb(value)
          if (color.length === 3 || color[3] === 1) return color
          if (color[3] > 0) return null
        }
        return [255, 255, 255]
      }
      const plain = node => [...node.childNodes].filter(child => child.nodeType === Node.TEXT_NODE).map(child => child.nodeValue).join('').trim()
      const failures = []
      let measured = 0
      for (const node of el.querySelectorAll('*')) {
        if (!plain(node) || node.closest('details:not([open])') || node.closest(':disabled,[aria-disabled="true"]')) continue
        const rect = node.getBoundingClientRect()
        if (rect.width < 1 || rect.height < 1) continue
        const style = getComputedStyle(node)
        if (style.visibility === 'hidden' || style.display === 'none') continue
        const fg = rgb(style.color)
        const bg = background(node)
        if (fg.length !== 3 || !bg) continue
        const a = lum(fg), b = lum(bg)
        const ratio = (Math.max(a, b) + 0.05) / (Math.min(a, b) + 0.05)
        measured += 1
        if (ratio < 4.5) failures.push({ text: plain(node).slice(0, 18), ratio: Number(ratio.toFixed(2)), color: style.color, background: bg.join(',') })
      }
      return { measured, failures }
    })
    const light = await contrast()
    assert.equal(light.failures.length, 0, `light theme panel text meets 4.5:1: ${JSON.stringify(light.failures)}`)

    await page.emulateMedia({ colorScheme: 'dark', reducedMotion: 'reduce' })
    await page.locator('html[data-theme="dark"]').waitFor()
    await page.waitForTimeout(150)
    const dark = await contrast()
    assert.equal(dark.failures.length, 0, `dark theme panel text meets 4.5:1: ${JSON.stringify(dark.failures)}`)
    report.evidence.contrast = { light, dark }
    await capture('panel-pair-dark', panel)
    await page.emulateMedia({ colorScheme: 'light', reducedMotion: 'reduce' })
    await page.locator('html[data-theme="light"]').waitFor()
    await page.waitForTimeout(150)

    const windowHandle = await app.browserWindow(page)
    await page.setViewportSize({ width: 640, height: 920 })
    await page.waitForTimeout(350)
    const narrow = await panel.evaluate(el => {
      const tabs = el.querySelector('.blind-tabs')
      const articles = [...el.querySelectorAll('.blind-draft')]
      return {
        tabsVisible: tabs ? getComputedStyle(tabs).display !== 'none' : false,
        visibleDrafts: articles.filter(article => getComputedStyle(article).display !== 'none').map(article => article.dataset.label),
        panelWidth: el.getBoundingClientRect().width,
      }
    })
    assert.equal(narrow.tabsVisible, true, `narrow panel exposes per-draft tabs: ${JSON.stringify(narrow)}`)
    assert.deepEqual(narrow.visibleDrafts, ['a'], `narrow panel shows one draft at a time: ${JSON.stringify(narrow)}`)
    const modalBody = page.locator('.modal-body')
    const maxScroll = await modalBody.evaluate(el => Math.max(0, el.scrollHeight - el.clientHeight))
    const savedScroll = Math.min(90, maxScroll)
    await modalBody.evaluate((el, value) => { el.scrollTop = value }, savedScroll)
    await page.waitForTimeout(60)
    await panel.getByRole('tab', { name: '稿 B', exact: true }).evaluate(el => el.click())
    await page.waitForTimeout(120)
    assert.deepEqual(await panel.evaluate(el => [...el.querySelectorAll('.blind-draft')].filter(article => getComputedStyle(article).display !== 'none').map(article => article.dataset.label)), ['b'])
    assert.equal(await panel.getByRole('button', { name: '更喜欢 B', exact: true }).isVisible(), true)
    await modalBody.evaluate((el, value) => { el.scrollTop = value }, Math.min(140, maxScroll))
    await page.waitForTimeout(60)
    await panel.getByRole('tab', { name: '稿 A', exact: true }).evaluate(el => el.click())
    await page.waitForTimeout(120)
    assert.deepEqual(await panel.evaluate(el => [...el.querySelectorAll('.blind-draft')].filter(article => getComputedStyle(article).display !== 'none').map(article => article.dataset.label)), ['a'])
    const restoredA = await modalBody.evaluate(el => el.scrollTop)
    assert.ok(Math.abs(restoredA - savedScroll) <= 2, `switching back to A retains its previous position: ${restoredA} vs ${savedScroll} (max ${maxScroll})`)
    await panel.getByRole('tab', { name: '稿 B', exact: true }).evaluate(el => el.click())
    await page.waitForTimeout(120)
    const restoredB = await modalBody.evaluate(el => el.scrollTop)
    assert.ok(Math.abs(restoredB - Math.min(140, maxScroll)) <= 2, `switching to B retains its own position: ${restoredB} vs ${Math.min(140, maxScroll)}`)
    assert.equal(await panel.evaluate(el => el.scrollWidth <= el.clientWidth + 2 && [...el.querySelectorAll('*')].every(node => node.clientWidth === 0 || node.scrollWidth <= node.clientWidth + 3)), true)
    await capture('panel-pair-narrow', panel)
    await page.setViewportSize({ width: originalSize[0], height: originalSize[1] })
    await page.waitForTimeout(300)

    await windowHandle.evaluate(win => win.webContents.setZoomFactor(2))
    await page.waitForTimeout(350)
    const zoomed = await panel.evaluate(el => ({
      panelOverflow: el.scrollWidth - el.clientWidth,
      overflowing: [el, ...el.querySelectorAll('*')].filter(node => node instanceof HTMLElement && node.clientWidth > 0 && node.scrollWidth > node.clientWidth + 3).length,
      width: el.getBoundingClientRect().width,
    }))
    assert.ok(zoomed.panelOverflow <= 2 && zoomed.overflowing === 0, `panel does not overflow at 200% zoom: ${JSON.stringify(zoomed)}`)
    report.evidence.zoomed = zoomed
    await capture('panel-zoom200', panel)
    await windowHandle.evaluate(win => win.webContents.setZoomFactor(1))
    await page.waitForTimeout(300)
  })

  // F9/F5/F13: closing returns focus; reopening resumes without a model call; skip ends the round.
  await step('Closing returns focus, reopening resumes the undecided review without model calls, and skip ends the round cleanly', async () => {
    await panel.getByRole('button', { name: '关闭面板', exact: true }).click()
    await panel.waitFor({ state: 'hidden' })
    await page.waitForTimeout(120)
    assert.equal(await trigger.evaluate(el => el === document.activeElement), true, 'closing the panel returns focus to its trigger')
    assert.equal(await trigger.getAttribute('aria-expanded'), 'false')
    await trigger.focus()
    await page.keyboard.press('Enter')
    await panel.waitFor()
    const resume = panel.getByTestId('resume-review')
    await resume.waitFor()
    assert.match(await resume.innerText(), /有一轮未完成的对比/)
    assert.match(await resume.innerText(), /不会重新调用模型/)
    const callsBefore = chatCalls()
    await resume.getByRole('button', { name: '继续上次对比', exact: true }).click()
    const blind = panel.getByTestId('blind-review')
    await blind.waitFor()
    await blind.locator('.blind-draft').nth(1).waitFor()
    assert.equal(chatCalls(), callsBefore, 'resuming an undecided review never re-dispatches a model call')
    assert.match(await panel.getByRole('status').filter({ hasText: '已恢复上次未完成的对比' }).innerText(), /没有重新调用模型/)

    await blind.getByRole('button', { name: '跳过并结束本轮', exact: true }).click()
    const result = panel.getByTestId('blind-result')
    await result.waitFor()
    assert.equal(chatCalls(), callsBefore, 'recording the decision does not call the model')
    assert.match(await result.innerText(), /你的选择：跳过并结束本轮/)
    assert.match(await result.innerText(), /正文保持不变/)
    assert.match(await panel.getByRole('status').filter({ hasText: '本轮已跳过并结束' }).innerText(), /不记录偏好/)
    assert.equal(await checkbox.isChecked(), false, 'decision keeps the single-use consent cleared')
    assert.match(await panel.locator('.rule-list [data-rule-id]').first().innerText(), /已进入本次生成计划/)

    await panel.getByRole('button', { name: '收起本轮对比', exact: true }).click()
    await panel.getByTestId('blind-review').waitFor({ state: 'hidden' })
    assert.equal(await checkbox.isChecked(), false)
    assert.equal(await startButton.isDisabled(), true)
    await checkbox.check()
    await settles(() => startButton.isEnabled(), true, 'a fresh explicit consent is required and sufficient for the next round')
  })

  // F2/F13: first-use next step opens the editor with preference intent and focus.
  await step('First-use guidance opens the section editor with the preference intent and focus', async () => {
    await panel.getByLabel('风格体裁').selectOption('review')
    const empty = panel.getByTestId('rule-review-empty')
    await empty.waitFor()
    await capture('panel-empty-light', panel)
    await empty.getByRole('button', { name: '编辑此节并标记写法', exact: true }).click()
    await panel.waitFor({ state: 'hidden' })
    const body = editor.getByLabel('章节正文', { exact: true })
    await body.waitFor()
    await page.waitForFunction(() => document.activeElement?.getAttribute('aria-label') === '章节正文', null, { timeout: 3000 })
    assert.equal(await body.evaluate(el => el === document.activeElement), true, 'the editor focuses the section body after the first-use action')
    assert.equal(await editor.getByLabel('修改意图', { exact: true }).inputValue(), 'preference')
    assert.match(await editor.getByRole('status').filter({ hasText: '请检查这一节的修改' }).innerText(), /编辑偏好候选/)
    await editor.getByRole('button', { name: '取消', exact: true }).click()
  })

  // F11: real before/after sentences, provenance, per-evidence exclusion and revoking a preference.
  await step('Evidence shows real before/after sentences with provenance, excluding a basis updates support/state, and revoking a preference renders rejected/blocked copy', async () => {
    await trigger.click()
    await panel.waitFor()
    await panel.locator('.rule-list [data-rule-id]').first().waitFor()

    // Declared-only signals keep an honest line instead of inventing sentences.
    await panel.getByLabel('风格体裁').selectOption('brief')
    const briefCard = panel.locator('.rule-list [data-rule-id]').filter({ hasText: RULE_VALUE }).first()
    await briefCard.waitFor()
    const briefText = await briefCard.innerText()
    assert.match(briefText, /声明的偏好：这条依据没有附带的改前\/改后句/)
    assert.match(briefText, /出处：偏好作品 1/)

    // Decision genre: three real section edits give the rule real sentences.
    await panel.getByLabel('风格体裁').selectOption('decision')
    const decisionCard = panel.locator('.rule-list [data-rule-id]').filter({ hasText: '保持本篇体裁的一般编辑偏好' }).first()
    await decisionCard.waitFor()
    assert.equal(await decisionCard.getAttribute('data-rule-state'), 'needs_confirmation')
    const evidenceText = await decisionCard.innerText()
    assert.match(evidenceText, /依据与改动（3 条）/, `evidence block lists the three real edits: ${evidenceText}`)
    assert.match(evidenceText, /改前：本实验测得延迟 42 ms。/)
    assert.match(evidenceText, /改后：第 1 篇决策稿先给结论，再交代条件。/)
    assert.match(evidenceText, /改后：第 2 篇决策稿先给结论，再交代条件。/)
    assert.match(evidenceText, /出处：决策备忘 1 · 小节「判断」/)
    assert.match(evidenceText, /出处：决策备忘 2 · 小节「判断」/)
    assert.equal(await decisionCard.locator('.rule-evidence-item').count(), 3)
    assert.equal(await decisionCard.locator('.rule-evidence-item[data-evidence-source="artifact_revision"]').count(), 3)

    // Accept: the rule becomes active and enters the plan.
    await decisionCard.getByRole('button', { name: /^启用 / }).click()
    await panel.locator('.rule-list [data-rule-id][data-rule-state="active"]').filter({ hasText: '保持本篇体裁的一般编辑偏好' }).waitFor()
    await settles(async () => (await panel.getByTestId('rule-plan').innerText()).includes('这次生成会应用 1 条规则'), true, 'accepted decision rule enters the plan')
    const activeCard = panel.locator('.rule-list [data-rule-id]').filter({ hasText: '保持本篇体裁的一般编辑偏好' }).first()
    assert.match(await activeCard.innerText(), /已启用，会进入本次生成计划/)
    assert.equal(await activeCard.getByRole('button', { name: /^拒绝 / }).innerText(), '撤销偏好')

    // 撤销偏好: the active rule turns rejected and visibly says so.
    await activeCard.getByRole('button', { name: /^拒绝 / }).click()
    await panel.locator('.rule-list [data-rule-state="rejected"]').filter({ hasText: '保持本篇体裁的一般编辑偏好' }).waitFor()
    const rejectedCard = panel.locator('.rule-list [data-rule-id]').filter({ hasText: '保持本篇体裁的一般编辑偏好' }).first()
    const rejectedText = await rejectedCard.innerText()
    assert.match(rejectedText, /已拒绝（已撤销偏好）/)
    assert.match(rejectedText, /不会删除你的正文或作品/)
    assert.match(await panel.getByRole('status').filter({ hasText: '已撤销偏好' }).innerText(), /不会删除你的正文或作品/)
    assert.match(await panel.getByTestId('rule-plan').innerText(), /这次生成会应用 0 条规则/)

    // Re-accept, then exclude work 2's basis: support drops 3 -> 2 and the rule leaves the plan.
    await rejectedCard.getByRole('button', { name: /^启用 / }).click()
    await panel.locator('.rule-list [data-rule-id][data-rule-state="active"]').filter({ hasText: '保持本篇体裁的一般编辑偏好' }).waitFor()
    const restoredCard = panel.locator('.rule-list [data-rule-id]').filter({ hasText: '保持本篇体裁的一般编辑偏好' }).first()
    const workTwo = restoredCard.locator('.rule-evidence-item').filter({ hasText: '出处：决策备忘 2' })
    await workTwo.waitFor()
    const excludedSignalId = await workTwo.getAttribute('data-signal-id')
    assert.ok(excludedSignalId)
    await workTwo.getByRole('button', { name: /排除这条依据/ }).click()
    // The earlier reject signal stays as a counterexample, so dropping support
    // below the bar lands on blocked (and out of the plan).
    const excludedCard = panel.locator('.rule-list [data-rule-id][data-rule-state="blocked"]').filter({ hasText: '保持本篇体裁的一般编辑偏好' }).first()
    await excludedCard.waitFor()
    const excludedText = await excludedCard.innerText()
    assert.match(excludedText, /支持作品 2 篇/)
    assert.match(excludedText, /被反例阻止/)
    assert.equal(await excludedCard.locator(`[data-signal-id="${excludedSignalId}"]`).count(), 0)
    assert.equal(await excludedCard.locator('.rule-evidence-item[data-evidence-source="artifact_revision"]').count(), 2)
    const excludeNotice = await panel.getByRole('status').filter({ hasText: '已排除这条依据' }).innerText()
    assert.match(excludeNotice, /支持作品从 3 篇变为 2 篇/)
    assert.match(excludeNotice, /不再进入本次生成计划/)
    assert.match(await panel.getByTestId('rule-plan').innerText(), /这次生成会应用 0 条规则/)

    // Blocked and collecting states render visible Chinese copy.
    const seededBlocked = panel.locator('.rule-list [data-rule-state="blocked"]').filter({ hasText: '先给具体例子或情境，再引出概念' }).first()
    await seededBlocked.waitFor()
    const blockedText = await seededBlocked.innerText()
    assert.match(blockedText, /被反例阻止/)
    assert.match(blockedText, /篇作品给出了反例/)
    const collectingCard = panel.locator('.rule-list [data-rule-state="collecting"]').filter({ hasText: '把适用条件紧跟在结论之后' }).first()
    await collectingCard.waitFor()
    const collectingText = await collectingCard.innerText()
    assert.match(collectingText, /证据收集中，还差 1 篇不同作品/)
    assert.match(collectingText, /待确认/)
    await capture('panel-evidence-light', panel)
  })
} finally {
  try { await app?.evaluate(() => { globalThis.__restoreStylePanelRequest?.() }).catch(() => {}) } catch { /* app may be closed */ }
  try { await app?.close() } catch { /* ignore */ }
  try { await provider?.close() } catch { /* ignore */ }
  try { await seed?.cleanup() } catch { /* ignore */ }
  await rm(area, { recursive: true, force: true }).catch(() => {})
}

if (evidenceDir) await writeFile(path.join(evidenceDir, 'ui-style-panel-run.json'), JSON.stringify(report, null, 2))
console.log(`# style-panel UI: ${report.checks.length} steps passed`)
