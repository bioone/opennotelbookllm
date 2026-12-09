use super::cells::{Cell, CellAddress, CellOrigin, XLSX_MAX_COLUMN, XLSX_MAX_ROW};
use crate::{ApiError, Result};
use std::{
    fmt::Write as _,
    io::{Cursor, Write as _},
};
use zip::{CompressionMethod, ZipWriter, write::SimpleFileOptions};

const CONTENT_TYPES: &str = r#"<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">
<Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>
<Default Extension="xml" ContentType="application/xml"/>
<Override PartName="/xl/workbook.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml"/>
<Override PartName="/xl/styles.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.styles+xml"/>
<Override PartName="/xl/worksheets/sheet1.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml"/>
<Override PartName="/xl/worksheets/sheet2.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml"/>
</Types>"#;
const ROOT_RELS: &str = r#"<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">
<Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="xl/workbook.xml"/>
</Relationships>"#;
const WORKBOOK: &str = r#"<workbook xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships">
<bookViews><workbookView/></bookViews><sheets><sheet name="数据" sheetId="1" r:id="rId1"/><sheet name="证据" sheetId="2" r:id="rId2"/></sheets>
</workbook>"#;
const WORKBOOK_RELS: &str = r#"<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">
<Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="worksheets/sheet1.xml"/>
<Relationship Id="rId2" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="worksheets/sheet2.xml"/>
<Relationship Id="rId3" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/styles" Target="styles.xml"/>
</Relationships>"#;
const STYLES: &str = r#"<styleSheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main">
<fonts count="2"><font><sz val="11"/><name val="Calibri"/></font><font><b/><sz val="11"/><color rgb="FFFFFFFF"/><name val="Calibri"/></font></fonts>
<fills count="3"><fill><patternFill patternType="none"/></fill><fill><patternFill patternType="gray125"/></fill><fill><patternFill patternType="solid"><fgColor rgb="FF264862"/><bgColor indexed="64"/></patternFill></fill></fills>
<borders count="1"><border><left/><right/><top/><bottom/><diagonal/></border></borders>
<cellStyleXfs count="1"><xf numFmtId="0" fontId="0" fillId="0" borderId="0"/></cellStyleXfs>
<cellXfs count="2"><xf numFmtId="0" fontId="0" fillId="0" borderId="0" xfId="0"/><xf numFmtId="0" fontId="1" fillId="2" borderId="0" xfId="0" applyFont="1" applyFill="1"/></cellXfs>
<cellStyles count="1"><cellStyle name="Normal" xfId="0" builtinId="0"/></cellStyles></styleSheet>"#;

const EVIDENCE_HEADERS: [&str; 13] = [
    "数据格",
    "状态",
    "当前值",
    "单位",
    "缺失原因",
    "原始值",
    "原始单位",
    "来源标题",
    "来源 ID",
    "来源版本",
    "来源工作表",
    "来源坐标",
    "证据 SHA-256",
];
const EVIDENCE_WIDTHS: [usize; 13] = [12, 12, 28, 12, 28, 28, 12, 32, 40, 40, 22, 14, 68];

// row and column are one-based, as they are in worksheet XML.
fn address(row: usize, column: usize) -> String {
    CellAddress { row, column }.a1()
}

fn worksheet(widths: &[usize], evidence: bool) -> String {
    let mut xml = String::from(
        r#"<worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main">"#,
    );
    if evidence {
        xml.push_str(r#"<sheetViews><sheetView workbookViewId="0"><pane ySplit="1" topLeftCell="A2" activePane="bottomLeft" state="frozen"/></sheetView></sheetViews>"#);
    }
    if !widths.is_empty() {
        xml.push_str("<cols>");
        for (index, width) in widths.iter().enumerate() {
            let col = index + 1;
            write!(
                xml,
                r#"<col min="{col}" max="{col}" width="{width}" customWidth="1"/>"#
            )
            .unwrap();
        }
        xml.push_str("</cols>");
    }
    xml.push_str("<sheetData>");
    xml
}

fn string_cell(xml: &mut String, coordinate: &str, value: &str, header: bool) -> Result<()> {
    if value.encode_utf16().count() > 32_767 {
        return Err(ApiError::validation("单元格文本超出 Excel 长度上限。"));
    }
    let style = if header { r#" s="1""# } else { "" };
    write!(
        xml,
        r#"<c r="{coordinate}" t="inlineStr"{style}><is><t xml:space="preserve">"#
    )
    .unwrap();
    for (at, ch) in value.char_indices() {
        match ch {
            '&' => xml.push_str("&amp;"),
            '<' => xml.push_str("&lt;"),
            '>' => xml.push_str("&gt;"),
            // SpreadsheetML represents characters XML cannot carry using ST_Xstring.
            // CR also needs this representation because XML normalizes literal CR to LF.
            '\r'
            | '\u{0}'..='\u{8}'
            | '\u{b}'..='\u{c}'
            | '\u{e}'..='\u{1f}'
            | '\u{fffe}'
            | '\u{ffff}' => {
                write!(xml, "_x{:04X}_", u32::from(ch)).unwrap();
            }
            '_' if value.as_bytes().get(at + 1..at + 7).is_some_and(|tail| {
                matches!(tail[0], b'x' | b'X')
                    && tail[1..5].iter().all(u8::is_ascii_hexdigit)
                    && tail[5] == b'_'
            }) =>
            {
                xml.push_str("_x005F_")
            }
            _ => xml.push(ch),
        }
    }
    xml.push_str("</t></is></c>");
    Ok(())
}

fn data_sheet(rows: &[Vec<Cell>]) -> Result<String> {
    let columns = rows.iter().map(Vec::len).max().unwrap_or(0);
    let mut widths = vec![12; columns];
    for row in rows {
        for (col, cell) in row.iter().enumerate() {
            if let Some(value) = &cell.value {
                let width = value
                    .lines()
                    .map(|line| {
                        line.chars()
                            .map(|ch| if ch.is_ascii() { 1 } else { 2 })
                            .sum::<usize>()
                    })
                    .max()
                    .unwrap_or(0);
                widths[col] = widths[col].max((width + 2).min(60));
            }
        }
    }
    let mut xml = worksheet(&widths, false);
    for (r, row) in rows.iter().enumerate() {
        let row_number = r + 1;
        write!(xml, r#"<row r="{row_number}">"#).unwrap();
        for (col, cell) in row.iter().enumerate() {
            let coordinate = address(row_number, col + 1);
            if let Some(value) = &cell.value {
                string_cell(&mut xml, &coordinate, value, false)?;
            } else if cell.citation.is_some() || matches!(cell.origin, CellOrigin::Manual) {
                // An explicit source blank exists in the sheet. A missing coordinate does not.
                write!(xml, r#"<c r="{coordinate}"/>"#).unwrap();
            }
        }
        xml.push_str("</row>");
    }
    xml.push_str("</sheetData></worksheet>");
    Ok(xml)
}

fn evidence_sheet(rows: &[Vec<Cell>]) -> Result<String> {
    let mut xml = worksheet(&EVIDENCE_WIDTHS, true);
    xml.push_str(r#"<row r="1" ht="22" customHeight="1">"#);
    for (col, header) in EVIDENCE_HEADERS.iter().enumerate() {
        string_cell(&mut xml, &address(1, col + 1), header, true)?;
    }
    xml.push_str("</row>");
    let mut evidence_row = 1;
    for (r, row) in rows.iter().enumerate() {
        for (col, cell) in row.iter().enumerate() {
            evidence_row += 1;
            let coordinate = address(r + 1, col + 1);
            let origin = match cell.origin {
                CellOrigin::Manual => "手工",
                CellOrigin::Missing => "缺失",
                CellOrigin::Source => "来源",
            };
            let citation = cell.citation.as_ref();
            let reason = if citation.is_some_and(|c| c.missing) {
                Some("源单元格为空")
            } else if matches!(cell.origin, CellOrigin::Missing) {
                Some("源工作表中没有该坐标")
            } else if cell.value.is_none() {
                Some("手工留空")
            } else {
                None
            };
            let fields = [
                Some(coordinate.as_str()),
                Some(origin),
                cell.value.as_deref(),
                cell.unit.as_deref(),
                reason,
                citation.map(|c| c.raw.as_str()),
                citation.and_then(|c| c.unit.as_deref()),
                citation.map(|c| c.source_title.as_str()),
                citation.and_then(|c| c.source_id.as_deref()),
                citation.and_then(|c| c.source_version_id.as_deref()),
                citation.map(|c| c.sheet.as_str()),
                citation.map(|c| c.coordinate.as_str()),
                citation.map(|c| c.content_hash.as_str()),
            ];
            write!(xml, r#"<row r="{evidence_row}">"#).unwrap();
            for (index, value) in fields.into_iter().enumerate() {
                if let Some(value) = value {
                    string_cell(&mut xml, &address(evidence_row, index + 1), value, false)?;
                }
            }
            xml.push_str("</row>");
        }
    }
    write!(
        xml,
        r#"</sheetData><autoFilter ref="A1:M{evidence_row}"/></worksheet>"#
    )
    .unwrap();
    Ok(xml)
}

pub(super) fn write(rows: &[Vec<Cell>]) -> Result<Vec<u8>> {
    if rows.len() > XLSX_MAX_ROW
        || rows.iter().any(|row| row.len() > XLSX_MAX_COLUMN)
        || rows.iter().map(Vec::len).sum::<usize>() >= XLSX_MAX_ROW
    {
        return Err(ApiError::validation("导出数据超过 Excel 单表行列上限。"));
    }
    let data = data_sheet(rows)?;
    let evidence = evidence_sheet(rows)?;
    let mut zip = ZipWriter::new(Cursor::new(Vec::new()));
    let options = SimpleFileOptions::default().compression_method(CompressionMethod::Stored);
    for (name, xml) in [
        ("[Content_Types].xml", CONTENT_TYPES),
        ("_rels/.rels", ROOT_RELS),
        ("xl/workbook.xml", WORKBOOK),
        ("xl/_rels/workbook.xml.rels", WORKBOOK_RELS),
        ("xl/styles.xml", STYLES),
        ("xl/worksheets/sheet1.xml", &data),
        ("xl/worksheets/sheet2.xml", &evidence),
    ] {
        zip.start_file(name, options)
            .map_err(|_| ApiError::internal("无法创建 XLSX 工作簿。"))?;
        zip.write_all(xml.as_bytes())
            .map_err(|_| ApiError::internal("无法写入 XLSX 工作簿。"))?;
    }
    Ok(zip
        .finish()
        .map_err(|_| ApiError::internal("无法完成 XLSX 工作簿。"))?
        .into_inner())
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::data_tables::cells::{CellCitation, cell_digest};
    use notebook_doc_import::extract_spreadsheet;

    #[test]
    fn exported_sheets_preserve_lexical_cells_missing_coordinates_and_original_evidence() {
        let cite = |coordinate: &str, raw: &str, unit: Option<&str>, missing: bool| CellCitation {
            source_id: Some("source-id".into()),
            source_title: "测量 <1> & 复核".into(),
            source_version_id: Some("version-id".into()),
            sheet: "工况🧪".into(),
            coordinate: coordinate.into(),
            raw: raw.into(),
            unit: unit.map(str::to_owned),
            missing,
            content_hash: cell_digest("工况🧪", coordinate, raw, unit, missing),
        };
        let cell = |value: Option<&str>, origin, citation| Cell {
            value: value.map(str::to_owned),
            unit: None,
            origin,
            citation,
        };
        let rows = vec![
            vec![
                cell(
                    Some("00123"),
                    CellOrigin::Source,
                    Some(cite("A3", "00123", None, false)),
                ),
                cell(None, CellOrigin::Missing, Some(cite("B3", "", None, true))),
                cell(None, CellOrigin::Missing, None),
            ],
            vec![
                Cell {
                    value: Some("=1+2 & <🧪>".into()),
                    unit: Some("μV".into()),
                    origin: CellOrigin::Manual,
                    citation: Some(cite("A4", " 7.00 mV ", Some("mV"), false)),
                },
                cell(None, CellOrigin::Missing, None),
                cell(None, CellOrigin::Missing, None),
            ],
        ];
        let bytes = write(&rows).unwrap();
        let parsed = extract_spreadsheet(&bytes).unwrap();
        let find = |sheet: &str, addr: &str| {
            parsed
                .iter()
                .find(|c| c.sheet == sheet && c.coordinate == addr)
        };
        assert_eq!(find("数据", "A1").unwrap().raw, "00123");
        assert!(find("数据", "B1").unwrap().missing);
        assert!(find("数据", "C1").is_none());
        assert_eq!(find("数据", "A2").unwrap().raw, "=1+2 & <🧪>");
        assert_eq!(find("证据", "A3").unwrap().raw, "B1");
        assert_eq!(find("证据", "E3").unwrap().raw, "源单元格为空");
        assert_eq!(find("证据", "E4").unwrap().raw, "源工作表中没有该坐标");
        for (col, text) in [
            ("A5", "A2"),
            ("B5", "手工"),
            ("C5", "=1+2 & <🧪>"),
            ("D5", "μV"),
            ("F5", " 7.00 mV "),
            ("G5", "mV"),
            ("H5", "测量 <1> & 复核"),
            ("I5", "source-id"),
            ("J5", "version-id"),
            ("K5", "工况🧪"),
            ("L5", "A4"),
        ] {
            assert_eq!(find("证据", col).unwrap().raw, text);
        }
        assert_eq!(
            find("证据", "M5").unwrap().raw,
            "12e053aec902628d182b24acd6c3fcb5d5aff3f5ddb105d87a2d02b4770ce066"
        );
        assert_eq!(address(11, 27), "AA11");
    }

    #[test]
    fn inline_string_escapes_literal_excel_sequences_and_xml_control_characters() {
        let mut xml = String::new();
        string_cell(&mut xml, "A1", "_x0041_\u{1}\r\n<&>", false).unwrap();
        assert!(xml.contains(r#"t="inlineStr""#));
        assert!(xml.contains("_x005F_x0041__x0001__x000D_\n&lt;&amp;&gt;"));
        assert!(!xml.contains('\u{1}'));
        let original = "原始\r换行\r\n与字面_x000D_、_x005F_和_未编码_🧪";
        let rows = vec![vec![Cell {
            value: Some(original.into()),
            unit: None,
            origin: CellOrigin::Manual,
            citation: None,
        }]];
        let workbook = write(&rows).unwrap();
        let cells = extract_spreadsheet(&workbook).unwrap();
        for (sheet, coordinate) in [("数据", "A1"), ("证据", "C2")] {
            let cell = cells
                .iter()
                .find(|c| c.sheet == sheet && c.coordinate == coordinate)
                .unwrap();
            assert_eq!(cell.raw, original);
        }
    }
}
