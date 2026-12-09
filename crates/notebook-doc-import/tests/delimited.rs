use notebook_doc_import::{Error, Format, extract, extract_table};

#[test]
fn csv_preserves_exact_values_coordinates_and_explicit_empty_fields() {
    let body = "组,样本,值,说明\r\n\"梨,秋季\",0012,42 mM,\"他说\"\"完成\"\"\r\n第二行\"\r\n\"=SUM(A1,A2)\",,\"\", \r\n单列";
    let bytes = format!("\u{feff}{body}");
    let (text, cells) = extract_table(Format::Csv, bytes.as_bytes()).unwrap();
    assert_eq!(text, format!("[CSV]\n{body}"));
    assert_eq!(extract(Format::Csv, bytes.as_bytes()).unwrap(), text);
    assert!(cells.iter().all(|cell| cell.sheet == "CSV"));
    let values: Vec<_> = cells
        .iter()
        .skip(4)
        .map(|cell| {
            (
                cell.coordinate.as_str(),
                cell.raw.as_str(),
                cell.unit.as_deref(),
                cell.missing,
            )
        })
        .collect();
    assert_eq!(
        values,
        [
            ("A2", "梨,秋季", None, false),
            ("B2", "0012", None, false),
            ("C2", "42 mM", Some("mM"), false),
            ("D2", "他说\"完成\"\r\n第二行", None, false),
            ("A3", "=SUM(A1,A2)", None, false),
            ("B3", "", None, true),
            ("C3", "", None, true),
            ("D3", " ", None, false),
            ("A4", "单列", None, false),
        ]
    );
}

#[test]
fn tsv_reads_both_utf16_boms_and_keeps_quoted_tabs() {
    let body = "\"第一\t组\"\t-3.5 mmol/L\t\r\n";
    for little_endian in [true, false] {
        let mut bytes = if little_endian {
            vec![0xff, 0xfe]
        } else {
            vec![0xfe, 0xff]
        };
        for unit in body.encode_utf16() {
            let encoded = if little_endian {
                unit.to_le_bytes()
            } else {
                unit.to_be_bytes()
            };
            bytes.extend(encoded);
        }
        let (text, cells) = extract_table(Format::Tsv, &bytes).unwrap();
        assert_eq!(text, format!("[TSV]\n{body}"));
        assert_eq!(cells.len(), 3);
        assert!(cells.iter().all(|cell| cell.sheet == "TSV"));
        assert_eq!(cells[0].raw, "第一\t组");
        assert_eq!(cells[1].raw, "-3.5 mmol/L");
        assert_eq!(cells[1].unit.as_deref(), Some("mmol/L"));
        assert_eq!(cells[2].coordinate, "C1");
        assert!(cells[2].missing);
    }
}

#[test]
fn rejects_malformed_encoding_and_quoting_and_keeps_ragged_rows() {
    for bytes in [
        b"\"unterminated".as_slice(),
        b"\"closed\"junk",
        b"bare\"quote",
    ] {
        assert!(matches!(
            extract_table(Format::Csv, bytes),
            Err(Error::InvalidDocument)
        ));
    }
    for bytes in [b"abc\0def".as_slice(), b"a\xff", b"\xff\xfe\x81"] {
        assert!(matches!(
            extract_table(Format::Csv, bytes),
            Err(Error::InvalidEncoding)
        ));
    }
    assert!(matches!(
        extract_table(Format::Csv, b",,\"\",\r\n"),
        Err(Error::NoText)
    ));
    let (_, cells) = extract_table(Format::Csv, b"first,\nsecond,").unwrap();
    assert_eq!(cells.len(), 4);
    assert_eq!(cells[3].coordinate, "B2");
    assert!(cells[3].missing);
}

#[test]
fn enforces_cell_count_cell_length_and_total_data_limits() {
    let exact = "x\n".repeat(2000);
    let (_, cells) = extract_table(Format::Csv, exact.as_bytes()).unwrap();
    assert_eq!(cells.len(), 2000);
    assert_eq!(cells.last().unwrap().coordinate, "A2000");
    for input in [
        "x\n".repeat(2001),
        "测".repeat(4001),
        "x".repeat(2 * 1024 * 1024 + 1),
    ] {
        assert!(matches!(
            extract_table(Format::Csv, input.as_bytes()),
            Err(Error::LimitExceeded)
        ));
    }
}
