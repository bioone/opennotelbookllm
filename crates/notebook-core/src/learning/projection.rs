//! Deterministic read projections over committed learning rows: per-objective
//! progress and weak points, and the daily plan for an explicit local date.
//! Nothing here dispatches to a model and nothing writes. Repeated reads of the
//! same rows produce the same projection, so a plan or a weak point can always
//! be traced back to the evidence row that caused it. Reading completion and
//! independent passes are counted separately and are never added together.
use super::{
    objectives::{self, EvidenceDetail},
    policy::{self, EvidenceKind},
    review_queue,
};
use crate::{ApiError, AppState, Result};
use axum::{
    Json, Router,
    extract::{Path, State},
    routing::get,
};
use chrono::{DateTime, NaiveDate};
use rusqlite::{Connection, OptionalExtension};
use serde_json::{Value, json};
use std::collections::{HashMap, HashSet};

pub(super) const DAY_MS: i64 = 86_400_000;
const MAX_TZ_OFFSET_MINUTES: i64 = 14 * 60;

pub(super) fn parse_ms(value: &str) -> Option<i64> {
    DateTime::parse_from_rfc3339(value).ok().map(|time| time.timestamp_millis())
}

pub(super) fn iso(ms: i64) -> String {
    DateTime::from_timestamp_millis(ms)
        .map(|time| time.to_rfc3339_opts(chrono::SecondsFormat::Millis, true))
        .unwrap_or_default()
}

/// An explicit local day: `day` is the user's calendar date and
/// `tz_offset_minutes` is minutes east of UTC (480 for UTC+8). The server never
/// guesses the client's zone, so the window is reproducible in a test.
pub(super) fn day_window(day: &str, tz_offset_minutes: i64) -> Result<(i64, i64)> {
    if !(-MAX_TZ_OFFSET_MINUTES..=MAX_TZ_OFFSET_MINUTES).contains(&tz_offset_minutes) {
        return Err(ApiError::validation("tz_offset_minutes 必须在 -840 到 840 分钟之间"));
    }
    let date = NaiveDate::parse_from_str(day, "%Y-%m-%d")
        .map_err(|_| ApiError::validation("day 必须是 YYYY-MM-DD 格式的本地日期"))?;
    let midnight = date
        .and_hms_opt(0, 0, 0)
        .expect("midnight is a valid time")
        .and_utc()
        .timestamp_millis();
    let start = midnight - tz_offset_minutes * 60_000;
    Ok((start, start + DAY_MS))
}

pub(super) fn kind_of(value: &str) -> EvidenceKind {
    match value {
        "independent" => EvidenceKind::Independent,
        "assisted" => EvidenceKind::Assisted,
        "unknown" => EvidenceKind::Unknown,
        _ => EvidenceKind::Incorrect,
    }
}

/// The total order the policy uses, applied to stored rows so the "latest"
/// outcome is the exact event the decision was computed from. Submission time
/// comes first, then the outcome severity, and only then the row identity, so
/// several questions from one submission can never be decided by an id.
pub(super) fn order_details(details: &mut [EvidenceDetail]) {
    details.sort_by(|one, two| {
        (one.at_ms, policy::severity(kind_of(&one.kind)), &one.question_id, &one.attempt_id)
            .cmp(&(two.at_ms, policy::severity(kind_of(&two.kind)), &two.question_id, &two.attempt_id))
    });
}

/// question_id -> source ids, read from the graded attempt that produced the
/// evidence. Never from the client.
fn attempt_question_sources(db: &Connection, attempt_id: &str) -> Result<HashMap<String, Vec<String>>> {
    let encoded: Option<Option<String>> = db
        .query_row("SELECT result_json FROM quiz_attempts WHERE id=?1", [attempt_id], |row| row.get(0))
        .optional()?;
    let Some(Some(encoded)) = encoded else {
        return Ok(HashMap::new());
    };
    let graded: Value = serde_json::from_str(&encoded).unwrap_or(Value::Null);
    let mut map = HashMap::new();
    for item in graded["feedback"].as_array().cloned().unwrap_or_default() {
        let Some(question_id) = item["question_id"].as_str() else {
            continue;
        };
        let sources = item["citations"]
            .as_array()
            .cloned()
            .unwrap_or_default()
            .iter()
            .filter_map(|citation| citation["source_id"].as_str().map(str::to_owned))
            .collect::<Vec<_>>();
        map.insert(question_id.to_owned(), sources);
    }
    Ok(map)
}

fn evidence_sources(db: &Connection, details: &[EvidenceDetail]) -> Result<(HashSet<String>, HashMap<(String, String), Vec<String>>)> {
    let mut by_attempt: HashMap<String, HashMap<String, Vec<String>>> = HashMap::new();
    for detail in details {
        if !by_attempt.contains_key(&detail.attempt_id) {
            by_attempt.insert(detail.attempt_id.clone(), attempt_question_sources(db, &detail.attempt_id)?);
        }
    }
    let mut all = HashSet::new();
    let mut by_question = HashMap::new();
    for detail in details {
        if let Some(sources) = by_attempt.get(&detail.attempt_id).and_then(|map| map.get(&detail.question_id)) {
            for source in sources {
                all.insert(source.clone());
            }
            by_question.insert((detail.attempt_id.clone(), detail.question_id.clone()), sources.clone());
        }
    }
    Ok((all, by_question))
}

#[derive(Clone)]
struct ChapterReading {
    overview_id: String,
    overview_title: String,
    chapter_id: String,
    chapter_title: String,
    source_ids: Vec<String>,
    completed: bool,
}

/// All readable chapters, and the last position of the most recently updated
/// overview. This is the reading half of the progress projection; it is kept
/// separate from every independent-pass counter.
fn reading_index(db: &Connection, notebook_id: &str) -> Result<(Vec<ChapterReading>, Vec<Value>, Value)> {
    let mut stmt = db.prepare(
        "SELECT o.id,o.title,o.chapters_json,p.completed_json,p.current_chapter_id,p.completed_count,o.chapter_count,p.updated_at
         FROM learning_overviews o JOIN learning_overview_progress p ON p.overview_id=o.id
         WHERE o.notebook_id=?1 ORDER BY p.updated_at DESC,o.id",
    )?;
    let rows = stmt
        .query_map([notebook_id], |row| {
            Ok((
                row.get::<_, String>(0)?,
                row.get::<_, String>(1)?,
                row.get::<_, String>(2)?,
                row.get::<_, String>(3)?,
                row.get::<_, String>(4)?,
                row.get::<_, i64>(5)?,
                row.get::<_, i64>(6)?,
                row.get::<_, String>(7)?,
            ))
        })?
        .collect::<std::result::Result<Vec<_>, _>>()?;
    let mut chapters = Vec::new();
    let mut overviews = Vec::new();
    let mut latest = Value::Null;
    for (overview_id, title, encoded, completed_json, current_chapter_id, completed_count, chapter_count, updated_at) in rows {
        let parsed: Vec<Value> = serde_json::from_str(&encoded).unwrap_or_default();
        let completed: Vec<String> = serde_json::from_str(&completed_json).unwrap_or_default();
        let mut current_title = String::new();
        for chapter in &parsed {
            let Some(chapter_id) = chapter["id"].as_str() else {
                continue;
            };
            let source_ids = chapter["citations"]
                .as_array()
                .cloned()
                .unwrap_or_default()
                .iter()
                .filter_map(|citation| citation["source_id"].as_str().map(str::to_owned))
                .collect::<Vec<_>>();
            if chapter_id == current_chapter_id {
                current_title = chapter["title"].as_str().unwrap_or_default().to_owned();
            }
            chapters.push(ChapterReading {
                overview_id: overview_id.clone(),
                overview_title: title.clone(),
                chapter_id: chapter_id.to_owned(),
                chapter_title: chapter["title"].as_str().unwrap_or_default().to_owned(),
                source_ids,
                completed: completed.iter().any(|id| id == chapter_id),
            });
        }
        overviews.push(json!({
            "id": overview_id,
            "title": title,
            "completed_count": completed_count,
            "chapter_count": chapter_count,
            "current_chapter_id": current_chapter_id,
            "updated_at": updated_at,
        }));
        if latest.is_null() {
            latest = json!({
                "overview_id": overview_id,
                "title": title,
                "chapter_id": current_chapter_id,
                "chapter_title": current_title,
                "completed_count": completed_count,
                "chapter_count": chapter_count,
            });
        }
    }
    Ok((chapters, overviews, latest))
}

fn objective_reading(chapters: &[ChapterReading], sources: &HashSet<String>) -> (i64, i64, Vec<Value>) {
    let mut completed = 0i64;
    let mut total = 0i64;
    let mut basis = Vec::new();
    for chapter in chapters {
        if !chapter.source_ids.iter().any(|id| sources.contains(id)) {
            continue;
        }
        total += 1;
        if chapter.completed {
            completed += 1;
        }
        basis.push(json!({
            "overview_id": chapter.overview_id,
            "overview_title": chapter.overview_title,
            "chapter_id": chapter.chapter_id,
            "chapter_title": chapter.chapter_title,
            "completed": chapter.completed,
            "source_ids": chapter.source_ids,
        }));
    }
    (completed, total, basis)
}

fn first_source(by_question: &HashMap<(String, String), Vec<String>>, detail: &EvidenceDetail) -> Option<String> {
    by_question
        .get(&(detail.attempt_id.clone(), detail.question_id.clone()))
        .and_then(|sources| sources.first().cloned())
}

fn target_json(action: &str, label: String, objective_id: &str, detail: Option<&EvidenceDetail>, source_id: Option<String>) -> Value {
    json!({
        "action": action,
        "label": label,
        "objective_id": objective_id,
        "quiz_id": detail.map(|item| item.quiz_id.clone()),
        "attempt_id": detail.map(|item| item.attempt_id.clone()),
        "evidence_id": detail.map(|item| item.id.clone()),
        "question_id": detail.map(|item| item.question_id.clone()),
        "source_id": source_id,
    })
}

fn next_step(
    action: &str,
    latest: Option<&EvidenceDetail>,
    invalidated: Option<&EvidenceDetail>,
    details: &[EvidenceDetail],
    by_question: &HashMap<(String, String), Vec<String>>,
    objective_id: &str,
    title: &str,
) -> Value {
    match action {
        "review_source" => {
            let target = details
                .iter()
                .rev()
                .find(|detail| detail.kind == "incorrect")
                .or(invalidated)
                .or(latest);
            let source_id = target.and_then(|detail| first_source(by_question, detail));
            target_json(action, format!("回原文复习 {title}"), objective_id, target, source_id)
        }
        "review" => {
            let target = details.iter().rev().find(|detail| detail.kind == "independent").or(latest);
            let source_id = target.and_then(|detail| first_source(by_question, detail));
            target_json(action, format!("复习 {title}"), objective_id, target, source_id)
        }
        _ => {
            let target = latest.or_else(|| details.last());
            target_json("independent_check", format!("独立检验 {title}"), objective_id, target, None)
        }
    }
}

fn weak_points(
    state: &str,
    reason: &str,
    latest: Option<&EvidenceDetail>,
    invalidated: Option<&EvidenceDetail>,
    by_question: &HashMap<(String, String), Vec<String>>,
) -> Vec<Value> {
    if state == "demonstrated" {
        return Vec::new();
    }
    // No current row is left because the original text is gone or changed:
    // name that row so the goal, the queue and the path all send the reader
    // back to the source instead of asking for a fresh independent check.
    if let Some(detail) = invalidated {
        return vec![json!({
            "kind": "source_check",
            "reason": reason,
            "evidence_id": detail.id,
            "attempt_id": detail.attempt_id,
            "question_id": detail.question_id,
            "at_ms": detail.at_ms,
            "source_id": first_source(by_question, detail),
        })];
    }
    match latest {
        Some(detail) if detail.kind == "incorrect" => vec![json!({
            "kind": "incorrect",
            "reason": reason,
            "evidence_id": detail.id,
            "attempt_id": detail.attempt_id,
            "question_id": detail.question_id,
            "at_ms": detail.at_ms,
            "source_id": first_source(by_question, detail),
        })],
        _ => vec![json!({
            "kind": "missing_independent",
            "reason": reason,
            "evidence_id": Value::Null,
            "attempt_id": Value::Null,
            "question_id": Value::Null,
            "at_ms": Value::Null,
            "source_id": Value::Null,
        })],
    }
}

fn objective_projection(
    db: &Connection,
    objective_id: &str,
    title: &str,
    revision: i64,
    now_ms: i64,
    chapters: &[ChapterReading],
) -> Result<Value> {
    // One shared assessment decides the state, the latest row and the advice;
    // this projection only renders it, so the goal, the queue and the path
    // cannot disagree.
    let assessment = objectives::assess(db, objective_id, now_ms)?;
    let decision = &assessment.decision;
    let latest = assessment.latest.as_ref();
    let invalidated = assessment.invalidated.as_ref();
    let details = objectives::effective_evidence_details(db, objective_id)?;
    let (sources, mut by_question) = evidence_sources(db, &details)?;
    if let Some(detail) = invalidated {
        if !by_question.contains_key(&(detail.attempt_id.clone(), detail.question_id.clone())) {
            let (_, extra) = evidence_sources(db, std::slice::from_ref(detail))?;
            by_question.extend(extra);
        }
    }
    let (completed, total, basis) = objective_reading(chapters, &sources);
    let independents = details.iter().filter(|detail| detail.kind == "independent").collect::<Vec<_>>();
    let latest_at = independents.iter().map(|detail| detail.at_ms).max().unwrap_or(0);
    Ok(json!({
        "objective_id": objective_id,
        "title": title,
        "revision": revision,
        "reading": {
            "completed": completed,
            "total": total,
            "basis": basis,
        },
        "independent_pass": {
            "count": independents.len(),
            "attempt_ids": independents
                .iter()
                .fold(Vec::<String>::new(), |mut seen, detail| {
                    if !seen.contains(&detail.attempt_id) {
                        seen.push(detail.attempt_id.clone());
                    }
                    seen
                }),
            "last_at_ms": latest_at,
            "state": decision.state,
        },
        "latest_outcome": latest.map(|detail| json!({
            "kind": detail.kind,
            "evidence_id": detail.id,
            "attempt_id": detail.attempt_id,
            "question_id": detail.question_id,
            "at_ms": detail.at_ms,
        })),
        "weak_points": weak_points(decision.state, &decision.reason, latest, invalidated, &by_question),
        "next_step": next_step(decision.next_action, latest, invalidated, &details, &by_question, objective_id, title),
    }))
}

/// The shared progress projection: (reading block, objective rows).
pub(super) fn progress_parts(db: &Connection, notebook_id: &str, now_ms: i64) -> Result<(Value, Vec<Value>)> {
    let (chapters, overviews, latest) = reading_index(db, notebook_id)?;
    let completed = chapters.iter().filter(|chapter| chapter.completed).count() as i64;
    let total = chapters.len() as i64;
    let reading = json!({
        "completed_chapters": completed,
        "total_chapters": total,
        "overviews": overviews,
        "latest": latest,
    });
    let mut stmt = db.prepare(
        "SELECT id,title,revision FROM learning_objectives
         WHERE notebook_id=?1 AND status='active' ORDER BY created_at,id",
    )?;
    let objectives = stmt
        .query_map([notebook_id], |row| Ok((row.get::<_, String>(0)?, row.get::<_, String>(1)?, row.get::<_, i64>(2)?)))?
        .collect::<std::result::Result<Vec<_>, _>>()?;
    let mut items = Vec::new();
    for (objective_id, title, revision) in objectives {
        items.push(objective_projection(db, &objective_id, &title, revision, now_ms, &chapters)?);
    }
    Ok((reading, items))
}

/// The daily plan: today's due reviews plus every weak point and one suggested
/// next action, all scoped to the explicit local day.
pub(super) fn plan(db: &Connection, notebook_id: &str, day: &str, tz_offset_minutes: i64, now_ms: i64) -> Result<Value> {
    let (day_start_ms, day_end_ms) = day_window(day, tz_offset_minutes)?;
    let (reading, items) = progress_parts(db, notebook_id, now_ms)?;
    let projections: HashMap<String, Value> = items
        .iter()
        .filter_map(|item| item["objective_id"].as_str().map(|id| (id.to_owned(), item.clone())))
        .collect();
    let mut due = Vec::new();
    for mut item in review_queue::queue_items(db, notebook_id, now_ms, false)? {
        let due_at = item["due_at"].as_i64().unwrap_or(0);
        // A plan for a local day carries everything due before that local day
        // ends, so an overdue item never disappears at midnight. The due instant
        // itself is untouched.
        if due_at >= day_end_ms {
            continue;
        }
        if let Some(projection) = item["objective_id"].as_str().and_then(|id| projections.get(id)) {
            item["next_step"] = projection["next_step"].clone();
        }
        due.push(item);
    }
    let mut weak_points = Vec::new();
    for item in &items {
        for weak in item["weak_points"].as_array().cloned().unwrap_or_default() {
            let mut row = weak;
            row["objective_id"] = item["objective_id"].clone();
            row["title"] = item["title"].clone();
            row["next_step"] = item["next_step"].clone();
            weak_points.push(row);
        }
    }
    let next_action = due
        .first()
        .map(|item| item["next_step"].clone())
        .filter(|value| !value.is_null())
        .or_else(|| weak_points.first().map(|item| item["next_step"].clone()).filter(|value| !value.is_null()))
        .unwrap_or_else(|| {
            let unread = reading["total_chapters"].as_i64().unwrap_or(0) > reading["completed_chapters"].as_i64().unwrap_or(0);
            let latest = &reading["latest"];
            if unread && latest.is_object() {
                json!({
                    "action": "continue_reading",
                    "label": format!("继续阅读 {}", latest["title"].as_str().unwrap_or("学习概览")),
                    "objective_id": Value::Null,
                    "quiz_id": Value::Null,
                    "attempt_id": Value::Null,
                    "evidence_id": Value::Null,
                    "question_id": Value::Null,
                    "source_id": Value::Null,
                    "overview_id": latest["overview_id"],
                    "chapter_id": latest["chapter_id"],
                })
            } else {
                Value::Null
            }
        });
    Ok(json!({
        "policy_version": policy::POLICY_VERSION,
        "day": day,
        "tz_offset_minutes": tz_offset_minutes,
        "day_start_ms": day_start_ms,
        "day_end_ms": day_end_ms,
        "now_ms": now_ms,
        "due": due,
        "due_count": due.len(),
        "weak_points": weak_points,
        "weak_point_count": weak_points.len(),
        "next_action": next_action,
        "reading": reading,
    }))
}

pub(super) fn routes() -> Router<AppState> {
    Router::new()
        .route("/api/notebooks/{notebook_id}/learning-progress", get(progress_route))
        .route("/api/notebooks/{notebook_id}/learning-plan/{day}/{tz_offset_minutes}", get(plan_route))
}

async fn progress_route(State(state): State<AppState>, Path(notebook_id): Path<String>) -> Result<Json<Value>> {
    Ok(Json(
        state
            .db_read(move |db| {
                crate::store::notebook(db, &notebook_id)?;
                let now_ms = chrono::Utc::now().timestamp_millis();
                let (reading, items) = progress_parts(db, &notebook_id, now_ms)?;
                Ok(json!({
                    "policy_version": policy::POLICY_VERSION,
                    "now_ms": now_ms,
                    "reading": reading,
                    "items": items,
                }))
            })
            .await?,
    ))
}

async fn plan_route(
    State(state): State<AppState>,
    Path((notebook_id, day, tz_offset_minutes)): Path<(String, String, i64)>,
) -> Result<Json<Value>> {
    // Validate the window even for an empty notebook so a bad date or offset
    // fails as an input error, not as an empty plan.
    day_window(&day, tz_offset_minutes)?;
    Ok(Json(
        state
            .db_read(move |db| {
                crate::store::notebook(db, &notebook_id)?;
                let now_ms = chrono::Utc::now().timestamp_millis();
                plan(db, &notebook_id, &day, tz_offset_minutes, now_ms)
            })
            .await?,
    ))
}
