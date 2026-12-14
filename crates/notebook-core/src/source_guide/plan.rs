//! Plan one guide from the parsed sections. Keep the exact body spans offered
//! to the provider separate from titles, page labels and omission markers.
use super::{OUTPUT_BUDGET, SYSTEM, invalid_answer};
use crate::{
    ApiError, Result, context_plan,
    epub_chapters::Chapter,
    retrieval::{self, Chunk},
};
use serde_json::{Value, json};
use std::{collections::BTreeSet, ops::Range};

const OMISSION: &str = "\n[…]\n";
const MIN_SAMPLE_BYTES: usize = 128;
const TARGET_SAMPLE_BYTES: usize = 256;

struct Sample {
    index: usize,
    label: String,
    budget: usize,
}

struct Passage {
    page: Option<i64>,
    ordinal: i64,
    start_char: i64,
    bytes: Range<usize>,
}

pub(super) struct Plan {
    pub input: String,
    pub output: usize,
    coverage: Value,
    passages: Vec<Passage>,
}

fn no_room() -> ApiError {
    ApiError::validation("模型窗口不足以同时容纳来源指南和代表性原文，请增大上下文窗口")
}

/// Preserve the document's beginning, end and midpoint, then sample a new
/// section before returning to further chunks of an already represented one.
fn order(sections: &[usize]) -> Vec<usize> {
    let mut represented = BTreeSet::new();
    let mut first = Vec::new();
    let mut rest = Vec::new();
    for index in context_plan::studio::structural_order(sections.len()) {
        if represented.insert(sections[index]) || first.len() < 3 {
            first.push(index);
        } else {
            rest.push(index);
        }
    }
    first.extend(rest);
    first
}

fn allocate(chunks: &[Chunk], sections: &[usize], mut spare: usize) -> Result<Vec<Sample>> {
    let mut selected = Vec::new();
    let anchors = chunks.len().min(3);
    let mut candidates = order(sections).into_iter().map(|index| {
        let chunk = &chunks[index];
        let page = chunk.page.map(|p| format!(" 页{p}")).unwrap_or_default();
        let label = format!(
            "\n[节{}{} 片段{}]\n",
            sections[index] + 1,
            page,
            chunk.ordinal + 1
        );
        Sample {
            index,
            label,
            budget: 0,
        }
    });
    let first = candidates.by_ref().take(anchors).collect::<Vec<_>>();
    let labels = first.iter().map(|sample| sample.label.len()).sum::<usize>();
    let quota =
        (spare.saturating_sub(labels) / anchors).clamp(MIN_SAMPLE_BYTES, TARGET_SAMPLE_BYTES);
    for mut sample in first.into_iter().chain(candidates) {
        sample.budget = chunks[sample.index].content.len().min(quota);
        let cost = sample.label.len() + sample.budget;
        if cost <= spare {
            spare -= cost;
            selected.push(sample);
        } else if selected.len() < anchors {
            return Err(no_room());
        }
    }
    // Share the rest evenly, redistributing unused bytes from shorter chunks.
    selected.sort_by_key(|item| chunks[item.index].content.len());
    let count = selected.len();
    for (i, item) in selected.iter_mut().enumerate() {
        let extra = (chunks[item.index].content.len() - item.budget).min(spare / (count - i));
        item.budget += extra;
        spare -= extra;
    }
    selected.sort_by_key(|sample| sample.index);
    Ok(selected)
}

/// A real EPUB table of contents takes precedence over inferred headings.
fn section_ids(chunks: &[Chunk], chapters: &[Chapter]) -> Result<Vec<usize>> {
    if chapters.is_empty() {
        let outline = context_plan::outline(chunks);
        return chunks
            .iter()
            .map(|chunk| {
                outline
                    .section_of(chunk)
                    .ok_or_else(|| ApiError::internal("无法确定来源指南所在章节"))
            })
            .collect();
    }
    chunks
        .iter()
        .map(|chunk| {
            let start = chunk.start_char as usize;
            let section = chapters.partition_point(|chapter| chapter.end_char <= start);
            chapters
                .get(section)
                .filter(|chapter| {
                    chapter.start_char <= start && chunk.end_char as usize <= chapter.end_char
                })
                .map(|_| section)
                .ok_or_else(|| ApiError::validation("电子书章节位置与正文不一致，请重新解析资料"))
        })
        .collect()
}

impl Plan {
    pub fn build(
        title: &str,
        chunks: &[Chunk],
        chapters: &[Chapter],
        window: usize,
    ) -> Result<Self> {
        if chunks.is_empty() {
            return Err(ApiError::validation("这份资料没有可用于来源指南的正文"));
        }
        let sections = section_ids(chunks, chapters)?;
        let total_sections = if chapters.is_empty() {
            sections.last().copied().unwrap_or_default() + 1
        } else {
            chapters.len()
        };
        let input = format!("资料标题：{title}\n以下是分节原文，可能只覆盖部分内容。");
        let output = context_plan::output_reserve(window).min(OUTPUT_BUDGET);
        let fixed = SYSTEM.len() + context_plan::MESSAGE_FRAMING * 2;
        let available = window
            .checked_sub(input.len() + fixed + output)
            .ok_or_else(no_room)?;
        let selected = allocate(chunks, &sections, available)?;
        let mut plan = Self {
            input,
            output,
            coverage: Value::Null,
            passages: Vec::new(),
        };
        let mut pages = BTreeSet::new();
        let mut covered = BTreeSet::new();
        let mut clipped = 0;
        for sample in &selected {
            let chunk = &chunks[sample.index];
            if retrieval::hash(&chunk.content) != chunk.content_hash {
                return Err(ApiError::validation(
                    "来源指南的原文片段校验失败，请重新解析资料",
                ));
            }
            covered.insert(sections[sample.index]);
            pages.extend(chunk.page);
            plan.input.push_str(&sample.label);
            let text = &chunk.content;
            if text.len() <= sample.budget {
                plan.append(chunk, 0..text.len());
            } else {
                // The last paragraph can contain a conclusion. Keep both ends
                // of a clipped passage and never accept a quote across the gap.
                let bytes = sample.budget - OMISSION.len();
                let first = text.floor_char_boundary(bytes * 3 / 5);
                let last = text.ceil_char_boundary(text.len() - (bytes - first));
                plan.append(chunk, 0..first);
                plan.input.push_str(OMISSION);
                plan.append(chunk, last..text.len());
                clipped += 1;
            }
        }
        let chars: usize = plan
            .passages
            .iter()
            .map(|p| plan.input[p.bytes.clone()].chars().count())
            .sum();
        let complete =
            selected.len() == chunks.len() && covered.len() == total_sections && clipped == 0;
        plan.coverage = json!({
            "plan_version": 1,
            "mode": if complete { "complete" } else { "partial" },
            "total_chunks": chunks.len(), "sent_chunks": selected.len(), "clipped_chunks": clipped,
            "total_sections": total_sections, "sent_sections": covered.len(),
            "sent_pages": pages, "sent_chars": chars,
            "window_tokens": window, "output_reserve": output,
            "input_estimate": fixed + plan.input.len(), "estimate_unit": context_plan::ESTIMATE_UNIT,
            "input_hash": retrieval::hash(&plan.input)
        });
        Ok(plan)
    }

    fn append(&mut self, chunk: &Chunk, range: Range<usize>) {
        let begin = self.input.len();
        self.input.push_str(&chunk.content[range.clone()]);
        self.passages.push(Passage {
            page: chunk.page,
            ordinal: chunk.ordinal,
            start_char: chunk.start_char + chunk.content[..range.start].chars().count() as i64,
            bytes: begin..self.input.len(),
        });
    }

    pub fn receipt(&self, source_stamp: &str, questions: &[Value]) -> Result<Value> {
        let mut locations = Vec::with_capacity(questions.len());
        for item in questions {
            let quote = item["evidence_excerpt"].as_str().unwrap_or_default();
            let location = self
                .passages
                .iter()
                .find_map(|passage| {
                    let text = &self.input[passage.bytes.clone()];
                    let offset = text.find(quote)?;
                    let start = passage.start_char + text[..offset].chars().count() as i64;
                    Some(json!({
                        "ordinal": passage.ordinal, "page": passage.page,
                        "start_char": start, "end_char": start + quote.chars().count() as i64
                    }))
                })
                .ok_or_else(|| invalid_answer("问题的摘录不是本次材料里的原文，已拒绝保存"))?;
            locations.push(location);
        }
        Ok(
            json!({"source_stamp":source_stamp, "coverage":self.coverage, "question_sources":locations}),
        )
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn real_chapters_override_positional_segments_and_fit_a_small_window() {
        let chapters = (0..3)
            .map(|n| Chapter {
                ordinal: n as u32,
                title: format!("目录 {n}"),
                start_char: 1000 * n,
                end_char: 1000 * (n + 1),
            })
            .collect::<Vec<_>>();
        let text = ["甲", "乙", "丙"].map(|c| c.repeat(1000)).concat();
        let chunks = crate::epub_chapters::chunk_book("source", "书名", &text, &chapters).unwrap();
        let plan = Plan::build("书名", &chunks, &chapters, 2048).unwrap();
        assert_eq!(plan.coverage["total_sections"], 3);
        assert_eq!(plan.coverage["sent_sections"], 3);
        assert_eq!(plan.coverage["clipped_chunks"], 3);
        assert_eq!(plan.coverage["mode"], "partial");
        assert!(
            plan.input.len() + SYSTEM.len() + 2 * context_plan::MESSAGE_FRAMING + plan.output
                <= 2048
        );
        assert!(
            plan.receipt("stamp", &[json!({"evidence_excerpt":"甲\n[…]\n甲"})])
                .is_err()
        );
    }
}
