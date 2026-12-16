use crate::{
    ApiError, AppState, Result, anchors, citation_resolve, egress, evidence, id, insights, note_origins,
    now,
    optional_text,
    providers, record_index::Kind, required, retrieval, source_library, source_selection, store,
    transfer, transformations,
};
use axum::{
    Json, Router,
    extract::{DefaultBodyLimit, Path, Query, Request, State},
    http::StatusCode,
    middleware::{self, Next},
    response::Response,
    routing::{delete, get, post},
};
use rusqlite::{Connection, OptionalExtension, TransactionBehavior, params};
use serde::Deserialize;
use serde_json::{Value, json};
use std::collections::{BTreeSet, HashMap, HashSet};

mod notes;

pub fn router(state: AppState) -> Router {
    Router::new()
        .merge(crate::ask::routes())
        .merge(crate::source_chat::routes())
        .merge(notes::routes())
        .merge(crate::note_revisions::routes())
        .merge(crate::source_library::routes())
        .merge(crate::source_guide::routes())
        .merge(crate::source_tags::routes())
        .merge(crate::jobs::routes())
        .merge(crate::usage_ledger::routes())
        .merge(crate::job_notifications::routes())
        .merge(crate::job_steps::routes())
        .merge(crate::artifacts::routes())
        .merge(crate::data_tables::routes())
        .merge(crate::interactive::routes())
        .merge(crate::outbound_tools::routes())
        .merge(crate::research_candidates::routes())
        .merge(crate::portable_copy::routes())
        .merge(crate::connected_apps::routes())
        .merge(crate::research_reports::routes())
        .merge(crate::slides::routes())
        .merge(crate::video::routes())
        .merge(crate::learning::routes())
        .merge(crate::memory::routes())
        .merge(crate::personalization::routes())
        .merge(crate::mind_maps::routes())
        .merge(crate::quizzes::routes())
        .merge(crate::learning_overviews::routes())
        .merge(crate::infographics::routes())
        .merge(crate::visual_answers::routes())
        .merge(crate::podcast_playback::routes())
        .merge(crate::index_rebuild::routes())
        .merge(crate::source_imports::routes())
        .route("/api/health", get(health))
        .route("/api/notebooks", get(notebooks).post(create_notebook))
        .route(
            "/api/notebooks/{id}",
            axum::routing::patch(update_notebook).delete(delete_notebook),
        )
        .route("/api/notebooks/{id}/workspace", get(workspace))
        .route("/api/notebooks/{id}/export", get(export_notebook))
        .route("/api/notebooks/{id}/delete-preview", get(notebook_delete_preview))
        .route(
            "/api/notebooks/{notebook_id}/sources/{source_id}",
            post(link_source).delete(unlink_source),
        )
        .route("/api/sources", post(create_source))
        .route("/api/sources/{id}", get(source_detail))
        .route("/api/sources/{id}/insights", get(insights::list_library))
        .route(
            "/api/sources/{id}/imported-insights",
            post(insights::import_existing),
        )
        .route(
            "/api/sources/{source_id}/insights/{insight_id}",
            get(insights::get_library),
        )
        .route(
            "/api/notebooks/{notebook_id}/sources/{source_id}/insights",
            get(insights::list).post(insights::start),
        )
        .route(
            "/api/notebooks/{notebook_id}/sources/{source_id}/insights/{insight_id}",
            get(insights::get).delete(insights::remove),
        )
        .route(
            "/api/notebooks/{notebook_id}/sources/{source_id}/insights/{insight_id}/save-as-note",
            post(insights::save_as_note),
        )
        .route("/api/search", post(search))
        .route(
            "/api/notebooks/{notebook_id}/messages/{message_id}/save-as-note",
            post(save_answer_as_note),
        )
        .route(
            "/api/notebooks/{notebook_id}/notes/{note_id}/citations/{label}/resolve",
            get(resolve_note_citation),
        )
        .route(
            "/api/notebooks/{notebook_id}/messages/{message_id}/citations/{label}/resolve",
            get(resolve_message_citation),
        )
        .route("/api/source-versions/{version_id}", get(source_version_detail))
        .route("/api/sources/{id}/anchors", get(source_anchor))
        .route("/api/sources/{id}/cells", get(source_cells))
        .route(
            "/api/egress-policy",
            get(egress_policy).patch(update_egress_policy),
        )
        .route("/api/sessions", post(create_session))
        .route(
            "/api/sessions/{id}",
            get(session_detail).patch(rename_session).delete(delete_session),
        )
        .route(
            "/api/sessions/{id}/imported-turns",
            post(import_turn),
        )
        .merge(crate::notebook_chat::routes())
        .route("/api/providers", get(list_providers).post(save_provider))
        .route("/api/providers/test", post(test_provider))
        .route("/api/providers/models", post(discover_provider_models))
        .route("/api/providers/{id}", delete(delete_provider))
        .merge(transformations::routes())
        .merge(crate::podcast::routes())
        .route("/api/credentials/decrypt", post(decrypt_credentials))
        .route("/api/transformations/{id}/run", post(run_transformation))
        .route(
            "/api/import",
            post(import_notebook).layer(DefaultBodyLimit::max(256 * 1024 * 1024)),
        )
        .fallback(|| async { ApiError::missing("接口") })
        .layer(DefaultBodyLimit::max(32 * 1024 * 1024))
        .layer(middleware::from_fn_with_state(state.clone(), authenticate))
        .with_state(state)
}
async fn authenticate(
    State(state): State<AppState>,
    request: Request,
    next: Next,
) -> std::result::Result<Response, ApiError> {
    let expected = format!("Bearer {}", state.token);
    let actual = request
        .headers()
        .get("authorization")
        .and_then(|v| v.to_str().ok())
        .unwrap_or_default();
    let valid = actual.len() == expected.len()
        && actual
            .bytes()
            .zip(expected.bytes())
            .fold(0u8, |d, (a, b)| d | (a ^ b))
            == 0;
    if !valid {
        return Err(ApiError {
            status: StatusCode::UNAUTHORIZED,
            code: "validation",
            message: "本地服务认证失败，请重启桌面应用".into(),
        });
    }
    Ok(next.run(request).await)
}
async fn health() -> Json<Value> {
    Json(
        json!({"status":"ok","version":env!("CARGO_PKG_VERSION"),"storage":"sqlite","runtime":"rust"}),
    )
}
async fn notebooks(State(state): State<AppState>) -> Result<Json<Value>> {
    Ok(Json(json!(state.db(|db| store::list_notebooks(db)).await?)))
}
async fn create_notebook(
    State(state): State<AppState>,
    Json(body): Json<Value>,
) -> Result<Json<Value>> {
    let name = required(&body, "name", 200)?;
    let description = optional_text(&body, "description", 20_000)?.unwrap_or_default();
    Ok(Json(
        state
            .db(move |db| store::create_notebook(db, &name, &description))
            .await?,
    ))
}
async fn update_notebook(
    State(state): State<AppState>,
    Path(id): Path<String>,
    Json(body): Json<Value>,
) -> Result<Json<Value>> {
    let name = optional_text(&body, "name", 200)?;
    if name.as_ref().is_some_and(|n| n.trim().is_empty()) {
        return Err(ApiError::validation("笔记本名称不能为空"));
    }
    let description = optional_text(&body, "description", 20_000)?;
    let archived = body
        .get("archived")
        .map(|v| {
            v.as_bool()
                .ok_or_else(|| ApiError::validation("archived 必须是布尔值"))
        })
        .transpose()?;
    let change_settings = body.get("chat_settings").is_some();
    let chat_settings = body
        .get("chat_settings")
        .filter(|value| !value.is_null())
        .map(|value| -> Result<String> {
            let settings = crate::notebook_chat::settings::ChatSettings::parse(value)?;
            Ok(serde_json::to_string(&settings)?)
        })
        .transpose()?;
    Ok(Json(state.db(move |db| {
        store::notebook(db, &id)?;
        db.execute(
            "UPDATE notebooks
             SET name=COALESCE(?1,name),description=COALESCE(?2,description),
                 archived=COALESCE(?3,archived),updated_at=?4,
                 chat_settings=CASE WHEN ?5 THEN ?6 ELSE chat_settings END
             WHERE id=?7",
            params![name, description, archived, now(), change_settings, chat_settings, id],
        )?;
        store::notebook(db, &id)
    }).await?))
}
/// The write-transaction body of `DELETE /api/notebooks/{id}`. Kept as one
/// function so the caller commits cancellation, the ownership-based learning
/// purge and the notebook row atomically: on any error nothing is committed and
/// the notebook stays readable. The learning store keeps data under keys that
/// carry no notebook id (wrong-answer notes and re-practice scopes keyed by
/// attempt/question/quiz, help rows keyed by attempt), so each module resolves
/// ownership through this notebook's quizzes and attempts first; rows that
/// cannot be proven owned are never touched here.
pub(crate) fn delete_notebook_rows(tx: &Connection, id: &str) -> Result<Value> {
    store::notebook(tx, id)?;
    crate::research_reports::cancel_for_notebook(tx, id)?;
    crate::studio_jobs::cancel_for_notebook(tx, id)?;
    tx.execute("UPDATE jobs SET status='cancelled',error='关联笔记本已删除',updated_at=?1 WHERE notebook_id=?2 AND status IN ('queued','running')",params![now(),id])?;
    let memory_rows = crate::memory::purge_notebook(tx, id)?;
    let author_rows = crate::personalization::authorship::purge_notebook(tx, id)?;
    let style_rows = crate::personalization::style::purge_notebook(tx, id)?;
    let journal_rows = crate::learning::purge_journal(tx, id)?;
    let relations_rows = crate::learning::purge_relations(tx, id)?;
    let wrong = crate::quizzes::purge_wrong_answers(tx, id)?;
    let help_rows = crate::learning::purge_help_for_notebook(tx, id)?;
    tx.execute("DELETE FROM notebooks WHERE id=?1",[id])?;
    Ok(json!({
        "memory_rows": memory_rows,
        "author_rows": author_rows,
        "style_rows": style_rows,
        "journal_rows": journal_rows,
        "relations_documents": relations_rows,
        "wrong_answer_notes": wrong.notes,
        "practice_scopes": wrong.practice_scopes,
        "help_rows": help_rows,
    }))
}
async fn delete_notebook(
    State(state): State<AppState>,
    Path(id): Path<String>,
) -> Result<Json<Value>> {
    let assets = state.assets.clone();
    let cleanup = state.db(move|db|{
        let tx = db.transaction()?;
        let cleanup = delete_notebook_rows(&tx, &id)?;
        tx.commit()?;
        let _ = crate::podcast::cleanup_orphan_audio(db, &assets);
        Ok(cleanup)
    }).await?;
    state.job_cancellations.send_replace(());
    Ok(Json(json!({"ok":true,"cleanup":cleanup})))
}

#[derive(Deserialize)]
struct DeletePreviewQuery {
    /// `learning` (or `all`) adds the learning-cleanup inventory. Left absent,
    /// the response keeps exactly its four historical fields, so existing
    /// consumers read the same shape they always did.
    #[serde(default)]
    include: Option<String>,
}
async fn notebook_delete_preview(
    State(state): State<AppState>,
    Path(id): Path<String>,
    Query(query): Query<DeletePreviewQuery>,
) -> Result<Json<Value>> {
    let include_learning = query
        .include
        .as_deref()
        .is_some_and(|value| value == "learning" || value == "all");
    Ok(Json(
        state
            .db_read(move |db| {
                store::notebook(db, &id)?;
                let note_count: i64 = db.query_row(
                    "SELECT COUNT(*) FROM notes WHERE notebook_id=?1",
                    [&id],
                    |r| r.get(0),
                )?;
                let session_count: i64 = db.query_row(
                    "SELECT COUNT(*) FROM sessions WHERE notebook_id=?1",
                    [&id],
                    |r| r.get(0),
                )?;
                let exclusive_source_count: i64 = db.query_row(
                    "SELECT COUNT(*) FROM notebook_sources ns WHERE ns.notebook_id=?1
                     AND NOT EXISTS(SELECT 1 FROM notebook_sources other WHERE other.source_id=ns.source_id AND other.notebook_id!=?1)",
                    [&id],
                    |r| r.get(0),
                )?;
                let shared_source_count: i64 = db.query_row(
                    "SELECT COUNT(*) FROM notebook_sources ns WHERE ns.notebook_id=?1
                     AND EXISTS(SELECT 1 FROM notebook_sources other WHERE other.source_id=ns.source_id AND other.notebook_id!=?1)",
                    [&id],
                    |r| r.get(0),
                )?;
                let mut preview = json!({
                    "note_count": note_count,
                    "session_count": session_count,
                    "exclusive_source_count": exclusive_source_count,
                    "shared_source_count": shared_source_count,
                });
                if include_learning {
                    let quiz_count: i64 = db.query_row(
                        "SELECT COUNT(*) FROM quizzes WHERE notebook_id=?1",
                        [&id],
                        |r| r.get(0),
                    )?;
                    let attempt_count: i64 = db.query_row(
                        "SELECT COUNT(*) FROM quiz_attempts a JOIN quizzes q ON q.id=a.quiz_id WHERE q.notebook_id=?1",
                        [&id],
                        |r| r.get(0),
                    )?;
                    let wrong = crate::quizzes::count_wrong_answers(db, &id)?;
                    let wrong_orphans = crate::quizzes::wrong_answer_orphans(db)?;
                    preview["learning_cleanup"] = json!({
                        "memory_entries": crate::memory::count_notebook(db, &id)?,
                        "journal_rows": crate::learning::count_journal(db, &id)?,
                        "relations_edges": crate::learning::count_relations(db, &id)?,
                        "quizzes": quiz_count,
                        "attempts": attempt_count,
                        "wrong_answer_notes": wrong.notes,
                        "practice_scopes": wrong.practice_scopes,
                        "help_rows": crate::learning::count_help_for_notebook(db, &id)?,
                        // Rows that cannot be proven owned by any notebook are
                        // listed here and never deleted by this operation.
                        "orphan_candidates": {
                            "wrong_answer_notes": wrong_orphans.notes,
                            "practice_scopes": wrong_orphans.practice_scopes,
                            "help_rows": crate::learning::count_orphan_help(db)?,
                            "notebook_documents": crate::memory::count_orphans(db)?
                                + crate::learning::count_orphan_journal(db)?
                                + crate::learning::count_orphan_relations(db)?,
                        },
                    });
                }
                Ok(preview)
            })
            .await?,
    ))
}
async fn workspace(State(state): State<AppState>, Path(id): Path<String>) -> Result<Json<Value>> {
    Ok(Json(state.db_read(move |db| {
        let notebook = store::notebook(db, &id)?;
        let mut sources = store::list_sources(db, &id)?;
        let mut sheets = db.prepare(
            "SELECT c.source_id,c.sheet FROM notebook_sources ns
             JOIN sources s ON s.id=ns.source_id AND s.status='ready'
             JOIN source_cells c ON c.source_id=s.id
             WHERE ns.notebook_id=?1
             GROUP BY c.source_id,c.sheet ORDER BY c.source_id,MIN(c.ordinal)",
        )?;
        let mut by_source = HashMap::<String, Vec<String>>::new();
        for row in sheets.query_map([&id], |row| Ok((row.get(0)?, row.get(1)?)))? {
            let (source_id, sheet) = row?;
            by_source.entry(source_id).or_default().push(sheet);
        }
        for source in &mut sources {
            if let Some(sheets) = source["id"].as_str().and_then(|id| by_source.remove(id)) {
                source["table_sheets"] = json!(sheets);
            }
        }
        Ok(json!({
            "notebook": notebook,
            "sources": sources,
            "notes": store::list_notes(db, &id)?,
            "sessions": store::list_sessions(db, &id)?,
            "jobs": store::list_jobs(db, &id)?,
            "artifacts": crate::artifacts::list_for_notebook(db, &id)?,
            "artifact_catalog": crate::artifact_catalog::summaries(db, &id)?,
            "decks": crate::learning::list_for_notebook(db, &id)?,
            "data_tables": crate::data_tables::list_for_notebook(db, &id)?,
            "mind_maps": crate::mind_maps::list_for_notebook(db, &id)?,
            "quizzes": crate::quizzes::list_for_notebook(db, &id)?,
            "learning_overviews": crate::learning_overviews::list_for_notebook(db, &id)?,
            "short_videos": crate::video::shorts::list_for_notebook(db, &id)?,
            "infographics": crate::infographics::list_for_notebook(db, &id)?,
            "cinematic_videos": crate::video::cinematic::list_for_notebook(db, &id)?,
            "slides": crate::slides::list_for_notebook(db, &id)?,
            "visual_answers": crate::visual_answers::list_for_notebook(db, &id)?,
        }))
    }).await?))
}

pub fn validate_pages(pages: &[store::Page]) -> Result<()> {
    if pages.is_empty() || pages.len() > 10_000 {
        return Err(ApiError::validation("页面数量必须在 1 到 10000 之间"));
    }
    let mut count = 0usize;
    let mut previous = 0;
    for page in pages {
        count += page.text.chars().count();
        if count > 8_000_000 {
            return Err(ApiError::validation(
                "本版单份资料最多支持 800 万字符，请拆分后导入",
            ));
        }
        if page.text.contains('\0') {
            return Err(ApiError::validation("资料包含空字符，不是受支持的纯文本"));
        }
        if let Some(number) = page.page {
            if number <= previous || number > 100_000 {
                return Err(ApiError::validation(
                    "PDF 页码必须是从 1 开始严格递增的整数",
                ));
            }
            previous = number;
        }
    }
    if pages.iter().all(|p| p.text.trim().is_empty()) {
        return Err(ApiError::validation(
            "没有提取到文字；扫描版 PDF 需要先进行 OCR",
        ));
    }
    Ok(())
}
async fn create_source(
    State(state): State<AppState>,
    Json(body): Json<Value>,
) -> Result<Json<Value>> {
    let notebook_id = body
        .get("notebook_id")
        .map(|_| required(&body, "notebook_id", 100))
        .transpose()?;
    let title = required(&body, "title", 500)?;
    let kind = optional_text(&body, "kind", 20)?.unwrap_or_else(|| "text".into());
    // A flat document is text with no page numbers and no chapter outline. It
    // is what a source without a parse structure looks like.
    if !matches!(kind.as_str(), "text" | "pdf" | "markdown" | "web" | "document") {
        return Err(ApiError::validation("不支持的资料类型"));
    }
    if kind == "pdf" && body.get("pages").is_none() {
        return Err(ApiError::validation(
            "PDF 资料必须通过文件提取提供真实页面，不能仅标记一段文本为 PDF",
        ));
    }
    let url = optional_text(&body, "url", 8192)?;
    let mut final_url: Option<String> = None;
    let mut media: Option<source_library::WebMedia> = None;
    let pages = if body.get("pages").is_some() {
        let pages: Vec<store::Page> = serde_json::from_value(body["pages"].clone())
            .map_err(|_| ApiError::validation("pages 必须是包含 page 与 text 的列表"))?;
        if kind == "pdf" && pages.iter().any(|p| p.page.is_none()) {
            return Err(ApiError::validation("PDF 页面必须包含真实页码"));
        }
        pages
    } else if let Some(content) = optional_text(&body, "content", 8_000_000)? {
        vec![store::Page {
            page: None,
            text: content,
        }]
    } else if kind == "web" {
        let url_value = url
            .as_deref()
            .ok_or_else(|| ApiError::validation("请输入网页 URL"))?;
        // The address is the one the user typed in this request, which is what
        // makes the fetch a directed departure rather than a content one.
        let fetched =
            providers::fetch_web_source(&state, egress::Directed::UserNamedFetch, url_value).await?;
        // `url` keeps the address the user asked for, because that is the
        // provenance a refresh replays and the identity a second import matches.
        // Where the fetch actually landed is review information, not identity.
        final_url = Some(fetched.url.clone());
        media = Some(source_library::WebMedia::from_content(&fetched));
        vec![store::Page {
            page: None,
            text: fetched.text,
        }]
    } else {
        return Err(ApiError::validation("请提供资料正文或 PDF 页面文本"));
    };
    if kind == "document" && pages.iter().any(|page| page.page.is_some()) {
        return Err(ApiError::validation("文档资料不能包含页码"));
    }
    validate_pages(&pages)?;
    let source = state
            .db(move |db| {
                let tx = db.transaction()?;
                // A web source is identified by its address, so two addresses
                // serving the same words stay two sources.
                let identity = match url.as_deref() {
                    Some(address) if kind == "web" => {
                        store::SourceIdentity::web_url(address)?
                    }
                    _ => store::SourceIdentity::LegacyContent,
                };
                // The body the request carries, kept for the media check: a
                // snapshot that did not create the row may only be written when
                // it is the same generation as the stored text, or the cues and
                // the landing address would be paired with other words.
                let incoming = store::content_version_hash(&kind, &pages)?;
                let body = pages
                    .iter()
                    .map(|page| page.text.as_str())
                    .collect::<Vec<_>>()
                    .join("\n\n");
                let (source, created) = store::insert_library_source_with_identity(
                    &tx,
                    notebook_id.as_deref(),
                    &title,
                    &kind,
                    pages,
                    url.clone(),
                    identity,
                )?;
                let source_id = source["id"].as_str().unwrap_or_default();
                let same_body = created || source["content_hash"].as_str() == Some(incoming.as_str());
                if same_body {
                    if let Some(address) = final_url.as_deref() {
                        tx.execute(
                            "UPDATE sources SET final_url=?1 WHERE id=?2",
                            rusqlite::params![address, source_id],
                        )?;
                    }
                    // A video's caption/description distinction must survive so
                    // the reader can say which one it is, and only a caption
                    // track may offer per-sentence time jumping. The note
                    // explains any fallback in the video's own words instead of
                    // reading as a transcript. Writing an empty snapshot clears
                    // the previous generation's track.
                    if let Some(media) = media.as_ref() {
                        media.write(&tx, source_id, &body)?;
                    }
                }
                let _ = created;
                let source_id = source["id"].as_str().unwrap_or_default().to_owned();
                tx.commit()?;
                store::source(db, &source_id)
            })
            .await?;
    retrieval::lexical_index::after_import(&state);
    Ok(Json(source))
}
/// The source with its text, chunks and block structure.
///
/// Blocks ride on this route instead of one of their own because the desktop
/// request policy (`apps/desktop/electron/policy.cjs`) only knows the routes it
/// lists, and this is the one source-level read a reader already reaches. The
/// list is derived from the PDF text layer, so it only exists for pages that
/// have one and is empty for every other kind of source.
async fn source_detail(
    State(state): State<AppState>,
    Path(id): Path<String>,
) -> Result<Json<Value>> {
    let assets = state.assets.clone();
    Ok(Json(
        state
            .db_read(move |db| {
                let mut detail = store::source_detail(db, &id)?;
                detail["blocks"] = json!(store::doc_blocks(db, &id)?);
                if uuid::Uuid::parse_str(&id).is_ok_and(|uuid| uuid.to_string() == id) {
                    let kind = &detail["source"]["kind"];
                    let present = |extension: &str| {
                        assets.join(format!("{id}.{extension}")).symlink_metadata()
                            .is_ok_and(|stat| stat.file_type().is_file())
                    };
                    if kind == "pdf" && present("pdf") {
                        detail["visual_kind"] = json!("pdf");
                    }
                }
                Ok(detail)
            })
            .await?,
    ))
}
async fn link_source(
    State(state): State<AppState>,
    Path((notebook_id, source_id)): Path<(String, String)>,
) -> Result<Json<Value>> {
    Ok(Json(
        state
            .db(move |db| {
                store::notebook(db, &notebook_id)?;
                store::source(db, &source_id)?;
                db.execute(
                    "INSERT OR IGNORE INTO notebook_sources(notebook_id,source_id) VALUES(?1,?2)",
                    params![notebook_id, source_id],
                )?;
                store::touch(db, &notebook_id)?;
                store::source(db, &source_id)
            })
            .await?,
    ))
}
async fn unlink_source(
    State(state): State<AppState>,
    Path((notebook_id, source_id)): Path<(String, String)>,
) -> Result<Json<Value>> {
    state
        .db(move |db| {
            let tx = db.transaction_with_behavior(TransactionBehavior::Immediate)?;
            store::notebook(&tx, &notebook_id)?;
            let removed = tx.execute(
                "DELETE FROM notebook_sources WHERE notebook_id=?1 AND source_id=?2",
                params![notebook_id, source_id],
            )?;
            if removed != 0 {
                tx.execute(
                    "UPDATE jobs SET status='cancelled',error='资料已从笔记本移除',updated_at=?1
                     WHERE notebook_id=?2 AND source_id=?3
                     AND status IN ('queued','running')",
                    params![now(), notebook_id, source_id],
                )?;
            }
            store::touch(&tx, &notebook_id)?;
            tx.commit()?;
            Ok(())
        })
        .await?;
    Ok(Json(json!({"ok":true})))
}

/// Where a dense read is allowed to look, and how a read row finds its
/// candidate again.
///
/// The candidate set *is* the scope. `source_ids`, `note_ids` and `insight_ids`
/// are the record ids the pushed-down statements filter on; `source_chunk_ids`
/// and `note_chunk_keys` map a returned row back to the candidate chunk it
/// belongs to, so the maps the dense half reads are exactly the ones the old
/// fingerprint-wide read produced.
#[derive(Default)]
struct VectorScope {
    source_ids: Vec<String>,
    source_chunk_ids: HashSet<String>,
    note_ids: Vec<String>,
    note_chunk_keys: HashMap<(String, i64), String>,
    insight_ids: Vec<String>,
}

impl VectorScope {
    fn of(chunks: &[retrieval::Chunk]) -> Self {
        let mut source_ids = BTreeSet::new();
        let mut note_ids = BTreeSet::new();
        let mut insight_ids = BTreeSet::new();
        let mut scope = Self::default();
        for chunk in chunks {
            if evidence::is_note(chunk) {
                note_ids.insert(chunk.source_id.clone());
                scope
                    .note_chunk_keys
                    .insert((chunk.source_id.clone(), chunk.ordinal), chunk.id.clone());
            } else if let Some(insight_id) = chunk.id.strip_prefix("insight:") {
                insight_ids.insert(insight_id.to_owned());
            } else {
                source_ids.insert(chunk.source_id.clone());
                scope.source_chunk_ids.insert(chunk.id.clone());
            }
        }
        scope.source_ids = source_ids.into_iter().collect();
        scope.note_ids = note_ids.into_iter().collect();
        scope.insight_ids = insight_ids.into_iter().collect();
        scope
    }
}

/// The three sites — source chunks, notes and insights — read *in scope*: the
/// candidate set the sparse half was already ranked over is the filter in the
/// statement, so a vector outside it is never read back to be discarded. The
/// id filters that used to run in Rust stay, so the ranking is unchanged.
pub(crate) async fn rank_chunks(
    state: &AppState,
    chunks: Vec<retrieval::Chunk>,
    query: &str,
    mode: &str,
    limit: usize,
    provider_id: Option<String>,
) -> Result<(Vec<retrieval::Chunk>, String)> {
    let sparse = retrieval::bm25(&chunks, query, retrieval::hybrid_sparse_limit(limit));
    if mode != "hybrid" {
        return Ok((sparse.into_iter().take(limit).collect(), "text".into()));
    }
    let provider = providers::snapshot(state, provider_id).await;
    let provider = match provider {
        Ok(provider)
            if provider["embedding_model"]
                .as_str()
                .is_some_and(|v| !v.is_empty()) =>
        {
            provider
        }
        _ => {
            return Ok((
                sparse.into_iter().take(limit).collect(),
                "text_fallback_no_embedding_model".into(),
            ));
        }
    };
    let fingerprint = providers::fingerprint(&provider);
    let fp = fingerprint.clone();
    let scope = VectorScope::of(&chunks);
    let (vectors, insight_vectors, index_mismatch) = state
        .db_read(move |db| {
            let mut result = HashMap::<String, Vec<f64>>::new();
            let mut insight_map = HashMap::<String, Vec<Vec<f64>>>::new();
            // One scoped read per kind. The candidate set is the filter in the
            // statement, so an out-of-scope vector is never read back to be
            // discarded; the same id filters still run below, so these maps are
            // the ones the fingerprint-wide reads used to produce.
            let mut index_mismatch = false;
            if !scope.source_ids.is_empty() {
                let read =
                    store::scoped_vectors(db, Kind::Source, None, Some(&scope.source_ids), &fp)?;
                index_mismatch |= read.dimension_mismatch;
                for row in read.rows {
                    let store::VectorKey::Chunk(id) = row.key else {
                        unreachable!("a source vector is keyed by its chunk")
                    };
                    if scope.source_chunk_ids.contains(&id) {
                        result.insert(id, row.vector);
                    }
                }
            }
            if !scope.note_ids.is_empty() {
                let read = store::scoped_vectors(db, Kind::Note, None, Some(&scope.note_ids), &fp)?;
                index_mismatch |= read.dimension_mismatch;
                for row in read.rows {
                    let store::VectorKey::Record { record_id, ordinal } = row.key else {
                        unreachable!("a note vector is keyed by its record")
                    };
                    if let Some(chunk_id) = scope.note_chunk_keys.get(&(record_id, ordinal)) {
                        result.insert(chunk_id.clone(), row.vector);
                    }
                }
            }
            if !scope.insight_ids.is_empty() {
                let read =
                    store::scoped_vectors(db, Kind::Insight, None, Some(&scope.insight_ids), &fp)?;
                index_mismatch |= read.dimension_mismatch;
                for row in read.rows {
                    let store::VectorKey::Record { record_id, .. } = row.key else {
                        unreachable!("an insight vector is keyed by its record")
                    };
                    insight_map.entry(record_id).or_default().push(row.vector);
                }
            }
            Ok((result, insight_map, index_mismatch))
        })
        .await?;
    if index_mismatch {
        // A stored row that disagrees with its own `dimensions` cannot be
        // ranked, and ranking half an index would silently change what the
        // scope means: the caller gets the text ranking under the same name the
        // library search uses for this.
        return Ok((
            sparse.into_iter().take(limit).collect(),
            "text_fallback_index_dimension_mismatch".into(),
        ));
    }
    if vectors.is_empty() && insight_vectors.is_empty() {
        return Ok((
            sparse.into_iter().take(limit).collect(),
            "text_fallback_no_index".into(),
        ));
    }
    let response = providers::embed(state, &provider, &[query.to_owned()]).await;
    let query_embedding = match response {
        Ok(mut vectors) => vectors.remove(0),
        Err(error) => {
            eprintln!("Hybrid retrieval fell back to text: {}", error.code);
            return Ok((
                sparse.into_iter().take(limit).collect(),
                "text_fallback_embedding_error".into(),
            ));
        }
    };
    let mut dense = vec![];
    let mut dimension_mismatch = false;
    for mut chunk in chunks {
        if let Some(vector) = vectors.get(&chunk.id) {
            if vector.len() != query_embedding.len() {
                dimension_mismatch = true;
                continue;
            }
            if let Some(similarity) =
                retrieval::cosine(vector, &query_embedding).filter(|score| *score > 0.0)
            {
                chunk.score = Some(similarity);
                dense.push(chunk);
            }
        } else if let Some(insight_id) = chunk.id.strip_prefix("insight:")
            && let Some(passages) = insight_vectors.get(insight_id)
        {
            let mut best = None::<f64>;
            for vector in passages {
                if vector.len() != query_embedding.len() {
                    dimension_mismatch = true;
                    continue;
                }
                if let Some(similarity) =
                    retrieval::cosine(vector, &query_embedding).filter(|score| *score > 0.0)
                {
                    best = Some(best.map_or(similarity, |cur| cur.max(similarity)));
                }
            }
            if let Some(similarity) = best {
                chunk.score = Some(similarity);
                dense.push(chunk);
            }
        }
    }
    if dimension_mismatch {
        return Ok((
            sparse.into_iter().take(limit).collect(),
            "text_fallback_index_dimension_mismatch".into(),
        ));
    }
    Ok((retrieval::fuse(sparse, dense, limit), "hybrid".into()))
}
async fn search(State(state): State<AppState>, Json(body): Json<Value>) -> Result<Json<Value>> {
    if body.get("notebook_id").is_none()
        || body.get("mode").and_then(Value::as_str) == Some("vector")
        || ["notebook_ids", "kinds", "offset"]
            .iter()
            .any(|key| body.get(key).is_some())
    {
        return crate::library_search::search(&state, &body).await.map(Json);
    }
    let notebook = required(&body, "notebook_id", 100)?;
    let query = required(&body, "query", 4000)?;
    let selection = source_selection(&body)?;
    let include_notes = body
        .get("include_notes")
        .map(|value| {
            value
                .as_bool()
                .ok_or_else(|| ApiError::validation("include_notes 必须是布尔值"))
        })
        .transpose()?
        .unwrap_or(false);
    let notes = evidence::note_selection(&body)?;
    if !include_notes && notes.is_some() {
        return Err(ApiError::validation("搜索指定笔记时需启用 include_notes"));
    }
    let mode = optional_text(&body, "mode", 20)?.unwrap_or_else(|| "text".into());
    if !matches!(mode.as_str(), "text" | "hybrid") {
        return Err(ApiError::validation("检索模式必须是 text 或 hybrid"));
    }
    let include_insights = body
        .get("include_insights")
        .map(|value| {
            value
                .as_bool()
                .ok_or_else(|| ApiError::validation("include_insights 必须是布尔值"))
        })
        .transpose()?
        .unwrap_or(false);
    if include_insights && mode != "text" {
        return Err(ApiError::validation("洞见仅支持文本检索"));
    }
    let limit = body
        .get("limit")
        .map(|v| {
            v.as_u64()
                .filter(|n| (1..=50).contains(n))
                .ok_or_else(|| ApiError::validation("limit 必须为 1 到 50"))
        })
        .transpose()?
        .unwrap_or(10) as usize;
    let search_query = query.clone();
    let (chunks, insight_origins) = state
        .db_read(move |db| {
            let mut chunks = store::scoped_chunks(db, &notebook, selection.as_deref())?;
            if include_notes {
                evidence::append_notes(
                    &mut chunks,
                    store::scoped_notes(db, &notebook, notes.as_deref())?,
                );
            }
            let insight_origins = if include_insights {
                insights::append_search_candidates(
                    db,
                    &notebook,
                    selection.as_deref(),
                    &search_query,
                    &mut chunks,
                )?
            } else {
                HashMap::new()
            };
            Ok((chunks, insight_origins))
        })
        .await?;
    let (results, mode) = rank_chunks(&state, chunks, &query, &mode, limit, None).await?;
    let results = results
        .iter()
        .map(|chunk| match insight_origins.get(&chunk.id) {
            Some(origin) => origin.hit(chunk),
            None => evidence::search_hit(chunk),
        })
        .collect::<Vec<_>>();
    Ok(Json(json!({"results":results,"mode":mode})))
}
/// The in-page box of one occurrence of a phrase. The box is normalized to the
/// page as shown, so a renderer can hit it at any scale.
async fn source_anchor(
    State(state): State<AppState>,
    Path(id): Path<String>,
    Query(query): Query<std::collections::HashMap<String, String>>,
) -> Result<Json<Value>> {
    let page: i64 = query
        .get("page")
        .and_then(|value| value.parse().ok())
        .filter(|value| (1..=100_000).contains(value))
        .ok_or_else(|| ApiError::validation("页码无效"))?;
    let occurrence: usize = query
        .get("occurrence")
        .and_then(|value| value.parse().ok())
        .filter(|value| *value < 10_000)
        .unwrap_or(0);
    let phrase = query
        .get("phrase")
        .cloned()
        .filter(|value| !value.trim().is_empty())
        .ok_or_else(|| ApiError::validation("请提供要定位的短语"))?;
    Ok(Json(
        state
            .db_read(move |db| {
                store::source(db, &id)?;
                let geometry = store::page_geometry(db, &id, page)?
                    .ok_or_else(|| ApiError::missing("该页没有可用的页内定位信息"))?;
                let page = anchors::PageGeometry::from_json(page, &geometry)?;
                Ok(serde_json::to_value(page.locate(&phrase, occurrence)?)?)
            })
            .await?,
    ))
}

async fn source_cells(State(state): State<AppState>, Path(id): Path<String>) -> Result<Json<Value>> {
    Ok(Json(state.db_read(move |db| {
        store::source(db, &id)?;
        Ok(json!({ "cells": store::list_source_cells(db, &id)? }))
    }).await?))
}

/// Where recorded audio may be sent. Readable so the UI can show the current
/// choice before the user selects an audio file.
async fn egress_policy(State(state): State<AppState>) -> Result<Json<Value>> {
    state
        .db_read(|db| Ok(json!({ "audio_egress_policy": egress::policy(db)? })))
        .await
        .map(Json)
}

async fn update_egress_policy(
    State(state): State<AppState>,
    Json(body): Json<Value>,
) -> Result<Json<Value>> {
    let value = required(&body, "audio_egress_policy", 40)?;
    Ok(Json(
        state
            .db(move |db| Ok(json!({ "audio_egress_policy": egress::set_policy(db, &value)? })))
            .await?,
    ))
}

/// One immutable parse of a source, with the chunk set it produced.
async fn source_version_detail(
    State(state): State<AppState>,
    Path(version_id): Path<String>,
) -> Result<Json<Value>> {
    state
        .db_read(move |db| {
            store::source_version(db, &version_id)?.ok_or_else(|| ApiError::missing("资料版本"))
        })
        .await
        .map(Json)
}

/// Replays the identity and scope check behind one "open the current original"
/// button. The client may not decide this from its own state.
async fn resolve_note_citation(
    State(state): State<AppState>,
    Path((notebook_id, note_id, label)): Path<(String, String, String)>,
) -> Result<Json<Value>> {
    resolve_citation(state, notebook_id, citation_resolve::Owner::Note(note_id), &label).await
}

async fn resolve_message_citation(
    State(state): State<AppState>,
    Path((notebook_id, message_id, label)): Path<(String, String, String)>,
) -> Result<Json<Value>> {
    resolve_citation(state, notebook_id, citation_resolve::Owner::Message(message_id), &label).await
}

async fn resolve_citation(
    state: AppState,
    notebook_id: String,
    owner: citation_resolve::Owner,
    label: &str,
) -> Result<Json<Value>> {
    let label: u64 = label
        .parse()
        .ok()
        .filter(|n| (1..=100_000).contains(n))
        .ok_or_else(|| ApiError::validation("引用编号无效"))?;
    let assets = state.assets.clone();
    Ok(Json(
        state
            .db_read(move |db| {
                citation_resolve::resolve(db, &assets, &notebook_id, owner, label)
            })
            .await?,
    ))
}

/// Saves a committed answer as a note together with the evidence that answer
/// carried. The caller cannot supply or override the original evidence.
async fn save_answer_as_note(
    State(state): State<AppState>,
    Path((notebook_id, message_id)): Path<(String, String)>,
    Json(body): Json<Value>,
) -> Result<Json<Value>> {
    let title = required(&body, "title", 500)?;
    let edited_content = optional_text(&body, "content", 2_000_000)?;
    let request_id = required(&body, "request_id", 100)?;
    if !body.as_object().is_some_and(|fields| {
        fields
            .keys()
            .all(|key| matches!(key.as_str(), "title" | "content" | "request_id"))
    }) {
        return Err(ApiError::validation("保存请求仅接受 title、content 和 request_id"));
    }
    Ok(Json(
        state
            .db(move |db| {
                note_origins::save(
                    db,
                    note_origins::SaveRequest {
                        notebook_id,
                        message_id,
                        title,
                        edited_content,
                        request_id,
                    },
                )
            })
            .await?,
    ))
}

async fn create_session(
    State(state): State<AppState>,
    Json(body): Json<Value>,
) -> Result<Json<Value>> {
    let notebook = required(&body, "notebook_id", 100)?;
    let title = optional_text(&body, "title", 500)?
        .filter(|s| !s.trim().is_empty())
        .unwrap_or_else(|| "新对话".into());
    Ok(Json(
        state
            .db(move |db| store::create_session(db, &notebook, &title))
            .await?,
    ))
}
async fn session_detail(
    State(state): State<AppState>,
    Path(id): Path<String>,
) -> Result<Json<Value>> {
    Ok(Json(
        state
            .db(move |db| {
                Ok(json!({"session":store::session(db,&id)?,"messages":store::messages(db,&id)?}))
            })
            .await?,
    ))
}
async fn rename_session(
    State(state): State<AppState>,
    Path(id): Path<String>,
    Json(body): Json<Value>,
) -> Result<Json<Value>> {
    let title = required(&body, "title", 500)?.trim().to_owned();
    if title.is_empty() {
        return Err(ApiError::validation("title 不能为空"));
    }
    Ok(Json(
        state
            .db(move |db| {
                store::session(db, &id)?;
                db.execute(
                    "UPDATE sessions SET title=?1,updated_at=?2 WHERE id=?3",
                    params![title, now(), id],
                )?;
                store::session(db, &id)
            })
            .await?,
    ))
}
async fn import_turn(
    State(state): State<AppState>,
    Path(id): Path<String>,
    Json(body): Json<Value>,
) -> Result<Json<Value>> {
    let question = required(&body, "question", 8_000)?;
    let answer = required(&body, "answer", 100_000)?;
    let source_titles = match body.get("source_titles") {
        None | Some(Value::Null) => Vec::new(),
        Some(Value::Array(items)) if items.len() <= 20 => items
            .iter()
            .map(|item| {
                item.as_str()
                    .map(str::trim)
                    .filter(|title| !title.is_empty() && title.chars().count() <= 500)
                    .map(str::to_owned)
                    .ok_or_else(|| ApiError::validation("source_titles 必须是不超过 20 个标题的列表"))
            })
            .collect::<Result<Vec<_>>>()?,
        _ => return Err(ApiError::validation("source_titles 必须是不超过 20 个标题的列表")),
    };
    Ok(Json(
        state
            .db(move |db| {
                let session = store::session(db, &id)?;
                let notebook_id = session["notebook_id"]
                    .as_str()
                    .unwrap_or_default()
                    .to_owned();
                let mut citations = Vec::new();
                let mut unmatched = Vec::new();
                for title in source_titles {
                    let found = db.query_row(
                        "SELECT c.id,c.source_id,s.title,c.page,c.content,c.content_hash
                         FROM chunks c
                         JOIN sources s ON s.id=c.source_id
                         JOIN notebook_sources ns ON ns.source_id=s.id
                         WHERE ns.notebook_id=?1 AND s.title=?2
                         ORDER BY c.ordinal LIMIT 1",
                        params![notebook_id, title],
                        |row| {
                            Ok(json!({
                                "label": 0,
                                "kind": "source",
                                "chunk_id": row.get::<_, String>(0)?,
                                "source_id": row.get::<_, String>(1)?,
                                "source_title": row.get::<_, String>(2)?,
                                "page": row.get::<_, Option<i64>>(3)?,
                                "content": row.get::<_, String>(4)?,
                                "content_hash": row.get::<_, String>(5)?,
                            }))
                        },
                    ).optional()?;
                    if let Some(mut citation) = found {
                        let label = citations.len() + 1;
                        citation["label"] = json!(label);
                        citations.push(citation);
                    } else {
                        unmatched.push(title);
                    }
                }
                let mut text = answer;
                if !citations.is_empty() {
                    let marks = (1..=citations.len())
                        .map(|label| format!("[{label}]"))
                        .collect::<Vec<_>>()
                        .join("");
                    text.push(' ');
                    text.push_str(&marks);
                }
                if !unmatched.is_empty() {
                    text.push_str("\n\n来源：\n");
                    for title in unmatched {
                        text.push_str(&format!("- {title}\n"));
                    }
                }
                store::save_turn(db, &id, &question, &text, &Value::Array(citations))
            })
            .await?,
    ))
}
async fn delete_session(
    State(state): State<AppState>,
    Path(id): Path<String>,
) -> Result<Json<Value>> {
    state
        .db(move |db| {
            store::session(db, &id)?;
            // A saved note must survive deleting the chat it came from.
            note_origins::unlink_session(db, &id)?;
            db.execute("DELETE FROM sessions WHERE id=?1", [id])?;
            Ok(())
        })
        .await?;
    Ok(Json(json!({"ok":true})))
}

async fn list_providers(State(state): State<AppState>) -> Result<Json<Value>> {
    let _guard = state.provider_config_lock.read().await;
    let mut providers = state.db(|db| store::list_providers(db)).await?;
    let keys = state.keys.read().await;
    for item in &mut providers {
        let has_key = keys.get(item["id"].as_str().unwrap_or_default())
            .and_then(|credential| credential.for_provider(item)).is_some();
        item["has_key"] = json!(has_key);
    }
    Ok(Json(json!(providers)))
}
async fn save_provider(
    State(state): State<AppState>,
    Json(body): Json<Value>,
) -> Result<Json<Value>> {
    let provider_id = optional_text(&body, "id", 100)?.unwrap_or_else(id);
    if uuid::Uuid::parse_str(&provider_id).is_err() {
        return Err(ApiError::validation("模型服务 ID 无效"));
    }
    let name = required(&body, "name", 200)?;
    let kind = required(&body, "kind", 20)?;
    if !matches!(kind.as_str(), "openai" | "anthropic" | "ollama" | "gemini") {
        return Err(ApiError::validation(
            "模型类型必须为 openai、anthropic、ollama 或 gemini",
        ));
    }
    let base = providers::validate_base_url(&required(&body, "base_url", 2048)?)?;
    let model = required(&body, "chat_model", 200)?;
    let embedding = optional_text(&body, "embedding_model", 200)?.unwrap_or_default();
    let source_window = match body.get("source_chat_context_tokens") {
        None | Some(Value::Null) => None,
        Some(v) => Some(
            v.as_i64()
                .filter(|n| (2048..=1_048_576).contains(n))
                .ok_or_else(|| {
                    ApiError::validation("单资料对话的模型窗口必须是 2048 到 1048576 之间的整数")
                })?,
        ),
    };
    let set_source_window = body.get("source_chat_context_tokens").is_some();
    let is_default = body
        .get("is_default")
        .map(|v| {
            v.as_bool()
                .ok_or_else(|| ApiError::validation("is_default 必须为布尔值"))
        })
        .transpose()?;
    let secret = optional_text(&body, "api_key", 8192)?;
    let clear_key = secret.as_deref() == Some("");
    let _guard = state.provider_config_lock.write().await;
    let pid = provider_id.clone();
    let mut item=state.db(move|db|{
        let tx=db.transaction()?;let existing=tx.query_row("SELECT is_default FROM providers WHERE id=?1",[&pid],|r|r.get::<_,bool>(0)).optional()?;
        let count:i64=tx.query_row("SELECT COUNT(*) FROM providers",[],|r|r.get(0))?;
        let default=is_default.unwrap_or(existing.unwrap_or(count==0));
        if default{tx.execute("UPDATE providers SET is_default=0",[])?;}
        tx.execute("INSERT INTO providers(id,name,kind,base_url,chat_model,embedding_model,is_default,source_chat_context_tokens) VALUES(?1,?2,?3,?4,?5,?6,?7,?8) ON CONFLICT(id) DO UPDATE SET name=excluded.name,kind=excluded.kind,base_url=excluded.base_url,chat_model=excluded.chat_model,embedding_model=excluded.embedding_model,is_default=excluded.is_default,source_chat_context_tokens=CASE WHEN ?9 THEN excluded.source_chat_context_tokens ELSE providers.source_chat_context_tokens END",params![pid,name,kind,base,model,embedding,default,source_window,set_source_window])?;
        let result=store::provider(&tx,Some(&pid))?;tx.commit()?;Ok(result)
    }).await?;
    let mut keys = state.keys.write().await;
    if let Some(key) = secret.filter(|key| !key.is_empty()) {
        keys.insert(
            provider_id.clone(),
            providers::ProviderCredential::new(
                item["kind"].as_str().unwrap_or_default(),
                item["base_url"].as_str().unwrap_or_default(),
                key,
            ),
        );
    } else if clear_key || keys.get(&provider_id).is_some_and(|key| key.for_provider(&item).is_none()) {
        keys.remove(&provider_id);
    }
    item["has_key"] = json!(keys.contains_key(&provider_id));
    Ok(Json(item))
}
async fn delete_provider(
    State(state): State<AppState>,
    Path(id): Path<String>,
) -> Result<Json<Value>> {
    let _guard = state.provider_config_lock.write().await;
    let pid = id.clone();
    state.db(move|db|{let tx=db.transaction()?;tx.execute("DELETE FROM providers WHERE id=?1",[pid])?;let has_default:bool=tx.query_row("SELECT EXISTS(SELECT 1 FROM providers WHERE is_default=1)",[],|r|r.get(0))?;if !has_default{tx.execute("UPDATE providers SET is_default=1 WHERE id=(SELECT id FROM providers ORDER BY rowid LIMIT 1)",[])?;}tx.commit()?;Ok(())}).await?;
    state.keys.write().await.remove(&id);
    Ok(Json(json!({"ok":true})))
}

async fn resolve_probe_secret(
    state: &AppState, body: &Value, kind: &str, base_url: &str,
) -> Result<String> {
    if let Some(explicit) = optional_text(body, "api_key", 8192)?
        && !explicit.trim().is_empty()
    {
        return Ok(explicit.trim().to_owned());
    }
    if let Some(pid) = optional_text(body, "id", 100)?
        && !pid.trim().is_empty()
    {
        let keys = state.keys.read().await;
        if let Some(credential) = keys.get(pid.trim()) {
            return credential.for_endpoint(kind, base_url).map(str::to_owned).ok_or_else(|| {
                ApiError::validation("模型服务地址或类型已变更，请为新服务输入 API 密钥。")
            });
        }
    }
    Ok(String::new())
}

async fn test_provider(
    State(state): State<AppState>,
    Json(body): Json<Value>,
) -> Result<Json<Value>> {
    let kind = required(&body, "kind", 20)?;
    if !matches!(kind.as_str(), "openai" | "anthropic" | "ollama" | "gemini") {
        return Err(ApiError::validation("模型类型必须为 openai、anthropic、ollama 或 gemini"));
    }
    let base_url = providers::validate_base_url(&required(&body, "base_url", 2048)?)?;
    let chat_model = optional_text(&body, "chat_model", 200)?.unwrap_or_default();
    let secret = resolve_probe_secret(&state, &body, &kind, &base_url).await?;
    let probe = json!({ "kind": kind, "base_url": base_url, "chat_model": chat_model });
    Ok(Json(providers::test_connection(&state, &probe, &secret).await?))
}

async fn discover_provider_models(
    State(state): State<AppState>,
    Json(body): Json<Value>,
) -> Result<Json<Value>> {
    let kind = required(&body, "kind", 20)?;
    if !matches!(kind.as_str(), "openai" | "anthropic" | "ollama" | "gemini") {
        return Err(ApiError::validation("模型类型必须为 openai、anthropic、ollama 或 gemini"));
    }
    let base_url = providers::validate_base_url(&required(&body, "base_url", 2048)?)?;
    let secret = resolve_probe_secret(&state, &body, &kind, &base_url).await?;
    let probe = json!({ "kind": kind, "base_url": base_url });
    Ok(Json(providers::discover_models(&state, &probe, &secret).await?))
}

async fn run_transformation(
    State(state): State<AppState>,
    Path(tid): Path<String>,
    Json(body): Json<Value>,
) -> Result<Json<Value>> {
    let notebook = required(&body, "notebook_id", 100)?;
    let selection = source_selection(&body)?;
    let provider_id = optional_text(&body, "provider_id", 100)?;
    let nb = notebook.clone();
    let selected = selection.clone();
    let (transformation, chunks, default_prompt) = state
        .db_read(move |db| {
            Ok((
                transformations::load(db, &tid)?,
                store::scoped_chunks(db, &nb, selected.as_deref())?,
                store::get_setting(db, transformations::DEFAULT_PROMPT_KEY)?.unwrap_or_default(),
            ))
        })
        .await?;
    let provider = transformation.model(&state, provider_id).await?;
    let context = retrieval::context(&chunks)?;
    let effective_prompt = transformations::compose_prompt(&default_prompt, &transformation.prompt);
    let prompt = format!("{effective_prompt}\n\n本次证据：\n{context}");
    let (answer, _) = providers::chat(
        &state,
        &provider,
        crate::notebook_chat::SYSTEM,
        &[json!({"role":"user","content":prompt})],
    )
    .await?;
    let labels = retrieval::parse_citation_labels(&answer, chunks.len())?;
    let references = labels
        .into_iter()
        .map(|label| {
            let c = &chunks[label - 1];
            format!(
                "[{}] {}{}",
                label,
                c.source_title,
                c.page
                    .map(|p| format!("，第 {p} 页"))
                    .unwrap_or_default()
            )
        })
        .collect::<Vec<_>>()
        .join("\n");
    let content = if references.is_empty() {
        answer
    } else {
        format!("{answer}\n\n---\n来源：\n{references}")
    };
    let title = transformation.title;
    notes::write(&state, move |db| {
        let current = store::scoped_chunks(db, &notebook, selection.as_deref())?;
        let ids = current
            .iter()
            .map(|c| c.id.as_str())
            .collect::<HashSet<_>>();
        if chunks.iter().any(|c| !ids.contains(c.id.as_str())) {
            return Err(ApiError::validation(
                "生成期间资料范围改变，未保存结果，请重试",
            ));
        }
        store::create_note(db, &notebook, &title, &content, "transformation")
    })
    .await
}
async fn decrypt_credentials(
    Json(body): Json<Value>,
) -> Result<Json<Value>> {
    let passphrase = required(&body, "passphrase", 500)?;
    let values = body["values"]
        .as_array()
        .filter(|items| (1..=20).contains(&items.len()))
        .ok_or_else(|| ApiError::validation("请提供 1 到 20 条待解密内容"))?;
    let mut plain = Vec::with_capacity(values.len());
    for value in values {
        let token = value
            .as_str()
            .filter(|item| item.len() <= 8_000 && !item.contains('\0'))
            .ok_or_else(|| ApiError::validation("待解密内容必须是不超过 8000 字节的文本"))?;
        plain.push(crate::credential::decrypt_credential(&passphrase, token)?);
    }
    Ok(Json(json!({"values": plain})))
}
async fn export_notebook(
    State(state): State<AppState>,
    Path(id): Path<String>,
) -> Result<Json<Value>> {
    Ok(Json(state.db(move |db| transfer::export(db, &id)).await?))
}
async fn import_notebook(
    State(state): State<AppState>,
    Json(body): Json<Value>,
) -> Result<Json<Value>> {
    let bundle = body
        .get("bundle")
        .cloned()
        .ok_or_else(|| ApiError::validation("缺少 bundle"))?;
    let book = state.db(move |db| transfer::import(db, &bundle)).await?;
    retrieval::lexical_index::after_import(&state);
    Ok(Json(book))
}
