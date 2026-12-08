//! What a workspace backup does with the products of a narrated video render.
//!
//! `video::` keeps a render in `assets/videos/<render id>/`, one level deeper
//! than the flat `assets/<uuid>.<ext>` shape a backup accepts, plus the clips
//! under `clips/`. That directory is what used to stop a backup dead: the flat
//! scan saw the directory entry `assets/videos` itself, found no rule for it,
//! and refused the whole workspace.
use open_notebook_core::{store, workspace_backup};
use rusqlite::Connection;
use serde_json::{Value, json};
use std::{
    fs,
    io::{Read, Write},
    path::{Path, PathBuf},
};

/// The 16 hexadecimal characters `video::clip_key` puts in a clip's name.
const CLIP_KEY: &str = "0123456789abcdef";

fn text(value: &str) -> Vec<u8> {
    value.as_bytes().to_vec()
}

/// One workspace with a notebook, a deck, one render and two scenes, plus every
/// file `video::publish` writes for that render. The bytes are arbitrary: a
/// backup copies files rather than decoding them, and nothing here claims they
/// are playable.
struct Fixture {
    area: tempfile::TempDir,
    data: PathBuf,
    db: Connection,
    render: String,
    artifacts: Vec<(String, Vec<u8>)>,
}

impl Fixture {
    fn new() -> Self {
        let area = tempfile::tempdir().unwrap();
        let data = area.path().join("workspace");
        fs::create_dir(&data).unwrap();
        let mut db = Connection::open(data.join("notebook.sqlite3")).unwrap();
        store::initialize(&db).unwrap();
        let notebook = store::create_notebook(&db, "视频工作区", "渲染产物").unwrap();
        let notebook_id = notebook["id"].as_str().unwrap().to_owned();
        let source = store::insert_source(
            &mut db,
            &notebook_id,
            "已审核幻灯片",
            "text",
            vec![store::Page {
                page: None,
                text: "第一页".into(),
            }],
            None,
        )
        .unwrap();
        let deck = uuid::Uuid::new_v4().to_string();
        db.execute(
            "INSERT INTO slide_decks(id,notebook_id,source_id,title,created_at,updated_at) VALUES(?1,?2,?3,'演示','now','now')",
            (&deck, &notebook_id, source["id"].as_str().unwrap()),
        )
        .unwrap();
        let render = uuid::Uuid::new_v4().to_string();
        db.execute(
            "INSERT INTO video_renders(id,deck_id,notebook_id,final_sha256,created_at,updated_at) VALUES(?1,?2,?3,?4,'now','now')",
            (&render, &deck, &notebook_id, "9".repeat(64)),
        )
        .unwrap();
        for position in [1_i64, 2] {
            db.execute(
                "INSERT INTO video_scenes(render_id,position,narration,subtitle,slide_text,segment_sha256,built_at) VALUES(?1,?2,?3,?4,'幻灯片=第一页',?5,'now')",
                (
                    &render,
                    position,
                    format!("第 {position} 场旁白"),
                    format!("第 {position} 场字幕"),
                    "a".repeat(64),
                ),
            )
            .unwrap();
        }
        let directory = format!("assets/videos/{render}");
        let record = json!({
            "produced": true,
            "reason": Value::Null,
            "detail": Value::Null,
            "tool": "ffmpeg",
            "picture": "subtitle_on_color",
            "strategy": "per_scene_concat",
            "fallback": Value::Null,
            "clips": [
                {"position": 1, "file": format!("scene-1-{CLIP_KEY}.mp4"), "sha256": "b".repeat(64), "bytes": 8, "reused": false},
                {"position": 2, "file": format!("scene-2-{CLIP_KEY}.mp4"), "sha256": "c".repeat(64), "bytes": 8, "reused": false},
            ],
            "verification": Value::Null,
            "probe": Value::Null,
            "encoded_at": "now",
        });
        let artifacts: Vec<(String, Vec<u8>)> = vec![
            (
                format!("{directory}/storyboard.pkg"),
                text("storyboard package bytes"),
            ),
            (
                format!("{directory}/final.vtt"),
                text("WEBVTT\n\n1\n00:00:00.000 --> 00:00:01.700\n第一场字幕\n"),
            ),
            (
                format!("{directory}/final.srt"),
                text("1\n00:00:00,000 --> 00:00:01,700\n第一场字幕\n\n"),
            ),
            (
                format!("{directory}/encode.json"),
                serde_json::to_vec(&record).unwrap(),
            ),
            (format!("{directory}/scene-1.pkg"), text("scene 1 package")),
            (format!("{directory}/scene-2.pkg"), text("scene 2 package")),
            // The encoder's drawtext input, which a killed run leaves behind.
            (
                format!("{directory}/caption-1.txt"),
                text("第一场字幕"),
            ),
            (
                format!("{directory}/narration-1.wav"),
                text("RIFF....WAVEfmt 第一场旁白"),
            ),
            (format!("{directory}/final.mp4"), text("encoded film bytes")),
            (
                format!("{directory}/clips/scene-1-{CLIP_KEY}.mp4"),
                text("clip one"),
            ),
            (
                format!("{directory}/clips/scene-2-{CLIP_KEY}.mp4"),
                text("clip two"),
            ),
            (
                format!("{directory}/clips/concat.txt"),
                text("file 'clips/scene-1-0123456789abcdef.mp4'\n"),
            ),
            (
                format!(
                    "assets/videos/narration-staging/{}.wav",
                    uuid::Uuid::new_v4()
                ),
                text("staged narration"),
            ),
        ];
        for (relative, bytes) in &artifacts {
            let path = data.join(relative);
            fs::create_dir_all(path.parent().unwrap()).unwrap();
            fs::write(&path, bytes).unwrap();
        }
        Self {
            area,
            data,
            db,
            render,
            artifacts,
        }
    }

    fn relative(&self, leaf: &str) -> String {
        format!("assets/videos/{}/{leaf}", self.render)
    }

    fn write(&self, relative: &str, bytes: &[u8]) {
        let path = self.data.join(relative);
        fs::create_dir_all(path.parent().unwrap()).unwrap();
        fs::write(path, bytes).unwrap();
    }

    fn export(&self, name: &str) -> std::result::Result<PathBuf, String> {
        let bundle = self.area.path().join(name);
        workspace_backup::export(&self.data, &bundle)
            .map(|()| bundle)
            .map_err(|error| error.to_string())
    }

    fn restore(&self, bundle: &Path, name: &str) -> std::result::Result<PathBuf, String> {
        let staging = self.area.path().join(name);
        fs::create_dir(&staging).unwrap();
        workspace_backup::unpack(bundle, &staging)
            .map(|()| staging)
            .map_err(|error| error.to_string())
    }

    /// The render row is real: a workspace whose database does not describe this
    /// render would prove nothing about a backup that follows the database.
    fn render_is_stored(&self) -> bool {
        self.db
            .query_row(
                "SELECT EXISTS(SELECT 1 FROM video_renders WHERE id=?1 AND (SELECT count(*) FROM video_scenes WHERE render_id=?1)=2)",
                [&self.render],
                |row| row.get::<_, bool>(0),
            )
            .unwrap()
    }
}

#[test]
fn a_workspace_that_has_rendered_a_video_is_still_backed_up() {
    let fixture = Fixture::new();
    assert!(fixture.render_is_stored());
    let bundle = fixture
        .export("完整工作区.onworkspace")
        .expect("a render directory must not stop a workspace backup");
    let staging = fixture
        .restore(&bundle, "restore")
        .expect("the backup of that workspace is restorable");
    for (relative, bytes) in &fixture.artifacts {
        assert_eq!(
            &fs::read(staging.join(relative))
                .unwrap_or_else(|error| panic!("{relative} is not in the restore: {error}")),
            bytes,
            "{relative} did not survive the round trip"
        );
    }
}

#[test]
fn a_render_artifact_the_database_references_may_not_be_missing() {
    let fixture = Fixture::new();
    fs::remove_file(fixture.data.join(fixture.relative("storyboard.pkg"))).unwrap();
    let error = fixture
        .export("缺少产物.onworkspace")
        .expect_err("a render whose package is gone must not be backed up as if it were whole");
    assert!(error.contains("渲染产物"), "{error}");
}

#[test]
fn a_render_artifact_missing_from_a_backup_stops_the_restore() {
    let fixture = Fixture::new();
    let bundle = fixture.export("good.onworkspace").unwrap();
    let dropped = fixture.relative("final.mp4");
    let tampered = fixture.area.path().join("缺少产物.onworkspace");
    backup_without(&bundle, &dropped, &tampered);
    let error = fixture
        .restore(&tampered, "restore-missing")
        .expect_err("a backup whose record claims a film it does not carry must be refused");
    assert!(error.contains("渲染产物"), "{error}");
}

#[test]
fn a_render_directory_no_database_row_describes_is_left_out_without_stopping_the_backup() {
    let fixture = Fixture::new();
    let orphan = format!("assets/videos/{}", uuid::Uuid::new_v4());
    fixture.write(&format!("{orphan}/final.mp4"), b"an interrupted publish");
    let bundle = fixture
        .export("孤儿目录.onworkspace")
        .expect("a leftover render directory must not stop a backup");
    let staging = fixture.restore(&bundle, "restore-orphan").unwrap();
    assert!(
        !staging.join(&orphan).exists(),
        "a directory no render row describes is not part of the workspace the database defines"
    );
    for (relative, bytes) in &fixture.artifacts {
        assert_eq!(
            &fs::read(staging.join(relative)).unwrap(),
            bytes,
            "the renders the database does describe are unaffected"
        );
    }
}

#[test]
fn a_file_in_a_render_directory_that_video_never_writes_is_refused() {
    let fixture = Fixture::new();
    let stray = fixture.relative("notes.txt");
    fixture.write(&stray, b"a note someone dropped here");
    let error = fixture
        .export("未知文件.onworkspace")
        .expect_err("the whitelist must not widen to everything under a render directory");
    assert!(error.contains(&stray), "{error}");
}

#[test]
fn a_render_artifact_over_its_ceiling_stops_the_export_instead_of_being_trimmed() {
    let fixture = Fixture::new();
    // The ceiling for a package is 8 MiB; one byte more has to be refused rather
    // than cut down to fit, because a silently shortened artifact is worse than
    // a backup that says it could not be written.
    fixture.write(&fixture.relative("scene-1.pkg"), &vec![b's'; 8 * 1024 * 1024 + 1]);
    let error = fixture
        .export("超限.onworkspace")
        .expect_err("a package over its ceiling must not enter a backup");
    assert!(error.contains("大小上限"), "{error}");
}

/// Rewrites a backup without one entry, the way a backup written before that
/// artifact existed would have looked: the manifest lists exactly what the
/// archive holds, so the archive is well formed and only the database still
/// references the file that is gone.
fn backup_without(bundle: &Path, dropped: &str, target: &Path) {
    let mut source = zip::ZipArchive::new(fs::File::open(bundle).unwrap()).unwrap();
    let mut manifest: Value =
        serde_json::from_reader(source.by_name("manifest.json").unwrap()).unwrap();
    manifest["files"]
        .as_array_mut()
        .unwrap()
        .retain(|name| name.as_str() != Some(dropped));
    // Every entry of a workspace backup is stored, the manifest included.
    let options = zip::write::SimpleFileOptions::default()
        .compression_method(zip::CompressionMethod::Stored);
    let mut writer = zip::ZipWriter::new(fs::File::create(target).unwrap());
    writer.start_file("manifest.json", options).unwrap();
    writer
        .write_all(&serde_json::to_vec(&manifest).unwrap())
        .unwrap();
    let mut bytes = Vec::new();
    for index in 0..source.len() {
        let mut entry = source.by_index(index).unwrap();
        let name = entry.name().unwrap().into_owned();
        if name == "manifest.json" || name == dropped {
            continue;
        }
        bytes.clear();
        entry.read_to_end(&mut bytes).unwrap();
        writer.start_file(name, options).unwrap();
        writer.write_all(&bytes).unwrap();
    }
    writer.finish().unwrap();
}
