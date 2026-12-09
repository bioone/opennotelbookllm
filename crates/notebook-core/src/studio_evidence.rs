//! Scoped evidence shared by generated Studio artifacts.
use crate::{
    ApiError, AppState, Result, context_plan, jobs, providers,
    retrieval::{self, Chunk},
    store,
};
use rusqlite::{Connection, OptionalExtension, params};
use serde::Serialize;
use serde_json::{Map, Value, json};
use std::collections::HashSet;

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
const MAX_CANDIDATES_PER_SOURCE: usize = 6;
const MAX_OFFERED: usize = 24;
const MAX_EXCERPT_CHARS: usize = 500;

pub(crate) struct StudioGeneration {
    pub(crate) text: String,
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
            "start_char": entry.excerpt[..byte_start].chars().count(),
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
    chunks: Vec<Chunk>,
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
) -> Result<Vec<SourceGroup>> {
    store::notebook(db, notebook_id)?;
    let mut stmt = db.prepare(&format!(
        "{} WHERE s.id=?1 ORDER BY c.ordinal LIMIT ?2",
        store::CHUNK_SELECT
    ))?;
    let mut tail = db.prepare(&format!(
        "{} WHERE s.id=?1 ORDER BY c.ordinal DESC LIMIT 1",
        store::CHUNK_SELECT
    ))?;
    source_ids
        .iter()
        .map(|source| {
            let stamp = source_stamp(db, notebook_id, source)?.ok_or_else(|| {
                ApiError::validation("所选资料不在当前笔记本、尚未就绪或记录的来源版本不可用")
            })?;
            let mut chunks = stmt
                .query_map(
                    params![source, (MAX_CANDIDATES_PER_SOURCE - 1) as i64],
                    store::chunk_row,
                )?
                .collect::<std::result::Result<Vec<_>, _>>()?;
            if chunks.is_empty() {
                return Err(ApiError::validation("所选资料没有可引用的文字"));
            }
            let final_chunk = tail.query_row([source], store::chunk_row)?;
            if !chunks.iter().any(|chunk| chunk.id == final_chunk.id) {
                // Keep each source's first passage first, then offer its tail
                // before coming back for other early passages.
                chunks.insert(1, final_chunk);
            }
            Ok(SourceGroup { stamp, chunks })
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
}

fn prompt_evidence<'a>(chunk: &'a Chunk, number: usize, excerpt: &'a str) -> PromptEvidence<'a> {
    PromptEvidence {
        number,
        title: &chunk.source_title,
        page: chunk.page,
        excerpt,
    }
}

fn fit_excerpt(chunk: &Chunk, number: usize, allowance: usize) -> Result<Option<(&str, usize)>> {
    // Excerpts are contiguous prefixes of their own chunks. Find the longest
    // fitting Unicode prefix using the model message's actual JSON byte count.
    let ends: Vec<_> = chunk
        .content
        .char_indices()
        .map(|(byte, _)| byte)
        .chain(std::iter::once(chunk.content.len()))
        .take(MAX_EXCERPT_CHARS + 1)
        .collect();
    let (mut start, mut end) = (0, ends.len());
    while start < end {
        let middle = start + (end - start) / 2;
        let excerpt = &chunk.content[..ends[middle]];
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
    let excerpt = chunk.content[..ends[index]].trim_end();
    if excerpt.trim().is_empty() {
        return Ok(None);
    }
    let size = serde_json::to_string(&prompt_evidence(chunk, number, excerpt))?.len();
    Ok(Some((excerpt, size)))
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
    for round in 0..MAX_CANDIDATES_PER_SOURCE {
        for (index, group) in groups.iter().enumerate() {
            if offered.len() == MAX_OFFERED {
                return Ok(offered);
            }
            let Some(chunk) = group.chunks.get(round) else {
                continue;
            };
            let comma = usize::from(!offered.is_empty());
            let share = if round == 0 {
                remaining / (groups.len() - index)
            } else {
                remaining
            };
            let Some((excerpt, size)) =
                fit_excerpt(chunk, offered.len() + 1, share.saturating_sub(comma))?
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
    let notebook = notebook_id.to_owned();
    let sources = source_ids.to_vec();
    let groups = state
        .db_read(move |db| {
            let tx = db.unchecked_transaction()?;
            let groups = read_groups(&tx, &notebook, &sources)?;
            tx.commit()?;
            Ok(groups)
        })
        .await?;
    let window = context_plan::window(
        provider["source_chat_context_tokens"].as_u64(),
        provider["kind"].as_str().unwrap_or_default(),
    );
    let output = context_plan::output_reserve(window);
    let input_budget = window - output;
    let offered = evidence_for_model(fields, system, &groups, input_budget)?;
    let content = serde_json::to_string(&Prompt {
        fields,
        evidence: offered
            .iter()
            .enumerate()
            .map(|(index, entry)| prompt_evidence(&entry.chunk, index + 1, &entry.excerpt))
            .collect(),
    })?;
    if system.len() + content.len() + 2 * context_plan::MESSAGE_FRAMING > input_budget {
        return Err(ApiError::internal("Studio 模型请求超过规划预算"));
    }
    let message = json!({"role":"user", "content":content});
    let (text, _) = providers::source_chat(state, &provider, system, &[message], output).await?;
    Ok(StudioGeneration {
        text,
        sources: groups.into_iter().map(|group| group.stamp).collect(),
        offered,
    })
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
    }
}

#[cfg(test)]
pub(crate) fn test_generation(content: &str, excerpt: &str) -> StudioGeneration {
    StudioGeneration {
        text: String::new(),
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
        let groups = read_groups(&db, notebook_id, &[source_id.to_owned()]).unwrap();
        assert_eq!(groups[0].chunks.len(), MAX_CANDIDATES_PER_SOURCE);
        assert!(groups[0].chunks[1].content.ends_with("文尾。"));
        let input = json!({"title":"研究概览"});
        let generation = StudioGeneration {
            text: String::new(),
            sources: Vec::new(),
            offered: evidence_for_model(input.as_object().unwrap(), "", &groups, 6144).unwrap(),
        };
        let citation = generation.citation(1, "唯一结论", 1).unwrap();
        assert!(citation.get("version_id").is_none());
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
                    chunks: vec![first.chunk, next.chunk],
                }
            })
            .collect();
        let budget = 1500;
        let input = json!({"title":"量子实验"});
        let fields = input.as_object().unwrap();
        let system = "Generate a small cited artifact.";
        let chosen = evidence_for_model(fields, system, &groups, budget).unwrap();
        assert!(chosen.len() >= 2);
        assert_eq!(chosen[0].chunk.id, groups[0].chunks[0].id);
        assert_eq!(chosen[1].chunk.id, groups[1].chunks[0].id);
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
