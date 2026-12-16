//! R3-T18 split: the two download formats of one revision (Markdown with its
//! evidence header, self-contained HTML) and the generation manifest they carry.
use super::load_artifact_detail;
use crate::{AppState, Result};
use axum::{
    Json,
    extract::{Path, State},
};
use serde_json::{Value, json};
use std::collections::HashSet;

pub(super) async fn export_markdown(
    State(state): State<AppState>,
    Path(artifact_id): Path<String>,
) -> Result<Json<Value>> {
    export_markdown_for(state, artifact_id, None).await
}

/// The same export pinned to one revision: what the user was reading when the
/// download started, not the head that may move while they read.
pub(super) async fn export_markdown_revision(
    State(state): State<AppState>,
    Path((artifact_id, revision_id)): Path<(String, String)>,
) -> Result<Json<Value>> {
    export_markdown_for(state, artifact_id, Some(revision_id)).await
}

async fn export_markdown_for(
    state: AppState,
    artifact_id: String,
    revision_id: Option<String>,
) -> Result<Json<Value>> {
    let result = state
        .db_read(move |db| {
            let detail = load_artifact_detail(db, &artifact_id, revision_id.as_deref())?;
            let title = detail["revision"]["title"].as_str().unwrap_or("未命名作品");
            let rev_num = detail["revision"]["revision_number"].as_i64().unwrap_or(1);
            let kind = detail["artifact"]["kind"].as_str().unwrap_or("report");
            let mut md = format!("# {title}\n\n");
            let mut all_evidence: Vec<&Value> = Vec::new();
            if let Some(sections) = detail["sections"].as_array() {
                for sec in sections {
                    let sid = sec["id"].as_str().unwrap_or_default();
                    let heading = sec["heading"].as_str().unwrap_or("小节");
                    let body = sec["body"].as_str().unwrap_or_default();
                    md.push_str(&format!("<!-- artifact:section id=\"{sid}\" -->\n"));
                    md.push_str(&format!("## {heading}\n\n{body}\n\n"));
                    if let Some(evs) = sec["evidence"].as_array() {
                        for ev in evs {
                            all_evidence.push(ev);
                        }
                    }
                }
            }
            if !all_evidence.is_empty() {
                md.push_str("---\n## 引用来源\n\n");
                let mut seen_labels = HashSet::new();
                for ev in &all_evidence {
                    let label = ev["label"].as_u64().unwrap_or(0);
                    let src_title = ev["source_title"].as_str().unwrap_or("未知资料");
                    let page_str = ev["page"]
                        .as_i64()
                        .map(|p| format!("，第 {p} 页"))
                        .unwrap_or_default();
                    if seen_labels.insert(label) {
                        md.push_str(&format!("- [{label}] {src_title}{page_str}\n"));
                    }
                    let eid = ev["evidence_id"].as_str().unwrap_or_default();
                    let sid = ev["section_id"].as_str().unwrap_or_default();
                    let hash = ev["content_hash"].as_str().unwrap_or_default();
                    let source_id = ev["source_id"].as_str().unwrap_or_default();
                    let chunk_id = ev["chunk_id"].as_str().unwrap_or_default();
                    md.push_str(&format!(
                        "<!-- artifact:evidence id=\"{eid}\" section=\"{sid}\" label=\"{label}\" hash=\"{hash}\" source_id=\"{source_id}\" chunk_id=\"{chunk_id}\" -->\n"
                    ));
                }
            }
            md.push_str("\n---\n## 生成清单\n\n");
            for (key, value) in manifest_rows(&detail, "Markdown") {
                md.push_str(&format!("- {key}：{value}\n"));
            }
            Ok(json!({
                "artifact_id": artifact_id,
                "kind": kind,
                "revision_id": detail["revision"]["id"],
                "revision_number": rev_num,
                "title": title,
                "markdown": md,
            }))
        })
        .await?;
    Ok(Json(result))
}

/// The generation record both export formats carry, so the same revision can be
/// handed to another tool with where it came from and how many sources it rests on.
fn manifest_rows(detail: &Value, format: &str) -> Vec<(String, String)> {
    let revision = &detail["revision"];
    let origin = match revision["origin"].as_str() {
        Some("generated") => "模型生成",
        Some("manual_edit") => "人工修订",
        Some("restored") => "恢复旧版",
        Some("imported_markdown") => "Markdown 导入",
        Some(other) => other,
        None => "未记录",
    };
    let mut labels = std::collections::HashSet::new();
    if let Some(sections) = detail["sections"].as_array() {
        for section in sections {
            if let Some(evidence) = section["evidence"].as_array() {
                for item in evidence {
                    labels.insert(item["label"].as_u64().unwrap_or(0));
                }
            }
        }
    }
    vec![
        ("作品版本".to_owned(), format!("第 {} 版", revision["revision_number"].as_i64().unwrap_or(1))),
        ("修订标识".to_owned(), revision["id"].as_str().unwrap_or("未记录").to_owned()),
        ("作品类型".to_owned(), detail["artifact"]["kind"].as_str().unwrap_or("report").to_owned()),
        ("修订来源".to_owned(), origin.to_owned()),
        ("生成模型".to_owned(), revision["model_name"].as_str().unwrap_or("未记录").to_owned()),
        ("模板提示哈希".to_owned(), revision["template_prompt_hash"].as_str().unwrap_or("未记录").to_owned()),
        ("生成时间".to_owned(), revision["created_at"].as_str().unwrap_or("").to_owned()),
        ("引用来源数".to_owned(), labels.len().to_string()),
        ("导出格式".to_owned(), format.to_owned()),
    ]
}

fn html_escape(text: &str) -> String {
    text.chars()
        .map(|character| match character {
            '&' => "&amp;".to_owned(),
            '<' => "&lt;".to_owned(),
            '>' => "&gt;".to_owned(),
            '"' => "&quot;".to_owned(),
            '\'' => "&#39;".to_owned(),
            other => other.to_string(),
        })
        .collect()
}

/// The same revision as the Markdown export, in a standalone HTML document:
/// sections, the sources they rest on and the generation manifest. Every value
/// is escaped; section bodies keep their line breaks without being rendered as
/// HTML, so a body that contains markup stays text.
pub(super) async fn export_html(
    State(state): State<AppState>,
    Path(artifact_id): Path<String>,
) -> Result<Json<Value>> {
    export_html_for(state, artifact_id, None).await
}

pub(super) async fn export_html_revision(
    State(state): State<AppState>,
    Path((artifact_id, revision_id)): Path<(String, String)>,
) -> Result<Json<Value>> {
    export_html_for(state, artifact_id, Some(revision_id)).await
}

async fn export_html_for(
    state: AppState,
    artifact_id: String,
    revision_id: Option<String>,
) -> Result<Json<Value>> {
    let result = state
        .db_read(move |db| {
            let detail = load_artifact_detail(db, &artifact_id, revision_id.as_deref())?;
            let title = detail["revision"]["title"].as_str().unwrap_or("未命名作品");
            let rev_num = detail["revision"]["revision_number"].as_i64().unwrap_or(1);
            let kind = detail["artifact"]["kind"].as_str().unwrap_or("report");
            let generated = detail["revision"]["created_at"].as_str().unwrap_or("");
            let mut html = String::new();
            html.push_str("<!DOCTYPE html>\n<html lang=\"zh\">\n<head>\n<meta charset=\"utf-8\">\n");
            html.push_str(&format!("<title>{}</title>\n", html_escape(title)));
            html.push_str("<style>body{font-family:system-ui,'Microsoft YaHei',sans-serif;max-width:760px;margin:40px auto;padding:0 20px;line-height:1.8;color:#263a32}h2{margin-top:28px}.meta,.manifest{color:#7c8a79;font-size:13px}.body{white-space:pre-wrap}</style>\n</head>\n<body>\n");
            html.push_str(&format!("<h1>{}</h1>\n", html_escape(title)));
            html.push_str(&format!(
                "<p class=\"meta\">{} · 第 {} 版 · 生成于 {}</p>\n",
                html_escape(kind),
                rev_num,
                html_escape(generated)
            ));
            if let Some(sections) = detail["sections"].as_array() {
                for section in sections {
                    let id = section["id"].as_str().unwrap_or_default();
                    let heading = section["heading"].as_str().unwrap_or("小节");
                    let body = section["body"].as_str().unwrap_or_default();
                    html.push_str(&format!(
                        "<section id=\"section-{}\">\n<h2>{}</h2>\n<p class=\"body\">{}</p>\n</section>\n",
                        html_escape(id),
                        html_escape(heading),
                        html_escape(body)
                    ));
                }
            }
            let mut labels = std::collections::HashSet::new();
            let mut sources = Vec::new();
            if let Some(sections) = detail["sections"].as_array() {
                for section in sections {
                    if let Some(evidence) = section["evidence"].as_array() {
                        for item in evidence {
                            if labels.insert(item["label"].as_u64().unwrap_or(0)) {
                                sources.push(item);
                            }
                        }
                    }
                }
            }
            if !sources.is_empty() {
                html.push_str("<h2>引用来源</h2>\n<ul>\n");
                for item in &sources {
                    let label = item["label"].as_u64().unwrap_or(0);
                    let source_title = item["source_title"].as_str().unwrap_or("未知资料");
                    let page = item["page"].as_i64().map(|page| format!("，第 {page} 页")).unwrap_or_default();
                    html.push_str(&format!("<li>[{label}] {}{}</li>\n", html_escape(source_title), html_escape(&page)));
                }
                html.push_str("</ul>\n");
            }
            html.push_str("<h2>生成清单</h2>\n<ul class=\"manifest\">\n");
            for (key, value) in manifest_rows(&detail, "HTML") {
                html.push_str(&format!("<li>{}</li>\n", html_escape(&format!("{key}：{value}"))));
            }
            html.push_str("</ul>\n</body>\n</html>\n");
            Ok(json!({
                "artifact_id": artifact_id,
                "kind": kind,
                "revision_id": detail["revision"]["id"],
                "revision_number": rev_num,
                "title": title,
                "media_type": "text/html;charset=utf-8",
                "html": html,
            }))
        })
        .await?;
    Ok(Json(result))
}

