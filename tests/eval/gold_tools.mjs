// Helpers that keep the frozen gold set self-consistent.
//
// The gold file is hand written; source hashes and the deterministic second
// annotation pass are filled in by `--write` so they can never drift from the
// paragraphs and the checklist rules they describe.
import { createHash } from 'node:crypto'
import { readFileSync, writeFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { RULES_VERSION, judgeAll } from './rule_checklist.mjs'

export function hashSourceText(text) {
  return createHash('sha256').update(text, 'utf8').digest('hex')
}

export function joinSourceTexts(sources, ids) {
  const byId = new Map(sources.map(source => [source.id, source]))
  return ids.map(id => {
    const source = byId.get(id)
    if (!source) throw new Error(`原文来源不存在：${id}`)
    return source.text
  }).join('\n')
}

function normalizeClaim(text) {
  return String(text).replace(/[\s，。、；：（）()【】“”"'’‘,.:;!?！？\-—…]/g, '')
}

function shingles(text, size) {
  const normalized = normalizeClaim(text)
  const grams = new Set()
  for (let index = 0; index + size <= normalized.length; index += 1) grams.add(normalized.slice(index, index + size))
  return grams
}

export function claimSimilarity(left, right, size = 3) {
  const a = shingles(left, size)
  const b = shingles(right, size)
  if (a.size === 0 || b.size === 0) return 1
  let shared = 0
  for (const gram of a) if (b.has(gram)) shared += 1
  return shared / (a.size + b.size - shared)
}

export function maxClaimSimilarity(items) {
  let worst = { similarity: 0, pair: null }
  for (let i = 0; i < items.length; i += 1) {
    for (let j = i + 1; j < items.length; j += 1) {
      const similarity = Math.round(claimSimilarity(items[i].claim, items[j].claim) * 1000) / 1000
      if (similarity > worst.similarity) worst = { similarity, pair: [items[i].id, items[j].id] }
    }
  }
  return worst
}

export function goldStats(gold) {
  const tally = values => {
    const counts = {}
    for (const value of values) counts[value] = (counts[value] ?? 0) + 1
    return Object.fromEntries(Object.entries(counts).sort((left, right) => right[1] - left[1] || left[0].localeCompare(right[0])))
  }
  const items = gold.items ?? []
  const usedSourceIds = new Set(items.flatMap(item => item.source_ids ?? []))
  return {
    total: items.length,
    labels: tally(items.map(item => item.label)),
    reasoning_types: tally(items.map(item => item.reasoning_type)),
    disciplines: tally(items.map(item => item.discipline)),
    difficulties: tally(items.map(item => item.difficulty)),
    sources: (gold.sources ?? []).length,
    sources_used: usedSourceIds.size,
    sources_unused: (gold.sources ?? []).filter(source => !usedSourceIds.has(source.id)).map(source => source.id),
    max_claim_similarity: maxClaimSimilarity(items),
  }
}

export function writeGold(goldPath) {
  const gold = JSON.parse(readFileSync(goldPath, 'utf8'))
  const verdicts = new Map(judgeAll(gold).items.map(verdict => [verdict.id, verdict]))
  for (const item of gold.items) {
    item.source_sha256 = hashSourceText(item.source_text)
    const second = item.annotators?.[1]
    const verdict = verdicts.get(item.id)
    if (!second || !verdict) throw new Error(`无法写入第二遍标注：${item.id}`)
    second.label = verdict.label
    second.note = `${verdict.rule}：${verdict.reason}`
  }
  writeFileSync(goldPath, `${JSON.stringify(gold, null, 2)}\n`)
  return gold
}

export function checkGold(goldPath) {
  const raw = readFileSync(goldPath, 'utf8')
  const gold = JSON.parse(raw)
  const problems = []
  const verdicts = new Map(judgeAll(gold).items.map(verdict => [verdict.id, verdict]))
  for (const item of gold.items) {
    if (item.source_sha256 !== hashSourceText(item.source_text)) problems.push(`${item.id}：原文哈希与原文不一致`)
    const joined = joinSourceTexts(gold.sources ?? [], item.source_ids ?? [])
    if (item.source_text !== joined) problems.push(`${item.id}：原文片段与来源拼接不一致`)
    if (item.annotators?.[1]?.label !== verdicts.get(item.id)?.label) problems.push(`${item.id}：第二遍标注与清单规则不一致`)
  }
  const formatted = `${JSON.stringify(gold, null, 2)}\n`
  if (formatted !== raw) problems.push('文件不是规范序列化（请运行 --write）')
  return problems
}

function argument(name) {
  const index = process.argv.indexOf(name)
  return index === -1 ? undefined : process.argv[index + 1]
}

function main() {
  const goldPath = argument('--gold')
  if (!goldPath) throw new Error('需要 --gold 指向金标文件')
  if (process.argv.includes('--write')) {
    const gold = writeGold(goldPath)
    process.stdout.write(`已写入哈希与第二遍标注（${RULES_VERSION}）：${gold.items.length} 条\n`)
    return
  }
  if (process.argv.includes('--check')) {
    const problems = checkGold(goldPath)
    for (const problem of problems) process.stdout.write(`${problem}\n`)
    process.stdout.write(problems.length === 0 ? `金标自洽：${goldPath}\n` : `金标不自洽：${problems.length} 项\n`)
    process.exitCode = problems.length === 0 ? 0 : 1
    return
  }
  const stats = goldStats(JSON.parse(readFileSync(goldPath, 'utf8')))
  process.stdout.write(`${JSON.stringify(stats, null, 2)}\n`)
}

if (process.argv[1] !== undefined && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) main()
