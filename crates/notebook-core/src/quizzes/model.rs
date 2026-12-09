use crate::studio_evidence::canonical_id;
use crate::{ApiError, Result, note_origins, studio_evidence};
use serde::{Deserialize, Serialize};
use serde_json::Value;
use std::collections::{HashMap, HashSet};

pub(super) const MIN_QUESTIONS: usize = 3;
pub(super) const MAX_QUESTIONS: usize = 12;
pub(super) const MAX_CITATIONS: usize = 4;
pub(super) const MAX_QUOTE_CHARS: usize = 500;

#[derive(Clone, Copy, Debug, Deserialize, Serialize, PartialEq, Eq, PartialOrd, Ord, Hash)]
#[serde(rename_all = "snake_case")]
pub(super) enum Kind {
    SingleChoice,
    MultipleChoice,
    FillBlank,
}

#[derive(Clone, Debug, Deserialize, Serialize, PartialEq, Eq)]
#[serde(deny_unknown_fields)]
pub(super) struct Choice {
    pub(super) id: String,
    pub(super) text: String,
}

#[derive(Clone, Debug, Deserialize, Serialize, PartialEq)]
#[serde(deny_unknown_fields)]
pub(super) struct Question {
    pub(super) id: String,
    pub(super) kind: Kind,
    pub(super) prompt: String,
    pub(super) hint: String,
    pub(super) options: Vec<Choice>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub(super) correct_option_ids: Option<Vec<String>>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub(super) accepted_answers: Option<Vec<String>>,
    pub(super) explanation: String,
    pub(super) citations: Vec<Value>,
}

/// Only this shape is exposed while an attempt is being answered.
#[derive(Clone, Debug, Serialize)]
pub(super) struct PublicQuestion {
    pub(super) id: String,
    pub(super) kind: Kind,
    pub(super) prompt: String,
    pub(super) hint: String,
    pub(super) options: Vec<Choice>,
}

#[derive(Clone, Debug, Deserialize, Serialize, PartialEq, Eq)]
#[serde(deny_unknown_fields)]
pub(super) struct Answer {
    pub(super) question_id: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub(super) selected_ids: Option<Vec<String>>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub(super) text: Option<String>,
}

#[derive(Clone, Debug, Deserialize, Serialize, PartialEq)]
#[serde(deny_unknown_fields)]
pub(super) struct GradedQuestion {
    pub(super) question_id: String,
    pub(super) correct: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub(super) correct_option_ids: Option<Vec<String>>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub(super) accepted_answers: Option<Vec<String>>,
    pub(super) explanation: String,
    pub(super) citations: Vec<Value>,
}

fn normal_text(text: &str) -> String {
    text.split_whitespace()
        .collect::<Vec<_>>()
        .join(" ")
        .to_lowercase()
}

fn valid_text(text: &str, max: usize) -> bool {
    !text.trim().is_empty() && !text.contains('\0') && text.chars().count() <= max
}

// A one-letter option must not match part of a longer English word. Chinese
// text and punctuation do not require spaces around a quoted answer.
fn hint_names_answer(hint: &str, answer: &str) -> bool {
    let word = |c: char| c.is_ascii_alphanumeric() || c == '_';
    let answer = normal_text(answer);
    hint.match_indices(&answer).any(|(at, _)| {
        let start_inside_word =
            answer.starts_with(word) && hint[..at].chars().next_back().is_some_and(word);
        let end_inside_word =
            answer.ends_with(word) && hint[at + answer.len()..].chars().next().is_some_and(word);
        !start_inside_word && !end_inside_word
    })
}

fn validate_choices(question: &Question, ids: &mut HashSet<String>, hint: &str) -> Result<()> {
    let invalid = || ApiError::validation("选择题的选项或答案键无效");
    if !(2..=8).contains(&question.options.len()) || question.accepted_answers.is_some() {
        return Err(invalid());
    }
    let correct = question.correct_option_ids.as_ref().ok_or_else(invalid)?;
    let key: HashSet<_> = correct.iter().map(String::as_str).collect();
    if key.len() != correct.len()
        || match question.kind {
            Kind::SingleChoice => key.len() != 1,
            Kind::MultipleChoice => !(2..question.options.len()).contains(&key.len()),
            Kind::FillBlank => true,
        }
    {
        return Err(invalid());
    }
    let mut labels = HashSet::new();
    let mut matched = 0;
    for option in &question.options {
        if !canonical_id(&option.id)
            || !ids.insert(option.id.clone())
            || !valid_text(&option.text, 400)
            || !labels.insert(normal_text(&option.text))
        {
            return Err(invalid());
        }
        if key.contains(option.id.as_str()) {
            matched += 1;
            if hint_names_answer(hint, &option.text) {
                return Err(ApiError::validation("测验提示直接给出了正确答案"));
            }
        }
    }
    if matched != key.len() {
        return Err(invalid());
    }
    Ok(())
}

pub(super) fn validate_questions(questions: &[Question]) -> Result<()> {
    if !(MIN_QUESTIONS..=MAX_QUESTIONS).contains(&questions.len()) {
        return Err(ApiError::validation("每份测验须有 3 至 12 道题"));
    }
    let mut ids = HashSet::new();
    let mut prompts = HashSet::new();
    for q in questions {
        if !canonical_id(&q.id)
            || !ids.insert(q.id.clone())
            || !valid_text(&q.prompt, 1200)
            || !prompts.insert(normal_text(&q.prompt))
            || !valid_text(&q.hint, 500)
            || !valid_text(&q.explanation, 2000)
        {
            return Err(ApiError::validation("测验题目标识、题干、提示或解析无效"));
        }
        let hint = normal_text(&q.hint);
        if q.kind == Kind::FillBlank {
            let aliases = q
                .accepted_answers
                .as_ref()
                .filter(|items| (1..=12).contains(&items.len()))
                .ok_or_else(|| ApiError::validation("填空题缺少有效的可接受答案"))?;
            let mut seen = HashSet::new();
            if !q.options.is_empty()
                || q.correct_option_ids.is_some()
                || aliases.iter().any(|s| {
                    !valid_text(s, 500)
                        || !seen.insert(normal_text(s))
                        || hint_names_answer(&hint, s)
                })
            {
                return Err(ApiError::validation(
                    "填空题答案重复、类型不符或已出现在提示中",
                ));
            }
        } else {
            validate_choices(q, &mut ids, &hint)?;
        }
        if !(1..=MAX_CITATIONS).contains(&q.citations.len()) {
            return Err(ApiError::validation(
                "每道题须有 1 至 4 条支持解析的来源引用",
            ));
        }
        note_origins::validate_snapshots(&q.citations)?;
        for (i, cite) in q.citations.iter().enumerate() {
            studio_evidence::validate_citation(cite, i + 1, MAX_QUOTE_CHARS)?;
        }
    }
    Ok(())
}

pub(super) fn public_questions(questions: &[Question]) -> Vec<PublicQuestion> {
    questions
        .iter()
        .map(|q| PublicQuestion {
            id: q.id.clone(),
            kind: q.kind,
            prompt: q.prompt.clone(),
            hint: q.hint.clone(),
            options: q.options.clone(),
        })
        .collect()
}

/// Unanswered questions are represented by omission. Questions and selections
/// follow the revision order, so replaying an equivalent submission is stable.
pub(super) fn normalize_answers(
    questions: &[Question],
    answers: Vec<Answer>,
) -> Result<Vec<Answer>> {
    if answers.len() > questions.len() {
        return Err(ApiError::validation("作答题目数量超出本次测验"));
    }
    let mut supplied = HashMap::new();
    for answer in answers {
        if supplied
            .insert(answer.question_id.clone(), answer)
            .is_some()
        {
            return Err(ApiError::validation("同一道题不能提交两次答案"));
        }
    }
    let mut normalized = Vec::new();
    for q in questions {
        let Some(mut answer) = supplied.remove(&q.id) else {
            continue;
        };
        match (q.kind, answer.selected_ids.take(), answer.text.take()) {
            (Kind::FillBlank, None, Some(text)) => {
                if text.contains('\0') || text.chars().count() > 500 {
                    return Err(ApiError::validation("填空作答过长或含无效字符"));
                }
                let text = normal_text(&text);
                if text.is_empty() {
                    continue;
                }
                answer.text = Some(text);
            }
            (Kind::SingleChoice | Kind::MultipleChoice, Some(ids), None) => {
                if ids.is_empty() {
                    continue;
                }
                if ids.len() > q.options.len() {
                    return Err(ApiError::validation("作答选项数量超出本题范围"));
                }
                let picked: HashSet<_> = ids.iter().collect();
                let ordered: Vec<_> = q
                    .options
                    .iter()
                    .filter(|o| picked.contains(&o.id))
                    .map(|o| o.id.clone())
                    .collect();
                if picked.len() != ids.len()
                    || ordered.len() != ids.len()
                    || (q.kind == Kind::SingleChoice && ids.len() != 1)
                {
                    return Err(ApiError::validation(
                        "作答含重复选项、其他题的选项或多选了单选题",
                    ));
                }
                answer.selected_ids = Some(ordered);
            }
            _ => return Err(ApiError::validation("提交的答案格式与题型不符")),
        }
        normalized.push(answer);
    }
    if !supplied.is_empty() {
        return Err(ApiError::validation("提交的题目不属于本次测验"));
    }
    Ok(normalized)
}

pub(super) fn grade(questions: &[Question], answers: &[Answer]) -> Result<Vec<GradedQuestion>> {
    let answers = normalize_answers(questions, answers.to_vec())?;
    Ok(questions
        .iter()
        .map(|q| {
            let given = answers.iter().find(|answer| answer.question_id == q.id);
            let correct = given.is_some_and(|answer| match q.kind {
                Kind::FillBlank => q
                    .accepted_answers
                    .iter()
                    .flatten()
                    .any(|s| answer.text.as_deref() == Some(normal_text(s).as_str())),
                Kind::SingleChoice | Kind::MultipleChoice => q
                    .correct_option_ids
                    .as_ref()
                    .zip(answer.selected_ids.as_ref())
                    .is_some_and(|(key, selected)| {
                        key.len() == selected.len() && key.iter().all(|id| selected.contains(id))
                    }),
            });
            GradedQuestion {
                question_id: q.id.clone(),
                correct,
                correct_option_ids: q.correct_option_ids.clone(),
                accepted_answers: q.accepted_answers.clone(),
                explanation: q.explanation.clone(),
                citations: q.citations.clone(),
            }
        })
        .collect())
}
