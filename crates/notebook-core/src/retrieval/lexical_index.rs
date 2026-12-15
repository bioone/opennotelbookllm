//! Persistent term → candidate identifiers. Keep exact Rust tokenization
//! (including CJK bigrams, stopwords and underscores) instead of relying on
//! a second tokenizer. A hit still reads and scores the authoritative text.
mod background;
mod postings;
mod schema;
mod status;
pub(crate) use background::{after_import, large, prebuild, schedule};
pub(crate) use schema::install;
pub(crate) use status::{cancel, record_failure, status};

use super::Corpus;
use crate::{Result, record_index::Kind};
use rusqlite::{Connection, TransactionBehavior, params};
use std::collections::HashSet;

/// The owner of a source chunk or insight is a source. Membership is always
/// resolved from the live link table, including after detach and reattach.
pub(crate) fn scope(kind: Kind, selection: Option<&str>) -> &'static str {
    match (kind, selection) {
        (Kind::Note, None) => "1",
        (Kind::Note, Some(_)) => "owner_id IN (SELECT value FROM json_each(?1))",
        (_, None) => "EXISTS(SELECT 1 FROM sources s WHERE s.id=owner_id AND s.status='ready')",
        (_, Some(_)) => {
            "owner_id IN (SELECT ns.source_id FROM notebook_sources ns
             JOIN sources s ON s.id=ns.source_id WHERE s.status='ready'
             AND ns.notebook_id IN (SELECT value FROM json_each(?1)))"
        }
    }
}

pub(crate) fn pending(
    db: &Connection,
    selection: Option<&str>,
    kinds: &HashSet<Kind>,
) -> Result<bool> {
    if !schema::available(db)? {
        return Ok(true);
    }
    for &kind in kinds {
        if db.query_row(
            &format!(
                "SELECT EXISTS(SELECT 1 FROM lexical_dirty WHERE kind=?2 AND {})",
                scope(kind, selection)
            ),
            params![selection, kind.name()],
            |row| row.get::<_, bool>(0),
        )? {
            return Ok(true);
        }
    }
    Ok(false)
}

const BATCH_ROWS: usize = 128;

#[derive(Clone, Copy, Default)]
pub(crate) struct Maintenance {
    pub rows: usize,
    pub committed_batches: usize,
    pub failed: bool,
    pub background: bool,
    pub cancelled: bool,
    /// A search-triggered pass may clear a durable cancellation; an automatic
    /// import/startup pass must respect it.
    pub resume: bool,
    remaining: Option<usize>,
    authorized: bool,
}

impl Maintenance {
    /// The first batch of a user-requested pass may override a durable
    /// cancellation; later batches still observe a cancellation set mid-pass.
    pub(crate) fn start(resume: bool) -> Self {
        Self {
            resume,
            ..Self::default()
        }
    }

    pub fn done(self) -> bool {
        self.failed || self.cancelled || self.remaining == Some(0)
    }
}

/// Re-read live scope and dirty keys under each short transaction. The
/// initial count caps the work even if another writer continuously edits.
pub(crate) fn refresh_batch(
    db: &mut Connection,
    selection: Option<&str>,
    kinds: &HashSet<Kind>,
    progress: &mut Maintenance,
) -> Result<()> {
    let tx = db.transaction_with_behavior(TransactionBehavior::Immediate)?;
    install(&tx)?;
    // The durable phase decides whether this pass may run. A cancellation set
    // before the first batch stops an automatic pass immediately; one set
    // between batches stops the pass that is already running.
    let (stored, _): (String, Option<String>) = tx.query_row(
        "SELECT phase,reason FROM lexical_meta WHERE id=1",
        [],
        |row| Ok((row.get(0)?, row.get(1)?)),
    )?;
    if !progress.authorized {
        progress.authorized = true;
        if stored == status::CANCELLED && !progress.resume {
            progress.cancelled = true;
            tx.commit()?;
            return Ok(());
        }
    } else if stored == status::CANCELLED {
        progress.cancelled = true;
        tx.commit()?;
        return Ok(());
    }
    if stored != status::RUNNING {
        tx.execute(
            "UPDATE lexical_meta SET phase='running',reason=NULL WHERE id=1",
            [],
        )?;
    }
    let remaining = if let Some(remaining) = progress.remaining {
        remaining
    } else {
        let mut pending = 0;
        for &kind in kinds {
            let sql = format!(
                "SELECT count(*) FROM lexical_dirty WHERE kind=?2 AND {}",
                scope(kind, selection)
            );
            pending += tx.query_row(&sql, params![selection, kind.name()], |r| {
                r.get::<_, i64>(0)
            })? as usize;
        }
        pending
    };
    let limit = BATCH_ROWS.min(remaining);
    let batch: i64 = tx.query_row(
        "SELECT generation+1 FROM lexical_meta WHERE id=1",
        [],
        |r| r.get(0),
    )?;
    let mut count = 0;
    for &kind in kinds {
        if count == limit {
            break;
        }
        let ids = tx
            .prepare(&format!(
                "SELECT record_id FROM lexical_dirty WHERE kind=?2 AND {} ORDER BY owner_id,record_id LIMIT ?3",
                scope(kind, selection)
            ))?
            .query_map(
                params![selection, kind.name(), (limit - count) as i64],
                |row| row.get::<_, String>(0),
            )?
            .collect::<rusqlite::Result<Vec<_>>>()?;
        if ids.is_empty() {
            continue;
        }
        let select = match kind {
            Kind::Source => {
                "SELECT s.id,s.title,c.content FROM chunks c JOIN sources s ON s.id=c.source_id WHERE c.id=?1"
            }
            Kind::Note => "SELECT notebook_id,title,content FROM notes WHERE id=?1",
            Kind::Insight => "SELECT source_id,title,content FROM source_insights WHERE id=?1",
        };
        let mut read = tx.prepare(select)?;
        let mut clear_doc =
            tx.prepare("DELETE FROM lexical_documents WHERE kind=?1 AND record_id=?2")?;
        let mut write_doc = tx.prepare(
            "INSERT INTO lexical_documents(batch,kind,record_id,owner_id,passages,tokens)
             VALUES(?1,?2,?3,?4,?5,?6)",
        )?;
        let mut finish = tx.prepare("DELETE FROM lexical_dirty WHERE kind=?1 AND record_id=?2")?;
        let mut postings = postings::Postings::default();
        for id in ids {
            let (owner, title, content): (String, String, String) =
                read.query_row([&id], |row| Ok((row.get(0)?, row.get(1)?, row.get(2)?)))?;
            progress.rows += 1;
            let key = [kind.name(), id.as_str()];
            clear_doc.execute(key)?;
            let doc = postings::Document::new(kind, &id, &title, content);
            write_doc.execute(params![
                batch,
                kind.name(),
                &id,
                owner,
                doc.passages,
                doc.length
            ])?;
            postings.add(tx.last_insert_rowid(), doc);
            finish.execute(key)?;
            count += 1;
        }
        postings.publish(&tx, kind, batch)?;
    }
    if count > 0 {
        tx.execute(
            "UPDATE lexical_meta SET generation=generation+1 WHERE id=1",
            [],
        )?;
    }
    let remaining_after = if count < limit { 0 } else { remaining - count };
    // Only a globally empty queue makes the published index authoritative;
    // a scoped pass must leave a crash/retry understandable to the panel.
    if remaining_after == 0
        && !tx.query_row("SELECT EXISTS(SELECT 1 FROM lexical_dirty)", [], |row| {
            row.get::<_, bool>(0)
        })?
    {
        tx.execute(
            "UPDATE lexical_meta SET phase='idle',reason=NULL WHERE id=1",
            [],
        )?;
    }
    tx.commit()?;
    progress.remaining = Some(remaining_after);
    if count > 0 {
        progress.committed_batches += 1;
    }
    Ok(())
}

pub(crate) fn stats_sql(kind: Kind, selection: Option<&str>) -> String {
    // Unlike a limited queue slice, this aggregation visits every document
    // in scope. Resolve global source readiness once per owner, not per chunk.
    let owners = if kind != Kind::Note && selection.is_none() {
        "owner_id IN (SELECT id FROM sources WHERE status='ready')"
    } else {
        scope(kind, selection)
    };
    format!(
        "SELECT count(*),coalesce(sum(passages),0),coalesce(sum(tokens),0)
         FROM lexical_documents WHERE kind=?2 AND {owners}"
    )
}

#[derive(Default)]
pub(crate) struct Snapshot {
    pub corpus: Corpus,
    pub documents: usize,
    pub generation: i64,
}
