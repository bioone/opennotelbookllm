//! ArticleSpec/v1: one saved report revision projected as a typed reading page.
//!
//! The projection is deterministic and offline. Claims and evidence come from
//! the revision that is already stored (R4-T03's evidence rows and per-claim
//! checks); blocks only carry `claimIds`, `levels` and a `fallback`. Every
//! value is a plain JSON string or number — the model never writes HTML, MDX or
//! a script and nothing here executes text from a source.
//!
//! Facts are depth-independent: `blocks[].levels` changes which explanation or
//! demonstration is shown, never which claims are required. A report revision
//! *may* also carry optional per-section layered explanations stored beside the
//! section in `sections_json` (`layers.brief/core/deep`); they are normalized
//! here and exposed on `sections[]` without touching `article.claims`,
//! `article.evidence` or the spec digest. Old revisions without them keep an
//! explicit `layersSource: "missing"` instead of inventing layer text. A caller-provided
//! draft (the restricted preview) is validated against the same catalog:
//! unknown components degrade to their static fallback text, an orphan claim
//! reference or a missing caveat is refused, and nothing executable survives.

use crate::{ApiError, Result};
use rusqlite::{Connection, OptionalExtension, params};
use serde_json::{Value, json};
use std::collections::{HashMap, HashSet};

pub(crate) const SCHEMA_VERSION: &str = "ArticleSpec/v1";
pub(crate) const LEVELS: [&str; 3] = ["brief", "core", "deep"];
const CLAIM_TYPES: [&str; 5] = ["reported", "author", "inference", "reader", "demonstration"];
const MAX_CLAIMS: usize = 180;
const MAX_BLOCKS: usize = 120;
const MAX_PREVIEW_COMPONENTS: usize = 40;
const MAX_PREVIEW_CLAIMS: usize = 20;
const MAX_STATEMENT: usize = 800;
const MAX_QUALIFICATION: usize = 800;
const MAX_BODY: usize = 2000;
const MAX_FALLBACK: usize = 1200;
const MAX_LOCATOR: usize = 260;
const MAX_LAYER_TEXT: usize = 600;
const MAX_LAYER_SHORT: usize = 240;
const MAX_LAYER_LABEL: usize = 60;
const MAX_LAYER_VALUE: usize = 240;
const MAX_LAYER_ROWS: usize = 6;
const MISSING_CAVEAT_TEXT: &str = "缺少限定说明：该断言不能作为受支持事实，也不能外推。";
const DEFAULT_QUALIFICATION: &str = "本段只在下述引用与条件下成立；源文没有更多限定说明，不能据此外推。";

const LIMIT_MARKERS: [&str; 14] = [
    "不能外推",
    "仅适用",
    "只适用",
    "不适用",
    "局限",
    "限制",
    "样本",
    "限定",
    "只来自",
    "cannot",
    "limitation",
    "only applies",
    "not generalizable",
    "small sample",
];

fn truncate(text: &str, max: usize) -> String {
    if text.chars().count() <= max {
        return text.to_owned();
    }
    let cut = max.saturating_sub(1);
    let mut out: String = text.chars().take(cut).collect();
    out.push('…');
    out
}

/// The contract's id pattern; an invalid raw id becomes a stable local alias.
fn sanitize_id(raw: &str, fallback: &str) -> String {
    let cleaned: String = raw
        .chars()
        .map(|character| {
            if character.is_ascii_alphanumeric() || matches!(character, '_' | '.' | ':' | '-') {
                character
            } else {
                '-'
            }
        })
        .collect();
    let cleaned = cleaned.trim_matches('-').to_owned();
    if cleaned.is_empty() || !cleaned.chars().next().is_some_and(|c| c.is_ascii_alphanumeric()) {
        fallback.to_owned()
    } else {
        truncate(&cleaned, 80)
    }
}

fn valid_id(raw: &str) -> bool {
    let mut characters = raw.chars();
    match characters.next() {
        Some(first) if first.is_ascii_alphanumeric() => {}
        _ => return false,
    }
    raw.chars().count() <= 80 && raw.chars().all(|c| c.is_ascii_alphanumeric() || matches!(c, '_' | '.' | ':' | '-'))
}

/// Split a section body into claim-sized sentences. A citation marker that sits
/// directly behind sentence punctuation stays with the sentence it cites
/// ("42 ms。[1]"), exactly like the claim gate reads the same body.
fn split_segments(body: &str) -> Vec<(usize, usize)> {
    let characters: Vec<char> = body.chars().collect();
    let mut segments = Vec::new();
    let mut start = 0usize;
    let mut index = 0usize;
    while index < characters.len() {
        let character = characters[index];
        if matches!(character, '。' | '！' | '？' | '!' | '?' | ';' | '；' | '\n') {
            let mut end = index + 1;
            loop {
                let mut probe = end;
                while probe < characters.len() && (characters[probe] == ' ' || characters[probe] == '\t') {
                    probe += 1;
                }
                if probe < characters.len() && characters[probe] == '[' {
                    let mut cursor = probe + 1;
                    let mut digits = String::new();
                    while cursor < characters.len() && characters[cursor].is_ascii_digit() {
                        digits.push(characters[cursor]);
                        cursor += 1;
                    }
                    if !digits.is_empty() && cursor < characters.len() && characters[cursor] == ']' {
                        end = cursor + 1;
                        continue;
                    }
                }
                break;
            }
            if end > start {
                segments.push((start, end));
            }
            let mut next = end;
            while next < characters.len() && characters[next].is_whitespace() {
                next += 1;
            }
            start = next;
            index = next;
        } else {
            index += 1;
        }
    }
    if start < characters.len() {
        let tail: String = characters[start..].iter().collect();
        if !tail.trim().is_empty() {
            segments.push((start, characters.len()));
        }
    }
    segments
}

fn labels_in(text: &str) -> Vec<usize> {
    let characters: Vec<char> = text.chars().collect();
    let mut labels = Vec::new();
    let mut index = 0usize;
    while index < characters.len() {
        if characters[index] == '[' {
            let mut cursor = index + 1;
            let mut digits = String::new();
            while cursor < characters.len() && characters[cursor].is_ascii_digit() {
                digits.push(characters[cursor]);
                cursor += 1;
            }
            if !digits.is_empty()
                && cursor < characters.len()
                && characters[cursor] == ']'
                && let Ok(label) = digits.parse::<usize>()
                && !labels.contains(&label)
            {
                labels.push(label);
                index = cursor + 1;
                continue;
            }
        }
        index += 1;
    }
    labels
}

/// The limitation sentence this claim's own evidence carries, if one exists.
fn limit_sentence(content: &str) -> Option<String> {
    let characters: Vec<char> = content.chars().collect();
    let segments = split_segments(content);
    for (start, end) in segments {
        let sentence: String = characters[start..end].iter().collect();
        let trimmed = sentence.trim();
        if trimmed.is_empty() {
            continue;
        }
        let lower = trimmed.to_lowercase();
        if LIMIT_MARKERS.iter().any(|marker| trimmed.contains(marker) || lower.contains(marker)) {
            return Some(truncate(trimmed, MAX_QUALIFICATION));
        }
    }
    None
}

fn qualification_for(rows: &[&Value], check_reason: Option<&str>) -> String {
    let limitation = rows.iter().find_map(|row| {
        row["content"].as_str().and_then(limit_sentence)
    });
    let reason = check_reason
        .map(str::trim)
        .filter(|reason| !reason.is_empty() && *reason != "数值与引用原文一致");
    match (limitation, reason) {
        // The source limitation and the verification failure are separate
        // facts; when both exist, both stay visible ("只测了两台设备，不能外推；
        // 正文数值与引用 [1] 的原文不符"). Neither may displace the other.
        (Some(limitation), Some(reason)) => {
            truncate(&format!("{limitation}；{reason}"), MAX_QUALIFICATION)
        }
        (Some(limitation), None) => limitation,
        (None, Some(reason)) => truncate(reason, MAX_QUALIFICATION),
        (None, None) => DEFAULT_QUALIFICATION.to_owned(),
    }
}

/// The verification state of one projected claim, carried beside (never
/// inside) its qualification. The reading view and the static export must show
/// the same `needs_review` state the editor shows: a limitation sentence from
/// the source must never displace the reason a claim failed verification.
fn verification_for(
    checks: Option<&Vec<Value>>,
    start: usize,
    end: usize,
) -> (&'static str, Option<String>, Vec<String>) {
    let Some(checks) = checks else {
        return ("supported", None, Vec::new());
    };
    let mut reason: Option<String> = None;
    let mut originals: Vec<String> = Vec::new();
    let mut needs_review = false;
    for check in checks {
        let check_start = check["span"]["start"].as_u64().map(|value| value as usize);
        let check_end = check["span"]["end"].as_u64().map(|value| value as usize);
        let Some(check_start) = check_start else {
            continue;
        };
        let check_end = check_end.unwrap_or(check_start);
        if check_end <= start || check_start >= end {
            continue;
        }
        if check["state"].as_str() == Some("supported") {
            continue;
        }
        needs_review = true;
        if reason.is_none() {
            reason = check["reason"].as_str().map(str::to_owned);
        }
        // The cited original the failing check rests on: the reader sees the
        // source's own number/wording beside the claim, in every view.
        for excerpt in check["original_excerpts"].as_array().into_iter().flatten() {
            if let Some(text) = excerpt.as_str()
                && !text.trim().is_empty()
                && !originals.iter().any(|existing| existing == text)
            {
                originals.push(truncate(text, MAX_QUALIFICATION));
            }
        }
    }
    let originals = originals.into_iter().take(2).collect::<Vec<_>>();
    if needs_review {
        ("needs_review", reason, originals)
    } else {
        ("supported", None, originals)
    }
}

fn claim_type(rows: &[&Value]) -> &'static str {
    if rows.is_empty() {
        return "inference";
    }
    if rows
        .iter()
        .any(|row| matches!(row["kind"].as_str(), Some("note") | Some("annotation")))
    {
        return "reader";
    }
    "reported"
}

/// Group claim texts into prose blocks that stay inside the contract's
/// `props.body` limit, keeping each block bound to the claims it contains.
fn group_blocks(segments: Vec<(String, String)>) -> Vec<(String, Vec<String>)> {
    let mut blocks: Vec<(String, Vec<String>)> = Vec::new();
    let mut body = String::new();
    let mut claims: Vec<String> = Vec::new();
    for (text, claim_id) in segments {
        let projected = body.chars().count() + text.chars().count() + 1;
        if !body.is_empty() && projected > MAX_BODY {
            blocks.push((std::mem::take(&mut body), std::mem::take(&mut claims)));
        }
        if !body.is_empty() {
            body.push('\n');
        }
        body.push_str(&text);
        if !claims.contains(&claim_id) {
            claims.push(claim_id);
        }
    }
    if !body.trim().is_empty() {
        blocks.push((body, claims));
    }
    blocks
}


fn layer_label(level: &str) -> &'static str {
    match level {
        "brief" => "速读",
        "core" => "精读",
        _ => "深读",
    }
}

fn text_field(value: &Value, keys: &[&str], max: usize) -> Option<String> {
    keys.iter().find_map(|key| {
        value
            .get(*key)
            .and_then(Value::as_str)
            .map(str::trim)
            .filter(|text| !text.is_empty())
            .map(|text| truncate(text, max))
    })
}

/// Whitespace and citation markers are ignored when matching a row's quoted
/// original sentence to the claims split from the same section.
fn compact_text(text: &str) -> String {
    let characters: Vec<char> = text.chars().collect();
    let mut compact = String::new();
    let mut index = 0;
    while index < characters.len() {
        if characters[index] == '[' {
            let mut probe = index + 1;
            while probe < characters.len() && characters[probe].is_ascii_digit() {
                probe += 1;
            }
            if probe > index + 1 && probe < characters.len() && characters[probe] == ']' {
                index = probe + 1;
                continue;
            }
        }
        if !characters[index].is_whitespace() {
            compact.push(characters[index]);
        }
        index += 1;
    }
    compact
}

fn resolve_row_claim(row: &Value, claims: &[(String, String)]) -> Option<String> {
    if let Some(id) = row
        .get("claimId")
        .or_else(|| row.get("claim_id"))
        .and_then(Value::as_str)
        && let Some((claim_id, _)) = claims.iter().find(|(claim_id, _)| claim_id == id)
    {
        return Some(claim_id.clone());
    }
    if let Some(index) = row
        .get("claimIndex")
        .or_else(|| row.get("claim_index"))
        .and_then(Value::as_u64)
        && let Some((claim_id, _)) = claims.get(index.saturating_sub(1) as usize)
    {
        return Some(claim_id.clone());
    }
    let quote = row
        .get("quote")
        .and_then(Value::as_str)
        .map(compact_text)
        .filter(|text| text.chars().count() >= 4)?;
    for (claim_id, statement) in claims {
        let statement = compact_text(statement);
        if statement.contains(&quote) || quote.contains(&statement) {
            return Some(claim_id.clone());
        }
    }
    None
}

fn normalize_layer(level: &str, raw: &Value, claims: &[(String, String)]) -> Option<Value> {
    if let Some(text) = raw.as_str() {
        let text = text.trim();
        if text.is_empty() {
            return None;
        }
        return Some(json!({
            "level": level,
            "label": layer_label(level),
            "text": truncate(text, MAX_LAYER_TEXT),
        }));
    }
    let object = raw.as_object()?;
    let mut layer = serde_json::Map::new();
    layer.insert("level".into(), json!(level));
    layer.insert("label".into(), json!(layer_label(level)));
    let mut present = false;
    if let Some(text) = text_field(raw, &["text", "summary", "body"], MAX_LAYER_TEXT) {
        layer.insert("text".into(), json!(text));
        present = true;
    }
    match level {
        "brief" => {
            if let Some(condition) = text_field(raw, &["condition", "appliesWhen", "applies_when", "scope"], MAX_LAYER_SHORT) {
                layer.insert("condition".into(), json!(condition));
                present = true;
            }
            if let Some(provenance) = text_field(raw, &["provenance", "sources", "source", "where"], MAX_LAYER_SHORT) {
                layer.insert("provenance".into(), json!(provenance));
                present = true;
            }
        }
        "core" => {
            if let Some(link) = text_field(raw, &["link", "causal", "causalLink", "causal_link", "reasoning"], MAX_LAYER_TEXT) {
                layer.insert("link".into(), json!(link));
                present = true;
            }
            if let Some(rows) = object.get("rows").and_then(Value::as_array) {
                let mut normalized = Vec::new();
                for row in rows.iter().take(MAX_LAYER_ROWS) {
                    let (label, value) = if let Some(text) = row.as_str() {
                        ("记录".to_owned(), truncate(text.trim(), MAX_LAYER_VALUE))
                    } else {
                        let Some(value) = row
                            .get("value")
                            .and_then(Value::as_str)
                            .map(str::trim)
                            .filter(|value| !value.is_empty())
                        else {
                            continue;
                        };
                        let label = row
                            .get("label")
                            .and_then(Value::as_str)
                            .map(str::trim)
                            .filter(|value| !value.is_empty())
                            .unwrap_or("条件");
                        (truncate(label, MAX_LAYER_LABEL), truncate(value, MAX_LAYER_VALUE))
                    };
                    if value.is_empty() {
                        continue;
                    }
                    let mut item = serde_json::Map::new();
                    item.insert("label".into(), json!(label));
                    item.insert("value".into(), json!(value));
                    if let Some(claim_id) = resolve_row_claim(row, claims) {
                        item.insert("claimId".into(), json!(claim_id));
                    }
                    normalized.push(Value::Object(item));
                    present = true;
                }
                if !normalized.is_empty() {
                    layer.insert("rows".into(), Value::Array(normalized));
                }
            }
        }
        _ => {
            for (key, names) in [
                ("mechanism", &["mechanism", "explanation"][..]),
                ("counterexample", &["counterexample", "counterExample", "counter_example"][..]),
                (
                    "changedAssumption",
                    &["changedAssumption", "changed_assumption", "whatIf", "what_if"][..],
                ),
                (
                    "prompt",
                    &["prompt", "selfExplanation", "self_explanation", "transfer", "question"][..],
                ),
            ] {
                if let Some(value) = text_field(raw, names, MAX_LAYER_TEXT) {
                    layer.insert(key.into(), json!(value));
                    present = true;
                }
            }
        }
    }
    if !present {
        return None;
    }
    Some(Value::Object(layer))
}

fn normalize_section_layers(raw: Option<&Value>, claims: &[(String, String)]) -> Option<Value> {
    let raw = raw?.as_object()?;
    let mut layers = serde_json::Map::new();
    for level in LEVELS {
        let Some(value) = raw.get(level) else { continue };
        if value.is_null() {
            continue;
        }
        if let Some(layer) = normalize_layer(level, value, claims) {
            layers.insert(level.to_owned(), layer);
        }
    }
    if layers.is_empty() {
        return None;
    }
    Some(Value::Object(layers))
}

/// The stored section object may carry optional `layers`; `load_artifact_detail`
/// deserializes sections through a fixed struct, so read the raw JSON for the
/// revision as well. This is a read-only projection: nothing is rewritten.
fn stored_section_layers(db: &Connection, revision_id: &str) -> HashMap<String, Value> {
    let mut result = HashMap::new();
    if revision_id.is_empty() {
        return result;
    }
    let encoded: Option<String> = db
        .query_row(
            "SELECT sections_json FROM artifact_revisions WHERE id=?1",
            params![revision_id],
            |row| row.get::<_, String>(0),
        )
        .optional()
        .ok()
        .flatten();
    let Some(encoded) = encoded else {
        return result;
    };
    let Ok(Value::Array(sections)) = serde_json::from_str::<Value>(&encoded) else {
        return result;
    };
    for section in sections {
        let Some(id) = section.get("id").and_then(Value::as_str) else {
            continue;
        };
        if let Some(layers) = section.get("layers").filter(|value| value.is_object()) {
            result.insert(id.to_owned(), layers.clone());
        }
    }
    result
}

fn evidence_locator(row: &Value) -> String {
    let title = row["source_title"].as_str().unwrap_or("未命名资料");
    let page = row["page"]
        .as_i64()
        .map(|page| format!("第 {page} 页 · "))
        .unwrap_or_default();
    let label = row["label"].as_u64().unwrap_or(0);
    truncate(&format!("{page}{title} · 证据 [{label}]"), MAX_LOCATOR)
}

fn source_version_anchor(row: &Value) -> String {
    row["source_version_id"]
        .as_str()
        .map(str::to_owned)
        .filter(|value| !value.is_empty())
        .unwrap_or_else(|| {
            let hash = row["content_hash"].as_str().unwrap_or("unknown");
            format!("snapshot:{}", truncate(hash, 64))
        })
}

struct ChartBinding {
    component: Option<Value>,
    degradation: Option<Value>,
}

/// Project one stored `chart_table_v1` artifact into a legal chart component.
/// Legal means: the versioned series exists, the compatibility chart matches it
/// point for point, and the component carries the source table and provenance.
/// Anything else keeps the source table (or the fallback text) and says why.
fn chart_component(db: &Connection, notebook_id: &str, chart_artifact_id: &str, claim_ids: &[String]) -> Result<ChartBinding> {
    let row = db
        .query_row(
            "SELECT id,notebook_id,title,analysis_id,data_json,input_digest FROM interactive_artifacts WHERE id=?1",
            params![chart_artifact_id],
            |row| {
                Ok((
                    row.get::<_, String>(0)?,
                    row.get::<_, String>(1)?,
                    row.get::<_, String>(2)?,
                    row.get::<_, String>(3)?,
                    row.get::<_, String>(4)?,
                    row.get::<_, String>(5)?,
                ))
            },
        )
        .optional()?
        .ok_or_else(|| ApiError::missing("交互成果"))?;
    if row.1 != notebook_id {
        return Err(ApiError::missing("交互成果"));
    }
    if claim_ids.is_empty() {
        return Ok(ChartBinding {
            component: None,
            degradation: Some(json!({
                "kind": "chart",
                "reason": "修订内没有可绑定的主张，图表未加入阅读页",
            })),
        });
    }
    let data: Value = serde_json::from_str(&row.4).map_err(|_| ApiError::internal("交互成果数据无法读取"))?;
    let table_ok = data["columns"]
        .as_array()
        .is_some_and(|columns| !columns.is_empty() && columns.iter().all(Value::is_string))
        && data["rows"]
            .as_array()
            .is_some_and(|rows| rows.iter().all(Value::is_array));
    let series = match crate::interactive::read_series(&data) {
        Some(series) if series.kind != "table" && crate::interactive::chart_matches_series(&data, &series) => Some(series),
        _ => None,
    };
    let legal = table_ok && series.is_some();
    let component_id = format!("cmp-chart-{}", sanitize_id(&row.0, "interactive"));
    let reason = if legal {
        Value::Null
    } else if !table_ok {
        json!("交互成果没有可核对的原表，已按保守策略只保留文字回退")
    } else {
        json!("此成果基于旧版或语义不明的分析结果，已按保守策略只显示原始数据表")
    };
    let mut props = json!({
        "title": row.2,
        "table": { "columns": data["columns"], "rows": data["rows"] },
        "provenance": {
            "artifactId": row.0,
            "analysisId": row.3,
            "inputDigest": row.5,
            "template": "chart_table_v1",
            "seriesVersion": 2,
        },
    });
    if legal && series.is_some() {
        // Keep the stored versioned series verbatim so the export renderer can
        // reuse the same R4-T06 geometry (`read_series` validates version 2).
        props["series"] = data["series_v2"].clone();
    }
    let component = json!({
        "id": component_id,
        "kind": "chart",
        "sectionId": Value::Null,
        "claimIds": claim_ids,
        "levels": ["core", "deep"],
        "fallback": "交互图表不可用时显示原始数据表。",
        "status": if legal { "rendered" } else { "degraded" },
        "render": if legal { "chart" } else if table_ok { "table" } else { "text" },
        "reason": reason,
        "props": props,
    });
    Ok(ChartBinding {
        degradation: if legal {
            None
        } else {
            Some(json!({
                "kind": "chart",
                "blockId": component["id"],
                "reason": component["reason"],
            }))
        },
        component: Some(component),
    })
}

/// Build the ArticleSpec/v1 view for one saved revision. `level` only selects a
/// rendering depth; it never changes the claim or evidence projection.
pub(crate) fn build_view(
    db: &Connection,
    detail: &Value,
    level: Option<&str>,
    chart_artifact_id: Option<&str>,
) -> Result<Value> {
    if let Some(level) = level
        && !LEVELS.contains(&level)
    {
        return Err(ApiError::validation("阅读深度必须为 brief、core 或 deep"));
    }
    let artifact = &detail["artifact"];
    let revision = &detail["revision"];
    let artifact_id = artifact["id"].as_str().unwrap_or_default().to_owned();
    let notebook_id = artifact["notebook_id"].as_str().unwrap_or_default().to_owned();
    let title = truncate(revision["title"].as_str().unwrap_or("未命名作品"), 220);
    let revision_number = revision["revision_number"].as_i64().unwrap_or(1);
    let revision_id = revision["id"].as_str().unwrap_or_default().to_owned();
    let stored_layers = stored_section_layers(db, &revision_id);

    let section_values: Vec<&Value> = detail["sections"].as_array().map(|items| items.iter().collect()).unwrap_or_default();
    let evidence_values: Vec<&Value> = detail["evidence"].as_array().map(|items| items.iter().collect()).unwrap_or_default();

    let mut spec_evidence = Vec::new();
    let mut row_by_alias: HashMap<String, &Value> = HashMap::new();
    let mut alias_by_key: HashMap<(String, u64), String> = HashMap::new();
    for (index, row) in evidence_values.iter().enumerate() {
        let alias = format!("ev-{}", index + 1);
        if let (Some(section_id), Some(label)) = (row["section_id"].as_str(), row["label"].as_u64()) {
            alias_by_key.insert((section_id.to_owned(), label), alias.clone());
        }
        row_by_alias.insert(alias.clone(), *row);
        spec_evidence.push(json!({
            "id": alias,
            "sourceVersionId": source_version_anchor(row),
            "locator": evidence_locator(row),
            "title": truncate(row["source_title"].as_str().unwrap_or("未命名资料"), 300),
        }));
    }

    let mut claims: Vec<Value> = Vec::new();
    let mut anchors: Vec<Value> = Vec::new();
    let mut blocks: Vec<Value> = Vec::new();
    let mut sections_out: Vec<Value> = Vec::new();
    let mut degradations: Vec<Value> = Vec::new();
    let mut used_claim_ids: HashSet<String> = HashSet::new();
    let mut claim_limit_hit = false;
    let mut block_limit_hit = false;

    for (section_index, section) in section_values.iter().enumerate() {
        let raw_section_id = section["id"].as_str().unwrap_or_default().to_owned();
        let section_id = sanitize_id(&raw_section_id, &format!("sec-{section_index}"));
        let heading = truncate(section["heading"].as_str().unwrap_or("小节"), 300);
        let body = section["body"].as_str().unwrap_or_default();
        let characters: Vec<char> = body.chars().collect();
        let checks = section["claim_checks"].as_array();
        let mut section_claim_ids: Vec<String> = Vec::new();
        let mut section_claim_statements: Vec<(String, String)> = Vec::new();
        let mut section_blocks: Vec<(String, String)> = Vec::new();
        for (segment_index, (start, end)) in split_segments(body).into_iter().enumerate() {
            if claims.len() >= MAX_CLAIMS {
                claim_limit_hit = true;
                break;
            }
            let statement: String = characters[start..end].iter().collect();
            let statement = statement.trim();
            if statement.chars().count() < 6 || statement.chars().all(|c| !c.is_alphanumeric()) {
                continue;
            }
            let labels = labels_in(statement);
            let mut rows: Vec<&Value> = Vec::new();
            let mut evidence_aliases: Vec<String> = Vec::new();
            let mut unresolved: Vec<usize> = Vec::new();
            for label in labels {
                match alias_by_key.get(&(raw_section_id.clone(), label as u64)).cloned() {
                    Some(alias) => {
                        if !evidence_aliases.contains(&alias) {
                            evidence_aliases.push(alias.clone());
                        }
                        if let Some(row) = row_by_alias.get(&alias) {
                            rows.push(*row);
                        }
                    }
                    None => unresolved.push(label),
                }
            }
            let claim_id_raw = format!("cl-{}-{}", section_id, segment_index + 1);
            let claim_id = if used_claim_ids.contains(&claim_id_raw) {
                format!("{claim_id_raw}-{}", claims.len() + 1)
            } else {
                claim_id_raw
            };
            used_claim_ids.insert(claim_id.clone());
            let projected = statement.chars().count() > MAX_STATEMENT;
            let statement_value = truncate(statement, MAX_STATEMENT);
            let check_reason = checks
                .and_then(|checks| {
                    checks.iter().find(|check| {
                        check["span"]["start"].as_u64() == Some(start as u64) && check["state"].as_str() != Some("supported")
                    })
                })
                .and_then(|check| check["reason"].as_str());
            let (verification_status, verification_reason, verification_originals) =
                verification_for(checks, start, end);
            let qualification = qualification_for(&rows, check_reason);
            let claim_type = claim_type(&rows);
            for alias in &evidence_aliases {
                if let Some(row) = row_by_alias.get(alias) {
                    let evidence_id = row["evidence_id"].as_str().unwrap_or_default();
                    anchors.push(json!({
                        "claimId": claim_id.clone(),
                        "evidenceAlias": alias.clone(),
                        "evidenceId": evidence_id,
                        "label": row["label"],
                        "revisionNumber": revision_number,
                        "sourceId": row["source_id"],
                        "chunkId": row["chunk_id"],
                        "href": format!("#evidence-{evidence_id}"),
                    }));
                }
            }
            let claim = json!({
                "id": claim_id,
                "type": claim_type,
                "evidenceIds": evidence_aliases,
                "statement": statement_value,
                "qualification": truncate(&qualification, MAX_QUALIFICATION),
                "verificationStatus": verification_status,
                "verificationReason": verification_reason.map(|reason| truncate(&reason, MAX_QUALIFICATION)),
                "verificationOriginal": verification_originals,
            });
            if !unresolved.is_empty() {
                degradations.push(json!({
                    "kind": "unresolved_citation",
                    "claimId": claim["id"],
                    "reason": format!(
                        "引用编号 {} 在本节没有可核对的证据，该编号未绑定",
                        unresolved.iter().map(|label| format!("[{label}]")) .collect::<Vec<_>>().join("")
                    ),
                }));
            }
            if projected {
                degradations.push(json!({
                    "kind": "claim_truncated",
                    "claimId": claim["id"],
                    "reason": "主张超过契约长度上限，已按字符截断并保留来源",
                }));
            }
            let projected_claim_id = claim["id"].as_str().unwrap_or_default().to_owned();
            let projected_statement = claim["statement"].as_str().unwrap_or_default().to_owned();
            section_claim_ids.push(projected_claim_id.clone());
            section_claim_statements.push((projected_claim_id.clone(), projected_statement));
            section_blocks.push((statement.to_owned(), projected_claim_id));
            claims.push(claim);
        }
        let block_groups = group_blocks(section_blocks);
        for (group_index, (body_text, claim_ids)) in block_groups.into_iter().enumerate() {
            if blocks.len() >= MAX_BLOCKS {
                block_limit_hit = true;
                break;
            }
            let block_id = format!("blk-{}-{}", section_id, group_index + 1);
            let fallback = if body_text.trim().is_empty() { heading.clone() } else { truncate(body_text.trim(), MAX_FALLBACK) };
            blocks.push(json!({
                "id": block_id,
                "sectionId": section_id.clone(),
                "kind": "prose",
                "claimIds": claim_ids,
                "levels": ["brief", "core", "deep"],
                "fallback": fallback,
                "props": { "body": truncate(body_text.trim(), MAX_BODY) },
            }));
        }
        if section_claim_ids.is_empty() {
            degradations.push(json!({
                "kind": "unbound_section",
                "sectionId": section_id,
                "reason": "该小节没有可绑定到契约块的主张，只保留在作品原文中",
            }));
        }
        let section_block_ids: Vec<String> = blocks
            .iter()
            .filter(|block| block["sectionId"].as_str() == Some(section_id.as_str()))
            .filter_map(|block| block["id"].as_str().map(str::to_owned))
            .collect();
        let raw_layers = section
            .get("layers")
            .filter(|value| value.is_object())
            .or_else(|| stored_layers.get(&raw_section_id));
        let layers = normalize_section_layers(raw_layers, &section_claim_statements);
        let selected_layer = level
            .and_then(|level| layers.as_ref().and_then(|value| value.get(level)).cloned())
            .unwrap_or(Value::Null);
        sections_out.push(json!({
            "id": section_id,
            "heading": heading,
            "claimIds": section_claim_ids,
            "blockIds": section_block_ids,
            "layers": layers.clone().unwrap_or(Value::Null),
            "layersSource": if layers.is_some() { "stored" } else { "missing" },
            "selectedLayer": selected_layer,
        }));
    }

    if claim_limit_hit {
        degradations.push(json!({"kind": "claim_limit", "reason": "修订的主张数超过阅读契约上限，其余主张只在原文中保留"}));
    }
    if block_limit_hit {
        degradations.push(json!({"kind": "block_limit", "reason": "阅读块数超过契约上限，其余正文只在原文中保留"}));
    }
    if blocks.is_empty() {
        blocks.push(json!({
            "id": "blk-empty-1",
            "sectionId": sections_out.first().and_then(|section| section["id"].as_str()).unwrap_or("sec-0"),
            "kind": "prose",
            "claimIds": claims.first().and_then(|claim| claim["id"].as_str()).unwrap_or("cl-0"),
            "levels": ["brief", "core", "deep"],
            "fallback": "此修订没有可投影的正文段落。",
            "props": { "body": "此修订没有可投影的正文段落。" },
        }));
        degradations.push(json!({"kind": "empty_projection", "reason": "修订没有可投影的正文段落，已保留说明"}));
    }

    let chart_bound_claims: Vec<String> = {
        let evidence_backed: Vec<String> = claims
            .iter()
            .filter(|claim| claim["evidenceIds"].as_array().is_some_and(|values| !values.is_empty()))
            .filter_map(|claim| claim["id"].as_str().map(str::to_owned))
            .take(30)
            .collect();
        if evidence_backed.is_empty() {
            claims.iter().filter_map(|claim| claim["id"].as_str().map(str::to_owned)).take(1).collect()
        } else {
            evidence_backed
        }
    };
    let mut components: Vec<Value> = Vec::new();
    if let Some(chart_id) = chart_artifact_id.map(str::trim).filter(|value| !value.is_empty()) {
        let binding = chart_component(db, &notebook_id, chart_id, &chart_bound_claims)?;
        if let Some(degradation) = binding.degradation {
            degradations.push(degradation);
        }
        if let Some(mut component) = binding.component {
            if let Some(section_id) = sections_out.first().and_then(|section| section["id"].as_str()) {
                component["sectionId"] = json!(section_id);
            }
            components.push(component);
        }
    }

    let article = json!({
        "schemaVersion": SCHEMA_VERSION,
        "articleId": artifact_id,
        "revision": { "id": revision_id, "number": revision_number },
        "title": title,
        "evidence": spec_evidence,
        "claims": claims,
        "blocks": blocks,
    });

    let mut levels = serde_json::Map::new();
    for level in LEVELS {
        let mut ids: Vec<Value> = Vec::new();
        for block in &article["blocks"].as_array().cloned().unwrap_or_default() {
            if block["levels"].as_array().is_some_and(|values| values.iter().any(|value| value.as_str() == Some(level))) {
                ids.push(block["id"].clone());
            }
        }
        for component in &components {
            if component["levels"].as_array().is_some_and(|values| values.iter().any(|value| value.as_str() == Some(level))) {
                ids.push(component["id"].clone());
            }
        }
        levels.insert(level.to_owned(), Value::Array(ids));
    }
    let selected = level.map(|level| {
        json!({
            "level": level,
            "blockIds": levels.get(level).cloned().unwrap_or(Value::Array(Vec::new())),
        })
    });
    let spec_digest = crate::retrieval::hash(&serde_json::to_string(&article).unwrap_or_default());
    let claim_count = article["claims"].as_array().map(Vec::len).unwrap_or(0);
    let block_count = article["blocks"].as_array().map(Vec::len).unwrap_or(0);
    let evidence_count = article["evidence"].as_array().map(Vec::len).unwrap_or(0);
    let component_count = components.len();
    let stored_layer_sections = sections_out
        .iter()
        .filter(|section| section["layersSource"].as_str() == Some("stored"))
        .count();
    let missing_layer_sections = sections_out.len().saturating_sub(stored_layer_sections);

    Ok(json!({
        "schemaVersion": SCHEMA_VERSION,
        "artifact_id": artifact["id"],
        "revision_id": revision["id"],
        "level": level,
        "selected": selected.unwrap_or(Value::Null),
        "article": article,
        "components": components,
        "levels": Value::Object(levels),
        "sections": sections_out,
        "layerProjection": {
            "storedSections": stored_layer_sections,
            "missingSections": missing_layer_sections,
            "selectedLevel": level,
        },
        "anchors": anchors,
        "validation": {
            "contract": SCHEMA_VERSION,
            "ok": degradations.is_empty() && claim_count > 0 && block_count > 0,
            "refusals": [],
            "degradations": degradations,
            "spec_digest": spec_digest,
            "counts": {
                "claims": claim_count,
                "blocks": block_count,
                "components": component_count,
                "evidence": evidence_count,
            },
        },
        "provenance": {
            "artifact_id": artifact["id"],
            "revision_id": revision["id"],
            "revision_number": revision_number,
            "spec_digest": spec_digest,
            "render": "static",
            "script": false,
            "network": false,
        },
    }))
}

/// Validate a restricted preview draft. Known components are re-checked against
/// this revision's claims; unknown ones degrade to their static fallback text,
/// orphan claim references and missing caveats are refused. The answer always
/// carries a safe rendering built from the same renderer as the export.
pub(crate) fn validate_preview(view: &Value, body: &Value) -> Result<Value> {
    let level = body["level"].as_str().unwrap_or("core");
    if !LEVELS.contains(&level) {
        return Err(ApiError::validation("阅读深度必须为 brief、core 或 deep"));
    }
    let mut claims: Vec<Value> = view["article"]["claims"].as_array().cloned().unwrap_or_default();
    let mut dispositions: Vec<Value> = Vec::new();
    let mut claim_ids: HashSet<String> = claims.iter().filter_map(|claim| claim["id"].as_str().map(str::to_owned)).collect();
    let mut caveat_missing: HashSet<String> = HashSet::new();

    for draft in body["claims"].as_array().map(Vec::as_slice).unwrap_or(&[]).iter().take(MAX_PREVIEW_CLAIMS) {
        let id = draft["id"].as_str().unwrap_or_default().to_owned();
        if !valid_id(&id) || claim_ids.contains(&id) {
            dispositions.push(json!({"claimId": id, "action": "refused", "reason": "草稿主张 ID 无效或与修订内主张冲突"}));
            continue;
        }
        let statement = draft["statement"].as_str().unwrap_or_default().trim();
        if statement.is_empty() || statement.chars().count() > MAX_STATEMENT {
            dispositions.push(json!({"claimId": id, "action": "refused", "reason": "草稿主张缺少陈述或超过长度上限"}));
            continue;
        }
        let claim_type = draft["type"].as_str().unwrap_or("inference");
        if !CLAIM_TYPES.contains(&claim_type) {
            dispositions.push(json!({"claimId": id, "action": "refused", "reason": "草稿主张的归属类型不在契约目录内"}));
            continue;
        }
        let known_evidence: HashSet<String> = view["article"]["evidence"]
            .as_array()
            .map(|items| items.iter().filter_map(|item| item["id"].as_str().map(str::to_owned)).collect())
            .unwrap_or_default();
        let evidence_ids: Vec<String> = draft["evidenceIds"]
            .as_array()
            .map(|items| items.iter().filter_map(|value| value.as_str().map(str::to_owned)).collect())
            .unwrap_or_default();
        if evidence_ids.iter().any(|id| !known_evidence.contains(id)) {
            dispositions.push(json!({"claimId": id, "action": "refused", "reason": "草稿主张引用了本修订不存在的证据"}));
            continue;
        }
        let qualification = draft["qualification"].as_str().unwrap_or_default().trim();
        let mut claim = draft.clone();
        if qualification.is_empty() || qualification.chars().count() > MAX_QUALIFICATION {
            caveat_missing.insert(id.clone());
            claim["qualification"] = json!(MISSING_CAVEAT_TEXT);
            claim["caveatMissing"] = json!(true);
            dispositions.push(json!({"claimId": id, "action": "degraded", "reason": "缺少限定说明（caveat），不作为受支持事实呈现"}));
        } else {
            dispositions.push(json!({"claimId": id, "action": "rendered"}));
        }
        claim_ids.insert(id);
        claims.push(claim);
    }

    let first_section = view["sections"]
        .as_array()
        .and_then(|sections| sections.first())
        .and_then(|section| section["id"].as_str())
        .unwrap_or("sec-preview")
        .to_owned();
    let mut components: Vec<Value> = Vec::new();
    for raw in body["components"].as_array().map(Vec::as_slice).unwrap_or(&[]).iter().take(MAX_PREVIEW_COMPONENTS) {
        let block_id = raw["id"].as_str().unwrap_or_default().to_owned();
        if !valid_id(&block_id) {
            dispositions.push(json!({"blockId": block_id, "action": "refused", "reason": "组件 ID 无效"}));
            continue;
        }
        let source_kind = raw["kind"].as_str().unwrap_or_default().to_owned();
        let fallback = raw["fallback"].as_str().unwrap_or_default().trim();
        let fallback = if fallback.is_empty() { "该组件缺少静态回退文本，已省略。" } else { fallback };
        let component_claims: Vec<String> = raw["claimIds"]
            .as_array()
            .map(|items| items.iter().filter_map(|value| value.as_str().map(str::to_owned)).collect())
            .unwrap_or_default();
        if component_claims.is_empty() {
            dispositions.push(json!({"blockId": block_id, "kind": source_kind, "action": "refused", "reason": "组件没有绑定任何主张（孤立组件）"}));
            continue;
        }
        if let Some(missing) = component_claims.iter().find(|id| !claim_ids.contains(*id)) {
            dispositions.push(json!({"blockId": block_id, "kind": source_kind, "action": "refused", "reason": format!("引用了不存在的主张 {missing}（孤立 claim 引用）")}));
            continue;
        }
        if component_claims.iter().any(|id| caveat_missing.contains(id)) {
            dispositions.push(json!({
                "blockId": block_id,
                "kind": source_kind,
                "action": "refused",
                "missingCaveat": true,
                "reason": "引用的主张缺少限定说明（caveat），已拒绝此组件",
            }));
            continue;
        }
        let mut action = "rendered";
        let mut output_kind = source_kind.clone();
        let mut reason = String::new();
        let props = raw["props"].clone();
        match source_kind.as_str() {
            "prose" => {
                if props["body"].as_str().is_none_or(|value| value.trim().is_empty()) {
                    action = "refused";
                    reason = "prose 组件缺少正文".to_owned();
                }
            }
            "foldDemo" => {
                let devices = props["devices"].as_u64().unwrap_or(0);
                let folds = props["folds"].as_u64().unwrap_or(0);
                let records = props["recordsPerDevice"].as_u64().unwrap_or(0);
                if !(2..=40).contains(&devices) || !(2..=20).contains(&folds) || !(2..=20).contains(&records) {
                    action = "refused";
                    reason = "foldDemo 参数越界".to_owned();
                } else if props["predictor"].as_str() != Some("memorizeElseNegative/v1") {
                    action = "refused";
                    reason = "foldDemo 只允许固定预测器 memorizeElseNegative/v1".to_owned();
                }
            }
            "selfCheck" => {
                let options = props["options"].as_array().cloned().unwrap_or_default();
                let correct = props["correctIndex"].as_u64();
                if props["prompt"].as_str().is_none_or(|value| value.trim().is_empty())
                    || !(2..=5).contains(&options.len())
                    || correct.is_none_or(|index| index as usize >= options.len())
                {
                    action = "refused";
                    reason = "selfCheck 选项或答案下标越界".to_owned();
                }
            }
            "chart" => {
                let table_ok = props["table"]["columns"].as_array().is_some_and(|columns| !columns.is_empty())
                    && props["table"]["rows"].as_array().is_some();
                let provenance_ok = ["artifactId", "analysisId", "inputDigest"]
                    .iter()
                    .all(|key| props["provenance"][key].as_str().is_some_and(|value| !value.trim().is_empty()));
                if !(table_ok && provenance_ok) {
                    action = "degraded";
                    output_kind = "prose".to_owned();
                    reason = "图表缺少原表或出处，已静态降级为文本".to_owned();
                }
            }
            "table" => {
                if props["columns"].as_array().is_none_or(|columns| columns.is_empty()) || props["rows"].as_array().is_none() {
                    action = "refused";
                    reason = "表格组件缺少行列".to_owned();
                }
            }
            "term" | "derivation" => {
                let text_ok = props["text"].as_str().is_some_and(|value| !value.trim().is_empty())
                    || props["body"].as_str().is_some_and(|value| !value.trim().is_empty());
                if !text_ok {
                    action = "degraded";
                    output_kind = "prose".to_owned();
                    reason = "术语/推导缺少文本，已静态降级为回退文字".to_owned();
                }
            }
            _ => {
                action = "degraded";
                output_kind = "prose".to_owned();
                reason = "未知组件，已静态降级为文本".to_owned();
            }
        }
        if action == "refused" {
            dispositions.push(json!({"blockId": block_id, "kind": source_kind, "action": "refused", "reason": reason}));
            continue;
        }
        let degraded = action == "degraded";
        components.push(json!({
            "id": block_id,
            "kind": output_kind,
            "sourceKind": source_kind,
            "sectionId": raw["sectionId"].as_str().unwrap_or(&first_section),
            "claimIds": component_claims,
            "levels": raw["levels"].clone(),
            "fallback": truncate(fallback, MAX_FALLBACK),
            "status": if degraded { "degraded" } else { "rendered" },
            "reason": if degraded { json!(reason) } else { Value::Null },
            "props": if degraded { json!({"body": fallback}) } else { props },
        }));
        dispositions.push(json!({"blockId": block_id, "kind": source_kind, "action": action, "outputKind": output_kind, "reason": reason}));
    }

    let html = super::export::render_preview(view, level, &claims, &components, &dispositions);
    let ok = dispositions.iter().all(|item| item["action"].as_str() == Some("rendered"));
    let degraded = dispositions.iter().filter(|item| item["action"].as_str() == Some("degraded")).count();
    let refused = dispositions.iter().filter(|item| item["action"].as_str() == Some("refused")).count();
    Ok(json!({
        "schemaVersion": SCHEMA_VERSION,
        "ok": ok,
        "level": level,
        "dispositions": dispositions,
        "html": html,
        "stats": {
            "rendered": dispositions.len().saturating_sub(degraded + refused),
            "degraded": degraded,
            "refused": refused,
        },
    }))
}
