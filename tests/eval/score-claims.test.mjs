// T17-A regression, re-pointed at the expanded gold set.
//
// The three original items stay in the frozen set, so their assertions are kept
// verbatim in spirit: a faithful judgement scores a clean run, swapped labels
// produce per item errors and an off-diagonal matrix, and the right number under
// the other study condition is rejected. Those assertions now run over all 45
// items, with the legacy ids checked individually.
import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { LABELS, loadGold, scoreClaims } from './score_claims.mjs'

const gold = JSON.parse(readFileSync(new URL('./claims-zh-v1.json', import.meta.url), 'utf8'))
const LEGACY_IDS = ['support-dry-80ms', 'contradict-wet-uses-80ms', 'insufficient-voltage']

function labelCounts() {
  return Object.fromEntries(LABELS.map(label => [label, gold.items.filter(item => item.label === label).length]))
}

function answers(overrides = new Map(), slots = new Map()) {
  return gold.items.map(item => {
    const answer = { id: item.id, label: overrides.get(item.id) ?? item.label }
    const condition = slots.get(item.id)
    if (condition) answer.slots = { value: 80, unit: 'ms', conditions: condition }
    return answer
  })
}

function row(report, id) {
  return report.items.find(item => item.id === id)
}

test('T17-A: a faithful judgement matches the frozen gold and keeps the annotator disagreement', () => {
  const first = scoreClaims(gold, { id: 'faithful', answers: answers() })
  const second = scoreClaims(structuredClone(gold), { id: 'faithful', answers: answers() })
  const counts = labelCounts()
  assert.equal(first.counts.incorrect, 0)
  assert.equal(first.accuracy.value, 1)
  for (const label of LABELS) {
    assert.equal(first.confusion_matrix[label][label], counts[label])
    assert.equal(first.per_class[label].support, counts[label])
  }
  assert.equal(row(first, 'support-dry-80ms').gold, 'supported')
  assert.equal(row(first, 'contradict-wet-uses-80ms').gold, 'contradicted')
  assert.equal(row(first, 'insufficient-voltage').gold, 'insufficient')
  assert.equal(first.annotator_agreement.unanimous + first.annotator_agreement.disagreements.length, gold.items.length)
  assert.ok(first.annotator_agreement.disagreements.length > 0, '第二遍没有留下任何分歧记录')
  for (const disagreement of first.annotator_agreement.disagreements) {
    assert.ok(disagreement.adjudication_note, `${disagreement.id} 的分歧没有裁决说明`)
    assert.equal(disagreement.annotators.length, 2)
  }
  assert.equal(first.digest, second.digest)
})

test('T17-A: swapping the labels of the legacy items produces a per item error and an off-diagonal matrix', () => {
  const swapped = scoreClaims(gold, {
    id: 'swapped',
    answers: answers(new Map([
      ['support-dry-80ms', 'contradicted'],
      ['contradict-wet-uses-80ms', 'insufficient'],
      ['insufficient-voltage', 'supported'],
    ])),
  })
  assert.equal(swapped.counts.incorrect, 3)
  assert.deepEqual(
    swapped.failures.map(failure => [failure.id, failure.gold, failure.predicted, failure.errors]).filter(([id]) => LEGACY_IDS.includes(id)),
    [
      ['support-dry-80ms', 'supported', 'contradicted', ['wrong_label']],
      ['contradict-wet-uses-80ms', 'contradicted', 'insufficient', ['wrong_label']],
      ['insufficient-voltage', 'insufficient', 'supported', ['wrong_label']],
    ],
  )
  assert.equal(swapped.confusion_matrix.supported.contradicted, 1)
  assert.equal(swapped.confusion_matrix.contradicted.insufficient, 1)
  assert.equal(swapped.confusion_matrix.insufficient.supported, 1)
})

test('T17-A: the right response time under the other study condition is rejected', () => {
  const report = scoreClaims(gold, {
    id: 'wrong-condition',
    answers: answers(
      new Map([
        ['contradict-wet-uses-80ms', 'supported'],
      ]),
      new Map([
        ['support-dry-80ms', { humidity: '湿润', temp_c: 35 }],
        ['contradict-wet-uses-80ms', { humidity: '湿润', temp_c: 35 }],
      ]),
    ),
  })
  assert.deepEqual(report.failures.filter(failure => LEGACY_IDS.includes(failure.id)).map(failure => [failure.id, failure.errors]), [
    ['support-dry-80ms', ['wrong_condition']],
    ['contradict-wet-uses-80ms', ['wrong_label', 'wrong_condition']],
  ])
})

test('T17-A: a changed source paragraph or an incomplete submission cannot be scored', () => {
  const edited = structuredClone(gold)
  edited.items[0].source_text = '传感器 Q 的响应时间是 80 ms。'
  assert.throws(() => loadGold(edited), /原文/)
  assert.throws(() => scoreClaims(gold, { id: 'partial', answers: answers().slice(0, 3) }), /恰好覆盖/)
  assert.throws(() => scoreClaims(gold, { id: 'unknown-label', answers: answers(new Map([['support-dry-80ms', 'maybe']])) }), /标签/)
})
