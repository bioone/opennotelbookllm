//! SQLite table headers and append-only revisions, with transaction ownership.
use super::{
    cells::{Cell, CellCitation, Edit, MAX_REVISION_BYTES, NewTable, apply_edits, encode_rows},
    sources::{copy_range, opens_current_cell},
};
use crate::{ApiError, Result, id, jobs, now, store};
use rusqlite::{Connection, OptionalExtension, Row, TransactionBehavior, params};
use serde::Serialize;

pub(super) const MAX_TABLES: usize = 100;
pub(super) const MAX_REVISIONS: usize = 50;

#[derive(Serialize)]
pub(crate) struct TableSummary {
    id: String,
    notebook_id: String,
    title: String,
    current_revision_id: String,
    revision_number: i64,
    row_count: u32,
    column_count: u32,
    updated_at: String,
}

#[derive(Serialize)]
struct Revision {
    id: String,
    revision_number: i64,
    origin: String,
    created_at: String,
}

#[derive(Serialize)]
pub(super) struct TableDetail {
    table: TableSummary,
    revision: Revision,
    revisions: Vec<Revision>,
    rows: Vec<Vec<Cell>>,
}

pub(crate) fn migrate(db: &Connection) -> Result<()> {
    db.execute_batch(
        "CREATE TABLE IF NOT EXISTS data_tables(
            id TEXT PRIMARY KEY,
            notebook_id TEXT NOT NULL REFERENCES notebooks(id) ON DELETE CASCADE,
            title TEXT NOT NULL,
            current_revision_id TEXT NOT NULL,
            row_count INTEGER NOT NULL CHECK(row_count>0),
            column_count INTEGER NOT NULL CHECK(column_count>0),
            updated_at TEXT NOT NULL
         );
         CREATE INDEX IF NOT EXISTS idx_data_tables_notebook ON data_tables(notebook_id,updated_at,id);
         CREATE TABLE IF NOT EXISTS data_table_revisions(
            id TEXT PRIMARY KEY,
            table_id TEXT NOT NULL REFERENCES data_tables(id) ON DELETE CASCADE,
            revision_number INTEGER NOT NULL CHECK(revision_number>0),
            origin TEXT NOT NULL CHECK(origin IN ('generated','manual_edit','restored')),
            rows_json TEXT NOT NULL,
            created_at TEXT NOT NULL,
            UNIQUE(table_id,revision_number)
         );
         UPDATE schema_meta SET version=28;",
    )?;
    Ok(())
}

const TABLES: &str = "SELECT t.id,t.notebook_id,t.title,t.current_revision_id,r.revision_number,
    t.row_count,t.column_count,t.updated_at FROM data_tables t JOIN data_table_revisions r
    ON r.id=t.current_revision_id AND r.table_id=t.id WHERE t.notebook_id=?1";

fn read_table(row: &Row<'_>) -> rusqlite::Result<TableSummary> {
    Ok(TableSummary {
        id: row.get(0)?,
        notebook_id: row.get(1)?,
        title: row.get(2)?,
        current_revision_id: row.get(3)?,
        revision_number: row.get(4)?,
        row_count: row.get(5)?,
        column_count: row.get(6)?,
        updated_at: row.get(7)?,
    })
}

pub(crate) fn list_for_notebook(db: &Connection, notebook_id: &str) -> Result<Vec<TableSummary>> {
    let mut stmt = db.prepare(&format!("{TABLES} ORDER BY t.updated_at DESC,t.id"))?;
    Ok(stmt
        .query_map([notebook_id], read_table)?
        .collect::<std::result::Result<_, _>>()?)
}

fn load_table(db: &Connection, notebook_id: &str, table_id: &str) -> Result<TableSummary> {
    db.query_row(
        &format!("{TABLES} AND t.id=?2"),
        params![notebook_id, table_id],
        read_table,
    )
    .optional()?
    .ok_or_else(|| ApiError::missing("数据表"))
}

fn read_revision(row: &Row<'_>) -> rusqlite::Result<Revision> {
    Ok(Revision {
        id: row.get(0)?,
        revision_number: row.get(1)?,
        origin: row.get(2)?,
        created_at: row.get(3)?,
    })
}

fn load_revision(
    db: &Connection,
    table: &TableSummary,
    revision_id: &str,
) -> Result<(Revision, Vec<Vec<Cell>>)> {
    let (revision, rows): (Revision, String) = db
        .query_row(
            "SELECT id,revision_number,origin,created_at,rows_json
             FROM data_table_revisions WHERE table_id=?1 AND id=?2",
            params![table.id, revision_id],
            |row| Ok((read_revision(row)?, row.get(4)?)),
        )
        .optional()?
        .ok_or_else(|| ApiError::missing("数据表修订"))?;
    if rows.len() > MAX_REVISION_BYTES {
        return Err(ApiError::internal("数据表修订超出可读取大小"));
    }
    let rows: Vec<Vec<Cell>> = serde_json::from_str(&rows)?;
    if rows.len() != table.row_count as usize
        || rows
            .iter()
            .any(|row| row.len() != table.column_count as usize)
    {
        return Err(ApiError::internal("数据表修订的行列与表格不一致"));
    }
    Ok((revision, rows))
}

fn load_detail(
    db: &Connection,
    table: TableSummary,
    revision_id: Option<&str>,
) -> Result<TableDetail> {
    let (revision, rows) = load_revision(
        db,
        &table,
        revision_id.unwrap_or(&table.current_revision_id),
    )?;
    let mut stmt = db.prepare(
        "SELECT id,revision_number,origin,created_at FROM data_table_revisions
         WHERE table_id=?1 ORDER BY revision_number DESC",
    )?;
    let revisions = stmt
        .query_map([&table.id], read_revision)?
        .collect::<std::result::Result<_, _>>()?;
    Ok(TableDetail {
        table,
        revision,
        revisions,
        rows,
    })
}

pub(super) fn checked_list(db: &Connection, notebook_id: &str) -> Result<Vec<TableSummary>> {
    store::notebook(db, notebook_id)?;
    list_for_notebook(db, notebook_id)
}

pub(super) fn detail(
    db: &Connection,
    notebook_id: &str,
    table_id: &str,
    revision_id: Option<&str>,
) -> Result<TableDetail> {
    let tx = db.unchecked_transaction()?;
    let table = load_table(&tx, notebook_id, table_id)?;
    load_detail(&tx, table, revision_id)
}

pub(super) fn create(
    db: &mut Connection,
    notebook_id: &str,
    new_table: NewTable,
) -> Result<TableDetail> {
    let tx = db.transaction_with_behavior(TransactionBehavior::Immediate)?;
    store::notebook(&tx, notebook_id)?;
    let count: i64 = tx.query_row(
        "SELECT count(*) FROM data_tables WHERE notebook_id=?1",
        [notebook_id],
        |row| row.get(0),
    )?;
    if count >= MAX_TABLES as i64 {
        return Err(ApiError::validation("这个笔记本已达到 100 张数据表"));
    }
    let mut rows = Vec::with_capacity(new_table.row_count);
    for (selection, range) in new_table.ranges {
        copy_range(&tx, notebook_id, &selection, &range, &mut rows)?;
    }
    let table_id = id();
    let revision_id = id();
    let timestamp = now();
    tx.execute(
        "INSERT INTO data_tables(id,notebook_id,title,current_revision_id,row_count,column_count,updated_at)
         VALUES(?1,?2,?3,?4,?5,?6,?7)",
        params![table_id, notebook_id, new_table.title, revision_id, new_table.row_count as u32, new_table.column_count as u32, timestamp],
    )?;
    tx.execute(
        "INSERT INTO data_table_revisions(id,table_id,revision_number,origin,rows_json,created_at)
         VALUES(?1,?2,1,'generated',?3,?4)",
        params![revision_id, table_id, encode_rows(&rows)?, timestamp],
    )?;
    store::touch(&tx, notebook_id)?;
    let detail = load_detail(&tx, load_table(&tx, notebook_id, &table_id)?, None)?;
    tx.commit()?;
    Ok(detail)
}

fn ensure_base(table: &TableSummary, base_revision_id: &str) -> Result<()> {
    if table.current_revision_id != base_revision_id {
        return Err(jobs::conflict("数据表已更新，请重新载入再编辑"));
    }
    Ok(())
}

fn append_revision(
    db: &Connection,
    table: TableSummary,
    rows: &[Vec<Cell>],
    origin: &str,
) -> Result<TableDetail> {
    if table.revision_number >= MAX_REVISIONS as i64 {
        return Err(ApiError::validation(
            "数据表已达到 50 个修订，请导出后新建数据表",
        ));
    }
    let timestamp = now();
    let revision_id = id();
    db.execute(
        "INSERT INTO data_table_revisions(id,table_id,revision_number,origin,rows_json,created_at)
         VALUES(?1,?2,?3,?4,?5,?6)",
        params![
            revision_id,
            table.id,
            table.revision_number + 1,
            origin,
            encode_rows(rows)?,
            timestamp
        ],
    )?;
    db.execute(
        "UPDATE data_tables SET current_revision_id=?1,updated_at=?2 WHERE id=?3",
        params![revision_id, timestamp, table.id],
    )?;
    store::touch(db, &table.notebook_id)?;
    load_detail(db, load_table(db, &table.notebook_id, &table.id)?, None)
}

pub(super) fn edit(
    db: &mut Connection,
    notebook_id: &str,
    table_id: &str,
    base_revision_id: &str,
    edits: Vec<Edit>,
) -> Result<TableDetail> {
    let tx = db.transaction_with_behavior(TransactionBehavior::Immediate)?;
    let table = load_table(&tx, notebook_id, table_id)?;
    ensure_base(&table, base_revision_id)?;
    let (_, mut rows) = load_revision(&tx, &table, &table.current_revision_id)?;
    let detail = if apply_edits(&mut rows, edits)? {
        append_revision(&tx, table, &rows, "manual_edit")?
    } else {
        load_detail(&tx, table, None)?
    };
    tx.commit()?;
    Ok(detail)
}

pub(super) fn restore(
    db: &mut Connection,
    notebook_id: &str,
    table_id: &str,
    base_revision_id: &str,
    revision_id: &str,
) -> Result<TableDetail> {
    let tx = db.transaction_with_behavior(TransactionBehavior::Immediate)?;
    let table = load_table(&tx, notebook_id, table_id)?;
    ensure_base(&table, base_revision_id)?;
    let (_, rows) = load_revision(&tx, &table, revision_id)?;
    let detail = append_revision(&tx, table, &rows, "restored")?;
    tx.commit()?;
    Ok(detail)
}

#[derive(Serialize)]
pub(super) struct CitationResolution {
    open_current: bool,
    citation: CellCitation,
}

pub(super) fn resolve(
    db: &Connection,
    notebook_id: &str,
    table_id: &str,
    revision_id: &str,
    row: usize,
    column: usize,
) -> Result<CitationResolution> {
    let tx = db.unchecked_transaction()?;
    let table = load_table(&tx, notebook_id, table_id)?;
    let (_, rows) = load_revision(&tx, &table, revision_id)?;
    let citation = rows
        .into_iter()
        .nth(row)
        .and_then(|row| row.into_iter().nth(column))
        .and_then(|cell| cell.citation)
        .ok_or_else(|| ApiError::missing("单元格引用"))?;
    let open_current = opens_current_cell(&tx, notebook_id, &citation)?;
    Ok(CitationResolution {
        open_current,
        citation,
    })
}

pub(super) fn rows_for_export(
    db: &Connection,
    notebook_id: &str,
    table_id: &str,
    revision_id: &str,
) -> Result<(String, Vec<Vec<Cell>>)> {
    let tx = db.unchecked_transaction()?;
    let table = load_table(&tx, notebook_id, table_id)?;
    let (_, rows) = load_revision(&tx, &table, revision_id)?;
    Ok((table.title, rows))
}
