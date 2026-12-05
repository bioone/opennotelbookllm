use std::io::{Cursor, Write};

use notebook_doc_import::{Error, Format, extract};
use zip::{CompressionMethod, ZipWriter, write::SimpleFileOptions};

const TYPES: &str = r#"<?xml version="1.0" encoding="UTF-8"?>
<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">
  <Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>
  <Default Extension="xml" ContentType="application/xml"/>
  <Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/>
</Types>"#;
const RELS: &str = r#"<?xml version="1.0" encoding="UTF-8"?>
<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">
  <Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="word/document.xml"/>
</Relationships>"#;
const WORD_NS: &str = "http://schemas.openxmlformats.org/wordprocessingml/2006/main";

fn archive(entries: &[(&str, &str)]) -> Vec<u8> {
    let mut zip = ZipWriter::new(Cursor::new(Vec::new()));
    for &(name, contents) in entries {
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
        zip.write_all(contents.as_bytes()).unwrap();
    }
    zip.finish().unwrap().into_inner()
}

fn docx(body: &str) -> Vec<u8> {
    let document = format!(
        r#"<?xml version="1.0" encoding="UTF-8"?><w:document xmlns:w="{WORD_NS}"><w:body>{body}</w:body></w:document>"#
    );
    archive(&[
        ("[Content_Types].xml", TYPES),
        ("_rels/.rels", RELS),
        ("word/document.xml", &document),
    ])
}

#[test]
fn docx_joins_runs_and_preserves_unicode_paragraphs() {
    let doc = docx(
        r#"
      <w:p><w:r><w:t xml:space="preserve">你好 </w:t></w:r><w:r><w:t>🦀 &amp; café</w:t></w:r></w:p>
      <w:p><w:r><w:t>次の段落</w:t></w:r></w:p>
    "#,
    );
    assert_eq!(
        extract(Format::Docx, &doc).unwrap(),
        "你好 🦀 & café\n\n次の段落"
    );
}

#[test]
fn docx_keeps_tables_in_body_order_with_cell_boundaries() {
    let doc = docx(
        r#"
      <w:p><w:r><w:t>之前</w:t></w:r></w:p>
      <w:tbl>
        <w:tblPr/><w:tblGrid><w:gridCol w:w="1440"/><w:gridCol w:w="1440"/></w:tblGrid>
        <w:tr>
          <w:tc><w:p><w:r><w:t>项目</w:t></w:r></w:p></w:tc>
          <w:tc><w:p><w:r><w:t>值</w:t></w:r></w:p></w:tc>
        </w:tr>
        <w:tr>
          <w:tc><w:p/></w:tc>
          <w:tc><w:p><w:r><w:t>42</w:t></w:r></w:p><w:p><w:r><w:t>单位</w:t></w:r></w:p></w:tc>
        </w:tr>
      </w:tbl>
      <w:p><w:r><w:t>之后</w:t></w:r></w:p>
    "#,
    );
    assert_eq!(
        extract(Format::Docx, &doc).unwrap(),
        "之前\n\n项目\t值\n\t42 单位\n\n之后"
    );
}

#[test]
fn docx_follows_the_internal_main_document_relationship() {
    let types = TYPES.replace("/word/document.xml", "/word/parts/main.xml");
    let rels = RELS.replace("word/document.xml", "/word/parts/main.xml");
    let document = format!(
        r#"<document xmlns="{WORD_NS}"><body><p><r><t>非固定部件路径</t></r></p></body></document>"#
    );
    let doc = archive(&[
        ("[Content_Types].xml", &types),
        ("_rels/.rels", &rels),
        ("word/parts/main.xml", &document),
    ]);
    assert_eq!(extract(Format::Docx, &doc).unwrap(), "非固定部件路径");
}

#[test]
fn docx_preserves_tabs_and_manual_line_breaks_from_runs() {
    let doc = docx(
        r#"<w:p><w:pPr><w:tabs><w:tab w:val="left" w:pos="720"/></w:tabs></w:pPr>
      <w:r><w:t>甲</w:t><w:tab/><w:t>乙</w:t><w:br/><w:t>丙</w:t><w:cr/><w:t>丁</w:t></w:r>
    </w:p>"#,
    );
    assert_eq!(extract(Format::Docx, &doc).unwrap(), "甲\t乙\n丙\n丁");
}

#[test]
fn docx_reads_strict_wordprocessingml() {
    let rels = RELS.replace(
        "http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument",
        "http://purl.oclc.org/ooxml/officeDocument/relationships/officeDocument",
    );
    let main = r#"<w:document xmlns:w="http://purl.oclc.org/ooxml/wordprocessingml/main"><w:body><w:p><w:r><w:t>严格格式</w:t></w:r></w:p></w:body></w:document>"#;
    let doc = archive(&[
        ("[Content_Types].xml", TYPES),
        ("_rels/.rels", &rels),
        ("word/document.xml", main),
    ]);
    assert_eq!(extract(Format::Docx, &doc).unwrap(), "严格格式");
}

#[test]
fn docx_preserves_opc_percent_encoding_in_zip_part_names() {
    let part = "word/%E6%96%87%E6%A1%A3.xml";
    let types = TYPES.replace("word/document.xml", part);
    let rels = RELS.replace("word/document.xml", part);
    let main = format!(
        r#"<w:document xmlns:w="{WORD_NS}"><w:body><w:p><w:r><w:t>部件名称</w:t></w:r></w:p></w:body></w:document>"#
    );
    let doc = archive(&[
        ("[Content_Types].xml", &types),
        ("_rels/.rels", &rels),
        (part, &main),
    ]);
    assert_eq!(extract(Format::Docx, &doc).unwrap(), "部件名称");
}

const CONTAINER: &str = r#"<?xml version="1.0" encoding="UTF-8"?>
<container version="1.0" xmlns="urn:oasis:names:tc:opendocument:xmlns:container">
  <rootfiles><rootfile full-path="OPS/Package/book.opf" media-type="application/oebps-package+xml"/></rootfiles>
</container>"#;

const OPF: &str = r#"<?xml version="1.0" encoding="UTF-8"?>
<package xmlns="http://www.idpf.org/2007/opf" unique-identifier="book-id" version="3.0">
  <metadata xmlns:dc="http://purl.org/dc/elements/1.1/">
    <dc:identifier id="book-id">urn:example:doc-import</dc:identifier>
    <dc:title>导入测试</dc:title><dc:language>zh</dc:language>
    <meta property="dcterms:modified">2026-01-01T00:00:00Z</meta>
  </metadata>
  <manifest>
    <item id="nav" href="nav.xhtml" media-type="application/xhtml+xml" properties="nav"/>
    <item id="second" href="second.xhtml" media-type="application/xhtml+xml"/>
    <item id="first" href="../Text/%E7%AC%AC%20%E4%B8%80.xhtml" media-type="application/xhtml+xml"/>
  </manifest>
  <spine><itemref idref="first"/><itemref idref="second"/></spine>
</package>"#;

const NAV: &str = r#"<html xmlns="http://www.w3.org/1999/xhtml" xmlns:epub="http://www.idpf.org/2007/ops">
<head><title>目录</title></head><body><nav epub:type="toc" id="toc"><h1>目录</h1><ol>
<li><a href="../Text/%E7%AC%AC%20%E4%B8%80.xhtml">第一章</a></li><li><a href="second.xhtml">第二章</a></li>
</ol></nav></body></html>"#;

fn xhtml(body: &str) -> String {
    format!(
        r#"<?xml version="1.0" encoding="UTF-8"?><html xmlns="http://www.w3.org/1999/xhtml" xml:lang="zh"><head><title>仅元数据</title></head><body>{body}</body></html>"#
    )
}

fn epub(opf: &str, first: Option<&str>, second: &str) -> Vec<u8> {
    let mut entries = vec![
        ("mimetype", "application/epub+zip"),
        ("META-INF/container.xml", CONTAINER),
        ("OPS/Package/book.opf", opf),
        ("OPS/Package/nav.xhtml", NAV),
        ("OPS/Package/second.xhtml", second),
    ];
    if let Some(first) = first {
        entries.push(("OPS/Text/第 一.xhtml", first));
    }
    archive(&entries)
}

#[test]
fn epub_uses_spine_order_instead_of_manifest_or_zip_order() {
    let doc = epub(
        OPF,
        Some(&xhtml("<p>第一章 <em>café</em> &amp; 茶</p>")),
        &xhtml("<p>第二章 🦀</p>"),
    );
    assert_eq!(
        extract(Format::Epub, &doc).unwrap(),
        "第一章 café & 茶\n\n第二章 🦀"
    );
}

#[test]
fn epub_keeps_readable_paragraphs_without_scripts_or_styles() {
    let opf = OPF.replace(r#"id="first""#, r#"id="first" properties="scripted""#);
    let first = xhtml(
        r#"
       <h1>标题</h1><p>中文<em>连写</em>  没有多余空格<br/>换行</p>
       <script type="text/javascript">not_a_chapter()</script>
       <div><span hidden="hidden">不可见</span><p>下一段</p></div>
    "#,
    )
    .replace("</head>", "<style>p { color: red; }</style></head>");
    let doc = epub(&opf, Some(&first), &xhtml("<p>结束</p>"));
    assert_eq!(
        extract(Format::Epub, &doc).unwrap(),
        "标题\n\n中文连写 没有多余空格\n换行\n\n下一段\n\n结束"
    );
}

#[test]
fn epub_accepts_a_plain_xhtml_doctype() {
    let first = xhtml("<p>声明后正文</p>").replace("?>", "?>\n<!-- prolog -->\n<!DOCTYPE html>");
    let doc = epub(OPF, Some(&first), &xhtml("<p>后续</p>"));
    assert_eq!(extract(Format::Epub, &doc).unwrap(), "声明后正文\n\n后续");
}

#[test]
fn rejects_empty_documents_instead_of_returning_a_successful_import() {
    let doc = docx(r#"<w:p><w:r><w:t xml:space="preserve"> </w:t></w:r></w:p>"#);
    let book = epub(OPF, Some(&xhtml("<p>&#160;</p>")), &xhtml("<p/>"));
    for (format, contents) in [(Format::Docx, doc), (Format::Epub, book)] {
        assert_eq!(extract(format, &contents), Err(Error::NoText));
    }
}

#[test]
fn docx_reports_a_missing_main_part() {
    let doc = archive(&[("[Content_Types].xml", TYPES), ("_rels/.rels", RELS)]);
    assert_eq!(extract(Format::Docx, &doc), Err(Error::MissingPart));
}

#[test]
fn epub_rejects_a_malformed_later_chapter_without_partial_success() {
    let doc = epub(OPF, Some(&xhtml("<p>有效的第一章</p>")), "<html");
    assert_eq!(extract(Format::Epub, &doc), Err(Error::InvalidXml));
}

#[test]
fn epub_reports_a_missing_spine_part() {
    let doc = epub(OPF, None, &xhtml("<p>存在的第二章</p>"));
    assert_eq!(extract(Format::Epub, &doc), Err(Error::MissingPart));
}

#[test]
fn rejects_truncated_zip_archives() {
    let doc = docx("<w:p/>");
    let book = epub(OPF, None, &xhtml("<p/>"));
    for (format, contents) in [(Format::Docx, doc), (Format::Epub, book)] {
        assert_eq!(
            extract(format, &contents[..contents.len() / 2]),
            Err(Error::InvalidArchive)
        );
    }
}

#[test]
fn docx_rejects_malformed_main_xml() {
    let doc = archive(&[
        ("[Content_Types].xml", TYPES),
        ("_rels/.rels", RELS),
        ("word/document.xml", "<broken"),
    ]);
    assert_eq!(extract(Format::Docx, &doc), Err(Error::InvalidXml));
}

#[test]
fn epub_checks_member_crc_before_using_its_contents() {
    let mut doc = epub(OPF, None, &xhtml("<p/>"));
    let marker = b"application/epub+zip";
    let offset = doc
        .windows(marker.len())
        .position(|window| window == marker)
        .unwrap();
    doc[offset] ^= 1;
    assert_eq!(extract(Format::Epub, &doc), Err(Error::InvalidArchive));
}

#[test]
fn epub_rejects_nonlocal_spine_paths() {
    for href in [
        "https://example.invalid/chapter.xhtml",
        "../../../chapter.xhtml",
        "//example.invalid/chapter.xhtml",
        "%2Fchapter.xhtml",
    ] {
        let opf = OPF.replace("../Text/%E7%AC%AC%20%E4%B8%80.xhtml", href);
        let doc = epub(&opf, None, &xhtml("<p>合法章节</p>"));
        assert_eq!(
            extract(Format::Epub, &doc),
            Err(Error::UnsafePath),
            "{href}"
        );
    }
}

#[test]
fn docx_rejects_external_main_relationships() {
    let rels = RELS.replace("Target=", r#"TargetMode="External" Target="#);
    let doc = archive(&[("[Content_Types].xml", TYPES), ("_rels/.rels", &rels)]);
    assert_eq!(extract(Format::Docx, &doc), Err(Error::UnsafePath));
}

#[test]
fn epub_rejects_entity_declarations_in_a_chapter() {
    let first = xhtml("<p>&external;</p>").replace("?>", r#"?><!DOCTYPE html SYSTEM "https://example.invalid/xhtml.dtd" [<!ENTITY external SYSTEM "urn:example:not-a-resource">]>"#);
    let doc = epub(OPF, Some(&first), &xhtml("<p>其他正文</p>"));
    assert_eq!(extract(Format::Epub, &doc), Err(Error::InvalidXml));
}

#[test]
fn epub_rejects_an_excessively_deep_xml_tree() {
    let content = format!("{}ok{}", "<div>".repeat(200), "</div>".repeat(200));
    let doc = epub(OPF, Some(&xhtml(&content)), &xhtml("<p>后续</p>"));
    assert_eq!(extract(Format::Epub, &doc), Err(Error::LimitExceeded));
}

#[test]
fn epub_bounds_xml_namespace_declarations() {
    let content: String = (0..257)
        .map(|i| format!(r#"<span xmlns:n{i}="urn:example:{i}">正文</span>"#))
        .collect();
    let doc = epub(OPF, Some(&xhtml(&content)), &xhtml("<p>后续</p>"));
    assert_eq!(extract(Format::Epub, &doc), Err(Error::LimitExceeded));
}

#[test]
fn docx_rejects_a_required_zip_symlink() {
    let mut zip = ZipWriter::new(Cursor::new(Vec::new()));
    let options = SimpleFileOptions::default().compression_method(CompressionMethod::Stored);
    for (name, content) in [("[Content_Types].xml", TYPES), ("_rels/.rels", RELS)] {
        zip.start_file(name, options).unwrap();
        zip.write_all(content.as_bytes()).unwrap();
    }
    zip.add_symlink("word/document.xml", "not-a-file-to-open.xml", options)
        .unwrap();
    let bytes = zip.finish().unwrap().into_inner();
    assert_eq!(extract(Format::Docx, &bytes), Err(Error::UnsupportedPart));
}

#[test]
fn docx_bounds_either_side_of_the_member_size_limit() {
    let limit = 16 * 1024 * 1024;
    let mut main = format!(
        r#"<w:document xmlns:w="{WORD_NS}"><w:body><w:p><w:r><w:t>原文</w:t></w:r></w:p></w:body></w:document>"#
    );
    main.push_str(&" ".repeat(limit - main.len()));
    let assemble = |main: &str| {
        archive(&[
            ("[Content_Types].xml", TYPES),
            ("_rels/.rels", RELS),
            ("word/document.xml", main),
        ])
    };
    assert_eq!(extract(Format::Docx, &assemble(&main)).unwrap(), "原文");
    main.push(' ');
    assert_eq!(
        extract(Format::Docx, &assemble(&main)),
        Err(Error::LimitExceeded)
    );
}

#[test]
fn epub_bounds_cumulative_inflated_bytes() {
    let first = xhtml("<p>重复章节</p>") + &" ".repeat(13 * 1024 * 1024);
    let opf = OPF.replace(
        r#"<itemref idref="first"/>"#,
        &r#"<itemref idref="first"/>"#.repeat(5),
    );
    let doc = epub(&opf, Some(&first), &xhtml("<p>后续</p>"));
    assert_eq!(extract(Format::Epub, &doc), Err(Error::LimitExceeded));
}

#[test]
fn docx_rejects_mismatched_zip_local_names() {
    let mut doc = docx("<w:p><w:r><w:t>原文</w:t></w:r></w:p>");
    let name = b"word/document.xml";
    let offset = doc.windows(name.len()).position(|w| w == name).unwrap();
    doc[offset] = b'x';
    assert_eq!(extract(Format::Docx, &doc), Err(Error::InvalidArchive));
}

#[test]
fn epub_rejects_even_internal_entity_declarations() {
    let first =
        xhtml("<p>&custom;</p>").replace("?>", r#"?><!DOCTYPE html [<!ENTITY custom "自定义">]>"#);
    let doc = epub(OPF, Some(&first), &xhtml("<p>后续</p>"));
    assert_eq!(extract(Format::Epub, &doc), Err(Error::InvalidXml));
}
