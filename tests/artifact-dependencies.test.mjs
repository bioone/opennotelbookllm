// phase-3 task-studio-reuse. One evidence/version/revision system for Studio
// artifacts: per-unit dependency projection, "continue from this evidence",
// partial regeneration that preserves unaffected units, and the same resolvable
// return path. No table beyond the existing artifact/evidence/version rows is
// used: the projection is derived from `artifact_evidence`, `sources.version_id`
// and `source_versions`/`chunks`.
import test from 'node:test'
import assert from 'node:assert/strict'
import { createHash, randomUUID } from 'node:crypto'
import { DatabaseSync } from 'node:sqlite'
import path from 'node:path'
import { mockProvider, startCore } from './fixtures.mjs'

const answer = '## 甲站结论\n\n甲站读到 ALPHA-MARKER 42。[1]\n\n## 乙站结论\n\n乙站读到 BETA-MARKER 7。[2]\n'

async function seed(reply = () => answer) {
  const provider = await mockProvider({ reply })
  const app = await startCore()
  const request = app.core.request.bind(app.core)
  const model = await request('POST', '/api/providers', {
    name: '证明依赖模型', kind: 'openai', base_url: provider.base_url, chat_model: 'dependency-model', is_default: true,
  })
  const book = await request('POST', '/api/notebooks', { name: '依赖笔记本' })
  const alpha = await request('POST', '/api/sources', { notebook_id: book.id, title: '论文甲', kind: 'text', content: '甲站读到 ALPHA-MARKER 42。' })
  const beta = await request('POST', '/api/sources', { notebook_id: book.id, title: '论文乙', kind: 'text', content: '乙站读到 BETA-MARKER 7。' })
  return { provider, app, request, book, alpha, beta, model }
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

test('phase3-studio: a unit dependency projection is deterministic, flags only the moved source, and leaves untouched unit hashes exact', async () => {
  const fx = await seed()
  try {
    const created = await fx.request('POST', `/api/notebooks/${fx.book.id}/artifacts`, { kind: 'report', title: '依赖投影', source_ids: [fx.alpha.id, fx.beta.id] })
    const route = dependenciesRoute(created.artifact.id, created.revision.id)
    const first = await fx.request('GET', route)
    assert.equal(first.artifact_id, created.artifact.id)
    assert.equal(first.revision_id, created.revision.id)
    assert.equal(first.units.length, created.sections.length)
    const alphaUnit = first.units.find(unit => unit.dependencies.some(dep => dep.source_id === fx.alpha.id))
    const betaUnit = first.units.find(unit => unit.dependencies.some(dep => dep.source_id === fx.beta.id))
    assert.ok(alphaUnit && betaUnit)
    for (const unit of first.units) {
      assert.equal(unit.status, 'current')
      assert.equal(unit.affected, false)
      assert.equal(unit.content_hash.length, 64)
      assert.equal(unit.dependencies[0].kind, 'source')
      assert.equal(unit.dependencies[0].state, 'current')
      assert.ok(unit.dependencies[0].source_version_id)
      assert.ok(unit.dependencies[0].chunk_id)
      assert.equal(unit.dependencies[0].content_hash.length, 64)
    }
    assert.deepEqual(await fx.request('GET', route), first, 'the same rows must project the same result')

    const nextVersion = publishNewParse(fx.app, fx.beta.id, '乙站修订读数 BETA-MARKER-REVISED 仍为 7。')
    const moved = await fx.request('GET', route)
    const movedBeta = moved.units.find(unit => unit.section_id === betaUnit.section_id)
    const keptAlpha = moved.units.find(unit => unit.section_id === alphaUnit.section_id)
    assert.equal(movedBeta.status, 'stale')
    assert.equal(movedBeta.affected, true)
    assert.equal(movedBeta.dependencies[0].state, 'stale')
    assert.equal(movedBeta.dependencies[0].current_version_id, nextVersion)
    assert.match(movedBeta.dependencies[0].reason, /版本/)
    assert.equal(keptAlpha.status, 'current')
    assert.equal(keptAlpha.content_hash, alphaUnit.content_hash, 'an untouched unit keeps its exact content hash')
    assert.deepEqual(keptAlpha.dependencies, alphaUnit.dependencies)
    assert.equal(movedBeta.content_hash, betaUnit.content_hash, 'stale marks the dependency, it does not rewrite the unit')

    await fx.request('DELETE', `/api/notebooks/${fx.book.id}/sources/${fx.alpha.id}`)
    const unlinked = await fx.request('GET', route)
    const goneAlpha = unlinked.units.find(unit => unit.section_id === alphaUnit.section_id)
    assert.equal(goneAlpha.status, 'snapshot_only')
    assert.equal(goneAlpha.dependencies[0].state, 'snapshot_only')
    assert.match(goneAlpha.dependencies[0].reason, /移出|不在/)
    assert.equal(goneAlpha.dependencies[0].content_hash, alphaUnit.dependencies[0].content_hash)
    assert.equal(goneAlpha.content_hash, alphaUnit.content_hash, 'an unlinked source keeps the saved unit text')

    await assert.rejects(
      fx.request('GET', dependenciesRoute(created.artifact.id, randomUUID())),
      error => error.status === 404,
    )
  } finally {
    await fx.app.cleanup()
    await fx.provider.close()
  }
})

test('phase3-studio: continuing from an evidence row records the same evidence identity and leaves a job result', async () => {
  const fx = await seed()
  try {
    const created = await fx.request('POST', `/api/notebooks/${fx.book.id}/artifacts`, { kind: 'report', title: '起点报告', source_ids: [fx.alpha.id, fx.beta.id] })
    const source = sectionCiting(created, fx.alpha.id)
    const evidence = source.evidence[0]

    const continued = await fx.request('POST', `/api/notebooks/${fx.book.id}/artifacts/continue`, {
      artifact_id: created.artifact.id, revision_id: created.revision.id, evidence_id: evidence.evidence_id,
      kind: 'study_guide', title: '证据续作',
    })
    assert.equal(continued.artifact.kind, 'study_guide')
    assert.equal(continued.revision.revision_number, 1)
    assert.equal(continued.artifact.notebook_id, fx.book.id)
    assert.equal(continued.artifact.id !== created.artifact.id, true)
    assert.equal(continued.sections.length, 1)
    const seeded = continued.sections[0].evidence[0]
    assert.equal(seeded.evidence_id, evidence.evidence_id, 'the new revision records the same evidence identity, not a second copy')
    assert.equal(seeded.source_id, evidence.source_id)
    assert.equal(seeded.source_version_id, evidence.source_version_id)
    assert.equal(seeded.chunk_id, evidence.chunk_id)
    assert.equal(seeded.content_hash, evidence.content_hash)
    assert.equal(seeded.content, evidence.content)
    assert.deepEqual(continued.sections[0].evidence_ids, [evidence.evidence_id])
    assert.ok(continued.sections[0].body.includes(evidence.content.slice(0, 12)))
    assert.equal(continued.revision.scope_snapshot.seeded_from.evidence_id, evidence.evidence_id)
    assert.equal(continued.revision.scope_snapshot.seeded_from.source_version_id, evidence.source_version_id)
    assert.equal(continued.revision.scope_snapshot.seeded_from.artifact_id, created.artifact.id)

    // It appears through the existing job/result path and reopens in the editor.
    const workspace = await fx.request('GET', `/api/notebooks/${fx.book.id}/workspace`)
    const job = workspace.jobs.find(item => item.kind === 'artifact_generate' && item.result?.artifact_id === continued.artifact.id)
    assert.ok(job, 'continuing must leave a retrievable job receipt')
    assert.equal(job.status, 'completed')
    assert.equal(job.result.revision_id, continued.revision.id)
    const reopened = await fx.request('GET', `/api/artifacts/${continued.artifact.id}/revisions/${continued.revision.id}`)
    assert.equal(reopened.revision.id, continued.revision.id)
    assert.equal(reopened.sections[0].evidence[0].evidence_id, evidence.evidence_id)

    const report = await fx.request('POST', `/api/notebooks/${fx.book.id}/artifacts/continue`, {
      artifact_id: created.artifact.id, revision_id: created.revision.id, section_id: source.id, kind: 'report',
    })
    assert.equal(report.artifact.kind, 'report')
    assert.equal(report.sections[0].evidence[0].evidence_id, evidence.evidence_id)

    await assert.rejects(
      fx.request('POST', `/api/notebooks/${fx.book.id}/artifacts/continue`, {
        artifact_id: created.artifact.id, revision_id: created.revision.id, evidence_id: randomUUID(), kind: 'report',
      }),
      error => error.status === 404,
    )
    await assert.rejects(
      fx.request('POST', `/api/notebooks/${fx.book.id}/artifacts/continue`, {
        artifact_id: created.artifact.id, revision_id: created.revision.id, evidence_id: evidence.evidence_id, kind: 'video',
      }),
      error => error.status === 400,
    )
  } finally {
    await fx.app.cleanup()
    await fx.provider.close()
  }
})

test('phase3-studio: regenerating one unit appends a revision, keeps the other unit byte-identical, and keeps history readable', async () => {
  const fx = await seed(body => String(body.messages.at(-1)?.content ?? '').includes('只重写')
    ? '甲站复核后结论 REGEN-ANSWER 核验完成。[1]'
    : answer)
  try {
    const created = await fx.request('POST', `/api/notebooks/${fx.book.id}/artifacts`, { kind: 'report', title: '局部重做', source_ids: [fx.alpha.id, fx.beta.id] })
    const target = sectionCiting(created, fx.alpha.id)
    const kept = sectionCiting(created, fx.beta.id)
    const before = await fx.request('GET', dependenciesRoute(created.artifact.id, created.revision.id))
    const beforeTarget = before.units.find(unit => unit.section_id === target.id)
    const beforeKept = before.units.find(unit => unit.section_id === kept.id)

    const updated = await fx.request('POST', `/api/artifacts/${created.artifact.id}/sections/${target.id}/regenerate`, {
      base_revision_id: created.revision.id, provider_id: fx.model.id,
    })
    assert.equal(updated.revision.revision_number, 2)
    assert.equal(updated.revision.origin, 'generated')
    assert.equal(updated.revision.parent_revision_id, created.revision.id)
    const keptAfter = updated.sections.find(section => section.id === kept.id)
    const keptBefore = created.sections.find(section => section.id === kept.id)
    assert.equal(keptAfter.heading, keptBefore.heading)
    assert.equal(keptAfter.body, keptBefore.body)
    assert.equal(keptAfter.status, keptBefore.status)
    assert.deepEqual(keptAfter.evidence_ids, keptBefore.evidence_ids)
    assert.deepEqual(
      keptAfter.evidence.map(item => [item.evidence_id, item.source_id, item.source_version_id, item.chunk_id, item.content_hash]),
      keptBefore.evidence.map(item => [item.evidence_id, item.source_id, item.source_version_id, item.chunk_id, item.content_hash]),
    )
    assert.equal(JSON.stringify(keptAfter), JSON.stringify(keptBefore), 'the untouched unit must stay byte-identical')
    const targetAfter = updated.sections.find(section => section.id === target.id)
    assert.match(targetAfter.body, /REGEN-ANSWER/)
    assert.equal(targetAfter.evidence[0].evidence_id, target.evidence[0].evidence_id)
    assert.equal(targetAfter.evidence[0].chunk_id, target.evidence[0].chunk_id)

    const after = await fx.request('GET', dependenciesRoute(created.artifact.id, updated.revision.id))
    assert.equal(after.units.find(unit => unit.section_id === kept.id).content_hash, beforeKept.content_hash,
      'an untouched unit keeps its exact content hash in the new revision')
    assert.notEqual(after.units.find(unit => unit.section_id === target.id).content_hash, beforeTarget.content_hash)
    assert.equal(after.units.find(unit => unit.section_id === kept.id).status, 'current')

    const old = await fx.request('GET', `/api/artifacts/${created.artifact.id}/revisions/${created.revision.id}`)
    assert.equal(old.revision.revision_number, 1)
    assert.equal(old.sections.find(section => section.id === target.id).body, target.body)
    assert.equal(old.sections.find(section => section.id === kept.id).body, kept.body)
    assert.equal((await fx.request('GET', `/api/artifacts/${created.artifact.id}`)).revision.revision_number, 2)

    const workspace = await fx.request('GET', `/api/notebooks/${fx.book.id}/workspace`)
    const job = workspace.jobs.find(item => item.kind === 'artifact_generate' && item.result?.revision_id === updated.revision.id)
    assert.equal(job?.status, 'completed')

    await assert.rejects(
      fx.request('POST', `/api/artifacts/${created.artifact.id}/sections/${target.id}/regenerate`, {
        base_revision_id: created.revision.id, provider_id: fx.model.id,
      }),
      error => error.status === 409,
    )
    assert.equal((await fx.request('GET', `/api/artifacts/${created.artifact.id}`)).revision.revision_number, 2, 'a stale base must publish nothing')
  } finally {
    await fx.app.cleanup()
    await fx.provider.close()
  }
})

test('phase3-studio: a stale unit regenerates against the current parse and only that unit moves', async () => {
  const fx = await seed(body => {
    const prompt = String(body.messages.at(-1)?.content ?? '')
    if (prompt.includes('只重写')) {
      return prompt.includes('BETA-MARKER-REVISED') ? '复核修订后的原文 BETA-MARKER-REVISED 仍为 7。[1]' : 'REGEN-ANSWER。[1]'
    }
    return answer
  })
  try {
    const created = await fx.request('POST', `/api/notebooks/${fx.book.id}/artifacts`, { kind: 'report', title: '过期重做', source_ids: [fx.alpha.id, fx.beta.id] })
    const target = sectionCiting(created, fx.beta.id)
    const kept = sectionCiting(created, fx.alpha.id)
    const nextVersion = publishNewParse(fx.app, fx.beta.id, '乙站修订读数 BETA-MARKER-REVISED 仍为 7。')
    const stale = await fx.request('GET', dependenciesRoute(created.artifact.id, created.revision.id))
    assert.equal(stale.units.find(unit => unit.section_id === target.id).status, 'stale')

    const updated = await fx.request('POST', `/api/artifacts/${created.artifact.id}/sections/${target.id}/regenerate`, {
      base_revision_id: created.revision.id, provider_id: fx.model.id,
    })
    const targetAfter = updated.sections.find(section => section.id === target.id)
    assert.match(targetAfter.body, /BETA-MARKER-REVISED/, 'the rewrite must see the current parse')
    assert.equal(targetAfter.evidence[0].source_version_id, nextVersion, 'the rewritten unit is re-anchored to the current version')
    assert.equal(targetAfter.evidence[0].evidence_id, target.evidence[0].evidence_id)
    const after = await fx.request('GET', dependenciesRoute(created.artifact.id, updated.revision.id))
    assert.equal(after.units.find(unit => unit.section_id === target.id).status, 'current')
    assert.equal(after.units.find(unit => unit.section_id === target.id).dependencies[0].source_version_id, nextVersion)
    assert.equal(after.units.find(unit => unit.section_id === kept.id).content_hash,
      stale.units.find(unit => unit.section_id === kept.id).content_hash)
    const keptBefore = created.sections.find(section => section.id === kept.id)
    const keptAfter = updated.sections.find(section => section.id === kept.id)
    assert.equal(JSON.stringify(keptAfter), JSON.stringify(keptBefore), 'the untouched unit must stay byte-identical')
    const old = await fx.request('GET', dependenciesRoute(created.artifact.id, created.revision.id))
    assert.equal(old.units.find(unit => unit.section_id === target.id).status, 'stale', 'the old revision keeps its own projection')
  } finally {
    await fx.app.cleanup()
    await fx.provider.close()
  }
})

test('phase3-studio: a failed or cancelled regeneration publishes no revision', async () => {
  const entered = Promise.withResolvers()
  const release = Promise.withResolvers()
  const fx = await seed(async body => {
    const prompt = String(body.messages.at(-1)?.content ?? '')
    if (prompt.includes('只重写')) { entered.resolve(); await release.promise }
    return answer
  })
  try {
    const created = await fx.request('POST', `/api/notebooks/${fx.book.id}/artifacts`, { kind: 'report', title: '失败重做', source_ids: [fx.alpha.id, fx.beta.id] })
    const target = created.sections[0]
    const route = `/api/artifacts/${created.artifact.id}/sections/${target.id}/regenerate`

    const pending = fx.request('POST', route, { base_revision_id: created.revision.id, provider_id: fx.model.id })
      .then(value => ({ value }), error => ({ error }))
    assert.equal(await Promise.race([entered.promise.then(() => true), pending.then(() => false)]), true,
      'the regeneration must still be in flight when it is cancelled')
    const { jobs } = await fx.request('GET', `/api/notebooks/${fx.book.id}/workspace`)
    const job = jobs.find(item => item.kind === 'artifact_generate' && item.status === 'running')
    assert.ok(job, 'the regeneration has a durable running job')
    await fx.request('POST', `/api/jobs/${job.id}/cancel`, {})
    release.resolve()
    const { error } = await pending
    assert.equal(error?.status, 409)
    assert.match(error.message, /已取消|结束/)
    assert.equal((await fx.request('GET', `/api/artifacts/${created.artifact.id}`)).revision.revision_number, 1)

    const failing = await seed(body => {
      const prompt = String(body.messages.at(-1)?.content ?? '')
      if (prompt.includes('只重写')) throw new Error('fixture stops the model')
      return answer
    })
    try {
      const artifact = await failing.request('POST', `/api/notebooks/${failing.book.id}/artifacts`, { kind: 'report', title: '异常重做', source_ids: [failing.alpha.id, failing.beta.id] })
      const target = artifact.sections.find(section => section.evidence.some(item => item.source_id === failing.alpha.id))
      await assert.rejects(
        failing.request('POST', `/api/artifacts/${artifact.artifact.id}/sections/${target.id}/regenerate`, {
          base_revision_id: artifact.revision.id, provider_id: failing.model.id,
        }),
        error => error.code === 'provider' && /HTTP 400/.test(error.message),
      )
      const after = await failing.request('GET', `/api/artifacts/${artifact.artifact.id}`)
      assert.equal(after.revision.revision_number, 1, 'a failed rewrite publishes no revision')
      assert.equal(after.revision.id, artifact.revision.id)
    } finally {
      await failing.app.cleanup()
      await failing.provider.close()
    }
  } finally {
    release.resolve()
    await fx.app.cleanup()
    await fx.provider.close()
  }
})

// A rewrite reads its evidence when it is dispatched. The regression below
// reproduces the review's race: the model answer is in flight while the only
// source moves. The measured request must stay counted, the old revision must
// stay current, and the late answer must never be published as a new basis.
test('phase3-studio: unlinking the only source after dispatch conflicts, keeps revision 1, and a re-linked retry still publishes revision 2', async () => {
  const arrived = Promise.withResolvers()
  const release = Promise.withResolvers()
  let rewriteDispatches = 0
  const fx = await seed(async body => {
    const prompt = String(body.messages.at(-1)?.content ?? '')
    if (!prompt.includes('只重写')) return answer
    rewriteDispatches++
    arrived.resolve()
    await release.promise
    return '甲站复核后结论 REGEN-ANSWER 核验完成。[1]'
  })
  try {
    const created = await fx.request('POST', `/api/notebooks/${fx.book.id}/artifacts`, { kind: 'report', title: '解绑竞态', source_ids: [fx.alpha.id, fx.beta.id] })
    const target = sectionCiting(created, fx.alpha.id)
    const kept = sectionCiting(created, fx.beta.id)
    const route = `/api/artifacts/${created.artifact.id}/sections/${target.id}/regenerate`
    const payload = { base_revision_id: created.revision.id, provider_id: fx.model.id }
    const pending = fx.request('POST', route, payload).then(value => ({ value }), error => ({ error }))
    assert.equal(await Promise.race([arrived.promise.then(() => true), pending.then(() => false)]), true,
      'the rewrite must reach the provider before the unlink')

    await fx.request('DELETE', `/api/notebooks/${fx.book.id}/sources/${fx.alpha.id}`)
    release.resolve()
    const { error } = await pending
    assert.equal(error?.status, 409, 'an unlinked source must surface a conflict, not a new revision')
    assert.match(error.message, /关联|移出|原文|变化/)
    assert.equal(rewriteDispatches, 1, 'the failed rewrite is still exactly one provider dispatch')

    const latest = await fx.request('GET', `/api/artifacts/${created.artifact.id}`)
    assert.equal(latest.revision.revision_number, 1)
    assert.equal(latest.revision.id, created.revision.id)
    assert.equal(latest.sections.find(section => section.id === target.id).body, target.body,
      'the old revision stays the current text')
    assert.equal(latest.sections.find(section => section.id === kept.id).body, kept.body)
    const readable = await fx.request('GET', `/api/artifacts/${created.artifact.id}/revisions/${created.revision.id}`)
    assert.equal(readable.sections.find(section => section.id === target.id).body, target.body,
      'the old revision stays readable')
    const dependencies = await fx.request('GET', dependenciesRoute(created.artifact.id, created.revision.id))
    assert.equal(dependencies.units.find(unit => unit.section_id === target.id).status, 'snapshot_only')
    assert.equal((await fx.request('GET', `/api/notebooks/${fx.book.id}/usage`)).request_count, 2,
      'the measured request stays counted even though nothing was published')
    const { jobs } = await fx.request('GET', `/api/notebooks/${fx.book.id}/workspace`)
    assert.ok(jobs.some(job => job.kind === 'artifact_generate' && job.status === 'failed' && /关联|移出|原文|变化/.test(job.error ?? '')),
      'the conflict must be recorded on the job')

    // The same request after re-linking the exact source publishes revision 2.
    await fx.request('POST', `/api/notebooks/${fx.book.id}/sources/${fx.alpha.id}`)
    const retried = await fx.request('POST', route, payload)
    assert.equal(retried.revision.revision_number, 2)
    assert.equal(retried.revision.parent_revision_id, created.revision.id)
    assert.match(retried.sections.find(section => section.id === target.id).body, /REGEN-ANSWER/)
    const after = await fx.request('GET', dependenciesRoute(created.artifact.id, retried.revision.id))
    assert.equal(after.units.find(unit => unit.section_id === target.id).status, 'current')
    assert.equal(after.units.find(unit => unit.section_id === kept.id).content_hash,
      dependencies.units.find(unit => unit.section_id === kept.id).content_hash,
      'the untouched unit keeps its exact content hash through the retry')
    assert.equal(rewriteDispatches, 2, 'the retry is the second and last dispatch')
    assert.equal((await fx.request('GET', `/api/notebooks/${fx.book.id}/usage`)).request_count, 3)
  } finally {
    release.resolve()
    await fx.app.cleanup()
    await fx.provider.close()
  }
})

test('phase3-studio: a source republished while the rewrite is in flight conflicts and keeps the old revision stale', async () => {
  const arrived = Promise.withResolvers()
  const release = Promise.withResolvers()
  let rewriteDispatches = 0
  const fx = await seed(async body => {
    const prompt = String(body.messages.at(-1)?.content ?? '')
    if (!prompt.includes('只重写')) return answer
    rewriteDispatches++
    arrived.resolve()
    await release.promise
    return '甲站复核后结论 REGEN-ANSWER 核验完成。[1]'
  })
  try {
    const created = await fx.request('POST', `/api/notebooks/${fx.book.id}/artifacts`, { kind: 'report', title: '换版竞态', source_ids: [fx.alpha.id, fx.beta.id] })
    const target = sectionCiting(created, fx.alpha.id)
    const route = `/api/artifacts/${created.artifact.id}/sections/${target.id}/regenerate`
    const pending = fx.request('POST', route, { base_revision_id: created.revision.id, provider_id: fx.model.id })
      .then(value => ({ value }), error => ({ error }))
    assert.equal(await Promise.race([arrived.promise.then(() => true), pending.then(() => false)]), true)

    const nextVersion = publishNewParse(fx.app, fx.alpha.id, '甲站修订读数 ALPHA-MARKER-REVISED 仍为 42。')
    release.resolve()
    const { error } = await pending
    assert.equal(error?.status, 409, 'a republished source must not publish the late answer')
    assert.match(error.message, /版本|原文|关联|变化/)
    assert.equal(rewriteDispatches, 1)

    const latest = await fx.request('GET', `/api/artifacts/${created.artifact.id}`)
    assert.equal(latest.revision.revision_number, 1)
    assert.equal(latest.sections.find(section => section.id === target.id).body, target.body)
    const dependencies = await fx.request('GET', dependenciesRoute(created.artifact.id, created.revision.id))
    const unit = dependencies.units.find(candidate => candidate.section_id === target.id)
    assert.equal(unit.status, 'stale')
    assert.equal(unit.dependencies[0].current_version_id, nextVersion)
    assert.equal((await fx.request('GET', `/api/notebooks/${fx.book.id}/usage`)).request_count, 2)
  } finally {
    release.resolve()
    await fx.app.cleanup()
    await fx.provider.close()
  }
})

test('phase3-studio: deleting the source while the rewrite is in flight conflicts and keeps the old revision readable', async () => {
  const arrived = Promise.withResolvers()
  const release = Promise.withResolvers()
  let rewriteDispatches = 0
  const fx = await seed(async body => {
    const prompt = String(body.messages.at(-1)?.content ?? '')
    if (!prompt.includes('只重写')) return answer
    rewriteDispatches++
    arrived.resolve()
    await release.promise
    return '甲站复核后结论 REGEN-ANSWER 核验完成。[1]'
  })
  try {
    const created = await fx.request('POST', `/api/notebooks/${fx.book.id}/artifacts`, { kind: 'report', title: '删源竞态', source_ids: [fx.alpha.id, fx.beta.id] })
    const target = sectionCiting(created, fx.alpha.id)
    const route = `/api/artifacts/${created.artifact.id}/sections/${target.id}/regenerate`
    const pending = fx.request('POST', route, { base_revision_id: created.revision.id, provider_id: fx.model.id })
      .then(value => ({ value }), error => ({ error }))
    assert.equal(await Promise.race([arrived.promise.then(() => true), pending.then(() => false)]), true)

    await fx.request('DELETE', `/api/sources/${fx.alpha.id}`)
    release.resolve()
    const { error } = await pending
    assert.equal(error?.status, 409)
    assert.equal(rewriteDispatches, 1)

    const latest = await fx.request('GET', `/api/artifacts/${created.artifact.id}`)
    assert.equal(latest.revision.revision_number, 1)
    assert.equal(latest.sections.find(section => section.id === target.id).body, target.body)
    const dependencies = await fx.request('GET', dependenciesRoute(created.artifact.id, created.revision.id))
    const unit = dependencies.units.find(candidate => candidate.section_id === target.id)
    assert.equal(unit.status, 'snapshot_only')
    assert.match(unit.dependencies[0].reason, /移出|不在/)
    assert.equal((await fx.request('GET', `/api/notebooks/${fx.book.id}/usage`)).request_count, 2)
  } finally {
    release.resolve()
    await fx.app.cleanup()
    await fx.provider.close()
  }
})

test('phase3-studio: a user edit during the rewrite wins, and the late model answer is not published', async () => {
  const arrived = Promise.withResolvers()
  const release = Promise.withResolvers()
  let rewriteDispatches = 0
  const fx = await seed(async body => {
    const prompt = String(body.messages.at(-1)?.content ?? '')
    if (!prompt.includes('只重写')) return answer
    rewriteDispatches++
    arrived.resolve()
    await release.promise
    return '甲站复核后结论 REGEN-ANSWER 核验完成。[1]'
  })
  try {
    const created = await fx.request('POST', `/api/notebooks/${fx.book.id}/artifacts`, { kind: 'report', title: '并发改稿', source_ids: [fx.alpha.id, fx.beta.id] })
    const target = sectionCiting(created, fx.alpha.id)
    const route = `/api/artifacts/${created.artifact.id}/sections/${target.id}/regenerate`
    const pending = fx.request('POST', route, { base_revision_id: created.revision.id, provider_id: fx.model.id })
      .then(value => ({ value }), error => ({ error }))
    assert.equal(await Promise.race([arrived.promise.then(() => true), pending.then(() => false)]), true)

    const edited = await fx.request('PATCH', `/api/artifacts/${created.artifact.id}/sections/${target.id}`, {
      base_revision_id: created.revision.id, body: '用户手改 USER-EDIT-CONCURRENT [1]',
    })
    assert.equal(edited.revision.revision_number, 2)
    assert.equal(edited.sections.find(section => section.id === target.id).edited_by_user, true)
    release.resolve()
    const { error } = await pending
    assert.equal(error?.status, 409)
    assert.match(error.message, /新修订|覆盖/)
    assert.equal(rewriteDispatches, 1)

    const latest = await fx.request('GET', `/api/artifacts/${created.artifact.id}`)
    assert.equal(latest.revision.revision_number, 2, 'the user edit must remain the current revision')
    assert.match(latest.sections.find(section => section.id === target.id).body, /USER-EDIT-CONCURRENT/)
    assert.equal((await fx.request('GET', `/api/notebooks/${fx.book.id}/usage`)).request_count, 2,
      'a local edit adds no provider dispatch')
  } finally {
    release.resolve()
    await fx.app.cleanup()
    await fx.provider.close()
  }
})

// Cancel and restart as far as the public API exposes them. A cancelled call
// and a core restart must both keep revision 1; the retried request then
// publishes revision 2 from the same base.
test('phase3-studio: a cancelled rewrite and a core restart keep revision 1, and the retried request publishes revision 2', async () => {
  let hold = null
  const nextHold = () => {
    const arrived = Promise.withResolvers()
    const release = Promise.withResolvers()
    hold = { arrived, release }
    return hold
  }
  let rewriteDispatches = 0
  const provider = await mockProvider({ reply: async body => {
    const prompt = String(body.messages.at(-1)?.content ?? '')
    if (!prompt.includes('只重写')) return answer
    rewriteDispatches++
    if (hold) {
      const current = hold
      hold = null
      current.arrived.resolve()
      await current.release.promise
    }
    return '甲站复核后结论 REGEN-CANCEL 核验完成。[1]'
  }})
  const app = await startCore()
  let restarted = null
  try {
    const request = app.core.request.bind(app.core)
    const model = await request('POST', '/api/providers', {
      name: '取消重启模型', kind: 'openai', base_url: provider.base_url, chat_model: 'cancel-model', is_default: true,
    })
    const book = await request('POST', '/api/notebooks', { name: '取消重启笔记本' })
    const alpha = await request('POST', '/api/sources', { notebook_id: book.id, title: '论文甲', kind: 'text', content: '甲站读到 ALPHA-MARKER 42。' })
    const beta = await request('POST', '/api/sources', { notebook_id: book.id, title: '论文乙', kind: 'text', content: '乙站读到 BETA-MARKER 7。' })
    const created = await request('POST', `/api/notebooks/${book.id}/artifacts`, { kind: 'report', title: '取消重启', source_ids: [alpha.id, beta.id] })
    const target = sectionCiting(created, alpha.id)
    const route = `/api/artifacts/${created.artifact.id}/sections/${target.id}/regenerate`
    const payload = { base_revision_id: created.revision.id, provider_id: model.id }

    // Cancel path: the durable running job is cancelled while the model holds.
    const first = nextHold()
    const cancelling = request('POST', route, payload).then(value => ({ value }), error => ({ error }))
    await first.arrived.promise
    const { jobs } = await request('GET', `/api/notebooks/${book.id}/workspace`)
    const running = jobs.find(job => job.kind === 'artifact_generate' && job.status === 'running')
    assert.ok(running, 'the rewrite has a durable running job')
    await request('POST', `/api/jobs/${running.id}/cancel`, {})
    first.release.resolve()
    const cancelled = await cancelling
    assert.equal(cancelled.error?.status, 409)
    assert.equal((await request('GET', `/api/artifacts/${created.artifact.id}`)).revision.revision_number, 1)
    assert.equal(rewriteDispatches, 1)

    // Restart path: stop the core while a second rewrite holds, then reopen.
    const second = nextHold()
    const interrupted = request('POST', route, payload).then(value => ({ value }), error => ({ error }))
    await second.arrived.promise
    assert.equal((await request('GET', `/api/notebooks/${book.id}/usage`)).request_count, 3,
      'the interrupted dispatch is measured once and never refunded')
    await app.core.stop()
    second.release.resolve()
    assert.ok((await interrupted).error, 'the interrupted request must fail with the core')
    assert.equal(rewriteDispatches, 2)

    restarted = await startCore(app.dataDir)
    const reopened = restarted.core.request.bind(restarted.core)
    const afterRestart = await reopened('GET', `/api/artifacts/${created.artifact.id}`)
    assert.equal(afterRestart.revision.revision_number, 1, 'a restart must not promote the interrupted rewrite')
    assert.equal(afterRestart.revision.id, created.revision.id)
    assert.equal((await reopened('GET', `/api/notebooks/${book.id}/usage`)).request_count, 3,
      'the measured request survives the restart')
    const workspace = await reopened('GET', `/api/notebooks/${book.id}/workspace`)
    assert.equal(workspace.jobs.some(job => job.kind === 'artifact_generate' && job.status === 'running'), false,
      'startup reconciliation must not leave the interrupted rewrite running')

    const retried = await reopened('POST', route, payload)
    assert.equal(retried.revision.revision_number, 2)
    assert.equal(retried.revision.parent_revision_id, created.revision.id)
    assert.match(retried.sections.find(section => section.id === target.id).body, /REGEN-CANCEL/)
    assert.equal(rewriteDispatches, 3)
    const after = await reopened('GET', dependenciesRoute(created.artifact.id, retried.revision.id))
    assert.equal(after.units.find(unit => unit.section_id === target.id).status, 'current')
    assert.equal((await reopened('GET', `/api/notebooks/${book.id}/usage`)).request_count, 4)
  } finally {
    if (hold) hold.release.resolve()
    if (restarted) await restarted.cleanup()
    await app.cleanup()
    await provider.close()
  }
})

// Dispatch-time invalidation: a source already unlinked when regeneration
// starts must not spend a provider call at all.
test('phase3-studio: a source already unlinked before dispatch is refused without any provider call', async () => {
  const fx = await seed()
  try {
    const created = await fx.request('POST', `/api/notebooks/${fx.book.id}/artifacts`, { kind: 'report', title: '派发前失效', source_ids: [fx.alpha.id, fx.beta.id] })
    const target = sectionCiting(created, fx.alpha.id)
    await fx.request('DELETE', `/api/notebooks/${fx.book.id}/sources/${fx.alpha.id}`)
    const before = (await fx.request('GET', `/api/notebooks/${fx.book.id}/usage`)).request_count
    await assert.rejects(
      fx.request('POST', `/api/artifacts/${created.artifact.id}/sections/${target.id}/regenerate`, {
        base_revision_id: created.revision.id, provider_id: fx.model.id,
      }),
      error => error.status === 409 && /未派发/.test(error.message),
    )
    const rewrites = fx.provider.calls.filter(call => String(call.body.messages?.at(-1)?.content ?? '').includes('只重写'))
    assert.equal(rewrites.length, 0, 'no rewrite request may leave the core')
    assert.equal((await fx.request('GET', `/api/notebooks/${fx.book.id}/usage`)).request_count, before)
    assert.equal((await fx.request('GET', `/api/artifacts/${created.artifact.id}`)).revision.revision_number, 1)
  } finally {
    await fx.app.cleanup()
    await fx.provider.close()
  }
})
