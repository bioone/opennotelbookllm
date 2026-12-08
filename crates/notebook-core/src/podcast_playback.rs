//! Local podcast interrupt experiment (T18-A). Each saved line maps to a fixed
//! two-second segment so a test can interrupt at an exact millisecond, answer
//! from that line's evidence, and resume without drifting the timeline.
use crate::{ApiError, AppState, Result, id, now, providers, required};
use axum::{Json, Router, extract::{Path, State}, routing::{get, post}};
use rusqlite::{Connection, OptionalExtension, params};
use serde::Deserialize;
use serde_json::{Value, json};

pub const LINE_MS: i64 = 2_000;

pub(crate) fn routes() -> Router<AppState> {
    Router::new()
        .route("/api/notebooks/{notebook_id}/podcasts/{episode_id}/playback", get(playback_detail))
        .route("/api/notebooks/{notebook_id}/podcasts/{episode_id}/playback/interrupt", post(interrupt))
        .route("/api/notebooks/{notebook_id}/podcasts/{episode_id}/playback/resume", post(resume))
}

pub(crate) fn migrate(tx: &Connection) -> Result<()> {
    tx.execute_batch(
        "CREATE TABLE IF NOT EXISTS podcast_playback(
            episode_id TEXT PRIMARY KEY REFERENCES podcast_episodes(id) ON DELETE CASCADE,
            position_ms INTEGER NOT NULL,
            status TEXT NOT NULL CHECK(status IN ('playing','paused')),
            updated_at TEXT NOT NULL
         );
         CREATE TABLE IF NOT EXISTS podcast_playback_events(
            id TEXT PRIMARY KEY,
            episode_id TEXT NOT NULL REFERENCES podcast_episodes(id) ON DELETE CASCADE,
            seq INTEGER NOT NULL,
            kind TEXT NOT NULL CHECK(kind IN ('interrupt','answer','resume')),
            position_ms INTEGER NOT NULL,
            question TEXT,
            answer TEXT,
            evidence_excerpt TEXT,
            evidence_id TEXT,
            created_at TEXT NOT NULL,
            UNIQUE(episode_id, seq)
         );
         UPDATE schema_meta SET version=25;",
    )?;
    Ok(())
}

#[derive(Deserialize)]
struct InterruptBody {
    position_ms: i64,
    question: String,
}

#[derive(Clone)]
struct Line {
    position: i64,
    text: String,
    evidence_id: String,
    evidence: String,
}

fn load_lines(db: &Connection, episode_id: &str) -> Result<Vec<Line>> {
    let mut stmt = db.prepare(
        "SELECT position, text, evidence_id, evidence FROM podcast_lines WHERE episode_id=?1 ORDER BY position",
    )?;
    Ok(stmt.query_map([episode_id], |row| {
        Ok(Line {
            position: row.get(0)?,
            text: row.get(1)?,
            evidence_id: row.get(2)?,
            evidence: row.get(3)?,
        })
    })?.collect::<std::result::Result<Vec<_>, _>>()?)
}

fn ensure_voiced(db: &Connection, notebook_id: &str, episode_id: &str) -> Result<(String, Vec<Line>)> {
    crate::podcast::verify_episode(db, notebook_id, episode_id)?;
    let (status, briefing): (String, String) = db.query_row(
        "SELECT status, briefing FROM podcast_episodes WHERE id=?1",
        [episode_id],
        |row| Ok((row.get(0)?, row.get(1)?)),
    )?;
    if status != "voiced" {
        return Err(ApiError::validation("只有已合成音频的播客可以插话"));
    }
    let lines = load_lines(db, episode_id)?;
    if lines.is_empty() {
        return Err(ApiError::validation("播客还没有可定位的台词"));
    }
    Ok((briefing, lines))
}

fn line_at(position_ms: i64, lines: &[Line]) -> Result<&Line> {
    if position_ms < 0 || position_ms >= lines.len() as i64 * LINE_MS {
        return Err(ApiError::validation("插话时间超出节目时长"));
    }
    let index = (position_ms / LINE_MS).min(lines.len() as i64 - 1) as usize;
    Ok(&lines[index])
}

fn next_seq(db: &Connection, episode_id: &str) -> Result<i64> {
    let seq: Option<i64> = db.query_row(
        "SELECT MAX(seq) FROM podcast_playback_events WHERE episode_id=?1",
        [episode_id],
        |row| row.get(0),
    ).optional()?.flatten();
    Ok(seq.unwrap_or(-1) + 1)
}

fn insert_event(
    db: &Connection,
    episode_id: &str,
    seq: i64,
    kind: &str,
    position_ms: i64,
    question: Option<&str>,
    answer: Option<&str>,
    evidence_excerpt: Option<&str>,
    evidence_id: Option<&str>,
) -> Result<()> {
    db.execute(
        "INSERT INTO podcast_playback_events(id, episode_id, seq, kind, position_ms, question, answer, evidence_excerpt, evidence_id, created_at)
         VALUES(?1,?2,?3,?4,?5,?6,?7,?8,?9,?10)",
        params![id(), episode_id, seq, kind, position_ms, question, answer, evidence_excerpt, evidence_id, now()],
    )?;
    Ok(())
}

fn upsert_playback(db: &Connection, episode_id: &str, position_ms: i64, status: &str) -> Result<()> {
    db.execute(
        "INSERT INTO podcast_playback(episode_id, position_ms, status, updated_at) VALUES(?1,?2,?3,?4)
         ON CONFLICT(episode_id) DO UPDATE SET position_ms=excluded.position_ms, status=excluded.status, updated_at=excluded.updated_at",
        params![episode_id, position_ms, status, now()],
    )?;
    Ok(())
}

fn load_playback(db: &Connection, episode_id: &str, lines: &[Line]) -> Result<Value> {
    let (position_ms, status): (i64, String) = db.query_row(
        "SELECT position_ms, status FROM podcast_playback WHERE episode_id=?1",
        [episode_id],
        |row| Ok((row.get(0)?, row.get(1)?)),
    ).optional()?.unwrap_or((0, "playing".into()));
    let mut stmt = db.prepare(
        "SELECT kind, position_ms, question, answer, evidence_excerpt, evidence_id, created_at, seq FROM podcast_playback_events WHERE episode_id=?1 ORDER BY seq",
    )?;
    let events = stmt.query_map([episode_id], |row| {
        Ok(json!({
            "kind": row.get::<_, String>(0)?,
            "position_ms": row.get::<_, i64>(1)?,
            "question": row.get::<_, Option<String>>(2)?,
            "answer": row.get::<_, Option<String>>(3)?,
            "evidence_excerpt": row.get::<_, Option<String>>(4)?,
            "evidence_id": row.get::<_, Option<String>>(5)?,
            "created_at": row.get::<_, String>(6)?,
            "seq": row.get::<_, i64>(7)?,
        }))
    })?.collect::<std::result::Result<Vec<_>, _>>()?;
    Ok(json!({
        "position_ms": position_ms,
        "status": status,
        "line_duration_ms": LINE_MS,
        "duration_ms": lines.len() as i64 * LINE_MS,
        "events": events,
    }))
}

async fn playback_detail(
    State(state): State<AppState>,
    Path((notebook_id, episode_id)): Path<(String, String)>,
) -> Result<Json<Value>> {
    Ok(Json(state.db_read(move |db| {
        let (_, lines) = ensure_voiced(db, &notebook_id, &episode_id)?;
        load_playback(db, &episode_id, &lines)
    }).await?))
}

async fn interrupt(
    State(state): State<AppState>,
    Path((notebook_id, episode_id)): Path<(String, String)>,
    Json(body): Json<InterruptBody>,
) -> Result<Json<Value>> {
    let question = required(&json!({"question": body.question}), "question", 1_000)?;
    let provider = providers::snapshot(&state, None).await?;
    let position_ms = body.position_ms;
    let episode_key = episode_id.clone();
    let notebook_key = notebook_id.clone();
    let result = state.db(move |db| {
        let (briefing, lines) = ensure_voiced(db, &notebook_key, &episode_key)?;
        let line = line_at(position_ms, &lines)?;
        Ok((briefing, line.clone(), lines))
    }).await?;
    let (briefing, line, lines) = result;
    let system = "你是播客互动主持人。听众在收听时插话提问。只能依据给出的简报和当前台词绑定的证据摘录作答，回答里必须包含该摘录的一个连续片段，不要编造。";
    let user = format!(
        "节目简报：{briefing}\n当前台词：{}\n证据摘录：{}\n听众问题：{question}",
        line.text, line.evidence
    );
    let (answer, _) = providers::chat(
        &state,
        &provider,
        system,
        &[json!({"role":"user","content":user})],
    ).await?;
    if !answer.contains(&line.evidence) {
        return Err(ApiError::validation("插话回答没有绑定当前台词的证据摘录"));
    }
    let evidence_excerpt = line.evidence.clone();
    let evidence_id_value = line.evidence_id.clone();
    let line_position = line.position;
    let episode_key = episode_id.clone();
    let answer_response = answer.clone();
    let answer_text = answer;
    let evidence = evidence_excerpt.clone();
    let evidence_id = evidence_id_value.clone();
    let detail = state.db(move |db| {
        let tx = db.transaction()?;
        let seq = next_seq(&tx, &episode_key)?;
        insert_event(&tx, &episode_key, seq, "interrupt", position_ms, Some(&question), None, None, None)?;
        insert_event(&tx, &episode_key, seq + 1, "answer", position_ms, None, Some(&answer_text), Some(&evidence), Some(&evidence_id))?;
        upsert_playback(&tx, &episode_key, position_ms, "paused")?;
        tx.commit()?;
        load_playback(db, &episode_key, &lines)
    }).await?;
    Ok(Json(json!({
        "resume_position_ms": position_ms,
        "answer": answer_response,
        "evidence_excerpt": evidence_excerpt,
        "evidence_id": evidence_id_value,
        "line_position": line_position,
        "playback": detail,
    })))
}

async fn resume(
    State(state): State<AppState>,
    Path((notebook_id, episode_id)): Path<(String, String)>,
) -> Result<Json<Value>> {
    let detail = state.db(move |db| {
        let tx = db.transaction()?;
        let (_, lines) = ensure_voiced(&tx, &notebook_id, &episode_id)?;
        let position_ms: i64 = tx.query_row(
            "SELECT position_ms FROM podcast_playback WHERE episode_id=?1",
            [&episode_id],
            |row| row.get(0),
        ).optional()?.unwrap_or(0);
        let seq = next_seq(&tx, &episode_id)?;
        insert_event(&tx, &episode_id, seq, "resume", position_ms, None, None, None, None)?;
        upsert_playback(&tx, &episode_id, position_ms, "playing")?;
        tx.commit()?;
        load_playback(db, &episode_id, &lines)
    }).await?;
    Ok(Json(json!({ "position_ms": detail["position_ms"], "playback": detail })))
}