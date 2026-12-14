use super::{
    snapshot::{self, scope_stamp},
    synthesis::parse_answer,
};
use crate::store;
use serde_json::json;
use std::collections::HashSet;

fn refs(numbers: &[usize]) -> HashSet<usize> {
    numbers.iter().copied().collect()
}

#[test]
fn grounded_blocks_and_gaps_parse() {
    let raw = r#"{"blocks":[{"text":"干燥条件下 80 ms。","citations":[1,2]}],"gaps":[{"kind":"unsupported","text":"工作电压范围"}]}"#;
    let (blocks, gaps) = parse_answer(raw, &refs(&[1, 2])).unwrap();
    assert_eq!(blocks[0]["citations"], json!([1, 2]));
    assert_eq!(gaps[0]["kind"], "unsupported");
}

#[test]
fn a_fenced_answer_still_parses() {
    let raw = "```json\n{\"blocks\":[{\"text\":\"有据要点\",\"citations\":[1]}],\"gaps\":[]}\n```";
    let (blocks, gaps) = parse_answer(raw, &refs(&[1])).unwrap();
    assert_eq!(blocks.len(), 1);
    assert!(gaps.is_empty());
}

#[test]
fn a_citation_outside_the_evidence_is_refused() {
    let raw = r#"{"blocks":[{"text":"无中生有。","citations":[9]}],"gaps":[]}"#;
    let error = parse_answer(raw, &refs(&[1])).unwrap_err();
    assert!(error.message.contains("材料以外"), "{}", error.message);
}

#[test]
fn a_block_without_citations_is_refused() {
    let raw = r#"{"blocks":[{"text":"没有引用的要点。","citations":[]}],"gaps":[]}"#;
    assert!(parse_answer(raw, &refs(&[1])).is_err());
}

#[test]
fn a_wrong_gap_kind_is_refused() {
    let raw =
        r#"{"blocks":[{"text":"要点","citations":[1]}],"gaps":[{"kind":"unknown","text":"x"}]}"#;
    assert!(parse_answer(raw, &refs(&[1])).is_err());
}

#[test]
fn an_empty_report_is_refused() {
    assert!(parse_answer(r#"{"blocks":[],"gaps":[]}"#, &refs(&[1])).is_err());
    assert!(parse_answer("not json", &refs(&[1])).is_err());
}

fn snapshot_db() -> rusqlite::Connection {
    let db = rusqlite::Connection::open_in_memory().unwrap();
    store::initialize(&db).unwrap();
    db.execute(
        "INSERT INTO notebooks(id,name,description,archived,created_at,updated_at) VALUES('n','N','',0,'now','now')",
        [],
    )
    .unwrap();
    db.execute(
        "INSERT INTO sources(id,title,kind,content,pages,content_hash,status,created_at,identity_key) VALUES('s','S','text','alarm delay is 42 ms','[]','h1','ready','now','text:test')",
        [],
    )
    .unwrap();
    db.execute(
        "INSERT INTO notebook_sources(notebook_id,source_id) VALUES('n','s')",
        [],
    )
    .unwrap();
    db.execute(
        "INSERT INTO chunks(id,source_id,content,page,ordinal,start_char,end_char,content_hash) VALUES('c','s','alarm delay is 42 ms',1,0,0,20,'ch')",
        [],
    )
    .unwrap();
    db
}

#[test]
fn acquisition_reads_evidence_and_stamp_from_one_snapshot() {
    let db = snapshot_db();
    let acquired = snapshot::acquire(&db, "n", "alarm delay").unwrap();
    assert_eq!(acquired.evidence.len(), 1);
    assert_eq!(acquired.evidence[0]["kind"], json!("source"));
    assert_eq!(acquired.stamp.len(), 1);
    assert_eq!(acquired.stamp[0]["exists"], json!(true));
    assert_eq!(acquired.stamp[0]["membership"], json!(true));
    assert_eq!(acquired.stamp[0]["content_hash"], json!("h1"));
}

#[test]
fn acquisition_rejects_an_unlinked_or_deleted_record() {
    let db = snapshot_db();
    let evidence = [json!({"kind":"source","record_id":"s"})];
    snapshot::validate_stamp(&scope_stamp(&db, "n", &evidence).unwrap()).unwrap();
    db.execute(
        "DELETE FROM notebook_sources WHERE notebook_id='n' AND source_id='s'",
        [],
    )
    .unwrap();
    let unlinked = scope_stamp(&db, "n", &evidence).unwrap();
    assert_eq!(unlinked[0]["membership"], json!(false));
    assert!(
        snapshot::validate_stamp(&unlinked).is_err(),
        "an unlinked record is not an expected state"
    );
    db.execute("DELETE FROM sources WHERE id='s'", []).unwrap();
    let deleted = scope_stamp(&db, "n", &evidence).unwrap();
    assert_eq!(deleted[0]["exists"], json!(false));
    assert!(
        snapshot::validate_stamp(&deleted).is_err(),
        "a missing record is not an expected state"
    );
}

#[test]
fn a_reparse_pointer_or_note_edit_moves_the_stamp() {
    let db = snapshot_db();
    db.execute(
        "INSERT INTO notes(id,notebook_id,title,content,kind,created_at,updated_at) VALUES('s','n','T','body','note','now','t1')",
        [],
    )
    .unwrap();
    let source = [json!({"kind":"source","record_id":"s"})];
    let note = [json!({"kind":"note","record_id":"s"})];
    let source_before = scope_stamp(&db, "n", &source).unwrap();
    let note_before = scope_stamp(&db, "n", &note).unwrap();
    // The same id under two kinds is two records, and both are live here.
    assert_ne!(source_before[0]["kind"], note_before[0]["kind"]);
    assert_eq!(note_before[0]["membership"], json!(true));
    db.execute("UPDATE sources SET version_id='v2' WHERE id='s'", [])
        .unwrap();
    db.execute(
        "UPDATE notes SET content='body2', updated_at='t2' WHERE id='s'",
        [],
    )
    .unwrap();
    let source_after = scope_stamp(&db, "n", &source).unwrap();
    let note_after = scope_stamp(&db, "n", &note).unwrap();
    assert_ne!(
        source_before, source_after,
        "a re-parse pointer change must move the source stamp"
    );
    assert_ne!(
        note_before, note_after,
        "a note edit must move the note stamp"
    );
}
