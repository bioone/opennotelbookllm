use serde_json::Value;
use std::{
    io::Write,
    process::{Command, Stdio},
};

fn extract(extension: &str, contents: &[u8]) -> Value {
    let mut child = Command::new(env!("CARGO_BIN_EXE_open-notebook-core"))
        .args(["--extract-document", extension])
        .env_clear()
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .spawn()
        .unwrap();
    let mut stdin = child.stdin.take().unwrap();
    // An older binary may exit before consuming the input (the RED case).
    let _ = stdin.write_all(contents);
    drop(stdin);
    let output = child.wait_with_output().unwrap();
    assert!(
        output.status.success(),
        "{}",
        String::from_utf8_lossy(&output.stderr)
    );
    assert!(output.stderr.is_empty());
    serde_json::from_slice(&output.stdout).unwrap()
}

#[test]
fn html_import_reads_body_and_table_without_rendering() {
    let html = "<!doctype html><title>HEAD_ONLY</title><h1>目录 &amp; résumé</h1>\n\
        <script>NOT_BODY</script><style>NOT_BODY</style><div hidden>NOT_BODY</div>\
        <template><p>NOT_BODY</p></template><iframe src='http://localhost/unused'>NOT_BODY</iframe>\
        <p>First <em>line</em><br>line two.\n\
        <table><tr><th>Stock<th>Count<tr><td>Tea<td>3</table>";
    let result = extract("html", html.as_bytes());
    assert_eq!(
        result["content"],
        "目录 & résumé\nFirst line\nline two.\nStock\tCount\nTea\t3"
    );
    assert_eq!(extract("htm", html.as_bytes()), result);
}

#[test]
fn html_with_no_body_text_fails_without_including_document_bytes() {
    assert_eq!(
        extract(
            "htm",
            b"<!doctype html><title>Not the body</title><img src='test.png'>"
        ),
        serde_json::json!({"error":"empty_document"})
    );
}

#[test]
fn delimited_worker_returns_cells_and_reports_malformed_input() {
    let csv = b"Code,Measurement,Empty\r\n005,42 mM,";
    let output = extract("csv", csv);
    assert_eq!(
        output["content"],
        "[CSV]\nCode,Measurement,Empty\r\n005,42 mM,"
    );
    assert_eq!(
        output["cells"][3],
        serde_json::json!({
            "sheet":"CSV","coordinate":"A2","raw":"005","unit":null,"missing":false
        })
    );
    assert_eq!(output["cells"][4]["unit"], "mM");
    assert_eq!(
        output["cells"][5],
        serde_json::json!({
            "sheet":"CSV","coordinate":"C2","raw":"","unit":null,"missing":true
        })
    );
    assert_eq!(
        extract("tsv", b"first\tsecond")["cells"][1]["coordinate"],
        "B1"
    );
    assert_eq!(
        extract("csv", b"\"never closed"),
        serde_json::json!({"error":"document"})
    );
}

const DOC: &[u8] =
    include_bytes!("../../../tests/fixtures/document-import/office/legacy-paper.doc");
const PPT: &[u8] =
    include_bytes!("../../../tests/fixtures/document-import/office/legacy-slides.ppt");
const XLS: &[u8] =
    include_bytes!("../../../tests/fixtures/document-import/office/legacy-ledger.xls");

#[test]
fn html_paragraphs_inside_cells_do_not_break_table_rows() {
    let html = b"<table><tr><td><p>First</p><p>continued</p></td><td><p>Second</p></td><td></td><td>Fourth</td></tr></table>";
    assert_eq!(
        extract("html", html)["content"],
        "First continued\tSecond\t\tFourth"
    );
}

#[test]
fn htm_respects_a_declared_legacy_encoding_without_guessing() {
    let input = b"<!doctype html><meta http-equiv='Content-Type' content='text/html; charset=windows-1252'><p>caf\xe9 &amp; pear</p>";
    assert_eq!(extract("htm", input)["content"], "café & pear");
    assert_eq!(
        extract("htm", b"<p>caf\xe9</p>"),
        serde_json::json!({"error":"encoding"})
    );
}

#[test]
fn legacy_doc_preserves_body_unicode_without_layout_pages() {
    assert_eq!(
        extract("doc", DOC)["content"],
        "Orchard legacy report\n第二段：秋天"
    );
}

#[test]
fn legacy_ppt_labels_slides_in_order() {
    let result = extract("ppt", PPT);
    let text = result["content"].as_str().expect("extract legacy slides");
    assert!(
        text.starts_with("[Slide 1]\nOrchard legacy first"),
        "{text}"
    );
    assert!(text.contains("[Slide 2]\n第二张幻灯片"), "{text}");
}

#[test]
fn legacy_xls_keeps_sheet_order_and_blank_cells() {
    let result = extract("xls", XLS);
    let text = result["content"].as_str().expect("extract legacy workbook");
    assert_eq!(
        text,
        "[Orchard]\nVariety\t\tCount\n秋梨\t\t3\n\n[Second]\nWarehouse notes"
    );
}

#[test]
fn legacy_compound_file_labeled_as_another_format_is_rejected() {
    assert_eq!(extract("ppt", DOC), serde_json::json!({"error":"document"}));
    assert_eq!(
        extract("xls", &XLS[..512]),
        serde_json::json!({"error":"document"})
    );
}

#[test]
fn pptx_import_reads_slide_and_table_structure() {
    let input = include_bytes!("../../../tests/fixtures/document-import/office/modern-slides.pptx");
    assert_eq!(
        extract("pptx", input)["content"],
        "[Slide 1]\nOrchard modern first\n\n[Slide 2]\n第二张幻灯片\nHarvest\tCount\nPear\t3"
    );
}

#[test]
fn ods_import_preserves_sheets_repeats_and_uses_only_saved_values() {
    let input = include_bytes!("../../../tests/fixtures/document-import/open/inventory.ods");
    assert_eq!(
        extract("ods", input)["content"],
        "[Inventory]\n果篮\t\t7\nPear\tPear\nPear\tPear\n\n[End]\nLedger end"
    );
}

#[test]
fn odp_import_reads_slides_in_content_order_and_keeps_table_cells() {
    let input = include_bytes!("../../../tests/fixtures/document-import/open/briefing.odp");
    assert_eq!(
        extract("odp", input)["content"],
        "[Slide 1]\nOrchard slide\n\n[Slide 2]\n结果幻灯片\nApples\t5"
    );
}
