//! Not-shipped source-driven comic policy (see docs/decisions/ADR-0005).
//! Test builds only: no route, table, network or image generation.
//!
//! A one-page comic keeps four layers apart: sourced facts (each with a
//! verbatim citation), invented dialogue, panel layout, and an evidence page.
//! A redraw touches only the target panel; an export always carries the
//! evidence page; the G68 metric is counted separately from the original 67.
#![allow(dead_code)]

#[derive(Clone, Debug, PartialEq, Eq)]
pub(crate) struct Fact {
    pub(crate) id: String,
    pub(crate) text: String,
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub(crate) struct EvidenceEntry {
    pub(crate) fact_id: String,
    pub(crate) source_id: String,
    pub(crate) location: String,
    pub(crate) quote: String,
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub(crate) struct Dialogue {
    pub(crate) speaker: String,
    pub(crate) text: String,
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub(crate) struct Panel {
    pub(crate) id: String,
    pub(crate) art_hash: String,
    pub(crate) caption: Option<String>,
    pub(crate) dialogue: Vec<Dialogue>,
    pub(crate) fact_ids: Vec<String>,
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub(crate) struct Comic {
    pub(crate) revision: u32,
    pub(crate) panels: Vec<Panel>,
    pub(crate) facts: Vec<Fact>,
    pub(crate) evidence: Vec<EvidenceEntry>,
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub(crate) enum ComicError {
    MissingEvidence(&'static str),
    UnknownFact(String),
    EmptyDialogueSpeaker,
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub(crate) struct Export {
    pub(crate) revision: u32,
    pub(crate) page_count: usize,
    pub(crate) includes_evidence: bool,
    pub(crate) evidence_lines: Vec<String>,
}

/// Build facts + evidence from source segments. `segments` are
/// (fact text, source id, location, verbatim source content); a fact that is
/// not a verbatim substring of its source content is refused.
pub(crate) fn assemble(
    revision: u32,
    panels: Vec<Panel>,
    segments: &[(String, String, String, String)],
) -> Result<Comic, ComicError> {
    let mut facts = Vec::new();
    let mut evidence = Vec::new();
    for (index, (text, source_id, location, content)) in segments.iter().enumerate() {
        if !content.contains(text.as_str()) {
            return Err(ComicError::MissingEvidence("事实无法回查来源"));
        }
        let id = format!("fact-{}", index + 1);
        facts.push(Fact { id: id.clone(), text: text.clone() });
        evidence.push(EvidenceEntry {
            fact_id: id,
            source_id: source_id.clone(),
            location: location.clone(),
            quote: text.clone(),
        });
    }
    Ok(Comic { revision, panels, facts, evidence })
}

/// Structural checks only: every referenced fact exists, every fact has
/// evidence, and every dialogue line has a speaker. Readability and character
/// consistency need a separate human review.
pub(crate) fn validate(comic: &Comic) -> Result<(), ComicError> {
    for panel in &comic.panels {
        for fact_id in &panel.fact_ids {
            if !comic.facts.iter().any(|fact| &fact.id == fact_id) {
                return Err(ComicError::UnknownFact(fact_id.clone()));
            }
        }
        for line in &panel.dialogue {
            if line.speaker.trim().is_empty() {
                return Err(ComicError::EmptyDialogueSpeaker);
            }
        }
    }
    for fact in &comic.facts {
        if !comic.evidence.iter().any(|entry| entry.fact_id == fact.id) {
            return Err(ComicError::MissingEvidence("事实缺少证据页条目"));
        }
    }
    Ok(())
}

/// Redraw one panel: only the target panel's art changes; everything else is
/// byte-identical and the revision advances.
pub(crate) fn redraw(comic: &Comic, panel_id: &str, art_hash: &str) -> Result<Comic, ComicError> {
    if !comic.panels.iter().any(|panel| panel.id == panel_id) {
        return Err(ComicError::UnknownFact(panel_id.to_owned()));
    }
    let mut next = comic.clone();
    next.revision = comic.revision + 1;
    for panel in &mut next.panels {
        if panel.id == panel_id {
            panel.art_hash = art_hash.to_owned();
        }
    }
    Ok(next)
}

/// Export includes the evidence page; it refuses when the comic is invalid.
pub(crate) fn export(comic: &Comic) -> Result<Export, ComicError> {
    validate(comic)?;
    Ok(Export {
        revision: comic.revision,
        page_count: comic.panels.len() + 1,
        includes_evidence: true,
        evidence_lines: comic
            .evidence
            .iter()
            .map(|entry| format!("{}·{}：{}", entry.source_id, entry.location, entry.quote))
            .collect(),
    })
}

/// The G68 metric is reported in its own bucket and never folded into the
/// original 67-item denominator.
pub(crate) fn g68_metric(original_total: usize, g68_results: &[bool]) -> (usize, usize, usize) {
    (original_total, g68_results.iter().filter(|value| **value).count(), g68_results.len())
}

#[cfg(test)]
mod tests {
    use super::*;

    fn panel(id: &str) -> Panel {
        Panel {
            id: id.into(),
            art_hash: format!("art-{id}"),
            caption: Some("字幕".into()),
            dialogue: vec![Dialogue { speaker: "老师".into(), text: "看这个数字".into() }],
            fact_ids: vec!["fact-1".into()],
        }
    }

    fn segments() -> Vec<(String, String, String, String)> {
        vec![("艾宾浩斯曲线下降先快后慢".into(), "src-a".into(), "p.7".into(),
              "研究显示：艾宾浩斯曲线下降先快后慢，而且很稳定。".into())]
    }

    #[test]
    fn a_fact_must_be_a_verbatim_quote_of_its_source() {
        let comic = assemble(1, vec![panel("p1")], &segments()).unwrap();
        assert_eq!(comic.facts.len(), 1);
        assert_eq!(comic.evidence.len(), 1);
        assert_eq!(comic.evidence[0].quote, comic.facts[0].text);
        let fabricated = vec![("凭空写作的事实".into(), "src-a".into(), "p.7".into(),
                               "研究显示：艾宾浩斯曲线下降先快后慢，而且很稳定。".into())];
        assert_eq!(assemble(1, vec![panel("p1")], &fabricated), Err(ComicError::MissingEvidence("事实无法回查来源")));
    }

    #[test]
    fn invented_dialogue_is_kept_apart_from_facts() {
        let comic = assemble(1, vec![panel("p1")], &segments()).unwrap();
        let dialogue_count: usize = comic.panels.iter().map(|panel| panel.dialogue.len()).sum();
        assert_eq!(dialogue_count, 1);
        assert_eq!(comic.facts.len(), 1, "dialogue never becomes a fact");
        let mut broken = comic.clone();
        broken.panels[0].dialogue[0].speaker = "  ".into();
        assert_eq!(validate(&broken), Err(ComicError::EmptyDialogueSpeaker));
    }

    #[test]
    fn a_redraw_changes_only_the_target_panel() {
        let comic = assemble(1, vec![panel("p1"), panel("p2")], &segments()).unwrap();
        let next = redraw(&comic, "p2", "art-p2-v2").unwrap();
        assert_eq!(next.revision, 2);
        assert_eq!(next.panels[0], comic.panels[0], "p1 is byte-identical");
        assert_eq!(next.panels[1].art_hash, "art-p2-v2");
        assert_eq!(next.facts, comic.facts);
        assert_eq!(export(&next).unwrap().revision, 2);
    }

    #[test]
    fn export_always_carries_the_evidence_page_and_can_refuse() {
        let comic = assemble(1, vec![panel("p1")], &segments()).unwrap();
        let exported = export(&comic).unwrap();
        assert_eq!(exported.page_count, 2);
        assert!(exported.includes_evidence);
        assert_eq!(exported.evidence_lines, vec!["src-a·p.7：艾宾浩斯曲线下降先快后慢".to_owned()]);
        let mut missing = comic.clone();
        missing.evidence.clear();
        assert_eq!(export(&missing), Err(ComicError::MissingEvidence("事实缺少证据页条目")));
    }

    #[test]
    fn g68_is_counted_separately_from_the_original_67() {
        let (original, passed, total) = g68_metric(67, &[true, false, true]);
        assert_eq!(original, 67, "the original denominator is unchanged");
        assert_eq!((passed, total), (2, 3), "G68 has its own bucket");
    }
}
