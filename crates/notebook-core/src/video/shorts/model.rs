use crate::video::quantities::{includes_whole_fact, quantities};
use crate::{ApiError, Result, note_origins, studio_evidence};
use serde::{Deserialize, Serialize};
use serde_json::Value;
use std::collections::HashSet;

pub(super) const MIN_SCENES: usize = 2;
pub(super) const MAX_SCENES: usize = 4;
pub(super) const MAX_CITATIONS: usize = 4;
pub(super) const MAX_QUOTE_CHARS: usize = 500;

#[derive(Clone, Debug, Deserialize, Serialize, PartialEq, Eq)]
#[serde(deny_unknown_fields)]
pub(super) struct Scene {
    pub(super) id: String,
    pub(super) title: String,
    pub(super) fact: String,
    pub(super) narration: String,
    pub(super) subtitle: String,
    pub(super) citations: Vec<Value>,
}

fn valid_line(text: &str, max: usize) -> bool {
    !text.trim().is_empty() && text.chars().count() <= max && !text.chars().any(char::is_control)
}

pub(super) fn validate_scenes(scenes: &[Scene]) -> Result<()> {
    if !(MIN_SCENES..=MAX_SCENES).contains(&scenes.len()) {
        return Err(ApiError::validation("短视频须保留 2 至 4 幕"));
    }
    let mut ids = HashSet::new();
    for scene in scenes {
        if !studio_evidence::canonical_id(&scene.id)
            || !ids.insert(&scene.id)
            || !valid_line(&scene.title, 80)
            || !valid_line(&scene.fact, 300)
            || !valid_line(&scene.narration, 420)
            || !valid_line(&scene.subtitle, 120)
        {
            return Err(ApiError::validation(
                "短视频的场景标识、标题、事实或台词无效",
            ));
        }
        super::super::check_line(&scene.narration, &scene.subtitle)?;
        if !(1..=MAX_CITATIONS).contains(&scene.citations.len()) {
            return Err(ApiError::validation("每幕须有 1 至 4 条资料引文"));
        }
        note_origins::validate_snapshots(&scene.citations)?;
        for (i, citation) in scene.citations.iter().enumerate() {
            studio_evidence::validate_citation(citation, i + 1, MAX_QUOTE_CHARS)?;
        }
        let quotes: Vec<_> = scene
            .citations
            .iter()
            .filter_map(|c| c["content"].as_str())
            .collect();
        // A fact on screen is an excerpt of a cited statement. Commentary and
        // the voiceover are editable, but cannot introduce unsupported figures.
        if !quotes
            .iter()
            .any(|quote| includes_whole_fact(quote, scene.fact.trim()))
        {
            return Err(ApiError::validation("每幕事实必须是该幕引文中的原文"));
        }
        let supported: HashSet<_> = quotes.iter().flat_map(|q| quantities(q)).collect();
        if [&scene.fact, &scene.title, &scene.narration, &scene.subtitle]
            .into_iter()
            .flat_map(|text| quantities(text))
            .any(|quantity| !supported.contains(&quantity))
        {
            return Err(ApiError::validation("场景中的数字、单位或精度与引用不一致"));
        }
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_fact_cannot_cut_a_unit_or_turn_an_inequality_into_an_exact_value() {
        let quote = "样本数为 7，测量阈值为 ≥7.00 mg。";
        assert!(includes_whole_fact(quote, "≥7.00 mg"));
        assert!(!includes_whole_fact(quote, "≥7.00"));
        assert!(!includes_whole_fact(quote, "7.00 mg"));
        assert!(!includes_whole_fact(quote, "测量阈值为 ≥7"));
    }
}
