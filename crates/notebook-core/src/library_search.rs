//! Record-level library search. Independent of the notebook chat selection and its chunk limits.
use crate::{ApiError, AppState, Result, providers, required, retrieval, store};
use retrieval::Chunk;
use rusqlite::{Connection, params};
use serde_json::{Value, json};
use std::collections::{BTreeSet, HashMap, HashSet};

const MAX_NOTEBOOKS: usize = 50;
const SOURCE_SCOPE: &str = "(?1 IS NULL OR s.id IN (
    SELECT source_id FROM notebook_sources WHERE notebook_id IN (SELECT value FROM json_each(?1))
))";
const NO_INDEX: &str = "text_fallback_no_index";
const DIMENSION_MISMATCH: &str = "text_fallback_index_dimension_mismatch";

#[derive(Clone, Copy, Eq, Hash, Ord, PartialEq, PartialOrd)]
enum Kind {
    Insight,
    Note,
    Source,
}
impl Kind {
    fn name(self) -> &'static str {
        match self {
            Self::Source => "source",
            Self::Note => "note",
            Self::Insight => "insight",
        }
    }
}

struct Options {
    notebooks: BTreeSet<String>,
    kinds: HashSet<Kind>,
    vector: bool,
    offset: usize,
    limit: usize,
}
impl Options {
    fn parse(body: &Value) -> Result<Self> {
        let fields = body
            .as_object()
            .ok_or_else(|| ApiError::validation("搜索参数必须是对象"))?;
        if fields.keys().any(|key| {
            !matches!(
                key.as_str(),
                "query" | "notebook_id" | "notebook_ids" | "mode" | "kinds" | "limit" | "offset"
            )
        }) {
            return Err(ApiError::validation(
                "全库搜索仅接受 query、notebook_id、notebook_ids、mode、kinds、limit 和 offset",
            ));
        }
        let mut notebooks = BTreeSet::new();
        if let Some(value) = body.get("notebook_id") {
            notebooks.insert(notebook_id(value)?);
        }
        if let Some(value) = body.get("notebook_ids") {
            let list = value
                .as_array()
                .filter(|items| items.len() <= MAX_NOTEBOOKS)
                .ok_or_else(|| ApiError::validation("notebook_ids 必须是最多 50 项的列表"))?;
            for id in list {
                notebooks.insert(notebook_id(id)?);
            }
        }
        if notebooks.len() > MAX_NOTEBOOKS {
            return Err(ApiError::validation("最多可搜索 50 本选定的笔记本"));
        }
        let vector = match body.get("mode") {
            None => false,
            Some(value) => match value.as_str() {
                Some("text") => false,
                Some("vector") => true,
                _ => return Err(ApiError::validation("全库检索模式必须是 text 或 vector")),
            },
        };
        let kinds = if let Some(value) = body.get("kinds") {
            value
                .as_array()
                .filter(|items| items.len() <= 3)
                .ok_or_else(|| ApiError::validation("kinds 必须是最多 3 项的列表"))?
                .iter()
                .map(|value| match value.as_str() {
                    Some("source") => Ok(Kind::Source),
                    Some("note") => Ok(Kind::Note),
                    Some("insight") => Ok(Kind::Insight),
                    _ => Err(ApiError::validation("kinds 仅接受 source、note、insight")),
                })
                .collect::<Result<HashSet<_>>>()?
        } else if vector {
            HashSet::from([Kind::Source])
        } else {
            HashSet::from([Kind::Source, Kind::Insight, Kind::Note])
        };
        if vector && kinds.iter().any(|kind| *kind != Kind::Source) {
            return Err(ApiError::validation(
                "向量检索仅支持已建立索引的资料；检索笔记或洞见请选择文本",
            ));
        }
        Ok(Self {
            notebooks,
            kinds,
            vector,
            limit: number(body, "limit", 20, 1..=50)?,
            offset: number(body, "offset", 0, 0..=u32::MAX)?,
        })
    }
}

fn checked_scope(db: &Connection, notebooks: &BTreeSet<String>) -> Result<Option<String>> {
    for id in notebooks {
        store::notebook(db, id)?;
    }
    Ok((!notebooks.is_empty())
        .then(|| serde_json::to_string(notebooks))
        .transpose()?)
}

fn number(
    body: &Value,
    key: &str,
    default: usize,
    range: std::ops::RangeInclusive<u32>,
) -> Result<usize> {
    let Some(value) = body.get(key) else {
        return Ok(default);
    };
    value
        .as_u64()
        .and_then(|n| u32::try_from(n).ok())
        .filter(|n| range.contains(n))
        .map(|n| n as usize)
        .ok_or_else(|| {
            ApiError::validation(format!(
                "{key} 必须是 {} 至 {} 的整数",
                range.start(),
                range.end()
            ))
        })
}

fn notebook_id(value: &Value) -> Result<String> {
    value
        .as_str()
        .filter(|id| {
            !id.is_empty()
                && id.len() <= 100
                && id
                    .bytes()
                    .all(|b| b.is_ascii_alphanumeric() || matches!(b, b':' | b'_' | b'-'))
        })
        .map(str::to_owned)
        .ok_or_else(|| ApiError::validation("笔记本 ID 格式无效"))
}

#[derive(Default)]
struct Candidates {
    chunks: Vec<Chunk>,
    notebook_by_note: HashMap<String, String>,
    source_by_insight: HashMap<String, (String, String)>,
}

impl Candidates {
    fn load(db: &Connection, options: &Options, selection: Option<&str>) -> Result<Self> {
        let mut candidates = Self::default();
        if options.kinds.contains(&Kind::Source) {
            let mut stmt = db.prepare(&format!(
                "{} WHERE s.status='ready' AND {SOURCE_SCOPE}",
                store::CHUNK_SELECT
            ))?;
            candidates.chunks = stmt
                .query_map([&selection], store::chunk_row)?
                .collect::<rusqlite::Result<_>>()?;
        }
        if options.kinds.contains(&Kind::Note) {
            let mut stmt = db.prepare(
                "SELECT id,notebook_id,title,content FROM notes
                WHERE ?1 IS NULL OR notebook_id IN (SELECT value FROM json_each(?1))",
            )?;
            let mut rows = stmt.query([&selection])?;
            while let Some(row) = rows.next()? {
                let id: String = row.get(0)?;
                candidates.append(Kind::Note, &id, row.get(2)?, row.get(3)?);
                candidates.notebook_by_note.insert(id, row.get(1)?);
            }
        }
        if options.kinds.contains(&Kind::Insight) {
            let mut stmt = db.prepare(&format!(
                "SELECT i.id,i.title,i.content,s.id,s.title
                FROM source_insights i JOIN sources s ON s.id=i.source_id
                WHERE s.status='ready' AND {SOURCE_SCOPE}"
            ))?;
            let mut rows = stmt.query([&selection])?;
            while let Some(row) = rows.next()? {
                let id: String = row.get(0)?;
                candidates.append(Kind::Insight, &id, row.get(1)?, row.get(2)?);
                candidates
                    .source_by_insight
                    .insert(id, (row.get(3)?, row.get(4)?));
            }
        }
        Ok(candidates)
    }

    fn append(&mut self, kind: Kind, id: &str, title: String, mut content: String) {
        if content.trim().is_empty() {
            content.clone_from(&title);
        }
        let page = store::Page {
            page: None,
            text: content,
        };
        for mut chunk in retrieval::chunk_pages(id, &title, &[page]) {
            chunk.id = format!("{}:{id}:{:010}", kind.name(), chunk.ordinal);
            self.chunks.push(chunk);
        }
    }

    fn page(&self, ranked: Vec<Chunk>, options: &Options, mode: &str) -> Value {
        let mut seen = HashSet::new();
        let mut grouped = Vec::new();
        // Input is already in descending relevance order, so the first passage is best.
        for chunk in ranked {
            let kind = if chunk.id.starts_with("note:") {
                Kind::Note
            } else if chunk.id.starts_with("insight:") {
                Kind::Insight
            } else {
                Kind::Source
            };
            if seen.insert((kind, chunk.source_id.clone())) {
                grouped.push((kind, chunk));
            }
        }
        grouped.sort_unstable_by(|(kind_a, a), (kind_b, b)| {
            b.score
                .unwrap_or_default()
                .total_cmp(&a.score.unwrap_or_default())
                .then(kind_a.cmp(kind_b))
                .then(a.source_id.cmp(&b.source_id))
        });
        let total = grouped.len();
        let results = grouped.into_iter().skip(options.offset).take(options.limit).map(|(kind, chunk)| {
            let id = &chunk.source_id;
            let mut hit = json!({"kind":kind.name(),"id":id,"title":chunk.source_title,"content":chunk.content,"score":chunk.score});
            match kind {
                Kind::Source => {
                    hit["chunk_id"] = json!(chunk.id);
                    hit["page"] = json!(chunk.page);
                }
                Kind::Note => hit["notebook_id"] = json!(self.notebook_by_note[id]),
                Kind::Insight => {
                    let (source_id, source_title) = &self.source_by_insight[id];
                    hit["source_id"] = json!(source_id);
                    hit["source_title"] = json!(source_title);
                }
            }
            hit
        }).collect::<Vec<_>>();
        let end = options.offset.saturating_add(results.len());
        json!({"results":results,"mode":mode,"total_count":total,"next_offset":(end < total).then_some(end)})
    }
}

enum Ranking {
    Text(&'static str),
    Vector {
        fingerprint: String,
        query: Vec<f64>,
    },
}

async fn vector_ranking(state: &AppState, options: &Options, query: &str) -> Result<Ranking> {
    let provider = match providers::snapshot(state, None).await {
        Ok(provider)
            if provider["embedding_model"]
                .as_str()
                .is_some_and(|s| !s.is_empty()) =>
        {
            provider
        }
        Ok(_) => return Ok(Ranking::Text("text_fallback_no_embedding_model")),
        Err(error) if error.code == "validation" => {
            return Ok(Ranking::Text("text_fallback_no_embedding_model"));
        }
        Err(error) => return Err(error),
    };
    let fingerprint = providers::fingerprint(&provider);
    let fp = fingerprint.clone();
    let notebooks = options.notebooks.clone();
    let has_index = state
        .db(move |db| {
            let selection = checked_scope(db, &notebooks)?;
            Ok(db.query_row(
                &format!(
                    "SELECT EXISTS(SELECT 1 FROM embeddings e
            JOIN chunks c ON c.id=e.chunk_id JOIN sources s ON s.id=c.source_id
            WHERE s.status='ready' AND {SOURCE_SCOPE} AND e.fingerprint=?2)"
                ),
                params![selection, fp],
                |row| row.get::<_, bool>(0),
            )?)
        })
        .await?;
    if !has_index {
        return Ok(Ranking::Text(NO_INDEX));
    }
    match providers::embed(state, &provider, &[query.to_owned()]).await {
        Ok(vectors) => Ok(Ranking::Vector {
            fingerprint,
            query: vectors
                .into_iter()
                .next()
                .ok_or_else(|| ApiError::provider("模型未返回检索向量"))?,
        }),
        Err(_) => Ok(Ranking::Text("text_fallback_embedding_error")),
    }
}

fn vector_chunks(
    db: &Connection,
    selection: Option<&str>,
    fingerprint: &str,
    query: &[f64],
) -> Result<std::result::Result<Vec<Chunk>, &'static str>> {
    let mut stmt = db.prepare(&format!(
        "SELECT scoped.*, e.vector, e.dimensions FROM ({} WHERE s.status='ready' AND {SOURCE_SCOPE}) scoped
         JOIN embeddings e ON e.chunk_id=scoped.id WHERE e.fingerprint=?2",
        store::CHUNK_SELECT
    ))?;
    let mut rows = stmt.query(params![selection, fingerprint])?;
    let mut indexed = false;
    let mut ranked = Vec::new();
    while let Some(row) = rows.next()? {
        indexed = true;
        let raw: String = row.get(9)?;
        let dimensions: i64 = row.get(10)?;
        let vector: Vec<f64> = serde_json::from_str(&raw)?;
        if vector.len() != query.len() || dimensions != vector.len() as i64 {
            return Ok(Err(DIMENSION_MISMATCH));
        }
        if let Some(score) = retrieval::cosine(&vector, query).filter(|score| *score >= 0.2) {
            let mut chunk = store::chunk_row(row)?;
            chunk.score = Some(score);
            ranked.push(chunk);
        }
    }
    if !indexed {
        return Ok(Err(NO_INDEX));
    }
    Ok(Ok(ranked))
}

enum Snapshot {
    Text(Candidates, &'static str),
    Vector(Vec<Chunk>, String),
}

pub(crate) async fn search(state: &AppState, body: &Value) -> Result<Value> {
    let query = required(body, "query", 4000)?;
    let options = Options::parse(body)?;
    let ranking = if options.vector && !options.kinds.is_empty() {
        vector_ranking(state, &options, &query).await?
    } else {
        Ranking::Text(if options.vector { "vector" } else { "text" })
    };
    let (options, snapshot) = state
        .db(move |db| {
            // Resolve live membership in the same DB operation as results, after any provider await.
            let selection = checked_scope(db, &options.notebooks)?;
            let selection = selection.as_deref();
            let mode = match ranking {
                Ranking::Text(mode) => mode,
                Ranking::Vector { fingerprint, query } => {
                    match vector_chunks(db, selection, &fingerprint, &query)? {
                        Ok(ranked) => {
                            // An offset from another model or query vector cannot continue this ranking.
                            let ranking_id = retrieval::hash(&format!(
                                "{fingerprint}\n{}",
                                serde_json::to_string(&query)?
                            ));
                            return Ok((options, Snapshot::Vector(ranked, ranking_id)));
                        }
                        Err(fallback) => fallback,
                    }
                }
            };
            let candidates = Candidates::load(db, &options, selection)?;
            Ok((options, Snapshot::Text(candidates, mode)))
        })
        .await?;
    // Text tokenization and final grouping/sorting don't need the workspace DB lock.
    tokio::task::spawn_blocking(move || match snapshot {
        Snapshot::Text(candidates, mode) => {
            let ranked = retrieval::bm25(&candidates.chunks, &query, usize::MAX);
            candidates.page(ranked, &options, mode)
        }
        Snapshot::Vector(mut ranked, ranking_id) => {
            ranked.sort_unstable_by(|a, b| {
                b.score
                    .unwrap_or_default()
                    .total_cmp(&a.score.unwrap_or_default())
                    .then(a.id.cmp(&b.id))
            });
            let mut page = Candidates::default().page(ranked, &options, "vector");
            page["ranking_id"] = json!(ranking_id);
            page
        }
    })
    .await
    .map_err(|_| ApiError::internal("搜索任务中断，请重试"))
}
