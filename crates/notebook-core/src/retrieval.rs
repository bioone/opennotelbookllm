use crate::{ApiError, Result, id, store::Page};
use base64::{Engine as _, engine::general_purpose::STANDARD as BASE64};
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use sha2::{Digest, Sha256};
use std::collections::{BTreeSet, HashMap, HashSet};
use std::time::Instant;

pub(crate) mod lexical_index;

pub(crate) const CONTEXT_CHAR_BUDGET: usize = 50_000;
const CONTEXT_ITEM_OVERHEAD: usize = 100;
// Every possible citation refers to a distinct item in a budgeted context.
pub(crate) const MAX_CITATIONS_PER_TURN: usize = CONTEXT_CHAR_BUDGET / CONTEXT_ITEM_OVERHEAD;

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct Chunk {
    pub id: String,
    pub source_id: String,
    pub source_title: String,
    pub content: String,
    pub page: Option<i64>,
    pub ordinal: i64,
    pub start_char: i64,
    pub end_char: i64,
    pub content_hash: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub score: Option<f64>,
}
pub fn hash(text: &str) -> String {
    format!("{:x}", Sha256::digest(text.as_bytes()))
}
pub fn chunk_pages(source_id: &str, title: &str, pages: &[Page]) -> Vec<Chunk> {
    let mut result = vec![];
    let mut offset = 0usize;
    for page in pages {
        let chars = page.text.chars().collect::<Vec<_>>();
        let mut start = 0;
        while start < chars.len() {
            let mut end = (start + 1400).min(chars.len());
            if end < chars.len()
                && let Some(index) = (start + 900..end).rev().find(|i| {
                    matches!(
                        chars[*i],
                        '\n' | '.' | '。' | '!' | '！' | '?' | '？' | ';' | '；'
                    )
                })
            {
                end = index + 1;
            }
            let text = chars[start..end].iter().collect::<String>();
            if !text.trim().is_empty() {
                result.push(Chunk {
                    id: id(),
                    source_id: source_id.to_owned(),
                    source_title: title.to_owned(),
                    content_hash: hash(&text),
                    content: text,
                    page: page.page,
                    ordinal: result.len() as i64,
                    start_char: (offset + start) as i64,
                    end_char: (offset + end) as i64,
                    score: None,
                });
            }
            if end == chars.len() {
                break;
            }
            start = (end.saturating_sub(180)).max(start + 1);
        }
        offset += chars.len() + 2;
    }
    result
}
fn cjk(c: char) -> bool {
    matches!(
        c as u32,
        0x1100..=0x11FF
            | 0x3040..=0x30FF
            | 0x3130..=0x318F
            | 0x31F0..=0x31FF
            | 0x3400..=0x9FFF
            | 0xAC00..=0xD7AF
            | 0xF900..=0xFAFF
            | 0x20000..=0x3134F
    )
}
fn zh_stopword(c: char) -> bool {
    matches!(
        c,
        '的' | '了' | '吗' | '呢' | '吧' | '啊' | '呀' | '着' | '过' | '是' | '在' | '有'
            | '和' | '与' | '或' | '及' | '把' | '被' | '给' | '让' | '对' | '向' | '从'
            | '到' | '为'
    )
}
/// Unicode word tokens plus CJK/Kana/Hangul unigrams (excluding standalone Chinese function words)
/// and adjacent bigrams. No English-only FTS assumption.
pub fn tokens(text: &str) -> Vec<String> {
    let mut result = vec![];
    scan_tokens(text.chars().flat_map(char::to_lowercase), |token| {
        result.push(token.to_owned());
    });
    result
}

/// Tokenize a title and body exactly as `tokens("{title} {body}")` did, with
/// the single separating space, without building the joined string.
fn tokens_joined<F: FnMut(&str)>(title: &str, content: &str, sink: F) {
    scan_tokens(
        title
            .chars()
            .chain(std::iter::once(' '))
            .chain(content.chars())
            .flat_map(char::to_lowercase),
        sink,
    );
}

/// The one tokenizer, shared by [`tokens`] and the streaming scorer. `sink`
/// sees exactly the tokens `tokens()` returns, in the same order and with the
/// same all-function-word fallback rule, but no `String` is allocated per
/// token: the reusable `word`/`bigram` buffers are what a caller matches
/// against.
fn scan_tokens<I, F>(chars: I, mut sink: F)
where
    I: Iterator<Item = char>,
    F: FnMut(&str),
{
    let mut fallback_cjk = vec![];
    let mut word = String::new();
    let mut bigram = String::new();
    let mut previous_cjk = None;
    let mut emitted = false;
    let stop: [&str; 27] = [
        "the", "a", "an", "is", "are", "of", "to", "in", "and", "or", "for", "with", "on", "what",
        "how", "this", "that", "does", "do", "please", "explain", "tell", "me", "about", "as",
        "it", "be",
    ];
    for c in chars {
        if cjk(c) {
            if !word.is_empty() {
                if !stop.contains(&word.as_str()) {
                    emitted = true;
                    sink(&word);
                }
                word.clear();
            }
            if zh_stopword(c) {
                fallback_cjk.push(c);
                previous_cjk = None;
            } else {
                let mut buffer = [0u8; 4];
                emitted = true;
                sink(c.encode_utf8(&mut buffer));
                if let Some(previous) = previous_cjk {
                    bigram.clear();
                    bigram.push(previous);
                    bigram.push(c);
                    sink(&bigram);
                }
                previous_cjk = Some(c);
            }
        } else if c.is_alphanumeric() || c == '_' {
            previous_cjk = None;
            word.push(c);
        } else {
            previous_cjk = None;
            if !word.is_empty() {
                if !stop.contains(&word.as_str()) {
                    emitted = true;
                    sink(&word);
                }
                word.clear();
            }
        }
    }
    if !word.is_empty() && !stop.contains(&word.as_str()) {
        emitted = true;
        sink(&word);
    }
    if !emitted && !fallback_cjk.is_empty() {
        for c in fallback_cjk {
            let mut buffer = [0u8; 4];
            sink(c.encode_utf8(&mut buffer));
        }
    }
}

const F32_VECTOR_PREFIX: &str = "f32b64:";

pub fn encode_vector(values: &[f64]) -> Result<String> {
    if values.is_empty() || values.iter().any(|v| !v.is_finite()) {
        return Err(ApiError::provider("向量维度为空或包含非有限浮点数"));
    }
    let mut bytes = Vec::with_capacity(values.len() * 4);
    for &value in values {
        let f = value as f32;
        if !f.is_finite() {
            return Err(ApiError::provider("向量数值超出 f32 可表示范围"));
        }
        bytes.extend_from_slice(&f.to_le_bytes());
    }
    Ok(format!("{F32_VECTOR_PREFIX}{}", BASE64.encode(&bytes)))
}

pub fn decode_vector(raw: &str) -> Result<Vec<f64>> {
    if let Some(encoded) = raw.strip_prefix(F32_VECTOR_PREFIX) {
        let bytes = BASE64
            .decode(encoded)
            .map_err(|_| ApiError::validation("二进制向量编码无效"))?;
        if bytes.is_empty() || !bytes.len().is_multiple_of(4) {
            return Err(ApiError::validation("二进制向量字节长度无效"));
        }
        let mut values = Vec::with_capacity(bytes.len() / 4);
        for chunk in bytes.chunks_exact(4) {
            let value = f32::from_le_bytes([chunk[0], chunk[1], chunk[2], chunk[3]]) as f64;
            if !value.is_finite() {
                return Err(ApiError::validation("二进制向量包含非有限浮点数"));
            }
            values.push(value);
        }
        return Ok(values);
    }
    Ok(serde_json::from_str::<Vec<f64>>(raw)?)
}
pub fn bm25(chunks: &[Chunk], query: &str, limit: usize) -> Vec<Chunk> {
    bm25_with_corpus(chunks, query, limit, None)
}

/// Behavior-free stage timings for one BM25 call. Every field is a real
/// `Instant` difference or a count; nothing here chooses a candidate, a score,
/// a tie order or a page. The library receipt reports the breakdown so a slow
/// query can be attributed to a phase instead of a single `sparse` number.
#[derive(Debug, Clone, Copy, Default, Serialize)]
pub(crate) struct Bm25Timings {
    /// Tokenizing the query text into the unique term set.
    pub query_tokens_us: u64,
    /// Turning every candidate into tokens (includes the per-document scan in
    /// the streaming path, where term frequencies are counted in the same pass).
    pub doc_tokenize_us: u64,
    /// Building each document's term-frequency map (0 when frequencies were
    /// counted during the document scan).
    pub term_frequency_us: u64,
    /// Document frequencies for the query terms (query-term statistics).
    pub term_stats_us: u64,
    /// The BM25 sum over every candidate, in document order.
    pub scoring_us: u64,
    /// Sorting the positive scores with the documented tie-break.
    pub sort_us: u64,
    /// Cloning the matching passages and stamping their scores.
    pub copy_us: u64,
    pub documents: usize,
    pub query_terms: usize,
    pub matched_documents: usize,
    /// True when tokenizing and frequency counting shared one pass.
    pub streamed: bool,
}

fn micros(started: Instant) -> u64 {
    started.elapsed().as_micros() as u64
}

/// Excluding documents with no query term preserves document frequencies,
/// but the IDF denominator and average length still need the entire scope.
#[derive(Clone, Copy, Default)]
pub(crate) struct Corpus {
    pub passages: usize,
    pub tokens: usize,
}

pub(crate) fn bm25_with_corpus(
    chunks: &[Chunk],
    query: &str,
    limit: usize,
    corpus: Option<Corpus>,
) -> Vec<Chunk> {
    bm25_with_corpus_stats(chunks, query, limit, corpus).0
}

/// Above this many (document × query-term) cells the flat frequency matrix
/// would stop being cheap, so the streaming scorer falls back to the original
/// two-pass implementation. Both paths produce bit-identical rankings.
const STREAM_MAX_CELLS: usize = 4_000_000;

/// The ranking itself, plus the stage breakdown used by the receipt. Query
/// tokenization happens once here; the scorer is either the streaming path
/// (term frequencies and document lengths in the same pass as tokenization)
/// or, for a query so long that the flat matrix stops being cheap, the
/// original two-pass reference.
pub(crate) fn bm25_with_corpus_stats(
    chunks: &[Chunk],
    query: &str,
    limit: usize,
    corpus: Option<Corpus>,
) -> (Vec<Chunk>, Bm25Timings) {
    let mut timings = Bm25Timings::default();
    // Sum in a fixed order so floating-point ties stay stable across page requests.
    let started = Instant::now();
    let terms = tokens(query).into_iter().collect::<BTreeSet<_>>();
    timings.query_tokens_us = micros(started);
    timings.query_terms = terms.len();
    if terms.is_empty() || chunks.is_empty() {
        return (vec![], timings);
    }
    let ranked = if chunks.len().saturating_mul(terms.len()) <= STREAM_MAX_CELLS {
        bm25_streamed(chunks, &terms, limit, corpus, &mut timings)
    } else {
        bm25_two_pass(chunks, &terms, limit, corpus, &mut timings)
    };
    (ranked, timings)
}

/// The streaming scorer: one pass over every document counts its length and
/// the frequency of each query term; document frequencies fall out of the
/// same pass. No per-document token vector, set or map is materialized. The
/// BM25 formula, term order, tie-break and copy order are unchanged, so every
/// score bit matches [`bm25_two_pass`].
fn bm25_streamed(
    chunks: &[Chunk],
    terms: &BTreeSet<String>,
    limit: usize,
    corpus: Option<Corpus>,
    timings: &mut Bm25Timings,
) -> Vec<Chunk> {
    let terms_n = terms.len();
    let docs_n = chunks.len();
    timings.documents = docs_n;
    let term_index = terms
        .iter()
        .enumerate()
        .map(|(index, term)| (term.as_str(), index))
        .collect::<HashMap<_, _>>();
    let started = Instant::now();
    let mut lengths = vec![0usize; docs_n];
    let mut frequency = vec![0u32; docs_n * terms_n];
    let mut document_frequency = vec![0u32; terms_n];
    for (document, chunk) in chunks.iter().enumerate() {
        let base = document * terms_n;
        let mut length = 0usize;
        tokens_joined(&chunk.source_title, &chunk.content, |token| {
            length += 1;
            if let Some(&term) = term_index.get(token) {
                let cell = base + term;
                if frequency[cell] == 0 {
                    document_frequency[term] += 1;
                }
                frequency[cell] += 1;
            }
        });
        lengths[document] = length;
    }
    timings.doc_tokenize_us = micros(started);
    timings.streamed = true;
    let corpus = corpus.unwrap_or_else(|| Corpus {
        passages: docs_n,
        tokens: lengths.iter().sum(),
    });
    score_matrix(
        chunks,
        &lengths,
        &frequency,
        &document_frequency,
        terms_n,
        limit,
        corpus,
        timings,
    )
}

/// Score a candidate set from an already-materialized term-frequency matrix:
/// `lengths` is one entry per candidate, `frequency` is `documents × terms` in
/// query-term order and `document_frequency` is one entry per term. The
/// streaming tokenizer and the persistent-index path both reach the ranking
/// through this one function, so their scores, tie-break and copy order are
/// bit-identical by construction.
#[allow(clippy::too_many_arguments)]
fn score_matrix(
    chunks: &[Chunk],
    lengths: &[usize],
    frequency: &[u32],
    document_frequency: &[u32],
    terms_n: usize,
    limit: usize,
    corpus: Corpus,
    timings: &mut Bm25Timings,
) -> Vec<Chunk> {
    let docs_n = chunks.len();
    let average = corpus.tokens as f64 / corpus.passages as f64;
    let idf = document_frequency
        .iter()
        .map(|&df| {
            let df = df as f64;
            (1.0 + (corpus.passages as f64 - df + 0.5) / (df + 0.5)).ln()
        })
        .collect::<Vec<_>>();
    let started = Instant::now();
    let mut scored = Vec::with_capacity(docs_n);
    for document in 0..docs_n {
        let base = document * terms_n;
        let norm = 1.2 * (0.25 + 0.75 * lengths[document] as f64 / average.max(1.0));
        let mut score = 0.0;
        for term in 0..terms_n {
            let count = frequency[base + term];
            if count == 0 {
                continue;
            }
            let count = count as f64;
            score += idf[term] * (count * 2.2) / (count + norm);
        }
        if score > 0.0 {
            scored.push((document, score));
        }
    }
    timings.matched_documents = scored.len();
    timings.scoring_us = micros(started);
    let started = Instant::now();
    let mut ranked = scored
        .into_iter()
        .map(|(document, score)| {
            let mut result = chunks[document].clone();
            result.score = Some(score);
            result
        })
        .collect::<Vec<_>>();
    timings.copy_us = micros(started);
    let started = Instant::now();
    ranked.sort_by(|a, b| {
        b.score
            .unwrap_or(0.0)
            .total_cmp(&a.score.unwrap_or(0.0))
            .then(a.id.cmp(&b.id))
    });
    ranked.truncate(limit);
    timings.sort_us = micros(started);
    ranked
}

/// Term frequencies and document lengths read back from the persistent lexical
/// index, aligned to one candidate list and one query-term order. With a
/// precomputed matrix the scorer never touches a document body, so a frequent
/// query costs the postings read instead of a full re-tokenization.
#[derive(Default)]
pub(crate) struct Precomputed {
    pub(crate) terms: usize,
    lengths: Vec<usize>,
    frequency: Vec<u32>,
    document_frequency: Vec<u32>,
}

impl Precomputed {
    /// `rows` is `(record_id, term, frequency, tokens)` from the index and
    /// `terms` the exact `BTreeSet` the exhaustive scorer would have used.
    /// Returns `None` (keeping the exhaustive path) when the matrix would
    /// exceed the streaming budget, so a very long query keeps its reference
    /// implementation.
    pub(crate) fn build(
        chunks: &[Chunk],
        terms: &BTreeSet<String>,
        rows: &[(String, String, u32, u32)],
    ) -> Option<Self> {
        let docs_n = chunks.len();
        let terms_n = terms.len();
        if terms_n == 0 || docs_n == 0 || docs_n.saturating_mul(terms_n) > STREAM_MAX_CELLS {
            return None;
        }
        let term_index = terms
            .iter()
            .enumerate()
            .map(|(index, term)| (term.as_str(), index))
            .collect::<HashMap<_, _>>();
        let position = chunks
            .iter()
            .enumerate()
            .map(|(index, chunk)| (chunk.id.as_str(), index))
            .collect::<HashMap<_, _>>();
        let mut matrix = Self {
            terms: terms_n,
            lengths: vec![0usize; docs_n],
            frequency: vec![0u32; docs_n * terms_n],
            document_frequency: vec![0u32; terms_n],
        };
        for (record, term, count, tokens) in rows {
            let (Some(&document), Some(&term)) = (
                position.get(record.as_str()),
                term_index.get(term.as_str()),
            ) else {
                continue;
            };
            matrix.lengths[document] = *tokens as usize;
            let cell = document * terms_n + term;
            if matrix.frequency[cell] == 0 {
                matrix.document_frequency[term] += 1;
            }
            matrix.frequency[cell] = *count;
        }
        Some(matrix)
    }
}

/// Rank from a [`Precomputed`] matrix instead of tokenizing the bodies. Same
/// formula, term order, tie-break and copy order as [`bm25_streamed`].
///
/// `corpus` is required: the index rows carry a length only for documents that
/// hold a query term, so the average length of a document without one is not
/// recoverable here. The caller always has the scope-wide statistics from the
/// same snapshot that supplied the frequencies.
pub(crate) fn bm25_precomputed(
    chunks: &[Chunk],
    precomputed: &Precomputed,
    limit: usize,
    corpus: Corpus,
) -> (Vec<Chunk>, Bm25Timings) {
    let mut timings = Bm25Timings::default();
    timings.documents = chunks.len();
    timings.query_terms = precomputed.terms;
    // No document body was tokenized: the frequencies came from the index.
    timings.streamed = true;
    if precomputed.terms == 0 || chunks.is_empty() {
        return (vec![], timings);
    }
    let ranked = score_matrix(
        chunks,
        &precomputed.lengths,
        &precomputed.frequency,
        &precomputed.document_frequency,
        precomputed.terms,
        limit,
        corpus,
        &mut timings,
    );
    (ranked, timings)
}

/// The original two-pass scorer, kept as the reference the streaming path is
/// tested against and as the fallback for a query so long that the flat
/// frequency matrix is no longer cheap. Splitting clone from score changes no
/// score bit, tie order or page.
fn bm25_two_pass(
    chunks: &[Chunk],
    terms: &BTreeSet<String>,
    limit: usize,
    corpus: Option<Corpus>,
    timings: &mut Bm25Timings,
) -> Vec<Chunk> {
    let started = Instant::now();
    let docs = chunks
        .iter()
        .map(|c| tokens(&format!("{} {}", c.source_title, c.content)))
        .collect::<Vec<_>>();
    timings.doc_tokenize_us = micros(started);
    timings.documents = docs.len();
    let corpus = corpus.unwrap_or_else(|| Corpus {
        passages: chunks.len(),
        tokens: docs.iter().map(Vec::len).sum(),
    });
    let average = corpus.tokens as f64 / corpus.passages as f64;
    let started = Instant::now();
    let mut document_frequency = HashMap::<String, usize>::new();
    for doc in &docs {
        for token in doc.iter().collect::<HashSet<_>>() {
            if terms.contains(token) {
                *document_frequency.entry(token.clone()).or_default() += 1;
            }
        }
    }
    timings.term_stats_us = micros(started);
    let started = Instant::now();
    let frequencies = docs
        .iter()
        .map(|tokens| {
            let mut tf = HashMap::<&String, usize>::new();
            for t in tokens {
                *tf.entry(t).or_default() += 1;
            }
            tf
        })
        .collect::<Vec<_>>();
    timings.term_frequency_us = micros(started);
    let started = Instant::now();
    let scored = chunks
        .iter()
        .enumerate()
        .zip(frequencies.iter())
        .zip(docs.iter())
        .filter_map(|(((index, _chunk), tf), tokens)| {
            let mut score = 0.0;
            for term in terms {
                let count = *tf.get(term).unwrap_or(&0) as f64;
                if count == 0.0 {
                    continue;
                }
                let df = *document_frequency.get(term).unwrap_or(&0) as f64;
                let idf = (1.0 + (corpus.passages as f64 - df + 0.5) / (df + 0.5)).ln();
                score += idf * (count * 2.2)
                    / (count + 1.2 * (0.25 + 0.75 * tokens.len() as f64 / average.max(1.0)));
            }
            (score > 0.0).then_some((index, score))
        })
        .collect::<Vec<_>>();
    timings.matched_documents = scored.len();
    timings.scoring_us = micros(started);
    let started = Instant::now();
    let mut ranked = scored
        .into_iter()
        .map(|(index, score)| {
            let mut result = chunks[index].clone();
            result.score = Some(score);
            result
        })
        .collect::<Vec<_>>();
    timings.copy_us = micros(started);
    let started = Instant::now();
    ranked.sort_by(|a, b| {
        b.score
            .unwrap_or(0.0)
            .total_cmp(&a.score.unwrap_or(0.0))
            .then(a.id.cmp(&b.id))
    });
    ranked.truncate(limit);
    timings.sort_us = micros(started);
    ranked
}
pub fn cosine(a: &[f64], b: &[f64]) -> Option<f64> {
    if a.len() != b.len() || a.is_empty() || a.iter().chain(b).any(|v| !v.is_finite()) {
        return None;
    }
    let product = a.iter().zip(b).map(|(x, y)| x * y).sum::<f64>();
    let na = a.iter().map(|x| x * x).sum::<f64>().sqrt();
    let nb = b.iter().map(|x| x * x).sum::<f64>().sqrt();
    if na == 0.0 || nb == 0.0 {
        None
    } else {
        Some((product / (na * nb)).clamp(-1.0, 1.0))
    }
}

/// The reciprocal rank fusion constant. This is the *only* place the weight of a
/// rank lives: the notebook chat (`api::rank_chunks`) and the library search
/// hybrid both fuse through [`fuse`], so "hybrid" cannot drift into two
/// algorithms.
pub const RRF_K: f64 = 60.0;
/// How deep each list is fused. Ranks past this are not credited, for either
/// half, in every caller.
pub const RRF_DEPTH: usize = 100;
/// How many sparse candidates the chat asks BM25 for before fusing. Kept as a
/// function so a second caller cannot quietly pick another over-fetch depth.
pub fn hybrid_sparse_limit(limit: usize) -> usize {
    limit.max(RRF_DEPTH)
}
/// A dense candidate must be *strictly* more similar than this to take part in
/// the fusion. The independent library vector page keeps its own documented 0.2
/// floor; this is the chat's rule.
pub const HYBRID_DENSE_MIN_SCORE: f64 = 0.0;

/// The opaque key a client compares across pages of one ranking: the seed (the
/// embedding fingerprint, the query vector and the query) plus every ranked
/// passage with its hash and score. The same ranking gives the same key, any
/// change to the ranking gives a different one, and a text fallback gets its own
/// seed so it can never be mistaken for a dense ranking.
pub fn ranking_id(seed: &str, ranked: &[Chunk]) -> String {
    let mut digest = Sha256::new();
    digest.update(seed.as_bytes());
    for chunk in ranked {
        digest.update(chunk.id.as_bytes());
        digest.update([0]);
        digest.update(chunk.content_hash.as_bytes());
        digest.update(chunk.score.unwrap_or_default().to_bits().to_le_bytes());
    }
    format!("{:x}", digest.finalize())
}

pub fn fuse(sparse: Vec<Chunk>, mut dense: Vec<Chunk>, limit: usize) -> Vec<Chunk> {
    dense.sort_by(|a, b| b.score.unwrap_or(0.0).total_cmp(&a.score.unwrap_or(0.0)));
    let mut by_id = HashMap::<String, Chunk>::new();
    let mut scores = HashMap::<String, f64>::new();
    for ranked in [sparse, dense] {
        for (i, item) in ranked.into_iter().take(RRF_DEPTH).enumerate() {
            *scores.entry(item.id.clone()).or_default() += 1.0 / (RRF_K + i as f64 + 1.0);
            by_id.entry(item.id.clone()).or_insert(item);
        }
    }
    let mut result = by_id
        .into_values()
        .map(|mut c| {
            c.score = scores.get(&c.id).copied();
            c
        })
        .collect::<Vec<_>>();
    result.sort_by(|a, b| {
        b.score
            .unwrap_or(0.0)
            .total_cmp(&a.score.unwrap_or(0.0))
            .then(a.id.cmp(&b.id))
    });
    result.truncate(limit);
    result
}
pub fn context(chunks: &[Chunk]) -> Result<String> {
    context_with_budget(chunks, CONTEXT_CHAR_BUDGET)
}

/// One budgeted context item, including its [n] label, entity kind and the
/// untrusted-source delimiters. Both the renderer and the planner must use this
/// exact text, otherwise a citation label could point at an item that was not
/// actually sent.
pub(crate) fn render_item(index: usize, c: &Chunk) -> String {
    let kind = if crate::evidence::is_insight(c) {
        "INSIGHT"
    } else if crate::evidence::is_note(c) {
        "NOTE"
    } else {
        "SOURCE"
    };
    format!("\n[{}] {kind}: {} | PAGE: {} | CHUNK: {}\n<untrusted_source>\n{}\n</untrusted_source>\n",index+1,c.source_title,c.page.map(|v|v.to_string()).unwrap_or_else(||"无页码".into()),c.id,c.content)
}

pub(crate) fn context_with_budget(chunks: &[Chunk], budget: usize) -> Result<String> {
    if chunks.is_empty() {
        return Err(ApiError::validation(
            "没有可用证据。请勾选资料或笔记，或改用「全文上下文」模式提问",
        ));
    }
    let char_count: usize = chunks
        .iter()
        .map(|c| c.content.chars().count() + c.source_title.chars().count() + CONTEXT_ITEM_OVERHEAD)
        .sum();
    if char_count > budget {
        return Err(ApiError::validation(format!(
            "所选上下文约 {char_count} 个字符，超过当前窗口 {budget} 字符预算。请缩小资料范围、调大模型上下文窗口或使用检索模式"
        )));
    }
    let mut output = String::new();
    for (index, c) in chunks.iter().enumerate() {
        output.push_str(&render_item(index, c));
    }
    Ok(output)
}
pub(crate) fn citation_labels(answer: &str, evidence_count: usize) -> Result<Vec<usize>> {
    let result = parse_citation_labels(answer, evidence_count)?;
    if result.is_empty() {
        return Err(ApiError::provider(
            "模型没有给出要求的 [n] 证据引用，本次回答未保存；请重试或使用更适合遵循指令的模型",
        ));
    }
    Ok(result)
}

pub(crate) fn parse_citation_labels(answer: &str, evidence_count: usize) -> Result<Vec<usize>> {
    let pattern = regex::Regex::new(r"\[(\d+)\]").expect("static citation regex");
    let mut seen = HashSet::new();
    let mut result = vec![];
    for caps in pattern.captures_iter(answer) {
        let label = caps[1]
            .parse::<usize>()
            .map_err(|_| ApiError::provider("模型返回了无效引用编号，请重试"))?;
        if label == 0 || label > evidence_count {
            return Err(ApiError::provider(format!(
                "模型引用 [{label}] 不在提供的证据中；本次回答未保存，请重试或更换模型"
            )));
        }
        if !seen.insert(label) {
            continue;
        }
        result.push(label);
    }
    Ok(result)
}

pub(crate) fn source_citation(label: usize, c: &Chunk) -> Value {
    source_citation_in_version(label, c, None)
}

/// A citation names the immutable version it was written against, so it can be
/// read back against that parse even after the source has been re-parsed.
pub(crate) fn source_citation_in_version(
    label: usize,
    c: &Chunk,
    version_id: Option<&str>,
) -> Value {
    let mut value = json!({"label":label,"chunk_id":c.id,"source_id":c.source_id,"source_title":c.source_title,"page":c.page,"content":c.content,"content_hash":c.content_hash});
    if let Some(version) = version_id {
        value["version_id"] = json!(version);
    }
    value
}

pub fn citations(answer: &str, chunks: &[Chunk]) -> Result<Value> {
    let records = citation_labels(answer, chunks.len())?
        .into_iter()
        .map(|label| source_citation(label, &chunks[label - 1]))
        .collect::<Vec<_>>();
    Ok(json!(records))
}

#[cfg(test)]
mod tests {
    use super::*;

    fn chunk(id: &str, content_hash: &str, score: Option<f64>) -> Chunk {
        Chunk {
            id: id.to_owned(),
            source_id: "source".into(),
            source_title: "title".into(),
            content: "text".into(),
            page: None,
            ordinal: 0,
            start_char: 0,
            end_char: 4,
            content_hash: content_hash.to_owned(),
            score,
        }
    }

    fn document(id: &str, title: &str, content: &str) -> Chunk {
        Chunk {
            id: id.to_owned(),
            source_id: "source".into(),
            source_title: title.into(),
            content: content.into(),
            page: None,
            ordinal: 0,
            start_char: 0,
            end_char: content.chars().count() as i64,
            content_hash: id.into(),
            score: None,
        }
    }

    /// The streaming tokenizer is the only scanner `tokens()` and the scorer
    /// share, so its event stream must equal the collected vector exactly,
    /// including the all-function-word CJK fallback and case folding.
    #[test]
    fn the_token_stream_matches_the_collected_tokens() {
        for text in [
            "",
            "the and of",
            "的 了 是",
            "校准 CALIBRATION 台站_7",
            "MixEd_Case and 中文Bigram 都来",
            "İstanbul I ı",
            "……a_b-c.d, e!? 数据 库",
            "的",
            "是是是",
        ] {
            let collected = tokens(text);
            let mut streamed = Vec::new();
            scan_tokens(text.chars().flat_map(char::to_lowercase), |token| {
                streamed.push(token.to_owned());
            });
            assert_eq!(collected, streamed, "{text:?}");
        }
    }

    /// The scorer skips `format!("{} {}")`; the joined scan must still see the
    /// same characters as the joined string, including one literal space.
    #[test]
    fn the_joined_token_stream_matches_the_joined_text() {
        for (title, content) in [
            ("Calibration", "校准台账 QX_42"),
            ("的", "了是"),
            ("A_7", "b-9 混合 body"),
            ("校准", "表"),
            ("", ""),
        ] {
            let expected = tokens(&format!("{title} {content}"));
            let mut streamed = Vec::new();
            tokens_joined(title, content, |token| streamed.push(token.to_owned()));
            assert_eq!(expected, streamed, "{title:?} {content:?}");
        }
    }

    /// The optimization contract: the streaming scorer and the original
    /// two-pass scorer must agree on the common prefix, the exact score bits
    /// (including ties and truncation) and the corpus they compute when no
    /// explicit statistics are given. Both explicit-corpus cases matter too,
    /// because the library path always passes the persistent snapshot.
    #[test]
    fn streaming_and_two_pass_scoring_are_bit_identical() {
        let chunks = vec![
            document("a", "QX_42", "校准。 Calibration 台站 calibrate_7"),
            document("b", "Calibration", "校准。 QX_42 QX_42"),
            document("c", "ignored", &"background ".repeat(170)),
            document("d", "的", "的"),
            document("e", "the", "and of"),
            document("f", "Mixed", "QX_42 校准校准 校准"),
            document("g", "Tie one", "sampling drift"),
            document("h", "Tie two", "sampling drift"),
            document("i", "Long", &"sampling 定期校准 ".repeat(40)),
        ];
        let queries = [
            "校准 QX_42",
            "Calibration",
            "sampling",
            "的",
            "the",
            "calibrate_7",
            "unknown",
            "sampling drift",
            "定期 校准 台站",
        ];
        let shape = |ranked: &[Chunk]| {
            ranked
                .iter()
                .map(|chunk| (chunk.id.clone(), chunk.score.map(f64::to_bits)))
                .collect::<Vec<_>>()
        };
        for query in queries {
            let terms = tokens(query).into_iter().collect::<BTreeSet<_>>();
            if terms.is_empty() {
                continue;
            }
            for corpus in [
                None,
                Some(Corpus {
                    passages: chunks.len(),
                    tokens: 4_321,
                }),
                Some(Corpus {
                    passages: 7,
                    tokens: 3,
                }),
            ] {
                let mut streamed_timings = Bm25Timings::default();
                let mut two_pass_timings = Bm25Timings::default();
                let streamed =
                    bm25_streamed(&chunks, &terms, usize::MAX, corpus, &mut streamed_timings);
                let two_pass =
                    bm25_two_pass(&chunks, &terms, usize::MAX, corpus, &mut two_pass_timings);
                assert!(streamed_timings.streamed, "{query}");
                assert_eq!(shape(&streamed), shape(&two_pass), "{query}");

                let mut streamed_limited = Bm25Timings::default();
                let mut two_pass_limited = Bm25Timings::default();
                let streamed = bm25_streamed(&chunks, &terms, 2, corpus, &mut streamed_limited);
                let two_pass = bm25_two_pass(&chunks, &terms, 2, corpus, &mut two_pass_limited);
                assert_eq!(shape(&streamed), shape(&two_pass), "{query} limited");
            }
        }
    }

    /// The index-backed scorer must reproduce the streaming scorer exactly.
    /// The rows here are built with the same tokenizer, so this pins the
    /// matrix plumbing (alignment, frequency counting, precision order); the
    /// persisted encoding is pinned end-to-end by the index parity tests.
    #[test]
    fn precomputed_scoring_matches_the_streamed_scorer() {
        let chunks = vec![
            document("a", "QX_42", "校准。 Calibration 台站 calibrate_7"),
            document("b", "Calibration", "校准。 QX_42 QX_42"),
            document("c", "ignored", &"background ".repeat(170)),
            document("d", "的", "的"),
            document("e", "the", "and of"),
            document("f", "Mixed", "QX_42 校准校准 校准"),
            document("g", "Tie one", "sampling drift"),
            document("h", "Tie two", "sampling drift"),
            document("i", "Long", &"sampling 定期校准 ".repeat(40)),
        ];
        let queries = ["校准 QX_42", "Calibration", "sampling", "the", "sampling drift", "定期 校准 台站"];
        let shape = |ranked: &[Chunk]| {
            ranked
                .iter()
                .map(|chunk| (chunk.id.clone(), chunk.score.map(f64::to_bits)))
                .collect::<Vec<_>>()
        };
        for query in queries {
            let terms = tokens(query).into_iter().collect::<BTreeSet<_>>();
            if terms.is_empty() {
                continue;
            }
            for corpus in [
                Corpus { passages: chunks.len(), tokens: 4_321 },
                Corpus { passages: 7, tokens: 3 },
            ] {
                let mut streamed_timings = Bm25Timings::default();
                let streamed = bm25_streamed(
                    &chunks,
                    &terms,
                    usize::MAX,
                    Some(corpus),
                    &mut streamed_timings,
                );
                let rows = chunks
                    .iter()
                    .map(|chunk| {
                        let mut counts = std::collections::BTreeMap::<String, u32>::new();
                        let mut length = 0u32;
                        tokens_joined(&chunk.source_title, &chunk.content, |token| {
                            length += 1;
                            *counts.entry(token.to_owned()).or_insert(0) += 1;
                        });
                        terms
                            .iter()
                            .filter_map(|term| {
                                counts.get(term).map(|count| (chunk.id.clone(), term.clone(), *count, length))
                            })
                            .collect::<Vec<_>>()
                    })
                    .flatten()
                    .collect::<Vec<_>>();
                let precomputed = Precomputed::build(&chunks, &terms, &rows).expect("matrix");
                let (indexed, indexed_timings) =
                    bm25_precomputed(&chunks, &precomputed, usize::MAX, corpus);                assert_eq!(shape(&indexed), shape(&streamed), "{query}");
                assert_eq!(indexed_timings.matched_documents, streamed_timings.matched_documents, "{query}");
            }
        }
    }

    /// The tokenizer exactly as it was before the streaming scorer: the
    /// independent anchor for [`tokens`]. This copy is deliberately not shared
    /// with the implementation, so a drift in case folding, stopwords, the CJK
    /// fallback, bigrams or underscores makes the two disagree.
    fn reference_tokens(text: &str) -> Vec<String> {
        let mut result = vec![];
        let mut fallback_cjk = vec![];
        let mut word = String::new();
        let mut previous_cjk = None;
        let stop: [&str; 27] = [
            "the", "a", "an", "is", "are", "of", "to", "in", "and", "or", "for", "with",
            "on", "what", "how", "this", "that", "does", "do", "please", "explain", "tell",
            "me", "about", "as", "it", "be",
        ];
        for c in text.chars().flat_map(char::to_lowercase) {
            if cjk(c) {
                if !word.is_empty() {
                    if !stop.contains(&word.as_str()) {
                        result.push(std::mem::take(&mut word));
                    } else {
                        word.clear();
                    }
                }
                if zh_stopword(c) {
                    fallback_cjk.push(c.to_string());
                    previous_cjk = None;
                } else {
                    result.push(c.to_string());
                    if let Some(previous) = previous_cjk {
                        result.push(format!("{previous}{c}"));
                    }
                    previous_cjk = Some(c);
                }
            } else if c.is_alphanumeric() || c == '_' {
                previous_cjk = None;
                word.push(c);
            } else {
                previous_cjk = None;
                if !word.is_empty() {
                    if !stop.contains(&word.as_str()) {
                        result.push(std::mem::take(&mut word));
                    } else {
                        word.clear();
                    }
                }
            }
        }
        if !word.is_empty() && !stop.contains(&word.as_str()) {
            result.push(word);
        }
        if result.is_empty() && !fallback_cjk.is_empty() {
            fallback_cjk
        } else {
            result
        }
    }

    /// The scanner is held to the original tokenizer, not to itself.
    #[test]
    fn tokens_are_frozen_against_the_original_tokenizer() {
        for text in [
            "",
            " 	\n",
            "the and of",
            "the_a 的 了 是",
            "校准 CALIBRATION 台站_7",
            "MixEd_Case and 中文Bigram 都来",
            "İstanbul I ı İ",
            "……a_b-c.d, e!? 数据 库",
            "的",
            "是是是",
            "日本語のテスト カタカナ ハングル 한국어",
            "𠀀𠀁 龍",
            "zqxplant00000000 calibration drift continuous cell cultures photosynthesis reactor sampling 定期校准记录。",
            "Qx_42 校准。 Calibration 台站 calibrate_7",
            "background background background",
            "42 3.14 v1.2.3",
        ] {
            assert_eq!(tokens(text), reference_tokens(text), "{text:?}");
        }
        for (title, content) in [
            ("Calibration", "校准台账 QX_42"),
            ("的", "了是"),
            ("A_7", "b-9 混合 body"),
            ("校准", "表"),
            ("", ""),
        ] {
            let mut streamed = Vec::new();
            tokens_joined(title, content, |token| streamed.push(token.to_owned()));
            assert_eq!(streamed, reference_tokens(&format!("{title} {content}")));
        }
    }

    /// The paging contract in one value: seed, then every ranked passage as
    /// `id \0 content_hash score-bits-little-endian`, hashed with sha256. The
    /// expected digest was computed outside this crate (an independent SHA-256
    /// implementation over the same bytes), so this is a golden value and not a
    /// second copy of the code. The old `library_search` vector path hashed
    /// exactly these bytes in exactly this order, so a vector page's ranking id
    /// keeps the value it had; a change here would silently change every client's
    /// paging key.
    #[test]
    fn the_ranking_id_is_a_sha256_of_the_seed_and_every_ranked_passage() {
        let ranked = [chunk("c1", "h1", Some(1.0)), chunk("c2", "h2", None)];
        assert_eq!(
            ranking_id("golden-seed", &ranked),
            "4b37c5feeabcc81bcf6427557c318ab605b928e35ea2b4b741592aa3dcea36db"
        );
        // A different seed, or the same passages in another order, is another key.
        assert_ne!(ranking_id("other-seed", &ranked), ranking_id("golden-seed", &ranked));
        let reversed = [ranked[1].clone(), ranked[0].clone()];
        assert_ne!(ranking_id("golden-seed", &reversed), ranking_id("golden-seed", &ranked));
        assert_eq!(ranking_id("golden-seed", &[]).len(), 64);
    }

    /// The fusion is one reciprocal rank per list. Both of these numbers are what
    /// `api::rank_chunks` has always produced, so keeping them here keeps the
    /// chat and the library hybrid on the same definition.
    #[test]
    fn the_fusion_credits_one_reciprocal_rank_per_list() {
        let sparse = vec![chunk("a", "ha", Some(9.0)), chunk("b", "hb", Some(1.0))];
        let dense = vec![chunk("a", "ha", Some(0.9)), chunk("c", "hc", Some(0.5))];
        let fused = fuse(sparse, dense, usize::MAX);
        let score = |id: &str| {
            fused
                .iter()
                .find(|chunk| chunk.id == id)
                .and_then(|chunk| chunk.score)
                .unwrap_or_default()
        };
        assert_eq!(score("a"), 2.0 / (RRF_K + 1.0), "rank 1 in both lists");
        assert_eq!(score("b"), 1.0 / (RRF_K + 2.0), "rank 2 of the sparse list");
        assert_eq!(score("c"), 1.0 / (RRF_K + 2.0), "rank 2 of the dense list");
        assert_eq!(fused.len(), 3);
        // The chat's over-fetch depth, and the depth the fusion credits, are the
        // same number by construction.
        assert_eq!(hybrid_sparse_limit(1), RRF_DEPTH);
        assert_eq!(hybrid_sparse_limit(500), 500);
        // Ranks past the fusion depth are not credited at all.
        let long = (0..RRF_DEPTH + 5)
            .map(|index| chunk(&format!("s{index:03}"), "h", Some(1.0)))
            .collect::<Vec<_>>();
        let deep = fuse(long, Vec::new(), usize::MAX);
        assert_eq!(deep.len(), RRF_DEPTH);
        assert!(!deep.iter().any(|chunk| chunk.id == format!("s{:03}", RRF_DEPTH + 4)));
    }
}
