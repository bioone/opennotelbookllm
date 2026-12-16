import { _electron as electron } from 'playwright'
import { createRequire } from 'node:module'
import { mkdtemp, readFile, writeFile, mkdir, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import assert from 'node:assert/strict'
import { DatabaseSync } from 'node:sqlite'
import { startCore, mockProvider, root, binary, electronEnv, resizeWindow } from './fixtures.mjs'
import { pdfFixture } from './pdf-fixture.mjs'
import { exerciseCancelledNoteRead, exerciseLibrarySearch, exerciseRankingChange } from './ui-library-search.mjs'
import { exerciseLibraryIndex } from './ui-library-index.mjs'
import { exerciseResearchScope } from './ui-research-scope.mjs'
import { askEmbedding, askReply, exerciseAsk } from './ui-ask.mjs'
import { exerciseLiveChat, uiLiveFixture } from './ui-streaming.mjs'
import { citationReturnRespond, exerciseCitationReturn } from './ui-citation-return.mjs'
import { egressPolicyFixture, exerciseEgressPolicy } from './ui-egress-policy.mjs'
import { readElectronDownload } from './electron-download.mjs'

const require=createRequire(import.meta.url)
const output=path.join(root,'test-output')
await mkdir(output,{recursive:true})
const dataDir=await mkdtemp(path.join(tmpdir(),'on-electron-ui-'))
const primarySourceText = '验收示例。抗体从头设计需要经过结构生成、序列设计、复合物预测以及实验验证。BLI 和 SPR 用于检测抗原抗体结合并测定亲和力。结构预测给出候选构象，不能替代结合实验。训练与评测还需要严格区分不同靶标及其同源家族。'
let pausedInsight, nextInsightBody, pausedIndex, pausedAsk, failEmbedding = false
let rejectImport = false
let pausedPodcast = null
const liveFixture = uiLiveFixture()
const speechAudio = await readFile(path.join(root, 'crates/notebook-audio-preprocess/tests/fixtures/stereo-cbr.mp3'))
const provider=await mockProvider({ stream: liveFixture.respond, embedding: askEmbedding, speechAudio, beforeEmbed: async body => {
  if (failEmbedding) throw new Error('fixture: embedding failed')
  if (rejectImport && body.input.some(text => text.includes('P07_RETRY_ITEM_ONLY'))) throw new Error('fixture: the second import needs retry')
  if (pausedIndex && body.input.some(text => text.includes('P09_UI_PAUSE_DOCUMENT'))) await pausedIndex
}, reply: async body => {
  const system = body.messages[0].content
  if (system.startsWith('你是播客提纲编辑')) return '## 提纲\n核对实验测定的方法。'
  if (system.startsWith('你是播客台词编辑')) {
    await pausedPodcast
    return JSON.stringify({lines:[{speaker_id:'speaker-host',text:'先核对实验测定。',evidence_excerpt:'实验测定'}]})
  }
  const research = await askReply(body, pausedAsk)
  if (research !== undefined) return research
  if (body.messages.at(-1).content === 'PLAYGROUND_ONLY_INPUT') return '## 临时结果\n不会保存这段文字。'
  if (body.messages[0].content.includes('你是资料分析助手')) {
    await pausedInsight?.promise
    return nextInsightBody ?? '## 观察摘要\n这份资料给出了复核条件。'
  }
  if (String(body.messages.at(-1)?.content).includes('请用二级标题')) {
    return '## 核心结论\n\n结合实验测定。[1]\n\n## 局限\n\n结构预测不能替代实验。[1]'
  }
  return '资料中的实验结果需要用 BLI 或 SPR 验证，不能仅凭结构预测判定结合。[1]'
} })
const records=[]
let app,page
// A step that could not exercise everything it covers reports why instead of
// being counted as a pass: `work` may return { notRun: reason }, and the artifact
// then carries that reason, so a missing environment cannot look like evidence.
async function step(name,work){const outcome=await work();if(outcome&&outcome.notRun){records.push({name,status:'not_run',reason:outcome.notRun});console.log(`NOT RUN ${name}: ${outcome.notRun}`)}else{records.push({name,status:'passed'});console.log(`PASS ${name}`)}}
async function withCompactSidebar(work) {
  const window = await app.browserWindow(page)
  const [width, height] = await window.evaluate(win => win.getContentSize())
  try {
    await resizeWindow(app, page, 1100, height)
    await page.waitForFunction(() => matchMedia('(max-width: 1190px)').matches, null, { timeout: 15000 })
    await work()
  } finally {
    await resizeWindow(app, page, width, height)
  }
}
async function skipDefaultTemplate(dialog) {
  await dialog.getByRole('button', { name: '处理选项', exact: true }).click()
  await dialog.getByRole('checkbox', { name: 'Dense Summary', exact: true }).uncheck()
  await dialog.getByRole('button', { name: '资料内容', exact: true }).click()
}
async function withoutWorkspaceRefresh(work) {
  // Inject a read failure at the IPC boundary without replacing the renderer, core, or mutations.
  await app.evaluate((_electron, entry) => {
    const { CoreProcess } = process.getBuiltinModule('module').createRequire(entry)('./core-process.cjs')
    const request = CoreProcess.prototype.request
    CoreProcess.prototype.request = function (method, url, ...args) {
      if (method === 'GET' && url.endsWith('/workspace')) throw new Error('测试：工作区暂时无法刷新')
      return request.call(this, method, url, ...args)
    }
    globalThis.restoreWorkspaceRequestForTest = () => { CoreProcess.prototype.request = request }
  }, path.join(root, 'apps/desktop/electron/main.cjs'))
  try { await work() } finally { await app.evaluate(() => { globalThis.restoreWorkspaceRequestForTest(); delete globalThis.restoreWorkspaceRequestForTest }) }
}
try {
  const seed=await startCore(dataDir)
  await seed.core.request('POST','/api/providers',{name:'验收模型（本地测试服务）',kind:'openai',base_url:provider.base_url,chat_model:'fixture-chat',embedding_model:'fixture-embed',is_default:true})

  const alternative = await seed.core.request('POST','/api/providers',{name:'试运行测试连接',kind:'openai',base_url:provider.base_url,chat_model:'fixture-transform'})
  await seed.core.stop()
  const args=[path.join(root,'tests/electron-harness.cjs')]
  if(process.platform==='linux'&&!process.env.DISPLAY)args.unshift('--headless')
  if(process.getuid?.()===0)args.unshift('--no-sandbox')
  app=await electron.launch({executablePath:require('electron'),args,env:electronEnv({ON_DATA_DIR:dataDir,ON_CORE_BIN:binary}),timeout:30000})
  page=await app.firstWindow({timeout:30000})
  page.setDefaultTimeout(15000)
  const errors=[]
  page.on('pageerror',error=>{errors.push(error.message);console.log('PAGEERROR',error.message)})
  page.on('console',message=>{if(message.type()==='error')console.log('CONSOLE',message.text())})
  console.log('PAGE_URL',page.url())

  await step('Electron starts the actual Rust core and loads the sandboxed React application',async()=>{
    await page.getByRole('button',{name:'创建第一本笔记本'}).waitFor({timeout:10000})
    const runtime=await page.evaluate(()=>window.notebook.runtime())
    assert.equal(runtime.state,'ready')
    const preferences=await app.browserWindow(page).then(handle=>handle.evaluate(window=>window.webContents.getLastWebPreferences()))
    assert.equal(preferences.contextIsolation,true)
    assert.equal(preferences.nodeIntegration,false)
    assert.equal(preferences.sandbox,true)
  })
  await step('Opens template management from the icon-only sidebar in a narrow window', async () => {
    await withCompactSidebar(async () => {
      await page.getByRole('button', { name: '管理分析模板', exact: true }).click({ timeout: 5000 })
      const dialog = page.getByRole('dialog', { name: '管理分析模板' })
      await dialog.getByRole('heading', { name: 'Dense Summary', exact: true }).waitFor()
      await dialog.getByRole('button', { name: '关闭窗口', exact: true }).click()
    })
  })
  await step('Creates a notebook through the desktop UI',async()=>{
    await page.getByRole('button',{name:'创建第一本笔记本'}).click()
    const dialog=page.getByRole('dialog')
    await dialog.getByLabel('笔记本名称').fill('抗体设计 · 文献研究')
    await dialog.getByPlaceholder('你想探索什么？记录这次研究的目标。').fill('验收示例数据：整理设计方法与实验验证证据')
    await dialog.getByRole('button',{name:'创建笔记本',exact:true}).click()
    await page.getByRole('heading',{name:'抗体设计 · 文献研究',exact:true}).waitFor()
  })
  await step('Reopens a podcast and plays its local audio without another model request', async () => {
    const openStudio = page.getByRole('button', {name:'播客提纲', exact:true})
    const studio = page.getByRole('dialog', {name:'播客提纲'})
    const player = studio.locator('audio')
    const waitForAudio = previousUrl => page.waitForFunction(previous => {
      const audio = document.querySelector('[role="dialog"] audio')
      return audio && audio.src !== previous && audio.readyState > 0 && audio.duration > 0 && !audio.error
    }, previousUrl)
    const generationCount = () => provider.calls.filter(({path, body}) =>
      path.endsWith('/audio/speech') || body.messages?.[0]?.content?.startsWith('你是播客台词编辑')).length

    await openStudio.click()
    await studio.getByLabel('节目标题').fill('实验核对播客')
    await studio.getByLabel('节目简报').fill('节目讨论资料中的实验测定方法。')
    await studio.getByRole('button', {name:'生成提纲', exact:true}).click()
    const before = generationCount()
    const gate = Promise.withResolvers()
    pausedPodcast = gate.promise
    try {
      await studio.getByRole('button', {name:'合成并播放', exact:true}).click()
      await studio.getByText('正在编写台词…').waitFor()
      await studio.getByRole('button', {name:'关闭窗口', exact:true}).click()
      await studio.waitFor({state:'hidden'})
      await openStudio.click()
      await studio.getByText('正在编写台词…').waitFor()
      await studio.getByRole('button', {name:'取消合成', exact:true}).waitFor()
    } finally {
      pausedPodcast = null
      gate.resolve()
    }
    await studio.getByRole('button', {name:'确认台词并合成', exact:true}).click()
    await studio.getByRole('button', {name:'播放', exact:true}).click()
    await waitForAudio(null)
    assert.equal(generationCount(), before + 2)

    await studio.getByRole('button', {name:'关闭窗口', exact:true}).click()
    await studio.waitFor({state:'hidden'})
    await openStudio.click()
    await studio.getByRole('button', {name:'播放', exact:true}).click()
    await waitForAudio(null)
    assert.equal(generationCount(), before + 2)

    const replayUrl = await player.getAttribute('src')
    await studio.getByRole('button', {name:'重新生成台词', exact:true}).click()
    await studio.getByRole('button', {name:'确认台词并合成', exact:true}).click()
    await waitForAudio(replayUrl)
    // R3-T17: the regenerated script is identical, so the unchanged line's
    // audio is reused. A new timeline is still published (the player source
    // changes above), but no second speech request is made for it.
    assert.equal(generationCount(), before + 3)
    await studio.getByRole('button', {name:'关闭窗口', exact:true}).click()
  })
  await step('Saves the default import embedding mode from the compact sidebar', async () => {
    await withCompactSidebar(async () => {
      await page.getByRole('button', { name: '模型与设置', exact: true }).click({ timeout: 5000 })
      const dialog = page.getByRole('dialog', { name: '模型与设置' })
      const mode = dialog.getByRole('combobox', { name: '导入时默认语义索引', exact: true })
      await mode.waitFor({ timeout: 4000 })
      assert.equal(await mode.inputValue(), 'ask')
      await mode.selectOption('never')
      await dialog.getByRole('button', { name: '保存导入设置', exact: true }).click()
      await dialog.getByText('导入设置已保存。', { exact: true }).waitFor()
      await dialog.getByRole('button', { name: '关闭窗口', exact: true }).click()
    })
    const saved = await page.evaluate(() => window.notebook.request('GET', '/api/source-import-settings'))
    assert.equal(saved.default_embedding_option, 'never')
  })
  await step('Manages templates and previews pasted text through the desktop bridge without saving', async () => {
    await page.getByRole('button', { name: '管理分析模板', exact: true }).click({ timeout: 5000 })
    const dialog = page.getByRole('dialog', { name: '管理分析模板' })
    await dialog.getByRole('heading', { name: 'Dense Summary', exact: true }).waitFor()
    await dialog.getByRole('button', { name: '创建分析模板', exact: true }).click()
    await dialog.getByLabel('模板名称').fill('ui-transform')
    await dialog.getByLabel('显示标题').fill('桌面模板')
    await dialog.getByLabel('描述').fill('初始模板描述')
    await dialog.getByLabel('分析要求').fill('使用原样模板 {{ example }}。')
    await dialog.getByLabel('模板模型').selectOption(alternative.id)
    await dialog.getByLabel('添加资料时默认勾选').check()
    await dialog.getByRole('button', { name: '保存模板', exact: true }).click()
    await dialog.getByRole('button', { name: '编辑 桌面模板', exact: true }).click()
    await dialog.getByLabel('描述').fill('修改后的模板描述')
    await dialog.getByRole('button', { name: '保存模板', exact: true }).click()
    await dialog.getByText('修改后的模板描述', { exact: true }).waitFor()
    await dialog.getByRole('button', { name: '试运行 桌面模板', exact: true }).click()
    await dialog.getByLabel('试运行输入').fill('PLAYGROUND_ONLY_INPUT')
    await dialog.getByRole('button', { name: '运行试验', exact: true }).click()
    await dialog.getByRole('heading', { name: '临时结果' }).waitFor()
    assert.equal(provider.calls.at(-1).body.model, 'fixture-transform')
    assert.equal(provider.calls.at(-1).body.messages.at(-1).content, 'PLAYGROUND_ONLY_INPUT')
    assert.equal(await page.locator('.note-card').count(), 0)
    await dialog.getByRole('button', { name: '返回模板列表' }).click()
    await dialog.getByRole('button', { name: '删除 桌面模板', exact: true }).click()
    await dialog.getByRole('button', { name: '确认删除模板', exact: true }).click()
    await dialog.getByRole('heading', { name: '桌面模板', exact: true }).waitFor({ state: 'hidden' })
    await dialog.getByRole('button', { name: '关闭窗口', exact: true }).click()
  })
  await step('Imports a text source and scopes the chat to selected evidence',async()=>{
    await page.getByRole('button',{name:'添加资料',exact:true}).click()
    const dialog=page.getByRole('dialog')
    await dialog.getByRole('tab',{name:'粘贴文字'}).click()
    await dialog.getByPlaceholder('给资料取一个便于查找的名字').fill('抗体设计：实验验证与筛选')
    await dialog.locator('textarea').fill(primarySourceText)
    const modelCallsBefore = provider.calls.length
    await skipDefaultTemplate(dialog)
    await dialog.getByRole('button',{name:'添加资料',exact:true}).click()
    await dialog.waitFor({state:'hidden'})
    await page.getByRole('button', { name: '资料上下文：抗体设计：实验验证与筛选（全文）', exact: true }).waitFor()
    assert.equal(provider.calls.length, modelCallsBefore, 'unchecking the default sends no source text')
  })
  await step('Native file picker routes a real Markdown file through extraction and Rust persistence',async()=>{
    const filename=path.join(dataDir,'模型评估记录.md')
    await writeFile(filename,'# 模型评估记录\n\n验收示例：抗体设计应分别评价结构准确性、实验结合率和可开发性。BLI / SPR 用于实验验证。不同来源的证据不能混用。')
    await app.evaluate(({dialog},file)=>{dialog.showOpenDialog=async()=>({canceled:false,filePaths:[file]})},filename)
    await page.getByRole('button',{name:'添加资料',exact:true}).click()
    const dialog=page.getByRole('dialog')
    await dialog.getByRole('tab',{name:'上传文件'}).click()
    await skipDefaultTemplate(dialog)
    await dialog.getByRole('button',{name:/选择要添加的文件/}).click()
    await dialog.getByRole('button', { name: '添加资料', exact: true }).click()
    await page.getByRole('button', { name: '资料上下文：模型评估记录.md（全文）', exact: true }).waitFor()
    await dialog.waitFor({state:'hidden'})
  })
  await step('Electron utility process imports a real PDF and preserves the second page', async () => {
    const name = '双页研究资料.pdf'
    const filename = path.join(dataDir, name)
    await writeFile(filename, pdfFixture())
    await app.evaluate(({ dialog }, file) => { dialog.showOpenDialog = async () => ({ canceled: false, filePaths: [file] }) }, filename)
    await page.getByRole('button', { name: '添加资料', exact: true }).click()
    const dialog = page.getByRole('dialog')
    await skipDefaultTemplate(dialog)
    await dialog.getByRole('button', { name: /选择要添加的文件/ }).click()
    await dialog.getByRole('button', { name: '添加资料', exact: true }).click()
    try {
      await page.locator('.source-open').filter({ hasText: name }).click({ timeout: 4_000 })
    } catch (error) {
      throw new Error(await dialog.innerText({ timeout: 1_000 }).catch(() => error.message), { cause: error })
    }
    await dialog.getByText('第 2 页', { exact: true }).waitFor()
    await dialog.getByText(/研究备忘/).waitFor()
    await page.getByRole('button', { name: '关闭窗口', exact: true }).click()
  })

  await step('Retries a failed semantic index even if workspace refresh is unavailable', async () => {
    const action = page.getByRole('button', { name: '为 双页研究资料.pdf 建立语义索引', exact: true })
    const previous = provider.calls.filter(call => call.path.endsWith('/embeddings')).length
    failEmbedding = true
    try {
      await withoutWorkspaceRefresh(async () => {
        await action.click()
        const studio = page.getByRole('region', { name: '工作室' })
        await studio.getByText(/模型服务 HTTP 400/).waitFor({ timeout: 5_000 })
        failEmbedding = false
        await studio.getByRole('button', { name: '重试语义索引', exact: true }).click({ timeout: 5_000 })
        await studio.locator('.job-item.completed').filter({ hasText: '语义索引' }).waitFor({ timeout: 5_000 })
      })
      assert.equal(provider.calls.filter(call => call.path.endsWith('/embeddings')).length - previous, 2)
    } finally { failEmbedding = false }
  })

  await step('Answers via a configured provider, displays citations and opens their source text',async()=>{
    await page.getByRole('textbox',{name:'向资料提问'}).fill('抗体设计后，如何通过实验确认是否结合？')
    await page.getByRole('textbox',{name:'向资料提问'}).press('Enter')
    await page.getByRole('button',{name:/查看引用 1：/}).first().waitFor()
    await page.getByRole('button',{name:/查看引用 1：/}).first().click()
    await page.getByRole('dialog').waitFor()
    await page.getByRole('dialog').locator('.citation-context blockquote').waitFor()
    assert.match(await page.getByRole('dialog').locator('.citation-context blockquote').innerText(),/BLI|SPR/)
    await page.getByRole('button',{name:'关闭窗口',exact:true}).click()
  })
  await step('Saves an answer as an editable, persisted research note',async()=>{
    await page.getByRole('button',{name:'保存为笔记',exact:true}).first().click()
    const dialog=page.getByRole('dialog')
    await dialog.getByPlaceholder('笔记标题').fill('实验验证是设计闭环的关键')
    await dialog.getByRole('button',{name:'保存笔记',exact:true}).click()
    // The note card itself, not the new origin button that also names the note.
    await page.locator('.note-card').filter({ hasText: '实验验证是设计闭环的关键' }).waitFor()
  })
  await step('T08-A: the saved answer keeps its original answer and snapshots across a restart', async () => {
    // The note just saved from a committed answer must carry provenance, not a
    // flattened text appendix.
    const saved = await page.evaluate(async () => {
      const books = await window.notebook.request('GET', '/api/notebooks')
      const workspace = await window.notebook.request('GET', `/api/notebooks/${books[0].id}/workspace`)
      const note = workspace.notes.find(item => item.title === '实验验证是设计闭环的关键')
      if (!note) return null
      return window.notebook.request('GET', `/api/notes/${note.id}`)
    })
    assert.ok(saved, 'the saved note was not found')
    assert.equal(saved.kind, 'answer')
    assert.equal(saved.has_origin, true)
    assert.ok(saved.origin, 'a note saved from an answer must carry provenance')
    assert.ok(saved.origin.snapshots.length > 0, 'the original citations must be stored as snapshots')
    assert.equal(saved.origin.body_matches_original, true)
    // The list must stay lightweight.
    const listed = await page.evaluate(async id => {
      const books = await window.notebook.request('GET', '/api/notebooks')
      const workspace = await window.notebook.request('GET', `/api/notebooks/${books[0].id}/workspace`)
      return workspace.notes.find(item => item.id === id)
    }, saved.id)
    assert.equal(Object.hasOwn(listed, 'origin'), false, 'the workspace list must not carry provenance')

    // Restart the whole application and confirm the provenance survived.
    await app.close()
    app = await electron.launch({
      executablePath: require('electron'), args,
      env: electronEnv({ ON_DATA_DIR: dataDir, ON_TEST_PROFILE_DIR: path.join(dataDir, 'electron-test-profile'), ON_CORE_BIN: binary }),
      timeout: 30_000,
    })
    page = await app.firstWindow()
    page.setDefaultTimeout(15000)
    await page.getByRole('button', { name: '创建第一本笔记本' }).or(page.getByRole('heading', { name: /抗体设计/ })).first().waitFor()
    const reread = await page.evaluate(id => window.notebook.request('GET', `/api/notes/${id}`), saved.id)
    assert.equal(reread.id, saved.id)
    assert.equal(reread.origin.original_answer, saved.origin.original_answer)
    assert.deepEqual(reread.origin.snapshots, saved.origin.snapshots)
  })
  await step('T08-B: opening the current original is gated on the server-side check', async () => {
    // The saved note exposes its original answer and citations as a separate record.
    await page.getByRole('button', { name: /查看 .* 的原答与引用/ }).first().click()
    // The citation dialog stacks on top, so always address the topmost dialog.
    const top = () => page.getByRole('dialog').last()
    const originDialog = top()
    await originDialog.getByText('原回答', { exact: true }).first().waitFor()
    await originDialog.locator('.citation-chip').first().waitFor()
    // Clicking a citation shows the snapshot immediately and replays the check.
    await originDialog.locator('.citation-chip').first().click()
    const citationDialog = top()
    await citationDialog.getByRole('button', { name: '完成', exact: true }).waitFor()
    // The snapshot is readable without any verification.
    await citationDialog.getByRole('region', { name: '保存的证据摘录' }).locator('blockquote').waitFor()
    // The current-original button only exists once the server allows it.
    await citationDialog.getByText(/当前原文与回答时的引用逐字一致|当前原文与回答时的引用不同|当前资料不可访问/).waitFor()
    const canOpen = await citationDialog.getByRole('button', { name: /去当前段落|打开已核实原件/ }).count()
    const resolved = await page.evaluate(async () => {
      const books = await window.notebook.request('GET', '/api/notebooks')
      const workspace = await window.notebook.request('GET', `/api/notebooks/${books[0].id}/workspace`)
      const note = workspace.notes.find(item => item.has_origin)
      const detail = await window.notebook.request('GET', `/api/notes/${note.id}`)
      const label = detail.origin.snapshots[0].label
      return window.notebook.request('GET', `/api/notebooks/${books[0].id}/notes/${note.id}/citations/${label}/resolve`)
    })
    // The button must agree with the server, not with client-side state.
    assert.equal(canOpen > 0, resolved.open_current, `button ${canOpen} vs server ${resolved.open_current}`)
    // Opening a citation replaces the origin modal, so one close is enough.
    await citationDialog.getByRole('button', { name: '完成', exact: true }).click()
  })
  await step('T08-A: the saved note is reachable from the search entry', async () => {
    await page.getByRole('button', { name: '搜索资料', exact: true }).last().click()
    const dialog = page.getByRole('dialog')
    await dialog.getByRole('textbox', { name: '搜索关键词' }).fill('实验验证是设计闭环的关键')
    await dialog.getByRole('button', { name: '搜索', exact: true }).click()
    const noteHit = dialog.getByRole('button', { name: /实验验证是设计闭环的关键/ })
    await noteHit.getByText('笔记', { exact: true }).waitFor()
    await noteHit.click({ timeout: 5_000 })
    await dialog.getByRole('button', { name: '关闭窗口', exact: true }).click()
  })
  await step('T05-A/T05-B: the reader names the media kind, explains a failed track, and only a caption offers jumps', async () => {
    // Three media sources prepared through the API, then read through the real reader.
    const prepared = await page.evaluate(async () => {
      const books = await window.notebook.request('GET', '/api/notebooks')
      const book = books[0]
      const made = []
      for (const [kind, url] of [['caption', 'https://example.org/with-captions'], ['description', 'https://example.org/only-description'], ['note', 'https://example.org/caption-failed']]) {
        const source = await window.notebook.request('POST', '/api/sources', {
          notebook_id: book.id, title: `视频 ${kind}`, kind: 'web', url, content: '正文。',
        })
        made.push({ id: source.id, kind })
      }
      return { book: book.id, made }
    })
    // The cues are set through the core's own store so the reader sees real timings.
    const db = new DatabaseSync(path.join(dataDir, 'notebook.sqlite3'))
    try {
      const caption = prepared.made.find(item => item.kind === 'caption')
      db.prepare('UPDATE sources SET media_kind=?, media_cues=? WHERE id=?').run(
        'caption',
        JSON.stringify([{ start_ms: 1000, end_ms: 3000, text: '第一句。' }, { start_ms: 4000, end_ms: 6000, text: '第二句。' }]),
        caption.id,
      )
      const description = prepared.made.find(item => item.kind === 'description')
      db.prepare('UPDATE sources SET media_kind=?, media_cues=? WHERE id=?').run('description', null, description.id)
      // A description that stands in for a caption track that failed says so.
      const note = prepared.made.find(item => item.kind === 'note')
      db.prepare('UPDATE sources SET media_kind=?, media_cues=?, media_note=? WHERE id=?').run(
        'description', null, '字幕轨下载失败（地址可能已失效）；正文为视频简介，不是完整转写。', note.id,
      )
    } finally { db.close() }
    await page.reload()
    page = await app.firstWindow()
    page.setDefaultTimeout(15000)
    await page.getByRole('heading', { name: /抗体设计/ }).or(page.getByRole('button', { name: '创建第一本笔记本' })).first().waitFor()

    for (const [kind, label] of [['caption', '视频字幕'], ['description', '视频简介'], ['note', '视频简介']]) {
      const item = prepared.made.find(entry => entry.kind === kind)
      await page.locator('.source-open').filter({ hasText: `视频 ${kind}` }).first().click()
      const dialog = page.getByRole('dialog')
      await dialog.getByTestId('media-kind').waitFor()
      assert.equal(await dialog.getByTestId('media-kind').innerText(), label)
      if (kind === 'caption') {
        // Real timings, so a per-sentence jump is offered.
        assert.equal(await dialog.getByTestId('media-cue').count(), 2)
        assert.equal(await dialog.getByTestId('media-no-jump').count(), 0)
        assert.equal(await dialog.getByTestId('media-note').count(), 0)
      } else if (kind === 'description') {
        // No timings and no explanation, so the plain no-track hint shows.
        assert.equal(await dialog.getByTestId('media-cue').count(), 0)
        await dialog.getByTestId('media-no-jump').waitFor()
        assert.equal(await dialog.getByTestId('media-note').count(), 0)
      } else {
        // The track failed, so the reader shows why instead of claiming there was none.
        assert.equal(await dialog.getByTestId('media-cue').count(), 0)
        assert.equal(await dialog.getByTestId('media-no-jump').count(), 0, 'an explained fallback must not claim there was no track')
        await dialog.getByTestId('media-note').waitFor()
        assert.ok((await dialog.getByTestId('media-note').innerText()).includes('字幕轨下载失败'))
      }
      await dialog.getByRole('button', { name: '关闭窗口', exact: true }).click()
      assert.equal(item.kind, kind)
    }
  })
  await step('Searches actual notebook content and returns a source fragment',async()=>{
    await page.getByRole('button',{name:'搜索资料',exact:true}).last().click()
    const dialog=page.getByRole('dialog')
    await dialog.getByRole('textbox',{name:'搜索关键词'}).fill('抗体 实验')
    await dialog.getByRole('button',{name:'搜索',exact:true}).click()
    await dialog.locator('.search-result').first().waitFor()
    await dialog.locator('.search-result').getByText('资料片段', { exact: true }).first().waitFor()
    await dialog.getByRole('button',{name:'关闭窗口',exact:true}).click()
  })
  await step('Finds a note, opts it into chat, and opens its unchanged citation snapshot after editing', async () => {
    const title = '潮位预算笔记'
    const original = 'UI_NOTE_ONLY_38 潮位预算使用连续三天的读数。'
    await page.getByRole('region', { name: '工作室' }).getByRole('button', { name: '新建', exact: true }).click()
    await page.getByPlaceholder('笔记标题').fill(title)
    await page.getByRole('textbox', { name: '笔记正文' }).fill(original)
    await page.getByRole('button', { name: '保存笔记', exact: true }).click()
    await page.getByRole('dialog').waitFor({ state: 'hidden' })

    await page.getByRole('button', { name: '搜索资料', exact: true }).last().click()
    await page.getByRole('textbox', { name: '搜索关键词' }).fill('UI_NOTE_ONLY_38')
    await page.getByRole('dialog').getByRole('button', { name: '搜索', exact: true }).click()
    const noteHit = page.getByRole('dialog').getByRole('button', { name: /潮位预算笔记/ })
    await noteHit.getByText('笔记', { exact: true }).waitFor()
    await noteHit.click({ timeout: 5_000 })
    assert.equal(await page.getByRole('textbox', { name: '笔记正文' }).inputValue(), original)
    await page.getByRole('button', { name: '关闭窗口', exact: true }).click()

    await page.getByRole('combobox', { name: '批量设置资料上下文' }).selectOption('excluded')
    const selection = page.getByRole('checkbox', { name: `将笔记 ${title} 加入对话`, exact: true })
    assert.equal(await selection.isChecked(), false, 'notes must be excluded by default')
    await selection.check()
    await page.getByRole('button', { name: '新建对话', exact: true }).click()
    await page.getByRole('textbox', { name: '向资料提问' }).fill('潮位预算如何记录？')
    await page.getByRole('button', { name: '发送问题', exact: true }).click()
    const reference = page.getByRole('button', { name: `查看引用 1：${title}`, exact: true })
    await reference.click()
    const snapshot = page.getByRole('dialog').locator('.citation-context blockquote')
    assert.equal(await snapshot.innerText(), original)
    assert(provider.calls.some(call => call.body.messages?.some(message => message.content.includes(original))))
    await page.getByRole('button', { name: '打开当前笔记', exact: true }).click()
    await page.getByRole('textbox', { name: '笔记正文' }).fill('当前笔记使用七天的读数。')
    await page.getByRole('button', { name: '保存笔记', exact: true }).click()
    await page.getByRole('dialog').waitFor({ state: 'hidden' })
    await reference.click()
    assert.equal(await snapshot.innerText(), original)
    await page.getByRole('button', { name: '关闭窗口', exact: true }).click()
  })

  await step('Copies an insight once even if the workspace refresh fails', async () => {
    await page.locator('.source-open').filter({ hasText: '模型评估记录.md' }).click()
    const dialog = page.getByRole('dialog')
    await dialog.getByRole('button', { name: '洞见', exact: true }).click({ timeout: 5_000 })
    await dialog.getByRole('button', { name: '生成洞见', exact: true }).click()
    await dialog.locator('summary').filter({ hasText: '摘要' }).click({ timeout: 12_000 })
    await dialog.getByRole('heading', { name: '观察摘要', exact: true }).waitFor()
    await withoutWorkspaceRefresh(async () => {
      await dialog.getByRole('button', { name: '保存为笔记', exact: true }).click()
      await dialog.getByText('已保存到当前笔记本。', { exact: true }).waitFor()
      await page.locator('.notes-list .note-card').filter({ hasText: '观察摘要' }).waitFor({ timeout: 5_000 })
      assert.equal(await dialog.getByRole('alert').count(), 0)
    })
    await dialog.getByRole('button', { name: '删除洞见', exact: true }).click()
    await dialog.getByRole('button', { name: '确认删除洞见', exact: true }).click()
    await dialog.getByText('这份资料还没有洞见。', { exact: true }).waitFor()
    await dialog.getByRole('button', { name: '关闭窗口', exact: true }).click()
    await page.locator('.notes-list .note-card').filter({ hasText: '观察摘要' }).waitFor()
  })


  await step('Tracks an accepted insight across reopening and cancels it despite workspace refresh failure', async () => {
    const source = page.locator('.source-open').filter({ hasText: '双页研究资料.pdf' })
    await source.click()
    const dialog = page.getByRole('dialog')
    await dialog.getByRole('button', { name: '洞见', exact: true }).click()
    pausedInsight = Promise.withResolvers()
    try {
      await withoutWorkspaceRefresh(async () => {
        await dialog.getByRole('button', { name: '生成洞见', exact: true }).click()
        const cancel = dialog.getByRole('button', { name: '取消洞见任务', exact: true })
        await cancel.waitFor({ timeout: 5_000 })
        await dialog.getByText('正在生成洞见…', { exact: true }).waitFor({ timeout: 5_000 })
        await dialog.getByRole('button', { name: '关闭窗口', exact: true }).click()
        await source.click()
        await dialog.getByRole('button', { name: '洞见', exact: true }).click()
        await cancel.waitFor({ timeout: 5_000 })
        await cancel.click()
        await dialog.getByText('洞见任务已取消。', { exact: true }).waitFor({ timeout: 5_000 })
        assert.equal(await dialog.locator('summary').count(), 0)
      })
    } finally { pausedInsight.resolve(); pausedInsight = undefined }
    await dialog.getByRole('button', { name: '关闭窗口', exact: true }).click()
  })

  await step('Opts into insight text search and opens the exact original under its owning source', async () => {
    const sourceTitle = '模型评估记录.md'
    const originalTail = '仅原洞见显示：此处记录完整复核条件。'
    const dialog = page.getByRole('dialog')
    const close = () => dialog.getByRole('button', { name: '关闭窗口', exact: true }).click()
    async function generate(title, heading, count, tail = '') {
      await page.locator('.source-open').filter({ hasText: title }).click()
      await dialog.getByRole('button', { name: '洞见', exact: true }).click()
      nextInsightBody = `## ${heading}\nUI_INSIGHT_SHARED_74${tail}`
      try {
        await dialog.getByRole('button', { name: '生成洞见', exact: true }).click()
        await dialog.locator('summary').nth(count - 1).waitFor()
      } finally { nextInsightBody = undefined }
      await close()
    }
    await generate(sourceTitle, '被检索的原洞见', 1, `\n\n${'background '.repeat(170)}\n\n${originalTail}`)
    await generate(sourceTitle, '同一资料的另一条洞见', 2)
    await generate('双页研究资料.pdf', '未选资料的同名洞见', 1)

    await page.getByRole('button', { name: `资料上下文：${sourceTitle}（排除）`, exact: true }).click()
    await page.getByRole('button', { name: '搜索资料', exact: true }).last().click()
    assert.equal(await dialog.getByRole('checkbox', { name: /仅搜索已选资料/ }).isChecked(), true)
    assert.equal(await dialog.getByRole('checkbox', { name: '包含笔记', exact: true }).isChecked(), true)
    const optIn = dialog.getByRole('checkbox', { name: /包含洞见/ })
    await optIn.waitFor({ timeout: 5_000 })
    assert.equal(await optIn.isChecked(), false)
    const search = dialog.getByRole('button', { name: '搜索', exact: true })
    await dialog.getByRole('textbox', { name: '搜索关键词' }).fill('UI_INSIGHT_SHARED_74')
    await search.click()
    await dialog.getByRole('heading', { name: /没有找到相关/ }).waitFor()
    await optIn.check()
    assert.equal(await dialog.getByRole('combobox', { name: '检索方式' }).inputValue(), 'text')
    await search.click()
    const result = dialog.getByRole('button', { name: /被检索的原洞见/ })
    await result.waitFor()
    assert.match(await result.innerText(), /洞见/)
    assert((await result.innerText()).includes(sourceTitle))
    assert(!(await result.innerText()).includes(originalTail))
    assert.equal(await dialog.locator('.search-result').count(), 2)
    await result.click()
    await dialog.getByRole('heading', { name: sourceTitle, exact: true }).waitFor()
    assert.equal(await dialog.getByRole('button', { name: '洞见', exact: true }).getAttribute('aria-pressed'), 'true')
    await dialog.getByRole('heading', { name: '被检索的原洞见', exact: true }).waitFor()
    await dialog.getByText(originalTail, { exact: true }).waitFor()
    assert.equal(await dialog.locator('details[open]').count(), 1)
    assert.equal(await dialog.getByRole('heading', { name: '同一资料的另一条洞见', exact: true }).isVisible(), false)
    await close()
  })

  await step('Controls per-source and bulk context and opens a persistent insight citation', async () => {
    const title = '模型评估记录.md'
    const pdf = '双页研究资料.pdf'
    const plain = '抗体设计：实验验证与筛选'
    const level = (source, context) => page.getByRole('button', { name: `资料上下文：${source}（${context}）`, exact: true })
    await page.reload()
    const bulk = page.getByRole('combobox', { name: '批量设置资料上下文' })
    await bulk.waitFor({ timeout: 4_000 })
    await level(title, '仅洞见').waitFor()
    await level(plain, '全文').waitFor()
    await bulk.selectOption('excluded')
    await level(plain, '排除').waitFor()
    assert.equal(await page.getByRole('button', { name: '发送问题', exact: true }).isDisabled(), true)
    await bulk.selectOption('full')
    await level(title, '全文').waitFor()
    await bulk.selectOption('insights')
    await level(plain, '排除').waitFor()
    await level(pdf, '仅洞见').click()
    await level(pdf, '全文').click()
    await level(pdf, '排除').waitFor()

    await page.getByRole('button', { name: '新建对话', exact: true }).click()
    await page.getByRole('textbox', { name: '向资料提问' }).fill('请仅根据洞见回答。')
    await page.getByRole('button', { name: '发送问题', exact: true }).click()
    const ref = page.getByRole('button', { name: /查看引用 1：.*摘要/ })
    await ref.click()
    const prompt = provider.calls.at(-1).body.messages.at(-1).content
    assert.match(prompt, /UI_INSIGHT_SHARED_74/)
    assert(!prompt.includes('不同来源的证据不能混用') && !prompt.includes('未选资料的同名洞见') && !prompt.includes('结构预测给出候选构象'))
    const dialog = page.getByRole('dialog')
    const snapshot = dialog.locator('.citation-context blockquote')
    const original = await snapshot.innerText()
    assert.match(original, /UI_INSIGHT_SHARED_74/)
    await dialog.getByRole('button', { name: '打开当前洞见', exact: true }).click()
    const current = dialog.locator('details[open]')
    await current.getByText(/UI_INSIGHT_SHARED_74/).waitFor()
    await current.getByRole('button', { name: '删除洞见', exact: true }).click()
    await current.getByRole('button', { name: '确认删除洞见', exact: true }).click()
    await current.waitFor({ state: 'detached' })
    await dialog.getByRole('button', { name: '关闭窗口', exact: true }).click()
    await ref.click()
    await dialog.getByText('当前洞见不可用', { exact: false }).waitFor()
    assert.equal(await snapshot.innerText(), original)
    await dialog.getByRole('button', { name: '关闭窗口', exact: true }).click()
  })

  await step('Does not silently send an excluded source again when the same source is relinked', async () => {
    const title = '抗体设计：实验验证与筛选'
    const excluded = page.getByRole('button', { name: `资料上下文：${title}（排除）`, exact: true })
    await excluded.waitFor()
    await page.locator('.source-open').filter({ hasText: title }).hover()
    await page.getByRole('button', { name: `移除资料 ${title}`, exact: true }).click()
    const dialog = page.getByRole('dialog')
    await dialog.getByRole('button', { name: '确认移出', exact: true }).click()
    await excluded.waitFor({ state: 'detached' })
    await dialog.waitFor({ state: 'hidden' })
    await page.getByRole('button', { name: '添加资料', exact: true }).click()
    await dialog.getByRole('tab', { name: '粘贴文字' }).click()
    await dialog.getByPlaceholder('给资料取一个便于查找的名字').fill(title)
    await dialog.locator('textarea').fill(primarySourceText)
    await skipDefaultTemplate(dialog)
    await dialog.getByRole('button', { name: '添加资料', exact: true }).click()
    await dialog.waitFor({ state: 'hidden' })
    await excluded.waitFor({ timeout: 4_000 })
  })

  await step('Manages independent source chats and reopens their truncated evidence snapshot', async () => {
    const title = '资料对话验收文档'
    await page.getByRole('button', { name: '添加资料', exact: true }).click()
    const dialog = page.getByRole('dialog')
    await dialog.getByRole('tab', { name: '粘贴文字' }).click()
    await dialog.getByPlaceholder('给资料取一个便于查找的名字').fill(title)
    await dialog.locator('textarea').fill(`CHAT_UI_ONLY ${'验收原文🌊'.repeat(900)} CHAT_UI_END_NOT_SENT`)
    await skipDefaultTemplate(dialog)
    await dialog.getByRole('button', { name: '添加资料', exact: true }).click()
    await dialog.waitFor({ state: 'hidden' })
    const source = page.locator('.source-open').filter({ hasText: title })
    await source.click()
    await dialog.getByRole('button', { name: '资料对话', exact: true }).click({ timeout: 5_000 })
    const question = dialog.getByRole('textbox', { name: '向这份资料提问' })
    await question.fill('第一次资料问题？')
    await dialog.getByRole('button', { name: '发送资料问题', exact: true }).click()
    await dialog.getByText('上下文已按模型预算截断。', { exact: true }).waitFor()
    const payload = provider.calls.at(-1).body.messages.at(-1).content
    assert.match(payload, /CHAT_UI_ONLY/)
    assert.doesNotMatch(payload, /CHAT_UI_END_NOT_SENT|不同来源的证据不能混用/)
    const reference = dialog.getByRole('button', { name: `查看引用 1：${title}`, exact: true })
    await reference.click()
    const snapshot = dialog.locator('.source-chat-citation blockquote')
    await snapshot.waitFor()
    assert.match(await snapshot.textContent(), /CHAT_UI_ONLY/)
    assert.doesNotMatch(await snapshot.textContent(), /CHAT_UI_END_NOT_SENT/)
    await dialog.getByRole('button', { name: '查看完整原文', exact: true }).click()
    await dialog.getByRole('button', { name: '全文', exact: true, pressed: true }).waitFor()
    const close = dialog.getByRole('button', { name: '关闭窗口', exact: true })
    await close.focus()
    await page.keyboard.press('Shift+Tab')
    assert.equal(await dialog.getByRole('button', { name: '资料对话', exact: true }).evaluate(node => node === document.activeElement), true)
    await dialog.getByRole('button', { name: '资料对话', exact: true }).click()
    await dialog.getByRole('button', { name: '关闭引用', exact: true }).click()
    await dialog.getByRole('button', { name: '重命名资料会话', exact: true }).click()
    await dialog.getByRole('textbox', { name: '资料会话名称' }).fill('已保存的问答')
    await dialog.getByRole('button', { name: '保存会话名称', exact: true }).click()
    await dialog.getByRole('button', { name: '新建资料会话', exact: true }).click()
    const select = dialog.getByRole('combobox', { name: '资料会话', exact: true })
    await dialog.getByText('这段会话还没有问答。', { exact: true }).waitFor()
    await select.selectOption({ label: '已保存的问答' })
    await reference.waitFor()
    await dialog.getByRole('button', { name: '关闭窗口', exact: true }).click()
    await source.click()
    await dialog.getByRole('button', { name: '资料对话', exact: true }).click()
    await select.selectOption({ label: '新资料对话' })
    await dialog.getByRole('button', { name: '删除资料会话', exact: true }).click()
    await dialog.getByRole('button', { name: '确认删除资料会话', exact: true }).click()
    await reference.waitFor()
    assert.equal(await select.locator('option').count(), 1)
    await dialog.getByRole('button', { name: '关闭窗口', exact: true }).click()
  })

  await step('Applies preselected and additional templates to each imported file as source-only insights', async () => {
    const markers = ['P04_BATCH_A_ONLY', 'P04_BATCH_B_ONLY']
    const files = await Promise.all(markers.map(async marker => {
      const file = path.join(dataDir, `${marker}.txt`)
      await writeFile(file, `Isolated import guidance: ${marker}.`)
      return file
    }))
    await app.evaluate(({ dialog }, filePaths) => { dialog.showOpenDialog = async () => ({ canceled: false, filePaths }) }, files)
    await page.getByRole('button', { name: '添加资料', exact: true }).click()
    const dialog = page.getByRole('dialog')
    await dialog.getByRole('button', { name: '处理选项', exact: true }).click()
    const dense = dialog.getByRole('checkbox', { name: 'Dense Summary', exact: true })
    await dense.waitFor({ timeout: 5000 })
    assert.equal(await dense.isChecked(), true)
    await dialog.getByRole('checkbox', { name: 'Key Insights', exact: true }).check()
    const previousCalls = provider.calls.length
    const previousNotes = await page.locator('.note-card').count()
    await dialog.getByRole('button', { name: '资料内容', exact: true }).click()
    await dialog.getByRole('button', { name: /选择要添加的文件/ }).click()
    await dialog.getByRole('button', { name: '添加资料', exact: true }).click()
    await dialog.getByText('已完成 2/2 份 · 处理中 0 · 失败 0', { exact: true }).waitFor()
    await dialog.getByRole('button', { name: '关闭', exact: true }).click()
    await dialog.waitFor({ state: 'hidden' })
    for (const marker of markers) {
      await page.locator('.source-open').filter({ hasText: `${marker}.txt` }).click()
      await dialog.getByRole('button', { name: '洞见', exact: true }).click()
      for (const title of ['Dense Summary', 'Key Insights']) await dialog.locator('summary strong').getByText(title, { exact: true }).waitFor()
      await dialog.getByRole('button', { name: '关闭窗口' }).click()
    }
    const calls = provider.calls.slice(previousCalls)
    assert.equal(calls.length, 4)
    for (const marker of markers) {
      const matching = calls.filter(call => call.body.messages.at(-1).content.includes(marker))
      assert.equal(matching.length, 2)
      assert(matching.every(call => !call.body.messages.at(-1).content.includes(markers.find(other => other !== marker))))
    }
    assert.equal(await page.locator('.note-card').count(), previousNotes)
  })

  await step('Manages library-only and shared sources through the real desktop bridge', async () => {
    const title = 'P05 独立资料生命周期'
    const originalBook = await page.locator('.notebook-nav-item.active').getAttribute('title')
    const second = 'P05 第二笔记本'
    const window = await app.browserWindow(page)
    const [width, height] = await window.evaluate(win => win.getContentSize())
    try {
      await resizeWindow(app, page, 1100, height)
      await page.waitForFunction(() => matchMedia('(max-width: 1190px)').matches, null, { timeout: 15000 })
      await page.getByRole('button', { name: '新建笔记本', exact: true }).click({ timeout: 5000 })
    } finally {
      await resizeWindow(app, page, width, height)
    }
    const dialog = page.getByRole('dialog')
    await dialog.getByRole('textbox').first().fill(second)
    await dialog.getByRole('button', { name: '创建笔记本', exact: true }).click()
    await page.getByRole('heading', { name: second, exact: true }).waitFor()
    await page.getByRole('button', { name: '打开全局资料库', exact: true }).click({ timeout: 5000 })
    await page.getByRole('heading', { name: '全局资料库', exact: true }).waitFor()
    await page.getByRole('button', { name: '添加资料', exact: true }).click()
    await dialog.getByRole('tab', { name: '粘贴文字' }).click()
    await dialog.getByPlaceholder('给资料取一个便于查找的名字').fill(title)
    await dialog.getByRole('textbox', { name: '文字内容' }).fill('Library fixture with a unique result.')
    await skipDefaultTemplate(dialog)
    await dialog.getByRole('button', { name: '添加资料', exact: true }).click()
    await dialog.waitFor({ state: 'hidden' })
    await page.getByRole('combobox', { name: '筛选笔记本' }).selectOption('unlinked')
    await page.getByRole('textbox', { name: '搜索全局资料' }).fill('unique result')
    const row = page.getByRole('article', { name: title })
    await row.waitFor()
    await row.getByRole('button', { name: '编辑元数据' }).click()
    await dialog.getByRole('textbox', { name: '主题' }).fill('P05 主题')
    await dialog.getByRole('button', { name: '保存元数据' }).click()
    await row.getByText('P05 主题', { exact: true }).waitFor()
    await row.getByRole('button', { name: '添加到笔记本' }).click()
    await dialog.getByRole('checkbox', { name: originalBook, exact: true }).check()
    await dialog.getByRole('checkbox', { name: second, exact: true }).check()
    await dialog.getByRole('button', { name: '确认添加', exact: true }).click()
    await row.waitFor({ state: 'hidden' })
    await page.locator('.notebook-nav-item').filter({ hasText: second }).click()
    await page.getByRole('button', { name: `移除资料 ${title}`, exact: true }).click()
    await dialog.getByRole('button', { name: '确认移出' }).click()
    await page.getByRole('button', { name: '打开全局资料库', exact: true }).click()
    await page.getByRole('textbox', { name: '搜索全局资料' }).fill('P05 主题')
    await row.getByText(originalBook, { exact: true }).waitFor()
    assert.equal(await row.getByText(second, { exact: true }).count(), 0)
    await row.getByRole('button', { name: '全局删除' }).click()
    await dialog.getByText(/无法撤销/).waitFor()
    await dialog.getByRole('button', { name: '取消', exact: true }).click()
    await row.waitFor()
    await row.getByRole('button', { name: '全局删除' }).click()
    await dialog.getByRole('button', { name: '确认全局删除' }).click()
    await row.waitFor({ state: 'hidden' })
    await page.getByRole('heading', { name: '全局资料库', exact: true }).waitFor()
  })

  await step('Keeps two same-text PDF originals separate, then reclaims one on global deletion without losing the citation or user files', async () => {
    const title = '双页研究资料.pdf'
    const newTitle = 'same-extraction.pdf'
    const second = 'P05 第二笔记本'
    const original = path.join(dataDir, title)
    const alternative = path.join(dataDir, newTitle)
    const alternateBytes = Buffer.concat([pdfFixture(), Buffer.from('\n% alternate original with the same extracted pages\n')])
    await writeFile(alternative, alternateBytes)
    await app.evaluate(({ dialog }, file) => { dialog.showOpenDialog = async () => ({ canceled: false, filePaths: [file] }) }, alternative)
    await page.getByRole('button', { name: '添加资料', exact: true }).click()
    const dialog = page.getByRole('dialog')
    await skipDefaultTemplate(dialog)
    await dialog.getByRole('button', { name: /选择要添加的文件/ }).click()
    await dialog.getByRole('button', { name: '添加资料', exact: true }).click()
    await dialog.waitFor({ state: 'hidden' })
    await page.getByRole('textbox', { name: '搜索全局资料' }).fill(title)
    await page.getByRole('combobox', { name: '筛选资料类型' }).selectOption('pdf')
    const list = await page.evaluate(async () => (await window.notebook.request('GET', '/api/sources?kind=pdf')).items)
    // T03-A: identical extracted text is no longer enough to merge two files.
    // Different original bytes must stay two sources, each with its own copy.
    assert.equal(list.length, 2)
    const before = list.find(item => item.title === title)
    const added = list.find(item => item.title === newTitle)
    assert.ok(before && added, JSON.stringify(list.map(item => item.title)))
    assert.notEqual(before.id, added.id)
    assert.equal(before.content_hash, added.content_hash, 'same text keeps the same public body hash')
    const copy = path.join(dataDir, 'assets', `${added.id}.pdf`)
    const keptCopy = path.join(dataDir, 'assets', `${before.id}.pdf`)
    assert.deepEqual(await readFile(copy), await readFile(alternative))
    assert.deepEqual(await readFile(keptCopy), await readFile(original))
    await page.getByRole('textbox', { name: '搜索全局资料' }).fill(newTitle)
    const row = page.getByRole('article', { name: newTitle })
    await row.getByRole('button', { name: '添加到笔记本' }).click()
    await dialog.getByRole('checkbox', { name: second, exact: true }).check()
    await dialog.getByRole('button', { name: '确认添加' }).click()
    await dialog.waitFor({ state: 'hidden' })
    const secondBook = page.locator('.notebook-nav-item').filter({ hasText: second })
    await secondBook.click()
    await page.locator('.source-open').getByText(newTitle, { exact: true }).waitFor()
    await page.getByRole('combobox', { name: '批量设置资料上下文' }).selectOption('full')
    await page.getByRole('textbox', { name: '向资料提问' }).fill('请引用这份 PDF 的原文。')
    await page.getByRole('button', { name: '发送问题', exact: true }).click()
    const bookmark = page.locator('.citation-chip').filter({ hasText: newTitle })
    await bookmark.waitFor()
    await page.getByRole('button', { name: '打开全局资料库', exact: true }).click()
    await page.getByRole('textbox', { name: '搜索全局资料' }).fill(newTitle)
    await row.getByRole('button', { name: '全局删除' }).click()
    await dialog.getByRole('button', { name: '确认全局删除' }).click()
    await row.waitFor({ state: 'hidden' })
    await assert.rejects(readFile(copy), { code: 'ENOENT' })
    // Deleting one original must not touch the other managed copy or either user file.
    assert.deepEqual(await readFile(keptCopy), await readFile(original))
    assert.deepEqual(await readFile(original), pdfFixture())
    assert.deepEqual(await readFile(alternative), alternateBytes)
    await secondBook.click()
    await bookmark.click()
    await dialog.getByText('资料引用快照', { exact: true }).waitFor()
    await dialog.locator('blockquote').waitFor()
    await dialog.getByRole('button', { name: '关闭窗口' }).click()
  })

  await step('Reopens and retries a failed web refresh receipt while the saved copy stays readable', async () => {
    const title = 'P05 网页缓存验收'
    const text = 'Previous local web text remains readable.'
    const before = provider.calls.length
    await page.evaluate(({ title, text }) => window.notebook.request('POST', '/api/sources', {
      title, kind: 'web', content: text, url: 'http://127.0.0.1:9/'
    }), { title, text })
    const window = await app.browserWindow(page)
    const [width, height] = await window.evaluate(win => win.getContentSize())
    try {
      await resizeWindow(app, page, 1000, height)
      await page.getByRole('button', { name: '打开全局资料库', exact: true }).click()
      await page.getByRole('textbox', { name: '搜索全局资料' }).fill(title)
      const row = page.getByRole('article', { name: title })
      await row.getByRole('button', { name: '重新处理链接' }).click()
      const dialog = page.getByRole('dialog')
      await dialog.getByRole('button', { name: '确认重新处理', exact: true }).click()
      await dialog.getByText(/不能访问本机或内网/).waitFor()
      await dialog.getByRole('button', { name: '关闭窗口', exact: true }).click()
      await row.getByRole('button', { name: '重新处理链接' }).click()
      await dialog.getByRole('alert').filter({ hasText: '内网地址' }).waitFor()
      const retry = dialog.getByRole('button', { name: '重试网页刷新', exact: true })
      await retry.click()
      await dialog.getByRole('alert').filter({ hasText: '内网地址' }).waitFor()
      await dialog.getByRole('button', { name: '关闭窗口', exact: true }).click()
      await row.getByRole('button', { name: title, exact: true }).click()
      await dialog.getByText(text, { exact: true }).waitFor()
      await dialog.getByRole('button', { name: '关闭窗口' }).click()
      assert(await page.locator('.source-library').evaluate(el => el.scrollWidth <= el.clientWidth))
      assert.equal(provider.calls.length, before, 'public web refresh does not call a model')
    } finally {
      await resizeWindow(app, page, width, height)
    }
  })

  await step('Publishes only successful files, reopens receipts, and retries the failed file into two selected notebooks', async () => {
    const firstBook = '抗体设计 · 文献研究', secondBook = 'P05 第二笔记本'
    const firstName = 'P07-success.txt', secondName = 'P07-retry.md'
    const files = [path.join(dataDir, firstName), path.join(dataDir, secondName)]
    await writeFile(files[0], 'P07_SUCCESS_ITEM_ONLY')
    await writeFile(files[1], '# P07_RETRY_ITEM_ONLY')
    await app.evaluate(({ dialog }, filePaths) => { dialog.showOpenDialog = async () => ({ canceled: false, filePaths }) }, files)
    await page.locator('.notebook-nav-item').filter({ hasText: firstBook }).click()
    await page.getByRole('heading', { name: firstBook, exact: true }).waitFor()
    const dialog = page.getByRole('dialog')
    await page.getByRole('button', { name: '模型与设置', exact: true }).click()
    const setting = dialog.getByRole('combobox', { name: '导入时默认语义索引', exact: true })
    assert.equal(await setting.inputValue(), 'never')
    await setting.selectOption('ask')
    await dialog.getByRole('button', { name: '保存导入设置', exact: true }).click()
    await dialog.getByText('导入设置已保存。', { exact: true }).waitFor()
    await dialog.getByRole('button', { name: '关闭窗口', exact: true }).click()
    await page.getByRole('button', { name: '添加资料', exact: true }).click()
    await dialog.getByRole('button', { name: /选择要添加的文件/ }).click()
    await dialog.getByText('已选择 2 个文件', { exact: true }).waitFor()
    assert.equal(await dialog.getByPlaceholder('给资料取一个便于查找的名字').count(), 0)
    await dialog.getByRole('button', { name: '下一步', exact: true }).click()
    assert.equal(await dialog.getByRole('checkbox', { name: firstBook, exact: true }).isChecked(), true)
    const secondTarget = dialog.getByRole('checkbox', { name: secondBook, exact: true })
    assert.equal(await secondTarget.isChecked(), false)
    await secondTarget.check()
    await dialog.getByRole('button', { name: '下一步', exact: true }).click()
    assert.equal(await dialog.getByRole('checkbox', { name: 'Dense Summary', exact: true }).isChecked(), true)
    assert.equal(await dialog.getByRole('checkbox', { name: '启用语义索引', exact: true }).isChecked(), true)
    rejectImport = true
    const firstCall = provider.calls.length
    try {
      await dialog.getByRole('button', { name: '添加资料', exact: true }).click()
      const failed = dialog.getByRole('listitem', { name: secondName, exact: true })
      await failed.getByText(/模型服务 HTTP 400/).waitFor()
      await dialog.getByText('已完成 1/2 份 · 处理中 0 · 失败 1', { exact: true }).waitFor()
      const sources = await page.evaluate(async () => (await window.notebook.request('GET', '/api/sources')).items)
      assert.equal(sources.some(source => source.title === firstName), true)
      assert.equal(sources.some(source => source.title === secondName), false)
      assert.equal(provider.calls.slice(firstCall).length, 4, 'no automatic replay after the failed index')
      await dialog.getByRole('button', { name: '关闭', exact: true }).click()
      await page.getByRole('button', { name: '导入记录', exact: true }).click()
      await failed.getByText(/模型服务 HTTP 400/).waitFor()
      rejectImport = false
      await failed.getByRole('button', { name: '重试', exact: true }).click()
      await failed.getByRole('button', { name: '查看资料', exact: true }).waitFor()
      const shared = await page.evaluate(async ({ firstName, secondName }) => {
        const known = await window.notebook.request('GET', '/api/notebooks')
        return (await window.notebook.request('GET', '/api/sources')).items.filter(s => [firstName, secondName].includes(s.title))
          .map(s => ({ title: s.title, books: s.notebook_ids.map(id => known.find(b => b.id === id).name).sort(), insights: s.insight_count }))
      }, { firstName, secondName })
      assert.deepEqual(shared.map(source => [source.books, source.insights]), Array(2).fill([[firstBook, secondBook].sort(), 1]))
      assert.equal(provider.calls.slice(firstCall).length, 6, 'retry must only resubmit the failed file')
      await dialog.getByRole('button', { name: '关闭窗口', exact: true }).click()
    } finally { rejectImport = false }
  })

  await step('Parses multiple link lines and shows a separate failure receipt for each', async () => {
    await page.getByRole('button', { name: '添加资料', exact: true }).click()
    const dialog = page.getByRole('dialog')
    await dialog.getByRole('tab', { name: '网页链接', exact: true }).click()
    await dialog.getByRole('textbox', { name: /网页地址/ }).fill('http://127.0.0.1/test-a\n\nhttp://127.0.0.1/test-b\n')
    await skipDefaultTemplate(dialog)
    await dialog.getByRole('button', { name: '处理选项', exact: true }).click()
    await dialog.getByRole('checkbox', { name: '启用语义索引', exact: true }).uncheck()
    await dialog.getByRole('button', { name: '添加资料', exact: true }).click()
    await dialog.getByText('已完成 0/2 份 · 处理中 0 · 失败 2', { exact: true }).waitFor()
    for (const suffix of ['test-a', 'test-b']) {
      const row = dialog.getByRole('listitem', { name: `127.0.0.1/${suffix}`, exact: true })
      await row.getByText(/不能访问本机或内网/).waitFor()
      await row.getByRole('button', { name: '丢弃暂存', exact: true }).click()
    }
    await dialog.getByRole('button', { name: '关闭', exact: true }).click()
  })

  await step('Keeps research candidates and imports with their selected notebook despite late responses', () =>
    exerciseResearchScope(page, app))
  await step('Searches the library in compact Electron and opens exact cross-notebook records', () =>
    exerciseLibrarySearch(page, withCompactSidebar, content => { nextInsightBody = content }))
  await step('A delayed search result cannot overwrite a newer notebook draft', () =>
    exerciseCancelledNoteRead(app, page, path.join(root, 'apps/desktop/electron/main.cjs')))
  await step('Keeps vector and hybrid pages consistent across fallback, recovery and ranking changes', () =>
    exerciseRankingChange(page, value => { failEmbedding = value }))
  await step('Rebuilds the index in compact Electron, reopens progress and follows a semantic note hit', () =>
    exerciseLibraryIndex(page, withCompactSidebar, value => { pausedIndex = value }))
  await step('Saves Ask in two notebooks, then reopens original answers, scoped citations and parsed passages after reload and edits', () =>
    exerciseAsk(page, withCompactSidebar, value => { pausedAsk = value }))
  await step('Streams real model fragments in notebook and source chats, stops, reloads and cancels Ask', () =>
    exerciseLiveChat(page, withCompactSidebar, liveFixture, app, path.join(root, 'apps/desktop/electron/main.cjs')))
  await step('T20-A: a citation opened from a long conversation returns to the same answer and keeps the unsent draft', async () => {
    // A conversation, a model and two sources of its own keep this scenario
    // independent of the notebooks the earlier steps left behind. The window
    // height is clamped to what a CI runner really offers, so the reading
    // position is exercised on a short thread here too, not only in CI.
    const citationReturnProvider = await mockProvider({ stream: citationReturnRespond })
    const window = await app.browserWindow(page)
    const [width, height] = await window.evaluate(win => win.getContentSize())
    try {
      await resizeWindow(app, page, width, Math.min(height, 640))
      await exerciseCitationReturn(page, app, citationReturnProvider.base_url)
    } finally {
      await resizeWindow(app, page, width, height)
      await citationReturnProvider.close()
    }
  })

  await step('T02-C: the egress policy control reads, writes and explains the policy, and a refusal offers the way out', async () => {
    // Its own counting service, notebook and provider keep this independent of
    // the models and conversations the earlier steps left behind. A null base
    // means this host exposed no reachable non-loopback address.
    const { service, base } = await egressPolicyFixture()
    try { return await exerciseEgressPolicy(page, service, base) } finally { await service.close() }
  })

  await step('T09/T10: edits one report section, keeps the other, and shows the job in the task center', async () => {
    await page.getByRole('button', { name: /抗体设计 · 文献研究/ }).click()
    const bulk = page.getByRole('combobox', { name: '批量设置资料上下文' })
    await bulk.waitFor()
    await bulk.selectOption('full')
    await page.getByRole('button', { name: '生成', exact: true }).click()
    const dialog = page.getByRole('dialog')
    await dialog.getByRole('button', { name: '生成研究报告', exact: true }).click()
    await dialog.getByRole('heading', { name: '核心结论', exact: true }).waitFor()
    await dialog.getByRole('heading', { name: '局限', exact: true }).waitFor()
    await dialog.getByRole('button', { name: '编辑此节' }).nth(1).click()
    await dialog.getByRole('textbox', { name: '章节正文' }).fill('这一节改为人工说明，不再引用原文。')
    await dialog.getByRole('button', { name: '保存此节', exact: true }).click()
    await dialog.locator('.artifact-history-toggle').click()
    await dialog.getByRole('button', { name: '第 2 版 人工修订', exact: true }).waitFor()
    await dialog.getByRole('heading', { name: '核心结论', exact: true }).waitFor()
    await dialog.getByText('这一节改为人工说明，不再引用原文。', { exact: true }).waitFor()
    // T09-C: the same revision downloads as a standalone HTML document with
    // its sources and the generation manifest.
    const exported = await readElectronDownload(app, dialog.getByRole('button', { name: '导出 HTML', exact: true }), path.join(output, 'artifact-export.html'))
    const exportedHtml = exported.bytes.toString('utf8')
    assert.ok(exportedHtml.startsWith('<!DOCTYPE html>'))
    assert.ok(exportedHtml.includes('这一节改为人工说明，不再引用原文。'))
    assert.ok(exportedHtml.includes('生成清单') && exportedHtml.includes('引用来源'))
    await dialog.getByRole('button', { name: '关闭', exact: true }).click()
    await page.getByRole('button', { name: '任务中心', exact: true }).first().click()
    const tasks = page.getByRole('dialog')
    await tasks.getByRole('button', { name: '作品生成 已完成' }).waitFor()
    await tasks.getByText('generate_sections', { exact: true }).waitFor()
    await tasks.getByRole('button', { name: '关闭任务中心', exact: true }).click()
  })

  await step('Renders the workspace without runtime errors or horizontal overflow',async()=>{
    assert.deepEqual(errors,[])
    const dimensions=await page.evaluate(()=>({width:innerWidth,scroll:document.documentElement.scrollWidth}))
    assert(dimensions.scroll<=dimensions.width)
    if(process.env.ON_UI_SCREENSHOT === '1') {
      const bytes=await app.evaluate(async ({BrowserWindow})=>{
        const wc=BrowserWindow.getAllWindows()[0].webContents
        const image=await wc.capturePage(undefined,{stayHidden:true,stayAwake:true})
        return image.toPNG().toString('base64')
      })
      await writeFile(path.join(output,'notebook-workspace.png'),Buffer.from(bytes,'base64'))
    }
  })
  // R2-T26: the receipt proves completion; an outer timeout that kills the
  // process leaves no complete record instead of looking like a pass.
  const environment = await (async () => {
    const electronWindow = await app.browserWindow(page)
    return {
      electron: await electronWindow.evaluate(win => process.versions.electron),
      window_visible: await electronWindow.evaluate(win => win.isVisible()),
      document_hidden: await page.evaluate(() => document.hidden),
      display: process.env.DISPLAY ?? null,
    }
  })()
  await writeFile(path.join(output,'ui-validation.json'),JSON.stringify({complete:true,status:'passed',platform:process.platform,architecture:process.arch,headless:process.platform==='linux'&&!process.env.DISPLAY,headless_variant:process.platform==='linux'&&!process.env.DISPLAY?{status:'passed',mode:'offscreen'}:{status:'not_run',reason:'tests/electron-harness.cjs substitutes an offscreen window only for linux && !DISPLAY; this run is the visible-window outcome'},...environment,provider:'local deterministic HTTP fixture',stubs:['OS single-instance lock','native file picker'],steps:records.length,tests:records},null,2))
  console.log(`PASS ui-smoke complete: ${records.length} steps recorded in ${path.join(output,'ui-validation.json')}`)
} catch(error) {
  if(page) {
    console.log('FAILED_URL',page.url());
    console.log('FAILED_BODY',await page.locator('body').innerText({timeout:2000}).catch(()=>'(unavailable)'));
    await page.screenshot({path:path.join(output,'ui-failure.png'),fullPage:true,timeout:5000}).catch(()=>{});
  }
  await writeFile(path.join(output,'ui-validation.json'),JSON.stringify({tests:records,error:error.message},null,2))
  console.error(error)
  process.exitCode=1
} finally {if(app){const timer=setTimeout(()=>app.process().kill('SIGKILL'),4000);try{await app.close()}catch{}finally{clearTimeout(timer)}}await provider.close();await rm(dataDir,{recursive:true,force:true})}
