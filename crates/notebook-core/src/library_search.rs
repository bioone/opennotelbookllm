//! Record-level library search. Independent of the notebook chat selection and its chunk limits.
//!
//! # Three paths, one hybrid definition
//!
//! * `text` ranks with BM25 over the scoped candidates.
//! * `vector` ranks with exact cosine over the scoped indexed rows, keeping its
//!   documented 0.2 similarity floor.
//! * `hybrid` is the *notebook chat's* fusion, not a second algorithm:
//!   `retrieval::bm25` over the same candidates the text path reads,
//!   `retrieval::cosine` over the scoped indexed rows, and `retrieval::fuse`
//!   (reciprocal rank fusion, one shared constant, the top
//!   [`retrieval::RRF_DEPTH`] of each list) over the two. The chat reaches the
//!   same three functions in `api::rank_chunks`, and
//!   `tests/search_hybrid_contract.rs` recomputes the fused order from those
//!   public pieces and compares it with this endpoint's response hit by hit.
//!
//! Deliberate differences, all of them visible in the receipt:
//!
//! * The chat truncates the fused list to the requested limit; here the fused
//!   list is kept whole and the *records* are paged, so `total_count` and
//!   `offset` stay meaningful for a grouped result. The fused order is the same.
//! * A text fallback ranks the whole sparse list, exactly like `text` mode, so a
//!   missing index can never silently shorten a page.
//! * `mode` alone cannot say which request asked for the ranking and whether a
//!   fallback happened, which is what `explain: true` adds: the receipt names
//!   the requested path, the ranking that ran, the fallback reason, the rows
//!   read and where the time went.
//!
//! # What is read
//!
//! Both the candidate text and the vectors are read *in scope*: the notebook
//! (and, where given, the source or record) filter is part of the statement, so
//! an out-of-scope row is never read back and then discarded.
//! `store::scoped_vectors` is the vector-path counterpart of
//! `store::scoped_chunks_sql`, and the receipt reports the engine's own
//! `vm_steps` next to our row counts, so the row counts are checkable rather
//! than merely asserted.
use crate::{ApiError, AppState, Result, providers, record_index, required, retrieval, store};
use record_index::{Kind, SOURCE_SCOPE};
use retrieval::Chunk;
use rusqlite::{Connection, StatementStatus, params};
use crate::retrieval::stats::{SearchTrace, StageSpan};
use serde_json::{Value, json};
use std::collections::{BTreeSet, HashMap, HashSet};
use std::time::Instant;

mod lexical;

const MAX_NOTEBOOKS: usize = 50;
const NO_INDEX: &str = "text_fallback_no_index";
const DIMENSION_MISMATCH: &str = "text_fallback_index_dimension_mismatch";
const NO_EMBEDDING_MODEL: &str = "text_fallback_no_embedding_model";
const EMBEDDING_ERROR: &str = "text_fallback_embedding_error";
/// The short name of the same four reasons, for the receipt. `mode` says what
/// ranked; `fallback` says why the dense half was not used.
fn fallback_reason(mode: &'static str) -> Option<&'static str> {
    match mode {
        NO_EMBEDDING_MODEL => Some("no_embedding_model"),
        NO_INDEX => Some("no_index"),
        EMBEDDING_ERROR => Some("embedding_error"),
        DIMENSION_MISMATCH => Some("index_dimension_mismatch"),
        _ => None,
    }
}
/// The mode names a request may report. `hybrid` is the chat-defined fusion.
const TEXT: &str = "text";
const VECTOR: &str = "vector";
const HYBRID: &str = "hybrid";
pub(crate) const ASK_PASSAGE_POSITION: &str = "_ask_passage_position";

#[derive(Clone, Copy, PartialEq, Eq)]
enum Requested {
    Text,
    Vector,
    Hybrid,
}

impl Requested {
    fn name(self) -> &'static str {
        match self {
            Self::Text => TEXT,
            Self::Vector => VECTOR,
            Self::Hybrid => HYBRID,
        }
    }
}

#[derive(Clone)]
struct Options {
    notebooks: BTreeSet<String>,
    kinds: HashSet<Kind>,
    requested: Requested,
    explain: bool,
    ask_positions: bool,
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
                "query"
                    | "notebook_id"
                    | "notebook_ids"
                    | "mode"
                    | "kinds"
                    | "limit"
                    | "offset"
                    | "explain"
            )
        }) {
            return Err(ApiError::validation(
                "全库搜索仅接受 query、notebook_id、notebook_ids、mode、kinds、limit、offset 和 explain",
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
        let requested = match body.get("mode") {
            None => Requested::Text,
            Some(value) => match value.as_str() {
                Some(TEXT) => Requested::Text,
                Some(VECTOR) => Requested::Vector,
                Some(HYBRID) => Requested::Hybrid,
                _ => {
                    return Err(ApiError::validation(
                        "全库检索模式必须是 text、vector 或 hybrid",
                    ));
                }
            },
        };
        let explain = body
            .get("explain")
            .map(|value| {
                value
                    .as_bool()
                    .ok_or_else(|| ApiError::validation("explain 必须是布尔值"))
            })
            .transpose()?
            .unwrap_or(false);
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
            requested,
            explain,
            ask_positions: false,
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

/// What one search read, in the terms the receipt reports.
#[derive(Clone, Copy, Default)]
struct Counts {
    /// Candidate chunk rows materialized from `chunks`.
    chunks: usize,
    /// Candidate rows materialized from `notes`.
    notes: usize,
    /// Candidate rows materialized from `source_insights`.
    insights: usize,
    /// Embedding rows read from `embeddings` / `record_embeddings`.
    vectors: usize,
    sql_vm_steps: i64,
    sql_statement_runs: i64,
}

impl Counts {
    fn read_total(&self) -> usize {
        self.chunks + self.notes + self.insights + self.vectors
    }
}

/// SQLite's own counters for one prepared statement, read before and after a
/// statement runs. The receipt reports them next to our row counts, so the
/// counts can be checked against the engine instead of only against our loops.
#[derive(Clone, Copy, Default)]
struct SqlCounters {
    vm_steps: i64,
    statement_runs: i64,
}

impl SqlCounters {
    fn before(statement: &rusqlite::Statement<'_>) -> Self {
        Self {
            vm_steps: i64::from(statement.get_status(StatementStatus::VmStep)),
            statement_runs: i64::from(statement.get_status(StatementStatus::Run)),
        }
    }

    fn add_to(self, statement: &rusqlite::Statement<'_>, counts: &mut Counts) {
        counts.sql_vm_steps +=
            i64::from(statement.get_status(StatementStatus::VmStep)) - self.vm_steps;
        counts.sql_statement_runs +=
            i64::from(statement.get_status(StatementStatus::Run)) - self.statement_runs;
    }
}

#[derive(Default)]
struct Candidates {
    chunks: Vec<Chunk>,
    notebook_by_note: HashMap<String, String>,
    source_by_insight: HashMap<String, (String, String)>,
    counts: Counts,
    lexical: lexical::LexicalRead,
    /// Set by the index path when the ranking was produced before any body
    /// was fetched: the page reads this instead of scoring `chunks` again.
    prepared: Option<Prepared>,
}

/// A ranking already grouped by record: the rows that may be paged, in page
/// order, plus the number of matching records before the offset. Only the
/// bodies the requested page returns are materialized, so a broad query does
/// not load the whole scope to answer one page.
#[derive(Default)]
struct Prepared {
    records: Vec<(Kind, Chunk)>,
    total: usize,
    /// Passages scored from the index before grouping.
    ranked: usize,
}

/// The stable group tie order after the score: `insight < note < source`,
/// matching `Kind`'s derived order.
fn kind_rank(kind: Kind) -> u8 {
    match kind {
        Kind::Insight => 0,
        Kind::Note => 1,
        Kind::Source => 2,
    }
}

fn kind_of(chunk: &Chunk) -> Kind {
    if chunk.id.starts_with("note:") {
        Kind::Note
    } else if chunk.id.starts_with("insight:") {
        Kind::Insight
    } else {
        Kind::Source
    }
}

impl Candidates {
    /// The scoped text candidates: exactly what `text` mode ranks, and the sparse
    /// half of the fusion. The source filter is in the statement, so selecting one
    /// source reads only that source's chunks.
    fn load(db: &Connection, options: &Options, selection: Option<&str>) -> Result<Self> {
        Self::load_filtered(db, options, selection, None)
    }

    fn load_filtered(
        db: &Connection, options: &Options, selection: Option<&str>, terms: Option<&str>,
    ) -> Result<Self> {
        let mut candidates = Self::default();
        if options.kinds.contains(&Kind::Source) {
            let mut stmt = db.prepare(&format!(
                "{} WHERE s.status='ready' AND {SOURCE_SCOPE}{}",
                store::CHUNK_SELECT, lexical::filter(Kind::Source, terms)
            ))?;
            let before = SqlCounters::before(&stmt);
            {
                let mut rows = lexical::rows(&mut stmt, selection, terms)?;
                while let Some(row) = rows.next()? {
                    candidates.chunks.push(store::chunk_row(row)?);
                }
            }
            candidates.counts.chunks = candidates.chunks.len();
            before.add_to(&stmt, &mut candidates.counts);
        }
        if options.kinds.contains(&Kind::Note) {
            let mut stmt = db.prepare(&format!(
                "SELECT id,notebook_id,title,content FROM notes
                WHERE (?1 IS NULL OR notebook_id IN (SELECT value FROM json_each(?1))){}",
                lexical::filter(Kind::Note, terms)
            ))?;
            let before = SqlCounters::before(&stmt);
            {
                let mut rows = lexical::rows(&mut stmt, selection, terms)?;
                while let Some(row) = rows.next()? {
                    let id: String = row.get(0)?;
                    candidates.append(Kind::Note, &id, row.get(2)?, row.get(3)?);
                    candidates.notebook_by_note.insert(id, row.get(1)?);
                    candidates.counts.notes += 1;
                }
            }
            before.add_to(&stmt, &mut candidates.counts);
        }
        if options.kinds.contains(&Kind::Insight) {
            let mut stmt = db.prepare(&format!(
                "SELECT i.id,i.title,i.content,s.id,s.title
                FROM source_insights i JOIN sources s ON s.id=i.source_id
                WHERE s.status='ready' AND {SOURCE_SCOPE}{}",
                lexical::filter(Kind::Insight, terms)
            ))?;
            let before = SqlCounters::before(&stmt);
            {
                let mut rows = lexical::rows(&mut stmt, selection, terms)?;
                while let Some(row) = rows.next()? {
                    let id: String = row.get(0)?;
                    candidates.append(Kind::Insight, &id, row.get(1)?, row.get(2)?);
                    candidates
                        .source_by_insight
                        .insert(id, (row.get(3)?, row.get(4)?));
                    candidates.counts.insights += 1;
                }
            }
            before.add_to(&stmt, &mut candidates.counts);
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

    fn page(&self, ranked: Vec<Chunk>, options: &Options, mode: &str) -> Page {
        if let Some(prepared) = &self.prepared {
            return self.render(&prepared.records, prepared.total, options, mode);
        }
        let grouped = Self::grouped(ranked);
        let total = grouped.len();
        self.render(&grouped, total, options, mode)
    }

    /// One record per (kind, record id): the first passage in ranked order is
    /// its best, then records sort by score, kind and record id.
    fn grouped(ranked: Vec<Chunk>) -> Vec<(Kind, Chunk)> {
        let mut seen = HashSet::new();
        let mut grouped = Vec::new();
        // Input is already in descending relevance order, so the first passage is best.
        for chunk in ranked {
            let kind = kind_of(&chunk);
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
        grouped
    }

    /// Render one page from an already grouped ranking. `total` is the number
    /// of grouped records before paging, which a bounded top-K ranking cannot
    /// recover from the kept rows alone.
    fn render(&self, grouped: &[(Kind, Chunk)], total: usize, options: &Options, mode: &str) -> Page {
        let results = grouped
            .iter()
            .skip(options.offset)
            .take(options.limit)
            .map(|(kind, chunk)| self.hit(*kind, chunk, options, mode))
            .collect::<Vec<_>>();
        let end = options.offset.saturating_add(results.len());
        Page {
            returned: results.len(),
            total,
            value: json!({"results":results,"mode":mode,"total_count":total,"next_offset":(end < total).then_some(end)}),
        }
    }

    fn hit(&self, kind: Kind, chunk: &Chunk, options: &Options, mode: &str) -> Value {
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
        if options.ask_positions && kind != Kind::Source {
            // Pure vector rows carry the ranked passage ordinal but no text offset.
            hit[ASK_PASSAGE_POSITION] = json!({
                "ordinal": chunk.ordinal,
                "start_char": (mode != VECTOR).then_some(chunk.start_char),
            });
        }
        hit
    }
}

/// One page of grouped records, plus the counts a receipt reports.
struct Page {
    value: Value,
    total: usize,
    returned: usize,
}

/// The dense half of a dense request: an embedded query and the fingerprint it
/// belongs to, or the reason the library fell back to text.
enum Dense {
    Query {
        fingerprint: String,
        query: Vec<f64>,
    },
    Text(&'static str),
}

/// The query vector one search runs with. Resolved before the workspace is
/// locked, because embedding is a network call and must not hold the connection.
async fn dense_query(state: &AppState, options: &Options, query: &str) -> Result<Dense> {
    let provider = match providers::snapshot(state, None).await {
        Ok(provider) if crate::jobs::check_embedding_model(&provider).is_ok() => provider,
        Ok(_) => return Ok(Dense::Text(NO_EMBEDDING_MODEL)),
        Err(error) if error.code == "validation" => return Ok(Dense::Text(NO_EMBEDDING_MODEL)),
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
        return Ok(Dense::Text(NO_INDEX));
    }
    match providers::embed(state, &provider, &[query.to_owned()]).await {
        Ok(vectors) => Ok(Dense::Query {
            fingerprint,
            query: vectors
                .into_iter()
                .next()
                .ok_or_else(|| ApiError::provider("模型未返回检索向量"))?,
        }),
        Err(_) => Ok(Dense::Text(EMBEDDING_ERROR)),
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

/// The scoped, exact vector candidates of the `vector` page: these rows carry
/// their text, because a vector hit has no candidate list behind it.
///
/// The second value is the text-fallback reason when the vectors cannot be used
/// at all. A partially read row set survives that path, so a receipt can still
/// say how far the read got.
fn vector_candidates(
    db: &Connection,
    options: &Options,
    selection: Option<&str>,
    fingerprint: &str,
    query: &[f64],
) -> Result<(Candidates, Option<&'static str>)> {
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
        let before = SqlCounters::before(&stmt);
        let mut mismatch = false;
        {
            let mut rows = stmt.query(params![selection, fingerprint])?;
            while let Some(row) = rows.next()? {
                indexed = true;
                candidates.counts.vectors += 1;
                let raw: String = row.get(9)?;
                let dimensions: i64 = row.get(10)?;
                let Ok(vector) = retrieval::decode_vector(&raw) else {
                    mismatch = true;
                    break;
                };
                if vector.len() != query.len() || dimensions != vector.len() as i64 {
                    mismatch = true;
                    break;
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
        before.add_to(&stmt, &mut candidates.counts);
        if mismatch {
            // A row that cannot be ranked means half the scope would win by
            // accident: the caller falls back to text, like the chat does.
            return Ok((candidates, Some(DIMENSION_MISMATCH)));
        }
    }
    if !indexed {
        return Ok((candidates, Some(NO_INDEX)));
    }
    Ok((candidates, None))
}

/// The dense half of the fusion: exact cosine over the *scoped* indexed rows,
/// keyed by the passage the sparse read already produced. Ids and vectors only —
/// the candidate text is not read twice, and a row outside the requested scope is
/// never read at all, because the filter is part of the statement.
fn dense_rows(
    db: &Connection,
    options: &Options,
    selection: Option<&str>,
    fingerprint: &str,
    query: &[f64],
) -> Result<(Vec<(Kind, Vec<store::VectorRow>)>, Counts, Option<&'static str>)> {
    let mut rows = Vec::new();
    let mut counts = Counts::default();
    for kind in Kind::ALL
        .into_iter()
        .filter(|kind| options.kinds.contains(kind))
    {
        let scoped = store::scoped_vectors(db, kind, selection, None, fingerprint)?;
        counts.vectors += scoped.rows.len();
        counts.sql_vm_steps += scoped.vm_steps;
        counts.sql_statement_runs += scoped.statement_runs;
        if scoped.dimension_mismatch || scoped.rows.iter().any(|row| row.vector.len() != query.len()) {
            // The chat refuses a mixed or stale fingerprint the same way: ranking
            // with half the vectors would silently change what the scope means.
            return Ok((rows, counts, Some(DIMENSION_MISMATCH)));
        }
        rows.push((kind, scoped.rows));
    }
    Ok((rows, counts, None))
}

/// The dense list the fusion consumes. Rules kept from the chat: strictly
/// positive similarity only, and every passage of an insight takes the best
/// similarity of that insight's passages. The list is built in candidate order,
/// so the fusion's stable sort cannot depend on the order the rows came back in.
fn dense_list(
    candidates: &[Chunk],
    dense: &[(Kind, Vec<store::VectorRow>)],
    query: &[f64],
) -> Vec<Chunk> {
    let mut chunks = HashMap::<String, f64>::new();
    let mut records = HashMap::<String, f64>::new();
    for (kind, rows) in dense {
        for row in rows {
            let Some(score) = retrieval::cosine(&row.vector, query) else {
                continue;
            };
            match &row.key {
                store::VectorKey::Chunk(chunk_id) => {
                    chunks.insert(chunk_id.clone(), score);
                }
                store::VectorKey::Record { record_id, ordinal } => match kind {
                    Kind::Note => {
                        chunks.insert(
                            record_index::passage_id(Kind::Note, record_id, *ordinal),
                            score,
                        );
                    }
                    Kind::Insight => {
                        records
                            .entry(record_id.clone())
                            .and_modify(|best| *best = best.max(score))
                            .or_insert(score);
                    }
                    Kind::Source => unreachable!("a source vector is keyed by its chunk"),
                },
            }
        }
    }
    candidates
        .iter()
        .filter_map(|chunk| {
            let score = if chunk.id.starts_with("note:") {
                chunks.get(&chunk.id).copied()
            } else if chunk.id.starts_with("insight:") {
                records.get(&chunk.source_id).copied()
            } else {
                chunks.get(&chunk.id).copied()
            }
            .filter(|score| *score > retrieval::HYBRID_DENSE_MIN_SCORE)?;
            let mut ranked = chunk.clone();
            ranked.score = Some(score);
            Some(ranked)
        })
        .collect()
}

/// How many records one Ask term may contribute to the evidence list. Ask never
/// pages, so this is both the page size and the fusion's over-fetch limit.
const ASK_LIMIT: usize = 10;

/// The one place Ask's retrieval shape is written: every kind, ten records, no
/// paging and no receipt. `requested` only names the path.
fn ask_options(requested: Requested) -> Options {
    Options {
        notebooks: BTreeSet::new(),
        kinds: HashSet::from(Kind::ALL),
        requested,
        explain: false,
        ask_positions: true,
        limit: ASK_LIMIT,
        offset: 0,
    }
}

/// The one Ask refusal that also exists in the chat and the library search: an
/// index whose dimensions disagree with the current model cannot be ranked.
fn ask_index_mismatch() -> ApiError {
    ApiError::provider("Ask 的索引与当前向量模型维度不一致，请重建索引")
}

/// Ask uses the same indexed, scoped results, without a text fallback unless requested.
pub(crate) fn ask_hits(
    db: &Connection,
    scope: Option<&str>,
    fingerprint: &str,
    query: &[f64],
) -> Result<Vec<Value>> {
    let options = ask_options(Requested::Vector);
    let (mut candidates, fallback) = vector_candidates(db, &options, scope, fingerprint, query)?;
    match fallback {
        None => {
            let mut ranked = std::mem::take(&mut candidates.chunks);
            sort_vector_hits(&mut ranked);
            match candidates.page(ranked, &options, VECTOR).value["results"].take() {
                Value::Array(results) => Ok(results),
                _ => Err(ApiError::internal("Ask 检索结果格式无效")),
            }
        }
        Some(NO_INDEX) => Ok(Vec::new()),
        Some(_) => Err(ask_index_mismatch()),
    }
}

/// Ask's hybrid is the *same* definition as the notebook chat's and the library
/// hybrid's: [`retrieval::bm25`] over the scoped candidates and
/// [`retrieval::cosine`] over the scoped indexed rows, fused by
/// [`retrieval::fuse`] with the shared depth and dense threshold, then paged by
/// record. Ask is not a vector page topped up with text hits any more, because
/// that shape could not agree with the other two.
pub(crate) fn ask_hybrid_hits(
    db: &Connection,
    scope: Option<&str>,
    fingerprint: &str,
    query: &[f64],
    term: &str,
) -> Result<Vec<Value>> {
    let options = ask_options(Requested::Hybrid);
    let candidates = Candidates::load(db, &options, scope)?;
    let (rows, _, fallback) = dense_rows(db, &options, scope, fingerprint, query)?;
    if fallback.is_some() {
        return Err(ask_index_mismatch());
    }
    let sparse = retrieval::bm25(
        &candidates.chunks,
        term,
        retrieval::hybrid_sparse_limit(options.limit),
    );
    let dense = dense_list(&candidates.chunks, &rows, query);
    let fused = retrieval::fuse(sparse, dense, usize::MAX);
    match candidates.page(fused, &options, HYBRID).value["results"].take() {
        Value::Array(results) => Ok(results),
        _ => Err(ApiError::internal("Ask 检索结果格式无效")),
    }
}

pub(crate) fn ask_text_hits(
    db: &Connection,
    scope: Option<&str>,
    term: &str,
) -> Result<Vec<Value>> {
    let options = ask_options(Requested::Text);
    let candidates = Candidates::load(db, &options, scope)?;
    let ranked = retrieval::bm25(&candidates.chunks, term, usize::MAX);
    match candidates.page(ranked, &options, TEXT).value["results"].take() {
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

/// Everything the read phase produced for one request.
struct Read {
    /// The path the request asked for: text, vector or hybrid.
    path: &'static str,
    /// The ranking that actually runs; a `text_fallback_*` name when the dense
    /// half was not usable.
    mode: &'static str,
    fallback: Option<&'static str>,
    /// Present only when a query embedding was produced and sent.
    fingerprint: Option<String>,
    /// The digest seed of the ranking, for the paths that expose a ranking id.
    seed: Option<String>,
    /// The vector the dense half ranks against; empty when there is none.
    vector: Vec<f64>,
    candidates: Candidates,
    /// Scoped vector rows for the fusion, by kind.
    dense: Vec<(Kind, Vec<store::VectorRow>)>,
}

impl Read {
    fn exposes_ranking_id(&self) -> bool {
        self.path == HYBRID || self.mode == VECTOR
    }
}

/// The measured stages of one search. Every field is a real `Instant`
/// difference; none of them is derived from another.
#[derive(Default)]
struct Timings {
    read_us: u64,
    wait_us: u64,
    sparse_us: u64,
    dense_us: u64,
    fuse_us: u64,
    page_us: u64,
    total_us: u64,
    /// Breakdown of the sparse BM25 call for this request, if one ran.
    bm25: retrieval::Bm25Timings,
}

fn micros(started: Instant) -> u64 {
    started.elapsed().as_micros() as u64
}

/// Ranking, grouping and rendering. No workspace lock is held here.
fn answer(options: &Options, read: &Read, query: &str, started: Instant, read_us: u64, wait_us: u64) -> Value {
    let mut timings = Timings {
        read_us,
        wait_us,
        ..Default::default()
    };
    let mut sparse_ranked = 0usize;
    let mut dense_ranked = 0usize;
    let sparse_started = Instant::now();
    let mut scored_us = 0u64;
    let ranked = match read.mode {
        VECTOR => {
            let mut ranked = read.candidates.chunks.clone();
            sort_vector_hits(&mut ranked);
            dense_ranked = ranked.len();
            scored_us = micros(sparse_started);
            ranked
        }
        HYBRID => {
            // The chat's over-fetch, through the shared definition.
            let (sparse, bm25) = retrieval::bm25_with_corpus_stats(
                &read.candidates.chunks,
                query,
                retrieval::hybrid_sparse_limit(options.limit),
                None,
            );
            timings.bm25 = bm25;
            timings.sparse_us = micros(sparse_started);
            let dense_started = Instant::now();
            let dense = dense_list(&read.candidates.chunks, &read.dense, &read.vector);
            timings.dense_us = micros(dense_started);
            sparse_ranked = sparse.len();
            dense_ranked = dense.len();
            let fuse_started = Instant::now();
            let fused = retrieval::fuse(sparse, dense, usize::MAX);
            timings.fuse_us = micros(fuse_started);
            fused
        }
        // Text, and every text fallback: the sparse ranking over the scoped
        // candidates, over the whole list like `text` mode always did. The
        // index path already scored and grouped its records before returning,
        // so its page is rendered without touching a body again.
        _ => {
            if let Some(prepared) = &read.candidates.prepared {
                sparse_ranked = prepared.ranked;
                // The ranking ran while the read transaction was open; report
                // its own BM25 breakdown instead of zeros.
                timings.bm25 = read.candidates.lexical.bm25;
                Vec::new()
            } else {
                let corpus = read.candidates.lexical.snapshot.as_ref().map(|s| s.corpus);
                // Without a prepared ranking, the exhaustive scorer tokenizes
                // the candidate bodies (the scoped fallback list).
                let (sparse, bm25) = retrieval::bm25_with_corpus_stats(
                    &read.candidates.chunks,
                    query,
                    usize::MAX,
                    corpus,
                );
                timings.bm25 = bm25;
                sparse_ranked = sparse.len();
                scored_us = micros(sparse_started);
                sparse
            }
        }
    };
    if read.mode != HYBRID {
        // No fusion ran, so this is the whole ranking step.
        timings.sparse_us = scored_us;
    }
    let ranked_count = read
        .candidates
        .prepared
        .as_ref()
        .map(|prepared| prepared.ranked)
        .unwrap_or(ranked.len());
    let ranking_id = read
        .seed
        .as_ref()
        .filter(|_| read.exposes_ranking_id())
        .map(|seed| retrieval::ranking_id(seed, &ranked));
    let page_started = Instant::now();
    let Page {
        mut value,
        total,
        returned,
    } = read.candidates.page(ranked, options, read.mode);
    timings.page_us = micros(page_started);
    timings.total_us = micros(started);
    if let Some(id) = &ranking_id {
        value["ranking_id"] = json!(id);
    }
    if options.explain {
        value["receipt"] = receipt(
            options,
            read,
            sparse_ranked,
            dense_ranked,
            ranked_count,
            total,
            returned,
            &timings,
        );
    }
    value
}

fn receipt(
    options: &Options,
    read: &Read,
    sparse_ranked: usize,
    dense_ranked: usize,
    ranked: usize,
    total: usize,
    returned: usize,
    timings: &Timings,
) -> Value {
    let counts = &read.candidates.counts;
    // R4-T09: a recomputable trace. Stages are sequential spans measured inside
    // this request; parallel branches stay in `coverage` as rows so two
    // branches can never cover the same time twice. Time no stage claimed is
    // reported as `unaccounted_us`.
    let trace = SearchTrace {
        scope: json!({
            "notebooks": options.notebooks.len(),
            "kinds": options.kinds.iter().map(|kind| kind.name()).collect::<Vec<_>>(),
        }),
        mode: read.mode.to_owned(),
        rows: (counts.read_total() + read.candidates.lexical.maintenance_rows) as u64,
        bytes: if read.candidates.prepared.is_some() {
            read.candidates.lexical.body_bytes
        } else {
            read.candidates.chunks.iter().map(|chunk| chunk.content.len() as u64).sum()
        },
        sql_steps: counts.sql_statement_runs.max(0) as u64,
        wait_us: timings.wait_us,
        ready: read.candidates.lexical.scored_from_index,
        stages: vec![
            StageSpan { name: "read", micros: timings.read_us },
            StageSpan { name: "sparse", micros: timings.sparse_us },
            StageSpan { name: "dense", micros: timings.dense_us },
            StageSpan { name: "fuse", micros: timings.fuse_us },
            StageSpan { name: "page", micros: timings.page_us },
        ],
        coverage: json!({
            "sparse_rows": sparse_ranked,
            "dense_rows": dense_ranked,
            "fused_rows": ranked,
            "candidates": read.candidates.prepared.as_ref().map(|prepared| prepared.ranked).unwrap_or(read.candidates.chunks.len()),
            "grouped": total,
        }),
        total_us: timings.total_us,
    };
    json!({
        "path": read.path,
        "ranking": read.mode,
        "fallback": read.fallback,
        "fingerprint": read.fingerprint,
        "rows_read": {
            "chunks": counts.chunks,
            "notes": counts.notes,
            "insights": counts.insights,
            "vectors": counts.vectors,
            "maintenance": read.candidates.lexical.maintenance_rows,
            "read_total": counts.read_total() + read.candidates.lexical.maintenance_rows,
        },
        "lexical": read.candidates.lexical.receipt(),
        "candidates": read.candidates.prepared.as_ref().map(|prepared| prepared.ranked).unwrap_or(read.candidates.chunks.len()),
        // Passages the sparse side scored, the dense side kept, and the final
        // ranking that was grouped: in hybrid mode `ranked` is the fused list.
        "sparse_ranked": sparse_ranked,
        "dense_ranked": dense_ranked,
        "ranked": ranked,
        "grouped": total,
        "page": {"offset": options.offset, "limit": options.limit, "returned": returned},
        "sql": {"vm_steps": counts.sql_vm_steps, "statement_runs": counts.sql_statement_runs},
        "trace": trace.to_json(),
        "elapsed_us": {
            "read": timings.read_us,
            "sparse": timings.sparse_us,
            "dense": timings.dense_us,
            "fuse": timings.fuse_us,
            "page": timings.page_us,
            "total": timings.total_us,
            "bm25": timings.bm25,
        },
    })
}

/// The seed of a ranking id: the fusion's fingerprint, query vector and query
/// text, so both halves of the pair are covered. Only the digest is returned.
fn dense_seed(fingerprint: &str, vector: &[f64], query: &str) -> String {
    format!(
        "{HYBRID}\n{fingerprint}\n{}\n{query}",
        serde_json::to_string(vector).unwrap_or_default()
    )
}

/// A text fallback asked for by a dense path still needs a paging key, and it
/// must not look like a dense ranking.
fn text_seed(requested: &str, query: &str) -> String {
    format!("text_fallback\n{requested}\n{query}")
}

/// One `/api/search` library request.
///
/// Order of work: resolve the query vector (network, no lock held), read the
/// scoped candidates and vectors under the read lock, then rank outside it.
pub(crate) async fn search(state: &AppState, body: &Value) -> Result<Value> {
    let started = Instant::now();
    let query = required(body, "query", 4000)?;
    let options = Options::parse(body)?;
    // Asking for no kinds at all means no candidates, so the dense side must not
    // be consulted either: no embedding request is sent for an empty selection.
    let dense = if options.kinds.is_empty() || options.requested == Requested::Text {
        None
    } else {
        Some(dense_query(state, &options, &query).await?)
    };
    let read_started = Instant::now();
    let maintenance = if options.requested == Requested::Text && !options.kinds.is_empty() {
        lexical::prepare(state, &options).await
    } else {
        None
    };
    // The ranking step runs outside the lock and needs the query text; the read
    // phase needs it for the ranking seed, so both get their own handle.
    let query_for_rank = query.clone();
    let (options, read) = state
        .db_read(move |db| {
            // Membership, dirty flags, corpus statistics and matching text
            // must all belong to a single SQLite snapshot.
            let snapshot = db.unchecked_transaction()?;
            let db = &*snapshot;
            // Resolve live membership in the same DB operation as results, after any provider await.
            let selection = checked_scope(db, &options.notebooks)?;
            let selection = selection.as_deref();
            let requested = options.requested;
            let embedded = match &dense {
                Some(Dense::Query { fingerprint, query }) => {
                    Some((fingerprint.clone(), query.clone()))
                }
                _ => None,
            };
            let fallback = match &dense {
                Some(Dense::Text(mode)) => Some(*mode),
                _ => None,
            };
            match (requested, embedded) {
                (Requested::Hybrid, Some((fingerprint, vector))) => {
                    let sparse = Candidates::load(db, &options, selection)?;
                    let (rows, counts, dense_fallback) =
                        dense_rows(db, &options, selection, &fingerprint, &vector)?;
                    let mode = dense_fallback.unwrap_or(HYBRID);
                    let mut candidates = sparse;
                    candidates.counts.vectors = counts.vectors;
                    candidates.counts.sql_vm_steps = counts.sql_vm_steps;
                    candidates.counts.sql_statement_runs = counts.sql_statement_runs;
                    Ok((
                        options,
                        Read {
                            path: HYBRID,
                            mode,
                            fallback: dense_fallback.and_then(fallback_reason),
                            fingerprint: Some(fingerprint.clone()),
                            seed: Some(dense_seed(&fingerprint, &vector, &query)),
                            vector: if dense_fallback.is_none() { vector } else { Vec::new() },
                            candidates,
                            dense: if dense_fallback.is_none() { rows } else { Vec::new() },
                        },
                    ))
                }
                (Requested::Vector, Some((fingerprint, vector))) => {
                    let (candidates, vector_fallback) =
                        vector_candidates(db, &options, selection, &fingerprint, &vector)?;
                    Ok((
                        options,
                        Read {
                            path: VECTOR,
                            mode: vector_fallback.unwrap_or(VECTOR),
                            fallback: vector_fallback.and_then(fallback_reason),
                            fingerprint: Some(fingerprint.clone()),
                            seed: Some(dense_seed(&fingerprint, &vector, &query)),
                            vector: Vec::new(),
                            candidates,
                            dense: Vec::new(),
                        },
                    ))
                }
                // Text, and every text fallback: the sparse ranking over the
                // scoped candidates, exactly what `text` mode returns.
                _ => {
                    let candidates = if requested == Requested::Text && !options.kinds.is_empty() {
                        lexical::load(db, &options, selection, &query, maintenance)?
                    } else {
                        Candidates::load(db, &options, selection)?
                    };
                    Ok((
                        options,
                        Read {
                            path: requested.name(),
                            mode: fallback.unwrap_or(requested.name()),
                            fallback: fallback.and_then(fallback_reason),
                            fingerprint: None,
                            seed: fallback.map(|_| text_seed(requested.name(), &query)),
                            vector: Vec::new(),
                            candidates,
                            dense: Vec::new(),
                        },
                    ))
                }
            }
        })
        .await?;
    let read_us = micros(read_started);
    let wait_us = read_started.duration_since(started).as_micros() as u64;
    let page =
        tokio::task::spawn_blocking(move || answer(&options, &read, &query_for_rank, started, read_us, wait_us))
            .await
            .map_err(|_| ApiError::internal("搜索任务中断，请重试"))?;
    Ok(page)
}
