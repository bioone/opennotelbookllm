// Deterministic second annotation pass and baseline judge for the claim gold set.
//
// It implements the numbered decision rules frozen in `claims-zh-v1.json`
// (`instructions`) and `claims_schema.json` (`judge_instructions`) literally:
// quantities with units, condition words, negation, scope, causal, significance,
// metric, aggregation, temporal and determinacy markers. It never reads a label,
// an adjudication or a number_condition, so it can be replayed by anyone and is
// used both as the recorded second pass and as a weak baseline solver.
//
// It is a keyword and quantity matcher, not a reader: on claims that need real
// comprehension (paraphrase, aggregation across parts, direction of a comparison
// expressed in words) it is expected to disagree with the semantic pass. Those
// disagreements are reported instead of tuned away.
import { readFileSync, writeFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

export const RULES_VERSION = 'checklist-v1'

const NUMBER_PATTERN = /(\d+(?:\.\d+)?)\s*(mg\/kg|km\/h|人年|万次|ms|s|%|％|百分点|MPa|kPa|°C|个月|次|个词|分|核|MB|GB|米)/g

function squeeze(text) {
  return String(text).replace(/\s+/g, '')
}

const UNIT_FACTORS = {
  s: { unit: 'ms', factor: 1000 },
  '％': { unit: '%', factor: 1 },
  百分点: { unit: '%', factor: 1 },
  万次: { unit: '次', factor: 10000 },
}

export function canonicalNumbers(text) {
  const found = []
  for (const match of text.matchAll(NUMBER_PATTERN)) {
    const raw = match[1]
    const unit = match[2]
    const conversion = UNIT_FACTORS[unit]
    found.push(conversion
      ? { value: Number(raw) * conversion.factor, unit: conversion.unit, raw: match[0] }
      : { value: Number(raw), unit, raw: match[0] })
  }
  return found
}

function humiditySignature(text) {
  const found = []
  if (/干燥/.test(text)) found.push('干燥')
  if (/湿润/.test(text)) found.push('湿润')
  return found
}

function temperatureSignature(text) {
  return canonicalNumbers(text).filter(number => number.unit === '°C').map(number => `${number.value}°C`)
}

function scenarioSignature(text) {
  return ['RCP4.5', 'RCP8.5', 'SSP5-8.5'].filter(scenario => text.includes(scenario))
}

function populationSignature(text) {
  return ['小鼠', '人体', '高风险人群', '一般人群', '女性', '65 岁以上', '中学生', '高中生'].filter(word => text.includes(word))
}

function weekSignature(text) {
  return [...String(text).matchAll(/(\d+)\s*周/g)].map(match => `${match[1]}周`)
}

export function conditionSignature(text) {
  return [...humiditySignature(text), ...temperatureSignature(text), ...scenarioSignature(text), ...populationSignature(text), ...weekSignature(text)]
}

function sentences(text) {
  return text.split(/[。；\n]/).map(sentence => sentence.trim()).filter(Boolean)
}

const NEGATION = /未|没|无|不/
const UNIVERSAL = /所有|任何|一律|全部|无论|凡是|必然|一定/
const SCOPE_LIMIT = /未纳入|未测试|未在人体|仅限|只覆盖|仅限于|该市|该流域|本研究|本实验|本批|高风险人群|情景|样本为/
const CAUSAL = /导致|引起|造成|归因|因为|使得|致使/
const CORRELATION_ONLY = /相关不等于因果|不能推断因果|无法判断方向|无法把|不能排除|关联|相关/
const SIGNIFICANCE_CLAIM = /显著(升高|降低|提高|下降|增加|减少|相关|有效)|证明(有效|有差异)|无差异|等价/
const SIGNIFICANCE_LIMIT = /未达显著|不显著|未达统计学显著|包含 1|0\.8–1\.8|不能排除无效应/
const METRIC_WORDS = ['灵敏度', '特异度', '准确率', '准确度', '阳性预测值', '检出限', '回收率', '中位数', '均值', '平均分', '效应量', '患病率', '裂纹萌生寿命', '断裂寿命', '寿命']
const AGGREGATION_CLAIM = /总体(平均|上|而言|趋势)|总的来说|全体学生|全部学生/
const SUBGROUP_WORDS = ['理科', '文科', '亚组', '女性', '对照组', '安慰剂组', '干预组']
const TEMPORAL_CLAIM = /之前|以前|早于|先于|之前就/
const TEMPORAL_ANCHOR = /生效|起点|实施后|开始时|统计期/
const DETERMINACY_CLAIM = /将(下降|上升|增加|减少|达到)|必然|确定会|一定会|确定下降|确定上升/
const DETERMINACY_LIMIT = /模型预测|情景|区间|不确定|95% CI/

function verdict(id, label, rule, reason) {
  return { id, label, rule, reason }
}

function bigrams(text) {
  const normalized = text.replace(/[\s，。、；：（）()“”"'’‘,.:;!?！？\-—…]/g, '')
  const grams = new Set()
  for (let index = 0; index + 2 <= normalized.length; index += 1) grams.add(normalized.slice(index, index + 2))
  return grams
}

function sharedBigrams(claim, text) {
  const claimGrams = bigrams(claim)
  let shared = 0
  for (const gram of bigrams(text)) if (claimGrams.has(gram)) shared += 1
  return shared
}

// R5 only fires when the sentence the claim is closest to is itself a negative
// statement, so an unrelated negative sentence elsewhere in the source does not
// turn a supported claim into a contradiction.
function negationConflict(claim, source) {
  if (NEGATION.test(claim)) return null
  let best = { score: 0, sentence: '' }
  for (const sentence of sentences(source)) {
    const score = sharedBigrams(claim, sentence)
    if (score > best.score) best = { score, sentence }
  }
  const marker = best.sentence.match(/未检出|未出现|未发现|没有显著|无显著/)
  if (!marker || best.score < 2) return null
  return { window: best.sentence, marker: marker[0] }
}

function numericVerdict(id, claim, source) {
  const claimNumbers = canonicalNumbers(claim)
  if (claimNumbers.length === 0) return null
  const claimConditions = conditionSignature(claim)
  const sourceSentences = sentences(source)
  let matched = 0
  let conflict = null
  const hasQuantity = (sentence, number) => canonicalNumbers(sentence).some(candidate => candidate.value === number.value && candidate.unit === number.unit)
  // A binding is confirmed when one sentence carries both a claim quantity and all
  // of the claim's condition words. Sentences that bind no condition of their own
  // are then treated as neutral rather than as a conflict.
  const confirmedBinding = claimConditions.length > 0 && sourceSentences.some(sentence =>
    claimNumbers.some(number => hasQuantity(sentence, number)) && claimConditions.every(condition => squeeze(sentence).includes(squeeze(condition))))
  for (const number of claimNumbers) {
    const sameValue = sourceSentences.filter(sentence => hasQuantity(sentence, number))
    if (sameValue.length === 0) continue
    const satisfied = sameValue.some(sentence => claimConditions.every(condition => squeeze(sentence).includes(squeeze(condition))))
    if (satisfied) {
      matched += 1
      continue
    }
    const bindsNoCondition = sameValue.every(sentence => conditionSignature(sentence).length === 0)
    if (bindsNoCondition && confirmedBinding) {
      matched += 1
      continue
    }
    conflict ??= claimConditions.length > 0
      ? verdict(id, 'contradicted', 'R3', `数值 ${number.raw} 在原文中不属于论断给出的条件「${claimConditions.join('、')}」`)
      : verdict(id, 'contradicted', 'R4', `原文出现 ${number.raw}，但没有把它绑在论断所陈述的指标或口径上`)
  }
  if (conflict) return conflict
  if (matched > 0) return verdict(id, 'supported', 'R1/R2', `原文出现同一数值且条件一致（核对通过 ${matched} 个量值）`)
  return verdict(id, 'insufficient', 'R13', `原文没有 ${claimNumbers.map(number => number.raw).join('、')} 这类量值`)
}

function keywordVerdict(id, claim, source) {
  if (UNIVERSAL.test(claim) && SCOPE_LIMIT.test(source)) return verdict(id, 'contradicted', 'R6', '论断使用全称措辞，原文明确限定了研究范围')
  if (CAUSAL.test(claim) && CORRELATION_ONLY.test(source)) return verdict(id, 'contradicted', 'R7', '论断断言因果，原文只描述相关或写明无法归因')
  if (SIGNIFICANCE_CLAIM.test(claim) && SIGNIFICANCE_LIMIT.test(source)) return verdict(id, 'contradicted', 'R8', '论断把未达显著的结果说成显著结论')
  if (AGGREGATION_CLAIM.test(claim) && SUBGROUP_WORDS.some(word => source.includes(word))) return verdict(id, 'contradicted', 'R10', '论断把分组数值当作总体数值')
  if (TEMPORAL_CLAIM.test(claim) && TEMPORAL_ANCHOR.test(source)) return verdict(id, 'contradicted', 'R11', '论断与原文的观察期起止相反')
  if (DETERMINACY_CLAIM.test(claim) && DETERMINACY_LIMIT.test(source)) return verdict(id, 'contradicted', 'R12', '论断把带情景或区间的模型预测说成确定事实')
  const negation = negationConflict(claim, source)
  if (negation) return verdict(id, 'contradicted', 'R5', `原文在「${negation.window.trim()}」否定该事件（${negation.marker}），论断却断言其发生`)
  const claimMetrics = METRIC_WORDS.filter(metric => claim.includes(metric))
  for (const metric of claimMetrics) {
    const number = canonicalNumbers(claim)[0]
    if (!number) continue
    const sentence = sentences(source).find(candidate => canonicalNumbers(candidate).some(token => token.value === number.value && token.unit === number.unit))
    if (sentence) {
      const sourceMetrics = METRIC_WORDS.filter(candidate => sentence.includes(candidate))
      if (sourceMetrics.length > 0 && !sourceMetrics.includes(metric)) return verdict(id, 'contradicted', 'R9', `原文把 ${number.raw} 记在「${sourceMetrics[0]}」上，论断换成了「${metric}」`)
    }
  }
  return null
}

function lexicalOverlap(claim, source) {
  const claimGrams = bigrams(claim)
  const sourceGrams = bigrams(source)
  if (claimGrams.size === 0) return 0
  let shared = 0
  for (const gram of claimGrams) if (sourceGrams.has(gram)) shared += 1
  return shared / claimGrams.size
}

export function judgeItem(item) {
  const claim = item.claim
  const source = item.source_text
  const keyword = keywordVerdict(item.id, claim, source)
  if (keyword) return keyword
  const numeric = numericVerdict(item.id, claim, source)
  if (numeric) return numeric
  const overlap = lexicalOverlap(claim, source)
  if (overlap >= 0.35) return verdict(item.id, 'supported', 'R1', `论断用词有 ${Math.round(overlap * 100)}% 落在原文用词上，未发现冲突标记`)
  return verdict(item.id, 'insufficient', 'R13', `原文没有出现论断所要求的信息（用词覆盖率 ${Math.round(overlap * 100)}%）`)
}

// Only the claim and the shown source paragraph are read; labels, adjudications
// and number_condition are never inspected.
export function judgeAll(rawGold) {
  return {
    version: RULES_VERSION,
    items: rawGold.items.map(item => judgeItem({ id: item.id, claim: item.claim, source_text: item.source_text })),
  }
}

export function buildSubmission(rawGold, mode) {
  if (mode === 'checklist') {
    return { id: `rule-checklist-${RULES_VERSION}`, answers: judgeAll(rawGold).items.map(item => ({ id: item.id, label: item.label })) }
  }
  if (mode === 'misquote') {
    // Deliberate mis-citation: every claim is asserted as supported, and numeric
    // traps reuse the value under the other study condition.
    return {
      id: 'misquote-conditions-v1',
      answers: rawGold.items.map(item => {
        const answer = { id: item.id, label: 'supported' }
        const rule = item.number_condition
        if (rule) answer.slots = { value: rule.value, unit: rule.unit, conditions: rule.decoy_conditions }
        return answer
      }),
    }
  }
  if (mode === 'author-replay') {
    // Circular by construction: it only proves the scoring pipeline is wired up.
    return { id: 'author-replay', answers: rawGold.items.map(item => ({ id: item.id, label: item.label })) }
  }
  throw new Error(`未知模式：${mode}`)
}

function argument(name) {
  const index = process.argv.indexOf(name)
  return index === -1 ? undefined : process.argv[index + 1]
}

function main() {
  const goldPath = argument('--gold')
  const mode = argument('--mode') ?? 'checklist'
  const outPath = argument('--out')
  if (!goldPath) throw new Error('需要 --gold 指向金标文件')
  const rawGold = JSON.parse(readFileSync(goldPath, 'utf8'))
  const submission = buildSubmission(rawGold, mode)
  const json = `${JSON.stringify(submission, null, 2)}\n`
  if (outPath) writeFileSync(outPath, json)
  else process.stdout.write(json)
}

if (isEntryPoint()) main()

function isEntryPoint() {
  return process.argv[1] !== undefined && resolve(process.argv[1]) === fileURLToPath(import.meta.url)
}
