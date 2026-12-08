//! Scene-by-scene narrated preview built from a reviewed slide deck.
//!
//! This module produces **two different things**, and they are never conflated:
//!
//! * A **storyboard package** (`storyboard.pkg`, `scene-<n>.pkg`). It has a
//!   picture-less `moov` and text samples in `mdat`: there is no video track
//!   and no audio track, and no general-purpose player can open it. It is named
//!   `.pkg`, not `.mp4`, for that reason. [`decode_package`] is this module's
//!   own box check, not a decoder verdict, and the API says so.
//! * A **playable video** (`final.mp4`) with a real picture track, a real audio
//!   track and real timecodes, produced by an external encoder that is already
//!   installed on this machine.
//!
//! The timeline is real in both. Every scene's duration is measured from that
//! scene's narration audio, the narration bytes are kept beside the segment so
//! the number can always be re-derived, and the exported WebVTT sidecar carries
//! the measured timecodes. A scene with no narration audio is labelled
//! `duration_source: "estimated"` instead of quietly using a constant, and it
//! also stops the video path, which reports why rather than inventing silence.
//!
//! Each scene keeps its own segment: changing one narration rewrites that
//! segment and the final package and leaves the other segment bytes untouched.
//!
//! # Assumption: self-use only, no distribution
//!
//! **This module calls an ffmpeg that is already present on the machine; it
//! never bundles, downloads or copies one.** That is acceptable only while the
//! output stays with the person who ran it. Distributing this application, or
//! the videos it produces, brings back two obligations at the same time: the
//! GPL distribution duties of a GPL-enabled ffmpeg build, and the H.264 patent
//! exposure of whoever ships an encoder. This assumption is written down here
//! on purpose: it must not live only in a conversation. If the project ever
//! starts distributing, this call site has to be re-decided *before* the next
//! release, not after.

use crate::{ApiError, AppState, Result, id, now};
use axum::{Json, Router, extract::{Path, State}, routing::{get, post}};
use base64::{Engine as _, engine::general_purpose::STANDARD as BASE64};
use notebook_audio_preprocess::{AudioError, PreprocessOptions, preprocess};
use rusqlite::{params, OptionalExtension};
use serde::Deserialize;
use serde_json::{Value, json};
use sha2::{Digest, Sha256};
use std::path::{Path as FsPath, PathBuf};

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

/// Only the desktop stages narration audio, as a bare `uuid.wav` / `uuid.mp3`
/// key. A user file path or a name with a separator is never accepted.
const NARRATION_STAGING: &str = "narration-staging";
const NARRATION_EXTENSIONS: [&str; 2] = ["wav", "mp3"];
/// Mirrors the import staging ceiling.
const MAX_NARRATION_BYTES: u64 = 50 * 1024 * 1024;
/// Used only when a scene has no narration audio to measure. It is reported as
/// `duration_source: "estimated"` and never passed off as a measurement.
const ESTIMATED_SCENE_MS: u32 = 2_000;
/// The value of `container_shape`: this module parsed its own boxes.
const CONTAINER_SHAPE: &str = "self_parsed_boxes";
const CONTAINER_PARSED_BY: &str = "open-notebook-core video::decode_package";

/// Environment names for the external tools. Nothing is bundled with the
/// application: these either name a program already on `PATH`, or an explicit
/// path the person chose. See the module note on the self-use assumption.
const ENCODER_ENV: &str = "ON_FFMPEG";
const PROBE_ENV: &str = "ON_FFPROBE";
const FONT_ENV: &str = "ON_FONT";
const FRAME_RATE: u32 = 30;
const FRAME_WIDTH: u32 = 1280;
const FRAME_HEIGHT: u32 = 720;
/// One background per scene, so consecutive scenes are visibly different even
/// when no font is available to draw the caption with.
const SCENE_COLORS: [&str; 6] = ["0x1f2a44", "0x2a4431", "0x442a1f", "0x3a1f44", "0x1f4442", "0x443a1f"];
/// Fonts this machine already has. Nothing is copied into the workspace.
const FONT_CANDIDATES: [&str; 6] = [
    r"C:\Windows\Fonts\msyh.ttc",
    r"C:\Windows\Fonts\simhei.ttf",
    r"C:\Windows\Fonts\simsun.ttc",
    "/System/Library/Fonts/PingFang.ttc",
    "/usr/share/fonts/opentype/noto/NotoSansCJK-Regular.ttc",
    "/usr/share/fonts/truetype/noto/NotoSansCJK-Regular.ttc",
];

#[derive(Deserialize)]
struct SceneInput {
    narration: String,
    subtitle: String,
    /// Staged key for this scene's narration audio. Absent means the scene has
    /// no narration audio, which is reported as an estimated duration.
    #[serde(default)]
    narration_audio: Option<String>,
}

#[derive(Deserialize)]
struct CreateBody {
    scenes: Vec<SceneInput>,
}

/// What a scene should do with its narration audio when it is republished.
enum NarrationInput {
    /// Keep the copy already stored beside the segment.
    Keep,
    /// Replace the copy with these staged bytes.
    Staged(String),
    /// Drop any copy; the scene has no narration audio.
    Drop,
}

#[derive(Clone, Copy, PartialEq, Eq)]
enum DurationSource {
    NarrationAudio,
    Estimated,
}

impl DurationSource {
    fn as_str(self) -> &'static str {
        match self {
            Self::NarrationAudio => "narration_audio",
            Self::Estimated => "estimated",
        }
    }
}

#[derive(Clone, Copy, PartialEq, Eq)]
enum DurationNote {
    NarrationAudio,
    NoNarrationAudio,
    NarrationAudioUnreadable,
}

impl DurationNote {
    fn as_str(self) -> &'static str {
        match self {
            Self::NarrationAudio => "narration_audio",
            Self::NoNarrationAudio => "no_narration_audio",
            Self::NarrationAudioUnreadable => "narration_audio_unreadable",
        }
    }
}

/// A scene's narration audio and the duration measured from exactly those
/// bytes. `bytes` is filled only when the copy has to be written.
struct Narration {
    ext: Option<&'static str>,
    bytes: Option<Vec<u8>>,
    duration_ms: Option<u32>,
    note: DurationNote,
}

impl Narration {
    fn absent(note: DurationNote) -> Self {
        Self { ext: None, bytes: None, duration_ms: None, note }
    }

    fn duration_ms(&self) -> u32 {
        self.duration_ms.unwrap_or(ESTIMATED_SCENE_MS)
    }

    fn source(&self) -> DurationSource {
        match self.duration_ms {
            Some(_) => DurationSource::NarrationAudio,
            None => DurationSource::Estimated,
        }
    }
}

struct SceneDraft {
    position: i64,
    narration: String,
    subtitle: String,
    slide_text: String,
    narration_input: NarrationInput,
}

/// A draft plus the measured narration it resolved to and its place on the
/// timeline. The timeline is cumulative over the measured durations.
struct Planned {
    draft: SceneDraft,
    narration: Narration,
    start_ms: u32,
    end_ms: u32,
}

struct Cue {
    start_ms: u32,
    end_ms: u32,
    text: String,
}

fn digest(bytes: &[u8]) -> String {
    format!("{:x}", Sha256::digest(bytes))
}

fn check_line(narration: &str, subtitle: &str) -> Result<()> {
    if narration.trim().is_empty() || narration.chars().count() > 1_000 || subtitle.trim().is_empty() || subtitle.chars().count() > 2_000 || narration.contains('\0') || subtitle.contains('\0') || subtitle.contains("\n\n") {
        return Err(ApiError::validation("每场都需要旁白和字幕，且不能超过长度限制"));
    }
    // A cue text line containing the timing separator would be read back as a
    // timestamp by any WebVTT parser, so it cannot be a caption.
    if subtitle.contains("-->") {
        return Err(ApiError::validation("字幕不能包含 WebVTT 时间码分隔符 \"-->\""));
    }
    Ok(())
}

/// The staged key a caller may hand over for one scene, or `None` when the
/// scene declares no narration audio.
fn requested_narration(input: &SceneInput) -> Option<&str> {
    input.narration_audio.as_deref().map(str::trim).filter(|key| !key.is_empty())
}

fn slide_text(page: &Value) -> String {
    page["objects"].as_array().into_iter().flatten().filter_map(|object| {
        Some(format!("{}={}", object["kind"].as_str()?, object["text"].as_str()?))
    }).collect::<Vec<_>>().join("\n")
}

fn video_dir(state: &AppState, render_id: &str) -> PathBuf {
    state.assets.join("videos").join(render_id)
}

fn narration_staging_dir(state: &AppState) -> PathBuf {
    state.assets.join("videos").join(NARRATION_STAGING)
}

fn write_file(path: &FsPath, bytes: &[u8]) -> Result<()> {
    if let Some(parent) = path.parent() {
        std::fs::create_dir_all(parent).map_err(|_| ApiError::internal("无法创建视频目录"))?;
    }
    std::fs::write(path, bytes).map_err(|_| ApiError::internal("无法保存视频片段"))
}

/// Durations come from the decoded playable frame count of the narration
/// audio, rounded to the nearest millisecond. A narration is never rounded
/// down to a zero-length cue.
fn measure_narration(bytes: &[u8]) -> std::result::Result<u32, AudioError> {
    let prepared = preprocess(bytes, PreprocessOptions::default())?;
    let millis = (prepared.metadata.source_duration.as_nanos() + 500_000) / 1_000_000;
    Ok((millis as u32).max(1))
}

fn invalid_key() -> ApiError {
    ApiError::validation("旁白音频必须使用工作区暂存文件（uuid.wav 或 uuid.mp3）")
}

fn unavailable() -> ApiError {
    ApiError::validation("旁白音频副本不可用；请重新暂存旁白音频后重试")
}

fn undecodable(error: AudioError) -> ApiError {
    ApiError::validation(format!("旁白音频无法解码（{error}）"))
}

fn narration_key(key: &str) -> Result<&'static str> {
    let (id, ext) = key.split_once('.').ok_or_else(invalid_key)?;
    let ext = match ext {
        "wav" => "wav",
        "mp3" => "mp3",
        _ => return Err(invalid_key()),
    };
    if !uuid::Uuid::parse_str(id).is_ok_and(|uuid| uuid.to_string() == id) {
        return Err(invalid_key());
    }
    Ok(ext)
}

/// Reads the staged bytes. A key that was handed over but cannot be read is a
/// caller failure, never a reason to fall back to an invented duration.
fn staged_narration(state: &AppState, key: &str) -> Result<(&'static str, Vec<u8>)> {
    let ext = narration_key(key)?;
    let file = narration_staging(state)?.join(key);
    let metadata = std::fs::symlink_metadata(&file).map_err(|_| unavailable())?;
    // `file` is already canonical, so a redirected file cannot compare equal.
    if !metadata.file_type().is_file() || metadata.len() > MAX_NARRATION_BYTES || file.canonicalize().map_err(|_| unavailable())? != file {
        return Err(unavailable());
    }
    let bytes = std::fs::read(&file).map_err(|_| unavailable())?;
    Ok((ext, bytes))
}

/// Resolves the narration staging directory in canonical form and refuses a
/// redirected one, so a staged name can never point outside the workspace.
fn narration_staging(state: &AppState) -> Result<PathBuf> {
    let directory = narration_staging_dir(state);
    let metadata = std::fs::symlink_metadata(&directory).map_err(|_| unavailable())?;
    let actual = directory.canonicalize().map_err(|_| unavailable())?;
    let expected = directory
        .parent()
        .and_then(|parent| Some(parent.canonicalize().ok()?.join(directory.file_name()?)))
        .ok_or_else(unavailable)?;
    if !metadata.file_type().is_dir() || actual != expected {
        return Err(unavailable());
    }
    Ok(actual)
}

/// The narration copy kept beside a scene's segment, when there is one.
fn narration_path(directory: &FsPath, position: i64) -> Option<(&'static str, PathBuf)> {
    for ext in NARRATION_EXTENSIONS {
        let path = directory.join(format!("narration-{position}.{ext}"));
        if path.is_file() {
            return Some((ext, path));
        }
    }
    None
}

/// Re-measures a scene from the narration copy kept beside its segment. This
/// never reads a cached number: the kept bytes are the source of truth, so a
/// duration reported here is always the duration of the audio that exists.
fn stored_narration(directory: &FsPath, position: i64) -> Narration {
    match narration_path(directory, position) {
        None => Narration::absent(DurationNote::NoNarrationAudio),
        Some((ext, path)) => {
            let measured = std::fs::read(&path).map_err(|_| ()).and_then(|bytes| measure_narration(&bytes).map_err(|_| ()));
            match measured {
                Ok(duration_ms) => Narration { ext: Some(ext), bytes: None, duration_ms: Some(duration_ms), note: DurationNote::NarrationAudio },
                // The copy exists but cannot be decoded. Degrading is reported
                // rather than hidden, and it is reported as estimated.
                Err(()) => Narration { ext: Some(ext), bytes: None, duration_ms: None, note: DurationNote::NarrationAudioUnreadable },
            }
        }
    }
}

fn resolve_narration(state: &AppState, directory: &FsPath, position: i64, input: &NarrationInput) -> Result<Narration> {
    match input {
        NarrationInput::Staged(key) => {
            let (ext, bytes) = staged_narration(state, key)?;
            let duration_ms = measure_narration(&bytes).map_err(undecodable)?;
            Ok(Narration { ext: Some(ext), bytes: Some(bytes), duration_ms: Some(duration_ms), note: DurationNote::NarrationAudio })
        }
        NarrationInput::Keep => Ok(stored_narration(directory, position)),
        NarrationInput::Drop => Ok(Narration::absent(DurationNote::NoNarrationAudio)),
    }
}

/// Measures every scene before anything is written, so a caller error cannot
/// leave a half-built render behind.
fn plan_scenes(state: &AppState, directory: &FsPath, drafts: Vec<SceneDraft>) -> Result<Vec<Planned>> {
    let mut cursor = 0u32;
    let mut planned = Vec::with_capacity(drafts.len());
    for draft in drafts {
        let narration = resolve_narration(state, directory, draft.position, &draft.narration_input)?;
        let start_ms = cursor;
        cursor = cursor.checked_add(narration.duration_ms()).ok_or_else(|| ApiError::validation("分场时长超出限制"))?;
        planned.push(Planned { draft, narration, start_ms, end_ms: cursor });
    }
    Ok(planned)
}

fn sample_bytes(planned: &Planned) -> Vec<u8> {
    format!("{}\n{}\n{}", planned.draft.slide_text, planned.draft.narration, planned.draft.subtitle).into_bytes()
}

fn cue_text(planned: &Planned) -> String {
    planned.draft.subtitle.clone()
}

fn segment_bytes(planned: &Planned) -> Vec<u8> {
    let cue = Cue { start_ms: 0, end_ms: planned.narration.duration_ms(), text: cue_text(planned) };
    package_mp4(&[sample_bytes(planned)], &[cue])
}

fn cues_of(planned: &[Planned]) -> Vec<Cue> {
    planned.iter().map(|scene| Cue { start_ms: scene.start_ms, end_ms: scene.end_ms, text: cue_text(scene) }).collect()
}

fn final_bytes(planned: &[Planned]) -> Vec<u8> {
    let samples = planned.iter().map(sample_bytes).collect::<Vec<_>>();
    package_mp4(&samples, &cues_of(planned))
}

fn timecode(ms: u32) -> String {
    format!("{:02}:{:02}:{:02}.{:03}", ms / 3_600_000, ms / 60_000 % 60, ms / 1_000 % 60, ms % 1_000)
}

/// SubRip uses a comma as the decimal separator; the timecodes are the same
/// measured timeline the WebVTT sidecar carries.
fn srt(cues: &[Cue]) -> String {
    let mut out = String::new();
    for (index, cue) in cues.iter().enumerate() {
        out.push_str(&format!("{}\n{} --> {}\n{}\n\n", index + 1, timecode(cue.start_ms).replace('.', ","), timecode(cue.end_ms).replace('.', ","), cue.text));
    }
    out
}

fn parse_timecode(value: &str) -> Option<u32> {
    let (hours, rest) = value.split_once(':')?;
    let (minutes, rest) = rest.split_once(':')?;
    let (seconds, millis) = rest.split_once('.')?;
    if hours.len() != 2 || minutes.len() != 2 || seconds.len() != 2 || millis.len() != 3 {
        return None;
    }
    Some(hours.parse::<u32>().ok()? * 3_600_000 + minutes.parse::<u32>().ok()? * 60_000 + seconds.parse::<u32>().ok()? * 1_000 + millis.parse::<u32>().ok()?)
}

fn vtt(cues: &[Cue]) -> String {
    let mut out = String::from("WEBVTT");
    for (index, cue) in cues.iter().enumerate() {
        out.push_str(&format!("\n\n{}\n{} --> {}\n{}", index + 1, timecode(cue.start_ms), timecode(cue.end_ms), cue.text));
    }
    out.push('\n');
    out
}

fn broken_captions() -> ApiError {
    ApiError::validation("视频字幕时间码无法读取")
}

fn parse_vtt(text: &str) -> Result<Vec<Cue>> {
    let body = text.strip_prefix("WEBVTT").ok_or_else(broken_captions)?;
    let mut cues = Vec::new();
    for block in body.trim().split("\n\n") {
        let block = block.trim();
        if block.is_empty() {
            continue;
        }
        let lines = block.lines().collect::<Vec<_>>();
        let timing = lines.iter().position(|line| line.contains("-->")).ok_or_else(broken_captions)?;
        let (start, end) = lines[timing].split_once("-->").ok_or_else(broken_captions)?;
        let start_ms = parse_timecode(start.trim()).ok_or_else(broken_captions)?;
        let end_ms = parse_timecode(end.trim()).ok_or_else(broken_captions)?;
        if end_ms <= start_ms {
            return Err(broken_captions());
        }
        cues.push(Cue { start_ms, end_ms, text: lines[timing + 1..].join("\n") });
    }
    if cues.is_empty() {
        return Err(broken_captions());
    }
    Ok(cues)
}

struct Decoded {
    samples: Vec<String>,
    cues: Vec<Cue>,
    vtt: String,
    duration_ms: u32,
}

fn box_payload<'a>(bytes: &'a [u8], kind: &[u8; 4]) -> Result<&'a [u8]> {
    let mut offset = 0;
    while offset + 8 <= bytes.len() {
        let size = u32::from_be_bytes(bytes[offset..offset + 4].try_into().unwrap()) as usize;
        if size < 8 || offset + size > bytes.len() {
            return Err(broken_boxes());
        }
        if &bytes[offset + 4..offset + 8] == kind {
            return Ok(&bytes[offset + 8..offset + size]);
        }
        offset += size;
    }
    Err(broken_boxes())
}

fn broken_boxes() -> ApiError {
    ApiError::validation("视频封装损坏，无法解码")
}

/// Walks the package boxes. This is a self-check of this module's own layout:
/// a truncated box, a sample that points outside the media data, a caption
/// timeline that is not contiguous with the movie header, or a sample whose
/// line does not match its caption fails. It is **not** a decoder verdict.
fn decode_package(bytes: &[u8]) -> Result<Decoded> {
    let mut offset = 0;
    let mut media = None;
    let mut captions = None;
    let mut movie = None;
    let mut brand_ok = false;
    while offset + 8 <= bytes.len() {
        let size = u32::from_be_bytes(bytes[offset..offset + 4].try_into().unwrap()) as usize;
        if size < 8 || offset + size > bytes.len() {
            return Err(broken_boxes());
        }
        let kind = &bytes[offset + 4..offset + 8];
        let payload = &bytes[offset + 8..offset + size];
        match kind {
            b"ftyp" if payload.starts_with(b"isom") => brand_ok = true,
            b"moov" => movie = Some(payload),
            b"mdat" => media = Some(payload),
            b"vttc" => captions = Some(String::from_utf8_lossy(payload).into_owned()),
            _ => {}
        }
        offset += size;
    }
    if offset != bytes.len() || !brand_ok {
        return Err(broken_boxes());
    }
    let media = media.ok_or_else(|| ApiError::validation("视频缺少画面数据"))?;
    let movie = movie.ok_or_else(|| ApiError::validation("视频缺少时间轴"))?;
    let header = box_payload(movie, b"mvhd")?;
    if header.len() < 20 || u32::from_be_bytes(header[12..16].try_into().unwrap()) != 1000 {
        return Err(ApiError::validation("视频时间轴无法读取"));
    }
    let duration_ms = u32::from_be_bytes(header[16..20].try_into().unwrap());
    let vtt = captions.ok_or_else(|| ApiError::validation("视频缺少字幕"))?;
    let cues = parse_vtt(&vtt)?;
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
    if cursor != media.len() || samples.is_empty() || cues.len() != samples.len() {
        return Err(ApiError::validation("视频字幕和画面不对应"));
    }
    // The caption timeline must cover the scenes exactly once, in order, and
    // agree with the movie header.
    let contiguous = cues[0].start_ms == 0
        && cues.windows(2).all(|pair| pair[0].end_ms == pair[1].start_ms)
        && cues[cues.len() - 1].end_ms == duration_ms;
    if !contiguous {
        return Err(ApiError::validation("视频字幕时间码与时间轴不对应"));
    }
    if samples.iter().zip(&cues).any(|(sample, cue)| {
        let last = sample.lines().next_back().unwrap_or_default();
        last.is_empty() || cue.text.lines().next_back() != Some(last)
    }) {
        return Err(ApiError::validation("视频字幕和画面不对应"));
    }
    Ok(Decoded { samples, cues, vtt, duration_ms })
}

fn package_mp4(samples: &[Vec<u8>], cues: &[Cue]) -> Vec<u8> {
    let mut media = Vec::new();
    for sample in samples {
        media.extend((sample.len() as u32).to_be_bytes());
        media.extend(sample);
    }
    let captions = vtt(cues);
    let duration_ms = cues.last().map_or(0, |cue| cue.end_ms);
    let mut file = Vec::new();
    file.extend(boxed(b"ftyp", b"isom\0\0\0\0isomiso2mp41"));
    file.extend(boxed(b"moov", &moov(media.len() as u32, duration_ms)));
    file.extend(boxed(b"mdat", &media));
    file.extend(boxed(b"vttc", captions.as_bytes()));
    file
}

fn boxed(kind: &[u8; 4], payload: &[u8]) -> Vec<u8> {
    let mut out = Vec::with_capacity(payload.len() + 8);
    out.extend(((payload.len() + 8) as u32).to_be_bytes());
    out.extend(kind);
    out.extend(payload);
    out
}

/// `mvhd` carries the real timeline: the sum of the measured scene durations.
fn moov(media_len: u32, duration_ms: u32) -> Vec<u8> {
    let mut mvhd = vec![0; 100];
    mvhd[12..16].copy_from_slice(&1000u32.to_be_bytes());
    mvhd[16..20].copy_from_slice(&duration_ms.to_be_bytes());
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

/// What the external encoder produced, or why it did not. Encoding never
/// fails a request: a missing encoder is a normal state that is reported.
enum EncoderState {
    Produced(Encoded),
    Degraded { reason: &'static str, detail: Option<String> },
}

struct Encoded {
    picture: &'static str,
    tool: String,
    probe: Option<Probe>,
}

/// What an independent decoder reported about the file that was just written.
/// Only `ffprobe` produces this; this module never calls its own box parser a
/// decoder.
struct Probe {
    container: String,
    duration_ms: u32,
    video_streams: u32,
    audio_streams: u32,
    subtitle_streams: u32,
    codecs: Vec<String>,
}

fn program(key: &str, default: &str) -> std::ffi::OsString {
    std::env::var(key).ok().filter(|value| !value.trim().is_empty()).unwrap_or_else(|| default.to_owned()).into()
}

/// A filter option value: quoted, with the option separator escaped. The
/// quotes protect the filtergraph separators, but `:` still ends an option
/// inside quotes, so it stays escaped. A path this cannot represent safely
/// returns `None`, which downgrades the picture instead of failing the render.
fn filter_value(path: &FsPath) -> Option<String> {
    let text = path.to_string_lossy().replace('\\', "/");
    if text.contains('\'') || text.contains('\n') {
        return None;
    }
    Some(format!("'{}'", text.replace(':', "\\:")))
}

fn rendering_font() -> Option<PathBuf> {
    let explicit = std::env::var(FONT_ENV).ok().filter(|value| !value.trim().is_empty()).map(PathBuf::from);
    explicit.into_iter().chain(FONT_CANDIDATES.iter().map(PathBuf::from)).find(|path| path.is_file())
}

/// Writes each scene's on-screen caption and returns the filter values for it.
fn text_plan(directory: &FsPath, planned: &[Planned], font: &FsPath) -> Option<(String, Vec<String>)> {
    let font_value = filter_value(font)?;
    let values = planned.iter().map(|scene| {
        let path = directory.join(format!("caption-{}.txt", scene.draft.position));
        std::fs::write(&path, &scene.draft.subtitle).ok()?;
        filter_value(&path)
    }).collect::<Option<Vec<_>>>()?;
    Some((font_value, values))
}

fn remove_captions(directory: &FsPath, planned: &[Planned]) {
    for scene in planned {
        let _ = std::fs::remove_file(directory.join(format!("caption-{}.txt", scene.draft.position)));
    }
}

/// Bounded so a failure can be explained without pasting an unbounded log.
fn stderr_tail(stderr: &[u8]) -> String {
    let text = String::from_utf8_lossy(stderr).trim().to_owned();
    let length = text.chars().count();
    if length <= 600 { text } else { text.chars().skip(length - 600).collect() }
}

/// One attempt at the picture track plus the concatenated narration audio and
/// the caption track. `text` is `None` for the plain-background attempt.
fn run_encoder(encoder: &std::ffi::OsStr, directory: &FsPath, planned: &[Planned], text: Option<&(String, Vec<String>)>) -> std::io::Result<std::process::Output> {
    let mut command = std::process::Command::new(encoder);
    command.arg("-hide_banner").arg("-v").arg("error").arg("-y");
    let mut chains = Vec::new();
    for (index, scene) in planned.iter().enumerate() {
        let seconds = format!("{:.3}", f64::from(scene.narration.duration_ms()) / 1_000.0);
        command.arg("-f").arg("lavfi").arg("-t").arg(&seconds).arg("-i")
            .arg(format!("color=c={}:s={FRAME_WIDTH}x{FRAME_HEIGHT}:r={FRAME_RATE}", SCENE_COLORS[index % SCENE_COLORS.len()]));
        let mut chain = format!("[{index}:v]");
        if let Some((font, values)) = text {
            chain.push_str(&format!("drawtext=fontfile={font}:textfile={}:expansion=none:fontcolor=white:fontsize=44:line_spacing=14:x=(w-text_w)/2:y=(h-text_h)/2,", values[index]));
        }
        chain.push_str(&format!("format=yuv420p[v{index}]"));
        chains.push(chain);
    }
    let audio_base = planned.len();
    for (index, scene) in planned.iter().enumerate() {
        let (_, path) = narration_path(directory, scene.draft.position).ok_or_else(|| std::io::Error::other("narration audio is missing"))?;
        command.arg("-i").arg(&path);
        chains.push(format!("[{}:a]aresample=48000,aformat=channel_layouts=mono[a{index}]", audio_base + index));
    }
    command.arg("-i").arg(directory.join("final.srt"));
    let count = planned.len();
    let videos = (0..count).map(|index| format!("[v{index}]")).collect::<String>();
    let audios = (0..count).map(|index| format!("[a{index}]")).collect::<String>();
    chains.push(format!("{videos}concat=n={count}:v=1:a=0[v]"));
    chains.push(format!("{audios}concat=n={count}:v=0:a=1[a]"));
    command.arg("-filter_complex").arg(chains.join(";"));
    command.arg("-map").arg("[v]").arg("-map").arg("[a]").arg("-map").arg(format!("{}:s", audio_base + count));
    command.args(["-c:v", "libx264", "-preset", "veryfast", "-crf", "20", "-pix_fmt", "yuv420p"]);
    command.args(["-c:a", "aac", "-b:a", "128k", "-c:s", "mov_text"]);
    command.args(["-movflags", "+faststart"]);
    command.arg(directory.join("final.mp4"));
    command.output()
}

enum Probed {
    /// No probe tool was available, so nothing was verified.
    Unavailable,
    /// The tool reported on the file.
    Reported(Probe),
    /// The tool ran and could not read the file it was handed.
    Unreadable,
}

/// Asks an independent decoder what is really inside the file. A tool that is
/// missing leaves the result unverified rather than claiming a verdict nobody
/// produced; a tool that runs and cannot read the file is a failure, because
/// that is what "not decodable" looks like from the outside.
fn probe_video(probe: &std::ffi::OsStr, file: &FsPath) -> Probed {
    let output = match std::process::Command::new(probe)
        .arg("-v").arg("error")
        .arg("-show_entries").arg("stream=codec_type,codec_name")
        .arg("-show_entries").arg("format=format_name,duration")
        .arg("-of").arg("json")
        .arg(file)
        .output()
    {
        Ok(output) => output,
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => return Probed::Unavailable,
        Err(_) => return Probed::Unreadable,
    };
    if !output.status.success() {
        return Probed::Unreadable;
    }
    let Ok(report) = serde_json::from_slice::<Value>(&output.stdout) else {
        return Probed::Unreadable;
    };
    let streams = report["streams"].as_array().cloned().unwrap_or_default();
    let count = |wanted: &str| streams.iter().filter(|stream| stream["codec_type"] == wanted).count() as u32;
    let duration_ms = report["format"]["duration"].as_str()
        .and_then(|value| value.parse::<f64>().ok())
        .map(|seconds| (seconds * 1_000.0).round() as u32)
        .unwrap_or(0);
    Probed::Reported(Probe {
        container: report["format"]["format_name"].as_str().unwrap_or_default().to_owned(),
        duration_ms,
        video_streams: count("video"),
        audio_streams: count("audio"),
        subtitle_streams: count("subtitle"),
        codecs: streams.iter().filter_map(|stream| stream["codec_name"].as_str().map(str::to_owned)).collect(),
    })
}

/// Runs the whole render through an external encoder that is already on this
/// machine. Nothing is bundled: see the self-use assumption at the top of this
/// module. Every failure ends as a reported degradation, never as a silent
/// success. A file the decoder cannot confirm is deleted, and so is the
/// previous render's video: it describes a timeline that no longer exists.
fn encode_video(directory: &FsPath, planned: &[Planned]) -> EncoderState {
    let state = encode_attempt(directory, planned);
    if !matches!(state, EncoderState::Produced(_)) {
        let _ = std::fs::remove_file(directory.join("final.mp4"));
    }
    state
}

fn encode_attempt(directory: &FsPath, planned: &[Planned]) -> EncoderState {
    if planned.iter().any(|scene| scene.narration.duration_ms.is_none()) {
        return EncoderState::Degraded {
            reason: "missing_narration_audio",
            detail: Some("至少一场没有可测量的旁白音频。没有真实音轨就只出分镜，不用静音冒充。".to_owned()),
        };
    }
    let encoder = program(ENCODER_ENV, "ffmpeg");
    let text = rendering_font().as_deref().and_then(|font| text_plan(directory, planned, font));
    let first = match run_encoder(&encoder, directory, planned, text.as_ref()) {
        Ok(output) => output,
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => {
            remove_captions(directory, planned);
            return EncoderState::Degraded {
                reason: "encoder_missing",
                detail: Some(format!("{} 不在 PATH 上；可用 {ENCODER_ENV} 指定它的位置", encoder.to_string_lossy())),
            };
        }
        Err(error) => {
            return EncoderState::Degraded { reason: "encoder_unavailable", detail: Some(error.to_string()) };
        }
    };
    let picture = if first.status.success() {
        if text.is_some() { "subtitle_on_color" } else { "solid_color" }
    } else if text.is_some() {
        // The burned-in caption is cosmetic. Retry the picture without it
        // before giving up, and report which picture was really produced.
        match run_encoder(&encoder, directory, planned, None) {
            Ok(retry) if retry.status.success() => "solid_color",
            Ok(retry) => return EncoderState::Degraded { reason: "encoder_failed", detail: Some(stderr_tail(&retry.stderr)) },
            Err(error) => return EncoderState::Degraded { reason: "encoder_failed", detail: Some(error.to_string()) },
        }
    } else {
        return EncoderState::Degraded { reason: "encoder_failed", detail: Some(stderr_tail(&first.stderr)) };
    };
    if picture == "solid_color" {
        remove_captions(directory, planned);
    }
    // An independent decoder is the judge, and it has to be a decoder that
    // really looked at the file. Anything it cannot read is a failure, so the
    // file goes away instead of being reported as a success.
    let probe = match probe_video(&program(PROBE_ENV, "ffprobe"), &directory.join("final.mp4")) {
        Probed::Reported(probe) if probe.video_streams > 0 && probe.audio_streams > 0 => Some(probe),
        Probed::Reported(probe) => {
            let _ = std::fs::remove_file(directory.join("final.mp4"));
            return EncoderState::Degraded {
                reason: "verification_failed",
                detail: Some(format!("解码器只看到 {} 条视频流与 {} 条音频流", probe.video_streams, probe.audio_streams)),
            };
        }
        Probed::Unreadable => {
            let _ = std::fs::remove_file(directory.join("final.mp4"));
            return EncoderState::Degraded {
                reason: "verification_failed",
                detail: Some("解码器读不出刚写出的文件".to_owned()),
            };
        }
        Probed::Unavailable => None,
    };
    EncoderState::Produced(Encoded { picture, tool: encoder.to_string_lossy().into_owned(), probe })
}

fn probe_json(probe: &Probe) -> Value {
    json!({
        "container": probe.container,
        "duration_ms": probe.duration_ms,
        "video_streams": probe.video_streams,
        "audio_streams": probe.audio_streams,
        "subtitle_streams": probe.subtitle_streams,
        "codecs": probe.codecs,
    })
}

fn encoder_record(state: &EncoderState) -> Value {
    match state {
        EncoderState::Produced(encoded) => json!({
            "produced": true,
            "reason": Value::Null,
            "detail": Value::Null,
            "tool": encoded.tool,
            "picture": encoded.picture,
            "probe": encoded.probe.as_ref().map(probe_json),
            "encoded_at": now(),
        }),
        EncoderState::Degraded { reason, detail } => json!({
            "produced": false,
            "reason": reason,
            "detail": detail,
            "tool": "ffmpeg",
            "picture": Value::Null,
            "probe": Value::Null,
            "encoded_at": now(),
        }),
    }
}

/// The encoder part of every response. `playable` is true only when an
/// independent decoder saw both a picture track and an audio track.
fn encoder_view(directory: &FsPath) -> Value {
    let recorded = std::fs::read_to_string(directory.join("encode.json")).ok().and_then(|text| serde_json::from_str::<Value>(&text).ok());
    let recorded_str = |key: &str| recorded.as_ref().and_then(|value| value[key].as_str()).map(str::to_owned);
    let probe = recorded.as_ref().map(|value| value["probe"].clone()).filter(Value::is_object);
    let Ok(bytes) = std::fs::read(directory.join("final.mp4")) else {
        let reason = match recorded.as_ref().is_some_and(|value| value["produced"] == true) {
            true => "artifact_missing".to_owned(),
            false => recorded_str("reason").unwrap_or_else(|| "not_attempted".to_owned()),
        };
        return json!({
            "state": "degraded",
            "tool": recorded_str("tool").unwrap_or_else(|| "ffmpeg".to_owned()),
            "reason": reason,
            "detail": recorded_str("detail"),
            "picture": Value::Null,
            "playable": false,
            "decoder_verified": false,
            "video_sha256": Value::Null,
            "video_bytes": 0,
            "probe": Value::Null,
        });
    };
    let verified = probe.as_ref().is_some_and(|probe| probe["video_streams"].as_u64().unwrap_or(0) > 0 && probe["audio_streams"].as_u64().unwrap_or(0) > 0);
    json!({
        "state": if verified { "ready" } else { "unverified" },
        "tool": recorded_str("tool").unwrap_or_else(|| "ffmpeg".to_owned()),
        "reason": if verified { Value::Null } else { json!("decoder_missing") },
        "detail": if verified { Value::Null } else { json!("文件已写出，但没有独立解码器确认过它；因此不声称可播放") },
        "picture": recorded_str("picture"),
        "playable": verified,
        "decoder_verified": verified,
        "decoder": probe.is_some().then_some("ffprobe"),
        "video_sha256": digest(&bytes),
        "video_bytes": bytes.len(),
        "probe": probe,
    })
}

/// The shared shape of a scene row as it is stored.
struct SceneRow {
    position: i64,
    narration: String,
    subtitle: String,
    slide_text: String,
    segment_sha256: String,
    built_at: String,
}

fn rows_for(db: &rusqlite::Connection, render_id: &str) -> Result<Vec<SceneRow>> {
    let mut stmt = db.prepare("SELECT position, narration, subtitle, slide_text, segment_sha256, built_at FROM video_scenes WHERE render_id=?1 ORDER BY position")?;
    let rows = stmt.query_map([render_id], |row| {
        Ok(SceneRow {
            position: row.get(0)?,
            narration: row.get(1)?,
            subtitle: row.get(2)?,
            slide_text: row.get(3)?,
            segment_sha256: row.get(4)?,
            built_at: row.get(5)?,
        })
    })?.collect::<std::result::Result<Vec<_>, _>>()?;
    Ok(rows)
}

/// Rebuilds the whole view, re-measuring every scene from the narration bytes
/// kept in the render directory. Nothing here is cached, so a reported
/// duration can never drift away from the audio it describes.
fn load_video(state: &AppState, db: &rusqlite::Connection, render_id: &str, rebuilt: &[i64]) -> Result<Value> {
    let (deck_id, final_sha): (String, String) = db.query_row(
        "SELECT deck_id, final_sha256 FROM video_renders WHERE id=?1",
        [render_id],
        |row| Ok((row.get(0)?, row.get(1)?)),
    ).optional()?.ok_or_else(|| ApiError::missing("视频"))?;
    let directory = video_dir(state, render_id);
    let mut cursor = 0u32;
    let mut measured = 0i64;
    let mut estimated = 0i64;
    let mut scenes = Vec::new();
    for row in rows_for(db, render_id)? {
        let narration = stored_narration(&directory, row.position);
        let duration_ms = narration.duration_ms();
        let start_ms = cursor;
        cursor = cursor.checked_add(duration_ms).ok_or_else(|| ApiError::validation("分场时长超出限制"))?;
        match narration.source() {
            DurationSource::NarrationAudio => measured += 1,
            DurationSource::Estimated => estimated += 1,
        }
        let mut scene = json!({
            "position": row.position,
            "narration": row.narration,
            "subtitle": row.subtitle,
            "segment_sha256": row.segment_sha256,
            "built_at": row.built_at,
            "rebuilt": rebuilt.contains(&row.position),
            "start_ms": start_ms,
            "end_ms": cursor,
            "duration_ms": duration_ms,
            "duration_source": narration.source().as_str(),
            "duration_note": narration.note.as_str(),
        });
        if let Some(measured_ms) = narration.duration_ms {
            scene["narration_audio_ms"] = json!(measured_ms);
        }
        if let Some(ext) = narration.ext {
            scene["narration_audio_ext"] = json!(ext);
        }
        scenes.push(scene);
    }
    Ok(json!({
        "id": render_id,
        "deck_id": deck_id,
        "final_sha256": final_sha,
        "duration_ms": cursor,
        "duration_source": timeline_source(measured, estimated),
        "measured_scenes": measured,
        "estimated_scenes": estimated,
        // The external encoder's own state, so the UI can explain the absence
        // of a video instead of leaving the person guessing.
        "encoder": encoder_view(&directory),
        "scenes": scenes,
    }))
}

/// `narration_audio` only when every scene was measured: a partially measured
/// timeline must not be summarised as if it were all real.
fn timeline_source(measured: i64, estimated: i64) -> &'static str {
    if estimated == 0 {
        DurationSource::NarrationAudio.as_str()
    } else if measured == 0 {
        DurationSource::Estimated.as_str()
    } else {
        "mixed"
    }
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
            narration_input: match requested_narration(input) {
                Some(key) => NarrationInput::Staged(key.to_owned()),
                None => NarrationInput::Drop,
            },
        })
    }).collect()
}

/// Copies a supplied narration beside the segment, or removes a copy that no
/// longer belongs to the scene. The kept bytes are what every later read
/// measures, so the stored timeline stays re-derivable.
fn store_narration(directory: &FsPath, planned: &Planned) -> Result<()> {
    match &planned.draft.narration_input {
        NarrationInput::Staged(_) => {
            if let (Some(ext), Some(bytes)) = (planned.narration.ext, planned.narration.bytes.as_ref()) {
                write_file(&directory.join(format!("narration-{}.{ext}", planned.draft.position)), bytes)?;
                remove_narration(directory, planned.draft.position, Some(ext));
            }
        }
        NarrationInput::Drop => remove_narration(directory, planned.draft.position, None),
        NarrationInput::Keep => {}
    }
    Ok(())
}

fn remove_narration(directory: &FsPath, position: i64, keep: Option<&str>) {
    for ext in NARRATION_EXTENSIONS.iter().filter(|candidate| Some(**candidate) != keep) {
        let path = directory.join(format!("narration-{position}.{ext}"));
        if path.exists() {
            let _ = std::fs::remove_file(path);
        }
    }
}

fn publish(state: &AppState, db: &rusqlite::Connection, render_id: &str, deck_id: &str, notebook_id: &str, drafts: Vec<SceneDraft>, previous: &[(i64, String)]) -> Result<Value> {
    let directory = video_dir(state, render_id);
    let planned = plan_scenes(state, &directory, drafts)?;
    let mut rebuilt = Vec::new();
    db.execute(
        "INSERT INTO video_renders(id, deck_id, notebook_id, final_sha256, created_at, updated_at) VALUES(?1,?2,?3,'',?4,?4)
         ON CONFLICT(id) DO NOTHING",
        params![render_id, deck_id, notebook_id, now()],
    )?;
    for scene in &planned {
        store_narration(&directory, scene)?;
        let bytes = segment_bytes(scene);
        let sha = digest(&bytes);
        let prior = previous.iter().find(|(position, _)| *position == scene.draft.position);
        if prior.is_some_and(|(_, old)| old == &sha) {
            continue;
        }
        write_file(&directory.join(format!("scene-{}.pkg", scene.draft.position)), &bytes)?;
        decode_package(&bytes)?;
        rebuilt.push(scene.draft.position);
        db.execute(
            "INSERT INTO video_scenes(render_id, position, narration, subtitle, slide_text, segment_sha256, built_at) VALUES(?1,?2,?3,?4,?5,?6,?7)
             ON CONFLICT(render_id, position) DO UPDATE SET narration=excluded.narration, subtitle=excluded.subtitle, slide_text=excluded.slide_text, segment_sha256=excluded.segment_sha256, built_at=excluded.built_at",
            params![render_id, scene.draft.position, scene.draft.narration, scene.draft.subtitle, scene.draft.slide_text, sha, now()],
        )?;
    }
    let packaged = final_bytes(&planned);
    let decoded = decode_package(&packaged)?;
    let final_sha = digest(&packaged);
    // The sidecars carry the same caption text the container does, so an
    // external parser and the package can never disagree.
    write_file(&directory.join("final.vtt"), decoded.vtt.as_bytes())?;
    write_file(&directory.join("final.srt"), srt(&decoded.cues).as_bytes())?;
    // The storyboard package is not a video, so it is not named `.mp4`. The
    // only `.mp4` in this directory is what the external encoder wrote.
    write_file(&directory.join("storyboard.pkg"), &packaged)?;
    let encoded = encode_video(&directory, &planned);
    write_file(&directory.join("encode.json"), &serde_json::to_vec(&encoder_record(&encoded))?)?;
    db.execute("UPDATE video_renders SET final_sha256=?2, updated_at=?3 WHERE id=?1", params![render_id, final_sha, now()])?;
    load_video(state, db, render_id, &rebuilt)
}

async fn create_video(State(state): State<AppState>, Path(deck_id): Path<String>, Json(body): Json<CreateBody>) -> Result<Json<Value>> {
    let files = state.clone();
    let detail = state.db(move |db| {
        let tx = db.transaction()?;
        let notebook_id: String = tx.query_row("SELECT notebook_id FROM slide_decks WHERE id=?1", [&deck_id], |row| row.get(0))
            .optional()?.ok_or_else(|| ApiError::missing("幻灯片"))?;
        let scenes = drafts_from_deck(&tx, &deck_id, &body.scenes)?;
        let render_id = id();
        let detail = publish(&files, &tx, &render_id, &deck_id, &notebook_id, scenes, &[])?;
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
        let existing = rows_for(&tx, &render_id)?;
        if !existing.iter().any(|row| row.position == position) {
            return Err(ApiError::missing("视频场景"));
        }
        let previous = existing.iter().map(|row| (row.position, row.segment_sha256.clone())).collect::<Vec<_>>();
        let narration = body.narration.trim().to_owned();
        let subtitle = body.subtitle.trim().to_owned();
        let drafts = existing.into_iter().map(|row| {
            let narrating = row.position == position;
            // Narration audio belongs to the words it was spoken for. Keeping
            // it after the line changed would report a real duration for the
            // wrong sentence, so the copy is dropped and the scene degrades.
            let narration_input = match (narrating, requested_narration(&body)) {
                (true, Some(key)) => NarrationInput::Staged(key.to_owned()),
                (true, None) if narration == row.narration => NarrationInput::Keep,
                (true, None) => NarrationInput::Drop,
                (false, _) => NarrationInput::Keep,
            };
            SceneDraft {
                position: row.position,
                narration: if narrating { narration.clone() } else { row.narration },
                subtitle: if narrating { subtitle.clone() } else { row.subtitle },
                slide_text: row.slide_text,
                narration_input,
            }
        }).collect::<Vec<_>>();
        let notebook_id: String = tx.query_row("SELECT notebook_id FROM video_renders WHERE id=?1", [&render_id], |row| row.get(0))?;
        let detail = publish(&files, &tx, &render_id, &deck_id, &notebook_id, drafts, &previous)?;
        tx.commit()?;
        Ok(detail)
    }).await?;
    Ok(Json(detail))
}

async fn video_detail(State(state): State<AppState>, Path(id): Path<String>) -> Result<Json<Value>> {
    let view = state.clone();
    Ok(Json(state.db(move |db| load_video(&view, db, &id, &[])).await?))
}

async fn video_package(State(state): State<AppState>, Path(id): Path<String>) -> Result<Json<Value>> {
    let directory = video_dir(&state, &id);
    let bytes = std::fs::read(directory.join("storyboard.pkg")).map_err(|_| ApiError::missing("视频"))?;
    let decoded = decode_package(&bytes)?;
    let sidecar = std::fs::read_to_string(directory.join("final.vtt")).map_err(|_| ApiError::missing("视频字幕"))?;
    if sidecar != decoded.vtt {
        return Err(ApiError::internal("外挂字幕与封装内的字幕不一致"));
    }
    let view = state.clone();
    let detail = state.db(move |db| load_video(&view, db, &id, &[])).await?;
    let scenes = detail["scenes"].as_array().cloned().unwrap_or_default();
    let timeline = scenes.iter().map(|scene| json!({
        "position": scene["position"],
        "start_ms": scene["start_ms"],
        "end_ms": scene["end_ms"],
        "duration_ms": scene["duration_ms"],
        "duration_source": scene["duration_source"],
        "duration_note": scene["duration_note"],
        "narration_audio_ms": scene["narration_audio_ms"],
    })).collect::<Vec<_>>();
    let encoder = encoder_view(&directory);
    Ok(Json(json!({
        // Named after what is inside it, so nothing has to be inferred: the
        // storyboard preview has no streams to decode, and the video group is
        // present only when an encoder really produced one.
        "media": if encoder["playable"] == true { "playable_video" } else { "storyboard_preview" },
        "storyboard": {
            "base64": BASE64.encode(&bytes),
            "container_shape": CONTAINER_SHAPE,
            "container_parsed_by": CONTAINER_PARSED_BY,
            "decoder_verified": false,
            "playable": false,
            "video_streams": 0,
            "audio_streams": 0,
            "text_samples": decoded.samples.len(),
        },
        "video": encoder,
        "video_base64": encoder["playable"].as_bool().filter(|playable| *playable)
            .and_then(|_| std::fs::read(directory.join("final.mp4")).ok())
            .map(|bytes| BASE64.encode(bytes)),
        "duration_ms": decoded.duration_ms,
        "duration_source": detail["duration_source"],
        "measured_scenes": detail["measured_scenes"],
        "estimated_scenes": detail["estimated_scenes"],
        "subtitles": decoded.cues.iter().map(|cue| cue.text.clone()).collect::<Vec<_>>(),
        "vtt": decoded.vtt,
        "timeline": timeline,
    })))
}

#[cfg(test)]
mod tests {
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
}
