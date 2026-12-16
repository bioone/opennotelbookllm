// Phase B first-scenario fixture: two papers that disagree on the same
// question, plus the reader's own annotation. The disagreement is real but
// explainable — different site/condition and a different metric — so the
// report must surface the difference instead of averaging it away, and the
// personal note must narrow the conclusion to the reader's condition.
//
// Reusable by tests/r4-scenario.test.mjs and the scale variant. Content is
// synthetic; no personal data.

export const MARKERS = {
  paperA: 'MARKER_A_HIGH_FREQUENCY',
  paperB: 'MARKER_B_DRY_SEASON',
  annotation: 'MARKER_ANNOTATION_PERSONAL',
  longAppendix: 'MARKER_LONG_APPENDIX_TAIL',
}

export const PAPER_A = `# 雨季山谷站：高频采样的现场报告

在雨季条件下，单台设备连续 30 天观测。测得瞬时峰值延迟 42 ms，结论支持高频采样，显著优于低频采样（每分钟 1 次）。
局限：只测了一台设备、一个雨季站点，样本不能外推到其他季节或站点。
${MARKERS.paperA}`

export const PAPER_B = `# 干燥平原站：低频采样的对照报告

在干燥条件下，多台设备记录日均值（每小时 1 次）。测得日均延迟 42 ms，结论不支持高频采样的必要性，低频足以支撑日均判断。
口径说明：本报告比较的是日均值；瞬时峰值的丢失不影响日均结论。
${MARKERS.paperB}`

export const ANNOTATION = `我关心的是我们自己的站点在干燥季节的表现；A 的样本全部来自雨季，而且只看瞬时峰值。
${MARKERS.annotation}`

export const QUESTION = '干燥季节、我们自己的站点上，哪种采样策略更可靠？'
export const DECISION_QUESTION = '我们要不要把现有站点升级成高频采样？请给出决策和建议条件。'

/// Seed a notebook with the two disagreeing papers and the personal note.
export async function seedScenario(request) {
  const book = await request('POST', '/api/notebooks', { name: '采样策略专题' })
  const paperA = await request('POST', '/api/sources', {
    notebook_id: book.id, title: '雨季山谷站：高频采样', kind: 'text', content: PAPER_A,
  })
  const paperB = await request('POST', '/api/sources', {
    notebook_id: book.id, title: '干燥平原站：低频采样', kind: 'text', content: PAPER_B,
  })
  const annotation = await request('POST', '/api/notes', {
    notebook_id: book.id, title: '我的批注：只有干燥季节算数', content: ANNOTATION,
  })
  return { book, base: `/api/notebooks/${book.id}`, paperA, paperB, annotation }
}

/// A source whose parse the fixture pretends failed: used by the scale variant
/// to prove unread/unparseable material is reported and never counted as read.
export async function seedUnreadable(request, notebookId, index) {
  return request('POST', '/api/sources', {
    notebook_id: notebookId, title: `不可解析资料 ${index}`, kind: 'text',
    content: `这份资料没有可读正文。UNPARSEABLE_${index}`,
  })
}

/// Build the scale variant of the same question: `normal` synthetic papers on
/// top of the two opposing ones plus the annotation, one >50k-char paper that
/// cannot fit a single window, and `unreadable` sources with no readable body
/// (imported without pages, the same shape a failed parse leaves behind).
/// Returns the ids so a report test can compare the claimed coverage against
/// what was really sent.
export async function seedScaleScenario(request, { dataDir, normal = 17, unreadable = 2 } = {}) {
  const seeded = await seedScenario(request)
  const sources = [seeded.paperA, seeded.paperB]
  for (let index = 1; index <= normal; index += 1) {
    const paper = await request('POST', '/api/sources', {
      notebook_id: seeded.book.id, title: `迁移对照资料 ${index}`, kind: 'text',
      content: `第 ${index} 份对照资料：站点条件不同，采样频率与日均口径的结论各异。SCALE_MARKER_${index} ${'论证文字。'.repeat(200)}`,
    })
    sources.push(paper)
  }
  const long = await request('POST', '/api/sources', {
    notebook_id: seeded.book.id, title: '超长附录（>50k）', kind: 'text',
    content: `${'长段落。'.repeat(13000)}${MARKERS.longAppendix}`,
  })
  sources.push(long)
  const unreadableIds = []
  for (let index = 1; index <= unreadable; index += 1) {
    const placeholder = await request('POST', '/api/sources', {
      notebook_id: seeded.book.id, title: `不可解析资料 ${index}`, kind: 'text',
      content: `这份资料的解析正文由夹具移除，模拟解析失败。UNPARSEABLE_${index}`,
    })
    unreadableIds.push(placeholder.id)
  }
  // Remove the readable body the way a failed parse leaves a source behind:
  // the record exists (linked, listed) but has no chunks to read.
  const { DatabaseSync } = await import('node:sqlite')
  const { join } = await import('node:path')
  const db = new DatabaseSync(join(dataDir, 'notebook.sqlite3'))
  try {
    db.exec('BEGIN IMMEDIATE')
    const drop = db.prepare('DELETE FROM chunks WHERE source_id=?')
    const fail = db.prepare("UPDATE sources SET status='failed' WHERE id=?")
    for (const id of unreadableIds) {
      drop.run(id)
      fail.run(id)
    }
    db.exec('COMMIT')
  } finally {
    db.close()
  }
  return { ...seeded, sources, long, unreadable: unreadableIds }
}
