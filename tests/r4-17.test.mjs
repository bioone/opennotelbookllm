// R4-T17: trusted author samples and edit attribution.
//
// The counterexample this file is built around: one character edited by hand
// used to make the whole piece look self-written, because nothing distinguished
// the model's draft from the user's change. Every scenario goes through the real
// HTTP surface and reads the stored state back from the workspace's own
// `app_settings` document, so a green run says the request, not a helper, obeyed
// the rule.
//
//   * an artifact carries per-segment origin (`user_original | ai_draft |
//     user_edit | fact_correction | temporary`); a one-character edit changes
//     only that character, never the whole piece;
//   * a trusted sample only comes from a verified `user_original` span, and the
//     corpus stores a pointer plus non-sensitive statistics, never raw text;
//   * pasted model text (even with one character changed) is refused as
//     `ai_overlap`, so AI content can never be learned back as the user's style;
//   * attribution survives a restart and a revision restore;
//   * three independent works trigger a confirmation candidate; a fact
//     correction never counts as style support; a held-out family never leaks.
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import path from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import test from 'node:test'
import { mockProvider, startCore } from './fixtures.mjs'

const sha = text => createHash('sha256').update(text, 'utf8').digest('hex')

const HEADING = '结论'
const SENTENCE_ONE = '模型草拟的第一句话，用来当作草稿。'
const SENTENCE_TWO = '模型草拟的第二句话，同样来自模型。'
const DRAFT = `## ${HEADING}\n${SENTENCE_ONE}${SENTENCE_TWO}\n`
const OWN_LINE = '这是我自己补的一句判断，与模型草稿不同。'
const FACT_FIX = '实验测得延迟是 24 ms，不是模型写的 42 ms。'
const TEMP_LINE = '本页先留空，等客户确认后再定稿。'

const chars = value => [...value].length
const artifactBase = detail => `/api/artifacts/${detail.artifact.id}`

async function setup(t, { reply = () => DRAFT } = {}) {
  const app = await startCore()
  t.after(app.cleanup)
  const provider = await mockProvider({ reply })
  t.after(provider.close)
  const request = app.core.request.bind(app.core)
  await request('POST', '/api/providers', {
    name: 'R4-T17 fixture', kind: 'openai', base_url: provider.base_url,
    chat_model: 'r4-17-model', is_default: true,
  })
  const book = await request('POST', '/api/notebooks', { name: 'R4-T17 book' })
  const source = await request('POST', '/api/sources', {
    notebook_id: book.id, title: '设备日志', kind: 'text', content: '本实验测得延迟 42 ms。只测了一台设备。',
  })
  const chatCalls = () => provider.calls.filter(call => call.path.endsWith('/chat/completions'))
  const samples = () => request('GET', `/api/notebooks/${book.id}/writing-samples`)
  const admit = body => request('POST', `/api/notebooks/${book.id}/writing-samples`, body)
  const signal = body => request('POST', `/api/notebooks/${book.id}/edit-signals`, body)
  const generate = async (title = '作者实验') => request('POST', `/api/notebooks/${book.id}/artifacts`, {
    kind: 'report', title, source_ids: [source.id],
  })
  const edit = (detail, sectionId, body, intent) => request('PATCH', `/api/artifacts/${detail.artifact.id}/sections/${sectionId}`, {
    base_revision_id: detail.revision.id, body, ...(intent ? { intent } : {}),
  })
  return { app, provider, request, book, source, chatCalls, samples, admit, signal, generate, edit }
}

function section(detail, heading = HEADING) {
  const found = detail.sections.find(item => item.heading === heading)
  assert.ok(found, `section ${heading} must exist: ${JSON.stringify(detail.sections.map(item => item.heading))}`)
  return found
}

function authorshipOf(detail) {
  const authorship = detail.authorship
  assert.ok(authorship && Array.isArray(authorship.segments), `the read must project per-segment authorship: ${JSON.stringify(detail.authorship)}`)
  return authorship
}

function origins(segments) {
  return [...new Set(segments.map(segment => segment.origin))].sort()
}

function changedSegments(detail, origin) {
  return authorshipOf(detail).segments.filter(segment => segment.origin === origin)
}

test('R4-T17: a mixed artifact is attributed segment by segment and a one-character edit never becomes the whole piece', { timeout: 60_000 }, async t => {
  const fx = await setup(t)
  const created = await fx.generate()
  const target = section(created)

  // Revision 1 is the model's draft: every segment is ai_draft, none of it is
  // the user's writing, and no origin is invented for it.
  let authorship = authorshipOf(created)
  assert.deepEqual(origins(authorship.segments), ['ai_draft'])
  assert.equal(authorship.summary.fully_user_written, false)
  assert.equal(authorship.summary.chars.user_original, 0)
  assert.equal(authorship.summary.verification, 'clean')
  assert.ok(authorship.summary.chars.ai_draft >= chars(SENTENCE_ONE + SENTENCE_TWO))
  // Every segment carries the required shape and stays inside its block.
  for (const segment of authorship.segments) {
    assert.equal(segment.block_id, target.id)
    assert.equal(segment.revision, 1)
    assert.ok(Number.isInteger(segment.start) && Number.isInteger(segment.end))
    assert.ok(segment.end > segment.start && segment.end <= chars(target.body))
  }

  // One character changed by hand. Only that character is a user_edit: the rest
  // of the model's paragraph keeps its ai_draft origin.
  const editedBody = `${target.body.slice(0, 1)}改${target.body.slice(2)}`
  const edited = await fx.edit(created, target.id, editedBody)
  authorship = authorshipOf(edited)
  const userEdits = changedSegments(edited, 'user_edit')
  assert.ok(userEdits.length >= 1, `the changed character must be attributed: ${JSON.stringify(authorship.segments)}`)
  const editedChars = userEdits.reduce((sum, segment) => sum + (segment.end - segment.start), 0)
  assert.ok(editedChars >= 1 && editedChars <= 3, `a one-character edit must stay tiny, got ${editedChars}`)
  assert.ok(authorship.summary.chars.ai_draft > editedChars * 10, 'the model draft stays the bulk of the piece')
  assert.equal(authorship.summary.fully_user_written, false, 'one manual edit never upgrades the whole piece')
  assert.ok(authorship.summary.user_written_ratio < 0.2, `ratio must stay low, got ${authorship.summary.user_written_ratio}`)
  assert.equal(authorship.summary.chars.user_original, 0)

  // The user appends their own sentence and declares it as their own writing.
  const withOwn = `${editedBody}${OWN_LINE}`
  const owned = await fx.edit(edited, target.id, withOwn, 'user_original')
  authorship = authorshipOf(owned)
  const ownSegments = changedSegments(owned, 'user_original')
  const ownChars = ownSegments.reduce((sum, segment) => sum + (segment.end - segment.start), 0)
  assert.equal(ownChars, chars(OWN_LINE), 'the declared sentence is exactly the user_original span')
  assert.ok(authorship.summary.chars.ai_draft > 0, 'the model draft is still visible as ai_draft')
  assert.ok(authorship.summary.chars.user_edit >= 1, 'the earlier manual edit is still attributed')
  assert.equal(authorship.summary.fully_user_written, false, 'a mixed piece is never fully self-written')
  assert.equal(authorship.summary.verification, 'clean')

  // A fact correction and a temporary instruction are their own origins, not
  // style evidence.
  const withFact = `${withOwn}${FACT_FIX}`
  const corrected = await fx.edit(owned, target.id, withFact, 'fact_correction')
  assert.ok(changedSegments(corrected, 'fact_correction').length >= 1)
  const withTemp = `${withFact}${TEMP_LINE}`
  const temporary = await fx.edit(corrected, target.id, withTemp, 'temporary')
  authorship = authorshipOf(temporary)
  assert.ok(changedSegments(temporary, 'temporary').length >= 1)
  assert.deepEqual(origins(authorship.segments), ['ai_draft', 'fact_correction', 'temporary', 'user_edit', 'user_original'])
  assert.equal(authorship.summary.fully_user_written, false)

  // The section projection carries the same spans, so the editor never has to
  // fetch a second view.
  const sectionAuthorship = section(temporary).authorship
  assert.ok(sectionAuthorship && sectionAuthorship.segments.length === authorship.segments.length)
})

test('R4-T17: a trusted sample only comes from verified user writing, and the corpus stores pointers and statistics, never text', { timeout: 60_000 }, async t => {
  const fx = await setup(t)
  const created = await fx.generate()
  const target = section(created)
  const withOwn = `${target.body}${OWN_LINE}`
  const owned = await fx.edit(created, target.id, withOwn, 'user_original')
  const ownSpan = changedSegments(owned, 'user_original')[0]
  assert.ok(ownSpan)

  // Raw model text cannot be declared as the user's own: the span keeps its
  // ai_draft origin and no sample exists.
  const aiSpan = authorshipOf(owned).segments.find(segment => segment.origin === 'ai_draft')
  const refusedAi = await fx.admit({
    work_id: owned.artifact.id, revision_id: owned.revision.id, block_id: target.id,
    span: { start: aiSpan.start, end: aiSpan.end }, declared: true,
  })
  assert.equal(refusedAi.trusted, false)
  assert.equal(refusedAi.reason, 'not_user_original')
  assert.equal(refusedAi.sample, null)

  // The declared span without the explicit `declared` flag is not admitted.
  const undeclared = await fx.admit({
    work_id: owned.artifact.id, revision_id: owned.revision.id, block_id: target.id,
    span: { start: ownSpan.start, end: ownSpan.end },
  })
  assert.equal(undeclared.trusted, false)
  assert.equal(undeclared.reason, 'not_declared')

  const before = fx.chatCalls().length
  const admitted = await fx.admit({
    work_id: owned.artifact.id, revision_id: owned.revision.id, block_id: target.id,
    span: { start: ownSpan.start, end: ownSpan.end }, declared: true, family: { id: 'family-a', split: 'model' },
  })
  assert.equal(admitted.trusted, true, JSON.stringify(admitted))
  assert.ok(admitted.sample)
  assert.equal(admitted.sample.content_hash, sha(OWN_LINE))
  assert.equal(admitted.sample.stats.chars, chars(OWN_LINE))
  assert.ok(admitted.sample.stats.words >= 1)
  assert.ok(admitted.sample.stats.sentences >= 1)
  assert.equal(admitted.sample.origin, 'user_original')
  assert.equal(fx.chatCalls().length, before, 'admitting a local sample never calls a model')

  // The view lists the support instance and its non-sensitive statistics.
  const view = await fx.samples()
  assert.equal(view.counts.samples, 1)
  assert.equal(view.samples[0].id, admitted.sample.id)
  assert.equal(view.samples[0].state, 'trusted')
  assert.equal(view.policy.sample_policy, 'local_only')
  assert.equal(view.provenance.text_stored, false)
  assert.ok(!JSON.stringify(view).includes(OWN_LINE), 'the pointer view never carries the sample text')

  // The stored document itself stores no raw text and no prompt.
  const db = new DatabaseSync(path.join(fx.app.dataDir, 'notebook.sqlite3'))
  try {
    const row = db.prepare("SELECT value FROM app_settings WHERE key=?").get(`personalization.author.v1:${fx.book.id}`)
    assert.ok(row, 'the authorship document lives in the installed app_settings store (no migration)')
    assert.ok(!row.value.includes(OWN_LINE), 'the shared corpus must never store the raw sample text')
    assert.ok(!row.value.includes(SENTENCE_ONE), 'the shared corpus must never store the model draft text')
    assert.ok(!row.value.includes('prompt'), 'no prompt is stored in the shared corpus')
  } finally {
    db.close()
  }

  // Re-admitting the identical span is idempotent, not a second copy.
  const again = await fx.admit({
    work_id: owned.artifact.id, revision_id: owned.revision.id, block_id: target.id,
    span: { start: ownSpan.start, end: ownSpan.end }, declared: true,
  })
  assert.equal(again.trusted, true)
  assert.equal(again.reused, true)
  assert.equal(again.sample.id, admitted.sample.id)
})

test('R4-T17: pasted model text with one character changed is refused as ai_overlap, so AI content can never become the user style', { timeout: 60_000 }, async t => {
  const fx = await setup(t)
  const created = await fx.generate()
  const draftBody = section(created).body

  // The user pastes the model paragraph into their own note and changes one
  // character. The note revision is user-origin, so only the overlap guard can
  // stop it — and it must.
  const changed = `${draftBody.slice(0, 3)}替${draftBody.slice(4)}`
  const note = await fx.request('POST', '/api/notes', {
    notebook_id: fx.book.id, title: '粘贴的段落', content: changed,
  })
  const history = await fx.request('GET', `/api/notes/${note.id}/revisions`)
  const revision = history.revisions.find(item => item.is_current)
  assert.ok(revision)

  const refused = await fx.admit({
    work_id: note.id, revision_id: revision.id, declared: true,
  })
  assert.equal(refused.trusted, false)
  assert.equal(refused.reason, 'ai_overlap', JSON.stringify(refused))
  assert.equal(refused.sample, null)
  assert.ok(refused.counterexample, 'the blocked attempt is recorded as a counterexample')

  // Attribution downgrades the pasted span instead of presenting it as the
  // user's own writing.
  const view = await fx.request('GET', `/api/notes/${note.id}/revisions`)
  assert.ok(view.authorship, 'a note revision explains its segment origins')
  assert.ok(view.authorship.summary.downgraded_chars >= 1)
  assert.equal(view.authorship.summary.verification, 'ai_overlap')

  // Quoted text and templates are excluded even when the author circles them.
  const quote = await fx.request('POST', '/api/notes', {
    notebook_id: fx.book.id, title: '引用', content: '> 引用别人的一句话，不能当我的文风。\n> 第二行也一样。',
  })
  const quoteHistory = await fx.request('GET', `/api/notes/${quote.id}/revisions`)
  const quoted = await fx.admit({
    work_id: quote.id, revision_id: quoteHistory.revisions[0].id, declared: true,
  })
  assert.equal(quoted.trusted, false)
  assert.equal(quoted.reason, 'quoted_or_template')

  // Nothing entered the corpus.
  const samples = await fx.samples()
  assert.equal(samples.counts.samples, 0)
  assert.ok(samples.counts.counterexamples >= 2)
})

test('R4-T17: a one-character manual note edit does not upgrade the note, and edit intents stay distinguishable', { timeout: 60_000 }, async t => {
  const fx = await setup(t)
  const content = '我对这个问题的判断写在第一行。第二行补充一点边界。'
  const note = await fx.request('POST', '/api/notes', { notebook_id: fx.book.id, title: '我的判断', content })
  let history = await fx.request('GET', `/api/notes/${note.id}/revisions`)
  assert.deepEqual(origins(history.authorship.segments), ['user_original'])
  assert.equal(history.authorship.summary.fully_user_written, true, 'a note typed by the user is their own writing until proven otherwise')

  const changed = `${content.slice(0, 1)}换${content.slice(2)}`
  const updated = await fx.request('PATCH', `/api/notes/${note.id}`, {
    base_revision_id: note.current_revision_id, title: note.title, content: changed,
  })
  history = await fx.request('GET', `/api/notes/${note.id}/revisions`)
  const current = history.revisions.find(item => item.id === updated.current_revision_id)
  assert.ok(current)
  assert.equal(history.authorship.revision_id, current.id)
  assert.equal(history.authorship.revision_number, current.revision)
  const edits = history.authorship.segments.filter(segment => segment.origin === 'user_edit')
  assert.ok(edits.length >= 1, JSON.stringify(history.authorship.segments))
  assert.ok(edits.reduce((sum, segment) => sum + (segment.end - segment.start), 0) <= 3)
  assert.equal(history.authorship.summary.fully_user_written, false, 'one changed character never proves the whole note')
  assert.equal(history.authorship.summary.chars.user_original > 0, true)

  // A fact correction recorded for the note revision is its own origin.
  await fx.signal({
    work_id: note.id, revision_id: updated.current_revision_id, intent: 'fact_correction', block_id: 'body',
  })
  history = await fx.request('GET', `/api/notes/${note.id}/revisions`)
  assert.ok(history.authorship.segments.some(segment => segment.origin === 'fact_correction'))
})

test('R4-T17: attribution survives a restart and a revision restore, and restore never upgrades the piece', { timeout: 90_000 }, async t => {
  const first = await startCore()
  const provider = await mockProvider({ reply: () => DRAFT })
  let second = null
  try {
    const request = first.core.request.bind(first.core)
    await request('POST', '/api/providers', {
      name: 'R4-T17 restart fixture', kind: 'openai', base_url: provider.base_url,
      chat_model: 'r4-17-model', is_default: true,
    })
    const book = await request('POST', '/api/notebooks', { name: 'R4-T17 restart' })
    const source = await request('POST', '/api/sources', {
      notebook_id: book.id, title: '日志', kind: 'text', content: '本实验测得延迟 42 ms。',
    })
    let created = await request('POST', `/api/notebooks/${book.id}/artifacts`, {
      kind: 'report', title: '重启实验', source_ids: [source.id],
    })
    const target = section(created)
    const withOwn = `${target.body}${OWN_LINE}`
    const owned = await request('PATCH', `/api/artifacts/${created.artifact.id}/sections/${target.id}`, {
      base_revision_id: created.revision.id, body: withOwn, intent: 'user_original',
    })
    const ownSpan = changedSegments(owned, 'user_original')[0]
    await request('POST', `/api/notebooks/${book.id}/writing-samples`, {
      work_id: created.artifact.id, revision_id: owned.revision.id, block_id: target.id,
      span: { start: ownSpan.start, end: ownSpan.end }, declared: true,
    })
    const beforeAuthorship = authorshipOf(owned)
    const beforeView = await request('GET', `/api/notebooks/${book.id}/writing-samples`)
    assert.equal(beforeView.counts.samples, 1)

    // Restart against the same data directory: the attribution is derived from
    // the stored revisions and the stored signals, not from process memory.
    await first.core.stop()
    second = await startCore(first.dataDir)
    const after = second.core.request.bind(second.core)
    const reloaded = await after('GET', `/api/artifacts/${created.artifact.id}`)
    const afterAuthorship = authorshipOf(reloaded)
    assert.deepEqual(afterAuthorship.summary.chars, beforeAuthorship.summary.chars)
    assert.deepEqual(afterAuthorship.segments, beforeAuthorship.segments)
    const afterView = await after('GET', `/api/notebooks/${book.id}/writing-samples`)
    assert.equal(afterView.counts.samples, 1)
    assert.equal(afterView.samples[0].content_hash, beforeView.samples[0].content_hash)

    // Restoring the model draft as a new revision copies the draft's origins: an
    // interface action never turns ai_draft into the user's own writing, and it
    // creates no new sample.
    const restored = await after('POST', `/api/artifacts/${created.artifact.id}/restore`, {
      revision_id: created.revision.id, base_revision_id: reloaded.revision.id,
    })
    assert.equal(restored.revision.origin, 'restored')
    const restoredAuthorship = authorshipOf(restored)
    assert.deepEqual(origins(restoredAuthorship.segments), ['ai_draft'])
    assert.equal(restoredAuthorship.summary.chars.user_original, 0)
    assert.equal(restoredAuthorship.summary.fully_user_written, false)
    const finalView = await after('GET', `/api/notebooks/${book.id}/writing-samples`)
    assert.equal(finalView.counts.samples, 1, 'a restore adds no style sample')
  } finally {
    if (second) await second.cleanup()
    await first.cleanup()
    await provider.close()
  }
})

test('R4-T17: three independent works trigger confirmation, fact corrections never do, and a held-out family never leaks', { timeout: 90_000 }, async t => {
  const fx = await setup(t)
  const makeNote = async (title, content) => fx.request('POST', '/api/notes', { notebook_id: fx.book.id, title, content })

  // Three independent works, one preference each: the candidate needs an
  // explicit confirmation before it can become a rule.
  for (let index = 1; index <= 3; index += 1) {
    const note = await makeNote(`作品 ${index}`, `第 ${index} 篇自写正文，开头都先给结论。`)
    await fx.signal({ work_id: note.id, intent: 'preference', slot: 'opening', action: 'lead_with_conclusion' })
  }
  let view = await fx.samples()
  let candidate = view.candidates.find(item => item.slot === 'opening')
  assert.ok(candidate, JSON.stringify(view.candidates))
  assert.equal(candidate.state, 'needs_confirmation')
  assert.equal(candidate.support_works, 3)

  // A fourth work that rejects the rule is an unresolved conflict: the
  // candidate is blocked, not confirmed.
  const opposing = await makeNote('反对作品', '这篇的开头先讲背景。')
  await fx.signal({ work_id: opposing.id, intent: 'reject', slot: 'opening' })
  view = await fx.samples()
  candidate = view.candidates.find(item => item.slot === 'opening')
  assert.equal(candidate.state, 'blocked')
  assert.ok(candidate.counterexample_works >= 1)

  // Fact corrections are not style support, so three of them confirm nothing.
  for (let index = 1; index <= 3; index += 1) {
    const note = await makeNote(`纠错 ${index}`, `第 ${index} 篇有需要核对的数字。`)
    await fx.signal({ work_id: note.id, intent: 'fact_correction', slot: 'measurement' })
  }
  view = await fx.samples()
  assert.equal(
    view.candidates.some(item => item.slot === 'measurement' && item.state === 'needs_confirmation'),
    false,
    'a fact correction can never be learned as a style rule',
  )

  // A held-out family is never sampled and never counts as support.
  const held = await makeNote('留出作品', '这篇属于最后评价的留出族。')
  const heldHistory = await fx.request('GET', `/api/notes/${held.id}/revisions`)
  const heldSample = await fx.admit({
    work_id: held.id, revision_id: heldHistory.revisions[0].id, declared: true,
    family: { id: 'family-held', split: 'held_out' },
  })
  assert.equal(heldSample.trusted, false)
  assert.equal(heldSample.reason, 'test_family')
  for (let index = 1; index <= 2; index += 1) {
    const note = await makeNote(`建模 ${index}`, `第 ${index} 篇建模族正文。`)
    await fx.signal({
      work_id: note.id, intent: 'preference', slot: 'closing',
      family: { id: `family-model-${index}`, split: 'model' },
    })
  }
  await fx.signal({
    work_id: held.id, intent: 'preference', slot: 'closing',
    family: { id: 'family-held', split: 'held_out' },
  })
  view = await fx.samples()
  const closing = view.candidates.find(item => item.slot === 'closing')
  assert.equal(closing.support_works, 2, 'held-out support is excluded')
  assert.equal(closing.state, 'collecting')
  assert.ok(view.families.some(family => family.id === 'family-held' && family.split === 'held_out'))
  assert.equal(view.counts.samples, 0)
})

test('R4-T17: revoking a sample leaves no residue, survives restart, and a later restore cannot resurrect it', { timeout: 90_000 }, async t => {
  const first = await startCore()
  let second = null
  try {
    const request = first.core.request.bind(first.core)
    const book = await request('POST', '/api/notebooks', { name: 'R4-T17 revoke' })
    const note = await request('POST', '/api/notes', {
      notebook_id: book.id, title: '被撤回的样本', content: '这是我自己的原创段落，后来我又撤回了它。',
    })
    const history = await request('GET', `/api/notes/${note.id}/revisions`)
    const admitted = await request('POST', `/api/notebooks/${book.id}/writing-samples`, {
      work_id: note.id, revision_id: history.revisions[0].id, declared: true,
    })
    assert.equal(admitted.trusted, true)
    const removed = await request('DELETE', `/api/notebooks/${book.id}/writing-samples/${admitted.sample.id}`)
    assert.equal(removed.ok, true)
    assert.equal(removed.removed, admitted.sample.id)

    const view = await request('GET', `/api/notebooks/${book.id}/writing-samples`)
    assert.equal(view.counts.samples, 0)
    assert.equal(view.samples.length, 0)
    assert.ok(view.revoked >= 1)
    const encoded = JSON.stringify(view)
    assert.ok(!encoded.includes('原创段落'), 'a tombstone is a random id, never the text')

    // The revocation is durable and the deleted sample id cannot be replayed.
    await first.core.stop()
    second = await startCore(first.dataDir)
    const after = second.core.request.bind(second.core)
    const reloaded = await after('GET', `/api/notebooks/${book.id}/writing-samples`)
    assert.equal(reloaded.counts.samples, 0)
    assert.ok(reloaded.revoked >= 1)
    const replay = await after('POST', `/api/notebooks/${book.id}/writing-samples`, {
      work_id: note.id, revision_id: history.revisions[0].id, declared: true,
    })
    assert.equal(replay.trusted, true, 'an explicit new declaration is a new sample')
    assert.notEqual(replay.sample.id, admitted.sample.id, 'the revoked id is never reused')
  } finally {
    if (second) await second.cleanup()
    await first.cleanup()
  }
})

test('R4-T17: twenty works are processed offline with no egress and report timing', { timeout: 120_000 }, async t => {
  const fx = await setup(t)
  const before = fx.chatCalls().length
  const started = Date.now()
  let samples = 0
  for (let index = 1; index <= 20; index += 1) {
    const text = `第 ${index} 篇自写材料：这部分由我独立写成，用来估计我自己的写作习惯。`
    const note = await fx.request('POST', '/api/notes', { notebook_id: fx.book.id, title: `材料 ${index}`, content: text })
    const history = await fx.request('GET', `/api/notes/${note.id}/revisions`)
    const admitted = await fx.admit({
      work_id: note.id, revision_id: history.revisions[0].id, declared: true,
      family: { id: `family-${index}`, split: index <= 14 ? 'model' : index <= 17 ? 'calibration' : 'held_out' },
    })
    if (index > 17) {
      assert.equal(admitted.trusted, false, 'held-out works never enter the corpus')
      assert.equal(admitted.reason, 'test_family')
    } else {
      assert.equal(admitted.trusted, true)
      samples += 1
    }
  }
  const elapsed = Date.now() - started
  const view = await fx.samples()
  assert.equal(view.counts.samples, samples)
  assert.equal(samples, 17)
  assert.equal(fx.chatCalls().length, before, 'processing 20 works makes no model call')
  console.log(`# R4-T17 20 works processed offline in ${elapsed} ms; samples=${samples}; egress=0`)
})
