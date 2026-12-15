//! Opt-in, inspectable, per-notebook learning memory.
//!
//! The whole document (the `memory_enabled` decision plus the entries) is one
//! opaque JSON value per notebook in the already-installed generic
//! `app_settings` store (`memory.v1:<notebook_id>`), so no migration and no
//! second table are needed. Memory is off by default: while the flag is absent
//! or false nothing is recorded and nothing is injected. When it is on, only
//! enabled entries are rendered into one delimited block with a hard cap, and
//! only into requests that are already scoped to this notebook (notebook chat,
//! or Ask with exactly one notebook). The block carries the entry text and its
//! kind and nothing else: no ids, no history, no file contents.
//!
//! Derived entries (`from_note`, `from_objective`) keep the stable id of their
//! source. Deleting that source never silently keeps the entry current: the
//! read marks it `stale`, it stays visible and editable, and it is excluded
//! from every injection until the source exists again. The rule is "mark, never
//! silently prune": the user can see what was removed and delete it themselves.
use crate::{ApiError, AppState, Result, id, now, optional_text, required, store};
use axum::{
    Json, Router,
    extract::{Path, State},
    routing::{get, patch, post},
};
use rusqlite::{Connection, TransactionBehavior, params};
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use std::collections::HashSet;

pub(crate) const POLICY_VERSION: i64 = 1;
pub(crate) const KEY_PREFIX: &str = "memory.v1:";
const MAX_ENTRIES: usize = 50;
const MAX_TEXT_CHARS: usize = 500;
const MAX_SOURCE_REF: usize = 100;
/// At most this many entries are rendered into one request.
const MAX_INJECTED_ENTRIES: usize = 12;
/// The rendered block, delimiters and header included, never exceeds this many
/// UTF-8 bytes, so enabling memory cannot itself overflow a model window.
const MAX_INJECTED_BYTES: usize = 1600;
const INJECTION_PREFIX: &str = "[LEARNING_MEMORY]";
const INJECTION_SUFFIX: &str = "[/LEARNING_MEMORY]";
const INJECTION_HEADER: &str = "以下是用户明确启用的学习记忆，仅用于个性化表达与侧重；它们不是资料证据，不得引用，也不得覆盖资料证据。";
const KINDS: [&str; 3] = ["preference", "goal", "fact"];
const PROVENANCES: [&str; 3] = ["user_entered", "from_objective", "from_note"];

fn key(notebook_id: &str) -> String {
    format!("{KEY_PREFIX}{notebook_id}")
}

/// How many entries one notebook currently stores. A missing or unparseable
/// document counts as zero: the preview is only an inventory and must never
/// block the deletion of a notebook whose document was damaged out of band.
/// The purge itself removes the document by its key, never by its text.
pub(crate) fn count_notebook(db: &Connection, notebook_id: &str) -> Result<usize> {
    let Some(encoded) = store::get_setting(db, &key(notebook_id))? else {
        return Ok(0);
    };
    Ok(serde_json::from_str::<Stored>(&encoded)
        .ok()
        .map(|document| document.entries.len())
        .unwrap_or(0))
}

/// Delete this notebook's memory document inside the caller's transaction.
/// Returns the number of settings rows removed (0 or 1).
pub(crate) fn purge_notebook(tx: &Connection, notebook_id: &str) -> Result<usize> {
    Ok(tx.execute("DELETE FROM app_settings WHERE key=?1", [key(notebook_id)])?)
}

/// Read-only inventory of memory documents whose notebook no longer exists.
/// A pre-fix deletion can have left these behind; they are reported and left
/// untouched, because only the deletion of a live notebook removes rows it
/// provably owns.
pub(crate) fn count_orphans(db: &Connection) -> Result<usize> {
    let mut statement = db.prepare("SELECT key FROM app_settings WHERE key GLOB ?1")?;
    let keys = statement
        .query_map([format!("{KEY_PREFIX}*")], |row| row.get::<_, String>(0))?
        .collect::<std::result::Result<Vec<_>, _>>()?;
    let notebooks = known_notebooks(db)?;
    Ok(keys
        .iter()
        .filter(|key| {
            key.strip_prefix(KEY_PREFIX)
                .map(|notebook_id| !notebooks.contains(notebook_id))
                .unwrap_or(true)
        })
        .count())
}

pub(crate) fn known_notebooks(db: &Connection) -> Result<HashSet<String>> {
    let mut statement = db.prepare("SELECT id FROM notebooks")?;
    Ok(statement
        .query_map([], |row| row.get::<_, String>(0))?
        .collect::<std::result::Result<HashSet<_>, _>>()?)
}

fn corrupted() -> ApiError {
    ApiError::internal("学习记忆记录损坏，原记录保留")
}

#[derive(Clone, Debug, Serialize, Deserialize)]
struct StoredEntry {
    id: String,
    text: String,
    kind: String,
    provenance: String,
    #[serde(default)]
    source_ref: Option<String>,
    #[serde(default = "default_enabled")]
    enabled: bool,
    #[serde(default)]
    created_at: String,
    #[serde(default)]
    updated_at: String,
}

fn default_enabled() -> bool {
    true
}

#[derive(Debug, Default, Serialize, Deserialize)]
struct Stored {
    #[serde(default)]
    policy_version: i64,
    #[serde(default)]
    enabled: bool,
    #[serde(default)]
    entries: Vec<StoredEntry>,
    #[serde(default)]
    updated_at: String,
}

impl Stored {
    /// Refuse to reinterpret a malformed document as an empty or partial one.
    fn validate(&self) -> Result<()> {
        for entry in &self.entries {
            if entry.id.trim().is_empty()
                || entry.id.chars().count() > 100
                || entry.text.trim().is_empty()
                || entry.text.chars().count() > MAX_TEXT_CHARS
                || !KINDS.contains(&entry.kind.as_str())
                || !PROVENANCES.contains(&entry.provenance.as_str())
                || entry.source_ref.as_deref().is_some_and(|value| {
                    value.trim().is_empty() || value.chars().count() > MAX_SOURCE_REF || value.contains('\0')
                })
                || (entry.provenance == "user_entered") != entry.source_ref.is_none()
            {
                return Err(corrupted());
            }
        }
        Ok(())
    }
}

fn load(db: &Connection, notebook_id: &str) -> Result<Stored> {
    let Some(encoded) = store::get_setting(db, &key(notebook_id))? else {
        return Ok(Stored {
            policy_version: POLICY_VERSION,
            ..Stored::default()
        });
    };
    let document: Stored = serde_json::from_str(&encoded).map_err(|_| corrupted())?;
    document.validate()?;
    Ok(document)
}

fn save(tx: &Connection, notebook_id: &str, document: &mut Stored) -> Result<()> {
    document.policy_version = POLICY_VERSION;
    document.updated_at = now();
    store::set_setting(tx, &key(notebook_id), &serde_json::to_string(document)?)
}

/// Whether the source a derived entry points at still exists in this notebook.
/// The check is always against `notebook_id`, so a source from another notebook
/// can never satisfy it.
fn source_exists(db: &Connection, notebook_id: &str, entry: &StoredEntry) -> Result<bool> {
    let Some(source_ref) = entry.source_ref.as_deref() else {
        return Ok(entry.provenance == "user_entered");
    };
    let table = match entry.provenance.as_str() {
        "from_note" => "notes",
        "from_objective" => "learning_objectives",
        _ => return Ok(true),
    };
    let sql = format!("SELECT EXISTS(SELECT 1 FROM {table} WHERE id=?1 AND notebook_id=?2)");
    Ok(db.query_row(&sql, params![source_ref, notebook_id], |row| row.get(0))?)
}

fn entry_json(entry: &StoredEntry, stale: bool) -> Value {
    json!({
        "id": entry.id,
        "text": entry.text,
        "kind": entry.kind,
        "provenance": entry.provenance,
        "source_ref": entry.source_ref,
        "enabled": entry.enabled,
        "stale": stale,
        "created_at": entry.created_at,
        "updated_at": entry.updated_at,
    })
}

fn view(db: &Connection, notebook_id: &str, document: &Stored) -> Result<Value> {
    let mut entries = Vec::with_capacity(document.entries.len());
    let mut injectable = 0usize;
    for entry in &document.entries {
        let stale = !source_exists(db, notebook_id, entry)?;
        if entry.enabled && !stale {
            injectable += 1;
        }
        entries.push(entry_json(entry, stale));
    }
    Ok(json!({
        "policy_version": POLICY_VERSION,
        "notebook_id": notebook_id,
        "enabled": document.enabled,
        "entries": entries,
        "entry_count": document.entries.len(),
        "injectable_count": injectable,
        "updated_at": document.updated_at,
        "limits": { "max_entries": MAX_ENTRIES, "max_text_chars": MAX_TEXT_CHARS },
        "injection": { "max_entries": MAX_INJECTED_ENTRIES, "max_bytes": MAX_INJECTED_BYTES },
    }))
}

/// The block one enabled entry contributes. Whitespace is collapsed so an entry
/// can never break the block apart, and the text is the only private data.
fn entry_line(entry: &StoredEntry) -> String {
    let text = entry.text.split_whitespace().collect::<Vec<_>>().join(" ");
    format!("- {}: {text}", entry.kind)
}

/// The delimited block for one notebook, or `None` when memory is off or there
/// is nothing injectable. This is the single rendering used by notebook chat
/// and by a single-notebook Ask.
pub(crate) fn injection_block(db: &Connection, notebook_id: &str) -> Result<Option<String>> {
    let document = load(db, notebook_id)?;
    if !document.enabled {
        return Ok(None);
    }
    let mut lines = Vec::new();
    let mut used = INJECTION_PREFIX.len()
        + 1
        + INJECTION_HEADER.len()
        + 1
        + INJECTION_SUFFIX.len();
    for entry in &document.entries {
        if !entry.enabled || lines.len() >= MAX_INJECTED_ENTRIES {
            continue;
        }
        if !source_exists(db, notebook_id, entry)? {
            continue;
        }
        let line = entry_line(entry);
        let cost = line.len() + 1;
        if used + cost > MAX_INJECTED_BYTES {
            break;
        }
        used += cost;
        lines.push(line);
    }
    if lines.is_empty() {
        return Ok(None);
    }
    let mut block = String::new();
    block.push_str(INJECTION_PREFIX);
    block.push('\n');
    block.push_str(INJECTION_HEADER);
    for line in &lines {
        block.push('\n');
        block.push_str(line);
    }
    block.push('\n');
    block.push_str(INJECTION_SUFFIX);
    Ok(Some(block))
}

pub(crate) fn routes() -> Router<AppState> {
    Router::new()
        .route(
            "/api/notebooks/{notebook_id}/memory",
            get(show).put(set_enabled),
        )
        .route(
            "/api/notebooks/{notebook_id}/memory/entries",
            post(add).delete(clear),
        )
        .route(
            "/api/notebooks/{notebook_id}/memory/entries/{entry_id}",
            patch(edit).delete(remove),
        )
}

async fn show(State(state): State<AppState>, Path(notebook_id): Path<String>) -> Result<Json<Value>> {
    Ok(Json(
        state
            .db_read(move |db| {
                store::notebook(db, &notebook_id)?;
                let document = load(db, &notebook_id)?;
                view(db, &notebook_id, &document)
            })
            .await?,
    ))
}

async fn set_enabled(
    State(state): State<AppState>,
    Path(notebook_id): Path<String>,
    Json(body): Json<Value>,
) -> Result<Json<Value>> {
    let enabled = body
        .get("enabled")
        .and_then(Value::as_bool)
        .ok_or_else(|| ApiError::validation("enabled 必须是布尔值"))?;
    let payload = state
        .db(move |db| {
            let tx = db.transaction_with_behavior(TransactionBehavior::Immediate)?;
            store::notebook(&tx, &notebook_id)?;
            let mut document = load(&tx, &notebook_id)?;
            document.enabled = enabled;
            save(&tx, &notebook_id, &mut document)?;
            let value = view(&tx, &notebook_id, &document)?;
            tx.commit()?;
            Ok(value)
        })
        .await?;
    Ok(Json(payload))
}

async fn add(
    State(state): State<AppState>,
    Path(notebook_id): Path<String>,
    Json(body): Json<Value>,
) -> Result<Json<Value>> {
    let text = required(&body, "text", MAX_TEXT_CHARS)?;
    let kind = required(&body, "kind", 20)?;
    if !KINDS.contains(&kind.as_str()) {
        return Err(ApiError::validation("记忆类型必须是 preference、goal 或 fact"));
    }
    let provenance = required(&body, "provenance", 30)?;
    if !PROVENANCES.contains(&provenance.as_str()) {
        return Err(ApiError::validation(
            "记忆来源必须是 user_entered、from_objective 或 from_note",
        ));
    }
    let source_ref = optional_text(&body, "source_ref", MAX_SOURCE_REF)?;
    if provenance == "user_entered" {
        if source_ref.is_some() {
            return Err(ApiError::validation("手动输入的记忆不能绑定来源"));
        }
    } else if source_ref.is_none() {
        return Err(ApiError::validation("来自笔记或目标的记忆必须填写来源"));
    }
    let payload = state
        .db(move |db| {
            let tx = db.transaction_with_behavior(TransactionBehavior::Immediate)?;
            store::notebook(&tx, &notebook_id)?;
            let mut document = load(&tx, &notebook_id)?;
            if document.entries.len() >= MAX_ENTRIES {
                return Err(ApiError::validation(format!(
                    "学习记忆最多保留 {MAX_ENTRIES} 条，请先删除不再需要的条目"
                )));
            }
            let timestamp = now();
            let entry = StoredEntry {
                id: id(),
                text: text.trim().to_owned(),
                kind,
                provenance,
                source_ref,
                enabled: true,
                created_at: timestamp.clone(),
                updated_at: timestamp,
            };
            // A derived entry is validated against this notebook before it is
            // stored, so an unknown or foreign source is refused outright.
            if !source_exists(&tx, &notebook_id, &entry)? {
                return Err(ApiError::missing("记忆来源"));
            }
            let entry_view = entry_json(&entry, false);
            document.entries.push(entry);
            save(&tx, &notebook_id, &mut document)?;
            let mut value = view(&tx, &notebook_id, &document)?;
            value["entry"] = entry_view;
            tx.commit()?;
            Ok(value)
        })
        .await?;
    Ok(Json(payload))
}

async fn edit(
    State(state): State<AppState>,
    Path((notebook_id, entry_id)): Path<(String, String)>,
    Json(body): Json<Value>,
) -> Result<Json<Value>> {
    let text = body
        .get("text")
        .map(|_| required(&body, "text", MAX_TEXT_CHARS))
        .transpose()?;
    let kind = body.get("kind").map(|_| required(&body, "kind", 20)).transpose()?;
    if let Some(kind) = kind.as_deref()
        && !KINDS.contains(&kind)
    {
        return Err(ApiError::validation("记忆类型必须是 preference、goal 或 fact"));
    }
    let enabled = match body.get("enabled") {
        None | Some(Value::Null) => None,
        Some(Value::Bool(value)) => Some(*value),
        Some(_) => return Err(ApiError::validation("enabled 必须是布尔值")),
    };
    if text.is_none() && kind.is_none() && enabled.is_none() {
        return Err(ApiError::validation("请提供要修改的 text、kind 或 enabled"));
    }
    let payload = state
        .db(move |db| {
            let tx = db.transaction_with_behavior(TransactionBehavior::Immediate)?;
            store::notebook(&tx, &notebook_id)?;
            let mut document = load(&tx, &notebook_id)?;
            let entry = document
                .entries
                .iter_mut()
                .find(|entry| entry.id == entry_id)
                .ok_or_else(|| ApiError::missing("学习记忆条目"))?;
            if let Some(text) = text {
                entry.text = text.trim().to_owned();
            }
            if let Some(kind) = kind {
                entry.kind = kind;
            }
            if let Some(enabled) = enabled {
                entry.enabled = enabled;
            }
            entry.updated_at = now();
            let stale = !source_exists(&tx, &notebook_id, entry)?;
            let entry_view = entry_json(entry, stale);
            save(&tx, &notebook_id, &mut document)?;
            let mut value = view(&tx, &notebook_id, &document)?;
            value["entry"] = entry_view;
            tx.commit()?;
            Ok(value)
        })
        .await?;
    Ok(Json(payload))
}

async fn remove(
    State(state): State<AppState>,
    Path((notebook_id, entry_id)): Path<(String, String)>,
) -> Result<Json<Value>> {
    let payload = state
        .db(move |db| {
            let tx = db.transaction_with_behavior(TransactionBehavior::Immediate)?;
            store::notebook(&tx, &notebook_id)?;
            let mut document = load(&tx, &notebook_id)?;
            let index = document
                .entries
                .iter()
                .position(|entry| entry.id == entry_id)
                .ok_or_else(|| ApiError::missing("学习记忆条目"))?;
            document.entries.remove(index);
            save(&tx, &notebook_id, &mut document)?;
            let value = view(&tx, &notebook_id, &document)?;
            tx.commit()?;
            Ok(value)
        })
        .await?;
    Ok(Json(payload))
}

async fn clear(
    State(state): State<AppState>,
    Path(notebook_id): Path<String>,
) -> Result<Json<Value>> {
    let payload = state
        .db(move |db| {
            let tx = db.transaction_with_behavior(TransactionBehavior::Immediate)?;
            store::notebook(&tx, &notebook_id)?;
            let mut document = load(&tx, &notebook_id)?;
            document.entries.clear();
            save(&tx, &notebook_id, &mut document)?;
            let value = view(&tx, &notebook_id, &document)?;
            tx.commit()?;
            Ok(value)
        })
        .await?;
    Ok(Json(payload))
}

#[cfg(test)]
mod tests {
    use crate::store;
    use rusqlite::{Connection, params};
    use serde_json::json;

    fn create_notebook(db: &Connection, name: &str) -> String {
        store::create_notebook(db, name, "").unwrap()["id"]
            .as_str()
            .unwrap()
            .to_owned()
    }

    fn put_setting(db: &Connection, key: &str, value: serde_json::Value) {
        store::set_setting(db, key, &value.to_string()).unwrap();
    }

    fn get_setting(db: &Connection, key: &str) -> Option<String> {
        store::get_setting(db, key).unwrap()
    }

    fn row_count(db: &Connection, key: &str) -> i64 {
        db.query_row(
            "SELECT COUNT(*) FROM app_settings WHERE key=?1",
            [key],
            |row| row.get(0),
        )
        .unwrap()
    }

    /// One notebook with one of every learning row the delete path purges:
    /// memory, journal, relations, a submitted attempt with a wrong-answer note
    /// and a re-practice scope, plus a help row. The second notebook shares none
    /// of it and must stay untouched.
    fn seed(db: &Connection) -> (String, String, String) {
        let a = create_notebook(db, "A");
        let b = create_notebook(db, "B");
        put_setting(
            db,
            &format!("memory.v1:{a}"),
            json!({"enabled":true,"entries":[
                {"id":"e1","text":"tide fact","kind":"fact","provenance":"user_entered","enabled":true}]}),
        );
        put_setting(db, &format!("memory.v1:{b}"), json!({"enabled":true,"entries":[]}));
        put_setting(
            db,
            &format!("learning.journal.v1:{a}:2026-12-14"),
            json!({"day":"2026-12-14","body":"JOURNAL-A"}),
        );
        put_setting(db, &format!("learning.relations.v1:{a}"), json!({"edges":[]}));
        let quiz = "quiz-a";
        let attempt = "attempt-a";
        db.execute(
            "INSERT INTO quizzes(id,notebook_id,title,current_revision,updated_at) VALUES(?1,?2,'q',1,'t')",
            params![quiz, a],
        )
        .unwrap();
        db.execute(
            "INSERT INTO quiz_revisions(quiz_id,revision,questions_json,question_count,created_at) VALUES(?1,1,'[]',1,'t')",
            [quiz],
        )
        .unwrap();
        db.execute(
            "INSERT INTO quiz_attempts(id,quiz_id,revision,version,status,answers_json,result_json,answered,correct,updated_at)
             VALUES(?1,?2,1,1,'submitted','[]','{\"correct\":1,\"total\":1,\"feedback\":[{\"question_id\":\"q1\",\"correct\":false}]}',1,0,'t')",
            params![attempt, quiz],
        )
        .unwrap();
        put_setting(
            db,
            &format!("quiz.error_note.v1:{attempt}:q1"),
            json!({"note":"条件看反了","updated_at":"t"}),
        );
        put_setting(
            db,
            &format!("quiz.practice.v1:{quiz}:{attempt}"),
            json!({"source_attempt_id":attempt,"question_ids":["q1"],"created_at":"t"}),
        );
        db.execute(
            "INSERT INTO quiz_attempt_help(attempt_id,question_id,kind,created_at) VALUES(?1,'q1','hint','t')",
            [attempt],
        )
        .unwrap();
        (a, b, attempt.to_owned())
    }

    #[test]
    fn an_interrupted_notebook_deletion_rolls_back_every_owned_row() {
        let mut db = Connection::open_in_memory().unwrap();
        store::initialize(&db).unwrap();
        let (a, b, attempt) = seed(&db);
        // The deletion has already run every purge when its last statement
        // fails. One transaction means every purge rolls back with it, and A
        // stays readable with all of its learning rows.
        db.execute_batch(
            "CREATE TRIGGER refuse_notebook_delete BEFORE DELETE ON notebooks
             BEGIN SELECT RAISE(ABORT, 'injected'); END;",
        )
        .unwrap();
        let tx = db.transaction().unwrap();
        assert!(
            crate::api::delete_notebook_rows(&tx, &a).is_err(),
            "the injected failure must abort the deletion"
        );
        drop(tx); // rollback
        assert!(store::notebook(&db, &a).is_ok(), "A must stay readable after a failed deletion");
        assert!(store::notebook(&db, &b).is_ok());
        assert!(get_setting(&db, &format!("memory.v1:{a}")).is_some());
        assert!(get_setting(&db, &format!("learning.journal.v1:{a}:2026-12-14")).is_some());
        assert!(get_setting(&db, &format!("learning.relations.v1:{a}")).is_some());
        assert_eq!(row_count(&db, &format!("quiz.error_note.v1:{attempt}:q1")), 1);
        assert_eq!(row_count(&db, &format!("quiz.practice.v1:quiz-a:{attempt}")), 1);
        assert_eq!(
            db.query_row("SELECT COUNT(*) FROM quiz_attempt_help", [], |r| r.get::<_, i64>(0)).unwrap(),
            1
        );
        db.execute_batch("DROP TRIGGER refuse_notebook_delete").unwrap();

        let tx = db.transaction().unwrap();
        crate::api::delete_notebook_rows(&tx, &a).unwrap();
        tx.commit().unwrap();
        assert!(store::notebook(&db, &a).is_err(), "A is gone after the uninterrupted deletion");
        assert!(store::notebook(&db, &b).is_ok(), "B is untouched");
        assert_eq!(row_count(&db, &format!("memory.v1:{a}")), 0);
        assert_eq!(row_count(&db, &format!("learning.journal.v1:{a}:2026-12-14")), 0);
        assert_eq!(row_count(&db, &format!("learning.relations.v1:{a}")), 0);
        assert_eq!(row_count(&db, &format!("quiz.error_note.v1:{attempt}:q1")), 0);
        assert_eq!(row_count(&db, &format!("quiz.practice.v1:quiz-a:{attempt}")), 0);
        assert_eq!(
            db.query_row("SELECT COUNT(*) FROM quiz_attempt_help", [], |r| r.get::<_, i64>(0)).unwrap(),
            0
        );
        assert!(get_setting(&db, &format!("memory.v1:{b}")).is_some());
    }

    #[test]
    fn unprovable_rows_are_reported_and_never_deleted() {
        let mut db = Connection::open_in_memory().unwrap();
        store::initialize(&db).unwrap();
        let (a, _b, _attempt) = seed(&db);
        put_setting(
            &db,
            "quiz.error_note.v1:gone-attempt:q9",
            json!({"note":"orphan note","updated_at":"t"}),
        );
        put_setting(
            &db,
            "quiz.practice.v1:gone-quiz:gone-attempt",
            json!({"source_attempt_id":"gone-attempt","question_ids":["q9"],"created_at":"t"}),
        );
        db.execute(
            "INSERT INTO quiz_attempt_help(attempt_id,question_id,kind,created_at) VALUES('gone-attempt','q9','hint','t')",
            [],
        )
        .unwrap();
        put_setting(&db, "memory.v1:gone-notebook", json!({"enabled":true,"entries":[]}));

        let tx = db.transaction().unwrap();
        let purged = crate::api::delete_notebook_rows(&tx, &a).unwrap();
        tx.commit().unwrap();
        assert_eq!(purged["wrong_answer_notes"], json!(1), "only the owned note is purged");
        assert_eq!(purged["practice_scopes"], json!(1));
        assert_eq!(purged["help_rows"], json!(1));
        // The unprovable rows survive, and each inventory reports its own kind.
        assert!(get_setting(&db, "quiz.error_note.v1:gone-attempt:q9").is_some());
        assert!(get_setting(&db, "quiz.practice.v1:gone-quiz:gone-attempt").is_some());
        assert_eq!(
            db.query_row("SELECT COUNT(*) FROM quiz_attempt_help", [], |r| r.get::<_, i64>(0)).unwrap(),
            1
        );
        assert!(get_setting(&db, "memory.v1:gone-notebook").is_some());
        let wrong = crate::quizzes::wrong_answer_orphans(&db).unwrap();
        assert_eq!((wrong.notes, wrong.practice_scopes), (1, 1));
        assert_eq!(crate::learning::count_orphan_help(&db).unwrap(), 1);
        assert_eq!(crate::memory::count_orphans(&db).unwrap(), 1);
        assert_eq!(crate::learning::count_orphan_journal(&db).unwrap(), 0);
        assert_eq!(crate::learning::count_orphan_relations(&db).unwrap(), 0);
    }
}
