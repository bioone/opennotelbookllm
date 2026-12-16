//! Pure planning for one notebook chat turn: which evidence, and how much
//! history, actually fit the configured model window.
//!
//! This is deliberately a pure function of its inputs so both the buffered and
//! the streaming entry points send exactly the same evidence and the same
//! output allowance, and so the tests can assert the real outbound request.
//!
//! Two properties are stated explicitly rather than implied:
//!
//! * **The measurement is an estimate, never a token count.** No tokenizer is
//!   available for every supported provider, so every budget number here is in
//!   UTF-8 bytes with one byte counted as one token. Each response reports that
//!   unit, the input budget it was compared against and the margin it implies
//!   (`context_plan.estimate`), because the margin is an estimate too.
//! * **A document longer than the window is routed, not truncated to the head.**
//!   `Outline` maps every eligible chunk to a page, a heading-delimited section
//!   or a positional segment, and the plan keeps room for the end of each source
//!   it already cites, so an answer that only exists on the last page can still
//!   be sent. What was then covered is reported (`context_plan.coverage`).

pub(crate) mod studio;

use crate::{ApiError, Result, evidence, retrieval, retrieval::Chunk, store::PromptMessage};
use serde_json::{Value, json};
use std::collections::HashMap;

/// No tokenizer is available for every supported provider, so the plan uses the
/// conservative one-token-per-UTF-8-byte estimate the single-source chat already
/// uses, plus a separate per-message framing allowance. It is reported as an
/// estimate rather than a token count.
pub(crate) const ENCODING: &str = "utf8-bytes-estimate";
/// The unit every budget number in this module is expressed in.
pub(crate) const ESTIMATE_UNIT: &str = "utf8_bytes";
/// One UTF-8 byte counts as one token. Byte-level tokenizers emit at most one
/// token per byte and character-level ones usually fewer, so this is a
/// conservative upper bound on the token count, not a tokenizer count.
pub(crate) const TOKENS_ASSUMED_PER_BYTE: u32 = 1;
/// Shown to the caller next to the numbers it describes.
pub(crate) const ESTIMATE_NOTE: &str =
    "输入预算按 UTF-8 字节估算（1 字节按 1 token 计），不是供应商 tokenizer 的精确 token 数；该估算偏保守，真实可用 token 通常不少于报告值。";
/// Role and message framing overhead, in the same unit.
pub(crate) const MESSAGE_FRAMING: usize = 8;
const MIN_WINDOW: u64 = 2048;
const MAX_WINDOW: u64 = 1_048_576;
pub(crate) const MAX_OUTPUT_RESERVE: usize = 8192;
/// At most this many items are added, or traded for, document-end coverage.
const MAX_COVERAGE_ITEMS: usize = 2;
/// Chunks kept as coverage candidates at the end of one source.
const MAX_TAIL_CHUNKS: usize = 2;
/// A source with fewer chunks than this has no head/tail split to cover.
const MIN_TAIL_SOURCE_CHUNKS: usize = 2;
/// A source with no detectable boundary is split into positional segments of
/// about this many chunks, so coverage is still reportable per segment.
const SEGMENT_CHUNKS: usize = 3;
const MAX_SEGMENTS: usize = 8;
/// Only short standalone lines are treated as headings.
const MAX_HEADING_CHARS: usize = 80;
/// Covered sections listed in the response; the counts stay complete.
const MAX_COVERAGE_ROWS: usize = 64;
/// The chunker overlaps neighbours by about this many characters.
const CHUNK_OVERLAP_CHARS: usize = 180;

pub(crate) const EVIDENCE_PREFIX: &str = "本次证据：\n";
pub(crate) const QUESTION_PREFIX: &str = "\n\n我的问题：";

/// The window actually used: the configured value when it is in range, else the
/// default already shown in settings (Ollama 4096, everything else 8192).
pub(crate) fn window(configured: Option<u64>, provider_kind: &str) -> usize {
    let default = if provider_kind == "ollama" { 4096 } else { 8192 };
    configured
        .filter(|n| (MIN_WINDOW..=MAX_WINDOW).contains(n))
        .unwrap_or(default) as usize
}

/// Output tokens reserved for the answer. Both the buffered and the streaming
/// call receive this same limit.
pub(crate) fn output_reserve(window: usize) -> usize {
    (window / 4).min(MAX_OUTPUT_RESERVE)
}

/// Old answers keep their text but lose their citation labels, because those
/// numbers referred to an earlier turn's evidence.
pub(crate) fn strip_citations(text: &str) -> String {
    static PATTERN: std::sync::OnceLock<regex::Regex> = std::sync::OnceLock::new();
    PATTERN
        .get_or_init(|| regex::Regex::new(r"\[\d+\]").expect("static regex"))
        .replace_all(text, "")
        .into_owned()
}

fn pair_cost(user: &PromptMessage, assistant: &PromptMessage) -> usize {
    user.content.len() + strip_citations(&assistant.content).len() + MESSAGE_FRAMING * 2
}

/// What the rendered evidence of one selection costs in the estimate unit,
/// labels included. Recomputed after any change so the labels cannot drift.
fn rendered_cost(selected: &[usize], chunks: &[Chunk]) -> usize {
    selected
        .iter()
        .enumerate()
        .map(|(label, index)| retrieval::render_item(label, &chunks[*index]).len())
        .sum()
}

/// The first non-empty line of a chunk, when it looks like a section heading.
fn heading_line(content: &str) -> Option<&str> {
    let line = content.lines().map(str::trim).find(|line| !line.is_empty())?;
    if line.chars().count() > MAX_HEADING_CHARS {
        return None;
    }
    if markdown_heading(line)
        || chapter_heading(line)
        || labelled_heading(line)
        || numbered_heading(line)
        || shouting_heading(line)
    {
        Some(line)
    } else {
        None
    }
}

fn markdown_heading(line: &str) -> bool {
    let hashes = line.chars().take_while(|c| *c == '#').count();
    (1..=6).contains(&hashes) && line.chars().nth(hashes) == Some(' ')
}

fn chapter_heading(line: &str) -> bool {
    let mut chars = line.chars();
    if chars.next() != Some('第') {
        return false;
    }
    let mut digits = 0usize;
    for c in chars.by_ref() {
        if c.is_ascii_digit() || "一二三四五六七八九十百千零〇两".contains(c) {
            digits += 1;
            continue;
        }
        return digits > 0 && "章节節篇部課课回".contains(c);
    }
    false
}

fn labelled_heading(line: &str) -> bool {
    line.starts_with('附') && (line.starts_with("附录") || line.starts_with("附錄"))
        || line.to_lowercase().starts_with("appendix")
}

fn numbered_heading(line: &str) -> bool {
    let mut parts = line.splitn(2, char::is_whitespace);
    let Some(head) = parts.next() else {
        return false;
    };
    if !parts.next().is_some_and(|rest| !rest.trim().is_empty()) {
        return false;
    }
    let stripped = head.trim_end_matches(['.', '、', '．', ')', '）', '。']);
    !stripped.is_empty() && stripped.chars().all(|c| c.is_ascii_digit() || c == '.')
}

fn shouting_heading(line: &str) -> bool {
    line.chars().count() >= 3
        && line.chars().any(|c| c.is_ascii_alphabetic())
        && line
            .chars()
            .all(|c| c.is_ascii_uppercase() || c.is_ascii_digit() || matches!(c, ' ' | '-' | '_' | '\''))
}

fn page_boundary(previous: &Chunk, chunk: &Chunk) -> bool {
    matches!((previous.page, chunk.page), (Some(before), Some(after)) if before != after)
}

fn heading_boundary(previous: &Chunk, chunk: &Chunk) -> bool {
    let Some(line) = heading_line(&chunk.content) else {
        return false;
    };
    // Chunks overlap by about 180 characters, so the same heading reappears at
    // the start of the next chunk. That copy is not a new section.
    !tail_text(&previous.content, CHUNK_OVERLAP_CHARS).contains(line)
}

fn tail_text(content: &str, chars: usize) -> String {
    let count = content.chars().count();
    content.chars().skip(count.saturating_sub(chars)).collect()
}

/// One contiguous part of one source: a PDF page, a heading-delimited section, a
/// positional segment of an unstructured document, or one note/insight record.
#[derive(Debug, Clone)]
pub(crate) struct Section {
    pub source_id: String,
    pub source_title: String,
    /// `page`, `heading`, `segment`, `note` or `insight`.
    pub kind: &'static str,
    pub page: Option<i64>,
    pub first_ordinal: i64,
    pub last_ordinal: i64,
    /// Chunks this section holds among the eligible candidates.
    pub chunks: usize,
    /// Chunks the whole source holds among the eligible candidates.
    pub source_chunks: usize,
    /// The last section of a multi-chunk source, whose end is worth reserving.
    pub tail: bool,
}

/// The document structure the plan routes over. Counts and positions only for
/// the response; the tail chunks are held so an unranked document end can still
/// be offered to the planner.
#[derive(Debug, Clone, Default)]
pub(crate) struct Outline {
    sections: Vec<Section>,
    by_source: HashMap<String, Vec<usize>>,
    records: HashMap<String, usize>,
    tail: Vec<Chunk>,
    ranked_prefix: usize,
    candidates_total: usize,
}

impl Outline {
    /// How many leading request chunks came from ranking. The rest are coverage
    /// items this turn added; the plan never trades one of them away.
    pub(crate) fn set_ranked_prefix(&mut self, len: usize) {
        self.ranked_prefix = len;
    }

    pub(crate) fn is_empty(&self) -> bool {
        self.sections.is_empty()
    }

    /// The last chunks of every source, in candidate order.
    pub(crate) fn tail_chunks(&self) -> &[Chunk] {
        &self.tail
    }

    /// Every eligible chunk the outline was taken over, including notes and
    /// insights. A selection can only be called complete if it sent all of them.
    fn candidates_total(&self) -> usize {
        self.candidates_total
    }

    fn is_tail_chunk(&self, id: &str) -> bool {
        self.tail.iter().any(|chunk| chunk.id == id)
    }

    /// The section a chunk belongs to, or `None` for a chunk that arrived after
    /// the outline was taken (the plan then reports it without a section).
    pub(crate) fn section_of(&self, chunk: &Chunk) -> Option<usize> {
        if evidence::is_note(chunk) || evidence::is_insight(chunk) {
            return self.records.get(&chunk.id).copied();
        }
        let sections = self.by_source.get(&chunk.source_id)?;
        let position = sections.partition_point(|index| self.sections[*index].first_ordinal <= chunk.ordinal);
        sections
            .get(position.checked_sub(1)?)
            .copied()
            .filter(|index| self.sections[*index].last_ordinal >= chunk.ordinal)
    }
}

fn section_kind(chunks: &[Chunk], slice: &[usize]) -> &'static str {
    let first = &chunks[slice[0]];
    if first.page.is_some() && slice.iter().all(|index| chunks[*index].page == first.page) {
        return "page";
    }
    if heading_line(&first.content).is_some() {
        return "heading";
    }
    "document"
}

fn equal_ranges(len: usize) -> Vec<(usize, usize)> {
    let count = (len / SEGMENT_CHUNKS).clamp(2, MAX_SEGMENTS);
    (0..count)
        .map(|position| (position * len / count, (position + 1) * len / count))
        .filter(|(start, end)| start < end)
        .collect()
}

/// Maps eligible evidence onto document structure. Called before ranking, so the
/// outline describes the whole document and not just the ranked part of it.
pub(crate) fn outline(chunks: &[Chunk]) -> Outline {
    let mut result = Outline::default();
    result.candidates_total = chunks.len();
    let mut order: Vec<String> = Vec::new();
    let mut groups: HashMap<String, Vec<usize>> = HashMap::new();
    for (index, chunk) in chunks.iter().enumerate() {
        if evidence::is_note(chunk) || evidence::is_insight(chunk) {
            let position = result.sections.len();
            result.sections.push(Section {
                source_id: chunk.source_id.clone(),
                source_title: chunk.source_title.clone(),
                kind: if evidence::is_insight(chunk) { "insight" } else { "note" },
                page: chunk.page,
                first_ordinal: chunk.ordinal,
                last_ordinal: chunk.ordinal,
                chunks: 1,
                source_chunks: 1,
                tail: false,
            });
            result.records.insert(chunk.id.clone(), position);
            continue;
        }
        if !groups.contains_key(&chunk.source_id) {
            order.push(chunk.source_id.clone());
        }
        groups.entry(chunk.source_id.clone()).or_default().push(index);
    }
    for source_id in order {
        let Some(group) = groups.get(&source_id) else {
            continue;
        };
        let mut starts = vec![0usize];
        for position in 1..group.len() {
            let previous = &chunks[group[position - 1]];
            let chunk = &chunks[group[position]];
            if page_boundary(previous, chunk) || heading_boundary(previous, chunk) {
                starts.push(position);
            }
        }
        // A document with no boundary at all still needs an observable coverage
        // axis, so it is split into positional segments instead.
        let segmented = starts.len() == 1 && group.len() >= SEGMENT_CHUNKS * 2;
        let ranges = if segmented {
            equal_ranges(group.len())
        } else {
            starts
                .iter()
                .enumerate()
                .map(|(position, start)| (*start, starts.get(position + 1).copied().unwrap_or(group.len())))
                .collect::<Vec<_>>()
        };
        let source_chunks = group.len();
        let last_range = ranges.len().saturating_sub(1);
        for (position, (start, end)) in ranges.iter().enumerate() {
            let slice = &group[*start..*end];
            let kind = if segmented { "segment" } else { section_kind(chunks, slice) };
            let first = &chunks[slice[0]];
            let last = &chunks[slice[slice.len() - 1]];
            let index = result.sections.len();
            result.sections.push(Section {
                source_id: source_id.clone(),
                source_title: first.source_title.clone(),
                kind,
                page: first.page.filter(|page| last.page == Some(*page)),
                first_ordinal: first.ordinal,
                last_ordinal: last.ordinal,
                chunks: slice.len(),
                source_chunks,
                tail: position == last_range && source_chunks >= MIN_TAIL_SOURCE_CHUNKS,
            });
            result.by_source.entry(source_id.clone()).or_default().push(index);
            if position == last_range {
                let keep = slice.len().min(MAX_TAIL_CHUNKS);
                result.tail.extend(slice[slice.len() - keep..].iter().map(|index| chunks[*index].clone()));
            }
        }
    }
    result
}

/// Offers the outline's document ends to the planner as extra candidates. This
/// is what makes the last page reachable when ranking never got there.
pub(crate) fn append_coverage_tail(chunks: &mut Vec<Chunk>, outline: &Outline) -> usize {
    let mut added = 0usize;
    for chunk in outline.tail_chunks() {
        if chunks.iter().any(|existing| existing.id == chunk.id) {
            continue;
        }
        chunks.push(chunk.clone());
        added += 1;
    }
    added
}

pub(crate) struct PlanRequest<'a> {
    pub budget: PromptBudget,
    /// The user explicitly asked for full-text context rather than retrieval.
    pub full_text: bool,
    /// Ranked candidates in retrieval mode, every candidate in full-text mode.
    /// A routed plan may hold coverage items after the ranked prefix.
    pub chunks: &'a [Chunk],
    /// Scope-compatible question/answer pairs, oldest first.
    pub history: &'a [(PromptMessage, PromptMessage)],
}

/// One covered section: counts and positions, never document body text.
#[derive(Debug, Clone)]
pub(crate) struct CoverageRow {
    pub source_id: String,
    pub source_title: String,
    pub kind: &'static str,
    pub page: Option<i64>,
    pub first_ordinal: i64,
    pub last_ordinal: i64,
    pub chunks_total: usize,
    pub chunks_selected: usize,
    pub tail: bool,
}

#[derive(Debug, Clone)]
pub(crate) struct Plan {
    pub window: usize,
    pub output_reserve: usize,
    /// Indices into `chunks`, in the order they are sent and therefore in the
    /// order the [n] labels are assigned.
    pub selected: Vec<usize>,
    /// Number of trailing history pairs to include.
    pub included_pairs: usize,
    pub omitted_pairs: usize,
    pub omitted_reason: Option<&'static str>,
    /// Covered sections, in document order, capped for the response.
    pub coverage: Vec<CoverageRow>,
    pub sections_total: usize,
    pub sections_covered: usize,
    pub sections_truncated: bool,
    /// Sections that end a multi-chunk source, and how many of them were sent.
    pub tails_total: usize,
    pub tails_covered: usize,
    /// `complete`, `full_text`, `ranked` or `ranked_with_tail`.
    pub coverage_mode: &'static str,
    /// Items added, or traded for, document-end coverage.
    pub coverage_items: usize,
    pub coverage_swaps: usize,
    /// `(dropped_chunk_id, added_chunk_id)` for every trade coverage made.
    pub coverage_trades: Vec<(String, String)>,
    /// The outbound request as this estimate sees it, in estimate units.
    pub evidence_estimate: usize,
    /// System message, evidence and question prefixes, message framing and the
    /// question itself.
    pub fixed_estimate: usize,
    pub history_estimate: usize,
    pub request_estimate: usize,
}

/// The model window and the bytes reserved before selecting evidence or history.
#[derive(Clone, Copy, Debug)]
pub(crate) struct PromptBudget {
    window: usize,
    output_reserve: usize,
    fixed_estimate: usize,
}

impl PromptBudget {
    /// Use the same rendered strings the model will receive. An oversized fixed
    /// prompt fails before evidence ranking or any outbound request.
    pub(crate) fn precheck(
        window: usize,
        output_reserve: usize,
        system: &str,
        preference: &str,
        question: &str,
    ) -> Result<Self> {
        let input = window.saturating_sub(output_reserve);
        let fixed_without_question = system.len()
            + preference.len()
            + EVIDENCE_PREFIX.len()
            + QUESTION_PREFIX.len()
            // The system and current user message, plus the existing safety margin.
            + MESSAGE_FRAMING * 3;
        let fixed_estimate = fixed_without_question + question.len();
        if fixed_estimate > input {
            return Err(ApiError::validation(format!(
                "问题约 {} 字节，超出当前模型窗口 {} token 的输入预算 {}（按 UTF-8 字节估算，不是精确 token 计数）；请缩短问题、定制角色或回答篇幅，或在模型设置中调大上下文窗口",
                question.len(),
                window,
                input.saturating_sub(fixed_without_question)
            )));
        }
        Ok(Self {
            window,
            output_reserve,
            fixed_estimate,
        })
    }

    fn evidence_capacity(self) -> usize {
        self.window - self.output_reserve - self.fixed_estimate
    }
}

/// What document-end coverage cost this turn.
#[derive(Debug, Clone, Default)]
struct Routing {
    items: usize,
    swaps: usize,
    /// One row per trade: the chunk that made room, and the document end that
    /// took its place. IDs only, so a caller can audit the trade without text.
    trades: Vec<(String, String)>,
}

pub(crate) fn plan(request: &PlanRequest<'_>) -> Result<Plan> {
    plan_with_outline(request, &Outline::default())
}

/// The planner, with document structure available. Without an outline it sends
/// whole ranked chunks in order, skipping chunks that exceed the remaining budget.
pub(crate) fn plan_with_outline(request: &PlanRequest<'_>, outline: &Outline) -> Result<Plan> {
    let PromptBudget {
        window,
        output_reserve,
        fixed_estimate,
    } = request.budget;
    let evidence_budget = request.budget.evidence_capacity();

    if request.chunks.is_empty() {
        // Selecting nothing is not a budget problem, and saying so would send the
        // user to the wrong setting.
        return Err(ApiError::validation(
            "没有可用证据。请勾选资料或笔记，或改用「全文上下文」模式提问",
        ));
    }
    // The per-turn citation ceiling is a resource cap, independent of the window.
    let item_cap = retrieval::MAX_CITATIONS_PER_TURN;
    let mut routing = Routing::default();
    let mut selected = Vec::new();
    if request.full_text {
        let total: usize = request
            .chunks
            .iter()
            .take(item_cap)
            .enumerate()
            .map(|(index, chunk)| retrieval::render_item(index, chunk).len())
            .sum();
        if request.chunks.len() > item_cap || total > evidence_budget {
            // Never silently send a prefix and still call it full text.
            return Err(ApiError::validation(format!(
                "全文上下文约 {total} 字节，超出当前模型窗口 {window} token 的输入预算（按 UTF-8 字节估算，不是精确 token 计数）。请改用检索模式、缩小所选资料，或在模型设置中调大上下文窗口"
            )));
        }
        selected = (0..request.chunks.len()).collect();
    } else {
        // Evidence is chosen before history. A long question must never push out the
        // evidence the answer has to cite.
        // Only the coverage pass selects appended tails when ranking found a match.
        let ranked_count = match outline.ranked_prefix {
            0 => request.chunks.len(),
            count => count,
        };
        // If ranking found nothing, preserve the existing context fallback.
        let context_fallback = outline.ranked_prefix == 0 && !outline.is_empty();
        let mut used = 0usize;
        for (index, chunk) in request.chunks.iter().take(ranked_count).enumerate() {
            if selected.len() >= item_cap {
                break;
            }
            let cost = retrieval::render_item(selected.len(), chunk).len();
            if used + cost > evidence_budget {
                if context_fallback {
                    break;
                }
                continue;
            }
            used += cost;
            selected.push(index);
        }
        if selected.is_empty() {
            return Err(ApiError::validation(format!(
                "没有证据能装进当前模型窗口 {window} token 的输入预算。请缩小提问范围、减少所选资料，或在模型设置中调大上下文窗口"
            )));
        }
        routing = cover_document_ends(
            outline,
            request.chunks,
            &mut selected,
            evidence_budget,
            item_cap,
        );
    }
    let evidence_estimate = rendered_cost(&selected, request.chunks);
    // The evidence that was chosen is charged against the same input budget the
    // history then has to share, in the exact text that will be sent.
    let mut remaining = evidence_budget.saturating_sub(evidence_estimate);

    // History pairs are atomic and newest-first, so an old pair is dropped
    // rather than cut in half.
    let mut included_pairs = 0usize;
    let mut history_used = 0usize;
    for (user, assistant) in request.history.iter().rev() {
        let cost = pair_cost(user, assistant);
        if cost > remaining {
            break;
        }
        remaining -= cost;
        history_used += cost;
        included_pairs += 1;
    }
    let omitted_pairs = request.history.len() - included_pairs;
    let omitted_reason = (omitted_pairs > 0).then_some("history_exceeds_window");

    let (coverage, sections_total, sections_covered, sections_truncated, tails_total, tails_covered) =
        measure_coverage(outline, request.chunks, &selected);
    // "complete" means the whole eligible document was sent, not merely that
    // every section has a representative or that every chunk this plan was
    // offered was taken: a ranked candidate list is only part of the document.
    let coverage_mode = if request.full_text {
        "full_text"
    } else if outline.is_empty() {
        // Without document structure the plan cannot claim any coverage.
        "unmapped"
    } else if selected.len() == outline.candidates_total()
        && sections_covered == sections_total
        && tails_covered == tails_total
    {
        "complete"
    } else if routing.items > 0 {
        "ranked_with_tail"
    } else {
        "ranked"
    };
    Ok(Plan {
        window,
        output_reserve,
        selected,
        included_pairs,
        omitted_pairs,
        omitted_reason,
        coverage,
        sections_total,
        sections_covered,
        sections_truncated,
        tails_total,
        tails_covered,
        coverage_mode,
        coverage_items: routing.items,
        coverage_swaps: routing.swaps,
        coverage_trades: routing.trades,
        evidence_estimate,
        fixed_estimate,
        history_estimate: history_used,
        request_estimate: fixed_estimate + evidence_estimate + history_used,
    })
}

/// Adds document ends by spending the remaining budget or trading the
/// lowest-ranked selected chunk. It adds at most `MAX_COVERAGE_ITEMS` items
/// and only trades when another chunk remains.
fn cover_document_ends(
    outline: &Outline,
    chunks: &[Chunk],
    selected: &mut Vec<usize>,
    budget: usize,
    item_cap: usize,
) -> Routing {
    let mut routing = Routing::default();
    if outline.is_empty() || outline.tail_chunks().is_empty() || outline.ranked_prefix == 0 {
        return routing;
    }
    // Only the end of a source the ranking already reached is worth reserving: a
    // source with no relevant chunk stays out of the turn entirely. The target is
    // the last chunk of that source, because that is the one a head-first prefix
    // can never carry.
    let mut targets: Vec<(usize, Vec<usize>)> = Vec::new();
    for (section_index, section) in outline.sections.iter().enumerate() {
        if !section.tail || section.source_chunks < MIN_TAIL_SOURCE_CHUNKS {
            continue;
        }
        let mut candidates = chunks
            .iter()
            .enumerate()
            .filter(|(_, chunk)| {
                outline.is_tail_chunk(&chunk.id) && outline.section_of(chunk) == Some(section_index)
            })
            .map(|(index, _)| index)
            .collect::<Vec<_>>();
        candidates.sort_unstable();
        if candidates
            .last()
            .is_some_and(|index| selected.contains(index))
        {
            // The end of this document is already in the turn.
            continue;
        }
        // Try the true end first, then the chunk before it.
        candidates.reverse();
        let rank = candidates
            .iter()
            .copied()
            .filter(|index| *index < outline.ranked_prefix)
            .min()
            .unwrap_or(usize::MAX);
        if !candidates.is_empty() {
            targets.push((rank, candidates));
        }
    }
    targets.sort_unstable_by_key(|(rank, _)| *rank);
    'source: for (_, candidates) in targets {
        if routing.items >= MAX_COVERAGE_ITEMS || selected.len() >= item_cap {
            break;
        }
        for candidate in candidates {
            if selected.contains(&candidate) {
                continue;
            }
            let mut next = selected.clone();
            next.push(candidate);
            if rendered_cost(&next, chunks) <= budget {
                // Room the ranked fill left behind: no evidence is lost.
                *selected = next;
                routing.items += 1;
                continue 'source;
            }
            // The budget is full: trade the lowest-ranked selected chunk, and only
            // when other evidence would survive the trade.
            if selected.len() < 2 {
                continue;
            }
            let Some(position) = selected
                .iter()
                .rposition(|index| *index < outline.ranked_prefix)
            else {
                continue;
            };
            let mut next = selected.clone();
            let dropped = next.remove(position);
            next.push(candidate);
            if rendered_cost(&next, chunks) > budget {
                continue;
            }
            routing.trades
                .push((chunks[dropped].id.clone(), chunks[candidate].id.clone()));
            *selected = next;
            routing.items += 1;
            routing.swaps += 1;
            continue 'source;
        }
    }
    // Label order: the ranked evidence first, then what coverage added. The final
    // order decides the label widths, so the budget is checked once more.
    selected.sort_by_key(|index| (*index >= outline.ranked_prefix, *index));
    while selected.len() > 1 && rendered_cost(selected, chunks) > budget {
        selected.pop();
    }
    routing
}

/// Which sections the sent evidence actually covers. Counts and positions only:
/// no chunk or note body text reaches the response.
fn measure_coverage(
    outline: &Outline,
    chunks: &[Chunk],
    selected: &[usize],
) -> (Vec<CoverageRow>, usize, usize, bool, usize, usize) {
    let mut per_section: HashMap<usize, usize> = HashMap::new();
    for index in selected {
        if let Some(section) = outline.section_of(&chunks[*index]) {
            *per_section.entry(section).or_default() += 1;
        }
    }
    let mut rows = Vec::new();
    let mut covered = 0usize;
    let mut truncated = false;
    for (index, section) in outline.sections.iter().enumerate() {
        let Some(count) = per_section.get(&index) else {
            continue;
        };
        covered += 1;
        if rows.len() >= MAX_COVERAGE_ROWS {
            truncated = true;
            continue;
        }
        rows.push(CoverageRow {
            source_id: section.source_id.clone(),
            source_title: section.source_title.clone(),
            kind: section.kind,
            page: section.page,
            first_ordinal: section.first_ordinal,
            last_ordinal: section.last_ordinal,
            chunks_total: section.chunks,
            chunks_selected: *count,
            tail: section.tail,
        });
    }
    let tails_total = outline.sections.iter().filter(|section| section.tail).count();
    let tails_covered = outline
        .sections
        .iter()
        .enumerate()
        .filter(|(index, section)| section.tail && per_section.contains_key(index))
        .count();
    (rows, outline.sections.len(), covered, truncated, tails_total, tails_covered)
}

/// A counts-only summary for the response and the stream terminal state. It
/// carries evidence IDs, source titles and section positions — metadata used to
/// check what was sent — and never document body text, so it is safe to log.
pub(crate) fn summary(plan: &Plan, chunks: &[Chunk]) -> Value {
    let input_budget = plan.window.saturating_sub(plan.output_reserve);
    json!({
        "encoding": ENCODING,
        "estimated": true,
        "window_tokens": plan.window,
        "output_reserve_tokens": plan.output_reserve,
        "evidence_count": plan.selected.len(),
        "evidence_chunk_ids": plan.selected.iter().filter_map(|i| chunks.get(*i).map(|c| c.id.clone())).collect::<Vec<_>>(),
        "history_pairs_included": plan.included_pairs,
        "history_pairs_omitted": plan.omitted_pairs,
        "omitted_reason": plan.omitted_reason,
        "estimate": {
            "unit": ESTIMATE_UNIT,
            "tokens_assumed_per_byte": TOKENS_ASSUMED_PER_BYTE,
            "exact": false,
            "input_budget_tokens": input_budget,
            "request_estimate_tokens": plan.request_estimate,
            "evidence_estimate_tokens": plan.evidence_estimate,
            "history_estimate_tokens": plan.history_estimate,
            "fixed_estimate_tokens": plan.fixed_estimate,
            "margin_estimate_tokens": input_budget.saturating_sub(plan.request_estimate),
            "note": ESTIMATE_NOTE,
        },
        "coverage": {
            "mode": plan.coverage_mode,
            "sections_total": plan.sections_total,
            "sections_covered": plan.sections_covered,
            "sections_truncated": plan.sections_truncated,
            "tails_total": plan.tails_total,
            "tails_covered": plan.tails_covered,
            "tail_covered": plan.tails_total == 0 || plan.tails_covered == plan.tails_total,
            "coverage_items": plan.coverage_items,
            "coverage_swaps": plan.coverage_swaps,
            "trades": plan.coverage_trades.iter().map(|(dropped, added)| json!({
                "dropped_chunk_id": dropped,
                "added_chunk_id": added,
            })).collect::<Vec<_>>(),
            "value": "sections 仅列出被送出的节：页码/序号范围与条目数，不含正文",
            "sections": plan.coverage.iter().map(|section| json!({
                "source_id": section.source_id,
                "source_title": section.source_title,
                "kind": section.kind,
                "page": section.page,
                "first_ordinal": section.first_ordinal,
                "last_ordinal": section.last_ordinal,
                "chunks_total": section.chunks_total,
                "chunks_selected": section.chunks_selected,
                "tail": section.tail,
            })).collect::<Vec<_>>(),
        },
    })
}

/// One reading item (an explanation block or a component) is estimated like a
/// message part: its UTF-8 byte length plus the framing allowance. The reader
/// depth preview reports its deltas in this same unit, so the number a reader
/// sees is comparable with the outbound request budget instead of a second
/// invented scale.
pub(crate) fn estimate_block(text: &str) -> usize {
    text.len() + MESSAGE_FRAMING
}

/// The before/after reading cost of one depth choice, in `ESTIMATE_UNIT`.
pub(crate) struct DepthEstimate {
    pub unit: &'static str,
    pub current: usize,
    pub proposed: usize,
    pub delta: i64,
}

/// The exact estimate for the two item sets. Nothing here invents a scale: the
/// caller passes the rendered text of the items that are visible before and
/// after the depth change.
pub(crate) fn depth_estimate(current: &[&str], proposed: &[&str]) -> DepthEstimate {
    let sum = |items: &[&str]| items.iter().map(|text| estimate_block(text)).sum::<usize>();
    let current_bytes = sum(current);
    let proposed_bytes = sum(proposed);
    DepthEstimate {
        unit: ESTIMATE_UNIT,
        current: current_bytes,
        proposed: proposed_bytes,
        delta: proposed_bytes as i64 - current_bytes as i64,
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::notebook_chat::settings::ChatSettings;

    const QUESTION: &str = "最后一页给出的校验值是多少？";

    fn chunk(source: &str, page: Option<i64>, ordinal: i64, text: &str) -> Chunk {
        Chunk {
            id: format!("{source}-{ordinal:03}"),
            source_id: source.to_owned(),
            source_title: "Report".to_owned(),
            content: text.to_owned(),
            page,
            ordinal,
            start_char: ordinal * 400,
            end_char: ordinal * 400 + text.chars().count() as i64,
            content_hash: format!("hash-{ordinal}"),
            score: None,
        }
    }

    /// A document long enough that a ranked prefix cannot carry all of it. The
    /// optional short final section is the realistic short appendix.
    fn document(chunks: usize, last_chars: usize) -> Vec<Chunk> {
        (0..chunks)
            .map(|ordinal| {
                let ordinal = ordinal as i64;
                let chars = if ordinal as usize + 1 == chunks { last_chars } else { 400 };
                chunk("source-1", Some(ordinal + 1), ordinal, &"x".repeat(chars))
            })
            .collect()
    }

    fn request<'a>(question: &'a str, chunks: &'a [Chunk]) -> PlanRequest<'a> {
        let prompt = ChatSettings::default()
            .prompt(8192, question)
            .expect("the test question fits");
        PlanRequest {
            budget: prompt.budget,
            full_text: false,
            chunks,
            history: &[],
        }
    }

    /// The evidence budget exactly as the planner computes it.
    fn evidence_budget(configured: u64, question: &str) -> usize {
        let window = window(Some(configured), "openai");
        let prompt = ChatSettings::default()
            .prompt(window, question)
            .expect("the test question fits");
        prompt.budget.evidence_capacity()
    }

    /// What the ranking returns for a head-first document: the first `kept`
    /// chunks, in document order, plus the coverage items the chat layer offers.
    fn ranked_head_first(candidates: &[Chunk], kept: usize) -> (Vec<Chunk>, Outline) {
        let mut outline = outline(candidates);
        let mut ranked = candidates.iter().take(kept).cloned().collect::<Vec<_>>();
        outline.set_ranked_prefix(ranked.len());
        append_coverage_tail(&mut ranked, &outline);
        (ranked, outline)
    }

    /// Sizes the fixture from the real budget, so the head-first fill consumes
    /// every item the budget allows and the answer stays on the last page.
    fn head_first_fixture(last_chars: usize) -> (Vec<Chunk>, Vec<Chunk>, Outline, usize) {
        let candidates = document(14, last_chars);
        let per_item = retrieval::render_item(0, &candidates[0]).len();
        let kept = evidence_budget(8192, QUESTION) / per_item;
        assert!(
            (2..candidates.len()).contains(&kept),
            "the fixture needs a budget that holds at least two items but not the document, held {kept}"
        );
        let (ranked, outline) = ranked_head_first(&candidates, kept);
        (candidates, ranked, outline, kept)
    }

    /// The control for the routing work: the same ranked list, planned without an
    /// outline, is a head-first prefix and never reaches the last page.
    #[test]
    fn without_an_outline_the_plan_is_a_head_first_prefix() {
        let (candidates, ranked, _outline, kept) = head_first_fixture(400);
        let plan = plan(&request(QUESTION, &ranked)).expect("a ranked prefix fits");
        assert_eq!(plan.selected.len(), kept);
        assert_eq!(plan.coverage_mode, "unmapped");
        assert_eq!(plan.coverage_items, 0);
        assert_eq!(plan.tails_covered, 0);
        assert!(!plan.selected.iter().any(|index| ranked[*index].id == candidates[13].id));
    }

    /// The same input with the document outline reaches the last page.
    #[test]
    fn the_outline_carries_the_last_page_of_a_long_document() {
        let (candidates, ranked, outline, kept) = head_first_fixture(400);
        let plan = plan_with_outline(&request(QUESTION, &ranked), &outline).expect("a routed plan fits");
        let last = candidates[13].id.clone();
        assert!(plan.selected.iter().any(|index| ranked[*index].id == last), "{:?}", plan.selected);
        assert_eq!(plan.coverage_mode, "ranked_with_tail");
        assert_eq!(plan.coverage_items, 1);
        // The trade is one item, and it is observable.
        assert_eq!(plan.coverage_swaps, 1);
        assert_eq!(plan.selected.len(), kept);
        assert_eq!(plan.tails_total, 1);
        assert_eq!(plan.tails_covered, 1);
        // The trade names the chunk that made room and the document end that took
        // its place, so a caller can audit it without seeing any text.
        assert_eq!(plan.coverage_trades.len(), 1);
        let (dropped, added) = &plan.coverage_trades[0];
        assert_eq!(*added, last);
        assert!(!plan.selected.iter().any(|index| &ranked[*index].id == dropped));
        // The coverage list names the page that was sent, not only the head.
        let pages = plan.coverage.iter().filter_map(|row| row.page).collect::<Vec<_>>();
        assert!(pages.contains(&14), "{pages:?}");
        assert_eq!(plan.coverage.iter().filter(|row| row.tail).count(), 1);
        assert!(plan.request_estimate <= plan.window - plan.output_reserve);
    }

    /// Coverage is spent from what is left over before anything is traded. The
    /// fifth ranked item is too large to fit, so the fill leaves room,
    /// which the short last page then uses.
    #[test]
    fn spare_budget_covers_the_last_page_without_dropping_ranked_evidence() {
        let mut candidates = (0..4)
            .map(|ordinal| chunk("source-1", Some(ordinal + 1), ordinal, &"x".repeat(400)))
            .collect::<Vec<_>>();
        candidates.push(chunk("source-1", Some(5), 4, &"x".repeat(4000)));
        candidates.push(chunk("source-1", Some(6), 5, &"x".repeat(40)));
        let mut outline = outline(&candidates);
        let mut ranked = candidates.clone();
        // Ranking never reached the last page; the chat layer offers it instead.
        ranked.pop();
        outline.set_ranked_prefix(ranked.len());
        append_coverage_tail(&mut ranked, &outline);
        let plan = plan_with_outline(&request(QUESTION, &ranked), &outline).expect("a routed plan fits");
        assert_eq!(plan.coverage_items, 1);
        assert_eq!(plan.coverage_swaps, 0);
        assert_eq!(plan.coverage_mode, "ranked_with_tail");
        // Four ranked items plus the coverage item, and the coverage item is last.
        assert_eq!(plan.selected.len(), 5);
        assert_eq!(ranked[plan.selected[4]].id, candidates[5].id);
    }

    #[test]
    fn a_document_that_fits_is_complete_and_carries_no_coverage_items() {
        let candidates = document(2, 400);
        let (ranked, outline) = ranked_head_first(&candidates, 2);
        let plan = plan_with_outline(&request(QUESTION, &ranked), &outline).expect("a routed plan fits");
        assert_eq!(plan.coverage_mode, "complete");
        assert_eq!(plan.coverage_items, 0);
        assert_eq!(plan.coverage_swaps, 0);
        assert_eq!(plan.sections_covered, plan.sections_total);
        assert_eq!(plan.tails_covered, plan.tails_total);
    }

    #[test]
    fn the_outline_reports_pages_covered_and_leaves_the_rest_out() {
        let (candidates, ranked, outline, _kept) = head_first_fixture(400);
        let plan = plan_with_outline(&request(QUESTION, &ranked), &outline).expect("a routed plan fits");
        assert_eq!(plan.sections_total, candidates.len());
        assert!(plan.sections_covered >= 2);
        assert!(plan.sections_covered < plan.sections_total);
    }

    #[test]
    fn an_unstructured_document_is_split_into_positional_segments() {
        let candidates = (0..9)
            .map(|ordinal| chunk("source-1", None, ordinal, &"x".repeat(400)))
            .collect::<Vec<_>>();
        let outline = outline(&candidates);
        assert_eq!(outline.sections.len(), 3);
        assert!(outline.sections.iter().all(|section| section.kind == "segment"));
        assert!(outline.sections.iter().all(|section| section.chunks == 3));
        assert_eq!(outline.sections.iter().filter(|section| section.tail).count(), 1);
        assert!(outline.sections[2].tail);
    }

    #[test]
    fn a_heading_starts_a_section_and_the_overlap_copy_does_not() {
        let head = "## 第一章 概述\n正文内容。";
        let candidates = vec![
            chunk("source-1", None, 0, head),
            chunk("source-1", None, 1, &format!("{head}续写的正文内容。")),
            chunk("source-1", None, 2, "## 第二章 方法\n方法正文内容。"),
        ];
        let outline = outline(&candidates);
        assert_eq!(outline.sections.len(), 2, "{:?}", outline.sections);
        assert!(outline.sections.iter().all(|section| section.kind == "heading"));
        assert!(outline.sections[1].tail);
    }

    #[test]
    fn full_text_that_cannot_fit_is_refused_and_says_it_estimated() {
        let candidates = document(40, 400);
        let mut full = request(QUESTION, &candidates);
        full.full_text = true;
        let error = plan(&full).expect_err("an oversized full-text selection is refused");
        assert!(error.message.contains("全文上下文约"), "{}", error.message);
        assert!(error.message.contains("按 UTF-8 字节估算"), "{}", error.message);
    }

    #[test]
    fn the_summary_says_the_margin_is_an_estimate() {
        let (candidates, ranked, outline, _kept) = head_first_fixture(400);
        let plan = plan_with_outline(&request(QUESTION, &ranked), &outline).expect("a routed plan fits");
        let summary = summary(&plan, &ranked);
        let estimate = &summary["estimate"];
        assert_eq!(estimate["exact"], json!(false));
        assert_eq!(estimate["unit"], json!(ESTIMATE_UNIT));
        assert_eq!(estimate["tokens_assumed_per_byte"], json!(TOKENS_ASSUMED_PER_BYTE));
        assert_eq!(summary["encoding"], json!(ENCODING));
        assert_eq!(summary["estimated"], json!(true));
        assert_eq!(
            estimate["input_budget_tokens"].as_u64().expect("budget"),
            (plan.window - plan.output_reserve) as u64
        );
        let margin = estimate["margin_estimate_tokens"].as_u64().expect("margin");
        let request_estimate = estimate["request_estimate_tokens"].as_u64().expect("request");
        assert_eq!(margin + request_estimate, estimate["input_budget_tokens"].as_u64().unwrap());
        // Every part of the request is accounted for in the same unit.
        let parts = ["evidence_estimate_tokens", "history_estimate_tokens", "fixed_estimate_tokens"]
            .iter()
            .map(|key| estimate[*key].as_u64().expect(key))
            .sum::<u64>();
        assert_eq!(parts, request_estimate);
        assert!(estimate["note"].as_str().expect("note").contains("估算"));
        // The coverage summary names the sections that were sent, without body text.
        assert_eq!(summary["coverage"]["mode"], json!("ranked_with_tail"));
        assert_eq!(summary["coverage"]["tail_covered"], json!(true));
        let sections = summary["coverage"]["sections"].as_array().expect("sections");
        assert!(sections.iter().any(|row| row["page"] == json!(14)));
        assert!(sections.iter().all(|row| row.get("content").is_none()));
        assert!(candidates.len() > sections.len());
    }

    #[test]
    fn an_empty_selection_is_still_refused_before_any_budget_math() {
        let error = plan(&request(QUESTION, &[])).expect_err("no evidence is an error");
        assert!(error.message.contains("没有可用证据"), "{}", error.message);
    }

    #[test]
    fn an_over_long_question_is_refused_and_says_it_estimated() {
        let question = "很长的问题".repeat(400);
        let Err(error) = ChatSettings::default().prompt(2048, &question) else {
            panic!("an over-long question must be refused");
        };
        assert!(error.message.contains("超出当前模型窗口 2048 token"), "{}", error.message);
        assert!(error.message.contains("按 UTF-8 字节估算"), "{}", error.message);
    }
}
