use std::io::{Cursor, Write};

use notebook_doc_import::{Error, Format, extract};
use zip::{CompressionMethod, ZipWriter, write::SimpleFileOptions};

const OPC_RELS: &str = "http://schemas.openxmlformats.org/package/2006/relationships";
const OFFICE_RELS: &str = "http://schemas.openxmlformats.org/officeDocument/2006/relationships";
const SHEET_NS: &str = "http://schemas.openxmlformats.org/spreadsheetml/2006/main";
const SHEET_TYPE: &str = "application/vnd.openxmlformats-officedocument.spreadsheetml";

fn archive(entries: &[(&str, &str)]) -> Vec<u8> {
    let mut zip = ZipWriter::new(Cursor::new(Vec::new()));
    for &(name, text) in entries {
        let method = if name == "mimetype" {
            CompressionMethod::Stored
        } else {
            CompressionMethod::Deflated
        };
        zip.start_file(
            name,
            SimpleFileOptions::default().compression_method(method),
        )
        .unwrap();
        zip.write_all(text.as_bytes()).unwrap();
    }
    zip.finish().unwrap().into_inner()
}

fn workbook(sheets: &str) -> String {
    format!(r#"<workbook xmlns="{SHEET_NS}" xmlns:r="{OFFICE_RELS}">{sheets}</workbook>"#)
}

fn worksheet(rows: &str) -> String {
    format!(r#"<worksheet xmlns="{SHEET_NS}"><sheetData>{rows}</sheetData></worksheet>"#)
}

fn xlsx(book: &str, relationships: &str, parts: &[(&str, &str)]) -> Vec<u8> {
    // Use a relocated workbook, with relative targets resolved from its location.
    let root = format!(
        r#"<Relationships xmlns="{OPC_RELS}"><Relationship Id="root" Type="{OFFICE_RELS}/officeDocument" Target="/xl/book/main.xml"/></Relationships>"#
    );
    let rels = format!(r#"<Relationships xmlns="{OPC_RELS}">{relationships}</Relationships>"#);
    let extras = parts
        .iter()
        .filter_map(|(name, _)| {
            let kind = match *name {
                "xl/strings.xml" => "sharedStrings",
                "xl/worksheets/a.xml" | "xl/worksheets/b.xml" => "worksheet",
                "xl/externalLinks/link.xml" => "externalLink",
                _ => return None,
            };
            Some(format!(
                r#"<Override PartName="/{name}" ContentType="{SHEET_TYPE}.{kind}+xml"/>"#
            ))
        })
        .collect::<String>();
    let types = format!(
        r#"<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">
        <Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>
        <Override PartName="/xl/book/main.xml" ContentType="{SHEET_TYPE}.sheet.main+xml"/>
        {extras}</Types>"#
    );
    let mut entries = parts.to_vec();
    entries.extend([
        ("[Content_Types].xml", types.as_str()),
        ("_rels/.rels", root.as_str()),
        ("xl/book/main.xml", book),
        ("xl/book/_rels/main.xml.rels", rels.as_str()),
    ]);
    archive(&entries)
}

#[test]
fn xlsx_reads_sheets_in_workbook_order_with_unicode_cells() {
    let book = workbook(
        r#"<sheets><sheet name="收入 🦀" sheetId="2" r:id="second"/><sheet name="概要" sheetId="1" r:id="first"/></sheets>"#,
    );
    let rels = format!(
        r#"<Relationship Id="first" Type="{OFFICE_RELS}/worksheet" Target="../worksheets/a.xml"/>
        <Relationship Id="second" Type="{OFFICE_RELS}/worksheet" Target="/xl/worksheets/b.xml"/>
        <Relationship Id="strings" Type="{OFFICE_RELS}/sharedStrings" Target="../strings.xml"/>"#
    );
    let strings = format!(
        r#"<sst xmlns="{SHEET_NS}" count="1" uniqueCount="1"><si><r><t xml:space="preserve">中文 </t></r><r><t>café &amp; 🦀</t></r><rPh sb="0" eb="1"><t>not visible</t></rPh></si></sst>"#
    );
    let first = worksheet(r#"<row r="1"><c r="A1" t="b"><v>1</v></c></row>"#);
    let second = worksheet(
        r#"<row r="1"><c r="A1" t="s"><v>0</v></c><c r="C1" t="inlineStr"><is><t>次の列</t></is></c><c r="D1"/></row>
        <row r="3"><c r="B3"><v>42</v></c></row>"#,
    );
    let bytes = xlsx(
        &book,
        &rels,
        &[
            ("xl/worksheets/a.xml", &first),
            ("xl/worksheets/b.xml", &second),
            ("xl/strings.xml", &strings),
        ],
    );
    assert_eq!(
        extract(Format::Xlsx, &bytes).unwrap(),
        "[收入 🦀]\n中文 café & 🦀\t\t次の列\t\n\n\t42\n\n[概要]\nTRUE"
    );
}

const ONE_SHEET: &str = r#"<sheets><sheet name="Data" sheetId="1" r:id="s"/></sheets>"#;

fn one_sheet_rel() -> String {
    format!(r#"<Relationship Id="s" Type="{OFFICE_RELS}/worksheet" Target="../worksheets/a.xml"/>"#)
}

#[test]
fn xlsx_uses_only_saved_formula_results() {
    let sheet = worksheet(
        r#"<row r="1">
          <c r="A1" t="str"><f>"未计算"</f><v>  缓存 &amp; 🦀  </v></c>
          <c r="B1"><f>1+1</f><v>99</v></c>
          <c r="C1"><f>40+20</f></c>
          <c r="D1" t="e"><f>1/0</f><v>#DIV/0!</v></c>
        </row>"#,
    );
    let bytes = xlsx(
        &workbook(ONE_SHEET),
        &one_sheet_rel(),
        &[("xl/worksheets/a.xml", &sheet)],
    );
    assert_eq!(
        extract(Format::Xlsx, &bytes).unwrap(),
        "[Data]\n  缓存 & 🦀  \t99\t\t#DIV/0!"
    );
}

const ODT_MIME: &str = "application/vnd.oasis.opendocument.text";
const OFFICE_NS: &str = "urn:oasis:names:tc:opendocument:xmlns:office:1.0";
const TEXT_NS: &str = "urn:oasis:names:tc:opendocument:xmlns:text:1.0";
const TABLE_NS: &str = "urn:oasis:names:tc:opendocument:xmlns:table:1.0";

fn odt_content(body: &str) -> String {
    format!(
        r#"<?xml version="1.0" encoding="UTF-8"?>
        <office:document-content xmlns:office="{OFFICE_NS}" xmlns:text="{TEXT_NS}"
          xmlns:table="{TABLE_NS}" office:version="1.3">
          <office:body><office:text>{body}</office:text></office:body>
        </office:document-content>"#
    )
}

fn odt(content: Option<&str>) -> Vec<u8> {
    let manifest = format!(
        r#"<manifest:manifest xmlns:manifest="urn:oasis:names:tc:opendocument:xmlns:manifest:1.0" manifest:version="1.3">
          <manifest:file-entry manifest:full-path="/" manifest:media-type="{ODT_MIME}" manifest:version="1.3"/>
          <manifest:file-entry manifest:full-path="content.xml" manifest:media-type="text/xml"/>
        </manifest:manifest>"#
    );
    let mut entries = vec![
        ("mimetype", ODT_MIME),
        ("META-INF/manifest.xml", manifest.as_str()),
    ];
    entries.extend(content.map(|xml| ("content.xml", xml)));
    archive(&entries)
}

#[test]
fn odt_keeps_paragraphs_and_basic_tables_in_body_order() {
    let content = odt_content(
        r#"<text:h text:outline-level="1">标题</text:h>
           <text:p>你好 <text:span>café</text:span><text:s text:c="2"/>🦀 &amp; 次<text:line-break/>第二行</text:p>
           <table:table table:name="数据">
             <table:table-column table:number-columns-repeated="2"/>
             <table:table-row><table:table-cell office:value-type="string"><text:p>项</text:p></table:table-cell>
               <table:table-cell office:value-type="string"><text:p>值</text:p></table:table-cell></table:table-row>
             <table:table-row><table:table-cell/><table:table-cell office:value-type="string"><text:p>四十二</text:p><text:p>单位</text:p></table:table-cell></table:table-row>
           </table:table>
           <text:p>结束</text:p>"#,
    );
    assert_eq!(
        extract(Format::Odt, &odt(Some(&content))).unwrap(),
        "标题\n\n你好 café  🦀 & 次\n第二行\n\n项\t值\n\t四十二 单位\n\n结束"
    );
}

#[test]
fn xlsx_rejects_declared_external_workbooks() {
    let book = workbook(&format!(
        r#"{ONE_SHEET}<externalReferences><externalReference r:id="linked"/></externalReferences>"#
    ));
    let rels = format!(
        r#"{}<Relationship Id="linked" Type="{OFFICE_RELS}/externalLink" Target="../externalLinks/link.xml"/>"#,
        one_sheet_rel(),
    );
    let sheet = worksheet(r#"<row><c t="inlineStr"><is><t>local</t></is></c></row>"#);
    let external = format!(
        r#"<externalLink xmlns="{SHEET_NS}" xmlns:r="{OFFICE_RELS}"><externalBook r:id="remote"/></externalLink>"#
    );
    let external_rels = format!(
        r#"<Relationships xmlns="{OPC_RELS}"><Relationship Id="remote" Type="{OFFICE_RELS}/externalLinkPath" Target="https://example.invalid/workbook.xlsx" TargetMode="External"/></Relationships>"#
    );
    let bytes = xlsx(
        &book,
        &rels,
        &[
            ("xl/worksheets/a.xml", &sheet),
            ("xl/externalLinks/link.xml", &external),
            ("xl/externalLinks/_rels/link.xml.rels", &external_rels),
        ],
    );
    assert_eq!(extract(Format::Xlsx, &bytes), Err(Error::UnsafePath));
}

#[test]
fn odt_rejects_linked_content() {
    let content = odt_content(
        r#"<text:section text:name="linked" xmlns:xlink="http://www.w3.org/1999/xlink">
          <text:section-source xlink:type="simple" xlink:href="https://example.invalid/body.odt"/>
          <text:p>cached section</text:p>
        </text:section><text:p>local</text:p>"#,
    );
    assert_eq!(
        extract(Format::Odt, &odt(Some(&content))),
        Err(Error::UnsafePath)
    );
}

#[test]
fn odt_preserves_repeated_table_positions() {
    let content = odt_content(
        r#"<table:table table:name="Repeated">
          <table:table-column table:number-columns-repeated="3"/>
          <table:table-header-rows><table:table-row>
            <table:table-cell office:value-type="string" table:number-columns-spanned="3"><text:p>Header</text:p></table:table-cell>
            <table:covered-table-cell table:number-columns-repeated="2"/>
          </table:table-row></table:table-header-rows>
          <table:table-row table:number-rows-repeated="2">
            <table:table-cell table:number-columns-repeated="2"/>
            <table:table-cell office:value-type="string"><text:p>值</text:p></table:table-cell>
          </table:table-row>
        </table:table>"#,
    );
    assert_eq!(
        extract(Format::Odt, &odt(Some(&content))).unwrap(),
        "Header\t\t\n\t\t值\n\t\t值"
    );
}

#[test]
fn odt_counts_discarded_whitespace_toward_work_limit() {
    // Every paragraph individually fits the output limit, but none has visible text.
    let body = r#"<text:p><text:s text:c="16777216"/></text:p>"#.repeat(6);
    let content = odt_content(&body);
    assert_eq!(
        extract(Format::Odt, &odt(Some(&content))),
        Err(Error::LimitExceeded)
    );
}

#[test]
fn odt_reads_body_paragraphs_inside_local_sections_and_lists() {
    let content = odt_content(
        r#"<text:p>开始</text:p>
        <text:section text:name="Local"><text:p>Section</text:p>
          <text:list><text:list-item><text:p>一</text:p></text:list-item>
            <text:list-item><text:p>二</text:p></text:list-item></text:list>
        </text:section><text:p>结束</text:p>"#,
    );
    assert_eq!(
        extract(Format::Odt, &odt(Some(&content))).unwrap(),
        "开始\n\nSection\n\n一\n\n二\n\n结束"
    );
}

#[test]
fn xlsx_keeps_blank_worksheet_names_in_a_nonempty_workbook() {
    let book = workbook(
        r#"<sheets><sheet name="空" sheetId="1" r:id="s"/><sheet name="Data" sheetId="2" r:id="s2"/></sheets>"#,
    );
    let rels = format!(
        r#"{}<Relationship Id="s2" Type="{OFFICE_RELS}/worksheet" Target="../worksheets/b.xml"/>"#,
        one_sheet_rel()
    );
    let blank = worksheet(r#"<row r="2"><c r="C2"/></row>"#);
    let data = worksheet("<row><c><v>42</v></c></row>");
    let bytes = xlsx(
        &book,
        &rels,
        &[
            ("xl/worksheets/a.xml", &blank),
            ("xl/worksheets/b.xml", &data),
        ],
    );
    assert_eq!(extract(Format::Xlsx, &bytes).unwrap(), "[空]\n\n[Data]\n42");
}

fn single_sheet(rows: &str) -> Vec<u8> {
    let sheet = worksheet(rows);
    xlsx(
        &workbook(ONE_SHEET),
        &one_sheet_rel(),
        &[("xl/worksheets/a.xml", &sheet)],
    )
}

#[test]
fn xlsx_does_not_import_a_name_or_uncached_formula_as_cell_text() {
    let bytes = single_sheet(r#"<row r="1"><c r="A1"/><c r="B1"><f>2+2</f></c></row>"#);
    assert_eq!(extract(Format::Xlsx, &bytes), Err(Error::NoText));
}

#[test]
fn odt_reports_no_text_for_empty_body() {
    let content = odt_content("<text:p/>");
    assert_eq!(
        extract(Format::Odt, &odt(Some(&content))),
        Err(Error::NoText)
    );
}

#[test]
fn xlsx_reports_a_missing_worksheet() {
    let bytes = xlsx(&workbook(ONE_SHEET), &one_sheet_rel(), &[]);
    assert_eq!(extract(Format::Xlsx, &bytes), Err(Error::MissingPart));
}

#[test]
fn odt_reports_missing_content_xml() {
    assert_eq!(extract(Format::Odt, &odt(None)), Err(Error::MissingPart));
}

#[test]
fn xlsx_fails_the_whole_import_if_a_later_worksheet_is_corrupt() {
    let book = workbook(
        r#"<sheets><sheet name="Data" sheetId="1" r:id="s"/><sheet name="Broken" sheetId="2" r:id="s2"/></sheets>"#,
    );
    let rels = format!(
        r#"{}<Relationship Id="s2" Type="{OFFICE_RELS}/worksheet" Target="../worksheets/b.xml"/>"#,
        one_sheet_rel()
    );
    let data = worksheet("<row><c><v>42</v></c></row>");
    let bytes = xlsx(
        &book,
        &rels,
        &[
            ("xl/worksheets/a.xml", &data),
            ("xl/worksheets/b.xml", "<worksheet>"),
        ],
    );
    assert_eq!(extract(Format::Xlsx, &bytes), Err(Error::InvalidXml));
}

#[test]
fn odt_rejects_malformed_content_xml() {
    let content = odt_content("<text:p>未闭合");
    assert_eq!(
        extract(Format::Odt, &odt(Some(&content))),
        Err(Error::InvalidXml)
    );
}

#[test]
fn office_formats_reject_truncated_archives() {
    let sheet = single_sheet("<row><c><v>42</v></c></row>");
    let document = odt(Some(&odt_content("<text:p>正文</text:p>")));
    for (format, bytes) in [(Format::Xlsx, sheet), (Format::Odt, document)] {
        assert_eq!(
            extract(format, &bytes[..bytes.len() / 2]),
            Err(Error::InvalidArchive)
        );
    }
}

#[test]
fn xlsx_never_reads_an_external_worksheet_target() {
    let rels = format!(
        r#"<Relationship Id="s" Type="{OFFICE_RELS}/worksheet" Target="https://example.invalid/sheet.xml" TargetMode="External"/>"#
    );
    let bytes = xlsx(&workbook(ONE_SHEET), &rels, &[]);
    assert_eq!(extract(Format::Xlsx, &bytes), Err(Error::UnsafePath));
}

#[test]
fn xlsx_caps_output_from_reused_shared_strings() {
    let rels = format!(
        r#"{}<Relationship Id="strings" Type="{OFFICE_RELS}/sharedStrings" Target="../strings.xml"/>"#,
        one_sheet_rel()
    );
    // 32,767 characters per cell, referenced by 180 cells; neither ZIP part is large.
    let value = "值".repeat(32_767);
    let strings = format!(r#"<sst xmlns="{SHEET_NS}"><si><t>{value}</t></si></sst>"#);
    let cells = r#"<c t="s"><v>0</v></c>"#.repeat(180);
    let sheet = worksheet(&format!("<row>{cells}</row>"));
    let bytes = xlsx(
        &workbook(ONE_SHEET),
        &rels,
        &[
            ("xl/worksheets/a.xml", &sheet),
            ("xl/strings.xml", &strings),
        ],
    );
    assert_eq!(extract(Format::Xlsx, &bytes), Err(Error::LimitExceeded));
}

#[test]
fn odt_caps_expanded_text_bytes_without_rejecting_the_exact_limit() {
    const LIMIT: usize = 16 * 1024 * 1024;
    for count in [LIMIT - "值".len(), LIMIT - "值".len() + 1] {
        let body = format!(r#"<text:p>值<text:s text:c="{count}"/></text:p>"#);
        let result = extract(Format::Odt, &odt(Some(&odt_content(&body))));
        if count + "值".len() == LIMIT {
            let text = result.unwrap();
            assert_eq!(text.len(), LIMIT);
            assert_eq!(text.trim_end(), "值");
        } else {
            assert_eq!(result, Err(Error::LimitExceeded));
        }
    }
}

#[test]
fn office_formats_inherit_the_inflated_part_size_limit() {
    // An XML comment doesn't contribute any output, but still costs ZIP bytes.
    let padding = format!("<!--{}-->", "x".repeat(16 * 1024 * 1024));
    let sheet = worksheet("<row><c><v>42</v></c></row>") + &padding;
    let xlsx_bytes = xlsx(
        &workbook(ONE_SHEET),
        &one_sheet_rel(),
        &[("xl/worksheets/a.xml", &sheet)],
    );
    assert_eq!(
        extract(Format::Xlsx, &xlsx_bytes),
        Err(Error::LimitExceeded)
    );

    let content = odt_content("<text:p>正文</text:p>") + &padding;
    assert_eq!(
        extract(Format::Odt, &odt(Some(&content))),
        Err(Error::LimitExceeded)
    );
}

#[test]
fn xlsx_keeps_a_measurement_unit_and_a_truly_empty_cell() {
    let book = workbook(r#"<sheets><sheet name="测量" sheetId="1" r:id="s"/></sheets>"#);
    let rels = format!(r#"<Relationship Id="s" Type="{OFFICE_RELS}/worksheet" Target="../worksheets/a.xml"/>"#);
    let sheet = worksheet(r#"<row r="1"><c r="A1" t="inlineStr"><is><t>浓度</t></is></c><c r="B1" t="inlineStr"><is><t>42 mM</t></is></c></row><row r="2"><c r="A2" t="inlineStr"><is><t>对照</t></is></c><c r="B2"/></row><row r="3"><c r="A3"><f>1+1</f></c></row>"#);
    let bytes = xlsx(&book, &rels, &[("xl/worksheets/a.xml", sheet.as_str())]);
    let cells = notebook_doc_import::extract_spreadsheet(&bytes).unwrap();
    let measurement = cells.iter().find(|cell| cell.coordinate == "B1").unwrap();
    assert_eq!(measurement.sheet, "测量");
    assert_eq!(measurement.raw, "42 mM");
    assert_eq!(measurement.unit.as_deref(), Some("mM"));
    assert!(!measurement.missing);
    let empty = cells.iter().find(|cell| cell.coordinate == "B2").unwrap();
    assert_eq!(empty.raw, "");
    assert_eq!(empty.unit, None);
    assert!(empty.missing);
    let formula = cells.iter().find(|cell| cell.coordinate == "A3").unwrap();
    assert!(!formula.missing, "a formula without a saved value is not an empty cell");
}
