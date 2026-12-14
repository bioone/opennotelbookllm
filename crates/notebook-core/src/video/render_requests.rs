//! Resolve request scope before handing work over to the encoder.
use super::publication::Render;
use super::*;
use crate::{jobs::conflict, studio_jobs::Ticket};

pub(super) async fn create_video(
    state: AppState,
    deck_id: String,
    body: CreateBody,
    task: Ticket,
) -> Result<Json<Value>> {
    let deck = deck_id.clone();
    let count = body.scenes.len();
    let pages = state
        .db_read(move |db| checked_pages(db, &deck, count))
        .await?;
    let workspace = state.clone();
    let mut drafts =
        tokio::task::spawn_blocking(move || preflight::drafts(&workspace, &pages, &body.scenes))
            .await
            .map_err(|_| ApiError::internal("旁白音频预检中断"))??;
    if body.speak {
        preflight::speak(&state, &mut drafts, &task).await?;
    }
    let render = Render {
        id: id(),
        deck: deck_id,
        drafts,
        target: None,
        previous: Vec::new(),
    };
    Ok(Json(render.run(&state, task).await?))
}

pub(super) async fn replace_scene(
    state: AppState,
    render_id: String,
    position: i64,
    body: SceneInput,
    task: Ticket,
) -> Result<Json<Value>> {
    check_line(&body.narration, &body.subtitle)?;
    let lock = state.session_lock(&format!("video:{render_id}")).await;
    let _guard = lock.lock().await;
    tasks::check(&state, &task).await?;
    let files = state.clone();
    let render = state
        .db_read(move |db| {
            let deck_id: String = db
                .query_row(
                    "SELECT deck_id FROM video_renders WHERE id=?1",
                    [&render_id],
                    |r| r.get(0),
                )
                .optional()?
                .ok_or_else(|| ApiError::missing("视频"))?;
            let rows = rows_for(db, &render_id)?;
            let original = rows
                .iter()
                .find(|row| row.position == position)
                .ok_or_else(|| ApiError::missing("视频场景"))?;
            let previous = rows
                .iter()
                .map(|row| (row.position, row.segment_sha256.clone()))
                .collect();
            let mut audits = scene_revision::audits(db, &render_id)?;
            let stored = audits
                .get(&position)
                .filter(|audit| !audit.page_id.is_empty())
                .ok_or_else(|| {
                    conflict("这一场没有记录稳定的页身份，不能按位置猜测，请重新生成整份讲解视频")
                })?;
            if body.base_revision_id.as_deref().is_some_and(|base| {
                stored.evidence["binding"]["revision_id"].as_str() != Some(base)
            }) {
                return Err(conflict("这一场已有新修订，请重新打开视频后核对"));
            }
            let deck = crate::slides::load_deck(db, &deck_id)?;
            let page = deck["pages"]
                .as_array()
                .and_then(|pages| pages.iter().find(|page| page["id"] == stored.page_id))
                .ok_or_else(|| {
                    conflict(
                        "这一场绑定的页已不在幻灯片里，不能按新位置重绑，请重新生成整份讲解视频",
                    )
                })?;
            if page["review_state"] == "needs_review" {
                return Err(ApiError::validation(format!(
                    "第 {position} 页的来源数值已变，先完成核对，才能只重建这一场"
                )));
            }
            scene_revision::check(&body, page, Some(&stored.evidence))?;
            let same_basis = scene_revision::same_page(stored, page);
            let narration = body.narration.trim();
            let subtitle = body.subtitle.trim();
            if !same_basis && narration == original.narration && subtitle == original.subtitle {
                return Err(conflict("页面依据已变，请复核并修改原旁白或字幕后再重建"));
            }
            let directory = video_dir(&files, &render_id);
            let audio = match requested_narration(&body) {
                Some(key) => preflight::upload(&files, key)?,
                None if same_basis
                    && narration == original.narration
                    && scene_revision::bound(stored, original, &directory) =>
                {
                    NarrationInput::Keep
                }
                None => NarrationInput::Drop,
            };
            let mut replacement = Some(SceneDraft {
                position,
                narration: narration.to_owned(),
                subtitle: subtitle.to_owned(),
                slide_text: slide_text(page),
                narration_input: audio,
                audit: SceneAudit::from_page(Some(page)),
            });
            let mut drafts = Vec::with_capacity(rows.len());
            for row in rows {
                if row.position == position {
                    drafts.push(replacement.take().ok_or_else(|| conflict("场景位置重复"))?);
                } else {
                    let audit = audits
                        .remove(&row.position)
                        .unwrap_or_else(|| SceneAudit::from_page(None));
                    if audit.evidence["binding"].is_object()
                        && !scene_revision::bound(&audit, &row, &directory)
                    {
                        return Err(conflict("其他场景的音频或内容已变，请先核对这些场景"));
                    }
                    drafts.push(SceneDraft {
                        position: row.position,
                        narration: row.narration,
                        subtitle: row.subtitle,
                        slide_text: row.slide_text,
                        narration_input: NarrationInput::Keep,
                        audit,
                    });
                }
            }
            Ok(Render {
                id: render_id,
                deck: deck_id,
                drafts,
                target: Some(position),
                previous,
            })
        })
        .await?;
    Ok(Json(render.run(&state, task).await?))
}
