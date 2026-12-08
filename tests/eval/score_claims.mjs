import { createHash } from 'node:crypto'
import { readFileSync, writeFileSync } from 'node:fs'

export const LABELS = ['supported', 'contradicted', 'insufficient']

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

function sameConditions(left, right) {
  return JSON.stringify(canonical(left ?? {})) === JSON.stringify(canonical(right ?? {}))
}

function requireLabel(value, where) {
  if (!LABELS.includes(value)) throw new Error(`${where} 的标签必须是 ${LABELS.join('、')}`)
  return value
}

export function loadGold(raw) {
  const gold = typeof raw === 'string' ? JSON.parse(raw) : raw
  if (gold.frozen !== true || gold.set_id !== 'claims-zh-v1' || !Array.isArray(gold.items) || gold.items.length !== 3) {
    throw new Error('金标必须是冻结的 claims-zh-v1，且恰好三条')
  }
  const seen = new Set()
  const present = new Set()
  for (const item of gold.items) {
    if (!item.id || seen.has(item.id)) throw new Error('金标条目缺少唯一 id')
    seen.add(item.id)
    if (sha256(item.source_text) !== item.source_sha256) throw new Error(`原文哈希与冻结值不一致：${item.id}`)
    requireLabel(item.label, item.id)
    requireLabel(item.adjudication?.label, `${item.id} 裁决`)
    if (item.label !== item.adjudication.label) throw new Error(`${item.id} 的标签与裁决不一致`)
    if (!Array.isArray(item.annotators) || item.annotators.length < 2) throw new Error(`${item.id} 至少需要两位标注员`)
    for (const annotator of item.annotators) requireLabel(annotator.label, annotator.id)
    present.add(item.label)
  }
  for (const label of LABELS) {
    if (!present.has(label)) throw new Error(`金标缺少「${label}」`)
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

function confusionMatrix(rows) {
  const matrix = {}
  for (const gold of LABELS) {
    matrix[gold] = {}
    for (const predicted of LABELS) matrix[gold][predicted] = 0
  }
  for (const row of rows) matrix[row.gold][row.predicted] += 1
  return matrix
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
  return Math.round(value * 1000) / 1000
}

export function scoreClaims(goldInput, submission) {
  const gold = loadGold(goldInput)
  if (!submission?.id || !Array.isArray(submission.answers)) throw new Error('提交必须包含 id 和 answers')
  const byId = new Map(submission.answers.map(answer => [answer.id, answer]))
  if (byId.size !== submission.answers.length || byId.size !== gold.items.length) throw new Error('提交必须恰好覆盖每一条金标，且不能重复')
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
      annotators: item.annotators.map(annotator => ({ id: annotator.id, label: annotator.label })),
      disagreement: new Set(annotatorLabels).size > 1,
    }
  })
  const disagreements = rows.filter(row => row.disagreement).map(row => ({
    id: row.id,
    adjudicated: row.gold,
    annotators: row.annotators,
  }))
  const report = {
    set_id: gold.set_id,
    submission_id: submission.id,
    items: rows,
    confusion_matrix: confusionMatrix(rows),
    failures: rows.filter(row => !row.correct).map(row => ({ id: row.id, gold: row.gold, predicted: row.predicted, errors: row.errors })),
    annotator_agreement: {
      unanimous: rows.length - disagreements.length,
      total: rows.length,
      rate: Math.round(((rows.length - disagreements.length) / rows.length) * 1000) / 1000,
      kappa: kappa(gold.items),
      disagreements,
    },
    counts: { correct: rows.filter(row => row.correct).length, incorrect: rows.filter(row => !row.correct).length },
  }
  report.digest = sha256(JSON.stringify(canonical(report)))
  return report
}

function main() {
  const goldPath = argument('--gold')
  const submissionPath = argument('--submission')
  const outPath = argument('--out')
  const report = scoreClaims(readFileSync(goldPath, 'utf8'), JSON.parse(readFileSync(submissionPath, 'utf8')))
  const json = `${JSON.stringify(report, null, 2)}\n`
  if (outPath) writeFileSync(outPath, json)
  else process.stdout.write(json)
  process.exitCode = report.failures.length === 0 ? 0 : 1
}

function argument(name) {
  const index = process.argv.indexOf(name)
  return index === -1 ? undefined : process.argv[index + 1]
}

if (process.argv.includes('--gold')) main()
