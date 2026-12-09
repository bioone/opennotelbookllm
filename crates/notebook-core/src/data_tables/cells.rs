//! Workbook coordinates, table cells and saved evidence invariants.
use crate::{ApiError, Result, retrieval};
use serde::{Deserialize, Serialize};
use serde_json::json;
use std::collections::HashSet;

const MAX_RANGES: usize = 32;
const MAX_CELLS: usize = 2_000;
const MAX_ROWS: usize = MAX_CELLS;
const MAX_COLS: usize = MAX_CELLS;
pub(super) const MAX_REVISION_BYTES: usize = 16 * 1024 * 1024;
const MAX_VALUE_CHARS: usize = 4_000;
const MAX_UNIT_CHARS: usize = 32;
const MAX_SHEET_CHARS: usize = 200;
const MAX_TITLE_CHARS: usize = 200;
pub(super) const XLSX_MAX_ROW: usize = 1_048_576;
pub(super) const XLSX_MAX_COLUMN: usize = 16_384;

#[derive(Clone, Copy, Debug, Deserialize, PartialEq, Eq, Serialize)]
#[serde(rename_all = "snake_case")]
pub(super) enum CellOrigin {
    Source,
    Missing,
    Manual,
}

#[derive(Clone, Debug, Deserialize, PartialEq, Eq, Serialize)]
pub(super) struct Cell {
    pub(super) value: Option<String>,
    pub(super) unit: Option<String>,
    pub(super) origin: CellOrigin,
    pub(super) citation: Option<CellCitation>,
}

#[derive(Clone, Debug, Deserialize, PartialEq, Eq, Serialize)]
pub(super) struct CellCitation {
    pub(super) source_id: Option<String>,
    pub(super) source_title: String,
    pub(super) source_version_id: Option<String>,
    pub(super) sheet: String,
    pub(super) coordinate: String,
    pub(super) raw: String,
    pub(super) unit: Option<String>,
    pub(super) missing: bool,
    pub(super) content_hash: String,
}

impl CellCitation {
    pub(super) fn valid_digest(&self) -> bool {
        self.content_hash
            == cell_digest(
                &self.sheet,
                &self.coordinate,
                &self.raw,
                self.unit.as_deref(),
                self.missing,
            )
    }
}

pub(super) fn cell_digest(
    sheet: &str,
    coordinate: &str,
    raw: &str,
    unit: Option<&str>,
    missing: bool,
) -> String {
    retrieval::hash(&json!([sheet, coordinate, raw, unit, missing]).to_string())
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(super) struct CellAddress {
    pub(super) row: usize,
    pub(super) column: usize,
}

impl CellAddress {
    fn parse(value: &str) -> Result<Self> {
        let invalid = || ApiError::validation("表格坐标应为 A1 至 XFD1048576");
        let letters = value.bytes().take_while(u8::is_ascii_alphabetic).count();
        if !(1..=3).contains(&letters) || value.len() > 10 {
            return Err(invalid());
        }
        let (column, row) = value.split_at(letters);
        let column = column.bytes().fold(0usize, |value, byte| {
            value * 26 + usize::from(byte.to_ascii_uppercase() - b'A' + 1)
        });
        let row = row
            .parse::<usize>()
            .ok()
            .filter(|_| !row.starts_with('0') && row.bytes().all(|byte| byte.is_ascii_digit()))
            .ok_or_else(invalid)?;
        if !(1..=XLSX_MAX_ROW).contains(&row) || column > XLSX_MAX_COLUMN {
            return Err(invalid());
        }
        Ok(Self { row, column })
    }

    pub(super) fn a1(self) -> String {
        let mut column = self.column;
        let mut letters = Vec::new();
        while column > 0 {
            column -= 1;
            letters.push(char::from(b'A' + (column % 26) as u8));
            column /= 26;
        }
        let mut label: String = letters.into_iter().rev().collect();
        label.push_str(&self.row.to_string());
        label
    }
}

pub(super) struct CellRange {
    pub(super) start: CellAddress,
    pub(super) end: CellAddress,
}

impl CellRange {
    fn parse(text: &str) -> Result<Self> {
        let (start, end) = text.split_once(':').unwrap_or((text, text));
        let start = CellAddress::parse(start.trim())?;
        let end = CellAddress::parse(end.trim())?;
        if start.row > end.row || start.column > end.column {
            return Err(ApiError::validation("表格范围的结束位置须在起点右下方"));
        }
        Ok(Self { start, end })
    }
    pub(super) fn width(&self) -> usize {
        self.end.column - self.start.column + 1
    }
    fn height(&self) -> usize {
        self.end.row - self.start.row + 1
    }
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
pub(super) struct SourceRange {
    pub(super) source_id: String,
    pub(super) sheet: String,
    range: String,
}

pub(super) struct NewTable {
    pub(super) title: String,
    pub(super) ranges: Vec<(SourceRange, CellRange)>,
    pub(super) row_count: usize,
    pub(super) column_count: usize,
}

impl NewTable {
    pub(super) fn prepare(title: String, sources: Vec<SourceRange>) -> Result<Self> {
        let title = title.trim().to_owned();
        if title.is_empty()
            || !text_fits(&title, MAX_TITLE_CHARS)
            || sources.is_empty()
            || sources.len() > MAX_RANGES
        {
            return Err(ApiError::validation(
                "请填写有效的表格标题和 1 至 32 个来源范围",
            ));
        }
        let ranges = sources
            .into_iter()
            .map(|item| {
                if item.source_id.is_empty()
                    || !text_fits(&item.source_id, 100)
                    || item.sheet.trim().is_empty()
                    || !text_fits(&item.sheet, MAX_SHEET_CHARS)
                {
                    return Err(ApiError::validation("来源或工作表名称无效"));
                }
                let range = CellRange::parse(&item.range)?;
                Ok((item, range))
            })
            .collect::<Result<Vec<_>>>()?;
        let column_count = ranges[0].1.width();
        let row_count = ranges
            .iter()
            .map(|(_, range)| range.height())
            .sum::<usize>();
        if ranges
            .iter()
            .any(|(_, range)| range.width() != column_count)
            || row_count.saturating_mul(column_count) > MAX_CELLS
        {
            return Err(ApiError::validation(
                "追加的范围须使用相同列数，数据表最多包含 2000 格",
            ));
        }
        Ok(Self {
            title,
            ranges,
            row_count,
            column_count,
        })
    }
}

fn text_fits(value: &str, max: usize) -> bool {
    !value.contains('\0') && value.chars().count() <= max
}

pub(super) fn display_value(raw: &str, unit: Option<&str>) -> String {
    unit.and_then(|unit| raw.trim_end().strip_suffix(unit))
        .map(str::trim)
        .filter(|value| !value.is_empty())
        .unwrap_or(raw)
        .to_owned()
}

fn valid_cell_values(value: Option<&str>, unit: Option<&str>) -> bool {
    value.is_none_or(|text| text_fits(text, MAX_VALUE_CHARS))
        && unit.is_none_or(|text| {
            value.is_some() && !text.trim().is_empty() && text_fits(text, MAX_UNIT_CHARS)
        })
}

pub(super) fn validate_rows(rows: &[Vec<Cell>]) -> Result<()> {
    let columns = rows.first().map_or(0, Vec::len);
    if columns == 0
        || columns > MAX_COLS
        || rows.len() > MAX_ROWS
        || columns.saturating_mul(rows.len()) > MAX_CELLS
        || rows.iter().any(|row| row.len() != columns)
    {
        return Err(ApiError::validation(
            "数据表必须为同宽矩形且最多包含 2000 格",
        ));
    }
    for cell in rows.iter().flatten() {
        if !valid_cell_values(cell.value.as_deref(), cell.unit.as_deref()) {
            return Err(ApiError::validation("数据表单元格的值或单位无效"));
        }
        if let Some(citation) = &cell.citation {
            if citation.sheet.trim().is_empty()
                || !text_fits(&citation.sheet, MAX_SHEET_CHARS)
                || citation.source_title.trim().is_empty()
                || !text_fits(&citation.source_title, 500)
                || citation
                    .source_id
                    .as_deref()
                    .is_some_and(|id| id.is_empty() || !text_fits(id, 100))
                || citation.source_version_id.as_deref().is_some_and(|id| {
                    citation.source_id.is_none() || id.is_empty() || !text_fits(id, 100)
                })
                || !valid_cell_values(Some(&citation.raw), citation.unit.as_deref())
                || (citation.missing && (!citation.raw.is_empty() || citation.unit.is_some()))
                || !citation.valid_digest()
            {
                return Err(ApiError::validation("数据表引用快照无效"));
            }
            CellAddress::parse(&citation.coordinate)?;
        }
        let valid_origin = match cell.origin {
            CellOrigin::Source => cell.citation.as_ref().is_some_and(|citation| {
                !citation.missing
                    && cell.unit == citation.unit
                    && cell.value.as_deref()
                        == Some(display_value(&citation.raw, citation.unit.as_deref()).as_str())
            }),
            CellOrigin::Missing => {
                cell.value.is_none()
                    && cell
                        .citation
                        .as_ref()
                        .is_none_or(|citation| citation.missing)
            }
            CellOrigin::Manual => true,
        };
        if !valid_origin {
            return Err(ApiError::validation("单元格的值与其标记的来源不一致"));
        }
    }
    Ok(())
}

pub(super) fn encode_rows(rows: &[Vec<Cell>]) -> Result<String> {
    validate_rows(rows)?;
    let encoded = serde_json::to_string(rows)?;
    if encoded.len() > MAX_REVISION_BYTES {
        return Err(ApiError::validation("数据表快照超过 16 MB，请缩小所选范围"));
    }
    Ok(encoded)
}

fn nullable_text<'de, D: serde::Deserializer<'de>>(
    decoder: D,
) -> std::result::Result<Option<String>, D::Error> {
    Option::<String>::deserialize(decoder)
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
pub(super) struct Edit {
    row: usize,
    column: usize,
    #[serde(deserialize_with = "nullable_text")]
    value: Option<String>,
    #[serde(deserialize_with = "nullable_text")]
    unit: Option<String>,
}

pub(super) fn validate_edit_count(edits: &[Edit]) -> Result<()> {
    if edits.is_empty() || edits.len() > MAX_CELLS {
        return Err(ApiError::validation("请提交 1 至 2000 个单元格编辑"));
    }
    Ok(())
}

pub(super) fn apply_edits(rows: &mut [Vec<Cell>], edits: Vec<Edit>) -> Result<bool> {
    let mut seen = HashSet::new();
    let mut changed = false;
    for edit in edits {
        if !seen.insert((edit.row, edit.column)) {
            return Err(ApiError::validation("同一次编辑中不能重复指定单元格"));
        }
        if !valid_cell_values(edit.value.as_deref(), edit.unit.as_deref()) {
            return Err(ApiError::validation("编辑的值或单位无效"));
        }
        let cell = rows
            .get_mut(edit.row)
            .and_then(|row| row.get_mut(edit.column))
            .ok_or_else(|| ApiError::validation("编辑的单元格超出表格的行列范围"))?;
        if cell.value != edit.value || cell.unit != edit.unit {
            cell.value = edit.value;
            cell.unit = edit.unit;
            cell.origin = CellOrigin::Manual;
            changed = true;
        }
    }
    Ok(changed)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parse_rectangles_without_losing_multi_letter_coordinates() {
        let range = CellRange::parse("aa8:AC10").unwrap();
        assert_eq!(range.start.a1(), "AA8");
        assert_eq!(range.end.a1(), "AC10");
        assert_eq!((range.height(), range.width()), (3, 3));
        for invalid in ["A0", "A01", "A+1", "XFE1", "A1048577", "B1:A1", "A1:B1:C1"] {
            assert!(CellRange::parse(invalid).is_err(), "accepted {invalid}");
        }
    }

    #[test]
    fn a_null_edit_must_be_explicit() {
        let absent_value = json!({"row":0,"column":0,"unit":null});
        assert!(serde_json::from_value::<Edit>(absent_value).is_err());
        let clear: Edit =
            serde_json::from_value(json!({"row":0,"column":0,"value":null,"unit":null})).unwrap();
        assert!(clear.value.is_none());
    }
}
