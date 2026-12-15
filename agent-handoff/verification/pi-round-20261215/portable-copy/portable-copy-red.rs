//! Portable copies (G03, the T21-A slice): a manifest that previews exactly
//! what one notebook's copy carries and what it deliberately leaves behind,
//! the copy itself, and the import that reads it in a clean workspace.
//!
//! The manifest is built *from the bundle*, so it cannot describe a copy other
//! than the one that travels with it; its `bundle_sha256` is checked again on
//! import and a bundle that moved is refused whole. The copy keeps the single
//! notebook JSON shape (bundle v21) — no workspace file, no database, no
//! managed original bytes — and every ID is reassigned on import. What makes a
//! copied report resolvable afterwards is the parse hash each piece of
//! evidence carries: import rebinds it to the restored parse row, and when
//! that parse is gone or the current text has moved, the resolution says
//! `snapshot_only` instead of dressing the current text up as the citation.
use crate::{ApiError, AppState, Result, retrieval, store};
use axum::{
    Json, Router,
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

/// What a copy carries, item by item, plus the things it never carries. Every
/// entry is computed from the bundle that would travel, so the preview and the
/// package cannot disagree.
pub(crate) fn manifest_from_bundle(db: &Connection, assets: &FsPath, bundle: &Value) -> Result<Value> {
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
        "reason": "学习目标、关联作答证据与复习记录属于个人学习进度，不随单本分享携带；测验作答本身随复制保留，换机迁移请使用整库备份",
        "counts": learning_progress,
    }));
    Ok(json!({
        "format": PORTABLE_FORMAT,
        "version": 1,
        "notebook": {
            "name": bundle["notebook"]["name"],
            "description": bundle["notebook"]["description"],
            "archived": bundle["notebook"]["archived"],
        },
        "bundle_version": bundle["version"],
        "bundle_sha256": retrieval::hash(&serde_json::to_string(bundle)?),
        "counts": {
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
        },
        "items": items,
        "omitted": omitted,
        "blobs_missing": blobs_missing,
    }))
}

async fn manifest_preview(State(state): State<AppState>, Path(notebook_id): Path<String>) -> Result<Json<Value>> {
    let assets = state.assets.clone();
    let manifest = state
        .db(move |db| {
            store::notebook(db, &notebook_id)?;
            let bundle = crate::transfer::export(db, &notebook_id)?;
            manifest_from_bundle(db, &assets, &bundle)
        })
        .await?;
    Ok(Json(manifest))
}

async fn portable_copy(State(state): State<AppState>, Path(notebook_id): Path<String>) -> Result<Json<Value>> {
    let assets = state.assets.clone();
    let payload = state
        .db(move |db| {
            store::notebook(db, &notebook_id)?;
            let bundle = crate::transfer::export(db, &notebook_id)?;
            let manifest = manifest_from_bundle(db, &assets, &bundle)?;
            Ok(json!({ "manifest": manifest, "bundle": bundle }))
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
        let manifest = manifest_from_bundle(&db, std::path::Path::new("."), &bundle).unwrap();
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
        assert_eq!(manifest["blobs_missing"], json!([]));
        assert_eq!(manifest["bundle_version"], 21);
        assert_eq!(
            manifest["bundle_sha256"].as_str().unwrap().len(),
            64,
            "the manifest carries the digest of exactly this bundle"
        );
    }
}
