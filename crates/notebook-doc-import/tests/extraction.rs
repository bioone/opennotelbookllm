use std::io::{Cursor, Write};

use notebook_doc_import::{EpubChapter, Error, Format, extract, extract_epub};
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

// ---- EPUB chapters ----

const EPUB_OPF: &str = r#"<?xml version="1.0" encoding="UTF-8"?>
<package xmlns="http://www.idpf.org/2007/opf" version="3.0" unique-identifier="book">
  <manifest><item id="a" href="text/a.xhtml" media-type="application/xhtml+xml"/>
    <item id="z" href="text/z.xhtml" media-type="application/xhtml+xml"/>{directory_item}</manifest>
  <spine><itemref idref="z"/><itemref idref="a"/></spine>
</package>"#;
const EPUB_A: &str = r#"<html xmlns="http://www.w3.org/1999/xhtml"><head><title>Two trail entries</title></head>
<body><section><h1 id="gate">Eastern gate</h1><p>Gate log. The gate was checked at noon.</p></section>
<section><h1 id="ridge">Upper ridge</h1><p>Ridge log. The ridge marker measured 37 m.</p></section></body></html>"#;
const EPUB_Z: &str = r#"<html xmlns="http://www.w3.org/1999/xhtml"><head><title>Harbor entry</title></head>
<body><section><h1 id="harbor">Harbor approach</h1><p>Harbor log 🌊. The harbor gauge measured 12 m.</p></section></body></html>"#;
const HARBOR: &str = "Harbor approach\n\nHarbor log 🌊. The harbor gauge measured 12 m.";
const GATE: &str = "Eastern gate\n\nGate log. The gate was checked at noon.";
const RIDGE: &str = "Upper ridge\n\nRidge log. The ridge marker measured 37 m.";
const WHOLE: &str = "Harbor approach\n\nHarbor log 🌊. The harbor gauge measured 12 m.\n\nEastern gate\n\nGate log. The gate was checked at noon.\n\nUpper ridge\n\nRidge log. The ridge marker measured 37 m.";

/// A publication whose spine places `z` before `a`. `directory_item` is the
/// manifest entry for the directory, `directory` the directory itself.
fn chapter_book(
    directory_item: &str,
    directory: Option<(&str, &str)>,
    extra: &[(&str, &str)],
) -> Vec<u8> {
    let mut parts: Vec<(&str, &str)> = vec![
        ("mimetype", "application/epub+zip"),
        ("META-INF/container.xml", CONTAINER),
        ("OPS/Package/text/a.xhtml", EPUB_A),
        ("OPS/Package/text/z.xhtml", EPUB_Z),
    ];
    if let Some(directory) = directory {
        parts.push(directory);
    }
    parts.extend_from_slice(extra);
    let package = EPUB_OPF.replace("{directory_item}", directory_item);
    parts.push(("OPS/Package/book.opf", package.as_str()));
    archive(&parts)
}

fn nav_document(entries: &str) -> (&'static str, String) {
    let document = format!(
        r#"<html xmlns="http://www.w3.org/1999/xhtml" xmlns:epub="http://www.idpf.org/2007/ops">
<head><title>目录</title></head><body><nav epub:type="toc"><ol>{entries}</ol></nav></body></html>"#
    );
    ("OPS/Package/nav.xhtml", document)
}

const NAV_ITEM: &str =
    r#"<item id="nav" href="nav.xhtml" media-type="application/xhtml+xml" properties="nav"/>"#;

fn chapter_texts(book: &(String, Vec<EpubChapter>)) -> Vec<String> {
    let chars: Vec<char> = book.0.chars().collect();
    book.1
        .iter()
        .map(|chapter| chars[chapter.start_char..chapter.end_char].iter().collect())
        .collect()
}

fn assert_covers_the_text(book: &(String, Vec<EpubChapter>)) {
    let length = book.0.chars().count();
    assert!(!book.1.is_empty());
    let mut end = 0;
    for (ordinal, chapter) in book.1.iter().enumerate() {
        assert_eq!(chapter.ordinal as usize, ordinal);
        assert_eq!(chapter.start_char, end, "chapters must not gap or overlap");
        assert!(chapter.end_char > chapter.start_char);
        assert!(!chapter.title.trim().is_empty());
        // A chapter opens on its first character, never on a line break.
        assert!(!book.0.chars().nth(chapter.start_char).unwrap().is_whitespace());
        end = chapter.end_char;
    }
    assert_eq!(end, length, "chapters must stop at the end of the text");
}

#[test]
fn epub_chapters_follow_the_navigation_document_including_fragments_in_one_file() {
    // The spine places z first; the last two entries address two places
    // inside the same file.
    let (name, document) = nav_document(
        r#"<li><a href="text/z.xhtml#harbor">Harbour</a></li>
        <li><a href="text/a.xhtml#gate">Gate</a></li>
        <li><a href="text/a.xhtml#ridge">Ridge</a></li>"#,
    );
    let book = extract_epub(&chapter_book(NAV_ITEM, Some((name, &document)), &[])).unwrap();
    assert_eq!(book.0, WHOLE);
    assert_covers_the_text(&book);
    assert_eq!(
        book.1.iter().map(|chapter| chapter.title.as_str()).collect::<Vec<_>>(),
        ["Harbour", "Gate", "Ridge"]
    );
    assert_eq!(
        chapter_texts(&book).iter().map(|text| text.trim_end()).collect::<Vec<_>>(),
        [HARBOR, GATE, RIDGE]
    );
}

#[test]
fn epub_text_in_front_of_the_first_directory_entry_is_a_chapter_of_its_own() {
    let (name, document) = nav_document(r#"<li><a href="text/a.xhtml#ridge">Ridge</a></li>"#);
    let book = extract_epub(&chapter_book(NAV_ITEM, Some((name, &document)), &[])).unwrap();
    assert_covers_the_text(&book);
    assert_eq!(
        book.1.iter().map(|chapter| chapter.title.as_str()).collect::<Vec<_>>(),
        ["正文之前", "Ridge"]
    );
    // What no entry names is not a chapter boundary: it continues the
    // chapter that is open.
    assert_eq!(chapter_texts(&book)[0].trim_end(), format!("{HARBOR}\n\n{GATE}"));
    assert_eq!(chapter_texts(&book)[1].trim_end(), RIDGE);
}

#[test]
fn epub_without_a_navigation_document_is_one_chapter_per_spine_document() {
    let book = extract_epub(&chapter_book("", None, &[])).unwrap();
    assert_covers_the_text(&book);
    assert_eq!(
        book.1.iter().map(|chapter| chapter.title.as_str()).collect::<Vec<_>>(),
        // The document's first heading, then its title when it has no heading.
        ["Harbor approach", "Eastern gate"]
    );
    assert_eq!(
        chapter_texts(&book).iter().map(|text| text.trim_end()).collect::<Vec<_>>(),
        [HARBOR.to_owned(), format!("{GATE}\n\n{RIDGE}")]
    );
}

#[test]
fn epub_chapters_read_an_older_navigation_control_file() {
    let ncx = r#"<ncx xmlns="http://www.daisy.org/z3986/2005/ncx/" version="2005-1">
<head><meta name="dtb:uid" content="book"/></head>
<docTitle><text>Survey log</text></docTitle>
<navMap><navPoint id="n1" playOrder="1"><navLabel><text>Harbour</text></navLabel>
<content src="text/z.xhtml"/></navPoint>
<navPoint id="n2" playOrder="2"><navLabel><text>Trail</text></navLabel>
<content src="text/a.xhtml#gate"/></navPoint></navMap></ncx>"#;
    let book = extract_epub(&chapter_book(
        r#"<item id="ncx" href="toc.ncx" media-type="application/x-dtbncx+xml"/>"#,
        None,
        &[("OPS/Package/toc.ncx", ncx)],
    ))
    .unwrap();
    assert_covers_the_text(&book);
    assert_eq!(
        book.1.iter().map(|chapter| chapter.title.as_str()).collect::<Vec<_>>(),
        ["Harbour", "Trail"]
    );
    assert_eq!(
        chapter_texts(&book).iter().map(|text| text.trim_end()).collect::<Vec<_>>(),
        [HARBOR.to_owned(), format!("{GATE}\n\n{RIDGE}")]
    );
}

#[test]
fn an_epub_that_encrypts_its_content_is_reported_as_protected() {
    let encrypt = |algorithm: &str| {
        format!(
            r#"<encryption xmlns="urn:oasis:names:tc:opendocument:xmlns:container">
<EncryptedData xmlns="http://www.w3.org/2001/04/xmlenc#"><EncryptionMethod Algorithm="{algorithm}"/>
<CipherData><CipherReference URI="OPS/Package/text/a.xhtml"/></CipherData></EncryptedData></encryption>"#
        )
    };
    let protected = chapter_book(
        "",
        None,
        &[(
            "META-INF/encryption.xml",
            &encrypt("http://www.w3.org/2001/04/xmlenc#aes128-cbc"),
        )],
    );
    assert_eq!(extract(Format::Epub, &protected), Err(Error::ProtectedDocument));
    // A list of encrypted parts that cannot be read is not reassuring.
    let unreadable = chapter_book("", None, &[("META-INF/encryption.xml", "<encryption")]);
    assert_eq!(extract(Format::Epub, &unreadable), Err(Error::ProtectedDocument));
    // Font obfuscation is the one kind of encryption an EPUB may carry and
    // still be readable; the font itself is not extracted.
    let obfuscated = chapter_book(
        "",
        None,
        &[(
            "META-INF/encryption.xml",
            &encrypt("http://www.idpf.org/2008/embedding"),
        )],
    );
    assert_eq!(extract(Format::Epub, &obfuscated).unwrap(), WHOLE);
}
