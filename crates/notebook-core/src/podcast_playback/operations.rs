//! An explicit pause and a one-shot receipt scope each voice request.
use super::state::{self, EvidenceScope, Line};
use crate::{ApiError, AppState, Result, id, jobs, now};
use rusqlite::{Connection, TransactionBehavior, params};
use serde_json::Value;
use std::path::Path;

const MAX_RECEIPTS: i64 = 1_000;

pub(super) fn migrate(db: &Connection) -> Result<()> {
    db.execute_batch(
        "CREATE TABLE IF NOT EXISTS podcast_voice_pauses(
            episode_id TEXT PRIMARY KEY REFERENCES podcast_episodes(id) ON DELETE CASCADE,
            timeline_id TEXT NOT NULL,
            position_ms INTEGER NOT NULL CHECK(position_ms>=0),
            pause_id TEXT
         );
         CREATE TABLE IF NOT EXISTS podcast_voice_operations(
            episode_id TEXT NOT NULL REFERENCES podcast_episodes(id) ON DELETE CASCADE,
            request_id TEXT NOT NULL,
            pause_id TEXT NOT NULL,
            status TEXT NOT NULL CHECK(status IN ('running','completed','failed','cancelled','interrupted')),
            stage TEXT NOT NULL CHECK(stage IN ('transcribing','answering','speaking')),
            updated_at TEXT NOT NULL,
            PRIMARY KEY(episode_id,request_id)
         );
         CREATE UNIQUE INDEX IF NOT EXISTS idx_podcast_voice_running
            ON podcast_voice_operations(episode_id) WHERE status='running';",
    )?;
    Ok(())
}

pub(super) fn reconcile(db: &Connection) -> Result<()> {
    db.execute(
        "UPDATE podcast_voice_operations SET status='interrupted',updated_at=?1 WHERE status='running'",
        [now()],
    )?;
    Ok(())
}

pub(super) fn cancel(db: &Connection, episode: &str) -> Result<()> {
    db.execute(
        "UPDATE podcast_voice_operations SET status='cancelled',updated_at=?1
         WHERE episode_id=?2 AND status='running'",
        params![now(), episode],
    )?;
    Ok(())
}

pub(super) fn changed() -> ApiError {
    jobs::conflict("播客已恢复播放、暂停位置或资料有变，请重新暂停后再提问")
}

pub(super) fn pause(
    db: &mut Connection,
    assets: &Path,
    notebook: &str,
    episode: &str,
    timeline: &str,
    position_ms: i64,
) -> Result<Value> {
    let tx = db.transaction_with_behavior(TransactionBehavior::Immediate)?;
    let context = state::load_episode(&tx, assets, notebook, episode)?;
    if context.timeline_id() != Some(timeline) {
        return Err(changed());
    }
    context.line_at(position_ms)?;
    let current = state::raw_bookmark(&tx, episode)?;
    let same_pause = current.status == "paused"
        && current.position_ms == position_ms
        && state::anchor(&tx, episode)?.is_some_and(|anchor| {
            anchor.timeline_id == timeline
                && anchor.position_ms == position_ms
                && anchor.pause_id.is_some()
        });
    if !same_pause {
        cancel(&tx, episode)?;
        state::upsert_playback(&tx, episode, position_ms, "paused")?;
        state::save_anchor(&tx, episode, Some(timeline), position_ms, Some(&id()))?;
    }
    let playback = state::detail(&tx, episode, &context)?;
    tx.commit()?;
    Ok(playback)
}

#[derive(Clone)]
pub(super) struct Round {
    pub(super) notebook: String,
    pub(super) episode: String,
    pub(super) timeline: String,
    pub(super) position_ms: i64,
    pub(super) request_id: String,
    pub(super) line: Line,
    pause_id: String,
    evidence: EvidenceScope,
}

fn matching_pause(
    db: &Connection,
    episode: &str,
    timeline: &str,
    position_ms: i64,
) -> Result<String> {
    let current = state::raw_bookmark(db, episode)?;
    if current.status != "paused" || current.position_ms != position_ms {
        return Err(changed());
    }
    state::anchor(db, episode)?
        .filter(|anchor| anchor.timeline_id == timeline && anchor.position_ms == position_ms)
        .and_then(|anchor| anchor.pause_id)
        .ok_or_else(changed)
}

pub(super) fn claim(
    db: &mut Connection,
    assets: &Path,
    notebook: String,
    episode: String,
    timeline: String,
    position_ms: i64,
    request_id: String,
) -> Result<Round> {
    let tx = db.transaction_with_behavior(TransactionBehavior::Immediate)?;
    let context = state::load_episode(&tx, assets, &notebook, &episode)?;
    let (seen, running, count): (bool, bool, i64) = tx.query_row(
        "SELECT EXISTS(SELECT 1 FROM podcast_voice_operations WHERE episode_id=?1 AND request_id=?2),
                EXISTS(SELECT 1 FROM podcast_voice_operations WHERE episode_id=?1 AND status='running'),
                (SELECT count(*) FROM podcast_voice_operations WHERE episode_id=?1)",
        params![episode, request_id],
        |row| Ok((row.get(0)?, row.get(1)?, row.get(2)?)),
    )?;
    if seen {
        return Err(jobs::conflict("这段语音已提交过，请重新录制再提问"));
    }
    if running {
        return Err(jobs::conflict("上一段语音仍在处理，请继续收听或等待完成"));
    }
    if count >= MAX_RECEIPTS {
        return Err(ApiError::validation("这个节目已达到语音提问次数上限"));
    }
    if context.timeline_id() != Some(timeline.as_str()) {
        return Err(changed());
    }
    let pause_id = matching_pause(&tx, &episode, &timeline, position_ms)?;
    let line = context.line_at(position_ms)?.clone();
    let evidence = state::verify_evidence(&tx, &notebook, &context, &line)?;
    tx.execute(
        "INSERT INTO podcast_voice_operations(episode_id,request_id,pause_id,status,stage,updated_at)
         VALUES(?1,?2,?3,'running','transcribing',?4)",
        params![episode, request_id, pause_id, now()],
    )?;
    tx.commit()?;
    Ok(Round {
        notebook,
        episode,
        timeline,
        position_ms,
        request_id,
        line,
        pause_id,
        evidence,
    })
}

fn is_running(db: &Connection, round: &Round) -> Result<bool> {
    Ok(db.query_row(
        "SELECT EXISTS(SELECT 1 FROM podcast_voice_operations
         WHERE episode_id=?1 AND request_id=?2 AND pause_id=?3 AND status='running')",
        params![round.episode, round.request_id, round.pause_id],
        |row| row.get(0),
    )?)
}

pub(super) enum Step {
    Transcribing,
    Answering,
    Speaking,
    Complete,
}

pub(super) async fn advance(state: &AppState, round: &Round, step: Step) -> Result<()> {
    let round = round.clone();
    let assets = state.assets.clone();
    state
        .db(move |db| {
            let tx = db.transaction_with_behavior(TransactionBehavior::Immediate)?;
            if !is_running(&tx, &round)?
                || matching_pause(&tx, &round.episode, &round.timeline, round.position_ms)?
                    != round.pause_id
            {
                return Err(changed());
            }
            let context = state::load_episode(&tx, &assets, &round.notebook, &round.episode)?;
            if context.timeline_id() != Some(round.timeline.as_str()) {
                return Err(changed());
            }
            let selected = context.line_at(round.position_ms)?;
            if selected != &round.line
                || state::verify_evidence(&tx, &round.notebook, &context, selected)?
                    != round.evidence
            {
                return Err(changed());
            }
            let (status, stage) = match step {
                Step::Transcribing => ("running", "transcribing"),
                Step::Answering => ("running", "answering"),
                Step::Speaking => ("running", "speaking"),
                Step::Complete => ("completed", "speaking"),
            };
            tx.execute(
                "UPDATE podcast_voice_operations SET status=?1,stage=?2,updated_at=?3
             WHERE episode_id=?4 AND request_id=?5 AND pause_id=?6 AND status='running'",
                params![
                    status,
                    stage,
                    now(),
                    round.episode,
                    round.request_id,
                    round.pause_id
                ],
            )?;
            tx.commit()?;
            Ok(())
        })
        .await
}

pub(super) async fn wait_revoked(state: &AppState, round: &Round) -> Result<Value> {
    let mut changes = state.job_cancellations.subscribe();
    loop {
        let round = round.clone();
        // A just-completed receipt still owns its response. An unrelated job
        // wakeup between the completion commit and HTTP return cannot revoke it.
        let admitted: bool = state.db_read(move |db| {
            Ok(db.query_row(
                "SELECT EXISTS(SELECT 1 FROM podcast_voice_operations
                 WHERE episode_id=?1 AND request_id=?2 AND pause_id=?3 AND status IN ('running','completed'))",
                params![round.episode, round.request_id, round.pause_id],
                |row| row.get(0),
            )?)
        }).await?;
        if !admitted {
            return Err(changed());
        }
        changes.changed().await.map_err(|_| changed())?;
    }
}

pub(super) async fn fail(state: &AppState, round: Round) -> Result<()> {
    state
        .db(move |db| {
            db.execute(
                "UPDATE podcast_voice_operations SET status='failed',updated_at=?1
             WHERE episode_id=?2 AND request_id=?3 AND pause_id=?4 AND status='running'",
                params![now(), round.episode, round.request_id, round.pause_id],
            )?;
            Ok(())
        })
        .await
}
