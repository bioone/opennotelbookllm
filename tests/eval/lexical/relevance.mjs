// Frozen synthetic judgments. Each row is one bilingual document. Page 1
// contains its Chinese sentence, page 2 its English sentence. The following
// two strings in each language are a lookup and a natural question, both
// labeled against that sentence before running the ranker. Only the sentences
// are indexed; document keys, questions and expected ranks never enter SQLite.
import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import { createHash } from 'node:crypto'
import { startCore } from '../../fixtures.mjs'
import { exhaustiveParity, elapsed, summary } from './metrics.mjs'

const languages = ['zh', 'en']
const forms = ['lookup', 'question']
const cutoff = 5

function labels(records) {
  const cases = []
  const unique = new Set()
  const seen = new Set()
  for (const record of records) {
    assert.ok(record.id && !seen.has(record.id), 'document keys must be unique')
    seen.add(record.id)
    for (const [i, lang] of languages.entries()) {
      const [quote, ...queries] = record[lang]
      assert.ok(quote.trim() && queries.length === forms.length)
      for (const [j, query] of queries.entries()) {
        assert.ok(query.trim() && !unique.has(query) && !query.includes('zqxplant'), query)
        unique.add(query)
        cases.push({ doc: record.id, lang, form: forms[j], page: i + 1, query, quote })
      }
    }
  }
  assert.ok(cases.length >= 100 && languages.every(lang => cases.filter(c => c.lang === lang).length >= 50))
  return cases
}

function evidenceRank(hits, target) {
  return hits.findIndex(hit => hit.doc === target.doc && hit.page === target.page && hit.content === target.quote) + 1
}

function score(rows) {
  const count = rows.length
  const top1 = rows.filter(row => row.rank === 1).length
  const top5 = rows.filter(row => row.rank > 0).length
  return {
    count, top1, top5,
    recall_at_1: top1 / count,
    recall_at_5: top5 / count,
    mrr_at_5: rows.reduce((sum, row) => sum + (row.rank ? 1 / row.rank : 0), 0) / count,
    source_recall_at_5: rows.filter(row => row.source_rank > 0).length / count,
  }
}

function sensitivity(target) {
  const right = { doc: target.doc, page: target.page, content: target.quote }
  const misses = [{ ...right, page: 3 - target.page }, { ...right, doc: 'wrong' }, { ...right, content: 'wrong' }]
  assert.equal(evidenceRank(misses, target), 0)
  assert.equal(evidenceRank([...misses, right], target), 4)
  const { recall_at_1, recall_at_5, mrr_at_5 } = score([{ rank: 0 }, { rank: 2 }])
  assert.deepEqual([recall_at_1, recall_at_5, mrr_at_5], [0, 0.5, 0.25])
}

export async function measureRelevance() {
  const bytes = await readFile(new URL('judgments.json', import.meta.url))
  const records = JSON.parse(bytes)
  const cases = labels(records)
  sensitivity(cases[0])
  const app = await startCore()
  const { core } = app
  try {
    const book = await core.request('POST', '/api/notebooks', { name: 'Bilingual relevance' })
    const mapping = new Map()
    for (const record of records) {
      const pages = languages.map((lang, i) => ({ page: i + 1, text: record[lang][0] }))
      // Every source has the same neutral title; identifiers cannot drive rank.
      const source = await core.request('POST', '/api/sources', {
        kind: 'pdf', title: 'Observations', notebook_id: book.id, pages,
      })
      assert.equal(source.chunk_count, pages.length)
      mapping.set(source.id, record.id)
    }
    assert.equal(mapping.size, records.length)
    const samples = []
    for (const item of cases) {
      const body = { query: item.query, mode: 'text', notebook_ids: [book.id], explain: true, limit: cutoff }
      const started = performance.now()
      const indexed = await core.request('POST', '/api/search', body)
      const http_ms = elapsed(started)
      assert.equal(indexed.receipt.lexical.path, 'postings')
      assert.equal(indexed.receipt.lexical.corpus_passages, records.length * 2)
      await exhaustiveParity(core, body, indexed)
      const hits = indexed.results.map(({ id, page, content }) => ({ doc: mapping.get(id), page, content }))
      const rank = evidenceRank(hits, item)
      const source_rank = hits.findIndex(hit => hit.doc === item.doc) + 1
      samples.push({
        ...item, rank, source_rank, http_ms, top5: hits.map(({ doc, page }) => ({ doc, page })),
      })
    }
    return {
      status: 'scored',
      kind: 'synthetic_bilingual_fixed_judgments',
      dataset: 'tests/eval/lexical/judgments.json',
      dataset_sha256: createHash('sha256').update(bytes).digest('hex'),
      documents: records.length, passages: records.length * 2,
      method: 'One expected source, page and exact sentence per query. Rank 0 means absent from top 5. Source-only recall is separate. No human label or model evaluation.',
      exhaustive_parity_cases: samples.length,
      overall: score(samples),
      by_language: Object.fromEntries(languages.map(lang => [lang, score(samples.filter(row => row.lang === lang))])),
      by_form: Object.fromEntries(forms.map(form => [form, score(samples.filter(row => row.form === form))])),
      timing_including_first_query: summary(samples),
      samples,
    }
  } finally { await app.cleanup() }
}
