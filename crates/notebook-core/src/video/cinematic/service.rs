//! Bounded media admission, provider calls and verification outside SQLite writes.
use super::{
    encode, provider,
    store::{self, Asset, Clip, Origin, RenderRecord, Request, Ticket, TimelineItem},
    valid_media_id,
};
use crate::{ApiError, AppState, Result, egress, providers};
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

pub(crate) const MEDIA_ROOT: &str = "cinematic-videos";
pub(crate) const MAX_MEDIA_BYTES: u64 = 24 * 1024 * 1024;
const MAX_UPLOAD_BYTES: usize = 16 * 1024 * 1024;
const AUDIO_RATE: u32 = 24_000;
const MAX_SPEECH_SECONDS: u64 = 30;

fn bad_directory() -> ApiError {
    ApiError::internal("电影式视频的媒体目录不可用")
}

fn managed(path: &Path, create: bool) -> Result<bool> {
    if create
        && let Err(error) = fs::create_dir(path)
        && error.kind() != io::ErrorKind::AlreadyExists
    {
        return Err(bad_directory());
    }
    match fs::symlink_metadata(path) {
        Err(error) if !create && error.kind() == io::ErrorKind::NotFound => Ok(false),
        Ok(meta)
            if meta.file_type().is_dir() && path.canonicalize().ok().as_deref() == Some(path) =>
        {
            Ok(true)
        }
        _ => Err(bad_directory()),
    }
}

fn directory(assets: &Path, create: bool) -> Result<Option<PathBuf>> {
    let root = assets
        .parent()
        .ok_or_else(bad_directory)?
        .canonicalize()
        .map_err(|_| bad_directory())?
        .join("assets");
    if !managed(&root, create)? {
        return Ok(None);
    }
    let directory = root.join(MEDIA_ROOT);
    Ok(managed(&directory, create)?.then_some(directory))
}

fn read_exact_media(path: &Path, asset: &Asset) -> Result<Vec<u8>> {
    let bad = || ApiError::validation("已核验的电影式视频文件缺失或内容有变");
    let meta = fs::symlink_metadata(path).map_err(|_| bad())?;
    if !meta.file_type().is_file() || meta.len() != asset.bytes || meta.len() > MAX_MEDIA_BYTES {
        return Err(bad());
    }
    let mut bytes = Vec::with_capacity(meta.len() as usize);
    File::open(path)
        .and_then(|file| file.take(MAX_MEDIA_BYTES + 1).read_to_end(&mut bytes))
        .map_err(|_| bad())?;
    if bytes.len() as u64 != asset.bytes || format!("{:x}", Sha256::digest(&bytes)) != asset.sha256
    {
        return Err(bad());
    }
    Ok(bytes)
}

fn read_asset(assets: &Path, asset: &Asset) -> Result<Vec<u8>> {
    if !valid_media_id(&asset.id) {
        return Err(ApiError::validation("电影式视频媒体标识无效"));
    }
    let directory = directory(assets, false)?.ok_or_else(|| ApiError::missing("电影式视频媒体"))?;
    let path = directory.join(format!("{}.mp4", asset.id));
    if path.canonicalize().ok().as_ref() != Some(&path) {
        return Err(ApiError::missing("电影式视频媒体"));
    }
    read_exact_media(&path, asset)
}

fn persist(assets: &Path, from: &Path, asset: &Asset) -> Result<()> {
    let unavailable = || ApiError::internal("无法保存已核验的电影式视频文件");
    if !valid_media_id(&asset.id) {
        return Err(unavailable());
    }
    let path = directory(assets, true)?.ok_or_else(bad_directory)?;
    let bytes = read_exact_media(from, asset)?;
    let mut file = tempfile::NamedTempFile::new_in(&path).map_err(|_| unavailable())?;
    file.write_all(&bytes)
        .and_then(|_| file.as_file().sync_all())
        .map_err(|_| unavailable())?;
    file.persist_noclobber(path.join(format!("{}.mp4", asset.id)))
        .map_err(|_| unavailable())?;
    Ok(())
}

fn remove_asset(assets: &Path, id: &str) {
    if valid_media_id(id)
        && let Ok(Some(directory)) = directory(assets, false)
    {
        let path = directory.join(format!("{id}.mp4"));
        if fs::symlink_metadata(&path).is_ok_and(|meta| meta.file_type().is_file()) {
            let _ = fs::remove_file(path);
        }
    }
}

pub(crate) fn cleanup_orphans(db: &Connection, assets: &Path) -> Result<()> {
    let Some(directory) = directory(assets, false)? else {
        return Ok(());
    };
    let mut live: HashSet<String> = store::backup_media(db)?
        .into_iter()
        .map(|(id, _, _)| id)
        .collect();
    live.extend(
        db.prepare("SELECT id FROM cinematic_operations WHERE status='running'")?
            .query_map([], |row| row.get::<_, String>(0))?
            .collect::<std::result::Result<Vec<_>, _>>()?,
    );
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

pub(super) struct VisualInput {
    pub(super) provider_id: String,
    pub(super) reference: Option<provider::ReferenceImage>,
}

enum Work {
    Visual {
        provider: providers::ProviderSnapshot,
        reference: Option<provider::ReferenceImage>,
    },
    Upload(Vec<u8>),
    Film,
}

async fn verify(state: &AppState, ticket: &Arc<Ticket>) -> Result<()> {
    let ticket = ticket.clone();
    state.db_read(move |db| store::verify(db, &ticket)).await
}
async fn admit_call(state: &AppState, ticket: &Arc<Ticket>) -> Result<()> {
    let ticket = ticket.clone();
    state.db(move |db| store::admit_call(db, &ticket)).await
}
async fn visual_policy(state: &AppState, provider: &providers::ProviderSnapshot) -> Result<()> {
    egress::decide_at(
        state,
        egress::Egress::Content(egress::Channel::VisualGeneration),
        provider["base_url"].as_str().unwrap_or_default(),
    )
    .await?;
    Ok(())
}

fn temp_stage() -> Result<tempfile::TempDir> {
    tempfile::Builder::new()
        .prefix("on-cinematic-")
        .tempdir()
        .map_err(|_| ApiError::internal("无法创建电影式视频暂存目录"))
}

async fn clip(
    state: &AppState,
    ticket: Arc<Ticket>,
    bytes: Vec<u8>,
    origin: Origin,
) -> Result<Value> {
    let staged = tokio::task::spawn_blocking(move || {
        let stage = temp_stage()?;
        let candidate = stage.path().join("clip.mp4");
        fs::write(&candidate, bytes).map_err(|_| ApiError::internal("无法暂存分镜镜头"))?;
        let inspection = encode::inspect_clip(&candidate)?;
        Ok::<_, ApiError>((stage, candidate, inspection))
    })
    .await
    .map_err(|_| ApiError::internal("分镜镜头校验中断"))??;
    let (stage, candidate, inspection) = staged;
    let recording = Clip {
        id: ticket.token.clone(),
        origin,
        inspection,
        approved: false,
        model: ticket.request.model.clone(),
        requested_seconds: ticket.request.seconds,
    };
    verify(state, &ticket).await?;
    let asset = recording.asset();
    let assets = state.assets.clone();
    tokio::task::spawn_blocking(move || {
        let _stage = stage;
        persist(&assets, &candidate, &asset)
    })
    .await
    .map_err(|_| ApiError::internal("镜头提交中断"))??;
    let publishing = ticket.clone();
    let (value, previous) = state
        .db(move |db| store::publish_clip(db, &publishing, recording))
        .await?;
    if let Some(previous) = previous {
        remove_asset(&state.assets, &previous.id);
    }
    Ok(value)
}

async fn visual(
    state: &AppState,
    ticket: Arc<Ticket>,
    provider: providers::ProviderSnapshot,
    reference: Option<provider::ReferenceImage>,
) -> Result<Value> {
    tokio::task::spawn_blocking(encode::preflight)
        .await
        .map_err(|_| ApiError::internal("镜头生成环境检测已中断"))??;
    visual_policy(state, &provider).await?;
    admit_call(state, &ticket).await?;
    let prompt = &ticket.selected()?.scene.visual_prompt;
    let bytes = provider::generate_clip(state, &provider, prompt, reference.as_ref()).await?;
    verify(state, &ticket).await?;
    clip(state, ticket, bytes, Origin::Generated).await
}

fn normalize_audio(bytes: &[u8], target: &Path) -> Result<u32> {
    let result = preprocess(
        bytes,
        PreprocessOptions {
            target_sample_rate_hz: AUDIO_RATE,
            max_input_bytes: 8 * 1024 * 1024,
            max_duration: Duration::from_secs(MAX_SPEECH_SECONDS),
            max_output_bytes: 44 + (MAX_SPEECH_SECONDS * u64::from(AUDIO_RATE) * 2) as usize,
        },
    )
    .map_err(|_| ApiError::provider("语音服务没有返回可解码的镜头旁白"))?;
    if !result.wav[44..].iter().any(|&sample| sample != 0) {
        return Err(ApiError::provider("镜头旁白是静音，未合成影片"));
    }
    fs::write(target, result.wav).map_err(|_| ApiError::internal("无法暂存电影式视频旁白"))?;
    Ok((result.metadata.output_frames * 1000).div_ceil(u64::from(AUDIO_RATE)) as u32)
}

fn label(slot: &store::Slot) -> (String, String) {
    let Some(citation) = slot.scene.citations.first() else {
        return (String::new(), String::new());
    };
    let title = citation["source_title"].as_str().unwrap_or_default();
    let source = match citation["page"].as_i64() {
        Some(page) => format!("{title} · 第 {page} 页"),
        None => title.into(),
    };
    let quote = citation["content"]
        .as_str()
        .unwrap_or_default()
        .chars()
        .take(120)
        .collect();
    (source, quote)
}

async fn film(
    state: &AppState,
    ticket: Arc<Ticket>,
    speech_provider_id: Option<String>,
) -> Result<Value> {
    if let Some((previous, record)) = ticket
        .previous
        .as_ref()
        .filter(|(_, record)| record.revision == ticket.request.revision)
    {
        let (_record, assets, previous) = (record, state.assets.clone(), previous.clone());
        let reusable = tokio::task::spawn_blocking(move || read_asset(&assets, &previous).is_ok())
            .await
            .map_err(|_| ApiError::internal("无法核验上一份电影式视频"))?;
        if reusable {
            return state.db(move |db| store::reuse(db, &ticket)).await;
        }
    }
    let (assets, staging_ticket) = (state.assets.clone(), ticket.clone());
    let (stage, clips) = tokio::task::spawn_blocking(move || {
        encode::preflight()?;
        let stage = temp_stage()?;
        let clips = staging_ticket
            .slots
            .iter()
            .enumerate()
            .map(|(index, slot)| {
                let clip = slot
                    .clip
                    .as_ref()
                    .filter(|clip| clip.approved)
                    .ok_or_else(|| ApiError::validation("请先批准全部镜头"))?;
                let target = stage.path().join(format!("clip-{index}.mp4"));
                fs::write(&target, read_asset(&assets, &clip.asset())?)
                    .map_err(|_| ApiError::internal("无法暂存已批准的镜头"))?;
                Ok(target)
            })
            .collect::<Result<Vec<_>>>()?;
        Ok::<_, ApiError>((stage, clips))
    })
    .await
    .map_err(|_| ApiError::internal("无法准备电影式视频渲染"))??;
    let provider = providers::snapshot(state, speech_provider_id).await?;
    providers::check_speech_provider(&provider)?;
    let mut speeches = Vec::new();
    for (index, slot) in ticket.slots.iter().enumerate() {
        egress::decide_at(
            state,
            egress::Egress::Content(egress::Channel::Speech),
            provider["base_url"].as_str().unwrap_or_default(),
        )
        .await?;
        admit_call(state, &ticket).await?;
        let raw =
            providers::synthesize_speech(state, &provider, &slot.scene.narration, "alloy").await?;
        let audio = stage.path().join(format!("narration-{index}.wav"));
        let target = audio.clone();
        let duration = tokio::task::spawn_blocking(move || normalize_audio(&raw, &target))
            .await
            .map_err(|_| ApiError::internal("旁白处理已中断"))??;
        speeches.push((audio, duration));
    }
    verify(state, &ticket).await?;
    let working = ticket.clone();
    let (stage, encoded, mut timeline) = tokio::task::spawn_blocking(move || {
        let labels: Vec<_> = working.slots.iter().map(label).collect();
        let mut cursor = 0u32;
        let mut timeline = Vec::new();
        let shots: Vec<_> = working
            .slots
            .iter()
            .zip(&clips)
            .zip(&speeches)
            .zip(&labels)
            .map(|(((slot, video), (audio, duration_ms)), (source, quote))| {
                let clip = slot
                    .clip
                    .as_ref()
                    .ok_or_else(|| ApiError::validation("镜头缺失"))?;
                let start_ms = cursor;
                cursor += *duration_ms;
                timeline.push(TimelineItem {
                    scene_id: slot.scene.id.clone(),
                    start_ms,
                    end_ms: cursor,
                });
                Ok(encode::Shot {
                    video,
                    inspection: &clip.inspection,
                    audio,
                    duration_ms: *duration_ms,
                    title: &slot.scene.title,
                    source,
                    quote,
                    subtitle: &slot.scene.subtitle,
                    provenance: clip.origin.as_str(),
                })
            })
            .collect::<Result<Vec<_>>>()?;
        let encoded = encode::encode(stage.path(), &shots)?;
        Ok::<_, ApiError>((stage, encoded, timeline))
    })
    .await
    .map_err(|_| ApiError::internal("电影式视频编码任务中断"))??;
    if let Some(last) = timeline.last_mut() {
        if encoded.duration_ms <= last.start_ms {
            return Err(ApiError::internal("影片时长与已核验分镜不一致"));
        }
        last.end_ms = encoded.duration_ms;
    }
    let record = RenderRecord {
        revision: ticket.request.revision,
        duration_ms: encoded.duration_ms,
        sha256: encoded.video_sha256,
        width: encoded.width,
        height: encoded.height,
        bytes: encoded.bytes,
        timeline,
    };
    verify(state, &ticket).await?;
    let asset = Asset {
        id: ticket.token.clone(),
        bytes: record.bytes,
        sha256: record.sha256.clone(),
    };
    let assets = state.assets.clone();
    tokio::task::spawn_blocking(move || {
        let _stage = stage;
        persist(&assets, &encoded.file, &asset)
    })
    .await
    .map_err(|_| ApiError::internal("电影式视频写入已中断"))??;
    let publishing = ticket.clone();
    let value = state
        .db(move |db| store::publish_film(db, &publishing, record))
        .await?;
    if let Some((previous, _)) = &ticket.previous {
        remove_asset(&state.assets, &previous.id);
    }
    Ok(value)
}

async fn wait_revoked(state: &AppState, ticket: &Arc<Ticket>) -> Result<Value> {
    let mut changes = state.job_cancellations.subscribe();
    loop {
        let watched = ticket.clone();
        if !state
            .db_read(move |db| store::not_revoked(db, &watched))
            .await?
        {
            return Err(store::cancelled());
        }
        changes.changed().await.map_err(|_| store::cancelled())?;
    }
}

async fn execute(
    state: AppState,
    ticket: Arc<Ticket>,
    work: Work,
    speech_provider_id: Option<String>,
) -> Result<Value> {
    let result = tokio::select! {
        biased;
        revoked=wait_revoked(&state,&ticket)=>revoked,
        finished=async{
            match work{
                Work::Visual{provider,reference}=>visual(&state,ticket.clone(),provider,reference).await,
                Work::Upload(bytes)=>clip(&state,ticket.clone(),bytes,Origin::Local).await,
                Work::Film=>film(&state,ticket.clone(),speech_provider_id).await,
            }
        }=>finished,
    };
    if result.is_err() {
        let failed = ticket.clone();
        let removable = state
            .db(move |db| {
                store::fail(db, &failed)?;
                Ok(!store::backup_media(db)?
                    .into_iter()
                    .any(|(id, _, _)| id == failed.token))
            })
            .await
            .unwrap_or(false);
        if removable {
            remove_asset(&state.assets, &ticket.token);
        }
    }
    result
}

async fn run(
    state: AppState,
    request: Request,
    work: Work,
    speech_provider_id: Option<String>,
) -> Result<Value> {
    let ticket = Arc::new(state.db(move |db| store::reserve(db, request)).await?);
    // Cancellation is represented by the durable receipt, including when the
    // observer disconnects. No background recovery resends a provider request.
    tokio::spawn(execute(state, ticket, work, speech_provider_id))
        .await
        .map_err(|_| ApiError::internal("电影式视频任务执行中断"))?
}

pub(super) async fn generate(
    state: AppState,
    mut request: Request,
    input: VisualInput,
) -> Result<Value> {
    let connection = providers::snapshot(&state, Some(input.provider_id)).await?;
    provider::validate_connection(&connection)?;
    if let Some(reference) = &input.reference {
        provider::validate_reference_image(reference)?;
    }
    visual_policy(&state, &connection).await?;
    request.model = Some(provider::MODEL_ID.into());
    run(
        state,
        request,
        Work::Visual {
            provider: connection,
            reference: input.reference,
        },
        None,
    )
    .await
}

pub(super) async fn upload(state: AppState, request: Request, encoded: String) -> Result<Value> {
    let invalid = || ApiError::validation("请上传不超过 16 MB 的实际 MP4 镜头");
    if encoded.is_empty() || encoded.len() > MAX_UPLOAD_BYTES.div_ceil(3) * 4 {
        return Err(invalid());
    }
    let bytes = tokio::task::spawn_blocking(move || BASE64.decode(encoded).map_err(|_| invalid()))
        .await
        .map_err(|_| ApiError::internal("上传镜头读取已中断"))??;
    if bytes.is_empty() || bytes.len() > MAX_UPLOAD_BYTES {
        return Err(invalid());
    }
    run(state, request, Work::Upload(bytes), None).await
}

pub(super) async fn render(
    state: AppState,
    request: Request,
    provider: Option<String>,
) -> Result<Value> {
    run(state, request, Work::Film, provider).await
}

pub(super) async fn approve(
    state: AppState,
    notebook: String,
    project: String,
    scene: String,
    revision: i64,
    clip_id: String,
    approved: bool,
) -> Result<Value> {
    if approved {
        let (book, video, shot, clip) = (
            notebook.clone(),
            project.clone(),
            scene.clone(),
            clip_id.clone(),
        );
        let (_, asset) = state
            .db_read(move |db| store::clip_asset(db, &book, &video, &shot, Some((revision, &clip))))
            .await?;
        let assets = state.assets.clone();
        tokio::task::spawn_blocking(move || read_asset(&assets, &asset))
            .await
            .map_err(|_| ApiError::internal("镜头文件校验中断"))??;
    }
    state
        .db(move |db| {
            store::approve(
                db, &notebook, &project, &scene, revision, &clip_id, approved,
            )
        })
        .await
}

pub(super) async fn media(
    state: AppState,
    notebook: String,
    project: String,
    scene: Option<String>,
) -> Result<Value> {
    let (title, asset) = state
        .db_read(move |db| match scene.as_deref() {
            Some(scene) => store::clip_asset(db, &notebook, &project, scene, None),
            None => store::final_asset(db, &notebook, &project),
        })
        .await?;
    let assets = state.assets.clone();
    let base64 = tokio::task::spawn_blocking(move || {
        Ok::<_, ApiError>(BASE64.encode(read_asset(&assets, &asset)?))
    })
    .await
    .map_err(|_| ApiError::internal("电影式视频读取中断"))??;
    let title: String = title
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
    Ok(json!({"filename":format!("{title}.mp4"),"video_base64":base64}))
}
