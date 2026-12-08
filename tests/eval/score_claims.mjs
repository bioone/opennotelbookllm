// Claim-scoring gate (T17-B).
//
// Scores one submission against the frozen Chinese claim gold set and reports,
// per item, the mistakes; a label confusion matrix; per class precision/recall;
// a Wilson interval for accuracy; accuracy by reasoning type and discipline; and
// the agreement between the two recorded annotation passes with an explicit
// statement of what that number does and does not measure.
//
// Validation is data driven: every scale floor, allowed field and label comes
// from `claims_schema.json`, and inputs that break the schema are rejected
// instead of scored.
import { createHash } from 'node:crypto'
import { readFileSync, writeFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { joinSourceTexts, maxClaimSimilarity } from './gold_tools.mjs'

export const LABELS = ['supported', 'contradicted', 'insufficient']

const DEFAULT_SCHEMA = JSON.parse(readFileSync(new URL('./claims_schema.json', import.meta.url), 'utf8'))

function sha256(text) {
  return createHash('sha256').update(text, 'utf8').digest('hex')
}

function canonical(value) {
  if (Array.isArray(value)) return value.map(canonical)
  if (value && typeof value === 'object') {
    return Object.fromEntries(Object.keys(value).sort().map(key => [key, canonical(value[key])]))
  }
  return value
}

function round(value, digits = 3) {
  if (!Number.isFinite(value)) return 0
  return Math.round(value * 10 ** digits) / 10 ** digits
}

function requireFields(holder, fields, where) {
  for (const field of fields) {
    const value = holder?.[field]
    if (value === undefined || value === null || (typeof value === 'string' && value.trim() === '')) {
      throw new Error(`${where} 缺少必填字段 ${field}`)
    }
  }
}

function rejectUnknownFields(holder, allowed, where) {
  for (const key of Object.keys(holder ?? {})) {
    if (!allowed.includes(key)) throw new Error(`${where} 出现 schema 未定义的字段 ${key}`)
  }
}

function requireLabel(value, where) {
  if (!LABELS.includes(value)) throw new Error(`${where} 的标签必须是 ${LABELS.join('、')}`)
  return value
}

function sameConditions(left, right) {
  return JSON.stringify(canonical(left ?? {})) === JSON.stringify(canonical(right ?? {}))
}

export function loadGold(raw, schema = DEFAULT_SCHEMA) {
  const gold = typeof raw === 'string' ? JSON.parse(raw) : raw
  if (gold.frozen !== true || gold.set_id !== schema.set_id) throw new Error(`金标必须是冻结的 ${schema.set_id}`)
  if (!Array.isArray(gold.items)) throw new Error('金标必须包含 items 数组')
  if (gold.items.length < schema.min_items) throw new Error(`金标至少需要 ${schema.min_items} 条，当前 ${gold.items.length} 条`)

  const sources = Array.isArray(gold.sources) ? gold.sources : []
  for (const source of sources) {
    const where = `来源 ${source?.id ?? '(缺少 id)'}`
    requireFields(source, schema.source.required, where)
    rejectUnknownFields(source, schema.source.required, where)
    if (!schema.source.kind_enum.includes(source.kind)) throw new Error(`${where} 必须是合成语料（kind=${schema.source.kind_enum.join('、')}）`)
    if (!/合成/.test(source.note) || !/不是真实|非真实|不得引用|不可引用/.test(source.note)) {
      throw new Error(`${where} 的出处必须写明是合成语料且不得作为引用来源`)
    }
  }

  const annotation = gold.annotation
  requireFields(annotation, schema.annotation.required, 'annotation')
  for (const pass of ['primary_pass', 'second_pass']) {
    requireFields(annotation[pass], schema.annotation.pass_required, `annotation.${pass}`)
  }
  if (typeof annotation.independent_human_annotators !== 'number') throw new Error('annotation.independent_human_annotators 必须是数字')
  if (typeof annotation.blind !== 'boolean') throw new Error('annotation.blind 必须是布尔值')
  if (!Array.isArray(annotation.limitations) || annotation.limitations.length === 0) throw new Error('annotation.limitations 必须写明本套金标没有证明什么')

  const seen = new Set()
  const claims = new Set()
  const present = new Set()
  const labelCounts = {}
  const typeCounts = {}
  const disciplines = new Set()
  const allowed = [...schema.gold_item.required, ...(schema.gold_item.optional ?? [])]
  const annotatorAllowed = [...schema.gold_item.annotator.required, ...(schema.gold_item.annotator.optional ?? [])]

  for (const item of gold.items) {
    const where = item?.id ? `金标条目 ${item.id}` : '金标条目（缺少 id）'
    requireFields(item, schema.gold_item.required, where)
    if (schema.gold_item.strict_extra_fields) rejectUnknownFields(item, allowed, where)
    if (seen.has(item.id)) throw new Error(`金标条目缺少唯一 id：${item.id}`)
    seen.add(item.id)
    if (!Array.isArray(item.source_ids) || item.source_ids.length === 0) throw new Error(`${where} 的 source_ids 必须是非空数组`)
    if (item.source_id !== item.source_ids.join('+')) throw new Error(`${where} 的 source_id 与 source_ids 不一致`)
    if (item.source_text !== joinSourceTexts(sources, item.source_ids)) throw new Error(`${where} 的原文片段与来源拼接不一致`)
    if (sha256(item.source_text) !== item.source_sha256) throw new Error(`原文哈希与冻结值不一致：${item.id}`)
    requireLabel(item.label, where)
    requireLabel(item.adjudication?.label, `${where} 裁决`)
    if (item.label !== item.adjudication.label) throw new Error(`${where} 的标签与裁决不一致`)
    requireFields(item.adjudication, schema.gold_item.adjudication.required, `${where} 裁决`)
    requireFields(item.annotation_basis, schema.gold_item.annotation_basis.required, `${where} 标注依据`)
    if (!schema.reasoning_types[item.reasoning_type]) throw new Error(`${where} 的 reasoning_type 不在 schema：${item.reasoning_type}`)
    if (!schema.difficulties.includes(item.difficulty)) throw new Error(`${where} 的 difficulty 必须是 ${schema.difficulties.join('、')}`)
    if (!Array.isArray(item.annotators) || item.annotators.length < 2) throw new Error(`${where} 至少需要两遍标注记录`)
    const annotatorLabels = []
    for (const annotator of item.annotators) {
      requireFields(annotator, schema.gold_item.annotator.required, `${where} 的标注记录`)
      rejectUnknownFields(annotator, annotatorAllowed, `${where} 的标注记录`)
      if (!schema.annotator_kinds.includes(annotator.kind)) throw new Error(`${where} 的标注 kind 必须是 ${schema.annotator_kinds.join('、')}`)
      annotatorLabels.push(requireLabel(annotator.label, `${where} 的 ${annotator.id}`))
    }
    if (!annotatorLabels.includes(item.label)) throw new Error(`${where} 的裁决标签必须来自某一条标注记录`)
    if (item.number_condition) requireFields(item.number_condition, schema.number_condition.required, `${where} 的数值条件`)
    const claimKey = item.claim.replace(/\s/g, '')
    if (claims.has(claimKey)) throw new Error(`金标出现重复论断：${item.id}`)
    claims.add(claimKey)
    labelCounts[item.label] = (labelCounts[item.label] ?? 0) + 1
    typeCounts[item.reasoning_type] = (typeCounts[item.reasoning_type] ?? 0) + 1
    disciplines.add(item.discipline)
    present.add(item.label)
  }

  for (const label of LABELS) {
    if (!present.has(label)) throw new Error(`金标缺少「${label}」`)
    const floor = schema.min_per_label?.[label] ?? 0
    if ((labelCounts[label] ?? 0) < floor) throw new Error(`金标里「${label}」只有 ${labelCounts[label] ?? 0} 条，低于 ${floor} 条`)
  }
  const distinctTypes = Object.keys(typeCounts).length
  if (distinctTypes < schema.min_reasoning_types) throw new Error(`推理类型只有 ${distinctTypes} 类，低于 ${schema.min_reasoning_types} 类`)
  for (const [type, count] of Object.entries(typeCounts)) {
    if (count > schema.max_items_per_reasoning_type) throw new Error(`${type} 有 ${count} 条，超过模板化上限 ${schema.max_items_per_reasoning_type} 条`)
  }
  if (disciplines.size < schema.min_disciplines) throw new Error(`学科只有 ${disciplines.size} 类，低于 ${schema.min_disciplines} 类`)
  const worst = maxClaimSimilarity(gold.items)
  if (worst.similarity > schema.max_claim_similarity) {
    throw new Error(`论断过于相似，像同一句模板：${worst.pair?.join(' / ')} 相似度 ${worst.similarity}`)
  }
  return gold
}

function conditionError(item, answer) {
  const rule = item.number_condition
  const slots = answer?.slots
  if (!rule || !slots) return null
  const valueMatches = slots.value === rule.value && slots.unit === rule.unit
  const asserted = slots.conditions ?? {}
  const decoy = sameConditions(asserted, rule.decoy_conditions)
  const required = sameConditions(asserted, rule.required_conditions)
  if (valueMatches && decoy && !required && answer.label === 'supported') return 'wrong_condition'
  return null
}

export function wilson95(successes, total, z = 1.96) {
  if (total === 0) return [0, 1]
  const p = successes / total
  const denominator = 1 + (z ** 2) / total
  const centre = (p + (z ** 2) / (2 * total)) / denominator
  const spread = (z * Math.sqrt((p * (1 - p)) / total + (z ** 2) / (4 * total ** 2))) / denominator
  return [round(Math.max(0, centre - spread)), round(Math.min(1, centre + spread))]
}

function confusionMatrix(rows) {
  const matrix = {}
  for (const gold of LABELS) {
    matrix[gold] = {}
    for (const predicted of LABELS) matrix[gold][predicted] = 0
  }
  for (const row of rows) matrix[row.gold][row.predicted] += 1
  return matrix
}

function perClass(rows) {
  const table = {}
  for (const label of LABELS) {
    const support = rows.filter(row => row.gold === label).length
    const predictedTotal = rows.filter(row => row.predicted === label).length
    const correct = rows.filter(row => row.gold === label && row.predicted === label).length
    const precision = predictedTotal === 0 ? 0 : correct / predictedTotal
    const recall = support === 0 ? 0 : correct / support
    const f1 = precision + recall === 0 ? 0 : (2 * precision * recall) / (precision + recall)
    table[label] = {
      support,
      predicted: predictedTotal,
      correct,
      precision: round(precision),
      recall: round(recall),
      f1: round(f1),
    }
  }
  return table
}

function kappa(items) {
  const left = items.map(item => item.annotators[0].label)
  const right = items.map(item => item.annotators[1].label)
  const observed = left.filter((label, index) => label === right[index]).length / left.length
  let chance = 0
  for (const label of LABELS) {
    chance += (left.filter(item => item === label).length / left.length) * (right.filter(item => item === label).length / right.length)
  }
  const value = chance === 1 ? 1 : (observed - chance) / (1 - chance)
  return round(value)
}

function groupBy(rows, key) {
  const groups = {}
  for (const row of rows) {
    const name = row[key]
    groups[name] = groups[name] ?? { total: 0, correct: 0 }
    groups[name].total += 1
    if (row.correct) groups[name].correct += 1
  }
  return Object.fromEntries(Object.entries(groups).map(([name, group]) => [name, {
    total: group.total,
    correct: group.correct,
    accuracy: round(group.correct / group.total),
  }]))
}

export function scoreClaims(goldInput, submission, schema = DEFAULT_SCHEMA) {
  const gold = loadGold(goldInput, schema)
  if (!submission?.id || !Array.isArray(submission.answers)) throw new Error('提交必须包含 id 和 answers')
  const byId = new Map(submission.answers.map(answer => [answer.id, answer]))
  if (byId.size !== submission.answers.length || byId.size !== gold.items.length) {
    throw new Error('提交必须恰好覆盖每一条金标，且不能重复')
  }

  const rows = gold.items.map(item => {
    const answer = byId.get(item.id)
    if (!answer) throw new Error(`提交缺少 ${item.id}`)
    const predicted = requireLabel(answer.label, answer.id ?? item.id)
    const errors = []
    if (predicted !== item.label) errors.push('wrong_label')
    const condition = conditionError(item, answer)
    if (condition) errors.push(condition)
    const annotatorLabels = item.annotators.map(annotator => annotator.label)
    return {
      id: item.id,
      gold: item.label,
      predicted,
      correct: errors.length === 0,
      errors,
      reasoning_type: item.reasoning_type,
      discipline: item.discipline,
      difficulty: item.difficulty,
      annotators: item.annotators.map(annotator => ({ id: annotator.id, kind: annotator.kind, label: annotator.label })),
      disagreement: new Set(annotatorLabels).size > 1,
    }
  })

  const disagreements = rows.filter(row => row.disagreement).map(row => {
    const item = gold.items.find(candidate => candidate.id === row.id)
    return {
      id: row.id,
      adjudicated: row.gold,
      adjudication_note: item.adjudication.note,
      annotators: row.annotators.map(annotator => ({ id: annotator.id, kind: annotator.kind, label: annotator.label })),
    }
  })
  const correct = rows.filter(row => row.correct).length
  const failures = rows.filter(row => !row.correct).map(row => ({
    id: row.id,
    gold: row.gold,
    predicted: row.predicted,
    errors: row.errors,
    reasoning_type: row.reasoning_type,
    discipline: row.discipline,
  }))

  const report = {
    set_id: gold.set_id,
    gold_version: gold.version,
    gold_items: gold.items.length,
    submission_id: submission.id,
    items: rows,
    confusion_matrix: confusionMatrix(rows),
    per_class: perClass(rows),
    accuracy: {
      correct,
      total: rows.length,
      value: round(correct / rows.length),
      wilson_95: wilson95(correct, rows.length),
    },
    counts: { correct, incorrect: rows.length - correct, total: rows.length },
    failures,
    failure_by_reasoning_type: failures.reduce((counts, failure) => {
      counts[failure.reasoning_type] = (counts[failure.reasoning_type] ?? 0) + 1
      return counts
    }, {}),
    by_reasoning_type: groupBy(rows, 'reasoning_type'),
    by_discipline: groupBy(rows, 'discipline'),
    by_difficulty: groupBy(rows, 'difficulty'),
    annotator_agreement: {
      kind: gold.annotation.agreement_kind,
      independent_human_annotators: gold.annotation.independent_human_annotators,
      blind: gold.annotation.blind,
      inter_annotator_kappa: gold.annotation.inter_annotator_kappa === 'not_measured' ? null : gold.annotation.inter_annotator_kappa,
      unanimous: rows.length - disagreements.length,
      total: rows.length,
      rate: round((rows.length - disagreements.length) / rows.length),
      kappa: kappa(gold.items),
      kappa_note: '这个 kappa 是第一遍 AI 语义判读与第二遍机器清单判读之间的一致率，不是人工盲评一致性；两遍都由本仓库生成，独立人工标注员为 0，因此它不能证明标签本身正确。',
      disagreements,
    },
    limitations: gold.annotation.limitations,
  }
  report.digest = sha256(JSON.stringify(canonical(report)))
  return report
}

function summary(report) {
  const errorCounts = report.failures.flatMap(failure => failure.errors)
  const tally = {}
  for (const error of errorCounts) tally[error] = (tally[error] ?? 0) + 1
  const breakdown = Object.entries(tally).map(([name, count]) => `${name} ${count}`).join('、') || '无'
  return `${report.set_id} 评测（${report.submission_id}）：${report.counts.correct}/${report.counts.total} 正确，accuracy ${report.accuracy.value}（95% 区间 ${report.accuracy.wilson_95.join('–')}）；语义遍与机器清单遍 kappa ${report.annotator_agreement.kappa}（人工一致性未测）；失败 ${report.failures.length} 条（${breakdown}）`
}

function main() {
  const goldPath = argument('--gold')
  const submissionPath = argument('--submission')
  const outPath = argument('--out')
  const report = scoreClaims(readFileSync(goldPath, 'utf8'), JSON.parse(readFileSync(submissionPath, 'utf8')))
  const json = `${JSON.stringify(report, null, 2)}\n`
  if (outPath) {
    writeFileSync(outPath, json)
    process.stdout.write(`${summary(report)}\n报告：${outPath}\n`)
  } else {
    process.stdout.write(json)
  }
  if (report.failures.length > 0 && !process.argv.includes('--allow-failures')) process.exitCode = 1
}

function argument(name) {
  const index = process.argv.indexOf(name)
  return index === -1 ? undefined : process.argv[index + 1]
}

if (process.argv[1] !== undefined && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) main()
