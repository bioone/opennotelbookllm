//! Main-process-only extraction handoff. The renderer never sees an asset key.
use super::{KIND, Recipe, assets::Asset, launch};
use crate::{ApiError, AppState, Result, api, now, store};
use axum::{
    Json,
    extract::{Path, State},
};
use rusqlite::{Connection, OptionalExtension, TransactionBehavior, params};
use serde::Deserialize;
use serde_json::{Value, json};
use tokio::sync::oneshot;

fn waiting_file(db: &Connection, job: &str) -> Result<Option<(String, String)>> {
    Ok(db.query_row("SELECT asset_name,recipe FROM jobs JOIN source_imports ON jobs.id=job_id
        WHERE jobs.id=?1 AND kind=?2 AND status='queued' AND phase='extract' AND asset_name IS NOT NULL AND input IS NOT NULL",
        params![job,KIND], |r| Ok((r.get(0)?,r.get(1)?)))
        .optional()?)
}

pub(super) async fn file_input(
    State(state): State<AppState>,
    Path(job): Path<String>,
) -> Result<Json<Option<Value>>> {
    Ok(Json(
        state
            .db(move |db| Ok(waiting_file(db, &job)?.map(|(asset, _)| json!({"asset":asset}))))
            .await?,
    ))
}

#[derive(Deserialize)]
#[serde(rename_all = "snake_case")]
enum Failure {
    Unreadable,
    Encoding,
    Empty,
    TooLarge,
    Timeout,
    Pdf,
    Document,
    EmptyDocument,
    Ocr,
    OcrEmpty,
}

impl Failure {
    fn message(self) -> &'static str {
        match self {
            Self::Unreadable => "文件副本无法读取，请重新选择文件",
            Self::Encoding => "文本编码无法识别或正文损坏，请另存为 UTF-8 后重新选择",
            Self::Empty => "没有可提取的正文，请检查文件后重新选择",
            Self::TooLarge => "文件的大小、页数或正文超出限制，请拆分后重新选择",
            Self::Timeout => "文件解析超时，请拆分文件后重试",
            Self::Pdf => "PDF 无法解析；如果文件已加密，请先解密后重新选择",
            Self::Document => {
                "文档无法解析；请确认格式和扩展名一致，解密或另存为标准格式后重新选择"
            }
            Self::EmptyDocument => "文档没有可提取的正文；如果只有图片，请先转为文字后重新选择",
            Self::Ocr => "扫描件 OCR 失败，请检查文件或重新安装桌面应用",
            Self::OcrEmpty => "扫描件没有识别到正文，请尝试更清晰的扫描件",
        }
    }
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
pub(super) struct FilePayload {
    pages: Option<Vec<store::Page>>,
    error: Option<Failure>,
    #[serde(default)]
    transcribe: bool,
    /// Glyph boxes per page number. Kept out of `Page` so the parsed-text path
    /// is untouched, and a scanned page simply sends none.
    #[serde(default)]
    geometry: Option<std::collections::BTreeMap<i64, Value>>,
    #[serde(default)]
    cells: Vec<IncomingCell>,
}

#[derive(Deserialize)]
struct IncomingCell {
    sheet: String,
    coordinate: String,
    raw: String,
    unit: Option<String>,
    missing: bool,
}

enum HandoffInput {
    Pages(Result<Vec<store::Page>>),
    TranscribeAudio,
}

pub(super) async fn finish_file(
    State(state): State<AppState>,
    Path(job): Path<String>,
    Json(input): Json<FilePayload>,
) -> Result<Json<Value>> {
    let geometry = input.geometry.clone().unwrap_or_default();
    let cells = input.cells.iter().map(|cell| store::ImportedCell {
        sheet: cell.sheet.clone(),
        coordinate: cell.coordinate.clone(),
        raw: cell.raw.clone(),
        unit: cell.unit.clone(),
        missing: cell.missing,
    }).collect();
    let payload = match (input.pages, input.error, input.transcribe) {
        (Some(pages), None, false) => HandoffInput::Pages(Ok(pages)),
        (None, Some(error), false) => HandoffInput::Pages(Err(ApiError::validation(error.message()))),
        (None, None, true) => HandoffInput::TranscribeAudio,
        _ => return Err(ApiError::validation("文件解析必须提交页面、音频转录指令或错误")),
    };
    let (sender, receiver) = oneshot::channel();
    tokio::spawn(async move {
        let _ = sender.send(handoff(&state, job, payload, geometry, cells).await);
    });
    Ok(Json(
        receiver
            .await
            .map_err(|_| ApiError::internal("文件解析交接中断"))??,
    ))
}

async fn handoff(
    state: &AppState,
    job: String,
    input: HandoffInput,
    geometry: std::collections::BTreeMap<i64, Value>,
    cells: Vec<store::ImportedCell>,
) -> Result<Value> {
    let pending = job.clone();
    let directory = state.assets.clone();
    let (waiting, original) = state
        .db(move |db| {
            let receipt = store::job(db, &pending)?;
            Ok((waiting_file(db, &pending)?, receipt))
        })
        .await?;
    let Some((name, encoded)) = waiting else {
        return Ok(original);
    };
    let mut recipe: Recipe = serde_json::from_str(&encoded)?;
    let prepared = async {
        let asset = Asset::parse(&name)?;
        let staged_path = asset.staged(&directory)?;
        let pages = match input {
            HandoffInput::Pages(res) => res?,
            HandoffInput::TranscribeAudio => {
                if asset.kind != "audio" {
                    return Err(ApiError::validation("仅音频文件可使用语音转录流程"));
                }
                let raw_bytes = tokio::fs::read(&staged_path)
                    .await
                    .map_err(|_| ApiError::validation("音频副本无法读取，请重新选择文件"))?;
                let normalized = tokio::task::spawn_blocking(move || {
                    notebook_audio_preprocess::preprocess(
                        &raw_bytes,
                        notebook_audio_preprocess::PreprocessOptions::default(),
                    )
                })
                .await
                .map_err(|_| ApiError::internal("音频重采样任务中断"))?
                .map_err(|err| {
                    ApiError::validation(format!("音频格式不受支持或超出限制（{err}）"))
                })?;
                let stt_provider = crate::providers::snapshot(state, None).await?;
                let transcript =
                    crate::providers::transcribe_audio(state, &stt_provider, &normalized.wav)
                        .await?;
                vec![store::Page {
                    page: None,
                    text: transcript,
                }]
            }
        };
        api::validate_pages(&pages)?;
        if asset.kind == "pdf" && pages.iter().any(|p| p.page.is_none()) {
            return Err(ApiError::validation("PDF 页面必须包含真实页码"));
        }
        if asset.kind != "pdf" && (pages.len() != 1 || pages[0].page.is_some()) {
            return Err(ApiError::validation("非 PDF 文件不能提交虚构的页码"));
        }
        let models = recipe.resume(state).await?;
        Ok::<_, ApiError>((models, pages))
    }
    .await;
    let error = prepared.as_ref().err().map(|cause| cause.message.clone());
    let (receipt, accepted) = state
        .db(move |db| {
            let tx = db.transaction_with_behavior(TransactionBehavior::Immediate)?;
            let accepted = if waiting_file(&tx, &job)?.is_none() {
                false
            } else if let Some(error) = error {
                store::set_job(&tx, &job, "failed", Some(&error))?;
                false
            } else {
                tx.execute(
                    "UPDATE jobs SET phase='queued',updated_at=?1 WHERE id=?2",
                    params![now(), job],
                )?;
                true
            };
            let receipt = store::job(&tx, &job)?;
            tx.commit()?;
            Ok((receipt, accepted))
        })
        .await?;
    if accepted && let Ok((models, pages)) = prepared {
        launch(state, &receipt, &recipe.notebooks, &models, Some(pages), geometry, cells);
    }
    Ok(receipt)
}
