//! The review queue: objective evidence fed through the pure policy, with
//! decisions kept as history so a policy change can be recomputed from the
//! original events and the previous reason stays readable. Skip and defer are
//! recorded actions; neither counts as completion.
use super::policy::{self, EvidenceKind, ReviewEvent};
use crate::{ApiError, AppState, Result, id, now};
use axum::{
    Json, Router,
    extract::{Path, State},
    routing::{get, post},
};
use chrono::DateTime;
use rusqlite::{Connection, OptionalExtension, TransactionBehavior, params};
use serde_json::{Value, json};

pub(crate) fn install(tx: &Connection) -> Result<()> {
    tx.execute_batch(
        "CREATE TABLE IF NOT EXISTS review_decisions(
            id TEXT PRIMARY KEY,
            notebook_id TEXT NOT NULL REFERENCES notebooks(id) ON DELETE CASCADE,
            objective_id TEXT NOT NULL REFERENCES learning_objectives(id) ON DELETE CASCADE,
            policy_version INTEGER NOT NULL,
            state TEXT NOT NULL,
            next_action TEXT NOT NULL,
            due_at INTEGER NOT NULL,
            reason TEXT NOT NULL,
            decided_at TEXT NOT NULL
         );
         CREATE INDEX IF NOT EXISTS idx_review_decisions_objective ON review_decisions(objective_id, decided_at);
         CREATE TABLE IF NOT EXISTS review_actions(
            id TEXT PRIMARY KEY,
            notebook_id TEXT NOT NULL REFERENCES notebooks(id) ON DELETE CASCADE,
            objective_id TEXT NOT NULL REFERENCES learning_objectives(id) ON DELETE CASCADE,
            action TEXT NOT NULL,
            at_ms INTEGER NOT NULL,
            until_ms INTEGER,
            created_at TEXT NOT NULL
         );
         CREATE INDEX IF NOT EXISTS idx_review_actions_objective ON review_actions(objective_id, at_ms);",
    )?;
    Ok(())
}

pub(crate) fn routes() -> Router<AppState> {
    Router::new()
        .route("/api/notebooks/{notebook_id}/review-queue", get(queue))
        .route("/api/notebooks/{notebook_id}/review-queue/{objective_id}/skip", post(skip))
        .route("/api/notebooks/{notebook_id}/review-queue/{objective_id}/defer", post(defer))
}

fn clock_ms() -> i64 {
    chrono::Utc::now().timestamp_millis()
}

fn parse_ms(value: &str) -> Option<i64> {
    DateTime::parse_from_rfc3339(value).ok().map(|time| time.timestamp_millis())
}

fn objective_in_notebook(tx: &Connection, notebook_id: &str, objective_id: &str) -> Result<String> {
    tx.query_row(
        "SELECT title FROM learning_objectives WHERE id=?1 AND notebook_id=?2",
        params![objective_id, notebook_id],
        |row| row.get(0),
    )
    .optional()?
    .ok_or_else(|| ApiError::missing("学习目标"))
}

/// Evaluate one objective and append a decision row only when the decision
/// changed from the latest stored one. Repeating the read therefore keeps the
/// queue unique and the history stable.
fn evaluate_objective(tx: &Connection, notebook_id: &str, objective_id: &str, title: &str, now_ms: i64) -> Result<Value> {
    let mut stmt = tx.prepare(
        "SELECT attempt_id,question_id,evidence_kind,created_at FROM objective_evidence
         WHERE objective_id=?1 ORDER BY created_at,id",
    )?;
    let rows = stmt
        .query_map([objective_id], |row| {
            Ok((
                row.get::<_, String>(0)?,
                row.get::<_, String>(1)?,
                row.get::<_, String>(2)?,
                row.get::<_, String>(3)?,
            ))
        })?
        .collect::<std::result::Result<Vec<_>, _>>()?;
    drop(stmt);
    let events = rows
        .iter()
        .map(|(attempt_id, question_id, kind, created_at)| ReviewEvent {
            kind: match kind.as_str() {
                "independent" => EvidenceKind::Independent,
                "assisted" => EvidenceKind::Assisted,
                "unknown" => EvidenceKind::Unknown,
                _ => EvidenceKind::Incorrect,
            },
            at: parse_ms(created_at).unwrap_or(0),
            question_key: question_id.clone(),
            attempt_id: attempt_id.clone(),
        })
        .collect::<Vec<_>>();
    let decision = policy::evaluate(&events, now_ms);
    let deferred: Option<Option<i64>> = tx
        .query_row(
            "SELECT MAX(until_ms) FROM review_actions WHERE objective_id=?1 AND action='defer'",
            [objective_id],
            |row| row.get(0),
        )
        .optional()?;
    let due_at = decision.due_at.max(deferred.flatten().unwrap_or(0));
    let last_evidence_at = events.iter().map(|event| event.at).max().unwrap_or(0);
    let latest: Option<(i64, String, String, i64, String)> = tx
        .query_row(
            "SELECT policy_version,state,next_action,due_at,reason FROM review_decisions
             WHERE objective_id=?1 ORDER BY decided_at DESC,id DESC LIMIT 1",
            [objective_id],
            |row| Ok((row.get(0)?, row.get(1)?, row.get(2)?, row.get(3)?, row.get(4)?)),
        )
        .optional()?;
    let current = (policy::POLICY_VERSION, decision.state.to_owned(), decision.next_action.to_owned(), due_at, decision.reason.clone());
    if latest.as_ref() != Some(&current) {
        tx.execute(
            "INSERT INTO review_decisions(id,notebook_id,objective_id,policy_version,state,next_action,due_at,reason,decided_at)
             VALUES(?1,?2,?3,?4,?5,?6,?7,?8,?9)",
            params![
                id(),
                notebook_id,
                objective_id,
                policy::POLICY_VERSION,
                decision.state,
                decision.next_action,
                due_at,
                decision.reason,
                now()
            ],
        )?;
    }
    Ok(json!({
        "objective_id": objective_id,
        "title": title,
        "state": decision.state,
        "next_action": decision.next_action,
        "due_at": due_at,
        "due": due_at <= now_ms,
        "reason": decision.reason,
        "policy_version": policy::POLICY_VERSION,
        "evidence_count": events.len(),
        "last_evidence_at": last_evidence_at,
    }))
}

async fn queue(State(state): State<AppState>, Path(notebook_id): Path<String>) -> Result<Json<Value>> {
    Ok(Json(state.db(move |db| {
        let tx = db.transaction_with_behavior(TransactionBehavior::Immediate)?;
        crate::store::notebook(&tx, &notebook_id)?;
        let now_ms = clock_ms();
        let objectives = {
            let mut stmt = tx.prepare(
                "SELECT id,title FROM learning_objectives WHERE notebook_id=?1 AND status='active' ORDER BY created_at,id",
            )?;
            stmt.query_map([&notebook_id], |row| Ok((row.get::<_, String>(0)?, row.get::<_, String>(1)?)))?
                .collect::<std::result::Result<Vec<_>, _>>()?
        };
        let mut items = Vec::new();
        for (objective_id, title) in objectives {
            items.push(evaluate_objective(&tx, &notebook_id, &objective_id, &title, now_ms)?);
        }
        items.sort_by(|one, two| {
            (
                !one["due"].as_bool().unwrap_or(false),
                one["due_at"].as_i64().unwrap_or(0),
                one["objective_id"].as_str().unwrap_or_default(),
            )
                .cmp(&(
                    !two["due"].as_bool().unwrap_or(false),
                    two["due_at"].as_i64().unwrap_or(0),
                    two["objective_id"].as_str().unwrap_or_default(),
                ))
        });
        tx.commit()?;
        Ok(json!({
            "policy_version": policy::POLICY_VERSION,
            "now_ms": now_ms,
            "items": items,
        }))
    }).await?))
}

async fn skip(State(state): State<AppState>, Path((notebook_id, objective_id)): Path<(String, String)>) -> Result<Json<Value>> {
    let item = state.db(move |db| {
        let tx = db.transaction_with_behavior(TransactionBehavior::Immediate)?;
        crate::store::notebook(&tx, &notebook_id)?;
        let title = objective_in_notebook(&tx, &notebook_id, &objective_id)?;
        tx.execute(
            "INSERT INTO review_actions(id,notebook_id,objective_id,action,at_ms,until_ms,created_at)
             VALUES(?1,?2,?3,'skip',?4,NULL,?5)",
            params![id(), notebook_id, objective_id, clock_ms(), now()],
        )?;
        let item = evaluate_objective(&tx, &notebook_id, &objective_id, &title, clock_ms())?;
        tx.commit()?;
        Ok(item)
    }).await?;
    Ok(Json(item))
}

async fn defer(
    State(state): State<AppState>,
    Path((notebook_id, objective_id)): Path<(String, String)>,
    Json(body): Json<Value>,
) -> Result<Json<Value>> {
    let until = body["until_ms"].as_i64().ok_or_else(|| ApiError::validation("缺少 until_ms"))?;
    if until <= 0 {
        return Err(ApiError::validation("until_ms 必须是未来的毫秒时间戳"));
    }
    let item = state.db(move |db| {
        let tx = db.transaction_with_behavior(TransactionBehavior::Immediate)?;
        crate::store::notebook(&tx, &notebook_id)?;
        let title = objective_in_notebook(&tx, &notebook_id, &objective_id)?;
        tx.execute(
            "INSERT INTO review_actions(id,notebook_id,objective_id,action,at_ms,until_ms,created_at)
             VALUES(?1,?2,?3,'defer',?4,?5,?6)",
            params![id(), notebook_id, objective_id, clock_ms(), until, now()],
        )?;
        let item = evaluate_objective(&tx, &notebook_id, &objective_id, &title, clock_ms())?;
        tx.commit()?;
        Ok(item)
    }).await?;
    Ok(Json(item))
}

#[cfg(test)]
mod tests {
    use super::parse_ms;

    #[test]
    fn stored_timestamps_parse_to_millis() {
        let value = crate::now();
        assert!(parse_ms(&value).is_some(), "failed to parse now(): {value}");
        let parsed = parse_ms("2026-12-14T12:27:35.054Z").expect("RFC3339 with millis");
        // Round-trips back to the same instant, and lands in a sane epoch range.
        let back = chrono::DateTime::from_timestamp_millis(parsed).unwrap().to_rfc3339_opts(chrono::SecondsFormat::Millis, true);
        assert_eq!(back, "2026-12-14T12:27:35.054Z");
        assert!(parsed > 1_700_000_000_000 && parsed < 2_000_000_000_000, "unexpected epoch: {parsed}");
    }
}
