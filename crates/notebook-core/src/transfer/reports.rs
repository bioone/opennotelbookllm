//! Validate v22 report snapshots before anything becomes visible in the
//! destination notebook. Legacy reports can omit newer evaluation metadata.
use crate::{ApiError, Result, retrieval};
use serde_json::{Value, json};
use std::collections::HashSet;

fn invalid() -> ApiError {
    ApiError::validation("导入文件含无效的报告正文或引用")
}

fn array(value: &Value) -> Result<&[Value]> {
    value.as_array().map(Vec::as_slice).ok_or_else(invalid)
}

fn text(value: &Value) -> Result<&str> {
    value
        .as_str()
        .filter(|s| !s.trim().is_empty())
        .ok_or_else(invalid)
}

fn optional_string(value: &Value) -> bool {
    value.is_null() || value.is_string()
}

fn validate_completed(report: &Value) -> Result<()> {
    let blocks = array(&report["blocks"])?;
    let gaps = array(&report["unresolved"])?;
    if (blocks.is_empty() && gaps.is_empty())
        || !report["model"].is_object()
        || !optional_string(&report["model"]["chat_model"])
    {
        return Err(invalid());
    }
    // Reference numbers can be sparse when some material exceeded the model
    // budget. The excerpt digest is optional; older hashes cover the full text.
    let mut refs = HashSet::new();
    for item in array(&report["evidence"])? {
        let number = item["ref"]
            .as_u64()
            .filter(|&n| n > 0)
            .ok_or_else(invalid)?;
        let excerpt = text(&item["excerpt"])?;
        if !refs.insert(number)
            || !matches!(
                text(&item["kind"])?,
                "library" | "source" | "note" | "insight" | "web"
            )
            || !optional_string(&item["title"])
            || !optional_string(&item["source_title"])
            || !optional_string(&item["url"])
            || item
                .get("excerpt_hash")
                .is_some_and(|hash| *hash != retrieval::hash(excerpt))
        {
            return Err(invalid());
        }
        if item["kind"] == "web" {
            text(&item["url"])?;
        }
    }
    for block in blocks {
        text(&block["text"])?;
        let citations = array(&block["citations"])?;
        if citations.is_empty()
            || citations
                .iter()
                .any(|v| !v.as_u64().is_some_and(|n| refs.contains(&n)))
        {
            return Err(invalid());
        }
    }
    for gap in gaps {
        if !matches!(text(&gap["kind"])?, "excluded" | "unsupported") {
            return Err(invalid());
        }
        text(&gap["text"])?;
    }
    for round in array(&report["rounds"])? {
        round["round"]
            .as_u64()
            .filter(|&n| n > 0)
            .ok_or_else(invalid)?;
        text(&round["query"])?;
        for hit in array(&round["found"])? {
            text(&hit["url"])?;
            if !hit["title"].is_string() || !hit["readable"].is_boolean() {
                return Err(invalid());
            }
        }
    }
    Ok(())
}

pub(super) fn snapshot(item: &Value) -> Result<(Value, &str, Option<&str>)> {
    let raw = item["report_json"].as_str().ok_or_else(invalid)?;
    let mut report: Value = serde_json::from_str(raw).map_err(|_| invalid())?;
    if !report.is_object() {
        return Err(invalid());
    }
    let status = match item.get("status") {
        None => "completed",
        Some(value) => text(value)?,
    };
    let error = item["error"].as_str();
    let (status, error) = match status {
        "completed" => {
            validate_completed(&report)?;
            (status, error)
        }
        // A transfer carries no running task. Never display an imported
        // snapshot as active or replay a model request on the user's behalf.
        "running" => ("interrupted", Some("导出时研究尚未完成，导入后未自动重试")),
        "failed" | "interrupted" => (status, error),
        _ => return Err(ApiError::validation("导入文件含未知的报告状态")),
    };
    report["access"] = json!("snapshot_only");
    Ok((report, status, error))
}
