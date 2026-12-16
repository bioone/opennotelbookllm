//! Static rendering of an ArticleSpec/v1 view.
//!
//! One renderer serves both the pinned offline document and the restricted
//! preview. Everything is escaped text, the page carries the same strict CSP as
//! the interactive artifacts (`default-src 'none'`, no script, no fetch), and
//! every claim keeps a stable `id`/`href` anchor pair so a reader can fold a
//! level, open a derivation and return to the citation. Depth only filters
//! blocks and components; the claim and evidence projection is never filtered.
//! When a revision stores optional per-section layered explanations, the
//! selected level renders its own explanation beside the identical facts, and
//! an old revision without them says so instead of inventing layer text.

use serde_json::Value;
use std::collections::{HashMap, HashSet};

fn escape(text: &str) -> String {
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

fn cell(value: &Value) -> String {
    match value {
        Value::String(text) => text.clone(),
        Value::Null => String::new(),
        other => other.to_string(),
    }
}

fn included(item: &Value, level: Option<&str>) -> bool {
    let Some(level) = level else { return true };
    item["levels"]
        .as_array()
        .is_none_or(|levels| levels.iter().any(|value| value.as_str() == Some(level)))
}

fn first_claim(claim_ids: &Value) -> String {
    claim_ids
        .as_array()
        .and_then(|ids| ids.first())
        .and_then(Value::as_str)
        .unwrap_or_default()
        .to_owned()
}

fn evidence_uuid(alias_evidence: &HashMap<String, String>, alias: &str) -> String {
    alias_evidence.get(alias).cloned().unwrap_or_else(|| format!("alias-{alias}"))
}

fn table_html(columns: &Value, rows: &Value) -> String {
    let head = columns
        .as_array()
        .map(|columns| {
            columns
                .iter()
                .map(|column| format!("<th scope=\"col\">{}</th>", escape(&cell(column))))
                .collect::<String>()
        })
        .unwrap_or_default();
    let body = rows
        .as_array()
        .map(|rows| {
            rows.iter()
                .map(|row| {
                    let cells = row
                        .as_array()
                        .map(|cells| {
                            cells
                                .iter()
                                .map(|value| format!("<td>{}</td>", escape(&cell(value))))
                                .collect::<String>()
                        })
                        .unwrap_or_default();
                    format!("<tr>{cells}</tr>")
                })
                .collect::<String>()
        })
        .unwrap_or_default();
    format!("<table><thead><tr>{head}</tr></thead><tbody>{body}</tbody></table>")
}

fn chart_svg(component: &Value) -> String {
    let series = &component["props"]["series"];
    if series.is_null() {
        return String::new();
    }
    match crate::interactive::read_series(&serde_json::json!({ "series_v2": series })) {
        Some(series) => crate::interactive::chart_svg(&series),
        None => String::new(),
    }
}

fn claim_html(claim: &Value, alias_evidence: &HashMap<String, String>, output: &mut String) {
    let claim_id = claim["id"].as_str().unwrap_or_default();
    let claim_type = claim["type"].as_str().unwrap_or("inference");
    let type_label = match claim_type {
        "reported" => "资料报告",
        "author" => "作者解释",
        "inference" => "综合推断",
        "reader" => "读者观点",
        "demonstration" => "教学构造",
        other => other,
    };
    let missing_caveat = claim["caveatMissing"].as_bool() == Some(true);
    let verification_status = claim["verificationStatus"].as_str().unwrap_or("supported");
    let verification_reason = claim["verificationReason"].as_str().unwrap_or_default();
    output.push_str(&format!(
        "<article class=\"claim\" id=\"claim-{}\" data-claim-id=\"{}\" data-claim-type=\"{}\" data-verification=\"{}\"{}>",
        escape(claim_id),
        escape(claim_id),
        escape(claim_type),
        escape(verification_status),
        if missing_caveat { " data-missing-caveat=\"true\"" } else { "" },
    ));
    output.push_str(&format!(
        "<p class=\"statement\">{}</p>",
        escape(claim["statement"].as_str().unwrap_or_default())
    ));
    output.push_str(&format!(
        "<p class=\"qualification\"><span class=\"qualification-label\">限定</span>{}</p>",
        escape(claim["qualification"].as_str().unwrap_or_default())
    ));
    if verification_status == "needs_review" {
        let note = if verification_reason.trim().is_empty() {
            "该主张未通过核实，保持待核实状态"
        } else {
            verification_reason
        };
        output.push_str(&format!(
            "<p class=\"verification\" data-verification=\"needs_review\"><span class=\"verification-label\">待核实</span>{}</p>",
            escape(note)
        ));
        // The cited original stays in the offline file too: a warning without
        // the source's own value cannot be checked once the app is closed.
        for excerpt in claim["verificationOriginal"].as_array().into_iter().flatten() {
            if let Some(text) = excerpt.as_str()
                && !text.trim().is_empty()
            {
                output.push_str(&format!(
                    "<p class=\"verification-original\"><span class=\"verification-label\">原文</span>{}</p>",
                    escape(text)
                ));
            }
        }
    }
    let mut links = String::new();
    if let Some(evidence_ids) = claim["evidenceIds"].as_array() {
        for (index, alias) in evidence_ids.iter().filter_map(Value::as_str).enumerate() {
            let uuid = evidence_uuid(alias_evidence, alias);
            links.push_str(&format!(
                " <a href=\"#evidence-{}\">[{}]</a>",
                escape(&uuid),
                index + 1
            ));
        }
    }
    if links.is_empty() {
        links.push_str(" 未标注引用");
    }
    output.push_str(&format!(
        "<p class=\"attribution\">归属：{type_label} · 证据：{links}</p>"
    ));
    if missing_caveat {
        output.push_str(
            "<p class=\"caveat-missing\" data-missing-caveat=\"true\">缺少限定说明（caveat），该断言不作为受支持事实呈现。</p>",
        );
    }
    output.push_str("</article>");
}

fn component_html(component: &Value, output: &mut String) {
    let component_id = component["id"].as_str().unwrap_or_default();
    let kind = component["kind"].as_str().unwrap_or("prose");
    let source_kind = component["sourceKind"].as_str().unwrap_or(kind);
    let status = component["status"].as_str().unwrap_or("rendered");
    let claim_back = first_claim(&component["claimIds"]);
    let back_link = if claim_back.is_empty() {
        String::new()
    } else {
        format!("<a href=\"#claim-{}\">回到引用主张</a> · ", escape(&claim_back))
    };
    match kind {
        "chart" => {
            let columns = component["props"]["table"]["columns"].clone();
            let rows = component["props"]["table"]["rows"].clone();
            let provenance = &component["props"]["provenance"];
            let artifact_id = provenance["artifactId"].as_str().unwrap_or("未记录");
            let analysis_id = provenance["analysisId"].as_str().unwrap_or("未记录");
            let digest = provenance["inputDigest"].as_str().unwrap_or("");
            let digest_short = if digest.chars().count() > 12 {
                format!("{}…", digest.chars().take(12).collect::<String>())
            } else {
                digest.to_owned()
            };
            if status == "rendered" && component["render"].as_str() == Some("chart") {
                output.push_str(&format!(
                    "<figure class=\"component chart\" id=\"{}\" data-component-id=\"{}\" data-component-kind=\"chart\" data-component-status=\"rendered\">",
                    escape(component_id),
                    escape(component_id)
                ));
                output.push_str(&format!(
                    "<figcaption>图表 · {back_link}出处：成果 <code>{}</code> · 分析 <code>{}</code> · 输入摘要 <code>{}</code></figcaption>",
                    escape(artifact_id),
                    escape(analysis_id),
                    escape(&digest_short)
                ));
                output.push_str(&chart_svg(component));
                output.push_str(&format!(
                    "<details><summary>原始数据表（与图同源）</summary>{}</details></figure>",
                    table_html(&columns, &rows)
                ));
            } else {
                let reason = component["reason"].as_str().unwrap_or("图表不可用，已按保守策略降级");
                output.push_str(&format!(
                    "<figure class=\"component chart degraded\" id=\"{}\" data-component-id=\"{}\" data-component-kind=\"chart\" data-component-status=\"degraded\">",
                    escape(component_id),
                    escape(component_id)
                ));
                output.push_str(&format!(
                    "<figcaption>{back_link}{} · 出处：成果 <code>{}</code> · 输入摘要 <code>{}</code></figcaption>",
                    escape(reason),
                    escape(artifact_id),
                    escape(&digest_short)
                ));
                if component["render"].as_str() == Some("table") && rows.as_array().is_some_and(|rows| !rows.is_empty()) {
                    output.push_str(&table_html(&columns, &rows));
                } else {
                    output.push_str(&format!(
                        "<p class=\"fallback\">{}</p>",
                        escape(component["fallback"].as_str().unwrap_or_default())
                    ));
                }
                output.push_str("</figure>");
            }
        }
        "table" => {
            output.push_str(&format!(
                "<figure class=\"component table\" id=\"{}\" data-component-id=\"{}\" data-component-kind=\"table\">",
                escape(component_id),
                escape(component_id)
            ));
            output.push_str(&format!("<figcaption>{back_link}数据表</figcaption>"));
            output.push_str(&table_html(&component["props"]["columns"], &component["props"]["rows"]));
            output.push_str("</figure>");
        }
        "term" | "derivation" => {
            let label = if kind == "term" { "术语" } else { "推导" };
            let text = component["props"]["text"]
                .as_str()
                .or_else(|| component["props"]["body"].as_str())
                .unwrap_or_default();
            output.push_str(&format!(
                "<details class=\"component {}\" id=\"{}\" data-component-id=\"{}\" data-component-kind=\"{}\" data-component-status=\"{}\">",
                escape(source_kind),
                escape(component_id),
                escape(component_id),
                escape(kind),
                escape(status)
            ));
            output.push_str(&format!("<summary>{label}：{back_link}</summary>"));
            output.push_str(&format!("<div class=\"component-text\">{}</div>", escape(text)));
            output.push_str("</details>");
        }
        _ => {
            let body = component["props"]["body"]
                .as_str()
                .filter(|body| !body.trim().is_empty())
                .or_else(|| component["props"]["text"].as_str())
                .unwrap_or_else(|| component["fallback"].as_str().unwrap_or_default());
            output.push_str(&format!(
                "<div class=\"component static\" id=\"{}\" data-component-id=\"{}\" data-component-kind=\"{}\" data-component-status=\"{}\"{}>",
                escape(component_id),
                escape(component_id),
                escape(kind),
                escape(status),
                if status == "degraded" { " data-degraded=\"true\"" } else { "" },
            ));
            if !claim_back.is_empty() {
                output.push_str(&format!("<p class=\"block-back\">{back_link}</p>"));
            }
            output.push_str(&format!("<p>{}</p></div>", escape(body)));
        }
    }
}


fn layer_adds(level: &str) -> &'static str {
    match level {
        "brief" => "本层增加：先给结论，并标明适用条件与出处。",
        "core" => "本层增加：测量条件、证据行与因果联系，每行可回到原句。",
        _ => "本层增加：机制、反例、改动一个假设与自解提示；演示可跳过。",
    }
}

fn layer_heading(level: &str) -> &'static str {
    match level {
        "brief" => "速读 · 先看结论与条件",
        "core" => "精读 · 对照条件与证据",
        _ => "深读 · 机制、反例与迁移",
    }
}

fn layer_for<'a>(section: &'a Value, level: &str) -> Option<&'a Value> {
    let selected = &section["selectedLayer"];
    if selected["level"].as_str() == Some(level) {
        return Some(selected);
    }
    section["layers"].get(level).filter(|value| !value.is_null())
}

fn layer_key_html(label: &str, value: &str, class_name: &str, output: &mut String) {
    if value.trim().is_empty() {
        return;
    }
    output.push_str(&format!(
        "<p class=\"{class_name}\"><span class=\"layer-key\">{}</span>{}</p>",
        escape(label),
        escape(value)
    ));
}

fn layer_html(section: &Value, level: Option<&str>, output: &mut String) {
    let Some(level) = level else { return };
    let Some(layer) = layer_for(section, level) else {
        let message = if section["layersSource"].as_str() == Some("stored") {
            format!("本小节未保存{}层解释，保留原有正文与证据。", layer_heading(level).chars().take(2).collect::<String>())
        } else {
            "本修订未保存分层解释，保留原有正文与证据。".to_owned()
        };
        output.push_str(&format!(
            "<p class=\"layer-missing\" data-layer=\"missing\" data-layer-level=\"{}\">{}</p>",
            escape(level),
            escape(&message)
        ));
        return;
    };
    output.push_str(&format!(
        "<aside class=\"layer layer-{level}\" data-layer=\"{level}\" data-layer-source=\"stored\">",
        level = escape(level)
    ));
    output.push_str(&format!(
        "<h3>{}</h3><p class=\"layer-adds\">{}</p>",
        escape(layer_heading(level)),
        escape(layer_adds(level))
    ));
    if let Some(text) = layer["text"].as_str().filter(|text| !text.trim().is_empty()) {
        output.push_str(&format!("<p class=\"layer-text\">{}</p>", escape(text)));
    }
    match level {
        "brief" => {
            if let Some(condition) = layer["condition"].as_str() {
                layer_key_html("适用条件", condition, "layer-condition", output);
            }
            if let Some(provenance) = layer["provenance"].as_str() {
                layer_key_html("出处", provenance, "layer-provenance", output);
            }
        }
        "core" => {
            if let Some(rows) = layer["rows"].as_array().filter(|rows| !rows.is_empty()) {
                output.push_str("<table class=\"layer-rows\"><thead><tr><th scope=\"col\">条件 / 证据</th><th scope=\"col\">记录</th><th scope=\"col\">原句</th></tr></thead><tbody>");
                for row in rows {
                    let label = row["label"].as_str().unwrap_or("条件");
                    let value = row["value"].as_str().unwrap_or_default();
                    let link = row["claimId"].as_str().filter(|id| !id.trim().is_empty()).map(|claim_id| {
                        format!(
                            "<a href=\"#claim-{}\">回到原句</a>",
                            escape(claim_id)
                        )
                    }).unwrap_or_else(|| "<span class=\"muted\">未绑定原句</span>".to_owned());
                    output.push_str(&format!(
                        "<tr><th scope=\"row\">{}</th><td>{}</td><td>{}</td></tr>",
                        escape(label),
                        escape(value),
                        link
                    ));
                }
                output.push_str("</tbody></table>");
            }
            if let Some(link) = layer["link"].as_str() {
                layer_key_html("因果联系", link, "layer-link", output);
            }
        }
        _ => {
            if let Some(mechanism) = layer["mechanism"].as_str() {
                layer_key_html("机制", mechanism, "layer-mechanism", output);
            }
            let demonstration = [
                ("反例", layer["counterexample"].as_str().unwrap_or_default()),
                ("改动一个假设", layer["changedAssumption"].as_str().unwrap_or_default()),
                ("自己解释", layer["prompt"].as_str().unwrap_or_default()),
            ];
            if demonstration.iter().any(|(_, value)| !value.trim().is_empty()) {
                output.push_str("<details class=\"layer-demonstration\" data-demonstration=\"true\"><summary>演示与迁移练习（可跳过）</summary>");
                for (label, value) in demonstration {
                    layer_key_html(label, value, "layer-demo-item", output);
                }
                output.push_str("</details>");
            }
        }
    }
    output.push_str("</aside>");
}

fn render(
    view: &Value,
    level: Option<&str>,
    claims_override: Option<&[Value]>,
    components_override: Option<&[Value]>,
    dispositions: Option<&[Value]>,
) -> String {
    let article = &view["article"];
    let preview = dispositions.is_some();
    let title = article["title"].as_str().unwrap_or("未命名作品");
    let revision_number = article["revision"]["number"].as_i64().unwrap_or(1);
    let spec_digest = view["validation"]["spec_digest"].as_str().unwrap_or_default();
    let digest_short: String = spec_digest.chars().take(12).collect();
    let claims: Vec<Value> = match claims_override {
        Some(claims) => claims.to_vec(),
        None => article["claims"].as_array().cloned().unwrap_or_default(),
    };
    let sections: Vec<Value> = view["sections"].as_array().cloned().unwrap_or_default();
    let blocks: Vec<Value> = article["blocks"].as_array().cloned().unwrap_or_default();
    let components: Vec<Value> = match components_override {
        Some(components) => components.to_vec(),
        None => view["components"].as_array().cloned().unwrap_or_default(),
    };
    let evidence: Vec<Value> = article["evidence"].as_array().cloned().unwrap_or_default();
    let anchors: Vec<Value> = view["anchors"].as_array().cloned().unwrap_or_default();
    let mut alias_evidence: HashMap<String, String> = HashMap::new();
    let mut alias_claim: HashMap<String, String> = HashMap::new();
    for anchor in &anchors {
        if let (Some(alias), Some(evidence_id), Some(claim_id)) = (
            anchor["evidenceAlias"].as_str(),
            anchor["evidenceId"].as_str(),
            anchor["claimId"].as_str(),
        ) {
            alias_evidence.insert(alias.to_owned(), evidence_id.to_owned());
            alias_claim.entry(alias.to_owned()).or_insert_with(|| claim_id.to_owned());
        }
    }
    let claims_by_id: HashMap<String, &Value> = claims
        .iter()
        .filter_map(|claim| claim["id"].as_str().map(|id| (id.to_owned(), claim)))
        .collect();

    let mut html = String::new();
    html.push_str("<!DOCTYPE html><html lang=\"zh\"><head><meta charset=\"utf-8\">");
    html.push_str("<meta http-equiv=\"Content-Security-Policy\" content=\"default-src 'none'; style-src 'unsafe-inline'\">");
    html.push_str(&format!("<title>{}</title>", escape(title)));
    html.push_str(
        "<style>body{font-family:system-ui,'Microsoft YaHei',sans-serif;max-width:820px;margin:32px auto;padding:0 20px;line-height:1.8;color:#26322c}h2{margin-top:28px}.claim{border-left:3px solid #b9c6bc;padding:6px 14px;margin:14px 0;background:#f6f9f6}.statement{font-weight:600}.qualification,.attribution,.meta,.block-back{color:#6d7d72;font-size:13px}.qualification-label{font-weight:600;margin-right:6px}.verification-original{border-left:2px solid #b9c6bc;padding-left:8px}.component{border:1px solid #d7e0d8;border-radius:6px;padding:10px 14px;margin:14px 0}figcaption{color:#6d7d72;font-size:13px}table{border-collapse:collapse;margin-top:8px}th,td{border:1px solid #c8d2dc;padding:4px 8px;font-size:13px}th{background:#eef3f8}.evidence-item{margin:10px 0}blockquote{margin:6px 0 6px 12px;color:#4a5a50}.caveat-missing{color:#8a4b2c;font-size:13px}.dispositions{color:#4a5a50}.layer{border:1px solid #d7e0d8;border-left:4px solid #527d5a;border-radius:8px;padding:12px 16px;margin:16px 0;background:#f7faf5}.layer h3{margin:0 0 4px;font-size:16px}.layer-adds{color:#4a5a50;font-size:13px;margin:0 0 8px}.layer-text{font-size:16px;line-height:1.8;max-width:40em}.layer-condition,.layer-provenance,.layer-link,.layer-mechanism,.layer-demo-item{margin:6px 0;font-size:14px;line-height:1.75}.layer-key{font-weight:600;color:#34543e;margin-right:6px}.layer-rows{width:100%;border-collapse:collapse;margin:8px 0;table-layout:fixed}.layer-rows th,.layer-rows td{border:1px solid #c8d2dc;padding:6px 8px;text-align:left;font-size:14px;vertical-align:top;word-break:break-word}.layer-demonstration{border-top:1px dashed #b9c6bc;margin-top:10px;padding-top:8px}.layer-demonstration summary{cursor:pointer;color:#34543e;font-weight:600}.layer-missing{color:#6d7d72;font-size:13px;margin:8px 0}@media print{body{max-width:none;margin:0}details>summary{list-style:none}details:not([open])>*:not(summary){display:block!important}.claim{break-inside:avoid}.component{break-inside:avoid}}</style>");
    html.push_str("</head><body");
    if preview {
        html.push_str(" data-preview=\"true\"");
    }
    html.push('>');
    html.push_str("<main id=\"article\">");
    html.push_str(&format!(
        "<header class=\"article-head\"><h1>{}</h1><p class=\"meta\">第 {} 版 · ArticleSpec/v1 · 深度：{} · 摘要 <code>{}</code>…</p></header>",
        escape(title),
        revision_number,
        level.unwrap_or("全部"),
        escape(&digest_short),
    ));
    if let Some(dispositions) = dispositions {
        let flagged = dispositions
            .iter()
            .filter(|item| item["action"].as_str() != Some("rendered"))
            .collect::<Vec<_>>();
        html.push_str("<section class=\"dispositions\" aria-label=\"受限预览校验\"><h2>受限预览校验</h2><ul>");
        for item in &flagged {
            let action = item["action"].as_str().unwrap_or("refused");
            let block_id = item["blockId"].as_str().unwrap_or_default();
            let claim_id = item["claimId"].as_str().unwrap_or_default();
            let missing = item["missingCaveat"].as_bool() == Some(true);
            let attribute = if action == "degraded" { " data-degraded=\"true\"" } else { " data-refused=\"true\"" };
            html.push_str(&format!(
                "<li class=\"disposition\" data-block-id=\"{}\" data-claim-id=\"{}\" data-action=\"{}\"{}{}>{}</li>",
                escape(block_id),
                escape(claim_id),
                escape(action),
                attribute,
                if missing { " data-missing-caveat=\"true\"" } else { "" },
                escape(item["reason"].as_str().unwrap_or("未通过校验")),
            ));
        }
        html.push_str("</ul></section>");
    }
    let mut placed_claims: HashSet<String> = HashSet::new();
    for section in &sections {
        let section_id = section["id"].as_str().unwrap_or_default();
        let heading = section["heading"].as_str().unwrap_or("小节");
        html.push_str(&format!(
            "<section id=\"section-{}\" data-section-id=\"{}\">",
            escape(section_id),
            escape(section_id)
        ));
        html.push_str(&format!("<h2>{}</h2>", escape(heading)));
        if let Some(claim_ids) = section["claimIds"].as_array() {
            for claim_id in claim_ids.iter().filter_map(Value::as_str) {
                if let Some(claim) = claims_by_id.get(claim_id) {
                    claim_html(claim, &alias_evidence, &mut html);
                    placed_claims.insert(claim_id.to_owned());
                }
            }
        }
        layer_html(section, level, &mut html);
        for block in blocks.iter().filter(|block| {
            block["sectionId"].as_str() == Some(section_id) && included(block, level)
        }) {
            let block_id = block["id"].as_str().unwrap_or_default();
            let body = block["props"]["body"].as_str().unwrap_or_default();
            let claim_back = first_claim(&block["claimIds"]);
            html.push_str(&format!(
                "<div class=\"block prose\" id=\"{}\" data-block-id=\"{}\" data-block-kind=\"prose\" data-block-levels=\"{}\">",
                escape(block_id),
                escape(block_id),
                escape(
                    &block["levels"]
                        .as_array()
                        .map(|levels| levels.iter().filter_map(Value::as_str).collect::<Vec<_>>().join(" "))
                        .unwrap_or_default()
                ),
            ));
            html.push_str(&format!("<p>{}</p>", escape(body)));
            if !claim_back.is_empty() {
                html.push_str(&format!(
                    "<p class=\"block-back\"><a href=\"#claim-{}\">回到引用主张</a></p>",
                    escape(&claim_back)
                ));
            }
            html.push_str("</div>");
        }
        for component in components.iter().filter(|component| {
            component["sectionId"].as_str() == Some(section_id) && included(component, level)
        }) {
            component_html(component, &mut html);
        }
        html.push_str("</section>");
    }
    // Draft claims (restricted preview) and components without a known section
    // stay together in one explicitly marked block.
    let draft_claims: Vec<&Value> = claims
        .iter()
        .filter(|claim| {
            claim["id"]
                .as_str()
                .is_some_and(|id| !placed_claims.contains(id) && !sections.iter().any(|section| section["claimIds"].as_array().is_some_and(|ids| ids.iter().any(|value| value.as_str() == Some(id)))))
        })
        .collect();
    if !draft_claims.is_empty() {
        html.push_str("<section class=\"draft-claims\" data-draft=\"true\"><h2>草稿主张</h2>");
        for claim in draft_claims {
            claim_html(claim, &alias_evidence, &mut html);
            if let Some(id) = claim["id"].as_str() {
                placed_claims.insert(id.to_owned());
            }
        }
        html.push_str("</section>");
    }
    let unplaced_components: Vec<&Value> = components
        .iter()
        .filter(|component| {
            include_component_level(component, level)
                && !sections.iter().any(|section| section["id"].as_str() == component["sectionId"].as_str())
        })
        .collect();
    if !unplaced_components.is_empty() {
        html.push_str("<section class=\"draft-components\" data-draft=\"true\"><h2>草稿组件</h2>");
        for component in unplaced_components {
            component_html(component, &mut html);
        }
        html.push_str("</section>");
    }
    if !evidence.is_empty() {
        html.push_str("<section id=\"evidence\" class=\"evidence\"><h2>引用来源</h2><ul>");
        for item in &evidence {
            let alias = item["id"].as_str().unwrap_or_default();
            let uuid = evidence_uuid(&alias_evidence, alias);
            let back = alias_claim.get(alias).cloned().unwrap_or_default();
            html.push_str(&format!(
                "<li class=\"evidence-item\" id=\"evidence-{}\" data-evidence-id=\"{}\"><strong>{}</strong><p class=\"meta\">{}</p><p class=\"meta\">来源版本：{}</p>",
                escape(&uuid),
                escape(&uuid),
                escape(item["title"].as_str().unwrap_or("未命名资料")),
                escape(item["locator"].as_str().unwrap_or_default()),
                escape(item["sourceVersionId"].as_str().unwrap_or_default()),
            ));
            if !back.is_empty() {
                html.push_str(&format!(
                    "<p class=\"block-back\"><a href=\"#claim-{}\">回到引用主张</a></p>",
                    escape(&back)
                ));
            }
            html.push_str("</li>");
        }
        html.push_str("</ul></section>");
    }
    html.push_str("</main></body></html>");
    html
}

fn include_component_level(component: &Value, level: Option<&str>) -> bool {
    included(component, level)
}

/// The pinned offline document for one revision at one depth (or all depths).
pub(crate) fn render_document(view: &Value, level: Option<&str>) -> String {
    render(view, level, None, None, None)
}

/// The restricted preview: the revision's projection plus validated draft
/// claims/components, with the disposition list rendered into the page.
pub(crate) fn render_preview(
    view: &Value,
    level: &str,
    claims: &[Value],
    components: &[Value],
    dispositions: &[Value],
) -> String {
    render(view, Some(level), Some(claims), Some(components), Some(dispositions))
}
