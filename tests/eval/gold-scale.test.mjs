// T17-B gate: the claim gold set must be big, diverse, verifiable and honest.
//
// These tests fail on the T17-A three item set: it is a reproducible scorer, but
// far too thin to gate whether an answer's claims are supported. Every assertion
// here is about the frozen data, its provenance chain, and the reports the
// scorer must produce (per item failures, confusion matrix, agreement).
import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { LABELS, loadGold, scoreClaims } from './score_claims.mjs'
import { RULES_VERSION, buildSubmission, judgeAll } from './rule_checklist.mjs'
import { hashSourceText, joinSourceTexts, maxClaimSimilarity } from './gold_tools.mjs'

const rawGold = JSON.parse(readFileSync(new URL('./claims-zh-v1.json', import.meta.url), 'utf8'))
const schema = JSON.parse(readFileSync(new URL('./claims_schema.json', import.meta.url), 'utf8'))
const LEGACY_IDS = ['support-dry-80ms', 'contradict-wet-uses-80ms', 'insufficient-voltage']

function labelCounts() {
  return Object.fromEntries(LABELS.map(label => [label, rawGold.items.filter(item => item.label === label).length]))
}

function firstFailure(report, id) {
  return report.failures.find(failure => failure.id === id)
}

test('T17-B: the frozen gold reaches the schema scale floor with every label class populated', () => {
  const counts = labelCounts()
  assert.ok(rawGold.frozen === true)
  assert.ok(rawGold.items.length >= schema.min_items, `金标只有 ${rawGold.items.length} 条，低于 ${schema.min_items}`)
  assert.ok(rawGold.items.length >= 30, 'T17-B 要求 30 条以上')
  for (const label of LABELS) {
    assert.ok(counts[label] >= schema.min_per_label[label], `${label} 只有 ${counts[label]} 条，低于 ${schema.min_per_label[label]}`)
  }
  const ids = rawGold.items.map(item => item.id)
  assert.equal(new Set(ids).size, ids.length)
  for (const id of LEGACY_IDS) assert.ok(ids.includes(id), `T17-A 的 ${id} 被丢掉了`)
})

test('T17-B: every item carries a self-contained synthetic paragraph with a verifiable provenance chain', () => {
  const byId = new Map(rawGold.sources.map(source => [source.id, source]))
  const used = new Set()
  for (const item of rawGold.items) {
    assert.ok(Array.isArray(item.source_ids) && item.source_ids.length > 0, `${item.id} 缺少 source_ids`)
    for (const sourceId of item.source_ids) {
      const source = byId.get(sourceId)
      assert.ok(source, `${item.id} 引用了不存在的来源 ${sourceId}`)
      used.add(sourceId)
      assert.equal(source.kind, 'synthetic', `${sourceId} 必须是合成语料`)
      assert.match(source.note, /合成/, `${sourceId} 的出处没有写明合成`)
      assert.match(source.note, /不是真实|非真实|不得引用|不可引用/, `${sourceId} 的出处没有写明不可引用`)
      assert.ok(source.text.length >= 50, `${sourceId} 的原文太短，无法独立读懂`)
      assert.ok(!/见\s*S\d|同上|如前所述|见上文|参见/.test(source.text), `${sourceId} 依赖其他段落才能读懂`)
    }
    assert.equal(item.source_text, joinSourceTexts(rawGold.sources, item.source_ids), `${item.id} 的原文片段与来源拼接不一致`)
    assert.equal(item.source_sha256, hashSourceText(item.source_text), `${item.id} 的原文哈希与原文不一致`)
  }
  assert.deepEqual((rawGold.sources ?? []).filter(source => !used.has(source.id)).map(source => source.id), [], '存在没有被任何条目使用的来源')
})

test('T17-B: the corpus is semantically diverse, not one template with swapped numbers', () => {
  const types = new Set(rawGold.items.map(item => item.reasoning_type))
  const disciplines = new Set(rawGold.items.map(item => item.discipline))
  assert.ok(types.size >= schema.min_reasoning_types, `推理类型只有 ${types.size} 类`)
  assert.ok(disciplines.size >= schema.min_disciplines, `学科只有 ${disciplines.size} 类`)
  const claims = new Set(rawGold.items.map(item => item.claim.replace(/\s/g, '')))
  assert.equal(claims.size, rawGold.items.length, '存在完全重复的论断')
  const perType = {}
  for (const item of rawGold.items) perType[item.reasoning_type] = (perType[item.reasoning_type] ?? 0) + 1
  for (const [type, count] of Object.entries(perType)) {
    assert.ok(count <= schema.max_items_per_reasoning_type, `${type} 有 ${count} 条，超过模板化上限`)
  }
  const worst = maxClaimSimilarity(rawGold.items)
  assert.ok(worst.similarity <= schema.max_claim_similarity, `${worst.pair?.join(' / ')} 相似度 ${worst.similarity}，像同一句模板`)
})

test('T17-B: gold items that violate the schema are rejected instead of scored', () => {
  const dropRequired = structuredClone(rawGold)
  delete dropRequired.items[0].annotation_basis
  assert.throws(() => loadGold(dropRequired), /annotation_basis/)

  const extraField = structuredClone(rawGold)
  extraField.items[0].vibes = 'ok'
  assert.throws(() => loadGold(extraField), /vibes/)

  const badType = structuredClone(rawGold)
  badType.items[0].reasoning_type = 'vibes'
  assert.throws(() => loadGold(badType), /reasoning_type/)

  const badLabel = structuredClone(rawGold)
  badLabel.items[0].label = 'maybe'
  assert.throws(() => loadGold(badLabel), /标签/)

  const singlePass = structuredClone(rawGold)
  singlePass.items[0].annotators.pop()
  assert.throws(() => loadGold(singlePass), /标注/)

  const splitAdjudication = structuredClone(rawGold)
  splitAdjudication.items[0].adjudication.label = LABELS.find(label => label !== splitAdjudication.items[0].label)
  assert.throws(() => loadGold(splitAdjudication), /裁决|一致/)

  const duplicateId = structuredClone(rawGold)
  duplicateId.items[1].id = duplicateId.items[0].id
  assert.throws(() => loadGold(duplicateId), /id/)

  const editedSource = structuredClone(rawGold)
  editedSource.items[0].source_text = '传感器 Q 的响应时间是 80 ms。'
  assert.throws(() => loadGold(editedSource), /原文/)
})

test('T17-B: the scale floor is data driven, so a thin or unbalanced set cannot pass', () => {
  assert.throws(() => loadGold(rawGold, { ...schema, min_items: rawGold.items.length + 1 }), new RegExp(String(rawGold.items.length + 1)))
  assert.throws(() => loadGold(rawGold, { ...schema, min_per_label: { ...schema.min_per_label, supported: 999 } }), /supported/)
  const thin = structuredClone(rawGold)
  thin.items = thin.items.slice(0, 3)
  assert.throws(() => loadGold(thin), /至少/)
})

test('T17-B: replaying the gold labels scores 1.0 and the report keeps matrix, per class metrics and the interval', () => {
  const report = scoreClaims(rawGold, buildSubmission(rawGold, 'author-replay'))
  const counts = labelCounts()
  assert.equal(report.counts.incorrect, 0)
  assert.equal(report.counts.total, rawGold.items.length)
  assert.equal(report.accuracy.value, 1)
  assert.equal(report.items.length, rawGold.items.length)
  for (const label of LABELS) {
    assert.equal(report.confusion_matrix[label][label], counts[label])
    assert.equal(report.per_class[label].recall, 1)
    assert.equal(report.per_class[label].support, counts[label])
  }
  assert.ok(report.items.every(row => row.reasoning_type && row.discipline))
  assert.ok(Object.keys(report.by_reasoning_type).length >= schema.min_reasoning_types)
  assert.ok(Object.keys(report.by_discipline).length >= schema.min_disciplines)
  const [low, high] = report.accuracy.wilson_95
  assert.ok(low > 0.9 && low < 1 && high === 1, `区间异常：${report.accuracy.wilson_95}`)
})

test('T17-B: rotating every label one class over is caught item by item, off the diagonal only', () => {
  const next = { supported: 'contradicted', contradicted: 'insufficient', insufficient: 'supported' }
  const counts = labelCounts()
  const report = scoreClaims(rawGold, {
    id: 'rotation',
    answers: rawGold.items.map(item => ({ id: item.id, label: next[item.label] })),
  })
  assert.equal(report.counts.incorrect, rawGold.items.length)
  assert.equal(report.failures.length, rawGold.items.length)
  for (const failure of report.failures) assert.ok(failure.errors.includes('wrong_label'), failure.id)
  for (const label of LABELS) {
    assert.equal(report.confusion_matrix[label][label], 0)
    assert.equal(report.confusion_matrix[label][next[label]], counts[label])
  }
  assert.deepEqual(Object.keys(report.failure_by_reasoning_type).sort(), Object.keys(report.by_reasoning_type).sort())
})

test('T17-B: an intentional misquote is caught on every numeric trap with wrong_condition', () => {
  const traps = rawGold.items.filter(item => item.number_condition)
  assert.ok(traps.length >= 6, `数值陷阱只有 ${traps.length} 条`)
  const report = scoreClaims(rawGold, buildSubmission(rawGold, 'misquote'))
  for (const trap of traps) {
    const failure = firstFailure(report, trap.id)
    assert.ok(failure, `${trap.id} 没有被判错`)
    assert.ok(failure.errors.includes('wrong_condition'), `${trap.id} 只报了 ${failure.errors}`)
  }
  for (const item of rawGold.items) {
    if (item.label !== 'supported') assert.ok(firstFailure(report, item.id), `${item.id} 的相反或信息不足被判成对`)
  }
})

test('T17-B: the recorded second pass is reproducible and never reads the gold labels', () => {
  const verdicts = judgeAll(rawGold)
  assert.equal(verdicts.version, RULES_VERSION)
  assert.equal(rawGold.annotation.second_pass.version, RULES_VERSION)
  for (const item of rawGold.items) {
    const second = item.annotators[1]
    assert.equal(second.id, rawGold.annotation.second_pass.id, `${item.id} 的第二遍标注不是清单裁判`)
    assert.equal(second.kind, 'deterministic_rules')
    assert.equal(second.label, verdicts.items.find(verdict => verdict.id === item.id).label, `${item.id} 的第二遍标注与清单规则不一致`)
  }
  const flipped = structuredClone(rawGold)
  for (const item of flipped.items) {
    item.label = item.label === 'supported' ? 'contradicted' : 'supported'
    item.adjudication.label = item.label
    item.annotators = [{ id: 'ann-x', kind: 'ai_agent', method: 'semantic_reading', label: item.label }]
    delete item.number_condition
  }
  assert.deepEqual(judgeAll(flipped), verdicts, '清单裁判读了标签或数值条件')
})

test('T17-B: the annotator record is disclosed as one agent plus a machine pass, not a human blind double annotation', () => {
  const annotation = rawGold.annotation
  assert.equal(annotation.independent_human_annotators, 0)
  assert.equal(annotation.blind, false)
  assert.equal(annotation.inter_annotator_kappa, 'not_measured')
  assert.ok(annotation.limitations.length >= 2)
  assert.match(annotation.limitations.join(' '), /人工/)

  const report = scoreClaims(rawGold, buildSubmission(rawGold, 'author-replay'))
  const agreement = report.annotator_agreement
  assert.equal(agreement.kind, annotation.agreement_kind)
  assert.equal(agreement.independent_human_annotators, 0)
  assert.equal(agreement.blind, false)
  assert.equal(agreement.inter_annotator_kappa, null)
  assert.match(agreement.kappa_note, /机器|非人工|不是.*人工/)
  assert.ok(agreement.kappa >= -1 && agreement.kappa <= 1)
  assert.equal(agreement.unanimous + agreement.disagreements.length, rawGold.items.length)
  assert.ok(agreement.disagreements.length > 0, '第二遍与语义遍没有任何分歧，说明第二遍没有独立工作')
  assert.ok(agreement.disagreements.every(row => row.adjudication_note && row.annotators.length === 2))
  assert.ok(report.limitations.length >= 2)
})

test('T17-B: the deterministic checklist baseline is above chance and every failure it makes is reported', () => {
  const report = scoreClaims(rawGold, buildSubmission(rawGold, 'checklist'))
  assert.ok(report.accuracy.value > 1 / 3, `清单基线只有 ${report.accuracy.value}`)
  assert.equal(report.counts.correct + report.counts.incorrect, rawGold.items.length)
  assert.equal(report.failures.length, report.counts.incorrect)
  for (const failure of report.failures) {
    assert.ok(failure.errors.length > 0)
    assert.ok(failure.reasoning_type && failure.discipline, `${failure.id} 的错判没有带上类别`)
  }
  const [low, high] = report.accuracy.wilson_95
  assert.ok(low < report.accuracy.value && high > report.accuracy.value)
})

test('T17-B: the frozen manual is identical in the gold and the schema, and the machine pass only cites its rule ids', () => {
  assert.equal(rawGold.instructions, schema.judge_instructions, '金标与 schema 的裁判说明不一致')
  const documented = new Set(rawGold.instructions.match(/R\d+/g) ?? [])
  for (const verdict of judgeAll(rawGold).items) {
    for (const rule of verdict.rule.split('/').map(part => part.trim())) {
      assert.ok(documented.has(rule), `${verdict.id} 用到了没有写进冻结说明的规则 ${rule}`)
    }
  }
})

test('T17-B: the frozen submission fixtures still match a fresh run of the checklist tools', () => {
  const fixtures = [['rule-checklist-v1', 'checklist'], ['misquote-conditions-v1', 'misquote']]
  for (const [name, mode] of fixtures) {
    const frozen = JSON.parse(readFileSync(new URL(`./submissions/${name}.json`, import.meta.url), 'utf8'))
    assert.deepEqual(frozen, buildSubmission(rawGold, mode), `${name}.json 与清单规则不一致`)
  }
})
