use notebook_doc_import::{Error, Format, extract};
use std::io::{Cursor, Write};

fn package(parts: &[(&str, &str)]) -> Vec<u8> {
    let mut zip = zip::ZipWriter::new(Cursor::new(Vec::new()));
    for (name, content) in parts {
        zip.start_file(*name, zip::write::SimpleFileOptions::default())
            .unwrap();
        zip.write_all(content.as_bytes()).unwrap();
    }
    zip.finish().unwrap().into_inner()
}

#[test]
fn ods_ignores_unused_trailing_grid_but_retains_gaps_before_data() {
    const MIME: &str = "application/vnd.oasis.opendocument.spreadsheet";
    let manifest = format!(
        r#"<m:manifest xmlns:m="urn:oasis:names:tc:opendocument:xmlns:manifest:1.0">
      <m:file-entry m:full-path="/" m:media-type="{MIME}"/>
      <m:file-entry m:full-path="content.xml" m:media-type="text/xml"/>
    </m:manifest>"#
    );
    // A legitimate saved grid can describe styling on all remaining rows and columns.
    let content = r#"<o:document-content xmlns:o="urn:oasis:names:tc:opendocument:xmlns:office:1.0"
      xmlns:t="urn:oasis:names:tc:opendocument:xmlns:table:1.0"
      xmlns:p="urn:oasis:names:tc:opendocument:xmlns:text:1.0" o:version="1.2">
      <o:body><o:spreadsheet><t:table t:name="Ledger">
        <t:table-row t:number-rows-repeated="2"><t:table-cell t:number-columns-repeated="16384"/></t:table-row>
        <t:table-row><t:table-cell/><t:table-cell o:value-type="string"><p:p>Pear</p:p></t:table-cell>
          <t:table-cell t:number-columns-repeated="16382"/></t:table-row>
        <t:table-row t:number-rows-repeated="1048573"><t:table-cell t:number-columns-repeated="16384"/></t:table-row>
      </t:table></o:spreadsheet></o:body>
    </o:document-content>"#;
    let bytes = package(&[
        ("mimetype", MIME),
        ("META-INF/manifest.xml", &manifest),
        ("content.xml", content),
    ]);
    assert_eq!(
        extract(Format::Ods, &bytes),
        Ok("[Ledger]\n\n\n\tPear".into())
    );
}

const OFFICE: &str = "http://schemas.openxmlformats.org/officeDocument/2006/relationships";
const RELS: &str = "http://schemas.openxmlformats.org/package/2006/relationships";
const PRESENTATION: &str = "http://schemas.openxmlformats.org/presentationml/2006/main";
const DRAWING: &str = "http://schemas.openxmlformats.org/drawingml/2006/main";

fn deck(second_attributes: &str, first_text: &str, second_text: &str) -> Vec<u8> {
    let package_rels = format!(
        r#"<Relationships xmlns="{RELS}"><Relationship Id="main" Type="{OFFICE}/officeDocument" Target="ppt/presentation.xml"/></Relationships>"#
    );
    let deck_rels = format!(
        r#"<Relationships xmlns="{RELS}">
        <Relationship Id="two" Type="{OFFICE}/slide" {second_attributes}/>
        <Relationship Id="one" Type="{OFFICE}/slide" Target="slides/z.xml"/>
    </Relationships>"#
    );
    let main = format!(
        r#"<p:presentation xmlns:p="{PRESENTATION}" xmlns:r="{OFFICE}">
        <p:sldIdLst><p:sldId id="256" r:id="one"/><p:sldId id="257" r:id="two"/></p:sldIdLst>
    </p:presentation>"#
    );
    let part = |text| {
        format!(
            r#"<p:sld xmlns:p="{PRESENTATION}" xmlns:a="{DRAWING}"><p:cSld><p:spTree>
        <p:sp><p:txBody><a:p><a:r><a:t>{text}</a:t></a:r></a:p></p:txBody></p:sp>
    </p:spTree></p:cSld></p:sld>"#
        )
    };
    let types = r#"<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">
      <Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>
      <Default Extension="xml" ContentType="application/vnd.openxmlformats-officedocument.presentationml.slide+xml"/>
      <Override PartName="/ppt/presentation.xml" ContentType="application/vnd.openxmlformats-officedocument.presentationml.presentation.main+xml"/>
    </Types>"#;
    package(&[
        ("[Content_Types].xml", types),
        ("_rels/.rels", &package_rels),
        ("ppt/slides/a.xml", &part(second_text)),
        ("ppt/presentation.xml", &main),
        ("ppt/_rels/presentation.xml.rels", &deck_rels),
        ("ppt/slides/z.xml", &part(first_text)),
    ])
}

#[test]
fn pptx_uses_presentation_order_not_zip_or_relationship_order() {
    let input = deck(r#"Target="slides/a.xml""#, "First", "第二张");
    assert_eq!(
        extract(Format::Pptx, &input),
        Ok("[Slide 1]\nFirst\n\n[Slide 2]\n第二张".into())
    );
}

#[test]
fn pptx_does_not_publish_partial_text_if_a_later_slide_is_external() {
    let input = deck(
        r#"Target="https://example.invalid/slide.xml" TargetMode="External""#,
        "First",
        "Second",
    );
    assert_eq!(extract(Format::Pptx, &input), Err(Error::UnsafePath));
}

#[test]
fn pptx_does_not_treat_slide_labels_as_content() {
    let input = deck(r#"Target="slides/a.xml""#, "", "");
    assert_eq!(extract(Format::Pptx, &input), Err(Error::NoText));
}
