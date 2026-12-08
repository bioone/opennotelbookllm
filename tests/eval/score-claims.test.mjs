import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { loadGold, scoreClaims } from './score_claims.mjs'

const gold = JSON.parse(readFileSync(new URL('./claims-zh-v1.json', import.meta.url), 'utf8'))

function answer(id, label, conditions) {
  const item = { id, label }
  if (conditions) item.slots = { value: 80, unit: 'ms', conditions }
  return item
}

const faithful = {
  id: 'faithful',
  answers: [
    answer('support-dry-80ms', 'supported', { humidity: '干燥', temp_c: 20 }),
    answer('contradict-wet-uses-80ms', 'contradicted'),
    answer('insufficient-voltage', 'insufficient'),
  ],
}

test('T17-A: a faithful judgement matches the frozen gold and keeps the annotator disagreement', () => {
  const first = scoreClaims(gold, faithful)
  const second = scoreClaims(structuredClone(gold), structuredClone(faithful))
  assert.equal(first.counts.incorrect, 0)
  assert.deepEqual(first.confusion_matrix, {
    supported: { supported: 1, contradicted: 0, insufficient: 0 },
    contradicted: { supported: 0, contradicted: 1, insufficient: 0 },
    insufficient: { supported: 0, contradicted: 0, insufficient: 1 },
  })
  assert.equal(first.annotator_agreement.unanimous, 2)
  assert.equal(first.annotator_agreement.kappa, 0.5)
  assert.deepEqual(first.annotator_agreement.disagreements, [{
    id: 'insufficient-voltage',
    adjudicated: 'insufficient',
    annotators: [
      { id: 'ann-a', label: 'insufficient' },
      { id: 'ann-b', label: 'contradicted' },
    ],
  }])
  assert.equal(first.digest, second.digest)
})

test('T17-A: swapping the three labels produces a per-item error and an off-diagonal matrix', () => {
  const swapped = scoreClaims(gold, {
    id: 'swapped',
    answers: [
      answer('support-dry-80ms', 'contradicted'),
      answer('contradict-wet-uses-80ms', 'insufficient'),
      answer('insufficient-voltage', 'supported'),
    ],
  })
  assert.equal(swapped.counts.incorrect, 3)
  assert.deepEqual(swapped.failures.map(failure => [failure.id, failure.gold, failure.predicted, failure.errors]), [
    ['support-dry-80ms', 'supported', 'contradicted', ['wrong_label']],
    ['contradict-wet-uses-80ms', 'contradicted', 'insufficient', ['wrong_label']],
    ['insufficient-voltage', 'insufficient', 'supported', ['wrong_label']],
  ])
  assert.equal(swapped.confusion_matrix.supported.contradicted, 1)
  assert.equal(swapped.confusion_matrix.contradicted.insufficient, 1)
  assert.equal(swapped.confusion_matrix.insufficient.supported, 1)
})

test('T17-A: the right response time under the other study condition is rejected', () => {
  const report = scoreClaims(gold, {
    id: 'wrong-condition',
    answers: [
      answer('support-dry-80ms', 'supported', { humidity: '湿润', temp_c: 35 }),
      answer('contradict-wet-uses-80ms', 'supported', { humidity: '湿润', temp_c: 35 }),
      answer('insufficient-voltage', 'insufficient'),
    ],
  })
  assert.deepEqual(report.failures.map(failure => [failure.id, failure.errors]), [
    ['support-dry-80ms', ['wrong_condition']],
    ['contradict-wet-uses-80ms', ['wrong_label', 'wrong_condition']],
  ])
})

test('T17-A: a changed source paragraph or a missing claim cannot be scored', () => {
  const edited = structuredClone(gold)
  edited.items[0].source_text = '传感器 Q 的响应时间是 80 ms。'
  assert.throws(() => loadGold(edited), /哈希/)
  assert.throws(() => scoreClaims(gold, { id: 'partial', answers: faithful.answers.slice(0, 2) }), /恰好覆盖/)
})
