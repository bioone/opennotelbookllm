//! Portable Studio tables carry immutable cell snapshots and revision history.
use super::{
    cells::{Cell, CellCitation, encode_rows, validate_rows},
    revisions::{MAX_REVISIONS, MAX_TABLES},
};
use crate::{ApiError, Result, id, required};
use rusqlite::{Connection, OptionalExtension, params};
use serde::Deserialize;
use serde_json::{Value, json};
use std::collections::{HashMap, HashSet};

struct CellTarget {
    version_id: Option<String>,
}

fn matching_cell(
    db: &Connection,
    notebook_id: &str,
    source_id: &str,
    citation: &CellCitation,
) -> Result<Option<CellTarget>> {
    let target = db
        .prepare_cached(
            "SELECT s.version_id
             FROM notebook_sources AS ns
             JOIN sources AS s ON s.id=ns.source_id
             JOIN source_cells AS c ON c.source_id=s.id
             WHERE ns.notebook_id=?1 AND s.id=?2 AND c.sheet=?3 AND c.coordinate=?4
               AND c.raw_value=?5 AND c.unit IS ?6 AND c.missing=?7",
        )?
        .query_row(
            params![
                notebook_id,
                source_id,
                citation.sheet,
                citation.coordinate,
                citation.raw,
                citation.unit,
                citation.missing,
            ],
            |row| {
                Ok(CellTarget {
                    version_id: row.get(0)?,
                })
            },
        )
        .optional()?;
    Ok(target)
}

fn citations(rows: &mut [Vec<Cell>]) -> impl Iterator<Item = &mut CellCitation> {
    rows.iter_mut()
        .flatten()
        .filter_map(|cell| cell.citation.as_mut())
}

pub(crate) fn export_for_bundle(db: &Connection, notebook_id: &str) -> Result<Vec<Value>> {
    let mut tables = db.prepare(
        "SELECT id, title, current_revision_id, updated_at
         FROM data_tables WHERE notebook_id=?1 ORDER BY rowid",
    )?;
    let mut revisions = db.prepare(
        "SELECT id, revision_number, origin, rows_json, created_at
         FROM data_table_revisions WHERE table_id=?1 ORDER BY revision_number",
    )?;
    let mut items = tables.query([notebook_id])?;
    let mut output = Vec::new();
    while let Some(table) = items.next()? {
        let table_id: String = table.get(0)?;
        let mut revisions_output = Vec::new();
        let mut entries = revisions.query([&table_id])?;
        while let Some(revision) = entries.next()? {
            let raw: String = revision.get(3)?;
            let mut rows: Vec<Vec<Cell>> = serde_json::from_str(&raw)?;
            for citation in citations(&mut rows) {
                if let Some(source_id) = citation.source_id.as_deref() {
                    let current = matching_cell(db, notebook_id, source_id, citation)?;
                    if !current
                        .is_some_and(|target| target.version_id == citation.source_version_id)
                    {
                        citation.source_id = None;
                    }
                }
                // A source version ID is local to this workspace. Snapshots from
                // older versions travel by value and keep their original text.
                citation.source_version_id = None;
            }
            revisions_output.push(json!({
                "id": revision.get::<_, String>(0)?,
                "revision_number": revision.get::<_, i64>(1)?,
                "origin": revision.get::<_, String>(2)?,
                "rows": rows,
                "created_at": revision.get::<_, String>(4)?,
            }));
        }
        output.push(json!({
            "id": table_id,
            "title": table.get::<_, String>(1)?,
            "current_revision_id": table.get::<_, String>(2)?,
            "updated_at": table.get::<_, String>(3)?,
            "revisions": revisions_output,
        }));
    }
    Ok(output)
}

pub(crate) fn import_from_bundle(
    db: &Connection,
    notebook_id: &str,
    items: &[Value],
    linked_sources: &HashMap<String, String>,
) -> Result<()> {
    if items.len() > MAX_TABLES {
        return Err(ApiError::validation("备份中的研究数据表数量超出限制"));
    }
    let mut old_tables = HashSet::new();
    for item in items {
        if !old_tables.insert(required(item, "id", 100)?) {
            return Err(ApiError::validation("备份中存在重复的研究数据表 ID"));
        }
        import_table(db, notebook_id, item, linked_sources)?;
    }
    Ok(())
}

fn decode_rows(revision: &Value) -> Result<Vec<Vec<Cell>>> {
    let rows: Vec<Vec<Cell>> = Deserialize::deserialize(&revision["rows"])
        .map_err(|_| ApiError::validation("备份中的研究数据表单元格格式无效"))?;
    validate_rows(&rows)?;
    Ok(rows)
}

fn import_table(
    db: &Connection,
    notebook_id: &str,
    table: &Value,
    linked_sources: &HashMap<String, String>,
) -> Result<()> {
    let title = required(table, "title", 200)?;
    let current = required(table, "current_revision_id", 100)?;
    let updated_at = required(table, "updated_at", 100)?;
    let revisions = table["revisions"]
        .as_array()
        .filter(|items| (1..=MAX_REVISIONS).contains(&items.len()))
        .ok_or_else(|| ApiError::validation("备份中的研究数据表版本数量无效"))?;
    let head = revisions
        .iter()
        .find(|revision| revision["id"].as_str() == Some(current.as_str()))
        .ok_or_else(|| ApiError::validation("备份中的研究数据表缺少当前版本"))?;
    let dimensions = {
        let rows = decode_rows(head)?;
        (rows.len(), rows[0].len())
    };
    let table_id = id();
    let current_revision_id = id();
    db.execute(
        "INSERT INTO data_tables(id, notebook_id, title, current_revision_id, row_count, column_count, updated_at)
         VALUES(?1, ?2, ?3, ?4, ?5, ?6, ?7)",
        params![table_id, notebook_id, title, current_revision_id, dimensions.0 as i64, dimensions.1 as i64, updated_at],
    )?;
    let mut revision_ids = HashSet::new();
    for (index, revision) in revisions.iter().enumerate() {
        let old_revision = required(revision, "id", 100)?;
        let number = (index + 1) as i64;
        if revision["revision_number"].as_i64() != Some(number)
            || !revision_ids.insert(old_revision.clone())
        {
            return Err(ApiError::validation("备份中的研究数据表版本编号或 ID 无效"));
        }
        let origin = required(revision, "origin", 40)?;
        if !matches!(origin.as_str(), "generated" | "manual_edit" | "restored") {
            return Err(ApiError::validation("备份中的研究数据表版本来源无效"));
        }
        let created_at = required(revision, "created_at", 100)?;
        let mut rows = decode_rows(revision)?;
        if dimensions != (rows.len(), rows[0].len()) {
            return Err(ApiError::validation("备份中的研究数据表版本行列不一致"));
        }
        for citation in citations(&mut rows) {
            let source = citation
                .source_id
                .as_deref()
                .and_then(|old| linked_sources.get(old));
            let target = match source {
                Some(source) => matching_cell(db, notebook_id, source, citation)?,
                None => None,
            };
            citation.source_id = target.as_ref().and(source).cloned();
            citation.source_version_id = target.and_then(|target| target.version_id);
        }
        let revision_id = if old_revision == current {
            current_revision_id.clone()
        } else {
            id()
        };
        let rows_json = encode_rows(&rows)?;
        db.execute(
            "INSERT INTO data_table_revisions(id, table_id, revision_number, origin, rows_json, created_at)
             VALUES(?1, ?2, ?3, ?4, ?5, ?6)",
            params![revision_id, table_id, number, origin, rows_json, created_at],
        )?;
    }
    Ok(())
}
