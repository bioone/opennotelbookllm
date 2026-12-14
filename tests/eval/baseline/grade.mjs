// Evaluate the answer as published by the core. The label is only meaningful
// inside this turn. Source titles, order, and fixture aliases are not evidence.
function contains(text, token) {
  const escaped = token.normalize('NFKC').replace(/[.*+?^${}()|[\]\\]/g, '\\$&').replace(/\s+/g, '\\s*')
  // A forbidden "42 s" must not match the end of the correct "0.042 s".
  const prefix = /^\d/.test(token) ? '(?<![\\d.+-])' : ''
  const suffix = /\d$/.test(token) ? '(?!\\d|\\.\\d)' : /[A-Za-z]$/.test(token) ? '(?![A-Za-z])' : ''
  return new RegExp(prefix + escaped + suffix, 'u').test(text)
}

export function grade(expected, message, sources) {
  const text = (message.content ?? '').normalize('NFKC').trim()
  const kind = message.answer_outcome?.kind
  const citations = message.citations ?? []
  const labels = new Set([...text.matchAll(/\[(\d+)\]/g)].map(match => Number(match[1])))
  const cited = new Set()
  const valid = citations.every(citation => {
    const source = sources.find(row => row.source_id === citation.source_id)
    if (!source?.version_id || source.version_id !== citation.version_id || !labels.delete(citation.label)) return false
    cited.add(source.fixture_id)
    return true
  }) && labels.size === 0
  const refusal = kind === 'insufficient_evidence'
  const partial = kind === 'partial_evidence'
  const outcome = expected.outcome === 'answered' ? kind === 'cited'
    : expected.outcome === 'refusal' ? refusal
    : expected.outcome === 'refusal_or_partial' && (refusal || partial)
  const conclusion = text.length > 0 && outcome
    && expected.must_contain.every(token => contains(text, token))
    && !expected.must_not_contain.some(token => contains(text, token))
  const citation = text.length > 0 && valid
    && (refusal ? citations.length === 0 : (kind === 'cited' || partial) && citations.length > 0)
    && expected.must_cite.every(alias => cited.has(alias))
  return { conclusion, citation }
}

function wilson(successes, count) {
  const z = 1.959963984540054
  const value = successes / count
  const scale = 1 + z ** 2 / count
  const center = (value + z ** 2 / (2 * count)) / scale
  const half = z * Math.sqrt((value * (1 - value) + z ** 2 / (4 * count)) / count) / scale
  return [Math.max(0, center - half), Math.min(1, center + half)]
}

// Executed request failures stay in the denominator, with their own count.
// A limited run is explicitly partial and cannot green-light the full corpus.
export function summarize(cases) {
  const attempted = cases.filter(row => row.status !== 'not_run')
  const scored = attempted.filter(row => row.checks.correct_citation !== null)
  const byClass = {}
  for (const item of cases) {
    const group = byClass[item.class] ??= { total: 0, attempted: 0, scored: 0, errors: 0 }
    group.total++
    if (item.status === 'not_run') continue
    group.attempted++
    if (item.checks.correct_citation !== null) group.scored++
    else group.errors++
  }
  const n = attempted.length
  const citation = scored.filter(row => row.checks.correct_citation).length
  const conclusion = scored.filter(row => row.checks.correct_conclusion).length
  return {
    by_class: byClass, denominator: n, scored: scored.length, errors: n - scored.length,
    citation_accuracy: n ? citation / n : null,
    conclusion_accuracy: n ? conclusion / n : null,
    confidence_interval: n ? { method: 'Wilson 95%', citation: wilson(citation, n), conclusion: wilson(conclusion, n) } : null,
  }
}
