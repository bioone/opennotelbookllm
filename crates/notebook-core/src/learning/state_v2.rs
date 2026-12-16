//! R4-T14: LearnState/v2.
//!
//! Recall, comprehension and transfer are measured separately, and every
//! promotion or hold is explainable from the exact rows it rests on:
//!
//! * `recall` is an independent success on a family already observed in the
//!   same situation (including the first success on a concept);
//! * `comprehension` is an independent success on a new question family about a
//!   situation that was already validated;
//! * `transfer` is an independent success in a situation that was never
//!   validated before.
//!
//! `event.context` is the task situation from `rubric.rs` (conditions, entities,
//! rounds, values), not the citation text. Concept grouping, the three dimension
//! counts, error relevance and the promotion pair's `context_changed` all read
//! that same key, so promotion, review reasons and the next action never tell a
//! different story about what counts as a new situation.
//!
//! The vector also keeps the counter-evidence: a newer error marks the related
//! independent evidence as `review_required` instead of disappearing behind a
//! fast later correct answer. Self-reported confidence is carried beside the
//! committed grade and can never upgrade it.
//!
//! Pure functions over `policy::ReviewEvent`; no clock and no database here, so
//! the same rows always produce the same vector.
use super::observation::Observation;
use super::policy::{self, Decision, EvidenceKind, ReviewEvent};
use serde_json::{json, Value};
use std::collections::BTreeMap;

/// Version of the vector/decision model. The queue keeps its own
/// `policy::POLICY_VERSION` for compatibility; this version is what the v2
/// projection and UI read.
pub(crate) const STATE_MODEL_VERSION: i64 = 2;

const MAX_CONCEPT_EVIDENCE_IDS: usize = 12;

/// A self-reported confidence. It is not evidence: see `verdict`.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) enum Confidence {
    Unknown,
    Low,
    Medium,
    High,
}

impl Confidence {
    pub(crate) fn as_str(self) -> &'static str {
        match self {
            Self::Unknown => "unknown",
            Self::Low => "low",
            Self::Medium => "medium",
            Self::High => "high",
        }
    }
}

/// Read a self-reported confidence from a stored answer item without trusting
/// it. Unknown or malformed values stay `Unknown`; nothing here can turn a
/// wrong answer into a pass.
pub(crate) fn confidence_of(answer: &Value) -> Confidence {
    match answer.get("confidence") {
        None | Some(Value::Null) => Confidence::Unknown,
        Some(Value::String(raw)) => match raw.trim().to_ascii_lowercase().as_str() {
            "high" | "sure" | "高" => Confidence::High,
            "medium" | "mid" | "中" => Confidence::Medium,
            "low" | "unsure" | "低" => Confidence::Low,
            _ => Confidence::Unknown,
        },
        Some(Value::Number(value)) => match value.as_f64() {
            None => Confidence::Unknown,
            Some(score) if score >= 0.75 => Confidence::High,
            Some(score) if score >= 0.4 => Confidence::Medium,
            Some(_) => Confidence::Low,
        },
        Some(_) => Confidence::Unknown,
    }
}

/// The committed kind plus the self-report that rode beside it.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) struct Verdict {
    pub(crate) kind: Option<&'static str>,
    pub(crate) confidence: Confidence,
}

impl Verdict {
    /// A short note for the bind receipt, so a stored self-report is shown as
    /// what it is: a self-report, never a grade.
    pub(crate) fn confidence_note(self) -> &'static str {
        match (self.kind, self.confidence) {
            (Some("incorrect"), Confidence::High) => "高把握答错仍是错误证据，不会升级",
            (Some("incorrect"), _) => "答错保留原始判分，不作为通过证据",
            (Some("independent"), _) => "独立答对；自报把握度不改变证据等级",
            (Some("assisted"), _) => "提示后答对只计练习",
            (Some("unknown"), _) => "旧记录帮助未知，不追认为独立",
            (Some(_), _) => "没有可计入的作答",
            (None, _) => "没有可计入的作答",
        }
    }
}

/// One committed observation plus any self-reported confidence. The answer,
/// grading and help state decide the kind (delegated to `observation`), and the
/// confidence can never promote it. The HTTP answer schema rejects unknown
/// fields today, so the bind path passes `Confidence::Unknown` unless an
/// imported record already carries a confidence.
pub(crate) fn verdict(observation: &Observation, confidence: Confidence) -> Verdict {
    Verdict {
        kind: observation.evidence_kind(),
        confidence,
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) enum Dimension {
    Recall,
    Comprehension,
    Transfer,
}

impl Dimension {
    pub(crate) const ALL: [Dimension; 3] = [Dimension::Recall, Dimension::Comprehension, Dimension::Transfer];

    fn index(self) -> usize {
        match self {
            Self::Recall => 0,
            Self::Comprehension => 1,
            Self::Transfer => 2,
        }
    }

    fn as_str(self) -> &'static str {
        match self {
            Self::Recall => "recall",
            Self::Comprehension => "comprehension",
            Self::Transfer => "transfer",
        }
    }

    fn label(self) -> &'static str {
        match self {
            Self::Recall => "回忆",
            Self::Comprehension => "理解",
            Self::Transfer => "迁移",
        }
    }
}

#[derive(Default)]
struct DimensionAcc {
    count: i64,
    trusted: i64,
    latest: Option<(String, i64)>,
    review_required: bool,
}

struct ConceptAcc {
    family: String,
    family_label: String,
    context: String,
    context_sources: Vec<String>,
    latest_kind: &'static str,
    latest_at: i64,
    latest_time_trusted: bool,
    independent_count: i64,
    error_count: i64,
    latest_independent: Option<(String, i64)>,
    evidence_ids: Vec<String>,
    dimension: Option<usize>,
    review_required: bool,
    review_reason: String,
}

impl ConceptAcc {
    fn new(event: &ReviewEvent) -> Self {
        Self {
            family: event.family.clone(),
            family_label: event.family_label.clone(),
            context: event.context.clone(),
            context_sources: event.context_sources.clone(),
            latest_kind: kind_name(event.kind),
            latest_at: event.at,
            latest_time_trusted: event.at > 0,
            independent_count: 0,
            error_count: 0,
            latest_independent: None,
            evidence_ids: Vec::new(),
            dimension: None,
            review_required: false,
            review_reason: String::new(),
        }
    }

    fn observe(&mut self, event: &ReviewEvent) {
        self.latest_kind = kind_name(event.kind);
        self.latest_at = event.at;
        self.latest_time_trusted = event.at > 0;
        match event.kind {
            EvidenceKind::Independent => {
                self.independent_count += 1;
                self.latest_independent = Some((event.evidence_id.clone(), event.at));
            }
            EvidenceKind::Incorrect => self.error_count += 1,
            _ => {}
        }
        if self.evidence_ids.len() < MAX_CONCEPT_EVIDENCE_IDS {
            self.evidence_ids.push(event.evidence_id.clone());
        }
    }
}

fn kind_name(kind: EvidenceKind) -> &'static str {
    match kind {
        EvidenceKind::Independent => "independent",
        EvidenceKind::Assisted => "assisted",
        EvidenceKind::Unknown => "unknown",
        EvidenceKind::Incorrect => "incorrect",
        EvidenceKind::ReadingDone => "reading",
        EvidenceKind::SelfRated => "self_rated",
    }
}

/// Classify one independent success against everything already observed:
/// recall re-observes a family in a known situation, comprehension applies it to
/// a new family in a known situation, and transfer lands in a situation that was
/// never validated before. The first success is recall of its concept.
fn classify(seen: &[(String, String)], event: &ReviewEvent) -> usize {
    if seen.is_empty() {
        return Dimension::Recall.index();
    }
    let context_known = seen.iter().any(|(context, _)| context == &event.context);
    if !context_known {
        return Dimension::Transfer.index();
    }
    let family_known = seen
        .iter()
        .any(|(context, family)| context == &event.context && family == &event.family);
    if family_known {
        Dimension::Recall.index()
    } else {
        Dimension::Comprehension.index()
    }
}

/// The v2 evidence vector of one objective. `decision` is the policy decision
/// over the same events; `basis_invalidated` marks the case where no current row
/// is left because the cited original was removed or changed.
pub(crate) fn build_vector(events: &[ReviewEvent], decision: &Decision, basis_invalidated: bool) -> Value {
    let ordered = policy::order_events(events);
    let mut dimensions: [DimensionAcc; 3] = Default::default();
    let mut seen: Vec<(String, String)> = Vec::new();
    let mut concepts: BTreeMap<(String, String), ConceptAcc> = BTreeMap::new();
    for event in &ordered {
        let acc = concepts
            .entry((event.family.clone(), event.context.clone()))
            .or_insert_with(|| ConceptAcc::new(event));
        acc.observe(event);
        if event.kind == EvidenceKind::Independent {
            let index = classify(&seen, event);
            let dimension = &mut dimensions[index];
            dimension.count += 1;
            if event.at > 0 {
                dimension.trusted += 1;
            }
            dimension.latest = Some((event.evidence_id.clone(), event.at));
            if acc.dimension.is_none() {
                acc.dimension = Some(index);
            }
            seen.push((event.context.clone(), event.family.clone()));
        }
    }

    // A newer error is counter-evidence: it marks every independent success it
    // could invalidate as `review_required` instead of being swallowed.
    let errors = ordered
        .iter()
        .filter(|event| event.kind == EvidenceKind::Incorrect)
        .collect::<Vec<_>>();
    for acc in concepts.values_mut() {
        let Some((_, latest_at)) = acc.latest_independent.as_ref() else {
            continue;
        };
        let latest_at = *latest_at;
        let related = errors
            .iter()
            .filter(|error| error.at <= 0 || latest_at <= 0 || error.at > latest_at)
            .max_by_key(|error| error.at);
        if let Some(error) = related {
            let direct = error.family == acc.family || (!error.context.is_empty() && error.context == acc.context);
            acc.review_required = true;
            acc.review_reason = if direct {
                "同一题族或情境之后出现了新的错误，这条独立证据需要复核".to_owned()
            } else {
                "目标出现了更新的错误，这条独立证据需要复核".to_owned()
            };
            if let Some(index) = acc.dimension {
                dimensions[index].review_required = true;
            }
        }
    }

    let dimension_json = Dimension::ALL
        .iter()
        .map(|dimension| {
            let acc = &dimensions[dimension.index()];
            let reason = if acc.count == 0 {
                "尚未观察到该维度的独立表现"
            } else if acc.review_required {
                "该维度的独立表现之后出现了新的错误，先复核"
            } else if acc.trusted == 0 {
                "已有独立表现，但提交时间无法核对"
            } else {
                "有可核对的独立表现"
            };
            json!({
                "dimension": dimension.as_str(),
                "label": dimension.label(),
                "state": if acc.count == 0 { "not_observed" } else if acc.review_required { "conflicted" } else { "observed" },
                "independent_count": acc.count,
                "trusted_count": acc.trusted,
                "latest_evidence_id": acc.latest.as_ref().map(|(id, _)| id.clone()),
                "latest_at_ms": acc.latest.as_ref().map(|(_, at)| *at),
                "review_required": acc.review_required,
                "reason": reason,
            })
        })
        .collect::<Vec<_>>();

    let concept_json = concepts
        .values()
        .map(|acc| {
            let reason = if acc.review_required {
                acc.review_reason.clone()
            } else if !acc.latest_time_trusted {
                "最近一条证据的提交时间无法核对".to_owned()
            } else if acc.independent_count > 0 {
                "有可核对的独立表现".to_owned()
            } else {
                "尚未有独立表现".to_owned()
            };
            json!({
                "family": acc.family,
                "family_label": acc.family_label,
                "context": acc.context,
                "context_sources": acc.context_sources,
                "latest_kind": acc.latest_kind,
                "latest_at_ms": acc.latest_at,
                "time_trusted": acc.latest_time_trusted,
                "independent_count": acc.independent_count,
                "error_count": acc.error_count,
                "review_required": acc.review_required,
                "review_reason": acc.review_reason,
                "evidence_ids": acc.evidence_ids,
                "reason": reason,
            })
        })
        .collect::<Vec<_>>();

    let mut unknowns = Vec::new();
    for event in &ordered {
        let mut reasons = Vec::new();
        if event.at <= 0 {
            reasons.push(if event.kind == EvidenceKind::Incorrect {
                "错误记录的提交时间缺失或无法解析"
            } else {
                "提交时间缺失或无法解析，未计入跨日检验"
            }
            .to_owned());
        }
        if event.family.is_empty() {
            reasons.push("题目蓝图或题干无法读取，无法判断题族".to_owned());
        }
        if event.context.is_empty() {
            reasons.push("题目没有可核对的条件、对象或数值，无法判断是否为新的情境".to_owned());
        }
        if !reasons.is_empty() {
            unknowns.push(json!({
                "evidence_id": event.evidence_id,
                "question_id": event.question_key,
                "kind": kind_name(event.kind),
                "reasons": reasons,
            }));
        }
    }

    // A pair is only shown when the decision actually rests on it: the latest
    // outcome can still hold the state back (for example a hinted answer after
    // a valid pair), and the explanation must not claim a promotion the state
    // did not make.
    let pair = if basis_invalidated || decision.state != "demonstrated" {
        None
    } else {
        policy::promotion_pair(&ordered)
    };
    let held = if basis_invalidated {
        vec!["当前依据的原文已移除或更新，先核对原文".to_owned()]
    } else if decision.state == "demonstrated" {
        Vec::new()
    } else {
        policy::held_reasons(&ordered)
    };

    json!({
        "state_model_version": STATE_MODEL_VERSION,
        "rubric_version": super::rubric::RUBRIC_VERSION,
        "promotion": {
            "state": decision.state,
            "policy_version": policy::POLICY_VERSION,
            "reason": decision.reason,
            "pair": pair.map(|(first, second)| json!({
                "first_evidence_id": first.evidence_id,
                "second_evidence_id": second.evidence_id,
                "first_at_ms": first.at,
                "second_at_ms": second.at,
                "gap_ms": second.at - first.at,
                "family_changed": first.family != second.family,
                "context_changed": !first.context.is_empty() && !second.context.is_empty() && first.context != second.context,
                "situation_unknown": first.context.is_empty() || second.context.is_empty(),
                "first_family_label": first.family_label,
                "second_family_label": second.family_label,
                "first_context_sources": first.context_sources,
                "second_context_sources": second.context_sources,
            })),
            "held": held,
            "trusted_time_note": "只有能核对提交时间的记录才参与跨日判定",
        },
        "dimensions": dimension_json,
        "concepts": concept_json,
        "unknowns": unknowns,
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::learning::observation::{AnswerState, Grade, HelpState};

    fn event(kind: EvidenceKind, at: i64, family: &str, context: &str, attempt: &str, id: &str) -> ReviewEvent {
        ReviewEvent {
            kind,
            at,
            question_key: format!("q{id}"),
            attempt_id: attempt.into(),
            family: family.into(),
            family_label: family.into(),
            context: context.into(),
            context_sources: vec![context.into()],
            evidence_id: id.into(),
        }
    }

    fn observation(answer: AnswerState, help: HelpState, grade: Grade) -> Observation {
        Observation {
            question_id: "q1".into(),
            answer_state: answer,
            help_state: help,
            grade,
        }
    }

    #[test]
    fn a_high_confidence_wrong_answer_is_still_incorrect() {
        let wrong = observation(AnswerState::Submitted, HelpState::None, Grade::Incorrect);
        for confidence in [Confidence::Unknown, Confidence::Low, Confidence::Medium, Confidence::High] {
            assert_eq!(verdict(&wrong, confidence).kind, Some("incorrect"));
        }
        assert!(verdict(&wrong, Confidence::High).confidence_note().contains("错误"));
        let correct = observation(AnswerState::Submitted, HelpState::None, Grade::Correct);
        assert_eq!(verdict(&correct, Confidence::High).kind, Some("independent"));
        let helped = observation(AnswerState::Submitted, HelpState::Solution, Grade::Correct);
        assert_eq!(verdict(&helped, Confidence::High).kind, Some("assisted"));
        let blank = observation(AnswerState::Omitted, HelpState::None, Grade::Unknown);
        assert_eq!(verdict(&blank, Confidence::High).kind, None);
    }

    #[test]
    fn confidence_parsing_never_invents_a_high_value() {
        assert_eq!(confidence_of(&json!({ "confidence": "high" })), Confidence::High);
        assert_eq!(confidence_of(&json!({ "confidence": "高" })), Confidence::High);
        assert_eq!(confidence_of(&json!({ "confidence": 0.9 })), Confidence::High);
        assert_eq!(confidence_of(&json!({ "confidence": 0.5 })), Confidence::Medium);
        assert_eq!(confidence_of(&json!({ "confidence": 0.1 })), Confidence::Low);
        assert_eq!(confidence_of(&json!({ "confidence": "certainly" })), Confidence::Unknown);
        assert_eq!(confidence_of(&json!({ "confidence": { "level": "high" } })), Confidence::Unknown);
        assert_eq!(confidence_of(&json!({})), Confidence::Unknown);
    }

    #[test]
    fn dimensions_separate_recall_comprehension_and_transfer() {
        let events = vec![
            event(EvidenceKind::Independent, 1, "f1", "c1", "a1", "e1"),
            event(EvidenceKind::Independent, 2, "f2", "c1", "a2", "e2"),
            event(EvidenceKind::Independent, 3, "f3", "c2", "a3", "e3"),
        ];
        let decision = Decision { state: "developing", next_action: "independent_check", due_at: 0, reason: "test".into() };
        let vector = build_vector(&events, &decision, false);
        let count = |dimension: &str| vector["dimensions"]
            .as_array()
            .unwrap()
            .iter()
            .find(|item| item["dimension"] == dimension)
            .unwrap()["independent_count"]
            .as_i64()
            .unwrap();
        assert_eq!(count("recall"), 1);
        assert_eq!(count("comprehension"), 1);
        assert_eq!(count("transfer"), 1);
    }

    #[test]
    fn a_new_error_marks_related_independent_evidence_for_review() {
        let events = vec![
            event(EvidenceKind::Independent, 10, "f1", "c1", "a1", "e1"),
            event(EvidenceKind::Incorrect, 20, "f2", "c1", "a2", "e2"),
        ];
        let decision = Decision { state: "needs_practice", next_action: "review_source", due_at: 0, reason: "test".into() };
        let vector = build_vector(&events, &decision, false);
        let concept = &vector["concepts"][0];
        assert_eq!(concept["review_required"], json!(true));
        assert!(concept["review_reason"].as_str().unwrap().contains("复核"));
        let recall = vector["dimensions"]
            .as_array()
            .unwrap()
            .iter()
            .find(|item| item["dimension"] == "recall")
            .unwrap()
            .clone();
        assert_eq!(recall["review_required"], json!(true));
    }

    #[test]
    fn an_untimed_success_is_visible_but_never_trusted() {
        let events = vec![event(EvidenceKind::Independent, 0, "f1", "c1", "a1", "e1")];
        let decision = Decision { state: "developing", next_action: "independent_check", due_at: 0, reason: "test".into() };
        let vector = build_vector(&events, &decision, false);
        let recall = vector["dimensions"]
            .as_array()
            .unwrap()
            .iter()
            .find(|item| item["dimension"] == "recall")
            .unwrap()
            .clone();
        assert_eq!(recall["independent_count"], json!(1));
        assert_eq!(recall["trusted_count"], json!(0));
        assert_eq!(vector["concepts"][0]["time_trusted"], json!(false));
        assert_eq!(vector["unknowns"][0]["evidence_id"], json!("e1"));
        assert!(vector["unknowns"][0]["reasons"][0].as_str().unwrap().contains("时间"));
    }

    #[test]
    fn an_invalidated_basis_explains_itself_without_a_pair() {
        let events = vec![event(EvidenceKind::Independent, 10, "f1", "c1", "a1", "e1")];
        let decision = Decision { state: "not_assessed", next_action: "review_source", due_at: 0, reason: "当前依据的原文已移除或更新，先核对原文".into() };
        let vector = build_vector(&events, &decision, true);
        assert_eq!(vector["promotion"]["pair"], Value::Null);
        assert!(vector["promotion"]["held"][0].as_str().unwrap().contains("原文"));
    }

    #[test]
    fn a_held_state_never_shows_a_promotion_pair() {
        let events = vec![
            event(EvidenceKind::Independent, 10, "f1", "c1", "a1", "e1"),
            event(EvidenceKind::Independent, 20, "f2", "c2", "a2", "e2"),
        ];
        let decision = Decision { state: "not_assessed", next_action: "independent_check", due_at: 0, reason: "latest was assisted".into() };
        let vector = build_vector(&events, &decision, false);
        assert_eq!(vector["promotion"]["pair"], Value::Null, "a held state must not claim the pair");
        assert_eq!(vector["promotion"]["state"], json!("not_assessed"));
    }

    #[test]
    fn concepts_dimensions_and_pair_read_the_same_situation_basis() {
        let quote = "甲站在干燥条件下的延迟是 80 ms。";
        let first = rubric_of_question(&json!({
            "kind": "single_choice",
            "prompt": "干燥条件下甲站延迟多少毫秒？",
            "options": ["80 ms", "60 ms", "40 ms"],
            "correct_option_indexes": [0],
            "explanation": "甲站为 80 ms。",
            "hint": "看甲站。",
            "citations": [{ "source_id": "s1", "content": quote }],
        }));
        let second = rubric_of_question(&json!({
            "kind": "single_choice",
            "prompt": "请给出甲站干燥时的延迟读数。",
            "options": ["80 ms", "60 ms", "40 ms"],
            "correct_option_indexes": [0],
            "explanation": "甲站为 80 ms。",
            "hint": "看甲站。",
            "citations": [{ "source_id": "s1", "content": "甲站在干燥条件下的延迟是 80 ms" }],
        }));
        let t0 = 1_700_000_000_000i64;
        let events = vec![
            ReviewEvent {
                kind: EvidenceKind::Independent,
                at: t0,
                question_key: "q1".into(),
                attempt_id: "a1".into(),
                family: first.family.clone(),
                family_label: first.family_label.clone(),
                context: first.context.clone(),
                context_sources: first.context_sources.clone(),
                evidence_id: "e1".into(),
            },
            ReviewEvent {
                kind: EvidenceKind::Independent,
                at: t0 + 25 * policy::HOUR_MS,
                question_key: "q2".into(),
                attempt_id: "a2".into(),
                family: second.family.clone(),
                family_label: second.family_label.clone(),
                context: second.context.clone(),
                context_sources: second.context_sources.clone(),
                evidence_id: "e2".into(),
            },
        ];
        let decision = policy::evaluate(&events, t0 + 25 * policy::HOUR_MS, t0);
        assert_eq!(decision.state, "developing");
        let vector = build_vector(&events, &decision, false);
        assert_eq!(vector["promotion"]["pair"], Value::Null);
        let transfer = vector["dimensions"]
            .as_array()
            .unwrap()
            .iter()
            .find(|item| item["dimension"] == "transfer")
            .unwrap();
        assert_eq!(transfer["trusted_count"], json!(0));
        let concepts = vector["concepts"].as_array().unwrap();
        assert_eq!(concepts.len(), 2, "different prompts remain separate families");
        assert_eq!(concepts[0]["context"], concepts[1]["context"], "both concepts read the same situation basis");
    }

    fn rubric_of_question(question: &Value) -> crate::learning::rubric::QuestionRubric {
        crate::learning::rubric::rubric_of(question)
    }

    #[test]
    fn the_vector_is_deterministic_for_the_same_rows() {
        let events = vec![
            event(EvidenceKind::Independent, 10, "f1", "c1", "a1", "e1"),
            event(EvidenceKind::Assisted, 20, "f2", "c1", "a2", "e2"),
            event(EvidenceKind::Incorrect, 30, "f3", "c2", "a3", "e3"),
        ];
        let decision = Decision { state: "needs_practice", next_action: "review_source", due_at: 0, reason: "test".into() };
        assert_eq!(build_vector(&events, &decision, false), build_vector(&events, &decision, false));
    }
}
