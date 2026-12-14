// T15-E desktop evidence: from a reviewed deck, speak the narration with the
// configured speech model, render a playable explainer, then show the decoder's
// duration check, each scene's evidence, and let the person download the
// verified MP4 and the VTT sidecar. A page whose table moved blocks rendering
// until it is checked again.
import assert from 'node:assert/strict'
import { createRequire } from 'node:module'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { randomUUID } from 'node:crypto'
import { DatabaseSync } from 'node:sqlite'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { _electron as electron } from 'playwright'
import { binary, electronEnv, mockProvider, root, startCore } from './fixtures.mjs'
import { readElectronDownload } from './electron-download.mjs'

const require = createRequire(import.meta.url)
const bookName = '讲解视频验收'
const cells = [
  { sheet: '测量', coordinate: 'B1', raw: '42 mM', unit: 'mM', missing: false },
  { sheet: '测量', coordinate: 'B2', raw: '', unit: null, missing: true },
]
// 48,000 frames at 24 kHz is exactly 2.000 s per scene.
const provider = await mockProvider({ reply: () => '{}' })
const area = await mkdtemp(path.join(tmpdir(), 'on-explainer-ui-'))
const dataDir = path.join(area, 'workspace')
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
  await page.waitForURL('notebook://app/index.html')
  return page
}

// No reorder control yet. Simulate a separate editor saving the same two page
// IDs in reverse order, then exercise the live desktop refresh and edit paths.
function reversePages(deckId) {
  const db = new DatabaseSync(path.join(dataDir, 'notebook.sqlite3'))
  try {
    db.exec('BEGIN IMMEDIATE')
    const { outline_json } = db.prepare('SELECT outline_json FROM slide_decks WHERE id=?').get(deckId)
    const outline = JSON.parse(outline_json)
    assert.equal(outline.pages.length, 2)
    outline.pages.reverse().forEach((page, index) => { page.position = index + 1 })
    db.prepare('UPDATE slide_pages SET position=-position WHERE deck_id=?').run(deckId)
    db.prepare('UPDATE slide_pages SET position=3+position WHERE deck_id=?').run(deckId)
    db.prepare('UPDATE slide_decks SET outline_json=? WHERE id=?').run(JSON.stringify(outline), deckId)
    db.exec('COMMIT')
  } finally { db.close() }
}

try {
  const seed = await startCore(dataDir)
  let sourceId
  try {
    const call = seed.core.request.bind(seed.core)
    const book = await call('POST', '/api/notebooks', { name: bookName })
    const stage = path.join(dataDir, 'import-staging')
    const key = `${randomUUID()}.xlsx`
    await mkdir(stage)
    await writeFile(path.join(stage, key), 'staged spreadsheet bytes')
    const [job] = await call('POST', '/api/source-imports', {
      notebook_ids: [book.id],
      items: [{ kind: 'file', name: '测量.xlsx', asset: key, title: '浓度比较' }],
      embed: false,
    })
    let done = await call('POST', `/api/source-imports/${job.id}/file`, { pages: [{ page: null, text: '浓度比较\n42 mM' }], cells })
    for (let attempt = 0; attempt < 100 && ['queued', 'running'].includes(done.status); attempt++) {
      await delay(20)
      done = await call('GET', `/api/jobs/${done.id}`)
    }
    assert.equal(done.status, 'completed', done.error)
    sourceId = done.source_id
    await call('POST', '/api/providers', {
      name: '讲解语音', kind: 'openai', base_url: provider.base_url, chat_model: 'explainer-fixture', is_default: true,
    })
  } finally { await seed.cleanup() }

  const page = await launch()
  await page.getByTitle(bookName, { exact: true }).click()
  await page.getByRole('heading', { name: bookName, exact: true }).waitFor()
  await page.getByRole('region', { name: '工作室' }).getByRole('button', { name: '从表格生成', exact: true }).click()
  const dialog = page.getByRole('dialog', { name: '幻灯片', exact: true })
  await dialog.getByRole('button', { name: '生成幻灯片', exact: true }).click()
  await dialog.locator('section').nth(1).waitFor()

  // A reviewed deck, spoken and rendered.
  await dialog.getByLabel('第 1 场旁白').fill('第一场说明浓度是 42。')
  await dialog.getByLabel('第 1 场字幕').fill('浓度 42 mM')
  await dialog.getByLabel('第 2 场旁白').fill('第二场只保留备注。')
  await dialog.getByLabel('第 2 场字幕').fill('备注页不随单位改变')
  assert.equal(await dialog.getByLabel('朗读旁白').isChecked(), true)
  await dialog.getByRole('button', { name: '生成叙述视频', exact: true }).click()
  await dialog.getByTestId('video-duration-check').waitFor({ timeout: 60_000 })

  // The decoder's own measurement against the spoken narrations.
  const check = await dialog.getByTestId('video-duration-check').innerText()
  assert.match(check, /解码器量出 \d+ 毫秒/)
  assert.match(check, /旁白合计 4000 毫秒/)
  assert.match(check, /允许相差 \d+ 毫秒/)
  assert.match(check, /ffprobe 核验/)

  // Each scene keeps what it was written from.
  const evidence = dialog.getByTestId('scene-evidence-1')
  await evidence.locator('summary').click()
  assert.match(await evidence.innerText(), /42 mM（测量!B1）/)
  assert.match(await evidence.innerText(), /已核对/)
  const review = dialog.getByTestId('scene-review-1')
  assert.match(await review.innerText(), /尚未审核/)
  await dialog.getByRole('button', { name: '第 1 场标记需修改', exact: true }).click()
  await review.filter({ hasText: '需修改' }).waitFor()
  await dialog.getByRole('button', { name: '第 1 场审核通过', exact: true }).click()
  await review.filter({ hasText: '已人工审核' }).waitFor()
  assert.match(await dialog.getByTestId('scene-review-2').innerText(), /尚未审核/)

  // The film is verified before the player and the download exist, and both
  // downloads really write the files they claim.
  const player = dialog.getByLabel('讲解视频预览')
  await player.waitFor()
  const mp4 = await readElectronDownload(app, dialog.getByRole('button', { name: '下载 MP4', exact: true }), path.join(area, 'explainer.mp4'))
  assert.equal(mp4.name.endsWith('.mp4'), true, mp4.name)
  assert.equal(mp4.bytes.subarray(4, 8).toString('ascii'), 'ftyp')
  const captions = await readElectronDownload(app, dialog.getByRole('button', { name: '下载字幕 VTT', exact: true }), path.join(area, 'explainer.vtt'))
  assert.equal(captions.name.endsWith('.vtt'), true, captions.name)
  const vtt = captions.bytes.toString('utf8')
  assert.ok(vtt.startsWith('WEBVTT'), vtt.slice(0, 40))
  assert.ok(vtt.includes('浓度 42 mM') && vtt.includes('备注页不随单位改变'), vtt)
  assert.match(vtt, /00:00:00\.000 --> 00:00:02\.000/)

  // R2-T18: close the app and restart it; the studio card reopens the same
  // deck and the narrated film is still there to view and download.
  const firstDeckId = await dialog.locator('[data-deck-id]').getAttribute('data-deck-id')
  assert.ok(firstDeckId)
  await dialog.getByRole('button', { name: '关闭窗口' }).click()
  await dialog.waitFor({ state: 'hidden' })
  await app.close(); app = null
  const restarted = await launch()
  await restarted.getByTitle(bookName, { exact: true }).click()
  await restarted.getByRole('heading', { name: bookName, exact: true }).waitFor()
  await restarted.getByRole('region', { name: '工作室' }).getByRole('button', { name: '打开幻灯片 浓度比较', exact: true }).click()
  const reopened = restarted.getByRole('dialog', { name: '幻灯片', exact: true })
  await reopened.locator('[data-deck-id]').waitFor({ timeout: 15_000 })
  assert.equal(await reopened.locator('[data-deck-id]').getAttribute('data-deck-id'), firstDeckId, 'the card reopens the same deck')
  await reopened.getByTestId('video-duration-check').waitFor({ timeout: 60_000 })
  assert.match(await reopened.getByTestId('video-duration-check').innerText(), /旁白合计 4000 毫秒/)
  await reopened.getByLabel('讲解视频预览').waitFor()
  await reopened.getByTestId('scene-review-1').filter({ hasText: '已人工审核' }).waitFor()
  const deckPptx = await readElectronDownload(app, reopened.getByRole('button', { name: '导出 PPTX', exact: true }), path.join(area, 'deck.pptx'))
  assert.equal(deckPptx.name.endsWith('.pptx'), true, deckPptx.name)
  assert.equal(deckPptx.bytes.subarray(0, 2).toString('ascii'), 'PK', deckPptx.bytes.subarray(0, 2).toString('ascii'))

  // The table moves; the page is flagged and the build refuses until checked.
  const db = new DatabaseSync(path.join(dataDir, 'notebook.sqlite3'))
  try { db.prepare("UPDATE source_cells SET raw_value='99 mM' WHERE source_id=? AND coordinate='B1'").run(sourceId) } finally { db.close() }
  await reopened.getByRole('button', { name: '刷新核对', exact: true }).click()
  await reopened.getByTestId('video-needs-review').waitFor()
  await reopened.getByTestId('scene-review-1').filter({ hasText: '重新核对' }).waitFor()
  assert.equal(await reopened.getByRole('button', { name: '第 1 场审核通过', exact: true }).count(), 0)
  assert.equal(await reopened.getByRole('button', { name: '生成叙述视频', exact: true }).isDisabled(), true)

  // R3-T07: B keeps its draft when the pages change order. Returning to the
  // original order and deleting A must not bind A's narration or evidence to B.
  const speechCalls = () => provider.calls.filter(call => call.path.endsWith('/audio/speech')).length
  assert.equal(speechCalls(), 2)
  const caption = '备注页的未保存字幕'
  await reopened.getByLabel('第 2 场字幕').fill(caption)
  reversePages(firstDeckId)
  await reopened.getByRole('button', { name: '刷新核对', exact: true }).click()
  await reopened.locator('section').first().locator('.slide-outline').waitFor()
  assert.equal(await reopened.getByLabel('第 1 场旁白').inputValue(), '第二场只保留备注。')
  assert.equal(await reopened.getByLabel('第 1 场字幕').inputValue(), caption)
  assert.equal(await reopened.locator('section').first().locator('.explainer-evidence').count(), 0)
  reversePages(firstDeckId)
  await reopened.getByRole('button', { name: '刷新核对', exact: true }).click()
  const firstPage = reopened.locator('section').first()
  await firstPage.locator('.slide-review').waitFor()
  await firstPage.getByRole('button', { name: '删除此页', exact: true }).click()
  await firstPage.getByRole('button', { name: '确认删除此页', exact: true }).click()
  const history = reopened.getByTestId('scene-history')
  await history.waitFor()
  assert.match(await history.innerText(), /已删除/)
  assert.match(await history.innerText(), /第一场说明浓度是 42/)
  assert.equal(await history.getByRole('button', { name: '只重建这一场' }).count(), 0)
  assert.equal(await firstPage.locator('.explainer-evidence').count(), 0)
  assert.equal(await firstPage.getByLabel('第 1 场字幕').inputValue(), caption)
  await firstPage.getByRole('button', { name: '撤销旁白和字幕修改' }).click()
  assert.equal(await firstPage.getByLabel('第 1 场字幕').inputValue(), '备注页不随单位改变')
  assert.equal(await firstPage.getByLabel('第 1 场旁白').inputValue(), '第二场只保留备注。')

  // Rebuild B via its original scene 2, then reload from storage. The deleted
  // page must remain in history and no fresh synthesis may occur on reopen.
  const newCaption = '这是第二场的备注页'
  await firstPage.getByLabel('第 1 场字幕').fill(newCaption)
  await firstPage.getByRole('button', { name: '只重建这一场', exact: true }).click()
  await firstPage.getByText(/已重建/).waitFor({ timeout: 60_000 })
  await reopened.getByRole('button', { name: '关闭窗口' }).click()
  await reopened.waitFor({ state: 'hidden' })
  await restarted.getByRole('region', { name: '工作室' }).getByRole('button', { name: '打开幻灯片 浓度比较', exact: true }).click()
  await history.waitFor()
  assert.match(await history.innerText(), /第一场说明浓度是 42/)
  assert.equal(await firstPage.getByLabel('第 1 场旁白').inputValue(), '第二场只保留备注。')
  assert.equal(await firstPage.getByLabel('第 1 场字幕').inputValue(), newCaption)
  assert.equal(speechCalls(), 2)

  // A pre-audit scene has no page identity. Even the old position must not
  // make it editable against an unrelated page.
  await reopened.getByRole('button', { name: '关闭窗口' }).click()
  await reopened.waitFor({ state: 'hidden' })
  const legacy = new DatabaseSync(path.join(dataDir, 'notebook.sqlite3'))
  try {
    const result = legacy.prepare(`DELETE FROM explainer_scenes WHERE position=2
      AND render_id IN (SELECT id FROM video_renders WHERE deck_id=?)`).run(firstDeckId)
    assert.equal(result.changes, 1)
  } finally { legacy.close() }
  await restarted.getByRole('region', { name: '工作室' }).getByRole('button', { name: '打开幻灯片 浓度比较', exact: true }).click()
  await history.getByText(/缺少页面标识/).waitFor()
  assert.match(await history.innerText(), /第二场只保留备注/)
  assert.equal(await firstPage.getByLabel('第 1 场旁白').inputValue(), '')
  assert.equal(await reopened.getByRole('button', { name: '只重建这一场' }).count(), 0)
  assert.equal(speechCalls(), 2)
} finally {
  if (app) await app.close()
  await provider.close()
  await rm(area, { recursive: true, force: true })
}
console.log('PASS explainer video: spoken narration, verified MP4, duration check, scene evidence and downloads')
