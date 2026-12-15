//! The explainable review policy.
//!
//! A pure function over ordered evidence events plus an explicit clock. The
//! same events, policy version and time always produce the same decision, and
//! the reason string is what the UI shows. This is a first product rule set,
//! not a measured mastery probability.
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

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct ReviewEvent {
    pub kind: EvidenceKind,
    pub at: i64,
    pub question_key: String,
    pub attempt_id: String,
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

/// Evaluate one objective's evidence. `now` is the clock the caller supplies;
/// nothing here reads the wall clock. `anchor` is a stable server time (the
/// objective revision's creation time) used when the evidence set carries no
/// usable timestamp, so a data-less decision cannot drift with the read clock.
pub fn evaluate(events: &[ReviewEvent], now: i64, anchor: i64) -> Decision {
    let mut ordered = events.to_vec();
    // A total order keeps repeated evaluation byte-identical even for ties: the
    // submission time first, then the outcome severity, and only then the
    // stable row identity. Two answers from one submission can never let a
    // random question id decide the conclusion.
    ordered.sort_by(|one, two| {
        (one.at, severity(one.kind), &one.question_key, &one.attempt_id)
            .cmp(&(two.at, severity(two.kind), &two.question_key, &two.attempt_id))
    });
    let answering = ordered
        .iter()
        .filter(|event| matches!(event.kind, EvidenceKind::Independent | EvidenceKind::Assisted | EvidenceKind::Unknown | EvidenceKind::Incorrect))
        .cloned()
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
    let latest = answering.last().expect("non-empty");
    match latest.kind {
        EvidenceKind::Incorrect => decision("needs_practice", "review_source", 1, stable_anchor(latest.at, anchor), now, "最近一次有效作答错误，先回原文复习"),
        EvidenceKind::Assisted | EvidenceKind::Unknown => decision(
            "not_assessed",
            "independent_check",
            1,
            stable_anchor(latest.at, anchor),
            now,
            "有提示或旧记录的答对不构成独立通过，建议重新独立检验",
        ),
        EvidenceKind::Independent => {
            let independents = answering.iter().filter(|event| event.kind == EvidenceKind::Independent).collect::<Vec<_>>();
            let mut demonstrated = false;
            for (index, first) in independents.iter().enumerate() {
                for second in independents.iter().skip(index + 1) {
                    let no_newer_error = answering
                        .iter()
                        .all(|later| later.at <= second.at || later.kind != EvidenceKind::Incorrect);
                    if first.question_key != second.question_key
                        && first.attempt_id != second.attempt_id
                        && second.at - first.at >= DAY_MS
                        && no_newer_error
                    {
                        demonstrated = true;
                        break;
                    }
                }
                if demonstrated {
                    break;
                }
            }
            if demonstrated {
                decision(
                    "demonstrated",
                    "review",
                    7,
                    stable_anchor(independents.last().map(|event| event.at).unwrap_or(latest.at), anchor),
                    now,
                    "两次不同题、不同作答且间隔至少 24 小时的独立正确，之后没有新的错误",
                )
            } else {
                decision(
                    "developing",
                    "independent_check",
                    3,
                    stable_anchor(independents.last().map(|event| event.at).unwrap_or(latest.at), anchor),
                    now,
                    if independents.len() >= 2 {
                        "独立正确尚未满足两次检验的条件（需不同题、不同作答、间隔至少 24 小时）"
                    } else {
                        "已有一次独立正确，等待第二次独立检验"
                    },
                )
            }
        }
        _ => unreachable!("answering events only"),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn event(kind: EvidenceKind, at: i64, question: &str, attempt: &str) -> ReviewEvent {
        ReviewEvent { kind, at, question_key: question.into(), attempt_id: attempt.into() }
    }

    const T0: i64 = 1_700_000_000_000;

    #[test]
    fn reading_or_self_rating_alone_is_not_assessed() {
        for events in [
            vec![event(EvidenceKind::ReadingDone, T0, "", "")],
            vec![event(EvidenceKind::SelfRated, T0, "", "")],
            vec![event(EvidenceKind::ReadingDone, T0, "", ""), event(EvidenceKind::SelfRated, T0, "", "")],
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
            let decision = evaluate(&[event(kind, T0, "q1", "a1")], T0, T0);
            assert_eq!(decision.state, "not_assessed");
            assert_eq!(decision.due_at, T0 + DAY_MS);
        }
    }

    #[test]
    fn a_latest_error_needs_practice() {
        let events = vec![
            event(EvidenceKind::Independent, T0, "q1", "a1"),
            event(EvidenceKind::Incorrect, T0 + DAY_MS, "q2", "a2"),
        ];
        let decision = evaluate(&events, T0 + 2 * DAY_MS, T0);
        assert_eq!(decision.state, "needs_practice");
        assert_eq!(decision.next_action, "review_source");
        assert_eq!(decision.due_at, T0 + 2 * DAY_MS, "one day after the error itself");
    }

    #[test]
    fn one_independent_correct_is_developing() {
        let decision = evaluate(&[event(EvidenceKind::Independent, T0, "q1", "a1")], T0, T0);
        assert_eq!(decision.state, "developing");
        assert_eq!(decision.due_at, T0 + 3 * DAY_MS);
    }

    #[test]
    fn two_independent_corrects_need_different_questions_attempts_and_24_hours() {
        let pair = |first_at, first_q, first_a, second_at, second_q, second_a| {
            vec![
                event(EvidenceKind::Independent, first_at, first_q, first_a),
                event(EvidenceKind::Independent, second_at, second_q, second_a),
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
        events.push(event(EvidenceKind::Incorrect, T0 + 2 * DAY_MS, "q3", "a3"));
        assert_eq!(evaluate(&events, T0 + 2 * DAY_MS, T0).state, "needs_practice");
    }

    #[test]
    fn one_submission_with_a_correct_and_a_wrong_question_never_lets_the_id_decide() {
        // Both answers share one submission timestamp. Whichever question id
        // sorts first, an error must outweigh the correct answer from the same
        // submission, so the decision cannot follow a random UUID order.
        let wrong_first = vec![
            event(EvidenceKind::Incorrect, T0, "00000000-0000-0000-0000-000000000000", "a1"),
            event(EvidenceKind::Independent, T0, "ffffffff-ffff-ffff-ffff-ffffffffffff", "a1"),
        ];
        let correct_first = vec![
            event(EvidenceKind::Incorrect, T0, "ffffffff-ffff-ffff-ffff-ffffffffffff", "a1"),
            event(EvidenceKind::Independent, T0, "00000000-0000-0000-0000-000000000000", "a1"),
        ];
        let decided = evaluate(&wrong_first, T0, T0);
        assert_eq!(decided.state, "needs_practice");
        assert_eq!(decided.next_action, "review_source");
        assert_eq!(evaluate(&correct_first, T0, T0), decided, "the decision depends only on the event set");
    }

    #[test]
    fn repeated_evaluation_is_identical() {
        let events = vec![
            event(EvidenceKind::ReadingDone, T0, "", ""),
            event(EvidenceKind::Assisted, T0 + HOUR_MS, "q1", "a1"),
            event(EvidenceKind::Independent, T0 + DAY_MS, "q2", "a2"),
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
