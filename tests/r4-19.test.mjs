// R4-T19. Revision impact, reviewed merge and resumable checkpoints.
//
// The test runs on the real HTTP path. The model reply is fixed, the provider
// is the receiver that counts what actually left the core, and a source is
// re-parsed/unlinked the way the importer does (new immutable version row,
// moved pointer, updated chunk). The four acceptance conditions from the card:
//   (a) after a re-parse or unlink, the saved revision names the affected
//       sections, the exact sentences/claims and their anchors, with a reason;
//   (b) re-generation produces a unified diff against the current revision
//       while the current revision stays current until a person decides;
//   (c) a user-edited section is never silently overwritten: an undecided
//       manual conflict is an explicit 409, `keep` preserves the text and
//       `accept` is the only path that replaces it;
//   (d) the review is a checkpoint: it survives a core restart and the same
//       decision then replays onto the same merged revision.
import assert from 'node:assert/strict'
import { createHash, randomUUID } from 'node:crypto'
import { DatabaseSync } from 'node:sqlite'
import path from 'node:path'
import test from 'node:test'
import { mockProvider, startCore } from './fixtures.mjs'

const ANSWER = [
  '## 甲站结论',
  '甲站读到 ALPHA-MARKER 42。[1]',
  '',
  '## 乙站结论',
  '乙站读到 BETA-MARKER 7。[2]',
  '',
].join('\n')
const REWRITE = '甲站复核后结论 REWRITE-MARKER 核验完成。[1]'
const MANUAL = '用户手改 MANUAL-MARKER 内容。[1]'

async function seed() {
  const provider = await mockProvider({ reply: body => {
    const prompt = String(body.messages?.at(-1)?.content ?? '')
    return prompt.includes('只重写') ? REWRITE : ANSWER
  }})
  const app = await startCore()
  const request = app.core.request.bind(app.core)
  const model = await request('POST', '/api/providers', {
    name: 'R4-T19 fixture', kind: 'openai', base_url: provider.base_url, chat_model: 'r4-19-fixture', is_default: true,
  })
  const book = await request('POST', '/api/notebooks', { name: '影响分析本' })
  const alpha = await request('POST', '/api/sources', {
    notebook_id: book.id, title: '论文甲', kind: 'text', content: '甲站读到 ALPHA-MARKER 42。',
  })
  const beta = await request('POST', '/api/sources', {
    notebook_id: book.id, title: '论文乙', kind: 'text', content: '乙站读到 BETA-MARKER 7。',
  })
  const created = await request('POST', `/api/notebooks/${book.id}/artifacts`, {
    kind: 'report', title: '影响分析报告', source_ids: [alpha.id, beta.id],
  })
  return { provider, app, request, book, alpha, beta, model, created }
}

// Publish a newer parse the way the importer would: a new immutable version row,
// the source pointer moved and the live chunk updated in place.
function publishNewParse(app, sourceId, revisedText) {
  const db = new DatabaseSync(path.join(app.dataDir, 'notebook.sqlite3'))
  try {
    const source = db.prepare('SELECT version_id, pages FROM sources WHERE id=?').get(sourceId)
    const old = db.prepare('SELECT * FROM source_versions WHERE id=?').get(source.version_id)
    const next = randomUUID()
    const pages = JSON.parse(old.pages)
    pages[pages.length - 1].text = revisedText
    const hash = createHash('sha256').update(revisedText).digest('hex')
    const chunks = JSON.parse(old.chunks).map(chunk => ({ ...chunk, content: revisedText, content_hash: hash }))
    db.exec('BEGIN IMMEDIATE')
    db.prepare('INSERT INTO source_versions(id,source_id,kind,content_hash,pages,chunks,created_at) VALUES(?,?,?,?,?,?,?)')
      .run(next, sourceId, old.kind, hash, JSON.stringify(pages), JSON.stringify(chunks), old.created_at)
    db.prepare('UPDATE sources SET version_id=?,pages=?,content_hash=? WHERE id=?')
      .run(next, JSON.stringify(pages), hash, sourceId)
    db.prepare('UPDATE chunks SET content=?,content_hash=? WHERE source_id=?').run(revisedText, hash, sourceId)
    db.exec('COMMIT')
    return next
  } finally { db.close() }
}

function sectionCiting(detail, sourceId) {
  const section = detail.sections.find(item => item.evidence.some(evidence => evidence.source_id === sourceId))
  assert.ok(section, `no section cites ${sourceId}`)
  return section
}

const dependenciesRoute = (artifactId, revisionId) => `/api/artifacts/${artifactId}/revisions/${revisionId}/dependencies`
const regenerateRoute = (artifactId, sectionId) => `/api/artifacts/${artifactId}/sections/${sectionId}/regenerate`

async function editSection(request, artifactId, sectionId, revisionId, body) {
  return request('PATCH', `/api/artifacts/${artifactId}/sections/${sectionId}`, { base_revision_id: revisionId, body })
}

test('R4-T19: after a re-parse or unlink the saved revision names the affected sections, sentence claims and anchors', { timeout: 90_000 }, async t => {
  const fx = await seed()
  t.after(async () => { await fx.app.cleanup(); await fx.provider.close() })
  const { request, created, alpha, beta } = fx
  const artifactId = created.artifact.id
  const revisionId = created.revision.id

  // A clean revision has nothing to change and says so.
  const clean = await request('GET', dependenciesRoute(artifactId, revisionId))
  assert.ok(clean.impact, 'the dependency projection must carry the impact set, not only a unit table')
  assert.deepEqual(clean.impact.from, { revision_id: revisionId, revision_number: 1 })
  assert.deepEqual(clean.impact.changed_blocks, [])
  assert.deepEqual(clean.impact.unresolved, [])
  assert.deepEqual(clean.impact.manual, [])

  // (a) re-parse one source: the block, the sentence that cites it and the
  // anchor are named with the reason.
  const betaSection = sectionCiting(created, beta.id)
  publishNewParse(fx.app, beta.id, '乙站修订读数 BETA-MARKER-REVISED 仍为 7。')
  const moved = await request('GET', dependenciesRoute(artifactId, revisionId))
  const movedBlock = moved.impact.changed_blocks.find(block => block.section_id === betaSection.id)
  assert.ok(movedBlock, 'the re-parsed source must name its own section')
  assert.equal(movedBlock.state, 'stale')
  assert.match(movedBlock.reason, /版本|原文/)
  const movedClaim = movedBlock.claims.find(claim => claim.text.includes('BETA-MARKER 7'))
  assert.ok(movedClaim, 'the exact affected sentence must be named')
  assert.deepEqual(movedClaim.labels, [2])
  assert.match(movedClaim.anchor, /^#claim-/)
  assert.ok(movedClaim.reason, 'every affected claim needs its own reason')
  const movedAnchor = movedBlock.anchors.find(anchor => anchor.claim_id === movedClaim.id)
  assert.ok(movedAnchor, 'the claim anchor must stay attached to the evidence row')
  assert.equal(movedAnchor.evidence_id, betaSection.evidence[0].evidence_id)
  assert.match(movedAnchor.href, /^#evidence-/)
  assert.deepEqual(moved.impact.changed_blocks.find(block => block.section_id === sectionCiting(created, alpha.id).section_id), undefined,
    'the untouched section must not be reported as changed')

  // Unlink the other source: the row that cannot be re-anchored is unresolved,
  // never silently dropped.
  await request('DELETE', `/api/notebooks/${fx.book.id}/sources/${alpha.id}`)
  const gone = await request('GET', dependenciesRoute(artifactId, revisionId))
  const alphaSection = sectionCiting(created, alpha.id)
  const goneBlock = gone.impact.changed_blocks.find(block => block.section_id === alphaSection.id)
  assert.ok(goneBlock, 'an unlinked source must name its section')
  assert.equal(goneBlock.state, 'snapshot_only')
  const unresolved = gone.impact.unresolved.find(item => item.section_id === alphaSection.id)
  assert.ok(unresolved, 'the evidence that cannot be re-anchored must be listed unresolved')
  assert.match(unresolved.reason, /移出|不在|不可用/)
  assert.ok(unresolved.evidence_id)
  assert.equal(gone.impact.counts.changed_blocks, 2, 'the earlier re-parse is still reported next to the unlink')
  assert.equal(gone.impact.counts.unresolved, 1)
})

test('R4-T19: candidate regeneration returns a unified diff and leaves the current revision current', { timeout: 90_000 }, async t => {
  const fx = await seed()
  t.after(async () => { await fx.app.cleanup(); await fx.provider.close() })
  const { request, created, alpha } = fx
  const artifactId = created.artifact.id
  const target = sectionCiting(created, alpha.id)

  // The user edits the target section first, then the source moves.
  const edited = await editSection(request, artifactId, target.id, created.revision.id, MANUAL)
  assert.equal(edited.revision.revision_number, 2)
  assert.equal(edited.sections.find(section => section.id === target.id).edited_by_user, true)
  publishNewParse(fx.app, alpha.id, '甲站修订读数 ALPHA-MARKER-REVISED 仍为 42。')

  const candidate = await request('POST', regenerateRoute(artifactId, target.id), {
    base_revision_id: edited.revision.id, provider_id: fx.model.id, candidate: true,
  })
  assert.ok(candidate.merge, 'the regeneration must answer with the reviewed merge, not only a published revision')
  assert.equal(candidate.merge.decision, null)
  assert.equal(candidate.merge.manual_edit, true, 'a user-edited section is a manual conflict that waits for review')
  assert.ok(candidate.merge.candidate_id)
  assert.notEqual(candidate.merge.candidate_id, edited.revision.id)
  assert.match(candidate.merge.candidate.body, /REWRITE-MARKER/,
    'the candidate itself carries the regenerated text')

  const diff = candidate.merge.diff.sections.find(section => section.section_id === target.id)
  assert.ok(diff, 'the candidate must produce a diff against the current revision')
  assert.equal(diff.changed, true)
  assert.match(diff.unified, /^@@ /m, 'the diff must be a unified diff')
  assert.match(diff.unified, /-用户手改 MANUAL-MARKER 内容。\[1\]/)
  assert.match(diff.unified, /\+甲站复核后结论 REWRITE-MARKER 核验完成。\[1\]/)

  // The current revision did not move: nothing was silently overwritten.
  const latest = await request('GET', `/api/artifacts/${artifactId}`)
  assert.equal(latest.revision.revision_number, 2)
  assert.equal(latest.revision.id, edited.revision.id)
  assert.equal(latest.sections.find(section => section.id === target.id).body, MANUAL)
  assert.equal(latest.sections.find(section => section.id === target.id).edited_by_user, true)
  assert.equal(candidate.merge.candidate.section_id, target.id)
  assert.equal(candidate.merge.candidate.edited_by_user, false)

  // The pending review is a checkpoint, visible on the dependency projection.
  const withCheckpoint = await request('GET', dependenciesRoute(artifactId, edited.revision.id))
  assert.ok(withCheckpoint.merge, 'the pending review must be readable from the revision projection')
  assert.equal(withCheckpoint.merge.state, 'pending')
  assert.equal(withCheckpoint.merge.candidate_id, candidate.merge.candidate_id)
  assert.equal(withCheckpoint.merge.section_id, target.id)
  assert.equal(withCheckpoint.merge.manual_edit, true)
})

test('R4-T19: an undecided manual conflict is an explicit 409 and keep preserves the user text', { timeout: 90_000 }, async t => {
  const fx = await seed()
  t.after(async () => { await fx.app.cleanup(); await fx.provider.close() })
  const { request, created, alpha } = fx
  const artifactId = created.artifact.id
  const target = sectionCiting(created, alpha.id)

  const edited = await editSection(request, artifactId, target.id, created.revision.id, MANUAL)
  const candidate = await request('POST', regenerateRoute(artifactId, target.id), {
    base_revision_id: edited.revision.id, provider_id: fx.model.id, candidate: true,
  })
  const candidateId = candidate.merge.candidate_id

  // No decision on a manually edited section must conflict loudly, not publish.
  await assert.rejects(
    request('POST', regenerateRoute(artifactId, target.id), {
      base_revision_id: edited.revision.id, candidate_id: candidateId,
    }),
    error => error.status === 409 && /手改|冲突|确认/.test(error.message),
  )
  assert.equal((await request('GET', `/api/artifacts/${artifactId}`)).revision.id, edited.revision.id)

  // keep is a decision: no revision is written and the manual text stays current.
  const kept = await request('POST', regenerateRoute(artifactId, target.id), {
    base_revision_id: edited.revision.id, candidate_id: candidateId, decision: 'keep',
  })
  assert.equal(kept.merge.applied, false)
  assert.equal(kept.merge.decision, 'keep')
  const latest = await request('GET', `/api/artifacts/${artifactId}`)
  assert.equal(latest.revision.id, edited.revision.id)
  assert.equal(latest.sections.find(section => section.id === target.id).body, MANUAL)
  assert.equal(latest.sections.find(section => section.id === target.id).edited_by_user, true)
  const checkpoint = await request('GET', dependenciesRoute(artifactId, edited.revision.id))
  assert.equal(checkpoint.merge.state, 'decided')
  assert.equal(checkpoint.merge.decision, 'keep')
})

test('R4-T19: a concurrent edit invalidates a pending candidate instead of overwriting it', { timeout: 90_000 }, async t => {
  const fx = await seed()
  t.after(async () => { await fx.app.cleanup(); await fx.provider.close() })
  const { request, created, alpha, beta } = fx
  const artifactId = created.artifact.id
  const target = sectionCiting(created, alpha.id)
  const other = sectionCiting(created, beta.id)

  const edited = await editSection(request, artifactId, target.id, created.revision.id, MANUAL)
  const candidate = await request('POST', regenerateRoute(artifactId, target.id), {
    base_revision_id: edited.revision.id, provider_id: fx.model.id, candidate: true,
  })

  // The user edits another section while the candidate waits for review.
  const concurrent = await editSection(request, artifactId, other.id, edited.revision.id, '另一节手改 CONCURRENT [2]')
  assert.equal(concurrent.revision.revision_number, 3)

  // The stale review must conflict and write nothing; the concurrent text wins.
  await assert.rejects(
    request('POST', regenerateRoute(artifactId, target.id), {
      base_revision_id: edited.revision.id, candidate_id: candidate.merge.candidate_id, decision: 'accept',
    }),
    error => error.status === 409 && /新修订|失效|刷新/.test(error.message),
  )
  const latest = await request('GET', `/api/artifacts/${artifactId}`)
  assert.equal(latest.revision.id, concurrent.revision.id)
  assert.match(latest.sections.find(section => section.id === target.id).body, /MANUAL-MARKER/)
  assert.match(latest.sections.find(section => section.id === other.id).body, /CONCURRENT/)
  const view = await request('GET', dependenciesRoute(artifactId, edited.revision.id))
  assert.equal(view.merge.invalidated, true, 'the checkpoint must say its base is no longer current')
})

test('R4-T19: accept merges only the reviewed section and a restart resumes the same decision', { timeout: 120_000 }, async t => {
  const fx = await seed()
  let restarted = null
  t.after(async () => { if (restarted) await restarted.cleanup(); await fx.app.cleanup(); await fx.provider.close() })
  const { request, created, alpha, beta } = fx
  const artifactId = created.artifact.id
  const target = sectionCiting(created, alpha.id)
  const keptSection = sectionCiting(created, beta.id)

  const edited = await editSection(request, artifactId, target.id, created.revision.id, MANUAL)
  const nextVersion = publishNewParse(fx.app, alpha.id, '甲站修订读数 ALPHA-MARKER-REVISED 仍为 42。')
  const before = await request('GET', dependenciesRoute(artifactId, edited.revision.id))
  const keptHash = before.units.find(unit => unit.section_id === keptSection.id).content_hash

  const candidate = await request('POST', regenerateRoute(artifactId, target.id), {
    base_revision_id: edited.revision.id, provider_id: fx.model.id, candidate: true,
  })
  const candidateId = candidate.merge.candidate_id

  // Restart with the pending checkpoint still undecided.
  await fx.app.core.stop()
  restarted = await startCore(fx.app.dataDir)
  const reopened = restarted.core.request.bind(restarted.core)
  const resumed = await reopened('GET', dependenciesRoute(artifactId, edited.revision.id))
  assert.equal(resumed.merge.state, 'pending', 'the review checkpoint must survive a restart')
  assert.equal(resumed.merge.candidate_id, candidateId)
  assert.equal(resumed.merge.decision, null)

  // The same decision, replayed after the restart, produces the merged revision.
  const accepted = await reopened('POST', regenerateRoute(artifactId, target.id), {
    base_revision_id: edited.revision.id, candidate_id: candidateId, decision: 'accept',
  })
  assert.equal(accepted.merge.applied, true)
  assert.equal(accepted.merge.decision, 'accept')
  assert.equal(accepted.revision.parent_revision_id, edited.revision.id)
  assert.match(accepted.sections.find(section => section.id === target.id).body, /REWRITE-MARKER/)
  assert.equal(accepted.sections.find(section => section.id === target.id).edited_by_user, false)
  assert.equal(accepted.sections.find(section => section.id === target.id).evidence[0].source_version_id, nextVersion,
    'the accepted sentence is re-anchored to the version the model read')

  // Unaffected blocks keep their exact text and hash; the old revision and the
  // manual text stay readable.
  const keptAfter = accepted.sections.find(section => section.id === keptSection.id)
  const keptBefore = edited.sections.find(section => section.id === keptSection.id)
  assert.equal(JSON.stringify(keptAfter), JSON.stringify(keptBefore), 'an unaffected block must stay byte-identical')
  const after = await reopened('GET', dependenciesRoute(artifactId, accepted.revision.id))
  assert.equal(after.units.find(unit => unit.section_id === keptSection.id).content_hash, keptHash,
    'an unaffected block keeps its exact content hash')
  const old = await reopened('GET', `/api/artifacts/${artifactId}/revisions/${edited.revision.id}`)
  assert.equal(old.sections.find(section => section.id === target.id).body, MANUAL, 'the old revision stays readable')
  const decided = await reopened('GET', dependenciesRoute(artifactId, edited.revision.id))
  assert.equal(decided.merge.state, 'decided')
  assert.equal(decided.merge.decision, 'accept')
  assert.equal(decided.merge.applied_revision_id, accepted.revision.id)
})
