//! Fit prompt evidence within the configured model window, then validate
//! every returned block against the entries actually sent in this round.
use super::{MAX_BLOCK_CHARS, MAX_BLOCKS, MAX_GAP_CHARS, MAX_GAPS, SYSTEM};
use crate::{ApiError, AppState, Result, context_plan, providers};
use serde_json::{Value, json};
use std::collections::HashSet;

fn unfence(raw: &str) -> &str {
    let trimmed = raw.trim();
    if let Some(rest) = trimmed
        .strip_prefix("```json")
        .or_else(|| trimmed.strip_prefix("```"))
    {
        return rest.trim().strip_suffix("```").unwrap_or(rest).trim();
    }
    trimmed
}

/// The model's answer, checked rather than trusted: every citation must name a
/// piece of evidence that was actually sent, and a report with neither a
/// grounded point nor a named gap is refused whole.
pub(super) fn parse_answer(raw: &str, refs: &HashSet<usize>) -> Result<(Vec<Value>, Vec<Value>)> {
    let parsed: Value = serde_json::from_str(unfence(raw))
        .map_err(|_| ApiError::provider("模型返回的研究报告不是约定的 JSON，已拒绝保存"))?;
    let blocks = parsed
        .get("blocks")
        .and_then(Value::as_array)
        .cloned()
        .unwrap_or_default();
    let gaps = parsed
        .get("gaps")
        .and_then(Value::as_array)
        .cloned()
        .unwrap_or_default();
    if blocks.len() > MAX_BLOCKS {
        return Err(ApiError::provider("模型返回的研究报告要点过多，已拒绝保存"));
    }
    if gaps.len() > MAX_GAPS {
        return Err(ApiError::provider(
            "模型返回的研究报告未解问题过多，已拒绝保存",
        ));
    }
    let mut checked_blocks = Vec::new();
    for block in &blocks {
        let text = block
            .get("text")
            .and_then(Value::as_str)
            .unwrap_or_default()
            .trim();
        if text.is_empty() || text.chars().count() > MAX_BLOCK_CHARS {
            return Err(ApiError::provider(
                "模型返回的研究报告要点为空或过长，已拒绝保存",
            ));
        }
        let citations = block
            .get("citations")
            .and_then(Value::as_array)
            .cloned()
            .unwrap_or_default();
        if citations.is_empty() {
            return Err(ApiError::provider(
                "模型返回的研究报告要点没有引用材料，已拒绝保存",
            ));
        }
        let mut numbers = Vec::new();
        for citation in &citations {
            let number = citation
                .as_u64()
                .and_then(|value| usize::try_from(value).ok());
            match number {
                Some(number) if refs.contains(&number) => numbers.push(number),
                Some(number) => {
                    return Err(ApiError::provider(format!(
                        "模型引用了材料以外的编号 {number}，已拒绝保存"
                    )));
                }
                None => {
                    return Err(ApiError::provider(
                        "模型返回的研究报告引用格式无效，已拒绝保存",
                    ));
                }
            }
        }
        checked_blocks.push(json!({ "text": text, "citations": numbers }));
    }
    let mut checked_gaps = Vec::new();
    for gap in &gaps {
        let kind = gap.get("kind").and_then(Value::as_str).unwrap_or_default();
        if !matches!(kind, "excluded" | "unsupported") {
            return Err(ApiError::provider(
                "模型返回的研究报告缺口类型无效，已拒绝保存",
            ));
        }
        let text = gap
            .get("text")
            .and_then(Value::as_str)
            .unwrap_or_default()
            .trim();
        if text.is_empty() || text.chars().count() > MAX_GAP_CHARS {
            return Err(ApiError::provider(
                "模型返回的研究报告缺口为空或过长，已拒绝保存",
            ));
        }
        checked_gaps.push(json!({ "kind": kind, "text": text }));
    }
    if checked_blocks.is_empty() && checked_gaps.is_empty() {
        return Err(ApiError::provider(
            "模型返回的研究报告既没有要点也没有未解问题，已拒绝保存",
        ));
    }
    Ok((checked_blocks, checked_gaps))
}

/// The synthesis stage's budget, planned the same way the Ask stages plan
/// theirs: the configured window decides the output reserve, and everything that
/// is sent must fit in what is left. A fixed output request is what let a 4K
/// window receive 4096 output tokens plus input.
pub(super) struct SynthesisStage {
    window: usize,
    output: usize,
    /// The system prompt, the question and the message framing.
    fixed: usize,
}

impl SynthesisStage {
    pub(super) fn new(provider: &providers::ProviderSnapshot, question: &str) -> Self {
        let kind = provider["kind"].as_str().unwrap_or_default();
        let window = context_plan::window(provider["source_chat_context_tokens"].as_u64(), kind);
        let output = context_plan::output_reserve(window);
        let fixed = SYSTEM.len()
            + answer_prompt(question, &[], &[]).to_string().len()
            + 2 * context_plan::MESSAGE_FRAMING;
        Self {
            window,
            output,
            fixed,
        }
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

    pub(super) fn budget(&self) -> Value {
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
fn fit_evidence(
    stage: &SynthesisStage,
    question: &str,
    evidence: &[Value],
) -> Result<(Vec<Value>, usize)> {
    let mut remaining = stage
        .input_limit()
        .checked_sub(stage.fixed)
        .ok_or_else(|| stage.over_budget("问题与系统提示"))?;
    let mut sent = Vec::new();
    for item in evidence {
        let entry = answer_prompt(question, std::slice::from_ref(item), &[])["evidence"][0].clone();
        let cost = entry.to_string().len() + usize::from(!sent.is_empty());
        if cost <= remaining {
            remaining -= cost;
            sent.push(item.clone());
        }
    }
    if sent.is_empty() && !evidence.is_empty() {
        return Err(stage.over_budget("证据条目均无法容纳在剩余输入预算内"));
    }
    Ok((sent, remaining))
}

/// What the model is given: the question and every piece of evidence with the
/// number its citations must use. `unread` names material that exists but did
/// not fit this round's budget, so the model can never treat it as read.
fn answer_prompt(question: &str, evidence: &[Value], unread: &[Value]) -> Value {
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
    let mut prompt = json!({ "question": question, "evidence": items });
    if !unread.is_empty() {
        prompt["unread"] = json!(unread);
        prompt["note"] = json!("unread 列出的记录没有送达；它们不能被当作已读或全文结论。");
    }
    prompt
}

pub(super) async fn synthesize(
    state: &AppState,
    report_id: &str,
    round: usize,
    provider: &providers::ProviderSnapshot,
    stage: &SynthesisStage,
    question: &str,
    evidence: &[Value],
) -> Result<(Vec<Value>, Vec<Value>, Vec<usize>)> {
    let (sent, mut remaining) = fit_evidence(stage, question, evidence)?;
    let sent_refs: Vec<usize> = sent
        .iter()
        .filter_map(|item| item["ref"].as_u64().map(|n| n as usize))
        .collect();
    let refs: HashSet<usize> = sent_refs.iter().copied().collect();
    // Name the material that exists but was not sent, while the remaining
    // bytes allow it. The list is a prompt-side honest downgrade; the stored
    // report still reports `excluded_refs` from the real set.
    let mut unread = Vec::new();
    for item in evidence
        .iter()
        .filter(|item| {
            item["ref"]
                .as_u64()
                .is_none_or(|number| !refs.contains(&(number as usize)))
        })
        .take(8)
    {
        let title: String = item["title"]
            .as_str()
            .unwrap_or_default()
            .chars()
            .take(80)
            .collect();
        let entry = json!({
            "ref": item["ref"],
            "kind": item["kind"],
            "title": title,
        });
        let cost = entry.to_string().len() + 1;
        if cost > remaining {
            break;
        }
        remaining -= cost;
        unread.push(entry);
    }
    let messages =
        vec![json!({ "role": "user", "content": answer_prompt(question, &sent, &unread).to_string() })];
    let (answer, _) = super::steps::run(
        state,
        report_id,
        super::steps::Step::Synthesis(round),
        providers::source_chat(state, provider, SYSTEM, &messages, stage.output),
    )
    .await?;
    let (blocks, gaps) = parse_answer(&answer, &refs)?;
    for block in &blocks {
        // A ref is a stable evidence number, not an index in `sent`: items
        // that did not fit the budget leave holes in the numbering.
        let excerpts = sent
            .iter()
            .filter(|item| {
                block["citations"]
                    .as_array()
                    .is_some_and(|refs| refs.contains(&item["ref"]))
            })
            .filter_map(|item| item["excerpt"].as_str())
            .collect::<Vec<_>>();
        crate::grounded_reply::verify_report_block(
            block["text"].as_str().unwrap_or_default(),
            &excerpts,
        )?;
    }
    Ok((blocks, gaps, sent_refs))
}
