//! Pure planning for one notebook chat turn: which evidence and how much
//! history actually fit the configured model window.
//!
//! This is deliberately a pure function of its inputs so both the buffered and
//! the streaming entry points send exactly the same evidence and the same
//! output allowance, and so the tests can assert the real outbound request.
use crate::{ApiError, Result, retrieval, retrieval::Chunk, store::PromptMessage};
use serde_json::{Value, json};

/// No tokenizer is available for every supported provider, so the plan uses the
/// conservative one-token-per-UTF-8-byte estimate the single-source chat already
/// uses, plus a separate per-message framing allowance. It is reported as an
/// estimate rather than a token count.
pub(crate) const ENCODING: &str = "utf8-bytes-estimate";
/// Role and message framing overhead, in the same unit.
const MESSAGE_FRAMING: usize = 8;
const MIN_WINDOW: u64 = 2048;
const MAX_WINDOW: u64 = 1_048_576;
const MAX_OUTPUT_RESERVE: usize = 8192;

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

pub(crate) struct PlanRequest<'a> {
    pub configured_window: Option<u64>,
    pub provider_kind: &'a str,
    /// The user explicitly asked for full-text context rather than retrieval.
    pub full_text: bool,
    pub question: &'a str,
    /// Ranked candidates in retrieval mode, every candidate in full-text mode.
    pub chunks: &'a [Chunk],
    /// Scope-compatible question/answer pairs, oldest first.
    pub history: &'a [(PromptMessage, PromptMessage)],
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
}

/// Fails before any ranking or outbound call when the question alone cannot fit
/// the window. Truncating the user's question and answering anyway is never
/// acceptable, so this is an error rather than a silent trim.
pub(crate) fn precheck(
    configured_window: Option<u64>,
    provider_kind: &str,
    question: &str,
) -> Result<(usize, usize)> {
    let window = window(configured_window, provider_kind);
    let output = output_reserve(window);
    let input = window.saturating_sub(output);
    let fixed = crate::notebook_chat::SYSTEM.len()
        + EVIDENCE_PREFIX.len()
        + QUESTION_PREFIX.len()
        + MESSAGE_FRAMING * 2;
    let question_cost = question.len() + MESSAGE_FRAMING;
    if fixed + question_cost > input {
        return Err(ApiError::validation(format!(
            "问题约 {} 字节，超出当前模型窗口 {} token 的输入预算 {}；请缩短问题，或在模型设置中调大上下文窗口",
            question.len(),
            window,
            input.saturating_sub(fixed)
        )));
    }
    Ok((window, output))
}

pub(crate) fn plan(request: &PlanRequest<'_>) -> Result<Plan> {
    let (window, output) = precheck(
        request.configured_window,
        request.provider_kind,
        request.question,
    )?;
    let input = window.saturating_sub(output);
    let fixed = crate::notebook_chat::SYSTEM.len()
        + EVIDENCE_PREFIX.len()
        + QUESTION_PREFIX.len()
        + MESSAGE_FRAMING * 2;
    let mut remaining = input - fixed - (request.question.len() + MESSAGE_FRAMING);

    // Evidence is chosen before history. A long question must never push out the
    // evidence the answer has to cite.
    let mut selected = Vec::new();
    let mut used = 0usize;
    if request.chunks.is_empty() {
        // Selecting nothing is not a budget problem, and saying so would send the
        // user to the wrong setting.
        return Err(ApiError::validation(
            "没有可用证据。请勾选资料或笔记，或改用「全文上下文」模式提问",
        ));
    }
    // The per-turn citation ceiling is a resource cap, independent of the window.
    let item_cap = retrieval::MAX_CITATIONS_PER_TURN;
    if request.full_text {
        let total: usize = request
            .chunks
            .iter()
            .take(item_cap)
            .enumerate()
            .map(|(index, chunk)| retrieval::render_item(index, chunk).len())
            .sum();
        if request.chunks.len() > item_cap || total > remaining {
            // Never silently send a prefix and still call it full text.
            return Err(ApiError::validation(format!(
                "全文上下文约 {total} 字节，超出当前模型窗口 {window} token 的输入预算。请改用检索模式、缩小所选资料，或在模型设置中调大上下文窗口"
            )));
        }
        selected = (0..request.chunks.len()).collect();
        used = total;
    } else {
        for (index, chunk) in request.chunks.iter().enumerate() {
            if selected.len() >= item_cap {
                break;
            }
            let cost = retrieval::render_item(selected.len(), chunk).len();
            if used + cost > remaining {
                break;
            }
            used += cost;
            selected.push(index);
        }
        if selected.is_empty() {
            return Err(ApiError::validation(format!(
                "没有证据能装进当前模型窗口 {window} token 的输入预算。请缩小提问范围、减少所选资料，或在模型设置中调大上下文窗口"
            )));
        }
    }
    remaining -= used;

    // History pairs are atomic and newest-first, so an old pair is dropped
    // rather than cut in half.
    let mut included_pairs = 0usize;
    for (user, assistant) in request.history.iter().rev() {
        let cost = pair_cost(user, assistant);
        if cost > remaining {
            break;
        }
        remaining -= cost;
        included_pairs += 1;
    }
    let omitted_pairs = request.history.len() - included_pairs;
    let omitted_reason = (omitted_pairs > 0).then_some("history_exceeds_window");
    Ok(Plan {
        window,
        output_reserve: output,
        selected,
        included_pairs,
        omitted_pairs,
        omitted_reason,
    })
}

/// A counts-only summary for the response and the stream terminal state. It
/// never carries document text, so it is safe to log.
pub(crate) fn summary(plan: &Plan, chunks: &[Chunk]) -> Value {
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
    })
}
