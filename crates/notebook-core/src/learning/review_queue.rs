//! The review queue: objective evidence fed through the pure policy, with
//! decisions kept as history so a policy change can be recomputed from the
//! original events and the previous reason stays readable. Skip and defer are
//! recorded actions; neither counts as completion.
//!
//! R3-T19 consistent effective action:
//! * `skip` and `defer` are recorded against the objective revision they were
//!   made on (`review_actions.objective_revision`). Rewriting the objective
//!   opens a new round: an action from an older revision is surfaced as stale
//!   and no longer suppresses the item. Within one revision the last action
//!   wins, newer evidence lifts a skip, and an explicit deferral is never
//!   shortened by newer evidence.
//! * the default calendar export ("导出待复习") includes only items that are due
//!   and not skipped in the current round, exactly like the today plan; it never
//!   moves a due instant or marks anything complete. `?scope=all` returns the
//!   full due schedule including skipped items so a full calendar is still
//!   available. Both scopes derive every timestamp from stored rows in UTC, so
//!   repeated exports are byte-identical and a restart or timezone change can
//!   never duplicate or shift an event.
use super::policy;
use crate::{ApiError, AppState, Result, id, now};
use axum::{
    Json, Router,
    extract::{Path, Query, State},
    routing::{get, post},
};
use chrono::DateTime;
use rusqlite::{Connection, OptionalExtension, TransactionBehavior, params};
use serde::Deserialize;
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
            created_at TEXT NOT NULL,
            objective_revision INTEGER
         );
         CREATE INDEX IF NOT EXISTS idx_review_actions_objective ON review_actions(objective_id, at_ms);",
    )?;
    // Existing workspaces created the actions table before revision scoping
    // existed; add the nullable column in place so old rows stay readable (they
    // fall back to comparing at_ms with the current revision time).
    let scoped: bool = tx.query_row(
        "SELECT EXISTS(SELECT 1 FROM pragma_table_info('review_actions') WHERE name='objective_revision')",
        [],
        |row| row.get(0),
    )?;
    if !scoped {
        tx.execute("ALTER TABLE review_actions ADD COLUMN objective_revision INTEGER", [])?;
    }
    Ok(())
}

pub(crate) fn routes() -> Router<AppState> {
    Router::new()
        .route("/api/notebooks/{notebook_id}/review-queue", get(queue))
        .route("/api/notebooks/{notebook_id}/review-queue/export", get(export))
        .route("/api/notebooks/{notebook_id}/review-queue/{objective_id}/skip", post(skip))
        .route("/api/notebooks/{notebook_id}/review-queue/{objective_id}/defer", post(defer))
}

fn clock_ms() -> i64 {
    chrono::Utc::now().timestamp_millis()
}

#[cfg(test)]
fn parse_ms(value: &str) -> Option<i64> {
    DateTime::parse_from_rfc3339(value).ok().map(|time| time.timestamp_millis())
}

fn objective_in_notebook(tx: &Connection, notebook_id: &str, objective_id: &str) -> Result<(String, i64)> {
    tx.query_row(
        "SELECT title,revision FROM learning_objectives WHERE id=?1 AND notebook_id=?2",
        params![objective_id, notebook_id],
        |row| Ok((row.get::<_, String>(0)?, row.get::<_, i64>(1)?)),
    )
    .optional()?
    .ok_or_else(|| ApiError::missing("学习目标"))
}

/// Evaluate one objective and append a decision row only when the decision
/// changed from the latest stored one. Repeating the read therefore keeps the
/// queue unique and the history stable.
fn evaluate_objective(tx: &Connection, notebook_id: &str, objective_id: &str, title: &str, now_ms: i64, persist: bool) -> Result<Value> {
    // The shared assessment owns the ordering (submission time, severity, row
    // identity) and the validity rule; the queue only renders it.
    let assessment = super::objectives::assess(tx, objective_id, now_ms)?;
    let decision = &assessment.decision;
    // The row explains the basis of its decision: the exact row (and the
    // attempt it scored) the policy used. When no current row is left, it is
    // the invalidated row the "check the original" suggestion points at.
    let basis = assessment.latest.as_ref().or(assessment.invalidated.as_ref());
    // The last effective action decides the override: the latest deferral
    // replaces any earlier one instead of taking the maximum ever recorded, and
    // a skip hides only the round it was recorded in. Both are scoped to the
    // objective revision they were made on; an action from an older revision is
    // surfaced as stale instead of suppressing the new round.
    let override_state = super::next_action::review_override(tx, objective_id, decision.due_at, &assessment.details)?;
    let due_at = override_state.due_at;
    let item_reason = match &override_state.note {
        Some(note) if !note.is_empty() => format!("{}；{note}", decision.reason),
        _ => decision.reason.clone(),
    };
    let latest: Option<(i64, String, String, i64, String)> = tx
        .query_row(
            "SELECT policy_version,state,next_action,due_at,reason FROM review_decisions
             WHERE objective_id=?1 ORDER BY decided_at DESC,id DESC LIMIT 1",
            [objective_id],
            |row| Ok((row.get(0)?, row.get(1)?, row.get(2)?, row.get(3)?, row.get(4)?)),
        )
        .optional()?;
    let current = (policy::POLICY_VERSION, decision.state.to_owned(), decision.next_action.to_owned(), due_at, decision.reason.clone());
    if persist && latest.as_ref() != Some(&current) {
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
        "objective_revision": override_state.current_revision,
        "state": decision.state,
        "next_action": decision.next_action,
        "due_at": due_at,
        "due": due_at <= now_ms,
        "skipped": override_state.skipped,
        "override": override_state.kind,
        "override_revision": override_state.action_revision,
        "override_stale": override_state.stale,
        "override_note": override_state.note,
        "valid_until": override_state.valid_until,
        "reason": item_reason,
        "policy_version": policy::POLICY_VERSION,
        "evidence_count": assessment.current_count,
        "last_evidence_at": assessment.latest.as_ref().map(|detail| detail.at_ms).unwrap_or(0),
        "basis_evidence_id": basis.map(|detail| detail.id.clone()),
        "basis_attempt_id": basis.map(|detail| detail.attempt_id.clone()),
        "basis_question_id": basis.map(|detail| detail.question_id.clone()),
        "basis_kind": basis.map(|detail| detail.kind.clone()),
        "basis_at_ms": basis.map(|detail| detail.at_ms).filter(|at| *at > 0),
        "basis_stale": assessment.invalidated.is_some(),
    }))
}

/// Every active objective evaluated once, in the queue's stable order. Shared by
/// the queue, the daily plan and the calendar export so all three read the same
/// decisions. `persist` keeps the append-only decision history only on the
/// queue's own write path; a plan or an export evaluates in memory and stays a
/// read.
pub(crate) fn queue_items(tx: &Connection, notebook_id: &str, now_ms: i64, persist: bool) -> Result<Vec<Value>> {
    let objectives = {
        let mut stmt = tx.prepare(
            "SELECT id,title FROM learning_objectives WHERE notebook_id=?1 AND status='active' ORDER BY created_at,id",
        )?;
        stmt.query_map([notebook_id], |row| Ok((row.get::<_, String>(0)?, row.get::<_, String>(1)?)))?
            .collect::<std::result::Result<Vec<_>, _>>()?
    };
    let mut items = Vec::new();
    for (objective_id, title) in objectives {
        items.push(evaluate_objective(tx, notebook_id, &objective_id, &title, now_ms, persist)?);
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
    Ok(items)
}

async fn queue(State(state): State<AppState>, Path(notebook_id): Path<String>) -> Result<Json<Value>> {
    Ok(Json(state.db(move |db| {
        let tx = db.transaction_with_behavior(TransactionBehavior::Immediate)?;
        crate::store::notebook(&tx, &notebook_id)?;
        let now_ms = clock_ms();
        let items = queue_items(&tx, &notebook_id, now_ms, true)?;
        tx.commit()?;
        Ok(json!({
            "policy_version": policy::POLICY_VERSION,
            "now_ms": now_ms,
            "items": items,
        }))
    }).await?))
}

fn ics_escape(value: &str) -> String {
    value
        .replace('\\', "\\\\")
        .replace(';', "\\;")
        .replace(',', "\\,")
        .replace(['\r', '\n'], "\\n")
}

fn ics_text(name: &str, value: &str) -> String {
    format!("{name}:{}", ics_escape(value))
}

fn ics_stamp(ms: i64) -> String {
    DateTime::from_timestamp_millis(ms)
        .map(|time| time.format("%Y%m%dT%H%M%SZ").to_string())
        .unwrap_or_else(|| "19700101T000000Z".to_owned())
}

/// Fold a content line to 75 UTF-8 octets on character boundaries (RFC 5545).
fn ics_fold(line: &str) -> String {
    let data = line.as_bytes();
    if data.len() <= 75 {
        return line.to_owned();
    }
    let mut chunks = Vec::new();
    let mut start = 0usize;
    let mut limit = 75usize;
    while start < data.len() {
        if data.len() - start <= limit {
            chunks.push(String::from_utf8_lossy(&data[start..]).into_owned());
            break;
        }
        let mut end = start + limit;
        while end > start && (data[end] & 0xC0) == 0x80 {
            end -= 1;
        }
        chunks.push(String::from_utf8_lossy(&data[start..end]).into_owned());
        start = end;
        limit = 74;
    }
    let (first, rest) = chunks.split_first().expect("line is not empty");
    let mut folded = first.clone();
    for chunk in rest {
        folded.push_str("\r\n ");
        folded.push_str(chunk);
    }
    folded
}

fn ics_filename(title: &str) -> String {
    let cleaned = title
        .chars()
        .map(|ch| if matches!(ch, '\\' | '/' | ':' | '*' | '?' | '"' | '<' | '>' | '|' | '\r' | '\n') { '-' } else { ch })
        .take(60)
        .collect::<String>();
    format!("{}-复习队列.ics", cleaned.trim())
}

/// Which items the calendar export carries. `Due` is the default "导出待复习"
/// view: due items minus this round's skips, matching the today plan. `All`
/// keeps the full due schedule including skipped items for an explicit full-
/// schedule export.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) enum CalendarScope {
    Due,
    All,
}

impl CalendarScope {
    pub(crate) fn as_str(self) -> &'static str {
        match self {
            Self::Due => "due",
            Self::All => "all",
        }
    }

    pub(crate) fn parse(value: Option<&str>) -> Result<Self> {
        match value {
            None | Some("due") => Ok(Self::Due),
            Some("all") => Ok(Self::All),
            Some(_) => Err(ApiError::validation("scope 只能是 due 或 all")),
        }
    }
}

/// An on-demand calendar file for the pending (already due) review items. The
/// content is derived only from stored rows: one stable UID per objective so a
/// repeated export can never duplicate an item, every timestamp is UTC from a
/// stored row (never the export clock or a local offset), and no network
/// reference of any kind. Skipped rounds are excluded from the default scope
/// without moving their due instant or marking anything complete.
pub(crate) fn export_calendar(tx: &Connection, notebook_id: &str, now_ms: i64) -> Result<Value> {
    export_calendar_scoped(tx, notebook_id, now_ms, CalendarScope::Due)
}

pub(crate) fn export_calendar_scoped(tx: &Connection, notebook_id: &str, now_ms: i64, scope: CalendarScope) -> Result<Value> {
    let title: String = tx.query_row("SELECT name FROM notebooks WHERE id=?1", [notebook_id], |row| row.get(0))?;
    let mut lines = vec![
        "BEGIN:VCALENDAR".to_owned(),
        "VERSION:2.0".to_owned(),
        "PRODID:-//Open Notebook Rust//Review Queue//EN".to_owned(),
        "CALSCALE:GREGORIAN".to_owned(),
        ics_text("X-WR-CALNAME", &format!("{title} 复习队列")),
    ];
    let mut item_count = 0i64;
    for item in queue_items(tx, notebook_id, now_ms, false)? {
        if item["due"].as_bool() != Some(true) {
            continue;
        }
        if scope == CalendarScope::Due && item["skipped"].as_bool() == Some(true) {
            continue;
        }
        let objective_id = item["objective_id"].as_str().unwrap_or_default();
        let due_at = item["due_at"].as_i64().unwrap_or(0);
        // DTSTAMP is derived from the item, never from the export clock, so two
        // exports of the same queue are byte-identical.
        let stamp = item["last_evidence_at"].as_i64().filter(|value| *value > 0).unwrap_or(due_at);
        let description = format!(
            "状态 {}；建议 {}；原因 {}；策略版本 v{}",
            item["state"].as_str().unwrap_or(""),
            item["next_action"].as_str().unwrap_or(""),
            item["reason"].as_str().unwrap_or(""),
            policy::POLICY_VERSION,
        );
        lines.push("BEGIN:VEVENT".to_owned());
        lines.push(format!("UID:review-{objective_id}@open-notebook"));
        lines.push(format!("DTSTAMP:{}", ics_stamp(stamp)));
        lines.push(format!("DTSTART:{}", ics_stamp(due_at)));
        lines.push(format!("DTEND:{}", ics_stamp(due_at + 30 * 60_000)));
        lines.push(ics_text("SUMMARY", item["title"].as_str().unwrap_or("复习")));
        lines.push(ics_text("DESCRIPTION", &description));
        lines.push("END:VEVENT".to_owned());
        item_count += 1;
    }
    lines.push("END:VCALENDAR".to_owned());
    let content = lines.iter().map(|line| ics_fold(line)).collect::<Vec<_>>().join("\r\n") + "\r\n";
    Ok(json!({
        "policy_version": policy::POLICY_VERSION,
        "scope": scope.as_str(),
        "item_count": item_count,
        "filename": ics_filename(&title),
        "content": content,
    }))
}

#[derive(Deserialize)]
struct ExportQuery {
    scope: Option<String>,
}

async fn export(
    State(state): State<AppState>,
    Path(notebook_id): Path<String>,
    Query(query): Query<ExportQuery>,
) -> Result<Json<Value>> {
    let scope = CalendarScope::parse(query.scope.as_deref())?;
    Ok(Json(
        state
            .db_read(move |db| {
                crate::store::notebook(db, &notebook_id)?;
                export_calendar_scoped(db, &notebook_id, clock_ms(), scope)
            })
            .await?,
    ))
}

async fn skip(State(state): State<AppState>, Path((notebook_id, objective_id)): Path<(String, String)>) -> Result<Json<Value>> {
    let item = state.db(move |db| {
        let tx = db.transaction_with_behavior(TransactionBehavior::Immediate)?;
        crate::store::notebook(&tx, &notebook_id)?;
        let (title, revision) = objective_in_notebook(&tx, &notebook_id, &objective_id)?;
        tx.execute(
            "INSERT INTO review_actions(id,notebook_id,objective_id,action,at_ms,until_ms,created_at,objective_revision)
             VALUES(?1,?2,?3,'skip',?4,NULL,?5,?6)",
            params![id(), notebook_id, objective_id, clock_ms(), now(), revision],
        )?;
        let item = evaluate_objective(&tx, &notebook_id, &objective_id, &title, clock_ms(), true)?;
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
        let (title, revision) = objective_in_notebook(&tx, &notebook_id, &objective_id)?;
        // Server time decides whether the deferral is in the future; the client
        // clock is never trusted for scheduling.
        let at_ms = clock_ms();
        if until <= at_ms {
            return Err(ApiError::validation("until_ms 必须是未来的毫秒时间戳"));
        }
        tx.execute(
            "INSERT INTO review_actions(id,notebook_id,objective_id,action,at_ms,until_ms,created_at,objective_revision)
             VALUES(?1,?2,?3,'defer',?4,?5,?6,?7)",
            params![id(), notebook_id, objective_id, at_ms, until, now(), revision],
        )?;
        let item = evaluate_objective(&tx, &notebook_id, &objective_id, &title, clock_ms(), true)?;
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
