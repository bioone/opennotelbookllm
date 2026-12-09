use crate::{ApiError, Result, note_origins, studio_evidence};
use serde::{Deserialize, Serialize};
use serde_json::Value;
use std::collections::HashSet;

pub(super) const MIN_CHAPTERS: usize = 2;
pub(super) const MAX_CHAPTERS: usize = 6;
pub(super) const MAX_CITATIONS: usize = 4;
pub(super) const MAX_QUOTE_CHARS: usize = 500;

#[derive(Clone, Copy, Debug, Deserialize, Serialize, PartialEq, Eq, Hash)]
#[serde(rename_all = "snake_case")]
pub(super) enum ActivityKind {
    MindMap,
    Flashcards,
    Quiz,
}

/// Generated chapters only suggest activity kinds. Embedding a specific
/// artifact is a separate user action.
#[derive(Clone, Debug, Deserialize, Serialize, PartialEq, Eq)]
#[serde(deny_unknown_fields)]
pub(super) struct Chapter {
    pub(super) id: String,
    pub(super) title: String,
    pub(super) body: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub(super) question: Option<String>,
    pub(super) citations: Vec<Value>,
    pub(super) recommended: Vec<ActivityKind>,
}

fn valid_text(text: &str, limit: usize, multiline: bool) -> bool {
    !text.trim().is_empty()
        && text.chars().count() <= limit
        && !text
            .chars()
            .any(|ch| ch.is_control() && !(multiline && matches!(ch, '\n' | '\t' | '\r')))
}

pub(super) fn validate_chapters(chapters: &[Chapter]) -> Result<()> {
    if !(MIN_CHAPTERS..=MAX_CHAPTERS).contains(&chapters.len()) {
        return Err(ApiError::validation("学习概览须有 2 至 6 章"));
    }
    let mut chapter_ids = HashSet::new();
    for chapter in chapters {
        if !studio_evidence::canonical_id(&chapter.id) || !chapter_ids.insert(&chapter.id) {
            return Err(ApiError::validation("学习概览章节标识无效或重复"));
        }
        if !valid_text(&chapter.title, 200, false)
            || !valid_text(&chapter.body, 6_000, true)
            || chapter
                .question
                .as_ref()
                .is_some_and(|q| !valid_text(q, 1_000, true))
        {
            return Err(ApiError::validation("学习概览标题、正文或思考题无效"));
        }
        let distinct: HashSet<_> = chapter.recommended.iter().collect();
        if distinct.len() != chapter.recommended.len() {
            return Err(ApiError::validation("同一章不能重复推荐一种活动"));
        }
        if !(1..=MAX_CITATIONS).contains(&chapter.citations.len()) {
            return Err(ApiError::validation("每章须有 1 至 4 条可核对的来源引用"));
        }
        note_origins::validate_snapshots(&chapter.citations)?;
        for (index, citation) in chapter.citations.iter().enumerate() {
            studio_evidence::validate_citation(citation, index + 1, MAX_QUOTE_CHARS)?;
        }
    }
    if chapters
        .iter()
        .all(|chapter| chapter.recommended.is_empty())
    {
        return Err(ApiError::validation("学习概览至少须推荐一项 Studio 活动"));
    }
    Ok(())
}
