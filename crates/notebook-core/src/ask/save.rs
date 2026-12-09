use crate::{
    ApiError, AppState, Result, jobs, library_search, note_origins, now, retrieval, store,
};
use axum::{
    Json,
    extract::{Path, State},
};
use rusqlite::{Connection, TransactionBehavior, params};
use serde_json::{Value, json};
use std::collections::BTreeMap;

pub(super) async fn save(
    State(state): State<AppState>,
    Path(id): Path<String>,
    Json(body): Json<Value>,
) -> Result<Json<Vec<Value>>> {
    if body.as_object().is_none_or(|fields| fields.len() != 1) {
        return Err(ApiError::validation("保存 Ask 只接受 notebook_ids"));
    }
    let notebooks = library_search::notebook_scope(&body)?;
    if notebooks.is_empty() {
        return Err(ApiError::validation("请选择要保存到的笔记本"));
    }
    Ok(Json(
        state
            .db(move |db| {
                let tx = db.transaction_with_behavior(TransactionBehavior::Immediate)?;
                library_search::checked_scope(&tx, &notebooks)?;
                let receipt = super::receipt(&tx, &id)?;
                let result = &receipt["result"];
                let outcome = result["outcome"].as_str().unwrap_or_default();
                if receipt["status"] != "completed"
                    || !matches!(
                        outcome,
                        "answered" | "partial_evidence" | "conflicting_evidence" | "no_evidence"
                    )
                {
                    return Err(jobs::conflict("只有已经完成的 Ask 结果可保存"));
                }
                let question = receipt["request"]["question"]
                    .as_str()
                    .ok_or_else(|| ApiError::internal("Ask 问题缺失"))?;
                let title: String = question.trim().chars().take(200).collect();
                let citations = result["citations"]
                    .as_array()
                    .ok_or_else(|| ApiError::internal("Ask 引文缺失"))?;
                let original = if outcome == "no_evidence" {
                    if !citations.is_empty()
                        || !result["blocks"].as_array().is_some_and(Vec::is_empty)
                    {
                        return Err(ApiError::internal("Ask 拒答包含意外的证据或正文"));
                    }
                    format_refusal(&tx, &receipt["request"], result, question)?
                } else {
                    format_answer(result)?
                };
                let content = format_note(&original, citations);
                let saved_body_hash = retrieval::hash(&content);
                // Reuse the otherwise unused scope column of Ask jobs for idempotent
                // saves. Read and update under the same transaction as all notes.
                let raw: Option<String> =
                    tx.query_row("SELECT scope FROM jobs WHERE id=?1", [&id], |row| {
                        row.get(0)
                    })?;
                let mut saved: BTreeMap<String, String> = raw
                    .as_deref()
                    .map(serde_json::from_str)
                    .transpose()?
                    .unwrap_or_default();
                let mut notes = Vec::with_capacity(notebooks.len());
                for notebook in notebooks {
                    let existing = saved
                        .get(&notebook)
                        .map(|id| store::note(&tx, id))
                        .transpose()
                        .or_else(|error| {
                            if error.code == "not_found" {
                                Ok(None)
                            } else {
                                Err(error)
                            }
                        })?;
                    let note = match existing {
                        Some(note) if note["notebook_id"] == notebook => note,
                        _ => store::create_note(&tx, &notebook, &title, &content, "answer")?,
                    };
                    let note_id = note["id"]
                        .as_str()
                        .ok_or_else(|| ApiError::internal("笔记 ID 缺失"))?;
                    if note["has_origin"] != true {
                        let snapshots = note_snapshots(&tx, &notebook, citations)?;
                        note_origins::insert(
                            &tx,
                            note_id,
                            None,
                            &original,
                            &snapshots,
                            &crate::id(),
                            Some(&saved_body_hash),
                        )?;
                    }
                    saved.insert(notebook, note_id.into());
                    notes.push(store::note_detail(&tx, note_id)?);
                }
                tx.execute(
                    "UPDATE jobs SET scope=?1,updated_at=?2 WHERE id=?3",
                    params![serde_json::to_string(&saved)?, now(), id],
                )?;
                tx.commit()?;
                Ok(notes)
            })
            .await?,
    ))
}

fn format_refusal(
    db: &Connection,
    request: &Value,
    result: &Value,
    question: &str,
) -> Result<String> {
    let names = if let Some(notebooks) = result["scope"]["notebooks"].as_array() {
        notebooks
            .iter()
            .map(|notebook| {
                notebook["name"]
                    .as_str()
                    .map(str::to_owned)
                    .ok_or_else(|| ApiError::internal("Ask 检索范围缺少笔记本名称"))
            })
            .collect::<Result<Vec<_>>>()?
    } else {
        // Older completed receipts recorded IDs in the request without a name snapshot.
        library_search::notebook_scope(request)?
            .iter()
            .map(|id| match store::notebook(db, id) {
                Ok(notebook) => notebook["name"]
                    .as_str()
                    .map(str::to_owned)
                    .ok_or_else(|| ApiError::internal("笔记本名称缺失")),
                Err(error) if error.code == "not_found" => Ok(format!("已移除的笔记本（{id}）")),
                Err(error) => Err(error),
            })
            .collect::<Result<Vec<_>>>()?
    };
    let scope = if names.is_empty() {
        "全库（含未关联资料）".to_owned()
    } else {
        format!("指定笔记本（{} 本）\n\n{}", names.len(), names.join("、"))
    };
    Ok(format!(
        "{}\n\n原问题\n\n{question}\n\n检索范围\n\n{scope}",
        super::REFUSAL
    ))
}

fn format_answer(result: &Value) -> Result<String> {
    use super::grounding::{Block, Conflict, Gap, GapKind};

    let blocks: Vec<Block> = serde_json::from_value(result["blocks"].clone())?;
    let mut out = String::new();
    for block in &blocks {
        append_block(&mut out, block);
    }
    if let Some(raw) = result.get("conflicts") {
        let conflicts: Vec<Conflict> = serde_json::from_value(raw.clone())?;
        if !conflicts.is_empty() {
            append_paragraph(&mut out, "同条件下的分歧（模型归纳）");
        }
        for conflict in conflicts {
            append_paragraph(&mut out, &conflict.condition);
            for block in &conflict.positions {
                append_block(&mut out, block);
            }
        }
    }
    if let Some(raw) = result.get("gaps") {
        let gaps: Vec<Gap> = serde_json::from_value(raw.clone())?;
        if !gaps.is_empty() {
            append_paragraph(&mut out, "未解决的问题");
        }
        for gap in gaps {
            let label = match gap.kind {
                GapKind::Unsupported => "证据不足",
                GapKind::Excluded => "未纳入",
            };
            append_paragraph(&mut out, &format!("{label} · {}", gap.text));
        }
    }
    Ok(out)
}

fn append_paragraph(out: &mut String, text: &str) {
    if !out.is_empty() {
        out.push_str("\n\n");
    }
    out.push_str(text);
}

fn append_block(out: &mut String, block: &super::grounding::Block) {
    append_paragraph(out, &block.text);
    for reference in &block.citations {
        out.push_str(&format!(" [{reference}]"));
    }
}

fn format_note(original: &str, citations: &[Value]) -> String {
    let mut out = original.to_owned();
    if citations.is_empty() {
        return out;
    }
    out.push_str("\n\n证据（保存时的快照）\n");
    for citation in citations {
        out.push_str(&format!(
            "\n[{}] {}",
            citation["ref"],
            citation["title"].as_str().unwrap_or_default()
        ));
        if let Some(page) = citation["page"].as_u64() {
            out.push_str(&format!(" · 第 {page} 页"));
        }
        out.push_str(&format!(
            "\n{}\n",
            citation["content"].as_str().unwrap_or_default()
        ));
    }
    out
}

/// Saving to a different notebook preserves the quoted text. A live locator
/// remains useful only when its original record belongs to that destination.
fn note_snapshots(db: &Connection, notebook: &str, citations: &[Value]) -> Result<Vec<Value>> {
    citations
        .iter()
        .map(|hit| {
            let content = hit["content"]
                .as_str()
                .ok_or_else(|| ApiError::internal("Ask 引文没有摘录"))?;
            let hash = retrieval::hash(content);
            let anchored = hit["excerpt_anchor"].is_object();
            let id = hit["id"].as_str();
            let label = &hit["ref"];
            let title = &hit["title"];
            let (mut snapshot, bound) = match hit["kind"].as_str() {
                Some("note") => {
                    let bound = anchored && db.query_row(
                        "SELECT EXISTS(SELECT 1 FROM notes WHERE notebook_id=?1 AND id=?2)",
                        params![notebook, id],
                        |r| r.get::<_, bool>(0),
                    )?;
                    (json!({"label":label,"kind":"note","note_id":id.filter(|_| bound),"note_title":title,
                        "note_revision":hit["note_revision"].as_str().filter(|_| bound).unwrap_or_default(),
                        "page":null,"content":content,"content_hash":hash}), bound)
                }
                Some(kind @ ("source" | "insight")) => {
                    let source_id = if kind == "source" { id } else { hit["source_id"].as_str() };
                    let bound = anchored && db.query_row(
                        "SELECT EXISTS(SELECT 1 FROM notebook_sources WHERE notebook_id=?1 AND source_id=?2)",
                        params![notebook, source_id],
                        |r| r.get::<_, bool>(0),
                    )?;
                    let mut source = json!({"label":label,"kind":kind,
                        "source_id":source_id.filter(|_| bound),"content":content,"content_hash":hash});
                    if kind == "source" {
                        source["source_title"] = title.clone();
                        source["page"] = hit["page"].clone();
                        source["chunk_id"] = json!(hit["chunk_id"].as_str().filter(|_| bound));
                        if let Some(version) = hit["version_id"].as_str().filter(|_| bound) {
                            source["version_id"] = json!(version);
                        }
                    } else {
                        source["source_title"] = hit["source_title"].clone();
                        source["page"] = Value::Null;
                        source["insight_id"] = json!(id.filter(|_| bound));
                        source["insight_title"] = title.clone();
                    }
                    (source, bound)
                }
                _ => return Err(ApiError::internal("Ask 引文类型无效")),
            };
            if bound {
                snapshot["excerpt_anchor"] = hit["excerpt_anchor"].clone();
            }
            Ok(snapshot)
        })
        .collect()
}
