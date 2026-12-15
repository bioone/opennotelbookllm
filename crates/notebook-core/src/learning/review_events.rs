//! Per-card review events. Each event records the card revision it scored, so
//! editing a card later never rewrites its history; retries with the same
//! request id are idempotent and never double-score.
use crate::{ApiError, AppState, Result, required};
use axum::{
    Json, Router,
    extract::{Path, State},
    routing::get,
};
use rusqlite::{Connection, OptionalExtension, TransactionBehavior, params};
use serde_json::{Value, json};

pub(crate) fn install(tx: &Connection) -> Result<()> {
    tx.execute_batch(
        "CREATE TABLE IF NOT EXISTS learning_review_events(
            id TEXT PRIMARY KEY,
            card_id TEXT NOT NULL REFERENCES learning_cards(id) ON DELETE CASCADE,
            card_revision INTEGER NOT NULL,
            grade TEXT NOT NULL CHECK(grade IN ('again','review','known')),
            request_id TEXT NOT NULL,
            at_ms INTEGER NOT NULL,
            created_at TEXT NOT NULL,
            UNIQUE(card_id, request_id)
         );
         CREATE INDEX IF NOT EXISTS idx_learning_review_events_card ON learning_review_events(card_id, at_ms);",
    )?;
    Ok(())
}

pub(crate) fn routes() -> Router<AppState> {
    Router::new().route(
        "/api/learning-cards/{card_id}/review-events",
        get(list).post(record),
    )
}

fn clock_ms() -> i64 {
    chrono::Utc::now().timestamp_millis()
}

fn card_state(db: &Connection, card_id: &str) -> Result<(i64, String)> {
    db.query_row(
        "SELECT c.revision, COALESCE(s.mastery,'new') FROM learning_cards c
         LEFT JOIN learner_state s ON s.card_id=c.id WHERE c.id=?1",
        [card_id],
        |row| Ok((row.get(0)?, row.get(1)?)),
    )
    .optional()?
    .ok_or_else(|| ApiError::missing("学习卡片"))
}

fn event_json(row: &rusqlite::Row<'_>) -> rusqlite::Result<Value> {
    Ok(json!({
        "id": row.get::<_, String>(0)?,
        "card_id": row.get::<_, String>(1)?,
        "card_revision": row.get::<_, i64>(2)?,
        "grade": row.get::<_, String>(3)?,
        "at_ms": row.get::<_, i64>(4)?,
        "created_at": row.get::<_, String>(5)?,
    }))
}

async fn list(State(state): State<AppState>, Path(card_id): Path<String>) -> Result<Json<Value>> {
    Ok(Json(state.db_read(move |db| {
        let (revision, mastery) = card_state(db, &card_id)?;
        let mut stmt = db.prepare(
            "SELECT id,card_id,card_revision,grade,at_ms,created_at FROM learning_review_events
             WHERE card_id=?1 ORDER BY at_ms,id",
        )?;
        let events = stmt
            .query_map([&card_id], event_json)?
            .collect::<std::result::Result<Vec<_>, _>>()?;
        Ok(json!({
            "card_id": card_id,
            "current_revision": revision,
            "mastery": mastery,
            "events": events,
        }))
    }).await?))
}

async fn record(State(state): State<AppState>, Path(card_id): Path<String>, Json(body): Json<Value>) -> Result<Json<Value>> {
    let grade = body["grade"]
        .as_str()
        .filter(|value| matches!(*value, "again" | "review" | "known"))
        .ok_or_else(|| ApiError::validation("复习结果只能是 again、review 或 known"))?
        .to_owned();
    let request_id = required(&body, "request_id", 100)?;
    // Optional CAS token: the card revision the client actually saw. Absent
    // keeps the legacy shape working; present must match the current revision.
    let requested_revision = match body.get("card_revision") {
        None | Some(Value::Null) => None,
        Some(value) => Some(value.as_i64().ok_or_else(|| ApiError::validation("card_revision 必须是整数"))?),
    };
    let result = state.db(move |db| {
        let tx = db.transaction_with_behavior(TransactionBehavior::Immediate)?;
        let (revision, _) = card_state(&tx, &card_id)?;
        let existing: Option<Value> = tx
            .query_row(
                "SELECT id,card_id,card_revision,grade,at_ms,created_at FROM learning_review_events
                 WHERE card_id=?1 AND request_id=?2",
                params![card_id, request_id],
                event_json,
            )
            .optional()?;
        let (event, idempotent) = match existing {
            Some(event) => {
                // A retry is only harmless when it repeats the recorded request:
                // same grade and, when the client states one, the same revision.
                let same_grade = event["grade"].as_str() == Some(grade.as_str());
                let same_revision = requested_revision.map_or(true, |seen| Some(seen) == event["card_revision"].as_i64());
                if !same_grade || !same_revision {
                    return Err(crate::jobs::conflict("同一 request_id 的复习请求内容不同，请刷新后重试"));
                }
                (event, true)
            }
            None => {
                if let Some(seen) = requested_revision {
                    if seen != revision {
                        return Err(crate::jobs::conflict("学习卡片已被修改，请刷新后再评分"));
                    }
                }
                let event_id = crate::id();
                tx.execute(
                    "INSERT INTO learning_review_events(id,card_id,card_revision,grade,request_id,at_ms,created_at)
                     VALUES(?1,?2,?3,?4,?5,?6,?7)",
                    params![event_id, card_id, revision, grade, request_id, clock_ms(), crate::now()],
                )?;
                let mastery = if grade == "known" { "known" } else { "review" };
                let updated = tx.execute(
                    "UPDATE learner_state SET mastery=?1, updated_at=?2 WHERE card_id=?3",
                    params![mastery, crate::now(), card_id],
                )?;
                if updated == 0 {
                    tx.execute(
                        "INSERT INTO learner_state(card_id, mastery, updated_at) VALUES(?1,?2,?3)",
                        params![card_id, mastery, crate::now()],
                    )?;
                }
                let event = tx.query_row(
                    "SELECT id,card_id,card_revision,grade,at_ms,created_at FROM learning_review_events WHERE id=?1",
                    [&event_id],
                    event_json,
                )?;
                (event, false)
            }
        };
        let (_, mastery) = card_state(&tx, &card_id)?;
        tx.commit()?;
        Ok(json!({
            "card_id": card_id,
            "current_revision": revision,
            "mastery": mastery,
            "idempotent": idempotent,
            "event": event,
        }))
    }).await?;
    Ok(Json(result))
}
