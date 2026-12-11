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
//! The video keeps the same property, and it takes more than one file to do it.
//! Every scene is encoded on its own into a self-contained clip whose **name
//! carries the hash of everything that decides its bytes**, so a scene nobody
//! touched finds its clip already on disk and is never handed to the encoder
//! again; `final.mp4` is then only a join of those clips, with the subtitle
//! track remuxed on. What decides whether that join is trustworthy is not this
//! module: an independent decoder has to see a picture track and a sound track,
//! decode them, and measure the length the scenes were built from. A join it
//! will not confirm is thrown away and the whole film is encoded in one pass
//! instead, which is reported for what it is — and if there is no decoder on
//! the machine to ask, the join is not attempted at all.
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

pub(crate) mod shorts;
pub(crate) mod cinematic;
mod quantities;

use crate::{ApiError, AppState, Result, id, now, providers};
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
        .route("/api/videos/{id}/media", get(video_media))
        .route("/api/videos/{id}/subtitles", get(video_subtitles))
        .route("/api/videos/{id}/scenes/{position}", axum::routing::patch(replace_scene))
        .merge(shorts::routes())
        .merge(cinematic::routes())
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

/// v46 → v47. The explainer audit for a render: which reviewed outline page
/// each scene was written for (with that page's hash and the numbers and
/// evidence it rests on), and the duration check the encoder's own decoder
/// reported for the finished film. Two new tables only; an existing render
/// simply has no audit rows and reports no check.
pub(crate) fn migrate_explainer(tx: &rusqlite::Connection) -> Result<()> {
    tx.execute_batch(
        "CREATE TABLE IF NOT EXISTS explainer_scenes(
            render_id TEXT NOT NULL REFERENCES video_renders(id) ON DELETE CASCADE,
            position INTEGER NOT NULL,
            page_id TEXT NOT NULL,
            page_hash TEXT,
            review_state TEXT NOT NULL,
            evidence_json TEXT NOT NULL,
            updated_at TEXT NOT NULL,
            PRIMARY KEY(render_id, position)
         );
         CREATE TABLE IF NOT EXISTS explainer_videos(
            render_id TEXT PRIMARY KEY REFERENCES video_renders(id) ON DELETE CASCADE,
            deck_id TEXT NOT NULL REFERENCES slide_decks(id) ON DELETE CASCADE,
            duration_check_json TEXT,
            vtt_sha256 TEXT,
            srt_sha256 TEXT,
            updated_at TEXT NOT NULL
         );
         UPDATE schema_meta SET version=47;",
    )?;
    Ok(())
}

/// Only the desktop stages narration audio, as a bare `uuid.wav` / `uuid.mp3`
/// key. A user file path or a name with a separator is never accepted.
/// `workspace_backup` reads `NARRATION_EXTENSIONS` and `MAX_NARRATION_BYTES`
/// instead of keeping a copy of them: a scene's stored copy holds the same bytes
/// this module accepted, so it can never be bigger than what the key allowed.
pub(crate) const NARRATION_STAGING: &str = "narration-staging";
pub(crate) const NARRATION_EXTENSIONS: [&str; 2] = ["wav", "mp3"];
/// Mirrors the import staging ceiling.
pub(crate) const MAX_NARRATION_BYTES: u64 = 50 * 1024 * 1024;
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
/// Set to `full_reencode` to skip the per-scene join on a machine whose clips
/// will not stitch. T15-C names the risk this exists for: a join can be refused
/// by a codec's own sequence headers, and whoever hits that needs a way out
/// that is not editing the source. The report says when this was used.
const STRATEGY_ENV: &str = "ON_VIDEO_STRATEGY";
/// Where a render keeps its per-scene clips, and the join list handed to the
/// encoder. A clip's name carries the hash of its inputs. `workspace_backup`
/// reads both names rather than keeping a second copy of them.
pub(crate) const CLIP_DIR: &str = "clips";
pub(crate) const CLIP_LIST: &str = "concat.txt";
/// The container under the workspace's `assets` that holds one directory per
/// render, each named by the render's own id. A backup scans `assets/videos`
/// itself rather than the flat `assets/<uuid>.<ext>` shape.
pub(crate) const RENDER_DIR: &str = "videos";
const FRAME_RATE: u32 = 30;
const FRAME_WIDTH: u32 = 1280;
const FRAME_HEIGHT: u32 = 720;
/// A decoded length has to land within this much of the sum the scenes were
/// built from, plus half a video frame per scene: every scene's picture is
/// rounded to a whole number of frames, so one scene can be half a frame off
/// and a sum of scenes can carry that. Written down on purpose — the gate
/// either passes this or the file is refused, and no report is allowed to say
/// "close enough".
const BASE_DURATION_TOLERANCE_MS: u32 = 100;
const HALF_FRAME_MS: u32 = 17;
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
    /// Speak each scene's narration with the configured speech provider before
    /// rendering. Off by default: nothing is sent anywhere unless asked.
    #[serde(default)]
    speak: bool,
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
    /// The outline page this scene was written for: which reviewed page, its
    /// content hash at build time, and the numbers/evidence the page rests on.
    /// The video itself is unchanged by this; it is what makes a scene's claim
    /// auditable afterwards.
    audit: SceneAudit,
}

struct SceneAudit {
    page_id: String,
    page_hash: Option<String>,
    review: String,
    evidence: Value,
}

impl SceneAudit {
    /// The audit a page contributes, or an empty one for a scene whose page
    /// cannot be found (which must never be reported as a reviewed basis).
    fn from_page(page: Option<&Value>) -> Self {
        let Some(page) = page else {
            return Self { page_id: String::new(), page_hash: None, review: "unknown".to_owned(), evidence: json!({"numbers": [], "evidence": []}) };
        };
        let outline = &page["outline"];
        let numbers = outline["numbers"].as_array().cloned().unwrap_or_default();
        let evidence = outline["evidence"].as_array().cloned().unwrap_or_default();
        Self {
            page_id: page["id"].as_str().unwrap_or_default().to_owned(),
            page_hash: page["content_hash"].as_str().map(str::to_owned),
            review: page["review_state"].as_str().unwrap_or("ready").to_owned(),
            evidence: json!({ "numbers": numbers, "evidence": evidence }),
        }
    }
}

/// The pages whose numbers changed since the render was approved. A video is
/// an outline read aloud, so a page that says one thing while the table says
/// another cannot be recorded as reviewed: the build is refused until the page
/// is checked, exactly like the deck itself refuses to pretend.
fn pending_pages(pages: &[Value]) -> Vec<i64> {
    pages
        .iter()
        .filter(|page| page["review_state"].as_str() == Some("needs_review"))
        .map(|page| page["position"].as_i64().unwrap_or_default())
        .collect()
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
    state.assets.join(RENDER_DIR).join(render_id)
}

fn narration_staging_dir(state: &AppState) -> PathBuf {
    state.assets.join(RENDER_DIR).join(NARRATION_STAGING)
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
    strategy: Strategy,
    /// Why the per-scene join was not used, when it was not used. `None` means
    /// the join is what produced the file.
    fallback: Option<Fallback>,
    /// The clips the join was made of. Empty on the whole-film path.
    clips: Vec<Clip>,
    /// The decoder's verdict, or `None` when there was no decoder to ask.
    verification: Option<Verification>,
}

/// How a render's `final.mp4` was produced. This is reported, never guessed
/// from the file: the two paths make different promises about what a scene
/// edit costs.
#[derive(Clone, Copy, PartialEq, Eq)]
enum Strategy {
    /// Each scene encoded on its own, then joined without re-encoding.
    PerSceneConcat,
    /// The whole timeline encoded in a single pass.
    FullReencode,
}

impl Strategy {
    fn as_str(self) -> &'static str {
        match self {
            Self::PerSceneConcat => "per_scene_concat",
            Self::FullReencode => "full_reencode",
        }
    }
}

/// Why the whole-film path was taken instead of the join.
struct Fallback {
    reason: &'static str,
    detail: Option<String>,
}

/// One scene's own encoded clip, and how it got here.
struct Clip {
    position: i64,
    /// The file name inside [`CLIP_DIR`], which carries the hash of the inputs.
    file: String,
    /// The hash of the bytes that are really in that file.
    sha256: String,
    bytes: u64,
    /// True when this render found the clip already there and did not encode.
    reused: bool,
}

/// What an independent decoder said about the file that was just written. A
/// `Probe` on its own is not this: the picture and the sound are decoded, and
/// the length is compared with the length the scenes were built from.
struct Verification {
    probe: Probe,
    decoded_frames: u64,
    expected_ms: u32,
    tolerance_ms: u32,
}

/// The answer to "is this file really a video". A tool that cannot be run
/// leaves the question open rather than answering it.
enum Verified {
    Confirmed(Verification),
    /// No decoder on this machine could be asked.
    Unavailable,
    /// A decoder was asked and would not confirm the file.
    Refused(String),
}

/// A reason to stop encoding, kept in the shape the report needs.
enum EncoderFailure {
    /// The program is not on this machine at all.
    Missing(String),
    /// The program exists but could not be started.
    Unavailable(String),
    /// The program ran and would not produce the file.
    Refused(String),
}

impl EncoderFailure {
    fn state(self) -> EncoderState {
        match self {
            Self::Missing(name) => EncoderState::Degraded {
                reason: "encoder_missing",
                detail: Some(format!("{name} 不在 PATH 上；可用 {ENCODER_ENV} 指定它的位置")),
            },
            Self::Unavailable(detail) => EncoderState::Degraded { reason: "encoder_unavailable", detail: Some(detail) },
            Self::Refused(detail) => EncoderState::Degraded { reason: "encoder_failed", detail: Some(detail) },
        }
    }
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
fn encode_video(directory: &FsPath, planned: &[Planned], recorded: Option<&Value>) -> EncoderState {
    let state = encode_attempt(directory, planned, recorded);
    if !matches!(state, EncoderState::Produced(_)) {
        // Demote the record *before* the film goes. The other order has a window
        // that a killed process steps into: file gone, record still claiming a
        // film. That state cannot be exported at all (workspace_backup requires
        // the film whenever the record claims one) and the claim is false by then.
        if let Ok(bytes) = serde_json::to_vec(&encoder_record(directory, &state)) {
            let _ = write_file(&directory.join("encode.json"), &bytes);
        }
        let _ = std::fs::remove_file(directory.join("final.mp4"));
    }
    state
}

/// The tolerance a decoded length is held to, named after what it is made of
/// so a failure can say which numbers disagreed instead of "too short".
fn duration_tolerance_ms(scenes: usize) -> u32 {
    BASE_DURATION_TOLERANCE_MS + HALF_FRAME_MS * scenes as u32
}

/// The person's escape hatch. Only the whole-film path can be asked for; a
/// value that asks for anything else is ignored rather than guessed at.
fn strategy_override() -> Option<Strategy> {
    match std::env::var(STRATEGY_ENV).ok()?.trim().to_ascii_lowercase().as_str() {
        "full_reencode" => Some(Strategy::FullReencode),
        _ => None,
    }
}

/// Whether a program is on this machine at all. Asking before any work starts
/// is what lets a render choose the path it can actually verify here.
fn tool_present(tool: &std::ffi::OsStr) -> bool {
    std::process::Command::new(tool).arg("-version").output().is_ok_and(|output| output.status.success())
}

/// Everything that decides a clip's bytes, hashed. The name is the key: a
/// scene whose key did not change already has its clip on disk and is never
/// handed to the encoder again. `font` is what the caption is drawn with, or
/// `"none"` for a plain background, so a machine that gains or loses a font
/// does not silently keep pictures drawn the other way.
fn clip_key(scene: &Planned, narration_sha256: &str, font: &str) -> String {
    let material = format!(
        "on-scene-clip-v1\nposition={}\nduration_ms={}\nsubtitle={}\nfont={}\nnarration_sha256={}",
        scene.draft.position,
        scene.narration.duration_ms(),
        scene.draft.subtitle,
        font,
        narration_sha256,
    );
    digest(material.as_bytes())[..16].to_owned()
}

/// The narration bytes a scene's clip will carry, digested. Read back from the
/// copy kept beside the segment, so what decides the clip is the audio that
/// exists rather than a number this module remembers.
fn narration_digest(directory: &FsPath, position: i64) -> Option<String> {
    let (_, path) = narration_path(directory, position)?;
    std::fs::read(path).ok().map(|bytes| digest(&bytes))
}

fn clip_path(directory: &FsPath, clip: &Clip) -> PathBuf {
    directory.join(CLIP_DIR).join(&clip.file)
}

/// The clip this scene already has, or `None` when it has to be encoded again.
/// The file name is a claim about the inputs and the previous record is a claim
/// about the bytes; neither is believed until the file has been read and the
/// two agree, so a half-written or edited clip is rebuilt instead of being
/// stitched into the final video.
fn existing_clip(directory: &FsPath, scene: &Planned, file: &str, recorded: Option<&Value>) -> Option<Clip> {
    let path = directory.join(CLIP_DIR).join(file);
    let metadata = std::fs::symlink_metadata(&path).ok()?;
    if !metadata.file_type().is_file() || metadata.len() == 0 {
        return None;
    }
    let sha256 = digest(&std::fs::read(&path).ok()?);
    let expected = recorded?
        .get("clips")?.as_array()?
        .iter().find(|clip| clip["file"] == file)?
        ["sha256"].as_str()?;
    if expected != sha256 {
        return None;
    }
    Some(Clip { position: scene.draft.position, file: file.to_owned(), sha256, bytes: metadata.len(), reused: true })
}

/// Removes the clips for one scene whose name is no longer this scene's. They
/// describe a timeline this render no longer has, and keeping them would let
/// the directory grow by one clip per edit, forever.
fn prune_position_clips(clips: &FsPath, position: i64, keep: &str) {
    let Ok(entries) = std::fs::read_dir(clips) else { return };
    let prefix = format!("scene-{position}-");
    for entry in entries.flatten() {
        let name = entry.file_name().to_string_lossy().into_owned();
        if name != keep && name.starts_with(&prefix) && name.ends_with(".mp4") {
            let _ = std::fs::remove_file(entry.path());
        }
    }
}

/// One attempt at one scene's clip. The picture and that scene's own narration
/// are the whole input, so the clip is self-contained and can be joined to any
/// other clip built the same way. Every clip carries the same codec settings
/// for exactly that reason.
fn run_clip_encoder(
    encoder: &std::ffi::OsStr,
    directory: &FsPath,
    scene: &Planned,
    index: usize,
    caption: Option<(&str, &str)>,
    target: &FsPath,
) -> std::io::Result<std::process::Output> {
    let (_, narration) = narration_path(directory, scene.draft.position).ok_or_else(|| std::io::Error::other("narration audio is missing"))?;
    let seconds = format!("{:.3}", f64::from(scene.narration.duration_ms()) / 1_000.0);
    let mut command = std::process::Command::new(encoder);
    command.arg("-hide_banner").arg("-v").arg("error").arg("-y");
    command.arg("-f").arg("lavfi").arg("-t").arg(&seconds).arg("-i")
        .arg(format!("color=c={}:s={FRAME_WIDTH}x{FRAME_HEIGHT}:r={FRAME_RATE}", SCENE_COLORS[index % SCENE_COLORS.len()]));
    command.arg("-i").arg(&narration);
    let mut chain = String::from("[0:v]");
    if let Some((font, value)) = caption {
        chain.push_str(&format!("drawtext=fontfile={font}:textfile={value}:expansion=none:fontcolor=white:fontsize=44:line_spacing=14:x=(w-text_w)/2:y=(h-text_h)/2,"));
    }
    chain.push_str("format=yuv420p[v];[1:a]aresample=48000,aformat=channel_layouts=mono[a]");
    command.arg("-filter_complex").arg(chain);
    command.arg("-map").arg("[v]").arg("-map").arg("[a]");
    // Cut at the scene's measured length: a clip may not be longer than the
    // narration it was built from, or every later scene would drift.
    command.arg("-t").arg(&seconds);
    command.args(["-c:v", "libx264", "-preset", "veryfast", "-crf", "20", "-pix_fmt", "yuv420p"]);
    command.args(["-c:a", "aac", "-b:a", "128k", "-ar", "48000", "-ac", "1"]);
    command.arg("-movflags").arg("+faststart");
    command.arg(target);
    command.output()
}

/// One pass over the scenes with one picture: reuse the clip a scene already
/// has, encode the clip it does not.
fn clip_pass(
    encoder: &std::ffi::OsStr,
    directory: &FsPath,
    planned: &[Planned],
    caption: Option<&(String, Vec<String>)>,
    recorded: Option<&Value>,
) -> std::result::Result<Vec<Clip>, EncoderFailure> {
    let clips = directory.join(CLIP_DIR);
    std::fs::create_dir_all(&clips).map_err(|error| EncoderFailure::Unavailable(error.to_string()))?;
    let mut written = Vec::with_capacity(planned.len());
    for (index, scene) in planned.iter().enumerate() {
        let narration = narration_digest(directory, scene.draft.position)
            .ok_or_else(|| EncoderFailure::Refused("旁白音频副本不可用，无法为该场编码".to_owned()))?;
        let (font, value) = match caption {
            Some((font, values)) => (font.as_str(), Some(values[index].as_str())),
            None => ("none", None),
        };
        let file = format!("scene-{}-{}.mp4", scene.draft.position, clip_key(scene, &narration, font));
        if let Some(clip) = existing_clip(directory, scene, &file, recorded) {
            written.push(clip);
            continue;
        }
        let target = clips.join(&file);
        let output = match run_clip_encoder(encoder, directory, scene, index, value.map(|value| (font, value)), &target) {
            Ok(output) => output,
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => return Err(EncoderFailure::Missing(encoder.to_string_lossy().into_owned())),
            Err(error) => return Err(EncoderFailure::Unavailable(error.to_string())),
        };
        if !output.status.success() {
            return Err(EncoderFailure::Refused(stderr_tail(&output.stderr)));
        }
        let bytes = std::fs::read(&target).map_err(|error| EncoderFailure::Refused(error.to_string()))?;
        if bytes.is_empty() {
            return Err(EncoderFailure::Refused("编码器写出的片段没有任何字节".to_owned()));
        }
        prune_position_clips(&clips, scene.draft.position, &file);
        written.push(Clip { position: scene.draft.position, file, sha256: digest(&bytes), bytes: bytes.len() as u64, reused: false });
    }
    Ok(written)
}

/// Writes every clip this render needs, and the picture that was really drawn.
/// The burned-in caption is cosmetic and the film is not, so a picture the
/// encoder refuses is retried once without it — and then every clip is drawn
/// the same way, because a film whose scenes carry different pictures would
/// have to be reported as something this module has no word for.
fn encode_clips(
    encoder: &std::ffi::OsStr,
    directory: &FsPath,
    planned: &[Planned],
    text: Option<&(String, Vec<String>)>,
    recorded: Option<&Value>,
) -> std::result::Result<(Vec<Clip>, &'static str), EncoderFailure> {
    if let Some(text) = text {
        match clip_pass(encoder, directory, planned, Some(text), recorded) {
            Ok(clips) => return Ok((clips, "subtitle_on_color")),
            Err(EncoderFailure::Refused(_)) => remove_captions(directory, planned),
            Err(failure) => return Err(failure),
        }
    }
    clip_pass(encoder, directory, planned, None, recorded).map(|clips| (clips, "solid_color"))
}

/// The join list, in the only format the concat demuxer reads. Separators
/// become forward slashes so the list never has to escape a backslash, and a
/// quote in the path is escaped the one way that format allows — a render
/// directory is allowed to be called anything.
fn concat_list(directory: &FsPath, clips: &[Clip]) -> String {
    let mut body = String::new();
    for clip in clips {
        let path = clip_path(directory, clip).to_string_lossy().replace('\\', "/").replace('\'', r"'\''");
        body.push_str(&format!("file '{path}'\n"));
    }
    body
}

/// Asks the encoder to join the clips without touching what is inside them, and
/// to add the caption track while it does. Only the subtitle is written here:
/// the picture and the sound are copied, which is the whole point of encoding
/// each scene on its own.
fn concat_clips(encoder: &std::ffi::OsStr, directory: &FsPath, clips: &[Clip]) -> std::io::Result<std::process::Output> {
    let list = directory.join(CLIP_DIR).join(CLIP_LIST);
    std::fs::write(&list, concat_list(directory, clips))?;
    let mut command = std::process::Command::new(encoder);
    command.arg("-hide_banner").arg("-v").arg("error").arg("-y");
    command.arg("-f").arg("concat").arg("-safe").arg("0").arg("-i").arg(&list);
    command.arg("-i").arg(directory.join("final.srt"));
    command.arg("-map").arg("0:v:0").arg("-map").arg("0:a:0").arg("-map").arg("1:0");
    command.args(["-c:v", "copy", "-c:a", "copy", "-c:s", "mov_text"]);
    command.arg("-movflags").arg("+faststart");
    command.arg(directory.join("final.mp4"));
    command.output()
}

/// `ffprobe -count_frames` decodes the whole picture stream to answer this, so
/// a non-zero answer is a decode that really happened rather than a header
/// claim. Anything unreadable counts as zero: the gate refuses rather than
/// assumes.
fn count_decoded_frames(probe: &std::ffi::OsStr, file: &FsPath) -> u64 {
    std::process::Command::new(probe)
        .args(["-v", "error", "-select_streams", "v:0", "-count_frames", "-show_entries", "stream=nb_read_frames", "-of", "csv=p=0"])
        .arg(file)
        .output()
        .ok()
        .filter(|output| output.status.success())
        .and_then(|output| String::from_utf8_lossy(&output.stdout).trim().parse::<u64>().ok())
        .unwrap_or(0)
}

/// The gate every produced file has to pass, whichever path produced it. An
/// exit code is not evidence — T15-B measured a container that `ffprobe` exits
/// 0 on and no player can open — so this asks for a picture track, a sound
/// track, a length that matches what the scenes were built from, and a decode
/// that really produced frames.
fn verify_final(probe_tool: &std::ffi::OsStr, encoder: &std::ffi::OsStr, file: &FsPath, expected_ms: u32, tolerance_ms: u32) -> Verified {
    let probe = match probe_video(probe_tool, file) {
        Probed::Unavailable => return Verified::Unavailable,
        Probed::Unreadable => return Verified::Refused("解码器读不出刚写出的文件".to_owned()),
        Probed::Reported(probe) => probe,
    };
    if probe.video_streams == 0 || probe.audio_streams == 0 {
        return Verified::Refused(format!("解码器只看到 {} 条视频流与 {} 条音频流", probe.video_streams, probe.audio_streams));
    }
    if probe.duration_ms.abs_diff(expected_ms) > tolerance_ms {
        return Verified::Refused(format!(
            "解码器量出的时长是 {} 毫秒，各场旁白合计 {} 毫秒，允许相差 {} 毫秒",
            probe.duration_ms, expected_ms, tolerance_ms
        ));
    }
    let decode = std::process::Command::new(encoder)
        .arg("-hide_banner").arg("-v").arg("error")
        .arg("-i").arg(file)
        .arg("-map").arg("0:v:0").arg("-map").arg("0:a:0")
        .arg("-f").arg("null").arg("-")
        .output();
    match decode {
        Ok(output) if output.status.success() => {}
        Ok(output) => return Verified::Refused(format!("独立解码失败：{}", stderr_tail(&output.stderr))),
        Err(error) => return Verified::Refused(format!("独立解码无法运行：{error}")),
    }
    let decoded_frames = count_decoded_frames(probe_tool, file);
    if decoded_frames == 0 {
        return Verified::Refused("独立解码一帧画面都没有解出来".to_owned());
    }
    Verified::Confirmed(Verification { probe, decoded_frames, expected_ms, tolerance_ms })
}

/// The whole timeline in a single pass, with the caption and then without it.
/// This path needs no join, so there is no join to verify — but the file it
/// writes is held to the same gate as any other. A file the gate refuses is
/// deleted: publishing something that looks like a film and is not one is
/// worse than publishing no film.
fn full_encode(
    encoder: &std::ffi::OsStr,
    probe_tool: &std::ffi::OsStr,
    directory: &FsPath,
    planned: &[Planned],
    text: Option<&(String, Vec<String>)>,
    expected_ms: u32,
    tolerance_ms: u32,
    fallback: Fallback,
) -> EncoderState {
    let final_path = directory.join("final.mp4");
    let first = match run_encoder(encoder, directory, planned, text) {
        Ok(output) => output,
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => {
            return EncoderFailure::Missing(encoder.to_string_lossy().into_owned()).state();
        }
        Err(error) => return EncoderFailure::Unavailable(error.to_string()).state(),
    };
    let picture = if first.status.success() {
        if text.is_some() { "subtitle_on_color" } else { "solid_color" }
    } else if text.is_some() {
        match run_encoder(encoder, directory, planned, None) {
            Ok(retry) if retry.status.success() => "solid_color",
            Ok(retry) => return EncoderFailure::Refused(stderr_tail(&retry.stderr)).state(),
            Err(error) => return EncoderFailure::Refused(error.to_string()).state(),
        }
    } else {
        return EncoderFailure::Refused(stderr_tail(&first.stderr)).state();
    };
    if picture == "solid_color" {
        remove_captions(directory, planned);
    }
    let verification = match verify_final(probe_tool, encoder, &final_path, expected_ms, tolerance_ms) {
        Verified::Confirmed(verification) => Some(verification),
        Verified::Refused(detail) => {
            let _ = std::fs::remove_file(&final_path);
            return EncoderState::Degraded { reason: "verification_failed", detail: Some(detail) };
        }
        // Written, but nobody on this machine could confirm it. Saying so is
        // the only honest report; the file is not called playable.
        Verified::Unavailable => None,
    };
    EncoderState::Produced(Encoded {
        picture,
        tool: encoder.to_string_lossy().into_owned(),
        strategy: Strategy::FullReencode,
        fallback: Some(fallback),
        clips: Vec::new(),
        verification,
    })
}

fn encode_attempt(directory: &FsPath, planned: &[Planned], recorded: Option<&Value>) -> EncoderState {
    if planned.iter().any(|scene| scene.narration.duration_ms.is_none()) {
        return EncoderState::Degraded {
            reason: "missing_narration_audio",
            detail: Some("至少一场没有可测量的旁白音频。没有真实音轨就只出分镜，不用静音冒充。".to_owned()),
        };
    }
    let encoder = program(ENCODER_ENV, "ffmpeg");
    let probe_tool = program(PROBE_ENV, "ffprobe");
    let expected_ms = planned.iter().map(|scene| scene.narration.duration_ms()).sum::<u32>();
    let tolerance_ms = duration_tolerance_ms(planned.len());
    let text = rendering_font().as_deref().and_then(|font| text_plan(directory, planned, font));
    let whole_film = |fallback: Fallback| full_encode(&encoder, &probe_tool, directory, planned, text.as_ref(), expected_ms, tolerance_ms, fallback);

    if strategy_override().is_some() {
        return whole_film(Fallback {
            reason: "forced_by_env",
            detail: Some(format!("{STRATEGY_ENV}=full_reencode：按设置跳过逐场拼接")),
        });
    }
    // A join nobody can check is not a join worth shipping: with no decoder to
    // ask about it, the path that needs no checking of a join is the honest one.
    if !tool_present(&probe_tool) {
        return whole_film(Fallback {
            reason: "decoder_missing",
            detail: Some(format!("{} 不在 PATH 上，无法核对拼接结果；可用 {PROBE_ENV} 指定它的位置", probe_tool.to_string_lossy())),
        });
    }
    let (clips, picture) = match encode_clips(&encoder, directory, planned, text.as_ref(), recorded) {
        Ok(clips) => clips,
        Err(failure) => return failure.state(),
    };
    if picture == "solid_color" {
        remove_captions(directory, planned);
    }
    let mut refused = match concat_clips(&encoder, directory, &clips) {
        Ok(output) if output.status.success() => None,
        Ok(output) => Some(format!("拼接失败：{}", stderr_tail(&output.stderr))),
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => {
            return EncoderFailure::Missing(encoder.to_string_lossy().into_owned()).state();
        }
        Err(error) => Some(format!("拼接无法运行：{error}")),
    };
    let mut verification = None;
    if refused.is_none() {
        match verify_final(&probe_tool, &encoder, &directory.join("final.mp4"), expected_ms, tolerance_ms) {
            Verified::Confirmed(confirmed) => verification = Some(confirmed),
            Verified::Refused(detail) => refused = Some(detail),
            // The tool answered a moment ago, so this is a race rather than a
            // missing decoder; either way the joined file is not confirmed.
            Verified::Unavailable => refused = Some("核对拼接结果时解码器不见了".to_owned()),
        }
    }
    if let Some(detail) = refused {
        // T15-C: correctness before saving time. The clips stay where they are
        // — they are still good — but the file they were joined into is
        // replaced by one encoded in a single pass, and the report says why.
        return whole_film(Fallback { reason: "concat_refused", detail: Some(detail) });
    }
    EncoderState::Produced(Encoded {
        picture,
        tool: encoder.to_string_lossy().into_owned(),
        strategy: Strategy::PerSceneConcat,
        fallback: None,
        clips,
        verification,
    })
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

fn clip_json(clip: &Clip) -> Value {
    json!({
        "position": clip.position,
        "file": clip.file,
        "sha256": clip.sha256,
        "bytes": clip.bytes,
        "reused": clip.reused,
    })
}

fn fallback_json(fallback: &Fallback) -> Value {
    json!({ "reason": fallback.reason, "detail": fallback.detail })
}

fn verification_json(verification: &Verification) -> Value {
    json!({
        "decoder": "ffprobe",
        "duration_ms": verification.probe.duration_ms,
        "expected_duration_ms": verification.expected_ms,
        "tolerance_ms": verification.tolerance_ms,
        "delta_ms": verification.probe.duration_ms.abs_diff(verification.expected_ms),
        "decoded_frames": verification.decoded_frames,
        "decoded_streams": true,
    })
}

fn encoder_record(directory: &FsPath, state: &EncoderState) -> Value {
    let mut record = match state {
        EncoderState::Produced(encoded) => json!({
            "produced": true,
            "reason": Value::Null,
            "detail": Value::Null,
            "tool": encoded.tool,
            "picture": encoded.picture,
            "strategy": encoded.strategy.as_str(),
            "fallback": encoded.fallback.as_ref().map(fallback_json),
            "clips": encoded.clips.iter().map(clip_json).collect::<Vec<_>>(),
            "verification": encoded.verification.as_ref().map(verification_json),
            "probe": encoded.verification.as_ref().map(|verification| probe_json(&verification.probe)),
            "encoded_at": now(),
        }),
        // Nothing was produced, so there is no strategy to claim and no clip to
        // point at: a render that failed must not read as one that chose a
        // cheaper path.
        EncoderState::Degraded { reason, detail } => json!({
            "produced": false,
            "reason": reason,
            "detail": detail,
            "tool": "ffmpeg",
            "picture": Value::Null,
            "strategy": Value::Null,
            "fallback": Value::Null,
            "clips": Vec::<Value>::new(),
            "verification": Value::Null,
            "probe": Value::Null,
            "encoded_at": now(),
        }),
    };
    // A verdict belongs to the bytes that were there when it was written, so the
    // record has to name them. Without this, a film truncated by an encoder that
    // was killed mid-write inherits the previous run's "ready": the record is the
    // old one, the file merely exists, and nothing compares the two.
    if matches!(state, EncoderState::Produced(_)) {
        if let Ok(bytes) = std::fs::read(directory.join("final.mp4")) {
            record["video_sha256"] = json!(digest(&bytes));
            record["video_bytes"] = json!(bytes.len());
        }
    }
    record
}

/// What the record says each clip is, checked against what is on disk. `bytes`,
/// `present` and `mtime_ms` come from the file rather than from the record: the
/// question this has to answer is whether the clip a scene did not change is
/// still the same file, and a remembered number cannot answer that.
fn clips_view(directory: &FsPath, recorded: Option<&Value>) -> Value {
    let entries = recorded.and_then(|record| record["clips"].as_array()).cloned().unwrap_or_default();
    Value::Array(entries.iter().map(|entry| {
        let file = entry["file"].as_str().unwrap_or_default();
        let metadata = std::fs::symlink_metadata(directory.join(CLIP_DIR).join(file)).ok()
            .filter(|metadata| metadata.file_type().is_file());
        json!({
            "position": entry["position"],
            "file": file,
            "sha256": entry["sha256"],
            "bytes": metadata.as_ref().map_or(0, |metadata| metadata.len()),
            "reused": entry["reused"],
            "present": metadata.is_some(),
            "mtime_ms": metadata.as_ref()
                .and_then(|metadata| metadata.modified().ok())
                .and_then(|time| time.duration_since(std::time::UNIX_EPOCH).ok())
                .map(|since| since.as_millis() as u64),
        })
    }).collect())
}

/// The encoder part of every response. `playable` is true only when an
/// independent decoder both saw a picture track and a sound track and, for
/// anything recorded since this module started decoding the picture itself,
/// decoded frames out of it.
fn encoder_view(directory: &FsPath) -> Value {
    let recorded = std::fs::read_to_string(directory.join("encode.json")).ok().and_then(|text| serde_json::from_str::<Value>(&text).ok());
    let recorded_str = |key: &str| recorded.as_ref().and_then(|value| value[key].as_str()).map(str::to_owned);
    let recorded_object = |key: &str| recorded.as_ref().map(|value| value[key].clone()).filter(Value::is_object);
    let streams_seen = recorded_object("probe").is_some_and(|probe| probe["video_streams"].as_u64().unwrap_or(0) > 0 && probe["audio_streams"].as_u64().unwrap_or(0) > 0);
    // A record written before this module decoded the picture carries no frame
    // count, and that run's stream verdict is all it ever had; it is reported
    // as what it was rather than quietly upgraded to more.
    let decoded = recorded_object("verification").map_or(true, |verification| verification["decoded_frames"].as_u64().unwrap_or(0) > 0);
    let verified = streams_seen && decoded;
    let bytes = std::fs::read(directory.join("final.mp4")).ok();
    // Everything the record says is about the bytes that were there when it was
    // written. Compare before believing any of it: a half-written film left by a
    // killed encoder would otherwise inherit the previous run's "ready", and the
    // whole point of the decoder cross-check is that it describes *this* file.
    let digest_recorded = recorded_str("video_sha256");
    let digest_on_disk = bytes.as_ref().map(|bytes| digest(bytes));
    let identified = match (digest_on_disk.as_deref(), digest_recorded.as_deref()) {
        (Some(actual), Some(recorded_digest)) => actual == recorded_digest,
        _ => false,
    };
    let claims_production = recorded.as_ref().is_some_and(|value| value["produced"] == true);
    let (state, reason, detail, playable) = match bytes.as_deref() {
        None => (
            "degraded",
            json!(if claims_production {
                "artifact_missing".to_owned()
            } else {
                recorded_str("reason").unwrap_or_else(|| "not_attempted".to_owned())
            }),
            recorded.as_ref().and_then(|value| value["detail"].as_str()).map(str::to_owned),
            false,
        ),
        // The record names a film and the bytes are not it: truncated, replaced,
        // or left over from something else. Nothing in the record applies.
        Some(_) if claims_production && digest_recorded.is_some() && !identified => (
            "degraded",
            json!("artifact_mismatch"),
            Some("目录里的影片与记录描述的字节不一致（摘要不同）：编码可能被中断或文件被替换，因此不声称可播放".to_owned()),
            false,
        ),
        // A record written before digests were recorded cannot tie its verdict to
        // this file. Reported as what it is rather than upgraded to "ready".
        Some(_) if claims_production && digest_recorded.is_none() => (
            "unverified",
            json!("artifact_unrecorded"),
            Some("记录早于摘要记录，无法确认这份文件就是被独立解码器核验过的那一份；因此不声称可播放".to_owned()),
            false,
        ),
        Some(_) if verified => ("ready", Value::Null, None, true),
        Some(_) => (
            "unverified",
            json!("decoder_missing"),
            Some("文件已写出，但没有独立解码器确认过它；因此不声称可播放".to_owned()),
            false,
        ),
    };
    let probe = if bytes.is_some() { recorded_object("probe").unwrap_or(Value::Null) } else { Value::Null };
    json!({
        "state": state,
        "tool": recorded_str("tool").unwrap_or_else(|| "ffmpeg".to_owned()),
        "reason": reason,
        "detail": detail,
        "picture": if bytes.is_some() { recorded.as_ref().map_or(Value::Null, |value| value["picture"].clone()) } else { Value::Null },
        "playable": playable,
        "decoder_verified": playable,
        "decoder": (!probe.is_null()).then_some("ffprobe"),
        "video_sha256": bytes.as_ref().map(|bytes| digest(bytes)),
        "video_bytes": bytes.as_ref().map_or(0, Vec::len),
        "probe": probe,
        // How the file was made, what a scene edit was allowed to cost, and
        // what the decoder really decoded.
        "strategy": recorded_str("strategy"),
        "fallback": recorded_object("fallback"),
        "verification": if bytes.is_some() { recorded_object("verification").unwrap_or(Value::Null) } else { Value::Null },
        "clips": clips_view(directory, recorded.as_ref()),
    })
}

/// Repairs a render whose record claims a film the directory does not have.
///
/// The write order in `encode_video` makes this state unreachable from now on,
/// but a workspace written before that could be in it, and the state is
/// self-defeating: the record claims a film that is gone, the view reports
/// `artifact_missing`, and `workspace_backup` refuses to export the whole
/// workspace because no file can answer the claim. Rewriting the record as the
/// degradation it already is keeps the reason visible and makes the workspace
/// exportable again.
///
/// Only the record is touched, only when the film is really missing, and only
/// when the record claims production; the clip list is carried over because those
/// files are still there and every reuse is re-verified against their bytes.
/// Running it twice changes nothing the second time.
pub fn reconcile_records(assets: &FsPath) -> usize {
    let Ok(entries) = std::fs::read_dir(assets.join(RENDER_DIR)) else { return 0 };
    let mut repaired = 0usize;
    for entry in entries.flatten() {
        if !entry.file_type().is_ok_and(|kind| kind.is_dir()) {
            continue;
        }
        let directory = entry.path();
        if directory.join("final.mp4").exists() {
            continue;
        }
        let record_path = directory.join("encode.json");
        let Ok(text) = std::fs::read_to_string(&record_path) else { continue };
        let Ok(record) = serde_json::from_str::<Value>(&text) else { continue };
        if record["produced"] != true {
            continue;
        }
        let repaired_record = json!({
            "produced": false,
            "reason": "artifact_missing",
            "detail": "记录声称产出过影片，但目录里没有这部影片：启动核对把记录降级为「缺失」，工作区因此可以再次备份，重新生成即可恢复",
            "tool": record["tool"].clone(),
            "picture": Value::Null,
            "strategy": Value::Null,
            "fallback": Value::Null,
            "clips": record["clips"].clone(),
            "verification": Value::Null,
            "probe": Value::Null,
            "encoded_at": record["encoded_at"].clone(),
            "repaired_at": now(),
        });
        if serde_json::to_vec(&repaired_record).is_ok_and(|bytes| std::fs::write(&record_path, bytes).is_ok()) {
            repaired += 1;
        }
    }
    repaired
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
    let audits = {
        let mut stmt = db.prepare("SELECT position, page_id, page_hash, review_state, evidence_json FROM explainer_scenes WHERE render_id=?1")?;
        stmt.query_map([render_id], |row| {
            Ok((row.get::<_, i64>(0)?, row.get::<_, String>(1)?, row.get::<_, Option<String>>(2)?, row.get::<_, String>(3)?, row.get::<_, String>(4)?))
        })?.collect::<std::result::Result<Vec<_>, _>>()?
    };
    let duration_check = db
        .query_row("SELECT duration_check_json FROM explainer_videos WHERE render_id=?1", [render_id], |row| row.get::<_, String>(0))
        .optional()?
        .and_then(|raw| serde_json::from_str::<Value>(&raw).ok());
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
            // The line the segment was actually built from, so a rebuild can be
            // checked against the page it and the audit both came from.
            "slide_text": row.slide_text,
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
        if let Some((_, page_id, page_hash, review, evidence)) = audits.iter().find(|(position, ..)| *position == row.position) {
            scene["page"] = json!({ "id": page_id, "content_hash": page_hash, "review_state": review });
            scene["evidence"] = serde_json::from_str::<Value>(evidence).unwrap_or_else(|_| json!({"numbers": [], "evidence": []}));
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
        // The decoder's duration verdict, in the encoder's own numbers.
        "duration_check": duration_check.unwrap_or(Value::Null),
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

/// The pages a narrated build will speak against, validated before any paid
/// call: the deck exists, the request covers every reviewed page, and no page is
/// waiting for a re-check. Shared by the pre-flight check and the publish
/// transaction so both use the same rules.
fn checked_pages(db: &rusqlite::Connection, deck_id: &str, scenes: usize) -> Result<Vec<Value>> {
    let deck = crate::slides::load_deck(db, deck_id)?;
    let pages = deck["pages"].as_array().cloned().unwrap_or_default();
    if pages.len() < 2 || scenes != pages.len() {
        return Err(ApiError::validation("需要为每一页已审核幻灯片提供一段旁白和字幕"));
    }
    let pending = pending_pages(&pages);
    if !pending.is_empty() {
        return Err(ApiError::validation(format!(
            "第 {} 页的来源数值已变，先对这些页完成核对，才能生成讲解视频",
            pending.iter().map(i64::to_string).collect::<Vec<_>>().join("、")
        )));
    }
    Ok(pages)
}

/// The identity a publish must still agree with: stable page id, content hash
/// and review state. An edit that lands while the provider is speaking keeps the
/// page id but moves the hash, so the old words can never be recorded against
/// the new page.
fn page_snapshot(pages: &[Value]) -> Vec<(String, String, String)> {
    pages
        .iter()
        .map(|page| {
            (
                page["id"].as_str().unwrap_or_default().to_owned(),
                page["content_hash"].as_str().unwrap_or_default().to_owned(),
                page["review_state"].as_str().unwrap_or_default().to_owned(),
            )
        })
        .collect()
}

fn drafts_from_pages(pages: Vec<Value>, inputs: &[SceneInput], synthesized: &[Option<String>]) -> Result<Vec<SceneDraft>> {
    inputs.iter().zip(pages).enumerate().map(|(index, (input, page))| {
        check_line(&input.narration, &input.subtitle)?;
        Ok(SceneDraft {
            position: index as i64 + 1,
            narration: input.narration.trim().to_owned(),
            subtitle: input.subtitle.trim().to_owned(),
            slide_text: slide_text(&page),
            narration_input: match (requested_narration(input), synthesized.get(index).and_then(|key| key.as_deref())) {
                (Some(key), _) => NarrationInput::Staged(key.to_owned()),
                (None, Some(key)) => NarrationInput::Staged(key.to_owned()),
                (None, None) => NarrationInput::Drop,
            },
            audit: SceneAudit::from_page(Some(&page)),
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
        // The scene's basis is recorded on every publish, whether or not the
        // segment bytes changed: the audit follows the page, not the pixels.
        db.execute(
            "INSERT INTO explainer_scenes(render_id, position, page_id, page_hash, review_state, evidence_json, updated_at) VALUES(?1,?2,?3,?4,?5,?6,?7)
             ON CONFLICT(render_id, position) DO UPDATE SET page_id=excluded.page_id, page_hash=excluded.page_hash, review_state=excluded.review_state, evidence_json=excluded.evidence_json, updated_at=excluded.updated_at",
            params![render_id, scene.draft.position, scene.draft.audit.page_id, scene.draft.audit.page_hash, scene.draft.audit.review, scene.draft.audit.evidence.to_string(), now()],
        )?;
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
    // What the last render recorded about its clips, so a scene whose content
    // did not change can be recognised by the file it already has. Nothing in
    // here is trusted on its own: a clip is only reused when the bytes under
    // its name are still the bytes it was recorded with.
    let recorded = std::fs::read_to_string(directory.join("encode.json")).ok().and_then(|text| serde_json::from_str::<Value>(&text).ok());
    let encoded = encode_video(&directory, &planned, recorded.as_ref());
    write_file(&directory.join("encode.json"), &serde_json::to_vec(&encoder_record(&directory, &encoded))?)?;
    let planned_ms = planned.last().map(|scene| scene.end_ms).unwrap_or(0);
    db.execute(
        "INSERT INTO explainer_videos(render_id, deck_id, duration_check_json, vtt_sha256, srt_sha256, updated_at) VALUES(?1,?2,?3,?4,?5,?6)
         ON CONFLICT(render_id) DO UPDATE SET duration_check_json=excluded.duration_check_json, vtt_sha256=excluded.vtt_sha256, srt_sha256=excluded.srt_sha256, updated_at=excluded.updated_at",
        params![
            render_id,
            deck_id,
            duration_check(&encoded, planned_ms).to_string(),
            digest(decoded.vtt.as_bytes()),
            digest(srt(&decoded.cues).as_bytes()),
            now()
        ],
    )?;
    db.execute("UPDATE video_renders SET final_sha256=?2, updated_at=?3 WHERE id=?1", params![render_id, final_sha, now()])?;
    load_video(state, db, render_id, &rebuilt)
}

/// The duration check in one place: the decoder's own measurement against the
/// measured sum of the scenes, or the honest reason there is none. `ok` is
/// only `true` when an independent decoder confirmed the film's length; a
/// missing decoder or encoder leaves the question open, never answered yes.
fn duration_check(encoded: &EncoderState, planned_ms: u32) -> Value {
    match encoded {
        EncoderState::Produced(encoded) => match &encoded.verification {
            Some(verification) => json!({
                "ok": true,
                "planned_ms": verification.expected_ms,
                "decoded_ms": verification.probe.duration_ms,
                "tolerance_ms": verification.tolerance_ms,
                "checked_by": "ffprobe",
            }),
            None => json!({ "ok": null, "planned_ms": planned_ms, "reason": "decoder_missing" }),
        },
        EncoderState::Degraded { reason, detail } => json!({
            "ok": null,
            "planned_ms": planned_ms,
            "reason": reason,
            "detail": detail,
        }),
    }
}

/// Removes this call's synthesized narration from the staging directory on every
/// exit path — success, error and cancellation — so a failed or overtaken build
/// cannot leave paid audio lying around. Caller-supplied keys are not listed
/// here: those files are the caller's, not this call's.
struct StagedNarration {
    directory: PathBuf,
    keys: Vec<String>,
}

impl Drop for StagedNarration {
    fn drop(&mut self) {
        for key in &self.keys {
            let _ = std::fs::remove_file(self.directory.join(key));
        }
    }
}

async fn create_video(State(state): State<AppState>, Path(deck_id): Path<String>, Json(body): Json<CreateBody>) -> Result<Json<Value>> {
    // The deck is checked before the first paid call: a request that cannot be
    // built must not spend money to find out. The page snapshot it returns is
    // compared again inside the publish transaction, so an edit that lands while
    // the provider is speaking refuses the publish instead of recording the old
    // words against the new page.
    let mut baseline: Vec<(String, String, String)> = Vec::new();
    if body.speak {
        let check_state = state.clone();
        let check_deck = deck_id.clone();
        let check_scenes = body.scenes.iter().map(|scene| (scene.narration.clone(), scene.subtitle.clone())).collect::<Vec<_>>();
        baseline = check_state
            .db_read(move |db| {
                let pages = checked_pages(db, &check_deck, check_scenes.len())?;
                for (narration, subtitle) in &check_scenes {
                    check_line(narration, subtitle)?;
                }
                Ok(page_snapshot(&pages))
            })
            .await?;
    }
    let mut synthesized: Vec<Option<String>> = vec![None; body.scenes.len()];
    // Holds this call's staged keys and removes them when it leaves scope, on
    // success and on every error path alike.
    let mut cleanup: Option<StagedNarration> = None;
    if body.speak {
        let provider = providers::snapshot(&state, None).await?;
        providers::check_speech_provider(&provider)?;
        let directory = narration_staging_dir(&state);
        std::fs::create_dir_all(&directory).map_err(|_| ApiError::internal("无法创建旁白暂存目录"))?;
        let mut guard = StagedNarration { directory, keys: Vec::new() };
        for (index, scene) in body.scenes.iter().enumerate() {
            if requested_narration(scene).is_some() {
                continue;
            }
            let bytes = providers::synthesize_speech(&state, &provider, scene.narration.trim(), "alloy").await?;
            let ext = if bytes.starts_with(b"RIFF") {
                "wav"
            } else if bytes.starts_with(b"ID3") || bytes.first() == Some(&0xFF) {
                "mp3"
            } else {
                return Err(ApiError::provider("语音合成返回了无法识别的音频格式"));
            };
            let key = format!("{}.{ext}", id());
            std::fs::write(guard.directory.join(&key), &bytes).map_err(|_| ApiError::internal("无法保存合成旁白"))?;
            synthesized[index] = Some(key.clone());
            guard.keys.push(key);
        }
        cleanup = Some(guard);
    }
    let keys = synthesized.clone();
    let files = state.clone();
    let detail = state.db(move |db| {
        let tx = db.transaction()?;
        let notebook_id: String = tx.query_row("SELECT notebook_id FROM slide_decks WHERE id=?1", [&deck_id], |row| row.get(0))
            .optional()?.ok_or_else(|| ApiError::missing("幻灯片"))?;
        let pages = checked_pages(&tx, &deck_id, body.scenes.len())?;
        if body.speak && page_snapshot(&pages) != baseline {
            return Err(crate::jobs::conflict("幻灯片在旁白合成期间发生了变化，请重新核对后再生成讲解视频"));
        }
        let scenes = drafts_from_pages(pages, &body.scenes, &keys)?;
        let render_id = id();
        let detail = publish(&files, &tx, &render_id, &deck_id, &notebook_id, scenes, &[])?;
        tx.commit()?;
        Ok(detail)
    }).await?;
    // The staged copies have been taken into each scene; the guard removes what
    // is left of this call's staging here, after a successful publish and on
    // every earlier return above.
    drop(cleanup.take());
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
        let deck = crate::slides::load_deck(&tx, &deck_id)?;
        let pages = deck["pages"].as_array().cloned().unwrap_or_default();
        // The stored audit of every scene. A scene is bound to the page it was
        // built from by id; a delete or reorder must never move that binding.
        let audits = {
            let mut stmt = tx.prepare(
                "SELECT position, page_id, page_hash, review_state, evidence_json FROM explainer_scenes WHERE render_id=?1",
            )?;
            stmt.query_map([&render_id], |row| {
                Ok((
                    row.get::<_, i64>(0)?,
                    row.get::<_, String>(1)?,
                    row.get::<_, Option<String>>(2)?,
                    row.get::<_, String>(3)?,
                    row.get::<_, String>(4)?,
                ))
            })?
            .collect::<std::result::Result<Vec<_>, _>>()?
        };
        let stored = audits.iter().find(|entry| entry.0 == position);
        let Some((_, page_id, _, _, _)) = stored else {
            return Err(crate::jobs::conflict(
                "这一场没有记录的页身份（早于页身份审计），不能按位置猜测；请重新生成整份讲解视频",
            ));
        };
        if page_id.is_empty() {
            return Err(crate::jobs::conflict(
                "这一场没有记录稳定的页身份（早于页身份审计），不能按位置猜测；请重新生成整份讲解视频",
            ));
        }
        let Some(target_page) = pages.iter().find(|page| page["id"].as_str() == Some(page_id.as_str())) else {
            return Err(crate::jobs::conflict(
                "这一场绑定的页已不在幻灯片里，不能按新位置重绑；请重新生成整份讲解视频",
            ));
        };
        if target_page["review_state"].as_str() == Some("needs_review") {
            return Err(ApiError::validation(format!(
                "第 {position} 页的来源数值已变，先完成核对，才能只重建这一场"
            )));
        }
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
            if narrating {
                // The rebuilt scene's input and its audit are the same page
                // snapshot, so a claim can never cite a page it was not read from.
                SceneDraft {
                    position: row.position,
                    narration: narration.clone(),
                    subtitle: subtitle.clone(),
                    slide_text: slide_text(target_page),
                    narration_input,
                    audit: SceneAudit::from_page(Some(target_page)),
                }
            } else {
                // Every other scene keeps the page it was built from, even if
                // the deck has moved on; missing identity stays unknown.
                let audit = audits
                    .iter()
                    .find(|entry| entry.0 == row.position)
                    .map(|(_, page_id, page_hash, review, evidence_json)| SceneAudit {
                        page_id: page_id.clone(),
                        page_hash: page_hash.clone(),
                        review: review.clone(),
                        evidence: serde_json::from_str(evidence_json)
                            .unwrap_or_else(|_| json!({"numbers": [], "evidence": []})),
                    })
                    .unwrap_or_else(|| SceneAudit::from_page(None));
                SceneDraft {
                    position: row.position,
                    narration: row.narration,
                    subtitle: row.subtitle,
                    slide_text: row.slide_text,
                    narration_input,
                    audit,
                }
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

/// The finished film as bytes the desktop can verify and play, or a typed
/// absence when an encoder never produced one. The digest travels with the
/// bytes so the renderer checks the same file it was told about.
async fn video_media(State(state): State<AppState>, Path(id): Path<String>) -> Result<Json<Value>> {
    let title = deck_title(&state, &id).await?;
    let directory = video_dir(&state, &id);
    let encoder = encoder_view(&directory);
    if encoder["playable"] != true {
        return Err(ApiError::missing("可播放的讲解视频"));
    }
    let bytes = std::fs::read(directory.join("final.mp4")).map_err(|_| ApiError::missing("可播放的讲解视频"))?;
    Ok(Json(json!({
        "filename": format!("{title}.mp4"),
        "video_base64": BASE64.encode(&bytes),
        "sha256": digest(&bytes),
        "playable": true,
    })))
}

/// The subtitle sidecars of the current render, as text plus the digest of the
/// WebVTT the container's own captions were checked against.
async fn video_subtitles(State(state): State<AppState>, Path(id): Path<String>) -> Result<Json<Value>> {
    let title = deck_title(&state, &id).await?;
    let directory = video_dir(&state, &id);
    let vtt = std::fs::read_to_string(directory.join("final.vtt")).map_err(|_| ApiError::missing("视频字幕"))?;
    let srt = std::fs::read_to_string(directory.join("final.srt")).map_err(|_| ApiError::missing("视频字幕"))?;
    Ok(Json(json!({
        "filename": format!("{title}.vtt"),
        "vtt": vtt,
        "srt": srt,
        "sha256": digest(vtt.as_bytes()),
    })))
}

async fn deck_title(state: &AppState, render_id: &str) -> Result<String> {
    let render_id = render_id.to_owned();
    state
        .db(move |db| {
            db.query_row(
                "SELECT d.title FROM video_renders r JOIN slide_decks d ON d.id=r.deck_id WHERE r.id=?1",
                [&render_id],
                |row| row.get::<_, String>(0),
            )
            .optional()?
            .ok_or_else(|| ApiError::missing("视频"))
        })
        .await
}

/// Every name this module can put into the workspace, in the shape
/// `workspace_backup` has to answer for.
///
/// The two modules cannot read each other's literals, so the backup module is
/// asked about each of these by `workspace_backup::check_written`, which the
/// tests below call. A render that starts writing a new file has to be named
/// here, and the backup then has to answer for it — in a test, instead of in a
/// person's next export. The clip names and the narration extensions are built
/// from this module's own constants, so the declaration moves with them.
#[cfg(test)]
pub(crate) fn workspace_names() -> Vec<crate::workspace_backup::Written> {
    use crate::workspace_backup::Written;
    let render = "assets/videos/2f1c9e0a-6f4b-4c1a-9c0d-2ba1e6d3f5a7";
    let key = "2f1c9e0a-6f4b-4c1a-9c0d-2ba1e6d3f5a7";
    let mut names = vec![
        Written::carried(
            "video::storyboard package",
            format!("{render}/storyboard.pkg"),
            "the package every later read rebuilds the storyboard, its captions and its timeline from",
        ),
        Written::carried(
            "video::scene package",
            format!("{render}/scene-1.pkg"),
            "one scene's own bytes, which video_scenes.segment_sha256 describes; an edit rebuilds this one file",
        ),
        Written::carried(
            "video::subtitle sidecar",
            format!("{render}/final.vtt"),
            "the captions the player shows and the package is checked against",
        ),
        Written::carried(
            "video::subtitle sidecar",
            format!("{render}/final.srt"),
            "the same captions in the format an external player reads",
        ),
        Written::carried(
            "video::encoder record",
            format!("{render}/encode.json"),
            "what the last encode did, including whether a film was produced; without it a render cannot say why it is degraded",
        ),
        Written::carried(
            "video::encoded film",
            format!("{render}/final.mp4"),
            "the only playable video the person has, and nothing rebuilds it without the encoder that made it",
        ),
        Written::carried(
            "video::caption input",
            format!("{render}/caption-1.txt"),
            "the text handed to the encoder's drawtext filter, which a killed run leaves behind and nothing else holds",
        ),
        Written::carried(
            "video::clip",
            format!("{render}/{CLIP_DIR}/scene-1-0123456789abcdef.mp4"),
            "one scene's encoded picture and sound, joined into the film; its name is the digest of its inputs",
        ),
        Written::carried(
            "video::clip join list",
            format!("{render}/{CLIP_DIR}/{CLIP_LIST}"),
            "the list of clips the join was handed",
        ),
    ];
    for extension in NARRATION_EXTENSIONS {
        names.push(Written::carried(
            "video::narration copy",
            format!("{render}/narration-1.{extension}"),
            "the copy a scene's measured duration is re-derived from on every read: losing it would report an estimated timeline for a scene that has real narration, without saying so",
        ));
        // The desktop writes this key, and this module is what accepts and reads
        // it, so the shape is declared here next to `NARRATION_EXTENSIONS`.
        names.push(Written::carried(
            "desktop->video::staged narration key",
            format!("assets/videos/{NARRATION_STAGING}/{key}.{extension}"),
            "the person's own recording, staged and not yet tied to a scene",
        ));
    }
    names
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
        let drafts = vec![
            SceneDraft {
                position: 1,
                narration: "第一场旁白".to_owned(),
                subtitle: "第一场字幕".to_owned(),
                slide_text: "chart=42".to_owned(),
                narration_input: NarrationInput::Staged(key),
                audit: SceneAudit::from_page(None),
            },
            SceneDraft {
                position: 2,
                narration: "第二场旁白".to_owned(),
                subtitle: "第二场字幕".to_owned(),
                slide_text: "note".to_owned(),
                narration_input: NarrationInput::Keep,
                audit: SceneAudit::from_page(None),
            },
        ];
        publish(&state, &conn, &render, &deck, &notebook_id, drafts, &[]).unwrap();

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
}

