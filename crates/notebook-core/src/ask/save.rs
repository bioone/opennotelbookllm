use crate::{ApiError, AppState, Result, jobs, library_search, now, store};
use axum::{
    Json,
    extract::{Path, State},
};
use rusqlite::{TransactionBehavior, params};
use serde_json::Value;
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
                if receipt["status"] != "completed" || result["outcome"] != "answered" {
                    return Err(jobs::conflict("只有完成且有证据的 Ask 结果可保存"));
                }
                let question = receipt["request"]["question"]
                    .as_str()
                    .ok_or_else(|| ApiError::internal("Ask 问题缺失"))?;
                let title: String = question.trim().chars().take(200).collect();
                let content = format_note(result)?;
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
                    saved.insert(
                        notebook,
                        note["id"]
                            .as_str()
                            .ok_or_else(|| ApiError::internal("笔记 ID 缺失"))?
                            .into(),
                    );
                    notes.push(note);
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

fn format_note(result: &Value) -> Result<String> {
    let blocks: Vec<super::grounding::Block> = serde_json::from_value(result["blocks"].clone())?;
    let citations = result["citations"]
        .as_array()
        .ok_or_else(|| ApiError::internal("Ask 引文缺失"))?;
    let mut out = String::new();
    for block in blocks {
        out.push_str(&block.text);
        for reference in block.citations {
            out.push_str(&format!(" [{reference}]"));
        }
        out.push_str("\n\n");
    }
    out.push_str("证据（保存时的快照）\n");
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
    Ok(out)
}
