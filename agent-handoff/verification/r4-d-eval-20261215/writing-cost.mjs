// d-eval: a reproducible writing-modification-cost record on the integrated
// product. Synthetic only: generate a draft, apply explicit user edits via the
// real edit route, then report net effort (edited chars / rounds / attribution)
// and run one blind style review decision. No real user, no real model.
import { writeFile, mkdir } from 'node:fs/promises'
import { startCore, mockProvider } from '../../../tests/fixtures.mjs'

const DRAFT = [
  '## 结论',
  '干燥条件下，样品的日均响应时间为 42 ms，支持当前方案 [1]。',
  '',
  '## 局限',
  '只测了一个批次，不能外推 [1]。',
].join('\n')
const EDITED = [
  '## 结论',
  '干燥条件下，我们站点的日均响应时间为 42 ms，支持当前方案 [1]。',
  '',
  '## 局限',
  '只测了一个批次，数据不能外推到雨季 [1]。',
].join('\n')

const provider = await mockProvider({ reply: async () => DRAFT })
const app = await startCore()
try {
  const request = app.core.request.bind(app.core)
  await request('POST', '/api/providers', {
    name: 'cost fixture', kind: 'openai', base_url: provider.base_url, chat_model: 'cost-fixture', is_default: true,
  })
  const book = await request('POST', '/api/notebooks', { name: '修改成本' })
  const source = await request('POST', '/api/sources', {
    notebook_id: book.id, title: '批次记录', kind: 'text',
    content: '干燥条件下，样品的日均响应时间为 42 ms。只测了一个批次，不能外推。',
  })
  const created = await request('POST', `/api/notebooks/${book.id}/artifacts`, {
    kind: 'report', title: '修改成本样例', source_ids: [source.id],
  })
  const sectionId = created.sections[0].id
  const before = created.sections[0].body
  const started = Date.now()
  const edited = await request('PATCH', `/api/artifacts/${created.artifact.id}/sections/${sectionId}`, {
    base_revision_id: created.revision.id, body: EDITED, intent: 'user_edit',
  })
  const rounds = 1
  const commonPrefix = (() => { let i = 0; while (i < before.length && i < EDITED.length && before[i] === EDITED[i]) i += 1; return i })()
  const commonSuffix = (() => { let i = 0; while (i < before.length - commonPrefix && i < EDITED.length - commonPrefix && before[before.length - 1 - i] === EDITED[EDITED.length - 1 - i]) i += 1; return i })()
  const editedChars = Math.max(before.length, EDITED.length) - commonPrefix - commonSuffix
  const detail = await request('GET', `/api/artifacts/${created.artifact.id}`)
  const sections = detail.sections ?? edited.sections ?? []
  const authorship = detail.authorship ?? edited.authorship ?? null
  const sampleView = await request('GET', `/api/notebooks/${book.id}/writing-samples`)
  const record = {
    fixture: 'synthetic',
    draft_chars: before.length,
    edited_chars: editedChars,
    edit_rounds: rounds,
    elapsed_ms: Date.now() - started,
    attribution_segments: Array.isArray(authorship?.segments) ? authorship.segments.length : null,
    attribution_origins: Array.isArray(authorship?.segments) ? [...new Set(authorship.segments.map(segment => segment.origin))].sort() : null,
    samples_recorded: sampleView.counts?.samples ?? sampleView.samples?.length ?? null,
    blind_review: 'not_run: 需要先有用户样本确认的体裁规则（T18 套件已独立验证盲评流程）',
    provider_calls: provider.calls.filter(call => call.path.endsWith('/chat/completions')).length,
  }
  await mkdir('agent-handoff/verification/r4-d-eval-20261215', { recursive: true })
  await writeFile('agent-handoff/verification/r4-d-eval-20261215/writing-cost.json', `${JSON.stringify(record, null, 2)}\n`)
  console.log(JSON.stringify(record, null, 2))
} finally {
  await provider.close()
  await app.cleanup()
}
