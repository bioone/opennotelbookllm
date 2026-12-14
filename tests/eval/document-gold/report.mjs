#!/usr/bin/env node
// R3-T14 controlled-document diff report.
//
// The registered suites (tests/doc-blocks.test.mjs, tests/epub-chapters.test.mjs,
// tests/ocr.test.mjs) assert the contract with `assert`, which only prints a
// stack on mismatch. This tool replays the same production entry (temporary
// SQLite workspace + local core + the real desktop PDF extractor and EPUB
// extractor) and turns the expectations in gold-cases.json into per-field
// expected/observed rows. It then runs the registered suites, maps their test
// names onto the same case IDs, and — with --self-check — proves the comparator
// flags a one-field mutation of a temporary copy while the original gold file
// stays byte-identical.
//
// Usage:
//   node tests/eval/document-gold/report.mjs [--out <dir>] [--only <id,id>] [--self-check]
//
// human_review is "not_run" for every case: the samples are repo-authored, so
// the report must not be read as an independent annotation pass.
import { execFileSync } from 'node:child_process'
import { createHash, randomUUID } from 'node:crypto'
import { mkdir, readFile, writeFile } from 'node:fs/promises'
import path from 'node:path'
import process from 'node:process'
import { fileURLToPath } from 'node:url'
import { binary, startCore, waitForJob } from '../../fixtures.mjs'
import { twoColumnPdf } from '../../doc-block-fixture.mjs'
import { multiPageTable } from './layout.mjs'
import { scanFixtures } from '../../ocr-fixture.mjs'
import { chineseBook } from './chinese-epub.mjs'
import { pdfFromObjects } from '../../pdf-fixture.mjs'

const here = path.dirname(fileURLToPath(import.meta.url))
const root = path.resolve(here, '..', '..', '..')
const goldPath = path.join(here, 'gold-cases.json')
const SUITE_FILES = ['tests/doc-blocks.test.mjs', 'tests/epub-chapters.test.mjs', 'tests/ocr.test.mjs']
const CORE_SUITE_CASES = ['table-continuation-01', 'caption-formula-01', 'scanned-mixed-01', 'version-01', 'chinese-epub-01', 'two-column-01']

const sha256 = bytes => createHash('sha256').update(bytes).digest('hex')
const eqJSON = (a, b) => JSON.stringify(a) === JSON.stringify(b)

function entry(fieldPath, expected, observed, opts = {}) {
  let pass
  let absError
  if (opts.tolerance != null && typeof expected === 'number' && typeof observed === 'number') {
    absError = Math.abs(observed - expected)
    pass = absError <= opts.tolerance
  } else if (opts.contains) {
    pass = typeof observed === 'string' && observed.includes(String(expected))
  } else if (opts.notEquals) {
    pass = observed !== expected
  } else {
    pass = eqJSON(expected, observed)
  }
  const row = { path: fieldPath, expected, observed, pass }
  if (absError != null) {
    row.tolerance = opts.tolerance
    row.abs_error = Number(absError.toFixed(6))
  }
  if (opts.contains) row.op = 'contains'
  if (opts.notEquals) row.op = 'not_equals'
  return row
}

const BLOCK_KEYS = [
  'page', 'ordinal', 'kind', 'text', 'column', 'column_index', 'line_count', 'quality',
  'inferred_role', 'includes_ocr', 'x', 'y', 'width', 'height', 'table', 'version_id',
]
function pickBlock(block) {
  const picked = {}
  for (const key of BLOCK_KEYS) if (block[key] !== undefined) picked[key] = block[key]
  return picked
}

const validBox = block => [block.x, block.y, block.width, block.height].every(Number.isFinite) &&
  block.x >= 0 && block.y >= 0 && block.width > 0 && block.height > 0 &&
  block.x + block.width <= 1 && block.y + block.height <= 1

// text_ranges are page-local half-open Unicode scalar offsets in reading order.
function recoversText(version, block) {
  const page = version.pages.find(item => item.page === block.page)
  if (!page || !Array.isArray(block.text_ranges) || block.text_ranges.length === 0) return false
  const chars = Array.from(page.text)
  const parts = []
  for (const [start, end] of block.text_ranges) {
    if (!Number.isInteger(start) || !Number.isInteger(end) || start < 0 || end <= start || end > chars.length) return false
    parts.push(chars.slice(start, end).join(''))
  }
  return parts.join(' ').replace(/\s+/gu, ' ') === String(block.text).replace(/\s+/gu, ' ')
}

// --- extra controlled fixtures (no existing file is modified) ----------------

// Same two-column drawing as tests/doc-block-fixture.mjs, one summary word
// changed: distinct bytes, same layout, so a revision must become a new source.
export function twoColumnVariantPdf() {
  const lines = [
    [18, 72, 720, 'TWO COLUMN STUDY OF BLOCK READING ORDER'],
    [12, 72, 660, 'Left column first line.'],
    [12, 72, 640, 'Left column second line.'],
    [12, 400, 660, 'Right column first line.'],
    [12, 400, 640, 'Right column second line.'],
    [12, 72, 560, 'SUMMARY: both columns end with one revised summary line.'],
  ]
  const stream = lines
    .map(([size, x, y, text]) => `BT /F1 ${size} Tf ${x} ${y} Td (${text}) Tj ET`)
    .join('\n')
  return pdfFromObjects([
    '<< /Type /Catalog /Pages 2 0 R >>',
    '<< /Type /Pages /Kids [3 0 R] /Count 1 >>',
    '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Resources << /Font << /F1 7 0 R >> >> /Contents 4 0 R >>',
    `<< /Length ${Buffer.byteLength(stream)} >>\nstream\n${stream}\nendstream`,
    '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>',
  ])
}

// The structured-pdf sample plus one new negative probe: a prose sentence that
// contains "=" and "-" must stay a paragraph, never an equation.
export function captionFormulaPdf() {
  const page = id => `<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Resources << /Font << /F1 7 0 R >> >> /Contents ${id} 0 R >>`
  const stream = lines => {
    const data = lines.map((line, i) => `BT /F1 12 Tf 72 ${715 - i * 18} Td (${line}) Tj ET`).join('\n')
    return `<< /Length ${Buffer.byteLength(data)} >>\nstream\n${data}\nendstream`
  }
  return pdfFromObjects([
    '<< /Type /Catalog /Pages 2 0 R >>', '<< /Type /Pages /Kids [3 0 R 5 0 R] /Count 2 >>',
    page(4), stream(['Table 1. Sensor response', 'Sample | Delay | Temperature', 'Alpha | 42 ms | 20 C',
      'The ratio = 4 - 2 for the control.']),
    page(6), stream(['Table 1. Sensor response continued', 'Beta | 900 ms | 35 C',
      'Figure 2: Sensor schematic', 'E = m c^2', 'Figure out the calibration before use.']),
    '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>',
  ])
}

// --- production-entry helpers ------------------------------------------------

function createContext(app) {
  const request = app.core.request.bind(app.core)
  let extractor
  return {
    app, request,
    async newBook(name) {
      return request('POST', '/api/notebooks', { name })
    },
    async detail(id) {
      return request('GET', `/api/sources/${id}`)
    },
    async importPdf(book, name, bytes) {
      const stage = path.join(app.dataDir, 'import-staging')
      await mkdir(stage, { recursive: true })
      const asset = `${randomUUID()}.pdf`
      await writeFile(path.join(stage, asset), bytes)
      const [receipt] = await request('POST', '/api/source-imports', {
        items: [{ kind: 'file', name, asset }], notebook_ids: [book.id], embed: false,
      })
      extractor ??= await import('../../../apps/desktop/electron/extract.mjs')
      const extracted = await extractor.extractFile(path.join(stage, asset))
      await request('POST', `/api/source-imports/${receipt.id}/file`, {
        pages: extracted.pages.map(item => ({ page: item.page, text: item.text })),
        geometry: Object.fromEntries(extracted.pages.filter(item => item.geometry)
          .map(item => [String(item.page), item.geometry])),
      })
      const done = await waitForJob(request, receipt)
      if (done.status !== 'completed') throw new Error(`import failed: ${done.error}`)
      return { sourceId: done.source_id, extracted }
    },
    async importEpub(book, title, original, extractAs) {
      const stage = path.join(app.dataDir, 'import-staging')
      await mkdir(stage, { recursive: true })
      const asset = `${randomUUID()}.epub`
      await writeFile(path.join(stage, asset), original)
      const [job] = await request('POST', '/api/source-imports', {
        notebook_ids: [book.id], items: [{ kind: 'file', name: `${title}.epub`, title, asset }], embed: false,
      })
      const payload = extractAs.error ? { error: extractAs.error } : {
        pages: [{ page: null, text: extractAs.content }], chapters: extractAs.chapters, epub_digest: extractAs.epub_digest,
      }
      const prepared = await request('POST', `/api/source-imports/${job.id}/file`, payload)
      return waitForJob(request, prepared)
    },
    extractEpub(original) {
      return JSON.parse(execFileSync(binary, ['--extract-document', 'epub'], {
        input: original, encoding: 'utf8', maxBuffer: 32 * 1024 * 1024, timeout: 20_000,
        env: {}, windowsHide: true,
      }))
    },
  }
}

// --- per-case runners (return observed facts only; no assertions throw here) --

const RUNNERS = {
  'two-column-01': async ctx => {
    const book = await ctx.newBook('受控双栏')
    const bytes = twoColumnPdf()
    const imported = await ctx.importPdf(book, 'two-column.pdf', bytes)
    const detail = await ctx.detail(imported.sourceId)
    const blocks = detail.blocks.map(pickBlock)
    return {
      sample_sha256: sha256(bytes),
      source_id: imported.sourceId,
      version_id: detail.source.version_id,
      blocks,
      title_crosses_gutter: blocks[0].x + blocks[0].width > blocks[2].x,
      summary_crosses_gutter: blocks[3].x + blocks[3].width > blocks[2].x,
      left_starts_left_of_right: blocks[1].x < blocks[2].x,
      boxes_valid: blocks.every(validBox),
    }
  },
  'table-continuation-01': async ctx => {
    const book = await ctx.newBook('受控跨页版式')
    const bytes = multiPageTable()
    const imported = await ctx.importPdf(book, 'trial.pdf', bytes)
    const initial = await ctx.detail(imported.sourceId)
    const version = await ctx.request('GET', `/api/source-versions/${initial.source.version_id}`)
    const textRecovery = initial.blocks.map(block => recoversText(version, block))
    const tableRows = initial.blocks.filter(block => block.kind === 'table_row')
    let anchor
    try {
      anchor = await ctx.request('GET', `/api/sources/${imported.sourceId}/anchors?page=2&phrase=900%20ms&occurrence=0`)
    } catch (error) {
      anchor = { status: error.status ?? 500 }
    }
    const anchorBlock = initial.blocks[5]
    const anchorWithinBlock = anchor.x != null && anchor.width != null && anchorBlock != null &&
      anchor.x >= anchorBlock.x && anchor.x + anchor.width <= anchorBlock.x + anchorBlock.width

    // A duplicate import is not a reparse request: same bytes again, and a
    // staged file that pretends to be a new parse, must not move the saved text.
    const stage = path.join(ctx.app.dataDir, 'import-staging')
    await mkdir(stage, { recursive: true })
    const asset = `${randomUUID()}.pdf`
    await writeFile(path.join(stage, asset), bytes)
    const [staged] = await ctx.request('POST', '/api/source-imports', {
      items: [{ kind: 'file', name: 'another-name.pdf', asset }], notebook_ids: [book.id], embed: false,
    })
    const queued = await ctx.request('POST', `/api/source-imports/${staged.id}/file`, {
      pages: [{ page: 1, text: 'Different parse' }],
      geometry: { 1: { width: 612, height: 792, items: [{ text: 'Different parse', x: 10, y: 510, width: 64, height: 12 }] } },
    })
    const fake = await waitForJob(ctx.request, queued)
    const afterFake = await ctx.detail(imported.sourceId)
    const repeated = await ctx.importPdf(book, 'trial.pdf', bytes)
    const afterRepeat = await ctx.detail(repeated.sourceId)

    return {
      sample_sha256: sha256(bytes),
      source_id: imported.sourceId,
      version_id: initial.source.version_id,
      blocks: initial.blocks.map(pickBlock),
      tableContinuations: tableRows.map(block => ({
        page: block.table?.start_page, continued: block.table?.continued, repeated_header: block.table?.repeated_header,
      })),
      columnIndexTail: initial.blocks.slice(-2).map(block => block.column_index),
      anchor,
      anchorWithinBlock,
      textRecovery,
      boxesValid: initial.blocks.every(validBox),
      duplicate: {
        version_preserved: afterFake.source.version_id === initial.source.version_id && fake.status === 'completed',
        blocks_preserved: eqJSON(afterFake.blocks, initial.blocks),
        reimport_blocks_preserved: repeated.sourceId === initial.source.id && eqJSON(afterRepeat.blocks, initial.blocks),
      },
    }
  },
  'caption-formula-01': async ctx => {
    const book = await ctx.newBook('结构回归')
    const bytes = captionFormulaPdf()
    const imported = await ctx.importPdf(book, 'sensor-data.pdf', bytes)
    const detail = await ctx.detail(imported.sourceId)
    const blocks = detail.blocks.map(pickBlock)
    const byPage = page => blocks.filter(block => block.page === page)
    const yMonotonic = [1, 2].every(page => {
      const onPage = byPage(page)
      return onPage.every((block, index) => index === 0 || onPage[index - 1].y < block.y)
    })
    return {
      sample_sha256: sha256(bytes),
      source_id: imported.sourceId,
      version_id: detail.source.version_id,
      blocks,
      y_monotonic_within_page: yMonotonic,
      inferred_role_non_paragraph: blocks.every(block => (block.inferred_role === undefined ? true : block.inferred_role === (block.kind !== 'paragraph'))),
      boxes_valid: blocks.every(validBox),
    }
  },
  'scanned-mixed-01': async ctx => {
    const book = await ctx.newBook('扫描回归')
    const bytes = scanFixtures({ heading: 'DIGITAL PAGE HEADER' }).pdf
    const imported = await ctx.importPdf(book, 'mixed.pdf', bytes)
    const detail = await ctx.detail(imported.sourceId)
    const page1 = detail.blocks.filter(block => block.page === 1)
    const page2 = detail.blocks.filter(block => block.page === 2)
    let ocrAnchorStatus = 200
    try {
      await ctx.request('GET', `/api/sources/${imported.sourceId}/anchors?page=2&phrase=OFFLINE&occurrence=0`)
    } catch (error) {
      ocrAnchorStatus = error.status ?? 500
    }
    return {
      sample_sha256: sha256(bytes),
      source_id: imported.sourceId,
      version_id: detail.source.version_id,
      content: detail.content,
      page1Blocks: page1.map(pickBlock),
      page2Blocks: page2.map(pickBlock),
      ocrAnchorStatus,
    }
  },
  'chinese-epub-01': async ctx => {
    const book = await ctx.newBook('中文章节定位')
    const raw = chineseBook()
    const extracted = ctx.extractEpub(raw)
    const job = await ctx.importEpub(book, '中文现场记录', raw, extracted)
    if (job.status !== 'completed') throw new Error(`EPUB import failed: ${job.error}`)
    const detail = await ctx.detail(job.source_id)
    const contentChars = Array.from(detail.content)
    const chunks = (detail.chunks ?? []).map(chunk => ({
      ordinal: chunk.ordinal,
      start_char: chunk.start_char,
      end_char: chunk.end_char,
      reconstructed: contentChars.slice(chunk.start_char, chunk.end_char).join('') === chunk.content,
      content: chunk.content,
    }))
    return {
      sample_sha256: sha256(raw),
      source_id: job.source_id,
      version_id: detail.source.version_id,
      extract_chapters: extracted.chapters,
      extract_chapter_texts: extracted.chapters.map(chapter => Array.from(extracted.content).slice(chapter.start_char, chapter.end_char).join('').trimEnd()),
      extract_digest: extracted.epub_digest,
      source_chapters: detail.chapters,
      source_content: detail.content,
      chunks,
    }
  },
  'version-01': async ctx => {
    const book = await ctx.newBook('版本身份')
    const original = twoColumnPdf()
    const first = await ctx.importPdf(book, 'identity.pdf', original)
    const firstDetail = await ctx.detail(first.sourceId)
    const revised = await ctx.importPdf(book, 'identity-revision.pdf', twoColumnVariantPdf())
    const revisedDetail = await ctx.detail(revised.sourceId)
    const repeat = await ctx.importPdf(book, 'identity.pdf', original)
    const repeatDetail = await ctx.detail(repeat.sourceId)
    const oldAgain = await ctx.detail(first.sourceId)
    return {
      sample_sha256: sha256(original),
      firstId: first.sourceId,
      firstVersionId: firstDetail.source.version_id,
      firstContent: firstDetail.content,
      revisedId: revised.sourceId,
      revisedVersionId: revisedDetail.source.version_id,
      repeatSourceId: repeat.sourceId,
      repeatVersionId: repeatDetail.source.version_id,
      duplicate_version_preserved: repeatDetail.source.version_id === firstDetail.source.version_id,
      duplicate_blocks_preserved: eqJSON(repeatDetail.blocks, firstDetail.blocks),
      revised_new_source: revised.sourceId !== first.sourceId,
      revised_new_version: revisedDetail.source.version_id !== firstDetail.source.version_id,
      old_source_content_unchanged: oldAgain.content === firstDetail.content && oldAgain.source.version_id === firstDetail.source.version_id,
    }
  },
}

// --- comparators: expected data in, per-field rows out ------------------------

function compareBlocks(expected, observed, out) {
  out.push(entry('blocks.count', expected.length, observed.length))
  expected.forEach((block, index) => {
    for (const key of Object.keys(block)) {
      out.push(entry(`blocks[${index}].${key}`, block[key], observed[index]?.[key]))
    }
  })
}

function compareUnits(units, observed, out) {
  units.forEach((unit, unitIndex) => {
    unit.tokens.forEach((token, tokenIndex) => {
      out.push(entry(`units[${unitIndex}].tokens[${tokenIndex}]`, token, observed.blocks[unit.block]?.text ?? null, { contains: true }))
    })
  })
}

const COMPARES = {
  'two-column-01': (goldCase, observed) => {
    const expected = goldCase.expected
    const out = []
    compareBlocks(expected.blocks, observed.blocks, out)
    for (const key of ['title_crosses_gutter', 'summary_crosses_gutter', 'left_starts_left_of_right']) {
      out.push(entry(key, expected[key], observed[key]))
    }
    out.push(entry('boxes_valid', true, observed.blocks.every(validBox)))
    return out
  },
  'table-continuation-01': (goldCase, observed) => {
    const expected = goldCase.expected
    const out = []
    compareBlocks(expected.blocks, observed.blocks, out)
    expected.table_continuations.forEach((row, index) => {
      const actual = observed.tableContinuations[index]
      out.push(entry(`table_continuations[${index}].page`, row.page, actual?.page))
      out.push(entry(`table_continuations[${index}].continued`, row.continued, actual?.continued))
      out.push(entry(`table_continuations[${index}].repeated_header`, row.repeated_header, actual?.repeated_header))
    })
    expected.column_index_tail.forEach((value, index) => {
      out.push(entry(`column_index_tail[${index}]`, value, observed.columnIndexTail[index]))
    })
    compareUnits(expected.units, observed, out)
    out.push(entry('anchor.status', 200, observed.anchor.status ?? 200))
    out.push(entry('anchor.x', expected.anchor.x, observed.anchor.x, { tolerance: expected.anchor.tolerance }))
    out.push(entry('anchor.y', expected.anchor.y, observed.anchor.y, { tolerance: expected.anchor.tolerance }))
    out.push(entry('anchor.within_block', true, observed.anchorWithinBlock))
    observed.textRecovery.forEach((value, index) => out.push(entry(`text_recovery[${index}]`, true, value)))
    out.push(entry('boxes_valid', true, observed.boxesValid))
    for (const key of Object.keys(expected.duplicate)) {
      out.push(entry(`duplicate.${key}`, expected.duplicate[key], observed.duplicate[key]))
    }
    return out
  },
  'caption-formula-01': (goldCase, observed) => {
    const expected = goldCase.expected
    const out = []
    compareBlocks(expected.blocks, observed.blocks, out)
    compareUnits(expected.units, observed, out)
    out.push(entry('y_monotonic_within_page', expected.y_monotonic_within_page, observed.y_monotonic_within_page))
    out.push(entry('inferred_role_non_paragraph', expected.inferred_role_non_paragraph, observed.inferred_role_non_paragraph))
    out.push(entry('boxes_valid', true, observed.boxes_valid))
    // The two forbidden classifications, expressed against the observed roles.
    out.push(entry('forbidden.figure_mention_as_caption', false, observed.blocks[8]?.kind === 'caption'))
    out.push(entry('forbidden.prose_equals_as_equation', false, observed.blocks[3]?.kind === 'equation'))
    return out
  },
  'scanned-mixed-01': (goldCase, observed) => {
    const expected = goldCase.expected
    const out = []
    expected.content_includes.forEach((token, index) => {
      out.push(entry(`content_includes[${index}]`, token, observed.content, { contains: true }))
    })
    expected.page1_block_texts.forEach((text, index) => {
      out.push(entry(`page1_block_texts[${index}]`, text, observed.page1Blocks[index]?.text ?? null))
    })
    expected.page2_block_texts.forEach((text, index) => {
      out.push(entry(`page2_block_texts[${index}]`, text, observed.page2Blocks[index]?.text ?? null))
    })
    out.push(entry('page2_block_count', expected.page2_block_texts.length, observed.page2Blocks.length))
    out.push(entry('page2_includes_ocr', expected.page2_includes_ocr, observed.page2Blocks[0]?.includes_ocr))
    out.push(entry('page2_quality', expected.page2_quality, observed.page2Blocks[0]?.quality))
    out.push(entry('page2_heading_has_box', expected.page2_heading_has_box, observed.page2Blocks[0] ? validBox(observed.page2Blocks[0]) : false))
    out.push(entry('ocr_anchor_status', expected.ocr_anchor_status, observed.ocrAnchorStatus))
    return out
  },
  'chinese-epub-01': (goldCase, observed) => {
    const expected = goldCase.expected
    const out = []
    expected.chapter_titles.forEach((title, index) => {
      out.push(entry(`chapter_titles[${index}]`, title, observed.extract_chapters[index]?.title))
    })
    expected.chapter_texts.forEach((text, index) => {
      out.push(entry(`chapter_texts[${index}]`, text, observed.extract_chapter_texts[index]))
    })
    out.push(entry('chunk_count', expected.chunk_count, observed.chunks.length))
    out.push(entry('digest_matches', expected.digest_matches, observed.extract_digest === observed.sample_sha256))
    expected.units.forEach((token, index) => {
      out.push(entry(`units[${index}]`, token, observed.source_content, { contains: true }))
    })
    out.push(entry('zip_order_first_forbidden', expected.zip_order_first_forbidden, observed.extract_chapters[0]?.title, { notEquals: true }))
    expected.chunk_contains.forEach((item, index) => {
      out.push(entry(`chunk_contains[${index}]`, true, observed.chunks[item.chunk]?.content.includes(item.phrase)))
    })
    expected.chunk_absent.forEach((item, index) => {
      out.push(entry(`chunk_absent[${index}]`, true, observed.chunks[item.chunk]?.content.includes(item.phrase) === false))
    })
    observed.chunks.forEach((chunk, index) => {
      out.push(entry(`chunks[${index}].reconstructed`, true, chunk.reconstructed))
    })
    return out
  },
  'version-01': (goldCase, observed) => {
    const expected = goldCase.expected
    const out = []
    for (const key of Object.keys(expected)) {
      out.push(entry(key, expected[key], observed[key]))
    }
    return out
  },
}

// One-field mutations used by --self-check. Each must produce exactly the named
// failing row, which is how the report shows the comparator can reject a wrong
// page, unit, role or count instead of only agreeing with itself.
const SELF_CHECK_MUTATIONS = {
  'two-column-01': [
    { path: 'blocks[3].text', value: 'SUMMARY: mutated expectation' },
    { path: 'blocks[0].kind', value: 'caption' },
  ],
  'table-continuation-01': [
    { path: 'blocks[5].text', value: 'Gamma 90 ms 4.8 V' },
    { path: 'table_continuations[4].continued', value: false },
    { path: 'anchor.x', value: 0.9 },
  ],
  'caption-formula-01': [
    { path: 'blocks[3].kind', value: 'equation' },
    { path: 'units[0].tokens[0]', value: '42 s' },
  ],
  'scanned-mixed-01': [
    { path: 'page2_block_texts[0]', value: 'WRONG HEADING' },
  ],
  'chinese-epub-01': [
    { path: 'chapter_titles[0]', value: '第二章' },
    { path: 'chunk_count', value: 4 },
  ],
  'version-01': [
    { path: 'duplicate_version_preserved', value: false },
  ],
}

const INDEXED = /\[(\d+)\]/g
function setPath(object, pathText, value) {
  const parts = pathText.replace(INDEXED, '.$1').split('.')
  let cursor = object
  for (const part of parts.slice(0, -1)) cursor = cursor[part]
  cursor[parts.at(-1)] = value
}

// --- registered-suite replay --------------------------------------------------

const SUITE_CASE_MAP = [
  { match: /^T04-B: a two column page/, case_ids: ['two-column-01'] },
  { match: /^R3-T14: borderless rows continue/, case_ids: ['table-continuation-01'] },
  { match: /^R3-T14: table rows, captions and equations/, case_ids: ['table-continuation-01', 'caption-formula-01'] },
  { match: /^R3-T14: OCR supplements/, case_ids: ['scanned-mixed-01'] },
  { match: /^OCR supplements a short native heading/, case_ids: ['scanned-mixed-01'] },
  { match: /^R3-T14: Chinese EPUB nested/, case_ids: ['chinese-epub-01'] },
  { match: /^R3-T14: a duplicate PDF import/, case_ids: ['version-01'] },
  { match: /^EPUB navigation follows the spine/, case_ids: ['version-01'] },
  { match: /^R3-T14: PDF workers stop/, case_ids: ['cancel-01'] },
  { match: /^R3-T14: oversize and malformed/, case_ids: ['cancel-01'] },
  { match: /^R3-T14: only a confirmed cancellation/, case_ids: ['cancel-01'] },
]

function runSuites() {
  const argv = ['--test', '--test-reporter=tap', ...SUITE_FILES]
  let stdout = ''
  let exitCode = 0
  try {
    stdout = execFileSync(process.execPath, argv, { cwd: root, encoding: 'utf8', maxBuffer: 64 * 1024 * 1024, env: process.env })
  } catch (error) {
    stdout = error.stdout?.toString() ?? ''
    exitCode = typeof error.status === 'number' ? error.status : 1
  }
  const tests = []
  for (const line of stdout.split(/\r?\n/)) {
    const match = line.match(/^\s*(not ok|ok)\s+\d+\s+-\s+(.+?)\s*$/)
    if (!match) continue
    const name = match[2]
    const status = match[1] === 'ok' ? (line.includes('# SKIP') ? 'skip' : 'pass') : 'fail'
    tests.push({ name, status })
  }
  return {
    command: `node --test --test-reporter=tap ${SUITE_FILES.join(' ')}`,
    argv,
    exit_code: exitCode,
    tests,
    mapped: tests.map(test => ({
      ...test,
      case_ids: SUITE_CASE_MAP.filter(rule => rule.match.test(test.name)).flatMap(rule => rule.case_ids),
    })),
  }
}

// --- report assembly ----------------------------------------------------------

function buildMarkdown(report) {
  const lines = []
  lines.push('# R3-T14 文档样本逐例差异报告')
  lines.push('')
  lines.push(`- 生成方式: \`node tests/eval/document-gold/report.mjs${report.self_check ? ' --self-check' : ''}\``)
  lines.push(`- gold 文件: \`tests/eval/document-gold/gold-cases.json\` sha256 \`${report.environment.gold_sha256}\``)
  lines.push(`- core: \`${report.environment.core_binary}\` sha256 \`${report.environment.core_sha256}\``)
  lines.push(`- human_review: **not_run**（仓库自制样本，无独立人工标注）`)
  lines.push('')
  lines.push('## 逐例结果')
  lines.push('')
  lines.push('| 案例 | 类别 | 内容检查 | 通过/总数 | 套件用例 | human_review |')
  lines.push('| --- | --- | --- | --- | --- | --- |')
  for (const item of report.cases) {
    const passed = item.checks.filter(check => check.pass).length
    const suiteText = item.registered_suite_tests.map(test => `${test.status}:${test.name}`).join('<br>') || '—'
    lines.push(`| ${item.case_id} | ${item.fixture_class} | ${item.status} | ${passed}/${item.checks.length} | ${suiteText} | ${item.human_review} |`)
  }
  lines.push('')
  if (report.self_check) {
    lines.push('## 比较器自检（临时副本改单字段）')
    lines.push('')
    lines.push('| 案例 | 改动的期望字段 | 新值 | 报告出的字段 | 判定 |')
    lines.push('| --- | --- | --- | --- | --- |')
    for (const check of report.self_check.checks) {
      lines.push(`| ${check.case_id} | ${check.mutation.path} | \`${JSON.stringify(check.mutation.value)}\` | ${(check.detected ?? []).join(', ') || '—'} | ${check.status} |`)
    }
    lines.push('')
    lines.push(`- 原 gold 文件在自检前后哈希一致: **${report.self_check.gold_unchanged}**`)
  }
  lines.push('')
  lines.push('## 仍未覆盖（Not Run）')
  lines.push('')
  for (const item of report.not_run) lines.push(`- ${item}`)
  lines.push('')
  return lines.join('\n')
}

async function main() {
  const argv = process.argv.slice(2)
  const flag = name => {
    const index = argv.indexOf(name)
    if (index === -1) return undefined
    return argv[index + 1]
  }
  const outDir = path.resolve(flag('--out') ?? path.join(root, 'test-output/document-gold-report'))
  const selfCheckRequested = argv.includes('--self-check')
  const only = flag('--only')?.split(',').map(item => item.trim()).filter(Boolean)

  const goldBytes = await readFile(goldPath)
  const goldSha256 = sha256(goldBytes)
  const gold = JSON.parse(goldBytes.toString('utf8'))
  const cases = gold.cases.filter(item => !only || only.includes(item.case_id))
  const reportCases = []

  const app = await startCore()
  const observedByCase = new Map()
  try {
    const ctx = createContext(app)
    for (const goldCase of cases) {
      const start = Date.now()
      try {
        const observed = await RUNNERS[goldCase.case_id](ctx)
        observedByCase.set(goldCase.case_id, observed)
        const checks = COMPARES[goldCase.case_id](goldCase, observed)
        const failed = checks.filter(check => !check.pass)
        reportCases.push({
          case_id: goldCase.case_id,
          fixture_class: goldCase.fixture_class,
          sample_ref: goldCase.sample_ref,
          rights: goldCase.rights,
          human_review: goldCase.human_review,
          source_alias: goldCase.source_alias,
          forbidden: goldCase.forbidden,
          status: failed.length ? 'fail' : 'pass',
          duration_ms: Date.now() - start,
          observed_summary: {
            sample_sha256: observed.sample_sha256 ?? null,
            source_id: observed.source_id ?? null,
            version_id: observed.version_id ?? null,
          },
          metrics: {
            text_recovery: observed.textRecovery ? `${observed.textRecovery.filter(Boolean).length}/${observed.textRecovery.length}` : null,
            anchor_abs_error: observed.anchor?.x != null ? {
              x: Number(Math.abs(observed.anchor.x - goldCase.expected.anchor.x).toFixed(6)),
              y: Number(Math.abs(observed.anchor.y - goldCase.expected.anchor.y).toFixed(6)),
            } : null,
            box_overlap: 'not_applicable',
          },
          checks,
          diffs: failed,
          error: null,
        })
      } catch (error) {
        reportCases.push({
          case_id: goldCase.case_id,
          fixture_class: goldCase.fixture_class,
          sample_ref: goldCase.sample_ref,
          rights: goldCase.rights,
          human_review: goldCase.human_review,
          source_alias: goldCase.source_alias,
          forbidden: goldCase.forbidden,
          status: 'error',
          duration_ms: Date.now() - start,
          checks: [],
          diffs: [],
          error: String(error?.stack ?? error),
        })
      }
    }
  } finally {
    await app.cleanup()
  }

  const suites = runSuites()
  for (const item of reportCases) {
    item.registered_suite_tests = suites.mapped.filter(test => test.case_ids.includes(item.case_id))
  }
  const cancelTests = suites.mapped.filter(test => test.case_ids.includes('cancel-01'))
  reportCases.push({
    case_id: 'cancel-01',
    fixture_class: 'extraction_limits_cancel',
    sample_ref: 'tests/eval/document-gold/cancellation.mjs',
    rights: 'repo_authored_local_test_only',
    human_review: 'not_run',
    source_alias: 'extraction-cancel',
    forbidden: ['cancel_adjacent_job', 'publish_partial_extraction', 'unbounded_large_file'],
    status: cancelTests.length === 0 ? 'not_run' : cancelTests.every(test => test.status === 'pass') ? 'pass' : 'fail',
    duration_ms: null,
    checks: [],
    diffs: [],
    error: null,
    registered_suite_tests: cancelTests,
  })

  let selfCheck = null
  if (selfCheckRequested) {
    const checks = []
    for (const goldCase of cases) {
      const observed = observedByCase.get(goldCase.case_id)
      if (!observed) {
        for (const mutation of SELF_CHECK_MUTATIONS[goldCase.case_id] ?? []) {
          checks.push({ case_id: goldCase.case_id, mutation, detected: [], expected_detection: [mutation.path], status: 'error', reason: 'case produced no observed data' })
        }
        continue
      }
      const baseline = COMPARES[goldCase.case_id](goldCase, observed).filter(check => !check.pass).map(check => check.path)
      for (const mutation of SELF_CHECK_MUTATIONS[goldCase.case_id] ?? []) {
        if (baseline.length) {
          checks.push({ case_id: goldCase.case_id, mutation, detected: baseline, expected_detection: [mutation.path], status: 'fail', reason: 'baseline is not green' })
          continue
        }
        const clone = structuredClone(goldCase)
        setPath(clone.expected, mutation.path, mutation.value)
        const detected = COMPARES[goldCase.case_id](clone, observed).filter(check => !check.pass).map(check => check.path)
        const ok = detected.length === 1 && detected[0] === mutation.path
        checks.push({ case_id: goldCase.case_id, mutation, detected, expected_detection: [mutation.path], status: ok ? 'pass' : 'fail', reason: ok ? null : 'mutation was not reported exactly once' })
      }
    }
    const goldAfter = await readFile(goldPath)
    selfCheck = {
      checks,
      gold_unchanged: sha256(goldAfter) === goldSha256,
      pass: checks.every(check => check.status === 'pass') && sha256(goldAfter) === goldSha256,
    }
  }

  const contentCases = reportCases
  const totals = {
    cases: contentCases.length,
    pass: contentCases.filter(item => item.status === 'pass').length,
    fail: contentCases.filter(item => item.status === 'fail').length,
    error: contentCases.filter(item => item.status === 'error').length,
    not_run: contentCases.filter(item => item.status === 'not_run').length,
    checks: contentCases.reduce((sum, item) => sum + item.checks.length, 0),
    checks_passed: contentCases.reduce((sum, item) => sum + item.checks.filter(check => check.pass).length, 0),
    suite_tests: suites.tests.length,
    suite_tests_passed: suites.tests.filter(test => test.status === 'pass').length,
    human_review_not_run: contentCases.filter(item => item.human_review === 'not_run').length,
  }

  const report = {
    schema: 'document-gold-report/v1',
    ticket: 'R3-T14',
    generated_by: 'tests/eval/document-gold/report.mjs',
    environment: {
      platform: process.platform,
      arch: process.arch,
      node: process.version,
      cwd: root,
      head: (() => { try { return execFileSync('git', ['rev-parse', 'HEAD'], { cwd: root, encoding: 'utf8' }).trim() } catch { return null } })(),
      core_binary: binary,
      core_sha256: sha256(await readFile(binary)),
      gold_file: path.relative(root, goldPath).split(path.sep).join('/'),
      gold_sha256: goldSha256,
    },
    totals,
    cases: contentCases,
    suites,
    self_check: selfCheck,
    not_run: [
      'independent human annotation of the controlled document samples (human_review=not_run on every case)',
      'real licensed two-column / scanned / cross-page-table / caption / formula / Chinese-EPUB documents',
      'real model quality on document questions (tracked by R3-T23)',
      'macOS / Linux reader verification (no such environment on this machine)',
    ],
    note: 'Repo-authored controlled samples only. This report cannot extrapolate real-world recognition rates and is not a substitute for independent human gold.',
  }

  await mkdir(outDir, { recursive: true })
  await writeFile(path.join(outDir, 'report.json'), JSON.stringify(report, null, 2), 'utf8')
  await writeFile(path.join(outDir, 'report.md'), buildMarkdown(report), 'utf8')

  for (const item of contentCases) {
    console.log(`${item.status.toUpperCase().padEnd(6)} ${item.case_id} (${item.checks.filter(check => check.pass).length}/${item.checks.length}) ${item.registered_suite_tests.map(test => test.status).join(',')}`)
  }
  for (const check of selfCheck?.checks ?? []) {
    console.log(`SELF-CHECK ${check.status.toUpperCase()} ${check.case_id} ${check.mutation.path} -> ${(check.detected ?? []).join(',') || 'none'}`)
  }
  console.log(`report: ${path.join(outDir, 'report.json')}`)
  console.log(`totals: ${JSON.stringify(totals)}`)

  const failed = totals.fail + totals.error + totals.not_run
  process.exitCode = failed || (selfCheck && !selfCheck.pass) ? 1 : 0
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  await main()
}
