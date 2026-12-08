use crate::{ApiError, Result, id, insights, now, optional_text, required, retrieval, store};
use rusqlite::{Connection, OptionalExtension, params};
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
    let mut version = 2;
    for session in store::list_sessions(db, notebook_id)? {
        let mut messages = store::messages(db, session["id"].as_str().unwrap_or_default())?;
        for message in &mut messages {
            if let Some(citations) = message["citations"].as_array_mut() {
                for citation in citations {
                    // A version ID names a parse in this workspace. A bundle is
                    // read in another one, so the ID would be meaningless there;
                    // the citation keeps its excerpt instead.
                    if let Some(fields) = citation.as_object_mut() {
                        fields.remove("version_id");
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
                            version = 6;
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
        let raw: String =
            db.query_row("SELECT pages FROM sources WHERE id=?1", [&source_id], |r| {
                r.get(0)
            })?;
        detail["pages"] = serde_json::from_str(&raw)?;
        detail["linked"] = json!(linked.contains(&source_id));
        // This bundle carries no PDF bytes. Mark it so a restore never claims a
        // verified original, and bump the format so old clients refuse it.
        if detail["source"]["kind"] == "pdf" {
            detail["original"] = json!("snapshot-only");
            version = version.max(7);
        }
        // A backup of one notebook must not reveal IDs of other notebooks sharing a source.
        detail["source"]["notebook_ids"] = if linked.contains(&source_id) {
            if detail["source"]["topics"]
                .as_array()
                .is_some_and(|topics| !topics.is_empty())
            {
                version = 6;
            }
            let entries = insights::for_source(db, &source_id)?;
            if !entries.is_empty() {
                detail["insights"] = json!(entries);
                version = version.max(3);
            }
            let chats = crate::source_chat::backup::export(db, &source_id)?;
            if !chats.is_empty() {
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
                    version = 6;
                }
                detail["chat_sessions"] = json!(chats);
                version = version.max(5);
            }
            json!([notebook_id])
        } else {
            detail["source"]["topics"] = json!([]);
            json!([])
        };
        sources.push(detail);
    }
    let mut notes = store::list_notes(db, notebook_id)?;
    for note in &mut notes {
        // Only notes saved from a committed answer carry provenance. Hand-written
        // notes keep their plain text and never gain an invented origin.
        if let Some(origin) = store::note_origin(db, note["id"].as_str().unwrap_or_default())? {
            note["origin"] = origin;
            version = version.max(8);
        }
    }
    let artifacts = crate::artifacts::export_for_bundle(db, notebook_id)?;
    if !artifacts.is_empty() {
        version = version.max(9);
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
    if bundle["format"] != "open-notebook-rs" || !(1..=9).contains(&version) {
        return Err(ApiError::validation(
            "仅支持本应用导出的 open-notebook-rs v1–v9 文件；原版 Open Notebook 备份不能直接导入",
        ));
    }
    let notebook_data = &bundle["notebook"];
    let name = required(notebook_data, "name", 200)?;
    let description = optional_text(notebook_data, "description", 20_000)?.unwrap_or_default();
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
        "UPDATE notebooks SET archived=?1 WHERE id=?2",
        params![archived, notebook_id],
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
        crate::api::validate_pages(&pages)?;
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
        let identity = if kind == "pdf" {
            store::SourceIdentity::portable_pdf()
        } else {
            store::SourceIdentity::LegacyContent
        };
        let (inserted, fresh) = store::insert_library_source_with_id(
            &tx,
            Some(notebook_id),
            &title,
            &kind,
            pages,
            url,
            None,
            identity,
        )?;
        let new_source_id = inserted["id"].as_str().unwrap_or_default().to_owned();
        let linked = item
            .get("linked")
            .map(|v| {
                v.as_bool()
                    .ok_or_else(|| ApiError::validation("linked 必须是布尔值"))
            })
            .transpose()?
            .unwrap_or(true);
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
            (version < 6).then_some(original),
            chats,
        )?;
    }
    let mut note_map = HashMap::new();
    // Origins are restored after messages, so the deferred list keeps the old
    // note ID plus the provenance that still has to be remapped.
    let mut pending_origins = Vec::new();
    for note in notes {
        let title = required(note, "title", 500)?;
        let content = optional_text(note, "content", 2_000_000)?.unwrap_or_default();
        let kind = required(note, "kind", 30)?;
        if !matches!(kind.as_str(), "manual" | "answer" | "transformation") {
            return Err(ApiError::validation("导入笔记类型无效"));
        }
        let created = store::create_note(&tx, notebook_id, &title, &content, &kind)?;
        if version >= 2 {
            let old_id = required(note, "id", 100)?;
            let new_id = required(&created, "id", 100)?;
            if note_map.insert(old_id.clone(), new_id.clone()).is_some() {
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
                crate::note_origins::validate_snapshots(&snapshots)?;
                let request_id = required(origin, "save_request_id", 100)?;
                pending_origins.push((
                    old_id,
                    new_id,
                    old_message,
                    original_answer,
                    snapshots,
                    request_id,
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
                    rewritten.push(restore_insight_citation(
                        citation,
                        label,
                        &linked_source_map,
                        &old_insights,
                    )?);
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
                rewritten.push(json!({"label":label,"chunk_id":chunk.id,"source_id":chunk.source_id,"source_title":title,"page":chunk.page,"content":chunk.content,"content_hash":chunk.content_hash}));
            }
            let new_message_id = id();
            if let Some(old_message_id) = message.get("id").and_then(Value::as_str) {
                message_map.insert(old_message_id.to_owned(), new_message_id.clone());
            }
            tx.execute("INSERT INTO messages(id,session_id,role,content,citations,created_at) VALUES(?1,?2,?3,?4,?5,?6)",params![new_message_id,new_session,role,content,serde_json::to_string(&rewritten)?,now()])?;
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
    for (_old_note, new_note, old_message, original_answer, snapshots, request_id) in
        pending_origins
    {
        let message_id = old_message.as_ref().and_then(|old| message_map.get(old));
        let rewritten = snapshots
            .iter()
            .map(|citation| {
                let mut citation = citation.clone();
                for (field, map) in [("source_id", &linked_source_map), ("note_id", &note_map)] {
                    match citation[field].as_str().and_then(|old| map.get(old)) {
                        Some(new) => citation[field] = json!(new),
                        // A target that was not part of this bundle must not keep
                        // a bare ID from another workspace.
                        None if !citation[field].is_null() => citation[field] = Value::Null,
                        None => {}
                    }
                }
                // Insight IDs are preserved by insights::restore, so the check is
                // whether that insight really came in with a mapped source.
                if citation["insight_id"].as_str().is_some_and(|old| {
                    !old_insights
                        .get(old)
                        .is_some_and(|owner| linked_source_map.contains_key(owner))
                }) {
                    citation["insight_id"] = Value::Null;
                }
                citation
            })
            .collect::<Vec<_>>();
        crate::note_origins::insert(
            &tx,
            &new_note,
            message_id.map(String::as_str),
            &original_answer,
            &rewritten,
            &request_id,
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
