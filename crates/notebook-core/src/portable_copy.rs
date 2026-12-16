//! Portable copies (G03, the T21-A slice): a manifest that previews exactly
//! what one notebook's copy carries and what it deliberately leaves behind,
//! the copy itself, and the import that reads it in a clean workspace.
//!
//! The manifest is built *from the bundle*, so it cannot describe a copy other
//! than the one that travels with it; its `bundle_sha256` is checked again on
//! import and a bundle that moved is refused whole. Because one bundle can
//! carry personal study state (quiz attempts with their wrong-answer notes and
//! help steps, card self-ratings and learning records) the manifest splits its
//! disclosure into three categories — authored/imported content, personal
//! progress and explicit omissions — counts each one item by item, and a mode
//! choice decides whether personal progress travels: share copies withhold it
//! by default, migration copies include it only when asked. The copy keeps the single
//! notebook JSON shape (bundle v21) — no workspace file, no database, no
//! managed original bytes — and every ID is reassigned on import. What makes a
//! copied report resolvable afterwards is the parse hash each piece of
//! evidence carries: import rebinds it to the restored parse row, and when
//! that parse is gone or the current text has moved, the resolution says
//! `snapshot_only` instead of dressing the current text up as the citation.
use crate::{ApiError, AppState, Result, retrieval, store};
use axum::{
    Json, Router,
    body::Bytes,
    extract::{DefaultBodyLimit, Path, State},
    routing::{get, post},
};
use rusqlite::{Connection, OptionalExtension};
use serde::Deserialize;
use serde_json::{Value, json};
use std::path::Path as FsPath;

pub(crate) const PORTABLE_FORMAT: &str = "open-notebook-rs-portable";

pub(crate) fn routes() -> Router<AppState> {
    Router::new()
        .route("/api/notebooks/{notebook_id}/portable-manifest", get(manifest_preview))
        .route("/api/notebooks/{notebook_id}/portable-copy", post(portable_copy))
        .route("/api/portable-copy/import", post(import_copy).layer(DefaultBodyLimit::max(256 * 1024 * 1024)))
}

fn item(kind: &str, id: &str, title: &str, value: &Value) -> Result<Value> {
    Ok(json!({
        "kind": kind,
        "id": id,
        "title": title,
        "sha256": retrieval::hash(&serde_json::to_string(value)?),
    }))
}

/// Share copies withhold personal study state; migration copies carry it, but
/// only when the caller asks explicitly. The default (no body, unknown value)
/// is the safe one.
#[derive(Clone, Copy, PartialEq, Eq, Debug)]
pub(crate) enum CopyMode {
    Share,
    Migration,
}

impl CopyMode {
    fn parse(value: Option<&str>) -> Result<Self> {
        match value {
            None | Some("share") => Ok(Self::Share),
            Some("migration") => Ok(Self::Migration),
            Some(other) => Err(ApiError::validation(format!(
                "未知的复制模式 {other}：只能是 share 或 migration"
            ))),
        }
    }

    fn name(self) -> &'static str {
        match self {
            Self::Share => "share",
            Self::Migration => "migration",
        }
    }

    fn includes_personal(self) -> bool {
        matches!(self, Self::Migration)
    }
}

#[derive(Deserialize)]
struct CopyModeBody {
    #[serde(default)]
    mode: Option<String>,
    /// A preview only asks for the manifest; the bundle only leaves the server
    /// when the caller is actually about to import it.
    #[serde(default)]
    preview: bool,
}

const PERSONAL_COUNT_KEYS: [&str; 6] = [
    "quiz_attempts",
    "wrong_notes",
    "quiz_help",
    "practice_scopes",
    "card_ratings",
    "learning_records",
];

fn empty_personal_counts() -> Value {
    let mut counts = serde_json::Map::new();
    for key in PERSONAL_COUNT_KEYS {
        counts.insert(key.to_owned(), json!(0));
    }
    Value::Object(counts)
}

/// Everything personal a full export can carry: quiz attempts, their help
/// steps and wrong-answer notes, re-practice scopes, card self-ratings and
/// learning records. Naming each one, with its own digest, is what lets the
/// preview say *what* travels instead of only how many bytes travel.
fn personal_content(bundle: &Value) -> Result<Value> {
    let mut items = Vec::new();
    let mut quiz_attempts = 0usize;
    let mut wrong_notes = 0usize;
    let mut quiz_help = 0usize;
    let mut practice_scopes = 0usize;
    let mut card_ratings = 0usize;
    let mut learning_records = 0usize;
    for quiz in bundle["quizzes"].as_array().into_iter().flatten() {
        let quiz_title = quiz["title"].as_str().unwrap_or_default();
        for attempt in quiz["attempts"].as_array().into_iter().flatten() {
            let attempt_id = attempt["id"].as_str().unwrap_or_default();
            quiz_attempts += 1;
            items.push(item("quiz_attempt", attempt_id, quiz_title, attempt)?);
            for step in attempt["help_steps"].as_array().into_iter().flatten() {
                quiz_help += 1;
                let label = format!(
                    "{attempt_id}:{}:{}",
                    step["question_id"].as_str().unwrap_or_default(),
                    step["kind"].as_str().unwrap_or_default(),
                );
                items.push(item("quiz_help", &label, quiz_title, step)?);
            }
            for note in attempt["wrong_notes"].as_array().into_iter().flatten() {
                wrong_notes += 1;
                let label = format!(
                    "{attempt_id}:{}",
                    note["question_id"].as_str().unwrap_or_default(),
                );
                items.push(item("wrong_answer_note", &label, quiz_title, note)?);
            }
            if !attempt["practice"].is_null() {
                practice_scopes += 1;
                items.push(item("practice_scope", attempt_id, quiz_title, &attempt["practice"])?);
            }
        }
    }
    for deck in bundle["learning_decks"].as_array().into_iter().flatten() {
        let deck_title = deck["title"].as_str().unwrap_or_default();
        for card in deck["cards"].as_array().into_iter().flatten() {
            if card["mastery"].as_str().unwrap_or("new") == "new" {
                continue;
            }
            card_ratings += 1;
            items.push(item(
                "card_rating",
                card["id"].as_str().unwrap_or_default(),
                deck_title,
                &json!({
                    "prompt": card["prompt"],
                    "mastery": card["mastery"],
                    "mastery_updated_at": card["mastery_updated_at"],
                }),
            )?);
        }
    }
    for overview in bundle["learning_overviews"].as_array().into_iter().flatten() {
        let progress = &overview["progress"];
        let completed = progress["completed_chapter_ids"].as_array().map_or(0, Vec::len);
        let activities = progress["activities"].as_array().map_or(0, Vec::len);
        let version = progress["version"].as_i64().unwrap_or(1);
        if completed == 0 && activities == 0 && version <= 1 {
            continue;
        }
        learning_records += 1;
        items.push(item(
            "learning_record",
            overview["id"].as_str().unwrap_or_default(),
            overview["title"].as_str().unwrap_or_default(),
            progress,
        )?);
    }
    Ok(json!({
        "counts": {
            "quiz_attempts": quiz_attempts,
            "wrong_notes": wrong_notes,
            "quiz_help": quiz_help,
            "practice_scopes": practice_scopes,
            "card_ratings": card_ratings,
            "learning_records": learning_records,
        },
        "items": items,
    }))
}

/// Remove personal study state from a bundle that is about to be shared. The
/// result stays a valid bundle for the import path: a quiz keeps its questions
/// and revisions, a deck keeps its cards, an overview keeps its chapters — only
/// the learner's own history is dropped.
fn strip_personal_content(bundle: &mut Value) {
    if let Some(quizzes) = bundle.get_mut("quizzes").and_then(Value::as_array_mut) {
        for quiz in quizzes {
            if let Some(fields) = quiz.as_object_mut() {
                fields.insert("attempts".to_owned(), json!([]));
            }
        }
    }
    if let Some(decks) = bundle.get_mut("learning_decks").and_then(Value::as_array_mut) {
        for deck in decks {
            let created = deck["created_at"].as_str().unwrap_or_default().to_owned();
            if let Some(fields) = deck.as_object_mut() {
                // The deck's current study cursor is personal progress: a share
                // copy hands the recipient the deck from its first card. Card
                // order and card content stay exactly as authored.
                fields.insert("position".to_owned(), json!(1));
            }
            for card in deck.get_mut("cards").and_then(Value::as_array_mut).into_iter().flatten() {
                if let Some(fields) = card.as_object_mut() {
                    fields.insert("mastery".to_owned(), json!("new"));
                    fields.insert("mastery_updated_at".to_owned(), json!(created));
                }
            }
        }
    }
    if let Some(overviews) = bundle.get_mut("learning_overviews").and_then(Value::as_array_mut) {
        for overview in overviews {
            let Some(first) = overview["chapters"]
                .as_array()
                .and_then(|chapters| chapters.first())
                .map(|chapter| chapter["id"].clone())
            else {
                continue;
            };
            let version = overview["progress"]["version"].as_i64().unwrap_or(1).max(1);
            if let Some(fields) = overview.as_object_mut() {
                fields.insert(
                    "progress".to_owned(),
                    json!({
                        "version": version,
                        "current_chapter_id": first,
                        "completed_chapter_ids": [],
                        "activities": [],
                    }),
                );
            }
        }
    }
}

/// What a copy carries, item by item, plus the things it never carries. Every
/// entry is computed from the bundle that would travel, so the preview and the
/// package cannot disagree. `withheld` is the personal summary of the *full*
/// export, used to name exactly what a share copy left behind.
pub(crate) fn manifest_from_bundle(
    db: &Connection,
    assets: &FsPath,
    bundle: &Value,
    mode: CopyMode,
    withheld: &Value,
) -> Result<Value> {
    let sources = bundle["sources"].as_array().cloned().unwrap_or_default();
    let notes = bundle["notes"].as_array().cloned().unwrap_or_default();
    let sessions = bundle["sessions"].as_array().cloned().unwrap_or_default();
    let artifacts = bundle["artifacts"].as_array().cloned().unwrap_or_default();
    let mut items = Vec::new();
    for source in &sources {
        items.push(item("source", source["source"]["id"].as_str().unwrap_or_default(), source["source"]["title"].as_str().unwrap_or_default(), source)?);
    }
    for note in &notes {
        items.push(item("note", note["id"].as_str().unwrap_or_default(), note["title"].as_str().unwrap_or_default(), note)?);
    }
    let mut messages = 0usize;
    for session in &sessions {
        for message in session["messages"].as_array().into_iter().flatten() {
            messages += 1;
            items.push(item("message", message["id"].as_str().unwrap_or_default(), session["session"]["title"].as_str().unwrap_or_default(), message)?);
        }
    }
    let mut revisions = 0usize;
    let mut evidence = 0usize;
    for artifact in &artifacts {
        for revision in artifact["revisions"].as_array().into_iter().flatten() {
            revisions += 1;
            evidence += revision["evidence"].as_array().map_or(0, Vec::len);
            items.push(item(
                "artifact_revision",
                revision["id"].as_str().unwrap_or_default(),
                artifact["title"].as_str().unwrap_or_default(),
                revision,
            )?);
        }
    }
    let reports = bundle["reports"].as_array().cloned().unwrap_or_default();
    let mut report_candidates = 0usize;
    for report in &reports {
        items.push(item(
            "report",
            report["id"].as_str().unwrap_or_default(),
            report["question"].as_str().unwrap_or_default(),
            report,
        )?);
        for candidate in report["candidates"].as_array().into_iter().flatten() {
            report_candidates += 1;
            items.push(item(
                "report_candidate",
                candidate["id"].as_str().unwrap_or_default(),
                report["question"].as_str().unwrap_or_default(),
                candidate,
            )?);
        }
    }
    let data_tables = bundle["data_tables"].as_array().cloned().unwrap_or_default();
    for table in &data_tables {
        items.push(item(
            "data_table",
            table["id"].as_str().unwrap_or_default(),
            table["title"].as_str().unwrap_or_default(),
            table,
        )?);
    }
    let linked = sources.iter().filter(|source| source["linked"] == json!(true)).count();
    let mut versions = 0i64;
    for source in &sources {
        let Some(id) = source["source"]["id"].as_str() else { continue };
        versions += db
            .query_row("SELECT count(*) FROM source_versions WHERE source_id=?1", [id], |row| row.get::<_, i64>(0))
            .optional()?
            .unwrap_or(0);
    }
    // Managed original bytes stay behind, so an entry whose file is already
    // missing is named here instead of letting the copy look complete.
    let mut blobs_missing = Vec::new();
    for source in &sources {
        let Some(id) = source["source"]["id"].as_str() else { continue };
        let identity: Option<String> = db
            .query_row("SELECT identity_key FROM sources WHERE id=?1", [id], |row| row.get(0))
            .optional()?;
        let extension = identity.as_deref().and_then(|key| {
            if key.starts_with(store::PDF_BYTES_PREFIX) {
                Some("pdf")
            } else if key.starts_with(store::EPUB_BYTES_PREFIX) {
                Some("epub")
            } else {
                None
            }
        });
        if let Some(extension) = extension {
            let file = assets.join(format!("{id}.{extension}"));
            if !file.is_file() {
                blobs_missing.push(json!({
                    "source_id": id,
                    "kind": "original_bytes",
                    "reason": "受管原件不在本工作区，复制只能携带文本快照",
                }));
            }
        }
    }
    // Personal learning progress (objectives, their evidence and the review
    // history) stays behind even though quiz attempts themselves travel with
    // the bundle. Say how much is left behind so a share copy never reads as a
    // full migration; the reason names the whole-workspace backup as the way
    // to move it. Counts come from the live database, not from the bundle.
    let notebook_id = bundle["notebook"]["id"].as_str().unwrap_or_default();
    let count = |sql: &str| -> Result<i64> {
        let value = db
            .query_row(sql, [notebook_id], |row| row.get::<_, i64>(0))
            .optional()?;
        Ok(value.unwrap_or(0))
    };
    let learning_progress = json!({
        "objectives": count("SELECT count(*) FROM learning_objectives WHERE notebook_id=?1")?,
        "objective_revisions": count("SELECT count(*) FROM learning_objective_revisions r JOIN learning_objectives o ON o.id=r.objective_id WHERE o.notebook_id=?1")?,
        "evidence": count("SELECT count(*) FROM objective_evidence WHERE notebook_id=?1")?,
        "review_decisions": count("SELECT count(*) FROM review_decisions WHERE notebook_id=?1")?,
        "review_actions": count("SELECT count(*) FROM review_actions WHERE notebook_id=?1")?,
    });
    let mut omitted = [
        ("original_bytes", "受管原件字节不随单本 JSON 包携带；PDF/EPUB 以快照形式恢复"),
        ("providers", "模型连接与密钥从不导出"),
        ("settings", "本机设置与外发策略属于工作区，不属于某一本"),
        ("index", "向量索引可由资料重建"),
        ("jobs", "任务历史属于本工作区"),
        ("other_notebooks", "共享同一资料的其他笔记本成员关系不导出"),
        ("connectors", "连接应用的授权与审计属于本工作区，密钥从不导出"),
        ("receipts", "复制收据不落库；导入回执只在本轮响应里"),
    ]
    .iter()
    .map(|(kind, reason)| json!({ "kind": kind, "reason": reason }))
    .collect::<Vec<_>>();
    omitted.push(json!({
        "kind": "learning_progress",
        "reason": "学习目标、关联作答证据与复习记录属于个人学习进度，不随单本分享携带；换机迁移请使用整库备份",
        "counts": learning_progress,
    }));
    // Derived analysis and interactive-page state does not travel in the
    // single-notebook JSON copy yet. Name it with live counts so a preview
    // never reads as a complete migration; the workspace backup is the way to
    // move it. The table and its revisions do travel.
    omitted.push(json!({
        "kind": "data_table_analyses",
        "reason": "表分析记录不随单本 JSON 副本来回；原表与修订随副本携带，换机迁移请使用整库备份",
        "counts": { "data_table_analyses": count("SELECT count(*) FROM data_table_analyses WHERE notebook_id=?1")? },
    }));
    omitted.push(json!({
        "kind": "interactive_artifacts",
        "reason": "交互页生成结果不随单本 JSON 副本来回；换机迁移请使用整库备份",
        "counts": { "interactive_artifacts": count("SELECT count(*) FROM interactive_artifacts WHERE notebook_id=?1")? },
    }));
    // Three categories, so the preview can say what kind of thing travels and
    // not only how many: authored/imported content, personal progress and the
    // explicit omissions. `bundle` is already the copy that would travel, so
    // the personal summary computed from it is exactly what this copy carries;
    // the full export's summary is what a share copy withholds.
    let content_counts = json!({
        "sources": sources.len(),
        "linked": linked,
        "unlinked": sources.len() - linked,
        "notes": notes.len(),
        "sessions": sessions.len(),
        "messages": messages,
        "artifacts": artifacts.len(),
        "artifact_revisions": revisions,
        "evidence": evidence,
        "versions": versions,
        "reports": reports.len(),
        "report_candidates": report_candidates,
        "data_tables": data_tables.len(),
    });
    let personal = personal_content(bundle)?;
    let mut counts = content_counts.clone();
    if mode.includes_personal() {
        if let Some(fields) = counts.as_object_mut() {
            for (key, value) in personal["counts"].as_object().into_iter().flatten() {
                fields.insert(key.clone(), value.clone());
            }
        }
    }
    if !mode.includes_personal() {
        omitted.push(json!({
            "kind": "personal_progress",
            "reason": "分享模式默认不携带个人作答与学习进度；若要连同作答、错因、帮助、卡片自评和学习记录一起迁移，请显式切换到迁移模式",
            "counts": withheld["counts"],
        }));
    }
    let settled = mode.includes_personal();
    let carried_personal = if settled {
        json!(personal["counts"])
    } else {
        empty_personal_counts()
    };
    let withheld_kinds = json!(PERSONAL_COUNT_KEYS)
        .as_array()
        .map(|keys| {
            json!(keys
                .iter()
                .filter_map(|key| key.as_str())
                .filter(|key| withheld["counts"][*key].as_u64().unwrap_or(0) > 0)
                .collect::<Vec<_>>())
        })
        .unwrap_or_else(|| json!([]));
    let categories = json!([
        { "kind": "content", "included": true, "counts": content_counts },
        {
            "kind": "personal",
            "included": settled,
            "counts": carried_personal,
            "withheld_counts": withheld["counts"],
            "items": if settled { personal["items"].clone() } else { json!([]) },
        },
        { "kind": "omitted", "included": false, "counts": { "entries": omitted.len() }, "items": omitted },
    ]);
    Ok(json!({
        "format": PORTABLE_FORMAT,
        "version": 1,
        "mode": mode.name(),
        "categories": categories,
        "notebook": {
            "name": bundle["notebook"]["name"],
            "description": bundle["notebook"]["description"],
            "archived": bundle["notebook"]["archived"],
        },
        "bundle_version": bundle["version"],
        "bundle_sha256": retrieval::hash(&serde_json::to_string(bundle)?),
        "counts": counts,
        "items": items,
        "personal": {
            "included": settled,
            "counts": carried_personal,
            "withheld_counts": withheld["counts"],
            "withheld_kinds": withheld_kinds,
            "items": if settled { personal["items"].clone() } else { json!([]) },
        },
        "omitted": omitted,
        "blobs_missing": blobs_missing,
    }))
}

/// Build the preview manifest and the copy that travels with it for one mode.
/// In share mode the bundle is stripped of personal study state *before* the
/// manifest is built from it, so the preview describes exactly the bytes that
/// would leave this workspace.
fn prepare_copy(
    db: &Connection,
    assets: &FsPath,
    notebook_id: &str,
    mode: CopyMode,
) -> Result<(Value, Value)> {
    let bundle = crate::transfer::export(db, notebook_id)?;
    let withheld = personal_content(&bundle)?;
    let mut travel = bundle;
    if !mode.includes_personal() {
        strip_personal_content(&mut travel);
    }
    let manifest = manifest_from_bundle(db, assets, &travel, mode, &withheld)?;
    Ok((manifest, travel))
}

async fn manifest_preview(State(state): State<AppState>, Path(notebook_id): Path<String>) -> Result<Json<Value>> {
    let assets = state.assets.clone();
    let manifest = state
        .db(move |db| {
            store::notebook(db, &notebook_id)?;
            let (manifest, _) = prepare_copy(db, &assets, &notebook_id, CopyMode::Share)?;
            Ok(manifest)
        })
        .await?;
    Ok(Json(manifest))
}

async fn portable_copy(
    State(state): State<AppState>,
    Path(notebook_id): Path<String>,
    body: Bytes,
) -> Result<Json<Value>> {
    // The bridge always sends a JSON content type, even for an empty body, so
    // parse the bytes directly: no body is the share default, never an error.
    let (mode, preview) = if body.is_empty() {
        (CopyMode::Share, false)
    } else {
        let request: CopyModeBody = serde_json::from_slice(&body)
            .map_err(|_| ApiError::validation("复制模式请求体无效"))?;
        (CopyMode::parse(request.mode.as_deref())?, request.preview)
    };
    let assets = state.assets.clone();
    let payload = state
        .db(move |db| {
            store::notebook(db, &notebook_id)?;
            let (manifest, bundle) = prepare_copy(db, &assets, &notebook_id, mode)?;
            if preview {
                Ok(json!({ "manifest": manifest }))
            } else {
                Ok(json!({ "manifest": manifest, "bundle": bundle }))
            }
        })
        .await?;
    Ok(Json(payload))
}

#[derive(Deserialize)]
struct CopyBody {
    #[serde(default)]
    manifest: Value,
    #[serde(default)]
    bundle: Value,
}

async fn import_copy(State(state): State<AppState>, Json(body): Json<CopyBody>) -> Result<Json<Value>> {
    let manifest = body.manifest;
    let bundle = body.bundle;
    if manifest["format"] != PORTABLE_FORMAT || !manifest.is_object() {
        return Err(ApiError::validation("缺少复制清单：导入便携副本需要清单和包一起提供"));
    }
    if !bundle.is_object() {
        return Err(ApiError::validation("缺少复制包：导入便携副本需要清单和包一起提供"));
    }
    let expected = manifest["bundle_sha256"]
        .as_str()
        .ok_or_else(|| ApiError::validation("复制清单缺少包摘要"))?
        .to_owned();
    let actual = retrieval::hash(&serde_json::to_string(&bundle)?);
    if expected != actual {
        return Err(ApiError::validation("复制清单与包不一致：包内容与清单摘要不同，拒绝导入"));
    }
    let counts = manifest["counts"].clone();
    let notebook = state.db(move |db| crate::transfer::import_copy(db, &bundle)).await?;
    Ok(Json(json!({
        "notebook": notebook,
        "receipt": {
            "bundle_sha256": expected,
            "counts": counts,
            "missing": manifest["blobs_missing"],
        },
    })))
}

#[cfg(test)]
mod tests {
    use super::*;
    use rusqlite::Connection;

    #[test]
    fn share_stripping_resets_the_deck_cursor_and_keeps_card_order() {
        let mut bundle = json!({
            "format": "open-notebook-rs",
            "version": 22,
            "learning_decks": [{
                "id": "d1", "title": "卡片", "position": 3,
                "created_at": "t0", "updated_at": "t1",
                "cards": [
                    {"id": "c1", "position": 1, "prompt": "一", "answer": "a", "citation": "q",
                     "source_id": null, "source_version_id": null, "revision": 1,
                     "mastery": "known", "mastery_updated_at": "t2", "revisions": []},
                    {"id": "c2", "position": 2, "prompt": "二", "answer": "b", "citation": "q",
                     "source_id": null, "source_version_id": null, "revision": 1,
                     "mastery": "new", "mastery_updated_at": "t0", "revisions": []},
                    {"id": "c3", "position": 3, "prompt": "三", "answer": "c", "citation": "q",
                     "source_id": null, "source_version_id": null, "revision": 1,
                     "mastery": "new", "mastery_updated_at": "t0", "revisions": []},
                ],
            }],
        });
        strip_personal_content(&mut bundle);
        assert_eq!(bundle["learning_decks"][0]["position"], json!(1));
        assert_eq!(bundle["learning_decks"][0]["cards"].as_array().unwrap().len(), 3);
        let positions = bundle["learning_decks"][0]["cards"]
            .as_array()
            .unwrap()
            .iter()
            .map(|card| card["position"].as_i64().unwrap())
            .collect::<Vec<_>>();
        assert_eq!(positions, vec![1, 2, 3], "card order is authored content, not progress");
        let prompts = bundle["learning_decks"][0]["cards"]
            .as_array()
            .unwrap()
            .iter()
            .map(|card| card["prompt"].as_str().unwrap().to_owned())
            .collect::<Vec<_>>();
        assert_eq!(prompts, vec!["一", "二", "三"]);
    }

    #[test]
    fn a_manifest_item_hash_changes_with_the_item() {
        let original = json!({"id": "a", "body": "42 mM"});
        let changed = json!({"id": "a", "body": "99 mM"});
        assert_ne!(
            item("note", "a", "标题", &original).unwrap()["sha256"],
            item("note", "a", "标题", &changed).unwrap()["sha256"],
        );
        assert_eq!(
            item("note", "a", "标题", &original).unwrap()["sha256"],
            item("note", "a", "标题", &original).unwrap()["sha256"],
        );
    }

    #[test]
    fn a_manifest_counts_what_the_bundle_carries_and_names_what_it_leaves() {
        let db = Connection::open_in_memory().unwrap();
        crate::store::initialize(&db).unwrap();
        let bundle = json!({
            "format": "open-notebook-rs",
            "version": 21,
            "notebook": {"name": "一本", "description": "", "archived": false},
            "sources": [{"linked": true, "source": {"id": "s1", "title": "论文甲"}}, {"linked": false, "source": {"id": "s2", "title": "论文乙"}}],
            "notes": [{"id": "n1", "title": "笔记"}],
            "sessions": [{"session": {"title": "会话"}, "messages": [{"id": "m1", "content": "答"}]}],
            "artifacts": [{"title": "报告", "revisions": [{"id": "r1", "revision_number": 1, "evidence": [{"evidence_id": "e1"}, {"evidence_id": "e2"}]}]}],
        });
        let manifest = manifest_from_bundle(
            &db,
            std::path::Path::new("."),
            &bundle,
            CopyMode::Share,
            &personal_content(&bundle).unwrap(),
        )
        .unwrap();
        assert_eq!(manifest["counts"]["sources"], 2);
        assert_eq!(manifest["counts"]["linked"], 1);
        assert_eq!(manifest["counts"]["unlinked"], 1);
        assert_eq!(manifest["counts"]["artifacts"], 1);
        assert_eq!(manifest["counts"]["artifact_revisions"], 1);
        assert_eq!(manifest["counts"]["evidence"], 2);
        assert_eq!(manifest["counts"]["messages"], 1);
        assert_eq!(manifest["items"].as_array().unwrap().len(), 5);
        let omitted = manifest["omitted"].as_array().unwrap();
        assert!(omitted.iter().any(|entry| entry["kind"] == "providers"));
        let learning = omitted
            .iter()
            .find(|entry| entry["kind"] == "learning_progress")
            .expect("learning progress is disclosed as left behind");
        assert_eq!(learning["counts"]["objectives"], 0);
        assert_eq!(learning["counts"]["evidence"], 0);
        let withheld = omitted
            .iter()
            .find(|entry| entry["kind"] == "personal_progress")
            .expect("share mode names the personal progress it withholds");
        assert_eq!(withheld["counts"]["wrong_notes"], 0);
        assert_eq!(manifest["mode"], "share");
        assert_eq!(manifest["personal"]["included"], false);
        assert_eq!(manifest["blobs_missing"], json!([]));
        assert_eq!(manifest["bundle_version"], 21);
        assert_eq!(
            manifest["bundle_sha256"].as_str().unwrap().len(),
            64,
            "the manifest carries the digest of exactly this bundle"
        );
    }

    #[test]
    fn share_mode_withholds_personal_progress_and_migration_names_each_item() {
        let db = Connection::open_in_memory().unwrap();
        crate::store::initialize(&db).unwrap();
        let bundle = json!({
            "format": "open-notebook-rs",
            "version": 21,
            "notebook": {"name": "一本", "description": "", "archived": false},
            "sources": [],
            "notes": [],
            "sessions": [],
            "quizzes": [{"id": "q1", "title": "小测", "attempts": [
                {"id": "a1", "help_steps": [{"question_id": "x1", "kind": "hint"}],
                 "wrong_notes": [{"question_id": "x1", "note": "MARKER-NOTE"}]}
            ]}],
            "learning_decks": [{"id": "d1", "title": "卡片", "created_at": "t0", "cards": [
                {"id": "c1", "prompt": "读数？", "answer": "42 mM", "mastery": "review", "mastery_updated_at": "t1"}
            ]}],
            "learning_overviews": [{"id": "o1", "title": "路线", "chapters": [{"id": "ch1"}],
                "progress": {"version": 2, "current_chapter_id": "ch1", "completed_chapter_ids": ["ch1"], "activities": []}}],
        });
        let withheld = personal_content(&bundle).unwrap();
        assert_eq!(withheld["counts"]["quiz_attempts"], 1);
        assert_eq!(withheld["counts"]["wrong_notes"], 1);
        assert_eq!(withheld["counts"]["quiz_help"], 1);
        assert_eq!(withheld["counts"]["card_ratings"], 1);
        assert_eq!(withheld["counts"]["learning_records"], 1);
        assert!(withheld["items"].as_array().unwrap().iter().any(|item| item["kind"] == "wrong_answer_note"));

        let mut travel = bundle.clone();
        strip_personal_content(&mut travel);
        assert_eq!(travel["quizzes"][0]["attempts"], json!([]));
        assert_eq!(travel["learning_decks"][0]["cards"][0]["mastery"], "new");
        assert_eq!(travel["learning_decks"][0]["position"], json!(1),
            "a share copy starts the deck at its first card");
        assert_eq!(travel["learning_overviews"][0]["progress"]["completed_chapter_ids"], json!([]));
        assert!(!serde_json::to_string(&travel).unwrap().contains("MARKER-NOTE"));
        // Stripping an unrelated bundle must not invent absent keys: the import
        // path rejects a `quizzes` key that is not an array.
        let mut sparse = json!({"format": "open-notebook-rs", "version": 21, "sources": [], "notes": [], "sessions": []});
        strip_personal_content(&mut sparse);
        assert!(sparse.get("quizzes").is_none());
        assert!(sparse.get("learning_decks").is_none());
        assert!(sparse.get("learning_overviews").is_none());

        let share = manifest_from_bundle(
            &db, std::path::Path::new("."), &travel, CopyMode::Share, &withheld,
        )
        .unwrap();
        assert_eq!(share["mode"], "share");
        assert_eq!(share["personal"]["included"], false);
        assert_eq!(share["personal"]["counts"]["wrong_notes"], 0);
        assert_eq!(share["personal"]["withheld_counts"]["wrong_notes"], 1);
        assert_eq!(share["counts"].get("wrong_notes"), None);
        assert!(share["categories"][1]["items"].as_array().unwrap().is_empty());
        assert!(share["omitted"].as_array().unwrap().iter().any(|entry| entry["kind"] == "personal_progress"));

        let migration = manifest_from_bundle(
            &db, std::path::Path::new("."), &bundle, CopyMode::Migration, &withheld,
        )
        .unwrap();
        assert_eq!(migration["mode"], "migration");
        assert_eq!(migration["personal"]["included"], true);
        assert_eq!(migration["counts"]["wrong_notes"], 1);
        assert_eq!(migration["personal"]["counts"]["learning_records"], 1);
        assert_eq!(migration["personal"]["withheld_counts"]["wrong_notes"], 1);
        let kinds = migration["personal"]["items"]
            .as_array()
            .unwrap()
            .iter()
            .map(|item| item["kind"].as_str().unwrap())
            .collect::<Vec<_>>();
        for kind in ["quiz_attempt", "wrong_answer_note", "quiz_help", "card_rating", "learning_record"] {
            assert!(kinds.contains(&kind), "{kind} must be named: {kinds:?}");
        }
    }
}
