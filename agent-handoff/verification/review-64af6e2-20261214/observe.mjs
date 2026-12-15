// 64af6e2. Default emits observations. --check also checks the proposed contracts.
// Each scenario uses an isolated core, disposable SQLite and a loopback provider.
import { startCore, mockProvider, waitForJob } from '../../../tests/fixtures.mjs'
import { publishedStudioJob } from '../../../tests/studio-learning-jobs.mjs'

if (process.env.ON_CORE_BIN) throw Error('Unset ON_CORE_BIN so fixtures can check binary freshness.')

async function outcome(run) {
  try { return await run() }
  catch (e) {
    if (!e.status) throw e
    return { status: e.status, code: e.code }
  }
}
async function inspect(run, reply = () => '{}') {
  const app = await startCore()
  let provider
  try {
    provider = await mockProvider({ reply })
    const req = app.core.request.bind(app.core)
    const model = await req('POST', '/api/providers', {
      name: 'Pi check', kind: 'openai', base_url: provider.base_url, chat_model: 'local-fixture', is_default: true,
    })
    const book = await req('POST', '/api/notebooks', { name: 'Synthetic notebook' })
    const base = '/api/notebooks/' + book.id
    const source = (title, content) => req('POST', '/api/sources', { notebook_id: book.id, kind: 'text', title, content })
    return await run({ req, book, base, source, model, provider })
  } finally {
    try { await provider?.close() } finally { await app.cleanup() }
  }
}

async function comparison({ req, source, base }) {
  async function reading(title, content, value) {
    const s = await source(title, content)
    const { source: { version_id } } = await req('GET', '/api/sources/' + s.id)
    if (!version_id) throw Error('Missing source version')
    return { source_id: s.id, source_version_id: version_id, metric: '浓度', condition: '常温', unit: 'µM', value }
  }
  const a = await reading('A', '常温条件，浓度为 42 mM。', 9)
  const b = await reading('B', '常温条件，浓度为 9 µM。', 9)
  const c = await reading('C', '常温条件，浓度未测。', null)
  const compare = (...items) => outcome(async () => {
    const r = await req('POST', base + '/comparisons', { items })
    return r.comparisons.map(row => row.verdict)
  })
  return {
    incorrect_conversion: await compare({ ...a, original_value: 42, conversion_path: 'mM -> µM: *1000' }, b),
    duplicate: await compare(b, b),
    only_one_value: await compare(b, c),
    wrong_version_control: await compare({ ...a, source_version_id: b.source_version_id }, b),
  }
}

async function slides({ req, source, base }) {
  const s = await source('唯一资料', '材料只有这一句。')
  const pages = Array.from({ length: 5 }, (_, n) => ({
    title: '主题 ' + n, bullets: ['要点 ' + n], layout: 'note',
    facts: [{ text: '结论 ' + n, source_id: s.id, page: 999, quote: 'ABSENT-QUOTE-' + n }],
  }))
  const deck = await outcome(() => req('POST', base + '/slide-plans', { goal: '核对引用', purpose: 'slides', source_ids: [s.id], pages }))
  if (!deck.id) return { blocked_at_creation: deck.status }
  const path = '/api/slides/' + deck.id
  const review = await outcome(() => req('POST', path + '/plan/review', {}))
  const generated = await outcome(() => req('POST', path + '/generate', {}))
  const exported = await outcome(async () => !!(await req('GET', path + '/pptx')).base64)
  return { plan: review.plan_review_state ?? review.status, pages: generated.pages?.length, export_received: exported }
}

function podcast(mode) {
  const marker = 'EXCERPT-ONLY-77135'
  const reply = body => String(body.messages[0].content).startsWith('你是播客台词编辑')
    ? JSON.stringify({ lines: ['speaker-host', 'speaker-researcher'].map((speaker_id, i) => ({
      speaker_id, text: '核对实验记录的标记 ' + i, evidence_excerpt: marker,
    })) }) : '## 提纲\n核对资料。'
  return inspect(async ({ req, base, source, provider }) => {
    const s = await source('资料 A', '合成段落。'.repeat(mode === 'tail' ? 3200 : 12) + marker)
    if (mode === 'omitted') await source('资料 B', '这是同一本中的另一篇材料。EXTRA-88273')
    const path = base + '/podcasts'
    const ep = await req('POST', path, {
      title: '标记', briefing: '核对标记', speaker_ids: ['speaker-host', 'speaker-researcher'],
      ...(mode === 'omitted' ? {} : { source_ids: [s.id] }),
    })
    if (mode === 'unlink') await req('DELETE', base + '/sources/' + s.id)
    const job = await outcome(async () => (await waitForJob(req, await req('POST', path + '/' + ep.id + '/speak', {}))).status)
    const detail = await req('GET', path + '/' + ep.id)
    const calls = provider.calls.filter(c => String(c.body.messages[0].content).startsWith('你是播客台词编辑'))
    const sent = JSON.stringify(calls.map(c => c.body.messages))
    return { stored_sources: ep.sources.length, job, script_calls: calls.length, marker_sent: sent.includes(marker),
      extra_sent: sent.includes('EXTRA-88273'), state: detail.status, stale: detail.scope_stale, lines: detail.lines.length }
  }, reply)
}

const chapter = '章节资料中有唯一标记 CHAPTER-1258。'.repeat(8)
const sampleCards = ['第一问', '第二问', '第三问'].map(prompt => ({ prompt, answer: '唯一标记', citation: 'CHAPTER-1258' }))
async function cards({ req, source, base, provider, model }) {
  const s = await source('章节', chapter)
  await req('PATCH', base + '/usage', { request_limit: 0 })
  const control = await outcome(() => req('POST', base + '/artifacts', { kind: 'report', title: '限制对照' }))
  const before = provider.calls.length
  const deck = await outcome(() => req('POST', base + '/learning-decks', { title: '生成卡组', provider_id: model.id,
    generate: { source_id: s.id, start_char: 0, end_char: Array.from(chapter).length } }))
  const usage = await req('GET', base + '/usage')
  const summary = { control_status: control.status, control_code: control.code, calls_before: before,
    model_calls: provider.calls.length - before, request_limit: usage.request_limit, counted: usage.request_count,
    decks: (await req('GET', base + '/workspace')).decks.length, cards: deck.cards?.length,
    status: deck.status, code: deck.code }
  if (!deck.cards?.length) return summary
  const path = '/api/learning-cards/' + deck.cards[0].id + '/review-events'
  const first = await req('POST', path, { request_id: 'probe-1', grade: 'known' })
  const retry = await outcome(() => req('POST', path, { request_id: 'probe-1', grade: 'again' }))
  return { ...summary,
    changed_grade_retry: { status: retry.status, same_event: retry.event?.id === first.event.id, idempotent: retry.idempotent } }
}

const quoteA = '甲站记录的风速为 80 米每秒。'
const quoteB = '乙站记录的风速为 120 米每秒。'
function quizReply(body) {
  const evidence = JSON.parse(body.messages.at(-1).content).evidence
  const cite = quote => ({ ref: evidence.find(item => item.excerpt.includes(quote)).ref, quote })
  return JSON.stringify({ questions: [
    { kind: 'single_choice', prompt: '甲站的读数是多少？', hint: '查看甲站。', options: ['80','120','160'],
      correct_option_indexes: [0], explanation: '甲站为 80。', citations: [cite(quoteA)] },
    { kind: 'multiple_choice', prompt: '涉及哪两站？', hint: '看站名。', options: ['甲站','乙站','丙站'],
      correct_option_indexes: [0,1], explanation: '涉及甲乙两站。', citations: [cite(quoteA),cite(quoteB)] },
    { kind: 'fill_blank', prompt: '乙站的风速读数，填数字。', hint: '查看乙站。', options: [],
      accepted_answers: ['120'], explanation: '乙站为 120。', citations: [cite(quoteB)] },
  ] })
}

async function learning({ req, source, base, model, book }) {
  const a = await source('甲站', quoteA)
  const b = await source('乙站', quoteB)
  const quiz = await publishedStudioJob(req, base + '/quizzes', {
    title: '观察记录', source_ids: [a.id,b.id], kinds: ['single_choice','multiple_choice','fill_blank'],
    question_count: 3, provider_id: model.id,
  }, 'quiz', 1)
  const attempts = base + '/quizzes/' + quiz.id + '/attempts'
  const attempt = await req('POST', attempts, {})
  const answers = attempt.questions.map(q => q.kind === 'fill_blank' ? { question_id: q.id, text: '120' }
    : { question_id: q.id, selected_ids: q.options.slice(0, q.kind === 'single_choice' ? 1 : 2).map(o => o.id) })
  await req('POST', attempts + '/' + attempt.id + '/submit', { base_version: attempt.version, answers })
  const goals = base + '/learning-objectives'
  const goal = await req('POST', goals, { title: '识别风速' })
  const path = goals + '/' + goal.id
  await req('POST', path + '/evidence', { attempt_id: attempt.id })
  const state = async () => (await req('GET', base + '/review-queue')).items[0]?.state
  const before = await state()
  await req('PATCH', path, { base_revision: 1, title: '理解风向' })
  const detail = await req('GET', path)
  const [row] = await req('GET', goals)
  const after = await state()
  const copy = await outcome(async () => {
    const archive = await req('POST', base + '/portable-copy')
    const { notebook } = await req('POST', '/api/portable-copy/import', archive)
    return (await req('GET', '/api/notebooks/' + notebook.id + '/learning-objectives')).length
  })
  return { before, after, total: detail.evidence.length, stale: detail.evidence.filter(e => e.stale).length,
    listed_independent: row.independent_count, notebook_id_correct: row.notebook_id === book.id,
    notebook_id_equals_goal: row.notebook_id === goal.id, copied_goals: copy }
}

const scenarios = {
  comparison: () => inspect(comparison),
  slides: () => inspect(slides),
  podcast_omitted: () => podcast('omitted'),
  podcast_unlink: () => podcast('unlink'),
  podcast_tail: () => podcast('tail'),
  cards: () => inspect(cards, () => JSON.stringify({ cards: sampleCards })),
  learning: () => inspect(learning, quizReply),
}
const observations = {}
for (const [name, run] of Object.entries(scenarios)) {
  try { observations[name] = await run() }
  catch (error) {
    console.error(name, error)
    process.exitCode = 1
  }
}
console.log(JSON.stringify(observations, null, 2))
if (process.argv.includes('--check')) {
  const { comparison: c, slides: s, podcast_unlink: u, podcast_tail: t, cards: d, learning: l } = observations
  const rejects = value => [400,409,422].includes(value?.status) ||
    (Array.isArray(value) && value.length === 1 && ['not_comparable','unknown','conflict'].includes(value[0]))
  const checks = {
    'T15-version-control': c?.wrong_version_control?.status === 404,
    'T15-conversion': rejects(c?.incorrect_conversion),
    'T15-duplicate': rejects(c?.duplicate),
    'T15-missing': rejects(c?.only_one_value),
    'T16-invalid-facts': [400,409,422].includes(s?.blocked_at_creation) ||
      (s?.plan !== 'reviewed' && [400,409,422].includes(s?.export_received?.status)),
    'T17-unlinked': u?.script_calls === 0 && u?.marker_sent === false && u?.lines === 0,
    'T17-tail': t?.script_calls === 1 && t?.marker_sent === false && t?.lines === 0 && t?.state !== 'needs_review',
    'T20-cap-control': d?.control_status === 409 && d?.control_code === 'usage_budget_exhausted' && d?.calls_before === 0,
    'T20-budget': d?.request_limit === 0 && d?.model_calls === 0 && d?.counted === 0 && d?.decks === 0 &&
      d?.status === 409 && d?.code === 'usage_budget_exhausted',
    'T18-identity': l?.notebook_id_correct === true,
    'T19-stale': l?.total === 3 && l?.stale === 3 && l?.before === 'developing' &&
      !!l?.after && !['developing', 'demonstrated'].includes(l.after),
  }
  for (const [name, ok] of Object.entries(checks)) {
    console.error(ok ? 'PASS' : 'FAIL', name)
    if (!ok) process.exitCode = 1
  }
}
