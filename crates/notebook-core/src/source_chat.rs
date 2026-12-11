//! Source-owned conversations, deliberately separate from notebook chat and retrieval.
use crate::grounded_reply::Outcome;
use crate::{ApiError, AppState, Result, id, now, optional_text, required, store};
use axum::{
    Json, Router,
    extract::{Path, State},
    routing::get,
};
use rusqlite::{Connection, OptionalExtension, Row, params};
use serde::Serialize;
use serde_json::{Value, json};

const MAX_SESSIONS: i64 = 1000;
const MAX_TITLE: usize = 500;
const MAX_TURNS: i64 = 10_000;
const MAX_QUESTION: usize = 20_000;
const MAX_ANSWER: usize = 100_000;
pub(crate) const INPUT_CEILING: usize = 50_000;
const MAX_CITATIONS: usize = 200;
mod answer;
pub(crate) mod backup;
mod save;

pub(crate) fn migrate(db: &Connection) -> Result<()> {
    db.execute_batch(
        "ALTER TABLE providers ADD COLUMN source_chat_context_tokens INTEGER;
        CREATE TABLE source_chat_sessions(
            id TEXT PRIMARY KEY, source_id TEXT NOT NULL REFERENCES sources(id) ON DELETE CASCADE,
            title TEXT NOT NULL, provider_id TEXT REFERENCES providers(id) ON DELETE SET NULL,
            created_at TEXT NOT NULL, updated_at TEXT NOT NULL, instance TEXT NOT NULL
        );
        CREATE INDEX idx_source_chat_source ON source_chat_sessions(source_id, created_at, id);
        CREATE TABLE source_chat_turns(
            seq INTEGER PRIMARY KEY AUTOINCREMENT, id TEXT NOT NULL UNIQUE,
            session_id TEXT NOT NULL REFERENCES source_chat_sessions(id) ON DELETE CASCADE,
            question TEXT NOT NULL, answer TEXT NOT NULL, citations TEXT NOT NULL,
            context_truncated INTEGER NOT NULL, created_at TEXT NOT NULL, evidence_scope TEXT
        );
        CREATE INDEX idx_source_chat_turn_session ON source_chat_turns(session_id, seq);
        UPDATE schema_meta SET version=5;",
    )?;
    Ok(())
}

pub(crate) fn routes() -> Router<AppState> {
    Router::new()
        .route(
            "/api/notebooks/{notebook_id}/sources/{source_id}/chat/sessions",
            get(list).post(create),
        )
        .route(
            "/api/notebooks/{notebook_id}/sources/{source_id}/chat/sessions/{session_id}",
            get(detail).patch(update).delete(remove),
        )
        .route(
            "/api/notebooks/{notebook_id}/sources/{source_id}/chat/sessions/{session_id}/messages",
            axum::routing::post(answer::send),
        )
        .route(
            "/api/notebooks/{notebook_id}/sources/{source_id}/chat/sessions/{session_id}/messages/stream",
            axum::routing::post(answer::stream),
        )
        .route(
            "/api/notebooks/{notebook_id}/sources/{source_id}/chat/sessions/{session_id}/messages/{message_id}/save-as-note",
            axum::routing::post(save::save),
        )
}

#[derive(Serialize)]
struct Session {
    id: String,
    source_id: String,
    title: String,
    provider_id: Option<String>,
    created_at: String,
    updated_at: String,
    turn_count: i64,
}

const SESSION_SELECT: &str =
    "SELECT s.id,s.source_id,s.title,s.provider_id,s.created_at,s.updated_at,
    (SELECT COUNT(*) FROM source_chat_turns WHERE session_id=s.id) FROM source_chat_sessions s";

fn session_row(row: &Row<'_>) -> rusqlite::Result<Session> {
    Ok(Session {
        id: row.get(0)?,
        source_id: row.get(1)?,
        title: row.get(2)?,
        provider_id: row.get(3)?,
        created_at: row.get(4)?,
        updated_at: row.get(5)?,
        turn_count: row.get(6)?,
    })
}

fn session(db: &Connection, source: &str, session: &str) -> Result<Session> {
    db.query_row(
        &format!("{SESSION_SELECT} WHERE s.source_id=?1 AND s.id=?2"),
        params![source, session],
        session_row,
    )
    .optional()?
    .ok_or_else(|| ApiError::missing("资料会话"))
}

fn sessions(db: &Connection, source: &str) -> Result<Vec<Session>> {
    let mut stmt = db.prepare(&format!(
        "{SESSION_SELECT} WHERE s.source_id=?1 ORDER BY s.created_at DESC,s.id"
    ))?;
    Ok(stmt
        .query_map([source], session_row)?
        .collect::<rusqlite::Result<_>>()?)
}

fn link_revision(db: &Connection, notebook: &str, source: &str) -> Result<String> {
    db.query_row(
        "SELECT chat_revision FROM notebook_sources WHERE notebook_id=?1 AND source_id=?2",
        params![notebook, source],
        |r| r.get(0),
    )
    .optional()?
    .ok_or_else(|| ApiError::missing("笔记本与资料的关联"))
}

fn title(body: &Value) -> Result<Option<String>> {
    body.get("title")
        .map(|_| required(body, "title", MAX_TITLE).map(|v| v.trim().to_owned()))
        .transpose()
}

fn provider_id(body: &Value) -> Result<Option<String>> {
    optional_text(body, "provider_id", 100)
}

fn validate_fields(body: &Value, fields: &[&str]) -> Result<()> {
    if body
        .as_object()
        .is_none_or(|object| object.keys().any(|key| !fields.contains(&key.as_str())))
    {
        return Err(ApiError::validation(format!(
            "单资料对话只接受字段：{}",
            fields.join("、")
        )));
    }
    Ok(())
}

async fn list(
    State(state): State<AppState>,
    Path((notebook, source)): Path<(String, String)>,
) -> Result<Json<Vec<Session>>> {
    Ok(Json(
        state
            .db(move |db| {
                link_revision(db, &notebook, &source)?;
                sessions(db, &source)
            })
            .await?,
    ))
}

async fn create(
    State(state): State<AppState>,
    Path((notebook, source)): Path<(String, String)>,
    Json(body): Json<Value>,
) -> Result<Json<Session>> {
    validate_fields(&body, &["title", "provider_id"])?;
    let title = title(&body)?.unwrap_or_else(|| "新资料对话".into());
    let provider = provider_id(&body)?;
    Ok(Json(state.db(move |db| {
        link_revision(db, &notebook, &source)?;
        if let Some(provider) = provider.as_deref() {
            store::provider(db, Some(provider))?;
        }
        let count: i64 = db.query_row("SELECT COUNT(*) FROM source_chat_sessions WHERE source_id=?1", [&source], |row| row.get(0))?;
        if count >= MAX_SESSIONS {
            return Err(ApiError::validation("该资料的会话已达上限，请先删除不需要的会话"));
        }
        let sid = id();
        db.execute("INSERT INTO source_chat_sessions(id,source_id,title,provider_id,created_at,updated_at,instance) VALUES(?1,?2,?3,?4,?5,?5,?6)", params![sid,source,title,provider,now(),id()])?;
        session(db, &source, &sid)
    }).await?))
}

async fn detail(
    State(state): State<AppState>,
    Path((notebook, source, sid)): Path<(String, String, String)>,
) -> Result<Json<Value>> {
    Ok(Json(
        state
            .db(move |db| {
                link_revision(db, &notebook, &source)?;
                let session = session(db, &source, &sid)?;
                let turns = turns(db, &sid)?;
                Ok(json!({"session":session,"turns":turns}))
            })
            .await?,
    ))
}

async fn update(
    State(state): State<AppState>,
    Path((notebook, source, sid)): Path<(String, String, String)>,
    Json(body): Json<Value>,
) -> Result<Json<Session>> {
    validate_fields(&body, &["title", "provider_id"])?;
    let title = title(&body)?;
    let provider = provider_id(&body)?;
    let set_provider = body.get("provider_id").is_some();
    Ok(Json(state.db(move |db| {
        link_revision(db, &notebook, &source)?;
        session(db, &source, &sid)?;
        if let Some(provider) = provider.as_deref() {
            store::provider(db, Some(provider))?;
        }
        db.execute("UPDATE source_chat_sessions SET title=COALESCE(?1,title),provider_id=CASE WHEN ?2 THEN ?3 ELSE provider_id END,
            updated_at=CASE WHEN ?1 IS NOT NULL AND ?1<>title THEN ?4 ELSE updated_at END WHERE id=?5 AND source_id=?6",
            params![title,set_provider,provider,now(),sid,source])?;
        session(db, &source, &sid)
    }).await?))
}

async fn remove(
    State(state): State<AppState>,
    Path((notebook, source, sid)): Path<(String, String, String)>,
) -> Result<Json<Value>> {
    state
        .db(move |db| {
            link_revision(db, &notebook, &source)?;
            if db.execute(
                "DELETE FROM source_chat_sessions WHERE id=?1 AND source_id=?2",
                params![sid, source],
            )? == 0
            {
                return Err(ApiError::missing("资料会话"));
            }
            Ok(())
        })
        .await?;
    Ok(Json(json!({"ok":true})))
}

#[derive(Debug, PartialEq, Eq, Serialize)]
struct Turn {
    id: String,
    question: String,
    answer: String,
    citations: Vec<Value>,
    context_truncated: bool,
    created_at: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    answer_outcome: Option<Outcome>,
    /// The chapter a chapter question read. A question about the whole source
    /// has none.
    #[serde(skip_serializing_if = "Option::is_none")]
    epub_chapter: Option<Value>,
}

fn stored_outcome(raw: Option<&str>) -> Result<Option<Outcome>> {
    Ok(match raw {
        None => None,
        Some("answered") => Some(Outcome::Answered),
        Some("legacy_unverified") => Some(Outcome::LegacyUnverified),
        Some("insufficient") => Some(Outcome::Insufficient),
        Some("partial") => Some(Outcome::Partial),
        Some("conflict") => Some(Outcome::Conflict),
        Some(_) => return Err(ApiError::internal("资料对话的已保存回答类型无效")),
    })
}

/// A saved chapter is read back in its stored shape. Anything stored that is
/// not a chapter cannot be shown as one.
fn stored_chapter(raw: Option<&str>) -> Result<Option<Value>> {
    raw.map(|raw| {
        let value = serde_json::from_str::<Value>(raw)?;
        Ok(crate::epub_chapters::decode_one(&value)?.json())
    })
    .transpose()
}

fn turns(db: &Connection, sid: &str) -> Result<Vec<Turn>> {
    let mut stmt = db.prepare("SELECT id,question,answer,citations,context_truncated,created_at,answer_outcome,epub_chapter FROM source_chat_turns WHERE session_id=?1 ORDER BY seq")?;
    let mut rows = stmt.query([sid])?;
    let mut turns = Vec::new();
    while let Some(row) = rows.next()? {
        let citations: String = row.get(3)?;
        turns.push(Turn {
            id: row.get(0)?,
            question: row.get(1)?,
            answer: row.get(2)?,
            citations: serde_json::from_str(&citations)?,
            context_truncated: row.get(4)?,
            created_at: row.get(5)?,
            answer_outcome: stored_outcome(row.get::<_, Option<String>>(6)?.as_deref())?,
            epub_chapter: stored_chapter(row.get::<_, Option<String>>(7)?.as_deref())?,
        });
    }
    Ok(turns)
}

fn insert_turn(db: &Connection, sid: &str, turn: &Turn, scope: Option<&str>) -> Result<()> {
    let chapter = turn
        .epub_chapter
        .as_ref()
        .map(serde_json::to_string)
        .transpose()?;
    db.execute("INSERT INTO source_chat_turns(id,session_id,question,answer,citations,context_truncated,created_at,evidence_scope,answer_outcome,epub_chapter) VALUES(?1,?2,?3,?4,?5,?6,?7,?8,?9,?10)",
        params![turn.id,sid,turn.question,turn.answer,serde_json::to_string(&turn.citations)?,turn.context_truncated,turn.created_at,scope,turn.answer_outcome.as_ref().map(|outcome| outcome.as_str()),chapter])?;
    Ok(())
}
