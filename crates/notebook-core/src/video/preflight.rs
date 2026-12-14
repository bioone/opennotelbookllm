//! Freeze uploads and decoded durations before any speech request.
//! Buffers are request-owned. No temporary key survives cancellation or failure.
use super::*;

fn frozen(ext: &'static str, bytes: Vec<u8>) -> Result<NarrationInput> {
    if bytes.is_empty() || bytes.len() as u64 > MAX_NARRATION_BYTES {
        return Err(unavailable());
    }
    let duration_ms = measure_narration(&bytes).map_err(undecodable)?;
    Ok(NarrationInput::Frozen(Narration {
        ext: Some(ext),
        bytes: Some(bytes.into()),
        duration_ms: Some(duration_ms),
        note: DurationNote::NarrationAudio,
    }))
}

pub(super) fn upload(state: &AppState, key: &str) -> Result<NarrationInput> {
    let (ext, bytes) = staged_narration(state, key)?;
    frozen(ext, bytes)
}

pub(super) fn drafts(
    state: &AppState,
    pages: &[Value],
    inputs: &[SceneInput],
) -> Result<Vec<SceneDraft>> {
    inputs
        .iter()
        .zip(pages)
        .enumerate()
        .map(|(index, (input, page))| {
            check_line(&input.narration, &input.subtitle)?;
            scene_revision::check(input, page, None)?;
            let narration_input = match requested_narration(input) {
                Some(key) => upload(state, key)?,
                None => NarrationInput::Drop,
            };
            Ok(SceneDraft {
                position: index as i64 + 1,
                narration: input.narration.trim().to_owned(),
                subtitle: input.subtitle.trim().to_owned(),
                slide_text: slide_text(page),
                narration_input,
                audit: SceneAudit::from_page(Some(page)),
            })
        })
        .collect()
}

pub(super) async fn speak(
    state: &AppState,
    scenes: &mut [SceneDraft],
    task: &crate::studio_jobs::Ticket,
) -> Result<()> {
    let missing = scenes
        .iter()
        .filter(|scene| matches!(scene.narration_input, NarrationInput::Drop))
        .count();
    if missing == 0 {
        return Ok(());
    }
    let provider = providers::snapshot(state, None).await?;
    providers::check_speech_provider(&provider)?;
    crate::usage_ledger::preflight_speech(state, missing).await?;
    for scene in scenes {
        if !matches!(scene.narration_input, NarrationInput::Drop) {
            continue;
        }
        tasks::check(state, task).await?;
        let bytes =
            providers::synthesize_speech(state, &provider, &scene.narration, "alloy").await?;
        let ext = if bytes.starts_with(b"RIFF") {
            "wav"
        } else if bytes.starts_with(b"ID3") || bytes.first() == Some(&0xFF) {
            "mp3"
        } else {
            return Err(ApiError::provider("语音合成返回了无法识别的音频格式"));
        };
        scene.narration_input = tokio::task::spawn_blocking(move || frozen(ext, bytes))
            .await
            .map_err(|_| ApiError::internal("语音合成音频校验中断"))?
            .map_err(|_| ApiError::provider("语音合成返回的音频无法解码或大小超限"))?;
    }
    Ok(())
}
