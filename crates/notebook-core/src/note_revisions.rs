//! Editable notes keep their edit history, and one note exports as a standalone
//! Markdown file that carries the evidence it was written from.
//!
//! Four rules decide what this module writes:
//!
//! * A revision copies the note as it was stored. Rows are appended, never
//!   rewritten: restoring an old revision appends a *new* revision carrying the
//!   old one's body and provenance, and every row in between stays exactly as it
//!   was.
//! * A save that stores nothing new adds nothing, and a body is never empty:
//!   this app has always allowed a title-only note, so such a note simply has no
//!   revision until it has text. Replacing a body with blank text is refused
//!   before the note row changes.
//! * Provenance belongs to the revision, not to the note. A note saved from a
//!   committed answer carries that answer's evidence; a note copied from a source
//!   insight carries the insight it came from; a note the user wrote carries
//!   `user` and no origin, and the export never invents a source for it.
//! * The export carries the evidence snapshot that was saved with the note —
//!   never the live source text — and states, per source, whether the live text
//!   still matches. A source that was moved out of the notebook or re-parsed is
//!   reported as snapshot-only instead of reading as if the file held today's
//!   material.
use crate::{
    ApiError, AppState, Result, citation_resolve, id, jobs, now, required, retrieval, store,
};
use axum::{
    Json, Router,
    extract::{Path, State},
    routing::{get, post},
};
use rusqlite::{Connection, OptionalExtension, TransactionBehavior, params};
use serde_json::{Value, json};
use std::collections::HashMap;

pub(crate) const ORIGIN_USER: &str = "user";
pub(crate) const ORIGIN_ANSWER: &str = "answer";
pub(crate) const ORIGIN_INSIGHT: &str = "insight";
pub(crate) const ORIGIN_ARTIFACT: &str = "artifact";
const ORIGIN_KINDS: [&str; 4] = [ORIGIN_USER, ORIGIN_ANSWER, ORIGIN_INSIGHT, ORIGIN_ARTIFACT];

/// Newest-first history is bounded so one much-edited note cannot grow an
/// unbounded response. `truncated` says when older revisions were left out.
const MAX_LISTED: usize = 200;
/// A bundle cannot carry more revisions per note than this.
pub(crate) const MAX_BUNDLE_REVISIONS: usize = 500;
const MAX_TITLE: usize = 500;
const MAX_CONTENT: usize = 2_000_000;
/// `<!-- note:source … -->` markers carry the same key="value" shape as the
/// artifact export, so one parser reads both.
const SOURCE_MARKER: &str = "<!-- note:source ";
const REVISION_MARKER: &str = "<!-- note:revision ";

pub fn routes() -> Router<AppState> {
    Router::new()
        .route("/api/notes/{id}/revisions", get(list_revisions))
        .route("/api/notes/{id}/restore", post(restore_revision))
        .route("/api/notes/{id}/export-markdown", get(export_markdown))
}

/// The provenance a note's own `kind` implies when nothing more specific was
/// recorded. `answer` and `transformation` are decided by `create_note`'s
/// callers; only the default lands here.
fn kind_for_note_kind(kind: &str) -> &'static str {
    match kind {
        "answer" => ORIGIN_ANSWER,
        "transformation" => ORIGIN_ARTIFACT,
        _ => ORIGIN_USER,
    }
}

fn valid_origin_kind(kind: &str) -> Result<()> {
    if !ORIGIN_KINDS.contains(&kind) {
        return Err(ApiError::validation("笔记版本来源类型无效"));
    }
    Ok(())
}

pub(crate) fn migrate(tx: &Connection) -> Result<()> {
    tx.execute_batch(
        "CREATE TABLE IF NOT EXISTS note_revisions(
            id TEXT PRIMARY KEY,
            note_id TEXT NOT NULL REFERENCES notes(id) ON DELETE CASCADE,
            revision INTEGER NOT NULL,
            title TEXT NOT NULL,
            content TEXT NOT NULL,
            origin_json TEXT,
            origin_kind TEXT NOT NULL CHECK(origin_kind IN ('user','answer','insight','artifact')),
            created_at TEXT NOT NULL,
            content_hash TEXT NOT NULL,
            UNIQUE(note_id, revision)
         );
         CREATE INDEX IF NOT EXISTS idx_note_revisions_note
            ON note_revisions(note_id, revision DESC);",
    )?;
    let present: bool = tx.query_row(
        "SELECT EXISTS(SELECT 1 FROM pragma_table_info('notes') WHERE name='current_revision')",
        [],
        |row| row.get(0),
    )?;
    if !present {
        tx.execute("ALTER TABLE notes ADD COLUMN current_revision INTEGER", [])?;
    }
    backfill_baselines(tx)?;
    tx.execute("UPDATE schema_meta SET version=42", [])?;
    Ok(())
}

/// A note written before v42 has no history to recover, but it does have a
/// present. Record exactly that present as its baseline revision, with the
/// provenance the note already carries, so the first later edit appends version
/// two instead of pretending the note was never saved. The baseline keeps the
/// note's own `updated_at`, because that is when this body was stored; the
/// backfill does not claim a save happened at migration time.
fn backfill_baselines(tx: &Connection) -> Result<()> {
    let mut statement = tx.prepare(
        "SELECT n.id,n.title,n.content,n.kind,n.updated_at,
                o.original_answer,o.original_answer_hash,o.snapshots,o.save_request_id,o.saved_body_hash
         FROM notes n LEFT JOIN note_origins o ON o.note_id=n.id
         WHERE n.current_revision IS NULL AND trim(n.content)<>''",
    )?;
    let rows = statement
        .query_map([], |row| {
            Ok((
                row.get::<_, String>(0)?,
                row.get::<_, String>(1)?,
                row.get::<_, String>(2)?,
                row.get::<_, String>(3)?,
                row.get::<_, String>(4)?,
                row.get::<_, Option<String>>(5)?,
                row.get::<_, Option<String>>(6)?,
                row.get::<_, Option<String>>(7)?,
                row.get::<_, Option<String>>(8)?,
                row.get::<_, Option<String>>(9)?,
            ))
        })?
        .collect::<std::result::Result<Vec<_>, _>>()?;
    drop(statement);
    for (note_id, title, content, kind, updated_at, answer, answer_hash, snapshots, request_id, saved_hash) in rows {
        let (origin_kind, origin) = match answer {
            Some(answer) => (
                ORIGIN_ANSWER,
                Some(bundle_origin(Some(&note_id), &answer, answer_hash.as_deref(), snapshots.as_deref(), request_id.as_deref(), saved_hash.as_deref())?),
            ),
            None => (kind_for_note_kind(&kind), None),
        };
        insert(tx, &NewRevision {
            note_id: &note_id,
            revision: 1,
            title: &title,
            content: &content,
            origin_kind,
            origin_json: origin.map(|value| value.to_string()),
            created_at: &updated_at,
        })?;
    }
    Ok(())
}

/// The stored provenance of a note, shaped exactly like `note_origins` plus the
/// message link, so one JSON travels in a bundle, in a revision and in a reply.
fn bundle_origin(
    note_id: Option<&str>,
    original_answer: &str,
    original_answer_hash: Option<&str>,
    snapshots: Option<&str>,
    save_request_id: Option<&str>,
    saved_body_hash: Option<&str>,
) -> Result<Value> {
    let snapshots: Value = match snapshots {
        Some(raw) => serde_json::from_str(raw)?,
        None => json!([]),
    };
    let mut origin = json!({
        "original_answer": original_answer,
        "original_answer_hash": original_answer_hash
            .map(str::to_owned)
            .unwrap_or_else(|| retrieval::hash(original_answer)),
        "snapshots": snapshots,
    });
    if let Some(note_id) = note_id {
        origin["note_id"] = json!(note_id);
    }
    if let Some(request_id) = save_request_id {
        origin["save_request_id"] = json!(request_id);
    }
    if let Some(saved) = saved_body_hash {
        origin["saved_body_hash"] = json!(saved);
    }
    Ok(origin)
}

struct NewRevision<'a> {
    note_id: &'a str,
    revision: i64,
    title: &'a str,
    content: &'a str,
    origin_kind: &'a str,
    origin_json: Option<String>,
    created_at: &'a str,
}

/// Appends one revision and moves the note's current-revision pointer to it.
/// The caller owns the transaction; nothing here invents a `created_at` or a
/// hash from anything but the stored body.
fn insert(db: &Connection, item: &NewRevision<'_>) -> Result<()> {
    valid_origin_kind(item.origin_kind)?;
    if item.content.trim().is_empty() {
        return Err(ApiError::validation("笔记正文不能为空，未写入新版本"));
    }
    if item.title.chars().count() > MAX_TITLE || item.content.chars().count() > MAX_CONTENT {
        return Err(ApiError::validation("笔记版本内容超出本版上限"));
    }
    let revision = item.revision.max(1);
    db.execute(
        "INSERT INTO note_revisions(id,note_id,revision,title,content,origin_json,origin_kind,created_at,content_hash)
         VALUES(?1,?2,?3,?4,?5,?6,?7,?8,?9)",
        params![
            id(),
            item.note_id,
            revision,
            item.title,
            item.content,
            item.origin_json,
            item.origin_kind,
            item.created_at,
            retrieval::hash(item.content)
        ],
    )?;
    db.execute(
        "UPDATE notes SET current_revision=?2 WHERE id=?1",
        params![item.note_id, revision],
    )?;
    Ok(())
}

/// Records the note's currently stored state as its newest revision.
///
/// Returns `None` when there is nothing to record: a note with no body has no
/// revision, and a save that stored the same title and body as the current
/// revision does not add a second copy of it. Provenance is inherited from the
/// current revision, so an edit keeps the evidence the note was written from.
pub(crate) fn record(db: &Connection, note_id: &str) -> Result<Option<i64>> {
    let row: Option<(String, String, String, Option<i64>, Option<String>, Option<String>, Option<String>, Option<String>)> = db
        .query_row(
            "SELECT n.title,n.content,n.kind,n.current_revision,
                    r.title,r.content,r.origin_kind,r.origin_json
             FROM notes n LEFT JOIN note_revisions r
                  ON r.note_id=n.id AND r.revision=n.current_revision
             WHERE n.id=?1",
            [note_id],
            |row| {
                Ok((
                    row.get(0)?,
                    row.get(1)?,
                    row.get(2)?,
                    row.get(3)?,
                    row.get(4)?,
                    row.get(5)?,
                    row.get(6)?,
                    row.get(7)?,
                ))
            },
        )
        .optional()?;
    let Some((title, content, kind, current, previous_title, previous_content, previous_kind, previous_origin)) = row
    else {
        return Err(ApiError::missing("笔记"));
    };
    if content.trim().is_empty() {
        return Ok(None);
    }
    if current.is_some()
        && previous_title.as_deref() == Some(title.as_str())
        && previous_content.as_deref() == Some(content.as_str())
    {
        return Ok(None);
    }
    let origin_kind = previous_kind.unwrap_or_else(|| kind_for_note_kind(&kind).to_owned());
    let revision = current.unwrap_or(0) + 1;
    insert(db, &NewRevision {
        note_id,
        revision,
        title: &title,
        content: &content,
        origin_kind: &origin_kind,
        origin_json: previous_origin,
        created_at: &now(),
    })?;
    Ok(Some(revision))
}

/// States the provenance of the revision the caller just wrote, in the same
/// transaction that created the note. It never rewrites an earlier revision: the
/// row must still be the note's current one and must not have a provenance yet.
pub(crate) fn attach_origin(
    db: &Connection,
    note_id: &str,
    origin_kind: &str,
    origin_json: &Value,
) -> Result<()> {
    valid_origin_kind(origin_kind)?;
    db.execute(
        "UPDATE note_revisions SET origin_kind=?2,origin_json=?3
         WHERE note_id=?1 AND origin_json IS NULL
           AND revision=(SELECT current_revision FROM notes WHERE id=?1)",
        params![note_id, origin_kind, origin_json.to_string()],
    )?;
    Ok(())
}

/// The history a bundle has to carry. A note written once is already described by
/// its title and body, and the importer rebuilds that baseline itself, so only a
/// note with more than one revision has something a bundle would otherwise lose.
///
/// Revision row IDs are not exported: they name rows in *this* workspace, like a
/// source parse ID, and the imported copy gets its own.
pub(crate) fn export_for_bundle(db: &Connection, note_id: &str) -> Result<Vec<Value>> {
    let mut statement = db.prepare(
        "SELECT revision,title,content,origin_kind,origin_json,created_at
         FROM note_revisions WHERE note_id=?1 ORDER BY revision",
    )?;
    let raw = statement
        .query_map([note_id], |row| {
            Ok((
                row.get::<_, i64>(0)?,
                row.get::<_, String>(1)?,
                row.get::<_, String>(2)?,
                row.get::<_, String>(3)?,
                row.get::<_, Option<String>>(4)?,
                row.get::<_, String>(5)?,
            ))
        })?
        .collect::<std::result::Result<Vec<_>, _>>()?;
    let mut rows = Vec::with_capacity(raw.len());
    for (revision, title, content, origin_kind, origin, created_at) in raw {
        rows.push(json!({
            "revision": revision,
            "title": title,
            "content": content,
            "origin_kind": origin_kind,
            "origin": origin
                .map(|raw| serde_json::from_str::<Value>(&raw))
                .transpose()?,
            "created_at": created_at,
        }));
    }
    Ok(if rows.len() > 1 { rows } else { Vec::new() })
}

/// Restores the revision history a bundle carried. The imported note is brand
/// new and nothing has read it, so the baseline `create_note` recorded is
/// replaced by the bundle's own rows, in their original order and numbering.
pub(crate) fn import_from_bundle(db: &Connection, note_id: &str, rows: &[Value]) -> Result<()> {
    // Own the row values first: `NewRevision` borrows its strings, so they have
    // to live until the insert loop below.
    let mut prepared = Vec::with_capacity(rows.len());
    let mut previous = 0i64;
    for row in rows {
        let revision = row["revision"]
            .as_i64()
            .filter(|number| *number > previous)
            .ok_or_else(|| ApiError::validation("导入的笔记版本号无效"))?;
        let title = required(row, "title", MAX_TITLE)?;
        let content = required(row, "content", MAX_CONTENT)?;
        let origin_kind = required(row, "origin_kind", 20)?;
        valid_origin_kind(&origin_kind)?;
        let origin_json = match row.get("origin") {
            None | Some(Value::Null) => None,
            Some(value) if value.is_object() => Some(value.to_string()),
            Some(_) => return Err(ApiError::validation("导入的笔记版本来源无效")),
        };
        let created_at = required(row, "created_at", 40)?;
        previous = revision;
        prepared.push((revision, title, content, origin_kind, origin_json, created_at));
    }
    let Some(last) = prepared.last() else {
        return Ok(());
    };
    // A bundle whose last revision is not the note's own body would make
    // `current_revision` disagree with the note row the importer just wrote.
    let note = store::note(db, note_id)?;
    if note["title"].as_str() != Some(last.1.as_str()) || note["content"].as_str() != Some(last.2.as_str()) {
        return Err(ApiError::validation("导入的笔记版本与笔记正文不一致"));
    }
    db.execute("DELETE FROM note_revisions WHERE note_id=?1", [note_id])?;
    db.execute("UPDATE notes SET current_revision=NULL WHERE id=?1", [note_id])?;
    for (revision, title, content, origin_kind, origin_json, created_at) in prepared {
        insert(db, &NewRevision {
            note_id,
            revision,
            title: &title,
            content: &content,
            origin_kind: &origin_kind,
            origin_json,
            created_at: &created_at,
        })?;
    }
    Ok(())
}

/// The note's current provenance: the newest revision's, or the note's own when
/// it has no revision yet.
fn current_provenance(db: &Connection, note_id: &str) -> Result<(Option<i64>, String, Option<Value>)> {
    let row: (String, Option<i64>, Option<String>, Option<String>) = db.query_row(
        "SELECT n.kind,n.current_revision,r.origin_kind,r.origin_json
         FROM notes n LEFT JOIN note_revisions r
              ON r.note_id=n.id AND r.revision=n.current_revision
         WHERE n.id=?1",
        [note_id],
        |row| Ok((row.get(0)?, row.get(1)?, row.get(2)?, row.get(3)?)),
    )?;
    let (kind, revision, origin_kind, origin_json) = row;
    let origin = match origin_json {
        Some(raw) => Some(serde_json::from_str(&raw)?),
        None => store::note_origin(db, note_id)?.map(|origin| {
            let mut origin = origin;
            origin["note_id"] = json!(note_id);
            origin
        }),
    };
    let kind = origin_kind.unwrap_or_else(|| kind_for_note_kind(&kind).to_owned());
    Ok((revision, kind, origin))
}

fn revisions_view(db: &Connection, note_id: &str) -> Result<Value> {
    // The note must exist; an unknown or deleted note is a 404, not an empty list.
    store::note(db, note_id)?;
    let (current, current_id): (Option<i64>, Option<String>) = db.query_row(
        "SELECT n.current_revision,
                (SELECT r.id FROM note_revisions r WHERE r.note_id=n.id AND r.revision=n.current_revision)
         FROM notes n WHERE n.id=?1",
        [note_id],
        |row| Ok((row.get(0)?, row.get(1)?)),
    )?;
    let total: i64 = db.query_row(
        "SELECT COUNT(*) FROM note_revisions WHERE note_id=?1",
        [note_id],
        |row| row.get(0),
    )?;
    let mut statement = db.prepare(
        "SELECT id,revision,title,content,origin_kind,content_hash,created_at
         FROM note_revisions WHERE note_id=?1 ORDER BY revision DESC LIMIT ?2",
    )?;
    let revisions = statement
        .query_map(params![note_id, MAX_LISTED as i64], |row| {
            let revision = row.get::<_, i64>(1)?;
            Ok(json!({
                "id": row.get::<_, String>(0)?,
                "revision": revision,
                "title": row.get::<_, String>(2)?,
                "content": row.get::<_, String>(3)?,
                "origin_kind": row.get::<_, String>(4)?,
                "content_hash": row.get::<_, String>(5)?,
                "created_at": row.get::<_, String>(6)?,
                "is_current": Some(revision) == current,
            }))
        })?
        .collect::<std::result::Result<Vec<_>, _>>()?;
    Ok(json!({
        "note_id": note_id,
        "current_revision": current,
        "current_revision_id": current_id,
        "truncated": (total as usize) > MAX_LISTED,
        "revisions": revisions,
    }))
}

async fn list_revisions(
    State(state): State<AppState>,
    Path(note_id): Path<String>,
) -> Result<Json<Value>> {
    Ok(Json(
        state
            .db_read(move |db| revisions_view(db, &note_id))
            .await?,
    ))
}

async fn restore_revision(
    State(state): State<AppState>,
    Path(note_id): Path<String>,
    Json(body): Json<Value>,
) -> Result<Json<Value>> {
    let target_id = required(&body, "revision_id", 100)?;
    let base_id = required(&body, "base_revision_id", 100)?;
    let view = state
        .db(move |db| {
            let tx = db.transaction_with_behavior(TransactionBehavior::Immediate)?;
            tx.query_row("SELECT id FROM notes WHERE id=?1", [&note_id], |row| {
                row.get::<_, String>(0)
            })
            .optional()?
            .ok_or_else(|| ApiError::missing("笔记"))?;
            let (current, current_id): (Option<i64>, Option<String>) = tx.query_row(
                "SELECT n.current_revision,
                        (SELECT r.id FROM note_revisions r WHERE r.note_id=n.id AND r.revision=n.current_revision)
                 FROM notes n WHERE n.id=?1",
                [&note_id],
                |row| Ok((row.get(0)?, row.get(1)?)),
            )?;
            // Optimistic concurrency: a restore names the revision it was shown
            // against, so a stale window cannot undo an edit made elsewhere.
            if current_id.as_deref() != Some(base_id.as_str()) {
                return Err(jobs::conflict(&format!(
                    "笔记已有新版本（当前第 {} 版），请刷新后再恢复，避免覆盖之后的修改",
                    current.unwrap_or(0)
                )));
            }
            if target_id == base_id {
                return Err(ApiError::validation("该版本已是当前版本，无需恢复"));
            }
            let (title, content, origin_kind, origin_json): (String, String, String, Option<String>) = tx
                .query_row(
                    "SELECT title,content,origin_kind,origin_json
                     FROM note_revisions WHERE id=?1 AND note_id=?2",
                    params![target_id, &note_id],
                    |row| {
                        Ok((
                            row.get(0)?,
                            row.get(1)?,
                            row.get(2)?,
                            row.get(3)?,
                        ))
                    },
                )
                .optional()?
                .ok_or_else(|| ApiError::missing("目标笔记版本"))?;
            let timestamp = now();
            tx.execute(
                "UPDATE notes SET title=?1,content=?2,updated_at=?3 WHERE id=?4",
                params![title, content, timestamp, note_id],
            )?;
            // A restore is an edit like any other: it appends the old state, and
            // the revision it copied keeps its own provenance.
            insert(&tx, &NewRevision {
                note_id: &note_id,
                revision: current.unwrap_or(0) + 1,
                title: &title,
                content: &content,
                origin_kind: &origin_kind,
                origin_json,
                created_at: &timestamp,
            })?;
            let notebook: String = tx.query_row(
                "SELECT notebook_id FROM notes WHERE id=?1",
                [&note_id],
                |row| row.get(0),
            )?;
            store::touch(&tx, &notebook)?;
            let view = revisions_view(&tx, &note_id)?;
            tx.commit()?;
            Ok(view)
        })
        .await?;
    Ok(Json(view))
}

/// One line per citation saying what the file does and does not contain. The
/// server's own lookup decides the state; this only phrases it.
fn state_sentence(status: &str, reason: Option<&str>) -> String {
    match status {
        citation_resolve::VERIFIED_ORIGINAL => "当前原文一致，且原件字节已核对。".to_owned(),
        citation_resolve::CURRENT_TEXT_MATCH => "当前原文与保存时的摘录逐字一致。".to_owned(),
        // `snapshot_only` and `unavailable` are the same promise to the reader:
        // the file holds the saved excerpt, and the server's reason says why the
        // live text could not be offered as well.
        _ => format!("导出只包含保存时的摘录：{}。", reason.unwrap_or("无法核对")),
    }
}

fn marker_field(value: &str) -> String {
    // Markers are single-line comments parsed as key="value" pairs, so a value
    // carrying a quote, an angle bracket or a newline would break the shape.
    value
        .chars()
        .map(|character| match character {
            '"' => '\'',
            '<' | '>' | '\n' | '\r' => ' ',
            other => other,
        })
        .collect()
}

fn quote(text: &str) -> String {
    text.lines()
        .map(|line| format!("> {line}"))
        .collect::<Vec<_>>()
        .join("\n")
}

fn citation_entries(db: &Connection, assets: &std::path::Path, notebook_id: &str, snapshots: &[Value]) -> Result<Vec<Value>> {
    let mut entries = Vec::with_capacity(snapshots.len());
    for citation in snapshots {
        let resolved = citation_resolve::resolve_snapshot(db, assets, notebook_id, citation)?;
        let status = resolved["status"].as_str().unwrap_or("snapshot_only").to_owned();
        let reason = resolved["reason"].as_str().map(str::to_owned);
        entries.push(json!({
            "label": citation["label"].as_u64().unwrap_or(0),
            "kind": citation["kind"].as_str().unwrap_or("source"),
            "id": citation["source_id"].as_str().or(citation["note_id"].as_str()).or(citation["insight_id"].as_str()).unwrap_or(""),
            "title": citation["source_title"].as_str().or(citation["note_title"].as_str()).or(citation["insight_title"].as_str()).unwrap_or("未知来源"),
            "version_id": citation["version_id"].as_str().unwrap_or(""),
            "chunk_id": citation["chunk_id"].as_str().unwrap_or(""),
            "hash": citation["content_hash"].as_str().unwrap_or(""),
            "page": citation["page"].as_i64(),
            "state": status,
            "reason": reason,
            "excerpt": citation["content"].as_str().unwrap_or(""),
            "sentence": state_sentence(&status, reason.as_deref()),
        }));
    }
    Ok(entries)
}

/// The standalone file: the note as it stands, plus the evidence it was written
/// from with the same key="value" comment markers the artifact export uses.
pub(crate) fn markdown(db: &Connection, assets: &std::path::Path, note_id: &str) -> Result<Value> {
    let note = store::note(db, note_id)?;
    let notebook_id = note["notebook_id"]
        .as_str()
        .ok_or_else(|| ApiError::internal("笔记缺少所属笔记本"))?
        .to_owned();
    let title = note["title"].as_str().unwrap_or("未命名笔记").to_owned();
    let content = note["content"].as_str().unwrap_or_default();
    let (revision, origin_kind, origin) = current_provenance(db, note_id)?;
    let empty = Vec::new();
    let snapshots = origin
        .as_ref()
        .and_then(|origin| origin.get("snapshots"))
        .and_then(Value::as_array)
        .unwrap_or(&empty);
    let entries = citation_entries(db, assets, &notebook_id, snapshots)?;
    let revision_number = revision.unwrap_or(0);
    let mut text = format!("# {title}\n\n");
    text.push_str(&format!(
        "{REVISION_MARKER}note_id=\"{}\" revision=\"{revision_number}\" kind=\"{}\" origin=\"{origin_kind}\" -->\n\n",
        marker_field(note_id),
        marker_field(note["kind"].as_str().unwrap_or("manual"))
    ));
    text.push_str(content);
    text.push('\n');
    if !entries.is_empty() {
        text.push_str("\n---\n## 引用来源\n\n");
        text.push_str("> 本文件只包含保存笔记时保留的证据摘录，不含资料的当前原文；每条来源后标注核对状态。\n\n");
        for entry in &entries {
            let label = entry["label"].as_u64().unwrap_or(0);
            let title = entry["title"].as_str().unwrap_or("未知来源");
            let page = entry["page"]
                .as_i64()
                .map(|page| format!("，第 {page} 页"))
                .unwrap_or_default();
            text.push_str(&format!("- [{label}] {title}{page}\n"));
            text.push_str(&format!("  {}\n", entry["sentence"].as_str().unwrap_or_default()));
            text.push_str(&quote(entry["excerpt"].as_str().unwrap_or_default()));
            text.push('\n');
            text.push_str(&format!(
                "{SOURCE_MARKER}id=\"{}\" version_id=\"{}\" hash=\"{}\" page=\"{}\" label=\"{label}\" kind=\"{}\" title=\"{}\" state=\"{}\" -->\n\n",
                marker_field(entry["id"].as_str().unwrap_or_default()),
                marker_field(entry["version_id"].as_str().unwrap_or_default()),
                marker_field(entry["hash"].as_str().unwrap_or_default()),
                entry["page"].as_i64().map(|page| page.to_string()).unwrap_or_default(),
                marker_field(entry["kind"].as_str().unwrap_or_default()),
                marker_field(title),
                marker_field(entry["state"].as_str().unwrap_or_default()),
            ));
        }
    }
    Ok(json!({
        "note_id": note_id,
        "title": title,
        "kind": note["kind"],
        "revision": revision_number,
        "origin_kind": origin_kind,
        "sources": entries,
        "markdown": text,
    }))
}

async fn export_markdown(
    State(state): State<AppState>,
    Path(note_id): Path<String>,
) -> Result<Json<Value>> {
    let assets = state.assets.clone();
    Ok(Json(
        state
            .db_read(move |db| markdown(db, &assets, &note_id))
            .await?,
    ))
}

/// The key="value" fields of one comment marker, in the same shape the artifact
/// export writes them, so a reader of either file uses one parser.
pub(crate) fn marker_fields(line: &str, marker: &str) -> Option<HashMap<String, String>> {
    let inner = line
        .trim()
        .strip_prefix(marker)?
        .strip_suffix("-->")?
        .trim();
    let mut fields = HashMap::new();
    let mut rest = inner;
    while !rest.is_empty() {
        let Some(equals) = rest.find("=\"") else { break };
        let key = rest[..equals].trim().to_owned();
        rest = &rest[equals + 2..];
        let Some(end) = rest.find('"') else { break };
        fields.insert(key, rest[..end].to_owned());
        rest = rest[end + 1..].trim_start();
    }
    (!fields.is_empty()).then_some(fields)
}

/// Reads back what [`markdown`] wrote: every source marker, in file order.
pub(crate) fn parse_source_markers(markdown: &str) -> Vec<HashMap<String, String>> {
    markdown
        .replace("\r\n", "\n")
        .lines()
        .filter_map(|line| marker_fields(line, SOURCE_MARKER))
        .collect()
}

pub(crate) fn parse_revision_marker(markdown: &str) -> Option<HashMap<String, String>> {
    markdown
        .replace("\r\n", "\n")
        .lines()
        .find_map(|line| marker_fields(line, REVISION_MARKER))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn markers_round_trip_through_the_parser() {
        let text = "# 标题\n\n<!-- note:revision note_id=\"n-1\" revision=\"2\" kind=\"answer\" origin=\"answer\" -->\n\n正文\n\n<!-- note:source id=\"s-1\" version_id=\"v-1\" hash=\"abc\" page=\"3\" label=\"1\" kind=\"source\" title=\"甲\" state=\"snapshot_only\" -->\n";
        let revision = parse_revision_marker(text).unwrap();
        assert_eq!(revision["revision"], "2");
        assert_eq!(revision["origin"], "answer");
        let sources = parse_source_markers(text);
        assert_eq!(sources.len(), 1);
        assert_eq!(sources[0]["id"], "s-1");
        assert_eq!(sources[0]["version_id"], "v-1");
        assert_eq!(sources[0]["page"], "3");
        assert_eq!(sources[0]["state"], "snapshot_only");
    }

    #[test]
    fn a_marker_value_cannot_close_the_comment_or_open_a_tag() {
        let entry = marker_field("甲\" --><script>乙\n丙");
        assert_eq!(entry, "甲' --  script 乙 丙");
        let line = format!("<!-- note:source id=\"{entry}\" page=\"\" -->");
        assert_eq!(line.matches("-->").count(), 1);
        assert!(!line.contains('<') || line.starts_with("<!-- note:source"), "{line}");
    }

    #[test]
    fn only_a_real_snapshot_reads_as_live_or_as_a_snapshot() {
        assert_eq!(state_sentence("verified_original", None), "当前原文一致，且原件字节已核对。");
        assert_eq!(state_sentence("current_text_match", Some("x")), "当前原文与保存时的摘录逐字一致。");
        assert_eq!(
            state_sentence("unavailable", Some("资料已不在当前笔记本中")),
            "导出只包含保存时的摘录：资料已不在当前笔记本中。"
        );
        assert_eq!(state_sentence("snapshot_only", None), "导出只包含保存时的摘录：无法核对。");
    }

    #[test]
    fn an_unknown_note_kind_is_never_reported_as_evidence() {
        assert_eq!(kind_for_note_kind("manual"), ORIGIN_USER);
        assert_eq!(kind_for_note_kind("answer"), ORIGIN_ANSWER);
        assert_eq!(kind_for_note_kind("transformation"), ORIGIN_ARTIFACT);
        assert!(valid_origin_kind("user").is_ok());
        assert!(valid_origin_kind("generated").is_err());
    }
}
