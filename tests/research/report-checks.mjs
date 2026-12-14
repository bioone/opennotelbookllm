import test from 'node:test'
import assert from 'node:assert/strict'
import { DatabaseSync } from 'node:sqlite'
import path from 'node:path'

const gap = text => ({ kind: 'unsupported', text })
const gaps = [gap('响应时间'), gap('工作电压')]
const block = { text: '干燥条件下中位响应时间 80 ms。', citations: [1] }

export function registerReportChecks({ setup, recording, hit, WET_TEXT, VOLTAGE_TEXT }) {
  test('R3-T02: a report cannot borrow a number outside its own citations', async t => {
    const fx = await setup(t, input => input.evidence.some(item => item.kind === 'web')
      ? { blocks: [{ text: '干燥条件下为 0.12 s。', citations: [1] }], gaps: [] }
      : { blocks: [block], gaps: [gaps[0]] })
    await assert.rejects(fx.start({ budget: 1 }), e => e.status === 502 && /数值|单位/.test(e.message))
    assert.equal(fx.chatCalls().length, 2)
  })

  test('R3-T04: an empty first search cannot starve a pending gap or erase its own failure', async t => {
    const fx = await setup(t, input => input.evidence.some(item => item.kind === 'web')
      ? { blocks: [{ text: '工作电压最高 5 V。', citations: [2] }], gaps: [] }
      : { blocks: [block], gaps })
    const data = recording()
    data.queries[0].hits = []
    const report = await fx.start({ budget: 2, recording: data })
    assert.deepEqual(report.rounds.map(r => r.outcome), ['no_hits', 'added_evidence'])
    assert.deepEqual(report.unresolved, [gaps[0]])
    assert.equal(report.stop_reason, 'all_gaps_attempted')
    assert.equal(fx.chatCalls().length, 2)
  })

  test('R3-T04: repeated URLs do not consume another synthesis, unattempted gaps remain visible', async t => {
    const fx = await setup(t, () => ({ blocks: [block], gaps: [...gaps, gap('功耗')] }))
    const data = recording()
    data.queries[1].hits = data.queries[0].hits.slice(0, 1)
    const report = await fx.start({ budget: 3, recording: data })
    assert.equal(report.stop_reason, 'rounds_exhausted')
    assert.deepEqual(report.rounds.map(r => r.outcome), ['added_evidence', 'duplicate_only'])
    assert.equal(report.unresolved[2].text, '功耗')
    assert.equal(fx.chatCalls().length, 2)
  })

  for (const [fault, target] of [
    ['second candidate', "INSERT ON research_candidates WHEN NEW.round=1 AND EXISTS(SELECT 1 FROM research_candidates WHERE report_id=NEW.report_id)"],
    ['completion', "UPDATE ON research_reports WHEN NEW.status='completed'"],
  ]) {
    test('R3-T06: roll back every candidate on failure at ' + fault, async t => {
      const fx = await setup(t, input => ({
        blocks: [block], gaps: input.evidence.length === 1 ? [gaps[0]] : [],
      }))
      const data = recording()
      data.queries[0].hits = [hit('https://example.org/a', 'A', WET_TEXT), hit('https://example.org/b', 'B', VOLTAGE_TEXT)]
      const db = new DatabaseSync(path.join(fx.app.dataDir, 'notebook.sqlite3'))
      try {
        db.exec("CREATE TRIGGER abort_publication BEFORE " + target + " BEGIN SELECT RAISE(ABORT,'test rollback'); END;")
        await assert.rejects(fx.start({ budget: 1, recording: data }), e => e.status === 500)
        const row = db.prepare('SELECT id,status,report_json FROM research_reports').get()
        assert.equal(row.status, 'failed')
        assert.equal(row.report_json, '{}')
        assert.equal(db.prepare('SELECT count(*) n FROM research_candidates WHERE report_id=?').get(row.id).n, 0)
        const failed = await fx.request('GET', '/api/research-reports/' + row.id)
        assert.equal(failed.status, 'failed')
        assert.deepEqual(failed.candidates, [])
        assert.equal(fx.chatCalls().length, 2)
      } finally { db.close() }
    })
  }
}
