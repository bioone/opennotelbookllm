// R4-T21 (joint R3-T10/T14/T15/T23/T30/T31/T01): the offline evaluation
// contract refuses false passes. Missing, refused, not-run and not-ready
// states are reported as themselves; dropouts stay in the denominator; a model
// score can never fill a human result; a locked family cannot leak into a
// development run; "facts right, reader did not understand" is an honest
// failure; the paired design keeps its bounds when an arm is missing.
import test from 'node:test'
import assert from 'node:assert/strict'
import { BLIND, FAMILIES, METRICS, evaluateRun, scorePairwise, delayedStudyStatus, hashInput } from './eval/learning-outcomes.mjs'
import { assertLocalOnly, createLocalStore } from './eval/consent-regression.mjs'

const sample = overrides => ({
  id: 's1', family: 'dev-01', condition: 'human', outcome_source: 'human', ready: true,
  status: 'done', help: false, evidence: ['quote'], outcome: { transfer: 3, explanation: 3 }, ...overrides,
})

test('R4-T21: missing, refused, not-run and not-ready attempts never become passes', () => {
  const receipt = evaluateRun({
    run: 'denominator', condition: 'human', locked_families: ['locked-01'],
    samples: [
      sample({ id: 'done' }),
      sample({ id: 'missing', status: 'missing' }),
      sample({ id: 'refused', status: 'refused' }),
      sample({ id: 'not-run', status: 'not_run' }),
      sample({ id: 'not-ready', ready: false }),
    ],
  }, {})
  assert.equal(receipt.schema, 'eval-receipt/v1')
  assert.equal(receipt.attempts, 5)
  assert.equal(receipt.denominator, 5, 'every attempt stays in the denominator')
  assert.equal(receipt.passed, 1)
  assert.equal(receipt.failed, 0)
  assert.equal(receipt.missing, 1)
  assert.equal(receipt.refused, 1)
  assert.equal(receipt.not_run, 1)
  assert.equal(receipt.not_ready, 1)
  assert.ok(receipt.blockers.some(blocker => blocker.kind === 'not_ready'))
  assert.equal(receipt.confounded, true)
})

test('R4-T21: a zero denominator is NA, never a pass', () => {
  const receipt = evaluateRun({ run: 'empty', condition: 'human', samples: [] }, {})
  assert.equal(receipt.denominator, 0)
  assert.equal(receipt.metric_result, 'NA')
  assert.equal(receipt.passed, 0)
})

test('R4-T21: withdrawal keeps the participant in the denominator and out of the raw outcomes', () => {
  const store = createLocalStore()
  store.enroll({ id: 'u1', consent: { local_only: true, sources: ['human'] } })
  store.record('u1', { source: 'human', transfer: 3, explanation: 3 })
  store.withdraw('u1')
  assert.throws(() => store.record('u1', { source: 'human', transfer: 4 }), /withdrew/)
  const records = store.exportRecords()
  assert.equal(records[0].withdrawn, true)
  assert.equal(records[0].recorded, 1, 'the recorded attempt still counts toward the population')
  assert.deepEqual(records[0].outcomes, [], 'withdrawal removes the raw outcomes from the export')
  const receipt = evaluateRun({
    run: 'withdrawn', condition: 'human',
    samples: [sample({ id: 'u1', withdrawn: true }), sample({ id: 'u2' })],
  }, {})
  assert.equal(receipt.withdrawn, 1)
  assert.equal(receipt.denominator, 2, 'a dropout is not filtered out of the population')
  assert.equal(receipt.passed, 1)
})

test('R4-T21: a model score cannot substitute for a human result and a locked family cannot leak', () => {
  const blocked = evaluateRun({
    run: 'lanes', condition: 'human', locked_families: ['locked-01'],
    samples: [
      sample({ id: 'model-fill', outcome_source: 'model' }),
      sample({ id: 'leak', family: 'locked-01', split: 'development' }),
    ],
  }, {})
  assert.ok(blocked.blockers.some(blocker => blocker.kind === 'model_substitution'))
  assert.ok(blocked.blockers.some(blocker => blocker.kind === 'cross_family_leak'))
  assert.equal(blocked.passed, 0, 'a substituted result is not a human pass')
  const model = evaluateRun({ run: 'lanes', condition: 'model', samples: [sample({ id: 'm1', condition: 'model', outcome_source: 'model', outcome: { transfer: 4, explanation: 4 } })] }, {})
  assert.equal(model.passed, 1, 'model conclusions still stand on their own')
})

test('R4-T21: facts right but the reader did not understand is recorded honestly', () => {
  const receipt = evaluateRun({
    run: 'comprehension', condition: 'human',
    samples: [
      sample({ id: 'parrot', outcome: { transfer: 4, explanation: 1 } }),
      sample({ id: 'understood', outcome: { transfer: 3, explanation: 3 } }),
    ],
  }, {})
  assert.equal(receipt.passed, 1)
  assert.equal(receipt.failed, 1)
  const parrot = receipt.rows.find(row => row.id === 'parrot')
  assert.equal(parrot.passed, false)
  assert.equal(parrot.reason, 'comprehension_below', 'correct facts without understanding is an honest failure')
  assert.equal(parrot.honest, true)
  const understood = receipt.rows.find(row => row.id === 'understood')
  assert.equal(understood.passed, true)
  assert.equal(understood.honest, false, 'a real pass is not flagged as an honest failure')
})

test('R4-T21: the paired reading design keeps bounds for missing arms and names every downgrade', () => {
  const observations = []
  for (let pair = 1; pair <= BLIND.pairs; pair += 1) {
    for (const variant of BLIND.arms) {
      for (const lag of BLIND.lags) {
        const missing = pair === BLIND.pairs && lag === 7
        const aided = pair === 1 && variant === 'C' && lag === 1
        observations.push({
          pair, variant, lag,
          status: missing ? 'missed' : 'done',
          help: aided,
          reread_outside: false,
          transfer: variant === 'C' ? 4 : 2,
          explanation: variant === 'C' ? 4 : 3,
        })
      }
    }
  }
  const scored = scorePairwise(observations)
  assert.equal(scored.pairs, 8)
  assert.equal(scored.packets, 16)
  assert.equal(scored.primary.metric, 'Q10')
  assert.equal(scored.per_lag[7].paired, 7, 'the incomplete pair is not silently included in the mean')
  assert.equal(scored.per_lag[7].bound_mean > 0, true, 'missing arms keep their worst/best bounds')
  assert.ok(scored.problems.some(problem => /incomplete pair 8 at lag 7/.test(problem)))
  assert.equal(scored.status_totals['C:1'].aided, 1, 'aided rows are downgraded by name')
  const empty = scorePairwise([])
  assert.equal(empty.per_lag[7].paired, 0)
  assert.equal(empty.per_lag[7].delta_mean, null)
  assert.equal(empty.per_lag[7].bound_mean, 4, 'with no data the worst-case bound assigns 0 and 4 to every arm')
})

test('R4-T21: the delayed 8-pair study is Not Run without authorization and the receipt is deterministic', () => {
  const status = delayedStudyStatus(false)
  assert.equal(status.status, 'not_run')
  assert.match(status.reason, /需要本人授权/)
  assert.equal(delayedStudyStatus(true).status, 'ready_for_participant_data')
  const input = { run: 'stable', condition: 'human', samples: [sample({ id: 'a' })] }
  assert.equal(hashInput(input), hashInput(input))
  const a = evaluateRun(input, {})
  const b = evaluateRun(input, {})
  assert.deepEqual(a, b)
  assert.equal(METRICS.length, 26)
  assert.equal(FAMILIES.locked, 3)
  assert.equal(assertLocalOnly(a).ok, true)
  assert.equal(assertLocalOnly({ remote: true }).ok, false)
  assert.equal(assertLocalOnly({ note: 'see https://example.org/study' }).ok, false)
})
