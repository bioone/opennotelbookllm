// R3 phase-3 figures: figure and table citations must be precise and honest.
// Two files that both say "图 2" stay separate; a figure group resolves to the
// group's own region while an unresolvable sub-panel degrades to the whole page
// with a stated label; a table citation carries the caption's unit and its
// footnote; a figure/table statement that disagrees with another source under
// the same metric is surfaced as a conflict, never silently chosen; a figure
// missing from the pinned parse says so instead of borrowing another file's
// caption; a re-parsed source keeps the saved snapshot.
import assert from 'node:assert/strict'
import test from 'node:test'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { randomUUID } from 'node:crypto'
import { spawnSync } from 'node:child_process'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { setTimeout as delay } from 'node:timers/promises'
import { binary, root, startCore, mockProvider } from './fixtures.mjs'

async function finished(request, receipt) {
  for (let tries = 0; tries < 300; tries++) {
    const current = await request('GET', `/api/jobs/${receipt.id}`)
    if (!['queued', 'running'].includes(current.status)) return current
    await delay(20)
  }
  assert.fail(`import did not finish: ${receipt.id}`)
}

// One text item per drawn run. A "line" is one run; a table row is written as
// several aligned runs, so the layout pass really sees separate cells.
function run(text, x, y, width = null, height = 12) {
  return { text, x, y, width: width ?? Math.max(24, text.length * 11), height }
}

function page(items, { rotate = 0, width = 612, height = 792 } = {}) {
  return { rotate, width, height, items }
}

// Stage the bytes exactly as the desktop main process does and hand the core a
// synthetic text layer, so the test controls every glyph box.
async function importPageSource(app, book, name, text, items, options = {}) {
  const stage = path.join(app.dataDir, 'import-staging')
  await mkdir(stage, { recursive: true })
  const asset = `${randomUUID()}.pdf`
  await writeFile(path.join(stage, asset), Buffer.from(`%PDF-1.4\n%% ${name}\n`))
  const request = app.core.request.bind(app.core)
  const [receipt] = await request('POST', '/api/source-imports', {
    items: [{ kind: 'file', name, asset }], notebook_ids: [book.id], embed: false,
  })
  await request('POST', `/api/source-imports/${receipt.id}/file`, {
    pages: [{ page: 1, text }],
    geometry: { 1: page(items, options) },
  })
  const done = await finished(request, receipt)
  assert.equal(done.status, 'completed', done.error)
  const sources = (await request('GET', `/api/notebooks/${book.id}/workspace`)).sources
  const source = sources.find(item => item.title === name)
  assert.ok(source, `the fixture ${name} was not imported`)
  const detail = await request('GET', `/api/sources/${source.id}`)
  return { ...source, version_id: detail.source.version_id }
}

async function citedAnswer(request, book, source, question) {
  const session = await request('POST', '/api/sessions', { notebook_id: book.id, title: question })
  const answer = await request('POST', '/api/chat', {
    session_id: session.id, message: question, source_ids: [source.id],
  })
  assert.equal(answer.message.citations.length, 1, JSON.stringify(answer.message.citations))
  return { session, answer, citation: answer.message.citations[0] }
}

const resolveMessage = (request, bookId, messageId, label) =>
  request('GET', `/api/notebooks/${bookId}/messages/${messageId}/citations/${label}/resolve`)

const union = boxes => boxes.reduce((folded, box) => ({
  x: Math.min(folded.x, box.x),
  y: Math.min(folded.y, box.y),
  width: Math.max(folded.x + folded.width, box.x + box.width) - Math.min(folded.x, box.x),
  height: Math.max(folded.y + folded.height, box.y + box.height) - Math.min(folded.y, box.y),
}), boxes[0])

function close(actual, expected, label) {
  for (const key of ['x', 'y', 'width', 'height']) {
    assert.ok(Math.abs(actual[key] - expected[key]) < 1e-9, `${label}.${key}: ${actual[key]} vs ${expected[key]}`)
  }
}

async function setup(t) {
  const app = await startCore()
  const provider = await mockProvider({ reply: () => '见图 2。[1]' })
  t.after(async () => { await provider.close(); await app.cleanup() })
  const request = app.core.request.bind(app.core)
  await request('POST', '/api/providers', {
    name: 'Figure fixture', kind: 'openai', base_url: provider.base_url,
    chat_model: 'fixture-chat', is_default: true,
  })
  const book = await request('POST', '/api/notebooks', { name: '图文引用' })
  return { app, provider, request, book }
}

// Two files that both name 图 2. A reference made against one of them must only
// ever open that file's caption region and parse version.
test('R3-FIG-1: two files both named 图 2 resolve to their own caption and version, and never to each other', { timeout: 60_000 }, async t => {
  const { app, request, book } = await setup(t)
  const other = await request('POST', '/api/notebooks', { name: '只有 B 的笔记本' })

  const captionA = '图 2：A 组干燥条件响应时间为 9 ms。'
  const sourceA = await importPageSource(app, book, 'figure-a.pdf', `${captionA}\nA 组备注。`,
    [run(captionA, 40, 700, 300), run('A 组备注。', 40, 650, 90)])
  const captionB = '图 2：B 组干燥条件响应时间为 42 ms。'
  const sourceB = await importPageSource(app, book, 'figure-b.pdf', `${captionB}\nB 组备注。`,
    [run(captionB, 40, 380, 300), run('B 组备注。', 40, 330, 90)])
  await request('POST', `/api/sources/${sourceB.id}/notebooks`, { notebook_ids: [other.id] })

  const blocksA = (await request('GET', `/api/sources/${sourceA.id}`)).blocks
  const blocksB = (await request('GET', `/api/sources/${sourceB.id}`)).blocks
  const captionBlockA = blocksA.find(block => block.kind === 'caption' && block.text.startsWith('图 2'))
  const captionBlockB = blocksB.find(block => block.kind === 'caption' && block.text.startsWith('图 2'))
  assert.ok(captionBlockA && captionBlockB, 'both fixtures must produce a 图 2 caption block')

  const answerA = await citedAnswer(request, book, sourceA, 'A 组图 2 的响应时间是多少？')
  const answerB = await citedAnswer(request, book, sourceB, 'B 组图 2 的响应时间是多少？')
  assert.ok(answerA.citation.content.includes('图 2'), 'the citation must carry the figure reference')
  assert.ok(answerB.citation.content.includes('图 2'), 'the citation must carry the figure reference')
  assert.equal(answerA.citation.version_id, sourceA.version_id, 'the citation records A\'s parse version')
  assert.equal(answerB.citation.version_id, sourceB.version_id, 'the citation records B\'s parse version')

  const openedA = await resolveMessage(request, book.id, answerA.answer.message.id, answerA.citation.label)
  const openedB = await resolveMessage(request, book.id, answerB.answer.message.id, answerB.citation.label)
  assert.equal(openedA.source_id, sourceA.id)
  assert.equal(openedB.source_id, sourceB.id)
  assert.equal(openedA.figure.kind, 'figure', JSON.stringify(openedA.figure))
  assert.equal(openedA.figure.number, '2')
  assert.equal(openedA.figure.status, 'caption')
  assert.equal(openedA.figure.page, 1)
  close(openedA.figure.box, captionBlockA, 'A figure box')
  close(openedB.figure.box, captionBlockB, 'B figure box')
  assert.equal(openedA.locator.exact, true)
  close(openedA.locator.box, captionBlockA, 'A locator box')
  assert.equal(openedA.citation.version_id, sourceA.version_id, 'the opened citation keeps A\'s version')

  // The negative directions: neither resolve may name the other file's caption,
  // and the boxes really are different places on the page.
  assert.notDeepEqual([openedA.figure.box.x, openedA.figure.box.y], [captionBlockB.x, captionBlockB.y])
  assert.notDeepEqual([openedB.figure.box.x, openedB.figure.box.y], [captionBlockA.x, captionBlockA.y])
  await assert.rejects(
    resolveMessage(request, other.id, answerA.answer.message.id, answerA.citation.label),
    error => error.status === 404,
    'A\'s answer must not resolve inside a notebook that does not hold A',
  )

  // The note path records the same version and the same region.
  const saved = await request('POST', `/api/notebooks/${book.id}/messages/${answerA.answer.message.id}/save-as-note`, {
    title: 'A 组图 2', request_id: randomUUID(),
  })
  const noteOpened = await request('GET', `/api/notebooks/${book.id}/notes/${saved.note.id}/citations/${answerA.citation.label}/resolve`)
  assert.equal(noteOpened.citation.version_id, sourceA.version_id)
  assert.equal(noteOpened.figure.status, 'caption')
  close(noteOpened.figure.box, captionBlockA, 'note figure box')
})

// A caption that describes a group resolves to the group's own region (the
// union of its caption parts), and a bare 图 2 reference means the group.
test('R3-FIG-2: a figure group resolves to its own region, not to one arbitrary panel', { timeout: 60_000 }, async t => {
  const { app, request, book } = await setup(t)
  const text = [
    '图 2：左右两组样本对照。',
    '图 2a 左：样本 A 响应时间为 9 ms。',
    '图 2b 右：样本 B 响应时间为 42 ms。',
  ].join('\n')
  const source = await importPageSource(app, book, 'figure-group.pdf', text, [
    run('图 2：左右两组样本对照。', 40, 700, 260),
    run('图 2a 左：样本 A 响应时间为 9 ms。', 40, 650, 300),
    run('图 2b 右：样本 B 响应时间为 42 ms。', 40, 600, 300),
  ])
  const blocks = (await request('GET', `/api/sources/${source.id}`)).blocks
    .filter(block => block.kind === 'caption')
  assert.equal(blocks.length, 3, JSON.stringify(blocks.map(block => block.text)))
  const expected = union(blocks)

  const { answer, citation } = await citedAnswer(request, book, source, '图 2 两组样本的响应时间分别是多少？')
  const opened = await resolveMessage(request, book.id, answer.message.id, citation.label)
  assert.equal(opened.figure.status, 'group', JSON.stringify(opened.figure))
  assert.equal(opened.figure.scope, 'group')
  assert.equal(opened.figure.page, 1)
  close(opened.figure.box, expected, 'group figure box')
  for (const block of blocks) {
    assert.ok(opened.figure.box.x <= block.x + 1e-9
      && opened.figure.box.y <= block.y + 1e-9
      && opened.figure.box.x + opened.figure.box.width >= block.x + block.width - 1e-9
      && opened.figure.box.y + opened.figure.box.height >= block.y + block.height - 1e-9,
      'the group region must cover every caption part')
  }
  assert.ok(opened.figure.label.includes('2'), `the group must be labelled: ${opened.figure.label}`)
  assert.equal(opened.locator.exact, false, 'a union region is not a pinned phrase')
  assert.ok(opened.locator.reason, 'the inexact locator must say why')
})

// A partial sub-panel whose own box cannot be resolved exactly must fall back to
// the whole page with an explicit label, not to a guessed sub-box; a caption
// that really is one panel resolves to that panel's own box.
test('R3-FIG-3: an unresolvable sub-panel is reported as the whole page with a label; a real panel keeps its own box', { timeout: 60_000 }, async t => {
  const { app, request, book } = await setup(t)
  const groupText = '图 2a、2b：左右两组对照。\n每组三个样本。'
  const group = await importPageSource(app, book, 'panel-group.pdf', groupText, [
    run('图 2a、2b：左右两组对照。', 40, 700, 250),
    run('每组三个样本。', 40, 650, 110),
  ])
  const groupCaption = (await request('GET', `/api/sources/${group.id}`)).blocks
    .find(block => block.kind === 'caption')
  assert.ok(groupCaption, 'the group caption must be a caption block')

  const groupAnswer = await citedAnswer(request, book, group, '图 2a 左组在哪里？')
  const openedGroup = await resolveMessage(request, book.id, groupAnswer.answer.message.id, groupAnswer.citation.label)
  assert.equal(openedGroup.figure.status, 'whole_page', JSON.stringify(openedGroup.figure))
  assert.equal(openedGroup.figure.scope, 'whole_page')
  close(openedGroup.figure.box, { x: 0, y: 0, width: 1, height: 1 }, 'whole page box')
  assert.notDeepEqual([openedGroup.figure.box.width, openedGroup.figure.box.height], [groupCaption.width, groupCaption.height],
    'the whole page must not be passed off as the caption sub-box')
  assert.ok(openedGroup.figure.label.includes('2a'), `the label must name the panel: ${openedGroup.figure.label}`)
  assert.ok(/整页|whole page/.test(openedGroup.figure.label), `the label must say the whole page is shown: ${openedGroup.figure.label}`)
  assert.ok(openedGroup.figure.reason, 'the fallback must state a reason')
  assert.equal(openedGroup.locator.exact, false)
  assert.equal(openedGroup.locator.box, null, 'no sub-box may be invented')

  // A caption that really is one panel keeps that panel's own box.
  const panelCaption = '图 2b：处理组响应时间为 42 ms。'
  const panel = await importPageSource(app, book, 'panel-b.pdf', `${panelCaption}\n对照组见 图 2a。`, [
    run(panelCaption, 40, 700, 300),
    run('对照组见 图 2a。', 40, 650, 140),
  ])
  const panelBlock = (await request('GET', `/api/sources/${panel.id}`)).blocks
    .find(block => block.kind === 'caption')
  const panelAnswer = await citedAnswer(request, book, panel, '图 2b 处理组的响应时间？')
  const openedPanel = await resolveMessage(request, book.id, panelAnswer.answer.message.id, panelAnswer.citation.label)
  assert.equal(openedPanel.figure.status, 'panel', JSON.stringify(openedPanel.figure))
  assert.equal(openedPanel.figure.panel, 'b')
  close(openedPanel.figure.box, panelBlock, 'panel box')
  assert.equal(openedPanel.locator.exact, true)
  close(openedPanel.locator.box, panelBlock, 'panel locator box')
})

// A table reference citation carries the caption's header unit and the footnote
// that qualifies the table. A figure/table value that disagrees with another
// source under the same metric and condition stays a conflict.
test('R3-FIG-4: a table citation carries its header unit and footnote, and a disagreeing value is a conflict', { timeout: 90_000 }, async t => {
  const { app, request, book } = await setup(t)
  const tableText = [
    '表 2 干燥组测量值（单位：ms）',
    '样本 | 条件 | 响应时间',
    'A | 干燥 | 42',
    'B | 干燥 | 9',
    '* 干燥条件：25 °C，n=3。',
  ].join('\n')
  const table = await importPageSource(app, book, 'table-2.pdf', tableText, [
    run('表 2 干燥组测量值（单位：ms）', 40, 700, 280),
    run('样本', 40, 660, 40), run('条件', 120, 660, 40), run('响应时间', 180, 660, 60),
    run('A', 40, 640, 20), run('干燥', 120, 640, 40), run('42', 180, 640, 30),
    run('B', 40, 620, 20), run('干燥', 120, 620, 40), run('9', 180, 620, 20),
    run('* 干燥条件：25 °C，n=3。', 40, 580, 220),
  ])
  const tableBlocks = (await request('GET', `/api/sources/${table.id}`)).blocks
  const captionIndex = tableBlocks.findIndex(block => block.kind === 'caption' && block.text.startsWith('表 2'))
  assert.ok(captionIndex >= 0, JSON.stringify(tableBlocks.map(block => [block.kind, block.text])))
  const rows = []
  for (let index = captionIndex + 1; index < tableBlocks.length && tableBlocks[index].kind === 'table_row'; index++) {
    rows.push(tableBlocks[index])
  }
  assert.ok(rows.length >= 2, 'the fixture must really lay out table rows')
  const expectedRegion = union([tableBlocks[captionIndex], ...rows])

  const { answer, citation } = await citedAnswer(request, book, table, '表 2 的结果是多少？')
  const opened = await resolveMessage(request, book.id, answer.message.id, citation.label)
  assert.equal(opened.figure.kind, 'table', JSON.stringify(opened.figure))
  assert.equal(opened.figure.number, '2')
  close(opened.figure.box, expectedRegion, 'table region')
  assert.equal(opened.figure.unit, 'ms')
  assert.deepEqual(opened.figure.footnotes, ['* 干燥条件：25 °C，n=3。'],
    'the footnote that qualifies the table must travel with the citation')

  // The existing XLSX/table evidence path still carries the cell's unit.
  const bytes = await readFile(path.join(root, 'tests/fixtures/document-import/office/t12-measurements.xlsx'))
  const stage = path.join(app.dataDir, 'import-staging')
  const asset = `${randomUUID()}.xlsx`
  await writeFile(path.join(stage, asset), bytes)
  const [workbook] = await request('POST', '/api/source-imports', {
    notebook_ids: [book.id], items: [{ kind: 'file', name: '测量记录.xlsx', asset }], embed: false,
  })
  const extracted = spawnSync(binary, ['--extract-document', 'xlsx'], { input: bytes, maxBuffer: 16 * 1024 * 1024 })
  assert.equal(extracted.status, 0, extracted.stderr?.toString())
  const parsed = JSON.parse(extracted.stdout.toString())
  await request('POST', `/api/source-imports/${workbook.id}/file`, {
    pages: [{ page: null, text: parsed.content }], cells: parsed.cells,
  })
  assert.equal((await finished(request, workbook)).status, 'completed')
  const xlsx = (await request('GET', `/api/notebooks/${book.id}/workspace`)).sources
    .find(item => item.title === '测量记录.xlsx')
  const xlsxVersion = (await request('GET', `/api/sources/${xlsx.id}`)).source.version_id
  const cells = (await request('GET', `/api/sources/${xlsx.id}/cells`)).cells
  const measured = cells.find(cell => cell.sheet === '测量' && cell.coordinate === 'E4')
  assert.equal(measured.raw, '42 mM')
  assert.equal(measured.unit, 'mM', 'a captured cell keeps the unit that qualifies its value')

  // A figure caption that disagrees with the workbook under the same metric and
  // condition is surfaced as a conflict with both readings, never one chosen.
  const figureCaption = '图 3：干燥条件浓度为 9 mM。'
  const figure = await importPageSource(app, book, 'figure-conflict.pdf', figureCaption,
    [run(figureCaption, 40, 700, 240)])
  const figureText = figureCaption
  const start = figureText.indexOf('9 mM')
  const compared = await request('POST', `/api/notebooks/${book.id}/comparisons`, {
    items: [
      { metric: '浓度', condition: '干燥', value: 42, unit: 'mM',
        source_id: xlsx.id, source_version_id: xlsxVersion, locator: { sheet: '测量', cell: 'E4' } },
      { metric: '浓度', condition: '干燥', value: 9, unit: 'mM',
        source_id: figure.id, source_version_id: figure.version_id, locator: { page: 1, start, end: start + 4 } },
    ],
  })
  assert.equal(compared.comparisons.length, 1)
  assert.equal(compared.comparisons[0].verdict, 'conflict', JSON.stringify(compared.comparisons[0]))
  assert.equal(compared.comparisons[0].reason, 'value conflict')
  // The registered mM↔µM rule normalizes both readings; the originals stay
  // visible, so neither value is silently replaced by the other.
  assert.deepEqual(compared.comparisons[0].items.map(item => [item.value, item.unit, item.source_id]),
    [[42000, 'µM', xlsx.id], [9000, 'µM', figure.id]])
  assert.deepEqual(compared.comparisons[0].items.map(item => [item.original_value, item.original_unit]),
    [[42, 'mM'], [9, 'mM']])
})

// A referenced figure number that the pinned parse does not carry says so. It
// never falls back to another file's caption, and a re-parsed source keeps the
// saved snapshot instead of re-reading the number against new text.
test('R3-FIG-5: a missing figure says "not in this version", and a re-parsed source keeps its snapshot', { timeout: 60_000 }, async t => {
  const { app, request, book } = await setup(t)
  const captionA = '图 2：A 组干燥条件响应时间为 9 ms。'
  const sourceA = await importPageSource(app, book, 'has-figure.pdf', captionA, [run(captionA, 40, 700, 300)])
  const missingText = '如上所述，图 2 的结果与表 1 一致。\n详见附录。'
  const missing = await importPageSource(app, book, 'no-figure.pdf', missingText,
    [run('如上所述，图 2 的结果与表 1 一致。', 40, 700, 280), run('详见附录。', 40, 650, 60)])

  const { answer, citation } = await citedAnswer(request, book, missing, '图 2 的结论一致吗？')
  const opened = await resolveMessage(request, book.id, answer.message.id, citation.label)
  assert.equal(opened.figure.status, 'not_found', JSON.stringify(opened.figure))
  assert.equal(opened.figure.number, '2')
  assert.equal(opened.figure.box, null, 'a missing figure has no box')
  assert.ok(opened.figure.reason, 'the result must state that this version has no such figure')
  assert.equal(opened.figure.page, 1, 'the page the reference was made on is still named')
  const otherCaption = (await request('GET', `/api/sources/${sourceA.id}`)).blocks
    .find(block => block.kind === 'caption')
  assert.notEqual(opened.figure.box, otherCaption, 'no other file\'s caption may stand in for the missing figure')

  // The same answer saved as a note keeps the same stated result.
  const saved = await request('POST', `/api/notebooks/${book.id}/messages/${answer.message.id}/save-as-note`, {
    title: '缺图核对', request_id: randomUUID(),
  })
  const noteOpened = await request('GET', `/api/notebooks/${book.id}/notes/${saved.note.id}/citations/${citation.label}/resolve`)
  assert.equal(noteOpened.figure.status, 'not_found')
  assert.equal(noteOpened.figure.box, null)

  // A re-parsed source cannot re-read the old citation against the new text:
  // the saved snapshot survives and the current parse moved.
  const reparseText = '图 4：重解析后正文移动。'
  const reparse = await importPageSource(app, book, 'reparsed.pdf', reparseText, [run(reparseText, 40, 700, 220)])
  const before = await citedAnswer(request, book, reparse, '图 4 的内容？')
  const db = new DatabaseSync(path.join(app.dataDir, 'notebook.sqlite3'))
  try {
    db.prepare('UPDATE sources SET version_id=?1 WHERE id=?2').run(`moved-${randomUUID()}`, reparse.id)
  } finally { db.close() }
  const moved = await resolveMessage(request, book.id, before.answer.message.id, before.citation.label)
  assert.equal(moved.status, 'snapshot_only', JSON.stringify(moved))
  assert.equal(moved.open_current, false)
  assert.equal(moved.citation.version_id, reparse.version_id, 'the saved parse version is kept')
  assert.equal(moved.citation.content, before.citation.content, 'the saved excerpt is kept')
  assert.ok(/版本|解析|移动|不同/.test(moved.reason), `the reason must say the current parse moved: ${moved.reason}`)
})

// AV scope check: a caption source already stores its cues, so a citation made
// from a cue uses that cue's [start_ms,end_ms) range and degrades with a stated
// label when no cue can be matched. No new media pipeline.
test('R3-FIG-6: a caption cue citation carries its [start_ms,end_ms) range and degrades with a label', { timeout: 60_000 }, async t => {
  const { app, request, book } = await setup(t)
  const transcript = '第一句。\n第二句。'
  const media = await request('POST', '/api/sources', {
    notebook_id: book.id, title: '带时间码转写', kind: 'web',
    url: 'https://example.org/captions', content: transcript,
  })
  const cues = [
    { start_ms: 1000, end_ms: 3000, text: '第一句。' },
    { start_ms: 4000, end_ms: 6000, text: '第二句。' },
  ]
  const db = new DatabaseSync(path.join(app.dataDir, 'notebook.sqlite3'))
  try {
    db.prepare('UPDATE sources SET media_kind=?, media_cues=? WHERE id=?').run(
      'caption', JSON.stringify(cues), media.id,
    )
  } finally { db.close() }

  const { answer, citation } = await citedAnswer(request, book, media, '这两句分别是什么？')
  assert.ok(citation.content.includes('第一句。'), 'the citation must carry the cue text')
  const opened = await resolveMessage(request, book.id, answer.message.id, citation.label)
  assert.equal(opened.media_timecode.status, 'matched', JSON.stringify(opened.media_timecode))
  // The cited chunk covers both consecutive cues; the range it reports is their
  // union, and the count says that is what happened.
  assert.deepEqual([opened.media_timecode.start_ms, opened.media_timecode.end_ms], [1000, 6000])
  assert.equal(opened.media_timecode.cue_count, 2)
  assert.ok(opened.media_timecode.start_ms < opened.media_timecode.end_ms,
    'the range must be a real [start_ms,end_ms) interval')

  // A single-cue source reports exactly that cue's own range.
  const single = await request('POST', '/api/sources', {
    notebook_id: book.id, title: '单句转写', kind: 'web',
    url: 'https://example.org/single', content: '第二句。',
  })
  const singleDb = new DatabaseSync(path.join(app.dataDir, 'notebook.sqlite3'))
  try {
    singleDb.prepare('UPDATE sources SET media_kind=?, media_cues=? WHERE id=?').run(
      'caption', JSON.stringify(cues), single.id,
    )
  } finally { singleDb.close() }
  const singleAnswer = await citedAnswer(request, book, single, '第二句是什么？')
  const singleOpened = await resolveMessage(request, book.id, singleAnswer.answer.message.id, singleAnswer.citation.label)
  assert.equal(singleOpened.media_timecode.status, 'matched')
  assert.deepEqual([singleOpened.media_timecode.start_ms, singleOpened.media_timecode.end_ms], [4000, 6000])
  assert.equal(singleOpened.media_timecode.cue_count, 1)

  // A cue set whose text is not in the body cannot qualify the citation: the
  // result says so and invents no millisecond value.
  const mismatched = new DatabaseSync(path.join(app.dataDir, 'notebook.sqlite3'))
  try {
    mismatched.prepare('UPDATE sources SET media_cues=? WHERE id=?').run(
      JSON.stringify([{ start_ms: 9000, end_ms: 9500, text: '不在正文里的句子。' }]), media.id,
    )
  } finally { mismatched.close() }
  const unmatched = await resolveMessage(request, book.id, answer.message.id, citation.label)
  assert.equal(unmatched.media_timecode.status, 'unmatched', JSON.stringify(unmatched.media_timecode))
  assert.equal(unmatched.media_timecode.start_ms, null)
  assert.equal(unmatched.media_timecode.end_ms, null)
  assert.ok(unmatched.media_timecode.reason, 'the degrade must state why')

  // A described source carries no timings at all and says so.
  const described = new DatabaseSync(path.join(app.dataDir, 'notebook.sqlite3'))
  try {
    described.prepare('UPDATE sources SET media_kind=?, media_cues=NULL WHERE id=?').run('description', media.id)
  } finally { described.close() }
  const noTiming = await resolveMessage(request, book.id, answer.message.id, citation.label)
  assert.equal(noTiming.media_timecode.status, 'no_timing', JSON.stringify(noTiming.media_timecode))
  assert.equal(noTiming.media_timecode.start_ms, null)
})
