//! Scope-checked reads of workbook sources and live citation targets.
use super::cells::{
    Cell, CellAddress, CellCitation, CellOrigin, CellRange, SourceRange, cell_digest, display_value,
};
use crate::{ApiError, Result};
use rusqlite::{Connection, OptionalExtension, params};
use std::collections::HashMap;

pub(super) fn copy_range(
    db: &Connection,
    notebook_id: &str,
    selection: &SourceRange,
    range: &CellRange,
    rows: &mut Vec<Vec<Cell>>,
) -> Result<()> {
    let (source_title, version_id): (String, Option<String>) = db
        .query_row(
            "SELECT s.title,s.version_id FROM sources s
             JOIN notebook_sources ns ON ns.source_id=s.id
             WHERE ns.notebook_id=?1 AND s.id=?2 AND s.status='ready'",
            params![notebook_id, selection.source_id],
            |row| Ok((row.get(0)?, row.get(1)?)),
        )
        .optional()?
        .ok_or_else(|| ApiError::validation("表格来源不在当前笔记本中"))?;
    let mut stmt = db.prepare(
        "SELECT coordinate,raw_value,unit,missing FROM source_cells
         WHERE source_id=?1 AND sheet=?2",
    )?;
    let cells: HashMap<String, (String, Option<String>, bool)> = stmt
        .query_map(params![selection.source_id, selection.sheet], |row| {
            Ok((row.get(0)?, (row.get(1)?, row.get(2)?, row.get(3)?)))
        })?
        .collect::<std::result::Result<_, _>>()?;
    if cells.is_empty() {
        return Err(ApiError::validation("该来源没有所选工作表的单元格"));
    }
    for row in range.start.row..=range.end.row {
        let mut output = Vec::with_capacity(range.width());
        for column in range.start.column..=range.end.column {
            let coordinate = CellAddress { row, column }.a1();
            let cell = match cells.get(&coordinate) {
                Some((raw, unit, missing)) => Cell {
                    value: (!missing).then(|| display_value(raw, unit.as_deref())),
                    unit: unit.clone(),
                    origin: if *missing {
                        CellOrigin::Missing
                    } else {
                        CellOrigin::Source
                    },
                    citation: Some(CellCitation {
                        source_id: Some(selection.source_id.clone()),
                        source_title: source_title.clone(),
                        source_version_id: version_id.clone(),
                        sheet: selection.sheet.clone(),
                        content_hash: cell_digest(
                            &selection.sheet,
                            &coordinate,
                            raw,
                            unit.as_deref(),
                            *missing,
                        ),
                        coordinate,
                        raw: raw.clone(),
                        unit: unit.clone(),
                        missing: *missing,
                    }),
                },
                None => Cell {
                    value: None,
                    unit: None,
                    origin: CellOrigin::Missing,
                    citation: None,
                },
            };
            output.push(cell);
        }
        rows.push(output);
    }
    Ok(())
}

pub(super) fn opens_current_cell(
    db: &Connection,
    notebook_id: &str,
    citation: &CellCitation,
) -> Result<bool> {
    let (Some(source_id), Some(version_id)) = (&citation.source_id, &citation.source_version_id)
    else {
        return Ok(false);
    };
    if !citation.valid_digest() {
        return Ok(false);
    }
    Ok(db.query_row(
        "SELECT EXISTS(
            SELECT 1 FROM source_cells c
            JOIN sources s ON s.id=c.source_id
            JOIN notebook_sources ns ON ns.source_id=s.id
            WHERE s.id=?1 AND s.version_id=?2 AND ns.notebook_id=?3 AND s.status='ready'
              AND c.sheet=?4 AND c.coordinate=?5 AND c.raw_value=?6 AND c.unit IS ?7
              AND c.missing=?8
        )",
        params![
            source_id,
            version_id,
            notebook_id,
            citation.sheet,
            citation.coordinate,
            citation.raw,
            citation.unit,
            citation.missing
        ],
        |row| row.get(0),
    )?)
}
