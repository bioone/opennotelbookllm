//! Single-notebook bundles carry map nodes and their captured evidence.
use super::{
    store::{MAX_MAP_TITLE_CHARS, MAX_MAPS, encode_tree},
    tree::{MAX_MAP_BYTES, MindNode, validate_tree},
};
use crate::{
    ApiError, Result, id, required, retrieval,
    transfer::{export_source_citation, remap_source_citation},
};
use rusqlite::{Connection, params};
use serde::Deserialize;
use serde_json::{Value, json};
use std::collections::HashMap;

fn visit_citations(
    node: &mut MindNode,
    visit: &mut impl FnMut(&mut Value) -> Result<()>,
) -> Result<()> {
    for citation in &mut node.citations {
        visit(citation)?;
    }
    for child in &mut node.children {
        visit_citations(child, visit)?;
    }
    Ok(())
}

pub(crate) fn export_for_bundle(db: &Connection, notebook_id: &str) -> Result<Vec<Value>> {
    let mut maps = db.prepare(
        "SELECT id,title,revision,tree_json,updated_at
         FROM mind_maps WHERE notebook_id=?1 ORDER BY rowid",
    )?;
    let mut entries = maps.query([notebook_id])?;
    let mut output = Vec::new();
    while let Some(entry) = entries.next()? {
        let tree: String = entry.get(3)?;
        if tree.len() > MAX_MAP_BYTES {
            return Err(ApiError::internal("思维导图超过可读取大小"));
        }
        let mut root: MindNode = serde_json::from_str(&tree)?;
        validate_tree(&root)?;
        visit_citations(&mut root, &mut |citation| {
            export_source_citation(db, notebook_id, citation)
        })?;
        output.push(json!({
            "id": entry.get::<_, String>(0)?,
            "title": entry.get::<_, String>(1)?,
            "revision": entry.get::<_, i64>(2)?,
            "root": root,
            "updated_at": entry.get::<_, String>(4)?,
        }));
    }
    Ok(output)
}

pub(crate) fn import_from_bundle(
    db: &Connection,
    notebook_id: &str,
    items: &[Value],
    linked_sources: &HashMap<String, String>,
    chunks: &HashMap<String, retrieval::Chunk>,
) -> Result<HashMap<String, String>> {
    if items.len() > MAX_MAPS {
        return Err(ApiError::validation("备份中的思维导图数量超出限制"));
    }
    let mut map_ids = HashMap::new();
    for entry in items {
        let old_id = required(entry, "id", 100)?;
        if map_ids.contains_key(&old_id) {
            return Err(ApiError::validation("备份中存在重复的思维导图 ID"));
        }
        let title = required(entry, "title", MAX_MAP_TITLE_CHARS)?;
        let updated_at = required(entry, "updated_at", 100)?;
        let revision = entry["revision"]
            .as_i64()
            .filter(|value| *value > 0)
            .ok_or_else(|| ApiError::validation("备份中的思维导图修订号无效"))?;
        let mut root: MindNode = Deserialize::deserialize(&entry["root"])
            .map_err(|_| ApiError::validation("备份中的思维导图节点无效"))?;
        validate_tree(&root)?;
        visit_citations(&mut root, &mut |citation| {
            remap_source_citation(db, notebook_id, citation, linked_sources, chunks)
        })?;
        let (tree, count) = encode_tree(&root)?;
        let new_id = id();
        db.execute(
            "INSERT INTO mind_maps(id,notebook_id,title,revision,node_count,tree_json,updated_at)
             VALUES(?1,?2,?3,?4,?5,?6,?7)",
            params![
                new_id,
                notebook_id,
                title,
                revision,
                count as i64,
                tree,
                updated_at
            ],
        )?;
        map_ids.insert(old_id, new_id);
    }
    Ok(map_ids)
}
