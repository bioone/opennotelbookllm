use base64::{Engine as _, engine::general_purpose::STANDARD as BASE64};
use open_notebook_core::{AppState, store, transfer, verify_legacy_pdf_identities, workspace_backup};
use rusqlite::Connection;
use sha2::{Digest, Sha256};
use std::{fs, io::Write, path::Path};
use zip::{CompressionMethod, ZipWriter, write::SimpleFileOptions};

const PDF_BYTES: &[u8] = include_bytes!("../../../agent-handoff/fixtures/same-text-bars-a.pdf");

fn images() -> (Vec<u8>, Vec<u8>) {
    const RED: &str = "iVBORw0KGgoAAAANSUhEUgAAABAAAAAMCAIAAADkharWAAAAFklEQVR4nGP4z8BAEiJN9aiG/yNHAwBx8L9BHcMxFwAAAABJRU5ErkJggg==";
    const BLUE: &str = "iVBORw0KGgoAAAANSUhEUgAAABAAAAAMCAIAAADkharWAAAAFUlEQVR4nGNgYPhPIhrVMKqBARsCAPNSv0GujbalAAAAAElFTkSuQmCC";
    (BASE64.decode(RED).unwrap(), BASE64.decode(BLUE).unwrap())
}

fn image_source(
    db: &Connection,
    notebook_id: &str,
    title: &str,
    bytes: &[u8],
    ocr: &str,
) -> (String, bool) {
    let (source, created) = store::insert_library_source_with_identity(
        db,
        Some(notebook_id),
        title,
        "document",
        vec![store::Page {
            page: None,
            text: ocr.into(),
        }],
        None,
        store::SourceIdentity::VerifiedImage {
            format: store::ImageFormat::Png,
            digest: format!("{:x}", Sha256::digest(bytes)),
        },
    )
    .unwrap();
    (source["id"].as_str().unwrap().to_owned(), created)
}

fn pdf_source(db: &Connection, title: &str, identity: store::SourceIdentity) -> String {
    let (source, created) = store::insert_library_source_with_identity(
        db,
        None,
        title,
        "pdf",
        vec![store::Page {
            page: Some(1),
            text: title.into(),
        }],
        None,
        identity,
    )
    .unwrap();
    assert!(created);
    source["id"].as_str().unwrap().to_owned()
}

fn pdf_workspace(root: &Path) -> (Connection, String) {
    fs::create_dir_all(root.join("assets")).unwrap();
    let db = Connection::open(root.join("notebook.sqlite3")).unwrap();
    store::initialize(&db).unwrap();
    let identity = store::SourceIdentity::verified_pdf(format!("{:x}", Sha256::digest(PDF_BYTES)))
        .unwrap();
    let id = pdf_source(&db, "实验原件", identity);
    let relative = format!("assets/{id}.pdf");
    fs::write(root.join(&relative), PDF_BYTES).unwrap();
    (db, relative)
}

fn changed_pdf() -> Vec<u8> {
    let mut bytes = PDF_BYTES.to_vec();
    bytes[10] ^= 1;
    bytes
}

fn write_v1_bundle(bundle: &Path, entries: &[(&str, &[u8])]) {
    let mut zip = ZipWriter::new(fs::File::create(bundle).unwrap());
    let options = SimpleFileOptions::default().compression_method(CompressionMethod::Stored);
    zip.start_file("manifest.json", options).unwrap();
    serde_json::to_writer(
        &mut zip,
        &serde_json::json!({
            "format": "open-notebook-rust-workspace",
            "version": 1,
            "files": entries.iter().map(|(name, _)| name).collect::<Vec<_>>(),
        }),
    )
    .unwrap();
    for &(file, contents) in entries {
        zip.start_file(file, options).unwrap();
        zip.write_all(contents).unwrap();
    }
    zip.finish().unwrap();
}

#[test]
fn workspace_backup_preserves_distinct_image_originals_and_visual_evidence_blob() {
    let area = tempfile::tempdir().unwrap();
    let root = area.path().join("workspace");
    fs::create_dir_all(root.join("assets")).unwrap();
    let db = Connection::open(root.join("notebook.sqlite3")).unwrap();
    store::initialize(&db).unwrap();
    let first = store::create_notebook(&db, "图片甲", "").unwrap();
    let first_id = first["id"].as_str().unwrap();
    let shared = store::create_notebook(&db, "共享红图", "").unwrap();
    let shared_id = shared["id"].as_str().unwrap();
    let (red, blue) = images();
    let common_ocr = "同一组 OCR 文字";
    let (red_id, _) = image_source(&db, first_id, "红图", &red, common_ocr);
    let (blue_id, _) = image_source(&db, first_id, "蓝图", &blue, common_ocr);
    assert_ne!(red_id, blue_id);
    assert_eq!(image_source(&db, shared_id, "重命名红图", &red, common_ocr), (red_id.clone(), false));
    let red_path = format!("assets/{red_id}.png");
    let blue_path = format!("assets/{blue_id}.png");
    fs::write(root.join(&red_path), &red).unwrap();
    fs::write(root.join(&blue_path), &blue).unwrap();
    let digest = format!("{:x}", Sha256::digest(&red));
    db.execute(
        "INSERT INTO visual_answer_images(sha256,mime_type,width,height,image)
         VALUES(?1,'image/png',16,12,?2)",
        (&digest, &red),
    )
    .unwrap();
    let answer = uuid::Uuid::new_v4().to_string();
    db.execute(
        "INSERT INTO visual_answers(id,notebook_id,source_id,source_title,question,answer,outcome,kind,
                                     original_sha256,image_sha256,link_revision,source_revision,version_id,created_at)
         SELECT ?1,ns.notebook_id,s.id,s.title,'图像主色是什么？','红色。','answered','image',
                ?2,?2,ns.chat_revision,s.evidence_revision,s.version_id,'now'
         FROM sources s JOIN notebook_sources ns ON ns.source_id=s.id
         WHERE s.id=?3 AND ns.notebook_id=?4",
        (&answer, &digest, &red_id, first_id),
    )
    .unwrap();
    drop(db);

    let bundle = area.path().join("images.onworkspace");
    workspace_backup::export(&root, &bundle).unwrap();
    let good = fs::read(&bundle).unwrap();
    let stage = area.path().join("restored");
    fs::create_dir(&stage).unwrap();
    workspace_backup::unpack(&bundle, &stage).unwrap();
    assert_eq!(fs::read(stage.join(&red_path)).unwrap(), red);
    assert_eq!(fs::read(stage.join(&blue_path)).unwrap(), blue);
    let restored = Connection::open(stage.join("notebook.sqlite3")).unwrap();
    assert_eq!(store::list_sources(&restored, shared_id).unwrap()[0]["id"], red_id);
    assert_eq!(image_source(&restored, shared_id, "再次导入红图", &red, common_ocr), (red_id.clone(), false));
    let (owner, cited, sha256, snapshot): (String, String, String, Vec<u8>) = restored
        .query_row(
            "SELECT a.notebook_id,a.source_id,i.sha256,i.image FROM visual_answers a
             JOIN visual_answer_images i ON i.sha256=a.image_sha256
             WHERE a.id=?1",
            [&answer],
            |row| Ok((row.get(0)?, row.get(1)?, row.get(2)?, row.get(3)?)),
        )
        .unwrap();
    assert_eq!((owner.as_str(), cited.as_str(), sha256, snapshot), (first_id, red_id.as_str(), digest, red.clone()));

    let mut corrupted = red.clone();
    corrupted[45] ^= 1;
    fs::write(root.join(&red_path), &corrupted).unwrap();
    let error = workspace_backup::export(&root, &bundle).unwrap_err().to_string();
    assert!(error.contains("图片原件") && error.contains("SHA-256"), "{error}");
    assert_eq!(fs::read(&bundle).unwrap(), good);
    fs::remove_file(root.join(&red_path)).unwrap();
    let error = workspace_backup::export(&root, &bundle).unwrap_err().to_string();
    assert!(error.contains("缺少") && error.contains(&red_id), "{error}");
    assert_eq!(fs::read(&bundle).unwrap(), good);

    let snapshot_db = fs::read(root.join("notebook.sqlite3")).unwrap();
    for (label, bytes, message) in [
        ("omitted", None, "缺少"),
        ("damaged", Some(corrupted.as_slice()), "SHA-256"),
    ] {
        let mut entries = vec![
            ("notebook.sqlite3", snapshot_db.as_slice()),
            (blue_path.as_str(), blue.as_slice()),
        ];
        if let Some(bytes) = bytes {
            entries.push((red_path.as_str(), bytes));
        }
        let broken = area.path().join(format!("{label}.onworkspace"));
        write_v1_bundle(&broken, &entries);
        let stage = area.path().join(label);
        fs::create_dir(&stage).unwrap();
        let error = workspace_backup::unpack(&broken, &stage).unwrap_err().to_string();
        assert!(error.contains(message) && error.contains(&red_id), "{error}");
    }
}

#[test]
fn v15_portable_images_preserve_distinct_no_word_sources_as_snapshots() {
    let db = Connection::open_in_memory().unwrap();
    store::initialize(&db).unwrap();
    let book = store::create_notebook(&db, "无文字图片", "").unwrap();
    let book_id = book["id"].as_str().unwrap();
    let (red, blue) = images();
    let (red_id, _) = image_source(&db, book_id, "红图", &red, "");
    let (blue_id, _) = image_source(&db, book_id, "蓝图", &blue, "");
    let bundle = transfer::export(&db, book_id).unwrap();
    assert_eq!(bundle["version"], 15);
    let sources = bundle["sources"].as_array().unwrap();
    assert_eq!(sources.len(), 2);
    assert!(sources.iter().all(|entry| entry["original"] == "image-snapshot-only"
        && entry["content"] == "" && entry["chunks"] == serde_json::json!([])));

    let mut restored = Connection::open_in_memory().unwrap();
    store::initialize(&restored).unwrap();
    let book = transfer::import(&mut restored, &bundle).unwrap();
    let restored_id = book["id"].as_str().unwrap();
    let sources = store::list_sources(&restored, restored_id).unwrap();
    assert_eq!(sources.len(), 2);
    assert_ne!(sources[0]["id"], sources[1]["id"]);
    for source in sources {
        let id = source["id"].as_str().unwrap();
        assert!(id != red_id && id != blue_id);
        let identity: String = restored.query_row(
            "SELECT identity_key FROM sources WHERE id=?1", [id], |row| row.get(0),
        ).unwrap();
        assert!(identity.starts_with(store::PORTABLE_IMAGE_PREFIX));
    }
    assert_eq!(transfer::export(&restored, restored_id).unwrap()["version"], 15);

    let mut downgraded = bundle;
    downgraded["version"] = serde_json::json!(14);
    assert!(transfer::import(&mut restored, &downgraded).is_err());
    assert_eq!(store::list_notebooks(&restored).unwrap().len(), 1);
}

#[test]
fn workspace_restore_rejects_cinematic_media_without_an_owner() {
    let area = tempfile::tempdir().unwrap();
    let path = area.path().join("notebook.sqlite3");
    let db = Connection::open(&path).unwrap();
    store::initialize(&db).unwrap();
    drop(db);
    let database = fs::read(path).unwrap();
    let unowned = format!("assets/cinematic-videos/{}.mp4", uuid::Uuid::new_v4());
    let bundle = area.path().join("unowned.onworkspace");
    write_v1_bundle(
        &bundle,
        &[("notebook.sqlite3", &database), (&unowned, b"fixture media")],
    );

    let stage = area.path().join("restored");
    fs::create_dir(&stage).unwrap();
    let error = workspace_backup::unpack(&bundle, &stage)
        .unwrap_err()
        .to_string();
    assert!(error.contains("未关联电影项目"), "{error}");
}

#[test]
fn workspace_retains_accepted_cinematic_clips_and_the_previous_movie() {
    let area = tempfile::tempdir().unwrap();
    let root = area.path().join("workspace");
    fs::create_dir_all(root.join("assets/cinematic-videos")).unwrap();
    let db = Connection::open(root.join("notebook.sqlite3")).unwrap();
    store::initialize(&db).unwrap();
    let book = store::create_notebook(&db, "电影式视频工作区", "").unwrap();
    let book_id = book["id"].as_str().unwrap();
    let project = uuid::Uuid::new_v4().to_string();
    let ids: [String; 3] = std::array::from_fn(|_| uuid::Uuid::new_v4().to_string());
    let scenes: [String; 2] = std::array::from_fn(|_| uuid::Uuid::new_v4().to_string());
    // Independent raw-byte fixtures for the archive. The product encoder tests
    // decode real media before making these claims.
    let media: [&[u8]; 3] = [b"generated shot", b"imported shot", b"previous film"];
    let relative = ids.each_ref().map(|id| format!("assets/cinematic-videos/{id}.mp4"));
    for (name, bytes) in relative.iter().zip(media) {
        fs::write(root.join(name), bytes).unwrap();
    }
    let titles = ["林间光线", "小径观察"];
    let quotes = ["树影随光线变化。", "路径延伸到林间。"];
    let slots: Vec<_> = (0..2).map(|index| {
        let quote = quotes[index];
        serde_json::json!({
            "scene": {
                "id": scenes[index], "title": titles[index],
                "visual_prompt": "A slow pan across the trees.",
                "narration": quote, "subtitle": quote,
                "citations": [{
                    "kind": "source", "label": 1, "source_title": "保存的观察记录",
                    "source_id": null, "chunk_id": null, "page": null,
                    "content": quote, "content_hash": format!("{:x}", Sha256::digest(quote.as_bytes())),
                }],
            },
            "clip": {
                "id": ids[index], "origin": if index == 0 { "generated" } else { "local" },
                "approved": index != 0, "model": null, "requested_seconds": null,
                "inspection": {
                    "duration_ms": 4_000, "width": 1280, "height": 720,
                    "bytes": media[index].len(), "sha256": format!("{:x}", Sha256::digest(media[index])),
                    "sampled_frames": 8, "distinct_frames": 4,
                },
            },
        })
    }).collect();
    let previous = serde_json::json!({
        "revision": 5, "duration_ms": 8_000, "width": 1280, "height": 720,
        "bytes": media[2].len(), "sha256": format!("{:x}", Sha256::digest(media[2])),
        "timeline": [
            { "scene_id": scenes[0], "start_ms": 0, "end_ms": 4_000 },
            { "scene_id": scenes[1], "start_ms": 4_000, "end_ms": 8_000 },
        ],
    });
    db.execute(
        "INSERT INTO cinematic_videos(id,notebook_id,title,revision,scenes_json,created_at,updated_at,render_media_id,render_json)
         VALUES(?1,?2,'森林观察',7,?3,'now','now',?4,?5)",
        (&project, book_id, serde_json::to_string(&slots).unwrap(), &ids[2], previous.to_string()),
    ).unwrap();
    drop(db);
    let stale = format!("assets/cinematic-videos/{}.mp4", uuid::Uuid::new_v4());
    fs::write(root.join(&stale), b"discarded staging").unwrap();
    let bundle = area.path().join("cinematic.onworkspace");
    workspace_backup::export(&root, &bundle).unwrap();
    let good = fs::read(&bundle).unwrap();

    let stage = area.path().join("restored");
    fs::create_dir(&stage).unwrap();
    workspace_backup::unpack(&bundle, &stage).unwrap();
    for (name, bytes) in relative.iter().zip(media) {
        assert_eq!(fs::read(stage.join(name)).unwrap(), bytes);
    }
    assert!(!stage.join(stale).exists());

    let mut changed = media[0].to_vec();
    changed[0] ^= 1;
    fs::write(root.join(&relative[0]), &changed).unwrap();
    let error = workspace_backup::export(&root, &bundle).unwrap_err().to_string();
    assert!(error.contains("SHA-256") && error.contains(&relative[0]), "{error}");
    assert_eq!(fs::read(&bundle).unwrap(), good);
    let database = fs::read(root.join("notebook.sqlite3")).unwrap();
    for (label, clip, problem) in [
        ("omitted", None, "缺少电影式视频媒体"),
        ("changed", Some(changed.as_slice()), "SHA-256"),
    ] {
        let mut entries = vec![
            ("notebook.sqlite3", database.as_slice()),
            (relative[1].as_str(), media[1]),
            (relative[2].as_str(), media[2]),
        ];
        if let Some(clip) = clip {
            entries.push((relative[0].as_str(), clip));
        }
        let broken = area.path().join(format!("{label}.onworkspace"));
        write_v1_bundle(&broken, &entries);
        let stage = area.path().join(label);
        fs::create_dir(&stage).unwrap();
        let error = workspace_backup::unpack(&broken, &stage).unwrap_err().to_string();
        assert!(error.contains(problem) && error.contains(&relative[0]), "{error}");
    }
}

fn rendered_short_workspace(root: &Path) -> (Connection, String, Vec<u8>) {
    fs::create_dir_all(root.join("assets/short-videos")).unwrap();
    let db = Connection::open(root.join("notebook.sqlite3")).unwrap();
    store::initialize(&db).unwrap();
    let notebook = store::create_notebook(&db, "短片工作区", "").unwrap();
    let notebook_id = notebook["id"].as_str().unwrap();
    let item = uuid::Uuid::new_v4().to_string();
    let media = uuid::Uuid::new_v4().to_string();
    // The backup checks the bytes committed by the renderer without decoding them.
    let bytes = b"opaque short video bytes".to_vec();
    let render = serde_json::json!({
        "duration_ms": 60_000,
        "width": 720,
        "height": 1280,
        "sha256": format!("{:x}", Sha256::digest(&bytes)),
        "revision": 1,
        "bytes": bytes.len(),
    });
    let scenes: Vec<_> = ["样本在照明下保持稳定。", "重复观察记录一致。"]
        .into_iter()
        .map(|quote| serde_json::json!({
            "id": uuid::Uuid::new_v4().to_string(),
            "title": "观察记录",
            "fact": quote,
            "narration": quote,
            "subtitle": quote,
            "citations": [{
                "kind": "source", "label": 1, "source_title": "保存的观测记录",
                "source_id": null, "chunk_id": null, "page": null,
                "content": quote, "content_hash": format!("{:x}", Sha256::digest(quote.as_bytes())),
            }],
        }))
        .collect();
    // An edit may keep the last successful render playable while the plan advances.
    db.execute(
        "INSERT INTO short_videos(id,notebook_id,title,revision,orientation,scenes_json,created_at,updated_at,render_media_id,render_json)
         VALUES(?1,?2,'短片',2,'portrait',?3,'now','now',?4,?5)",
        (&item, notebook_id, serde_json::to_string(&scenes).unwrap(), &media, render.to_string()),
    )
    .unwrap();
    let relative = format!("assets/short-videos/{media}.mp4");
    fs::write(root.join(&relative), &bytes).unwrap();
    (db, relative, bytes)
}

#[test]
fn workspace_backup_carries_only_the_claimed_short_video_and_keeps_last_good_backup() {
    let area = tempfile::tempdir().unwrap();
    let root = area.path().join("workspace");
    let (_db, media, rendered) = rendered_short_workspace(&root);
    let stale = format!("assets/short-videos/{}.mp4", uuid::Uuid::new_v4());
    fs::write(root.join(&stale), &rendered).unwrap();
    let bundle = area.path().join("short.onworkspace");
    workspace_backup::export(&root, &bundle).unwrap();
    let saved = fs::read(&bundle).unwrap();

    let stage = area.path().join("restored");
    fs::create_dir(&stage).unwrap();
    workspace_backup::unpack(&bundle, &stage).unwrap();
    assert_eq!(fs::read(stage.join(&media)).unwrap(), rendered);
    assert!(!stage.join(stale).exists());
    let staged_db = Connection::open(stage.join("notebook.sqlite3")).unwrap();
    let (revision, render): (i64, String) = staged_db
        .query_row("SELECT revision,render_json FROM short_videos", [], |row| {
            Ok((row.get(0)?, row.get(1)?))
        })
        .unwrap();
    assert_eq!(revision, 2);
    assert_eq!(
        serde_json::from_str::<serde_json::Value>(&render).unwrap()["revision"],
        1
    );

    let mut changed = rendered.clone();
    changed[0] ^= 1;
    fs::write(root.join(&media), changed).unwrap();
    let error = workspace_backup::export(&root, &bundle)
        .unwrap_err()
        .to_string();
    assert!(error.contains("SHA-256") && error.contains(&media), "{error}");
    assert_eq!(fs::read(&bundle).unwrap(), saved);

    fs::remove_file(root.join(&media)).unwrap();
    let error = workspace_backup::export(&root, &bundle)
        .unwrap_err()
        .to_string();
    assert!(error.contains("缺少") && error.contains(&media), "{error}");
    assert_eq!(fs::read(&bundle).unwrap(), saved);
}

#[test]
fn workspace_restore_rejects_missing_changed_or_unowned_short_video_media() {
    let area = tempfile::tempdir().unwrap();
    let root = area.path().join("workspace");
    let (db, media, rendered) = rendered_short_workspace(&root);
    drop(db);
    let database = fs::read(root.join("notebook.sqlite3")).unwrap();
    let mut changed = rendered.clone();
    changed[0] ^= 1;
    let unowned = format!("assets/short-videos/{}.mp4", uuid::Uuid::new_v4());
    let cases = [
        ("missing", vec![], "缺少已渲染的短片"),
        ("changed", vec![(media.as_str(), changed.as_slice())], "SHA-256"),
        (
            "unowned",
            vec![
                (media.as_str(), rendered.as_slice()),
                (unowned.as_str(), rendered.as_slice()),
            ],
            "未关联渲染记录",
        ),
    ];
    for (label, video, reason) in cases {
        let mut contents = vec![("notebook.sqlite3", database.as_slice())];
        contents.extend(video);
        let bundle = area.path().join(format!("{label}.onworkspace"));
        write_v1_bundle(&bundle, &contents);
        let stage = area.path().join(label);
        fs::create_dir(&stage).unwrap();
        let error = workspace_backup::unpack(&bundle, &stage)
            .unwrap_err()
            .to_string();
        assert!(error.contains(reason), "{error}");
    }
}

fn podcast_wave(frames: u32) -> Vec<u8> {
    let length = frames * 2;
    let mut bytes = Vec::with_capacity(44 + length as usize);
    bytes.extend(b"RIFF");
    bytes.extend((36 + length).to_le_bytes());
    bytes.extend(b"WAVEfmt ");
    bytes.extend(16u32.to_le_bytes());
    bytes.extend(1u16.to_le_bytes());
    bytes.extend(1u16.to_le_bytes());
    bytes.extend(24_000u32.to_le_bytes());
    bytes.extend(48_000u32.to_le_bytes());
    bytes.extend(2u16.to_le_bytes());
    bytes.extend(16u16.to_le_bytes());
    bytes.extend(b"data");
    bytes.extend(length.to_le_bytes());
    bytes.resize(44 + length as usize, 0);
    bytes
}

fn podcast_workspace(root: &Path) -> (Connection, String, Vec<u8>) {
    fs::create_dir_all(root.join("assets/podcasts")).unwrap();
    let db = Connection::open(root.join("notebook.sqlite3")).unwrap();
    store::initialize(&db).unwrap();
    let notebook = store::create_notebook(&db, "播客工作区", "").unwrap();
    let notebook_id = notebook["id"].as_str().unwrap();
    let episode = uuid::Uuid::new_v4().to_string();
    let timeline = uuid::Uuid::new_v4().to_string();
    let name = format!("{timeline}.wav");
    // A revised script can still have a previous, successfully recorded WAV.
    db.execute(
        "INSERT INTO podcast_episodes(id,notebook_id,title,briefing,speaker_ids,outline,status,audio_name,created_at,updated_at)
         VALUES(?1,?2,'试验播客','','[]','提纲','needs_review',?3,'now','now')",
        (&episode, notebook_id, &name),
    )
    .unwrap();
    let audio = podcast_wave(7_200);
    let digest = format!("{:x}", Sha256::digest(&audio));
    db.execute(
        "INSERT INTO podcast_audio_timeline(episode_id,timeline_id,audio_hash,duration_ms,segments,script_hash)
         VALUES(?1,?2,?3,300,?4,?5)",
        (
            &episode,
            &timeline,
            &digest,
            r#"[{"position":0,"start_ms":0,"end_ms":300,"start_frame":0,"end_frame":7200}]"#,
            "e".repeat(64),
        ),
    )
    .unwrap();
    let relative = format!("assets/podcasts/{name}");
    fs::write(root.join(&relative), &audio).unwrap();
    (db, relative, audio)
}

#[test]
fn workspace_backup_round_trips_verified_podcast_wave_and_keeps_last_good_copy() {
    let area = tempfile::tempdir().unwrap();
    let root = area.path().join("workspace");
    let (db, wave, audio) = podcast_workspace(&root);
    let orphan = format!("assets/podcasts/{}.wav", uuid::Uuid::new_v4());
    fs::write(root.join(&orphan), &audio).unwrap();
    let bundle = area.path().join("播客.onworkspace");
    workspace_backup::export(&root, &bundle).unwrap();
    let last_good = fs::read(&bundle).unwrap();

    let stage = area.path().join("restored");
    fs::create_dir(&stage).unwrap();
    workspace_backup::unpack(&bundle, &stage).unwrap();
    assert_eq!(fs::read(stage.join(&wave)).unwrap(), audio);
    assert!(!stage.join(orphan).exists());
    let staged_db = Connection::open(stage.join("notebook.sqlite3")).unwrap();
    let duration: i64 = staged_db
        .query_row("SELECT duration_ms FROM podcast_audio_timeline", [], |row| {
            row.get(0)
        })
        .unwrap();
    assert_eq!(duration, 300);

    let mut replaced = audio.clone();
    replaced[44] ^= 1;
    fs::write(root.join(&wave), replaced).unwrap();
    let mismatch = workspace_backup::export(&root, &bundle)
        .unwrap_err()
        .to_string();
    assert!(
        mismatch.contains("摘要") && mismatch.contains(&wave),
        "{mismatch}"
    );
    assert_eq!(fs::read(&bundle).unwrap(), last_good);

    // Even a matching digest does not make a shorter WAV fit the saved frame boundaries.
    let shorter = podcast_wave(7_176);
    let digest = format!("{:x}", Sha256::digest(&shorter));
    db.execute("UPDATE podcast_audio_timeline SET audio_hash=?1", [&digest])
        .unwrap();
    fs::write(root.join(&wave), shorter).unwrap();
    let wrong_duration = workspace_backup::export(&root, &bundle)
        .unwrap_err()
        .to_string();
    assert!(
        wrong_duration.contains("时长") && wrong_duration.contains(&wave),
        "{wrong_duration}"
    );
    assert_eq!(fs::read(&bundle).unwrap(), last_good);
}

#[test]
fn workspace_restore_rejects_invalid_podcast_wave_and_unowned_wav_entries() {
    let area = tempfile::tempdir().unwrap();
    let root = area.path().join("workspace");
    let (db, wave, audio) = podcast_workspace(&root);
    drop(db);
    let database = fs::read(root.join("notebook.sqlite3")).unwrap();
    let mut replaced = audio.clone();
    replaced[44] ^= 1;
    let unexpected = format!("assets/podcasts/{}.wav", uuid::Uuid::new_v4());
    let cases = [
        ("missing", vec![], "缺少已保存的播客音频"),
        ("damaged", vec![(wave.as_str(), replaced.as_slice())], "摘要"),
        (
            "unowned",
            vec![
                (wave.as_str(), audio.as_slice()),
                (unexpected.as_str(), audio.as_slice()),
            ],
            "未关联时间线",
        ),
    ];
    for (name, audio, problem) in cases {
        let mut contents = vec![("notebook.sqlite3", database.as_slice())];
        contents.extend(audio);
        let bundle = area.path().join(format!("{name}.onworkspace"));
        write_v1_bundle(&bundle, &contents);
        let stage = area.path().join(name);
        fs::create_dir(&stage).unwrap();
        let error = workspace_backup::unpack(&bundle, &stage)
            .unwrap_err()
            .to_string();
        assert!(error.contains(problem), "{error}");
    }
}

#[test]
fn workspace_backup_preserves_verified_pdf_bytes_and_allows_snapshot_only_pdfs() {
    let area = tempfile::tempdir().unwrap();
    let root = area.path().join("workspace");
    let (db, pdf) = pdf_workspace(&root);
    let snapshot = pdf_source(&db, "仅摘录 PDF", store::SourceIdentity::portable_pdf());
    let legacy = pdf_source(&db, "缺原件的旧 PDF", store::SourceIdentity::LegacyContent);
    db.execute(
        "INSERT INTO source_identity_backfill(source_id,state) VALUES(?1,'missing')",
        [&legacy],
    )
    .unwrap();
    let bundle = area.path().join("workspace.onworkspace");
    workspace_backup::export(&root, &bundle).unwrap();
    let stage = area.path().join("restored");
    fs::create_dir(&stage).unwrap();
    workspace_backup::unpack(&bundle, &stage).unwrap();

    assert_eq!(fs::read(stage.join(pdf)).unwrap(), PDF_BYTES);
    let restored = Connection::open(stage.join("notebook.sqlite3")).unwrap();
    for id in [snapshot, legacy] {
        assert_eq!(store::source(&restored, &id).unwrap()["kind"], "pdf");
        assert!(!stage.join(format!("assets/{id}.pdf")).exists());
    }
}

#[test]
fn export_rejects_a_missing_or_replaced_verified_pdf_and_keeps_the_last_backup() {
    let area = tempfile::tempdir().unwrap();
    let root = area.path().join("workspace");
    let (_db, pdf) = pdf_workspace(&root);
    let bundle = area.path().join("workspace.onworkspace");
    workspace_backup::export(&root, &bundle).unwrap();
    let good_backup = fs::read(&bundle).unwrap();

    fs::remove_file(root.join(&pdf)).unwrap();
    let missing = workspace_backup::export(&root, &bundle)
        .unwrap_err()
        .to_string();
    assert!(
        missing.contains(&pdf) && missing.contains("缺少"),
        "{missing}"
    );
    assert_eq!(fs::read(&bundle).unwrap(), good_backup);

    fs::write(root.join(&pdf), changed_pdf()).unwrap();
    let changed = workspace_backup::export(&root, &bundle)
        .unwrap_err()
        .to_string();
    assert!(
        changed.contains(&pdf) && changed.contains("SHA-256"),
        "{changed}"
    );
    assert_eq!(fs::read(&bundle).unwrap(), good_backup);
}

#[test]
fn restore_rejects_old_backups_that_omitted_or_carried_changed_pdf_bytes() {
    let area = tempfile::tempdir().unwrap();
    let root = area.path().join("workspace");
    let (db, pdf) = pdf_workspace(&root);
    drop(db);

    let database = fs::read(root.join("notebook.sqlite3")).unwrap();
    let changed = changed_pdf();
    for (name, bytes, message) in [
        ("missing", None, "缺少"),
        ("changed", Some(changed.as_slice()), "SHA-256"),
    ] {
        // Older exporters accepted these ordinary workspace files as-is.
        let mut entries = vec![("notebook.sqlite3", database.as_slice())];
        if let Some(bytes) = bytes {
            entries.push((&pdf, bytes));
        }
        let bundle = area.path().join(format!("{name}.onworkspace"));
        write_v1_bundle(&bundle, &entries);

        let stage = area.path().join(name);
        fs::create_dir(&stage).unwrap();
        let error = workspace_backup::unpack(&bundle, &stage)
            .unwrap_err()
            .to_string();
        assert!(error.contains(&pdf) && error.contains(message), "{error}");
    }
}

#[test]
fn restore_accepts_a_pdf_snapshot_with_pre_byte_identity_source_schema() {
    let area = tempfile::tempdir().unwrap();
    let path = area.path().join("notebook.sqlite3");
    let db = Connection::open(&path).unwrap();
    store::initialize(&db).unwrap();
    let pdf = pdf_source(&db, "旧版 PDF 摘录", store::SourceIdentity::LegacyContent);
    // Reproduce the v10 source columns used by the identity migration.
    db.execute_batch(
        "DROP INDEX idx_sources_content_hash_v11;
         DROP TABLE source_identity_backfill;
         DROP TABLE note_origins;
         ALTER TABLE sources DROP COLUMN final_url;
         ALTER TABLE sources DROP COLUMN version_id;
         ALTER TABLE sources DROP COLUMN media_kind;
         ALTER TABLE sources DROP COLUMN media_cues;
         ALTER TABLE sources DROP COLUMN content_hash;
         ALTER TABLE sources RENAME COLUMN identity_key TO content_hash;
         UPDATE schema_meta SET version=10;",
    )
    .unwrap();
    drop(db);
    let bundle = area.path().join("old.onworkspace");
    write_v1_bundle(&bundle, &[("notebook.sqlite3", &fs::read(path).unwrap())]);
    let stage = area.path().join("restored");
    fs::create_dir(&stage).unwrap();
    workspace_backup::unpack(&bundle, &stage).unwrap();
    let restored = Connection::open(stage.join("notebook.sqlite3")).unwrap();
    assert_eq!(store::source(&restored, &pdf).unwrap()["title"], "旧版 PDF 摘录");
    assert!(!stage.join(format!("assets/{pdf}.pdf")).exists());
}

#[test]
fn workspace_backup_checks_legacy_aliases_using_their_existing_canonical_identity() {
    let area = tempfile::tempdir().unwrap();
    let root = area.path().join("workspace");
    let (db, canonical_pdf) = pdf_workspace(&root);
    let alias = pdf_source(&db, "旧资料", store::SourceIdentity::LegacyContent);
    db.execute(
        "INSERT INTO source_identity_backfill(source_id,state) VALUES(?1,'pending')",
        [&alias],
    )
    .unwrap();
    let alias_pdf = format!("assets/{alias}.pdf");
    fs::write(root.join(&alias_pdf), PDF_BYTES).unwrap();
    assert_eq!(
        verify_legacy_pdf_identities(&db, &root.join("assets")).unwrap(),
        1
    );
    let (state, canonical_id): (String, String) = db
        .query_row(
            "SELECT state,canonical_id FROM source_identity_backfill WHERE source_id=?1",
            [&alias],
            |row| Ok((row.get(0)?, row.get(1)?)),
        )
        .unwrap();
    assert_eq!(state, "alias");
    assert_eq!(canonical_pdf, format!("assets/{canonical_id}.pdf"));

    let bundle = area.path().join("workspace.onworkspace");
    workspace_backup::export(&root, &bundle).unwrap();
    fs::write(root.join(&alias_pdf), changed_pdf()).unwrap();
    let error = workspace_backup::export(&root, &bundle)
        .unwrap_err()
        .to_string();
    assert!(
        error.contains(&alias_pdf) && error.contains("SHA-256"),
        "{error}"
    );

    // An old alias still owns its file when the canonical source is deleted.
    // This older metadata does not keep the canonical SHA-256 independently.
    fs::write(root.join(&alias_pdf), PDF_BYTES).unwrap();
    db.execute("DELETE FROM sources WHERE id=?1", [&canonical_id])
        .unwrap();
    workspace_backup::export(&root, &bundle).unwrap();
    let stage = area.path().join("restored");
    fs::create_dir(&stage).unwrap();
    workspace_backup::unpack(&bundle, &stage).unwrap();
    assert_eq!(fs::read(stage.join(alias_pdf)).unwrap(), PDF_BYTES);
    assert!(!stage.join(canonical_pdf).exists());
}

#[test]
fn workspace_backup_retains_database_originals_and_podcast_audio() {
    let area = tempfile::tempdir().unwrap();
    let data = area.path().join("workspace");
    fs::create_dir(&data).unwrap();
    let mut db = Connection::open(data.join("notebook.sqlite3")).unwrap();
    store::initialize(&db).unwrap();
    let notebook = store::create_notebook(&db, "整库备份", "资料与播客").unwrap();
    let notebook_id = notebook["id"].as_str().unwrap();
    store::create_note(&db, notebook_id, "备份中的笔记", "已提交至 WAL", "manual").unwrap();
    let podcast_id = uuid::Uuid::new_v4().to_string();
    let audio_name = format!("{podcast_id}.mp3");
    db.execute("INSERT INTO podcast_episodes(id,notebook_id,title,briefing,speaker_ids,outline,status,audio_name,created_at,updated_at) VALUES(?1,?2,'播客','简报','[]','提纲','voiced',?3,'now','now')", (&podcast_id, notebook_id, &audio_name)).unwrap();
    let pdf_id = store::insert_source(
        &mut db, notebook_id, "PDF", "pdf",
        vec![store::Page { page: Some(1), text: "PDF 内容".into() }], None,
    ).unwrap();
    let office_id = store::insert_source(
        &mut db, notebook_id, "Office", "document",
        vec![store::Page { page: None, text: "Office 内容".into() }], None,
    ).unwrap();
    let pdf = format!("assets/{}.pdf", pdf_id["id"].as_str().unwrap());
    let office = format!("assets/{}.docx", office_id["id"].as_str().unwrap());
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
    let orphan = format!("assets/podcasts/{}.mp3", uuid::Uuid::new_v4());
    fs::write(data.join(&orphan), b"deleted episode").unwrap();
    let deleted_id = uuid::Uuid::new_v4().to_string();
    let deleted_original = format!("assets/{deleted_id}.pdf");
    db.execute("INSERT INTO pending_source_file_cleanup(source_id) VALUES (?1)", [&deleted_id]).unwrap();
    fs::write(data.join(&deleted_original), b"deleted source still awaiting disk cleanup").unwrap();
    // The old audio path predates measured WAVs and has no timeline table.
    db.execute_batch(
        "DROP TABLE podcast_audio_timeline;
         UPDATE schema_meta SET version=31;",
    )
    .unwrap();
    let bundle = area.path().join("backup.onworkspace");
    workspace_backup::export(&data, &bundle).unwrap();
    let staging = area.path().join("restore");
    fs::create_dir(&staging).unwrap();
    workspace_backup::unpack(&bundle, &staging).unwrap();
    for (relative, bytes) in originals {
        assert_eq!(fs::read(staging.join(relative)).unwrap(), bytes);
    }
    assert!(!staging.join(&orphan).exists());
    assert!(!staging.join(&deleted_original).exists());
    assert!(data.join(&deleted_original).is_file());
    let restored = Connection::open(staging.join("notebook.sqlite3")).unwrap();
    assert_eq!(
        store::list_notes(&restored, notebook_id).unwrap()[0]["content"],
        "已提交至 WAL"
    );
    drop(db);
    let _state = AppState::open(&data.join("notebook.sqlite3"), "t".repeat(40)).unwrap();
    assert!(!data.join(&orphan).exists());
    assert!(data.join(&audio).is_file());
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

// R2-T04. A verified EPUB is a managed original like a PDF or an image: its
// bytes on disk are the identity the source record claims, so the whole
// workspace backup must carry exactly those bytes and must refuse to ship a
// missing or replaced file. A portable EPUB snapshot (restored from a bundle,
// no bytes) stays restorable without one.
const EPUB_BYTES: &[u8] =
    include_bytes!("../../../tests/fixtures/document-import/open/chapters.epub");

fn epub_source(db: &Connection, title: &str, identity: store::SourceIdentity) -> String {
    let (source, created) = store::insert_library_source_with_identity(
        db,
        None,
        title,
        "document",
        vec![store::Page {
            page: None,
            text: "电子书正文快照".into(),
        }],
        None,
        identity,
    )
    .unwrap();
    assert!(created);
    source["id"].as_str().unwrap().to_owned()
}

fn epub_workspace(root: &Path) -> (Connection, String) {
    fs::create_dir_all(root.join("assets")).unwrap();
    let db = Connection::open(root.join("notebook.sqlite3")).unwrap();
    store::initialize(&db).unwrap();
    let identity = store::SourceIdentity::VerifiedEpub {
        digest: format!("{:x}", Sha256::digest(EPUB_BYTES)),
    };
    let id = epub_source(&db, "电子书原件", identity);
    let relative = format!("assets/{id}.epub");
    fs::write(root.join(&relative), EPUB_BYTES).unwrap();
    (db, relative)
}

fn changed_epub() -> Vec<u8> {
    let mut bytes = EPUB_BYTES.to_vec();
    let last = bytes.len() - 1;
    bytes[last] ^= 1;
    bytes
}

#[test]
fn workspace_backup_preserves_verified_epub_bytes_and_allows_portable_snapshots() {
    let area = tempfile::tempdir().unwrap();
    let root = area.path().join("workspace");
    let (db, epub) = epub_workspace(&root);
    let snapshot = epub_source(
        &db,
        "仅摘录 EPUB",
        store::SourceIdentity::PortableEpub {
            snapshot_key: "portable-epub-fixture".into(),
        },
    );
    let legacy = epub_source(&db, "缺原件的旧 EPUB", store::SourceIdentity::LegacyContent);
    let bundle = area.path().join("workspace.onworkspace");
    workspace_backup::export(&root, &bundle).unwrap();
    let stage = area.path().join("restored");
    fs::create_dir(&stage).unwrap();
    workspace_backup::unpack(&bundle, &stage).unwrap();

    assert_eq!(fs::read(stage.join(&epub)).unwrap(), EPUB_BYTES);
    for id in [snapshot, legacy] {
        assert_eq!(store::source(&db, &id).unwrap()["kind"], "document");
        assert!(!stage.join(format!("assets/{id}.epub")).exists());
    }
}

#[test]
fn export_rejects_a_missing_or_replaced_verified_epub_and_keeps_the_last_backup() {
    let area = tempfile::tempdir().unwrap();
    let root = area.path().join("workspace");
    let (_db, epub) = epub_workspace(&root);
    let bundle = area.path().join("workspace.onworkspace");
    workspace_backup::export(&root, &bundle).unwrap();
    let good_backup = fs::read(&bundle).unwrap();

    fs::remove_file(root.join(&epub)).unwrap();
    let missing = workspace_backup::export(&root, &bundle)
        .unwrap_err()
        .to_string();
    assert!(missing.contains(&epub) && missing.contains("缺少"), "{missing}");
    assert_eq!(fs::read(&bundle).unwrap(), good_backup);

    // The same length, one flipped byte: only the digest can tell.
    fs::write(root.join(&epub), changed_epub()).unwrap();
    let changed = workspace_backup::export(&root, &bundle)
        .unwrap_err()
        .to_string();
    assert!(changed.contains(&epub) && changed.contains("SHA-256"), "{changed}");
    assert_eq!(fs::read(&bundle).unwrap(), good_backup);
}

#[test]
fn restore_rejects_old_backups_that_omitted_or_carried_changed_epub_bytes() {
    let area = tempfile::tempdir().unwrap();
    let root = area.path().join("workspace");
    let (db, epub) = epub_workspace(&root);
    drop(db);

    let database = fs::read(root.join("notebook.sqlite3")).unwrap();
    let changed = changed_epub();
    for (name, bytes, message) in [
        ("missing", None, "缺少"),
        ("changed", Some(changed.as_slice()), "SHA-256"),
    ] {
        // Older exporters accepted these ordinary workspace files as-is.
        let mut entries = vec![("notebook.sqlite3", database.as_slice())];
        if let Some(bytes) = bytes {
            entries.push((&epub, bytes));
        }
        let bundle = area.path().join(format!("epub-{name}.onworkspace"));
        write_v1_bundle(&bundle, &entries);

        let stage = area.path().join(format!("epub-{name}"));
        fs::create_dir(&stage).unwrap();
        let error = workspace_backup::unpack(&bundle, &stage)
            .unwrap_err()
            .to_string();
        assert!(error.contains(&epub) && error.contains(message), "{error}");
    }
}
