//! Deterministic personalized learning path and the continue-learning
//! projection. Nothing here writes or calls a model: the order is recomputed
//! from the committed prerequisite DAG plus the real mastery projection, so the
//! same rows and clock always produce the same path. A weak point is ordered
//! first among the objectives whose prerequisites are already satisfied, and a
//! stored cycle is refused before any ordering happens. Continue learning reads
//! the last position from rows that already exist (a submitted attempt, a
//! graded card or a visited overview chapter) and links the exact quiz, source
//! or chapter the next step points at.
use super::{projection, relations};
use crate::{ApiError, AppState, Result, store};
use axum::{
    Json, Router,
    extract::{Path, State},
    routing::get,
};
use rusqlite::{Connection, OptionalExtension};
use serde_json::{Value, json};
use std::collections::{HashMap, HashSet};

pub(super) const PATH_POLICY_VERSION: i64 = 1;

/// Weak points first, then objectives with no evidence at all, then developing
/// ones, then demonstrated ones. The tie-break is the stable objective id.
fn weakness_rank(state: &str) -> i64 {
    match state {
        "needs_practice" => 0,
        "not_assessed" => 1,
        "developing" => 2,
        _ => 3,
    }
}

fn state_of(item: &Value) -> &str {
    item["independent_pass"]["state"].as_str().unwrap_or("not_assessed")
}

/// Kahn's algorithm with a deterministic priority: among the objectives whose
/// prerequisites are already placed, the weakest one goes first. A stored cycle
/// (for example a document edited out of band) is an input error, never a
/// silently truncated path.
fn topological_order(items: &[Value], edges: &[relations::Edge]) -> Result<Vec<usize>> {
    let index: HashMap<&str, usize> = items
        .iter()
        .enumerate()
        .filter_map(|(position, item)| item["objective_id"].as_str().map(|id| (id, position)))
        .collect();
    let mut indegree = vec![0usize; items.len()];
    let mut dependents: Vec<Vec<usize>> = vec![Vec::new(); items.len()];
    for edge in edges {
        let (Some(&dependent), Some(&prerequisite)) = (
            index.get(edge.dependent_id.as_str()),
            index.get(edge.prerequisite_id.as_str()),
        ) else {
            continue;
        };
        if dependent == prerequisite {
            return Err(ApiError::validation("先修关系存在循环，无法生成学习路径"));
        }
        indegree[dependent] += 1;
        dependents[prerequisite].push(dependent);
    }
    let mut ready = (0..items.len()).filter(|position| indegree[*position] == 0).collect::<Vec<_>>();
    let mut order = Vec::with_capacity(items.len());
    while !ready.is_empty() {
        let pick = ready
            .iter()
            .enumerate()
            .min_by_key(|(_, position)| {
                (
                    weakness_rank(state_of(&items[**position])),
                    items[**position]["objective_id"].as_str().unwrap_or_default(),
                )
            })
            .map(|(slot, _)| slot)
            .expect("ready is not empty");
        let node = ready.swap_remove(pick);
        order.push(node);
        for dependent in &dependents[node] {
            indegree[*dependent] -= 1;
            if indegree[*dependent] == 0 {
                ready.push(*dependent);
            }
        }
    }
    if order.len() != items.len() {
        return Err(ApiError::validation("先修关系存在循环，无法生成学习路径"));
    }
    Ok(order)
}

/// The personalized path: ordered steps, each with the reason codes the UI
/// renders (weak_point, prerequisite, next) plus a readable explanation and the
/// already-computed next action from the shared progress projection.
pub(super) fn study_path(db: &Connection, notebook_id: &str, now_ms: i64) -> Result<Value> {
    let (_, items) = projection::progress_parts(db, notebook_id, now_ms)?;
    let graph = relations::load_graph(db, notebook_id)?;
    let active: HashSet<&str> = items.iter().filter_map(|item| item["objective_id"].as_str()).collect();
    let edges = graph
        .edges
        .into_iter()
        .filter(|edge| active.contains(edge.dependent_id.as_str()) && active.contains(edge.prerequisite_id.as_str()))
        .collect::<Vec<_>>();
    let titles: HashMap<&str, &str> = items
        .iter()
        .filter_map(|item| Some((item["objective_id"].as_str()?, item["title"].as_str()?)))
        .collect();
    let order = topological_order(&items, &edges)?;
    // The topological order is only for display; the executable next step comes
    // from the same shared selector as the continue entry and the daily plan.
    let (next_action, next_action_excluded) = super::next_action::select(&items, &edges);
    let selected_id = next_action["objective_id"].as_str().unwrap_or_default();
    let mut steps = Vec::with_capacity(order.len());
    for (index, node) in order.iter().enumerate() {
        let item = &items[*node];
        let objective_id = item["objective_id"].as_str().unwrap_or_default();
        let state = state_of(item);
        let mut prerequisite_ids = edges
            .iter()
            .filter(|edge| edge.dependent_id == objective_id)
            .map(|edge| edge.prerequisite_id.clone())
            .collect::<Vec<_>>();
        prerequisite_ids.sort();
        prerequisite_ids.dedup();
        let mut dependent_ids = edges
            .iter()
            .filter(|edge| edge.prerequisite_id == objective_id)
            .map(|edge| edge.dependent_id.clone())
            .collect::<Vec<_>>();
        dependent_ids.sort();
        dependent_ids.dedup();
        let weak = item["weak_points"].as_array().map(|points| !points.is_empty()).unwrap_or(false);
        let mut reasons = Vec::new();
        if weak {
            reasons.push("weak_point");
        }
        if !dependent_ids.is_empty() {
            reasons.push("prerequisite");
        }
        if index == 0 {
            reasons.push("next");
        }
        let mut explanation = Vec::new();
        if weak {
            let next_action = item["next_step"]["action"].as_str().unwrap_or_default();
            let text = match (state, next_action) {
                ("needs_practice", _) => "最近一次有效作答错误，是当前薄弱点",
                ("developing", _) => "还缺第二次独立检验，没有通过当前掌握度",
                (_, "review_source") => "原文依据已移除或更新，先核对原文",
                _ => "还没有独立通过证据，先补一次检验",
            };
            explanation.push(text.to_owned());
        }
        if !dependent_ids.is_empty() {
            let first = dependent_ids
                .first()
                .and_then(|id| titles.get(id.as_str()))
                .copied()
                .unwrap_or("");
            explanation.push(format!("它是「{first}」等 {} 个目标的先修，必须先学", dependent_ids.len()));
        }
        if index == 0 {
            explanation.push("按先修顺序与掌握度排序，先从它开始".to_owned());
        }
        if explanation.is_empty() {
            explanation.push("先修已满足且最近没有新的薄弱点".to_owned());
        }
        steps.push(json!({
            "index": index,
            "objective_id": objective_id,
            "title": item["title"],
            "revision": item["revision"],
            "state": state,
            "reasons": reasons,
            "reason": explanation.join("；"),
            "prerequisite_ids": prerequisite_ids,
            "dependent_ids": dependent_ids,
            "weak_points": item["weak_points"],
            "next_step": item["next_step"],
            "review": item["review"],
            "actionable": objective_id == selected_id,
        }));
    }
    Ok(json!({
        "policy_version": PATH_POLICY_VERSION,
        "notebook_id": notebook_id,
        "now_ms": now_ms,
        "next_action_version": super::next_action::NEXT_ACTION_VERSION,
        "next_action": next_action,
        "next_action_excluded": next_action_excluded,
        "steps": steps,
        "edges": edges.iter().map(|edge| json!({
            "dependent_id": edge.dependent_id,
            "prerequisite_id": edge.prerequisite_id,
            "created_at": edge.created_at,
        })).collect::<Vec<_>>(),
    }))
}

/// The next unread chapter of the most recently updated overview, after the
/// current chapter and wrapping around. Chapters keep their stored ids and
/// order, so the target is the exact chapter, not just the overview.
fn next_unread_chapter(db: &Connection, notebook_id: &str) -> Result<Option<Value>> {
    let mut stmt = db.prepare(
        "SELECT o.id,o.title,o.chapters_json,p.completed_json,p.current_chapter_id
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
            ))
        })?
        .collect::<std::result::Result<Vec<_>, _>>()?;
    for (overview_id, overview_title, chapters_json, completed_json, current_chapter_id) in rows {
        let chapters: Vec<Value> = serde_json::from_str(&chapters_json).unwrap_or_default();
        let completed: Vec<String> = serde_json::from_str(&completed_json).unwrap_or_default();
        let completed: HashSet<&str> = completed.iter().map(String::as_str).collect();
        if chapters.is_empty() {
            continue;
        }
        let start = chapters
            .iter()
            .position(|chapter| chapter["id"].as_str() == Some(current_chapter_id.as_str()))
            .map(|position| position + 1)
            .unwrap_or(0);
        let pick = (start..chapters.len())
            .chain(0..start)
            .find(|position| {
                chapters[*position]["id"]
                    .as_str()
                    .is_some_and(|id| !completed.contains(id))
            });
        if let Some(position) = pick {
            let chapter = &chapters[position];
            let chapter_title = chapter["title"].as_str().unwrap_or_default();
            return Ok(Some(json!({
                "action": "continue_reading",
                "label": format!("继续阅读 {overview_title} · {chapter_title}"),
                "objective_id": Value::Null,
                "quiz_id": Value::Null,
                "attempt_id": Value::Null,
                "evidence_id": Value::Null,
                "question_id": Value::Null,
                "source_id": Value::Null,
                "overview_id": overview_id,
                "chapter_id": chapter["id"],
            })));
        }
    }
    Ok(None)
}

/// The most recent study position and the next step that links its exact
/// target. Every candidate is derived from committed rows, so a restart cannot
/// move it. With no activity the empty flag is explicit.
pub(super) fn continue_learning(db: &Connection, notebook_id: &str, now_ms: i64) -> Result<Value> {
    let mut candidates: Vec<(i64, u8, String, Value)> = Vec::new();

    let attempt: Option<(String, String, String, String, Option<i64>, i64)> = db
        .query_row(
            "SELECT a.id,q.id,q.title,a.updated_at,a.correct,r.question_count
             FROM quiz_attempts a
             JOIN quizzes q ON q.id=a.quiz_id
             JOIN quiz_revisions r ON r.quiz_id=a.quiz_id AND r.revision=a.revision
             WHERE q.notebook_id=?1 AND a.status='submitted'
             ORDER BY a.updated_at DESC,a.id DESC LIMIT 1",
            [notebook_id],
            |row| Ok((row.get(0)?, row.get(1)?, row.get(2)?, row.get(3)?, row.get(4)?, row.get(5)?)),
        )
        .optional()?;
    if let Some((attempt_id, quiz_id, quiz_title, updated_at, correct, total)) = attempt {
        let at_ms = projection::parse_ms(&updated_at).unwrap_or(0);
        candidates.push((
            at_ms,
            0,
            attempt_id.clone(),
            json!({
                "kind": "attempt",
                "label": format!("测验「{quiz_title}」的上一次已提交作答"),
                "at": updated_at,
                "at_ms": at_ms,
                "quiz_id": quiz_id,
                "quiz_title": quiz_title,
                "attempt_id": attempt_id,
                "correct": correct,
                "total": total,
            }),
        ));
    }

    let card: Option<(String, String, String, i64, String, String, String)> = db
        .query_row(
            "SELECT e.id,e.card_id,e.grade,e.at_ms,c.prompt,d.id,d.title
             FROM learning_review_events e
             JOIN learning_cards c ON c.id=e.card_id
             JOIN learning_decks d ON d.id=c.deck_id
             WHERE d.notebook_id=?1
             ORDER BY e.at_ms DESC,e.id DESC LIMIT 1",
            [notebook_id],
            |row| Ok((row.get(0)?, row.get(1)?, row.get(2)?, row.get(3)?, row.get(4)?, row.get(5)?, row.get(6)?)),
        )
        .optional()?;
    if let Some((event_id, card_id, grade, at_ms, prompt, deck_id, deck_title)) = card {
        let prompt = prompt.chars().take(40).collect::<String>();
        candidates.push((
            at_ms,
            1,
            event_id,
            json!({
                "kind": "card",
                "label": format!("卡片「{prompt}」评分 {grade}"),
                "at": projection::iso(at_ms),
                "at_ms": at_ms,
                "deck_id": deck_id,
                "deck_title": deck_title,
                "card_id": card_id,
                "grade": grade,
            }),
        ));
    }

    let chapter: Option<(String, String, String, String, String)> = db
        .query_row(
            "SELECT o.id,o.title,p.current_chapter_id,p.updated_at,o.chapters_json
             FROM learning_overviews o JOIN learning_overview_progress p ON p.overview_id=o.id
             WHERE o.notebook_id=?1 ORDER BY p.updated_at DESC,o.id LIMIT 1",
            [notebook_id],
            |row| Ok((row.get(0)?, row.get(1)?, row.get(2)?, row.get(3)?, row.get(4)?)),
        )
        .optional()?;
    if let Some((overview_id, overview_title, chapter_id, updated_at, chapters_json)) = chapter {
        let chapters: Vec<Value> = serde_json::from_str(&chapters_json).unwrap_or_default();
        let chapter_title = chapters
            .iter()
            .find(|chapter| chapter["id"].as_str() == Some(chapter_id.as_str()))
            .and_then(|chapter| chapter["title"].as_str())
            .unwrap_or_default()
            .to_owned();
        let at_ms = projection::parse_ms(&updated_at).unwrap_or(0);
        candidates.push((
            at_ms,
            2,
            overview_id.clone(),
            json!({
                "kind": "chapter",
                "label": format!("学习概览「{overview_title}」的章节「{chapter_title}」"),
                "at": updated_at,
                "at_ms": at_ms,
                "overview_id": overview_id,
                "overview_title": overview_title,
                "chapter_id": chapter_id,
                "chapter_title": chapter_title,
            }),
        ));
    }

    // The most recent row wins; equal timestamps break by kind (attempt, card,
    // chapter) and then by the row's id, so two reads never disagree.
    candidates.sort_by(|one, two| {
        two.0
            .cmp(&one.0)
            .then(one.1.cmp(&two.1))
            .then(one.2.cmp(&two.2))
    });
    let position = candidates.into_iter().next().map(|(_, _, _, value)| value);

    let path = study_path(db, notebook_id, now_ms)?;
    let mut next = path["next_action"].clone();
    if next.is_null() {
        next = next_unread_chapter(db, notebook_id)?.unwrap_or(Value::Null);
    }
    let empty = position.is_none() && next.is_null();
    Ok(json!({
        "policy_version": PATH_POLICY_VERSION,
        "notebook_id": notebook_id,
        "now_ms": now_ms,
        "empty": empty,
        "position": position,
        "next": next,
        "next_action_version": super::next_action::NEXT_ACTION_VERSION,
        "next_action_excluded": path["next_action_excluded"].clone(),
    }))
}

pub(super) fn routes() -> Router<AppState> {
    Router::new()
        .route("/api/notebooks/{notebook_id}/learning-path", get(path_route))
        .route("/api/notebooks/{notebook_id}/learning-continue", get(continue_route))
}

async fn path_route(State(state): State<AppState>, Path(notebook_id): Path<String>) -> Result<Json<Value>> {
    Ok(Json(
        state
            .db_read(move |db| {
                store::notebook(db, &notebook_id)?;
                let now_ms = chrono::Utc::now().timestamp_millis();
                study_path(db, &notebook_id, now_ms)
            })
            .await?,
    ))
}

async fn continue_route(State(state): State<AppState>, Path(notebook_id): Path<String>) -> Result<Json<Value>> {
    Ok(Json(
        state
            .db_read(move |db| {
                store::notebook(db, &notebook_id)?;
                let now_ms = chrono::Utc::now().timestamp_millis();
                continue_learning(db, &notebook_id, now_ms)
            })
            .await?,
    ))
}
