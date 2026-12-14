import assert from 'node:assert/strict'
import test from 'node:test'
import { DatabaseSync } from 'node:sqlite'
import { createHash, randomUUID } from 'node:crypto'
import { cp, mkdir, readFile, readdir, rename, writeFile } from 'node:fs/promises'
import path from 'node:path'
import { startCore } from './fixtures.mjs'
import { wav } from './audio-fixtures.mjs'

const metric = { narration: '浓度 42 mM', subtitle: '42 mM' }
const note = { narration: '请查看备注', subtitle: '备注' }
const sha = bytes => createHash('sha256').update(bytes).digest('hex')

async function tree(dir) {
  const rows = []
  for (const name of (await readdir(dir)).sort()) {
    rows.push([name, sha(await readFile(path.join(dir, name)))])
  }
  return sha(JSON.stringify(rows))
}

export function videoReviewTests({ reviewedDeck, stageNarration }) {
  test('R3-T08: human review belongs to one revision, expires on audio or page changes and survives restart', { timeout: 30_000 }, async t => {
    const app = await startCore()
    t.after(app.cleanup)
    let req = app.core.request.bind(app.core)
    const deck = await reviewedDeck(req, app.dataDir)
    const audio = await stageNarration(app.dataDir, wav(16_000))
    const first = await req('POST', `/api/slides/${deck.id}/video`, { scenes: [{ ...metric, narration_audio: audio }, note] })
    const video = '/api/videos/' + first.id
    const review = (position, body) => req('POST', video + '/scenes/' + position + '/reviews', body)
    const approve = position => ({
      revision_id: first.scenes[position - 1].revision_id,
      page_id: first.scenes[position - 1].page.id,
      request_id: randomUUID(),
      decision: 'approved',
    })
    const approval = approve(1)
    const accepted = await review(1, approval)
    assert.equal(accepted.scenes[0].content_review, 'approved')
    assert.equal(accepted.scenes[1].content_review, 'unreviewed')
    assert.equal((await review(1, approval)).scenes[0].reviewed_at, accepted.scenes[0].reviewed_at)
    await assert.rejects(review(1, { ...approval, decision: 'rejected' }), e => e.status === 409)
    await assert.rejects(review(2, { ...approve(2), request_id: approval.request_id }), e => e.status === 409)
    const secondApproval = approve(2)
    await review(2, secondApproval)
    await app.core.stop()
    const restarted = await startCore(app.dataDir)
    req = restarted.core.request.bind(restarted.core)
    try {
      const reopened = await req('GET', video)
      assert.deepEqual(reopened.scenes.map(scene => scene.content_review), ['approved', 'approved'])
      const edited = await req('PATCH', video + '/scenes/1', {
        ...metric, narration_audio: await stageNarration(app.dataDir, wav(24_000)),
      })
      assert.notEqual(edited.scenes[0].revision_id, approval.revision_id)
      assert.deepEqual(edited.scenes.map(scene => scene.content_review), ['unreviewed', 'approved'])
      await assert.rejects(review(1, { ...approval, request_id: randomUUID() }), e => e.status === 409)
      const revision = edited.scenes[0].revision_id
      const rejected = await review(1, { ...approve(1), decision: 'rejected', revision_id: revision })
      assert.equal(rejected.scenes[0].content_review, 'rejected')
      await review(1, { ...approve(1), revision_id: revision })
      await req('PATCH', `/api/slides/${deck.id}/pages/${secondApproval.page_id}`, { title: '新备注' })
      assert.deepEqual((await req('GET', video)).scenes.map(scene => scene.content_review), ['approved', 'needs_review'])
      await assert.rejects(review(2, approve(2)), e => e.status === 409)
      await writeFile(path.join(app.dataDir, 'assets', 'videos', first.id, 'narration-1.wav'), wav(8_000))
      assert.equal((await req('GET', video)).scenes[0].content_review, 'needs_review')
      await assert.rejects(review(1, { ...approve(1), revision_id: revision }), e => e.status === 409)
    } finally { await restarted.cleanup() }
  })

  for (const mode of ['between-renames', 'before-commit', 'initial-render', 'untrusted-content', 'different-db-head', 'invalid-directory']) {
    test('R3-T08: recover staged directory swap on restart / ' + mode, { timeout: 30_000 }, async t => {
      const app = await startCore()
      t.after(app.cleanup)
      const request = app.core.request.bind(app.core)
      const deck = await reviewedDeck(request, app.dataDir)
      const first = await request('POST', `/api/slides/${deck.id}/video`, { scenes: [metric, note] })
      await app.core.stop()
      const live = path.join(app.dataDir, 'assets', 'videos', first.id)
      const area = '.on-render-' + randomUUID().replaceAll('-', '').slice(0, 24)
      const previous = path.join(app.dataDir, area, 'previous')
      const prepared = path.join(app.dataDir, area, 'prepared')
      const unrelated = path.join(app.dataDir, '.on-render-unrelated')
      await mkdir(unrelated)
      await writeFile(path.join(unrelated, 'keep'), 'unrelated')
      await mkdir(path.dirname(previous))
      await rename(live, previous)
      await cp(previous, prepared, { recursive: true })
      await writeFile(path.join(prepared, 'final.vtt'), 'speculative captions')
      const key = 'video.pending.v1:' + first.id
      const pending = { area, old_sha: first.final_sha256, old_tree: await tree(previous), next_tree: await tree(prepared) }
      if (mode === 'different-db-head') pending.old_sha = '0'.repeat(64)
      if (mode === 'invalid-directory') pending.area = './' + area
      const db = new DatabaseSync(path.join(app.dataDir, 'notebook.sqlite3'))
      try {
        if (mode === 'initial-render') {
          db.prepare('DELETE FROM video_renders WHERE id=?').run(first.id)
          pending.old_sha = pending.old_tree = null
        }
        db.prepare('INSERT INTO app_settings(key,value) VALUES (?,?)').run(key, JSON.stringify(pending))
      }
      finally { db.close() }
      if (mode !== 'between-renames') await rename(prepared, live)
      if (mode === 'untrusted-content') await writeFile(path.join(previous, 'unknown'), 'keep')
      const restarted = await startCore(app.dataDir)
      try {
        assert.equal(await readFile(path.join(unrelated, 'keep'), 'utf8'), 'unrelated')
        const recovered = ['between-renames', 'before-commit', 'initial-render'].includes(mode)
        const check = new DatabaseSync(path.join(app.dataDir, 'notebook.sqlite3'))
        try {
          assert.equal(check.prepare('SELECT count(*) n FROM app_settings WHERE key=?').get(key).n, recovered ? 0 : 1)
        } finally { check.close() }
        if (mode === 'initial-render') {
          await assert.rejects(readdir(live), error => error.code === 'ENOENT')
          assert.equal(await tree(prepared), pending.next_tree)
        } else if (!recovered) {
          if (mode === 'untrusted-content') assert.equal(await readFile(path.join(previous, 'unknown'), 'utf8'), 'keep')
          assert.equal(await readFile(path.join(live, 'final.vtt'), 'utf8'), 'speculative captions')
        } else {
          const result = await restarted.core.request('GET', `/api/videos/${first.id}/package`)
          assert.match(result.vtt, /42 mM/)
          assert.equal(await tree(live), pending.old_tree)
        }
      } finally { await restarted.cleanup() }
    })
  }
}
