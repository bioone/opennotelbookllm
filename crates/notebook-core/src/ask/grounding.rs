use crate::{ApiError, Result, jobs, record_index::SOURCE_REVISION};
use rusqlite::{Connection, OptionalExtension, params};
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use std::collections::BTreeSet;

#[derive(Clone)]
pub(super) struct Evidence {
    pub(super) number: usize,
    pub(super) hit: Value,
    revision: Option<String>,
}

impl Evidence {
    pub(super) fn new(
        db: &Connection,
        scope: Option<&str>,
        number: usize,
        mut hit: Value,
    ) -> Result<Self> {
        let revision = revision(db, scope, &hit)?;
        if revision.is_none() {
            return Err(changed());
        }
        hit["ref"] = json!(number);
        hit["content"] = clipped(&hit["content"], 800);
        hit["title"] = clipped(&hit["title"], 300);
        hit.as_object_mut().unwrap().remove("score");
        Ok(Self {
            number,
            hit,
            revision,
        })
    }

    pub(super) fn prompt(&self) -> Value {
        json!({"ref":self.number,"title":self.hit["title"],"excerpt":self.hit["content"]})
    }

    pub(super) fn verify(&self, db: &Connection, scope: Option<&str>) -> Result<()> {
        if revision(db, scope, &self.hit)? != self.revision {
            return Err(changed());
        }
        Ok(())
    }
}

fn clipped(value: &Value, limit: usize) -> Value {
    json!(
        value
            .as_str()
            .unwrap_or_default()
            .chars()
            .take(limit)
            .collect::<String>()
    )
}

fn changed() -> ApiError {
    jobs::conflict("Ask 的证据或所属笔记本在研究期间已变化；请重新提问")
}

fn revision(db: &Connection, scope: Option<&str>, hit: &Value) -> Result<Option<String>> {
    let id = hit["id"].as_str().unwrap_or_default();
    if hit["kind"] == "note" {
        return Ok(db
            .query_row(
                "SELECT json_array(notebook_id,index_revision) FROM notes WHERE id=?2
             AND (?1 IS NULL OR notebook_id IN (SELECT value FROM json_each(?1)))",
                params![scope, id],
                |row| row.get(0),
            )
            .optional()?);
    }
    let source_id = hit["source_id"].as_str().unwrap_or(id);
    let (join, record, record_id) = if hit["kind"] == "insight" {
        (
            "JOIN source_insights i ON i.source_id=s.id AND i.id=?3",
            "i.index_revision",
            id,
        )
    } else {
        (
            "JOIN chunks c ON c.source_id=s.id AND c.id=?3",
            "c.content_hash",
            hit["chunk_id"].as_str().unwrap_or_default(),
        )
    };
    // Record the selected links themselves so an unlink followed by relink
    // does not revive an earlier snapshot. Changes outside scope do not matter.
    let query = format!(
        "SELECT json_array({SOURCE_REVISION},{record},
        CASE WHEN ?1 IS NOT NULL THEN (SELECT json_group_array(chat_revision) FROM (
            SELECT chat_revision FROM notebook_sources WHERE source_id=s.id
            AND notebook_id IN (SELECT value FROM json_each(?1)) ORDER BY notebook_id
        )) END) FROM sources s {join} WHERE s.id=?2 AND s.status='ready'
        AND {}",
        crate::record_index::SOURCE_SCOPE
    );
    Ok(db
        .query_row(&query, params![scope, source_id, record_id], |row| {
            row.get(0)
        })
        .optional()?)
}

#[derive(Clone, Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
pub(super) struct Block {
    pub(super) text: String,
    pub(super) citations: Vec<usize>,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Reply {
    blocks: Vec<Block>,
}

pub(super) fn parse_reply(
    raw: &str,
    allowed: &BTreeSet<usize>,
    stage: &str,
    allow_abstention: bool,
) -> Result<Vec<Block>> {
    let invalid = || {
        ApiError::provider(format!(
            "Ask {stage}返回了无效的结构化回答或引文；请更换模型或重试"
        ))
    };
    let mut reply: Reply = serde_json::from_str(raw).map_err(|_| invalid())?;
    if (!allow_abstention && reply.blocks.is_empty()) || reply.blocks.len() > 12 {
        return Err(invalid());
    }
    let mut size = 0;
    for block in &mut reply.blocks {
        block.text = block.text.trim().to_owned();
        size += block.text.chars().count();
        if block.text.is_empty()
            || size > 5000
            || block.text.contains(['[', '\0'])
            || block.citations.is_empty()
            || block.citations.len() > 50
            || block
                .citations
                .iter()
                .any(|reference| !allowed.contains(reference))
        {
            return Err(invalid());
        }
        let mut seen = BTreeSet::new();
        block.citations.retain(|reference| seen.insert(*reference));
    }
    Ok(reply.blocks)
}
