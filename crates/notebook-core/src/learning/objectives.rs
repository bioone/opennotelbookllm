//! Versioned learning objectives and the evidence that links one answered quiz
//! question to them.
//!
//! Evidence is derived server-side at bind time: the attempt, its quiz revision,
//! the question, the submitted answer and the help state are read from the
//! database, never from the client. An attempt from before help tracking
//! existed is `unknown` and is never retroactively called independent;
//! unanswered questions stay unanswered and never become errors. Rebinding the
//! same question is idempotent, and editing an objective or regenerating its
//! quiz keeps old evidence readable while marking its current basis stale.
use super::observation::{self, AnswerState};
use super::{rubric, state_v2};
use crate::{ApiError, AppState, Result, id, now, optional_text, required};
use axum::{
    Json, Router,
    extract::{Path, State},
    routing::{get, post},
};
use rusqlite::{Connection, OptionalExtension, TransactionBehavior, params};
use serde_json::{Value, json};
use std::collections::HashMap;

const MAX_TITLE: usize = 200;
const MAX_DESCRIPTION: usize = 2_000;

pub(crate) fn install(tx: &Connection) -> Result<()> {
    tx.execute_batch(
        "CREATE TABLE IF NOT EXISTS learning_objectives(
            id TEXT PRIMARY KEY,
            notebook_id TEXT NOT NULL REFERENCES notebooks(id) ON DELETE CASCADE,
            title TEXT NOT NULL,
            description TEXT NOT NULL DEFAULT '',
            revision INTEGER NOT NULL DEFAULT 1,
            status TEXT NOT NULL DEFAULT 'active',
            created_at TEXT NOT NULL,
            updated_at TEXT NOT NULL
         );
         CREATE INDEX IF NOT EXISTS idx_learning_objectives_notebook ON learning_objectives(notebook_id, created_at);
         CREATE TABLE IF NOT EXISTS learning_objective_revisions(
            objective_id TEXT NOT NULL REFERENCES learning_objectives(id) ON DELETE CASCADE,
            revision INTEGER NOT NULL,
            title TEXT NOT NULL,
            description TEXT NOT NULL,
            created_at TEXT NOT NULL,
            PRIMARY KEY(objective_id, revision)
         );
         CREATE TABLE IF NOT EXISTS objective_evidence(
            id TEXT PRIMARY KEY,
            objective_id TEXT NOT NULL REFERENCES learning_objectives(id) ON DELETE CASCADE,
            objective_revision INTEGER NOT NULL,
            notebook_id TEXT NOT NULL REFERENCES notebooks(id) ON DELETE CASCADE,
            attempt_id TEXT NOT NULL,
            quiz_id TEXT NOT NULL,
            quiz_revision INTEGER NOT NULL,
            question_id TEXT NOT NULL,
            evidence_kind TEXT NOT NULL CHECK(evidence_kind IN ('independent','assisted','unknown','incorrect')),
            help_seen INTEGER NOT NULL DEFAULT 0,
            created_at TEXT NOT NULL,
            UNIQUE(objective_id, attempt_id, question_id)
         );
         CREATE INDEX IF NOT EXISTS idx_objective_evidence_objective ON objective_evidence(objective_id, created_at);
         CREATE TABLE IF NOT EXISTS quiz_attempt_help(
            attempt_id TEXT NOT NULL,
            question_id TEXT NOT NULL,
            kind TEXT NOT NULL,
            created_at TEXT NOT NULL,
            PRIMARY KEY(attempt_id, question_id, kind)
         );",
    )?;
    let tracked: bool = tx.query_row(
        "SELECT EXISTS(SELECT 1 FROM pragma_table_info('quiz_attempts') WHERE name='help_tracked')",
        [],
        |row| row.get(0),
    )?;
    if !tracked {
        tx.execute(
            "ALTER TABLE quiz_attempts ADD COLUMN help_tracked INTEGER NOT NULL DEFAULT 0",
            [],
        )?;
    }
    Ok(())
}

pub(crate) fn routes() -> Router<AppState> {
    Router::new()
        .route(
            "/api/notebooks/{notebook_id}/learning-objectives",
            get(list).post(create),
        )
        .route(
            "/api/notebooks/{notebook_id}/learning-objectives/{objective_id}",
            get(detail).patch(update).delete(remove),
        )
        .route(
            "/api/notebooks/{notebook_id}/learning-objectives/{objective_id}/evidence",
            post(bind),
        )
}

fn load_objective(db: &Connection, notebook_id: &str, objective_id: &str) -> Result<Value> {
    db.query_row(
        "SELECT id,notebook_id,title,description,revision,status,created_at,updated_at
         FROM learning_objectives WHERE id=?1 AND notebook_id=?2",
        params![objective_id, notebook_id],
        |row| {
            Ok(json!({
                "id": row.get::<_, String>(0)?,
                "notebook_id": row.get::<_, String>(1)?,
                "title": row.get::<_, String>(2)?,
                "description": row.get::<_, String>(3)?,
                "revision": row.get::<_, i64>(4)?,
                "status": row.get::<_, String>(5)?,
                "created_at": row.get::<_, String>(6)?,
                "updated_at": row.get::<_, String>(7)?,
            }))
        },
    )
    .optional()?
    .ok_or_else(|| ApiError::missing("学习目标"))
}

/// One evidence row. The SQL columns are fixed so both readers share it:
/// id, attempt_id, quiz_id, quiz_revision, question_id, kind, help_seen,
/// created_at (binding/audit), objective_revision, current quiz revision,
/// attempt submission time, and whether the cited basis is still current.
fn map_evidence(row: &rusqlite::Row<'_>, current_revision: i64) -> rusqlite::Result<Value> {
    let quiz_revision: i64 = row.get(3)?;
    let stored_revision: i64 = row.get(8)?;
    let quiz_current: Option<i64> = row.get(9)?;
    // An absent or blank submission time is unknown: it is exposed as null and
    // never replaced with the binding time.
    let submitted_at: Option<String> = row.get::<_, Option<String>>(10)?.filter(|value| !value.trim().is_empty());
    let submitted_ms = submitted_at.as_deref().and_then(super::projection::parse_ms);
    let basis_current: bool = row.get(11)?;
    Ok(json!({
        "id": row.get::<_, String>(0)?,
        "attempt_id": row.get::<_, String>(1)?,
        "quiz_id": row.get::<_, String>(2)?,
        "quiz_revision": quiz_revision,
        "question_id": row.get::<_, String>(4)?,
        "kind": row.get::<_, String>(5)?,
        "help_seen": row.get::<_, i64>(6)? == 1,
        "created_at": row.get::<_, String>(7)?,
        "submitted_at": submitted_at,
        "submitted_at_ms": submitted_ms,
        "time_trusted": submitted_ms.is_some(),
        "objective_revision": stored_revision,
        "stale": stored_revision != current_revision || quiz_current != Some(quiz_revision) || !basis_current,
    }))
}

/// True while every source cited by the scored question is still linked to the
/// evidence's notebook and still resolves to the same source version it was
/// quoted from. A question that can no longer be resolved in its stored
/// revision makes the row unprovable, which is not a current basis either. The
/// check reads the same `quiz_revisions.questions_json` the attempt was scored
/// from, so the client can never choose or fake the basis.
const BASIS_VALID_SQL: &str = "EXISTS(
            SELECT 1 FROM quiz_revisions r, json_each(r.questions_json) q
            WHERE r.quiz_id=e.quiz_id AND r.revision=e.quiz_revision
              AND json_extract(q.value,'$.id')=e.question_id)
        AND NOT EXISTS(
            SELECT 1 FROM quiz_revisions r, json_each(r.questions_json) q, json_each(json_extract(q.value,'$.citations')) c
            WHERE r.quiz_id=e.quiz_id AND r.revision=e.quiz_revision
              AND json_extract(q.value,'$.id')=e.question_id
              AND (
                json_extract(c.value,'$.source_id') IS NULL
                OR NOT EXISTS(
                    SELECT 1 FROM notebook_sources ns
                    WHERE ns.notebook_id=e.notebook_id
                      AND ns.source_id=json_extract(c.value,'$.source_id'))
                OR (json_extract(c.value,'$.version_id') IS NOT NULL
                    AND json_extract(c.value,'$.version_id') IS NOT (
                        SELECT s.version_id FROM sources s
                        WHERE s.id=json_extract(c.value,'$.source_id')))
              ))";

/// The revision half of validity: the objective revision the row was bound to
/// and the quiz revision it scored are still the current ones.
const CURRENT_REVISION_SQL: &str = "e.objective_revision=(SELECT o.revision FROM learning_objectives o WHERE o.id=e.objective_id) AND e.quiz_revision=(SELECT q.current_revision FROM quizzes q WHERE q.id=e.quiz_id)";

/// The one validity rule shared by the list counts, the detail projection and
/// the review queue: a row is current only while its revisions still match and
/// the sources its question cites are still linked and unchanged. Stale rows
/// stay readable as history but never drive the current assessment or counts.
fn current_evidence_sql() -> String {
    format!("{CURRENT_REVISION_SQL} AND ({BASIS_VALID_SQL})")
}

/// The fixed evidence projection plus the submission time and basis flag every
/// reader needs. Both the history list and the current rows share it.
fn evidence_select() -> String {
    format!(
        "SELECT e.id,e.attempt_id,e.quiz_id,e.quiz_revision,e.question_id,e.evidence_kind,e.help_seen,e.created_at,
            e.objective_revision,(SELECT q.current_revision FROM quizzes q WHERE q.id=e.quiz_id),
            a.updated_at,
            CASE WHEN {BASIS_VALID_SQL} THEN 1 ELSE 0 END
         FROM objective_evidence e LEFT JOIN quiz_attempts a ON a.id=e.attempt_id"
    )
}

/// One valid evidence row with its identity, for projections that must name
/// the exact row a decision rests on. `created_at` is the binding/audit time;
/// `submitted_at` is the attempt's submission time and is `None` when it
/// cannot be recovered; `at_ms` is that submission time in milliseconds (0
/// when unknown), and it is the only clock the ordering and the policy use.
#[derive(Clone, Debug, PartialEq, Eq)]
pub(crate) struct EvidenceDetail {
    pub(crate) id: String,
    pub(crate) attempt_id: String,
    pub(crate) quiz_id: String,
    pub(crate) quiz_revision: i64,
    pub(crate) question_id: String,
    pub(crate) kind: String,
    pub(crate) created_at: String,
    pub(crate) submitted_at: Option<String>,
    pub(crate) at_ms: i64,
    /// Stable key of the question family (normalized prompt). Empty when the
    /// blueprint cannot be read.
    pub(crate) family: String,
    pub(crate) family_label: String,
    /// Stable key of the cited source set. Empty when no source can be read.
    pub(crate) context: String,
    pub(crate) context_sources: Vec<String>,
}

fn detail_from_row(row: &rusqlite::Row<'_>) -> rusqlite::Result<EvidenceDetail> {
    let submitted_at: Option<String> = row.get::<_, Option<String>>(6)?.filter(|value| !value.trim().is_empty());
    let at_ms = submitted_at.as_deref().and_then(super::projection::parse_ms).unwrap_or(0);
    Ok(EvidenceDetail {
        id: row.get(0)?,
        attempt_id: row.get(1)?,
        quiz_id: row.get(2)?,
        question_id: row.get(3)?,
        kind: row.get(4)?,
        created_at: row.get(5)?,
        submitted_at,
        at_ms,
        quiz_revision: row.get(7)?,
        family: String::new(),
        family_label: String::new(),
        context: String::new(),
        context_sources: Vec::new(),
    })
}

/// The committed question blueprints of one quiz revision, keyed by question
/// id. Read from `quiz_revisions.questions_json`; no new storage is needed for
/// the family/context derivation.
fn question_blueprints(db: &Connection, quiz_id: &str, revision: i64) -> Result<HashMap<String, Value>> {
    let encoded: Option<String> = db
        .query_row(
            "SELECT questions_json FROM quiz_revisions WHERE quiz_id=?1 AND revision=?2",
            params![quiz_id, revision],
            |row| row.get(0),
        )
        .optional()?;
    let mut blueprints = HashMap::new();
    if let Some(encoded) = encoded {
        if let Ok(items) = serde_json::from_str::<Vec<Value>>(&encoded) {
            for item in items {
                if let Some(question_id) = item["id"].as_str() {
                    blueprints.insert(question_id.to_owned(), item);
                }
            }
        }
    }
    Ok(blueprints)
}

/// Fill the family/context fields of already-loaded rows from their committed
/// blueprints, reading each quiz revision at most once.
fn fill_rubrics(db: &Connection, details: &mut [EvidenceDetail]) -> Result<()> {
    let mut cache: HashMap<(String, i64), HashMap<String, Value>> = HashMap::new();
    for detail in details.iter_mut() {
        let key = (detail.quiz_id.clone(), detail.quiz_revision);
        if !cache.contains_key(&key) {
            cache.insert(key.clone(), question_blueprints(db, &key.0, key.1)?);
        }
        let Some(question) = cache.get(&key).and_then(|map| map.get(&detail.question_id)) else {
            continue;
        };
        let rubric = rubric::rubric_of(question);
        detail.family = rubric.family;
        detail.family_label = rubric.family_label;
        detail.context = rubric.context;
        detail.context_sources = rubric.context_sources;
    }
    Ok(())
}

/// Current evidence rows of one objective in the shared total order (submission
/// time, severity, question, attempt). `ORDER BY e.id` is only a stable seed;
/// the Rust order is the one both the policy and the projections use.
pub(crate) fn effective_evidence_details(db: &Connection, objective_id: &str) -> Result<Vec<EvidenceDetail>> {
    let mut stmt = db.prepare(&format!(
        "SELECT e.id,e.attempt_id,e.quiz_id,e.question_id,e.evidence_kind,e.created_at,a.updated_at,e.quiz_revision
         FROM objective_evidence e LEFT JOIN quiz_attempts a ON a.id=e.attempt_id
         WHERE e.objective_id=?1 AND {} ORDER BY e.id",
        current_evidence_sql()
    ))?;
    let mut rows = stmt
        .query_map([objective_id], detail_from_row)?
        .collect::<std::result::Result<Vec<_>, _>>()?;
    super::projection::order_details(&mut rows);
    fill_rubrics(db, &mut rows)?;
    Ok(rows)
}

/// The newest current-revision row whose cited original is gone or changed.
/// These rows stay readable history; when no current row is left, the review
/// turns into a "check the original first" suggestion pointing at this row.
pub(crate) fn latest_invalidated_basis(db: &Connection, objective_id: &str) -> Result<Option<EvidenceDetail>> {
    let mut stmt = db.prepare(&format!(
        "SELECT e.id,e.attempt_id,e.quiz_id,e.question_id,e.evidence_kind,e.created_at,a.updated_at,e.quiz_revision
         FROM objective_evidence e LEFT JOIN quiz_attempts a ON a.id=e.attempt_id
         WHERE e.objective_id=?1 AND {CURRENT_REVISION_SQL} AND NOT ({BASIS_VALID_SQL}) ORDER BY e.id"
    ))?;
    let mut rows = stmt
        .query_map([objective_id], detail_from_row)?
        .collect::<std::result::Result<Vec<_>, _>>()?;
    super::projection::order_details(&mut rows);
    fill_rubrics(db, &mut rows)?;
    Ok(rows.pop())
}

/// The shared evidence assessment: the policy decision over the current rows,
/// the exact current row it rests on, and, when nothing current is left, the
/// newest row whose cited original is gone or changed. Both the queue and the
/// progress projection read this, so the views cannot disagree.
pub(crate) struct EvidenceAssessment {
    pub(crate) decision: super::policy::Decision,
    pub(crate) latest: Option<EvidenceDetail>,
    pub(crate) invalidated: Option<EvidenceDetail>,
    pub(crate) current_count: usize,
    /// The current rows the decision was computed from, in the shared order.
    pub(crate) details: Vec<EvidenceDetail>,
    /// The v2 explanation of the same decision (families, contexts, dimensions,
    /// conflicts). Deterministic for the same rows.
    pub(crate) vector: Value,
}

pub(crate) fn assess(db: &Connection, objective_id: &str, now_ms: i64) -> Result<EvidenceAssessment> {
    let details = effective_evidence_details(db, objective_id)?;
    let events = details
        .iter()
        .map(|detail| super::policy::ReviewEvent {
            kind: super::projection::kind_of(&detail.kind),
            at: detail.at_ms,
            question_key: detail.question_id.clone(),
            attempt_id: detail.attempt_id.clone(),
            family: detail.family.clone(),
            family_label: detail.family_label.clone(),
            context: detail.context.clone(),
            context_sources: detail.context_sources.clone(),
            evidence_id: detail.id.clone(),
        })
        .collect::<Vec<_>>();
    let anchor = current_revision_created_at(db, objective_id)?
        .and_then(|stamp| super::projection::parse_ms(&stamp))
        .unwrap_or(0);
    let current_count = events.len();
    let mut decision = super::policy::evaluate(&events, now_ms, anchor);
    let mut invalidated = None;
    let mut basis_invalidated = false;
    if current_count == 0 {
        if let Some(row) = latest_invalidated_basis(db, objective_id)? {
            // Nothing current is left: do not pretend the goal is simply
            // unassessed. Point the reader at the original text the rows were
            // built on while keeping the row itself as history.
            let base = if row.at_ms > 0 { row.at_ms } else { anchor };
            decision = super::policy::Decision {
                state: "not_assessed",
                next_action: "review_source",
                due_at: base + super::policy::DAY_MS,
                reason: "当前依据的原文已移除或更新，先核对原文".to_owned(),
            };
            invalidated = Some(row);
            basis_invalidated = true;
        }
    }
    let vector = state_v2::build_vector(&events, &decision, basis_invalidated);
    let latest = details.last().cloned();
    Ok(EvidenceAssessment {
        decision,
        latest,
        invalidated,
        current_count,
        details,
        vector,
    })
}

/// Revision number and creation time of the objective's current revision.
/// Review actions are scoped to the revision they were recorded on, and the
/// creation time is the stable anchor for a decision that has no datable
/// evidence, so repeated reads cannot drift with the wall clock.
pub(crate) fn current_revision(db: &Connection, objective_id: &str) -> Result<Option<(i64, String)>> {
    Ok(db
        .query_row(
            "SELECT o.revision, r.created_at FROM learning_objectives o
             JOIN learning_objective_revisions r ON r.objective_id=o.id AND r.revision=o.revision
             WHERE o.id=?1",
            [objective_id],
            |row| Ok((row.get::<_, i64>(0)?, row.get::<_, String>(1)?)),
        )
        .optional()?)
}

/// Creation time of the objective's current revision. The queue uses it as the
/// stable anchor for a decision that has no datable evidence, so repeated reads
/// cannot drift with the wall clock.
pub(crate) fn current_revision_created_at(db: &Connection, objective_id: &str) -> Result<Option<String>> {
    Ok(current_revision(db, objective_id)?.map(|(_, created_at)| created_at))
}

/// Add the derived rubric identity of one committed question to an evidence
/// row. Only the bounded family label, the cited source ids, and a point count
/// are exposed; the checkable point text and every answer key stay server-side.
fn attach_rubric_fields(db: &Connection, rows: &mut [Value]) -> Result<()> {
    let mut cache: HashMap<(String, i64), HashMap<String, Value>> = HashMap::new();
    for row in rows.iter_mut() {
        let Some(quiz_id) = row["quiz_id"].as_str().map(str::to_owned) else {
            continue;
        };
        let Some(revision) = row["quiz_revision"].as_i64() else {
            continue;
        };
        let Some(question_id) = row["question_id"].as_str().map(str::to_owned) else {
            continue;
        };
        let key = (quiz_id, revision);
        if !cache.contains_key(&key) {
            cache.insert(key.clone(), question_blueprints(db, &key.0, key.1)?);
        }
        let rubric = cache
            .get(&key)
            .and_then(|map| map.get(&question_id))
            .map(rubric::rubric_of)
            .unwrap_or_default();
        row["family"] = json!(rubric.family);
        row["family_label"] = json!(rubric.family_label);
        row["context"] = json!(rubric.context);
        row["context_sources"] = json!(rubric.context_sources);
        row["has_checkable_points"] = json!(!rubric.points.is_empty());
        row["point_count"] = json!(rubric.points.len());
    }
    Ok(())
}

/// The committed answer items of one attempt, keyed by question id. Used only
/// to read a stored self-reported confidence beside the committed grade.
fn attempt_answer_items(db: &Connection, attempt_id: &str) -> Result<HashMap<String, Value>> {
    let encoded: Option<String> = db
        .query_row("SELECT answers_json FROM quiz_attempts WHERE id=?1", [attempt_id], |row| row.get(0))
        .optional()?;
    let mut items = HashMap::new();
    if let Some(encoded) = encoded {
        if let Ok(stored) = serde_json::from_str::<Vec<Value>>(&encoded) {
            for item in stored {
                if let Some(question_id) = item["question_id"].as_str() {
                    items.insert(question_id.to_owned(), item);
                }
            }
        }
    }
    Ok(items)
}

/// Add the derived rubric identity and the self-report note of one bind
/// observation to its response row.
fn annotate_observation(row: &mut Value, blueprints: &HashMap<String, Value>, question_id: &str, verdict: state_v2::Verdict) {
    let rubric = blueprints.get(question_id).map(rubric::rubric_of).unwrap_or_default();
    row["family"] = json!(rubric.family);
    row["family_label"] = json!(rubric.family_label);
    row["context"] = json!(rubric.context);
    row["context_sources"] = json!(rubric.context_sources);
    row["has_checkable_points"] = json!(!rubric.points.is_empty());
    row["point_count"] = json!(rubric.points.len());
    row["confidence"] = json!(verdict.confidence.as_str());
    row["confidence_note"] = json!(verdict.confidence_note());
}

fn evidence_rows(db: &Connection, notebook_id: &str, objective_id: &str, current_revision: i64) -> Result<Vec<Value>> {
    let mut stmt = db.prepare(&format!(
        "{} WHERE e.objective_id=?1 AND e.notebook_id=?2
         ORDER BY CASE WHEN a.updated_at IS NULL OR trim(a.updated_at)='' THEN 0 ELSE 1 END, a.updated_at, e.created_at, e.id",
        evidence_select()
    ))?;
    let mut rows = stmt
        .query_map(params![objective_id, notebook_id], |row| map_evidence(row, current_revision))?
        .collect::<std::result::Result<Vec<_>, _>>()?;
    attach_rubric_fields(db, &mut rows)?;
    Ok(rows)
}

fn evidence_one(
    db: &Connection,
    objective_id: &str,
    attempt_id: &str,
    question_id: &str,
    current_revision: i64,
) -> Result<Value> {
    db.query_row(
        &format!("{} WHERE e.objective_id=?1 AND e.attempt_id=?2 AND e.question_id=?3", evidence_select()),
        params![objective_id, attempt_id, question_id],
        |row| map_evidence(row, current_revision),
    )
    .optional()?
    .ok_or_else(|| ApiError::missing("学习证据"))
}

async fn list(State(state): State<AppState>, Path(notebook_id): Path<String>) -> Result<Json<Value>> {
    Ok(Json(state.db_read(move |db| {
        crate::store::notebook(db, &notebook_id)?;
        let current = current_evidence_sql();
        let mut stmt = db.prepare(&format!(
            "SELECT o.id,o.notebook_id,o.title,o.description,o.revision,o.status,o.created_at,o.updated_at,
                (SELECT COUNT(*) FROM objective_evidence e WHERE e.objective_id=o.id AND e.evidence_kind='independent' AND {current}),
                (SELECT COUNT(*) FROM objective_evidence e WHERE e.objective_id=o.id AND e.evidence_kind='assisted' AND {current}),
                (SELECT COUNT(*) FROM objective_evidence e WHERE e.objective_id=o.id AND e.evidence_kind='unknown' AND {current})
             FROM learning_objectives o WHERE o.notebook_id=?1 ORDER BY o.created_at DESC,o.id",
        ))?;
        Ok(json!(stmt
            .query_map([notebook_id], |row| {
                Ok(json!({
                    "id": row.get::<_, String>(0)?,
                    "notebook_id": row.get::<_, String>(1)?,
                    "title": row.get::<_, String>(2)?,
                    "description": row.get::<_, String>(3)?,
                    "revision": row.get::<_, i64>(4)?,
                    "status": row.get::<_, String>(5)?,
                    "created_at": row.get::<_, String>(6)?,
                    "updated_at": row.get::<_, String>(7)?,
                    "independent_count": row.get::<_, i64>(8)?,
                    "assisted_count": row.get::<_, i64>(9)?,
                    "unknown_count": row.get::<_, i64>(10)?,
                }))
            })?
            .collect::<std::result::Result<Vec<_>, _>>()?))
    }).await?))
}

async fn create(State(state): State<AppState>, Path(notebook_id): Path<String>, Json(body): Json<Value>) -> Result<Json<Value>> {
    let title = required(&body, "title", MAX_TITLE)?;
    let description = optional_text(&body, "description", MAX_DESCRIPTION)?.unwrap_or_default();
    let objective = state.db(move |db| {
        let tx = db.transaction_with_behavior(TransactionBehavior::Immediate)?;
        crate::store::notebook(&tx, &notebook_id)?;
        let objective_id = id();
        let ts = now();
        tx.execute(
            "INSERT INTO learning_objectives(id,notebook_id,title,description,revision,status,created_at,updated_at)
             VALUES(?1,?2,?3,?4,1,'active',?5,?5)",
            params![objective_id, notebook_id, title, description, ts],
        )?;
        tx.execute(
            "INSERT INTO learning_objective_revisions(objective_id,revision,title,description,created_at)
             VALUES(?1,1,?2,?3,?4)",
            params![objective_id, title, description, ts],
        )?;
        let objective = load_objective(&tx, &notebook_id, &objective_id)?;
        tx.commit()?;
        Ok(objective)
    }).await?;
    Ok(Json(objective))
}

async fn detail(State(state): State<AppState>, Path((notebook_id, objective_id)): Path<(String, String)>) -> Result<Json<Value>> {
    Ok(Json(state.db_read(move |db| {
        let objective = load_objective(db, &notebook_id, &objective_id)?;
        let revision = objective["revision"].as_i64().unwrap_or(1);
        let mut stmt = db.prepare(
            "SELECT revision,title,description,created_at FROM learning_objective_revisions WHERE objective_id=?1 ORDER BY revision",
        )?;
        let revisions = stmt
            .query_map([&objective_id], |row| {
                Ok(json!({
                    "revision": row.get::<_, i64>(0)?,
                    "title": row.get::<_, String>(1)?,
                    "description": row.get::<_, String>(2)?,
                    "created_at": row.get::<_, String>(3)?,
                }))
            })?
            .collect::<std::result::Result<Vec<_>, _>>()?;
        let evidence = evidence_rows(db, &notebook_id, &objective_id, revision)?;
        let now_ms = chrono::Utc::now().timestamp_millis();
        let assessment = assess(db, &objective_id, now_ms)?;
        let mut result = objective;
        result["revisions"] = json!(revisions);
        result["evidence"] = json!(evidence);
        result["state_model_version"] = json!(state_v2::STATE_MODEL_VERSION);
        result["state_v2"] = assessment.vector;
        Ok(result)
    }).await?))
}

async fn update(
    State(state): State<AppState>,
    Path((notebook_id, objective_id)): Path<(String, String)>,
    Json(body): Json<Value>,
) -> Result<Json<Value>> {
    let base = body["base_revision"].as_i64().ok_or_else(|| ApiError::validation("缺少 base_revision"))?;
    let title = optional_text(&body, "title", MAX_TITLE)?;
    let description = optional_text(&body, "description", MAX_DESCRIPTION)?;
    let objective = state.db(move |db| {
        let tx = db.transaction_with_behavior(TransactionBehavior::Immediate)?;
        let current = load_objective(&tx, &notebook_id, &objective_id)?;
        let revision = current["revision"].as_i64().unwrap_or(1);
        if base != revision {
            return Err(crate::jobs::conflict("学习目标已被更新，请刷新后重试"));
        }
        let title = title.unwrap_or_else(|| current["title"].as_str().unwrap_or_default().to_owned());
        let description = description.unwrap_or_else(|| current["description"].as_str().unwrap_or_default().to_owned());
        let next = revision + 1;
        let ts = now();
        tx.execute(
            "UPDATE learning_objectives SET title=?1,description=?2,revision=?3,updated_at=?4 WHERE id=?5 AND notebook_id=?6",
            params![title, description, next, ts, objective_id, notebook_id],
        )?;
        tx.execute(
            "INSERT INTO learning_objective_revisions(objective_id,revision,title,description,created_at)
             VALUES(?1,?2,?3,?4,?5)",
            params![objective_id, next, title, description, ts],
        )?;
        let objective = load_objective(&tx, &notebook_id, &objective_id)?;
        tx.commit()?;
        Ok(objective)
    }).await?;
    Ok(Json(objective))
}

/// Delete one objective and, in the same transaction, every prerequisite edge
/// that touches it. Relations are keyed by the stable objective id, so a later
/// objective with the same title can never inherit the deleted one's edges.
async fn remove(
    State(state): State<AppState>,
    Path((notebook_id, objective_id)): Path<(String, String)>,
) -> Result<Json<Value>> {
    let payload = state
        .db(move |db| {
            let tx = db.transaction_with_behavior(TransactionBehavior::Immediate)?;
            crate::store::notebook(&tx, &notebook_id)?;
            let deleted = tx.execute(
                "DELETE FROM learning_objectives WHERE id=?1 AND notebook_id=?2",
                params![objective_id, notebook_id],
            )?;
            if deleted == 0 {
                return Err(ApiError::missing("学习目标"));
            }
            let removed_edges = super::relations::prune_edges(&tx, &notebook_id)?;
            tx.commit()?;
            Ok(json!({
                "objective_id": objective_id,
                "deleted": true,
                "removed_edges": removed_edges,
            }))
        })
        .await?;
    Ok(Json(payload))
}

/// Bind the observations of one submitted attempt to this objective. Every
/// kind is derived here from the committed answers, grading result and help
/// events, never from the client. Without an explicit `question_ids` list the
/// reported set is every question of the attempt, but only the ones that were
/// actually answered create evidence: a blank can never be imported as an
/// error. The two blank questions of the R4-T05 scenario are reported as
/// `omitted` with no evidence row, a hinted wrong answer keeps its help, and a
/// legacy attempt without help records stays `unknown`. Rebinding reuses the
/// same row; an older row whose kind the committed records contradict (a blank
/// once stored as an error) is downgraded in place instead of being deleted or
/// counted twice.
async fn bind(
    State(state): State<AppState>,
    Path((notebook_id, objective_id)): Path<(String, String)>,
    Json(body): Json<Value>,
) -> Result<Json<Value>> {
    let attempt_id = required(&body, "attempt_id", 100)?;
    let requested = body["question_ids"]
        .as_array()
        .map(|items| items.iter().filter_map(Value::as_str).map(str::to_owned).collect::<Vec<_>>());
    let result = state.db(move |db| {
        let tx = db.transaction_with_behavior(TransactionBehavior::Immediate)?;
        let objective = load_objective(&tx, &notebook_id, &objective_id)?;
        let objective_revision = objective["revision"].as_i64().unwrap_or(1);
        let attempt: Option<(String, i64, String, String)> = tx
            .query_row(
                "SELECT a.status,a.revision,a.updated_at,q.id
                 FROM quiz_attempts a JOIN quizzes q ON q.id=a.quiz_id
                 WHERE a.id=?1 AND q.notebook_id=?2",
                params![attempt_id, notebook_id],
                |row| {
                    Ok((
                        row.get::<_, String>(0)?,
                        row.get::<_, i64>(1)?,
                        row.get::<_, String>(2)?,
                        row.get::<_, String>(3)?,
                    ))
                },
            )
            .optional()?;
        let (status, quiz_revision, submitted_at, quiz_id) = attempt.ok_or_else(|| ApiError::missing("作答"))?;
        if status != "submitted" {
            return Err(ApiError::validation("只有已提交的作答可以绑定证据"));
        }
        let observed = observation::attempt_observations(&tx, &attempt_id)?;
        if observed.is_empty() {
            return Err(ApiError::validation("这份作答没有可绑定的题目"));
        }
        let selected = match &requested {
            Some(list) => list.clone(),
            None => observed
                .iter()
                .map(|item| item.question_id.clone())
                .collect(),
        };
        for question_id in &selected {
            if !observed.iter().any(|item| &item.question_id == question_id) {
                return Err(ApiError::validation("作答中不存在指定的题目"));
            }
        }
        if selected.is_empty() || !selected.iter().any(|question_id| {
            observed
                .iter()
                .find(|item| &item.question_id == question_id)
                .is_some_and(|item| item.evidence_kind().is_some())
        }) {
            return Err(ApiError::validation("所选题目还没有已作答的答案，未作答不计入证据"));
        }
        let submitted_ms = super::projection::parse_ms(&submitted_at);
        let blueprints = question_blueprints(&tx, &quiz_id, quiz_revision)?;
        let answer_items = attempt_answer_items(&tx, &attempt_id)?;
        let mut evidence = Vec::with_capacity(selected.len());
        let mut created = 0i64;
        let mut skipped = 0i64;
        let mut reconciled = 0i64;
        for question_id in &selected {
            let item = observed
                .iter()
                .find(|existing| &existing.question_id == question_id)
                .expect("validated above");
            // A stored self-report rides beside the committed grade; it never
            // changes the kind. The HTTP answer schema rejects unknown fields,
            // so today this is `unknown` unless an imported record carries one.
            let confidence = answer_items
                .get(question_id)
                .map(state_v2::confidence_of)
                .unwrap_or(state_v2::Confidence::Unknown);
            let verdict = state_v2::verdict(item, confidence);
            match verdict.kind {
                Some(kind) => {
                    let inserted = tx.execute(
                        "INSERT OR IGNORE INTO objective_evidence(id,objective_id,objective_revision,notebook_id,attempt_id,quiz_id,quiz_revision,question_id,evidence_kind,help_seen,created_at)
                         VALUES(?1,?2,?3,?4,?5,?6,?7,?8,?9,?10,?11)",
                        params![
                            id(),
                            objective_id,
                            objective_revision,
                            notebook_id,
                            attempt_id,
                            quiz_id,
                            quiz_revision,
                            question_id,
                            kind,
                            i64::from(item.help_seen()),
                            now()
                        ],
                    )?;
                    created += inserted as i64;
                    // Recompute the help flag from the committed help events,
                    // but only inside a row whose derived kind already agrees:
                    // an older automatic inference must never silently gain a
                    // different outcome from a rebind.
                    let synced = tx.execute(
                        "UPDATE objective_evidence SET help_seen=?4
                         WHERE objective_id=?1 AND attempt_id=?2 AND question_id=?3
                           AND evidence_kind=?5 AND help_seen<>?4",
                        params![objective_id, attempt_id, question_id, i64::from(item.help_seen()), kind],
                    )?;
                    reconciled += synced as i64;
                    let mut row = evidence_one(&tx, &objective_id, &attempt_id, question_id, objective_revision)?;
                    row["evidence_id"] = row["id"].clone();
                    row["answer_state"] = json!(item.answer_state.as_str());
                    row["help_state"] = json!(item.help_state.as_str());
                    row["grade"] = json!(item.grade.as_str());
                    row["selected"] = json!(true);
                    row["reason"] = json!(item.reason());
                    annotate_observation(&mut row, &blueprints, question_id, verdict);
                    evidence.push(row);
                }
                None => {
                    // A question with no readable answer must not keep negative
                    // evidence. A row an older bind recorded as `incorrect` is
                    // downgraded in place to `unknown`: it stays traceable,
                    // stops being an error and can never become a pass.
                    let downgraded = if item.answer_state == AnswerState::Omitted {
                        tx.execute(
                            "UPDATE objective_evidence SET evidence_kind='unknown',help_seen=0
                             WHERE objective_id=?1 AND attempt_id=?2 AND question_id=?3 AND evidence_kind='incorrect'",
                            params![objective_id, attempt_id, question_id],
                        )?
                    } else {
                        0
                    };
                    reconciled += downgraded as i64;
                    skipped += 1;
                    let mut row = json!({
                        "id": Value::Null,
                        "evidence_id": Value::Null,
                        "attempt_id": attempt_id.clone(),
                        "quiz_id": quiz_id.clone(),
                        "quiz_revision": quiz_revision,
                        "question_id": question_id.clone(),
                        "kind": "omitted",
                        "help_seen": item.help_seen(),
                        "created_at": Value::Null,
                        "submitted_at": submitted_at.clone(),
                        "submitted_at_ms": submitted_ms,
                        "objective_revision": objective_revision,
                        "stale": false,
                        "answer_state": item.answer_state.as_str(),
                        "help_state": item.help_state.as_str(),
                        "grade": item.grade.as_str(),
                        "selected": true,
                        "reason": item.reason(),
                    });
                    annotate_observation(&mut row, &blueprints, question_id, verdict);
                    row["time_trusted"] = json!(submitted_ms.is_some());
                    evidence.push(row);
                }
            }
        }
        tx.commit()?;
        Ok(json!({
            "objective_id": objective_id,
            "objective_revision": objective_revision,
            "attempt_id": attempt_id,
            "quiz_revision": quiz_revision,
            "selected_count": selected.len(),
            "created": created,
            "skipped": skipped,
            "reconciled": reconciled,
            "evidence": evidence,
        }))
    }).await?;
    Ok(Json(result))
}

// ---------------------------------------------------------------------------
// Notebook-deletion ownership (R3-T22). The help table predates any notebook
// column, so a help row is owned by the notebook of the quiz its attempt
// belongs to. Only rows that resolve through that join are removed; rows that
// cannot be resolved are counted for the read-only inventory and stay in place.
// ---------------------------------------------------------------------------

/// Remove every help row owned by one notebook inside the caller's transaction.
pub(crate) fn purge_help_for_notebook(tx: &Connection, notebook_id: &str) -> Result<usize> {
    Ok(tx.execute(
        "DELETE FROM quiz_attempt_help WHERE attempt_id IN (
             SELECT a.id FROM quiz_attempts a JOIN quizzes q ON q.id=a.quiz_id WHERE q.notebook_id=?1)",
        [notebook_id],
    )?)
}

/// Count the help rows owned by one notebook for the delete preview.
pub(crate) fn count_help_for_notebook(db: &Connection, notebook_id: &str) -> Result<usize> {
    let count: i64 = db.query_row(
        "SELECT COUNT(*) FROM quiz_attempt_help WHERE attempt_id IN (
             SELECT a.id FROM quiz_attempts a JOIN quizzes q ON q.id=a.quiz_id WHERE q.notebook_id=?1)",
        [notebook_id],
        |row| row.get(0),
    )?;
    Ok(count as usize)
}

/// Read-only inventory of help rows whose attempt no longer exists. A previous
/// deletion or a hand-edited database can leave these behind; they are never
/// attributed to a live notebook and never deleted by a notebook deletion.
pub(crate) fn count_orphan_help(db: &Connection) -> Result<usize> {
    let count: i64 = db.query_row(
        "SELECT COUNT(*) FROM quiz_attempt_help WHERE attempt_id NOT IN (SELECT id FROM quiz_attempts)",
        [],
        |row| row.get(0),
    )?;
    Ok(count as usize)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::learning::review_queue;

    fn database() -> Connection {
        let db = Connection::open_in_memory().unwrap();
        crate::store::initialize(&db).unwrap();
        db
    }

    struct Seed {
        notebook_id: String,
        source_id: String,
        quiz_id: String,
        question_id: String,
        objective_id: String,
    }

    /// One notebook, one text source, one quiz revision with one single-choice
    /// question citing that source, and one objective ready for evidence.
    fn seed(db: &mut Connection) -> Seed {
        let notebook_id = crate::store::create_notebook(db, "证据本", "").unwrap()["id"]
            .as_str()
            .unwrap()
            .to_owned();
        let source_id = crate::store::insert_source(
            db,
            &notebook_id,
            "资料来源",
            "text",
            vec![crate::store::Page {
                page: None,
                text: "原始记录的风速为 80 米每秒。".into(),
            }],
            None,
        )
        .unwrap()["id"]
            .as_str()
            .unwrap()
            .to_owned();
        let version_id: String = db
            .query_row("SELECT version_id FROM sources WHERE id=?1", [&source_id], |row| row.get(0))
            .unwrap();
        let quiz_id = id();
        db.execute(
            "INSERT INTO quizzes(id,notebook_id,title,current_revision,updated_at) VALUES(?1,?2,'风速小测',1,?3)",
            params![quiz_id, notebook_id, now()],
        )
        .unwrap();
        let question_id = id();
        let citation = json!({
            "label": 1,
            "source_id": source_id,
            "version_id": version_id,
            "chunk_id": id(),
            "source_title": "资料来源",
            "content": "原始记录的风速为 80 米每秒。",
        });
        let questions = json!([{
            "id": question_id,
            "kind": "single_choice",
            "prompt": "风速是多少？",
            "hint": "查看记录。",
            "options": [{"id": id(), "text": "80"}, {"id": id(), "text": "120"}],
            "explanation": "记录为 80。",
            "citations": [citation],
        }]);
        db.execute(
            "INSERT INTO quiz_revisions(quiz_id,revision,questions_json,question_count,created_at) VALUES(?1,1,?2,1,?3)",
            params![quiz_id, questions.to_string(), now()],
        )
        .unwrap();
        let objective_id = id();
        let ts = now();
        db.execute(
            "INSERT INTO learning_objectives(id,notebook_id,title,description,revision,status,created_at,updated_at)
             VALUES(?1,?2,'目标','',1,'active',?3,?3)",
            params![objective_id, notebook_id, ts],
        )
        .unwrap();
        db.execute(
            "INSERT INTO learning_objective_revisions(objective_id,revision,title,description,created_at)
             VALUES(?1,1,'目标','',?2)",
            params![objective_id, ts],
        )
        .unwrap();
        Seed {
            notebook_id,
            source_id,
            quiz_id,
            question_id,
            objective_id,
        }
    }

    fn attempt(db: &Connection, quiz_id: &str, submitted_at: &str) -> String {
        let attempt_id = id();
        db.execute(
            "INSERT INTO quiz_attempts(id,quiz_id,revision,version,status,answers_json,result_json,answered,correct,updated_at)
             VALUES(?1,?2,1,2,'submitted','[]',?3,1,1,?4)",
            params![attempt_id, quiz_id, json!({"correct":1,"total":1,"feedback":[]}).to_string(), submitted_at],
        )
        .unwrap();
        attempt_id
    }

    fn bind(db: &Connection, seed: &Seed, attempt_id: &str, kind: &str, bound_at: &str) {
        db.execute(
            "INSERT INTO objective_evidence(id,objective_id,objective_revision,notebook_id,attempt_id,quiz_id,quiz_revision,question_id,evidence_kind,help_seen,created_at)
             VALUES(?1,?2,1,?3,?4,?5,1,?6,?7,0,?8)",
            params![
                id(),
                seed.objective_id,
                seed.notebook_id,
                attempt_id,
                seed.quiz_id,
                seed.question_id,
                kind,
                bound_at
            ],
        )
        .unwrap();
    }

    #[test]
    fn evidence_keeps_current_credit_only_while_its_cited_source_is_linked_and_current() {
        let mut db = database();
        let seed = seed(&mut db);
        let attempt_id = attempt(&db, &seed.quiz_id, "2026-12-01T00:00:00.000Z");
        bind(&db, &seed, &attempt_id, "independent", "2026-12-02T00:00:00.000Z");

        let current = evidence_one(&db, &seed.objective_id, &attempt_id, &seed.question_id, 1).unwrap();
        assert_eq!(current["stale"], json!(false));
        assert_eq!(current["submitted_at"], json!("2026-12-01T00:00:00.000Z"), "the submission time comes from the attempt");
        assert_eq!(current["created_at"], json!("2026-12-02T00:00:00.000Z"), "the binding time stays for audit");
        assert_eq!(effective_evidence_details(&db, &seed.objective_id).unwrap().len(), 1);

        // Unlinking the cited source stops the current credit, never the history.
        db.execute(
            "DELETE FROM notebook_sources WHERE notebook_id=?1 AND source_id=?2",
            params![seed.notebook_id, seed.source_id],
        )
        .unwrap();
        assert_eq!(evidence_one(&db, &seed.objective_id, &attempt_id, &seed.question_id, 1).unwrap()["stale"], json!(true));
        assert!(effective_evidence_details(&db, &seed.objective_id).unwrap().is_empty());
        let stored: i64 = db
            .query_row("SELECT COUNT(*) FROM objective_evidence WHERE objective_id=?1", [&seed.objective_id], |row| row.get(0))
            .unwrap();
        assert_eq!(stored, 1, "the historical row stays readable");

        // Relinking the same source restores the same row.
        db.execute(
            "INSERT INTO notebook_sources(notebook_id,source_id) VALUES(?1,?2)",
            params![seed.notebook_id, seed.source_id],
        )
        .unwrap();
        assert_eq!(evidence_one(&db, &seed.objective_id, &attempt_id, &seed.question_id, 1).unwrap()["stale"], json!(false));
        assert_eq!(effective_evidence_details(&db, &seed.objective_id).unwrap().len(), 1);

        // A new parse (what a web refresh records) invalidates the row quoted
        // from the old version even though the link itself is intact.
        let next_version = id();
        db.execute(
            "INSERT INTO source_versions(id,source_id,kind,content_hash,pages,chunks,created_at) VALUES(?1,?2,'web','changed','[]','[]',?3)",
            params![next_version, seed.source_id, now()],
        )
        .unwrap();
        db.execute("UPDATE sources SET version_id=?1 WHERE id=?2", params![next_version, seed.source_id]).unwrap();
        assert_eq!(evidence_one(&db, &seed.objective_id, &attempt_id, &seed.question_id, 1).unwrap()["stale"], json!(true));
        assert!(effective_evidence_details(&db, &seed.objective_id).unwrap().is_empty());
    }

    #[test]
    fn a_missing_submission_time_is_unknown_never_the_binding_time() {
        let mut db = database();
        let seed = seed(&mut db);
        let attempt_id = attempt(&db, &seed.quiz_id, "");
        bind(&db, &seed, &attempt_id, "independent", "2026-12-02T00:00:00.000Z");
        let row = evidence_one(&db, &seed.objective_id, &attempt_id, &seed.question_id, 1).unwrap();
        assert_eq!(row["submitted_at"], Value::Null);
        assert_eq!(row["stale"], json!(false), "an unknown time is not an invalid basis");
        let details = effective_evidence_details(&db, &seed.objective_id).unwrap();
        assert_eq!(details.len(), 1);
        assert_eq!(details[0].at_ms, 0, "the binding time is never substituted for a missing submission time");
    }

    #[test]
    fn ordering_uses_the_submission_time_not_the_binding_time() {
        let mut db = database();
        let seed = seed(&mut db);
        let earlier = attempt(&db, &seed.quiz_id, "2026-12-01T00:00:00.000Z");
        let later = attempt(&db, &seed.quiz_id, "2026-12-05T00:00:00.000Z");
        // Bind the later submission first so the binding-time order is reversed.
        bind(&db, &seed, &later, "incorrect", "2026-12-01T01:00:00.000Z");
        bind(&db, &seed, &earlier, "independent", "2026-12-06T00:00:00.000Z");
        let items = review_queue::queue_items(&db, &seed.notebook_id, 0, false).unwrap();
        assert_eq!(items.len(), 1);
        assert_eq!(items[0]["state"], json!("needs_practice"), "the later submission is the one that counts");
        assert_eq!(items[0]["basis_attempt_id"], json!(later));
    }
}
