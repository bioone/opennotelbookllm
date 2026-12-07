//! Record-level library search. Independent of the notebook chat selection and its chunk limits.
use crate::{ApiError, AppState, Result, providers, record_index, required, retrieval, store};
use record_index::{Kind, SOURCE_SCOPE};
use retrieval::Chunk;
use rusqlite::{Connection, params};
use serde_json::{Value, json};
use std::collections::{BTreeSet, HashMap, HashSet};

const MAX_NOTEBOOKS: usize = 50;
const NO_INDEX: &str = "text_fallback_no_index";
const DIMENSION_MISMATCH: &str = "text_fallback_index_dimension_mismatch";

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
        notebooks.extend(notebook_scope(body)?);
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
                .map(|value| {
                    value
                        .as_str()
                        .and_then(Kind::parse)
                        .ok_or_else(|| ApiError::validation("kinds 仅接受 source、note、insight"))
                })
                .collect::<Result<HashSet<_>>>()?
        } else {
            HashSet::from(Kind::ALL)
        };
        Ok(Self {
            notebooks,
            kinds,
            vector,
            limit: number(body, "limit", 20, 1..=50)?,
            offset: number(body, "offset", 0, 0..=u32::MAX)?,
        })
    }
}

pub(crate) fn notebook_scope(body: &Value) -> Result<BTreeSet<String>> {
    match body.get("notebook_ids") {
        None => Ok(BTreeSet::new()),
        Some(value) => value
            .as_array()
            .filter(|items| items.len() <= MAX_NOTEBOOKS)
            .ok_or_else(|| ApiError::validation("notebook_ids 必须是最多 50 项的列表"))?
            .iter()
            .map(notebook_id)
            .collect(),
    }
}

pub(crate) fn checked_scope(
    db: &Connection,
    notebooks: &BTreeSet<String>,
) -> Result<Option<String>> {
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
        self.chunks
            .extend(record_index::passages(kind, id, &title, content));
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
        Ok(provider) if crate::jobs::check_embedding_model(&provider).is_ok() => provider,
        Ok(_) => return Ok(Ranking::Text("text_fallback_no_embedding_model")),
        Err(error) if error.code == "validation" => {
            return Ok(Ranking::Text("text_fallback_no_embedding_model"));
        }
        Err(error) => return Err(error),
    };
    let fingerprint = providers::fingerprint(&provider);
    let fp = fingerprint.clone();
    let notebooks = options.notebooks.clone();
    let kinds = options.kinds.clone();
    let has_index = state
        .db_read(move |db| {
            let selection = checked_scope(db, &notebooks)?;
            has_vectors(
                db,
                selection.as_deref(),
                &fp,
                Kind::ALL.into_iter().filter(|kind| kinds.contains(kind)),
            )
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

pub(crate) fn has_vectors(
    db: &Connection,
    scope: Option<&str>,
    fingerprint: &str,
    kinds: impl IntoIterator<Item = Kind>,
) -> Result<bool> {
    for kind in kinds {
        if db.query_row(
            &format!("SELECT EXISTS(SELECT 1 {})", kind.indexed_from()),
            params![scope, fingerprint],
            |row| row.get::<_, bool>(0),
        )? {
            return Ok(true);
        }
    }
    Ok(false)
}

fn vector_candidates(
    db: &Connection,
    options: &Options,
    selection: Option<&str>,
    fingerprint: &str,
    query: &[f64],
) -> Result<std::result::Result<Candidates, &'static str>> {
    let mut indexed = false;
    let mut candidates = Candidates::default();
    for kind in Kind::ALL
        .into_iter()
        .filter(|kind| options.kinds.contains(kind))
    {
        let projection = match kind {
            Kind::Source => {
                "c.id,c.source_id,s.title,c.content,c.page,c.ordinal,c.start_char,c.end_char,c.content_hash,e.vector,e.dimensions"
            }
            Kind::Note => {
                "n.id,n.title,e.content,e.ordinal,n.notebook_id,NULL,NULL,NULL,e.revision,e.vector,e.dimensions"
            }
            Kind::Insight => {
                "i.id,i.title,e.content,e.ordinal,s.id,s.title,NULL,NULL,e.revision,e.vector,e.dimensions"
            }
        };
        let mut stmt = db.prepare(&format!("SELECT {projection} {}", kind.indexed_from()))?;
        let mut rows = stmt.query(params![selection, fingerprint])?;
        while let Some(row) = rows.next()? {
            indexed = true;
            let raw: String = row.get(9)?;
            let dimensions: i64 = row.get(10)?;
            let Ok(vector) = retrieval::decode_vector(&raw) else {
                return Ok(Err(DIMENSION_MISMATCH));
            };
            if vector.len() != query.len() || dimensions != vector.len() as i64 {
                return Ok(Err(DIMENSION_MISMATCH));
            }
            let Some(score) = retrieval::cosine(&vector, query).filter(|score| *score >= 0.2)
            else {
                continue;
            };
            let mut chunk = if kind == Kind::Source {
                store::chunk_row(row)?
            } else {
                let id: String = row.get(0)?;
                match kind {
                    Kind::Note => {
                        candidates.notebook_by_note.insert(id.clone(), row.get(4)?);
                    }
                    Kind::Insight => {
                        candidates
                            .source_by_insight
                            .insert(id.clone(), (row.get(4)?, row.get(5)?));
                    }
                    Kind::Source => unreachable!(),
                }
                let ordinal = row.get(3)?;
                Chunk {
                    id: record_index::passage_id(kind, &id, ordinal),
                    source_id: id,
                    source_title: row.get(1)?,
                    content: row.get(2)?,
                    ordinal,
                    page: None,
                    start_char: 0,
                    end_char: 0,
                    content_hash: row.get(8)?,
                    score: None,
                }
            };
            chunk.score = Some(score);
            candidates.chunks.push(chunk);
        }
    }
    if !indexed {
        return Ok(Err(NO_INDEX));
    }
    Ok(Ok(candidates))
}

/// Ask uses the same indexed, scoped results, without a text fallback unless requested.
pub(crate) fn ask_hits(
    db: &Connection,
    scope: Option<&str>,
    fingerprint: &str,
    query: &[f64],
) -> Result<Vec<Value>> {
    let options = Options {
        notebooks: BTreeSet::new(),
        kinds: HashSet::from(Kind::ALL),
        vector: true,
        limit: 10,
        offset: 0,
    };
    match vector_candidates(db, &options, scope, fingerprint, query)? {
        Ok(mut candidates) => {
            let mut ranked = std::mem::take(&mut candidates.chunks);
            sort_vector_hits(&mut ranked);
            match candidates.page(ranked, &options, "vector")["results"].take() {
                Value::Array(results) => Ok(results),
                _ => Err(ApiError::internal("Ask 检索结果格式无效")),
            }
        }
        Err(NO_INDEX) => Ok(Vec::new()),
        Err(_) => Err(ApiError::provider(
            "Ask 的索引与当前向量模型维度不一致，请重建索引",
        )),
    }
}

pub(crate) fn ask_text_hits(
    db: &Connection,
    scope: Option<&str>,
    term: &str,
) -> Result<Vec<Value>> {
    let options = Options {
        notebooks: BTreeSet::new(),
        kinds: HashSet::from(Kind::ALL),
        vector: false,
        limit: 10,
        offset: 0,
    };
    let candidates = Candidates::load(db, &options, scope)?;
    let ranked = retrieval::bm25(&candidates.chunks, term, usize::MAX);
    match candidates.page(ranked, &options, "text")["results"].take() {
        Value::Array(results) => Ok(results),
        _ => Err(ApiError::internal("Ask 检索结果格式无效")),
    }
}

fn sort_vector_hits(ranked: &mut [Chunk]) {
    ranked.sort_unstable_by(|a, b| {
        b.score
            .unwrap_or_default()
            .total_cmp(&a.score.unwrap_or_default())
            .then(a.id.cmp(&b.id))
    });
}

enum Snapshot {
    Text(Candidates, &'static str),
    Vector(Candidates, String),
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
        .db_read(move |db| {
            // Resolve live membership in the same DB operation as results, after any provider await.
            let selection = checked_scope(db, &options.notebooks)?;
            let selection = selection.as_deref();
            let mode = match ranking {
                Ranking::Text(mode) => mode,
                Ranking::Vector { fingerprint, query } => {
                    match vector_candidates(db, &options, selection, &fingerprint, &query)? {
                        Ok(candidates) => {
                            let seed = format!("{fingerprint}\n{}", serde_json::to_string(&query)?);
                            return Ok((options, Snapshot::Vector(candidates, seed)));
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
        Snapshot::Vector(mut candidates, seed) => {
            use sha2::{Digest, Sha256};
            let mut ranked = std::mem::take(&mut candidates.chunks);
            sort_vector_hits(&mut ranked);
            // Reject mixed offset pages when a rebuild or deletion changes the ranking.
            let mut digest = Sha256::new();
            digest.update(seed);
            for chunk in &ranked {
                digest.update(chunk.id.as_bytes());
                digest.update([0]);
                digest.update(chunk.content_hash.as_bytes());
                digest.update(chunk.score.unwrap_or_default().to_bits().to_le_bytes());
            }
            let ranking_id = format!("{:x}", digest.finalize());
            let mut page = candidates.page(ranked, &options, "vector");
            page["ranking_id"] = json!(ranking_id);
            page
        }
    })
    .await
    .map_err(|_| ApiError::internal("搜索任务中断，请重试"))
}
