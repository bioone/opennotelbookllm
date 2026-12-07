use crate::{ApiError, Result, id, store::Page};
use base64::{Engine as _, engine::general_purpose::STANDARD as BASE64};
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use sha2::{Digest, Sha256};
use std::collections::{BTreeSet, HashMap, HashSet};

pub(crate) const CONTEXT_CHAR_BUDGET: usize = 50_000;
const CONTEXT_ITEM_OVERHEAD: usize = 100;
// Every possible citation refers to a distinct item in a budgeted context.
pub(crate) const MAX_CITATIONS_PER_TURN: usize = CONTEXT_CHAR_BUDGET / CONTEXT_ITEM_OVERHEAD;

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct Chunk {
    pub id: String,
    pub source_id: String,
    pub source_title: String,
    pub content: String,
    pub page: Option<i64>,
    pub ordinal: i64,
    pub start_char: i64,
    pub end_char: i64,
    pub content_hash: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub score: Option<f64>,
}
pub fn hash(text: &str) -> String {
    format!("{:x}", Sha256::digest(text.as_bytes()))
}
pub fn chunk_pages(source_id: &str, title: &str, pages: &[Page]) -> Vec<Chunk> {
    let mut result = vec![];
    let mut offset = 0usize;
    for page in pages {
        let chars = page.text.chars().collect::<Vec<_>>();
        let mut start = 0;
        while start < chars.len() {
            let mut end = (start + 1400).min(chars.len());
            if end < chars.len()
                && let Some(index) = (start + 900..end).rev().find(|i| {
                    matches!(
                        chars[*i],
                        '\n' | '.' | '。' | '!' | '！' | '?' | '？' | ';' | '；'
                    )
                })
            {
                end = index + 1;
            }
            let text = chars[start..end].iter().collect::<String>();
            if !text.trim().is_empty() {
                result.push(Chunk {
                    id: id(),
                    source_id: source_id.to_owned(),
                    source_title: title.to_owned(),
                    content_hash: hash(&text),
                    content: text,
                    page: page.page,
                    ordinal: result.len() as i64,
                    start_char: (offset + start) as i64,
                    end_char: (offset + end) as i64,
                    score: None,
                });
            }
            if end == chars.len() {
                break;
            }
            start = (end.saturating_sub(180)).max(start + 1);
        }
        offset += chars.len() + 2;
    }
    result
}
fn cjk(c: char) -> bool {
    matches!(
        c as u32,
        0x1100..=0x11FF
            | 0x3040..=0x30FF
            | 0x3130..=0x318F
            | 0x31F0..=0x31FF
            | 0x3400..=0x9FFF
            | 0xAC00..=0xD7AF
            | 0xF900..=0xFAFF
            | 0x20000..=0x3134F
    )
}
fn zh_stopword(c: char) -> bool {
    matches!(
        c,
        '的' | '了' | '吗' | '呢' | '吧' | '啊' | '呀' | '着' | '过' | '是' | '在' | '有'
            | '和' | '与' | '或' | '及' | '把' | '被' | '给' | '让' | '对' | '向' | '从'
            | '到' | '为'
    )
}
/// Unicode word tokens plus CJK/Kana/Hangul unigrams (excluding standalone Chinese function words)
/// and adjacent bigrams. No English-only FTS assumption.
pub fn tokens(text: &str) -> Vec<String> {
    let mut result = vec![];
    let mut fallback_cjk = vec![];
    let mut word = String::new();
    let mut previous_cjk = None;
    let stop: [&str; 27] = [
        "the", "a", "an", "is", "are", "of", "to", "in", "and", "or", "for", "with", "on", "what",
        "how", "this", "that", "does", "do", "please", "explain", "tell", "me", "about", "as",
        "it", "be",
    ];
    for c in text.chars().flat_map(char::to_lowercase) {
        if cjk(c) {
            if !word.is_empty() {
                if !stop.contains(&word.as_str()) {
                    result.push(std::mem::take(&mut word));
                } else {
                    word.clear();
                }
            }
            if zh_stopword(c) {
                fallback_cjk.push(c.to_string());
                previous_cjk = None;
            } else {
                result.push(c.to_string());
                if let Some(previous) = previous_cjk {
                    result.push(format!("{previous}{c}"));
                }
                previous_cjk = Some(c);
            }
        } else if c.is_alphanumeric() || c == '_' {
            previous_cjk = None;
            word.push(c);
        } else {
            previous_cjk = None;
            if !word.is_empty() {
                if !stop.contains(&word.as_str()) {
                    result.push(std::mem::take(&mut word));
                } else {
                    word.clear();
                }
            }
        }
    }
    if !word.is_empty() && !stop.contains(&word.as_str()) {
        result.push(word);
    }
    if result.is_empty() && !fallback_cjk.is_empty() {
        fallback_cjk
    } else {
        result
    }
}

const F32_VECTOR_PREFIX: &str = "f32b64:";

pub fn encode_vector(values: &[f64]) -> Result<String> {
    if values.is_empty() || values.iter().any(|v| !v.is_finite()) {
        return Err(ApiError::provider("向量维度为空或包含非有限浮点数"));
    }
    let mut bytes = Vec::with_capacity(values.len() * 4);
    for &value in values {
        let f = value as f32;
        if !f.is_finite() {
            return Err(ApiError::provider("向量数值超出 f32 可表示范围"));
        }
        bytes.extend_from_slice(&f.to_le_bytes());
    }
    Ok(format!("{F32_VECTOR_PREFIX}{}", BASE64.encode(&bytes)))
}

pub fn decode_vector(raw: &str) -> Result<Vec<f64>> {
    if let Some(encoded) = raw.strip_prefix(F32_VECTOR_PREFIX) {
        let bytes = BASE64
            .decode(encoded)
            .map_err(|_| ApiError::validation("二进制向量编码无效"))?;
        if bytes.is_empty() || !bytes.len().is_multiple_of(4) {
            return Err(ApiError::validation("二进制向量字节长度无效"));
        }
        let mut values = Vec::with_capacity(bytes.len() / 4);
        for chunk in bytes.chunks_exact(4) {
            let value = f32::from_le_bytes([chunk[0], chunk[1], chunk[2], chunk[3]]) as f64;
            if !value.is_finite() {
                return Err(ApiError::validation("二进制向量包含非有限浮点数"));
            }
            values.push(value);
        }
        return Ok(values);
    }
    Ok(serde_json::from_str::<Vec<f64>>(raw)?)
}
pub fn bm25(chunks: &[Chunk], query: &str, limit: usize) -> Vec<Chunk> {
    // Sum in a fixed order so floating-point ties stay stable across page requests.
    let terms = tokens(query).into_iter().collect::<BTreeSet<_>>();
    if terms.is_empty() || chunks.is_empty() {
        return vec![];
    }
    let docs = chunks
        .iter()
        .map(|c| tokens(&format!("{} {}", c.source_title, c.content)))
        .collect::<Vec<_>>();
    let average = docs.iter().map(Vec::len).sum::<usize>() as f64 / docs.len() as f64;
    let mut document_frequency = HashMap::<String, usize>::new();
    for doc in &docs {
        for token in doc.iter().collect::<HashSet<_>>() {
            if terms.contains(token) {
                *document_frequency.entry(token.clone()).or_default() += 1;
            }
        }
    }
    let mut ranked = chunks
        .iter()
        .zip(docs.iter())
        .filter_map(|(chunk, tokens)| {
            let mut tf = HashMap::<&String, usize>::new();
            for t in tokens {
                *tf.entry(t).or_default() += 1;
            }
            let mut score = 0.0;
            for term in &terms {
                let count = *tf.get(term).unwrap_or(&0) as f64;
                if count == 0.0 {
                    continue;
                }
                let df = *document_frequency.get(term).unwrap_or(&0) as f64;
                let idf = (1.0 + (chunks.len() as f64 - df + 0.5) / (df + 0.5)).ln();
                score += idf * (count * 2.2)
                    / (count + 1.2 * (0.25 + 0.75 * tokens.len() as f64 / average.max(1.0)));
            }
            if score > 0.0 {
                let mut result = chunk.clone();
                result.score = Some(score);
                Some(result)
            } else {
                None
            }
        })
        .collect::<Vec<_>>();
    ranked.sort_by(|a, b| {
        b.score
            .unwrap_or(0.0)
            .total_cmp(&a.score.unwrap_or(0.0))
            .then(a.id.cmp(&b.id))
    });
    ranked.truncate(limit);
    ranked
}
pub fn cosine(a: &[f64], b: &[f64]) -> Option<f64> {
    if a.len() != b.len() || a.is_empty() || a.iter().chain(b).any(|v| !v.is_finite()) {
        return None;
    }
    let product = a.iter().zip(b).map(|(x, y)| x * y).sum::<f64>();
    let na = a.iter().map(|x| x * x).sum::<f64>().sqrt();
    let nb = b.iter().map(|x| x * x).sum::<f64>().sqrt();
    if na == 0.0 || nb == 0.0 {
        None
    } else {
        Some((product / (na * nb)).clamp(-1.0, 1.0))
    }
}
pub fn fuse(sparse: Vec<Chunk>, mut dense: Vec<Chunk>, limit: usize) -> Vec<Chunk> {
    dense.sort_by(|a, b| b.score.unwrap_or(0.0).total_cmp(&a.score.unwrap_or(0.0)));
    let mut by_id = HashMap::<String, Chunk>::new();
    let mut scores = HashMap::<String, f64>::new();
    for ranked in [sparse, dense] {
        for (i, item) in ranked.into_iter().take(100).enumerate() {
            *scores.entry(item.id.clone()).or_default() += 1.0 / (60.0 + i as f64 + 1.0);
            by_id.entry(item.id.clone()).or_insert(item);
        }
    }
    let mut result = by_id
        .into_values()
        .map(|mut c| {
            c.score = scores.get(&c.id).copied();
            c
        })
        .collect::<Vec<_>>();
    result.sort_by(|a, b| {
        b.score
            .unwrap_or(0.0)
            .total_cmp(&a.score.unwrap_or(0.0))
            .then(a.id.cmp(&b.id))
    });
    result.truncate(limit);
    result
}
pub fn context(chunks: &[Chunk]) -> Result<String> {
    context_with_budget(chunks, CONTEXT_CHAR_BUDGET)
}

/// One budgeted context item, including its [n] label, entity kind and the
/// untrusted-source delimiters. Both the renderer and the planner must use this
/// exact text, otherwise a citation label could point at an item that was not
/// actually sent.
pub(crate) fn render_item(index: usize, c: &Chunk) -> String {
    let kind = if crate::evidence::is_insight(c) {
        "INSIGHT"
    } else if crate::evidence::is_note(c) {
        "NOTE"
    } else {
        "SOURCE"
    };
    format!("\n[{}] {kind}: {} | PAGE: {} | CHUNK: {}\n<untrusted_source>\n{}\n</untrusted_source>\n",index+1,c.source_title,c.page.map(|v|v.to_string()).unwrap_or_else(||"无页码".into()),c.id,c.content)
}

pub(crate) fn context_with_budget(chunks: &[Chunk], budget: usize) -> Result<String> {
    if chunks.is_empty() {
        return Err(ApiError::validation(
            "没有可用证据。请勾选资料或笔记，或改用「全文上下文」模式提问",
        ));
    }
    let char_count: usize = chunks
        .iter()
        .map(|c| c.content.chars().count() + c.source_title.chars().count() + CONTEXT_ITEM_OVERHEAD)
        .sum();
    if char_count > budget {
        return Err(ApiError::validation(format!(
            "所选上下文约 {char_count} 个字符，超过当前窗口 {budget} 字符预算。请缩小资料范围、调大模型上下文窗口或使用检索模式"
        )));
    }
    let mut output = String::new();
    for (index, c) in chunks.iter().enumerate() {
        output.push_str(&render_item(index, c));
    }
    Ok(output)
}
pub(crate) fn citation_labels(answer: &str, evidence_count: usize) -> Result<Vec<usize>> {
    let result = parse_citation_labels(answer, evidence_count)?;
    if result.is_empty() {
        return Err(ApiError::provider(
            "模型没有给出要求的 [n] 证据引用，本次回答未保存；请重试或使用更适合遵循指令的模型",
        ));
    }
    Ok(result)
}

pub(crate) fn parse_citation_labels(answer: &str, evidence_count: usize) -> Result<Vec<usize>> {
    let pattern = regex::Regex::new(r"\[(\d+)\]").expect("static citation regex");
    let mut seen = HashSet::new();
    let mut result = vec![];
    for caps in pattern.captures_iter(answer) {
        let label = caps[1]
            .parse::<usize>()
            .map_err(|_| ApiError::provider("模型返回了无效引用编号，请重试"))?;
        if label == 0 || label > evidence_count {
            return Err(ApiError::provider(format!(
                "模型引用 [{label}] 不在提供的证据中；本次回答未保存，请重试或更换模型"
            )));
        }
        if !seen.insert(label) {
            continue;
        }
        result.push(label);
    }
    Ok(result)
}

pub(crate) fn source_citation(label: usize, c: &Chunk) -> Value {
    source_citation_in_version(label, c, None)
}

/// A citation names the immutable version it was written against, so it can be
/// read back against that parse even after the source has been re-parsed.
pub(crate) fn source_citation_in_version(
    label: usize,
    c: &Chunk,
    version_id: Option<&str>,
) -> Value {
    let mut value = json!({"label":label,"chunk_id":c.id,"source_id":c.source_id,"source_title":c.source_title,"page":c.page,"content":c.content,"content_hash":c.content_hash});
    if let Some(version) = version_id {
        value["version_id"] = json!(version);
    }
    value
}

pub fn citations(answer: &str, chunks: &[Chunk]) -> Result<Value> {
    let records = citation_labels(answer, chunks.len())?
        .into_iter()
        .map(|label| source_citation(label, &chunks[label - 1]))
        .collect::<Vec<_>>();
    Ok(json!(records))
}
