use open_notebook_core::{store, workspace_backup};
use rusqlite::Connection;
use std::{fs, io::Write};
use zip::{ZipWriter, write::SimpleFileOptions};

#[test]
fn workspace_backup_retains_database_originals_and_podcast_audio() {
    let area = tempfile::tempdir().unwrap();
    let data = area.path().join("workspace");
    fs::create_dir(&data).unwrap();
    let db = Connection::open(data.join("notebook.sqlite3")).unwrap();
    store::initialize(&db).unwrap();
    let notebook = store::create_notebook(&db, "整库备份", "资料与播客").unwrap();
    let notebook_id = notebook["id"].as_str().unwrap();
    store::create_note(&db, notebook_id, "备份中的笔记", "已提交至 WAL", "manual").unwrap();
    let podcast_id = uuid::Uuid::new_v4().to_string();
    let audio_name = format!("{podcast_id}.mp3");
    db.execute("INSERT INTO podcast_episodes(id,notebook_id,title,briefing,speaker_ids,outline,status,audio_name,created_at,updated_at) VALUES(?1,?2,'播客','简报','[]','提纲','voiced',?3,'now','now')", (&podcast_id, notebook_id, &audio_name)).unwrap();
    let pdf = format!("assets/{}.pdf", uuid::Uuid::new_v4());
    let office = format!("assets/{}.docx", uuid::Uuid::new_v4());
    let audio = format!("assets/podcasts/{audio_name}");
    let originals: [(&str, &[u8]); 4] = [
        (&pdf, b"%PDF-1.7\nOriginal bytes"),
        (
            &office,
            include_bytes!("../../../tests/fixtures/document-import/office/modern-paper.docx"),
        ),
        (
            &audio,
            include_bytes!("../../notebook-audio-preprocess/tests/fixtures/stereo-cbr.mp3"),
        ),
        (
            "providers.secrets.json",
            br#"{"version":1,"keys":{"provider":"encrypted-fixture"}}"#,
        ),
    ];
    fs::create_dir_all(data.join("assets/podcasts")).unwrap();
    for (relative, bytes) in originals {
        fs::write(data.join(relative), bytes).unwrap();
    }
    let bundle = area.path().join("backup.onworkspace");
    workspace_backup::export(&data, &bundle).unwrap();
    let staging = area.path().join("restore");
    fs::create_dir(&staging).unwrap();
    workspace_backup::unpack(&bundle, &staging).unwrap();
    for (relative, bytes) in originals {
        assert_eq!(fs::read(staging.join(relative)).unwrap(), bytes);
    }
    let restored = Connection::open(staging.join("notebook.sqlite3")).unwrap();
    assert_eq!(
        store::list_notes(&restored, notebook_id).unwrap()[0]["content"],
        "已提交至 WAL"
    );
}

#[test]
fn workspace_unpack_rejects_paths_outside_its_staging_directory() {
    let area = tempfile::tempdir().unwrap();
    let bundle = area.path().join("bad.onworkspace");
    let mut zip = ZipWriter::new(fs::File::create(&bundle).unwrap());
    let options = SimpleFileOptions::default();
    zip.start_file("manifest.json", options).unwrap();
    zip.write_all(br#"{"format":"open-notebook-rust-workspace","version":1,"files":["../outside","notebook.sqlite3"]}"#).unwrap();
    zip.start_file("../outside", options).unwrap();
    zip.write_all(b"outside the workspace").unwrap();
    zip.start_file("notebook.sqlite3", options).unwrap();
    zip.finish().unwrap();
    let staging = area.path().join("restore");
    fs::create_dir(&staging).unwrap();
    assert!(workspace_backup::unpack(&bundle, &staging).is_err());
    assert!(!area.path().join("outside").exists());
}
