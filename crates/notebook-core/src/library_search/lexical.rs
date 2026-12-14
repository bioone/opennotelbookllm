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
use std::collections::BTreeSet;

#[derive(Default)]
pub(super) struct LexicalRead {
    pub snapshot: Option<lexical_index::Snapshot>,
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
    let mut progress = lexical_index::Maintenance::default();
    if background
        || (dirty
            && state
                .lexical_build
                .load(std::sync::atomic::Ordering::Acquire))
    {
        lexical_index::schedule(state, selection, options.kinds.clone());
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
                if lexical_index::refresh_batch(db, selection.as_deref(), &kinds, &mut next)
                    .is_err()
                {
                    next.failed = true;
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
    let terms = retrieval::tokens(query)
        .into_iter()
        .collect::<BTreeSet<_>>();
    let terms = serde_json::to_string(&terms)?;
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
    candidates.lexical.snapshot = Some(snapshot);
    Ok(Some(candidates))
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
