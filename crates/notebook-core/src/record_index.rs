//! Derived passages for notes and insights. Source chunks retain their existing index.
use crate::{Result, retrieval, retrieval::Chunk, store};
use rusqlite::{Connection, OptionalExtension, params};

pub(crate) const SOURCE_SCOPE: &str = "(?1 IS NULL OR s.id IN (
    SELECT source_id FROM notebook_sources WHERE notebook_id IN (SELECT value FROM json_each(?1))
))";
// A restored source can reuse a record ID. Its first chunk still distinguishes
// the new incarnation from the one admitted to a rebuild.
pub(crate) const SOURCE_REVISION: &str = "s.evidence_revision || ':' || s.content_hash || ':' || (
    SELECT c.id FROM chunks c WHERE c.source_id=s.id ORDER BY c.ordinal LIMIT 1
)";

#[derive(Clone, Copy, Eq, Hash, Ord, PartialEq, PartialOrd)]
pub(crate) enum Kind {
    Insight,
    Note,
    Source,
}
impl Kind {
    pub(crate) const ALL: [Self; 3] = [Self::Source, Self::Note, Self::Insight];

    pub(crate) fn name(self) -> &'static str {
        match self {
            Self::Source => "source",
            Self::Note => "note",
            Self::Insight => "insight",
        }
    }

    pub(crate) fn parse(kind: &str) -> Option<Self> {
        Self::ALL.into_iter().find(|item| item.name() == kind)
    }

    pub(crate) fn indexed_from(self) -> String {
        match self {
            Self::Source => format!("FROM embeddings e JOIN chunks c ON c.id=e.chunk_id JOIN sources s ON s.id=c.source_id WHERE s.status='ready' AND {SOURCE_SCOPE} AND e.fingerprint=?2"),
            Self::Note => "FROM record_embeddings e JOIN notes n ON n.id=e.note_id AND n.index_revision=e.revision
                WHERE (?1 IS NULL OR n.notebook_id IN (SELECT value FROM json_each(?1))) AND e.fingerprint=?2".into(),
            Self::Insight => format!("FROM record_embeddings e JOIN source_insights i ON i.id=e.insight_id AND i.index_revision=e.revision
                JOIN sources s ON s.id=i.source_id WHERE s.status='ready' AND {SOURCE_SCOPE} AND e.fingerprint=?2"),
        }
    }
}

pub(crate) fn migrate(db: &Connection) -> Result<()> {
    // Empty revisions on preexisting records are safe: they have no vectors yet.
    // Change the generation even on A -> B -> A, so an old provider result cannot win.
    db.execute_batch(
        "ALTER TABLE notes ADD COLUMN index_revision TEXT NOT NULL DEFAULT '';
         ALTER TABLE source_insights ADD COLUMN index_revision TEXT NOT NULL DEFAULT '';
         CREATE TABLE record_embeddings(
            kind TEXT NOT NULL CHECK(kind IN ('note','insight')), record_id TEXT NOT NULL,
            note_id TEXT GENERATED ALWAYS AS (CASE WHEN kind='note' THEN record_id END)
                REFERENCES notes(id) ON DELETE CASCADE,
            insight_id TEXT GENERATED ALWAYS AS (CASE WHEN kind='insight' THEN record_id END)
                REFERENCES source_insights(id) ON DELETE CASCADE,
            revision TEXT NOT NULL, fingerprint TEXT NOT NULL, ordinal INTEGER NOT NULL,
            content TEXT NOT NULL, dimensions INTEGER NOT NULL, vector TEXT NOT NULL,
            PRIMARY KEY(kind,record_id,fingerprint,ordinal)
         );
         CREATE INDEX idx_record_embeddings_note ON record_embeddings(note_id) WHERE note_id IS NOT NULL;
         CREATE INDEX idx_record_embeddings_insight ON record_embeddings(insight_id) WHERE insight_id IS NOT NULL;
         CREATE INDEX idx_record_embeddings_model ON record_embeddings(fingerprint,kind);
         CREATE TABLE index_work(
            job_id TEXT NOT NULL REFERENCES jobs(id) ON DELETE CASCADE,
            kind TEXT NOT NULL CHECK(kind IN ('source','note','insight')), record_id TEXT NOT NULL,
            revision TEXT NOT NULL, outcome TEXT NOT NULL DEFAULT 'pending'
                CHECK(outcome IN ('pending','failed')),
            PRIMARY KEY(job_id,kind,record_id)
         );
         CREATE INDEX idx_index_work_pending ON index_work(job_id,outcome,kind,record_id);",
    )?;
    for (table, kind) in [("notes", Kind::Note), ("source_insights", Kind::Insight)] {
        let kind = kind.name();
        db.execute_batch(&format!(
            "CREATE TRIGGER new_{kind}_index_revision AFTER INSERT ON {table} BEGIN
                UPDATE {table} SET index_revision=lower(hex(randomblob(16))) WHERE id=NEW.id;
             END;
             CREATE TRIGGER invalidate_{kind}_index AFTER UPDATE OF title,content ON {table}
                WHEN OLD.title != NEW.title OR OLD.content != NEW.content BEGIN
                UPDATE {table} SET index_revision=lower(hex(randomblob(16))) WHERE id=NEW.id;
                DELETE FROM record_embeddings WHERE kind='{kind}' AND record_id=NEW.id;
             END;"
        ))?;
    }
    db.execute("UPDATE schema_meta SET version=10", [])?;
    Ok(())
}

pub(crate) fn passage_id(kind: Kind, id: &str, ordinal: i64) -> String {
    format!("{}:{id}:{ordinal:010}", kind.name())
}

pub(crate) fn passages(kind: Kind, id: &str, title: &str, text: String) -> Vec<Chunk> {
    let mut chunks = retrieval::chunk_pages(id, title, &[store::Page { page: None, text }]);
    for chunk in &mut chunks {
        chunk.id = passage_id(kind, id, chunk.ordinal);
    }
    chunks
}

pub(crate) fn load(db: &Connection, kind: Kind, id: &str) -> Result<Vec<Chunk>> {
    let table = match kind {
        Kind::Note => "notes",
        Kind::Insight => "source_insights",
        Kind::Source => return store::source_chunks(db, id),
    };
    let (title, text): (String, String) = db.query_row(
        &format!("SELECT title,content FROM {table} WHERE id=?1"),
        [id],
        |row| Ok((row.get(0)?, row.get(1)?)),
    )?;
    Ok(passages(kind, id, &title, text))
}

pub(crate) fn matches(db: &Connection, kind: Kind, id: &str, revision: &str) -> Result<bool> {
    let query = match kind {
        Kind::Source => format!("SELECT {SOURCE_REVISION} FROM sources s WHERE s.id=?1 AND s.status='ready'"),
        Kind::Note => "SELECT index_revision FROM notes WHERE id=?1".into(),
        Kind::Insight => "SELECT i.index_revision FROM source_insights i JOIN sources s ON s.id=i.source_id WHERE i.id=?1 AND s.status='ready'".into(),
    };
    let current: Option<String> = db
        .query_row(&query, [id], |row| row.get::<_, Option<String>>(0))
        .optional()?
        .flatten();
    Ok(current.as_deref() == Some(revision))
}

pub(crate) fn publish(
    db: &Connection,
    kind: Kind,
    revision: &str,
    fingerprint: &str,
    chunks: &[Chunk],
    vectors: Vec<Vec<f64>>,
) -> Result<()> {
    if kind == Kind::Source {
        return crate::jobs::insert_embeddings(db, fingerprint, chunks, vectors);
    }
    if chunks.len() != vectors.len() || chunks.is_empty() {
        return Err(crate::ApiError::internal("索引片段和向量数量不一致"));
    }
    let kind = kind.name();
    db.execute(
        "DELETE FROM record_embeddings WHERE kind=?1 AND record_id=?2 AND fingerprint=?3",
        params![kind, chunks[0].source_id, fingerprint],
    )?;
    let mut insert = db.prepare("INSERT INTO record_embeddings(kind,record_id,revision,fingerprint,ordinal,content,dimensions,vector)
         VALUES(?1,?2,?3,?4,?5,?6,?7,?8)")?;
    for (chunk, vector) in chunks.iter().zip(vectors) {
        insert.execute(params![
            kind,
            chunk.source_id,
            revision,
            fingerprint,
            chunk.ordinal,
            chunk.content,
            vector.len() as i64,
            crate::retrieval::encode_vector(&vector)?
        ])?;
    }
    Ok(())
}
