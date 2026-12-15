//! The learning journal: one editable entry per local day, derived from the
//! day's committed activity (review actions, card grades, submitted attempts,
//! bound evidence, saved notes, reading updates). The skeleton is deterministic
//! text; no model is called. Entries live in the already-installed generic
//! `app_settings` store, keyed by notebook and day, so regeneration can never
//! create a duplicate and older entries survive a restart. A protected user
//! edit is never overwritten by regeneration.
use super::projection;
use crate::{ApiError, AppState, Result, now, required, store};
use axum::{
    Json, Router,
    extract::{Path, State},
    routing::{get, post},
};
use chrono::Datelike;
use rusqlite::{Connection, TransactionBehavior, params};
use serde_json::{Value, json};

pub(super) const JOURNAL_POLICY_VERSION: i64 = 1;
const KEY_PREFIX: &str = "learning.journal.v1:";
const MAX_BODY_CHARS: usize = 8_000;
const MAX_ENTRIES: usize = 30;

fn key(notebook_id: &str, day: &str) -> String {
    format!("{KEY_PREFIX}{notebook_id}:{day}")
}

/// How many stored journal rows one notebook owns, matched by its own key
/// format only.
pub(crate) fn count_notebook(db: &Connection, notebook_id: &str) -> Result<usize> {
    let count: i64 = db.query_row(
        "SELECT COUNT(*) FROM app_settings WHERE key GLOB ?1",
        [format!("{}*", key(notebook_id, ""))],
        |row| row.get(0),
    )?;
    Ok(count as usize)
}

/// Delete every journal row this notebook owns inside the caller's transaction.
pub(crate) fn purge_notebook(tx: &Connection, notebook_id: &str) -> Result<usize> {
    Ok(tx.execute(
        "DELETE FROM app_settings WHERE key GLOB ?1",
        [format!("{}*", key(notebook_id, ""))],
    )?)
}

/// Read-only inventory of journal rows whose notebook no longer exists. The
/// day suffix is not part of the ownership proof, so only the id before the
/// first colon is compared.
pub(crate) fn count_orphans(db: &Connection) -> Result<usize> {
    let mut statement = db.prepare("SELECT key FROM app_settings WHERE key GLOB ?1")?;
    let keys = statement
        .query_map([format!("{KEY_PREFIX}*")], |row| row.get::<_, String>(0))?
        .collect::<std::result::Result<Vec<_>, _>>()?;
    let notebooks = crate::memory::known_notebooks(db)?;
    Ok(keys
        .iter()
        .filter(|key| {
            key.strip_prefix(KEY_PREFIX)
                .and_then(|rest| rest.split_once(':'))
                .map(|(notebook_id, _day)| !notebooks.contains(notebook_id))
                .unwrap_or(true)
        })
        .count())
}

struct Generated {
    activity: Value,
    skeleton: String,
}

fn scalar(db: &Connection, sql: &str, key_parts: &[&dyn rusqlite::ToSql]) -> Result<i64> {
    Ok(db.query_row(sql, key_parts, |row| row.get(0))?)
}

/// The day's activity from committed rows only. Counts do not depend on when
/// the entry is generated, so the same day always produces the same skeleton.
fn activity(db: &Connection, notebook_id: &str, start_ms: i64, end_ms: i64) -> Result<Value> {
    let grade = |name: &str| -> Result<i64> {
        scalar(
            db,
            "SELECT COUNT(*) FROM learning_review_events e
             JOIN learning_cards c ON c.id=e.card_id
             JOIN learning_decks d ON d.id=c.deck_id
             WHERE d.notebook_id=?1 AND e.grade=?2 AND e.at_ms>=?3 AND e.at_ms<?4",
            &[&notebook_id, &name, &start_ms, &end_ms],
        )
    };
    let grades_known = grade("known")?;
    let grades_review = grade("review")?;
    let grades_again = grade("again")?;
    let action = |name: &str| -> Result<i64> {
        scalar(
            db,
            "SELECT COUNT(*) FROM review_actions WHERE notebook_id=?1 AND action=?2 AND at_ms>=?3 AND at_ms<?4",
            &[&notebook_id, &name, &start_ms, &end_ms],
        )
    };
    let skipped = action("skip")?;
    let deferred = action("defer")?;
    let start = projection::iso(start_ms);
    let end = projection::iso(end_ms);
    let (attempts, correct, total) = {
        let mut stmt = db.prepare(
            "SELECT a.correct,a.result_json FROM quiz_attempts a JOIN quizzes q ON q.id=a.quiz_id
             WHERE q.notebook_id=?1 AND a.status='submitted' AND a.updated_at>=?2 AND a.updated_at<?3",
        )?;
        let rows = stmt
            .query_map(params![notebook_id, start, end], |row| {
                Ok((row.get::<_, Option<i64>>(0)?, row.get::<_, Option<String>>(1)?))
            })?
            .collect::<std::result::Result<Vec<_>, _>>()?;
        let mut attempts = 0i64;
        let mut correct = 0i64;
        let mut total = 0i64;
        for (score, encoded) in rows {
            attempts += 1;
            correct += score.unwrap_or(0);
            let graded: Value = encoded
                .as_deref()
                .and_then(|raw| serde_json::from_str(raw).ok())
                .unwrap_or(Value::Null);
            total += graded["feedback"].as_array().map(|items| items.len() as i64).unwrap_or(0);
        }
        (attempts, correct, total)
    };
    let evidence_bound = scalar(
        db,
        "SELECT COUNT(*) FROM objective_evidence e JOIN learning_objectives o ON o.id=e.objective_id
         WHERE o.notebook_id=?1 AND e.created_at>=?2 AND e.created_at<?3",
        &[&notebook_id, &start, &end],
    )?;
    let notes_saved = scalar(
        db,
        "SELECT COUNT(*) FROM notes WHERE notebook_id=?1 AND updated_at>=?2 AND updated_at<?3",
        &[&notebook_id, &start, &end],
    )?;
    let reading_updates = scalar(
        db,
        "SELECT COUNT(*) FROM learning_overviews o JOIN learning_overview_progress p ON p.overview_id=o.id
         WHERE o.notebook_id=?1 AND p.updated_at>=?2 AND p.updated_at<?3",
        &[&notebook_id, &start, &end],
    )?;
    Ok(json!({
        "card_grades": grades_known + grades_review + grades_again,
        "grades_known": grades_known,
        "grades_review": grades_review,
        "grades_again": grades_again,
        "review_actions": skipped + deferred,
        "skipped": skipped,
        "deferred": deferred,
        "submitted_attempts": { "count": attempts, "correct": correct, "total": total },
        "evidence_bound": evidence_bound,
        "notes_saved": notes_saved,
        "reading_updates": reading_updates,
    }))
}

fn number(value: &Value, key: &str) -> i64 {
    value[key].as_i64().unwrap_or(0)
}

fn skeleton(day: &str, activity: &Value, plan: &Value) -> Result<String> {
    let date = chrono::NaiveDate::parse_from_str(day, "%Y-%m-%d")
        .map_err(|_| ApiError::validation("day 必须是 YYYY-MM-DD 格式的本地日期"))?;
    let attempts = &activity["submitted_attempts"];
    let mut lines = vec![
        format!("{} 月 {} 日学习日志", date.month(), date.day()),
        String::new(),
        "今日活动".to_owned(),
        format!(
            "- 卡片评分 {} 次（记住 {}、需复习 {}、再来 {}）",
            number(activity, "card_grades"),
            number(activity, "grades_known"),
            number(activity, "grades_review"),
            number(activity, "grades_again"),
        ),
        format!(
            "- 复习操作 {} 次（跳过 {}、延期 {}）",
            number(activity, "review_actions"),
            number(activity, "skipped"),
            number(activity, "deferred"),
        ),
        format!(
            "- 提交作答 {} 份（正确 {} / {}）",
            number(attempts, "count"),
            number(attempts, "correct"),
            number(attempts, "total"),
        ),
        format!("- 绑定目标证据 {} 条", number(activity, "evidence_bound")),
        format!("- 保存笔记 {} 条", number(activity, "notes_saved")),
        format!("- 阅读进度更新 {} 次", number(activity, "reading_updates")),
        String::new(),
        "今日安排".to_owned(),
        format!("- 到期复习 {} 项", number(plan, "due_count")),
        format!("- 薄弱点 {} 项", number(plan, "weak_point_count")),
    ];
    if let Some(label) = plan["next_action"]["label"].as_str() {
        lines.push(format!("- 下次起点：{label}"));
    }
    Ok(lines.join("\n") + "\n")
}

fn generated_for(db: &Connection, notebook_id: &str, day: &str, tz_offset_minutes: i64) -> Result<Generated> {
    let (start_ms, end_ms) = projection::day_window(day, tz_offset_minutes)?;
    let activity = activity(db, notebook_id, start_ms, end_ms)?;
    let now_ms = chrono::Utc::now().timestamp_millis();
    // The plan used by the skeleton is scoped by the local day ends, not by the
    // read clock, so regeneration stays textually stable while the day runs.
    let plan = projection::plan(db, notebook_id, day, tz_offset_minutes, now_ms)?;
    let text = skeleton(day, &activity, &plan)?;
    Ok(Generated { activity, skeleton: text })
}

fn load_entry(db: &Connection, notebook_id: &str, day: &str) -> Result<Option<Value>> {
    let Some(encoded) = store::get_setting(db, &key(notebook_id, day))? else {
        return Ok(None);
    };
    // Corruption is never silently reinterpreted as an empty day; the original
    // JSON stays in the store and the read fails loudly.
    let entry: Value = serde_json::from_str(&encoded).map_err(|_| ApiError::internal("学习日志记录损坏，原记录保留"))?;
    if entry["body"].as_str().is_none() || entry["day"].as_str() != Some(day) {
        return Err(ApiError::internal("学习日志记录损坏，原记录保留"));
    }
    Ok(Some(entry))
}

fn stored_view(entry: &Value, idempotent: Option<bool>) -> Value {
    let mut value = entry.clone();
    value["exists"] = json!(true);
    if let Some(idempotent) = idempotent {
        value["idempotent"] = json!(idempotent);
    }
    value
}

pub(super) fn routes() -> Router<AppState> {
    Router::new()
        .route("/api/notebooks/{notebook_id}/learning-journal", get(list))
        .route(
            "/api/notebooks/{notebook_id}/learning-journal/{day}/{tz_offset_minutes}",
            get(preview).put(save),
        )
        .route(
            "/api/notebooks/{notebook_id}/learning-journal/{day}/{tz_offset_minutes}/generate",
            post(generate),
        )
}

async fn list(State(state): State<AppState>, Path(notebook_id): Path<String>) -> Result<Json<Value>> {
    Ok(Json(
        state
            .db_read(move |db| {
                store::notebook(db, &notebook_id)?;
                let pattern = format!("{}*", key(&notebook_id, ""));
                let mut stmt = db.prepare("SELECT value FROM app_settings WHERE key GLOB ?1 ORDER BY key DESC")?;
                let mut entries = Vec::new();
                for encoded in stmt
                    .query_map([&pattern], |row| row.get::<_, String>(0))?
                    .collect::<std::result::Result<Vec<_>, _>>()?
                {
                    let entry: Value =
                        serde_json::from_str(&encoded).map_err(|_| ApiError::internal("学习日志记录损坏，原记录保留"))?;
                    if entry["body"].as_str().is_none() || entry["day"].as_str().is_none() {
                        return Err(ApiError::internal("学习日志记录损坏，原记录保留"));
                    }
                    entries.push(stored_view(&entry, None));
                    if entries.len() >= MAX_ENTRIES {
                        break;
                    }
                }
                Ok(json!({ "policy_version": JOURNAL_POLICY_VERSION, "entries": entries }))
            })
            .await?,
    ))
}

async fn preview(
    State(state): State<AppState>,
    Path((notebook_id, day, tz_offset_minutes)): Path<(String, String, i64)>,
) -> Result<Json<Value>> {
    // Validate the day/offset before touching the store so a bad request is an
    // input error rather than a silent empty journal.
    projection::day_window(&day, tz_offset_minutes)?;
    Ok(Json(
        state
            .db_read(move |db| {
                store::notebook(db, &notebook_id)?;
                if let Some(entry) = load_entry(db, &notebook_id, &day)? {
                    return Ok(stored_view(&entry, None));
                }
                let generated = generated_for(db, &notebook_id, &day, tz_offset_minutes)?;
                Ok(json!({
                    "policy_version": JOURNAL_POLICY_VERSION,
                    "notebook_id": notebook_id,
                    "day": day,
                    "exists": false,
                    "user_edited": false,
                    "body": generated.skeleton,
                    "generated_body": generated.skeleton,
                    "activity": generated.activity,
                    "created_at": Value::Null,
                    "updated_at": Value::Null,
                }))
            })
            .await?,
    ))
}

async fn generate(
    State(state): State<AppState>,
    Path((notebook_id, day, tz_offset_minutes)): Path<(String, String, i64)>,
) -> Result<Json<Value>> {
    // Validate before taking the write lock.
    projection::day_window(&day, tz_offset_minutes)?;
    let payload = state
        .db(move |db| {
            let tx = db.transaction_with_behavior(TransactionBehavior::Immediate)?;
            store::notebook(&tx, &notebook_id)?;
            let generated = generated_for(&tx, &notebook_id, &day, tz_offset_minutes)?;
            let timestamp = now();
            let (entry, changed) = match load_entry(&tx, &notebook_id, &day)? {
                None => {
                    let entry = json!({
                        "day": day,
                        "notebook_id": notebook_id,
                        "body": generated.skeleton,
                        "generated_body": generated.skeleton,
                        "user_edited": false,
                        "created_at": timestamp,
                        "updated_at": timestamp,
                    });
                    store::set_setting(&tx, &key(&notebook_id, &day), &serde_json::to_string(&entry)?)?;
                    (entry, true)
                }
                Some(mut entry) => {
                    let user_edited = entry["user_edited"].as_bool().unwrap_or(false);
                    let generated_changed = entry["generated_body"].as_str() != Some(generated.skeleton.as_str());
                    // A protected user edit is never overwritten; only the
                    // derived skeleton behind it is refreshed.
                    let body_changed = !user_edited && entry["body"].as_str() != Some(generated.skeleton.as_str());
                    if generated_changed {
                        entry["generated_body"] = json!(generated.skeleton);
                    }
                    if body_changed {
                        entry["body"] = json!(generated.skeleton);
                    }
                    if generated_changed || body_changed {
                        entry["updated_at"] = json!(timestamp);
                        store::set_setting(&tx, &key(&notebook_id, &day), &serde_json::to_string(&entry)?)?;
                    }
                    (entry, generated_changed || body_changed)
                }
            };
            tx.commit()?;
            let mut view = stored_view(&entry, Some(!changed));
            view["activity"] = generated.activity;
            Ok(view)
        })
        .await?;
    Ok(Json(payload))
}

async fn save(
    State(state): State<AppState>,
    Path((notebook_id, day, tz_offset_minutes)): Path<(String, String, i64)>,
    Json(payload): Json<Value>,
) -> Result<Json<Value>> {
    let body = required(&payload, "body", MAX_BODY_CHARS)?;
    projection::day_window(&day, tz_offset_minutes)?;
    let saved = state
        .db(move |db| {
            let tx = db.transaction_with_behavior(TransactionBehavior::Immediate)?;
            store::notebook(&tx, &notebook_id)?;
            let generated = generated_for(&tx, &notebook_id, &day, tz_offset_minutes)?;
            let timestamp = now();
            let user_edited = body != generated.skeleton;
            let entry = match load_entry(&tx, &notebook_id, &day)? {
                Some(mut entry) => {
                    entry["body"] = json!(body);
                    entry["user_edited"] = json!(user_edited);
                    entry["generated_body"] = json!(generated.skeleton);
                    entry["updated_at"] = json!(timestamp);
                    entry
                }
                None => json!({
                    "day": day,
                    "notebook_id": notebook_id,
                    "body": body,
                    "generated_body": generated.skeleton,
                    "user_edited": user_edited,
                    "created_at": timestamp,
                    "updated_at": timestamp,
                }),
            };
            store::set_setting(&tx, &key(&notebook_id, &day), &serde_json::to_string(&entry)?)?;
            tx.commit()?;
            Ok(stored_view(&entry, None))
        })
        .await?;
    Ok(Json(saved))
}
