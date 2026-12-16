//! Deterministic read projections over committed learning rows: per-objective
//! progress and weak points, and the daily plan for an explicit local date.
//! Nothing here dispatches to a model and nothing writes. Repeated reads of the
//! same rows produce the same projection, so a plan or a weak point can always
//! be traced back to the evidence row that caused it. Reading completion and
//! independent passes are counted separately and are never added together.
use super::{
    next_action,
    objectives::{self, EvidenceDetail},
    policy::{self, EvidenceKind},
    relations, review_queue,
    state_v2,
};
use crate::{ApiError, AppState, Result, personalization::nudge};
use axum::{
    Json, Router,
    extract::{Path, Query, State},
    routing::{get, patch},
};
use chrono::{DateTime, Days, NaiveDate};
use rusqlite::{Connection, OptionalExtension, TransactionBehavior};
use serde::Deserialize;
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
/// comes first, then the outcome severity, then the stable family/question/
/// attempt keys, so several questions from one submission can never be decided
/// by an id. This mirrors `policy::order_events`.
pub(super) fn order_details(details: &mut [EvidenceDetail]) {
    details.sort_by(|one, two| {
        (one.at_ms, policy::severity(kind_of(&one.kind)), &one.family, &one.question_id, &one.attempt_id)
            .cmp(&(two.at_ms, policy::severity(kind_of(&two.kind)), &two.family, &two.question_id, &two.attempt_id))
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
    // cannot disagree. The v2 vector comes from the same assessment, so the
    // explanation of a promotion or a hold can never tell a different story.
    let assessment = objectives::assess(db, objective_id, now_ms)?;
    let decision = assessment.decision;
    let latest = assessment.latest;
    let invalidated = assessment.invalidated;
    let details = assessment.details;
    let vector = assessment.vector;
    let latest = latest.as_ref();
    let invalidated = invalidated.as_ref();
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
    // The same override the review queue applies: the last effective review
    // action decides the due instant and whether this round was skipped, so
    // the queue, the plan and the path cannot disagree about a deferral. The
    // override is scoped to the objective revision it was recorded on, so a
    // rewritten goal opens a new round.
    let override_state = next_action::review_override(db, objective_id, decision.due_at, &details)?;
    let due = override_state.due_at <= now_ms;
    let review_reason = match &override_state.note {
        Some(note) if !note.is_empty() => format!("{}；{note}", decision.reason),
        _ => decision.reason.clone(),
    };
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
        "review": {
            "policy_version": policy::POLICY_VERSION,
            "state_model_version": state_v2::STATE_MODEL_VERSION,
            "state": decision.state,
            "next_action": decision.next_action,
            "reason": review_reason,
            "due_at": override_state.due_at,
            "due": due,
            "skipped": override_state.skipped,
            "override": override_state.kind,
            "override_revision": override_state.action_revision,
            "override_stale": override_state.stale,
            "override_note": override_state.note,
            "valid_until": override_state.valid_until,
            "anchor_ms": override_state.anchor_ms,
        },
        "state_model_version": state_v2::STATE_MODEL_VERSION,
        "state_v2": vector,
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
    let graph = relations::load_graph(db, notebook_id)?;
    let (selected, excluded) = next_action::select(&items, &graph.edges);
    let projections: HashMap<String, Value> = items
        .iter()
        .filter_map(|item| item["objective_id"].as_str().map(|id| (id.to_owned(), item.clone())))
        .collect();
    let mut due = Vec::new();
    for mut item in review_queue::queue_items(db, notebook_id, now_ms, false)? {
        let due_at = item["due_at"].as_i64().unwrap_or(0);
        // A plan for a local day carries everything due before that local day
        // ends, so an overdue item never disappears at midnight. The due instant
        // itself is untouched. A round the learner explicitly skipped is not
        // offered again until new evidence opens the next round.
        if due_at >= day_end_ms || item["skipped"].as_bool() == Some(true) {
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
    let next_action = if selected.is_null() {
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
    } else {
        selected
    };
    Ok(json!({
        "policy_version": policy::POLICY_VERSION,
        "state_model_version": state_v2::STATE_MODEL_VERSION,
        "next_action_version": next_action::NEXT_ACTION_VERSION,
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
        "next_action_excluded": excluded,
        "reading": reading,
    }))
}

pub(super) fn routes() -> Router<AppState> {
    Router::new()
        .route("/api/notebooks/{notebook_id}/learning-progress", get(progress_route))
        .route("/api/notebooks/{notebook_id}/learning-plan/{day}/{tz_offset_minutes}", get(plan_route))
        // R4-T20. The suggestion store and scoring live in
        // `personalization::nudge`; the handlers live here because the learning
        // basis (the R4-T15 selector output and the R4-T19 impact dates) is
        // private to this module.
        .route("/api/notebooks/{notebook_id}/suggestions", get(suggestion_state))
        .route(
            "/api/notebooks/{notebook_id}/suggestions/preferences",
            patch(suggestion_preferences),
        )
        .route(
            "/api/notebooks/{notebook_id}/suggestions/{nudge_id}",
            patch(suggestion_decision),
        )
        .route(
            "/api/notebooks/{notebook_id}/weekly-review/{week_start}/{tz_offset_minutes}",
            get(weekly_review),
        )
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
                    "state_model_version": state_v2::STATE_MODEL_VERSION,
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

// ---------------------------------------------------------------------------
// R4-T20: low-disturbance suggestions and the local weekly review.
//
// The store, the value-vs-interruption scoring, the caps and the decisions live
// in `personalization::nudge`. The handlers live here because the learning
// basis is private to this module: `plan` returns the R4-T15 selector's chosen
// target and the due/weak rows, and the impact candidates come from the stored
// evidence rows the R4-T19 projection also reads.
// ---------------------------------------------------------------------------

#[derive(Deserialize)]
struct SuggestionQuery {
    day: String,
    tz_offset_minutes: i64,
    session_id: Option<String>,
}

#[derive(Deserialize)]
struct PreferenceBody {
    enabled: bool,
    #[serde(default)]
    day: Option<String>,
}

#[derive(Deserialize)]
struct DecisionBody {
    decision: String,
    #[serde(default)]
    until_ms: Option<i64>,
    #[serde(default)]
    day: Option<String>,
}

fn shift_day(day: &str, days: i64) -> Result<String> {
    let date = NaiveDate::parse_from_str(day, "%Y-%m-%d")
        .map_err(|_| ApiError::validation("day 必须是 YYYY-MM-DD 格式的本地日期"))?;
    let shifted = if days >= 0 {
        date.checked_add_days(Days::new(days as u64))
    } else {
        date.checked_sub_days(Days::new((-days) as u64))
    };
    shifted
        .map(|value| value.format("%Y-%m-%d").to_string())
        .ok_or_else(|| ApiError::validation("day 超出可处理范围"))
}

/// The local candidates the R4-T15 selector and the R4-T16 reading projection
/// already decided. Every due row keeps its own `next_step`, so a suggestion can
/// never point somewhere the daily plan does not point; a demonstrated retention
/// review only appears once its due instant has passed. The persisted queue
/// decisions stay the queue's business — this projection only reads the plan the
/// same request would produce.
fn learning_basis(db: &Connection, notebook_id: &str, day: &str, tz: i64, now_ms: i64) -> Result<Vec<nudge::Basis>> {
    let plan = plan(db, notebook_id, day, tz, now_ms)?;
    let mut revisions: HashMap<String, i64> = HashMap::new();
    {
        let mut stmt = db.prepare("SELECT id, revision FROM learning_objectives WHERE notebook_id=?1")?;
        let rows = stmt
            .query_map([notebook_id], |row| Ok((row.get::<_, String>(0)?, row.get::<_, i64>(1)?)))?
            .collect::<std::result::Result<Vec<_>, _>>()?;
        revisions.extend(rows);
    }
    let revision_of = |id: &str| revisions.get(id).copied().unwrap_or(0);
    let mut basis = Vec::new();
    let mut seen: HashSet<String> = HashSet::new();
    for item in plan["due"].as_array().cloned().unwrap_or_default() {
        let Some(objective_id) = item["objective_id"].as_str().map(str::to_owned) else {
            continue;
        };
        if !seen.insert(objective_id.clone()) {
            continue;
        }
        let state = item["state"].as_str().unwrap_or("not_assessed");
        let basis_kind = item["basis_kind"].as_str().unwrap_or_default();
        let (value, code) = if state == "needs_practice" || basis_kind == "incorrect" {
            (90, "weak_point")
        } else if state == "demonstrated" {
            (70, "due")
        } else {
            (75, "due")
        };
        let due_at = item["due_at"].as_i64().unwrap_or(now_ms);
        let explanation = item["reason"].as_str().unwrap_or("复习已到期");
        basis.push(nudge::Basis {
            rule: "due_review".into(),
            ref_id: objective_id.clone(),
            basis_rev: format!("objective-rev:{}", revision_of(&objective_id)),
            title: item["title"].as_str().unwrap_or_default().to_owned(),
            value,
            reason_code: code.into(),
            reason: format!("{explanation}（复习到期 {}）。", iso(due_at)),
            action: item["next_step"].clone(),
            reoffer_ms: 24 * 3_600_000,
            basis_at_ms: item["basis_at_ms"].as_i64().filter(|at| *at > 0),
        });
    }
    for item in plan["weak_points"].as_array().cloned().unwrap_or_default() {
        let Some(objective_id) = item["objective_id"].as_str().map(str::to_owned) else {
            continue;
        };
        if !seen.insert(objective_id.clone()) {
            continue;
        }
        basis.push(nudge::Basis {
            rule: "weak_point".into(),
            ref_id: objective_id.clone(),
            basis_rev: format!("objective-rev:{}", revision_of(&objective_id)),
            title: item["title"].as_str().unwrap_or_default().to_owned(),
            value: 85,
            reason_code: item["kind"].as_str().unwrap_or("missing_independent").to_owned(),
            reason: item["reason"].as_str().unwrap_or("目标仍有薄弱点").to_owned(),
            action: item["next_step"].clone(),
            reoffer_ms: 12 * 3_600_000,
            basis_at_ms: item["at_ms"].as_i64().filter(|at| *at > 0),
        });
    }
    if let Some(action) = plan["next_action"].as_object() {
        let objective = action.get("objective_id").and_then(Value::as_str).map(str::to_owned);
        let reading = action.get("action").and_then(Value::as_str) == Some("continue_reading");
        let reference = objective.clone().unwrap_or_else(|| {
            format!(
                "reading:{}",
                action.get("chapter_id").and_then(Value::as_str).unwrap_or("latest")
            )
        });
        let already = objective.as_deref().map(|id| seen.contains(id)).unwrap_or(false);
        if !already && !seen.contains(&reference) {
            seen.insert(reference.clone());
            basis.push(nudge::Basis {
                rule: if reading { "continue_reading" } else { "next_action" }.into(),
                ref_id: reference,
                basis_rev: format!(
                    "plan:{}:{}",
                    day,
                    action.get("action").and_then(Value::as_str).unwrap_or("next")
                ),
                title: action
                    .get("title")
                    .and_then(Value::as_str)
                    .unwrap_or("下一步")
                    .to_owned(),
                value: if reading { 55 } else { 65 },
                reason_code: "next".into(),
                reason: action
                    .get("reason")
                    .and_then(Value::as_str)
                    .filter(|reason| !reason.is_empty())
                    .unwrap_or("这是当前可执行的下一步")
                    .to_owned(),
                action: Value::Object(action.clone()),
                reoffer_ms: 6 * 3_600_000,
                basis_at_ms: action.get("anchor_ms").and_then(Value::as_i64).filter(|at| *at > 0),
            });
        }
    }
    Ok(basis)
}

/// `GET /suggestions`. Without a `session_id` this is a read-only view: it never
/// records an interruption. With one it claims at most one non-blocking
/// suggestion for that session, and the counters move only when a suggestion is
/// actually returned.
async fn suggestion_state(
    State(state): State<AppState>,
    Path(notebook_id): Path<String>,
    Query(query): Query<SuggestionQuery>,
) -> Result<Json<Value>> {
    let (day_start_ms, day_end_ms) = day_window(&query.day, query.tz_offset_minutes)?;
    let now_ms = chrono::Utc::now().timestamp_millis();
    let request = nudge::Request {
        day: query.day,
        day_start_ms,
        day_end_ms,
        tz_offset_minutes: query.tz_offset_minutes,
        session_id: query.session_id,
        now_ms,
    };
    if request.session_id.is_none() {
        let value = state
            .db_read(move |db| {
                crate::store::notebook(db, &notebook_id)?;
                let basis = learning_basis(db, &notebook_id, &request.day, request.tz_offset_minutes, now_ms)?;
                nudge::view(db, &notebook_id, &request, basis)
            })
            .await?;
        Ok(Json(value))
    } else {
        let value = state
            .db(move |db| {
                let tx = db.transaction_with_behavior(TransactionBehavior::Immediate)?;
                crate::store::notebook(&tx, &notebook_id)?;
                let basis = learning_basis(&tx, &notebook_id, &request.day, request.tz_offset_minutes, now_ms)?;
                let value = nudge::deliver(&tx, &notebook_id, &request, basis)?;
                tx.commit()?;
                Ok(value)
            })
            .await?;
        Ok(Json(value))
    }
}

/// `PATCH /suggestions/preferences`: the explicit off switch (and the explicit
/// way back on). Turning suggestions off keeps every decision and counter, so a
/// dismissed suggestion can never resurrect when they are turned on again.
async fn suggestion_preferences(
    State(state): State<AppState>,
    Path(notebook_id): Path<String>,
    Json(body): Json<PreferenceBody>,
) -> Result<Json<Value>> {
    if let Some(day) = body.day.as_deref() {
        day_window(day, 0)?;
    }
    let now_ms = chrono::Utc::now().timestamp_millis();
    let day = body
        .day
        .unwrap_or_else(|| chrono::Utc::now().format("%Y-%m-%d").to_string());
    let enabled = body.enabled;
    let value = state
        .db(move |db| {
            let tx = db.transaction_with_behavior(TransactionBehavior::Immediate)?;
            crate::store::notebook(&tx, &notebook_id)?;
            let value = nudge::set_enabled(&tx, &notebook_id, enabled, &day, now_ms)?;
            tx.commit()?;
            Ok(value)
        })
        .await?;
    Ok(Json(value))
}

/// `PATCH /suggestions/{id}`: dismiss or snooze one delivered suggestion. A
/// repeated dismissal is an explicit 409, never a second count.
async fn suggestion_decision(
    State(state): State<AppState>,
    Path((notebook_id, nudge_id)): Path<(String, String)>,
    Json(body): Json<DecisionBody>,
) -> Result<Json<Value>> {
    if let Some(day) = body.day.as_deref() {
        day_window(day, 0)?;
    }
    let now_ms = chrono::Utc::now().timestamp_millis();
    let day = body
        .day
        .unwrap_or_else(|| chrono::Utc::now().format("%Y-%m-%d").to_string());
    let value = state
        .db(move |db| {
            let tx = db.transaction_with_behavior(TransactionBehavior::Immediate)?;
            crate::store::notebook(&tx, &notebook_id)?;
            let value = nudge::decide(
                &tx,
                &notebook_id,
                &nudge_id,
                &body.decision,
                body.until_ms,
                &day,
                now_ms,
            )?;
            tx.commit()?;
            Ok(value)
        })
        .await?;
    Ok(Json(value))
}

fn week_window(week_start: &str, tz_offset_minutes: i64) -> Result<(i64, i64)> {
    let (start_ms, _) = day_window(week_start, tz_offset_minutes)?;
    let end_day = shift_day(week_start, 7)?;
    let (end_ms, _) = day_window(&end_day, tz_offset_minutes)?;
    Ok((start_ms, end_ms))
}

/// The weekly learning activity, read from committed rows only. It mirrors the
/// day journal's counters over the seven-day window; nothing is generated by a
/// model and nothing leaves the machine.
fn weekly_learning(
    db: &Connection,
    notebook_id: &str,
    start_ms: i64,
    end_ms: i64,
) -> Result<Value> {
    let start = iso(start_ms);
    let end = iso(end_ms);
    let scalar = |sql: &str, parts: &[&dyn rusqlite::ToSql]| -> Result<i64> {
        Ok(db.query_row(sql, parts, |row| row.get(0))?)
    };
    let grade = |name: &str| -> Result<i64> {
        scalar(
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
            "SELECT COUNT(*) FROM review_actions WHERE notebook_id=?1 AND action=?2 AND at_ms>=?3 AND at_ms<?4",
            &[&notebook_id, &name, &start_ms, &end_ms],
        )
    };
    let skipped = action("skip")?;
    let deferred = action("defer")?;
    let (attempts, correct, total) = {
        let mut stmt = db.prepare(
            "SELECT a.correct,a.result_json FROM quiz_attempts a JOIN quizzes q ON q.id=a.quiz_id
             WHERE q.notebook_id=?1 AND a.status='submitted' AND a.updated_at>=?2 AND a.updated_at<?3",
        )?;
        let rows = stmt
            .query_map(rusqlite::params![notebook_id, start, end], |row| {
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
        "SELECT COUNT(*) FROM objective_evidence e JOIN learning_objectives o ON o.id=e.objective_id
         WHERE o.notebook_id=?1 AND e.created_at>=?2 AND e.created_at<?3",
        &[&notebook_id, &start, &end],
    )?;
    let notes_saved = scalar(
        "SELECT COUNT(*) FROM notes WHERE notebook_id=?1 AND updated_at>=?2 AND updated_at<?3",
        &[&notebook_id, &start, &end],
    )?;
    let reading_updates = scalar(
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
        "submitted_attempts": {"count": attempts, "correct": correct, "total": total},
        "evidence_bound": evidence_bound,
        "notes_saved": notes_saved,
        "reading_updates": reading_updates,
    }))
}

/// `GET /weekly-review/{week_start}/{tz}`: the local weekly summary. It is
/// assembled from the same committed rows the day views read, states that no
/// data was sent anywhere, and cannot call a provider.
async fn weekly_review(
    State(state): State<AppState>,
    Path((notebook_id, week_start, tz_offset_minutes)): Path<(String, String, i64)>,
) -> Result<Json<Value>> {
    let (start_ms, end_ms) = week_window(&week_start, tz_offset_minutes)?;
    let next_day = shift_day(&week_start, 7)?;
    let week_end = shift_day(&week_start, 6)?;
    let now_ms = chrono::Utc::now().timestamp_millis();
    let value = state
        .db_read(move |db| {
            crate::store::notebook(db, &notebook_id)?;
            let activity = weekly_learning(db, &notebook_id, start_ms, end_ms)?;
            let (reading, _) = progress_parts(db, &notebook_id, now_ms)?;
            let next = plan(db, &notebook_id, &next_day, tz_offset_minutes, now_ms)?;
            let suggestions = nudge::weekly(db, &notebook_id, &week_start, &next_day)?;
            let review_actions = activity["review_actions"].as_i64().unwrap_or(0);
            let attempts = activity["submitted_attempts"]["count"].as_i64().unwrap_or(0);
            let notes = activity["notes_saved"].as_i64().unwrap_or(0);
            let interruptions = suggestions["interruptions"].as_i64().unwrap_or(0);
            let dismissed = suggestions["dismissed"].as_i64().unwrap_or(0);
            let snoozed = suggestions["snoozed"].as_i64().unwrap_or(0);
            let summary = format!(
                "本周（{week_start} 至 {week_end}）完全在本机汇总：复习操作 {review_actions} 次、提交作答 {attempts} 份、保存笔记 {notes} 条；建议打扰 {interruptions} 次，其中忽略 {dismissed} 条、延后 {snoozed} 条。没有向任何服务发送数据。"
            );
            Ok(json!({
                "version": 1,
                "week_start": week_start,
                "week_end": week_end,
                "tz_offset_minutes": tz_offset_minutes,
                "day_start_ms": start_ms,
                "day_end_ms": end_ms,
                "now_ms": now_ms,
                "local": true,
                "model_calls": 0,
                "egress": {
                    "sent": false,
                    "note": "周回顾完全由本机已提交的记录生成，没有外发请求。",
                },
                "activity": activity,
                "reading": {
                    "completed_chapters": reading["completed_chapters"],
                    "total_chapters": reading["total_chapters"],
                    "latest": reading["latest"],
                },
                "next_action": next["next_action"],
                "due_count": next["due_count"],
                "suggestions": suggestions,
                "summary": summary,
            }))
        })
        .await?;
    Ok(Json(value))
}
