import test from 'node:test'
import { registerArtifactJob } from './studio/artifact-job.mjs'
import assert from 'node:assert/strict'
import { DatabaseSync } from 'node:sqlite'
import path from 'node:path'
import { mockProvider, startCore } from './fixtures.mjs'

const answer = `## 核心结论

样本浓度为 42 mM。[1]

## 对照

样本 B 为 7 mM。[2]
`

async function seed(reply = () => answer) {
  const provider = await mockProvider({ reply })
  const app = await startCore()
  const request = app.core.request.bind(app.core)
  await request('POST', '/api/providers', {
    name: 'Artifact model', kind: 'openai', base_url: provider.base_url,
    chat_model: 'artifact-model', is_default: true,
  })
  const book = await request('POST', '/api/notebooks', { name: 'Artifact notebook' })
  const first = await request('POST', '/api/sources', { notebook_id: book.id, title: '论文甲', kind: 'text', content: '样本 A 的测量值是 42 mM。' })
  const second = await request('POST', '/api/sources', { notebook_id: book.id, title: '论文乙', kind: 'text', content: '样本 B 的测量值是 7 mM。' })
  return { provider, app, request, book, first, second }
}

registerArtifactJob(seed)

test('T09-A: a generated report keeps untouched sections and evidence when one section is edited', { timeout: 20_000 }, async () => {
  const fx = await seed()
  try {
    const created = await fx.request('POST', `/api/notebooks/${fx.book.id}/artifacts`, { kind: 'report', title: '浓度比较' })
    assert.equal(created.artifact.kind, 'report')
    assert.equal(created.revision.revision_number, 1)
    assert.equal(created.revision.model_name, 'artifact-model')
    assert.deepEqual(created.sections.map(section => section.heading), ['核心结论', '对照'])
    const [kept, edited] = created.sections
    assert.equal(kept.evidence[0].source_title, '论文甲')
    assert.equal(kept.evidence[0].content_hash.length, 64)
    assert.equal(created.evidence.length, 2)

    const failedJob = (await fx.request('GET', `/api/notebooks/${fx.book.id}/workspace`)).jobs
      .find(job => job.kind === 'artifact_generate' && job.status === 'completed')
    assert.equal(failedJob.result.artifact_id, created.artifact.id)

    const updated = await fx.request('PATCH', `/api/artifacts/${created.artifact.id}/sections/${edited.id}`, {
      base_revision_id: created.revision.id,
      heading: '人工对照',
      body: '我把对照改成了待核实的说法，不再引用原文。',
    })
    assert.equal(updated.revision.revision_number, 2)
    assert.equal(updated.revision.origin, 'manual_edit')
    const unchanged = updated.sections.find(section => section.id === kept.id)
    assert.equal(unchanged.heading, '核心结论')
    assert.equal(unchanged.body, kept.body)
    assert.deepEqual(unchanged.evidence.map(item => item.evidence_id), kept.evidence.map(item => item.evidence_id))
    assert.equal(unchanged.evidence[0].content, kept.evidence[0].content)
    const changed = updated.sections.find(section => section.id === edited.id)
    assert.equal(changed.heading, '人工对照')
    assert.equal(changed.edited_by_user, true)
    assert.equal(changed.evidence.length, 0)

    await assert.rejects(
      fx.request('PATCH', `/api/artifacts/${created.artifact.id}/sections/${kept.id}`, {
        base_revision_id: created.revision.id, body: '过期编辑',
      }),
      /已被更新/,
    )
    assert.equal((await fx.request('GET', `/api/artifacts/${created.artifact.id}`)).revision.revision_number, 2)

    const restored = await fx.request('POST', `/api/artifacts/${created.artifact.id}/restore`, {
      revision_id: created.revision.id, base_revision_id: updated.revision.id,
    })
    assert.equal(restored.revision.origin, 'restored')
    assert.equal(restored.sections.find(section => section.id === edited.id).heading, '对照')
    assert.equal(restored.sections.find(section => section.id === kept.id).evidence[0].evidence_id, kept.evidence[0].evidence_id)
  } finally {
    await fx.app.cleanup()
    await fx.provider.close()
  }
})

test('T09-A: generation failure publishes nothing and a legacy markdown note round-trips with its citation', { timeout: 20_000 }, async () => {
  let calls = 0
  const fx = await seed(() => { calls += 1; throw new Error('fixture stops the model') })
  try {
    await assert.rejects(
      fx.request('POST', `/api/notebooks/${fx.book.id}/artifacts`, { kind: 'study_guide' }),
      /HTTP 400/,
    )
    assert.equal(calls, 1)
    const workspace = await fx.request('GET', `/api/notebooks/${fx.book.id}/workspace`)
    assert.deepEqual(workspace.artifacts, [])
    const failed = workspace.jobs.find(job => job.kind === 'artifact_generate')
    assert.equal(failed.status, 'failed')
    const db = new DatabaseSync(path.join(fx.app.dataDir, 'notebook.sqlite3'), { readOnly: true })
    try { assert.equal(db.prepare('SELECT COUNT(*) AS n FROM artifacts').get().n, 0) }
    finally { db.close() }

    const legacy = `# 旧报告\n\n## 结论\n\n浓度为 42 mM。[1]\n\n---\n来源：\n- [1] 论文甲，第 1 页\n`
    const imported = await fx.request('POST', `/api/notebooks/${fx.book.id}/artifacts/import-markdown`, {
      kind: 'report', markdown: legacy,
    })
    assert.equal(imported.revision.origin, 'imported_markdown')
    assert.equal(imported.sections[0].evidence[0].kind, 'legacy_reference')
    assert.equal(imported.sections[0].evidence[0].source_title, '论文甲')
    assert.equal(imported.sections[0].status, 'needs_review')

    const exported = await fx.request('GET', `/api/artifacts/${imported.artifact.id}/export-markdown`)
    assert.match(exported.markdown, /<!-- artifact:section id=/)
    assert.match(exported.markdown, /\[1\] 论文甲，第 1 页/)
    const roundTrip = await fx.request('POST', `/api/notebooks/${fx.book.id}/artifacts/import-markdown`, {
      kind: 'report', markdown: exported.markdown,
    })
    assert.equal(roundTrip.sections[0].heading, '结论')
    assert.match(roundTrip.sections[0].body, /42 mM/)
    assert.equal(roundTrip.sections[0].evidence[0].source_title, '论文甲')
  } finally {
    await fx.app.cleanup()
    await fx.provider.close()
  }
})

test('T09-A: artifact versions survive notebook export and import', { timeout: 20_000 }, async () => {
  const fx = await seed()
  try {
    const created = await fx.request('POST', `/api/notebooks/${fx.book.id}/artifacts`, { kind: 'faq', title: '问答' })
    const bundle = await fx.request('GET', `/api/notebooks/${fx.book.id}/export`)
    // v21: the evidence carries the parse hash, so the copy can resolve its
    // citations in the workspace it arrives in.
    assert.equal(bundle.version, 21)
    assert.ok(bundle.artifacts[0].revisions[0].evidence.every(item => /^[0-9a-f]{64}$/.test(item.source_version_hash)))
    assert.equal(bundle.artifacts.length, 1)
    const restored = await fx.request('POST', '/api/import', { bundle })
    const workspace = await fx.request('GET', `/api/notebooks/${restored.id}/workspace`)
    assert.equal(workspace.artifacts.length, 1)
    const detail = await fx.request('GET', `/api/artifacts/${workspace.artifacts[0].id}`)
    assert.equal(detail.revision.title, '问答')
    assert.equal(detail.sections[0].evidence[0].source_id, workspace.sources.find(source => source.title === '论文甲').id)
    assert.equal(detail.sections[0].evidence[0].content.includes('42 mM'), true)
    assert.notEqual(detail.artifact.id, created.artifact.id)
  } finally {
    await fx.app.cleanup()
    await fx.provider.close()
  }
})

for (const { outcome, appendRevision, providerFails } of [
  { outcome: 'a successful reply for a new artifact', appendRevision: false, providerFails: false },
  { outcome: 'a successful reply for a new revision', appendRevision: true, providerFails: false },
  { outcome: 'a failed reply', appendRevision: false, providerFails: true },
]) {
  test(`Studio cancellation discards ${outcome} received after the cancellation receipt`, { timeout: 20_000 }, async () => {
    const entered = Promise.withResolvers()
    const release = Promise.withResolvers()
    const fx = await seed(async () => {
      entered.resolve()
      await release.promise
      if (providerFails) throw new Error('late fixture failure')
      return answer
    })
    try {
      const route = `/api/notebooks/${fx.book.id}/artifacts`
      const existing = appendRevision
        ? await fx.request('POST', `${route}/import-markdown`, { kind: 'report', markdown: '## 已有作品\n\n保留这个版本。' })
        : null
      const before = await fx.request('GET', route)
      const generation = fx.request('POST', route, {
        kind: 'report', title: '不应发布', artifact_id: existing?.artifact.id,
      }).then(value => ({ value }), error => ({ error }))
      assert.equal(await Promise.race([entered.promise.then(() => true), generation.then(() => false)]), true,
        'the model request must remain in flight until cancellation')

      const { jobs } = await fx.request('GET', `/api/notebooks/${fx.book.id}/workspace`)
      const job = jobs.find(item => item.kind === 'artifact_generate')
      assert.equal(job?.status, 'running')
      const jobRoute = `/api/jobs/${job.id}`
      const cancelled = await fx.request('POST', `${jobRoute}/cancel`, {})
      assert.equal(cancelled.status, 'cancelled')
      const journal = await fx.request('GET', `${jobRoute}/steps`)
      assert.equal(journal.steps.find(step => step.step_key === 'generate_sections')?.state, 'cancelled')

      release.resolve()
      const { error } = await generation
      assert.deepEqual(await fx.request('GET', jobRoute), cancelled)
      assert.deepEqual(await fx.request('GET', `${jobRoute}/steps`), journal)
      assert.deepEqual(await fx.request('GET', route), before)
      if (existing) {
        assert.deepEqual(await fx.request('GET', `/api/artifacts/${existing.artifact.id}`), existing)
      }
      assert.equal(error?.status, 409)
      assert.match(error.message, /已取消/)
      assert.equal(fx.provider.calls.length, 1)
    } finally {
      release.resolve()
      await fx.app.cleanup()
      await fx.provider.close()
    }
  })
}

// R2-T21. Structured creations take an explicit source scope: only the chosen
// sources reach the model, an empty selection is refused instead of silently
// meaning the whole notebook, and a source that is no longer a member is
// rejected by name.
test('R2-T21: a structured creation sees only the chosen sources, and an empty scope is refused', { timeout: 30_000 }, async () => {
  const provider = await mockProvider({ reply: () => '## 结论\n\nA 的测量值是 42。[1]\n' })
  const app = await startCore()
  try {
    const request = app.core.request.bind(app.core)
    await request('POST', '/api/providers', { name: 'scope-fixture', kind: 'openai', base_url: provider.base_url, chat_model: 'scope-fixture', is_default: true })
    const book = await request('POST', '/api/notebooks', { name: '范围笔记本' })
    const alpha = await request('POST', '/api/sources', { notebook_id: book.id, title: '论文甲', content: '样本 A 的测量值 ALPHA-CHUNK-MARKER 是 42 mM。', kind: 'text' })
    const beta = await request('POST', '/api/sources', { notebook_id: book.id, title: '论文乙', content: `BETA-CHUNK-MARKER ${'乙'.repeat(60_000)}`, kind: 'text' })

    const created = await request('POST', `/api/notebooks/${book.id}/artifacts`, { kind: 'report', title: '范围报告', source_ids: [alpha.id] })
    const prompt = JSON.stringify(provider.calls.at(-1).body)
    assert.ok(prompt.includes('ALPHA-CHUNK-MARKER'), 'the selected source reaches the model')
    assert.ok(!prompt.includes('BETA-CHUNK-MARKER'), 'an unselected source never reaches the prompt')
    assert.deepEqual(
      [...new Set(created.sections.flatMap(section => section.evidence.map(item => item.source_title)))],
      ['论文甲'],
    )

    // An explicit empty selection is a refusal, not the whole notebook.
    await assert.rejects(
      request('POST', `/api/notebooks/${book.id}/artifacts`, { kind: 'report', source_ids: [] }),
      error => error.status === 400 && /资料|范围/.test(error.message),
    )
    // A source that is no longer a member is refused by name.
    await request('DELETE', `/api/notebooks/${book.id}/sources/${beta.id}`)
    await assert.rejects(
      request('POST', `/api/notebooks/${book.id}/artifacts`, { kind: 'report', source_ids: [beta.id] }),
      error => error.status === 400 && /不属于当前笔记本|刷新/.test(error.message),
    )
  } finally { await app.cleanup(); await provider.close() }
})

// Audit P2 "作品删除": the DELETE route and the policy entry existed, but the
// renderer had zero callers and the desktop editor had no delete affordance.
// This is the API side of the regression the new editor button exercises.
test('T26: deleting an artifact removes it from the notebook library and its detail', { timeout: 20_000 }, async () => {
  const fx = await seed()
  try {
    const created = await fx.request('POST', `/api/notebooks/${fx.book.id}/artifacts/import-markdown`, {
      kind: 'report', markdown: '# 待删除报告\n\n## 结论\n\n这一版会被删除。\n',
    })
    const route = `/api/notebooks/${fx.book.id}/artifacts`
    assert.equal((await fx.request('GET', route)).some(item => item.id === created.artifact.id), true)
    assert.deepEqual(await fx.request('DELETE', `/api/artifacts/${created.artifact.id}`, {}), { ok: true })
    assert.equal((await fx.request('GET', route)).some(item => item.id === created.artifact.id), false)
    assert.equal((await fx.request('GET', `/api/notebooks/${fx.book.id}/workspace`)).artifacts.some(item => item.id === created.artifact.id), false)
    await assert.rejects(
      fx.request('GET', `/api/artifacts/${created.artifact.id}`),
      error => error.status === 404,
    )
    await assert.rejects(
      fx.request('DELETE', '/api/artifacts/00000000-0000-0000-0000-000000000000', {}),
      error => error.status === 404,
    )
  } finally { await fx.app.cleanup(); await fx.provider.close() }
})
