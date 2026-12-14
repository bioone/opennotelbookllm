//! SQLite publication, optimistic tree edits and scoped citation lookup.
use super::{
    generation::{self, GeneratedMap},
    tree::{MAX_MAP_BYTES, MindNode, validate_tree},
};
use crate::{ApiError, Result, citation_resolve, id, jobs, now, store};
use rusqlite::{Connection, OptionalExtension, Row, TransactionBehavior, params};
use serde::Serialize;
use serde_json::Value;
use std::path::Path;

pub(super) const MAX_MAPS: usize = 50;
pub(super) const MAX_MAP_TITLE_CHARS: usize = 200;

#[derive(Serialize)]
pub(crate) struct MapSummary {
    id: String,
    notebook_id: String,
    title: String,
    revision: i64,
    node_count: u32,
    updated_at: String,
}

#[derive(Serialize)]
pub(super) struct MapDetail {
    #[serde(flatten)]
    map: MapSummary,
    root: MindNode,
    #[serde(skip_serializing_if = "Option::is_none")]
    context_plan: Option<Value>,
}

pub(crate) fn migrate(db: &Connection) -> Result<()> {
    db.execute_batch(
        "CREATE TABLE IF NOT EXISTS mind_maps(
            id TEXT PRIMARY KEY,
            notebook_id TEXT NOT NULL REFERENCES notebooks(id) ON DELETE CASCADE,
            title TEXT NOT NULL,
            revision INTEGER NOT NULL CHECK(revision>0),
            node_count INTEGER NOT NULL CHECK(node_count>0),
            tree_json TEXT NOT NULL,
            updated_at TEXT NOT NULL
         );
         CREATE INDEX IF NOT EXISTS idx_mind_maps_notebook ON mind_maps(notebook_id,updated_at,id);
         UPDATE schema_meta SET version=29;",
    )?;
    Ok(())
}

const SUMMARY_FIELDS: &str = "id,notebook_id,title,revision,node_count,updated_at";

fn read_summary(row: &Row<'_>) -> rusqlite::Result<MapSummary> {
    Ok(MapSummary {
        id: row.get(0)?,
        notebook_id: row.get(1)?,
        title: row.get(2)?,
        revision: row.get(3)?,
        node_count: row.get(4)?,
        updated_at: row.get(5)?,
    })
}

pub(crate) fn list_for_notebook(db: &Connection, notebook_id: &str) -> Result<Vec<MapSummary>> {
    let mut statement = db.prepare(&format!(
        "SELECT {SUMMARY_FIELDS} FROM mind_maps
         WHERE notebook_id=?1 ORDER BY updated_at DESC,id"
    ))?;
    Ok(statement
        .query_map([notebook_id], read_summary)?
        .collect::<std::result::Result<_, _>>()?)
}

pub(super) fn checked_list(db: &Connection, notebook_id: &str) -> Result<Vec<MapSummary>> {
    store::notebook(db, notebook_id)?;
    list_for_notebook(db, notebook_id)
}

pub(super) fn ensure_capacity(db: &Connection, notebook_id: &str) -> Result<()> {
    store::notebook(db, notebook_id)?;
    let count: i64 = db.query_row(
        "SELECT count(*) FROM mind_maps WHERE notebook_id=?1",
        [notebook_id],
        |row| row.get(0),
    )?;
    if count >= MAX_MAPS as i64 {
        return Err(ApiError::validation("这个笔记本已达到 50 张思维导图"));
    }
    Ok(())
}

pub(super) fn encode_tree(root: &MindNode) -> Result<(String, usize)> {
    let node_count = validate_tree(root)?;
    let encoded = serde_json::to_string(root)?;
    if encoded.len() > MAX_MAP_BYTES {
        return Err(ApiError::validation("思维导图内容超出存储上限"));
    }
    Ok((encoded, node_count))
}

pub(super) fn detail(db: &Connection, notebook_id: &str, map_id: &str) -> Result<MapDetail> {
    let (map, encoded, plan): (MapSummary, String, Option<String>) = db
        .query_row(
            &format!(
                "SELECT {SUMMARY_FIELDS},tree_json,context_plan_json FROM mind_maps WHERE notebook_id=?1 AND id=?2"
            ),
            params![notebook_id, map_id],
            |row| Ok((read_summary(row)?, row.get(6)?, row.get(7)?)),
        )
        .optional()?
        .ok_or_else(|| ApiError::missing("思维导图"))?;
    if encoded.len() > MAX_MAP_BYTES {
        return Err(ApiError::internal("已保存的思维导图内容超出读取上限"));
    }
    let root = serde_json::from_str(&encoded)?;
    if validate_tree(&root)? != map.node_count as usize {
        return Err(ApiError::internal("思维导图节点数量与已保存记录不符"));
    }
    Ok(MapDetail {
        map,
        root,
        context_plan: plan.as_deref().map(serde_json::from_str).transpose()?,
    })
}

pub(super) fn publish(
    db: &mut Connection,
    notebook_id: &str,
    title: String,
    generated: GeneratedMap,
    ticket: &crate::studio_jobs::Ticket,
) -> Result<MapDetail> {
    let (encoded, node_count) = encode_tree(&generated.root)?;
    let tx = db.transaction_with_behavior(TransactionBehavior::Immediate)?;
    ensure_capacity(&tx, notebook_id)?;
    generation::verify_sources(&tx, notebook_id, &generated)?;
    let map = MapSummary {
        id: id(),
        notebook_id: notebook_id.to_owned(),
        title,
        revision: 1,
        node_count: node_count as u32,
        updated_at: now(),
    };
    tx.execute(
        "INSERT INTO mind_maps(id,notebook_id,title,revision,node_count,tree_json,updated_at,context_plan_json)
         VALUES(?1,?2,?3,?4,?5,?6,?7,?8)",
        params![
            map.id,
            map.notebook_id,
            map.title,
            map.revision,
            map.node_count,
            encoded,
            map.updated_at,
            generated.evidence.context_plan.to_string()
        ],
    )?;
    store::touch(&tx, notebook_id)?;
    ticket.publish(&tx, &map.id, Some(&map.revision.to_string()))?;
    tx.commit()?;
    Ok(MapDetail {
        map,
        root: generated.root,
        context_plan: Some(generated.evidence.context_plan),
    })
}

fn node<'a>(root: &'a MindNode, node_id: &str) -> Option<&'a MindNode> {
    if root.id == node_id {
        return Some(root);
    }
    root.children.iter().find_map(|child| node(child, node_id))
}

fn node_mut<'a>(root: &'a mut MindNode, node_id: &str) -> Option<&'a mut MindNode> {
    if root.id == node_id {
        return Some(root);
    }
    root.children
        .iter_mut()
        .find_map(|child| node_mut(child, node_id))
}

pub(super) fn rename_node(
    db: &mut Connection,
    notebook_id: &str,
    map_id: &str,
    node_id: &str,
    base_revision: i64,
    title: String,
) -> Result<MapDetail> {
    let tx = db.transaction_with_behavior(TransactionBehavior::Immediate)?;
    let mut detail = detail(&tx, notebook_id, map_id)?;
    let stale = || jobs::conflict("思维导图已更新，请重新载入再编辑");
    if detail.map.revision != base_revision {
        return Err(stale());
    }
    let node =
        node_mut(&mut detail.root, node_id).ok_or_else(|| ApiError::missing("思维导图节点"))?;
    if node.title == title {
        return Ok(detail);
    }
    node.title = title;
    node.edited = true;
    let (encoded, _) = encode_tree(&detail.root)?;
    let revision = base_revision
        .checked_add(1)
        .ok_or_else(|| ApiError::validation("思维导图修订编号已达到上限"))?;
    let updated_at = now();
    let changed = tx.execute(
        "UPDATE mind_maps SET revision=?1,tree_json=?2,updated_at=?3
         WHERE notebook_id=?4 AND id=?5 AND revision=?6",
        params![
            revision,
            encoded,
            updated_at,
            notebook_id,
            map_id,
            base_revision
        ],
    )?;
    if changed != 1 {
        return Err(stale());
    }
    store::touch(&tx, notebook_id)?;
    tx.commit()?;
    detail.map.revision = revision;
    detail.map.updated_at = updated_at;
    Ok(detail)
}

pub(super) fn resolve_citation(
    db: &Connection,
    assets: &Path,
    notebook_id: &str,
    map_id: &str,
    node_id: &str,
    label: u64,
) -> Result<Value> {
    let tx = db.unchecked_transaction()?;
    let detail = detail(&tx, notebook_id, map_id)?;
    let node = node(&detail.root, node_id).ok_or_else(|| ApiError::missing("思维导图节点"))?;
    let citation = node
        .citations
        .iter()
        .find(|citation| citation["label"].as_u64() == Some(label))
        .ok_or_else(|| ApiError::missing("节点引用"))?;
    citation_resolve::resolve_snapshot(&tx, assets, notebook_id, citation)
}
