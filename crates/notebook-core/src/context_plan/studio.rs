//! Order candidates before the Studio serializer allocates the real byte budget.
mod comparison;
use super::outline;
use crate::{
    ApiError, Result,
    retrieval::{self, Chunk},
};
use regex::{Regex, RegexSet, RegexSetBuilder};
use std::collections::{HashSet, VecDeque};
use std::sync::LazyLock;

/// R4-T12. The three request tiers a generated artifact or report can ask for.
/// The card's policy ceilings come from doc 09: a quick judgement spends one
/// call inside 6k input / 1.2k output, a guided explanation three calls inside
/// 14k / 4k, and a deep topic eight calls inside 64k / 14k. The *effective*
/// budget is always the smaller of the tier and the configured model window, so
/// a tier is a policy ceiling and never a promise the provider will accept.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) enum Depth {
    Quick,
    Guided,
    Deep,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) struct TierBudget {
    pub(crate) calls: usize,
    pub(crate) input: usize,
    pub(crate) output: usize,
}

impl Depth {
    /// The tier named by a request, defaulting to `guided` so an older client
    /// that never heard of depth tiers keeps the systematic explanation rather
    /// than silently falling back to a summary.
    pub(crate) fn parse(raw: Option<&str>) -> Result<Self> {
        match raw.map(str::trim).filter(|value| !value.is_empty()) {
            None | Some("guided") | Some("system") => Ok(Self::Guided),
            Some("quick") | Some("brief") => Ok(Self::Quick),
            Some("deep") | Some("research") => Ok(Self::Deep),
            Some(_) => Err(ApiError::validation(
                "生成深度必须是 quick、guided 或 deep",
            )),
        }
    }

    pub(crate) fn name(self) -> &'static str {
        match self {
            Self::Quick => "quick",
            Self::Guided => "guided",
            Self::Deep => "deep",
        }
    }

    pub(crate) fn budget(self) -> TierBudget {
        match self {
            Self::Quick => TierBudget {
                calls: 1,
                input: 6_000,
                output: 1_200,
            },
            Self::Guided => TierBudget {
                calls: 3,
                input: 14_000,
                output: 4_000,
            },
            Self::Deep => TierBudget {
                calls: 8,
                input: 64_000,
                output: 14_000,
            },
        }
    }

    /// The tier a Studio task kind runs at when the caller does not choose one.
    /// A short quiz or map is a quick judgement; a guided explanation and the
    /// media kinds explain a mechanism; anything deeper opts in explicitly.
    pub(crate) fn for_task_kind(task_kind: &str) -> Self {
        match task_kind {
            "quiz" | "mind_map" => Self::Quick,
            _ => Self::Guided,
        }
    }
}

/// First, last, then bisect the remaining gaps breadth first. Works on either
/// sections or chunks. Each index occurs once, even for a single-section file.
pub(crate) fn structural_order(count: usize) -> Vec<usize> {
    if count < 3 {
        return (0..count).collect();
    }
    let mut order = Vec::with_capacity(count);
    order.extend([0, count - 1]);
    let mut gaps = VecDeque::from([(0, count - 1)]);
    while let Some((lo, hi)) = gaps.pop_front() {
        if hi - lo > 1 {
            let mid = lo + (hi - lo) / 2;
            order.push(mid);
            gaps.extend([(lo, mid), (mid, hi)]);
        }
    }
    order
}

static PAGE: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(r"(?i)(?:第\s*([0-9]+)\s*[页章]|\b(?:page|chapter)\s*([0-9]+)\b)").unwrap()
});

pub(crate) struct Goal {
    pub task_kind: &'static str,
    pub focus: String,
    pub comparison: bool,
    pages: HashSet<i64>,
    terms: Vec<String>,
    matcher: RegexSet,
}

impl Goal {
    pub(crate) fn new(task_kind: &'static str, focus: &str) -> Result<Self> {
        let pages = PAGE
            .captures_iter(focus)
            .filter_map(|cap| cap.get(1).or_else(|| cap.get(2))?.as_str().parse().ok())
            .collect();
        // Search only the chosen source, with the same multilingual terms as
        // chat. Bound the query and never interpret user text as regex syntax.
        let mut seen = HashSet::new();
        let terms: Vec<_> = retrieval::tokens(focus)
            .into_iter()
            .filter(|t| t.chars().count() > 1 || focus.trim() == t)
            .filter(|t| seen.insert(t.clone()))
            .take(64)
            .collect();
        let matcher = RegexSetBuilder::new(terms.iter().map(|t| regex::escape(t)))
            .case_insensitive(true)
            .build()
            .map_err(|_| ApiError::validation("学习重点过长，请缩短后重试"))?;
        Ok(Self {
            task_kind,
            focus: focus.to_owned(),
            comparison: comparison::requested(focus),
            pages,
            terms,
            matcher,
        })
    }

    pub(crate) fn comparison_terms<'a>(
        &self,
        sent: impl Iterator<Item = &'a str>,
    ) -> serde_json::Value {
        if self.comparison {
            comparison::terms(sent)
        } else {
            serde_json::Value::Null
        }
    }

    /// Return document indices with an optional character to keep inside the
    /// excerpt. Per-document frequency downweights repeated boilerplate.
    pub(crate) fn rank(&self, chunks: &[Chunk], limit: usize) -> Vec<(usize, Option<usize>)> {
        let mut frequency = vec![0usize; self.terms.len()];
        let matches: Vec<_> = chunks
            .iter()
            .map(|chunk| {
                let hits = self.matcher.matches(&chunk.content);
                for index in &hits {
                    frequency[index] += 1;
                }
                hits
            })
            .collect();
        let weight = |i: usize| self.terms[i].len().min(24) * 1000 / frequency[i].max(1);
        let mut ranked: Vec<_> = (0..chunks.len())
            .filter(|&i| {
                matches[i].matched_any() || chunks[i].page.is_some_and(|p| self.pages.contains(&p))
            })
            .collect();
        ranked.sort_by_cached_key(|&i| {
            std::cmp::Reverse((
                chunks[i].page.is_some_and(|p| self.pages.contains(&p)),
                matches[i].iter().map(weight).sum::<usize>(),
            ))
        });
        let structure = outline(chunks);
        let mut order = Vec::new();
        let mut seen = HashSet::new();
        let mut push = |i| {
            if order.len() < limit && seen.insert(i) {
                order.push(i);
            }
        };
        // Quizzes benefit from more nearby matches. Overviews/maps need to
        // spend part of a small window on different sections instead.
        let priority = if self.task_kind == "quiz" && !self.comparison {
            3
        } else {
            1
        };
        for &i in ranked.iter().take(priority) {
            push(i);
        }
        let mut role_anchors = std::collections::HashMap::new();
        if self.comparison {
            for (i, anchor) in comparison::representatives(chunks) {
                push(i);
                role_anchors.entry(i).or_insert(anchor);
            }
        }
        if !chunks.is_empty() {
            push(0);
            push(chunks.len() - 1);
        }
        let mut first = 0;
        let sections: Vec<_> = structure
            .sections
            .iter()
            .map(|section| {
                let start = first;
                first += section.chunks;
                start
            })
            .collect();
        let spread = structural_order(sections.len());
        for position in 0..limit {
            if let Some(&section) = spread.get(position) {
                push(sections[section]);
            }
            if let Some(&i) = ranked.get(position + priority) {
                push(i);
            }
        }
        for i in structural_order(chunks.len()).into_iter().take(limit) {
            push(i);
        }
        order
            .into_iter()
            .map(|i| {
                let anchor = matches[i]
                    .iter()
                    .max_by_key(|&term| weight(term))
                    .and_then(|term| {
                        let pattern =
                            Regex::new(&format!("(?i){}", regex::escape(&self.terms[term])))
                                .ok()?;
                        let content = &chunks[i].content;
                        let hit = pattern.find(content)?;
                        Some(content[..hit.start()].chars().count())
                    });
                (i, anchor.or_else(|| role_anchors.get(&i).copied()))
            })
            .collect()
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn structural_sampling_covers_both_ends_and_the_middle_without_duplicates() {
        assert_eq!(&structural_order(20)[..3], [0, 19, 9]);
        for count in 0..50 {
            let mut positions = structural_order(count);
            positions.sort_unstable();
            assert_eq!(positions, (0..count).collect::<Vec<_>>());
        }
    }
}
