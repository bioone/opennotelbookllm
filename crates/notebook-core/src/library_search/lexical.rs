//! Library text search can skip nonmatching records. The scoped ranking is
//! built before any body is read: the persisted postings supply the term
//! frequencies, `lexical_documents` supplies the lengths, `owner_stats`
//! supplies the corpus, and only the requested page of bodies is fetched from
//! `chunks`. A note in scope no longer disables that path; a matching note is
//! re-tokenized because its index row is record-level, not passage-level.
use super::{
    Candidates, Options, Prepared, SqlCounters, checked_scope, kind_of, kind_rank,
};
use crate::{
    ApiError, AppState, Result,
    record_index::Kind,
    retrieval::{self, lexical_index, owner_stats, topk},
    store,
};
use rusqlite::{Connection, params};
use serde_json::{Value, json};
use std::collections::{BTreeSet, HashMap, HashSet};

#[derive(Default)]
pub(super) struct LexicalRead {
    pub snapshot: Option<lexical_index::Snapshot>,
    /// Rows tokenized by this request's foreground maintenance batches.
    pub maintenance_rows: usize,
    /// The historical plan name: the scope-wide (broad) ranking keeps
    /// `scope_scan`, a term-filtered ranking reports `postings`.
    scope_scan: bool,
    pub(super) scored_from_index: bool,
    /// Explicit degradation state: ready, building, pending, cancelled,
    /// failed, unavailable.
    index_state: &'static str,
    /// The BM25 breakdown of the index-path ranking, measured where it ran
    /// (inside the read phase). Reported by the receipt like any other run.
    pub bm25: retrieval::Bm25Timings,
    /// Body bytes materialized by the index path (page chunks plus the
    /// matching note/insight bodies re-tokenized for scoring).
    pub body_bytes: u64,
    committed_batches: usize,
    fallback: Option<&'static str>,
}

impl LexicalRead {
    pub fn receipt(&self) -> Value {
        match &self.snapshot {
            Some(snapshot) => json!({
                "path":if self.scope_scan { "scope_scan" } else { "postings" },
                "index_state":self.index_state,
                "generation":snapshot.generation,
                "corpus_passages":snapshot.corpus.passages,
                "corpus_tokens":snapshot.corpus.tokens,
                "metadata_records":snapshot.documents,
                "maintenance_rows":self.maintenance_rows,
                "committed_batches":self.committed_batches,
                "scored_from_index":self.scored_from_index,
            }),
            None if self.fallback.is_some() => json!({
                "path":"scan", "fallback":self.fallback, "index_state":self.index_state,
                "maintenance_rows":self.maintenance_rows,
                "committed_batches":self.committed_batches,
                "scored_from_index":false,
            }),
            None => Value::Null,
        }
    }
}

/// A clean index requires only readers. A writer can change the scope after
/// this check, so we verify cleanliness again in the ranking snapshot.
pub(super) async fn prepare(
    state: &AppState,
    options: &Options,
) -> Option<lexical_index::Maintenance> {
    let notebooks = options.notebooks.clone();
    let kinds = options.kinds.clone();
    let (dirty, background, selection) = state
        .db_read(move |db| {
            let selection = checked_scope(db, &notebooks)?;
            let dirty = lexical_index::pending(db, selection.as_deref(), &kinds)?;
            let background = dirty && lexical_index::large(db, selection.as_deref(), &kinds)?;
            Ok((dirty, background, selection))
        })
        .await
        .ok()?;
    let mut progress = lexical_index::Maintenance::start(true);
    if background
        || (dirty
            && state
                .lexical_build
                .load(std::sync::atomic::Ordering::Acquire))
    {
        lexical_index::schedule(state, selection, options.kinds.clone(), true);
        progress.background = true;
        return Some(progress);
    }
    while dirty && !progress.done() {
        let notebooks = options.notebooks.clone();
        let kinds = options.kinds.clone();
        let mut next = progress;
        match state
            .db(move |db| {
                let selection = checked_scope(db, &notebooks)?;
                if let Err(error) =
                    lexical_index::refresh_batch(db, selection.as_deref(), &kinds, &mut next)
                {
                    next.failed = true;
                    let _ =
                        lexical_index::record_failure(db, &format!("词法索引维护失败：{error}"));
                }
                Ok(next)
            })
            .await
        {
            Ok(next) => progress = next,
            Err(_) => progress.failed = true,
        }
        // Returning from db() releases both the SQLite transaction and the
        // shared writer mutex so ordinary saves can run before the next batch.
        if !progress.done() {
            tokio::task::yield_now().await;
        }
    }
    Some(progress)
}

/// The scoped text candidates. A ready index ranks from the postings and only
/// reads the requested page of bodies; every other state degrades explicitly
/// to the exhaustive scan and reports why.
pub(super) fn load(
    db: &Connection,
    options: &Options,
    selection: Option<&str>,
    query: &str,
    maintenance: Option<lexical_index::Maintenance>,
) -> Result<Candidates> {
    let (fallback, index_state) = if maintenance.is_some_and(|p| p.background) {
        ("background_build", "building")
    } else if maintenance.is_some_and(|p| p.cancelled) {
        ("maintenance_cancelled", "cancelled")
    } else if let Some(progress) = maintenance.filter(|p| !p.failed) {
        match indexed(db, options, selection, query) {
            Ok(Some(mut candidates)) => {
                candidates.lexical.maintenance_rows = progress.rows;
                candidates.lexical.committed_batches = progress.committed_batches;
                return Ok(candidates);
            }
            Ok(None) => ("pending_changes", "pending"),
            Err(_) => ("index_unavailable", "unavailable"),
        }
    } else {
        ("maintenance_failed", "failed")
    };
    let mut candidates = Candidates::load(db, options, selection)?;
    candidates.lexical.fallback = Some(fallback);
    candidates.lexical.index_state = index_state;
    candidates.lexical.maintenance_rows = maintenance.unwrap_or_default().rows;
    candidates.lexical.committed_batches = maintenance.unwrap_or_default().committed_batches;
    Ok(candidates)
}

/// Rank from the persisted postings, then fetch only the page bodies.
///
/// The candidate set and the corpus statistics must belong to one snapshot;
/// the caller already holds the read transaction. Scores are produced by the
/// shared `bm25_precomputed` matrix so they are bit-identical to the
/// exhaustive scorer: the same term order, the same f64 operations and the
/// same tie-break (`score` descending, then passage id).
fn indexed(
    db: &Connection,
    options: &Options,
    selection: Option<&str>,
    query: &str,
) -> Result<Option<Candidates>> {
    if lexical_index::pending(db, selection, &options.kinds)? {
        return Ok(None);
    }
    let term_set = retrieval::tokens(query).into_iter().collect::<BTreeSet<_>>();
    let terms = serde_json::to_string(&term_set)?;
    let stats = owner_stats::scoped(db, &options.kinds, selection)?;
    let snapshot = lexical_index::Snapshot {
        generation: db.query_row(
            "SELECT generation FROM lexical_meta WHERE id=1",
            [],
            |row| row.get(0),
        )?,
        corpus: stats.corpus(),
        documents: usize::try_from(stats.records).unwrap_or(usize::MAX),
    };
    let mut candidates = Candidates::default();
    candidates.lexical.snapshot = Some(snapshot);
    candidates.lexical.index_state = "ready";
    if term_set.is_empty() {
        // No term to rank: the exhaustive scorer would also return nothing.
        return Ok(Some(candidates));
    }
    candidates.lexical.scored_from_index = true;

    // Source chunks are one passage per record, so their persisted term
    // frequencies and lengths can score them without any body.
    let source = if options.kinds.contains(&Kind::Source) {
        source_postings(db, selection, &terms, &term_set)?
    } else {
        SourcePostings::default()
    };
    // Notes and insights are split into passages after indexing, so their
    // index row is record-level and cannot score a specific passage. Only the
    // records that match a query term are read and re-tokenized here.
    let mut narrow = options.clone();
    narrow.kinds = options
        .kinds
        .iter()
        .copied()
        .filter(|kind| *kind != Kind::Source)
        .collect();
    let notes = if narrow.kinds.is_empty() {
        Candidates::default()
    } else {
        Candidates::load_filtered(db, &narrow, selection, Some(&terms))?
    };
    candidates.counts.notes += notes.counts.notes;
    candidates.counts.insights += notes.counts.insights;
    candidates.lexical.body_bytes += notes
        .chunks
        .iter()
        .map(|chunk| chunk.content.len() as u64)
        .sum::<u64>();

    // The page needs `offset + limit` records at most; a bounded heap keeps
    // that window no matter how many passages matched.
    let total = source.records + notes.counts.notes + notes.counts.insights;
    if total == 0 {
        return Ok(Some(candidates));
    }
    if options.offset >= total {
        // The requested page is beyond the ranking: no body is needed.
        candidates.prepared = Some(Prepared { records: Vec::new(), total, ranked: 0 });
        return Ok(Some(candidates));
    }

    let mut combined = source.chunks;
    let mut rows = source.rows;
    for chunk in &notes.chunks {
        let tokens = retrieval::tokens(&format!("{} {}", chunk.source_title, chunk.content));
        if tokens.is_empty() {
            continue;
        }
        let mut counts = HashMap::<&str, u32>::new();
        for token in &tokens {
            if term_set.contains(token) {
                *counts.entry(token.as_str()).or_insert(0) += 1;
            }
        }
        for (term, count) in counts {
            rows.push((chunk.id.clone(), term.to_owned(), count, tokens.len() as u32));
        }
    }
    combined.extend(notes.chunks);
    candidates.notebook_by_note = notes.notebook_by_note;
    candidates.source_by_insight = notes.source_by_insight;

    // A query with more than the shared flat-matrix budget keeps the
    // exhaustive scorer over the matching bodies; the whole scope is never
    // loaded just to answer one page.
    let Some(matrix) = retrieval::Precomputed::build(&combined, &term_set, &rows) else {
        let mut fallback = Candidates::load_filtered(db, options, selection, Some(&terms))?;
        fallback.lexical.snapshot = candidates.lexical.snapshot;
        fallback.lexical.index_state = "ready";
        fallback.lexical.scope_scan = false;
        return Ok(Some(fallback));
    };
    let (ranked, bm25) = retrieval::bm25_precomputed(&combined, &matrix, usize::MAX, stats.corpus());
    candidates.lexical.bm25 = bm25;
    let ranked_scored = ranked.len();
    let mut kept = topk::TopK::new(options.offset.saturating_add(options.limit).min(total));
    let mut seen = HashSet::<(Kind, String)>::new();
    // The list is in page order already, so a record's first passage is its
    // best passage; later passages of the same record cannot outrank it.
    for chunk in ranked {
        let kind = kind_of(&chunk);
        if seen.insert((kind, chunk.source_id.clone())) {
            kept.push(topk::Entry {
                key: chunk.id.clone(),
                score: chunk.score.unwrap_or_default(),
                tie: (kind_rank(kind), chunk.source_id.clone()),
                value: chunk,
            });
        }
    }
    let mut records = kept
        .into_sorted()
        .into_iter()
        .map(|entry| {
            // The kept key names the passage that was scored; paging the
            // wrong passage because of a future ranking change is not silent.
            debug_assert_eq!(entry.key, entry.value.id);
            (kind_of(&entry.value), entry.value)
        })
        .collect::<Vec<_>>();

    // Fetch the bodies of the requested page only; every other record keeps
    // its id, score and grouping.
    let start = options.offset.min(records.len());
    let end = options
        .offset
        .saturating_add(options.limit)
        .min(records.len());
    let ids = records[start..end]
        .iter()
        .filter(|(kind, _)| *kind == Kind::Source)
        .map(|(_, chunk)| chunk.id.clone())
        .collect::<Vec<_>>();
    if !ids.is_empty() {
        let mut fetched = HashMap::<String, retrieval::Chunk>::new();
        {
            let mut stmt = db.prepare(&format!(
                "{} WHERE c.id IN (SELECT value FROM json_each(?1))",
                store::CHUNK_SELECT
            ))?;
            let before = SqlCounters::before(&stmt);
            {
                let mut query_rows = stmt.query(params![serde_json::to_string(&ids)?])?;
                while let Some(row) = query_rows.next()? {
                    let chunk = store::chunk_row(row)?;
                    fetched.insert(chunk.id.clone(), chunk);
                }
            }
            before.add_to(&stmt, &mut candidates.counts);
        }
        candidates.counts.chunks += fetched.len();
        candidates.lexical.body_bytes += fetched
            .values()
            .map(|chunk| chunk.content.len() as u64)
            .sum::<u64>();
        for (kind, chunk) in records[start..end].iter_mut() {
            if *kind == Kind::Source
                && let Some(hydrated) = fetched.get(&chunk.id)
            {
                let score = chunk.score;
                *chunk = hydrated.clone();
                chunk.score = score;
            }
        }
    }
    candidates.prepared = Some(Prepared { records, total, ranked: ranked_scored });

    let matched = source.matched + notes.counts.notes + notes.counts.insights;
    candidates.lexical.scope_scan = broad(stats.records, matched);
    Ok(Some(candidates))
}

/// The broad-match plan name: the same ratio the pre-index implementation
/// used, now only reported in the receipt because both plans rank identically.
fn broad(documents: u64, matched: usize) -> bool {
    let documents = usize::try_from(documents).unwrap_or(usize::MAX);
    documents >= 512 && matched >= documents - documents / 5
}

struct SourcePostings {
    /// One lightweight chunk per matching source chunk; bodies are fetched
    /// later, only for the page.
    chunks: Vec<retrieval::Chunk>,
    /// `(record id, term, frequency, tokens)` rows for the shared matrix.
    rows: Vec<(String, String, u32, u32)>,
    /// Matching source chunks (documents) in scope.
    matched: usize,
    /// Distinct matching sources (records).
    records: usize,
}

impl Default for SourcePostings {
    fn default() -> Self {
        Self { chunks: Vec::new(), rows: Vec::new(), matched: 0, records: 0 }
    }
}

/// Read the query terms' source postings and the metadata of the documents
/// they name. Nothing here touches `chunks.content`.
fn source_postings(
    db: &Connection,
    selection: Option<&str>,
    terms: &str,
    term_set: &BTreeSet<String>,
) -> Result<SourcePostings> {
    if term_set.is_empty() {
        return Ok(SourcePostings::default());
    }
    let mut postings = Vec::<(String, Vec<i64>, Vec<u32>)>::new();
    {
        let mut stmt = db.prepare(
            "SELECT term,batch,docs,freqs FROM lexical_terms
             WHERE kind='source' AND term IN (SELECT value FROM json_each(?1))",
        )?;
        let mut rows = stmt.query(params![terms])?;
        while let Some(row) = rows.next()? {
            let term: String = row.get(0)?;
            let batch: i64 = row.get(1)?;
            let numbers = serde_json::from_str::<Vec<i64>>(&row.get::<_, String>(2)?)?;
            let counts = serde_json::from_str::<Vec<u32>>(&row.get::<_, String>(3)?)?;
            // A short or zeroed frequency array would silently mis-score (the
            // scorer zips the two arrays). Fall back to the exhaustive pass
            // and mark the batch for rebuild instead of trusting it.
            if numbers.len() != counts.len() || counts.contains(&0) {
                owner_stats::invalidate_batch(db, Kind::Source, batch)?;
                return Err(ApiError::internal("词法索引词频数组损坏"));
            }
            postings.push((term, numbers, counts));
        }
    }
    if postings.is_empty() {
        return Ok(SourcePostings::default());
    }
    // The postings are corpus-wide. When most of the scope matches, one scoped
    // scan is cheaper than one primary-key probe per matched document; a rare
    // term keeps the point lookups (and pays for the deduplicated id set).
    let pairs = postings.iter().map(|(_, numbers, _)| numbers.len()).sum::<usize>();
    let scope_records = owner_stats::scope(db, Kind::Source, selection)?.records as usize;
    let metadata = if pairs.saturating_mul(2) >= scope_records {
        metadata_by_scope(db, selection)?
    } else {
        let mut unique = HashSet::with_capacity(pairs);
        for (_, numbers, _) in &postings {
            unique.extend(numbers.iter().copied());
        }
        metadata_by_document(db, selection, &unique)?
    };

    // Keep only documents that actually appear in the postings: with a scoped
    // scan the table also contains documents without a query term.
    let mut matched = BTreeSet::<i64>::new();
    let mut rows = Vec::new();
    for (term, numbers, counts) in postings {
        for (number, count) in numbers.into_iter().zip(counts) {
            if let Some((record, _, tokens)) = metadata.get(&number) {
                matched.insert(number);
                rows.push((record.clone(), term.clone(), count, *tokens));
            }
        }
    }
    let mut sources = HashSet::<&str>::new();
    let mut chunks = Vec::with_capacity(matched.len());
    for number in &matched {
        if let Some((record, owner, _)) = metadata.get(number) {
            sources.insert(owner.as_str());
            chunks.push(retrieval::Chunk {
                id: record.clone(),
                source_id: owner.clone(),
                source_title: String::new(),
                content: String::new(),
                page: None,
                ordinal: 0,
                start_char: 0,
                end_char: 0,
                content_hash: String::new(),
                score: None,
            });
        }
    }
    Ok(SourcePostings {
        chunks,
        rows,
        matched: matched.len(),
        records: sources.len(),
    })
}

/// One scoped scan of the source metadata. Used when the match set is broad
/// relative to the scope, so a primary-key probe per match would do more work.
fn metadata_by_scope(
    db: &Connection,
    selection: Option<&str>,
) -> Result<HashMap<i64, (String, String, u32)>> {
    let sql = format!(
        "SELECT doc,record_id,owner_id,tokens FROM lexical_documents
         WHERE kind='source' AND {}",
        lexical_index::scope(Kind::Source, selection)
    );
    let mut stmt = db.prepare(&sql)?;
    let mut rows = match selection {
        Some(selection) => stmt.query(params![selection])?,
        None => stmt.query([])?,
    };
    let mut metadata = HashMap::new();
    while let Some(row) = rows.next()? {
        let record: String = row.get(1)?;
        let owner: String = row.get(2)?;
        let tokens = row.get::<_, i64>(3)?.max(0) as u32;
        metadata.insert(row.get(0)?, (record, owner, tokens));
    }
    Ok(metadata)
}

/// Point lookups for a rare match set, restricted to the live scope in Rust.
fn metadata_by_document(
    db: &Connection,
    selection: Option<&str>,
    matched: &HashSet<i64>,
) -> Result<HashMap<i64, (String, String, u32)>> {
    let owners = in_scope_owners(db, selection)?;
    let mut metadata = HashMap::with_capacity(matched.len());
    let mut stmt = db.prepare(
        "SELECT doc,record_id,owner_id,tokens FROM lexical_documents
         WHERE kind='source' AND doc IN (SELECT value FROM json_each(?1))",
    )?;
    let mut rows = stmt.query(params![serde_json::to_string(matched)?])?;
    while let Some(row) = rows.next()? {
        let owner: String = row.get(2)?;
        if !owners.contains(&owner) {
            continue;
        }
        let record: String = row.get(1)?;
        let tokens = row.get::<_, i64>(3)?.max(0) as u32;
        metadata.insert(row.get(0)?, (record, owner, tokens));
    }
    Ok(metadata)
}

/// The source owners a search may read: the ready sources, restricted to the
/// selected notebooks. Resolved once here instead of as a correlated predicate
/// in the per-document lookup.
fn in_scope_owners(db: &Connection, selection: Option<&str>) -> Result<HashSet<String>> {
    let mut owners = HashSet::new();
    if let Some(selection) = selection {
        let mut stmt = db.prepare(
            "SELECT ns.source_id FROM notebook_sources ns JOIN sources s ON s.id=ns.source_id
             WHERE s.status='ready' AND ns.notebook_id IN (SELECT value FROM json_each(?1))",
        )?;
        let mut rows = stmt.query(params![selection])?;
        while let Some(row) = rows.next()? {
            owners.insert(row.get(0)?);
        }
    } else {
        let mut stmt = db.prepare("SELECT id FROM sources WHERE status='ready'")?;
        let mut rows = stmt.query([])?;
        while let Some(row) = rows.next()? {
            owners.insert(row.get(0)?);
        }
    }
    Ok(owners)
}

/// Bind query terms as data. SQLite intersects matching IDs with the same
/// source/notebook predicates as the exhaustive search before returning text.
pub(super) fn filter(kind: Kind, terms: Option<&str>) -> String {
    if terms.is_none() {
        return String::new();
    }
    let key = match kind {
        Kind::Source => "c.id",
        Kind::Note => "notes.id",
        Kind::Insight => "i.id",
    };
    // Pin the join order so SQLite probes the term index first. Otherwise
    // its estimate for json_each can cause a scan of every document ID.
    format!(
        " AND {key} IN (
             SELECT d.record_id FROM lexical_terms t
             CROSS JOIN json_each(t.docs) j
             CROSS JOIN lexical_documents d ON d.doc=j.value AND d.batch=t.batch AND d.kind=t.kind
             WHERE t.kind='{}' AND t.term IN (SELECT value FROM json_each(?2)))",
        kind.name()
    )
}

pub(super) fn rows<'a>(
    stmt: &'a mut rusqlite::Statement<'_>,
    selection: Option<&str>,
    terms: Option<&str>,
) -> rusqlite::Result<rusqlite::Rows<'a>> {
    match terms {
        Some(terms) => stmt.query(params![selection, terms]),
        None => stmt.query([selection]),
    }
}
