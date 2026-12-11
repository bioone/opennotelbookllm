// T09-C. The same artifact revision exports as Markdown and as a standalone
// HTML document. Both name the revision they came from and carry the sources
// the artifact rests on plus its generation manifest; a body that contains
// markup stays text in the HTML.
import test from 'node:test'
import assert from 'node:assert/strict'
import { mockProvider, startCore } from './fixtures.mjs'

const answer = `## 核心结论

样本浓度为 42 mM，<b>不要加粗</b>。[1]

## 对照

样本 B 为 7 mM。[2]
`

async function seed() {
  const provider = await mockProvider({ reply: () => answer })
  const app = await startCore()
  const request = app.core.request.bind(app.core)
  await request('POST', '/api/providers', {
    name: 'Export model', kind: 'openai', base_url: provider.base_url, chat_model: 'export-model', is_default: true,
  })
  const book = await request('POST', '/api/notebooks', { name: '导出作品' })
  await request('POST', '/api/sources', { notebook_id: book.id, title: '论文甲', kind: 'text', content: '样本 A 的测量值是 42 mM。' })
  await request('POST', '/api/sources', { notebook_id: book.id, title: '论文乙', kind: 'text', content: '样本 B 的测量值是 7 mM。' })
  return { provider, app, request, book }
}

test('T09-C: one revision exports as Markdown and HTML with sources and a manifest', { timeout: 20_000 }, async t => {
  const fx = await seed()
  t.after(fx.app.cleanup)
  t.after(fx.provider.close)
  const created = await fx.request('POST', `/api/notebooks/${fx.book.id}/artifacts`, { kind: 'report', title: '浓度比较' })
  const id = created.artifact.id

  const md = await fx.request('GET', `/api/artifacts/${id}/export-markdown`)
  const html = await fx.request('GET', `/api/artifacts/${id}/export-html`)
  assert.equal(md.revision_number, 1)
  assert.equal(html.revision_number, 1)
  assert.equal(md.title, '浓度比较')
  assert.equal(html.title, '浓度比较')

  // Both formats carry the sections, the sources and the manifest of this revision.
  for (const [format, text] of [['markdown', md.markdown], ['html', html.html]]) {
    assert.ok(text.includes('核心结论'), `${format} keeps the heading`)
    assert.ok(text.includes('样本浓度为 42 mM'), `${format} keeps the body`)
    assert.ok(text.includes('论文甲'), `${format} lists the source it rests on`)
    assert.ok(text.includes('生成清单'), `${format} carries the manifest`)
    assert.ok(text.includes('第 1 版'), `${format} names the revision`)
    assert.ok(text.includes('export-model'), `${format} names the model`)
    assert.ok(text.includes('引用来源数：2'), `${format} counts the sources`)
  }

  // The HTML document escapes what a section body contains.
  assert.ok(html.html.startsWith('<!DOCTYPE html>'))
  assert.ok(html.html.includes('&lt;b&gt;不要加粗&lt;/b&gt;'))
  assert.ok(!html.html.includes('<b>不要加粗</b>'), 'markup in a body stays text')

  // Editing a section creates revision two; both exports follow it.
  const edited = created.sections[1]
  await fx.request('PATCH', `/api/artifacts/${id}/sections/${edited.id}`, {
    base_revision_id: created.revision.id,
    body: '这一节改为人工说明。',
  })
  const md2 = await fx.request('GET', `/api/artifacts/${id}/export-markdown`)
  const html2 = await fx.request('GET', `/api/artifacts/${id}/export-html`)
  assert.equal(md2.revision_number, 2)
  assert.equal(html2.revision_number, 2)
  for (const text of [md2.markdown, html2.html]) {
    assert.ok(text.includes('这一节改为人工说明。'))
    assert.ok(text.includes('第 2 版'))
    assert.ok(text.includes('人工修订'))
  }
})

// R2-T17. An export that a user starts while reading a historical revision must
// carry that revision, not silently follow the head. The revision subresource
// pins it; the old parameterless route still follows the head; and a revision
// that belongs to another artifact is refused rather than rendered.
test('R2-T17: an export can pin the displayed revision, and a foreign revision is refused', { timeout: 20_000 }, async t => {
  const fx = await seed()
  t.after(fx.app.cleanup)
  t.after(fx.provider.close)
  const created = await fx.request('POST', `/api/notebooks/${fx.book.id}/artifacts`, { kind: 'report', title: '浓度比较' })
  const id = created.artifact.id
  const edited = await fx.request('PATCH', `/api/artifacts/${id}/sections/${created.sections[1].id}`, {
    base_revision_id: created.revision.id,
    body: 'R2-ONLY-BODY-SENTINEL',
  })
  assert.equal(edited.revision.revision_number, 2)

  // The pinned revision renders its own sections and names itself in the file.
  const mdOld = await fx.request('GET', `/api/artifacts/${id}/revisions/${created.revision.id}/export-markdown`)
  const htmlOld = await fx.request('GET', `/api/artifacts/${id}/revisions/${created.revision.id}/export-html`)
  assert.equal(mdOld.revision_id, created.revision.id)
  assert.equal(htmlOld.revision_id, created.revision.id)
  assert.equal(mdOld.revision_number, 1)
  assert.equal(htmlOld.revision_number, 1)
  for (const text of [mdOld.markdown, htmlOld.html]) {
    assert.ok(text.includes('样本 B 为 7 mM。'), 'the pinned export keeps the R1 body')
    assert.ok(!text.includes('R2-ONLY-BODY-SENTINEL'), 'the pinned export must not silently read the head')
    assert.ok(text.includes('第 1 版'))
  }
  assert.ok(mdOld.markdown.includes(created.revision.id), 'the Markdown file names the revision it came from')
  assert.ok(htmlOld.html.includes(created.revision.id), 'the HTML file names the revision it came from')

  // Without a revision the export still follows the head, as before.
  const mdHead = await fx.request('GET', `/api/artifacts/${id}/export-markdown`)
  assert.equal(mdHead.revision_number, 2)
  assert.ok(mdHead.markdown.includes('R2-ONLY-BODY-SENTINEL'))

  // A revision from another artifact must not render through this one.
  const other = await fx.request('POST', `/api/notebooks/${fx.book.id}/artifacts`, { kind: 'report', title: '另一篇' })
  await assert.rejects(
    fx.request('GET', `/api/artifacts/${id}/revisions/${other.revision.id}/export-markdown`),
    error => error.status === 404,
  )
  await assert.rejects(
    fx.request('GET', `/api/artifacts/${id}/revisions/${other.revision.id}/export-html`),
    error => error.status === 404,
  )
})
