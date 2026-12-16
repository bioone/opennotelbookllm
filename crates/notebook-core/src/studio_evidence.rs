//! Scoped evidence shared by generated Studio artifacts.
mod coverage;
use crate::context_plan::studio::Goal;
use crate::{
    ApiError, AppState, Result, context_plan, jobs, providers,
    retrieval::{self, Chunk},
    store,
};
use coverage::Inventory;
pub(crate) use coverage::migrate_coverage;
use rusqlite::{Connection, OptionalExtension, params};
use serde::Serialize;
use serde_json::{Map, Value, json};
use std::collections::{HashMap, HashSet};

pub(crate) fn canonical_id(value: &str) -> bool {
    uuid::Uuid::parse_str(value).is_ok_and(|parsed| parsed.to_string() == value)
}

pub(crate) fn validate_citation(
    citation: &Value,
    label: usize,
    max_quote_chars: usize,
) -> Result<()> {
    let invalid = || ApiError::validation("引文的来源或位置无效");
    let quote = citation["content"].as_str().ok_or_else(invalid)?;
    let quote_chars = quote.chars().count();
    let title = citation["source_title"].as_str().ok_or_else(invalid)?;
    let source = citation["source_id"].as_str();
    let chunk = citation["chunk_id"].as_str();
    if citation["label"].as_u64() != Some(label as u64)
        || citation.get("kind").is_some_and(|kind| kind != "source")
        || title.trim().is_empty()
        || title.chars().count() > 500
        || title.contains('\0')
        || quote.trim().is_empty()
        || quote_chars > max_quote_chars
        || quote.contains('\0')
        || source.is_some() != chunk.is_some()
        || ["source_id", "chunk_id", "version_id"].iter().any(|field| {
            citation
                .get(*field)
                .is_some_and(|value| !value.is_null() && !value.as_str().is_some_and(canonical_id))
        })
        || (source.is_none() && !citation["version_id"].is_null())
    {
        return Err(invalid());
    }
    if let Some(anchor) = citation.get("excerpt_anchor") {
        let good_hash = anchor["record_hash"].as_str().is_some_and(|hash| {
            hash.len() == 64
                && hash
                    .bytes()
                    .all(|c| c.is_ascii_digit() || (b'a'..=b'f').contains(&c))
        });
        let in_chunk = anchor["start_char"].as_u64().is_some_and(|start| {
            start
                .checked_add(quote_chars as u64)
                .is_some_and(|end| end <= 1400)
        });
        if !good_hash || !in_chunk {
            return Err(invalid());
        }
    }
    Ok(())
}

const MAX_SOURCES: usize = 16;
const MAX_OFFERED: usize = 24;
const MAX_EXCERPT_CHARS: usize = 500;

pub(crate) struct StudioGeneration {
    pub(crate) text: String,
    pub(crate) context_plan: Value,
    sources: Vec<SourceStamp>,
    offered: Vec<Offered>,
}

impl StudioGeneration {
    /// Binds a model quote to an unambiguous position in an actual sent excerpt.
    pub(crate) fn citation(&self, reference: usize, quote: &str, label: usize) -> Result<Value> {
        let invalid =
            || ApiError::provider("模型引文未能定位到已发送的原文，请调整资料或更换模型后重试");
        if quote.trim().is_empty() || quote.chars().count() > MAX_EXCERPT_CHARS {
            return Err(invalid());
        }
        let entry = reference
            .checked_sub(1)
            .and_then(|i| self.offered.get(i))
            .ok_or_else(invalid)?;
        let byte_start = entry.excerpt.find(quote).ok_or_else(invalid)?;
        let next = byte_start + quote.chars().next().ok_or_else(invalid)?.len_utf8();
        if entry.excerpt[next..].contains(quote) {
            return Err(invalid());
        }
        let mut citation =
            retrieval::source_citation_in_version(label, &entry.chunk, entry.version.as_deref());
        citation["kind"] = json!("source");
        citation["content"] = json!(quote);
        citation["content_hash"] = json!(retrieval::hash(quote));
        citation["excerpt_anchor"] = json!({
            "start_char": entry.start_char + entry.excerpt[..byte_start].chars().count(),
            "record_hash": entry.chunk.content_hash,
        });
        Ok(citation)
    }
}

#[derive(PartialEq, Eq)]
struct SourceStamp {
    id: String,
    title: String,
    membership: String,
    revision: String,
    version: Option<String>,
    hash: String,
}

struct SourceGroup {
    stamp: SourceStamp,
    inventory: Inventory,
    candidates: Vec<Candidate>,
}

struct Candidate {
    chunk: Chunk,
    anchor: Option<usize>,
}

fn source_stamp(
    db: &Connection,
    notebook_id: &str,
    source_id: &str,
) -> Result<Option<SourceStamp>> {
    Ok(db.query_row(
        "SELECT s.id,s.title,ns.chat_revision,s.evidence_revision,v.id,s.content_hash
         FROM sources s JOIN notebook_sources ns ON ns.source_id=s.id
         LEFT JOIN source_versions v ON v.id=s.version_id AND v.source_id=s.id AND v.content_hash=s.content_hash
         WHERE ns.notebook_id=?1 AND s.id=?2 AND s.status='ready'
         AND (s.version_id IS NULL OR v.id IS NOT NULL)",
        params![notebook_id, source_id],
        |row| Ok(SourceStamp {
            id: row.get(0)?,
            title: row.get(1)?,
            membership: row.get(2)?,
            revision: row.get(3)?,
            version: row.get(4)?,
            hash: row.get(5)?,
        }),
    ).optional()?)
}

fn read_groups(
    db: &Connection,
    notebook_id: &str,
    source_ids: &[String],
    goal: &Goal,
) -> Result<Vec<SourceGroup>> {
    store::notebook(db, notebook_id)?;
    source_ids
        .iter()
        .map(|source| {
            let stamp = source_stamp(db, notebook_id, source)?.ok_or_else(|| {
                ApiError::validation("所选资料不在当前笔记本、尚未就绪或记录的来源版本不可用")
            })?;
            // Scope the scan to one selected source at a time. Retain bounded
            // candidates plus coverage coordinates, never every document body.
            let chunks = store::source_chunks(db, source)?;
            if chunks.is_empty() {
                return Err(ApiError::validation("所选资料没有可引用的文字"));
            }
            let inventory = Inventory::new(&chunks);
            let candidates = goal
                .rank(&chunks, MAX_OFFERED)
                .into_iter()
                .map(|(index, anchor)| {
                    let chunk = chunks[index].clone();
                    let anchor = anchor.or_else(|| {
                        (index != 0 && index + 1 == chunks.len())
                            .then(|| chunk.content.chars().count().saturating_sub(1))
                    });
                    Candidate { chunk, anchor }
                })
                .collect();
            Ok(SourceGroup {
                stamp,
                inventory,
                candidates,
            })
        })
        .collect()
}

pub(crate) fn verify_sources(
    db: &Connection,
    notebook_id: &str,
    generated: &StudioGeneration,
) -> Result<()> {
    let changed = || jobs::conflict("生成期间所选资料发生变化，请重新选择资料后再试");
    for expected in &generated.sources {
        if source_stamp(db, notebook_id, &expected.id)?.as_ref() != Some(expected) {
            return Err(changed());
        }
    }
    let mut stmt = db.prepare(&format!(
        "{} WHERE c.id=?1 AND s.id=?2",
        store::CHUNK_SELECT
    ))?;
    for entry in &generated.offered {
        let chunk = &entry.chunk;
        let current = stmt
            .query_row(params![chunk.id, chunk.source_id], store::chunk_row)
            .optional()?;
        if !current.is_some_and(|current| {
            current.page == chunk.page
                && current.ordinal == chunk.ordinal
                && current.start_char == chunk.start_char
                && current.end_char == chunk.end_char
                && current.content_hash == chunk.content_hash
                && current.content == chunk.content
        }) {
            return Err(changed());
        }
    }
    Ok(())
}

#[derive(Serialize)]
struct Prompt<'a> {
    #[serde(flatten)]
    fields: &'a Map<String, Value>,
    evidence: Vec<PromptEvidence<'a>>,
}

#[derive(Serialize)]
struct PromptEvidence<'a> {
    #[serde(rename = "ref")]
    number: usize,
    title: &'a str,
    page: Option<i64>,
    excerpt: &'a str,
}

struct Offered {
    chunk: Chunk,
    version: Option<String>,
    excerpt: String,
    start_char: usize,
}

fn prompt_evidence<'a>(chunk: &'a Chunk, number: usize, excerpt: &'a str) -> PromptEvidence<'a> {
    PromptEvidence {
        number,
        title: &chunk.source_title,
        page: chunk.page,
        excerpt,
    }
}

fn fit_excerpt(
    candidate: &Candidate,
    number: usize,
    allowance: usize,
) -> Result<Option<(&str, usize, usize)>> {
    let chunk = &candidate.chunk;
    // Grow a contiguous Unicode window around the focus hit, charging the
    // actual JSON bytes including escaped characters and reference metadata.
    let ends: Vec<_> = chunk
        .content
        .char_indices()
        .map(|(byte, _)| byte)
        .chain(std::iter::once(chunk.content.len()))
        .collect();
    let offset = |length: usize| {
        candidate
            .anchor
            .unwrap_or_default()
            .saturating_sub(length / 3)
            .min(ends.len() - 1 - length)
    };
    let (mut start, mut end) = (0, ends.len().min(MAX_EXCERPT_CHARS + 1));
    while start < end {
        let middle = start + (end - start) / 2;
        let from = offset(middle);
        let excerpt = &chunk.content[ends[from]..ends[from + middle]];
        let size = serde_json::to_string(&prompt_evidence(chunk, number, excerpt))?.len();
        if size <= allowance {
            start = middle + 1;
        } else {
            end = middle;
        }
    }
    let Some(index) = start.checked_sub(1) else {
        return Ok(None);
    };
    let from = offset(index);
    let excerpt = &chunk.content[ends[from]..ends[from + index]];
    if excerpt.trim().is_empty() {
        return Ok(None);
    }
    let size = serde_json::to_string(&prompt_evidence(chunk, number, excerpt))?.len();
    Ok(Some((excerpt, size, from)))
}

fn evidence_for_model(
    fields: &Map<String, Value>,
    system: &str,
    groups: &[SourceGroup],
    input_budget: usize,
) -> Result<Vec<Offered>> {
    let too_small = || {
        ApiError::validation("模型窗口无法容纳每份所选资料的摘录，请缩小范围或调大模型上下文窗口")
    };
    let estimate = system.len()
        + 2 * context_plan::MESSAGE_FRAMING
        + serde_json::to_string(&Prompt {
            fields,
            evidence: Vec::new(),
        })?
        .len();
    let mut remaining = input_budget.checked_sub(estimate).ok_or_else(too_small)?;
    let mut offered = Vec::new();
    for round in 0..MAX_OFFERED {
        for (index, group) in groups.iter().enumerate() {
            if offered.len() == MAX_OFFERED {
                return Ok(offered);
            }
            let Some(candidate) = group.candidates.get(round) else {
                continue;
            };
            let chunk = &candidate.chunk;
            let comma = usize::from(!offered.is_empty());
            // Keep sharing the budget across sources in later rounds too.
            // A short source that already exhausted its candidates gets no
            // reservation at the expense of sources with more to offer.
            let active = groups[index..]
                .iter()
                .filter(|group| group.candidates.len() > round)
                .count();
            let share = remaining / active;
            let Some((excerpt, size, start_char)) =
                fit_excerpt(candidate, offered.len() + 1, share.saturating_sub(comma))?
            else {
                if round == 0 {
                    return Err(too_small());
                }
                continue;
            };
            if retrieval::hash(&chunk.content) != chunk.content_hash {
                return Err(ApiError::validation(
                    "所选资料的片段摘要与原文不一致，请重新导入",
                ));
            }
            remaining -= size + comma;
            offered.push(Offered {
                chunk: chunk.clone(),
                version: group.stamp.version.clone(),
                excerpt: excerpt.to_owned(),
                start_char,
            });
        }
    }
    Ok(offered)
}

pub(crate) async fn generate(
    state: &AppState,
    notebook_id: &str,
    source_ids: &[String],
    provider_id: Option<String>,
    system: &str,
    input: Value,
) -> Result<StudioGeneration> {
    generate_for(
        state,
        notebook_id,
        source_ids,
        provider_id,
        system,
        input,
        "media",
    )
    .await
}

pub(crate) async fn generate_for(
    state: &AppState,
    notebook_id: &str,
    source_ids: &[String],
    provider_id: Option<String>,
    system: &str,
    input: Value,
    task_kind: &'static str,
) -> Result<StudioGeneration> {
    let fields = input
        .as_object()
        .filter(|fields| !fields.contains_key("evidence"))
        .ok_or_else(|| ApiError::internal("Studio 请求必须为尚未附加证据的对象"))?;
    if source_ids.is_empty()
        || source_ids.len() > MAX_SOURCES
        || source_ids.iter().collect::<HashSet<_>>().len() != source_ids.len()
    {
        return Err(ApiError::validation("请选择 1 至 16 份互不重复的资料"));
    }
    let provider = providers::snapshot(state, provider_id).await?;
    let focus = input["focus"]
        .as_str()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .or_else(|| input["title"].as_str())
        .unwrap_or_default();
    let goal = Goal::new(task_kind, focus)?;
    let notebook = notebook_id.to_owned();
    let sources = source_ids.to_vec();
    let (groups, goal) = state
        .db_read(move |db| {
            let tx = db.unchecked_transaction()?;
            let groups = read_groups(&tx, &notebook, &sources, &goal)?;
            tx.commit()?;
            Ok((groups, goal))
        })
        .await?;
    let window = context_plan::window(
        provider["source_chat_context_tokens"].as_u64(),
        provider["kind"].as_str().unwrap_or_default(),
    );
    // The Studio evidence path keeps the verified window-based budget. The
    // depth tiers (R4-T12) govern report generation in the report plan path;
    // applying them here would silently shrink already-verified learning
    // overviews on large windows, so they are not enforced on this path.
    let output = context_plan::output_reserve(window);
    let input_budget = window.saturating_sub(output);
    let offered = evidence_for_model(fields, system, &groups, input_budget)?;
    let content = serde_json::to_string(&Prompt {
        fields,
        evidence: offered
            .iter()
            .enumerate()
            .map(|(index, entry)| prompt_evidence(&entry.chunk, index + 1, &entry.excerpt))
            .collect(),
    })?;
    let request_estimate = system.len() + content.len() + 2 * context_plan::MESSAGE_FRAMING;
    if request_estimate > input_budget {
        return Err(ApiError::internal("Studio 模型请求超过规划预算"));
    }
    let message = json!({"role":"user", "content":content});
    let (text, _) = providers::source_chat(state, &provider, system, &[message], output).await?;
    let mut context_plan = coverage::receipt(
        &goal,
        &groups,
        &offered,
        window,
        output,
        request_estimate,
    );
    // Duplicate works must not read as independent confirmation; coverage
    // itself stays a receipt for serialized excerpts.
    context_plan["duplicate_sources"] = json!(duplicate_sources(&groups));
    Ok(StudioGeneration {
        text,
        context_plan,
        sources: groups.into_iter().map(|group| group.stamp).collect(),
        offered,
    })
}

/// Two sources with the same parse hash are the same work. The duplicate stays
/// readable, but a caller must not count it as a second independent result.
fn duplicate_sources(groups: &[SourceGroup]) -> Vec<Value> {
    let mut first: HashMap<&str, &str> = HashMap::new();
    let mut duplicates = Vec::new();
    for group in groups {
        if group.stamp.hash.is_empty() {
            continue;
        }
        match first.entry(group.stamp.hash.as_str()) {
            std::collections::hash_map::Entry::Occupied(entry) => duplicates.push(json!({
                "source_id": group.stamp.id,
                "duplicate_of": entry.get(),
            })),
            std::collections::hash_map::Entry::Vacant(entry) => {
                entry.insert(&group.stamp.id);
            }
        }
    }
    duplicates
}

#[cfg(test)]
use crate::id;

#[cfg(test)]
fn offered(content: &str, excerpt: &str) -> Offered {
    Offered {
        chunk: Chunk {
            id: id(),
            source_id: id(),
            source_title: "测试资料".to_owned(),
            content: content.to_owned(),
            content_hash: retrieval::hash(content),
            page: Some(2),
            ordinal: 0,
            start_char: 10,
            end_char: 10 + content.chars().count() as i64,
            score: None,
        },
        version: Some(id()),
        excerpt: excerpt.to_owned(),
        start_char: 0,
    }
}

#[cfg(test)]
pub(crate) fn test_generation(content: &str, excerpt: &str) -> StudioGeneration {
    StudioGeneration {
        text: String::new(),
        context_plan: Value::Null,
        sources: Vec::new(),
        offered: vec![offered(content, excerpt)],
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_legacy_ready_source_offers_its_tail_without_claiming_a_version() {
        let mut db = Connection::open_in_memory().unwrap();
        store::initialize(&db).unwrap();
        let notebook = store::create_notebook(&db, "Legacy", "").unwrap();
        let notebook_id = notebook["id"].as_str().unwrap();
        let source = store::insert_source(
            &mut db,
            notebook_id,
            "历史资料",
            "text",
            vec![store::Page {
                page: None,
                text: format!("唯一结论 {} 文尾。", "前文🧪".repeat(4000)),
            }],
            None,
        )
        .unwrap();
        let source_id = source["id"].as_str().unwrap();
        db.execute(
            "UPDATE sources SET version_id=NULL WHERE id=?1",
            [source_id],
        )
        .unwrap();
        let goal = Goal::new("learning_overview", "研究概览").unwrap();
        let groups = read_groups(&db, notebook_id, &[source_id.to_owned()], &goal).unwrap();
        assert_eq!(
            groups[0].candidates.len(),
            store::source_chunks(&db, source_id).unwrap().len()
        );
        assert!(groups[0].candidates[1].chunk.content.ends_with("文尾。"));
        let input = json!({"title":"研究概览"});
        let generation = StudioGeneration {
            text: String::new(),
            context_plan: Value::Null,
            sources: Vec::new(),
            offered: evidence_for_model(input.as_object().unwrap(), "", &groups, 6144).unwrap(),
        };
        let citation = generation.citation(1, "唯一结论", 1).unwrap();
        assert!(citation.get("version_id").is_none());
        let tail = generation.citation(2, "文尾。", 1).unwrap();
        assert_eq!(
            tail["excerpt_anchor"]["start_char"],
            generation.offered[1].chunk.content.chars().count() - 3
        );
    }

    #[test]
    fn narrow_windows_kick_off_each_source_before_returning_to_another_chunk() {
        let passage = "\"样本\n".repeat(110);
        let groups: Vec<_> = (0..2)
            .map(|_| {
                let first = offered(&passage, &passage);
                let next = offered(&passage, &passage);
                SourceGroup {
                    stamp: SourceStamp {
                        id: first.chunk.source_id.clone(),
                        title: first.chunk.source_title.clone(),
                        membership: String::new(),
                        revision: String::new(),
                        version: first.version,
                        hash: String::new(),
                    },
                    inventory: Inventory::new(std::slice::from_ref(&first.chunk)),
                    candidates: vec![
                        Candidate {
                            chunk: first.chunk,
                            anchor: None,
                        },
                        Candidate {
                            chunk: next.chunk,
                            anchor: None,
                        },
                    ],
                }
            })
            .collect();
        let budget = 1500;
        let input = json!({"title":"量子实验"});
        let fields = input.as_object().unwrap();
        let system = "Generate a small cited artifact.";
        let chosen = evidence_for_model(fields, system, &groups, budget).unwrap();
        assert!(chosen.len() >= 2);
        assert_eq!(chosen[0].chunk.id, groups[0].candidates[0].chunk.id);
        assert_eq!(chosen[1].chunk.id, groups[1].candidates[0].chunk.id);
        let payload = serde_json::to_string(&Prompt {
            fields,
            evidence: chosen
                .iter()
                .enumerate()
                .map(|(idx, entry)| prompt_evidence(&entry.chunk, idx + 1, &entry.excerpt))
                .collect(),
        })
        .unwrap();
        assert!(payload.starts_with(r#"{"title":"量子实验","evidence":["#));
        assert!(system.len() + payload.len() + 2 * context_plan::MESSAGE_FRAMING <= budget);
    }
}
