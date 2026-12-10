//! Source guides (G21): an overview and three grounded questions for a source.
//!
//! A guide is generated once per source on request, stored next to the parse it
//! was written from, and re-generated only when a person asks again. "Grounded"
//! is a server-side check rather than a prompt hope: every question must carry
//! an excerpt that appears verbatim in the text the model was given, or the
//! whole answer is refused and nothing is stored. A guide whose source has been
//! re-parsed since is reported as `stale` instead of being silently trusted.
use crate::{ApiError, AppState, Result, now, optional_text, providers};
use axum::{
    Json, Router,
    extract::{Path, State},
    routing::get,
};
use rusqlite::{Connection, OptionalExtension, params};
use serde_json::{Value, json};

/// How much of the body the guide reads: enough for an overview and three
/// questions, and a whole book stays off the wire.
pub(crate) const BODY_CHARS: i64 = 6000;
/// The acceptance asks for exactly three questions; the prompt and the parser
/// enforce the same number so a short answer is refused, not padded.
pub(crate) const QUESTIONS: usize = 3;
const MAX_OVERVIEW: usize = 1200;
const MAX_QUESTION: usize = 300;
const MAX_EXCERPT: usize = 600;
const OUTPUT_BUDGET: usize = 2048;

const SYSTEM: &str = "你是资料导读助手。读用户给出的资料标题和正文开头，写一段概览，并给出恰好 3 个能从这段材料里回答的问题。\
每个问题都要附一条逐字出现在材料里的摘录（evidence_excerpt），说明问题依据在哪里。\
概览不超过 1200 字；问题不超过 300 字；摘录不超过 600 字，且必须是材料原文的连续片段。\
只返回 JSON，不要解释：{\"overview\":\"概览\",\"questions\":[{\"question\":\"问题\",\"evidence_excerpt\":\"原文摘录\"}]}。";

/// v43 → v44. A new table only: no existing row changes meaning, and an old
/// workspace keeps every source, chunk and citation it had.
pub(crate) fn migrate(db: &Connection) -> Result<()> {
    db.execute_batch(
        "CREATE TABLE IF NOT EXISTS source_guides(
            source_id TEXT PRIMARY KEY REFERENCES sources(id) ON DELETE CASCADE,
            overview TEXT NOT NULL,
            questions_json TEXT NOT NULL,
            model TEXT,
            connection_id TEXT,
            source_version_id TEXT,
            created_at TEXT NOT NULL
         );
         UPDATE schema_meta SET version=44;",
    )?;
    Ok(())
}

pub(crate) fn routes() -> Router<AppState> {
    Router::new().route("/api/sources/{id}/guide", get(read_guide).post(generate_guide))
}

/// The material the guide was generated from: the source's title and the start
/// of its body. The excerpt check runs against this exact text, so a stored
/// guide never quotes a part of the document the model never saw.
fn prompt_input(db: &Connection, source_id: &str) -> Result<(String, String)> {
    let (title, body): (String, String) = db
        .query_row(
            "SELECT title,substr(content,1,?2) FROM sources WHERE id=?1 AND status='ready'",
            params![source_id, BODY_CHARS],
            |row| Ok((row.get(0)?, row.get(1)?)),
        )
        .optional()?
        .ok_or_else(|| ApiError::missing("可用资料"))?;
    if body.trim().is_empty() {
        return Err(ApiError::validation("这份资料没有可用于来源指南的正文"));
    }
    Ok((title, body))
}

/// What this source covers, in numbers a person can check against the reader.
fn scope(db: &Connection, source_id: &str) -> Result<Value> {
    let (kind, chars): (String, i64) = db
        .query_row(
            "SELECT kind, length(content) FROM sources WHERE id=?1",
            [source_id],
            |row| Ok((row.get(0)?, row.get(1)?)),
        )
        .optional()?
        .ok_or_else(|| ApiError::missing("资料"))?;
    let chunks: i64 =
        db.query_row("SELECT COUNT(*) FROM chunks WHERE source_id=?1", [source_id], |row| row.get(0))?;
    let cells: i64 = db.query_row(
        "SELECT COUNT(*) FROM source_cells WHERE source_id=?1 AND missing=0",
        [source_id],
        |row| row.get(0),
    )?;
    let pages: Option<i64> = db.query_row(
        "SELECT MAX(page) FROM chunks WHERE source_id=?1 AND page IS NOT NULL",
        [source_id],
        |row| row.get(0),
    )?;
    Ok(json!({"kind": kind, "chars": chars, "chunks": chunks, "pages": pages, "cells": cells}))
}

fn current_version(db: &Connection, source_id: &str) -> Result<Option<String>> {
    Ok(db
        .query_row("SELECT version_id FROM sources WHERE id=?1", [source_id], |row| row.get(0))
        .optional()?
        .flatten())
}

fn guide_view(db: &Connection, source_id: &str) -> Result<Value> {
    let current = current_version(db, source_id)?;
    let stored: Option<(String, String, Option<String>, Option<String>, Option<String>, String)> = db
        .query_row(
            "SELECT overview,questions_json,model,connection_id,source_version_id,created_at
             FROM source_guides WHERE source_id=?1",
            [source_id],
            |row| {
                Ok((
                    row.get(0)?,
                    row.get(1)?,
                    row.get(2)?,
                    row.get(3)?,
                    row.get(4)?,
                    row.get(5)?,
                ))
            },
        )
        .optional()?;
    let guide = match stored {
        None => Value::Null,
        Some((overview, questions, model, connection_id, generated_from, created_at)) => json!({
            "overview": overview,
            "questions": serde_json::from_str::<Value>(&questions)?,
            "model": model,
            "connection_id": connection_id,
            "created_at": created_at,
            "stale": generated_from.is_some() && generated_from != current,
        }),
    };
    Ok(json!({"scope": scope(db, source_id)?, "guide": guide}))
}

/// What a stored guide exports into a single-notebook bundle. The parse version
/// stays behind: it names a row in this workspace, like a source parse ID.
pub(crate) fn export_for_bundle(db: &Connection, source_id: &str) -> Result<Value> {
    let stored: Option<(String, String, Option<String>, String)> = db
        .query_row(
            "SELECT overview,questions_json,model,created_at FROM source_guides WHERE source_id=?1",
            [source_id],
            |row| Ok((row.get(0)?, row.get(1)?, row.get(2)?, row.get(3)?)),
        )
        .optional()?;
    let Some((overview, questions, model, created_at)) = stored else {
        return Ok(Value::Null);
    };
    Ok(json!({
        "overview": overview,
        "questions": serde_json::from_str::<Value>(&questions)?,
        "model": model,
        "created_at": created_at,
    }))
}

/// Restores a guide that arrived in a bundle. The imported copy gets the new
/// source's row and no parse reference, so it is never reported as current.
pub(crate) fn import_from_bundle(db: &Connection, source_id: &str, guide: &Value) -> Result<()> {
    let overview = guide["overview"]
        .as_str()
        .map(str::trim)
        .filter(|value| !value.is_empty() && value.chars().count() <= MAX_OVERVIEW)
        .ok_or_else(|| ApiError::validation("导入的来源指南概览无效"))?;
    let questions = guide["questions"]
        .as_array()
        .filter(|items| items.len() == QUESTIONS)
        .ok_or_else(|| ApiError::validation("导入的来源指南必须有 3 个问题"))?;
    for item in questions {
        validate_question(item, None)?;
    }
    let model = optional_text(guide, "model", 200)?;
    let created_at = optional_text(guide, "created_at", 40)?.unwrap_or_else(now);
    db.execute(
        "INSERT INTO source_guides(source_id,overview,questions_json,model,connection_id,source_version_id,created_at)
         VALUES(?1,?2,?3,?4,NULL,NULL,?5)
         ON CONFLICT(source_id) DO UPDATE SET overview=?2,questions_json=?3,model=?4,source_version_id=NULL,created_at=?5",
        params![source_id, overview, serde_json::to_string(questions)?, model, created_at],
    )?;
    Ok(())
}

fn invalid_answer(reason: &str) -> ApiError {
    ApiError::provider(format!("模型返回的来源指南被拒绝保存：{reason}"))
}

/// The JSON fence a model sometimes wraps its answer in.
fn unfence(raw: &str) -> &str {
    let trim = |ch: char| ch.is_whitespace() || ch == '\u{feff}';
    let raw = raw.trim_matches(trim);
    let Some(fenced) = raw.strip_prefix("```") else {
        return raw;
    };
    let Some(inner) = fenced.strip_suffix("```") else {
        return raw;
    };
    inner.strip_prefix("json").unwrap_or(inner).trim_matches(trim)
}

/// One question and its excerpt. When `material` is given, the excerpt must
/// appear verbatim in it; the bundle path passes `None` because the excerpt was
/// already checked when the guide was generated.
fn validate_question(item: &Value, material: Option<&str>) -> Result<()> {
    let question = item["question"]
        .as_str()
        .map(str::trim)
        .filter(|value| !value.is_empty() && value.chars().count() <= MAX_QUESTION)
        .ok_or_else(|| invalid_answer("问题必须是最多 300 字的非空文本"))?;
    let excerpt = item["evidence_excerpt"]
        .as_str()
        .map(str::trim)
        .filter(|value| !value.is_empty() && value.chars().count() <= MAX_EXCERPT)
        .ok_or_else(|| invalid_answer("每个问题都要附一条不超过 600 字的原文摘录"))?;
    if let Some(material) = material
        && !material.contains(excerpt)
    {
        return Err(invalid_answer(&format!(
            "问题「{question}」的摘录不是本次材料里的原文，已拒绝保存"
        )));
    }
    Ok(())
}

/// Pure: the model's answer becomes a guide only when every question carries a
/// verbatim excerpt from the material it was given. Anything else is refused
/// whole, so a half-grounded guide never reaches the reader.
pub(crate) fn parse_guide(raw: &str, material: &str) -> Result<(String, Vec<Value>)> {
    let invalid = || ApiError::provider("模型返回的来源指南不是约定的 JSON，已拒绝保存");
    let value: Value = serde_json::from_str(unfence(raw)).map_err(|_| invalid())?;
    let overview = value["overview"]
        .as_str()
        .map(str::trim)
        .filter(|text| !text.is_empty() && text.chars().count() <= MAX_OVERVIEW)
        .ok_or_else(|| invalid_answer("概览必须是最多 1200 字的非空文本"))?;
    let items = value["questions"].as_array().ok_or_else(invalid)?;
    if items.len() != QUESTIONS {
        return Err(invalid_answer(&format!("必须给出恰好 {QUESTIONS} 个问题，本次共 {} 个", items.len())));
    }
    for item in items {
        validate_question(item, Some(material))?;
    }
    let questions = items
        .iter()
        .map(|item| {
            json!({
                "question": item["question"].as_str().unwrap_or_default().trim(),
                "evidence_excerpt": item["evidence_excerpt"].as_str().unwrap_or_default().trim(),
            })
        })
        .collect();
    Ok((overview.to_owned(), questions))
}

fn save(
    db: &Connection,
    source_id: &str,
    overview: &str,
    questions: &[Value],
    model: Option<&str>,
    connection_id: Option<&str>,
    source_version_id: Option<&str>,
) -> Result<()> {
    db.execute(
        "INSERT INTO source_guides(source_id,overview,questions_json,model,connection_id,source_version_id,created_at)
         VALUES(?1,?2,?3,?4,?5,?6,?7)
         ON CONFLICT(source_id) DO UPDATE SET overview=?2,questions_json=?3,model=?4,connection_id=?5,source_version_id=?6,created_at=?7",
        params![
            source_id,
            overview,
            serde_json::to_string(questions)?,
            model,
            connection_id,
            source_version_id,
            now()
        ],
    )?;
    Ok(())
}

async fn read_guide(State(state): State<AppState>, Path(source_id): Path<String>) -> Result<Json<Value>> {
    Ok(Json(
        state
            .db_read(move |db| guide_view(db, &source_id))
            .await?,
    ))
}

async fn generate_guide(
    State(state): State<AppState>,
    Path(source_id): Path<String>,
    Json(body): Json<Value>,
) -> Result<Json<Value>> {
    if !body
        .as_object()
        .is_some_and(|fields| fields.keys().all(|key| key.as_str() == "provider_id"))
    {
        return Err(ApiError::validation("来源指南只接受可选的 provider_id"));
    }
    let provider_id = optional_text(&body, "provider_id", 100)?;
    let (title, material, version_id) = state
        .db_read({
            let source_id = source_id.clone();
            move |db| {
                let (title, material) = prompt_input(db, &source_id)?;
                Ok((title, material, current_version(db, &source_id)?))
            }
        })
        .await?;
    let provider = providers::snapshot(&state, provider_id).await?;
    let input = format!("资料标题：{title}\n资料正文开头：\n{material}");
    let messages = [json!({"role":"user","content":input})];
    // `source_chat` checks the chat egress channel before the request exists, so
    // the default policy refuses a remote destination with zero requests.
    let (answer, _) = providers::source_chat(&state, &provider, SYSTEM, &messages, OUTPUT_BUDGET).await?;
    let (overview, questions) = parse_guide(&answer, &material)?;
    let model = provider["chat_model"].as_str().map(str::to_owned);
    let connection_id = provider["id"].as_str().map(str::to_owned);
    state
        .db({
            let source_id = source_id.clone();
            move |db| {
                save(
                    db,
                    &source_id,
                    &overview,
                    &questions,
                    model.as_deref(),
                    connection_id.as_deref(),
                    version_id.as_deref(),
                )?;
                guide_view(db, &source_id)
            }
        })
        .await
        .map(Json)
}

#[cfg(test)]
mod tests {
    use super::*;

    const MATERIAL: &str = "潮位计在正午报告读数，校准要求是零点核对。第二段记录风浪与船位。";

    fn answer(questions: usize, excerpt: &str) -> String {
        let items = (0..questions)
            .map(|index| json!({"question": format!("第 {} 个问题？", index + 1), "evidence_excerpt": excerpt}))
            .collect::<Vec<_>>();
        json!({"overview": "这是一份潮位记录。", "questions": items}).to_string()
    }

    #[test]
    fn three_questions_with_verbatim_excerpts_parse() {
        let (overview, questions) =
            parse_guide(&answer(3, "校准要求是零点核对"), MATERIAL).unwrap();
        assert_eq!(overview, "这是一份潮位记录。");
        assert_eq!(questions.len(), 3);
        assert_eq!(questions[0]["evidence_excerpt"], "校准要求是零点核对");
    }

    #[test]
    fn a_fenced_answer_still_parses() {
        let fenced = format!("```json\n{}\n```", answer(3, "风浪与船位"));
        assert!(parse_guide(&fenced, MATERIAL).is_ok());
    }

    #[test]
    fn an_excerpt_that_is_not_in_the_material_is_refused() {
        let error = parse_guide(&answer(3, "材料里没有这句话"), MATERIAL).unwrap_err();
        assert!(error.message.contains("不是本次材料里的原文"), "{}", error.message);
    }

    #[test]
    fn a_wrong_question_count_is_refused() {
        assert!(parse_guide(&answer(2, "风浪与船位"), MATERIAL).is_err());
        assert!(parse_guide(&answer(4, "风浪与船位"), MATERIAL).is_err());
    }

    #[test]
    fn a_non_json_answer_is_refused() {
        assert!(parse_guide("我给你三个问题", MATERIAL).is_err());
    }
}
