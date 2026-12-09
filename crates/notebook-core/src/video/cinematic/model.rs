use crate::{ApiError, Result, note_origins, studio_evidence, video::quantities::quantities};
use serde::{Deserialize, Serialize};
use serde_json::Value;
use std::collections::HashSet;

pub(super) const MIN_SCENES: usize = 2;
pub(super) const MAX_SCENES: usize = 4;
pub(super) const MAX_CITATIONS: usize = 4;
const MAX_QUOTE_CHARS: usize = 500;

#[derive(Clone, Debug, Deserialize, Serialize, PartialEq, Eq)]
#[serde(deny_unknown_fields)]
pub(super) struct Scene {
    pub(super) id: String,
    pub(super) title: String,
    pub(super) visual_prompt: String,
    pub(super) narration: String,
    pub(super) subtitle: String,
    pub(super) citations: Vec<Value>,
}

fn usable(text: &str, limit: usize, multiline: bool) -> bool {
    !text.trim().is_empty()
        && text.chars().count() <= limit
        && !text
            .chars()
            .any(|c| c.is_control() && !(multiline && matches!(c, '\n' | '\r' | '\t')))
}

pub(super) fn validate_scenes(scenes: &[Scene]) -> Result<()> {
    if !(MIN_SCENES..=MAX_SCENES).contains(&scenes.len()) {
        return Err(ApiError::validation("电影分镜须有 2 至 4 幕"));
    }
    let mut ids = HashSet::new();
    for scene in scenes {
        if !studio_evidence::canonical_id(&scene.id)
            || !ids.insert(&scene.id)
            || !usable(&scene.title, 80, false)
            || !usable(&scene.visual_prompt, 500, true)
            || !usable(&scene.narration, 420, true)
            || !usable(&scene.subtitle, 120, false)
        {
            return Err(ApiError::validation(
                "电影分镜的标识、标题、镜头描述或台词无效",
            ));
        }
        super::super::check_line(&scene.narration, &scene.subtitle)?;
        if !(1..=MAX_CITATIONS).contains(&scene.citations.len()) {
            return Err(ApiError::validation("每幕须提供 1 至 4 条可核对的引文"));
        }
        note_origins::validate_snapshots(&scene.citations)?;
        for (i, citation) in scene.citations.iter().enumerate() {
            studio_evidence::validate_citation(citation, i + 1, MAX_QUOTE_CHARS)?;
        }
        let supported: HashSet<_> = scene
            .citations
            .iter()
            .filter_map(|c| c["content"].as_str())
            .flat_map(quantities)
            .collect();
        if [
            &scene.title,
            &scene.visual_prompt,
            &scene.narration,
            &scene.subtitle,
        ]
        .into_iter()
        .flat_map(|text| quantities(text))
        .any(|n| !supported.contains(&n))
        {
            return Err(ApiError::validation(
                "本幕的数值、正负号、精度或单位与资料引文不符",
            ));
        }
    }
    Ok(())
}
