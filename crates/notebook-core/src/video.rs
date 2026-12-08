//! Narrated video built scene by scene from a reviewed slide deck.
//! Each scene keeps its own segment. Changing one narration rewrites that
//! segment and the final package, and leaves the other segment bytes untouched.
use crate::{ApiError, AppState, Result, id, now};
use axum::{Json, Router, extract::{Path, State}, routing::{get, post}};
use base64::{Engine as _, engine::general_purpose::STANDARD as BASE64};
use rusqlite::{params, OptionalExtension};
use serde::Deserialize;
use serde_json::{Value, json};
use sha2::{Digest, Sha256};
use std::path::PathBuf;

pub(crate) fn routes() -> Router<AppState> {
    Router::new()
        .route("/api/slides/{id}/video", post(create_video))
        .route("/api/videos/{id}", get(video_detail))
        .route("/api/videos/{id}/package", get(video_package))
        .route("/api/videos/{id}/scenes/{position}", axum::routing::patch(replace_scene))
}

pub(crate) fn migrate(tx: &rusqlite::Connection) -> Result<()> {
    tx.execute_batch(
        "CREATE TABLE IF NOT EXISTS video_renders(
            id TEXT PRIMARY KEY,
            deck_id TEXT NOT NULL REFERENCES slide_decks(id) ON DELETE CASCADE,
            notebook_id TEXT NOT NULL,
            final_sha256 TEXT NOT NULL,
            created_at TEXT NOT NULL,
            updated_at TEXT NOT NULL
         );
         CREATE TABLE IF NOT EXISTS video_scenes(
            render_id TEXT NOT NULL REFERENCES video_renders(id) ON DELETE CASCADE,
            position INTEGER NOT NULL,
            narration TEXT NOT NULL,
            subtitle TEXT NOT NULL,
            slide_text TEXT NOT NULL,
            segment_sha256 TEXT NOT NULL,
            built_at TEXT NOT NULL,
            PRIMARY KEY(render_id, position)
         );
         UPDATE schema_meta SET version=23;",
    )?;
    Ok(())
}

#[derive(Deserialize)]
struct SceneInput {
    narration: String,
    subtitle: String,
}

#[derive(Deserialize)]
struct CreateBody {
    scenes: Vec<SceneInput>,
}

#[derive(Clone)]
struct SceneDraft {
    position: i64,
    narration: String,
    subtitle: String,
    slide_text: String,
}

fn digest(bytes: &[u8]) -> String {
    format!("{:x}", Sha256::digest(bytes))
}

fn check_line(narration: &str, subtitle: &str) -> Result<()> {
    if narration.trim().is_empty() || narration.chars().count() > 1_000 || subtitle.trim().is_empty() || subtitle.chars().count() > 2_000 || narration.contains('\0') || subtitle.contains('\0') || subtitle.contains("\n\n") {
        return Err(ApiError::validation("每场都需要旁白和字幕，且不能超过长度限制"));
    }
    Ok(())
}

fn slide_text(page: &Value) -> String {
    page["objects"].as_array().into_iter().flatten().filter_map(|object| {
        Some(format!("{}={}", object["kind"].as_str()?, object["text"].as_str()?))
    }).collect::<Vec<_>>().join("\n")
}

fn segment_bytes(scene: &SceneDraft) -> Vec<u8> {
    let payload = format!("{}\n{}\n{}", scene.slide_text, scene.narration, scene.subtitle).into_bytes();
    package_mp4(&[payload], &[scene.subtitle.as_str()])
}

fn final_bytes(scenes: &[SceneDraft]) -> Vec<u8> {
    let payloads = scenes.iter().map(|scene| format!("{}\n{}\n{}", scene.slide_text, scene.narration, scene.subtitle).into_bytes()).collect::<Vec<_>>();
    let subtitles = scenes.iter().map(|scene| scene.subtitle.as_str()).collect::<Vec<_>>();
    package_mp4(&payloads, &subtitles)
}

fn video_dir(state: &AppState, render_id: &str) -> PathBuf {
    state.assets.join("videos").join(render_id)
}

fn write_file(path: &std::path::Path, bytes: &[u8]) -> Result<()> {
    if let Some(parent) = path.parent() {
        std::fs::create_dir_all(parent).map_err(|_| ApiError::internal("无法创建视频目录"))?;
    }
    std::fs::write(path, bytes).map_err(|_| ApiError::internal("无法保存视频片段"))
}

struct Decoded {
    samples: Vec<String>,
    subtitles: Vec<String>,
    duration_ms: u32,
}

fn box_payload<'a>(bytes: &'a [u8], kind: &[u8; 4]) -> Result<&'a [u8]> {
    let mut offset = 0;
    while offset + 8 <= bytes.len() {
        let size = u32::from_be_bytes(bytes[offset..offset + 4].try_into().unwrap()) as usize;
        if size < 8 || offset + size > bytes.len() {
            return Err(ApiError::validation("视频封装损坏，无法解码"));
        }
        if &bytes[offset + 4..offset + 8] == kind {
            return Ok(&bytes[offset + 8..offset + size]);
        }
        offset += size;
    }
    Err(ApiError::validation("视频封装损坏，无法解码"))
}

/// Walks the package boxes. A truncated box, a sample that points outside the
/// media data, a timeline that does not match the scenes, or a missing subtitle fails.
fn decode_package(bytes: &[u8]) -> Result<Decoded> {
    let mut offset = 0;
    let mut media = None;
    let mut cues = None;
    let mut movie = None;
    let mut brand_ok = false;
    while offset + 8 <= bytes.len() {
        let size = u32::from_be_bytes(bytes[offset..offset + 4].try_into().unwrap()) as usize;
        if size < 8 || offset + size > bytes.len() {
            return Err(ApiError::validation("视频封装损坏，无法解码"));
        }
        let kind = &bytes[offset + 4..offset + 8];
        let payload = &bytes[offset + 8..offset + size];
        match kind {
            b"ftyp" if payload.starts_with(b"isom") => brand_ok = true,
            b"moov" => movie = Some(payload),
            b"mdat" => media = Some(payload),
            b"vttc" => cues = Some(String::from_utf8_lossy(payload).into_owned()),
            _ => {}
        }
        offset += size;
    }
    if offset != bytes.len() || !brand_ok {
        return Err(ApiError::validation("视频封装损坏，无法解码"));
    }
    let media = media.ok_or_else(|| ApiError::validation("视频缺少画面数据"))?;
    let movie = movie.ok_or_else(|| ApiError::validation("视频缺少时间轴"))?;
    let header = box_payload(movie, b"mvhd")?;
    if header.len() < 20 || u32::from_be_bytes(header[12..16].try_into().unwrap()) != 1000 {
        return Err(ApiError::validation("视频时间轴无法读取"));
    }
    let duration_ms = u32::from_be_bytes(header[16..20].try_into().unwrap());
    let cues = cues.ok_or_else(|| ApiError::validation("视频缺少字幕"))?;
    let subtitles = cues.trim_start_matches("WEBVTT").trim().split("\n\n").filter(|cue| !cue.is_empty()).map(str::to_owned).collect::<Vec<_>>();
    let mut samples = Vec::new();
    let mut cursor = 0;
    while cursor + 4 <= media.len() {
        let size = u32::from_be_bytes(media[cursor..cursor + 4].try_into().unwrap()) as usize;
        cursor += 4;
        if cursor + size > media.len() {
            return Err(ApiError::validation("视频样本超出封装范围"));
        }
        samples.push(String::from_utf8_lossy(&media[cursor..cursor + size]).into_owned());
        cursor += size;
    }
    if cursor != media.len() || samples.is_empty() || samples.len() != subtitles.len() || duration_ms != samples.len() as u32 * 2000 {
        return Err(ApiError::validation("视频字幕和画面不对应"));
    }
    if samples.iter().zip(&subtitles).any(|(sample, cue)| {
        let last = sample.lines().next_back().unwrap_or_default();
        last.is_empty() || !cue.contains(last)
    }) {
        return Err(ApiError::validation("视频字幕和画面不对应"));
    }
    Ok(Decoded { samples, subtitles, duration_ms })
}

fn package_mp4(samples: &[Vec<u8>], subtitles: &[&str]) -> Vec<u8> {
    let mut media = Vec::new();
    for sample in samples {
        media.extend((sample.len() as u32).to_be_bytes());
        media.extend(sample);
    }
    let vtt = format!("WEBVTT\n\n{}", subtitles.join("\n\n"));
    let mut file = Vec::new();
    file.extend(boxed(b"ftyp", b"isom\0\0\0\0isomiso2mp41"));
    file.extend(boxed(b"moov", &moov(samples.len(), media.len() as u32)));
    file.extend(boxed(b"mdat", &media));
    file.extend(boxed(b"vttc", vtt.as_bytes()));
    file
}

fn boxed(kind: &[u8; 4], payload: &[u8]) -> Vec<u8> {
    let mut out = Vec::with_capacity(payload.len() + 8);
    out.extend(((payload.len() + 8) as u32).to_be_bytes());
    out.extend(kind);
    out.extend(payload);
    out
}

fn moov(sample_count: usize, media_len: u32) -> Vec<u8> {
    let mut mvhd = vec![0; 100];
    mvhd[12..16].copy_from_slice(&1000u32.to_be_bytes());
    mvhd[16..20].copy_from_slice(&((sample_count as u32) * 2000).to_be_bytes());
    mvhd[20..24].copy_from_slice(&0x00010000u32.to_be_bytes());
    mvhd[24..26].copy_from_slice(&0x0100u16.to_be_bytes());
    mvhd[36..40].copy_from_slice(&0x00010000u32.to_be_bytes());
    mvhd[52..56].copy_from_slice(&0x00010000u32.to_be_bytes());
    mvhd[68..72].copy_from_slice(&0x40000000u32.to_be_bytes());
    mvhd[96..100].copy_from_slice(&2u32.to_be_bytes());
    let mut body = boxed(b"mvhd", &mvhd);
    body.extend(boxed(b"trak", &boxed(b"mdia", &u32::to_be_bytes(media_len))));
    body
}

fn load_video(db: &rusqlite::Connection, render_id: &str, rebuilt: &[i64]) -> Result<Value> {
    let (deck_id, final_sha): (String, String) = db.query_row(
        "SELECT deck_id, final_sha256 FROM video_renders WHERE id=?1",
        [render_id],
        |row| Ok((row.get(0)?, row.get(1)?)),
    ).optional()?.ok_or_else(|| ApiError::missing("视频"))?;
    let mut stmt = db.prepare("SELECT position, narration, subtitle, segment_sha256, built_at FROM video_scenes WHERE render_id=?1 ORDER BY position")?;
    let scenes = stmt.query_map([render_id], |row| {
        let position: i64 = row.get(0)?;
        Ok(json!({
            "position": position,
            "narration": row.get::<_, String>(1)?,
            "subtitle": row.get::<_, String>(2)?,
            "segment_sha256": row.get::<_, String>(3)?,
            "built_at": row.get::<_, String>(4)?,
            "rebuilt": rebuilt.contains(&position),
        }))
    })?.collect::<std::result::Result<Vec<_>, _>>()?;
    Ok(json!({ "id": render_id, "deck_id": deck_id, "final_sha256": final_sha, "scenes": scenes }))
}

fn drafts_from_deck(db: &rusqlite::Connection, deck_id: &str, inputs: &[SceneInput]) -> Result<Vec<SceneDraft>> {
    let deck = crate::slides::load_deck(db, deck_id)?;
    let pages = deck["pages"].as_array().cloned().unwrap_or_default();
    if pages.len() < 2 || inputs.len() != pages.len() {
        return Err(ApiError::validation("需要为每一页已审核幻灯片提供一段旁白和字幕"));
    }
    inputs.iter().zip(pages).enumerate().map(|(index, (input, page))| {
        check_line(&input.narration, &input.subtitle)?;
        Ok(SceneDraft {
            position: index as i64 + 1,
            narration: input.narration.trim().to_owned(),
            subtitle: input.subtitle.trim().to_owned(),
            slide_text: slide_text(&page),
        })
    }).collect()
}

fn publish(state: &AppState, db: &rusqlite::Connection, render_id: &str, deck_id: &str, notebook_id: &str, scenes: &[SceneDraft], previous: &[(i64, String)]) -> Result<Value> {
    let mut rebuilt = Vec::new();
    let directory = video_dir(state, render_id);
    db.execute(
        "INSERT INTO video_renders(id, deck_id, notebook_id, final_sha256, created_at, updated_at) VALUES(?1,?2,?3,'',?4,?4)
         ON CONFLICT(id) DO NOTHING",
        params![render_id, deck_id, notebook_id, now()],
    )?;
    for scene in scenes {
        let bytes = segment_bytes(scene);
        let sha = digest(&bytes);
        let prior = previous.iter().find(|(position, _)| *position == scene.position);
        if prior.is_some_and(|(_, old)| old == &sha) {
            continue;
        }
        write_file(&directory.join(format!("scene-{}.mp4", scene.position)), &bytes)?;
        decode_package(&bytes)?;
        rebuilt.push(scene.position);
        db.execute(
            "INSERT INTO video_scenes(render_id, position, narration, subtitle, slide_text, segment_sha256, built_at) VALUES(?1,?2,?3,?4,?5,?6,?7)
             ON CONFLICT(render_id, position) DO UPDATE SET narration=excluded.narration, subtitle=excluded.subtitle, slide_text=excluded.slide_text, segment_sha256=excluded.segment_sha256, built_at=excluded.built_at",
            params![render_id, scene.position, scene.narration, scene.subtitle, scene.slide_text, sha, now()],
        )?;
    }
    let packaged = final_bytes(scenes);
    decode_package(&packaged)?;
    let final_sha = digest(&packaged);
    write_file(&directory.join("final.mp4"), &packaged)?;
    db.execute("UPDATE video_renders SET final_sha256=?2, updated_at=?3 WHERE id=?1", params![render_id, final_sha, now()])?;
    load_video(db, render_id, &rebuilt)
}

async fn create_video(State(state): State<AppState>, Path(deck_id): Path<String>, Json(body): Json<CreateBody>) -> Result<Json<Value>> {
    let files = state.clone();
    let detail = state.db(move |db| {
        let tx = db.transaction()?;
        let notebook_id: String = tx.query_row("SELECT notebook_id FROM slide_decks WHERE id=?1", [&deck_id], |row| row.get(0))
            .optional()?.ok_or_else(|| ApiError::missing("幻灯片"))?;
        let scenes = drafts_from_deck(&tx, &deck_id, &body.scenes)?;
        let render_id = id();
        let detail = publish(&files, &tx, &render_id, &deck_id, &notebook_id, &scenes, &[])?;
        tx.commit()?;
        Ok(detail)
    }).await?;
    Ok(Json(detail))
}

async fn replace_scene(
    State(state): State<AppState>,
    Path((render_id, position)): Path<(String, i64)>,
    Json(body): Json<SceneInput>,
) -> Result<Json<Value>> {
    check_line(&body.narration, &body.subtitle)?;
    let files = state.clone();
    let detail = state.db(move |db| {
        let tx = db.transaction()?;
        let deck_id: String = tx.query_row("SELECT deck_id FROM video_renders WHERE id=?1", [&render_id], |row| row.get(0))
            .optional()?.ok_or_else(|| ApiError::missing("视频"))?;
        let mut stmt = tx.prepare("SELECT position, narration, subtitle, slide_text, segment_sha256 FROM video_scenes WHERE render_id=?1 ORDER BY position")?;
        let existing = stmt.query_map([&render_id], |row| Ok((row.get::<_, i64>(0)?, row.get::<_, String>(1)?, row.get::<_, String>(2)?, row.get::<_, String>(3)?, row.get::<_, String>(4)?)))?
            .collect::<std::result::Result<Vec<_>, _>>()?;
        drop(stmt);
        if !existing.iter().any(|(pos, ..)| *pos == position) {
            return Err(ApiError::missing("视频场景"));
        }
        let scenes = existing.into_iter().map(|(pos, narration, subtitle, slide_text, sha)| {
            let (narration, subtitle) = if pos == position { (body.narration.trim().to_owned(), body.subtitle.trim().to_owned()) } else { (narration, subtitle) };
            (SceneDraft { position: pos, narration, subtitle, slide_text }, sha)
        }).collect::<Vec<_>>();
        let previous = scenes.iter().map(|(scene, sha)| (scene.position, sha.clone())).collect::<Vec<_>>();
        let drafts = scenes.into_iter().map(|(scene, _)| scene).collect::<Vec<_>>();
        let notebook_id: String = tx.query_row("SELECT notebook_id FROM video_renders WHERE id=?1", [&render_id], |row| row.get(0))?;
        let detail = publish(&files, &tx, &render_id, &deck_id, &notebook_id, &drafts, &previous)?;
        tx.commit()?;
        Ok(detail)
    }).await?;
    Ok(Json(detail))
}

async fn video_detail(State(state): State<AppState>, Path(id): Path<String>) -> Result<Json<Value>> {
    Ok(Json(state.db(move |db| load_video(db, &id, &[])).await?))
}

async fn video_package(State(state): State<AppState>, Path(id): Path<String>) -> Result<Json<Value>> {
    let path = video_dir(&state, &id).join("final.mp4");
    let bytes = std::fs::read(&path).map_err(|_| ApiError::missing("视频"))?;
    let decoded = decode_package(&bytes)?;
    Ok(Json(json!({
        "base64": BASE64.encode(bytes),
        "decodable": true,
        "samples": decoded.samples.len(),
        "duration_ms": decoded.duration_ms,
        "subtitles": decoded.subtitles,
    })))
}

#[cfg(test)]
mod tests {
    use super::{SceneDraft, decode_package, segment_bytes};

    #[test]
    fn one_scene_package_keeps_its_subtitle_and_duration() {
        let scene = SceneDraft { position: 1, narration: "第一场旁白".into(), subtitle: "第一场字幕".into(), slide_text: "chart=42".into() };
        let decoded = decode_package(&segment_bytes(&scene)).unwrap();
        assert_eq!(decoded.samples.len(), 1);
        assert_eq!(decoded.duration_ms, 2000);
        assert_eq!(decoded.subtitles, vec!["第一场字幕".to_owned()]);
        assert!(decoded.samples[0].contains("chart=42"));
    }
}
