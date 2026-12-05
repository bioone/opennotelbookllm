//! Portable transcript snapshots: no local provider choice or prompt provenance.
use super::{
    INPUT_CEILING, MAX_ANSWER, MAX_CITATIONS, MAX_QUESTION, MAX_SESSIONS, MAX_TITLE, MAX_TURNS,
    Turn, insert_turn, sessions, turns,
};
use crate::{ApiError, Result, id, optional_text, required, retrieval};
use rusqlite::{Connection, OptionalExtension, params};
use serde_json::{Value, json};
use std::collections::HashSet;

pub(crate) fn export(db: &Connection, source: &str) -> Result<Vec<Value>> {
    sessions(db, source)?
        .into_iter()
        .map(|item| {
            Ok(
                json!({"id":item.id,"title":item.title,"created_at":item.created_at,
            "updated_at":item.updated_at,"turns":turns(db, &item.id)?}),
            )
        })
        .collect()
}

pub(crate) fn restore(
    db: &Connection,
    old_source: &str,
    new_source: &str,
    original: Option<&str>,
    entries: &[Value],
) -> Result<()> {
    if entries.len() > MAX_SESSIONS as usize {
        return Err(ApiError::validation("资料会话备份数量超过上限"));
    }
    let mut seen = HashSet::new();
    let mut count: i64 = db.query_row(
        "SELECT COUNT(*) FROM source_chat_sessions WHERE source_id=?1",
        [new_source],
        |r| r.get(0),
    )?;
    for entry in entries {
        let sid = uuid(entry)?;
        if !seen.insert(sid.clone()) {
            return Err(ApiError::validation("备份包含重复的资料会话 ID"));
        }
        let title = required(entry, "title", MAX_TITLE)?;
        let created = timestamp(entry, "created_at")?;
        let updated = timestamp(entry, "updated_at")?;
        let entries = list(&entry["turns"], MAX_TURNS as usize)?;
        let mut transcript = Vec::with_capacity(entries.len());
        let mut turn_ids = HashSet::new();
        for value in entries {
            let turn = restore_turn(db, old_source, new_source, original, value)?;
            if !turn_ids.insert(turn.id.clone()) {
                return Err(ApiError::validation("备份包含重复的资料问答 ID"));
            }
            transcript.push(turn);
        }
        let existing: Option<(String, String, String, String)> = db.query_row(
            "SELECT source_id,title,created_at,updated_at FROM source_chat_sessions WHERE id=?1",
            [&sid], |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?, r.get(3)?)),
        ).optional()?;
        if let Some((owner, current_title, created_at, updated_at)) = existing {
            if owner != new_source
                || title != current_title
                || created_at != created
                || updated_at != updated
                || turns(db, &sid)? != transcript
            {
                return Err(ApiError::validation("资料会话与已有记录冲突，导入已回滚"));
            }
            continue;
        }
        count += 1;
        if count > MAX_SESSIONS {
            return Err(ApiError::validation(
                "合并后资料会话数量超过上限，导入已回滚",
            ));
        }
        db.execute("INSERT INTO source_chat_sessions(id,source_id,title,created_at,updated_at,instance) VALUES(?1,?2,?3,?4,?5,?6)",
            params![sid,new_source,title,created,updated,id()])?;
        for turn in &transcript {
            let collision: bool = db.query_row(
                "SELECT EXISTS(SELECT 1 FROM source_chat_turns WHERE id=?1)",
                [&turn.id],
                |r| r.get(0),
            )?;
            if collision {
                return Err(ApiError::validation("资料问答与已有记录冲突，导入已回滚"));
            }
            insert_turn(db, &sid, turn, None)?;
        }
    }
    Ok(())
}

fn list(value: &Value, max: usize) -> Result<&[Value]> {
    value
        .as_array()
        .filter(|a| a.len() <= max)
        .map(Vec::as_slice)
        .ok_or_else(|| ApiError::validation("资料对话备份列表格式无效或数量超限"))
}

fn timestamp(value: &Value, key: &str) -> Result<String> {
    let stamp = required(value, key, 40)?;
    chrono::DateTime::parse_from_rfc3339(&stamp)
        .map_err(|_| ApiError::validation("资料对话的保存时间无效"))?;
    Ok(stamp)
}

fn uuid(value: &Value) -> Result<String> {
    let input = required(value, "id", 36)?;
    if !is_stable_id(&input) {
        return Err(ApiError::validation("资料对话备份 ID 无效"));
    }
    Ok(input)
}

fn is_stable_id(input: &str) -> bool {
    uuid::Uuid::parse_str(input).is_ok_and(|uuid| uuid.hyphenated().to_string() == input)
}

fn restore_turn(
    db: &Connection,
    old_source: &str,
    new_source: &str,
    original: Option<&str>,
    value: &Value,
) -> Result<Turn> {
    let answer = required(value, "answer", MAX_ANSWER)?;
    let labels = retrieval::parse_citation_labels(&answer, MAX_CITATIONS)
        .map_err(|_| ApiError::validation("资料问答的引用编号无效"))?;
    let entries = list(&value["citations"], MAX_CITATIONS)?;
    if entries.len() != labels.len() {
        return Err(ApiError::validation("资料问答与引用快照不一致"));
    }
    let mut citations = Vec::new();
    let mut content_bytes = 0;
    for (&label, cite) in labels.iter().zip(entries) {
        if cite["label"] != label || cite["source_id"] != old_source || !cite["page"].is_null() {
            return Err(ApiError::validation(
                "资料问答引用不属于这条资料，导入已回滚",
            ));
        }
        let text = required(cite, "content", INPUT_CEILING)?;
        content_bytes += text.len();
        let hash = retrieval::hash(&text);
        if content_bytes > INPUT_CEILING || cite["content_hash"] != hash {
            return Err(ApiError::validation("资料问答引用快照校验失败"));
        }
        let source_title = required(cite, "source_title", MAX_TITLE)?;
        let mut result = json!({"label":label,"source_id":new_source,"source_title":source_title,
            "page":null,"content":text,"content_hash":hash});
        match cite["kind"].as_str() {
            // v6 allows a previous revision. Owner and digest are checked above;
            // restored turns never regain a trusted scope for model history.
            Some("source_excerpt")
                if label == 1 && original.is_none_or(|current| current.starts_with(&text)) =>
            {
                result["kind"] = json!("source_excerpt");
            }
            Some("insight") if label > 1 => {
                let title = required(cite, "insight_title", 200)?;
                let insight = optional_text(cite, "insight_id", 36)?;
                if let Some(iid) = insight.as_deref() {
                    if !is_stable_id(iid) {
                        return Err(ApiError::validation("资料问答的洞见引用 ID 无效"));
                    }
                    let live: Option<(String, String, String)> = db
                        .query_row(
                            "SELECT source_id,title,content FROM source_insights WHERE id=?1",
                            [iid],
                            |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?)),
                        )
                        .optional()?;
                    if let Some((owner, live_title, content)) = live
                        && (owner != new_source || live_title != title || content != text)
                    {
                        return Err(ApiError::validation("资料问答的洞见引用与已有记录冲突"));
                    }
                }
                // A deleted insight remains an immutable snapshot and cannot open outside this source.
                result["kind"] = json!("insight");
                result["insight_id"] = json!(insight);
                result["insight_title"] = json!(title);
            }
            _ => return Err(ApiError::validation("资料问答的引用快照与原文不一致")),
        }
        citations.push(result);
    }
    Ok(Turn {
        id: uuid(value)?,
        question: required(value, "question", MAX_QUESTION)?,
        answer,
        citations,
        context_truncated: value["context_truncated"]
            .as_bool()
            .ok_or_else(|| ApiError::validation("资料问答缺少截断状态"))?,
        created_at: timestamp(value, "created_at")?,
    })
}
