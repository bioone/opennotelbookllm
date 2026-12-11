//! Global library. Notebook membership remains a separate many-to-many relation.
use crate::{ApiError, AppState, Result, api, id, now, providers, required, retrieval, store};
use axum::{
    Json, Router,
    extract::{Path, Query, State},
    routing::{get, patch, post},
};
use rusqlite::{Connection, OptionalExtension, params};
use serde::Deserialize;
use serde_json::{Value, json};

#[cfg(test)]
mod tests;

pub(crate) fn migrate(db: &Connection) -> Result<()> {
    db.execute_batch(
        "ALTER TABLE sources ADD COLUMN updated_at TEXT NOT NULL DEFAULT '';
        ALTER TABLE sources ADD COLUMN topics TEXT NOT NULL DEFAULT '[]';
        ALTER TABLE sources ADD COLUMN evidence_revision TEXT NOT NULL DEFAULT '';
        UPDATE sources SET updated_at=created_at;
        CREATE INDEX idx_sources_updated ON sources(updated_at DESC,id);
        CREATE INDEX idx_notebook_sources_reverse ON notebook_sources(source_id,notebook_id);
        CREATE TABLE pending_source_file_cleanup(source_id TEXT PRIMARY KEY);
        UPDATE schema_meta SET version=7;",
    )?;
    Ok(())
}

pub(crate) fn routes() -> Router<AppState> {
    Router::new()
        .route("/api/sources", get(list))
        .route("/api/sources/{id}", patch(update).delete(remove))
        .route("/api/sources/{id}/notebooks", post(link))
}

#[derive(PartialEq, Eq)]
pub(crate) struct WebRevision {
    pub(crate) url: String,
    hash: String,
    revision: String,
}

pub(crate) fn web_revision(db: &Connection, source_id: &str) -> Result<WebRevision> {
    let (kind, url, hash, revision): (String, Option<String>, String, String) = db
        .query_row(
            "SELECT kind,url,content_hash,evidence_revision FROM sources WHERE id=?1",
            [source_id],
            |row| Ok((row.get(0)?, row.get(1)?, row.get(2)?, row.get(3)?)),
        )
        .optional()?
        .ok_or_else(|| ApiError::missing("资料"))?;
    let url = url
        .filter(|value| !value.trim().is_empty() && kind == "web")
        .ok_or_else(|| ApiError::validation("只能重新处理有原始链接的网页资料"))?;
    Ok(WebRevision {
        url,
        hash,
        revision,
    })
}

/// The media side of one web snapshot: what kind of track the page carried, its
/// cues, and the note that explains a fallback in the page's own words. An
/// absent kind means the page carried no media, which is different from
/// "unknown": a refresh that finds an ordinary page must clear the old caption
/// instead of leaving it beside the new text.
#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub(crate) struct WebMedia {
    pub kind: Option<providers::MediaKind>,
    pub cues: Vec<notebook_subtitles::Cue>,
    pub note: Option<String>,
}

impl WebMedia {
    pub(crate) fn from_content(content: &providers::WebContent) -> Self {
        Self {
            kind: content.media_kind,
            cues: content.cues.clone(),
            note: content.media_note.clone(),
        }
    }

    pub(crate) fn is_empty(&self) -> bool {
        self.kind.is_none() && self.cues.is_empty() && self.note.is_none()
    }

    /// Reads one source entry of a notebook bundle. Coordinates, the order and
    /// the non-empty text of every cue are validated before anything is written;
    /// cues without a kind are read as a caption, which is what a cue means.
    pub(crate) fn from_bundle(source: &Value) -> Result<Self> {
        let mut kind = match source.get("media_kind").and_then(Value::as_str) {
            None => None,
            Some("caption") => Some(providers::MediaKind::Caption),
            Some("description") => Some(providers::MediaKind::Description),
            Some(other) => return Err(ApiError::validation(format!("未知的媒体类型：{other}"))),
        };
        let cues = match source.get("media_cues") {
            None | Some(Value::Null) => Vec::new(),
            Some(Value::Array(items)) => items
                .iter()
                .map(|item| {
                    Ok(notebook_subtitles::Cue {
                        start_ms: item["start_ms"]
                            .as_u64()
                            .ok_or_else(|| ApiError::validation("字幕时间点无效"))?,
                        end_ms: item["end_ms"]
                            .as_u64()
                            .ok_or_else(|| ApiError::validation("字幕时间点无效"))?,
                        text: item["text"]
                            .as_str()
                            .ok_or_else(|| ApiError::validation("字幕必须有文字"))?
                            .to_owned(),
                    })
                })
                .collect::<Result<Vec<_>>>()?,
            Some(_) => return Err(ApiError::validation("字幕字段必须是时间点列表")),
        };
        if kind.is_none() && !cues.is_empty() {
            kind = Some(providers::MediaKind::Caption);
        }
        let media = Self {
            kind,
            cues,
            note: source.get("media_note").and_then(Value::as_str).map(str::to_owned),
        };
        media.validate()?;
        Ok(media)
    }

    /// Coordinates, order and text, plus the rule that only a caption carries
    /// timed cues. The body check is separate because a track must be readable
    /// in the text it claims to caption.
    fn validate(&self) -> Result<()> {
        if self.kind != Some(providers::MediaKind::Caption) && !self.cues.is_empty() {
            return Err(ApiError::validation("只有字幕轨可以带时间点；说明页不能提供逐句跳转"));
        }
        let mut ceiling = 0u64;
        for cue in &self.cues {
            if cue.text.trim().is_empty() || cue.text.contains('\0') {
                return Err(ApiError::validation("字幕必须有文字"));
            }
            if cue.start_ms > cue.end_ms || cue.end_ms > notebook_subtitles::MAX_TIMESTAMP_MS {
                return Err(ApiError::validation("字幕时间点无效"));
            }
            if cue.start_ms < ceiling {
                return Err(ApiError::validation("字幕时间点必须按顺序且不重叠"));
            }
            ceiling = cue.end_ms;
        }
        if let Some(note) = &self.note
            && (note.trim().is_empty() || note.chars().count() > 2_000 || note.contains('\0'))
        {
            return Err(ApiError::validation("媒体说明无效或过长"));
        }
        Ok(())
    }

    /// Every cue's text must be readable in the body it captions, so a restored
    /// or refreshed track can never be paired with unrelated text.
    fn validate_in(&self, body: &str) -> Result<()> {
        self.validate()?;
        if self.cues.is_empty() {
            return Ok(());
        }
        let body: String = body.chars().filter(|c| !c.is_whitespace()).collect();
        for cue in &self.cues {
            let text: String = cue.text.chars().filter(|c| !c.is_whitespace()).collect();
            if !body.contains(&text) {
                return Err(ApiError::validation("字幕文字必须出现在它所标注的正文中"));
            }
        }
        Ok(())
    }

    /// Writes the media columns, clearing what this snapshot does not carry, so
    /// a new body can never be read beside the previous generation's cues. The
    /// body is what the cues are checked against before the write.
    pub(crate) fn write(&self, tx: &Connection, source_id: &str, body: &str) -> Result<()> {
        self.validate_in(body)?;
        let cues = if self.cues.is_empty() {
            None
        } else {
            Some(serde_json::to_string(
                &self
                    .cues
                    .iter()
                    .map(|cue| {
                        json!({"start_ms": cue.start_ms, "end_ms": cue.end_ms, "text": cue.text})
                    })
                    .collect::<Vec<_>>(),
            )?)
        };
        tx.execute(
            "UPDATE sources SET media_kind=?1,media_cues=?2,media_note=?3 WHERE id=?4",
            params![
                self.kind.map(providers::MediaKind::as_str),
                cues,
                self.note,
                source_id
            ],
        )?;
        Ok(())
    }
}

/// One fetched page as it is committed: the body, the landing address and the
/// media snapshot travel together, so the store can never hold a body beside
/// another generation's cues.
pub(crate) struct WebSnapshot {
    pub text: String,
    /// Where the fetch landed. `None` leaves the stored address alone; the live
    /// refresh always carries one.
    pub final_url: Option<String>,
    pub media: WebMedia,
}

/// Called inside the transaction that marks the refresh receipt completed.
pub(crate) fn apply_web_snapshot(
    tx: &Connection,
    source_id: &str,
    expected: &WebRevision,
    snapshot: WebSnapshot,
) -> Result<bool> {
    let WebSnapshot { text, final_url, media } = snapshot;
    media.validate()?;
    let pages = [store::Page { page: None, text }];
    api::validate_pages(&pages)?;
    let encoded = serde_json::to_string(&pages)?;
    let hash = retrieval::hash(&format!("web\n{encoded}"));
    let conflict = |message: &str| ApiError {
        status: axum::http::StatusCode::CONFLICT,
        code: "conflict",
        message: message.into(),
    };
    if web_revision(tx, source_id)? != *expected {
        return Err(conflict("资料在刷新期间发生变化，请重新打开后再试"));
    }
    let body = pages[0].text.as_str();
    // A web source is identified by its provenance, so a refresh never changes
    // identity_key and never merges with another address that happens to serve
    // the same words. Only the body hash moves.
    if hash == expected.hash {
        // The body did not move: the media that arrived with it is committed
        // against the same body, and the landing address is refreshed.
        if let Some(address) = final_url.as_deref() {
            tx.execute(
                "UPDATE sources SET final_url=?1 WHERE id=?2",
                params![address, source_id],
            )?;
        }
        media.write(tx, source_id, body)?;
        return Ok(false);
    }
    let chunks = match archived_web_chunks(tx, source_id, &hash, &encoded, body)? {
        Some(chunks) => chunks,
        None => {
            let source = store::source(tx, source_id)?;
            retrieval::chunk_pages(
                source_id,
                source["title"].as_str().unwrap_or_default(),
                &pages,
            )
        }
    };
    tx.execute("UPDATE jobs SET status='cancelled',error='网页内容已重新处理',updated_at=?1 WHERE source_id=?2 AND kind!='refresh' AND status IN ('queued','running')", params![now(),source_id])?;
    tx.execute("DELETE FROM chunks WHERE source_id=?1", [source_id])?;
    tx.execute(
        "DELETE FROM source_insights WHERE source_id=?1",
        [source_id],
    )?;
    // identity_key is left alone: it names the address, not the words.
    tx.execute("UPDATE sources SET content=?1,pages=?2,content_hash=?3,updated_at=?4,evidence_revision=?5,status='ready',final_url=COALESCE(?6,final_url) WHERE id=?7",
        params![body, encoded, hash, now(), id(), final_url, source_id])?;
    media.write(tx, source_id, body)?;
    // Each refresh is an immutable revision, so an answer written against an
    // earlier revision can still be read back exactly.
    store::record_version(tx, source_id, "web", &hash, &encoded, &chunks)?;
    store::insert_chunks(tx, chunks)?;
    Ok(true)
}

fn archived_web_chunks(
    tx: &Connection,
    source_id: &str,
    hash: &str,
    pages: &str,
    body: &str,
) -> Result<Option<Vec<retrieval::Chunk>>> {
    let archived: Option<(String, String)> = tx
        .query_row(
            "SELECT pages,chunks FROM source_versions WHERE source_id=?1 AND kind='web' AND content_hash=?2",
            params![source_id, hash],
            |row| Ok((row.get(0)?, row.get(1)?)),
        )
        .optional()?;
    let Some((archived_pages, raw_chunks)) = archived else {
        return Ok(None);
    };
    let invalid = || ApiError::internal("网页的历史版本与原文不一致，刷新未写入资料");
    if archived_pages != pages {
        return Err(invalid());
    }
    let chunks: Vec<retrieval::Chunk> = serde_json::from_str(&raw_chunks).map_err(|_| invalid())?;
    if chunks.is_empty() {
        return Err(invalid());
    }
    // A repeated body must use the archived IDs and slice boundaries. Walk
    // the original text once to resolve the archived scalar offsets to bytes.
    let mut offsets = body.char_indices();
    let mut next_start = 0;
    let mut covered_end = 0;
    for (ordinal, chunk) in chunks.iter().enumerate() {
        let start = usize::try_from(chunk.start_char).map_err(|_| invalid())?;
        let distance = start.checked_sub(next_start).ok_or_else(invalid)?;
        let (byte, _) = offsets.nth(distance).ok_or_else(invalid)?;
        if chunk.id.is_empty()
            || chunk.source_id != source_id
            || chunk.page.is_some()
            || chunk.ordinal != ordinal as i64
            || chunk.content.trim().is_empty()
            || chunk.end_char != chunk.start_char + chunk.content.chars().count() as i64
            || !body[byte..].starts_with(&chunk.content)
            || chunk.content_hash != retrieval::hash(&chunk.content)
            || (byte > covered_end && !body[covered_end..byte].trim().is_empty())
        {
            return Err(invalid());
        }
        next_start = start + 1;
        covered_end = covered_end.max(byte + chunk.content.len());
    }
    if !body[covered_end..].trim().is_empty() {
        return Err(invalid());
    }
    Ok(Some(chunks))
}

/// These are fixed, workspace-owned filenames, not paths from a request or backup.
fn remove_originals(assets: &std::path::Path, source_id: &str) -> bool {
    use std::{fs, io::ErrorKind::NotFound};
    if !assets.is_absolute() || source_id.len() != 36 || uuid::Uuid::parse_str(source_id).is_err() {
        return false;
    }
    match fs::symlink_metadata(assets) {
        Err(error) if error.kind() == NotFound => return true,
        Ok(meta) if meta.file_type().is_dir() => {}
        _ => return false,
    }
    let contained = assets
        .parent()
        .and_then(|dir| dir.canonicalize().ok())
        .zip(assets.canonicalize().ok())
        .is_some_and(|(base, actual)| base.join("assets") == actual);
    if !contained {
        return false;
    }
    let mut done = true;
    for extension in crate::source_imports::original_extensions() {
        let file = assets.join(format!("{source_id}.{extension}"));
        match fs::symlink_metadata(&file) {
            Ok(meta) if meta.file_type().is_file() => done &= fs::remove_file(file).is_ok(),
            Err(error) if error.kind() == NotFound => {}
            _ => done = false,
        }
    }
    done
}

pub(crate) fn retry_file_cleanup(db: &Connection, assets: &std::path::Path) -> Result<()> {
    let ids = db
        .prepare("SELECT source_id FROM pending_source_file_cleanup")?
        .query_map([], |row| row.get::<_, String>(0))?
        .collect::<std::result::Result<Vec<_>, _>>()?;
    for source_id in ids {
        if remove_originals(assets, &source_id) {
            db.execute(
                "DELETE FROM pending_source_file_cleanup WHERE source_id=?1",
                [&source_id],
            )?;
        }
    }
    Ok(())
}

async fn remove(
    State(state): State<AppState>,
    Path(source_id): Path<String>,
) -> Result<Json<Value>> {
    let assets = state.assets.clone();
    Ok(Json(state.db(move |db| {
        let tx = db.transaction()?;
        store::source(&tx, &source_id)?;
        tx.execute("UPDATE notebooks SET updated_at=?1 WHERE id IN (SELECT notebook_id FROM notebook_sources WHERE source_id=?2)", params![now(),source_id])?;
        tx.execute("UPDATE jobs SET status='cancelled',error='关联资料已全局删除',updated_at=?1 WHERE source_id=?2 AND status IN ('queued','running')", params![now(),source_id])?;
        tx.execute("INSERT INTO pending_source_file_cleanup(source_id) VALUES(?1)", [&source_id])?;
        tx.execute("DELETE FROM sources WHERE id=?1", [&source_id])?;
        tx.commit()?;
        let cleanup_pending = !remove_originals(&assets, &source_id)
            || db.execute("DELETE FROM pending_source_file_cleanup WHERE source_id=?1", [&source_id]).is_err();
        Ok(json!({"ok":true,"cleanup_pending":cleanup_pending}))
    }).await?))
}

pub(crate) fn topics(value: &Value) -> Result<Vec<String>> {
    let invalid = || ApiError::validation("主题必须是最多 30 条、每条 80 个字符以内的非空文本");
    let items = value
        .as_array()
        .filter(|items| items.len() <= 30)
        .ok_or_else(invalid)?;
    let mut unique = Vec::with_capacity(items.len());
    for entry in items {
        let topic = entry
            .as_str()
            .map(str::trim)
            .filter(|s| !s.is_empty() && !s.contains('\0') && s.chars().count() <= 80)
            .ok_or_else(invalid)?;
        if !unique.iter().any(|s| s == topic) {
            unique.push(topic.to_owned());
        }
    }
    Ok(unique)
}

async fn update(
    State(state): State<AppState>,
    Path(source_id): Path<String>,
    Json(body): Json<Value>,
) -> Result<Json<Value>> {
    if !body.as_object().is_some_and(|fields| {
        !fields.is_empty()
            && fields
                .keys()
                .all(|key| matches!(key.as_str(), "title" | "topics"))
    }) {
        return Err(ApiError::validation("仅可编辑资料标题和主题"));
    }
    let title = body
        .get("title")
        .map(|_| required(&body, "title", 500).map(|v| v.trim().to_owned()))
        .transpose()?;
    let topics = body
        .get("topics")
        .map(|v| -> Result<_> { Ok(serde_json::to_string(&topics(v)?)?) })
        .transpose()?;
    Ok(Json(state.db(move |db| {
        let tx = db.transaction()?;
        store::source(&tx, &source_id)?;
        tx.execute("UPDATE sources SET evidence_revision=CASE WHEN ?1 IS NOT NULL AND title<>?1 THEN ?3 ELSE evidence_revision END,
            title=COALESCE(?1,title),topics=COALESCE(?2,topics),updated_at=?4 WHERE id=?5",
            params![title, topics, id(), now(), source_id])?;
        let source = store::source(&tx, &source_id)?;
        tx.commit()?;
        Ok(source)
    }).await?))
}

async fn link(
    State(state): State<AppState>,
    Path(source_id): Path<String>,
    Json(body): Json<Value>,
) -> Result<Json<Value>> {
    let invalid = || ApiError::validation("请选择 1 到 100 个有效笔记本");
    let items = body["notebook_ids"]
        .as_array()
        .filter(|v| (1..=100).contains(&v.len()))
        .ok_or_else(invalid)?;
    let ids = items
        .iter()
        .map(|v| {
            v.as_str()
                .filter(|id| !id.is_empty() && id.len() <= 160 && !id.contains('\0'))
                .map(str::to_owned)
                .ok_or_else(invalid)
        })
        .collect::<Result<Vec<_>>>()?;
    Ok(Json(
        state
            .db(move |db| {
                let tx = db.transaction()?;
                store::source(&tx, &source_id)?;
                for notebook_id in ids {
                    store::notebook(&tx, &notebook_id)?;
                    store::attach_source(&tx, &notebook_id, &source_id)?;
                }
                let source = store::source(&tx, &source_id)?;
                tx.commit()?;
                Ok(source)
            })
            .await?,
    ))
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Filter {
    q: Option<String>,
    kind: Option<String>,
    notebook_id: Option<String>,
    /// G22: one label a source carries, in any of the states a reader can act
    /// on. A dismissed label no longer describes the source, so it no longer
    /// selects it either.
    tag: Option<String>,
    limit: Option<u32>,
    offset: Option<u32>,
}

async fn list(
    State(state): State<AppState>,
    query: std::result::Result<Query<Filter>, axum::extract::rejection::QueryRejection>,
) -> Result<Json<Value>> {
    let Query(filter) = query.map_err(|_| ApiError::validation("资料筛选参数无效"))?;
    let q = filter.q.as_deref().unwrap_or_default().trim();
    let limit = filter.limit.unwrap_or(50);
    let offset = filter.offset.unwrap_or_default();
    if q.chars().count() > 200
        || q.contains('\0')
        || !(1..=100).contains(&limit)
        || filter
            .kind
            .as_deref()
            .is_some_and(|kind| !matches!(kind, "text" | "pdf" | "markdown" | "web" | "document" | "audio"))
        || filter
            .notebook_id
            .as_ref()
            .is_some_and(|id| id.is_empty() || id.len() > 160 || id.contains('\0'))
        || filter.tag.as_deref().is_some_and(|tag| {
            tag.trim().is_empty()
                || tag.trim().chars().count() > crate::source_tags::MAX_TAG_CHARS
                || tag.contains('\0')
        })
    {
        return Err(ApiError::validation("资料筛选参数无效"));
    }
    let query = q.to_ascii_lowercase();
    let tag = filter.tag.map(|tag| tag.trim().to_owned());
    Ok(Json(state.db(move |db| {
        let mut statement = db.prepare(&format!("{} WHERE
            (?1='' OR instr(lower(s.title),?1)>0 OR instr(lower(COALESCE(s.url,'')),?1)>0
             OR EXISTS(SELECT 1 FROM json_each(s.topics) WHERE instr(lower(value),?1)>0)
             OR instr(lower(s.content),?1)>0)
            AND (?2 IS NULL OR s.kind=?2)
            AND (?3 IS NULL OR (?3='unlinked' AND NOT EXISTS(SELECT 1 FROM notebook_sources WHERE source_id=s.id))
                OR EXISTS(SELECT 1 FROM notebook_sources WHERE notebook_id=?3 AND source_id=s.id))
            AND (?6 IS NULL OR EXISTS(SELECT 1 FROM source_tags st WHERE st.source_id=s.id AND st.tag=?6 AND st.state<>'dismissed'))
            ORDER BY s.updated_at DESC,s.id LIMIT ?4 OFFSET ?5", store::SOURCE_SELECT))?;
        let mut items: Vec<_> = statement.query_map(
            params![query, filter.kind, filter.notebook_id, limit + 1, offset, tag], store::source_row,
        )?.collect::<std::result::Result<_, _>>()?;
        let next_offset = if items.len() > limit as usize {
            items.pop();
            offset.checked_add(limit)
        } else { None };
        // Every row carries its active labels with their basis, so a filtered
        // page can say why a source matched without asking per row.
        crate::source_tags::attach(db, &mut items)?;
        Ok(json!({"items": items, "next_offset": next_offset}))
    }).await?))
}
