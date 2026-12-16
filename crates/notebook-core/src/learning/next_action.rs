//! R4-T15: the shared next-action selector.
//!
//! One projection over committed rows decides what "continue learning" offers,
//! and the study path, the continue-learning entry and the daily plan all read
//! it, so the three views can never suggest different steps. Nothing here calls
//! a model and nothing writes: the same rows and clock always produce the same
//! action, and every excluded candidate keeps the reason it was passed over.
//!
//! The rules, in order:
//!
//! * a target whose prerequisite is not demonstrated is not executable;
//! * an objective skipped this round (the last review action is a skip with no
//!   newer evidence and no newer objective revision) is not offered again until
//!   a new round starts;
//! * a deferred objective is offered only once the last deferral is due; the
//!   last effective action wins, so a later, shorter deferral replaces an
//!   earlier, longer one and the queue can never jump to the maximum ever seen;
//! * a demonstrated objective is offered only when its review is actually due;
//!   an objective without a pass stays learnable now, because a check is always
//!   executable;
//! * the order is weak first, then the earliest due instant, then the stable
//!   objective id.
//!
//! The chosen action is the objective's own projection target (the exact quiz,
//! source citation or chapter) plus a short explanation, the due instant, the
//! evidence anchor and the deferral deadline that validated it.
use super::{
    objectives::{self, EvidenceDetail},
    projection, relations,
};
use crate::Result;
use rusqlite::{Connection, OptionalExtension, params};
use serde_json::{json, Value};
use std::collections::{HashMap, HashSet};

pub(super) const NEXT_ACTION_VERSION: i64 = 1;

/// The override the append-only review actions place on top of the policy due
/// instant. `due_at` is the instant the selector compares with the clock;
/// `skipped` marks a round the learner explicitly passed over; `valid_until`
/// is the last deferral's deadline, never a maximum over older deferrals.
///
/// Both `skip` and `defer` are scoped to the objective revision they were
/// recorded on (`review_actions.objective_revision`): rewriting the objective
/// opens a new round, so an older action is reported as `stale` (its recorded
/// revision is surfaced) and no longer suppresses the item. Within one
/// revision the last effective action wins, newer evidence lifts a skip, and an
/// explicit deferral is never shortened by newer evidence.
#[derive(Clone, Debug, PartialEq, Eq)]
pub(super) struct ReviewOverride {
    pub(super) due_at: i64,
    pub(super) skipped: bool,
    pub(super) kind: Option<&'static str>,
    pub(super) valid_until: Option<i64>,
    pub(super) at_ms: Option<i64>,
    pub(super) anchor_ms: i64,
    pub(super) current_revision: i64,
    pub(super) action_revision: Option<i64>,
    pub(super) stale: bool,
    pub(super) note: Option<String>,
}

/// The newest committed moment a row can prove: the submission time when it
/// can be read, otherwise the binding time. Used only to decide whether a
/// skip's round has been superseded by new evidence.
fn newest_evidence_ms(details: &[EvidenceDetail]) -> i64 {
    details
        .iter()
        .map(|detail| detail.at_ms.max(projection::parse_ms(&detail.created_at).unwrap_or(0)))
        .max()
        .unwrap_or(0)
}

/// The stable anchor the decision rests on: the latest datable submission, or
/// the objective revision time when nothing datable exists. Never the read
/// clock, so repeated reads cannot drift.
fn decision_anchor_ms(details: &[EvidenceDetail], revision_ms: i64) -> i64 {
    details
        .iter()
        .rev()
        .find(|detail| detail.at_ms > 0)
        .map(|detail| detail.at_ms)
        .unwrap_or(revision_ms)
}

/// Newest bound or submitted evidence of the current objective revision. Rows
/// whose cited source was later revoked stay counted here (their binding still
/// opened a new round), so revoking a source can never resurrect a consumed
/// skip. Current valid detail rows are folded in as well for callers that hold
/// them in memory.
fn newest_revision_evidence_ms(db: &Connection, objective_id: &str, current_revision: i64, details: &[EvidenceDetail]) -> Result<i64> {
    let mut newest = newest_evidence_ms(details);
    let mut stmt = db.prepare(
        "SELECT e.created_at, a.updated_at FROM objective_evidence e
         LEFT JOIN quiz_attempts a ON a.id=e.attempt_id
         JOIN quizzes q ON q.id=e.quiz_id
         WHERE e.objective_id=?1 AND e.objective_revision=?2 AND e.quiz_revision=q.current_revision",
    )?;
    let rows = stmt.query_map(params![objective_id, current_revision], |row| {
        Ok((row.get::<_, String>(0)?, row.get::<_, Option<String>>(1)?))
    })?;
    for row in rows {
        let (created_at, submitted_at) = row?;
        let submitted_ms = submitted_at
            .as_deref()
            .map(str::trim)
            .filter(|value| !value.is_empty())
            .and_then(projection::parse_ms)
            .unwrap_or(0);
        let created_ms = projection::parse_ms(&created_at).unwrap_or(0);
        newest = newest.max(submitted_ms.max(created_ms));
    }
    Ok(newest)
}

/// Apply the last effective review action to the policy due instant. A later
/// deferral replaces an earlier one; a skip keeps the due instant untouched
/// (the UI contract) but hides the objective until newer evidence opens the
/// next round; a deferral recorded after a skip lifts the skip because it is
/// the new last word.
///
/// Both actions are scoped to the objective revision they were recorded on. A
/// new objective revision opens a new round: an action from an older revision
/// is stale, no longer changes the due instant and no longer suppresses the
/// item (the item reports its recorded revision and a note explaining why).
/// Within one revision, newer evidence lifts a skip but never shortens an
/// explicit deferral. Legacy action rows without a stored revision fall back to
/// comparing their timestamp with the current revision's creation time.
pub(super) fn review_override(db: &Connection, objective_id: &str, decision_due_at: i64, details: &[EvidenceDetail]) -> Result<ReviewOverride> {
    let current = objectives::current_revision(db, objective_id)?;
    let current_revision = current.as_ref().map(|(revision, _)| *revision).unwrap_or(0);
    let revision_ms = current
        .as_ref()
        .and_then(|(_, stamp)| projection::parse_ms(stamp))
        .unwrap_or(0);
    let anchor_ms = decision_anchor_ms(details, revision_ms);
    let last: Option<(String, Option<i64>, i64, Option<i64>)> = db
        .query_row(
            "SELECT action,until_ms,at_ms,objective_revision FROM review_actions
             WHERE objective_id=?1 ORDER BY at_ms DESC,rowid DESC LIMIT 1",
            [objective_id],
            |row| Ok((row.get(0)?, row.get(1)?, row.get(2)?, row.get(3)?)),
        )
        .optional()?;
    let Some((action, until_ms, at_ms, stored_revision)) = last else {
        return Ok(ReviewOverride {
            due_at: decision_due_at,
            skipped: false,
            kind: None,
            valid_until: None,
            at_ms: None,
            anchor_ms,
            current_revision,
            action_revision: None,
            stale: false,
            note: None,
        });
    };
    let applies = match stored_revision {
        Some(revision) => revision == current_revision,
        None => !(revision_ms > at_ms),
    };
    if !applies {
        let recorded = stored_revision
            .map(|revision| format!("目标第 {revision} 版"))
            .unwrap_or_else(|| "旧版本".to_owned());
        return Ok(ReviewOverride {
            due_at: decision_due_at,
            skipped: false,
            kind: None,
            valid_until: None,
            at_ms: Some(at_ms),
            anchor_ms,
            current_revision,
            action_revision: stored_revision,
            stale: true,
            note: Some(format!("该行动记录于{recorded}；当前为目标第 {current_revision} 版，新一轮不再沿用")),
        });
    }
    if action == "defer" {
        let until = until_ms.unwrap_or(0);
        return Ok(ReviewOverride {
            due_at: decision_due_at.max(until),
            skipped: false,
            kind: Some("defer"),
            valid_until: Some(until),
            at_ms: Some(at_ms),
            anchor_ms,
            current_revision,
            action_revision: stored_revision,
            stale: false,
            note: None,
        });
    }
    // A skip only covers the round it was recorded in. New evidence (including
    // evidence bound later, and rows whose cited source was later revoked)
    // opens the next round; the newer objective revision was handled above.
    let consumed = newest_revision_evidence_ms(db, objective_id, current_revision, details)? > at_ms;
    Ok(ReviewOverride {
        due_at: decision_due_at,
        skipped: !consumed,
        kind: Some("skip"),
        valid_until: None,
        at_ms: Some(at_ms),
        anchor_ms,
        current_revision,
        action_revision: stored_revision,
        stale: false,
        note: consumed.then(|| "新证据已开启下一轮，本轮跳过不再隐藏".to_owned()),
    })
}

fn state_of(item: &Value) -> &str {
    item["review"]["state"]
        .as_str()
        .or_else(|| item["independent_pass"]["state"].as_str())
        .unwrap_or("not_assessed")
}

/// Weak problems first, then the least-evidenced objectives, then developing
/// ones, then a due retention review of an already demonstrated objective.
fn tier(state: &str, next_action: &str) -> i64 {
    if state == "needs_practice" || next_action == "review_source" {
        0
    } else {
        match state {
            "not_assessed" => 1,
            "developing" => 2,
            _ => 3,
        }
    }
}

fn reason_codes(state: &str, next_action: &str, due: bool) -> Vec<&'static str> {
    let mut reasons = Vec::new();
    if state == "needs_practice" || next_action == "review_source" {
        reasons.push("weak_point");
    }
    if due {
        reasons.push("due");
    }
    if state == "demonstrated" {
        reasons.push("review");
    }
    if reasons.is_empty() {
        reasons.push("next");
    }
    reasons
}

fn order_note(state: &str, due: bool, due_at: i64) -> String {
    if state == "demonstrated" {
        format!("已通过且复习已到期（{}）", projection::iso(due_at))
    } else if due {
        format!("未通过中最早到期的一项（{}）", projection::iso(due_at))
    } else {
        format!("尚未通过，现在可以继续（下次到期 {}）", projection::iso(due_at))
    }
}

/// Attach the explanation and the review state to one objective's own target,
/// keeping every existing field so the desktop panel keeps working unchanged.
/// `checked_prerequisites` is true when this objective has prerequisite edges
/// and all of them are demonstrated, so the premise can be stated honestly.
fn compose(item: &Value, checked_prerequisites: bool) -> Value {
    let state = state_of(item);
    let review = &item["review"];
    let due_at = review["due_at"].as_i64().unwrap_or(0);
    let due = review["due"].as_bool().unwrap_or(false);
    let mut action = item["next_step"].clone();
    let next_action = action["action"].as_str().unwrap_or_default().to_owned();
    let decision_reason = review["reason"].as_str().unwrap_or_default();
    let note = order_note(state, due, due_at);
    let premise = if checked_prerequisites { "；先修已通过" } else { "" };
    let reason = if decision_reason.is_empty() {
        format!("{note}{premise}")
    } else {
        format!("{note}{premise}：{decision_reason}")
    };
    if let Value::Object(map) = &mut action {
        map.insert("objective_id".into(), item["objective_id"].clone());
        map.insert("title".into(), item["title"].clone());
        map.insert("state".into(), json!(state));
        map.insert("due_at".into(), json!(due_at));
        map.insert("due".into(), json!(due));
        map.insert("anchor_ms".into(), review["anchor_ms"].clone());
        map.insert("valid_until".into(), review["valid_until"].clone());
        map.insert("override".into(), review["override"].clone());
        map.insert("override_revision".into(), review["override_revision"].clone());
        map.insert("override_stale".into(), review["override_stale"].clone());
        map.insert("override_note".into(), review["override_note"].clone());
        map.insert("reasons".into(), json!(reason_codes(state, &next_action, due)));
        map.insert("reason".into(), json!(reason));
        map.insert("policy_version".into(), json!(super::policy::POLICY_VERSION));
        map.insert("state_model_version".into(), review["state_model_version"].clone());
        map.insert("next_action_version".into(), json!(NEXT_ACTION_VERSION));
        map.insert("prerequisites_checked".into(), json!(checked_prerequisites));
    }
    action
}

fn excluded_row(item: &Value, code: &str, reason: String) -> Value {
    let review = &item["review"];
    json!({
        "objective_id": item["objective_id"],
        "title": item["title"],
        "state": state_of(item),
        "code": code,
        "reason": reason,
        "due_at": review["due_at"],
        "due": review["due"],
        "next_action": item["next_step"]["action"],
    })
}

/// The selected action (`null` when nothing is executable now) plus one row per
/// objective that was passed over, with the honest reason why. `items` are the
/// shared progress projections; `edges` are the active prerequisite edges.
pub(super) fn select(items: &[Value], edges: &[relations::Edge]) -> (Value, Vec<Value>) {
    let state_by_id: HashMap<&str, &str> = items
        .iter()
        .filter_map(|item| Some((item["objective_id"].as_str()?, state_of(item))))
        .collect();
    let mut unmet: HashMap<&str, Vec<&str>> = HashMap::new();
    let mut dependent_ids: HashSet<&str> = HashSet::new();
    for edge in edges {
        dependent_ids.insert(edge.dependent_id.as_str());
        let prerequisite_state = state_by_id.get(edge.prerequisite_id.as_str()).copied().unwrap_or("not_assessed");
        if prerequisite_state != "demonstrated" {
            unmet.entry(edge.dependent_id.as_str()).or_default().push(edge.prerequisite_id.as_str());
        }
    }
    let mut eligible: Vec<(i64, i64, &str, &Value)> = Vec::new();
    let mut excluded = Vec::new();
    for item in items {
        let objective_id = item["objective_id"].as_str().unwrap_or_default();
        let state = state_of(item);
        let review = &item["review"];
        let due_at = review["due_at"].as_i64().unwrap_or(0);
        let due = review["due"].as_bool().unwrap_or(false);
        let next_action = item["next_step"]["action"].as_str().unwrap_or_default();
        if let Some(prerequisites) = unmet.get(objective_id) {
            let mut row = excluded_row(item, "prerequisite_unmet", "先修目标尚未通过，未满足先修的目标不推荐为下一步".to_owned());
            row["prerequisite_ids"] = json!(prerequisites);
            excluded.push(row);
            continue;
        }
        if review["skipped"].as_bool() == Some(true) {
            excluded.push(excluded_row(item, "skipped_this_round", "这一轮已经跳过；新证据或新版本出现前不再推荐".to_owned()));
            continue;
        }
        if review["override"].as_str() == Some("defer") && !due {
            excluded.push(excluded_row(item, "deferred", format!("已延期到 {}", projection::iso(due_at))));
            continue;
        }
        if state == "demonstrated" && !due {
            excluded.push(excluded_row(item, "passed_not_due", format!("已通过且复习未到期（{}）", projection::iso(due_at))));
            continue;
        }
        eligible.push((tier(state, next_action), due_at, objective_id, item));
    }
    // Weak problems first, then the earliest due instant, then the stable id.
    eligible.sort_by(|one, two| (one.0, one.1, one.2).cmp(&(two.0, two.1, two.2)));
    let action = eligible
        .first()
        .map(|row| compose(row.3, dependent_ids.contains(row.2)))
        .unwrap_or(Value::Null);
    (action, excluded)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::learning::policy::{DAY_MS, HOUR_MS};
    use crate::store;
    use rusqlite::params;

    fn iso(ms: i64) -> String {
        chrono::DateTime::from_timestamp_millis(ms).unwrap().to_rfc3339_opts(chrono::SecondsFormat::Millis, true)
    }

    fn seeded() -> (Connection, String, String) {
        let db = Connection::open_in_memory().unwrap();
        store::initialize(&db).unwrap();
        let notebook_id = store::create_notebook(&db, "版本测试本", "").unwrap()["id"]
            .as_str()
            .unwrap()
            .to_owned();
        let objective_id = crate::id();
        let created = iso(1_700_000_000_000);
        db.execute(
            "INSERT INTO learning_objectives(id,notebook_id,title,description,revision,status,created_at,updated_at)
             VALUES(?1,?2,'目标','',1,'active',?3,?3)",
            params![objective_id, notebook_id, created],
        )
        .unwrap();
        db.execute(
            "INSERT INTO learning_objective_revisions(objective_id,revision,title,description,created_at)
             VALUES(?1,1,'目标','',?2)",
            params![objective_id, created],
        )
        .unwrap();
        (db, notebook_id, objective_id)
    }

    fn add_revision(db: &Connection, objective_id: &str, revision: i64, created_ms: i64) {
        db.execute(
            "UPDATE learning_objectives SET revision=?2,updated_at=?3 WHERE id=?1",
            params![objective_id, revision, iso(created_ms)],
        )
        .unwrap();
        db.execute(
            "INSERT INTO learning_objective_revisions(objective_id,revision,title,description,created_at)
             VALUES(?1,?2,'目标','',?3)",
            params![objective_id, revision, iso(created_ms)],
        )
        .unwrap();
    }

    fn add_action(db: &Connection, notebook_id: &str, objective_id: &str, action: &str, at_ms: i64, until_ms: Option<i64>) {
        db.execute(
            "INSERT INTO review_actions(id,notebook_id,objective_id,action,at_ms,until_ms,created_at)
             VALUES(?1,?2,?3,?4,?5,?6,?7)",
            params![crate::id(), notebook_id, objective_id, action, at_ms, until_ms, iso(at_ms)],
        )
        .unwrap();
    }

    fn detail(at_ms: i64, created_at: &str) -> EvidenceDetail {
        EvidenceDetail {
            id: format!("e-{at_ms}"),
            attempt_id: "attempt".into(),
            quiz_id: "quiz".into(),
            quiz_revision: 1,
            question_id: "question".into(),
            kind: "independent".into(),
            created_at: created_at.into(),
            submitted_at: Some(iso(at_ms)),
            at_ms,
            family: "f".into(),
            family_label: "f".into(),
            context: "c".into(),
            context_sources: Vec::new(),
        }
    }

    #[test]
    fn a_new_objective_revision_opens_a_new_round_for_defer_and_skip() {
        let (db, notebook_id, objective_id) = seeded();
        let t0 = 1_700_000_010_000i64;
        add_action(&db, &notebook_id, &objective_id, "defer", t0, Some(t0 + 48 * HOUR_MS));
        let deferred = review_override(&db, &objective_id, t0, &[]).unwrap();
        assert_eq!(deferred.kind, Some("defer"));
        assert_eq!(deferred.due_at, t0 + 48 * HOUR_MS);

        add_revision(&db, &objective_id, 2, t0 + 1000);
        let after_revision = review_override(&db, &objective_id, t0, &[]).unwrap();
        assert_eq!(after_revision.kind, None, "an older deferral must not suppress the new round");
        assert_eq!(after_revision.due_at, t0, "the new round uses the current policy due instant");
        assert!(!after_revision.skipped);
        assert!(after_revision.stale, "the action from the old revision is surfaced as stale");
        assert_eq!(after_revision.current_revision, 2);
        assert!(after_revision.note.as_deref().unwrap_or_default().contains("新一轮"));

        add_action(&db, &notebook_id, &objective_id, "skip", t0 + 2000, None);
        let skipped = review_override(&db, &objective_id, t0, &[]).unwrap();
        assert!(skipped.skipped);
        add_revision(&db, &objective_id, 3, t0 + 3000);
        let skip_after_revision = review_override(&db, &objective_id, t0, &[]).unwrap();
        assert!(!skip_after_revision.skipped);
        assert_eq!(skip_after_revision.kind, None, "a skip from the previous revision opens no suppression");
        assert!(skip_after_revision.stale);
    }

    #[test]
    fn newer_evidence_lifts_a_skip_but_never_shortens_a_deferral() {
        let (db, notebook_id, objective_id) = seeded();
        let t0 = 1_700_000_010_000i64;
        add_action(&db, &notebook_id, &objective_id, "skip", t0, None);
        let consumed = review_override(
            &db,
            &objective_id,
            t0 + 5 * DAY_MS,
            &[detail(t0 + 2000, &iso(t0 + 2000))],
        )
        .unwrap();
        assert!(!consumed.skipped, "a newer piece of evidence opens the next round");

        add_action(&db, &notebook_id, &objective_id, "defer", t0 + 3000, Some(t0 + 48 * HOUR_MS));
        let deferred = review_override(
            &db,
            &objective_id,
            t0,
            &[detail(t0 + 4000, &iso(t0 + 4000))],
        )
        .unwrap();
        assert_eq!(deferred.kind, Some("defer"));
        assert!(deferred.due_at >= t0 + 48 * HOUR_MS, "newer evidence must not shorten an explicit deferral");
    }
}
