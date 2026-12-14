//! Validate replay and live search results using the same URL and size bounds.
use super::{MAX_HITS, MAX_ROUNDS};
use crate::{ApiError, AppState, Result, egress, providers, store};
use serde::Deserialize;
use std::collections::HashSet;

#[derive(Deserialize)]
pub(super) struct Recording {
    id: String,
    queries: Vec<RecordingQuery>,
}

#[derive(Deserialize)]
struct RecordingQuery {
    #[allow(dead_code)]
    q: String,
    hits: Vec<RecordingHit>,
}

#[derive(Deserialize)]
struct RecordingHit {
    url: String,
    title: String,
    excerpt: String,
    #[serde(default = "yes")]
    readable: bool,
    #[serde(default)]
    text: String,
}

fn yes() -> bool {
    true
}

/// One page a round may read, from either a recording or a real search.
#[derive(Clone, serde::Serialize)]
pub(super) struct FoundPage {
    pub(super) url: String,
    pub(super) title: String,
    pub(super) excerpt: String,
    pub(super) readable: bool,
    pub(super) text: String,
}

/// Where a round's candidates come from. A recording is validated once, before
/// anything runs; a live run checks the destination the same way the research
/// inbox does, inside `search_web`, before a request is built.
#[derive(serde::Serialize)]
pub(super) enum Source {
    Replay { queries: Vec<Vec<FoundPage>> },
    Live { endpoint: Option<String> },
}

pub(super) fn recording_pages(recording: &Recording) -> Result<Vec<Vec<FoundPage>>> {
    if recording.id.trim().is_empty() || recording.id.len() > 120 {
        return Err(ApiError::validation("录制编号无效"));
    }
    if recording.queries.is_empty() || recording.queries.len() > MAX_ROUNDS {
        return Err(ApiError::validation(
            "录制检索必须包含 1 到 2 次查询（两轮补证）",
        ));
    }
    let mut queries = Vec::new();
    for query in &recording.queries {
        if query.hits.len() > MAX_HITS {
            return Err(ApiError::validation("每次录制查询最多 20 条结果"));
        }
        let mut pages = Vec::new();
        let mut seen = HashSet::new();
        for hit in &query.hits {
            let page = validate_page(
                hit.url.clone(),
                hit.title.clone(),
                hit.excerpt.clone(),
                hit.readable,
                hit.text.clone(),
                false,
            )?;
            if seen.insert(page.url.clone()) {
                pages.push(page);
            }
        }
        queries.push(pages);
    }
    Ok(queries)
}

fn validate_page(
    url: String,
    title: String,
    excerpt: String,
    readable: bool,
    text: String,
    trust_readability: bool,
) -> Result<FoundPage> {
    let url = store::normalize_web_url(&url)?;
    providers::validate_web_url(
        &url::Url::parse(&url).map_err(|_| ApiError::validation("网页地址无效"))?,
    )?;
    if egress::is_local_destination(&url) {
        return Err(ApiError::validation("研究检索不能指向本机地址"));
    }
    if title.trim().is_empty()
        || title.chars().count() > 500
        || excerpt.chars().count() > 2_000
        || text.chars().count() > 100_000
    {
        return Err(ApiError::validation("候选标题、摘要或正文超出限制"));
    }
    let readable = if trust_readability {
        !text.trim().is_empty()
    } else {
        readable
    };
    if readable && text.trim().is_empty() {
        return Err(ApiError::validation("可阅读的候选必须带有正文"));
    }
    Ok(FoundPage {
        url,
        title: title.trim().to_owned(),
        excerpt: excerpt.trim().to_owned(),
        readable,
        text,
    })
}

/// One search. A replay consumes the next recorded query; a live round goes to
/// the configured endpoint, after the egress policy has had its say.
pub(super) async fn search(
    state: &AppState,
    source: &mut Source,
    round: usize,
    query: &str,
) -> Result<(Vec<FoundPage>, &'static str, &'static str)> {
    match source {
        Source::Replay { queries } => {
            let pages = queries.get(round - 1).cloned().unwrap_or_default();
            Ok((pages, "replay", "recording"))
        }
        Source::Live { endpoint } => {
            let remembered = endpoint.clone();
            let target =
                crate::research_candidates::search_endpoint(state, remembered.clone()).await?;
            let found = providers::search_web(state, &target, query, MAX_HITS).await?;
            if remembered
                .as_deref()
                .is_some_and(|value| !value.trim().is_empty())
            {
                crate::research_candidates::remember_search_endpoint(state, &target).await?;
            }
            let mut pages = Vec::new();
            let mut seen = HashSet::new();
            for hit in &found {
                let page = validate_page(
                    hit.url.clone(),
                    hit.title.clone(),
                    hit.excerpt.clone(),
                    !hit.text.trim().is_empty(),
                    hit.text.clone(),
                    true,
                )?;
                if seen.insert(page.url.clone()) {
                    pages.push(page);
                }
            }
            Ok((pages, "live", providers::SEARCH_PROVIDER_KIND))
        }
    }
}
