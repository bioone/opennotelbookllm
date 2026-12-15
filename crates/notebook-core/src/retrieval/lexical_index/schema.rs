//! Disposable SQLite postings. Only the primary records are authoritative.
//! The caller holds a transaction for installation or replacement.
use crate::Result;
use rusqlite::Connection;

// Bump when tokenization or the passage splitting contract changes.
// v2 groups postings by term and batch instead of repeating two UUID
// indexes for every token. This version belongs to the cache, not the DB.
const FORMAT: i64 = 2;
const RECORDS: [(&str, &str, &str); 3] = [
    ("chunks", "source", "source_id"),
    ("notes", "note", "notebook_id"),
    ("source_insights", "insight", "source_id"),
];

pub(super) fn available(db: &Connection) -> Result<bool> {
    let complete = db.query_row(
        "SELECT COUNT(*) = 18 FROM sqlite_schema WHERE
             (type='table' AND name IN ('lexical_meta','lexical_dirty','lexical_documents','lexical_terms'))
          OR (type='trigger' AND name IN (
             'lexical_chunks_insert','lexical_chunks_update','lexical_chunks_delete',
             'lexical_notes_insert','lexical_notes_update','lexical_notes_delete',
             'lexical_source_insights_insert','lexical_source_insights_update','lexical_source_insights_delete',
             'lexical_sources_title','lexical_terms_delete','lexical_terms_update',
             'lexical_documents_delete','lexical_documents_update'))",
        [],
        |row| row.get::<_, bool>(0),
    )?;
    Ok(complete
        && db.query_row(
            "SELECT EXISTS(SELECT 1 FROM lexical_meta WHERE id=1 AND format=?1 AND generation>=0)",
            [FORMAT],
            |row| row.get::<_, bool>(0),
        )?
        // The postings payload gained a parallel `freqs` column. The `format`
        // number tracks the tokenization and passage contract (unchanged), so
        // invalidation is keyed on the column itself: a cache written before
        // frequencies existed is rejected and rebuilt instead of being read
        // with missing term frequencies.
        && db.query_row(
            "SELECT EXISTS(SELECT 1 FROM pragma_table_info('lexical_terms') WHERE name='freqs')",
            [],
            |row| row.get::<_, bool>(0),
        )?)
}

pub(crate) fn install(db: &Connection) -> Result<()> {
    if available(db).unwrap_or(false) {
        return ensure_maintenance(db);
    }
    // Remove only triggers owned by this cache. If a previous installation
    // was interrupted, they may still reference missing derived tables.
    for (table, _, _) in RECORDS {
        for event in ["insert", "update", "delete"] {
            db.execute_batch(&format!("DROP TRIGGER IF EXISTS lexical_{table}_{event}"))?;
        }
    }
    db.execute_batch(
        "DROP TRIGGER IF EXISTS lexical_sources_title;
         DROP TABLE IF EXISTS lexical_terms;
         DROP TABLE IF EXISTS lexical_documents;
         DROP TABLE IF EXISTS lexical_dirty;
         DROP TABLE IF EXISTS lexical_meta;
         CREATE TABLE lexical_meta(
             id INTEGER PRIMARY KEY CHECK(id=1), format INTEGER NOT NULL, generation INTEGER NOT NULL,
             phase TEXT NOT NULL DEFAULT 'idle', reason TEXT);
         CREATE TABLE lexical_dirty(
             kind TEXT NOT NULL, record_id TEXT NOT NULL, owner_id TEXT NOT NULL,
             PRIMARY KEY(kind,record_id)) WITHOUT ROWID;
         CREATE INDEX lexical_queue ON lexical_dirty(kind,owner_id);
         CREATE TABLE lexical_documents(
             doc INTEGER PRIMARY KEY AUTOINCREMENT, batch INTEGER NOT NULL,
             kind TEXT NOT NULL, record_id TEXT NOT NULL, owner_id TEXT NOT NULL,
             passages INTEGER NOT NULL, tokens INTEGER NOT NULL,
             UNIQUE(kind,record_id));
         CREATE INDEX lexical_owner ON lexical_documents(kind,owner_id,passages,tokens);
         CREATE INDEX lexical_batch ON lexical_documents(batch);
         CREATE TABLE lexical_terms(
             kind TEXT NOT NULL, term TEXT NOT NULL, batch INTEGER NOT NULL,
             docs TEXT NOT NULL, freqs TEXT NOT NULL,
             PRIMARY KEY(kind,term,batch)) WITHOUT ROWID;
         CREATE INDEX lexical_record ON lexical_terms(batch);
         CREATE TRIGGER lexical_sources_title AFTER UPDATE OF title ON sources
         WHEN NEW.title <> OLD.title BEGIN
             INSERT INTO lexical_dirty SELECT 'source',id,source_id FROM chunks WHERE source_id=NEW.id
             ON CONFLICT(kind,record_id) DO UPDATE SET owner_id=excluded.owner_id;
         END;",
    )?;
    db.execute(
        "INSERT INTO lexical_meta VALUES(1,?1,0,'idle',NULL)",
        [FORMAT],
    )?;
    for (table, kind, owner) in RECORDS {
        let title = if table == "chunks" { "" } else { ",title" };
        let mark = format!(
            "INSERT INTO lexical_dirty VALUES('{kind}',NEW.id,NEW.{owner})
             ON CONFLICT(kind,record_id) DO UPDATE SET owner_id=excluded.owner_id;"
        );
        db.execute_batch(&format!(
            "INSERT INTO lexical_dirty SELECT '{kind}',id,{owner} FROM {table};
             CREATE TRIGGER lexical_{table}_insert AFTER INSERT ON {table} BEGIN {mark} END;
             CREATE TRIGGER lexical_{table}_update AFTER UPDATE OF content,{owner}{title} ON {table}
             BEGIN {mark} END;
             CREATE TRIGGER lexical_{table}_delete AFTER DELETE ON {table} BEGIN
                 DELETE FROM lexical_documents WHERE kind='{kind}' AND record_id=OLD.id;
                 DELETE FROM lexical_dirty WHERE kind='{kind}' AND record_id=OLD.id;
             END;"
        ))?;
    }
    // Document numbers are never reused. Retire empty batches and remove terms
    // with no remaining owner. Direct posting edits invalidate affected records.
    for event in ["delete", "update"] {
        db.execute_batch(&format!(
            "CREATE TRIGGER lexical_terms_{event} AFTER {event} ON lexical_terms BEGIN
                INSERT INTO lexical_dirty SELECT kind,record_id,owner_id FROM lexical_documents
                WHERE batch=OLD.batch AND doc IN (SELECT value FROM json_each(OLD.docs))
                ON CONFLICT(kind,record_id) DO NOTHING;
             END;
             CREATE TRIGGER lexical_documents_{event} AFTER {event} ON lexical_documents BEGIN
                INSERT INTO lexical_dirty VALUES(OLD.kind,OLD.record_id,OLD.owner_id)
                ON CONFLICT(kind,record_id) DO NOTHING;
                DELETE FROM lexical_terms WHERE batch=OLD.batch AND NOT EXISTS (
                    SELECT 1 FROM json_each(lexical_terms.docs) j
                    CROSS JOIN lexical_documents d ON d.doc=j.value AND d.batch=OLD.batch
                );
             END;"
        ))?;
    }
    ensure_maintenance(db)
}

/// Maintenance state lives on the single `lexical_meta` row so a historical
/// workspace that never saw this cache has no extra object to roll back: the
/// phase and reason columns are added in place. The postings format is
/// unchanged, so an existing format-2 cache only gains two columns.
pub(crate) fn ensure_maintenance(db: &Connection) -> Result<()> {
    let has_phase: bool = db.query_row(
        "SELECT EXISTS(SELECT 1 FROM pragma_table_info('lexical_meta') WHERE name='phase')",
        [],
        |row| row.get(0),
    )?;
    if !has_phase {
        db.execute_batch(
            "ALTER TABLE lexical_meta ADD COLUMN phase TEXT NOT NULL DEFAULT 'idle';
             ALTER TABLE lexical_meta ADD COLUMN reason TEXT;",
        )?;
    }
    Ok(())
}
