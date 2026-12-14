use super::*;

/// Mono PCM16 RIFF/WAVE with exactly `frames` playable frames.
fn wav(frames: u32, rate: u32) -> Vec<u8> {
    let data = vec![0u8; frames as usize * 2];
    let mut out = Vec::with_capacity(44 + data.len());
    out.extend(b"RIFF");
    out.extend((36 + data.len() as u32).to_le_bytes());
    out.extend(b"WAVEfmt ");
    out.extend(16u32.to_le_bytes());
    out.extend(1u16.to_le_bytes());
    out.extend(1u16.to_le_bytes());
    out.extend(rate.to_le_bytes());
    out.extend((rate * 2).to_le_bytes());
    out.extend(2u16.to_le_bytes());
    out.extend(16u16.to_le_bytes());
    out.extend(b"data");
    out.extend((data.len() as u32).to_le_bytes());
    out.extend(data);
    out
}

fn planned(position: i64, narration: &str, subtitle: &str, duration_ms: Option<u32>) -> Planned {
    let narration_state = match duration_ms {
        Some(_) => Narration { ext: Some("wav"), bytes: None, duration_ms, note: DurationNote::NarrationAudio },
        None => Narration::absent(DurationNote::NoNarrationAudio),
    };
    let end_ms = narration_state.duration_ms();
    Planned {
        draft: SceneDraft {
            position,
            narration: narration.to_owned(),
            subtitle: subtitle.to_owned(),
            slide_text: "chart=42".to_owned(),
            narration_input: NarrationInput::Keep,
            audit: SceneAudit::from_page(None),
        },
        start_ms: 0,
        end_ms,
        narration: narration_state,
    }
}

/// Lays measured scenes out on a cumulative timeline, as `plan_scenes` does.
fn placed(scenes: Vec<Planned>) -> Vec<Planned> {
    let mut cursor = 0u32;
    scenes.into_iter().map(|scene| {
        let start_ms = cursor;
        cursor += scene.narration.duration_ms();
        Planned { start_ms, end_ms: cursor, ..scene }
    }).collect()
}

#[test]
fn a_narration_duration_is_measured_from_playable_frames() {
    // 27,200 frames at 16 kHz is exactly 1.700 s, not the 2 s the module
    // used to write for every scene.
    assert_eq!(measure_narration(&wav(27_200, 16_000)).unwrap(), 1700);
    assert_eq!(measure_narration(&wav(38_400, 16_000)).unwrap(), 2400);
    assert_eq!(measure_narration(&wav(8_820, 44_100)).unwrap(), 200);
}

#[test]
fn a_sub_millisecond_narration_still_gets_a_non_zero_cue() {
    let duration_ms = measure_narration(&wav(1, 16_000)).unwrap();
    assert_eq!(duration_ms, 1);
    let decoded = decode_package(&segment_bytes(&planned(1, "旁白", "字幕", Some(duration_ms)))).unwrap();
    assert_eq!(decoded.duration_ms, 1);
    assert_eq!(decoded.cues[0].start_ms, 0);
    assert_eq!(decoded.cues[0].end_ms, 1);
}

#[test]
fn the_container_timeline_is_the_sum_of_the_measured_durations() {
    let scenes = placed(vec![
        planned(1, "第一场", "浓度 42 mM", Some(1700)),
        planned(2, "第二场", "备注页", Some(2400)),
    ]);
    let decoded = decode_package(&final_bytes(&scenes)).unwrap();
    assert_eq!(decoded.duration_ms, 4100);
    assert_eq!(decoded.cues.iter().map(|cue| (cue.start_ms, cue.end_ms)).collect::<Vec<_>>(), vec![(0, 1700), (1700, 4100)]);
    assert_eq!(decoded.cues.iter().map(|cue| cue.text.clone()).collect::<Vec<_>>(), vec!["浓度 42 mM".to_owned(), "备注页".to_owned()]);
}

#[test]
fn a_package_whose_timeline_or_captions_disagree_with_its_samples_is_rejected() {
    let scenes = placed(vec![
        planned(1, "第一场", "浓度 42 mM", Some(1700)),
        planned(2, "第二场", "备注页", Some(2400)),
    ]);
    let mut bytes = final_bytes(&scenes);
    assert_eq!(decode_package(&bytes).unwrap().duration_ms, 4100);
    // Rewrite the mvhd duration so the header no longer matches the
    // caption timeline; the self-check must refuse it.
    let tag = bytes.windows(4).position(|window| window == b"mvhd").unwrap();
    bytes[tag + 20..tag + 24].copy_from_slice(&9_999u32.to_be_bytes());
    assert!(decode_package(&bytes).is_err());

    // A caption that does not carry the sample's own line is refused.
    let samples = vec![b"chart=42\nfirst line\nsecond line".to_vec()];
    let mismatched = package_mp4(&samples, &[Cue { start_ms: 0, end_ms: 1_000, text: "some other caption".to_owned() }]);
    assert!(decode_package(&mismatched).is_err());
}

#[test]
fn a_scene_without_narration_audio_is_labelled_estimated() {
    let scene = planned(1, "旁白", "字幕", None);
    assert_eq!(scene.narration.duration_ms(), ESTIMATED_SCENE_MS);
    assert_eq!(scene.narration.source().as_str(), "estimated");
    assert_eq!(scene.narration.note.as_str(), "no_narration_audio");
    assert_eq!(timeline_source(0, 1), "estimated");
    assert_eq!(timeline_source(1, 1), "mixed");
    assert_eq!(timeline_source(2, 0), "narration_audio");
}

#[test]
fn a_filter_option_value_quotes_its_path_and_escapes_the_separator() {
    assert_eq!(filter_value(FsPath::new("/tmp/plain.wav")).unwrap(), "'/tmp/plain.wav'");
    assert_eq!(filter_value(FsPath::new("/tmp/a b.wav")).unwrap(), "'/tmp/a b.wav'");
    assert_eq!(filter_value(FsPath::new(r"C:\fonts\msyh.ttc")).unwrap(), r"'C\:/fonts/msyh.ttc'");
    // A quote cannot be represented in a filter option, so the caller
    // falls back to a textless picture instead of guessing.
    assert!(filter_value(FsPath::new("/tmp/it's.wav")).is_none());
}

#[test]
fn a_missing_or_unsupported_video_is_never_reported_as_playable() {
    let directory = tempfile::tempdir().unwrap();
    std::fs::write(directory.path().join("encode.json"),
        br#"{"produced":false,"reason":"encoder_missing","detail":"x","tool":"ffmpeg","probe":null}"#).unwrap();
    let missing = encoder_view(directory.path());
    assert_eq!(missing["state"], "degraded");
    assert_eq!(missing["reason"], "encoder_missing");
    assert_eq!(missing["playable"], false);

    // A record that claims production without the file must not be believed.
    std::fs::write(directory.path().join("encode.json"),
        br#"{"produced":true,"reason":null,"tool":"ffmpeg","probe":{"video_streams":1,"audio_streams":1}}"#).unwrap();
    let vanished = encoder_view(directory.path());
    assert_eq!(vanished["state"], "degraded");
    assert_eq!(vanished["reason"], "artifact_missing");
    assert_eq!(vanished["playable"], false);

    // A file with no decoder verdict is unverified, not playable.
    std::fs::write(directory.path().join("final.mp4"), b"not really a video").unwrap();
    std::fs::write(directory.path().join("encode.json"),
        br#"{"produced":true,"reason":null,"tool":"ffmpeg","picture":"solid_color","probe":null}"#).unwrap();
    let unverified = encoder_view(directory.path());
    assert_eq!(unverified["state"], "unverified");
    assert_eq!(unverified["playable"], false);
    assert_eq!(unverified["decoder_verified"], false);
    assert_eq!(unverified["video_bytes"], 18);
}

#[test]
fn a_verdict_is_only_believed_for_the_bytes_it_was_recorded_about() {
    let directory = tempfile::tempdir().unwrap();
    let film = directory.path().join("final.mp4");
    let verified_record = |digest_of: Option<&[u8]>| {
        let digest_field = match digest_of {
            Some(bytes) => format!("\"video_sha256\":{},", serde_json::json!(digest(bytes))),
            None => String::new(),
        };
        format!(
            r#"{{"produced":true,"reason":null,"tool":"ffmpeg","picture":"solid_color",{digest_field}
               "probe":{{"video_streams":1,"audio_streams":1}},"verification":{{"decoded_frames":3}}}}"#,
        )
    };

    // The honest case still reads as playable: the record names these bytes
    // and an independent decoder saw both tracks in them.
    std::fs::write(&film, b"whole film").unwrap();
    std::fs::write(directory.path().join("encode.json"), verified_record(Some(b"whole film"))).unwrap();
    let ready = encoder_view(directory.path());
    assert_eq!(ready["state"], "ready");
    assert_eq!(ready["playable"], true);

    // A half-written film inherits nothing: the record describes other bytes,
    // so "ready" here would be a claim about a file nobody verified.
    std::fs::write(&film, b"half").unwrap();
    let truncated = encoder_view(directory.path());
    assert_eq!(truncated["state"], "degraded");
    assert_eq!(truncated["reason"], "artifact_mismatch");
    assert_eq!(truncated["playable"], false);
    assert_eq!(truncated["decoder_verified"], false);

    // A record written before digests were recorded cannot tie its verdict to
    // any file, and is reported as unverified rather than upgraded.
    std::fs::write(&film, b"whole film").unwrap();
    std::fs::write(directory.path().join("encode.json"), verified_record(None)).unwrap();
    let untied = encoder_view(directory.path());
    assert_eq!(untied["state"], "unverified");
    assert_eq!(untied["reason"], "artifact_unrecorded");
    assert_eq!(untied["playable"], false);
}

#[test]
fn a_render_whose_record_claims_a_missing_film_is_repaired_once() {
    let assets = tempfile::tempdir().unwrap();
    let render = |name: &str| {
        let directory = assets.path().join(RENDER_DIR).join(name);
        std::fs::create_dir_all(&directory).unwrap();
        directory
    };
    let healthy = render("healthy");
    std::fs::write(healthy.join("final.mp4"), b"a film").unwrap();
    std::fs::write(healthy.join("encode.json"), r#"{"produced":true,"clips":[{"position":1}]}"#).unwrap();
    let degraded = render("degraded");
    std::fs::write(degraded.join("encode.json"), r#"{"produced":false,"reason":"encoder_missing"}"#).unwrap();
    let torn = render("torn");
    std::fs::write(torn.join("encode.json"),
        r#"{"produced":true,"tool":"ffmpeg","encoded_at":"2026-01-01T00:00:00Z","clips":[{"position":1}]}"#).unwrap();

    assert_eq!(reconcile_records(assets.path()), 1, "only the torn record is repaired");

    let repaired: Value = serde_json::from_str(&std::fs::read_to_string(torn.join("encode.json")).unwrap()).unwrap();
    assert_eq!(repaired["produced"], false);
    assert_eq!(repaired["reason"], "artifact_missing");
    assert_eq!(repaired["clips"][0]["position"], 1, "the clips are still on disk and are kept");
    assert_eq!(repaired["encoded_at"], "2026-01-01T00:00:00Z", "what the last encode did is preserved");

    // The healthy render keeps its claim, the degraded one is left alone, and
    // a second pass has nothing to do.
    let untouched: Value = serde_json::from_str(&std::fs::read_to_string(healthy.join("encode.json")).unwrap()).unwrap();
    assert_eq!(untouched["produced"], true);
    assert_eq!(reconcile_records(assets.path()), 0, "the repair is idempotent");

    // And the repaired render is now exportable: the backup asks for the film
    // only when the record claims one.
    let view = encoder_view(&torn);
    assert_eq!(view["state"], "degraded");
    assert_eq!(view["reason"], "artifact_missing");
    assert_eq!(view["playable"], false);
}

#[test]
fn a_caption_cannot_carry_a_timing_separator() {
    assert!(check_line("旁白", "字幕").is_ok());
    assert!(check_line("旁白", "00:00:00.000 --> 00:00:01.000").is_err());
    assert!(check_line("旁白", "第一行\n第二行").is_ok());
    assert!(check_line("旁白", "第一段\n\n第二段").is_err());
}

#[test]
fn a_staged_narration_key_must_be_a_bare_uuid_and_a_known_extension() {
    let id = uuid::Uuid::new_v4().to_string();
    assert_eq!(narration_key(&format!("{id}.wav")).unwrap(), "wav");
    assert_eq!(narration_key(&format!("{id}.mp3")).unwrap(), "mp3");
    assert!(narration_key(&format!("../{id}.wav")).is_err());
    assert!(narration_key(&format!("{id}.ogg")).is_err());
    assert!(narration_key("narration.wav").is_err());
    assert!(narration_key(&format!("{}.wav", id.to_uppercase())).is_err());
}

fn clip(position: i64, file: &str) -> Clip {
    Clip { position, file: file.to_owned(), sha256: String::new(), bytes: 0, reused: false }
}

#[test]
fn a_clip_name_follows_everything_that_decides_its_bytes() {
    let scene = planned(1, "旁白", "字幕", Some(1700));
    let named = |position: i64, subtitle: &str, duration_ms: u32| {
        clip_key(&planned(position, "旁白", subtitle, Some(duration_ms)), "aaaa", "C:/Windows/Fonts/msyh.ttc")
    };
    let key = clip_key(&scene, "aaaa", "C:/Windows/Fonts/msyh.ttc");
    assert_eq!(key.len(), 16);
    assert!(key.chars().all(|character| character.is_ascii_hexdigit()));
    // The same inputs name the same clip. This is the whole mechanism by
    // which a scene nobody touched is never encoded again.
    assert_eq!(key, clip_key(&scene, "aaaa", "C:/Windows/Fonts/msyh.ttc"));
    // Everything that changes the bytes has to change the name: other
    // narration bytes, an edited caption, a new measured length, a picture
    // drawn with a different font (or with none), and a different colour,
    // which is what the position decides.
    assert_ne!(key, clip_key(&scene, "bbbb", "C:/Windows/Fonts/msyh.ttc"));
    assert_ne!(key, named(1, "改过的字幕", 1700));
    assert_ne!(key, named(1, "字幕", 1701));
    assert_ne!(key, clip_key(&scene, "aaaa", "none"));
    assert_ne!(key, named(2, "字幕", 1700));
}

#[test]
fn a_clip_is_only_reused_when_it_is_still_the_file_it_was_recorded_as() {
    let directory = tempfile::tempdir().unwrap();
    let clips = directory.path().join(CLIP_DIR);
    std::fs::create_dir_all(&clips).unwrap();
    let scene = planned(1, "旁白", "字幕", Some(1700));
    let recorded = |sha: String| json!({ "clips": [{ "file": "scene-1-abc.mp4", "sha256": sha }] });

    std::fs::write(clips.join("scene-1-abc.mp4"), b"clip bytes").unwrap();
    let reused = existing_clip(directory.path(), &scene, "scene-1-abc.mp4", Some(&recorded(digest(b"clip bytes")))).unwrap();
    assert!(reused.reused);
    assert_eq!(reused.sha256, digest(b"clip bytes"));
    assert_eq!(reused.bytes, 10);

    // The name is a claim and the record is a claim. When the bytes agree
    // with neither, the clip is encoded again rather than joined in.
    assert!(existing_clip(directory.path(), &scene, "scene-1-abc.mp4", Some(&recorded(digest(b"other bytes")))).is_none());
    assert!(existing_clip(directory.path(), &scene, "scene-1-abc.mp4", Some(&json!({ "clips": [] }))).is_none());
    assert!(existing_clip(directory.path(), &scene, "scene-1-abc.mp4", None).is_none());

    // An empty file is not a clip, and neither is a name that points at a
    // directory or at nothing at all.
    std::fs::write(clips.join("scene-1-empty.mp4"), b"").unwrap();
    assert!(existing_clip(directory.path(), &scene, "scene-1-empty.mp4", Some(&recorded(digest(b"")))).is_none());
    std::fs::create_dir_all(clips.join("scene-1-dir.mp4")).unwrap();
    assert!(existing_clip(directory.path(), &scene, "scene-1-dir.mp4", Some(&recorded(String::new()))).is_none());
    assert!(existing_clip(directory.path(), &scene, "scene-1-gone.mp4", Some(&recorded(String::new()))).is_none());
}

#[test]
fn a_clip_for_a_scene_that_moved_on_is_pruned_and_nothing_else_is() {
    let directory = tempfile::tempdir().unwrap();
    let clips = directory.path().join(CLIP_DIR);
    std::fs::create_dir_all(&clips).unwrap();
    for name in ["scene-1-old.mp4", "scene-1-new.mp4", "scene-2-old.mp4", "scene-11-old.mp4", "notes.txt"] {
        std::fs::write(clips.join(name), name.as_bytes()).unwrap();
    }
    prune_position_clips(&clips, 1, "scene-1-new.mp4");
    let left = std::fs::read_dir(&clips).unwrap().map(|entry| entry.unwrap().file_name().to_string_lossy().into_owned()).collect::<Vec<_>>();
    let mut left = left;
    left.sort();
    // The clip scene 1 has now stays, scene 2's and scene 11's are not
    // scene 1's to touch, and the file that is not a clip in the first
    // place is not a clip either.
    assert_eq!(left, vec!["notes.txt", "scene-1-new.mp4", "scene-11-old.mp4", "scene-2-old.mp4"]);
}

#[test]
fn the_join_list_is_quoted_the_one_way_the_concat_demuxer_reads() {
    let rendered = vec![clip(1, "scene-1-abc.mp4"), clip(2, "scene-2-def.mp4")];
    assert_eq!(concat_list(FsPath::new("/assets/videos/r1"), &rendered),
        "file '/assets/videos/r1/clips/scene-1-abc.mp4'\nfile '/assets/videos/r1/clips/scene-2-def.mp4'\n");
    // A Windows separator becomes a forward slash, so the list never has
    // to escape a backslash; a quote is escaped the only way the format
    // has, because a render directory is allowed to be called anything.
    assert_eq!(concat_list(FsPath::new(r"C:\assets\it's here"), &rendered[..1]),
        "file 'C:/assets/it'\\''s here/clips/scene-1-abc.mp4'\n");
}

#[test]
fn the_length_tolerance_is_the_number_it_says_it_is() {
    assert_eq!(duration_tolerance_ms(2), 134);
    assert_eq!(duration_tolerance_ms(10), 270);
}

/// The view has to answer "is the clip this scene did not change still the
/// same file", so the numbers come from disk. A record cannot answer that.
#[test]
fn the_clip_view_counts_bytes_on_disk_and_not_bytes_it_remembers() {
    let directory = tempfile::tempdir().unwrap();
    let clips = directory.path().join(CLIP_DIR);
    std::fs::create_dir_all(&clips).unwrap();
    std::fs::write(clips.join("scene-1-abc.mp4"), b"clip bytes").unwrap();
    let record = json!({ "clips": [
        { "position": 1, "file": "scene-1-abc.mp4", "sha256": "aa", "bytes": 999, "reused": false },
        { "position": 2, "file": "scene-2-gone.mp4", "sha256": "bb", "bytes": 999, "reused": true },
    ]});
    let view = clips_view(directory.path(), Some(&record));
    assert_eq!(view[0]["present"], true);
    assert_eq!(view[0]["bytes"], 10);
    assert!(view[0]["mtime_ms"].as_u64().unwrap() > 0);
    assert_eq!(view[0]["reused"], false);
    assert_eq!(view[1]["present"], false);
    assert_eq!(view[1]["bytes"], 0);
    assert_eq!(view[1]["reused"], true, "the record still says what that render did");
    assert_eq!(view[1]["mtime_ms"], Value::Null);
}

/// The guard a writer owes the backup: every name this module declares is a
/// name `workspace_backup` answers for, and nothing wider than a declared
/// name is accepted there either. This is what fails when a render starts
/// writing a new kind of file and the allowlist has not learned about it.
#[test]
fn every_name_a_render_writes_is_one_the_backup_answers_for() {
    crate::workspace_backup::check_written(&workspace_names());
}

fn files_under(root: &FsPath, directory: &str) -> Vec<String> {
    let mut names = Vec::new();
    let mut pending = vec![directory.to_owned()];
    while let Some(directory) = pending.pop() {
        for entry in std::fs::read_dir(root.join(&directory)).unwrap() {
            let entry = entry.unwrap();
            let leaf = entry.file_name().to_string_lossy().into_owned();
            let name = format!("{directory}/{leaf}");
            if entry.file_type().unwrap().is_dir() {
                pending.push(name);
            } else {
                names.push(name);
            }
        }
    }
    names.sort();
    names
}

fn carried_files(bundle: &FsPath) -> Vec<String> {
    let mut archive = zip::ZipArchive::new(std::fs::File::open(bundle).unwrap()).unwrap();
    let manifest: Value =
        serde_json::from_reader(archive.by_name("manifest.json").unwrap()).unwrap();
    manifest["files"]
        .as_array()
        .unwrap()
        .iter()
        .map(|name| name.as_str().unwrap().to_owned())
        .collect()
}

/// The sweep: publish a render for real, then back the workspace up for real.
/// A file a render writes that the backup cannot name stops the person's only
/// external copy — that is the defect this started from (`assets/videos`
/// stopped every export) — and this test is where the next one fails, with a
/// new name the declaration above does not know either.
#[test]
fn a_workspace_that_just_published_a_render_can_be_backed_up() {
    let area = tempfile::tempdir().unwrap();
    let workspace = area.path().join("workspace");
    std::fs::create_dir(&workspace).unwrap();
    let database = workspace.join("notebook.sqlite3");
    let state = crate::AppState::open(&database, "v".repeat(40)).unwrap();
    let mut conn = rusqlite::Connection::open(&database).unwrap();
    crate::store::initialize(&conn).unwrap();
    let notebook =
        crate::store::create_notebook(&conn, "视频工作区", "渲染之后仍可备份").unwrap();
    let notebook_id = notebook["id"].as_str().unwrap().to_owned();
    let source = crate::store::insert_source(
        &mut conn,
        &notebook_id,
        "已审核幻灯片",
        "text",
        vec![crate::store::Page {
            page: None,
            text: "第一页".into(),
        }],
        None,
    )
    .unwrap();
    let deck = uuid::Uuid::new_v4().to_string();
    conn.execute(
        "INSERT INTO slide_decks(id,notebook_id,source_id,title,created_at,updated_at) VALUES(?1,?2,?3,'演示','now','now')",
        (&deck, &notebook_id, source["id"].as_str().unwrap()),
    )
    .unwrap();
    let render = uuid::Uuid::new_v4().to_string();
    // One scene the person narrated, one they left without audio: the two
    // paths write different files. The staged key is the desktop's own file
    // name, `uuid.wav`, not the bare id.
    let key = format!("{}.wav", uuid::Uuid::new_v4());
    let staged = workspace.join(format!("assets/videos/{NARRATION_STAGING}/{key}"));
    std::fs::create_dir_all(staged.parent().unwrap()).unwrap();
    std::fs::write(&staged, wav(27_200, 16_000)).unwrap();
    for pos in 1..=2 {
        conn.execute("INSERT INTO slide_pages(id,deck_id,position,content_hash) VALUES(?1,?2,?3,?4)",
            params![id(),deck,pos,format!("test-{pos}")]).unwrap();
    }
    let pages=checked_pages(&conn,&deck,2).unwrap();
    let drafts = vec![
        SceneDraft {
            position: 1,
            narration: "第一场旁白".to_owned(),
            subtitle: "第一场字幕".to_owned(),
            slide_text: "chart=42".to_owned(),
            narration_input: preflight::upload(&state, &key).unwrap(),
            audit: SceneAudit::from_page(Some(&pages[0])),
        },
        SceneDraft {
            position: 2,
            narration: "第二场旁白".to_owned(),
            subtitle: "第二场字幕".to_owned(),
            slide_text: "note".to_owned(),
            narration_input: NarrationInput::Keep,
            audit: SceneAudit::from_page(Some(&pages[1])),
        },
    ];
    let mut job = publication::Render { id: render.clone(), deck, drafts, target: None, previous: vec![] };
    let prepared = job.prepare(&state).unwrap();
    job.commit(&state, &mut conn, prepared, |_,_,_|Ok(())).unwrap();

    let written = files_under(&workspace, &format!("assets/videos/{render}"));
    assert!(
        written.len() >= 7,
        "the render has to have written its products before this proves anything: {written:?}"
    );
    let bundle = area.path().join("渲染之后.onworkspace");
    crate::workspace_backup::export(&workspace, &bundle)
        .expect("a workspace that has just published a render must be backable-up");
    let carried = carried_files(&bundle);
    for name in &written {
        assert!(
            carried.contains(name),
            "{name} is in the render directory but not in the backup: {carried:?}"
        );
    }
    // The film is carried when the encoder produced one; either way the
    // workspace is complete, which is what the export above already proved.
    assert!(
        written
            .iter()
            .any(|name| name.ends_with("storyboard.pkg") || name.ends_with("scene-1.pkg")),
        "{written:?}"
    );
}

#[test]
fn a_duration_check_is_yes_only_when_a_decoder_confirmed_the_film() {
    let produced = EncoderState::Produced(Encoded {
        picture: "h264",
        tool: "ffmpeg".to_owned(),
        strategy: Strategy::FullReencode,
        fallback: None,
        clips: Vec::new(),
        verification: Some(Verification {
            probe: Probe {
                container: "mov,mp4".to_owned(),
                duration_ms: 7_250,
                video_streams: 1,
                audio_streams: 1,
                subtitle_streams: 1,
                codecs: vec!["h264".to_owned(), "aac".to_owned()],
            },
            decoded_frames: 217,
            expected_ms: 7_267,
            tolerance_ms: 140,
        }),
    });
    let checked = duration_check(&produced, 7_267);
    assert_eq!(checked["ok"], true);
    assert_eq!(checked["planned_ms"], 7_267);
    assert_eq!(checked["decoded_ms"], 7_250);
    assert_eq!(checked["checked_by"], "ffprobe");

    // A film nobody decoded is not reported as checked, however plausible
    // its length looks.
    let unverified = EncoderState::Produced(Encoded {
        picture: "h264",
        tool: "ffmpeg".to_owned(),
        strategy: Strategy::FullReencode,
        fallback: None,
        clips: Vec::new(),
        verification: None,
    });
    let open = duration_check(&unverified, 7_267);
    assert_eq!(open["ok"], Value::Null);
    assert_eq!(open["reason"], "decoder_missing");

    let degraded = EncoderState::Degraded { reason: "encoder_missing", detail: None };
    let missing = duration_check(&degraded, 7_267);
    assert_eq!(missing["ok"], Value::Null);
    assert_eq!(missing["reason"], "encoder_missing");
}
