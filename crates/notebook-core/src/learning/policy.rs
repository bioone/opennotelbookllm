//! The explainable review policy.
//!
//! A pure function over ordered evidence events plus an explicit clock. The
//! same events, policy version and time always produce the same decision, and
//! the reason string is what the UI shows. This is a first product rule set,
//! not a measured mastery probability.
//!
//! R4-T14 hardens the promotion rule on top of the R3-T19 contract:
//!
//! * a promotion needs two independent corrects on different attempts and
//!   **different question families** (a regenerated question under a new id is
//!   the same family), at least 24 hours apart, and **both after the last valid
//!   error**;
//! * an event whose submission time cannot be read is untrusted: it stays
//!   visible and is never used to prove a day boundary or a retained pass;
//! * an untimed error is counter-evidence whose order is unknown: it blocks a
//!   promotion instead of being silently sorted away.
//!
//! The review-queue contract version stays 1 because the stored decisions and
//! the R3-T19 contract tests read it; the stricter model is versioned separately
//! as `state_v2::STATE_MODEL_VERSION` and exposed with the v2 evidence vector.
pub const POLICY_VERSION: i64 = 1;
pub const HOUR_MS: i64 = 3_600_000;
pub const DAY_MS: i64 = 24 * HOUR_MS;

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum EvidenceKind {
    ReadingDone,
    SelfRated,
    Independent,
    Assisted,
    Unknown,
    Incorrect,
}

/// How much weight an answer carries when several evidence rows share one
/// submission instant: the weakest outcome governs the decision, so an error
/// outweighs an aided or an independent correct from the same submission. The
/// order is fixed by the kind, never derived from an id.
pub(crate) fn severity(kind: EvidenceKind) -> i64 {
    match kind {
        EvidenceKind::ReadingDone => 0,
        EvidenceKind::SelfRated => 1,
        EvidenceKind::Independent => 2,
        EvidenceKind::Assisted => 3,
        EvidenceKind::Unknown => 4,
        EvidenceKind::Incorrect => 5,
    }
}

/// One current evidence row as the policy sees it. `at` is the committed
/// submission time in milliseconds; `0` means the time is unknown and the row
/// is untrusted. `family` and `context` are the stable keys derived from the
/// question blueprint (`rubric.rs`), empty when they cannot be read.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct ReviewEvent {
    pub kind: EvidenceKind,
    pub at: i64,
    pub question_key: String,
    pub attempt_id: String,
    pub family: String,
    pub family_label: String,
    pub context: String,
    pub context_sources: Vec<String>,
    pub evidence_id: String,
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Decision {
    pub state: &'static str,
    pub next_action: &'static str,
    pub due_at: i64,
    pub reason: String,
}

fn decision(state: &'static str, next_action: &'static str, due_in_days: i64, anchor: i64, now: i64, reason: impl Into<String>) -> Decision {
    // The due date is anchored to the evidence (or to the stable objective
    // revision timestamp the caller supplies), never to the read time, so
    // repeated evaluation of the same events stays byte-identical.
    let base = if anchor > 0 { anchor } else { now };
    Decision {
        state,
        next_action,
        due_at: base + due_in_days * DAY_MS,
        reason: reason.into(),
    }
}

/// A stable anchor for a decision: the datable event when it has one, the
/// caller's objective revision time otherwise. A missing timestamp must never
/// fall back to the read clock, or repeated reads would drift.
fn stable_anchor(event_at: i64, fallback: i64) -> i64 {
    if event_at > 0 {
        event_at
    } else {
        fallback
    }
}

/// The total order both the decision and every explanation use: submission
/// time, then outcome severity, then the stable family/question/attempt keys.
/// Two answers from one submission can never let a random question id decide
/// the conclusion.
pub(crate) fn order_events(events: &[ReviewEvent]) -> Vec<ReviewEvent> {
    let mut ordered = events.to_vec();
    ordered.sort_by(|one, two| {
        (one.at, severity(one.kind), &one.family, &one.question_key, &one.attempt_id)
            .cmp(&(two.at, severity(two.kind), &two.family, &two.question_key, &two.attempt_id))
    });
    ordered
}

fn last_timed_error_at(events: &[ReviewEvent]) -> i64 {
    events
        .iter()
        .filter(|event| event.kind == EvidenceKind::Incorrect && event.at > 0)
        .map(|event| event.at)
        .max()
        .unwrap_or(0)
}

/// The exact two events that justify a promotion, if any. One rule, shared by
/// the decision and by the explanation panel, so a "demonstrated" state can
/// always name the rows it rests on:
///
///   different attempts, different known families, **different situations**, at
///   least 24 hours apart, and both strictly after the last timed error. An
///   untimed error is unknowable counter-evidence and blocks every promotion.
///
/// `context` carries the task situation derived by `rubric.rs` from conditions,
/// entities, rounds and values, not the citation boundary: re-punctuating a
/// quote, citing one more sentence of the same record or paraphrasing the same
/// task is one situation and can at most count as consolidation (巩固), never a
/// second independent check.
pub(crate) fn promotion_pair(events: &[ReviewEvent]) -> Option<(&ReviewEvent, &ReviewEvent)> {
    if events.iter().any(|event| event.kind == EvidenceKind::Incorrect && event.at <= 0) {
        return None;
    }
    let last_error = last_timed_error_at(events);
    let independents = events
        .iter()
        .filter(|event| event.kind == EvidenceKind::Independent)
        .collect::<Vec<_>>();
    for (index, first) in independents.iter().enumerate() {
        for second in independents.iter().skip(index + 1) {
            if first.at <= 0 || second.at <= 0 || second.at - first.at < DAY_MS {
                continue;
            }
            if first.attempt_id == second.attempt_id {
                continue;
            }
            if first.family.is_empty() || second.family.is_empty() || first.family == second.family {
                continue;
            }
            if first.context.is_empty() || second.context.is_empty() || first.context == second.context {
                continue;
            }
            if first.at <= last_error || second.at <= last_error {
                continue;
            }
            return Some((first, second));
        }
    }
    None
}

/// Why a pair of independent corrects did not become a promotion. Ordered from
/// the most specific block to the general "not enough evidence" statement, and
/// written so the UI can show the learner what is missing.
pub(crate) fn held_reasons(events: &[ReviewEvent]) -> Vec<String> {
    let independents = events
        .iter()
        .filter(|event| event.kind == EvidenceKind::Independent)
        .collect::<Vec<_>>();
    if independents.is_empty() {
        return vec!["还没有独立作答".to_owned()];
    }
    let last_error = last_timed_error_at(events);
    let after = |at: i64| at > last_error;
    let mut same_family_pair = false;
    let mut same_context_pair = false;
    let mut same_attempt_pair = false;
    let mut short_gap_pair = false;
    let mut predates_error_pair = false;
    for (index, first) in independents.iter().enumerate() {
        for second in independents.iter().skip(index + 1) {
            if first.at <= 0 || second.at <= 0 || first.family.is_empty() || second.family.is_empty() {
                continue;
            }
            let long_enough = second.at - first.at >= DAY_MS;
            if first.family == second.family {
                if first.attempt_id != second.attempt_id && long_enough && after(first.at) && after(second.at) {
                    same_family_pair = true;
                }
                continue;
            }
            if first.context.is_empty()
                || second.context.is_empty()
                || first.context == second.context
            {
                if first.attempt_id != second.attempt_id && long_enough && after(first.at) && after(second.at) {
                    same_context_pair = true;
                }
                continue;
            }
            if first.attempt_id == second.attempt_id {
                if long_enough && after(first.at) && after(second.at) {
                    same_attempt_pair = true;
                }
                continue;
            }
            if !long_enough {
                if after(first.at) && after(second.at) {
                    short_gap_pair = true;
                }
                continue;
            }
            if !after(first.at) || !after(second.at) {
                predates_error_pair = true;
            }
        }
    }
    let mut reasons = Vec::new();
    if independents.iter().any(|event| event.at <= 0) {
        reasons.push("有独立正确的提交时间无法核对，未计入跨日检验".to_owned());
    }
    if independents.iter().any(|event| event.family.is_empty()) {
        reasons.push("有独立正确无法识别题族，不能算作新的检验".to_owned());
    }
    if same_family_pair {
        reasons.push("两次独立正确的题干相同（题目 ID 变化），属于同一题族，不算新的检验或情境迁移".to_owned());
    }
    if same_context_pair {
        reasons.push("两次独立正确仍落在同一任务条件与同一份引文原文上，换标点、换问法或重复原文只算巩固，不产生新的检验；请明确新增的条件或不同的判断".to_owned());
    }
    if predates_error_pair {
        reasons.push("最近一次错误之后的独立表现还不足两次".to_owned());
    }
    if same_attempt_pair {
        reasons.push("同一次作答里的两题不算两次独立检验".to_owned());
    }
    if short_gap_pair {
        reasons.push("两次独立正确间隔不足 24 小时".to_owned());
    }
    if reasons.is_empty() {
        if independents.len() >= 2 {
            reasons.push("独立正确尚未满足两次检验的条件（需不同题族、不同情境、不同作答、间隔至少 24 小时）".to_owned());
        } else {
            reasons.push("已有一次独立正确，等待第二次独立检验".to_owned());
        }
    }
    reasons
}

/// Evaluate one objective's evidence. `now` is the clock the caller supplies;
/// nothing here reads the wall clock. `anchor` is a stable server time (the
/// objective revision's creation time) used when the evidence set carries no
/// usable timestamp, so a data-less decision cannot drift with the read clock.
pub fn evaluate(events: &[ReviewEvent], now: i64, anchor: i64) -> Decision {
    let ordered = order_events(events);
    let answering = ordered
        .iter()
        .filter(|event| matches!(event.kind, EvidenceKind::Independent | EvidenceKind::Assisted | EvidenceKind::Unknown | EvidenceKind::Incorrect))
        .collect::<Vec<_>>();
    if answering.is_empty() {
        let event_anchor = ordered.iter().map(|event| event.at).max().unwrap_or(0);
        let stable = stable_anchor(event_anchor, anchor);
        let has_reading = ordered.iter().any(|event| matches!(event.kind, EvidenceKind::ReadingDone | EvidenceKind::SelfRated));
        return decision(
            "not_assessed",
            "independent_check",
            0,
            stable,
            now,
            if has_reading {
                "只有阅读或自评，还没有独立作答"
            } else {
                "还没有作答记录"
            },
        );
    }
    let untimed_error = answering
        .iter()
        .any(|event| event.kind == EvidenceKind::Incorrect && event.at <= 0);
    let timed = answering
        .iter()
        .filter(|event| event.at > 0)
        .copied()
        .collect::<Vec<_>>();
    if timed.is_empty() {
        // Nothing datable: an untimed error stays counter-evidence, an untimed
        // correct answer can never prove that a day passed.
        return if untimed_error {
            decision(
                "needs_practice",
                "review_source",
                1,
                stable_anchor(0, anchor),
                now,
                "有错误记录的提交时间无法核对，先回原文复习",
            )
        } else if answering.iter().any(|event| event.kind == EvidenceKind::Independent) {
            decision(
                "developing",
                "independent_check",
                3,
                stable_anchor(0, anchor),
                now,
                "独立正确的提交时间无法核对，不能证明跨日保持",
            )
        } else {
            decision(
                "not_assessed",
                "independent_check",
                1,
                stable_anchor(0, anchor),
                now,
                "最近记录缺少可核对的提交时间",
            )
        };
    }
    let latest = timed.last().expect("non-empty");
    match latest.kind {
        EvidenceKind::Incorrect => decision("needs_practice", "review_source", 1, stable_anchor(latest.at, anchor), now, "最近一次有效作答错误，先回原文复习"),
        EvidenceKind::Assisted | EvidenceKind::Unknown => decision(
            "not_assessed",
            "independent_check",
            1,
            stable_anchor(latest.at, anchor),
            now,
            if untimed_error {
                "有提示或旧记录的答对不构成独立通过；另有一条错误记录的时间无法核对，建议重新独立检验"
            } else {
                "有提示或旧记录的答对不构成独立通过，建议重新独立检验"
            },
        ),
        EvidenceKind::Independent => {
            if untimed_error {
                return decision(
                    "needs_practice",
                    "review_source",
                    1,
                    stable_anchor(latest.at, anchor),
                    now,
                    "存在一条提交时间无法核对的错误记录，无法确认是否已被后续表现覆盖，先回原文复习",
                );
            }
            if let Some((first, second)) = promotion_pair(&ordered) {
                let context_note = if first.context.is_empty() || second.context.is_empty() {
                    "情境未能完全核对"
                } else if first.context_sources == second.context_sources {
                    "同一资料、新的任务情境"
                } else {
                    "跨情境"
                };
                let days = (second.at - first.at) / DAY_MS;
                return decision(
                    "demonstrated",
                    "review",
                    7,
                    stable_anchor(second.at, anchor),
                    now,
                    format!("两次不同题族、不同作答的独立正确，间隔至少 24 小时（{days} 天，{context_note}），且都发生在最近一次错误之后"),
                );
            }
            let reasons = held_reasons(&ordered);
            let reason = if reasons.is_empty() {
                "已有一次独立正确，等待第二次独立检验".to_owned()
            } else {
                reasons.join("；")
            };
            decision("developing", "independent_check", 3, stable_anchor(latest.at, anchor), now, reason)
        }
        _ => unreachable!("answering events only"),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn event(kind: EvidenceKind, at: i64, question: &str, attempt: &str, family: &str, context: &str) -> ReviewEvent {
        ReviewEvent {
            kind,
            at,
            question_key: question.into(),
            attempt_id: attempt.into(),
            family: family.into(),
            family_label: family.into(),
            context: context.into(),
            context_sources: Vec::new(),
            evidence_id: format!("{attempt}:{question}"),
        }
    }

    const T0: i64 = 1_700_000_000_000;

    #[test]
    fn reading_or_self_rating_alone_is_not_assessed() {
        for events in [
            vec![event(EvidenceKind::ReadingDone, T0, "", "", "", "")],
            vec![event(EvidenceKind::SelfRated, T0, "", "", "", "")],
            vec![
                event(EvidenceKind::ReadingDone, T0, "", "", "", ""),
                event(EvidenceKind::SelfRated, T0, "", "", "", ""),
            ],
        ] {
            let decision = evaluate(&events, T0, T0);
            assert_eq!(decision.state, "not_assessed");
            assert_eq!(decision.next_action, "independent_check");
            assert!(decision.reason.contains("阅读"));
        }
    }

    #[test]
    fn aided_correct_answers_never_count_as_independent() {
        for kind in [EvidenceKind::Assisted, EvidenceKind::Unknown] {
            let decision = evaluate(&[event(kind, T0, "q1", "a1", "f1", "c1")], T0, T0);
            assert_eq!(decision.state, "not_assessed");
            assert_eq!(decision.due_at, T0 + DAY_MS);
        }
    }

    #[test]
    fn a_latest_error_needs_practice() {
        let events = vec![
            event(EvidenceKind::Independent, T0, "q1", "a1", "f1", "c1"),
            event(EvidenceKind::Incorrect, T0 + DAY_MS, "q2", "a2", "f2", "c1"),
        ];
        let decision = evaluate(&events, T0 + 2 * DAY_MS, T0);
        assert_eq!(decision.state, "needs_practice");
        assert_eq!(decision.next_action, "review_source");
        assert_eq!(decision.due_at, T0 + 2 * DAY_MS, "one day after the error itself");
    }

    #[test]
    fn one_independent_correct_is_developing() {
        let decision = evaluate(&[event(EvidenceKind::Independent, T0, "q1", "a1", "f1", "c1")], T0, T0);
        assert_eq!(decision.state, "developing");
        assert_eq!(decision.due_at, T0 + 3 * DAY_MS);
    }

    #[test]
    fn two_independent_corrects_need_different_questions_attempts_contexts_and_24_hours() {
        let pair = |first_at, first_q, first_a, second_at, second_q, second_a| {
            vec![
                event(EvidenceKind::Independent, first_at, first_q, first_a, first_q, "c1"),
                event(EvidenceKind::Independent, second_at, second_q, second_a, second_q, "c2"),
            ]
        };
        // 23:59:59.999 is still short of a full day; exactly 24:00:00.000 passes.
        assert_eq!(evaluate(&pair(T0, "q1", "a1", T0 + 23 * HOUR_MS + 59 * 60_000 + 59_000, "q2", "a2"), T0, T0).state, "developing");
        assert_eq!(evaluate(&pair(T0, "q1", "a1", T0 + DAY_MS - 1, "q2", "a2"), T0, T0).state, "developing");
        assert_eq!(evaluate(&pair(T0, "q1", "a1", T0 + DAY_MS, "q2", "a2"), T0, T0).state, "demonstrated");
        // Same question re-submitted or the same attempt's two questions do not count.
        assert_eq!(evaluate(&pair(T0, "q1", "a1", T0 + DAY_MS, "q1", "a2"), T0, T0).state, "developing");
        assert_eq!(evaluate(&pair(T0, "q1", "a1", T0 + DAY_MS, "q2", "a1"), T0, T0).state, "developing");
        // A newer valid error supersedes the pair.
        let mut events = pair(T0, "q1", "a1", T0 + DAY_MS, "q2", "a2");
        events.push(event(EvidenceKind::Incorrect, T0 + 2 * DAY_MS, "q3", "a3", "f3", "c1"));
        assert_eq!(evaluate(&events, T0 + 2 * DAY_MS, T0).state, "needs_practice");
    }

    #[test]
    fn a_rewritten_question_about_the_same_record_never_promotes() {
        // The same cited record under a different prompt is a new family but
        // the same context: rephrasing one record must not create a second
        // independent check, however far apart the two answers are.
        let events = vec![
            event(EvidenceKind::Independent, T0, "family-a", "a1", "family-a", "same-record"),
            event(EvidenceKind::Independent, T0 + 25 * HOUR_MS, "family-b", "a2", "family-b", "same-record"),
        ];
        let decision = evaluate(&events, T0 + 25 * HOUR_MS, T0);
        assert_eq!(decision.state, "developing");
        assert_eq!(promotion_pair(&events), None);
        assert!(
            decision.reason.contains("原文"),
            "the hold names the shared record: {}",
            decision.reason
        );
    }

    #[test]
    fn a_new_id_on_the_same_prompt_is_not_a_second_family() {
        let events = vec![
            event(EvidenceKind::Independent, T0, "q1", "a1", "same-family", "c1"),
            event(EvidenceKind::Independent, T0 + DAY_MS, "q1-rewritten", "a2", "same-family", "c1"),
        ];
        let decision = evaluate(&events, T0 + DAY_MS, T0);
        assert_eq!(decision.state, "developing", "a regenerated question is still one check");
        assert!(decision.reason.contains("题族"), "the reason names the block: {}", decision.reason);
        assert_eq!(promotion_pair(&events), None);
    }

    #[test]
    fn a_success_before_the_last_error_never_pairs_with_a_later_one() {
        let events = vec![
            event(EvidenceKind::Independent, T0, "q1", "a1", "f1", "c1"),
            event(EvidenceKind::Incorrect, T0 + HOUR_MS, "q2", "a2", "f2", "c1"),
            event(EvidenceKind::Independent, T0 + 26 * HOUR_MS, "q3", "a3", "f3", "c2"),
        ];
        let decision = evaluate(&events, T0 + 26 * HOUR_MS, T0);
        assert_eq!(decision.state, "developing");
        assert!(decision.reason.contains("错误"), "the held reason names the error: {}", decision.reason);
        assert_eq!(promotion_pair(&events), None);
    }

    #[test]
    fn an_untimed_record_can_never_prove_a_day_boundary() {
        let events = vec![
            event(EvidenceKind::Independent, 0, "q1", "a1", "f1", "c1"),
            event(EvidenceKind::Independent, T0 + DAY_MS, "q2", "a2", "f2", "c2"),
        ];
        let decision = evaluate(&events, T0 + DAY_MS, T0);
        assert_eq!(decision.state, "developing");
        assert!(decision.reason.contains("时间"));
        assert_eq!(promotion_pair(&events), None);
    }

    #[test]
    fn an_untimed_error_blocks_a_promotion_and_is_never_sorted_away() {
        let events = vec![
            event(EvidenceKind::Independent, T0, "q1", "a1", "f1", "c1"),
            event(EvidenceKind::Independent, T0 + 2 * DAY_MS, "q2", "a2", "f2", "c2"),
            event(EvidenceKind::Incorrect, 0, "q3", "a3", "f3", "c1"),
        ];
        let decision = evaluate(&events, T0 + 2 * DAY_MS, T0);
        assert_eq!(decision.state, "needs_practice", "an error with an unknown time must not vanish");
        assert_eq!(promotion_pair(&events), None);
    }

    #[test]
    fn the_promotion_pair_names_the_exact_two_events() {
        let first = event(EvidenceKind::Independent, T0, "q1", "a1", "f1", "c1");
        let second = event(EvidenceKind::Independent, T0 + 25 * HOUR_MS, "q2", "a2", "f2", "c2");
        let events = vec![first.clone(), second.clone()];
        let (one, two) = promotion_pair(&events).expect("the pair qualifies");
        assert_eq!(one.evidence_id, first.evidence_id);
        assert_eq!(two.evidence_id, second.evidence_id);
    }

    #[test]
    fn one_submission_with_a_correct_and_a_wrong_question_never_lets_the_id_decide() {
        // Both answers share one submission timestamp. Whichever question id
        // sorts first, an error must outweigh the correct answer from the same
        // submission, so the decision cannot follow a random UUID order.
        let wrong_first = vec![
            event(EvidenceKind::Incorrect, T0, "00000000-0000-0000-0000-000000000000", "a1", "f1", "c1"),
            event(EvidenceKind::Independent, T0, "ffffffff-ffff-ffff-ffff-ffffffffffff", "a1", "f2", "c1"),
        ];
        let correct_first = vec![
            event(EvidenceKind::Incorrect, T0, "ffffffff-ffff-ffff-ffff-ffffffffffff", "a1", "f1", "c1"),
            event(EvidenceKind::Independent, T0, "00000000-0000-0000-0000-000000000000", "a1", "f2", "c1"),
        ];
        let decided = evaluate(&wrong_first, T0, T0);
        assert_eq!(decided.state, "needs_practice");
        assert_eq!(decided.next_action, "review_source");
        assert_eq!(evaluate(&correct_first, T0, T0), decided, "the decision depends only on the event set");
    }

    #[test]
    fn repeated_evaluation_is_identical() {
        let events = vec![
            event(EvidenceKind::ReadingDone, T0, "", "", "", ""),
            event(EvidenceKind::Assisted, T0 + HOUR_MS, "q1", "a1", "f1", "c1"),
            event(EvidenceKind::Independent, T0 + DAY_MS, "q2", "a2", "f2", "c2"),
        ];
        assert_eq!(evaluate(&events, T0 + 2 * DAY_MS, T0), evaluate(&events, T0 + 2 * DAY_MS, T0));
    }

    #[test]
    fn an_empty_evidence_set_uses_the_supplied_anchor_not_the_clock() {
        let decision = evaluate(&[], T0 + 100 * DAY_MS, T0);
        assert_eq!(decision.state, "not_assessed");
        assert_eq!(decision.next_action, "independent_check");
        assert_eq!(decision.due_at, T0, "the due date must not follow the caller's clock");
        let other = evaluate(&[], T0 + 200 * DAY_MS, T0);
        assert_eq!(decision, other, "both reads with the same anchor agree byte for byte");
    }
}
