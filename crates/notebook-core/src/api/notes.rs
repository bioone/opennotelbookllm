//! Ordinary note commands. The editable row, history and notebook timestamp
//! must commit together, including when a transformation creates the note.
use crate::{
    ApiError, AppState, Result, jobs, note_revisions, now, optional_text, required, store,
};
use axum::{
    Json, Router,
    body::Bytes,
    extract::{Path, State},
    routing::{get, post},
};
use rusqlite::{Transaction, TransactionBehavior, params};
use serde_json::{Value, json};

pub(super) fn routes() -> Router<AppState> {
    Router::new()
        .route("/api/notes", post(create))
        .route("/api/notes/{id}", get(detail).patch(update).delete(remove))
}

async fn detail(State(state): State<AppState>, Path(id): Path<String>) -> Result<Json<Value>> {
    state
        .db_read(move |db| store::note_detail(db, &id))
        .await
        .map(Json)
}

pub(super) async fn write(
    state: &AppState,
    operation: impl FnOnce(&Transaction<'_>) -> Result<Value> + Send + 'static,
) -> Result<Json<Value>> {
    state
        .db(move |db| {
            let tx = db.transaction_with_behavior(TransactionBehavior::Immediate)?;
            let value = operation(&tx)?;
            tx.commit()?;
            Ok(value)
        })
        .await
        .map(Json)
}

async fn create(State(state): State<AppState>, Json(body): Json<Value>) -> Result<Json<Value>> {
    if body.get("selection").is_some_and(|value| !value.is_null()) {
        return create_selection(state, body).await;
    }
    let notebook = required(&body, "notebook_id", 100)?;
    let title = required(&body, "title", 500)?;
    let content = optional_text(&body, "content", 2_000_000)?.unwrap_or_default();
    let kind = optional_text(&body, "kind", 30)?.unwrap_or_else(|| "manual".into());
    if !matches!(kind.as_str(), "manual" | "answer" | "transformation") {
        return Err(ApiError::validation("笔记类型无效"));
    }
    write(&state, move |tx| {
        store::create_note(tx, &notebook, &title, &content, &kind)
    })
    .await
}

/// A note created from a passage selected while reading. The body is the
/// user's; the excerpt, parse and locator are verified and stored once, in the
/// same transaction that creates the note.
async fn create_selection(state: AppState, body: Value) -> Result<Json<Value>> {
    let notebook = required(&body, "notebook_id", 100)?;
    let title = required(&body, "title", 500)?;
    let content = required(&body, "content", 2_000_000)?;
    let request_id = required(&body, "request_id", 100)?;
    let selection = body.get("selection").cloned().unwrap_or(Value::Null);
    write(&state, move |tx| {
        crate::note_origins::save_selection(
            tx,
            crate::note_origins::SelectionSave {
                notebook_id: notebook,
                title,
                content,
                request_id,
                selection,
            },
        )
    })
    .await
}

/// Read and compare while holding the write transaction. Older clients omit
/// the precondition. Explicit null means the observed note had no revision.
fn checked_notebook(tx: &Transaction<'_>, id: &str, body: &Value) -> Result<String> {
    if !body.is_object() {
        return Err(ApiError::validation("笔记请求内容必须是对象"));
    }
    let note = store::note(tx, id)?;
    if let Some(base) = body.get("base_revision_id") {
        if !base.is_null() {
            required(body, "base_revision_id", 100)?;
        }
        if note.get("current_revision_id") != Some(base) {
            return Err(jobs::conflict("笔记已有新版本，请重新打开后再操作"));
        }
    }
    required(&note, "notebook_id", 100)
}

async fn update(
    State(state): State<AppState>,
    Path(id): Path<String>,
    Json(body): Json<Value>,
) -> Result<Json<Value>> {
    let title = optional_text(&body, "title", 500)?;
    if title.as_ref().is_some_and(|v| v.trim().is_empty()) {
        return Err(ApiError::validation("笔记标题不能为空"));
    }
    let content = optional_text(&body, "content", 2_000_000)?;
    if content
        .as_ref()
        .is_some_and(|value| value.trim().is_empty())
    {
        return Err(ApiError::validation("笔记正文不能为空，修改未保存"));
    }
    write(&state, move |tx| {
        let notebook = checked_notebook(tx, &id, &body)?;
        tx.execute(
            "UPDATE notes SET title=COALESCE(?1,title),content=COALESCE(?2,content),updated_at=?3 WHERE id=?4",
            params![title, content, now(), id],
        )?;
        note_revisions::record(tx, &id)?;
        store::touch(tx, &notebook)?;
        store::note_detail(tx, &id)
    })
    .await
}

async fn remove(
    State(state): State<AppState>,
    Path(id): Path<String>,
    raw: Bytes,
) -> Result<Json<Value>> {
    // The desktop sends Content-Type: application/json even on bodyless DELETE.
    let body = if raw.is_empty() {
        json!({})
    } else {
        serde_json::from_slice(&raw).map_err(|_| ApiError::validation("删除笔记请求格式无效"))?
    };
    write(&state, move |tx| {
        let notebook = checked_notebook(tx, &id, &body)?;
        tx.execute("DELETE FROM notes WHERE id=?1", [&id])?;
        store::touch(tx, &notebook)?;
        Ok(json!({"ok":true}))
    })
    .await
}
