//! Library text search can skip nonmatching records. Dense fusion still
//! needs the complete baseline candidate order for its tie-breaking rules.
use super::{Candidates, Counts, Options, SqlCounters, checked_scope};
use crate::{
    ApiError, AppState, Result,
    record_index::Kind,
    retrieval::{self, lexical_index},
};
use rusqlite::{Connection, params};
use serde_json::{Value, json};
use std::collections::{BTreeSet, HashMap, HashSet};

#[derive(Default)]
pub(super) struct LexicalRead {
    pub snapshot: Option<lexical_index::Snapshot>,
    /// Term frequencies and document lengths read from the ready index. When
    /// present the sparse ranking scores without re-tokenizing any body.
    pub precomputed: Option<retrieval::Precomputed>,
    pub maintenance_rows: usize,
    scope_scan: bool,
    committed_batches: usize,
    fallback: Option<&'static str>,
}

impl LexicalRead {
    pub fn receipt(&self) -> Value {
        match &self.snapshot {
            Some(snapshot) => json!({
                "path":if self.scope_scan { "scope_scan" } else { "postings" }, "generation":snapshot.generation,
                "corpus_passages":snapshot.corpus.passages, "corpus_tokens":snapshot.corpus.tokens,
                "metadata_records":snapshot.documents, "maintenance_rows":self.maintenance_rows,
                "committed_batches":self.committed_batches,
                "scored_from_index":self.precomputed.is_some(),
            }),
            None if self.fallback.is_some() => json!({
                "path":"scan", "fallback":self.fallback, "maintenance_rows":self.maintenance_rows,
                "committed_batches":self.committed_batches,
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

pub(super) fn load(
    db: &Connection,
    options: &Options,
    selection: Option<&str>,
    query: &str,
    maintenance: Option<lexical_index::Maintenance>,
) -> Result<Candidates> {
    let fallback = if maintenance.is_some_and(|p| p.background) {
        "background_build"
    } else if maintenance.is_some_and(|p| p.cancelled) {
        "maintenance_cancelled"
    } else if let Some(progress) = maintenance.filter(|p| !p.failed) {
        match indexed(db, options, selection, query) {
            Ok(Some(mut candidates)) => {
                candidates.lexical.maintenance_rows = progress.rows;
                candidates.lexical.committed_batches = progress.committed_batches;
                return Ok(candidates);
            }
            Ok(None) => "pending_changes",
            Err(_) => "index_unavailable",
        }
    } else {
        "maintenance_failed"
    };
    let mut candidates = Candidates::load(db, options, selection)?;
    candidates.lexical.fallback = Some(fallback);
    candidates.lexical.maintenance_rows = maintenance.unwrap_or_default().rows;
    candidates.lexical.committed_batches = maintenance.unwrap_or_default().committed_batches;
    Ok(candidates)
}

fn indexed(
    db: &Connection,
    options: &Options,
    selection: Option<&str>,
    query: &str,
) -> Result<Option<Candidates>> {
    if lexical_index::pending(db, selection, &options.kinds)? {
        return Ok(None);
    }
    let term_set = retrieval::tokens(query)
        .into_iter()
        .collect::<BTreeSet<_>>();
    let terms = serde_json::to_string(&term_set)?;
    let mut counters = Counts::default();
    let mut snapshot = lexical_index::Snapshot {
        generation: db.query_row(
            "SELECT generation FROM lexical_meta WHERE id=1",
            [],
            |row| row.get(0),
        )?,
        ..Default::default()
    };
    for &kind in &options.kinds {
        let mut stmt = db.prepare(&lexical_index::stats_sql(kind, selection))?;
        let before = SqlCounters::before(&stmt);
        let (documents, passages, tokens): (i64, i64, i64) = stmt
            .query_row(params![selection, kind.name()], |row| {
                Ok((row.get(0)?, row.get(1)?, row.get(2)?))
            })?;
        before.add_to(&stmt, &mut counters);
        let count =
            |value| usize::try_from(value).map_err(|_| ApiError::internal("词法索引计数无效"));
        snapshot.documents += count(documents)?;
        snapshot.corpus.passages += count(passages)?;
        snapshot.corpus.tokens += count(tokens)?;
    }
    let broad = broad_match(
        db,
        options,
        selection,
        &terms,
        snapshot.documents,
        &mut counters,
    )?;
    let mut candidates = if broad {
        Candidates::load(db, options, selection)?
    } else {
        Candidates::load_filtered(db, options, selection, Some(&terms))?
    };
    candidates.counts.sql_vm_steps += counters.sql_vm_steps;
    candidates.counts.sql_statement_runs += counters.sql_statement_runs;
    candidates.lexical.scope_scan = broad;
    if snapshot.corpus.passages < candidates.chunks.len() {
        return Err(ApiError::internal("词法索引文档统计不完整"));
    }
    // Source chunks are the one kind whose index row is the passage itself, so
    // persisted frequencies can replace re-tokenization exactly; notes and
    // insights are split into passages after indexing, so any loaded
    // note/insight row falls back to the exhaustive scorer.
    //
    // The postings are stored per (term, batch) over the whole cache, so
    // reading one term costs its corpus-wide match set. That is only cheaper
    // than tokenizing the candidates when those candidates are themselves the
    // whole library (`broad` and no notebook selection). A narrow scope or a
    // rare marker keeps the exhaustive scorer, where the candidate set is the
    // cheap side.
    if broad
        && selection.is_none()
        && options.kinds.contains(&Kind::Source)
        && candidates.counts.notes == 0
        && candidates.counts.insights == 0
        && !term_set.is_empty()
    {
        let rows = indexed_frequencies(db, selection, &terms)?;
        candidates.lexical.precomputed = retrieval::Precomputed::build(
            &candidates.chunks,
            &term_set,
            &rows,
        );
    }
    candidates.lexical.snapshot = Some(snapshot);
    Ok(Some(candidates))
}

/// Term frequencies and document lengths for the query terms, from the same
/// in-scope postings the candidate filter reads. One row per (document, term);
/// a document without a query term contributes nothing and is dropped by the
/// scorer exactly as the exhaustive pass drops it.
///
/// The postings blobs are parsed in Rust and the document metadata is fetched
/// by primary key for the matched numbers only, so a rare marker costs a couple
/// of point reads and a frequent term costs one array parse per term. Joining
/// `json_each` per row, or scanning every document's metadata, was measurably
/// more expensive than the tokenization this replaces.
fn indexed_frequencies(
    db: &Connection,
    selection: Option<&str>,
    terms: &str,
) -> Result<Vec<(String, String, u32, u32)>> {
    let mut postings = Vec::<(String, Vec<i64>, Vec<u32>)>::new();
    {
        let mut stmt = db.prepare(
            "SELECT term,docs,freqs FROM lexical_terms
             WHERE kind='source' AND term IN (SELECT value FROM json_each(?1))",
        )?;
        let mut rows = stmt.query(params![terms])?;
        while let Some(row) = rows.next()? {
            let term: String = row.get(0)?;
            let numbers = serde_json::from_str::<Vec<i64>>(&row.get::<_, String>(1)?)?;
            let counts = serde_json::from_str::<Vec<u32>>(&row.get::<_, String>(2)?)?;
            postings.push((term, numbers, counts));
        }
    }
    if postings.is_empty() {
        return Ok(Vec::new());
    }
    let owners = in_scope_owners(db, selection)?;
    let matched = postings
        .iter()
        .flat_map(|(_, numbers, _)| numbers.iter().copied())
        .collect::<BTreeSet<_>>();
    let mut documents = HashMap::<i64, (String, u32)>::new();
    {
        let mut stmt = db.prepare(
            "SELECT doc,record_id,owner_id,tokens FROM lexical_documents
             WHERE kind='source' AND doc IN (SELECT value FROM json_each(?1))",
        )?;
        let mut rows = stmt.query(params![serde_json::to_string(&matched)?])?;
        while let Some(row) = rows.next()? {
            let owner: String = row.get(2)?;
            if !owners.contains(&owner) {
                continue;
            }
            documents.insert(
                row.get(0)?,
                (row.get(1)?, row.get::<_, i64>(3)?.max(0) as u32),
            );
        }
    }
    let mut result = Vec::new();
    for (term, numbers, counts) in postings {
        for (number, count) in numbers.into_iter().zip(counts) {
            if let Some((record, tokens)) = documents.get(&number) {
                result.push((record.clone(), term.clone(), count, *tokens));
            }
        }
    }
    Ok(result)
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

/// When almost every record matches, random UUID lookups are much more
/// expensive than a sequential read. Count compact integer IDs in the same
/// scoped snapshot, never content. Stop as soon as 80% of records match.
/// Both paths feed the same BM25 scorer and preserve the entire search scope.
fn broad_match(
    db: &Connection,
    options: &Options,
    selection: Option<&str>,
    terms: &str,
    documents: usize,
    counters: &mut Counts,
) -> Result<bool> {
    if documents < 512 || terms == "[]" {
        return Ok(false);
    }
    let mut needed = documents - documents / 5;
    for &kind in &options.kinds {
        let mut stmt = db.prepare(&format!(
            "SELECT COUNT(*) FROM (
                 SELECT DISTINCT d.doc FROM lexical_terms t
                 CROSS JOIN json_each(t.docs) j
                 CROSS JOIN lexical_documents d ON d.doc=j.value AND d.batch=t.batch AND d.kind=t.kind
                 WHERE t.kind=?3 AND t.term IN (SELECT value FROM json_each(?2))
                   AND {} LIMIT ?4
             )",
            lexical_index::scope(kind, selection)
        ))?;
        let before = SqlCounters::before(&stmt);
        let hits: i64 = stmt.query_row(
            params![selection, terms, kind.name(), needed as i64],
            |row| row.get(0),
        )?;
        before.add_to(&stmt, counters);
        needed = needed.saturating_sub(hits as usize);
        if needed == 0 {
            return Ok(true);
        }
    }
    Ok(false)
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
