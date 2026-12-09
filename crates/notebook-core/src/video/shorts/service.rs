//! Speech, local video encoding, and file publication outside SQLite transactions.
use super::{
    encode,
    store::{self, Media, RenderRecord, ShortDetail, Ticket},
};
use crate::{ApiError, AppState, Result, providers};
use base64::{Engine as _, engine::general_purpose::STANDARD as BASE64};
use notebook_audio_preprocess::{PreprocessOptions, preprocess};
use rusqlite::Connection;
use serde_json::{Value, json};
use sha2::{Digest, Sha256};
use std::{
    collections::HashSet,
    fs::{self, File},
    io::{self, Read, Write},
    path::{Path, PathBuf},
    sync::Arc,
    time::Duration,
};

pub(crate) const MEDIA_ROOT: &str = "short-videos";
pub(crate) const MAX_MEDIA_BYTES: u64 = 24 * 1024 * 1024;
const AUDIO_RATE: u32 = 24_000;
const MAX_SECONDS: u64 = 75;

pub(crate) fn valid_media_id(id: &str) -> bool {
    uuid::Uuid::parse_str(id).is_ok_and(|parsed| {
        parsed.to_string() == id
            && parsed.get_version() == Some(uuid::Version::Random)
            && parsed.get_variant() == uuid::Variant::RFC4122
    })
}

fn bad_directory() -> ApiError {
    ApiError::internal("短视频媒体目录不可用")
}

fn directory(assets: &Path, create: bool) -> Result<Option<PathBuf>> {
    let parent = assets.parent().ok_or_else(bad_directory)?;
    let root = parent
        .canonicalize()
        .map_err(|_| bad_directory())?
        .join("assets");
    if !managed_directory(&root, create)? {
        return Ok(None);
    }
    let path = root.join(MEDIA_ROOT);
    Ok(managed_directory(&path, create)?.then_some(path))
}

fn managed_directory(path: &Path, create: bool) -> Result<bool> {
    if create
        && let Err(error) = fs::create_dir(path)
        && error.kind() != io::ErrorKind::AlreadyExists
    {
        return Err(bad_directory());
    }
    match fs::symlink_metadata(path) {
        Err(error) if !create && error.kind() == io::ErrorKind::NotFound => Ok(false),
        Ok(metadata)
            if metadata.file_type().is_dir()
                && path.canonicalize().ok().as_deref() == Some(path) =>
        {
            Ok(true)
        }
        _ => Err(bad_directory()),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_new_workspace_only_creates_short_media_directories_when_needed() {
        let workspace = tempfile::tempdir().unwrap();
        let assets = workspace.path().join("assets");
        assert!(directory(&assets, false).unwrap().is_none());
        assert!(!assets.exists());
        let expected = workspace
            .path()
            .canonicalize()
            .unwrap()
            .join("assets")
            .join(MEDIA_ROOT);
        assert_eq!(directory(&assets, true).unwrap(), Some(expected.clone()));
        assert_eq!(directory(&assets, false).unwrap(), Some(expected));
    }
}

fn read_media(assets: &Path, media: &Media) -> Result<Vec<u8>> {
    let unavailable =
        || ApiError::validation("已发布的短片文件缺失或内容有变，请按当前分镜重新渲染");
    let directory = directory(assets, false)?.ok_or_else(unavailable)?;
    if !valid_media_id(&media.id) {
        return Err(unavailable());
    }
    let path = directory.join(format!("{}.mp4", media.id));
    let metadata = fs::symlink_metadata(&path).map_err(|_| unavailable())?;
    if !metadata.file_type().is_file()
        || metadata.len() != media.record.bytes
        || metadata.len() > MAX_MEDIA_BYTES
        || path.canonicalize().ok().as_ref() != Some(&path)
    {
        return Err(unavailable());
    }
    let mut bytes = Vec::with_capacity(metadata.len() as usize);
    File::open(&path)
        .and_then(|file| file.take(MAX_MEDIA_BYTES + 1).read_to_end(&mut bytes))
        .map_err(|_| unavailable())?;
    if bytes.len() as u64 != media.record.bytes
        || format!("{:x}", Sha256::digest(&bytes)) != media.record.sha256
    {
        return Err(unavailable());
    }
    Ok(bytes)
}

fn remove_media(assets: &Path, id: &str) {
    if valid_media_id(id)
        && let Ok(Some(directory)) = directory(assets, false)
    {
        let candidate = directory.join(format!("{id}.mp4"));
        if fs::symlink_metadata(&candidate).is_ok_and(|entry| entry.file_type().is_file()) {
            let _ = fs::remove_file(candidate);
        }
    }
}

pub(crate) fn cleanup_orphans(db: &Connection, assets: &Path) -> Result<()> {
    let Some(directory) = directory(assets, false)? else {
        return Ok(());
    };
    let live: HashSet<String> = db
        .prepare(
            "SELECT render_media_id FROM short_videos WHERE render_media_id IS NOT NULL
         UNION SELECT active_render_id FROM short_videos WHERE active_render_id IS NOT NULL",
        )?
        .query_map([], |row| row.get(0))?
        .collect::<std::result::Result<_, _>>()?;
    for entry in fs::read_dir(directory)
        .map_err(|_| bad_directory())?
        .flatten()
    {
        let name = entry.file_name();
        if let Some(id) = name.to_str().and_then(|name| name.strip_suffix(".mp4"))
            && valid_media_id(id)
            && !live.contains(id)
            && entry.file_type().is_ok_and(|kind| kind.is_file())
        {
            let _ = fs::remove_file(entry.path());
        }
    }
    Ok(())
}

fn normalize_line(bytes: &[u8], out: &Path) -> Result<u64> {
    let result = preprocess(
        bytes,
        PreprocessOptions {
            target_sample_rate_hz: AUDIO_RATE,
            max_input_bytes: 8 * 1024 * 1024,
            max_duration: Duration::from_secs(MAX_SECONDS),
            max_output_bytes: 44 + (MAX_SECONDS * u64::from(AUDIO_RATE) * 2) as usize,
        },
    )
    .map_err(|_| ApiError::provider("语音服务没有返回可解码且长度合规的分镜旁白"))?;
    if !result.wav[44..].iter().any(|&byte| byte != 0) {
        return Err(ApiError::provider("语音服务只返回静音，未渲染短片"));
    }
    fs::write(out, result.wav).map_err(|_| ApiError::internal("无法保存待渲染的临时旁白"))?;
    Ok(result.metadata.output_frames)
}

fn source_label(scene: &super::model::Scene) -> String {
    let Some(citation) = scene.citations.first() else {
        return String::new();
    };
    let title = citation["source_title"].as_str().unwrap_or_default();
    match citation["page"].as_i64() {
        Some(page) => format!("{title} · 第 {page} 页"),
        None => title.to_owned(),
    }
}

fn write_candidate(
    directory: &Path,
    token: &str,
    encoded: &encode::VerifiedOutput,
    revision: i64,
) -> Result<RenderRecord> {
    let invalid = || ApiError::internal("已核验的短片文件无法提交");
    if !(45_000..=75_000).contains(&encoded.duration_ms)
        || encoded.bytes == 0
        || encoded.bytes > MAX_MEDIA_BYTES
        || encoded.frames == 0
    {
        return Err(ApiError::validation(
            "短片的实测时长或文件大小超出要求，请调整旁白后重试",
        ));
    }
    let input = fs::symlink_metadata(&encoded.file).map_err(|_| invalid())?;
    if !input.file_type().is_file() || input.len() != encoded.bytes {
        return Err(invalid());
    }
    let mut source = File::open(&encoded.file)
        .map_err(|_| invalid())?
        .take(MAX_MEDIA_BYTES + 1);
    let mut bytes = Vec::with_capacity(encoded.bytes as usize);
    source.read_to_end(&mut bytes).map_err(|_| invalid())?;
    if bytes.len() as u64 != encoded.bytes
        || format!("{:x}", Sha256::digest(&bytes)) != encoded.video_sha256
    {
        return Err(invalid());
    }
    let mut target = tempfile::NamedTempFile::new_in(directory).map_err(|_| invalid())?;
    target.write_all(&bytes).map_err(|_| invalid())?;
    target.as_file().sync_all().map_err(|_| invalid())?;
    target
        .persist_noclobber(directory.join(format!("{token}.mp4")))
        .map_err(|_| invalid())?;
    Ok(RenderRecord {
        duration_ms: encoded.duration_ms,
        width: encoded.width,
        height: encoded.height,
        sha256: encoded.video_sha256.clone(),
        revision,
        bytes: encoded.bytes,
    })
}

async fn verify(state: &AppState, ticket: &Arc<Ticket>) -> Result<()> {
    let ticket = ticket.clone();
    state
        .db_read(move |db| store::verify_render(db, &ticket))
        .await
}

async fn produce(state: &AppState, ticket: Arc<Ticket>) -> Result<ShortDetail> {
    if let Some(previous) = ticket
        .previous
        .as_ref()
        .filter(|media| media.record.revision == ticket.revision)
    {
        let (assets, previous) = (state.assets.clone(), previous.clone());
        let reusable = tokio::task::spawn_blocking(move || read_media(&assets, &previous).is_ok())
            .await
            .map_err(|_| ApiError::internal("无法核验上一版短片"))?;
        if reusable {
            return state.db(move |db| store::reuse(db, &ticket)).await;
        }
    }

    let assets = state.assets.clone();
    let (directory, staging) = tokio::task::spawn_blocking(move || {
        encode::preflight()?;
        let directory = directory(&assets, true)?.ok_or_else(bad_directory)?;
        let staging = tempfile::Builder::new()
            .prefix("on-short-video-")
            .tempdir()
            .map_err(|_| ApiError::internal("无法创建短片渲染暂存目录"))?;
        Ok::<_, ApiError>((directory, staging))
    })
    .await
    .map_err(|_| ApiError::internal("短片渲染准备已中断"))??;
    let provider = providers::snapshot(state, None).await?;
    providers::check_speech_provider(&provider)?;
    let mut frames = 0u64;
    let mut measured = Vec::new();
    for (index, scene) in ticket.scenes.iter().enumerate() {
        verify(state, &ticket).await?;
        let bytes =
            providers::synthesize_speech(state, &provider, &scene.narration, "alloy").await?;
        let audio = staging.path().join(format!("narration-{index}.wav"));
        let target = audio.clone();
        let samples = tokio::task::spawn_blocking(move || normalize_line(&bytes, &target))
            .await
            .map_err(|_| ApiError::internal("旁白处理已中断"))??;
        frames += samples;
        if frames > MAX_SECONDS * u64::from(AUDIO_RATE) {
            return Err(ApiError::validation(
                "旁白实测时长超过 75 秒，请缩短或删减分镜",
            ));
        }
        measured.push((
            audio,
            (samples * 1_000).div_ceil(u64::from(AUDIO_RATE)) as u32,
        ));
    }
    if frames < 45 * u64::from(AUDIO_RATE) {
        return Err(ApiError::validation(
            "旁白实测时长不足 45 秒，请补充分镜旁白",
        ));
    }

    verify(state, &ticket).await?;
    let render_ticket = ticket.clone();
    let record = tokio::task::spawn_blocking(move || {
        let labels: Vec<_> = render_ticket.scenes.iter().map(source_label).collect();
        let clips: Vec<_> = render_ticket
            .scenes
            .iter()
            .zip(measured.iter())
            .zip(labels.iter())
            .map(|((scene, (audio, duration_ms)), source)| encode::Clip {
                title: &scene.title,
                fact: &scene.fact,
                source,
                subtitle: &scene.subtitle,
                audio,
                duration_ms: *duration_ms,
            })
            .collect();
        let encoded = encode::encode(staging.path(), render_ticket.orientation.clone(), &clips)?;
        write_candidate(
            &directory,
            &render_ticket.token,
            &encoded,
            render_ticket.revision,
        )
    })
    .await
    .map_err(|_| ApiError::internal("短片编码任务已中断"))??;
    let publish_ticket = ticket.clone();
    let result = state
        .db(move |db| store::publish(db, &publish_ticket, record))
        .await?;
    if let Some(previous) = &ticket.previous {
        remove_media(&state.assets, &previous.id);
    }
    Ok(result)
}

async fn done(state: AppState, ticket: Arc<Ticket>) -> Result<ShortDetail> {
    let result = produce(&state, ticket.clone()).await;
    if result.is_err() {
        let finishing = ticket.clone();
        let removable = state
            .db(move |db| {
                store::release(db, &finishing)?;
                let published: bool = db.query_row(
                    "SELECT EXISTS(SELECT 1 FROM short_videos WHERE render_media_id=?1)",
                    [&finishing.token],
                    |row| row.get(0),
                )?;
                Ok(!published)
            })
            .await
            .unwrap_or(false);
        if removable {
            remove_media(&state.assets, &ticket.token);
        }
    }
    result
}

pub(super) async fn render(
    state: AppState,
    notebook: String,
    short_id: String,
    revision: i64,
) -> Result<ShortDetail> {
    let ticket = Arc::new(
        state
            .db(move |db| store::reserve(db, notebook, short_id, revision))
            .await?,
    );
    // An HTTP timeout discards the observer, not the authorized render. The
    // task owns its claim until it publishes or records failure.
    tokio::spawn(done(state, ticket))
        .await
        .map_err(|_| ApiError::internal("短片渲染任务已中断"))?
}

pub(super) async fn media(state: AppState, notebook: String, short_id: String) -> Result<Value> {
    let (title, media) = state
        .db_read(move |db| store::media(db, &notebook, &short_id))
        .await?;
    let assets = state.assets.clone();
    let base64 = tokio::task::spawn_blocking(move || {
        Ok::<_, ApiError>(BASE64.encode(read_media(&assets, &media)?))
    })
    .await
    .map_err(|_| ApiError::internal("短片读取已中断"))??;
    let safe: String = title
        .chars()
        .take(100)
        .map(|ch| {
            if ch.is_control() || "\\/:*?\"<>|".contains(ch) {
                '_'
            } else {
                ch
            }
        })
        .collect();
    Ok(json!({"filename": format!("{safe}.mp4"), "video_base64":base64}))
}
