//! R4-T05: per-item learning observations, recomputed from committed attempts.
//!
//! This module owns the explicit state model that keeps unanswered, helped and
//! independently graded answers apart:
//!
//! * `answer_state`: `submitted` when the stored answers contain a non-empty
//!   selection or non-blank text for the question, `omitted` when the submit
//!   path dropped it (omission is the storage convention), `unknown` for a
//!   record that cannot be read.
//! * `help_state`: the highest recorded help level for the question — `none`
//!   when the attempt has full help tracking and no event, `hint` for the
//!   directional steps (`hint`/`evidence`), `solution` for the reveal steps
//!   (`reasoning`/`answer`), and `unknown` when the attempt predates help
//!   tracking or an event cannot be read.
//! * `grade`: `correct`/`incorrect` only for a submitted answer; a question
//!   with no answer is `unknown` and is never turned into an error.
//!
//! No new table and no migration: every value is recomputed from
//! `quiz_attempts.answers_json`, its stored grading result and
//! `quiz_attempt_help`. An old attempt without help information therefore
//! stays `unknown` and can never be promoted to independent.
use crate::{ApiError, Result};
use rusqlite::{Connection, OptionalExtension};
use serde_json::{Value, json};
use std::collections::HashMap;

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) enum AnswerState {
    Submitted,
    Omitted,
    Unknown,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) enum HelpState {
    None,
    Hint,
    Solution,
    Unknown,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) enum Grade {
    Correct,
    Incorrect,
    Unknown,
}

impl AnswerState {
    pub(crate) fn as_str(self) -> &'static str {
        match self {
            Self::Submitted => "submitted",
            Self::Omitted => "omitted",
            Self::Unknown => "unknown",
        }
    }
}

impl HelpState {
    pub(crate) fn as_str(self) -> &'static str {
        match self {
            Self::None => "none",
            Self::Hint => "hint",
            Self::Solution => "solution",
            Self::Unknown => "unknown",
        }
    }
}

impl Grade {
    pub(crate) fn as_str(self) -> &'static str {
        match self {
            Self::Correct => "correct",
            Self::Incorrect => "incorrect",
            Self::Unknown => "unknown",
        }
    }
}

/// One question of one attempt, as observed from the committed records.
#[derive(Clone, Debug, PartialEq, Eq)]
pub(crate) struct Observation {
    pub(crate) question_id: String,
    pub(crate) answer_state: AnswerState,
    pub(crate) help_state: HelpState,
    pub(crate) grade: Grade,
}

impl Observation {
    /// The single evidence kind one bound row may carry. `None` means the
    /// question must not create or keep a negative row: it carries no answer,
    /// or its grading result cannot be read. This is the only place that
    /// decides how an observation becomes an `objective_evidence` kind.
    pub(crate) fn evidence_kind(&self) -> Option<&'static str> {
        match (self.answer_state, self.grade, self.help_state) {
            (AnswerState::Submitted, Grade::Incorrect, _) => Some("incorrect"),
            (AnswerState::Submitted, Grade::Correct, HelpState::None) => Some("independent"),
            (AnswerState::Submitted, Grade::Correct, HelpState::Hint | HelpState::Solution) => {
                Some("assisted")
            }
            (AnswerState::Submitted, Grade::Correct, HelpState::Unknown) => Some("unknown"),
            _ => None,
        }
    }

    pub(crate) fn help_seen(&self) -> bool {
        matches!(self.help_state, HelpState::Hint | HelpState::Solution)
    }

    /// Why this observation has the kind it has. The reason is stored nowhere
    /// and only answers the binding request, so the caller sees the per-item
    /// decision instead of a silently re-typed score.
    pub(crate) fn reason(&self) -> &'static str {
        match (self.answer_state, self.help_state, self.grade) {
            (AnswerState::Omitted, _, _) => "未作答不计入错误或负证据",
            (AnswerState::Unknown, _, _) => "作答记录无法读取，保留为未知",
            (AnswerState::Submitted, _, Grade::Unknown) => "缺少可核对的判分结果，保留为未知",
            (AnswerState::Submitted, HelpState::Unknown, Grade::Correct) => {
                "旧作答没有帮助记录，不追认为独立"
            }
            (AnswerState::Submitted, HelpState::Hint | HelpState::Solution, Grade::Correct) => {
                "查看帮助后答对，只计提示练习"
            }
            (AnswerState::Submitted, _, Grade::Correct) => "未查看帮助的独立答对",
            (AnswerState::Submitted, _, Grade::Incorrect) => "答错保留原题与帮助记录",
        }
    }

    pub(crate) fn to_json(&self) -> Value {
        json!({
            "question_id": self.question_id,
            "answer_state": self.answer_state.as_str(),
            "help_state": self.help_state.as_str(),
            "grade": self.grade.as_str(),
            "kind": self.evidence_kind(),
            "help_seen": self.help_seen(),
            "reason": self.reason(),
        })
    }
}

/// Classify the stored answer of one question. The submit path persists a
/// blank as an omission; a record that still carries an empty selection, an
/// empty array or blank text is an omission too, never an error. A record that
/// cannot be read at all is `unknown` and can never produce negative evidence.
pub(crate) fn answer_state(answers: &Value, question_id: &str) -> AnswerState {
    let Some(items) = answers.as_array() else {
        return AnswerState::Unknown;
    };
    let mut found = None;
    for item in items {
        if item["question_id"].as_str() == Some(question_id) {
            if found.is_some() {
                // A duplicated key is not a reproducible answer.
                return AnswerState::Unknown;
            }
            found = Some(item);
        }
    }
    let Some(item) = found else {
        return AnswerState::Omitted;
    };
    if let Some(selected) = item.get("selected_ids") {
        let Some(ids) = selected.as_array() else {
            return AnswerState::Unknown;
        };
        let mut submitted = false;
        for id in ids {
            let Some(id) = id.as_str() else {
                // A non-string id is not an answer that can be read.
                return AnswerState::Unknown;
            };
            if !id.trim().is_empty() {
                submitted = true;
            }
        }
        return if submitted {
            AnswerState::Submitted
        } else {
            // An empty array or an array of blank ids is not an answer.
            AnswerState::Omitted
        };
    }
    if let Some(text) = item.get("text") {
        let Some(text) = text.as_str() else {
            return AnswerState::Unknown;
        };
        return if text.trim().is_empty() {
            AnswerState::Omitted
        } else {
            AnswerState::Submitted
        };
    }
    AnswerState::Unknown
}

/// The highest recorded help level for one question. `hint` and `evidence`
/// are directional help; `reasoning` and `answer` reveal the solution. An
/// attempt that predates help tracking, or a record whose kind cannot be read,
/// is `unknown`, which never counts as an independent pass.
pub(crate) fn help_state(help_tracked: bool, kinds: &[String]) -> HelpState {
    if !help_tracked {
        return HelpState::Unknown;
    }
    let mut state = HelpState::None;
    for kind in kinds {
        match kind.as_str() {
            "hint" | "evidence" => {
                if state == HelpState::None {
                    state = HelpState::Hint;
                }
            }
            "reasoning" | "answer" => state = HelpState::Solution,
            _ => return HelpState::Unknown,
        }
    }
    state
}

/// One observation per graded question, in the revision order of the stored
/// feedback. Pure: the answer, grading and help inputs are passed in, so the
/// caller and the tests recompute the exact same values.
pub(crate) fn observe(
    answers: &Value,
    feedback: &Value,
    help_tracked: bool,
    help: &HashMap<String, Vec<String>>,
) -> Vec<Observation> {
    let Some(items) = feedback.as_array() else {
        return Vec::new();
    };
    items
        .iter()
        .filter_map(|item| {
            let question_id = item["question_id"].as_str()?.to_owned();
            let answer_state = answer_state(answers, &question_id);
            // A question with no answer always has an unknown grade: not giving
            // it points is fine, calling it an error is not.
            let grade = if answer_state == AnswerState::Submitted {
                match item["correct"].as_bool() {
                    Some(true) => Grade::Correct,
                    Some(false) => Grade::Incorrect,
                    None => Grade::Unknown,
                }
            } else {
                Grade::Unknown
            };
            let help_state = help_state(
                help_tracked,
                help.get(&question_id).map(Vec::as_slice).unwrap_or(&[]),
            );
            Some(Observation {
                question_id,
                answer_state,
                help_state,
                grade,
            })
        })
        .collect()
}

/// Every recorded help kind of one attempt in one read, keyed by question. The
/// number of SQL reads never follows the number of questions; test-only
/// instrumentation counts the statement so the 100-item claim stays checkable.
#[cfg(test)]
pub(crate) static HELP_BATCH_READS: std::sync::atomic::AtomicUsize =
    std::sync::atomic::AtomicUsize::new(0);

fn help_by_question(db: &Connection, attempt_id: &str) -> Result<HashMap<String, Vec<String>>> {
    #[cfg(test)]
    HELP_BATCH_READS.fetch_add(1, std::sync::atomic::Ordering::SeqCst);
    let mut statement = db.prepare(
        "SELECT question_id,kind FROM quiz_attempt_help WHERE attempt_id=?1 ORDER BY created_at,rowid",
    )?;
    let mut help: HashMap<String, Vec<String>> = HashMap::new();
    for row in statement.query_map([attempt_id], |row| {
        Ok((row.get::<_, String>(0)?, row.get::<_, String>(1)?))
    })? {
        let (question_id, kind) = row?;
        help.entry(question_id).or_default().push(kind);
    }
    Ok(help)
}

/// Recompute one committed attempt's observations from the rows that produced
/// it. The caller must have already checked that the attempt belongs to the
/// objective's notebook; this reader is deliberately unscoped.
pub(crate) fn attempt_observations(db: &Connection, attempt_id: &str) -> Result<Vec<Observation>> {
    let row: Option<(String, Option<String>, i64)> = db
        .query_row(
            "SELECT answers_json,result_json,help_tracked FROM quiz_attempts WHERE id=?1",
            [attempt_id],
            |row| Ok((row.get(0)?, row.get(1)?, row.get(2)?)),
        )
        .optional()?;
    let (answers_json, result_json, help_tracked) =
        row.ok_or_else(|| ApiError::missing("作答"))?;
    let answers: Value = serde_json::from_str(&answers_json)
        .map_err(|_| ApiError::internal("已保存的作答无法读取"))?;
    let result: Value = result_json
        .as_deref()
        .and_then(|raw| serde_json::from_str(raw).ok())
        .ok_or_else(|| ApiError::validation("作答缺少判分结果"))?;
    let feedback = result.get("feedback").cloned().unwrap_or(Value::Null);
    let help = help_by_question(db, attempt_id)?;
    Ok(observe(&answers, &feedback, help_tracked != 0, &help))
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;
    use std::sync::atomic::Ordering;

    fn kinds(items: &[&str]) -> Vec<String> {
        items.iter().map(|item| item.to_string()).collect()
    }

    #[test]
    fn blanks_are_omissions_never_errors() {
        let answers = json!([
            { "question_id": "q1", "selected_ids": ["a"] },
            { "question_id": "q2", "selected_ids": [] },
            { "question_id": "q3", "text": "   " },
        ]);
        assert_eq!(answer_state(&answers, "q1"), AnswerState::Submitted);
        assert_eq!(answer_state(&answers, "q2"), AnswerState::Omitted);
        assert_eq!(answer_state(&answers, "q3"), AnswerState::Omitted);
        assert_eq!(answer_state(&answers, "q4"), AnswerState::Omitted, "a missing key is an omission");
        assert_eq!(answer_state(&json!({ "not": "an array" }), "q1"), AnswerState::Unknown);
        assert_eq!(answer_state(&json!([{ "question_id": "q1", "selected_ids": [[]] }]), "q1"), AnswerState::Unknown);
        assert_eq!(answer_state(&json!([{ "question_id": "q1" }, { "question_id": "q1", "text": "x" }]), "q1"), AnswerState::Unknown);
    }

    #[test]
    fn help_levels_keep_the_highest_step_and_legacy_stays_unknown() {
        assert_eq!(help_state(false, &kinds(&["hint"])), HelpState::Unknown);
        assert_eq!(help_state(true, &[]), HelpState::None);
        assert_eq!(help_state(true, &kinds(&["hint"])), HelpState::Hint);
        assert_eq!(help_state(true, &kinds(&["evidence"])), HelpState::Hint);
        assert_eq!(help_state(true, &kinds(&["hint", "reasoning"])), HelpState::Solution);
        assert_eq!(help_state(true, &kinds(&["answer"])), HelpState::Solution);
        assert_eq!(help_state(true, &kinds(&["hint", "mystery"])), HelpState::Unknown, "an unreadable record never counts as independent");
    }

    #[test]
    fn observations_map_to_the_intended_evidence_kinds() {
        let feedback = json!([
            { "question_id": "q1", "correct": false },
            { "question_id": "q2", "correct": true },
            { "question_id": "q3", "correct": true },
            { "question_id": "q4", "correct": true },
        ]);
        let answers = json!([
            { "question_id": "q1", "selected_ids": ["b"] },
            { "question_id": "q2", "selected_ids": ["a"] },
            { "question_id": "q3", "text": "120 ms" },
        ]);
        let mut help = HashMap::new();
        help.insert("q1".to_owned(), kinds(&["hint"]));
        help.insert("q2".to_owned(), kinds(&["hint"]));
        let observed = observe(&answers, &feedback, true, &help);
        assert_eq!(observed.len(), 4);
        assert_eq!(observed[0].evidence_kind(), Some("incorrect"));
        assert!(observed[0].help_seen(), "help survives a wrong answer");
        assert_eq!(observed[1].evidence_kind(), Some("assisted"));
        assert_eq!(observed[2].evidence_kind(), Some("independent"));
        assert_eq!(observed[3].evidence_kind(), None, "an omitted question never becomes a row");
        assert_eq!(observed[3].grade, Grade::Unknown);
        assert_eq!(observed[3].reason(), "未作答不计入错误或负证据");

        // The same answers on an attempt without help tracking: the correct
        // answers stay unknown and are never promoted to independent.
        let legacy = observe(&answers, &feedback, false, &HashMap::new());
        assert_eq!(legacy[1].evidence_kind(), Some("unknown"));
        assert_eq!(legacy[2].evidence_kind(), Some("unknown"));
        assert!(!legacy[2].help_seen());
    }

    #[test]
    fn a_hundred_questions_load_help_in_one_batch() {
        let db = Connection::open_in_memory().unwrap();
        db.execute_batch(
            "CREATE TABLE quiz_attempts(
                id TEXT PRIMARY KEY, answers_json TEXT NOT NULL, result_json TEXT,
                help_tracked INTEGER NOT NULL DEFAULT 0);
             CREATE TABLE quiz_attempt_help(
                attempt_id TEXT NOT NULL, question_id TEXT NOT NULL, kind TEXT NOT NULL,
                created_at TEXT NOT NULL, PRIMARY KEY(attempt_id,question_id,kind));",
        )
        .unwrap();
        let answers: Vec<Value> = (0..100)
            .filter(|index| index % 10 != 7)
            .map(|index| json!({ "question_id": format!("q{index}"), "selected_ids": ["a"] }))
            .collect();
        let feedback: Vec<Value> = (0..100)
            .map(|index| json!({ "question_id": format!("q{index}"), "correct": index % 3 == 0 }))
            .collect();
        db.execute(
            "INSERT INTO quiz_attempts(id,answers_json,result_json,help_tracked) VALUES('a1',?1,?2,1)",
            rusqlite::params![
                serde_json::to_string(&answers).unwrap(),
                serde_json::to_string(&json!({ "feedback": feedback })).unwrap()
            ],
        )
        .unwrap();
        for index in 0..100 {
            db.execute(
                "INSERT INTO quiz_attempt_help(attempt_id,question_id,kind,created_at) VALUES('a1',?1,'hint',?2)",
                rusqlite::params![format!("q{index}"), "2026-12-15T00:00:00.000Z"],
            )
            .unwrap();
        }
        HELP_BATCH_READS.store(0, Ordering::SeqCst);
        let observed = attempt_observations(&db, "a1").unwrap();
        assert_eq!(observed.len(), 100);
        assert_eq!(HELP_BATCH_READS.load(Ordering::SeqCst), 1, "100 questions still read help once");
        assert_eq!(observed[7].evidence_kind(), None, "the omitted question has no row");
        assert!(observed[1].help_seen());
    }
}
