//! Podcast playback checkpoints and the legacy text and measured voice entry points.
mod operations;
mod state;
mod voice;

use crate::{ApiError, AppState, Result, providers, required};
use axum::{
    Json, Router,
    body::Bytes,
    extract::{Path, State},
    routing::{get, post},
};
use rusqlite::{Connection, TransactionBehavior};
use serde::Deserialize;
use serde_json::{Value, json};

pub const LINE_MS: i64 = 2_000;

pub(crate) fn routes() -> Router<AppState> {
    Router::new()
        .route(
            "/api/notebooks/{notebook_id}/podcasts/{episode_id}/playback",
            get(playback_detail),
        )
        .route(
            "/api/notebooks/{notebook_id}/podcasts/{episode_id}/playback/interrupt",
            post(interrupt),
        )
        .route(
            "/api/notebooks/{notebook_id}/podcasts/{episode_id}/playback/resume",
            post(resume),
        )
        .route(
            "/api/notebooks/{notebook_id}/podcasts/{episode_id}/playback/voice-pause",
            post(voice::pause),
        )
        .route(
            "/api/notebooks/{notebook_id}/podcasts/{episode_id}/playback/voice-interrupt",
            post(voice::interrupt),
        )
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

pub(crate) fn migrate_voice(db: &Connection) -> Result<()> {
    operations::migrate(db)
}

pub(crate) fn reconcile_voice_on_startup(db: &Connection) -> Result<()> {
    operations::reconcile(db)
}

#[derive(Deserialize)]
struct InterruptBody {
    position_ms: i64,
    question: String,
}

async fn playback_detail(
    State(state): State<AppState>,
    Path((notebook, episode)): Path<(String, String)>,
) -> Result<Json<Value>> {
    let assets = state.assets.clone();
    Ok(Json(
        state
            .db_read(move |db| {
                let tx = db.unchecked_transaction()?;
                let context = state::load_episode(&tx, &assets, &notebook, &episode)?;
                state::detail(&tx, &episode, &context)
            })
            .await?,
    ))
}

async fn interrupt(
    State(state): State<AppState>,
    Path((notebook, episode)): Path<(String, String)>,
    Json(body): Json<InterruptBody>,
) -> Result<Json<Value>> {
    let question = required(&json!({"question":body.question}), "question", 1_000)?;
    let position = body.position_ms;
    let assets = state.assets.clone();
    let (notebook_key, episode_key) = (notebook.clone(), episode.clone());
    let (briefing, line, proof, timeline, bookmark, anchor) = state
        .db_read(move |db| {
            let tx = db.unchecked_transaction()?;
            let context = state::load_episode(&tx, &assets, &notebook_key, &episode_key)?;
            let line = context.line_at(position)?.clone();
            let proof = state::verify_evidence(&tx, &notebook_key, &context, &line)?;
            let timeline = context.timeline_id().map(str::to_owned);
            let bookmark = state::raw_bookmark(&tx, &episode_key)?;
            let anchor = state::anchor(&tx, &episode_key)?;
            Ok((context.briefing, line, proof, timeline, bookmark, anchor))
        })
        .await?;
    let provider = providers::snapshot(&state, None).await?;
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
    )
    .await?;
    if !answer.contains(&line.evidence) {
        return Err(ApiError::validation("插话回答没有绑定当前台词的证据摘录"));
    }
    let assets = state.assets.clone();
    let response = state
        .db(move |db| {
            let tx = db.transaction_with_behavior(TransactionBehavior::Immediate)?;
            let current = state::load_episode(&tx, &assets, &notebook, &episode)?;
            let selected = current.line_at(position)?;
            if current.timeline_id() != timeline.as_deref()
                || state::raw_bookmark(&tx, &episode)? != bookmark
                || state::anchor(&tx, &episode)? != anchor
                || selected != &line
                || state::verify_evidence(&tx, &notebook, &current, selected)? != proof
            {
                return Err(operations::changed());
            }
            operations::cancel(&tx, &episode)?;
            let seq = state::next_seq(&tx, &episode)?;
            state::insert_event(
                &tx,
                &episode,
                seq,
                "interrupt",
                position,
                Some(&question),
                None,
                None,
                None,
            )?;
            state::insert_event(
                &tx,
                &episode,
                seq + 1,
                "answer",
                position,
                None,
                Some(&answer),
                Some(&line.evidence),
                Some(&line.evidence_id),
            )?;
            state::upsert_playback(&tx, &episode, position, "paused")?;
            state::save_anchor(&tx, &episode, timeline.as_deref(), position, None)?;
            let playback = state::detail(&tx, &episode, &current)?;
            tx.commit()?;
            Ok(json!({
                "resume_position_ms":position,"answer":answer,
                "evidence_excerpt":line.evidence,"evidence_id":line.evidence_id,
                "line_position":line.position,"playback":playback,
            }))
        })
        .await?;
    state.job_cancellations.send_modify(|_| {});
    Ok(Json(response))
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct ResumeBody {
    timeline_id: Option<String>,
}

async fn resume(
    State(state): State<AppState>,
    Path((notebook, episode)): Path<(String, String)>,
    body: Bytes,
) -> Result<Json<Value>> {
    let requested = if body.is_empty() {
        None
    } else {
        serde_json::from_slice::<ResumeBody>(&body)?.timeline_id
    };
    let assets = state.assets.clone();
    let detail = state
        .db(move |db| {
            let tx = db.transaction_with_behavior(TransactionBehavior::Immediate)?;
            let context = state::load_episode(&tx, &assets, &notebook, &episode)?;
            if requested
                .as_deref()
                .is_some_and(|value| context.timeline_id() != Some(value))
            {
                return Err(operations::changed());
            }
            let position = state::bookmark(&tx, &episode, &context)?.position_ms;
            operations::cancel(&tx, &episode)?;
            let seq = state::next_seq(&tx, &episode)?;
            state::insert_event(
                &tx, &episode, seq, "resume", position, None, None, None, None,
            )?;
            state::upsert_playback(&tx, &episode, position, "playing")?;
            state::save_anchor(&tx, &episode, context.timeline_id(), position, None)?;
            let result = state::detail(&tx, &episode, &context)?;
            tx.commit()?;
            Ok(result)
        })
        .await?;
    state.job_cancellations.send_modify(|_| {});
    Ok(Json(
        json!({"position_ms":detail["position_ms"],"playback":detail}),
    ))
}
