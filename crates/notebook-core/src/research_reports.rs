//! Bounded research reports (G36, the T11-E slice): a question is summarized
//! against the library first, every unresolved aspect becomes the next search,
//! and at most two supplementary rounds run inside the search budget. The
//! report that is stored says three things a reader can check: each point's
//! evidence (numbered, with the excerpt the model actually saw), the aspects
//! that are still unresolved, and why the run stopped.
//!
//! Discovery here never publishes anything: the pages a round found are
//! listed in the report but stay outside the library until a person reviews
//! and imports them through the existing research inbox. The evidence quotes
//! are the search results' own text, not a reader's visit.
use crate::{ApiError, AppState, Result, context_plan, egress, id, now, providers, retrieval, store};
use axum::{
    Json, Router,
    extract::{Path, State},
    routing::{get, post},
};
use rusqlite::{Connection, OptionalExtension, TransactionBehavior, params};
use serde::Deserialize;
use serde_json::{Value, json};
use std::collections::{HashMap, HashSet};

/// The "两轮补证" the acceptance names: two supplementary rounds, at most.
const MAX_ROUNDS: usize = 2;
const MAX_BUDGET: u32 = 3;
const MAX_HITS: usize = 20;
/// Library evidence is the start of the material: enough chunks to summarize
/// against, and no more of any one chunk than a prompt needs.
const MAX_LIBRARY: usize = 8;
const MAX_LIBRARY_CHARS: usize = 1200;
/// What one round may read: the readable results, capped, so two rounds stay a
/// bounded request even when a search answers with twenty pages.
const MAX_READ_PER_ROUND: usize = 4;
const MAX_WEB_CHARS: usize = 2400;
const MAX_BLOCKS: usize = 12;
const MAX_BLOCK_CHARS: usize = 5000;
const MAX_GAPS: usize = 12;
const MAX_GAP_CHARS: usize = 500;

const SYSTEM: &str = "你是研究报告助手。只用给定的材料写研究要点：每条要点必须引用材料编号（citations），\
不得引用材料以外的内容；材料没有回答的方面写进 gaps。材料为空或无法回答时 blocks 返回空数组。\
只返回 JSON，不要解释：{\"blocks\":[{\"text\":\"要点\",\"citations\":[1]}],\"gaps\":[{\"kind\":\"unsupported\",\"text\":\"未解的方面\"}]}。\
gaps 的 kind 只能是 excluded（证据属于别的条件或口径）或 unsupported（没有证据的问题侧面）。";

/// v45 → v46. A new table only: an old workspace keeps every run and candidate
/// it had, and nothing existing changes meaning.
pub(crate) fn migrate(db: &Connection) -> Result<()> {
    db.execute_batch(
        "CREATE TABLE IF NOT EXISTS research_reports(
            id TEXT PRIMARY KEY,
            notebook_id TEXT NOT NULL REFERENCES notebooks(id) ON DELETE CASCADE,
            question TEXT NOT NULL,
            budget INTEGER NOT NULL,
            searches_used INTEGER NOT NULL,
            rounds INTEGER NOT NULL,
            stop_reason TEXT NOT NULL,
            report_json TEXT NOT NULL,
            created_at TEXT NOT NULL,
            updated_at TEXT NOT NULL
         );
         CREATE INDEX IF NOT EXISTS idx_research_reports_notebook
            ON research_reports(notebook_id, created_at);
         UPDATE schema_meta SET version=46;",
    )?;
    Ok(())
}

pub(crate) fn routes() -> Router<AppState> {
    Router::new()
        .route("/api/notebooks/{notebook_id}/research-reports", get(list_reports).post(start_report))
        .route("/api/research-reports/{id}", get(read_report))
        .route("/api/research-reports/{id}/candidates", post(submit_report_candidates))
        .route("/api/research-reports/{id}/candidates/{candidate_id}/read", post(read_report_candidate))
        .route("/api/research-reports/{id}/candidates/{candidate_id}/approve", post(approve_report_candidate))
        .route("/api/research-reports/{id}/candidates/{candidate_id}/reject", post(reject_report_candidate))
}

/// v48 → v49. A report exists while it runs, so a run that dies with the app
/// stays findable (and is never silently replayed).
pub(crate) fn migrate_recovery(db: &Connection) -> Result<()> {
    // A rewound workspace may already hold the columns; the migration stays
    // re-runnable like the rest of the upgrade path.
    let present: i64 = db.query_row(
        "SELECT COUNT(*) FROM pragma_table_info('research_reports') WHERE name='status'",
        [],
        |row| row.get(0),
    )?;
    if present == 0 {
        db.execute_batch(
            "ALTER TABLE research_reports ADD COLUMN status TEXT NOT NULL DEFAULT 'completed';
             ALTER TABLE research_reports ADD COLUMN error TEXT;",
        )?;
    }
    db.execute("UPDATE schema_meta SET version=49", [])?;
    Ok(())
}

/// A run that was still going when the app exited is not a run that may be
/// billed again: the entry stays and says it was interrupted.
pub(crate) fn reconcile_on_startup(db: &Connection) -> Result<()> {
    db.execute(
        "UPDATE research_reports SET status='interrupted',
            error=COALESCE(error, '应用上次退出时研究未完成，未自动重试；请重新生成。'),
            updated_at=?1
         WHERE status='running'",
        [now()],
    )?;
    Ok(())
}

#[derive(Deserialize)]
struct StartBody {
    question: String,
    #[serde(default = "two")]
    budget: u32,
    #[serde(default)]
    provider_id: Option<String>,
    /// A recorded search to play back instead of searching. Absent is how the
    /// application asks, and means the rounds really go to the network.
    #[serde(default)]
    recording: Option<Recording>,
    /// Search here instead of the remembered endpoint; a successful run
    /// remembers the address like the research inbox does.
    #[serde(default)]
    search_base_url: Option<String>,
}

#[derive(Deserialize)]
struct Recording {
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

fn yes() -> bool { true }
fn two() -> u32 { 2 }

/// One page a round may read, from either a recording or a real search.
#[derive(Clone)]
struct FoundPage {
    url: String,
    title: String,
    excerpt: String,
    readable: bool,
    text: String,
}

/// Where a round's candidates come from. A recording is validated once, before
/// anything runs; a live run checks the destination the same way the research
/// inbox does, inside `search_web`, before a request is built.
enum Source {
    Replay { queries: Vec<Vec<FoundPage>> },
    Live { endpoint: Option<String> },
}

fn clip(text: &str, limit: usize) -> String {
    text.chars().take(limit).collect()
}

fn recording_pages(recording: &Recording) -> Result<Vec<Vec<FoundPage>>> {
    if recording.id.trim().is_empty() || recording.id.len() > 120 {
        return Err(ApiError::validation("录制编号无效"));
    }
    if recording.queries.is_empty() || recording.queries.len() > MAX_ROUNDS {
        return Err(ApiError::validation("录制检索必须包含 1 到 2 次查询（两轮补证）"));
    }
    let mut queries = Vec::new();
    for query in &recording.queries {
        if query.hits.len() > MAX_HITS {
            return Err(ApiError::validation("每次录制查询最多 20 条结果"));
        }
        let mut pages = Vec::new();
        let mut seen = HashSet::new();
        for hit in &query.hits {
            let page = validate_page(hit.url.clone(), hit.title.clone(), hit.excerpt.clone(), hit.readable, hit.text.clone(), false)?;
            if seen.insert(page.url.clone()) {
                pages.push(page);
            }
        }
        queries.push(pages);
    }
    Ok(queries)
}

fn validate_page(url: String, title: String, excerpt: String, readable: bool, text: String, trust_readability: bool) -> Result<FoundPage> {
    let url = store::normalize_web_url(&url)?;
    providers::validate_web_url(&url::Url::parse(&url).map_err(|_| ApiError::validation("网页地址无效"))?)?;
    if egress::is_local_destination(&url) {
        return Err(ApiError::validation("研究检索不能指向本机地址"));
    }
    if title.trim().is_empty() || title.chars().count() > 500 || excerpt.chars().count() > 2_000 || text.chars().count() > 100_000 {
        return Err(ApiError::validation("候选标题、摘要或正文超出限制"));
    }
    let readable = if trust_readability { !text.trim().is_empty() } else { readable };
    if readable && text.trim().is_empty() {
        return Err(ApiError::validation("可阅读的候选必须带有正文"));
    }
    Ok(FoundPage { url, title: title.trim().to_owned(), excerpt: excerpt.trim().to_owned(), readable, text })
}

/// One search. A replay consumes the next recorded query; a live round goes to
/// the configured endpoint, after the egress policy has had its say.
async fn search(state: &AppState, source: &mut Source, round: usize, query: &str) -> Result<(Vec<FoundPage>, &'static str, &'static str)> {
    match source {
        Source::Replay { queries } => {
            let pages = queries.get(round - 1).cloned().unwrap_or_default();
            Ok((pages, "replay", "recording"))
        }
        Source::Live { endpoint } => {
            let remembered = endpoint.clone();
            let target = crate::research_candidates::search_endpoint(state, remembered.clone()).await?;
            let found = providers::search_web(state, &target, query, MAX_HITS).await?;
            if remembered.as_deref().is_some_and(|value| !value.trim().is_empty()) {
                crate::research_candidates::remember_search_endpoint(state, &target).await?;
            }
            let mut pages = Vec::new();
            let mut seen = HashSet::new();
            for hit in &found {
                let page = validate_page(hit.url.clone(), hit.title.clone(), hit.excerpt.clone(), !hit.text.trim().is_empty(), hit.text.clone(), true)?;
                if seen.insert(page.url.clone()) {
                    pages.push(page);
                }
            }
            Ok((pages, "live", providers::SEARCH_PROVIDER_KIND))
        }
    }
}

fn unfence(raw: &str) -> &str {
    let trimmed = raw.trim();
    if let Some(rest) = trimmed.strip_prefix("```json").or_else(|| trimmed.strip_prefix("```")) {
        return rest.trim().strip_suffix("```").unwrap_or(rest).trim();
    }
    trimmed
}

/// The model's answer, checked rather than trusted: every citation must name a
/// piece of evidence that was actually sent, and a report with neither a
/// grounded point nor a named gap is refused whole.
fn parse_answer(raw: &str, refs: &HashSet<usize>) -> Result<(Vec<Value>, Vec<Value>)> {
    let parsed: Value = serde_json::from_str(unfence(raw)).map_err(|_| ApiError::provider("模型返回的研究报告不是约定的 JSON，已拒绝保存"))?;
    let blocks = parsed.get("blocks").and_then(Value::as_array).cloned().unwrap_or_default();
    let gaps = parsed.get("gaps").and_then(Value::as_array).cloned().unwrap_or_default();
    if blocks.len() > MAX_BLOCKS {
        return Err(ApiError::provider("模型返回的研究报告要点过多，已拒绝保存"));
    }
    if gaps.len() > MAX_GAPS {
        return Err(ApiError::provider("模型返回的研究报告未解问题过多，已拒绝保存"));
    }
    let mut checked_blocks = Vec::new();
    for block in &blocks {
        let text = block.get("text").and_then(Value::as_str).unwrap_or_default().trim();
        if text.is_empty() || text.chars().count() > MAX_BLOCK_CHARS {
            return Err(ApiError::provider("模型返回的研究报告要点为空或过长，已拒绝保存"));
        }
        let citations = block.get("citations").and_then(Value::as_array).cloned().unwrap_or_default();
        if citations.is_empty() {
            return Err(ApiError::provider("模型返回的研究报告要点没有引用材料，已拒绝保存"));
        }
        let mut numbers = Vec::new();
        for citation in &citations {
            let number = citation.as_u64().and_then(|value| usize::try_from(value).ok());
            match number {
                Some(number) if refs.contains(&number) => numbers.push(number),
                Some(number) => return Err(ApiError::provider(format!("模型引用了材料以外的编号 {number}，已拒绝保存"))),
                None => return Err(ApiError::provider("模型返回的研究报告引用格式无效，已拒绝保存")),
            }
        }
        checked_blocks.push(json!({ "text": text, "citations": numbers }));
    }
    let mut checked_gaps = Vec::new();
    for gap in &gaps {
        let kind = gap.get("kind").and_then(Value::as_str).unwrap_or_default();
        if !matches!(kind, "excluded" | "unsupported") {
            return Err(ApiError::provider("模型返回的研究报告缺口类型无效，已拒绝保存"));
        }
        let text = gap.get("text").and_then(Value::as_str).unwrap_or_default().trim();
        if text.is_empty() || text.chars().count() > MAX_GAP_CHARS {
            return Err(ApiError::provider("模型返回的研究报告缺口为空或过长，已拒绝保存"));
        }
        checked_gaps.push(json!({ "kind": kind, "text": text }));
    }
    if checked_blocks.is_empty() && checked_gaps.is_empty() {
        return Err(ApiError::provider("模型返回的研究报告既没有要点也没有未解问题，已拒绝保存"));
    }
    Ok((checked_blocks, checked_gaps))
}

/// The synthesis stage's budget, planned the same way the Ask stages plan
/// theirs: the configured window decides the output reserve, and everything that
/// is sent must fit in what is left. A fixed output request is what let a 4K
/// window receive 4096 output tokens plus input.
struct SynthesisStage {
    window: usize,
    output: usize,
    /// The system prompt, the question and the message framing.
    fixed: usize,
}

impl SynthesisStage {
    fn new(provider: &providers::ProviderSnapshot, question: &str) -> Self {
        let kind = provider["kind"].as_str().unwrap_or_default();
        let window = context_plan::window(provider["source_chat_context_tokens"].as_u64(), kind);
        let output = context_plan::output_reserve(window);
        let fixed = SYSTEM.len()
            + answer_prompt(question, &[]).to_string().len()
            + 2 * context_plan::MESSAGE_FRAMING;
        Self { window, output, fixed }
    }

    fn input_limit(&self) -> usize {
        self.window.saturating_sub(self.output)
    }

    fn over_budget(&self, detail: &str) -> ApiError {
        ApiError::validation(format!(
            "研究报告中{detail}，超出 {} token 的上下文窗口（输入按 UTF-8 字节估算）。请缩短问题、减少资料范围，或调大该报告模型的上下文窗口。",
            self.window
        ))
    }

    fn budget(&self) -> Value {
        json!({
            "window": self.window,
            "output": self.output,
            "input_limit": self.input_limit(),
        })
    }
}

/// What one synthesis actually sends: complete evidence items, in ref order,
/// that fit after the system prompt, the question and the output reserve.
/// Material that does not fit is left out here and reported as excluded; a
/// stage in which nothing fits stops explicitly instead of sending an
/// over-window request or pretending the material was read.
fn fit_evidence(stage: &SynthesisStage, question: &str, evidence: &[Value]) -> Result<Vec<Value>> {
    let mut remaining = stage
        .input_limit()
        .checked_sub(stage.fixed)
        .ok_or_else(|| stage.over_budget("问题与系统提示"))?;
    let mut sent = Vec::new();
    for item in evidence {
        let entry = answer_prompt(question, std::slice::from_ref(item))["evidence"][0].clone();
        let cost = entry.to_string().len() + usize::from(!sent.is_empty());
        if cost <= remaining {
            remaining -= cost;
            sent.push(item.clone());
        }
    }
    if sent.is_empty() && !evidence.is_empty() {
        return Err(stage.over_budget("证据条目均无法容纳在剩余输入预算内"));
    }
    Ok(sent)
}

/// What the model is given: the question and every piece of evidence with the
/// number its citations must use.
fn answer_prompt(question: &str, evidence: &[Value]) -> Value {
    let items = evidence
        .iter()
        .map(|item| {
            let mut entry = json!({
                "ref": item["ref"],
                "kind": item["kind"],
                "title": item["title"],
                "excerpt": item["excerpt"],
            });
            if let Some(url) = item.get("url") {
                entry["url"] = url.clone();
            }
            entry
        })
        .collect::<Vec<_>>();
    json!({ "question": question, "evidence": items })
}

async fn synthesize(
    state: &AppState,
    provider: &providers::ProviderSnapshot,
    stage: &SynthesisStage,
    question: &str,
    evidence: &[Value],
) -> Result<(Vec<Value>, Vec<Value>, Vec<usize>)> {
    let sent = fit_evidence(stage, question, evidence)?;
    let sent_refs: Vec<usize> = sent.iter().filter_map(|item| item["ref"].as_u64().map(|n| n as usize)).collect();
    let refs: HashSet<usize> = sent_refs.iter().copied().collect();
    let messages = vec![json!({ "role": "user", "content": answer_prompt(question, &sent).to_string() })];
    let (answer, _) = providers::source_chat(state, provider, SYSTEM, &messages, stage.output).await?;
    let (blocks, gaps) = parse_answer(&answer, &refs)?;
    Ok((blocks, gaps, sent_refs))
}

/// The identity each cited library record had when it was read: the source's
/// body hash and its membership, an insight's own revision, a note's content
/// and notebook. The same function runs again immediately before the report is
/// stored, so a record that was unlinked, edited or reparsed while the model was
/// answering has a different stamp and the stale run publishes nothing.
fn scope_stamp(db: &Connection, notebook_id: &str, evidence: &[Value]) -> Result<Vec<Value>> {
    let mut stamp = Vec::new();
    for item in evidence {
        let kind = item["kind"].as_str().unwrap_or_default();
        let record_id = item["record_id"].as_str().unwrap_or_default();
        let state = match kind {
            "source" => db
                .query_row(
                    "SELECT s.content_hash,
                            EXISTS(SELECT 1 FROM notebook_sources ns WHERE ns.notebook_id=?2 AND ns.source_id=s.id)
                     FROM sources s WHERE s.id=?1",
                    params![record_id, notebook_id],
                    |row| Ok(json!([row.get::<_, String>(0)?, row.get::<_, bool>(1)?])),
                )
                .optional()?,
            "insight" => db
                .query_row(
                    "SELECT i.title, i.content,
                            EXISTS(SELECT 1 FROM notebook_sources ns WHERE ns.notebook_id=?2 AND ns.source_id=i.source_id)
                     FROM source_insights i WHERE i.id=?1",
                    params![record_id, notebook_id],
                    |row| {
                        let title: String = row.get(0)?;
                        let content: String = row.get(1)?;
                        Ok(json!([
                            retrieval::hash(&format!("{title}\n{content}")),
                            row.get::<_, bool>(2)?
                        ]))
                    },
                )
                .optional()?,
            "note" => db
                .query_row(
                    "SELECT n.title, n.content, n.updated_at,
                            EXISTS(SELECT 1 FROM notes n2 WHERE n2.id=n.id AND n2.notebook_id=?2)
                     FROM notes n WHERE n.id=?1",
                    params![record_id, notebook_id],
                    |row| {
                        let title: String = row.get(0)?;
                        let content: String = row.get(1)?;
                        let updated: String = row.get(2)?;
                        Ok(json!([
                            retrieval::hash(&format!("{title}\n{content}")),
                            updated,
                            row.get::<_, bool>(3)?
                        ]))
                    },
                )
                .optional()?,
            _ => None,
        };
        stamp.push(json!({"kind": kind, "record_id": record_id, "state": state}));
    }
    Ok(stamp)
}

fn load_report(db: &Connection, report_id: &str) -> Result<Value> {
    let (notebook_id, question, budget, searches_used, _rounds, stop_reason, report_json, created_at, updated_at, status, error): (String, String, i64, i64, i64, String, String, String, String, String, Option<String>) = db
        .query_row(
            "SELECT notebook_id, question, budget, searches_used, rounds, stop_reason, report_json, created_at, updated_at, status, error FROM research_reports WHERE id=?1",
            [report_id],
            |row| Ok((row.get(0)?, row.get(1)?, row.get(2)?, row.get(3)?, row.get(4)?, row.get(5)?, row.get(6)?, row.get(7)?, row.get(8)?, row.get(9)?, row.get(10)?)),
        )
        .optional()?
        .ok_or_else(|| ApiError::missing("研究报告"))?;
    let mut view: Value = serde_json::from_str(&report_json)?;
    view["id"] = json!(report_id);
    view["notebook_id"] = json!(notebook_id);
    view["question"] = json!(question);
    view["budget"] = json!(budget);
    view["searches_used"] = json!(searches_used);
    view["stop_reason"] = json!(stop_reason);
    view["created_at"] = json!(created_at);
    view["updated_at"] = json!(updated_at);
    view["status"] = json!(status);
    view["error"] = json!(error);
    let mut statement = db.prepare(
        "SELECT id, round, canonical_url, title, excerpt, state, source_id, page_text IS NOT NULL
         FROM research_candidates WHERE report_id=?1 ORDER BY position",
    )?;
    let candidates = statement
        .query_map([report_id], |row| {
            Ok(json!({
                "id": row.get::<_, String>(0)?,
                "round": row.get::<_, Option<i64>>(1)?,
                "url": row.get::<_, String>(2)?,
                "title": row.get::<_, String>(3)?,
                "excerpt": row.get::<_, String>(4)?,
                "state": row.get::<_, String>(5)?,
                "source_id": row.get::<_, Option<String>>(6)?,
                // The report stored an excerpt; only a read page has full text.
                "full_text": row.get::<_, bool>(7)?,
            }))
        })?
        .collect::<std::result::Result<Vec<_>, _>>()?;
    view["candidates"] = json!(candidates);
    Ok(view)
}

/// What one notebook's reports are, newest first; another notebook's reports
/// never appear here.
async fn list_reports(State(state): State<AppState>, Path(notebook_id): Path<String>) -> Result<Json<Value>> {
    let reports = state
        .db(move |db| {
            store::notebook(db, &notebook_id)?;
            let mut statement = db.prepare(
                "SELECT id, question, status, budget, searches_used, rounds, stop_reason, error, created_at, updated_at
                 FROM research_reports WHERE notebook_id=?1 ORDER BY created_at DESC, id DESC",
            )?;
            let rows = statement.query_map([&notebook_id], |row| {
                Ok(json!({
                    "id": row.get::<_, String>(0)?,
                    "question": row.get::<_, String>(1)?,
                    "status": row.get::<_, String>(2)?,
                    "budget": row.get::<_, i64>(3)?,
                    "searches_used": row.get::<_, i64>(4)?,
                    "rounds": row.get::<_, i64>(5)?,
                    "stop_reason": row.get::<_, String>(6)?,
                    "error": row.get::<_, Option<String>>(7)?,
                    "created_at": row.get::<_, String>(8)?,
                    "updated_at": row.get::<_, String>(9)?,
                }))
            })?;
            let mut reports = Vec::new();
            for row in rows {
                reports.push(row?);
            }
            Ok(reports)
        })
        .await?;
    Ok(Json(json!({ "reports": reports })))
}

async fn read_report(State(state): State<AppState>, Path(id): Path<String>) -> Result<Json<Value>> {
    Ok(Json(state.db(move |db| load_report(db, &id)).await?))
}

/// Submit the report's stored pages to the inbox again. Idempotent by report
/// and address, so an old report can be recovered or re-submitted freely.
async fn submit_report_candidates(State(state): State<AppState>, Path(report_id): Path<String>) -> Result<Json<Value>> {
    let detail = state
        .db(move |db| {
            let tx = db.transaction_with_behavior(TransactionBehavior::Immediate)?;
            let report_json: String = tx
                .query_row("SELECT report_json FROM research_reports WHERE id=?1", [&report_id], |row| row.get(0))
                .optional()?
                .ok_or_else(|| ApiError::missing("研究报告"))?;
            let evidence = serde_json::from_str::<Value>(&report_json)?
                .get("evidence")
                .and_then(Value::as_array)
                .cloned()
                .unwrap_or_default();
            crate::research_candidates::store_report_candidates(&tx, &report_id, &evidence)?;
            let detail = load_report(&tx, &report_id)?;
            tx.commit()?;
            Ok(detail)
        })
        .await?;
    Ok(Json(detail))
}

/// Read one candidate: the page is fetched now, under the same policy as any
/// other user-named address. Only then does it have full text.
async fn read_report_candidate(
    State(state): State<AppState>,
    Path((report_id, candidate_id)): Path<(String, String)>,
) -> Result<Json<Value>> {
    let pending = state
        .db_read({
            let report_id = report_id.clone();
            let candidate_id = candidate_id.clone();
            move |db| {
                let state_name: Option<String> = db
                    .query_row(
                        "SELECT state FROM research_candidates WHERE id=?1 AND report_id=?2",
                        params![candidate_id, report_id],
                        |row| row.get(0),
                    )
                    .optional()?;
                match state_name.as_deref() {
                    Some("discovered") => {}
                    Some("read" | "imported" | "rejected") => return Ok(None),
                    Some("unreadable") => return Err(ApiError::validation("这条候选无法阅读，不能当作已读")),
                    _ => return Err(ApiError::missing("候选")),
                }
                let url: String = db.query_row(
                    "SELECT canonical_url FROM research_candidates WHERE id=?1",
                    [&candidate_id],
                    |row| row.get(0),
                )?;
                Ok(Some(url))
            }
        })
        .await?;
    if let Some(url) = pending {
        let fetched = providers::fetch_web_source(&state, egress::Directed::UserNamedFetch, &url).await?;
        let title = fetched.title.unwrap_or_default();
        let text = fetched.text;
        let detail = state
            .db(move |db| {
                let tx = db.transaction_with_behavior(TransactionBehavior::Immediate)?;
                tx.execute(
                    "UPDATE research_candidates SET page_text=?1, state='read',
                        title=CASE WHEN trim(title)='' THEN ?2 ELSE title END
                     WHERE id=?3 AND report_id=?4 AND state='discovered'",
                    params![text, title, candidate_id, report_id],
                )?;
                let detail = load_report(&tx, &report_id)?;
                tx.commit()?;
                Ok(detail)
            })
            .await?;
        return Ok(Json(detail));
    }
    Ok(Json(state.db(move |db| load_report(db, &report_id)).await?))
}

/// Approve one read candidate: the page that was fetched becomes a source of
/// the report's notebook. An unread or unreadable candidate cannot be imported.
async fn approve_report_candidate(
    State(state): State<AppState>,
    Path((report_id, candidate_id)): Path<(String, String)>,
) -> Result<Json<Value>> {
    let detail = state
        .db(move |db| {
            let tx = db.transaction_with_behavior(TransactionBehavior::Immediate)?;
            let (notebook_id, state_name, title, url, page_text): (String, String, String, String, Option<String>) = tx
                .query_row(
                    "SELECT r.notebook_id, c.state, c.title, c.canonical_url, c.page_text
                     FROM research_candidates c JOIN research_reports r ON r.id=c.report_id
                     WHERE c.id=?1 AND c.report_id=?2",
                    params![candidate_id, report_id],
                    |row| Ok((row.get(0)?, row.get(1)?, row.get(2)?, row.get(3)?, row.get(4)?)),
                )
                .optional()?
                .ok_or_else(|| ApiError::missing("候选"))?;
            match state_name.as_str() {
                "imported" => {}
                "read" => {
                    let text = page_text
                        .filter(|text| !text.trim().is_empty())
                        .ok_or_else(|| ApiError::validation("候选正文为空，不能入库"))?;
                    let source_id = crate::research_candidates::import_web_source(&tx, &notebook_id, &title, &url, &text)?;
                    tx.execute(
                        "UPDATE research_candidates SET state='imported', source_id=?1 WHERE id=?2",
                        params![source_id, candidate_id],
                    )?;
                }
                "rejected" => return Err(crate::jobs::conflict("这条候选已被拒绝")),
                "unreadable" => return Err(ApiError::validation("这条候选无法阅读，不能入库")),
                _ => return Err(ApiError::validation("只能导入已经读过的候选；先阅读页面全文再批准")),
            }
            let detail = load_report(&tx, &report_id)?;
            tx.commit()?;
            Ok(detail)
        })
        .await?;
    Ok(Json(detail))
}

/// Reject one candidate; it stays visible with its reason and is never imported.
async fn reject_report_candidate(
    State(state): State<AppState>,
    Path((report_id, candidate_id)): Path<(String, String)>,
) -> Result<Json<Value>> {
    let detail = state
        .db(move |db| {
            let tx = db.transaction_with_behavior(TransactionBehavior::Immediate)?;
            let state_name: String = tx
                .query_row(
                    "SELECT state FROM research_candidates WHERE id=?1 AND report_id=?2",
                    params![candidate_id, report_id],
                    |row| row.get(0),
                )
                .optional()?
                .ok_or_else(|| ApiError::missing("候选"))?;
            match state_name.as_str() {
                "imported" => return Err(crate::jobs::conflict("这条候选已经入库，不能拒绝")),
                "rejected" => {}
                _ => {
                    tx.execute("UPDATE research_candidates SET state='rejected' WHERE id=?1", [&candidate_id])?;
                }
            }
            let detail = load_report(&tx, &report_id)?;
            tx.commit()?;
            Ok(detail)
        })
        .await?;
    Ok(Json(detail))
}

async fn start_report(
    State(state): State<AppState>,
    Path(notebook_id): Path<String>,
    Json(body): Json<StartBody>,
) -> Result<Json<Value>> {
    let question = body.question.trim().to_owned();
    if question.is_empty() || question.chars().count() > 500 {
        return Err(ApiError::validation("研究问题须为 1 至 500 个字符"));
    }
    if !(1..=MAX_BUDGET).contains(&body.budget) {
        return Err(ApiError::validation("检索预算必须是 1 到 3"));
    }
    let provider_id = body.provider_id.map(|value| value.trim().to_owned()).filter(|value| !value.is_empty());
    if provider_id.as_deref().is_some_and(|value| value.chars().count() > 100) {
        return Err(ApiError::validation("连接编号无效"));
    }
    let source = match &body.recording {
        Some(recording) => Source::Replay { queries: recording_pages(recording)? },
        None => Source::Live { endpoint: body.search_base_url.clone() },
    };

    // The library's own material, numbered first. The notebook is checked here
    // so an unknown notebook is a 404 before any model is asked anything.
    let library_hits = state
        .db({
            let notebook_id = notebook_id.clone();
            let question = question.clone();
            move |db| {
                store::notebook(db, &notebook_id)?;
                let scope = serde_json::to_string(&[&notebook_id]).map_err(|_| ApiError::internal("研究范围无效"))?;
                crate::library_search::ask_text_hits(db, Some(&scope), &question)
            }
        })
        .await?;
    let mut evidence = Vec::new();
    let mut seen_records: HashSet<(String, String)> = HashSet::new();
    for hit in library_hits.into_iter().take(MAX_LIBRARY) {
        let kind = match hit["kind"].as_str() {
            Some(kind @ ("source" | "note" | "insight")) => kind.to_owned(),
            _ => continue,
        };
        let Some(record_id) = hit["id"].as_str().map(str::to_owned) else { continue };
        let content = hit["content"].as_str().unwrap_or_default();
        if content.trim().is_empty() || !seen_records.insert((kind.clone(), record_id.clone())) {
            continue;
        }
        // The title is what the model is shown; a record without one must not
        // be presented as an anonymous excerpt.
        let title = hit["title"].as_str().unwrap_or_default();
        if title.trim().is_empty() {
            continue;
        }
        let ref_number = evidence.len() + 1;
        let excerpt = clip(content, MAX_LIBRARY_CHARS);
        let mut item = json!({
            "ref": ref_number,
            "kind": kind.clone(),
            "record_id": record_id,
            "title": title,
            "excerpt": excerpt,
            "excerpt_hash": retrieval::hash(&excerpt),
            "record_hash": retrieval::hash(content),
            // The pre-T08 digest of the full record; kept so an older reader
            // (and the stored report JSON) keeps its meaning.
            "hash": retrieval::hash(content),
        });
        match kind.as_str() {
            "source" => {
                item["source_id"] = json!(record_id);
                item["source_title"] = json!(title);
                item["chunk_id"] = hit["chunk_id"].clone();
                item["page"] = hit["page"].clone();
            }
            "note" => item["notebook_id"] = hit["notebook_id"].clone(),
            _ => {
                item["source_id"] = hit["source_id"].clone();
                if let Some(source_title) = hit["source_title"].as_str() {
                    item["source_title"] = json!(source_title);
                }
            }
        }
        evidence.push(item);
    }
    // The stamp of everything this run read from the library, checked again
    // before the report is stored.
    let library_evidence = evidence.clone();

    // The identity of every cited library record, captured before the model is
    // asked anything.
    let expected_stamp = {
        let state = state.clone();
        let notebook = notebook_id.clone();
        let evidence = library_evidence.clone();
        state
            .db_read(move |db| scope_stamp(db, &notebook, &evidence))
            .await?
    };
    let provider = providers::snapshot(&state, provider_id).await?;
    let report_id = id();
    let timestamp = now();
    // The report exists before the first model call so a run that dies with
    // the app is recognizable instead of invisible.
    {
        let state = state.clone();
        let report_id = report_id.clone();
        let notebook_id = notebook_id.clone();
        let question = question.clone();
        let budget = body.budget as i64;
        state
            .db(move |db| {
                db.execute(
                    "INSERT INTO research_reports(id, notebook_id, question, budget, searches_used, rounds, stop_reason, report_json, status, created_at, updated_at)
                     VALUES(?1,?2,?3,?4,0,0,'','{}','running',?5,?5)",
                    params![report_id, notebook_id, question, budget, timestamp],
                )?;
                Ok(())
            })
            .await?;
    }
    let input = RunInput {
        report_id: report_id.clone(),
        notebook_id: notebook_id.clone(),
        question: question.clone(),
        budget: body.budget,
        provider,
        source,
        evidence,
        library_evidence,
        expected_stamp,
    };
    // Detached from this request: closing the panel or losing the connection
    // must not abort a run the user already started. The handler still waits,
    // so the caller can show the finished report directly.
    let run = tokio::spawn(run_report(state.clone(), input));
    let outcome = match run.await {
        Ok(outcome) => outcome,
        Err(_) => Err(ApiError::internal("研究报告任务异常终止")),
    };
    outcome?;
    let stored = state.db(move |db| load_report(db, &report_id)).await?;
    Ok(Json(stored))
}

struct RunInput {
    report_id: String,
    notebook_id: String,
    question: String,
    budget: u32,
    provider: providers::ProviderSnapshot,
    source: Source,
    evidence: Vec<Value>,
    library_evidence: Vec<Value>,
    expected_stamp: Vec<Value>,
}

async fn run_report(state: AppState, input: RunInput) -> Result<()> {
    let report_id = input.report_id.clone();
    let outcome = execute_report(&state, input).await;
    if let Err(error) = &outcome {
        let message = error.message.clone();
        let _ = state
            .db({
                let report_id = report_id.clone();
                move |db| {
                    db.execute(
                        "UPDATE research_reports SET status='failed', error=?1, updated_at=?2 WHERE id=?3",
                        params![message, now(), report_id],
                    )?;
                    Ok(())
                }
            })
            .await;
    }
    outcome
}

async fn execute_report(state: &AppState, input: RunInput) -> Result<()> {
    let RunInput { report_id, notebook_id, question, budget, provider, mut source, mut evidence, library_evidence, expected_stamp } = input;
    let stage = SynthesisStage::new(&provider, &question);
    let (mut blocks, mut gaps, first_sent) = synthesize(state, &provider, &stage, &question, &evidence).await?;
    let mut sent_refs: std::collections::BTreeSet<usize> = first_sent.iter().copied().collect();
    let mut rounds = Vec::new();
    let mut searches_used = 0usize;
    // Attempts per gap text: a gap that is still open after being searched
    // must not block the ones behind it, and must not be searched again.
    let mut attempts: HashMap<String, usize> = HashMap::new();
    let mut seen_urls: HashSet<String> = evidence.iter().filter_map(|item| item["url"].as_str().map(str::to_owned)).collect();

    let stop_reason = loop {
        if gaps.is_empty() {
            break if rounds.is_empty() { "library_sufficient" } else { "gaps_resolved" };
        }
        let Some(index) = gaps
            .iter()
            .position(|gap| !attempts.contains_key(gap["text"].as_str().unwrap_or_default()))
        else {
            // Every named gap was searched; the open list is not new work.
            break "all_gaps_attempted";
        };
        if searches_used >= budget as usize {
            break "budget_exhausted";
        }
        if rounds.len() >= MAX_ROUNDS {
            break "rounds_exhausted";
        }
        let gap = gaps[index]["text"].as_str().unwrap_or_default().to_owned();
        let attempt = attempts.entry(gap.clone()).or_insert(0);
        *attempt += 1;
        let gap_attempt = *attempt;
        let round = rounds.len() + 1;
        let (found, origin, provider_name) = search(&state, &mut source, round, &gap).await?;
        searches_used += 1;
        let mut read = 0usize;
        let found_view = found
            .iter()
            .map(|page| json!({ "title": page.title, "url": page.url, "readable": page.readable, "excerpt": clip(&page.excerpt, 300) }))
            .collect::<Vec<_>>();
        for page in &found {
            if !page.readable || read >= MAX_READ_PER_ROUND || !seen_urls.insert(page.url.clone()) {
                continue;
            }
            let ref_number = evidence.len() + 1;
            let excerpt = clip(&page.text, MAX_WEB_CHARS);
            evidence.push(json!({
                "ref": ref_number,
                "kind": "web",
                "url": page.url,
                "title": page.title,
                "excerpt": excerpt,
                "hash": retrieval::hash(&page.text),
                "round": round,
            }));
            read += 1;
        }
        rounds.push(json!({
            "round": round,
            "gap": gap,
            "gap_id": retrieval::hash(&gap),
            "search_count": gap_attempt,
            "query": gap,
            "origin": origin,
            "provider": provider_name,
            "found": found_view,
            "read": read,
        }));
        // The running entry shows how far the walk got before it stopped.
        let progress = state
            .db({
                let report_id = report_id.clone();
                let used = searches_used as i64;
                let count = rounds.len() as i64;
                move |db| {
                    db.execute(
                        "UPDATE research_reports SET searches_used=?1, rounds=?2, updated_at=?3 WHERE id=?4",
                        params![used, count, now(), report_id],
                    )?;
                    Ok(())
                }
            })
            .await;
        progress?;
        if read == 0 {
            break "no_hits";
        }
        let (next_blocks, next_gaps, sent) = synthesize(state, &provider, &stage, &question, &evidence).await?;
        sent_refs.extend(sent.iter().copied());
        if let Some(last) = rounds.last_mut() {
            last["sent_refs"] = json!(sent);
        }
        blocks = next_blocks;
        gaps = next_gaps;
    };

    // Every round carries the reason the walk ended, alongside its gap id and
    // attempt count; older reports without these fields stay readable.
    for round in rounds.iter_mut() {
        round["stop_reason"] = json!(stop_reason);
    }

    // The stored material is exactly what the model was shown: an item that
    // never fit must not read as if it had been read.
    let sent_refs: Vec<usize> = sent_refs.into_iter().collect();
    let sent_set: HashSet<usize> = sent_refs.iter().copied().collect();
    let excluded_refs: Vec<usize> = evidence
        .iter()
        .filter_map(|item| item["ref"].as_u64().map(|n| n as usize))
        .filter(|reference| !sent_set.contains(reference))
        .collect();
    let evidence: Vec<Value> = evidence
        .into_iter()
        .filter(|item| item["ref"].as_u64().is_some_and(|n| sent_set.contains(&(n as usize))))
        .collect();
    let report = json!({
        "blocks": blocks,
        "evidence": evidence,
        "rounds": rounds,
        "unresolved": gaps,
        "context_budget": stage.budget(),
        "sent_refs": sent_refs,
        "excluded_refs": excluded_refs,
        "model": { "connection_id": provider["id"], "chat_model": provider["chat_model"] },
    });
    let timestamp = now();
    let round_count = report["rounds"].as_array().map(Vec::len).unwrap_or(0) as i64;
    let searches = searches_used as i64;
    let stop = stop_reason.to_owned();
    // The pages this report read join the inbox in the same transaction that
    // publishes the report: no half-published report without its candidates.
    let report_evidence = report["evidence"].as_array().cloned().unwrap_or_default();
    state
        .db(move |db| {
            // Every cited record must still be the one that was read. A record
            // changed, unlinked or reparsed while the model answered makes this
            // report stale, and a stale report is not published.
            if scope_stamp(db, &notebook_id, &library_evidence)? != expected_stamp {
                return Err(crate::jobs::conflict(
                    "研究依据在生成期间发生了变化，未保存本次报告",
                ));
            }
            crate::research_candidates::store_report_candidates(db, &report_id, &report_evidence)?;
            db.execute(
                "UPDATE research_reports SET budget=?1, searches_used=?2, rounds=?3, stop_reason=?4,
                    report_json=?5, status='completed', error=NULL, updated_at=?6 WHERE id=?7",
                params![budget as i64, searches, round_count, stop, report.to_string(), timestamp, report_id],
            )?;
            Ok(())
        })
        .await?;
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::collections::HashSet;

    fn refs(numbers: &[usize]) -> HashSet<usize> {
        numbers.iter().copied().collect()
    }

    #[test]
    fn grounded_blocks_and_gaps_parse() {
        let raw = r#"{"blocks":[{"text":"干燥条件下 80 ms。","citations":[1,2]}],"gaps":[{"kind":"unsupported","text":"工作电压范围"}]}"#;
        let (blocks, gaps) = parse_answer(raw, &refs(&[1, 2])).unwrap();
        assert_eq!(blocks[0]["citations"], json!([1, 2]));
        assert_eq!(gaps[0]["kind"], "unsupported");
    }

    #[test]
    fn a_fenced_answer_still_parses() {
        let raw = "```json\n{\"blocks\":[{\"text\":\"有据要点\",\"citations\":[1]}],\"gaps\":[]}\n```";
        let (blocks, gaps) = parse_answer(raw, &refs(&[1])).unwrap();
        assert_eq!(blocks.len(), 1);
        assert!(gaps.is_empty());
    }

    #[test]
    fn a_citation_outside_the_evidence_is_refused() {
        let raw = r#"{"blocks":[{"text":"无中生有。","citations":[9]}],"gaps":[]}"#;
        let error = parse_answer(raw, &refs(&[1])).unwrap_err();
        assert!(error.message.contains("材料以外"), "{}", error.message);
    }

    #[test]
    fn a_block_without_citations_is_refused() {
        let raw = r#"{"blocks":[{"text":"没有引用的要点。","citations":[]}],"gaps":[]}"#;
        assert!(parse_answer(raw, &refs(&[1])).is_err());
    }

    #[test]
    fn a_wrong_gap_kind_is_refused() {
        let raw = r#"{"blocks":[{"text":"要点","citations":[1]}],"gaps":[{"kind":"unknown","text":"x"}]}"#;
        assert!(parse_answer(raw, &refs(&[1])).is_err());
    }

    #[test]
    fn an_empty_report_is_refused() {
        assert!(parse_answer(r#"{"blocks":[],"gaps":[]}"#, &refs(&[1])).is_err());
        assert!(parse_answer("not json", &refs(&[1])).is_err());
    }
}
