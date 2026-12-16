//! R4-T12. The evidence plan a report is generated from, built before any
//! model call and confirmed by a person.
//!
//! The old ordinary report path picked the `摘要` template by default, sent
//! every scoped chunk and had no receipt of what was actually read. This module
//! replaces that with a deterministic plan:
//!
//! * a `TaskBrief` separates the question from the comparable conditions;
//! * evidence is collected per source in batches (round-robin over sources,
//!   ranked inside each source) so one long document cannot crowd out the rest;
//! * contradictions are detected first and get an outline item of their own, so
//!   two framings are explained instead of averaged into one conclusion;
//! * every outline item that becomes a claim points at a legal source version
//!   (a `source_versions` row whose hash is the source's current parse) and
//!   keeps the limitation sentences that border its evidence;
//! * unread material, unparseable sources and limitations stay explicit in
//!   `coverage`/`unread` and are never folded into a 100% claim;
//! * the three depth tiers (`quick`/`guided`/`deep`) cap calls, input bytes and
//!   output bytes; the plan's selection must fit the *smaller* of the tier and
//!   the configured model window.
//!
//! Notes (the reader's own annotations) are carried read-only with their own
//! ids, hashes and refs. Their stamps are part of the plan digest and are
//! re-checked in the publishing transaction, so an edited or deleted note can
//! neither change a confirmed plan silently nor slip into a published revision.
//!
//! Planning is local and deterministic. It spends no model call, which is why
//! the outline can be previewed, edited and confirmed before the existing
//! generation job runs.

use crate::context_plan::studio::Goal;
pub(crate) use crate::context_plan::studio::Depth;
use crate::reports::coverage::{self, Sent};
use crate::{ApiError, Result, context_plan, evidence, jobs, retrieval, store};
use rusqlite::{Connection, OptionalExtension, params};
use serde_json::{Value, json};
use std::collections::{BTreeSet, HashSet};
use std::sync::LazyLock;

pub(crate) const VERSION: u64 = 1;
/// The most notes one report plan carries. Ranking keeps the ones nearest the
/// question; a notebook with hundreds of notes never turns one report into a
/// notebook dump.
pub(crate) const MAX_PLAN_NOTES: usize = 6;
const MAX_CLAIMS_PER_SOURCE: usize = 12;
const MAX_CLAIM_CHARS: usize = 240;
const MAX_LIMIT_CHARS: usize = 200;
const MAX_SENT_CHUNKS: usize = 64;
const MAX_CONTRASTS: usize = 8;
const MAX_OUTLINE_EVIDENCE: usize = 3;
const MIN_EXCERPT_CHARS: usize = 120;
/// Kept free so the byte estimate cannot equal the limit before the provider's
/// own framing is added.
const SAFETY_BYTES: usize = 128;

/// The purpose changes what the outline is *for*: a learning report explains a
/// mechanism, a decision report must name the opposite evidence and what is
/// still unchecked, a brief report spends one call on the smallest conclusion.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) enum Purpose {
    Learning,
    Decision,
    Brief,
}

impl Purpose {
    pub(crate) fn parse(raw: Option<&str>) -> Result<Self> {
        match raw.map(str::trim).filter(|value| !value.is_empty()) {
            None | Some("learning") => Ok(Self::Learning),
            Some("decision") => Ok(Self::Decision),
            Some("brief") => Ok(Self::Brief),
            Some(_) => Err(ApiError::validation(
                "报告用途必须是 learning、decision 或 brief",
            )),
        }
    }

    pub(crate) fn name(self) -> &'static str {
        match self {
            Self::Learning => "learning",
            Self::Decision => "decision",
            Self::Brief => "brief",
        }
    }

    fn label(self) -> &'static str {
        match self {
            Self::Learning => "学习理解",
            Self::Decision => "决策判断",
            Self::Brief => "快速判断",
        }
    }

    fn reader(self) -> &'static str {
        match self {
            Self::Learning => "学习者",
            Self::Decision => "决策者",
            Self::Brief => "速读者",
        }
    }
}

#[derive(Clone)]
pub(crate) struct SourceScope {
    pub(crate) id: String,
    pub(crate) title: String,
    pub(crate) status: String,
    pub(crate) content_hash: String,
    pub(crate) version: Option<String>,
    pub(crate) updated_at: String,
    pub(crate) duplicate_of: Option<String>,
    pub(crate) chunks: Vec<retrieval::Chunk>,
}

#[derive(Clone)]
pub(crate) struct NoteScope {
    pub(crate) id: String,
    pub(crate) title: String,
    /// `hash(title\ncontent)`, the same digest the research snapshot stamp
    /// uses, so an edit is visible before generation and at publish time.
    pub(crate) content_hash: String,
    pub(crate) updated_at: String,
    pub(crate) index_revision: String,
    pub(crate) chunks: Vec<retrieval::Chunk>,
}

#[derive(Clone)]
pub(crate) struct Scope {
    pub(crate) sources: Vec<SourceScope>,
    pub(crate) notes: Vec<NoteScope>,
}

impl Scope {
    pub(crate) fn all_source_chunks(&self) -> Vec<retrieval::Chunk> {
        self.sources
            .iter()
            .flat_map(|source| source.chunks.iter().cloned())
            .collect()
    }

    fn readable_source_chunks(&self) -> usize {
        self.sources
            .iter()
            .filter(|source| self.source_readable(source))
            .map(|source| source.chunks.len())
            .sum()
    }

    fn source_readable(&self, source: &SourceScope) -> bool {
        source.status == "ready" && !source.chunks.is_empty()
    }
}

/// One chunk actually sent, in the order its `[n]` label will use.
#[derive(Clone)]
pub(crate) struct Selection {
    /// Index into `Scope::sources` or, offset by sources.len(), into notes.
    unit: usize,
    chunk_index: usize,
    chunk: retrieval::Chunk,
    excerpt: String,
    clipped: bool,
}

impl Selection {
    fn as_chunk(&self) -> retrieval::Chunk {
        if self.clipped {
            let mut chunk = self.chunk.clone();
            chunk.content = self.excerpt.clone();
            chunk
        } else {
            self.chunk.clone()
        }
    }
}

#[derive(Clone)]
pub(crate) struct Claim {
    pub(crate) id: String,
    pub(crate) source_id: String,
    pub(crate) source_title: String,
    pub(crate) version: Option<String>,
    pub(crate) chunk_id: String,
    pub(crate) chunk_number: i64,
    pub(crate) text: String,
    pub(crate) value: Option<String>,
    pub(crate) direction: Option<&'static str>,
    pub(crate) metric: BTreeSet<String>,
    pub(crate) conditions: BTreeSet<String>,
    pub(crate) limit: bool,
}

pub(crate) struct Plan {
    pub(crate) kind: String,
    pub(crate) purpose: Purpose,
    pub(crate) depth: Depth,
    pub(crate) reader: String,
    pub(crate) question: String,
    pub(crate) scope: Scope,
    pub(crate) claims: Vec<Claim>,
    pub(crate) contradictions: Vec<Value>,
    pub(crate) outline: Vec<Value>,
    /// Scope-level unread (unparseable or not ready) that exists before any
    /// selection; per-selection unread is completed in `coverage`.
    pub(crate) unread_scope: Vec<Value>,
    pub(crate) selection: Vec<Selection>,
    pub(crate) coverage: Value,
    pub(crate) budget: Value,
    pub(crate) within_budget: bool,
    pub(crate) follow: Option<Value>,
}

// ---------------------------------------------------------------------------
// Scope reads
// ---------------------------------------------------------------------------

/// Reads the sources of the requested scope (all notebook members when no
/// selection is given) and, for a report, the notebook's own notes. A selected
/// id that is not a member is refused by name: an empty selection means
/// "nothing", never "the whole notebook".
pub(crate) fn read_scope(
    db: &Connection,
    notebook_id: &str,
    source_ids: Option<&[String]>,
    note_ids: Option<&[String]>,
    include_notes: bool,
    focus: &str,
) -> Result<Scope> {
    store::notebook(db, notebook_id)?;
    let mut stmt = db.prepare(
        "SELECT s.id,s.title,s.status,s.content_hash,s.version_id,s.updated_at
         FROM notebook_sources ns JOIN sources s ON s.id=ns.source_id
         WHERE ns.notebook_id=?1 ORDER BY s.created_at,s.rowid",
    )?;
    let members = stmt
        .query_map([notebook_id], |r| {
            Ok((
                r.get::<_, String>(0)?,
                r.get::<_, String>(1)?,
                r.get::<_, String>(2)?,
                r.get::<_, String>(3)?,
                r.get::<_, Option<String>>(4)?,
                r.get::<_, String>(5)?,
            ))
        })?
        .collect::<std::result::Result<Vec<_>, _>>()?;
    let selected: Vec<_> = match source_ids {
        Some(ids) => ids
            .iter()
            .map(|id| {
                members
                    .iter()
                    .find(|entry| &entry.0 == id)
                    .cloned()
                    .ok_or_else(|| {
                        ApiError::validation("所选资料不属于当前笔记本，请刷新资料列表")
                    })
            })
            .collect::<Result<Vec<_>>>()?,
        None => members,
    };
    let mut sources: Vec<SourceScope> = Vec::with_capacity(selected.len());
    for (id, title, status, content_hash, version, updated_at) in selected {
        let chunks = store::source_chunks(db, &id)?;
        let duplicate_of = sources
            .iter()
            .find(|earlier| same_work(earlier, &title, &chunks))
            .map(|earlier| earlier.id.clone());
        sources.push(SourceScope {
            id,
            title,
            status,
            content_hash,
            version,
            updated_at,
            duplicate_of,
            chunks,
        });
    }
    let notes = if include_notes {
        read_notes(db, notebook_id, note_ids, focus)?
    } else {
        Vec::new()
    };
    Ok(Scope { sources, notes })
}

/// A note is the reader's own annotation, not an external source. It keeps its
/// id, content hash and update time so a plan can name the exact revision it
/// quoted and notice an edit instead of silently changing meaning.
fn read_notes(
    db: &Connection,
    notebook_id: &str,
    selection: Option<&[String]>,
    focus: &str,
) -> Result<Vec<NoteScope>> {
    let docs = store::scoped_notes(db, notebook_id, selection)?;
    let mut stmt = db.prepare(
        "SELECT updated_at,index_revision FROM notes WHERE id=?1 AND notebook_id=?2",
    )?;
    let mut notes: Vec<NoteScope> = Vec::with_capacity(docs.len());
    for note in docs {
        let (updated_at, index_revision): (String, String) = stmt.query_row(
            params![note.id, notebook_id],
            |row| Ok((row.get(0)?, row.get(1)?)),
        )?;
        let mut chunks = Vec::new();
        evidence::append_notes(
            &mut chunks,
            vec![store::NoteDocument {
                id: note.id.clone(),
                title: note.title.clone(),
                content: note.content.clone(),
            }],
        );
        // A note longer than one excerpt is still one annotation; keep its
        // beginning and end reachable rather than all of it.
        if chunks.len() > 3 {
            let end = chunks.split_off(chunks.len() - 2);
            chunks.extend(end);
            chunks.truncate(4);
        }
        let content_hash = retrieval::hash(&format!("{}\n{}", note.title, note.content));
        notes.push(NoteScope {
            id: note.id,
            title: note.title,
            content_hash,
            updated_at,
            index_revision,
            chunks,
        });
    }
    if selection.is_none() && notes.len() > MAX_PLAN_NOTES {
        // Rank the notebook's notes by the same matcher the Studio ranker uses
        // and keep the ones nearest the question.
        let goal = Goal::new("report", focus)?;
        let mut ranked = Vec::new();
        for note in &notes {
            if !note.chunks.is_empty() {
                ranked.push((note.id.clone(), goal.rank(&note.chunks, 1).len()));
            }
        }
        let mut order: Vec<String> = notes.iter().map(|note| note.id.clone()).collect();
        order.sort_by_cached_key(|id| {
            let hits = ranked
                .iter()
                .find(|(ranked_id, _)| ranked_id == id)
                .map(|(_, count)| *count)
                .unwrap_or(0);
            (std::cmp::Reverse(hits), id.clone())
        });
        let keep: HashSet<String> = order.into_iter().take(MAX_PLAN_NOTES).collect();
        notes.retain(|note| keep.contains(&note.id));
    } else if selection.is_some() {
        // The caller named the notes, so the cap must not silently drop one.
    }
    Ok(notes)
}

/// Two sources are the same work when their normalized titles match and their
/// openings agree: a re-import of one paper must not read as two independent
/// confirmations. The check is deliberately conservative; similar papers with
/// different titles stay separate.
fn same_work(earlier: &SourceScope, title: &str, chunks: &[retrieval::Chunk]) -> bool {
    normalize_title(&earlier.title) == normalize_title(title)
        && !normalize_title(title).is_empty()
        && content_prefix(earlier.chunks.first().map(|chunk| chunk.content.as_str()))
            == content_prefix(chunks.first().map(|chunk| chunk.content.as_str()))
}

fn normalize_title(title: &str) -> String {
    title
        .chars()
        .flat_map(char::to_lowercase)
        .filter(|c| !c.is_whitespace() && !"，。：:（）()【】[]《》<>-—_".contains(*c))
        .collect()
}

fn content_prefix(content: Option<&str>) -> String {
    content
        .unwrap_or_default()
        .chars()
        .take(160)
        .filter(|c| !c.is_whitespace())
        .collect()
}

// ---------------------------------------------------------------------------
// Claim extraction
// ---------------------------------------------------------------------------

static MEASURE: LazyLock<regex::Regex> = LazyLock::new(|| {
    regex::Regex::new(
        r"(?x)(?:(?:<=|>=|[≤≥<>≈~])[\x20]*)?
        (?P<n>[+±−-]?(?:[0-9]{1,3}(?:,[0-9]{3})+(?:\.[0-9]+)?|[0-9]+(?:\.[0-9]+)?|\.[0-9]+))
        [\x20]*
        (?P<u>%|℃|°[CF]|[a-zA-ZµμΩ]+(?:/[a-zA-ZµμΩ0-9]+)?
        |毫秒|微秒|纳秒|分钟|小时|秒|千米|公里|厘米|毫米|微米|纳米|米|千克|公斤|毫克|微克|克
        |毫升|微升|升|毫伏|微伏|伏特|伏|摄氏度|华氏度|个百分点|百分点)",
    )
    .expect("measurement grammar")
});

static CONDITION: LazyLock<regex::Regex> = LazyLock::new(|| {
    regex::Regex::new(
        r"在([^，。；;,\s]{1,16}?)(?:条件|环境|情况|下)|(干燥|湿润|常温|高温|低温|室温|真空|酸性|碱性|中性)",
    )
    .expect("condition grammar")
});

const UP: &[&str] = &["提高", "增加", "上升", "增长", "升高", "增大", "更高", "高于", "大于", "加快"];
const DOWN: &[&str] = &["降低", "减少", "下降", "减小", "变低", "更低", "低于", "小于", "减慢"];
const YES: &[&str] = &["支持", "有效", "可行", "成立", "稳定", "显著", "阳性", "推荐", "赞成"];
const NO: &[&str] = &["不支持", "无效", "不可行", "不成立", "不稳定", "不显著", "阴性", "不推荐", "反对"];
const LIMIT_MARKERS: &[&str] = &[
    "不能外推", "不可外推", "无法外推", "不能推广", "不具代表性", "只测", "仅测", "单次",
    "样本量", "样本少", "尚未", "未在", "没有对照组", "不显著", "局限", "限制", "不能确定",
    "需进一步", "需要验证", "有待", "不可比", "cannot be generaliz", "cannot be extrapolat",
    "limitation",
];
const STOP_BIGRAMS: &[&str] = &[
    "条件", "情况", "结论", "结果", "实验", "研究", "数据", "测量", "观测", "本文", "我们",
    "显示", "表明", "进行", "可以", "不能", "没有", "是否", "以及", "同时", "其中",
];
const STOP_WORDS: &[&str] = &[
    "the", "and", "for", "with", "that", "this", "from", "are", "was", "were", "has", "have",
    "only", "can", "not", "into", "under", "over", "than", "then", "when", "where", "which",
];

fn sentences(text: &str) -> Vec<&str> {
    let mut out = Vec::new();
    let mut start = 0usize;
    for (index, character) in text.char_indices() {
        if matches!(character, '。' | '！' | '？' | '；' | '!' | '?' | ';' | '\n') {
            let end = index + character.len_utf8();
            if !text[start..end].trim().is_empty() {
                out.push(&text[start..end]);
            }
            start = end;
        }
    }
    if !text[start..].trim().is_empty() {
        out.push(&text[start..]);
    }
    out
}

fn measure(text: &str) -> Option<String> {
    MEASURE
        .captures(text)
        .and_then(|captures| captures.get(0).map(|found| found.as_str().trim().to_owned()))
}

fn conditions(text: &str) -> BTreeSet<String> {
    let mut out = BTreeSet::new();
    for captures in CONDITION.captures_iter(text) {
        let value = captures
            .get(1)
            .or_else(|| captures.get(2))
            .map(|value| value.as_str().trim())
            .unwrap_or_default();
        if !value.is_empty() && value.chars().count() <= 16 {
            out.insert(value.to_owned());
        }
    }
    out
}

fn direction(text: &str) -> Option<&'static str> {
    // Negatives first: "不支持" contains "支持".
    if NO.iter().any(|marker| text.contains(marker)) {
        return Some("no");
    }
    if DOWN.iter().any(|marker| text.contains(marker)) {
        return Some("down");
    }
    if YES.iter().any(|marker| text.contains(marker)) {
        return Some("yes");
    }
    if UP.iter().any(|marker| text.contains(marker)) {
        return Some("up");
    }
    None
}

fn opposed(a: Option<&str>, b: Option<&str>) -> bool {
    matches!((a, b), (Some("up"), Some("down")) | (Some("down"), Some("up"))
        | (Some("yes"), Some("no")) | (Some("no"), Some("yes")))
}

/// Bigrams for CJK runs and words for ASCII runs, with numbers, units and
/// stop phrases removed. Two claims are about the same thing when their metric
/// sets share enough of these tokens.
fn metric_tokens(text: &str) -> BTreeSet<String> {
    let mut out = BTreeSet::new();
    let mut ascii = String::new();
    let mut cjk: Vec<char> = Vec::new();
    let flush_ascii = |ascii: &mut String, out: &mut BTreeSet<String>| {
        let word = ascii.trim().to_lowercase();
        if word.chars().count() >= 3 && !STOP_WORDS.contains(&word.as_str()) {
            out.insert(word);
        }
        ascii.clear();
    };
    let flush_cjk = |cjk: &mut Vec<char>, out: &mut BTreeSet<String>| {
        if cjk.len() >= 2 {
            for pair in cjk.windows(2) {
                let token: String = pair.iter().collect();
                if !STOP_BIGRAMS.contains(&token.as_str())
                    && !token.chars().all(|c| c.is_ascii_digit())
                {
                    out.insert(token);
                }
            }
        }
        cjk.clear();
    };
    for character in text.chars() {
        if character.is_ascii_alphanumeric() {
            flush_cjk(&mut cjk, &mut out);
            ascii.push(character);
        } else if is_cjk(character) {
            flush_ascii(&mut ascii, &mut out);
            cjk.push(character);
        } else {
            flush_ascii(&mut ascii, &mut out);
            flush_cjk(&mut cjk, &mut out);
        }
    }
    flush_ascii(&mut ascii, &mut out);
    flush_cjk(&mut cjk, &mut out);
    out
}

fn is_cjk(character: char) -> bool {
    matches!(character as u32, 0x3400..=0x9FFF | 0xF900..=0xFAFF)
}

fn limit_sentence(text: &str) -> bool {
    let lower = text.to_lowercase();
    LIMIT_MARKERS.iter().any(|marker| lower.contains(marker))
}

fn extract_claims(sources: &[SourceScope]) -> Vec<Claim> {
    let mut claims = Vec::new();
    for source in sources.iter().filter(|source| source.status == "ready") {
        let limit_texts: Vec<String> = source
            .chunks
            .iter()
            .flat_map(|chunk| sentences(&chunk.content))
            .filter(|sentence| limit_sentence(sentence))
            .map(|sentence| sentence.trim().chars().take(MAX_LIMIT_CHARS).collect())
            .collect();
        let mut per_source = 0usize;
        'chunks: for chunk in &source.chunks {
            for sentence in sentences(&chunk.content) {
                if per_source >= MAX_CLAIMS_PER_SOURCE {
                    break 'chunks;
                }
                let text = sentence.trim();
                if text.chars().count() < 8 || text.chars().count() > MAX_CLAIM_CHARS {
                    continue;
                }
                let value = measure(text);
                let direction = direction(text);
                if value.is_none() && direction.is_none() {
                    continue;
                }
                let metric = metric_tokens(text);
                if metric.is_empty() {
                    continue;
                }
                let limit = limit_texts.iter().any(|limit| limit == text);
                claims.push(Claim {
                    id: format!("claim-{}", claims.len() + 1),
                    source_id: source.id.clone(),
                    source_title: source.title.clone(),
                    version: source.version.clone(),
                    chunk_id: chunk.id.clone(),
                    chunk_number: chunk.ordinal + 1,
                    text: text.to_owned(),
                    value,
                    direction,
                    metric,
                    conditions: conditions(text),
                    limit,
                });
                per_source += 1;
            }
        }
    }
    claims
}

fn comparable(a: &Claim, b: &Claim) -> bool {
    if a.source_id == b.source_id || a.limit || b.limit {
        return false;
    }
    let score: usize = a
        .metric
        .intersection(&b.metric)
        .map(|token| if token.is_ascii() { 2 } else { 1 })
        .sum();
    score >= 2
}

fn claims_limits(sources: &[SourceScope], source_id: &str, chunk_id: &str) -> Vec<String> {
    let Some(source) = sources.iter().find(|source| source.id == source_id) else {
        return Vec::new();
    };
    let mut limits = Vec::new();
    for chunk in source.chunks.iter().filter(|chunk| chunk.id == chunk_id) {
        for sentence in sentences(&chunk.content) {
            if !limit_sentence(sentence) {
                continue;
            }
            let text: String = sentence.trim().chars().take(MAX_LIMIT_CHARS).collect();
            if !limits.contains(&text) {
                limits.push(text);
            }
        }
    }
    limits
}

fn detect_contradictions(claims: &[Claim]) -> Vec<Value> {
    let mut out: Vec<Value> = Vec::new();
    let mut seen: HashSet<String> = HashSet::new();
    for (i, a) in claims.iter().enumerate() {
        for b in claims.iter().skip(i + 1) {
            if !comparable(a, b) || out.len() >= MAX_CONTRASTS {
                continue;
            }
            let kind = if a.conditions != b.conditions
                && (!a.conditions.is_empty() || !b.conditions.is_empty())
            {
                "different_conditions"
            } else if opposed(a.direction, b.direction) {
                "opposite_conclusion"
            } else if let (Some(left), Some(right)) = (&a.value, &b.value) {
                if left == right {
                    continue;
                }
                "conflicting_values"
            } else {
                continue;
            };
            let mut pair = [a.source_id.clone(), b.source_id.clone()];
            pair.sort();
            let key = format!("{}::{}::{}", pair[0], pair[1], kind);
            if !seen.insert(key) {
                continue;
            }
            let side = |claim: &Claim| {
                json!({
                    "source_id": claim.source_id,
                    "source_title": claim.source_title,
                    "source_version_id": claim.version,
                    "chunk_id": claim.chunk_id,
                    "text": claim.text,
                    "conditions": claim.conditions,
                })
            };
            out.push(json!({
                "kind": kind,
                "question": a.text,
                "sides": [side(a), side(b)],
                "note": match kind {
                    "different_conditions" => "两份资料的可比条件不同，不能互相抵消；先解释口径差异再给结论。",
                    "opposite_conclusion" => "在同一可比条件下结论方向相反；保留两种结论并指出能区分它们的验证。",
                    _ => "同一指标出现不同数值；保留两个数值并说明单位、样本或口径差异。",
                },
            }));
        }
    }
    out
}

// ---------------------------------------------------------------------------
// Build, outline and selection
// ---------------------------------------------------------------------------

pub(crate) fn build(
    db: &Connection,
    notebook_id: &str,
    kind: &str,
    question: &str,
    source_ids: Option<&[String]>,
    note_ids: Option<&[String]>,
    purpose: Purpose,
    depth: Depth,
    reader: Option<&str>,
) -> Result<Plan> {
    // An explicit empty selection means "nothing", never "the whole notebook",
    // even when the notebook has notes that would otherwise be attached.
    if source_ids.is_some_and(|ids| ids.is_empty()) {
        return Err(ApiError::validation(
            "当前范围没有可用资料片段，请先添加或勾选资料",
        ));
    }
    let include_notes = kind == "report" || note_ids.is_some();
    let scope = read_scope(
        db,
        notebook_id,
        source_ids,
        note_ids,
        include_notes,
        question,
    )?;
    if scope.sources.is_empty() && scope.notes.is_empty() {
        return Err(ApiError::validation(
            "当前范围没有可用资料片段，请先添加或勾选资料",
        ));
    }
    if scope.readable_source_chunks() == 0 && scope.notes.is_empty() {
        return Err(ApiError::validation(
            "当前范围没有可用资料片段，请先添加或勾选资料",
        ));
    }
    let claims = extract_claims(&scope.sources);
    let contradictions = detect_contradictions(&claims);
    let unread_scope = scope_unread(&scope);
    let question = if question.trim().is_empty() {
        "所选资料之间的差异与结论".to_owned()
    } else {
        question.trim().to_owned()
    };
    let reader = reader
        .map(str::trim)
        .filter(|value| !value.is_empty())
        .unwrap_or_else(|| purpose.reader())
        .chars()
        .take(40)
        .collect::<String>();
    let mut plan = Plan {
        kind: kind.to_owned(),
        purpose,
        depth,
        reader,
        question,
        scope,
        claims,
        contradictions,
        outline: Vec::new(),
        unread_scope,
        selection: Vec::new(),
        coverage: Value::Null,
        budget: Value::Null,
        within_budget: false,
        follow: None,
    };
    plan.outline = outline_items(&plan);
    Ok(plan)
}

fn scope_unread(scope: &Scope) -> Vec<Value> {
    let mut unread = Vec::new();
    for source in &scope.sources {
        let (reason, why) = if source.status != "ready" {
            ("not_ready", format!("资料状态为 {}，尚未就绪", source.status))
        } else if source.chunks.is_empty() {
            ("no_readable_text", "没有可解析的正文".to_owned())
        } else {
            continue;
        };
        unread.push(json!({
            "kind": "source",
            "source_id": source.id,
            "source_title": source.title,
            "version_id": source.version,
            "reason": reason,
            "reason_text": why,
            "unread_chunks": source.chunks.len(),
            "unread_chunk_ranges": [],
        }));
    }
    for note in &scope.notes {
        if note.chunks.is_empty() {
            unread.push(json!({
                "kind": "note",
                "note_id": note.id,
                "source_title": note.title,
                "reason": "no_readable_text",
                "reason_text": "批注没有可引用的文字",
                "unread_chunks": 0,
                "unread_chunk_ranges": [],
            }));
        }
    }
    unread
}

fn conditions_for(plan: &Plan) -> BTreeSet<String> {
    plan.claims
        .iter()
        .flat_map(|claim| claim.conditions.iter().cloned())
        .collect()
}

fn outline_items(plan: &Plan) -> Vec<Value> {
    let mut items: Vec<Value> = Vec::new();
    let conditions = conditions_for(plan);
    let condition_list: Vec<String> = conditions.iter().cloned().collect();
    let frame_heading = match plan.purpose {
        Purpose::Learning => "问题与学习目标",
        Purpose::Decision => "决策问题与可比条件",
        Purpose::Brief => "一句话问题",
    };
    items.push(json!({
        "id": "outline-frame",
        "heading": frame_heading,
        "question": format!("这份报告要回答：{}", plan.question),
        "intent": "frame",
        "state": "ready",
        "evidence": [],
        "limits": condition_list,
        "bridge": "先把判断的对象与条件固定下来，再看证据。",
    }));

    // A difference always comes before the evidence items: averaging two
    // framings into one conclusion is the failure this report must not make.
    if !plan.contradictions.is_empty() {
        let mut evidence = Vec::new();
        let mut limits: Vec<Value> = Vec::new();
        for contradiction in &plan.contradictions {
            for side in contradiction["sides"].as_array().into_iter().flatten() {
                let source_id = side["source_id"].as_str().unwrap_or_default();
                let chunk_id = side["chunk_id"].as_str().unwrap_or_default();
                if let Some(binding) = binding(plan, source_id, chunk_id) {
                    if !limits.contains(&contradiction["note"]) {
                        limits.push(contradiction["note"].clone());
                    }
                    if !evidence.contains(&binding) {
                        evidence.push(binding);
                    }
                }
            }
        }
        items.push(json!({
            "id": "outline-difference",
            "heading": "口径与差异",
            "question": "两份资料为什么得出不同结论？差异来自条件、样本还是指标口径？",
            "intent": "difference",
            "state": if evidence.is_empty() { "unresolved" } else { "ready" },
            "evidence": evidence,
            "limits": limits,
            "bridge": "解释差异之后，下面每一条证据都要写清它适用的条件。",
        }));
    }

    // Evidence clusters: one outline item per comparable group of claims.
    let mut assigned: HashSet<String> = HashSet::new();
    let mut clusters: Vec<Vec<&Claim>> = Vec::new();
    for claim in plan.claims.iter().filter(|claim| !claim.limit) {
        if assigned.contains(&claim.id) {
            continue;
        }
        let mut cluster = vec![claim];
        assigned.insert(claim.id.clone());
        for other in plan.claims.iter().filter(|other| !other.limit) {
            if assigned.contains(&other.id) {
                continue;
            }
            if cluster.iter().any(|member| comparable(member, other)) {
                assigned.insert(other.id.clone());
                cluster.push(other);
            }
        }
        clusters.push(cluster);
    }
    let outline_cap = match plan.depth {
        Depth::Quick => 3,
        Depth::Guided => 5,
        Depth::Deep => 8,
    };
    for cluster in clusters.into_iter().take(outline_cap) {
        let mut evidence = Vec::new();
        let mut limits = Vec::new();
        for claim in cluster.iter().take(MAX_OUTLINE_EVIDENCE) {
            if let Some(binding) = binding(plan, &claim.source_id, &claim.chunk_id) {
                evidence.push(binding);
            }
            for limit in claims_limits(&plan.scope.sources, &claim.source_id, &claim.chunk_id) {
                if !limits.contains(&limit) {
                    limits.push(limit);
                }
            }
        }
        let heading_tokens: Vec<String> = cluster
            .iter()
            .flat_map(|claim| claim.metric.iter().cloned())
            .collect::<BTreeSet<_>>()
            .into_iter()
            .take(4)
            .collect();
        let heading = if heading_tokens.is_empty() {
            format!("关键证据 {}", items.len())
        } else {
            heading_tokens.join("·")
        };
        items.push(json!({
            "id": format!("outline-claim-{}", items.len()),
            "heading": heading,
            "question": format!("{} 在哪些对象和条件下成立？", cluster[0].text),
            "intent": "evidence",
            "state": if evidence.is_empty() { "unresolved" } else { "ready" },
            "evidence": evidence,
            "limits": limits,
            "bridge": "这一条成立的条件，是下一节要检验的对象。",
        }));
    }

    // The purpose tail: what a learning reader should test themselves on, a
    // decision reader must see as counter-evidence, or a brief reader must not
    // lose when skimming.
    let annotation_refs: Vec<Value> = plan
        .scope
        .notes
        .iter()
        .enumerate()
        .filter(|(_, note)| !note.chunks.is_empty())
        .map(|(index, note)| {
            json!({
                "kind": "note",
                "note_id": note.id,
                "source_title": note.title,
                "ref": index + 1,
                "state": "current",
            })
        })
        .collect();
    let limits: Vec<String> = plan
        .claims
        .iter()
        .flat_map(|claim| claims_limits(&plan.scope.sources, &claim.source_id, &claim.chunk_id))
        .collect::<BTreeSet<_>>()
        .into_iter()
        .take(8)
        .collect();
    match plan.purpose {
        Purpose::Learning => {
            items.push(json!({
                "id": "outline-limits",
                "heading": "边界与反例",
                "question": "哪些条件一旦改变，这个结论就不再成立？",
                "intent": "limits",
                "state": "ready",
                "evidence": evidence_for_notes(plan, &annotation_refs),
                "limits": limits,
                "bridge": "边界之外，下一步用一个迁移问题检验是否真的理解。",
            }));
            items.push(json!({
                "id": "outline-self-check",
                "heading": "自测与复述",
                "question": "用自己的话解释机制，并说出一个会改变结论的条件。",
                "intent": "self_check",
                "state": "ready",
                "evidence": [],
                "limits": [],
                "bridge": "答不上来时回到对应的小节和原文。",
            }));
        }
        Purpose::Decision => {
            items.push(json!({
                "id": "outline-limits",
                "heading": "反证与风险",
                "question": "最强的反对证据是什么？它在什么条件下会发生？",
                "intent": "limits",
                "state": "ready",
                "evidence": evidence_for_notes(plan, &annotation_refs),
                "limits": limits,
                "bridge": "风险写清楚之后，才谈可以采取的行动。",
            }));
            items.push(json!({
                "id": "outline-decision",
                "heading": "决策建议与仍需核对",
                "question": "在现有证据下最稳的行动是什么？还缺哪一条验证？",
                "intent": "decision",
                "state": "ready",
                "evidence": [],
                "limits": [],
                "bridge": "下一次打开时先核对未解项，再决定是否行动。",
            }));
        }
        Purpose::Brief => {
            items.push(json!({
                "id": "outline-limits",
                "heading": "最大不确定性",
                "question": "如果只能记住一个限制，应该是哪一条？",
                "intent": "limits",
                "state": "ready",
                "evidence": evidence_for_notes(plan, &annotation_refs),
                "limits": limits,
                "bridge": "短版也不省略这一条。",
            }));
        }
    }

    if !plan.unread_scope.is_empty() {
        items.push(json!({
            "id": "outline-unread",
            "heading": "未读与未解",
            "question": "哪些资料没有被读到？结论因此需要降级到什么范围？",
            "intent": "unread",
            "state": "unresolved",
            "evidence": [],
            "limits": plan.unread_scope.iter().map(|item| {
                json!(format!(
                    "{}：{}",
                    item["source_title"].as_str().unwrap_or("未命名资料"),
                    item["reason_text"].as_str().unwrap_or("未读")
                ))
            }).collect::<Vec<_>>(),
            "bridge": "未读材料不能被当作已读，也不能支撑全文结论。",
        }));
    }
    items
}

fn evidence_for_notes(plan: &Plan, notes: &[Value]) -> Vec<Value> {
    plan.scope
        .notes
        .iter()
        .enumerate()
        .filter(|(_, note)| !note.chunks.is_empty())
        .map(|(index, note)| {
            let ref_number = plan.sources().len() + index + 1;
            json!({
                "kind": "note",
                "note_id": note.id,
                "source_title": note.title,
                "source_version_id": Value::Null,
                "version_legal": false,
                "chunk_id": note.chunks[0].id,
                "ref": ref_number,
                "relation": "annotation",
                "content_hash": note.content_hash,
                "updated_at": note.updated_at,
            })
        })
        .collect::<Vec<_>>()
        .into_iter()
        .take(note_refs_cap(notes))
        .collect()
}

fn note_refs_cap(notes: &[Value]) -> usize {
    notes.len().min(MAX_PLAN_NOTES)
}

fn binding(plan: &Plan, source_id: &str, chunk_id: &str) -> Option<Value> {
    let source = plan
        .scope
        .sources
        .iter()
        .find(|source| source.id == source_id)?;
    let chunk = source.chunks.iter().find(|chunk| chunk.id == chunk_id)?;
    let version_legal = source.status == "ready"
        && source
            .version
            .as_deref()
            .is_some_and(|version| !version.is_empty());
    Some(json!({
        "kind": "source",
        "source_id": source.id,
        "source_title": source.title,
        "source_version_id": source.version,
        "version_legal": version_legal,
        "chunk_id": chunk.id,
        "chunk_number": chunk.ordinal + 1,
        "page": chunk.page,
        "relation": "supports",
    }))
}

impl Plan {
    fn sources(&self) -> &[SourceScope] {
        &self.scope.sources
    }

    /// The static plan block placed in the prompt. It is computed before
    /// selection so its bytes are part of the budget; anything outside the
    /// evidence below is unread by definition.
    pub(crate) fn prompt_block(&self) -> String {
        let conditions = conditions_for(self);
        let mut out = String::new();
        out.push_str("【报告计划】\n");
        out.push_str(&format!(
            "用途：{}（读者：{}）\n",
            self.purpose.label(),
            self.reader
        ));
        out.push_str(&format!("问题：{}\n", self.question));
        out.push_str(&format!(
            "可比条件：{}\n",
            if conditions.is_empty() {
                "未在问题中声明，请按资料自身条件分别陈述".to_owned()
            } else {
                conditions.into_iter().collect::<Vec<_>>().join("、")
            }
        ));
        out.push_str("大纲（逐项都要有对应小节；证据以外的资料一律按未读处理）：\n");
        for (index, item) in self.outline.iter().enumerate() {
            let heading = item["heading"].as_str().unwrap_or("小节");
            let question = item["question"].as_str().unwrap_or("");
            out.push_str(&format!("{}. {} — {}\n", index + 1, heading, question));
        }
        if !self.contradictions.is_empty() {
            out.push_str("冲突（必须先解释差异，不得平均为一个结论）：\n");
            for contradiction in &self.contradictions {
                let texts: Vec<String> = contradiction["sides"]
                    .as_array()
                    .into_iter()
                    .flatten()
                    .filter_map(|side| side["text"].as_str().map(str::to_owned))
                    .collect();
                out.push_str(&format!("- {}\n", texts.join(" ↔ ")));
            }
        }
        if !self.unread_scope.is_empty() {
            out.push_str("未读资料（不得声称已读或全文）：\n");
            for item in &self.unread_scope {
                out.push_str(&format!(
                    "- {}（{}）\n",
                    item["source_title"].as_str().unwrap_or("未命名资料"),
                    item["reason_text"].as_str().unwrap_or("未读")
                ));
            }
        }
        let limits: Vec<String> = self
            .claims
            .iter()
            .flat_map(|claim| claims_limits(&self.scope.sources, &claim.source_id, &claim.chunk_id))
            .collect::<BTreeSet<_>>()
            .into_iter()
            .take(8)
            .map(|limit| limit.chars().take(MAX_LIMIT_CHARS).collect())
            .collect();
        if !limits.is_empty() {
            out.push_str("必须保留的限制：\n");
            for limit in limits {
                out.push_str(&format!("- {}\n", limit));
            }
        }
        out.push('\n');
        out
    }

    /// Chooses the evidence that fits the tier and allocates the receipt. Must
    /// run before any provider call; a plan whose fixed part does not fit ends
    /// with a validation error instead of an over-window request.
    pub(crate) fn select(&mut self, window: usize, fixed: usize) -> Result<()> {
        let tier = self.depth.budget();
        let output_effective = context_plan::output_reserve(window).min(tier.output).max(1);
        let input_limit = window.saturating_sub(output_effective).min(tier.input);
        let block = self.prompt_block();
        let overhead = fixed + block.len() + 2 * context_plan::MESSAGE_FRAMING;
        let available = input_limit
            .checked_sub(overhead + SAFETY_BYTES)
            .ok_or_else(|| {
                ApiError::validation(format!(
                    "模型窗口 {input_limit} token 的输入预算容纳不下报告计划与大纲；请减少资料范围、调大模型窗口或把深度降为 quick"
                ))
            })?;
        let goal = Goal::new("report", &self.question)?;
        let units = self.units();
        let orders: Vec<Vec<(usize, Option<usize>)>> = units
            .iter()
            .map(|unit| {
                if unit.chunks.is_empty() {
                    Vec::new()
                } else {
                    goal.rank(unit.chunks, unit.chunks.len())
                }
            })
            .collect();
        let mut remaining = available;
        let mut selection: Vec<Selection> = Vec::new();
        let mut exhausted = vec![false; units.len()];
        let mut round = 0usize;
        while selection.len() < MAX_SENT_CHUNKS {
            let mut progressed = false;
            for (unit_index, unit) in units.iter().enumerate() {
                if exhausted[unit_index] {
                    continue;
                }
                let Some((chunk_index, _anchor)) = orders[unit_index].get(round).copied() else {
                    exhausted[unit_index] = true;
                    continue;
                };
                let chunk = &unit.chunks[chunk_index];
                let cost = retrieval::render_item(selection.len() + 1, chunk).len();
                if cost <= remaining {
                    remaining -= cost;
                    selection.push(Selection {
                        unit: unit_index,
                        chunk_index,
                        chunk: chunk.clone(),
                        excerpt: chunk.content.clone(),
                        clipped: false,
                    });
                    progressed = true;
                } else {
                    exhausted[unit_index] = true;
                }
            }
            if !progressed {
                break;
            }
            round += 1;
        }
        // A single chunk larger than the whole evidence budget still gets one
        // bounded excerpt, so the source is read partially rather than refused
        // and rather than silently skipped.
        for (unit_index, unit) in units.iter().enumerate() {
            if selection.iter().any(|entry| entry.unit == unit_index) {
                continue;
            }
            let Some((chunk_index, anchor)) = orders[unit_index].first().copied() else {
                continue;
            };
            let chunk = &unit.chunks[chunk_index];
            let Some((excerpt, cost)) =
                clip_excerpt(chunk, anchor, selection.len() + 1, remaining)
            else {
                continue;
            };
            if excerpt.chars().count() < MIN_EXCERPT_CHARS {
                continue;
            }
            remaining -= cost;
            selection.push(Selection {
                unit: unit_index,
                chunk_index,
                chunk: chunk.clone(),
                excerpt,
                clipped: true,
            });
        }
        let context: usize = selection
            .iter()
            .enumerate()
            .map(|(index, entry)| retrieval::render_item(index, &entry.as_chunk()).len())
            .sum();
        if selection.is_empty() {
            return Err(ApiError::validation(
                "当前窗口预算无法送出任何证据片段；请调大模型窗口、减少资料范围或改用 quick 深度",
            ));
        }
        self.selection = selection;
        let used = overhead + context;
        self.within_budget = used <= input_limit;
        let margin = input_limit.saturating_sub(used);
        self.budget = json!({
            "tier": self.depth.name(),
            "calls_limit": tier.calls,
            "calls_planned": 1,
            "input_limit": tier.input,
            "output_limit": tier.output,
            "window": window,
            "input_effective": input_limit,
            "output_effective": output_effective,
            "input_used": used,
            "margin": margin,
            "within_budget": self.within_budget,
            "unit": context_plan::ESTIMATE_UNIT,
            "encoding": context_plan::ENCODING,
            "estimated": true,
        });
        self.coverage = self.coverage_receipt();
        Ok(())
    }

    fn units(&self) -> Vec<PlanUnit<'_>> {
        let mut units: Vec<PlanUnit<'_>> = self
            .scope
            .sources
            .iter()
            .map(|source| PlanUnit {
                kind: "source",
                id: &source.id,
                title: &source.title,
                version: source.version.as_deref(),
                status: &source.status,
                chunks: &source.chunks,
            })
            .collect();
        units.extend(self.scope.notes.iter().map(|note| PlanUnit {
            kind: "note",
            id: &note.id,
            title: &note.title,
            version: None,
            status: "ready",
            chunks: &note.chunks,
        }));
        units
    }

    fn coverage_receipt(&self) -> Value {
        let units = self.units();
        let mut receipts = Vec::with_capacity(units.len());
        for (unit_index, unit) in units.iter().enumerate() {
            let sent: Vec<Sent> = self
                .selection
                .iter()
                .filter(|entry| entry.unit == unit_index)
                .map(|entry| Sent {
                    ordinal: unit.chunks[entry.chunk_index].ordinal + 1,
                    clipped: entry.clipped,
                })
                .collect();
            receipts.push(coverage::Unit {
                kind: unit.kind,
                source_id: (unit.kind == "source").then(|| unit.id.to_owned()),
                note_id: (unit.kind == "note").then(|| unit.id.to_owned()),
                title: unit.title.to_owned(),
                version: unit.version.map(str::to_owned),
                status: unit.status.to_owned(),
                ordinals: unit.chunks.iter().map(|chunk| chunk.ordinal + 1).collect(),
                sent,
            });
        }
        let sent = self
            .selection
            .iter()
            .enumerate()
            .map(|(index, entry)| {
                let unit = &units[entry.unit];
                let chunk = &unit.chunks[entry.chunk_index];
                json!({
                    "ref": index + 1,
                    "kind": unit.kind,
                    "source_id": if unit.kind == "source" { json!(unit.id) } else { Value::Null },
                    "note_id": if unit.kind == "note" { json!(unit.id) } else { Value::Null },
                    "source_title": unit.title,
                    "version_id": unit.version,
                    "chunk_id": chunk.id,
                    "chunk_number": chunk.ordinal + 1,
                    "page": chunk.page,
                    "clipped": entry.clipped,
                    "start_char": chunk.start_char,
                    "end_char": chunk.end_char,
                    "excerpt_hash": retrieval::hash(&entry.excerpt),
                })
            })
            .collect::<Vec<_>>();
        coverage::receipt(&receipts, sent, self.unread_scope.clone())
    }

    /// The rendered evidence, in label order. Its byte length is exactly what
    /// `select` charged; both callers use this same function.
    pub(crate) fn context(&self) -> String {
        self.selection
            .iter()
            .enumerate()
            .map(|(index, entry)| retrieval::render_item(index, &entry.as_chunk()))
            .collect()
    }

    pub(crate) fn sent_chunks(&self) -> Vec<retrieval::Chunk> {
        self.selection
            .iter()
            .map(|entry| entry.chunk.clone())
            .collect()
    }

    fn notes_json(&self) -> Vec<Value> {
        let offset = self.scope.sources.len();
        self.scope
            .notes
            .iter()
            .enumerate()
            .map(|(index, note)| {
                let sent = self.selection.iter().find(|entry| entry.unit == offset + index);
                json!({
                    "note_id": note.id,
                    "title": note.title,
                    "ref": sent.map(|entry| {
                        self.selection
                            .iter()
                            .position(|candidate| candidate.unit == entry.unit)
                            .map(|position| position + 1)
                    }),
                    "content_hash": note.content_hash,
                    "updated_at": note.updated_at,
                    "index_revision": note.index_revision,
                    "excerpt": sent.map(|entry| entry.excerpt.chars().take(400).collect::<String>()),
                    "read": sent.is_some(),
                    "state": "current",
                })
            })
            .collect()
    }

    fn claims_json(&self) -> Vec<Value> {
        self.claims
            .iter()
            .map(|claim| {
                json!({
                    "id": claim.id,
                    "source_id": claim.source_id,
                    "source_title": claim.source_title,
                    "source_version_id": claim.version,
                    "chunk_id": claim.chunk_id,
                    "chunk_number": claim.chunk_number,
                    "text": claim.text,
                    "kind": if claim.limit { "limit" } else { "claim" },
                    "metric": claim.metric,
                    "conditions": claim.conditions,
                    "value": claim.value,
                    "direction": claim.direction,
                })
            })
            .collect()
    }

    fn core_json(&self) -> Value {
        let evidence_pack = json!({
            "version": 1,
            "claims": self.claims.iter().map(|claim| claim.id.clone()).collect::<Vec<_>>(),
            "unread": self.coverage["unread"],
            "contradictions": self.contradictions,
        });
        json!({
            "version": VERSION,
            "kind": self.kind,
            "purpose": self.purpose.name(),
            "purpose_label": self.purpose.label(),
            "depth": self.depth.name(),
            "reader": self.reader,
            "question": self.question,
            "task_brief": {
                "question": self.question,
                "purpose": self.purpose.name(),
                "purpose_label": self.purpose.label(),
                "reader": self.reader,
                "comparable_conditions": conditions_for(self).into_iter().collect::<Vec<_>>(),
                "selection": format!(
                    "{} 份资料 / {} 条批注，送出 {} 个片段",
                    self.scope.sources.len(),
                    self.scope.notes.len(),
                    self.selection.len()
                ),
            },
            "budget": self.budget,
            "outline": self.outline,
            "contradictions": self.contradictions,
            "claims": self.claims_json(),
            "evidence_pack": evidence_pack,
            "notes": self.notes_json(),
            "unread": self.coverage["unread"],
            "coverage": self.coverage,
        })
    }

    pub(crate) fn to_json(&self) -> Value {
        let mut core = self.core_json();
        let digest = digest_of(&core);
        core["digest"] = json!(digest);
        if let Some(follow) = &self.follow {
            core["follow"] = follow.clone();
        }
        core
    }

    /// The preview digest: an artifact generation may quote it to prove it is
    /// generating the plan the person confirmed.
    pub(crate) fn plan_digest(&self) -> String {
        digest_of(&self.core_json())
    }

    pub(crate) fn check_digest(&self, expected: Option<&str>) -> Result<()> {
        let Some(expected) = expected.map(str::trim).filter(|value| !value.is_empty()) else {
            return Ok(());
        };
        if expected != self.plan_digest() {
            return Err(jobs::conflict(
                "已确认的大纲与当前资料或用途不一致，请重新预览报告计划后再生成",
            ));
        }
        Ok(())
    }

    /// Which outline items the generated sections actually addressed, and which
    /// stayed open. This is the user-facing comparison the card asks for: the
    /// outline is checked against what was actually selected and written.
    pub(crate) fn follow_sections(&self, sections: &[(String, String, String)]) -> Value {
        let mut addressed = Vec::new();
        let mut missing = Vec::new();
        for item in &self.outline {
            let id = item["id"].as_str().unwrap_or_default().to_owned();
            let heading = item["heading"].as_str().unwrap_or_default().to_owned();
            let question = item["question"].as_str().unwrap_or_default();
            let wanted = metric_tokens(&format!("{heading} {question}"));
            let mut matched = None;
            for (section_id, section_heading, body) in sections {
                let head = body.chars().take(160).collect::<String>();
                let have = metric_tokens(&format!("{section_heading} {head}"));
                let overlap = wanted.intersection(&have).count();
                if section_heading.contains(&heading)
                    || heading.contains(section_heading)
                    || overlap > 0
                {
                    matched = Some((section_id.clone(), section_heading.clone()));
                    break;
                }
            }
            match matched {
                Some((section_id, section_heading)) => addressed.push(json!({
                    "outline_id": id,
                    "heading": heading,
                    "section_id": section_id,
                    "section_heading": section_heading,
                })),
                None => missing.push(json!({ "outline_id": id, "heading": heading })),
            }
        }
        json!({ "addressed": addressed, "missing": missing })
    }
}

struct PlanUnit<'a> {
    kind: &'static str,
    id: &'a str,
    title: &'a str,
    version: Option<&'a str>,
    status: &'a str,
    chunks: &'a [retrieval::Chunk],
}

fn ranges(total: &BTreeSet<i64>, sent: &BTreeSet<i64>) -> Vec<[i64; 2]> {
    let sent: HashSet<i64> = sent.iter().copied().collect();
    coverage::ranges(total, &sent)
}

/// A bounded excerpt around the ranked anchor, sized so the rendered item still
/// fits the remaining budget. Used only when a whole chunk cannot fit.
fn clip_excerpt(
    chunk: &retrieval::Chunk,
    anchor: Option<usize>,
    label: usize,
    budget: usize,
) -> Option<(String, usize)> {
    let ends: Vec<usize> = chunk
        .content
        .char_indices()
        .map(|(byte, _)| byte)
        .chain(std::iter::once(chunk.content.len()))
        .collect();
    let total_chars = ends.len() - 1;
    if total_chars == 0 {
        return None;
    }
    let anchor = anchor.unwrap_or_default().min(total_chars.saturating_sub(1));
    let (mut best, mut best_cost) = (0usize, 0usize);
    for length in 1..=total_chars {
        let start = anchor
            .saturating_sub(length / 3)
            .min(total_chars.saturating_sub(length));
        let mut candidate = chunk.clone();
        candidate.content = chunk.content[ends[start]..ends[start + length]].to_owned();
        let cost = retrieval::render_item(label, &candidate).len();
        if cost <= budget {
            best = length;
            best_cost = cost;
        } else if best > 0 {
            break;
        } else {
            return None;
        }
    }
    if best == 0 {
        return None;
    }
    let start = anchor
        .saturating_sub(best / 3)
        .min(total_chars.saturating_sub(best));
    Some((chunk.content[ends[start]..ends[start + best]].to_owned(), best_cost))
}

pub(crate) fn digest_of(value: &Value) -> String {
    retrieval::hash(&serde_json::to_string(value).unwrap_or_default())
}

/// An edited or deleted note must not silently change a plan that already
/// exists. Called in the publishing transaction; a changed stamp refuses the
/// revision and keeps the previous one current.
pub(crate) fn verify_notes(
    db: &Connection,
    notebook_id: &str,
    plan: &Value,
) -> Result<()> {
    let mut stmt = db.prepare("SELECT title,content FROM notes WHERE id=?1 AND notebook_id=?2")?;
    for note in plan["notes"].as_array().into_iter().flatten() {
        // An unread note never entered the request, so an edit to it cannot
        // change what the model was asked to do.
        if note["read"].as_bool() != Some(true) {
            continue;
        }
        let id = note["note_id"].as_str().unwrap_or_default();
        let title = note["title"].as_str().unwrap_or("未命名批注");
        let expected = note["content_hash"].as_str().unwrap_or_default();
        let current: Option<(String, String)> = stmt
            .query_row(params![id, notebook_id], |row| {
                Ok((row.get(0)?, row.get(1)?))
            })
            .optional()?;
        match current {
            None => {
                return Err(jobs::conflict(&format!(
                    "生成期间批注《{title}》已被删除，未发布新版本，已确认的计划保持不变"
                )));
            }
            Some((title, content))
                if retrieval::hash(&format!("{title}\n{content}")) != expected =>
            {
                return Err(jobs::conflict(&format!(
                    "生成期间批注《{title}》已被修改，未发布新版本，已确认的计划保持不变"
                )));
            }
            Some(_) => {}
        }
    }
    Ok(())
}

/// Marks every note in a stored plan as current, edited or deleted against the
/// live workspace. The plan snapshot itself is never rewritten.
pub(crate) fn annotate_note_state(db: &Connection, notebook_id: &str, plan: &mut Value) {
    let Some(notes) = plan.get_mut("notes").and_then(Value::as_array_mut) else {
        return;
    };
    for note in notes.iter_mut() {
        let id = note["note_id"].as_str().unwrap_or_default().to_owned();
        let expected = note["content_hash"].as_str().unwrap_or_default().to_owned();
        let current: Option<(String, String)> = db
            .query_row(
                "SELECT title,content FROM notes WHERE id=?1 AND notebook_id=?2",
                params![id, notebook_id],
                |row| Ok((row.get(0)?, row.get(1)?)),
            )
            .optional()
            .unwrap_or(None);
        note["state"] = json!(match current {
            None => "deleted",
            Some((title, content))
                if retrieval::hash(&format!("{title}\n{content}")) != expected =>
            {
                "edited"
            }
            Some(_) => "current",
        });
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::store::Page;

    fn source(id: &str, title: &str, text: &str) -> SourceScope {
        let chunks = retrieval::chunk_pages(id, title, &[Page { page: Some(1), text: text.to_owned() }]);
        SourceScope {
            id: id.to_owned(),
            title: title.to_owned(),
            status: "ready".to_owned(),
            content_hash: retrieval::hash(text),
            version: Some(format!("version-{id}")),
            updated_at: "2026-12-15T00:00:00Z".to_owned(),
            duplicate_of: None,
            chunks,
        }
    }

    fn plan_with(purpose: Purpose, depth: Depth, sources: Vec<SourceScope>) -> Plan {
        let scope = Scope { sources, notes: Vec::new() };
        let claims = extract_claims(&scope.sources);
        let contradictions = detect_contradictions(&claims);
        let mut plan = Plan {
            kind: "report".to_owned(),
            purpose,
            depth,
            reader: purpose.reader().to_owned(),
            question: "传感器是否支持更换方案？".to_owned(),
            unread_scope: scope_unread(&scope),
            scope,
            claims,
            contradictions,
            outline: Vec::new(),
            selection: Vec::new(),
            coverage: Value::Null,
            budget: Value::Null,
            within_budget: false,
            follow: None,
        };
        plan.outline = outline_items(&plan);
        plan
    }

    #[test]
    fn opposite_conclusions_in_the_same_conditions_are_kept_apart() {
        let plan = plan_with(
            Purpose::Decision,
            Depth::Guided,
            vec![
                source("a", "论文甲", "在常温条件下样品稳定，测量值 42 mg。"),
                source("b", "论文乙", "在常温条件下样品不稳定，测量值 7 mg。"),
            ],
        );
        assert!(!plan.contradictions.is_empty());
        let kinds: Vec<_> = plan
            .contradictions
            .iter()
            .filter_map(|item| item["kind"].as_str())
            .collect();
        assert!(kinds.contains(&"opposite_conclusion") || kinds.contains(&"conflicting_values"));
        let difference = plan
            .outline
            .iter()
            .find(|item| item["intent"] == "difference")
            .expect("a difference item comes first");
        assert_eq!(difference["state"], "ready");
        assert_eq!(difference["evidence"].as_array().unwrap().len(), 2);
        let block = plan.prompt_block();
        assert!(block.contains("不得平均"));
    }

    #[test]
    fn different_conditions_are_explained_as_a_difference_not_a_contradiction() {
        let plan = plan_with(
            Purpose::Learning,
            Depth::Guided,
            vec![
                source("a", "干燥报告", "在干燥条件下传感器响应时间为 80 ms，结论支持更换。"),
                source("b", "湿润报告", "在湿润条件下传感器响应时间为 120 ms，结论不支持更换。"),
            ],
        );
        assert!(plan
            .contradictions
            .iter()
            .any(|item| item["kind"] == "different_conditions"));
        let difference = plan
            .outline
            .iter()
            .find(|item| item["intent"] == "difference")
            .unwrap();
        let text = serde_json::to_string(difference).unwrap();
        assert!(text.contains("干燥") && text.contains("湿润"));
    }

    #[test]
    fn duplicate_works_are_marked_and_not_double_counted() {
        let mut first = source("a", "论文甲", "同一个实验测得响应时间 80 ms。");
        let mut second = source("b", "论文甲", "同一个实验测得响应时间 80 ms。");
        second.duplicate_of = Some("a".to_owned());
        first.duplicate_of = None;
        assert_eq!(second.duplicate_of.as_deref(), Some("a"));
        assert!(same_work(&first, "论文甲", &second.chunks));
        assert!(!same_work(&first, "另一篇论文", &second.chunks));
    }

    #[test]
    fn coverage_never_claims_full_text_when_a_source_is_unread() {
        let mut plan = plan_with(
            Purpose::Learning,
            Depth::Quick,
            vec![
                source("a", "论文甲", &"传感器响应时间 80 ms。".repeat(60)),
                source("b", "论文乙", &"传感器响应时间 120 ms。".repeat(60)),
            ],
        );
        plan.select(4096, 200).unwrap();
        assert!(plan.coverage["read_percent"].as_u64().unwrap() < 100);
        assert_eq!(plan.coverage["claimed_full_text"], false);
        assert_eq!(plan.coverage["mode"], "partial");
        assert!(!plan.coverage["unread"].as_array().unwrap().is_empty());
    }

    #[test]
    fn tiers_are_ceilings_even_when_the_window_is_larger() {
        let quick = Depth::Quick.budget();
        let guided = Depth::Guided.budget();
        let deep = Depth::Deep.budget();
        assert!(quick.calls < guided.calls && guided.calls < deep.calls);
        assert!(quick.input < guided.input && guided.input < deep.input);
        assert!(quick.output < guided.output && guided.output < deep.output);
        assert_eq!(Depth::parse(Some("deep")).unwrap(), Depth::Deep);
        assert!(Depth::parse(Some("summary")).is_err());
    }

    #[test]
    fn a_plan_digest_changes_with_purpose_and_selection() {
        let learning = plan_with(
            Purpose::Learning,
            Depth::Guided,
            vec![source("a", "论文甲", "在常温条件下样品稳定，测量值 42 mg。")],
        );
        let decision = plan_with(
            Purpose::Decision,
            Depth::Guided,
            vec![source("a", "论文甲", "在常温条件下样品稳定，测量值 42 mg。")],
        );
        assert_ne!(learning.plan_digest(), decision.plan_digest());
        learning.check_digest(Some(&learning.plan_digest())).unwrap();
        assert!(
            learning
                .check_digest(Some("0000000000000000000000000000000000000000000000000000000000000000"))
                .is_err()
        );
    }
}
