// R4-T21 · Offline learning-outcome evaluation contract.
//
// The gate executor only ever reports what really happened. A model score can
// never stand in for a human outcome, a dropped-out participant stays in the
// denominator, a locked sample family can never be read in a development run,
// and an observation from an application that has not signalled "loaded" is
// refused instead of being treated as a missing pass. Human, model and
// platform conclusions stay in separate lanes and are never merged.
//
// This module writes no production data and performs no network I/O. The
// frozen plan is PLA-R4.1 (2026-12-15); the reasoning rules come from its
// protocol section, the 8-pair / 16-packet / lag design and the n_of_1 scorer.
import { createHash } from 'node:crypto'
import { pathToFileURL } from 'node:url'

export const PLAN_VERSION = 'PLA-R4.1'

/// The 26 frozen evaluation items, with their domains as fixed by the plan.
export const METRICS = Object.freeze([
  ['Q01', '证据'], ['Q02', '证据'], ['Q03', '写作'], ['Q04', '学习'],
  ['Q05', '学习'], ['Q06', '阅读'], ['Q07', '研究'], ['Q08', '学习'],
  ['Q09', '学习'], ['Q10', '学习'], ['Q11', '学习'], ['Q12', '学习'],
  ['Q13', '写作'], ['Q14', '写作'], ['Q15', '学习'], ['Q16', '阅读'],
  ['Q17', '个性化'], ['Q18', '个性化'], ['Q19', '用量'], ['Q20', '个性化'],
  ['Q21', '检索'], ['Q22', '证据'], ['Q23', '用量'], ['Q24', '证据'],
  ['Q25', '检索'], ['Q26', '个性化'],
].map(([id, domain]) => Object.freeze({ id, domain })))

/// Conclusions from these three sources are independent; none may substitute
/// for another.
export const CONDITIONS = Object.freeze(['model', 'platform', 'human'])

/// Write-and-read families: the locked split is never read by a run that also
/// touches the development split.
export const FAMILIES = Object.freeze({ development: 14, calibration: 3, locked: 3 })

/// Blind paired reading design: 8 pairs, 16 packets, two arms, four lags.
export const BLIND = Object.freeze({ pairs: 8, packets: 16, arms: ['B', 'C'], lags: [0, 1, 7, 30] })

/// Every state an attempt can really be in. `done` is the only state that can
/// carry a score; the others are reported, never converted.
export const ATTEMPT_STATES = Object.freeze(['done', 'missing', 'refused', 'not_run', 'not_ready', 'withdrawn'])

const SCORED_STATES = new Set(['done'])

export function hashInput(value) {
  return createHash('sha256').update(JSON.stringify(value)).digest('hex')
}

function isScore(value) {
  return Number.isInteger(value) && value >= 0 && value <= 4
}

/// Evaluate one run of samples for exactly one condition.
///
/// `input` = {
///   run: string, condition: 'model'|'platform'|'human',
///   locked_families: string[],
///   samples: [{
///     id, family?, split?, condition?, outcome_source?, ready?,
///     status: 'done'|'missing'|'refused'|'not_run'|'not_ready'|'withdrawn',
///     withdrawn?: boolean, help?: boolean,
///     outcome?: { transfer?: 0..4, explanation?: 0..4 },
///     evidence?: string[],
///   }],
/// }
export function evaluateRun(input, options = {}) {
  const condition = options.condition ?? input.condition
  if (!CONDITIONS.includes(condition)) {
    throw new Error(`unknown evaluation condition: ${condition}`)
  }
  const samples = Array.isArray(input.samples) ? input.samples : []
  const lockedFamilies = new Set(input.locked_families ?? [])
  const transferThreshold = options.transfer_threshold ?? 3
  const explanationThreshold = options.explanation_threshold ?? 2

  const tally = { attempts: samples.length, done: 0, passed: 0, failed: 0, missing: 0, refused: 0, not_run: 0, not_ready: 0, withdrawn: 0 }
  const rows = []
  const blockers = []

  for (const sample of samples) {
    const id = String(sample.id ?? 'unknown')
    const family = sample.family ?? null
    // Cross-family leakage: a locked family may only appear in a locked run.
    const leaked = Boolean(family && lockedFamilies.has(family) && sample.split !== 'locked')
    if (leaked) {
      blockers.push({ sample: id, kind: 'cross_family_leak', detail: `locked family ${family} appeared in a non-locked run` })
    }
    const sampleCondition = sample.condition ?? null
    if (sampleCondition && sampleCondition !== condition) {
      blockers.push({ sample: id, kind: 'condition_mismatch', detail: `${sampleCondition} sample in a ${condition} run` })
    }
    const withdrawn = sample.withdrawn === true
    const status = withdrawn ? 'withdrawn' : (sample.status ?? 'missing')
    if (!ATTEMPT_STATES.includes(status)) {
      blockers.push({ sample: id, kind: 'unknown_state', detail: String(status) })
      continue
    }
    if (!SCORED_STATES.has(status)) {
      tally[status] += 1
      // Withdrawal and non-completion stay in the denominator: dropping them
      // would report a smaller, easier population than the one that ran.
      rows.push({ id, condition: sampleCondition, family, status, counted_in_denominator: true })
      continue
    }
    if (sample.ready !== true) {
      // A desktop observation before the load-complete signal is not a result.
      tally.not_ready += 1
      blockers.push({ sample: id, kind: 'not_ready', detail: 'observation arrived before the loaded signal' })
      rows.push({ id, condition: sampleCondition, family, status: 'not_ready', counted_in_denominator: true })
      continue
    }
    const humanSource = sample.outcome_source ?? (condition === 'human' ? 'human' : condition)
    const substituted = condition === 'human' && humanSource !== 'human'
    if (substituted) {
      blockers.push({ sample: id, kind: 'model_substitution', detail: `${humanSource} outcome cannot fill a human result` })
    }
    tally.done += 1
    const transfer = sample.outcome?.transfer
    const explanation = sample.outcome?.explanation
    const evidence = Array.isArray(sample.evidence) ? sample.evidence : []
    const scored = isScore(transfer) && isScore(explanation)
    const helped = sample.help === true
    const passed = !substituted && !leaked && scored && transfer >= transferThreshold && explanation >= explanationThreshold && !helped && evidence.length > 0
    const reason = substituted ? 'source_not_human'
      : leaked ? 'cross_family_leak'
      : !scored ? 'incomplete_score'
      : helped ? 'helped'
      : evidence.length === 0 ? 'no_evidence'
      : transfer < transferThreshold ? 'transfer_below'
      : explanation < explanationThreshold ? 'comprehension_below'
      : null
    if (!scored) {
      blockers.push({ sample: id, kind: 'incomplete_score', detail: 'done without a 0..4 transfer and explanation score' })
    }
    if (passed) tally.passed += 1
    else tally.failed += 1
    rows.push({
      id, condition: sampleCondition, family, status, counted_in_denominator: true,
      help: helped, transfer: isScore(transfer) ? transfer : null, explanation: isScore(explanation) ? explanation : null,
      evidence_count: evidence.length, passed, reason,
      // "Correct facts, but the reader did not understand" is an honest failure.
      honest: scored && !passed,
    })
  }

  const denominator = tally.attempts
  return {
    schema: 'eval-receipt/v1',
    plan: PLAN_VERSION,
    condition,
    run: input.run ?? null,
    input_hash: hashInput({ samples, condition, locked_families: [...lockedFamilies] }),
    attempts: tally.attempts,
    denominator,
    // A zero denominator is NA, never a pass.
    metric_result: denominator === 0 ? 'NA' : 'observed',
    done: tally.done,
    passed: tally.passed,
    failed: tally.failed,
    missing: tally.missing,
    refused: tally.refused,
    not_run: tally.not_run,
    not_ready: tally.not_ready,
    withdrawn: tally.withdrawn,
    rows,
    blockers,
    confounded: blockers.length > 0,
  }
}

/// Paired single-participant scoring (n_of_1) for the blind reading design.
/// Only `done` rows with no help and no outside reading enter `kept`; late,
/// aided and extra-reading rows are downgraded by name. Incomplete pairs keep
/// their bounds by assigning the worst and best scores to the missing arm.
export function scorePairwise(observations) {
  const rows = Array.isArray(observations) ? observations : []
  const problems = []
  const expected = new Set()
  for (let pair = 1; pair <= BLIND.pairs; pair += 1) {
    for (const arm of BLIND.arms) {
      for (const lag of BLIND.lags) expected.add(`${pair}:${arm}:${lag}`)
    }
  }
  const seen = new Set()
  const kept = new Map()
  const bucketStatuses = new Map()
  for (const row of rows) {
    const key = `${row.pair}:${row.variant}:${row.lag}`
    if (seen.has(key)) problems.push(`duplicate observation ${key}`)
    seen.add(key)
    if (!expected.has(key)) problems.push(`unexpected observation ${key}`)
    if (!BLIND.arms.includes(row.variant)) problems.push(`unknown arm ${row.variant}`)
    let status = row.withdrawn ? 'aborted' : (row.status ?? 'pending')
    if (!['done', 'missed', 'pending', 'aborted', 'late', 'aided', 'extra_reading'].includes(status)) {
      problems.push(`unknown status ${status}`)
      continue
    }
    if (status === 'done') {
      if (!isScore(row.transfer) || !isScore(row.explanation)) problems.push(`done without 0..4 scores at ${key}`)
      if (row.help === true) status = 'aided'
      else if (row.reread_outside === true) status = 'extra_reading'
    }
    const bucket = `${row.variant}:${row.lag}`
    bucketStatuses.set(bucket, [...(bucketStatuses.get(bucket) ?? []), status])
    if (status === 'done' && isScore(row.transfer)) kept.set(key, row.transfer)
  }
  const statusTotals = {}
  for (const [bucket, list] of bucketStatuses) {
    statusTotals[bucket] = list.reduce((counts, status) => ({ ...counts, [status]: (counts[status] ?? 0) + 1 }), {})
  }
  const perLag = {}
  for (const lag of BLIND.lags) {
    const pairs = []
    const bounds = []
    for (let pair = 1; pair <= BLIND.pairs; pair += 1) {
      const b = kept.get(`${pair}:B:${lag}`)
      const c = kept.get(`${pair}:C:${lag}`)
      if (b !== undefined && c !== undefined) pairs.push(c - b)
      // Missing arms are bounded, never silently dropped from the mean.
      bounds.push((c ?? 4) - (b ?? 0))
      if (b === undefined || c === undefined) problems.push(`incomplete pair ${pair} at lag ${lag}`)
    }
    perLag[lag] = {
      paired: pairs.length,
      delta_mean: pairs.length ? pairs.reduce((sum, value) => sum + value, 0) / pairs.length : null,
      bound_mean: bounds.reduce((sum, value) => sum + value, 0) / BLIND.pairs,
      scheduled_per_arm: BLIND.pairs,
    }
  }
  return {
    schema: 'eval-n-of-1/v1',
    plan: PLAN_VERSION,
    pairs: BLIND.pairs,
    packets: BLIND.packets,
    per_lag: perLag,
    status_totals: statusTotals,
    primary: { metric: 'Q10', lag_days: 7, outcome: 'D7 transfer 0-4, paired C minus B' },
    problems,
  }
}

/// The 8-pair delayed study is a human trial. Without explicit authorization
/// it is reported exactly as it is, never estimated.
export function delayedStudyStatus(authorized = false) {
  return {
    design: `${BLIND.pairs} pairs / ${BLIND.packets} packets / lags ${BLIND.lags.join(', ')} days`,
    status: authorized ? 'ready_for_participant_data' : 'not_run',
    reason: authorized ? null : '需要本人授权与真实材料；未授权前不得用合成或模型结果替代',
  }
}

const isDirectRun = process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href
if (isDirectRun) {
  const { readFile } = await import('node:fs/promises')
  const raw = process.argv[2] ? JSON.parse(await readFile(process.argv[2], 'utf8')) : { samples: [] }
  const receipt = evaluateRun(raw, { condition: raw.condition })
  console.log(JSON.stringify(receipt, null, 2))
  if (receipt.blockers.length > 0 || receipt.confounded) process.exitCode = 1
}
