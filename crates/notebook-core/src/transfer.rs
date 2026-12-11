use crate::{
    ApiError, Result, citation_resolve::excerpt_matches, id, insights, now, optional_text,
    required, retrieval, source_library, store,
};
use rusqlite::{Connection, OptionalExtension, params};
use serde::Deserialize;
use serde_json::{Value, json};
use std::collections::{HashMap, HashSet};

pub fn export(db: &Connection, notebook_id: &str) -> Result<Value> {
    let notebook = store::notebook(db, notebook_id)?;
    let linked = store::list_sources(db, notebook_id)?
        .iter()
        .filter_map(|s| s["id"].as_str().map(str::to_owned))
        .collect::<HashSet<_>>();
    let mut all_sources = linked.clone();
    let mut sessions = vec![];
    let mut version = if notebook.get("chat_settings").is_some() { 17 } else { 2 };
    for session in store::list_sessions(db, notebook_id)? {
        let mut messages = store::messages(db, session["id"].as_str().unwrap_or_default())?;
        for message in &mut messages {
            if message.get("chat_settings").is_some() {
                version = version.max(17);
            }
            if !message["answer_outcome"].is_null() {
                version = version.max(16);
            }
            if let Some(citations) = message["citations"].as_array_mut() {
                for citation in citations {
                    if citation.get("excerpt_anchor").is_some() {
                        version = version.max(16);
                        if citation["kind"] != "note" && citation["kind"] != "insight" {
                            export_source_citation(db, notebook_id, citation)?;
                            if let Some(id) = citation["source_id"].as_str() {
                                all_sources.insert(id.to_owned());
                            }
                            continue;
                        }
                    }
                    // A version ID names a parse in this workspace. A bundle is
                    // read in another one, so the ID would be meaningless there;
                    // the citation carries the parse's own hash instead, which
                    // the other side can rebind — or honestly miss.
                    let carried_version = citation.get("version_id").and_then(Value::as_str).and_then(|version_id| {
                        db.query_row(
                            "SELECT content_hash FROM source_versions WHERE id=?1",
                            [version_id],
                            |row| row.get::<_, String>(0),
                        )
                        .optional()
                        .ok()
                        .flatten()
                    });
                    if let Some(fields) = citation.as_object_mut() {
                        fields.remove("version_id");
                        if let Some(hash) = carried_version {
                            fields.insert("source_version_hash".to_owned(), json!(hash));
                            version = version.max(21);
                        }
                    }
                    if citation["kind"] == "insight" {
                        // The snapshot stands alone; do not export unrelated raw source data.
                        version = version.max(4);
                    } else if citation["kind"] != "note" {
                        let live: Option<String> = db.query_row(
                            "SELECT source_id FROM chunks WHERE id=?1 AND source_id=?2 AND content_hash=?3",
                            params![citation["chunk_id"].as_str(), citation["source_id"].as_str(), citation["content_hash"].as_str()],
                            |row| row.get(0),
                        ).optional()?;
                        if let Some(id) = live {
                            all_sources.insert(id);
                        } else {
                            citation["source_id"] = Value::Null;
                            citation["chunk_id"] = Value::Null;
                            version = version.max(6);
                        }
                    }
                }
            }
        }
        sessions.push(json!({"session":session,"messages":messages}));
    }
    let mut ids = all_sources.into_iter().collect::<Vec<_>>();
    ids.sort();
    let mut sources = vec![];
    for source_id in ids {
        let mut detail = store::source_detail(db, &source_id)?;
        let (raw, identity): (String, String) = db.query_row(
            "SELECT pages,identity_key FROM sources WHERE id=?1",
            [&source_id],
            |row| Ok((row.get(0)?, row.get(1)?)),
        )?;
        detail["pages"] = serde_json::from_str(&raw)?;
        detail["linked"] = json!(linked.contains(&source_id));
        // This bundle carries no PDF bytes. Mark it so a restore never claims a
        // verified original, and bump the format so old clients refuse it.
        if detail["source"]["kind"] == "pdf" {
            detail["original"] = json!("snapshot-only");
            version = version.max(7);
        }
        if identity.starts_with(crate::store::IMAGE_BYTES_PREFIX)
            || identity.starts_with(crate::store::PORTABLE_IMAGE_PREFIX)
        {
            if detail["source"]["kind"] != "document" {
                return Err(ApiError::internal("图片快照的资料类型无效"));
            }
            detail["original"] = json!("image-snapshot-only");
            version = version.max(15);
        }
        // An EPUB's chapters travel with its text. The bundle carries no bytes,
        // so a restored copy keeps the outline without claiming the original.
        if detail["chapters"].as_array().is_some_and(|chapters| !chapters.is_empty()) {
            version = version.max(18);
        } else {
            detail.as_object_mut().map(|fields| fields.remove("chapters"));
        }
        // A backup of one notebook must not reveal IDs of other notebooks sharing a source.
        detail["source"]["notebook_ids"] = if linked.contains(&source_id) {
            if detail["source"]["topics"]
                .as_array()
                .is_some_and(|topics| !topics.is_empty())
            {
                version = version.max(6);
            }
            if detail["source"]["kind"] == "document" {
                let cells = store::list_source_cells(db, &source_id)?;
                if !cells.is_empty() {
                    detail["cells"] = json!(cells);
                    version = version.max(10);
                }
            }
            let entries = insights::for_source(db, &source_id)?;
            if !entries.is_empty() {
                detail["insights"] = json!(entries);
                version = version.max(3);
            }
            let chats = crate::source_chat::backup::export(db, &source_id)?;
            if !chats.is_empty() {
                if chats.iter().filter_map(|chat| chat["turns"].as_array()).flatten()
                    .any(|turn| !turn["answer_outcome"].is_null())
                {
                    version = version.max(16);
                }
                let original = detail["content"].as_str().unwrap_or_default();
                if chats
                    .iter()
                    .filter_map(|chat| chat["turns"].as_array())
                    .flatten()
                    .filter_map(|turn| turn["citations"].as_array())
                    .flatten()
                    .any(|cite| {
                        cite["kind"] == "source_excerpt"
                            && cite["content"]
                                .as_str()
                                .is_some_and(|text| !original.starts_with(text))
                    })
                {
                    version = version.max(6);
                }
                detail["chat_sessions"] = json!(chats);
                version = version.max(5);
            }
            json!([notebook_id])
        } else {
            detail["source"]["topics"] = json!([]);
            json!([])
        };
        let guide = crate::source_guide::export_for_bundle(db, &source_id)?;
        if !guide.is_null() {
            detail["guide"] = guide;
            version = version.max(20);
        }
        sources.push(detail);
    }
    let mut notes = store::list_notes(db, notebook_id)?;
    for note in &mut notes {
        // Only notes saved from a committed answer carry provenance. Hand-written
        // notes keep their plain text and never gain an invented origin.
        if let Some(mut origin) = store::note_origin(db, note["id"].as_str().unwrap_or_default())? {
            if let Some(snapshots) = origin["snapshots"].as_array_mut() {
                for citation in snapshots {
                    if citation["kind"] == "source_excerpt"
                        && citation["content"].as_str().is_some_and(|text| {
                            text.chars().count() > crate::note_origins::MAX_EXCERPT
                        })
                    {
                        version = version.max(16);
                    }
                    if let Some(fields) = citation.as_object_mut() {
                        fields.remove("version_id");
                    }
                }
            }
            note["origin"] = origin;
            version = version.max(8);
        }
        // Edit history a bundle would otherwise lose. A note that was written once
        // carries nothing here: its baseline revision is rebuilt on import.
        let revisions = crate::note_revisions::export_for_bundle(db, note["id"].as_str().unwrap_or_default())?;
        if !revisions.is_empty() {
            note["revisions"] = json!(revisions);
            version = version.max(19);
        }
    }
    let artifacts = crate::artifacts::export_for_bundle(db, notebook_id)?;
    if !artifacts.is_empty() {
        version = version.max(9);
        // A report whose evidence knows the parse it was written for travels
        // as v21: the parse hash lets the other side rebind it.
        if artifacts.iter().any(|artifact| {
            artifact["revisions"].as_array().into_iter().flatten().any(|revision| {
                revision["evidence"].as_array().into_iter().flatten().any(|evidence| evidence.get("source_version_hash").is_some())
            })
        }) {
            version = version.max(21);
        }
    }
    let data_tables = crate::data_tables::export_for_bundle(db, notebook_id)?;
    if !data_tables.is_empty() {
        version = version.max(10);
    }
    let mind_maps = crate::mind_maps::export_for_bundle(db, notebook_id)?;
    if !mind_maps.is_empty() {
        version = version.max(11);
    }
    let quizzes = crate::quizzes::export_for_bundle(db, notebook_id)?;
    if !quizzes.is_empty() {
        version = version.max(12);
    }
    let learning_decks = crate::learning::export_for_bundle(db, notebook_id)?;
    let learning_overviews = crate::learning_overviews::export_for_bundle(db, notebook_id)?;
    if !learning_decks.is_empty() || !learning_overviews.is_empty() {
        version = version.max(13);
    }
    let infographics = crate::infographics::export_for_bundle(db, notebook_id)?;
    if !infographics.is_empty() {
        version = version.max(14);
    }
    // The deep-research reports of this notebook, each with the stored evidence
    // snapshots and the inbox candidates that carry the report and round back.
    let mut reports = Vec::new();
    {
        let mut statement = db.prepare(
            "SELECT id, question, budget, searches_used, rounds, stop_reason, report_json, status, error, created_at, updated_at
             FROM research_reports WHERE notebook_id=?1 ORDER BY created_at, id",
        )?;
        let rows = statement.query_map([notebook_id], |row| {
            Ok((
                row.get::<_, String>(0)?, row.get::<_, String>(1)?, row.get::<_, i64>(2)?, row.get::<_, i64>(3)?,
                row.get::<_, i64>(4)?, row.get::<_, String>(5)?, row.get::<_, String>(6)?, row.get::<_, String>(7)?,
                row.get::<_, Option<String>>(8)?, row.get::<_, String>(9)?, row.get::<_, String>(10)?,
            ))
        })?;
        for row in rows {
            let (id, question, budget, searches_used, rounds, stop_reason, report_json, status, error, created_at, updated_at) = row?;
            let mut candidates = Vec::new();
            let mut candidate_statement = db.prepare(
                "SELECT id, round, canonical_url, title, excerpt, page_text, state, source_id
                 FROM research_candidates WHERE report_id=?1 ORDER BY position",
            )?;
            for candidate in candidate_statement.query_map([&id], |row| {
                Ok(json!({
                    "id": row.get::<_, String>(0)?,
                    "round": row.get::<_, Option<i64>>(1)?,
                    "canonical_url": row.get::<_, String>(2)?,
                    "title": row.get::<_, String>(3)?,
                    "excerpt": row.get::<_, String>(4)?,
                    "page_text": row.get::<_, Option<String>>(5)?,
                    "state": row.get::<_, String>(6)?,
                    "source_id": row.get::<_, Option<String>>(7)?,
                }))
            })? {
                candidates.push(candidate?);
            }
            reports.push(json!({
                "id": id,
                "question": question,
                "budget": budget,
                "searches_used": searches_used,
                "rounds": rounds,
                "stop_reason": stop_reason,
                "report_json": report_json,
                "status": status,
                "error": error,
                "created_at": created_at,
                "updated_at": updated_at,
                "candidates": candidates,
            }));
            version = version.max(22);
        }
    }
    let mut result = json!({
        "format": "open-notebook-rs",
        "version": version,
        "notebook": notebook,
        "sources": sources,
        "notes": notes,
        "sessions": sessions,
    });
    if !artifacts.is_empty() {
        result["artifacts"] = json!(artifacts);
    }
    if !data_tables.is_empty() {
        result["data_tables"] = json!(data_tables);
    }
    if !mind_maps.is_empty() {
        result["mind_maps"] = json!(mind_maps);
    }
    if !quizzes.is_empty() {
        result["quizzes"] = json!(quizzes);
    }
    if !learning_decks.is_empty() {
        result["learning_decks"] = json!(learning_decks);
    }
    if !learning_overviews.is_empty() {
        result["learning_overviews"] = json!(learning_overviews);
    }
    if !infographics.is_empty() {
        result["infographics"] = json!(infographics);
    }
    if !reports.is_empty() {
        result["reports"] = json!(reports);
    }
    if serde_json::to_vec(&result)?.len() > 240 * 1024 * 1024 {
        return Err(ApiError::validation(
            "备份超过本版 240 MB 导出上限，请将笔记本资料分组导出",
        ));
    }
    Ok(result)
}
fn array<'a>(v: &'a Value, key: &str, max: usize) -> Result<&'a Vec<Value>> {
    let result = v[key]
        .as_array()
        .ok_or_else(|| ApiError::validation(format!("导入文件缺少 {key} 数组")))?;
    if result.len() > max {
        return Err(ApiError::validation(format!(
            "导入文件 {key} 数量超过本版限制"
        )));
    }
    Ok(result)
}
/// Import is one transaction. New IDs avoid collisions; exact source duplicates are safely relinked.
/// Source citations match a real chunk. Note and insight snapshots can outlive their targets.
pub fn import(db: &mut Connection, bundle: &Value) -> Result<Value> {
    let version = bundle["version"].as_u64().unwrap_or(0);
    if bundle["format"] != "open-notebook-rs" || !(1..=22).contains(&version) {
        return Err(ApiError::validation(
            "仅支持本应用导出的 open-notebook-rs v1–v22 文件；原版 Open Notebook 备份不能直接导入",
        ));
    }
    let notebook_data = &bundle["notebook"];
    let name = required(notebook_data, "name", 200)?;
    let description = optional_text(notebook_data, "description", 20_000)?.unwrap_or_default();
    let notebook_settings = restore_chat_settings(notebook_data.get("chat_settings"), version)?;
    let sources = array(bundle, "sources", 1000)?;
    let notes = array(bundle, "notes", 10_000)?;
    let sessions = array(bundle, "sessions", 5000)?;
    let tx = db.transaction()?;
    let created = store::create_notebook(&tx, &name, &description)?;
    let notebook_id = created["id"].as_str().unwrap_or_default();
    let archived = notebook_data
        .get("archived")
        .map(|v| {
            v.as_bool()
                .ok_or_else(|| ApiError::validation("archived 必须是布尔值"))
        })
        .transpose()?
        .unwrap_or(false);
    tx.execute(
        "UPDATE notebooks SET archived=?1,chat_settings=?2 WHERE id=?3",
        params![archived, notebook_settings, notebook_id],
    )?;
    let mut chunk_map = HashMap::<String, crate::retrieval::Chunk>::new();
    let mut old_sources = HashSet::new();
    let mut old_insights = HashMap::new();
    let mut linked_source_map = HashMap::new();
    let mut linked_new = HashSet::new();
    let mut unlinked_new = HashSet::new();
    let mut pending_source_chats = Vec::new();
    for item in sources {
        let source = &item["source"];
        let old_id = required(source, "id", 100)?;
        if !old_sources.insert(old_id.clone()) {
            return Err(ApiError::validation("导入文件包含重复资料 ID"));
        }
        let title = required(source, "title", 500)?;
        let kind = required(source, "kind", 20)?;
        if !matches!(
            kind.as_str(),
            "text" | "pdf" | "markdown" | "web" | "document" | "audio"
        ) {
            return Err(ApiError::validation("导入文件含未知资料类型"));
        }
        let pages: Vec<store::Page> = serde_json::from_value(item["pages"].clone())
            .map_err(|_| ApiError::validation("导入文件缺少有效的 pages 内容"))?;
        let image_snapshot = item["original"] == "image-snapshot-only";
        if image_snapshot {
            if version < 15 || kind != "document" {
                return Err(ApiError::validation("图片摘录资料仅可随 v15 或更新备份导入"));
            }
            crate::source_imports::validate_image_pages(&pages)?;
        } else {
            crate::api::validate_pages(&pages)?;
        }
        if matches!(kind.as_str(), "document" | "audio")
            && (pages.len() != 1 || pages[0].page.is_some())
        {
            return Err(ApiError::validation("非 PDF 文档不能包含页码"));
        }
        let content = pages
            .iter()
            .map(|p| p.text.as_str())
            .collect::<Vec<_>>()
            .join("\n\n");
        if item["content"].as_str() != Some(content.as_str()) {
            return Err(ApiError::validation("导入文件的正文与页面内容不一致"));
        }
        let url = optional_text(source, "url", 8192)?;
        // A JSON bundle carries no PDF bytes, so two old IDs with identical text
        // must not collapse into one. Each restored PDF gets its own snapshot key.
        let linked = item
            .get("linked")
            .map(|v| {
                v.as_bool()
                    .ok_or_else(|| ApiError::validation("linked 必须是布尔值"))
            })
            .transpose()?
            .unwrap_or(true);
        // A chapter outline is only meaningful for the text it was read from, so
        // it is checked against that text before anything is written. It does not
        // require notebook membership: a detached source keeps its chapter
        // snapshot so a historical citation can still be read back, without
        // re-attaching the source to the target notebook.
        let chapters = match item.get("chapters").filter(|value| !value.is_null()) {
            None => Vec::new(),
            Some(value) => {
                if version < 18 || kind != "document" {
                    return Err(ApiError::validation("EPUB 章节需要 v18 或更新备份中的文档"));
                }
                crate::epub_chapters::decode(value, &content)?
            }
        };
        let identity = if kind == "pdf" {
            store::SourceIdentity::portable_pdf()
        } else if !chapters.is_empty() {
            store::SourceIdentity::portable_epub()
        } else if image_snapshot {
            store::SourceIdentity::portable_image()
        } else if kind == "web" {
            match url.as_deref() {
                // The same rule the live entry points use: the requested address
                // is the identity. A body that differs from the workspace's
                // current text for that address is restored as its own portable
                // snapshot instead of being dropped against the existing one or
                // silently replacing what the workspace has now.
                Some(address) => {
                    let url_digest = store::web_url_digest(address)?;
                    let canonical_key = format!("{}{url_digest}", store::WEB_URL_PREFIX);
                    let current: Option<String> = tx
                        .query_row(
                            "SELECT content_hash FROM sources WHERE identity_key=?1",
                            [&canonical_key],
                            |row| row.get(0),
                        )
                        .optional()?;
                    let incoming = store::content_version_hash(&kind, &pages)?;
                    if current.as_deref().is_none_or(|hash| hash == incoming) {
                        store::SourceIdentity::web_url(address)?
                    } else {
                        store::SourceIdentity::portable_web(url_digest)?
                    }
                }
                None => store::SourceIdentity::LegacyContent,
            }
        } else {
            store::SourceIdentity::LegacyContent
        };
        let (inserted, fresh) = if chapters.is_empty() {
            store::insert_library_source_with_id(
                &tx,
                Some(notebook_id),
                &title,
                &kind,
                pages,
                url,
                None,
                identity,
            )?
        } else {
            store::insert_epub_source_with_id(
                &tx,
                Some(notebook_id),
                &title,
                pages,
                None,
                identity,
                &chapters,
            )?
        };
        let new_source_id = inserted["id"].as_str().unwrap_or_default().to_owned();
        // The media snapshot travels with the body it captions: the kind, the
        // timings and the fallback note are restored as one object, and a track
        // whose text is not in this body is refused instead of imported.
        if let Some(address) = optional_text(source, "final_url", 8192)? {
            tx.execute(
                "UPDATE sources SET final_url=?1 WHERE id=?2",
                params![address, new_source_id],
            )?;
        }
        let media = source_library::WebMedia::from_bundle(source)?;
        if fresh || !media.is_empty() {
            media.write(&tx, &new_source_id, &content)?;
        }
        if let Some(guide) = item.get("guide").filter(|value| !value.is_null()) {
            if version < 20 {
                return Err(ApiError::validation("来源指南需要 v20 或更新的备份"));
            }
            // A shared source that already exists keeps its own guide: a
            // portable copy cannot replace what this workspace generated.
            if fresh {
                crate::source_guide::import_from_bundle(&tx, &new_source_id, guide)?;
            }
        }
        if linked {
            if version >= 6
                && let Some(value) = source.get("topics")
            {
                let topics = crate::source_library::topics(value)?;
                if fresh {
                    tx.execute(
                        "UPDATE sources SET topics=?1 WHERE id=?2",
                        params![serde_json::to_string(&topics)?, new_source_id],
                    )?;
                }
            }
            linked_new.insert(new_source_id.clone());
            linked_source_map.insert(old_id.clone(), new_source_id.clone());
        } else {
            unlinked_new.insert(new_source_id.clone());
        }
        if item.get("cells").is_some() {
            if version < 10 || !linked || kind != "document" {
                return Err(ApiError::validation(
                    "表格单元格仅可随 v10 备份中已关联的文档导入",
                ));
            }
            let cells = array(item, "cells", store::MAX_SOURCE_CELLS)?
                .iter()
                .map(|cell| {
                    store::ImportedCell::deserialize(cell)
                        .map_err(|_| ApiError::validation("资料的表格单元格格式无效"))
                })
                .collect::<Result<Vec<_>>>()?;
            if fresh {
                store::replace_source_cells(&tx, &new_source_id, &cells)?;
            } else {
                // A shared source may already be used elsewhere. A portable
                // copy cannot replace its cell values or upgrade its identity.
                store::validate_source_cells(&cells)?;
            }
        }
        if item.get("insights").is_some() {
            if version < 3 || !linked {
                return Err(ApiError::validation(
                    "洞见仅可随 v3 或更新备份中已关联的资料导入",
                ));
            }
            for entry in array(item, "insights", insights::MAX_PER_SOURCE)? {
                let entry_id = insights::restore(&tx, &old_id, &new_source_id, entry)?;
                if old_insights.insert(entry_id, old_id.clone()).is_some() {
                    return Err(ApiError::validation("导入文件包含重复洞见 ID"));
                }
            }
        }
        if let Some(chats) = item.get("chat_sessions") {
            if version < 5 || !linked {
                return Err(ApiError::validation(
                    "资料会话仅可随 v5 或更新备份中已关联的资料导入",
                ));
            }
            let chats = chats
                .as_array()
                .ok_or_else(|| ApiError::validation("资料会话备份格式无效"))?;
            pending_source_chats.push((
                old_id,
                new_source_id.clone(),
                item["content"].as_str().unwrap_or_default(),
                chats,
            ));
        }
        let actual = store::source_chunks(&tx, &new_source_id)?;
        let old_chunks = array(item, "chunks", 100_000)?;
        if old_chunks.len() != actual.len() {
            return Err(ApiError::validation(
                "导入文件的文本分块与当前版本不一致，未导入任何数据",
            ));
        }
        for old in old_chunks {
            let old_id = required(old, "id", 100)?;
            let ordinal = old["ordinal"]
                .as_u64()
                .ok_or_else(|| ApiError::validation("导入的 chunk ordinal 无效"))?
                as usize;
            let new = actual
                .get(ordinal)
                .ok_or_else(|| ApiError::validation("导入分块索引无效"))?;
            if old["content"].as_str() != Some(new.content.as_str())
                || old["content_hash"].as_str() != Some(new.content_hash.as_str())
                || old["page"] != json!(new.page)
                || old["start_char"] != new.start_char
                || old["end_char"] != new.end_char
            {
                return Err(ApiError::validation(
                    "导入分块内容或位置校验失败，未导入任何数据",
                ));
            }
            if chunk_map.insert(old_id, new.clone()).is_some() {
                return Err(ApiError::validation("导入文件包含重复分块 ID"));
            }
        }
    }
    for (old, new, original, chats) in pending_source_chats {
        crate::source_chat::backup::restore(
            &tx,
            &old,
            &new,
            original,
            chats,
            version,
        )?;
    }
    let mut note_map = HashMap::new();
    // Origins are restored after messages, once all target IDs can be remapped.
    let mut pending_origins = Vec::new();
    for note in notes {
        let title = required(note, "title", 500)?;
        let content = optional_text(note, "content", 2_000_000)?.unwrap_or_default();
        let kind = required(note, "kind", 30)?;
        if !matches!(kind.as_str(), "manual" | "answer" | "transformation") {
            return Err(ApiError::validation("导入笔记类型无效"));
        }
        let created = store::create_note(&tx, notebook_id, &title, &content, &kind)?;
        if let Some(revisions) = note.get("revisions") {
            if version < 19 {
                return Err(ApiError::validation("笔记版本历史需要 v19 或更新备份"));
            }
            let rows = revisions
                .as_array()
                .ok_or_else(|| ApiError::validation("导入的笔记版本无效"))?;
            if rows.len() > crate::note_revisions::MAX_BUNDLE_REVISIONS {
                return Err(ApiError::validation("导入的笔记版本数量超出本版上限"));
            }
            let new_id = required(&created, "id", 100)?;
            crate::note_revisions::import_from_bundle(&tx, &new_id, rows)?;
        }
        if version >= 2 {
            let old_id = required(note, "id", 100)?;
            let new_id = required(&created, "id", 100)?;
            if note_map.insert(old_id, new_id.clone()).is_some() {
                return Err(ApiError::validation("导入文件包含重复笔记 ID"));
            }
            if let Some(origin) = note.get("origin") {
                if version < 8 {
                    return Err(ApiError::validation("笔记来源记录需要 v8 或更新备份"));
                }
                let original_answer = required(origin, "original_answer", 1_000_000)?;
                let old_message = optional_text(origin, "origin_message_id", 100)?;
                let snapshots = origin["snapshots"]
                    .as_array()
                    .ok_or_else(|| ApiError::validation("导入的笔记来源缺少快照数组"))?
                    .clone();
                required(origin, "save_request_id", 100)?;
                let saved_body_hash = optional_text(origin, "saved_body_hash", 64)?;
                pending_origins.push((
                    new_id,
                    old_message,
                    original_answer,
                    snapshots,
                    saved_body_hash,
                ));
            }
        }
    }
    let mut message_map = HashMap::new();
    for item in sessions {
        let title = required(&item["session"], "title", 500)?;
        let session = store::create_session(&tx, notebook_id, &title)?;
        let new_session = session["id"].as_str().unwrap_or_default();
        let messages = array(item, "messages", 20_000)?;
        if messages.len() % 2 != 0 {
            return Err(ApiError::validation("导入的会话存在未完成回合"));
        }
        for (index, message) in messages.iter().enumerate() {
            let role = required(message, "role", 20)?;
            let expected = if index % 2 == 0 { "user" } else { "assistant" };
            if role != expected {
                return Err(ApiError::validation("导入会话的消息顺序无效"));
            }
            let content = required(message, "content", 1_000_000)?;
            let citations = array(message, "citations", retrieval::MAX_CITATIONS_PER_TURN)?;
            let mut rewritten = vec![];
            for citation in citations {
                let label = citation["label"]
                    .as_u64()
                    .filter(|n| *n > 0)
                    .ok_or_else(|| ApiError::validation("引用编号无效"))?;
                if citation["kind"] == "note" {
                    if version < 2 {
                        return Err(ApiError::validation("v1 备份不支持笔记引用"));
                    }
                    rewritten.push(restore_note_citation(citation, label, &note_map)?);
                    continue;
                }
                if citation["kind"] == "insight" {
                    if version < 4 {
                        return Err(ApiError::validation("洞见引用需要 v4 备份"));
                    }
                    let mut restored = restore_insight_citation(
                        citation,
                        label,
                        &linked_source_map,
                        &old_insights,
                    )?;
                    if version >= 16 && let Some(anchor) = citation.get("excerpt_anchor") {
                        let quote_chars = restored["content"].as_str().unwrap_or_default().chars().count();
                        validate_excerpt_anchor(anchor, quote_chars, retrieval::CONTEXT_CHAR_BUDGET)?;
                        if matches_restored_excerpt(
                            &tx,
                            "SELECT title,content FROM source_insights WHERE id=?1",
                            restored["insight_id"].as_str(),
                            citation,
                        )? {
                            restored["excerpt_anchor"] = anchor.clone();
                        } else {
                            restored["source_id"] = Value::Null;
                            restored["insight_id"] = Value::Null;
                        }
                    }
                    rewritten.push(restored);
                    continue;
                }
                if version >= 16 && citation.get("excerpt_anchor").is_some() {
                    let mut restored = restore_anchored_source_citation(citation, label)?;
                    remap_source_citation(&tx, notebook_id, &mut restored, &linked_source_map, &chunk_map)?;
                    rewritten.push(restored);
                    continue;
                }
                if version >= 6
                    && citation.get("chunk_id").is_some_and(Value::is_null)
                    && citation.get("source_id").is_some_and(Value::is_null)
                {
                    let title = required(citation, "source_title", 500)?;
                    let text = required(citation, "content", 1400)?;
                    let hash = required(citation, "content_hash", 64)?;
                    let page = &citation["page"];
                    if hash != retrieval::hash(&text)
                        || !(page.is_null()
                            || page.as_i64().is_some_and(|p| (1..=100_000).contains(&p)))
                    {
                        return Err(ApiError::validation("资料引用快照校验失败，导入已回滚"));
                    }
                    rewritten.push(json!({"label":label,"chunk_id":null,"source_id":null,"source_title":title,"page":page,"content":text,"content_hash":hash}));
                    continue;
                }
                let old_id = required(citation, "chunk_id", 100)?;
                let chunk = chunk_map
                    .get(&old_id)
                    .ok_or_else(|| ApiError::validation("引用指向未导出的资料，导入已回滚"))?;
                if citation["content"].as_str() != Some(chunk.content.as_str())
                    || citation["content_hash"].as_str() != Some(chunk.content_hash.as_str())
                {
                    return Err(ApiError::validation("引用原文校验失败，导入已回滚"));
                }
                let title = required(citation, "source_title", 500)?;
                // The parse the citation was written for, rebound by its own
                // hash; a parse that did not travel stays unresolved rather
                // than pointing at a different version.
                let carried_version = citation.get("source_version_hash").and_then(Value::as_str).and_then(|hash| {
                    tx.query_row(
                        "SELECT id FROM source_versions WHERE source_id=?1 AND kind='parse' AND content_hash=?2",
                        params![chunk.source_id, hash],
                        |row| row.get::<_, String>(0),
                    )
                    .optional()
                    .ok()
                    .flatten()
                });
                let mut restored = json!({"label":label,"chunk_id":chunk.id,"source_id":chunk.source_id,"source_title":title,"page":chunk.page,"content":chunk.content,"content_hash":chunk.content_hash});
                if linked_new.contains(chunk.source_id.as_str()) {
                    if let Some(version_id) = carried_version {
                        restored["version_id"] = json!(version_id);
                    }
                } else {
                    // The same membership rule an anchored citation gets: a
                    // chunk restored only for a detached source travels as a
                    // snapshot, so the target notebook does not gain a member
                    // through the back door.
                    detach(&mut restored);
                }
                rewritten.push(restored);
            }
            let new_message_id = id();
            if let Some(old_message_id) = message.get("id").and_then(Value::as_str) {
                message_map.insert(old_message_id.to_owned(), new_message_id.clone());
            }
            let citations = Value::Array(rewritten);
            let outcome = restore_answer_outcome(message, version, &role, &content, &citations)?;
            let settings = restore_chat_settings(message.get("chat_settings"), version)?;
            if settings.is_some() && role != "assistant" {
                return Err(ApiError::validation("聊天设置快照仅可随助手回答导入"));
            }
            tx.execute(
                "INSERT INTO messages(id,session_id,role,content,citations,created_at,answer_outcome,chat_settings)
                 VALUES(?1,?2,?3,?4,?5,?6,?7,?8)",
                params![new_message_id, new_session, role, content, serde_json::to_string(&citations)?, now(), outcome, settings],
            )?;
        }
    }
    for source_id in unlinked_new.difference(&linked_new) {
        tx.execute(
            "DELETE FROM notebook_sources WHERE notebook_id=?1 AND source_id=?2",
            params![notebook_id, source_id],
        )?;
    }
    // Provenance is inserted only after every note and message ID exists, so a
    // snapshot can be remapped or, when its target was not part of this bundle,
    // kept as a read-only record rather than pointing at a foreign ID.
    for (new_note, old_message, original_answer, mut snapshots, saved_body_hash) in
        pending_origins
    {
        let message_id = old_message.as_ref().and_then(|old| message_map.get(old));
        for citation in &mut snapshots {
            remap_origin_citation(
                &tx,
                citation,
                &linked_source_map,
                &chunk_map,
                &note_map,
                &old_insights,
            )?;
        }
        // A request ID only deduplicates a save in its original workspace.
        crate::note_origins::insert(
            &tx,
            &new_note,
            message_id.map(String::as_str),
            &original_answer,
            &snapshots,
            &id(),
            saved_body_hash.as_deref(),
        )?;
    }
    if let Some(items) = bundle.get("artifacts") {
        if version < 9 {
            return Err(ApiError::validation("结构化作品仅可随 v9 或更新备份导入"));
        }
        let rows = items
            .as_array()
            .ok_or_else(|| ApiError::validation("导入文件 artifacts 必须是数组"))?;
        let chunk_id_map: HashMap<String, String> = chunk_map
            .iter()
            .map(|(old_id, c)| (old_id.clone(), c.id.clone()))
            .collect();
        crate::artifacts::import_from_bundle(&tx, notebook_id, rows, &linked_source_map, &chunk_id_map)?;
    }
    if let Some(items) = bundle.get("data_tables") {
        if version < 10 {
            return Err(ApiError::validation("研究数据表仅可随 v10 或更新备份导入"));
        }
        let rows = items
            .as_array()
            .ok_or_else(|| ApiError::validation("导入文件 data_tables 必须是数组"))?;
        crate::data_tables::import_from_bundle(&tx, notebook_id, rows, &linked_source_map)?;
    }
    let mut map_ids = HashMap::new();
    if let Some(items) = bundle.get("mind_maps") {
        if version < 11 {
            return Err(ApiError::validation("思维导图仅可随 v11 或更新备份导入"));
        }
        let rows = items
            .as_array()
            .ok_or_else(|| ApiError::validation("导入文件 mind_maps 必须是数组"))?;
        map_ids = crate::mind_maps::import_from_bundle(
            &tx, notebook_id, rows, &linked_source_map, &chunk_map,
        )?;
    }
    let mut quiz_ids = HashMap::new();
    if let Some(items) = bundle.get("quizzes") {
        if version < 12 {
            return Err(ApiError::validation("测验与答题记录仅可随 v12 或更新备份导入"));
        }
        let rows = items
            .as_array()
            .ok_or_else(|| ApiError::validation("导入文件 quizzes 必须是数组"))?;
        quiz_ids = crate::quizzes::import_from_bundle(
            &tx, notebook_id, rows, &linked_source_map, &chunk_map,
        )?;
    }
    let mut deck_ids = HashMap::new();
    if let Some(items) = bundle.get("learning_decks") {
        if version < 13 {
            return Err(ApiError::validation("学习卡片与掌握记录仅可随 v13 或更新备份导入"));
        }
        let rows = items
            .as_array()
            .ok_or_else(|| ApiError::validation("导入文件 learning_decks 必须是数组"))?;
        deck_ids = crate::learning::import_from_bundle(&tx, notebook_id, rows, &linked_source_map)?;
    }
    if let Some(items) = bundle.get("learning_overviews") {
        if version < 13 {
            return Err(ApiError::validation("交互学习概览仅可随 v13 或更新备份导入"));
        }
        let rows = items
            .as_array()
            .ok_or_else(|| ApiError::validation("导入文件 learning_overviews 必须是数组"))?;
        let activity_ids = crate::learning_overviews::ActivityMaps {
            mind_maps: &map_ids,
            flashcards: &deck_ids,
            quizzes: &quiz_ids,
        };
        crate::learning_overviews::import_from_bundle(
            &tx, notebook_id, rows, &linked_source_map, &chunk_map, &activity_ids,
        )?;
    }
    if let Some(items) = bundle.get("infographics") {
        if version < 14 {
            return Err(ApiError::validation("信息图仅可随 v14 或更新备份导入"));
        }
        let rows = items
            .as_array()
            .ok_or_else(|| ApiError::validation("导入文件 infographics 必须是数组"))?;
        crate::infographics::import_from_bundle(
            &tx, notebook_id, rows, &linked_source_map, &chunk_map,
        )?;
    }
    if let Some(items) = bundle.get("reports") {
        if version < 22 {
            return Err(ApiError::validation("深研报告仅可随 v22 或更新备份导入"));
        }
        let rows = items
            .as_array()
            .ok_or_else(|| ApiError::validation("导入文件 reports 必须是数组"))?;
        if rows.len() > 500 {
            return Err(ApiError::validation("导入文件 reports 数量超过本版限制"));
        }
        for item in rows {
            let question = required(item, "question", 500)?;
            let report_json = item["report_json"].as_str().unwrap_or("{}");
            let parsed: Value = serde_json::from_str(report_json)
                .map_err(|_| ApiError::validation("导入文件含无效的报告正文"))?;
            let status = item["status"].as_str().unwrap_or("completed");
            if !matches!(status, "completed" | "failed" | "interrupted" | "running") {
                return Err(ApiError::validation("导入文件含未知的报告状态"));
            }
            let report_id = id();
            tx.execute(
                "INSERT INTO research_reports(id, notebook_id, question, budget, searches_used, rounds, stop_reason, report_json, status, error, created_at, updated_at)
                 VALUES(?1,?2,?3,?4,?5,?6,?7,?8,?9,?10,?11,?12)",
                params![
                    report_id,
                    notebook_id,
                    question,
                    item["budget"].as_i64().unwrap_or(1),
                    item["searches_used"].as_i64().unwrap_or(0),
                    item["rounds"].as_i64().unwrap_or(0),
                    item["stop_reason"].as_str().unwrap_or_default(),
                    parsed.to_string(),
                    status,
                    item["error"].as_str(),
                    item["created_at"].as_str().unwrap_or_default(),
                    item["updated_at"].as_str().unwrap_or_default(),
                ],
            )?;
            let candidates = item["candidates"].as_array().cloned().unwrap_or_default();
            if candidates.len() > 500 {
                return Err(ApiError::validation("导入文件 report candidates 数量超过本版限制"));
            }
            for (position, candidate) in candidates.iter().enumerate() {
                let url = required(candidate, "canonical_url", 2000)?;
                let title = required(candidate, "title", 500)?;
                let excerpt = optional_text(candidate, "excerpt", 20_000)?.unwrap_or_default();
                let state = candidate["state"].as_str().unwrap_or("discovered");
                if !matches!(state, "discovered" | "read" | "rejected" | "imported" | "unreadable") {
                    return Err(ApiError::validation("导入文件含未知的候选状态"));
                }
                // A candidate whose imported source did not travel is discovered
                // again rather than silently claiming an import that is not here.
                let remapped = candidate["source_id"]
                    .as_str()
                    .and_then(|old| linked_source_map.get(old).cloned());
                let (state, source_id) = if state == "imported" && remapped.is_none() {
                    ("discovered", None)
                } else {
                    (state, remapped)
                };
                tx.execute(
                    "INSERT INTO research_candidates(id, run_id, report_id, round, position, canonical_url, title, excerpt, page_text, state, source_id)
                     VALUES(?1, NULL, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10)",
                    params![
                        id(),
                        report_id,
                        candidate["round"].as_i64(),
                        position as i64,
                        url,
                        title,
                        excerpt,
                        optional_text(candidate, "page_text", 200_000)?,
                        state,
                        source_id,
                    ],
                )?;
            }
        }
    }
    if let Some(rows) = bundle.get("providers").and_then(Value::as_array) {
        restore_providers(&tx, rows)?;
    }
    if let Some(rows) = bundle.get("transformations").and_then(Value::as_array) {
        restore_transformations(&tx, rows)?;
    }
    let result = store::notebook(&tx, notebook_id)?;
    tx.commit()?;
    Ok(result)
}

fn restore_providers(db: &Connection, rows: &[Value]) -> Result<()> {
    if rows.len() > 50 {
        return Err(ApiError::validation("导入的模型连接超过 50 个"));
    }
    for row in rows {
        if row.get("api_key").is_some() {
            return Err(ApiError::validation("备份不能包含模型密钥"));
        }
        let name = required(row, "name", 200)?;
        let kind = required(row, "kind", 20)?;
        if !matches!(kind.as_str(), "openai" | "anthropic" | "ollama" | "gemini") {
            continue;
        }
        let base = crate::providers::validate_base_url(&required(row, "base_url", 2048)?)?;
        let chat = required(row, "chat_model", 200)?;
        let embedding = optional_text(row, "embedding_model", 200)?.unwrap_or_default();
        let exists: bool = db.query_row(
            "SELECT EXISTS(SELECT 1 FROM providers WHERE name=?1 AND base_url=?2)",
            params![name, base],
            |r| r.get(0),
        )?;
        if exists {
            continue;
        }
        let has_default: bool = db.query_row(
            "SELECT EXISTS(SELECT 1 FROM providers WHERE is_default=1)",
            [],
            |r| r.get(0),
        )?;
        let is_default = row["is_default"].as_bool().unwrap_or(false) && !has_default;
        db.execute(
            "INSERT INTO providers(id,name,kind,base_url,chat_model,embedding_model,is_default) VALUES(?1,?2,?3,?4,?5,?6,?7)",
            params![id(), name, kind, base, chat, embedding, is_default],
        )?;
    }
    Ok(())
}

fn restore_transformations(db: &Connection, rows: &[Value]) -> Result<()> {
    if rows.len() > 200 {
        return Err(ApiError::validation("导入的分析模板超过 200 个"));
    }
    for row in rows {
        let name = required(row, "name", 200)?;
        let prompt = required(row, "prompt", 20_000)?;
        let exists: bool = db.query_row(
            "SELECT EXISTS(SELECT 1 FROM transformations WHERE name=?1)",
            [&name],
            |r| r.get(0),
        )?;
        if exists {
            continue;
        }
        let title = optional_text(row, "title", 200)?.unwrap_or_else(|| name.clone());
        let description = optional_text(row, "description", 4_000)?.unwrap_or_default();
        let apply_default = row["apply_default"].as_bool().unwrap_or(false);
        db.execute(
            "INSERT INTO transformations(id,name,title,description,prompt,apply_default) VALUES(?1,?2,?3,?4,?5,?6)",
            params![id(), name, title, description, prompt, apply_default],
        )?;
    }
    Ok(())
}

fn restore_chat_settings(value: Option<&Value>, version: u64) -> Result<Option<String>> {
    let Some(value) = value.filter(|value| !value.is_null()) else {
        return Ok(None);
    };
    if version < 17 {
        return Err(ApiError::validation("笔记本和回答的聊天设置仅可随 v17 或更新备份导入"));
    }
    let settings = crate::notebook_chat::settings::ChatSettings::parse(value)?;
    Ok(Some(serde_json::to_string(&settings)?))
}

fn restore_answer_outcome(
    message: &Value,
    version: u64,
    role: &str,
    content: &str,
    citations: &Value,
) -> Result<Option<String>> {
    let Some(raw) = message.get("answer_outcome").filter(|value| !value.is_null()) else {
        // An answer from before outcomes were recorded stays readable, but it
        // is not a verified answer: the reader marks it legacy_unverified.
        if role != "assistant" {
            return Ok(None);
        }
        let outcome = crate::evidence::legacy_outcome(citations);
        return Ok(Some(serde_json::to_string(&outcome.json())?));
    };
    if version < 16 || role != "assistant" {
        return Err(ApiError::validation("问答结果仅可随 v16 或更新备份中的助手回答导入"));
    }
    let outcome: crate::evidence::AnswerOutcome = Deserialize::deserialize(raw)
        .map_err(|_| ApiError::validation("备份中的问答结果格式无效"))?;
    crate::evidence::validate_saved_outcome(&outcome, citations)?;
    let persisted = outcome.json();
    match persisted["kind"].as_str() {
        Some("insufficient_evidence") if content != crate::grounded_reply::REFUSAL
            && (persisted["reason"] == "model_reported_insufficient"
                || content != crate::evidence::insufficient_note()) =>
        {
            return Err(ApiError::validation("依据不足的记录必须保留系统拒答原文"));
        }
        Some("partial_evidence") if !content.ends_with(crate::grounded_reply::PARTIAL_NOTE) => {
            return Err(ApiError::validation("部分证据回答缺少未核实内容的提示"));
        }
        _ => {}
    }
    let labels = retrieval::parse_citation_labels(content, retrieval::MAX_CITATIONS_PER_TURN)?;
    let snapshots = citations.as_array().ok_or_else(|| ApiError::validation("引用快照无效"))?;
    if labels.len() != snapshots.len() || snapshots.iter().any(|entry| {
        entry["label"].as_u64().is_none_or(|label| !labels.contains(&(label as usize)))
    }) {
        return Err(ApiError::validation("回答正文的引用编号与快照不一致"));
    }
    Ok(Some(serde_json::to_string(&persisted)?))
}

pub(crate) fn validate_excerpt_anchor(anchor: &Value, quote_chars: usize, limit: usize) -> Result<()> {
    let has_position = anchor["start_char"].as_u64().is_some_and(|start| {
        start.checked_add(quote_chars as u64).is_some_and(|end| end <= limit as u64)
    });
    let has_hash = anchor["record_hash"].as_str().is_some_and(|digest| {
        digest.len() == 64 && digest.bytes().all(|b| b.is_ascii_digit() || (b'a'..=b'f').contains(&b))
    });
    if !has_position || !has_hash || anchor.as_object().is_none_or(|fields| fields.len() != 2) {
        return Err(ApiError::validation("引用摘录的原文位置或摘要无效"));
    }
    Ok(())
}

fn restore_anchored_source_citation(citation: &Value, label: u64) -> Result<Value> {
    let label = usize::try_from(label)
        .map_err(|_| ApiError::validation("引用编号无效"))?;
    crate::studio_evidence::validate_citation(citation, label, 1400)?;
    let content = required(citation, "content", 1400)?;
    let digest = required(citation, "content_hash", 64)?;
    let page = &citation["page"];
    if digest != retrieval::hash(&content)
        || !(page.is_null() || page.as_i64().is_some_and(|p| (1..=100_000).contains(&p)))
    {
        return Err(ApiError::validation("资料引用快照校验失败，导入已回滚"));
    }
    validate_excerpt_anchor(&citation["excerpt_anchor"], content.chars().count(), 1400)?;
    Ok(json!({
        "label": label,
        "kind": "source",
        "chunk_id": citation["chunk_id"],
        "source_id": citation["source_id"],
        "source_title": citation["source_title"],
        "page": page,
        "content": content,
        "content_hash": digest,
        "excerpt_anchor": citation["excerpt_anchor"],
    }))
}

fn matches_chunk(citation: &Value, content: &str, digest: &str, page: Option<i64>) -> bool {
    digest == retrieval::hash(content)
        && citation["page"] == json!(page)
        && excerpt_matches(citation, content)
}

fn remove_workspace_version(citation: &mut Value) {
    if let Some(fields) = citation.as_object_mut() {
        fields.remove("version_id");
    }
}

fn detach(citation: &mut Value) {
    citation["source_id"] = Value::Null;
    citation["chunk_id"] = Value::Null;
    if let Some(fields) = citation.as_object_mut() {
        fields.remove("excerpt_anchor");
    }
    remove_workspace_version(citation);
}

/// Only a citation that still opens in this notebook can propose a live
/// target in another workspace. Its quoted excerpt travels either way.
pub(crate) fn export_source_citation(db: &Connection, notebook_id: &str, citation: &mut Value) -> Result<()> {
    if let (Some(source), Some(chunk)) = (
        citation["source_id"].as_str(),
        citation["chunk_id"].as_str(),
    ) {
        let target: Option<(Option<String>, String, String, Option<i64>)> = db
            .prepare_cached(
                "SELECT s.version_id, c.content, c.content_hash, c.page
                 FROM notebook_sources AS ns
                 JOIN sources AS s ON s.id=ns.source_id
                 JOIN chunks AS c ON c.source_id=s.id
                 WHERE ns.notebook_id=?1 AND s.id=?2 AND c.id=?3",
            )?
            .query_row(params![notebook_id, source, chunk], |r| {
                Ok((r.get(0)?, r.get(1)?, r.get(2)?, r.get(3)?))
            })
            .optional()?;
        if target.is_some_and(|(version, content, digest, page)| {
            citation["version_id"]
                .as_str()
                .is_none_or(|stored| version.as_deref() == Some(stored))
                && matches_chunk(citation, &content, &digest, page)
        }) {
            remove_workspace_version(citation);
            return Ok(());
        }
    }
    detach(citation);
    Ok(())
}

pub(crate) fn remap_source_citation(
    db: &Connection,
    notebook_id: &str,
    citation: &mut Value,
    linked_sources: &HashMap<String, String>,
    chunks: &HashMap<String, retrieval::Chunk>,
) -> Result<()> {
    let source = citation["source_id"]
        .as_str()
        .and_then(|old| linked_sources.get(old));
    let chunk = citation["chunk_id"]
        .as_str()
        .and_then(|old| chunks.get(old));
    if let (Some(source), Some(chunk)) = (source, chunk)
        && *source == chunk.source_id
        && matches_chunk(citation, &chunk.content, &chunk.content_hash, chunk.page)
    {
        let version: Option<Option<String>> = db
            .prepare_cached(
                "SELECT s.version_id FROM notebook_sources AS ns
                 JOIN sources AS s ON s.id=ns.source_id
                 WHERE ns.notebook_id=?1 AND s.id=?2",
            )?
            .query_row(params![notebook_id, source], |row| row.get(0))
            .optional()?;
        if let Some(version) = version {
            citation["source_id"] = json!(source);
            citation["chunk_id"] = json!(chunk.id);
            remove_workspace_version(citation);
            if let Some(version) = version {
                citation["version_id"] = json!(version);
            }
            return Ok(());
        }
    }
    detach(citation);
    Ok(())
}

fn remap_origin_citation(
    db: &Connection,
    citation: &mut Value,
    sources: &HashMap<String, String>,
    chunks: &HashMap<String, retrieval::Chunk>,
    notes: &HashMap<String, String>,
    insights: &HashMap<String, String>,
) -> Result<()> {
    let old_source = citation["source_id"].as_str();
    let source_id = old_source.and_then(|old| sources.get(old).map(String::as_str));
    let mut note_id = citation["note_id"]
        .as_str()
        .and_then(|old| notes.get(old).map(String::as_str));
    // Restored insights keep their IDs, so verify the owner restored with them.
    let mut insight_id = citation["insight_id"].as_str().filter(|old| {
        source_id.is_some() && insights.get(*old).map(String::as_str) == old_source
    });
    let chunk_id = citation["chunk_id"]
        .as_str()
        .and_then(|old| chunks.get(old))
        .filter(|chunk| {
            source_id == Some(chunk.source_id.as_str())
                && citation["page"] == json!(chunk.page)
                && excerpt_matches(citation, &chunk.content)
        })
        .map(|chunk| chunk.id.as_str());
    let keep_anchor = if citation["excerpt_anchor"].is_null() {
        false
    } else {
        match citation["kind"].as_str() {
            Some("note") => {
                let matches = matches_restored_excerpt(
                    db,
                    "SELECT title,content FROM notes WHERE id=?1",
                    note_id,
                    citation,
                )?;
                note_id = note_id.filter(|_| matches);
                matches
            }
            Some("insight") => {
                let matches = matches_restored_excerpt(
                    db,
                    "SELECT title,content FROM source_insights WHERE id=?1",
                    insight_id,
                    citation,
                )?;
                insight_id = insight_id.filter(|_| matches);
                matches
            }
            _ => chunk_id.is_some(),
        }
    };
    let remapped = [
        ("source_id", json!(source_id)),
        ("chunk_id", json!(chunk_id)),
        ("note_id", json!(note_id)),
        ("insight_id", json!(insight_id)),
    ];
    let fields = citation
        .as_object_mut()
        .ok_or_else(|| ApiError::validation("导入的引用快照无效"))?;
    for (field, value) in remapped {
        if let Some(stored) = fields.get_mut(field) {
            *stored = value;
        }
    }
    fields.remove("version_id");
    if !keep_anchor {
        fields.remove("excerpt_anchor");
    }
    Ok(())
}

fn matches_restored_excerpt(
    db: &Connection,
    query: &str,
    target: Option<&str>,
    citation: &Value,
) -> Result<bool> {
    let Some(target) = target else {
        return Ok(false);
    };
    let (title, content): (String, String) =
        db.query_row(query, [target], |row| Ok((row.get(0)?, row.get(1)?)))?;
    let record = if content.trim().is_empty() {
        &title
    } else {
        &content
    };
    Ok(excerpt_matches(citation, record))
}

fn restore_note_citation(
    citation: &Value,
    label: u64,
    notes: &HashMap<String, String>,
) -> Result<Value> {
    let title = required(citation, "note_title", 500)?;
    let text = required(citation, "content", 1400)?;
    let digest = required(citation, "content_hash", 64)?;
    let revision = required(citation, "note_revision", 64)?;
    if digest != retrieval::hash(&text)
        || revision.len() != 64
        || !revision.bytes().all(|b| b.is_ascii_hexdigit())
    {
        return Err(ApiError::validation("笔记引用快照校验失败，导入已回滚"));
    }
    let note_id = if citation["note_id"].is_null() {
        None
    } else {
        notes.get(&required(citation, "note_id", 100)?)
    };
    Ok(
        json!({"label":label,"kind":"note","note_id":note_id,"note_title":title,
        "note_revision":revision,"page":null,"content":text,"content_hash":digest}),
    )
}

fn restore_insight_citation(
    citation: &Value,
    label: u64,
    sources: &HashMap<String, String>,
    insights: &HashMap<String, String>,
) -> Result<Value> {
    let source_title = required(citation, "source_title", 500)?;
    let insight_title = required(citation, "insight_title", 200)?;
    // An entire cited insight is one budgeted context item, not a 1,400-character chunk.
    let text = citation["content"]
        .as_str()
        .filter(|text| {
            !text.trim().is_empty() && text.chars().count() <= retrieval::CONTEXT_CHAR_BUDGET
        })
        .ok_or_else(|| ApiError::validation("洞见引用快照内容无效"))?;
    let digest = required(citation, "content_hash", 64)?;
    if digest != retrieval::hash(text) || !citation["page"].is_null() {
        return Err(ApiError::validation("洞见引用快照校验失败，导入已回滚"));
    }
    let old_source = optional_text(citation, "source_id", 100)?;
    let source_id = old_source.as_ref().and_then(|id| sources.get(id));
    let insight_id = optional_text(citation, "insight_id", 100)?
        .filter(|id| source_id.is_some() && insights.get(id) == old_source.as_ref());
    Ok(
        json!({"label":label,"kind":"insight","source_id":source_id,"source_title":source_title,
        "insight_id":insight_id,"insight_title":insight_title,"page":null,"content":text,"content_hash":digest}),
    )
}

#[cfg(test)]
mod portable_chat_settings_tests {
    use super::*;
    use crate::notebook_chat::settings::ChatSettings;

    fn db() -> Connection {
        let db = Connection::open_in_memory().unwrap();
        store::initialize(&db).unwrap();
        db
    }

    #[test]
    fn v17_round_trips_notebook_defaults_and_only_assistant_settings() {
        let mut source = db();
        let notebook = store::create_notebook(&source, "学习资料", "").unwrap();
        let notebook_id = notebook["id"].as_str().unwrap();
        let defaults = json!({"style": "study", "length": "short"});
        source.execute(
            "UPDATE notebooks SET chat_settings=?1 WHERE id=?2",
            params![defaults.to_string(), notebook_id],
        ).unwrap();
        assert_eq!(export(&source, notebook_id).unwrap()["version"], 17);

        let session = store::create_session(&source, notebook_id, "离线复核").unwrap();
        let effective = ChatSettings::parse(&json!({
            "style": "custom", "length": "long", "custom_role": "  只根据资料核对。  ",
        })).unwrap();
        let reply = store::save_scoped_turn(
            &mut source, session["id"].as_str().unwrap(), "请核对", "结论", &json!([]),
            None, id(), None, Some(&effective),
        ).unwrap();
        let snapshot = json!({"style":"custom","length":"long","custom_role":"只根据资料核对。"});
        assert_eq!(reply["chat_settings"], snapshot);
        assert_eq!(store::notebook(&source, notebook_id).unwrap()["chat_settings"], defaults);
        source.execute("UPDATE notebooks SET chat_settings=NULL WHERE id=?1", [notebook_id]).unwrap();
        assert_eq!(export(&source, notebook_id).unwrap()["version"], 17);
        source.execute(
            "UPDATE notebooks SET chat_settings=?1 WHERE id=?2",
            params![defaults.to_string(), notebook_id],
        ).unwrap();

        let bundle = export(&source, notebook_id).unwrap();
        let mut target = db();
        let restored = import(&mut target, &bundle).unwrap();
        let output = export(&target, restored["id"].as_str().unwrap()).unwrap();
        assert_eq!(output["notebook"]["chat_settings"], defaults);
        assert!(output["sessions"][0]["messages"][0].get("chat_settings").is_none());
        assert_eq!(output["sessions"][0]["messages"][1]["chat_settings"], snapshot);

        let mut corrupt = bundle.clone();
        corrupt["sessions"][0]["messages"][0]["chat_settings"] = json!(effective);
        assert!(import(&mut target, &corrupt).is_err());
        let mut corrupt = bundle.clone();
        corrupt["notebook"]["chat_settings"] = json!({
            "style":"custom", "length":"short", "custom_role":"字".repeat(401),
        });
        assert!(import(&mut target, &corrupt).is_err());
        let mut legacy = bundle;
        legacy["version"] = json!(16);
        assert!(import(&mut target, &legacy).is_err());
        assert_eq!(store::list_notebooks(&target).unwrap().len(), 1);

        legacy["notebook"].as_object_mut().unwrap().remove("chat_settings");
        legacy["sessions"][0]["messages"][1].as_object_mut().unwrap().remove("chat_settings");
        let old_copy = import(&mut target, &legacy).unwrap();
        let old_copy = export(&target, old_copy["id"].as_str().unwrap()).unwrap();
        assert!(old_copy["notebook"].get("chat_settings").is_none());
        assert!(old_copy["sessions"][0]["messages"][1].get("chat_settings").is_none());
    }
}

#[cfg(test)]
mod portable_outcome_tests {
    use super::*;

    fn notebook() -> (Connection, String) {
        let db = Connection::open_in_memory().unwrap();
        store::initialize(&db).unwrap();
        let book = store::create_notebook(&db, "验收资料", "").unwrap();
        (db, book["id"].as_str().unwrap().to_owned())
    }

    fn saved_turn(
        db: &Connection,
        notebook: &str,
        content: &str,
        citations: Value,
        outcome: &Value,
    ) -> String {
        let session = store::create_session(db, notebook, "测试问题").unwrap();
        let sid = session["id"].as_str().unwrap();
        db.execute(
            "INSERT INTO messages(id,session_id,role,content,citations,created_at)
             VALUES(?1,?2,'user','材料支持什么？','[]',?3)",
            params![id(), sid, now()],
        ).unwrap();
        let message = id();
        db.execute(
            "INSERT INTO messages(id,session_id,role,content,citations,created_at,answer_outcome)
             VALUES(?1,?2,'assistant',?3,?4,?5,?6)",
            params![message, sid, content, citations.to_string(), now(), outcome.to_string()],
        ).unwrap();
        message
    }

    #[test]
    fn v16_preserves_grounded_refusals_and_their_empty_saved_note_provenance() {
        let (db, book) = notebook();
        let refusal = crate::grounded_reply::REFUSAL;
        let outcome = json!({
            "kind":"insufficient_evidence", "reason":"no_evidence_sent",
            "citation_count":0, "evidence_items":0, "matched_items":0, "relevance_measured":true,
        });
        let message = saved_turn(&db, &book, refusal, json!([]), &outcome);
        let note = store::create_note(&db, &book, "待核实", refusal, "answer").unwrap();
        crate::note_origins::insert(
            &db, note["id"].as_str().unwrap(), Some(&message), refusal, &[], &id(), None,
        ).unwrap();
        let bundle = export(&db, &book).unwrap();
        assert_eq!(bundle["version"], 16);

        let (mut restored, _) = notebook();
        let restored_book = import(&mut restored, &bundle).unwrap();
        let restored_id = restored_book["id"].as_str().unwrap();
        let imported = export(&restored, restored_id).unwrap();
        let answer = &imported["sessions"][0]["messages"][1];
        assert_eq!(answer["answer_outcome"], outcome);
        assert_eq!(answer["content"], refusal);
        let origin = &imported["notes"][0]["origin"];
        assert_eq!(origin["original_answer"], refusal);
        assert_eq!(origin["snapshots"], json!([]));
        assert_eq!(origin["origin_message_id"], answer["id"]);
        assert_ne!(origin["origin_message_id"], message);

        for (field, altered) in [("citation_count", json!(1)), ("kind", json!("cited"))] {
            let mut corrupt = bundle.clone();
            corrupt["sessions"][0]["messages"][1]["answer_outcome"][field] = altered;
            assert!(import(&mut restored, &corrupt).is_err());
        }
        let mut corrupt = bundle;
        corrupt["sessions"][0]["messages"][1]["content"] = json!("报告声称成功。");
        assert!(import(&mut restored, &corrupt).is_err());
        assert_eq!(store::list_notebooks(&restored).unwrap().len(), 2);
    }

    #[test]
    fn legacy_source_chat_backup_does_not_overwrite_a_typed_canonical_turn() {
        let (mut db, book) = notebook();
        let (source, _) = store::insert_library_source(
            &db, Some(&book), "观测", "text",
            vec![store::Page { page: None, text: "尚待核实。".into() }], None,
        ).unwrap();
        let turn_id = id();
        let mut bundle = export(&db, &book).unwrap();
        bundle["version"] = json!(16);
        bundle["sources"][0]["chat_sessions"] = json!([{
            "id":id(),"title":"问题","created_at":now(),"updated_at":now(),"turns":[{
                "id":turn_id, "question":"样本数是多少？", "answer":crate::grounded_reply::REFUSAL,
                "citations":[], "context_truncated":false, "created_at":now(),
                "answer_outcome":"insufficient",
            }],
        }]);
        import(&mut db, &bundle).unwrap();
        let read_outcome = |db: &Connection| db.query_row(
            "SELECT answer_outcome FROM source_chat_turns WHERE id=?1",
            [&turn_id], |row| row.get::<_, Option<String>>(0),
        ).unwrap();
        assert_eq!(read_outcome(&db).as_deref(), Some("insufficient"));

        let mut legacy = bundle.clone();
        legacy["version"] = json!(5);
        legacy["sources"][0]["chat_sessions"][0]["turns"][0].as_object_mut()
            .unwrap().remove("answer_outcome");
        import(&mut db, &legacy).unwrap();
        assert_eq!(read_outcome(&db).as_deref(), Some("insufficient"));

        db.execute("UPDATE source_chat_turns SET answer_outcome=NULL WHERE id=?1", [&turn_id]).unwrap();
        import(&mut db, &bundle).unwrap();
        assert_eq!(read_outcome(&db).as_deref(), Some("insufficient"));
        let exported = export(&db, &book).unwrap();
        assert_eq!(exported["version"], 16);
        assert_eq!(exported["sources"][0]["source"]["id"], source["id"]);
    }
}
