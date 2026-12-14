import assert from 'node:assert/strict'
import test from 'node:test'
import { readFile, readdir, writeFile } from 'node:fs/promises'
import { randomUUID } from 'node:crypto'
import { DatabaseSync } from 'node:sqlite'
import path from 'node:path'
import { startCore, mockProvider } from './fixtures.mjs'
import { wav } from './audio-fixtures.mjs'

export function videoPublicationTests({ reviewedDeck, stageNarration }) {
  const metric = { narration: '样本浓度是 42 mM。', subtitle: '42 mM' }
  const note = { narration: '请复核原始记录。', subtitle: '记录' }

  test('R3-T09: mixed inputs are checked before speech and pinned across the provider call', { timeout: 60_000 }, async t => {
    const app = await startCore()
    t.after(app.cleanup)
    const staging = path.join(app.dataDir, 'assets', 'videos', 'narration-staging')
    const original = wav(27_200)
    const uploaded = await stageNarration(app.dataDir, original)
    const replacement = wav(38_400)
    let attempts = 0
    const provider = await mockProvider({ speechAudio: async () => {
      attempts++
      await writeFile(path.join(staging, uploaded), replacement)
      return wav(16_000)
    } })
    t.after(provider.close)
    const req = app.core.request.bind(app.core)
    const deck = await reviewedDeck(req, app.dataDir)
    await req('POST', '/api/providers', { name: 'speech', kind: 'openai', base_url: provider.base_url, chat_model: 'fixture', is_default: true })
    const render = key => req('POST', `/api/slides/${deck.id}/video`, {
      speak: true, scenes: [metric, { ...note, narration_audio: key }],
    })
    const empty = await stageNarration(app.dataDir, Buffer.alloc(0))
    const corrupt = await stageNarration(app.dataDir, Buffer.from('bad audio'))
    const before = (await readdir(staging)).sort()
    for (const key of [`${randomUUID()}.wav`, empty, corrupt, '../' + uploaded]) {
      await assert.rejects(render(key), /旁白音频/)
      assert.equal(attempts, 0)
    }
    const video = await render(uploaded)
    assert.equal(attempts, 1)
    assert.deepEqual(await readFile(path.join(staging, uploaded)), replacement)
    assert.deepEqual(await readFile(path.join(app.dataDir, 'assets', 'videos', video.id, 'narration-2.wav')), original)
    assert.equal(video.scenes[1].narration_audio_ms, 1700)
    assert.deepEqual((await readdir(staging)).sort(), before)
  })

  test('R3-T08: failed final update preserves published files, revision and audit', { timeout: 30_000 }, async t => {
    const app = await startCore()
    t.after(app.cleanup)
    const req = app.core.request.bind(app.core)
    const deck = await reviewedDeck(req, app.dataDir)
    const input = { ...metric, narration_audio: await stageNarration(app.dataDir, wav(16_000)) }
    const video = await req('POST', `/api/slides/${deck.id}/video`, { scenes: [input, note] })
    const dir = path.join(app.dataDir, 'assets', 'videos', video.id)
    const snapshot = async () => Promise.all(['narration-1.wav', 'final.vtt', 'final.srt', 'scene-1.pkg', 'storyboard.pkg', 'encode.json']
      .map(name => readFile(path.join(dir, name))))
    const before = await snapshot()
    const db = new DatabaseSync(path.join(app.dataDir, 'notebook.sqlite3'))
    const url = `/api/videos/${video.id}/scenes/1`
    try {
      db.exec("CREATE TRIGGER abort_video_update BEFORE UPDATE ON video_renders BEGIN SELECT RAISE(ABORT,'test update failure'); END")
      await assert.rejects(req('PATCH', url, { ...metric, narration: '新的旁白', subtitle: '新的字幕' }), error => error.status === 500)
      db.exec('DROP TRIGGER abort_video_update')
      assert.deepEqual(await snapshot(), before)
      // A deferred FK fails at COMMIT, after the prepared directory is installed.
      db.exec(`CREATE TABLE publication_test(id TEXT REFERENCES video_renders(id) DEFERRABLE INITIALLY DEFERRED);
        CREATE TRIGGER fail_video_commit AFTER UPDATE ON video_renders
          BEGIN INSERT INTO publication_test(id) VALUES ('missing-render'); END;`)
      await assert.rejects(req('PATCH', url, { narration: '修改了标题', subtitle: '修订内容' }), error => error.status === 500)
      db.exec('DROP TRIGGER fail_video_commit; DROP TABLE publication_test')
      assert.deepEqual(await snapshot(), before)
      const current = await req('GET', `/api/videos/${video.id}`)
      assert.equal(current.final_sha256, video.final_sha256)
      assert.equal(current.scenes[0].revision_id, video.scenes[0].revision_id)
      const audit = () => db.prepare('SELECT * FROM explainer_scenes WHERE render_id=? AND position=2').get(video.id)
      const previousAudit = audit()
      const revision = video.scenes[0].revision_id
      assert.ok(revision)
      const edited = await req('PATCH', url, { ...metric, subtitle: '记录值 42 mM', base_revision_id: revision })
      assert.notEqual(edited.scenes[0].revision_id, revision)
      assert.deepEqual(audit(), previousAudit)
      await assert.rejects(req('PATCH', url, { ...metric, base_revision_id: revision }), error => error.status === 409)
      await assert.rejects(req('PATCH', url, { ...metric, page_id: deck.pages[1].id }), error => error.status === 409)
      await assert.rejects(req('PATCH', url, { ...metric, expected_page_hash: 'outdated' }), error => error.status === 409)
    } finally { db.close() }
  })
}
