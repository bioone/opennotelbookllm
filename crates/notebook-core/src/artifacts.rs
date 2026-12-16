//! Versioned structured artifacts and grounded reports (T09): Report, Study Guide, FAQ.
pub(crate) mod claim_gate;
mod reuse;
mod schedule;
mod section_parser;
mod editing;
mod exporting;

pub(crate) use schedule::run_scheduled_generation;
use claim_gate::ClaimEvidence;
use section_parser::parse_document;

use crate::{
    ApiError, AppState, Result, context_plan, evidence, id, job_steps, jobs, now, optional_text,
    personalization::{authorship, style}, providers, reports::plan, required, retrieval, source_selection, store,
    transformations,
};
use axum::{
    Json, Router,
    extract::{Path, Query, State},
    routing::{delete, get, patch, post},
};
use rusqlite::{Connection, OptionalExtension, TransactionBehavior, params};
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use std::collections::{BTreeMap, HashMap, HashSet};

pub(crate) const ARTIFACT_JOB: &str = "artifact_generate";
const GENERATION_CLOSED: &str = "作品生成任务已取消或结束，未发布新版本";
/// R4-T12. The evidence header between the plan block and the rendered
/// excerpts. Its bytes are part of the plan budget, so the plan accounts for
/// exactly what leaves the core.
const EVIDENCE_HEADER: &str = "\n本次证据：\n";
const REPORT_INSTRUCTIONS: &str = "请用二级标题（## 小节标题）组织内容，每个关键事实后使用 [n] 标明对应证据编号，不要编造未提供的编号。严格按下方写作计划分节；资料之间若有不同结论，先解释差异；证据以外的资料按未读处理。除正文外，在全部小节之后追加一个 ```json 代码块，格式为 {\"sections\":[{\"heading\":\"小节标题\",\"layers\":{\"brief\":{\"text\":\"先给结论，并写明适用条件与出处\",\"condition\":\"适用条件\",\"provenance\":\"出处\"},\"core\":{\"text\":\"要比较的条件概述\",\"link\":\"证据到结论的因果联系\",\"rows\":[{\"label\":\"条件或证据\",\"value\":\"记录值\",\"quote\":\"逐字摘录本节正文中的原句\"}]},\"deep\":{\"text\":\"机制概述\",\"mechanism\":\"机制\",\"counterexample\":\"反例\",\"changedAssumption\":\"改动一个假设并提出需要补充的对照\",\"prompt\":\"请读者自主解释或迁移的问题\"}}}]}。每层只写解释与理解任务，不新增未引用的事实；rows 最多 4 行，quote 必须逐字来自本节正文；每个字段不超过 300 字。";

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub(crate) struct ArtifactSection {
    pub id: String,
    pub heading: String,
    pub body: String,
    #[serde(default)]
    pub edited_by_user: bool,
    #[serde(default)]
    pub status: String,
    #[serde(default)]
    pub evidence_ids: Vec<String>,
    /// R3-T19: optional per-layer explanation produced in the same model call
    /// that writes the section (brief/core/deep). Stored in the existing
    /// `sections_json`, so older revisions stay readable without it and never
    /// pretend to have a layer description.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub layers: Option<Value>,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub(crate) struct EvidenceRow {
    pub evidence_id: String,
    pub section_id: String,
    pub label: usize,
    pub kind: String,
    pub source_id: Option<String>,
    pub source_version_id: Option<String>,
    /// The carried source-level parse hash (bundle v21). A version row ID names
    /// a parse in one workspace, so the bundle carries the parse's own hash
    /// instead and the other side rebinds it. Never stored in the database.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub source_version_hash: Option<String>,
    pub chunk_id: Option<String>,
    pub source_title: String,
    pub page: Option<i64>,
    pub content: String,
    pub content_hash: String,
}

pub(crate) fn routes() -> Router<AppState> {
    Router::new()
        .route(
            "/api/notebooks/{notebook_id}/artifacts",
            get(list_artifacts).post(generate_artifact),
        )
        .route(
            "/api/notebooks/{notebook_id}/artifacts/schedule",
            post(schedule::submit),
        )
        .route(
            "/api/notebooks/{notebook_id}/report-plans",
            post(preview_report_plan),
        )
        .route(
            "/api/notebooks/{notebook_id}/artifacts/import-markdown",
            post(import_markdown_artifact),
        )
        .route("/api/artifacts/{id}", get(artifact_detail).delete(delete_artifact))
        .route(
            "/api/artifacts/{id}/revisions/{revision_id}/dependencies",
            get(reuse::dependencies),
        )
        .route(
            "/api/notebooks/{notebook_id}/artifacts/continue",
            post(reuse::continue_artifact),
        )
        .route(
            "/api/artifacts/{id}/sections/{section_id}/regenerate",
            post(reuse::regenerate_section),
        )
        .route(
            "/api/artifacts/{id}/revisions/{revision_id}",
            get(revision_detail),
        )
        .route(
            "/api/artifacts/{id}/sections/{section_id}",
            patch(editing::edit_section),
        )
        .route("/api/artifacts/{id}/restore", post(editing::restore_revision))
        .route(
            "/api/artifacts/{id}/revisions/{revision}/evidence/{evidence_id}/resolve",
            get(resolve_evidence),
        )
        .route("/api/artifacts/{id}/export-markdown", get(exporting::export_markdown))
        .route("/api/artifacts/{id}/export-html", get(exporting::export_html))
        .route(
            "/api/artifacts/{id}/revisions/{revision_id}/export-markdown",
            get(exporting::export_markdown_revision),
        )
        .route(
            "/api/artifacts/{id}/revisions/{revision_id}/export-html",
            get(exporting::export_html_revision),
        )
        // R4-T13: one revision projected as a layered reading page (ArticleSpec/v1).
        .route("/api/artifacts/{id}/article", get(article_head))
        .route(
            "/api/artifacts/{id}/revisions/{revision_id}/article",
            get(article_revision),
        )
        .route("/api/artifacts/{id}/article-export", get(article_export_head))
        .route(
            "/api/artifacts/{id}/revisions/{revision_id}/article-export",
            get(article_export_revision),
        )
        .route(
            "/api/artifacts/{id}/revisions/{revision_id}/article/preview",
            post(article_preview),
        )
        // R4-T17: the trusted author corpus and the explicit edit intents. The
        // routes live here because this module already owns the artifact paths;
        // the logic is in `personalization::authorship`.
        .route(
            "/api/notebooks/{notebook_id}/writing-samples",
            get(authorship::list_samples).post(authorship::submit_sample),
        )
        .route(
            "/api/notebooks/{notebook_id}/writing-samples/{sample_id}",
            delete(authorship::remove_sample),
        )
        .route(
            "/api/notebooks/{notebook_id}/edit-signals",
            post(authorship::submit_signal),
        )
        .route(
            "/api/notebooks/{notebook_id}/edit-signals/{signal_id}/exclude",
            post(authorship::exclude_signal),
        )
}

pub(crate) fn migrate(tx: &Connection) -> Result<()> {
    tx.execute_batch(
        "CREATE TABLE IF NOT EXISTS artifacts(
            id TEXT PRIMARY KEY,
            notebook_id TEXT NOT NULL REFERENCES notebooks(id) ON DELETE CASCADE,
            kind TEXT NOT NULL CHECK(kind IN ('report','study_guide','faq')),
            title TEXT NOT NULL,
            current_revision_id TEXT,
            created_at TEXT NOT NULL,
            updated_at TEXT NOT NULL
         );
         CREATE INDEX IF NOT EXISTS idx_artifacts_notebook
            ON artifacts(notebook_id, updated_at DESC);
         CREATE TABLE IF NOT EXISTS artifact_revisions(
            id TEXT PRIMARY KEY,
            artifact_id TEXT NOT NULL REFERENCES artifacts(id) ON DELETE CASCADE,
            revision_number INTEGER NOT NULL,
            parent_revision_id TEXT REFERENCES artifact_revisions(id) ON DELETE SET NULL,
            origin TEXT NOT NULL CHECK(origin IN ('generated','manual_edit','restored','imported_markdown')),
            template_id TEXT,
            template_prompt_hash TEXT,
            provider_id TEXT,
            model_name TEXT,
            job_id TEXT REFERENCES jobs(id) ON DELETE SET NULL,
            scope_snapshot TEXT NOT NULL,
            title TEXT NOT NULL,
            sections_json TEXT NOT NULL,
            created_at TEXT NOT NULL,
            UNIQUE(artifact_id, revision_number)
         );
         CREATE INDEX IF NOT EXISTS idx_artifact_revisions_artifact
            ON artifact_revisions(artifact_id, revision_number DESC);
         CREATE TABLE IF NOT EXISTS artifact_evidence(
            revision_id TEXT NOT NULL REFERENCES artifact_revisions(id) ON DELETE CASCADE,
            evidence_id TEXT NOT NULL,
            artifact_id TEXT NOT NULL REFERENCES artifacts(id) ON DELETE CASCADE,
            section_id TEXT NOT NULL,
            label INTEGER NOT NULL,
            kind TEXT NOT NULL DEFAULT 'source',
            source_id TEXT,
            source_version_id TEXT,
            chunk_id TEXT,
            source_title TEXT NOT NULL,
            page INTEGER,
            content TEXT NOT NULL,
            content_hash TEXT NOT NULL,
            PRIMARY KEY(revision_id, evidence_id)
         );
         CREATE INDEX IF NOT EXISTS idx_artifact_evidence_revision
            ON artifact_evidence(revision_id, section_id, label);
         UPDATE schema_meta SET version=18;",
    )?;
    Ok(())
}

fn validate_kind(raw: Option<String>) -> Result<String> {
    let kind = raw.unwrap_or_else(|| "report".into());
    match kind.as_str() {
        "report" | "study_guide" | "faq" => Ok(kind),
        _ => Err(ApiError::validation(
            "作品类型必须为 report、study_guide 或 faq",
        )),
    }
}

fn default_title_for(kind: &str) -> &'static str {
    match kind {
        "study_guide" => "学习指南",
        "faq" => "常见问题解答",
        _ => "研究报告",
    }
}

fn default_prompt_for(kind: &str) -> &'static str {
    match kind {
        "study_guide" => "请根据所选资料生成结构化的中文学习指南，使用二级标题（## 标题）分节，至少包含：核心概念、方法与证据、关键辨析与自测题。所有事实必须在句末标注对应 [n] 引用，缺少证据时如实说明。",
        "faq" => "请根据所选资料生成结构化的常见问题解答（FAQ），每个问题单独作为一个二级标题（## 问题），下方给出简明准确的回答并在事实处标注对应 [n] 引用；资料未提及的内容不要编造。",
        _ => "请根据所选资料生成结构化的中文研究报告，使用二级标题（## 标题）分节，包括研究背景与问题、核心结论与证据、方法与局限。所有事实标注对应 [n] 引用，区分原文事实与推断。",
    }
}

fn parse_evidence_markers(markdown: &str) -> Vec<HashMap<String, String>> {
    let mut results = Vec::new();
    for line in markdown.replace("\r\n", "\n").lines() {
        let trimmed = line.trim();
        let Some(inner) = trimmed
            .strip_prefix("<!-- artifact:evidence ")
            .and_then(|s| s.strip_suffix("-->"))
        else {
            continue;
        };
        let mut map = HashMap::new();
        let mut rest = inner.trim();
        while !rest.is_empty() {
            let Some(eq) = rest.find("=\"") else { break };
            let key = rest[..eq].trim().to_owned();
            rest = &rest[eq + 2..];
            let Some(end) = rest.find('"') else { break };
            let val = rest[..end].to_owned();
            map.insert(key, val);
            rest = rest[end + 1..].trim_start();
        }
        if !map.is_empty() {
            results.push(map);
        }
    }
    results
}

/// Legacy `[n] title，第 N 页` entries, read only from the bibliography region
/// that `section_parser` separated from the body.
fn parse_legacy_references(lines: &[String]) -> HashMap<usize, (String, Option<i64>)> {
    let mut refs = HashMap::new();
    for line in lines {
        let trimmed = line.trim();
        let cleaned = trimmed.trim_start_matches("- ").trim();
        if let Some(rest) = cleaned.strip_prefix('[')
            && let Some(close) = rest.find(']')
            && let Ok(label) = rest[..close].trim().parse::<usize>()
        {
            let tail = rest[close + 1..].trim();
            if tail.is_empty() {
                continue;
            }
            // Optional "，第 N 页" suffix.
            let (title, page) = if let Some(idx) = tail.rfind("，第 ") {
                let page_part = tail[idx + "，第 ".len()..].trim().trim_end_matches(" 页").trim();
                if let Ok(p) = page_part.parse::<i64>() {
                    (tail[..idx].trim().to_owned(), Some(p))
                } else {
                    (tail.to_owned(), None)
                }
            } else {
                (tail.to_owned(), None)
            };
            refs.insert(label, (title, page));
        }
    }
    refs
}

pub(super) fn extract_bracket_labels(text: &str) -> Vec<usize> {
    let bytes = text.as_bytes();
    let mut i = 0;
    let mut seen = HashSet::new();
    let mut labels = Vec::new();
    while i < bytes.len() {
        if bytes[i] == b'[' {
            let start = i + 1;
            let mut end = start;
            while end < bytes.len() && bytes[end].is_ascii_digit() {
                end += 1;
            }
            if end > start && end < bytes.len() && bytes[end] == b']' {
                if let Ok(n) = text[start..end].parse::<usize>()
                    && n > 0
                    && seen.insert(n)
                {
                    labels.push(n);
                }
                i = end + 1;
                continue;
            }
        }
        i += 1;
    }
    labels
}

pub(super) fn load_revision_evidence(db: &Connection, revision_id: &str) -> Result<Vec<EvidenceRow>> {
    let mut stmt = db.prepare(
        "SELECT evidence_id, section_id, label, kind, source_id, source_version_id, chunk_id, source_title, page, content, content_hash
         FROM artifact_evidence WHERE revision_id=?1 ORDER BY section_id, label, evidence_id",
    )?;
    let rows = stmt
        .query_map([revision_id], |r| {
            Ok(EvidenceRow {
                evidence_id: r.get(0)?,
                section_id: r.get(1)?,
                label: r.get::<_, i64>(2)? as usize,
                kind: r.get(3)?,
                source_id: r.get(4)?,
                source_version_id: r.get(5)?,
                source_version_hash: None,
                chunk_id: r.get(6)?,
                source_title: r.get(7)?,
                page: r.get(8)?,
                content: r.get(9)?,
                content_hash: r.get(10)?,
            })
        })?
        .collect::<std::result::Result<Vec<_>, _>>()?;
    Ok(rows)
}

pub(super) fn insert_evidence_rows(
    db: &Connection,
    artifact_id: &str,
    revision_id: &str,
    rows: &[EvidenceRow],
) -> Result<()> {
    let mut stmt = db.prepare(
        "INSERT INTO artifact_evidence(revision_id, evidence_id, artifact_id, section_id, label, kind, source_id, source_version_id, chunk_id, source_title, page, content, content_hash)
         VALUES(?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12, ?13)",
    )?;
    for row in rows {
        stmt.execute(params![
            revision_id,
            row.evidence_id,
            artifact_id,
            row.section_id,
            row.label as i64,
            row.kind,
            row.source_id,
            row.source_version_id,
            row.chunk_id,
            row.source_title,
            row.page,
            row.content,
            row.content_hash,
        ])?;
    }
    Ok(())
}

pub(crate) fn list_for_notebook(db: &Connection, notebook_id: &str) -> Result<Vec<Value>> {
    let mut stmt = db.prepare(
        "SELECT a.id, a.notebook_id, a.kind, a.title, a.current_revision_id, a.created_at, a.updated_at,
                r.revision_number, r.origin, r.sections_json,
                (SELECT COUNT(*) FROM artifact_evidence e WHERE e.revision_id = a.current_revision_id)
         FROM artifacts a
         LEFT JOIN artifact_revisions r ON r.id = a.current_revision_id
         WHERE a.notebook_id=?1
         ORDER BY a.updated_at DESC, a.rowid DESC",
    )?;
    let rows = stmt
        .query_map([notebook_id], |r| {
            let sections_json: Option<String> = r.get(9)?;
            let section_count = sections_json
                .and_then(|s| serde_json::from_str::<Vec<ArtifactSection>>(&s).ok())
                .map(|v| v.len())
                .unwrap_or(0);
            Ok(json!({
                "id": r.get::<_, String>(0)?,
                "notebook_id": r.get::<_, String>(1)?,
                "kind": r.get::<_, String>(2)?,
                "title": r.get::<_, String>(3)?,
                "current_revision_id": r.get::<_, Option<String>>(4)?,
                "created_at": r.get::<_, String>(5)?,
                "updated_at": r.get::<_, String>(6)?,
                "revision_number": r.get::<_, Option<i64>>(7)?.unwrap_or(0),
                "origin": r.get::<_, Option<String>>(8)?.unwrap_or_else(|| "generated".into()),
                "section_count": section_count,
                "evidence_count": r.get::<_, i64>(10)?,
            }))
        })?
        .collect::<std::result::Result<Vec<_>, _>>()?;
    Ok(rows)
}

pub(crate) fn load_artifact_detail(
    db: &Connection,
    artifact_id: &str,
    requested_revision_id: Option<&str>,
) -> Result<Value> {
    let artifact = db
        .query_row(
            "SELECT id, notebook_id, kind, title, current_revision_id, created_at, updated_at
             FROM artifacts WHERE id=?1",
            [artifact_id],
            |r| {
                Ok(json!({
                    "id": r.get::<_, String>(0)?,
                    "notebook_id": r.get::<_, String>(1)?,
                    "kind": r.get::<_, String>(2)?,
                    "title": r.get::<_, String>(3)?,
                    "current_revision_id": r.get::<_, Option<String>>(4)?,
                    "created_at": r.get::<_, String>(5)?,
                    "updated_at": r.get::<_, String>(6)?,
                }))
            },
        )
        .optional()?
        .ok_or_else(|| ApiError::missing("作品"))?;

    let target_rev_id = requested_revision_id
        .map(str::to_owned)
        .or_else(|| artifact["current_revision_id"].as_str().map(str::to_owned))
        .ok_or_else(|| ApiError::missing("作品版本"))?;

    let rev = db
        .query_row(
            "SELECT id, artifact_id, revision_number, parent_revision_id, origin, template_id, template_prompt_hash, provider_id, model_name, job_id, scope_snapshot, title, sections_json, created_at
             FROM artifact_revisions WHERE id=?1 AND artifact_id=?2",
            params![target_rev_id, artifact_id],
            |r| {
                let scope_snapshot: Value = serde_json::from_str(&r.get::<_, String>(10)?).unwrap_or_else(|_| json!({}));
                let sections: Vec<ArtifactSection> = serde_json::from_str(&r.get::<_, String>(12)?).unwrap_or_default();
                Ok((
                    json!({
                        "id": r.get::<_, String>(0)?,
                        "artifact_id": r.get::<_, String>(1)?,
                        "revision_number": r.get::<_, i64>(2)?,
                        "parent_revision_id": r.get::<_, Option<String>>(3)?,
                        "origin": r.get::<_, String>(4)?,
                        "template_id": r.get::<_, Option<String>>(5)?,
                        "template_prompt_hash": r.get::<_, Option<String>>(6)?,
                        "provider_id": r.get::<_, Option<String>>(7)?,
                        "model_name": r.get::<_, Option<String>>(8)?,
                        "job_id": r.get::<_, Option<String>>(9)?,
                        "scope_snapshot": scope_snapshot,
                        "title": r.get::<_, String>(11)?,
                        "created_at": r.get::<_, String>(13)?,
                    }),
                    sections,
                ))
            },
        )
        .optional()?
        .ok_or_else(|| ApiError::missing("作品版本"))?;

    let evidence_rows = load_revision_evidence(db, &target_rev_id)?;
    let evidence_by_id: HashMap<&str, &EvidenceRow> = evidence_rows
        .iter()
        .map(|row| (row.evidence_id.as_str(), row))
        .collect();

    // R4-T17: the per-segment authorship projection, computed from the stored
    // revisions and edit signals. It never stores text and never rewrites a
    // revision; the section projection below is filtered from the same value.
    let authorship_view = authorship::artifact_authorship(db, artifact_id, &target_rev_id)?;

    let sections_with_evidence = rev
        .1
        .iter()
        .map(|sec| {
            let evs = sec
                .evidence_ids
                .iter()
                .filter_map(|eid| evidence_by_id.get(eid.as_str()).copied())
                .collect::<Vec<_>>();
            let claim_evidence = evs
                .iter()
                .map(|row| ClaimEvidence {
                    label: row.label,
                    source_title: &row.source_title,
                    content: &row.content,
                })
                .collect::<Vec<_>>();
            // Claim checks are recomputed on read. Nothing is written back to
            // the revision: an older revision that never stored this view stays
            // readable, but a contradicted number can no longer show a trusted
            // badge just because its `[n]` resolves.
            let claim_checks = claim_gate::gate_section(&sec.id, &sec.body, &claim_evidence);
            let status = if sec.status == "supported"
                && claim_checks.iter().any(|check| !check.trusted())
            {
                "needs_review"
            } else {
                sec.status.as_str()
            };
            json!({
                "id": sec.id,
                "heading": sec.heading,
                "body": sec.body,
                "edited_by_user": sec.edited_by_user,
                "status": status,
                "evidence_ids": sec.evidence_ids,
                "evidence": evs,
                "claim_checks": claim_checks,
                "authorship": authorship::section_authorship(&authorship_view, &sec.id, &sec.body),
                "layers": sec.layers,
            })
        })
        .collect::<Vec<_>>();

    let mut rev_stmt = db.prepare(
        "SELECT id, revision_number, parent_revision_id, origin, title, model_name, created_at
         FROM artifact_revisions WHERE artifact_id=?1 ORDER BY revision_number DESC",
    )?;
    let revisions = rev_stmt
        .query_map([artifact_id], |r| {
            Ok(json!({
                "id": r.get::<_, String>(0)?,
                "revision_number": r.get::<_, i64>(1)?,
                "parent_revision_id": r.get::<_, Option<String>>(2)?,
                "origin": r.get::<_, String>(3)?,
                "title": r.get::<_, String>(4)?,
                "model_name": r.get::<_, Option<String>>(5)?,
                "created_at": r.get::<_, String>(6)?,
            }))
        })?
        .collect::<std::result::Result<Vec<_>, _>>()?;

    let section_bodies = rev.1.iter().map(|sec| sec.body.as_str()).collect::<Vec<_>>();
    let all_claim_evidence = evidence_rows
        .iter()
        .map(|row| ClaimEvidence {
            label: row.label,
            source_title: &row.source_title,
            content: &row.content,
        })
        .collect::<Vec<_>>();
    let missing_limits = claim_gate::missing_limits(&section_bodies, &all_claim_evidence);

    // R4-T12. The stored plan is a snapshot, not a recomputation: the outline,
    // the coverage and the note quotes stay exactly what was generated from.
    // The note states are the one thing read live, so an edited or deleted
    // annotation is visible instead of silently passing as current.
    let mut plan_value = rev.0["scope_snapshot"].get("plan").cloned();
    if let Some(plan) = plan_value.as_mut()
        && let Some(notebook_id) = artifact["notebook_id"].as_str()
    {
        plan::annotate_note_state(db, notebook_id, plan);
    }
    let coverage = plan_value
        .as_ref()
        .map(|plan| plan["coverage"].clone())
        .unwrap_or(Value::Null);

    Ok(json!({
        "artifact": artifact,
        "revision": rev.0,
        "authorship": authorship_view,
        "sections": sections_with_evidence,
        "evidence": evidence_rows,
        "missing_limits": missing_limits,
        "plan": plan_value,
        "style_plan": rev.0["scope_snapshot"].get("style").cloned(),
        "coverage": coverage,
        "revisions": revisions,
    }))
}

async fn list_artifacts(
    State(state): State<AppState>,
    Path(notebook_id): Path<String>,
) -> Result<Json<Value>> {
    let items = state
        .db_read(move |db| {
            store::notebook(db, &notebook_id)?;
            list_for_notebook(db, &notebook_id)
        })
        .await?;
    Ok(Json(json!(items)))
}

async fn artifact_detail(
    State(state): State<AppState>,
    Path(artifact_id): Path<String>,
) -> Result<Json<Value>> {
    Ok(Json(
        state
            .db_read(move |db| load_artifact_detail(db, &artifact_id, None))
            .await?,
    ))
}

async fn revision_detail(
    State(state): State<AppState>,
    Path((artifact_id, revision_id)): Path<(String, String)>,
) -> Result<Json<Value>> {
    Ok(Json(
        state
            .db_read(move |db| load_artifact_detail(db, &artifact_id, Some(&revision_id)))
            .await?,
    ))
}

#[derive(Clone, Serialize, Deserialize)]
struct GenerateOptions {
    kind: String,
    title: Option<String>,
    transformation_id: Option<String>,
    provider_id: Option<String>,
    artifact_id: Option<String>,
    source_ids: Option<Vec<String>>,
    /// R4-T12. The report plan inputs. Older scheduled recipes deserialize with
    /// these absent and keep their previous defaults.
    #[serde(default)]
    purpose: Option<String>,
    #[serde(default)]
    depth: Option<String>,
    #[serde(default)]
    reader: Option<String>,
    #[serde(default)]
    question: Option<String>,
    #[serde(default)]
    note_ids: Option<Vec<String>>,
    #[serde(default)]
    plan_digest: Option<String>,
    /// R4-T18. An explicit genre overrides the purpose-derived default so a
    /// generation applies the style rules the author confirmed for that genre.
    #[serde(default)]
    style_genre: Option<String>,
}

impl GenerateOptions {
    fn parse(body: &Value) -> Result<Self> {
        let text = |key, max| {
            Ok::<_, ApiError>(
                optional_text(body, key, max)?
                    .map(|text| text.trim().to_owned())
                    .filter(|text| !text.is_empty()),
            )
        };
        Ok(Self {
            kind: validate_kind(optional_text(body, "kind", 40)?)?,
            title: text("title", 200)?,
            transformation_id: text("transformation_id", 100)?,
            provider_id: text("provider_id", 100)?,
            artifact_id: text("artifact_id", 100)?,
            source_ids: source_selection(body)?,
            purpose: text("purpose", 20)?,
            depth: text("depth", 20)?,
            reader: text("reader", 40)?,
            question: text("question", 500)?,
            note_ids: evidence::note_selection(body)?,
            plan_digest: text("plan_digest", 64)?,
            style_genre: text("style_genre", 40)?,
        })
    }
}

struct PreparedGeneration {
    notebook_id: String,
    options: GenerateOptions,
    template: Option<transformations::Transformation>,
    effective_title: String,
    base_revision_id: Option<String>,
    /// The static prompt head (transformations prompt plus instructions). The
    /// plan block and the evidence are appended at generation time, once the
    /// provider window is known.
    prompt: String,
    template_prompt_hash: String,
    /// Every source chunk in scope: the staleness check and the scheduled pin
    /// digest cover the whole scope, not only what one tier sent.
    chunks: Vec<retrieval::Chunk>,
    /// The deterministic plan skeleton. Evidence selection and the byte budget
    /// are filled in by `plan.select` before any provider call.
    plan: plan::Plan,
    scope_chunk_ids: Vec<String>,
    versions: HashMap<String, String>,
    scope_snapshot: Value,
}

fn read_generation(
    db: &Connection,
    notebook_id: String,
    options: GenerateOptions,
    use_default_template: bool,
) -> Result<PreparedGeneration> {
    store::notebook(db, &notebook_id)?;
    let base_revision_id = if let Some(aid) = &options.artifact_id {
        let (owner, revision): (String, Option<String>) = db
            .query_row(
                "SELECT notebook_id, current_revision_id FROM artifacts WHERE id=?1",
                [aid],
                |row| Ok((row.get(0)?, row.get(1)?)),
            )
            .optional()?
            .ok_or_else(|| ApiError::missing("作品"))?;
        if owner != notebook_id {
            return Err(ApiError::validation("作品不属于当前笔记本"));
        }
        revision
    } else {
        None
    };
    let purpose = plan::Purpose::parse(options.purpose.as_deref())?;
    let depth = plan::Depth::parse(options.depth.as_deref())?;
    let question = options
        .question
        .clone()
        .or_else(|| options.title.clone())
        .unwrap_or_else(|| default_title_for(&options.kind).to_owned());
    // The plan reads the scope itself so an unparseable source is still named
    // in coverage, and so a report can carry the reader's own notes.
    let plan = plan::build(
        db,
        &notebook_id,
        &options.kind,
        &question,
        options.source_ids.as_deref(),
        options.note_ids.as_deref(),
        purpose,
        depth,
        options.reader.as_deref(),
    )?;
    let chunks = plan.scope.all_source_chunks();
    if chunks.is_empty() {
        return Err(ApiError::validation(
            "当前范围没有可用资料片段，请先添加或勾选资料",
        ));
    }
    // R4-T12: a report no longer defaults to the `摘要` template. The default
    // summary was one of the gaps this ticket closes; only an explicit
    // transformation may replace the systematic report prompt.
    let default_template = match options.kind.as_str() {
        "study_guide" => Some("学习指南"),
        _ => None,
    };
    let template = match (
        options.transformation_id.as_deref(),
        use_default_template,
        default_template,
    ) {
        (Some(id), _, _) => Some(transformations::load(db, id)?),
        (None, true, Some(name)) => db
            .query_row(
                "SELECT id FROM transformations WHERE name=?1 LIMIT 1",
                [name],
                |row| row.get::<_, String>(0),
            )
            .optional()?
            .map(|id| transformations::load(db, &id))
            .transpose()?,
        _ => None,
    };
    let effective_title = options
        .title
        .clone()
        .or_else(|| template.as_ref().map(|template| template.title.clone()))
        .unwrap_or_else(|| default_title_for(&options.kind).to_owned());
    let default_prompt =
        store::get_setting(db, transformations::DEFAULT_PROMPT_KEY)?.unwrap_or_default();
    let template_prompt = template
        .as_ref()
        .map(|template| template.prompt.as_str())
        .unwrap_or_else(|| default_prompt_for(&options.kind));
    let effective_prompt = transformations::compose_prompt(&default_prompt, template_prompt);
    let template_prompt_hash = retrieval::hash(&effective_prompt);
    let mut prompt = instructions_for(&effective_prompt);
    // R4-T18: the genre style plan is applied through this same template
    // composition path. It is rules-only (never raw sample text), bounded to
    // three rules, and stored with the revision so the user can see what was
    // applied and why. No active rule means the prompt is byte-identical to
    // the pre-style one.
    let style_genre = options
        .style_genre
        .clone()
        .unwrap_or_else(|| style::genre_for_purpose(options.purpose.as_deref()));
    let mut style_plan = None;
    if let Some((block, plan)) = style::generation_plan(db, &notebook_id, &style_genre)? {
        prompt.push('\n');
        prompt.push_str(&block);
        prompt.push('\n');
        style_plan = Some(plan);
    }
    let versions = store::current_versions(db)?;
    let mut scope_snapshot = json!({
        "notebook_id": notebook_id,
        "source_ids": chunks.iter().map(|c| c.source_id.clone()).collect::<std::collections::BTreeSet<_>>().into_iter().collect::<Vec<_>>(),
        "chunk_ids": chunks.iter().map(|c| c.id.clone()).collect::<Vec<_>>(),
        "note_ids": plan.scope.notes.iter().map(|note| note.id.clone()).collect::<Vec<_>>(),
        "source_versions": chunks.iter()
            .filter_map(|c| versions.get(&c.source_id).map(|v| (c.source_id.clone(), v.clone())))
            .collect::<BTreeMap<_, _>>(),
    });
    let scope_chunk_ids = chunks.iter().map(|chunk| chunk.id.clone()).collect::<Vec<_>>();
    if let Some(plan) = style_plan {
        scope_snapshot["style"] = plan;
    }
    Ok(PreparedGeneration {
        notebook_id,
        options,
        template,
        effective_title,
        base_revision_id,
        prompt,
        template_prompt_hash,
        chunks,
        plan,
        scope_chunk_ids,
        versions,
        scope_snapshot,
    })
}

async fn generation_provider(
    state: &AppState,
    prepared: &PreparedGeneration,
) -> Result<providers::ProviderSnapshot> {
    let provider_id = prepared.options.provider_id.clone();
    if let Some(template) = &prepared.template {
        template.model(state, provider_id).await
    } else {
        providers::snapshot(state, provider_id).await
    }
}

fn journal_generation(db: &Connection, job_id: &str, input_digest: &str) -> Result<String> {
    if let Some(step) = job_steps::begin_step(
        db,
        job_id,
        "collect_scope",
        job_steps::StepKind::LocalDeterministic,
        input_digest,
        None,
    )? {
        job_steps::complete_step(
            db,
            &step,
            job_id,
            "collect_scope",
            &json!({ "scope_digest": input_digest }),
        )?;
    }
    job_steps::begin_step(
        db,
        job_id,
        "generate_sections",
        job_steps::StepKind::RemoteUnknown,
        input_digest,
        None,
    )?
    .ok_or_else(|| ApiError::internal("未能登记作品生成步骤"))
}

mod submission;
use submission::generate_artifact;

async fn generate_and_publish(
    state: &AppState,
    mut prepared: PreparedGeneration,
    provider: providers::ProviderSnapshot,
    job_id: String,
    remote_step_id: String,
    scheduled_pin: Option<schedule::Pin>,
) -> Result<Value> {
    let scheduled = scheduled_pin.is_some();
    // R4-T12: the plan is materialized before any provider call. The tier caps
    // the request, the confirmed digest guards the previewed outline, and the
    // evidence section is rendered exactly as `select` charged it.
    let window = context_plan::window(
        provider["source_chat_context_tokens"].as_u64(),
        provider["kind"].as_str().unwrap_or_default(),
    );
    let plan_block = prepared.plan.prompt_block();
    let fixed =
        crate::notebook_chat::SYSTEM.len() + prepared.prompt.len() + EVIDENCE_HEADER.len();
    if let Err(error) = prepared.plan.select(window, fixed) {
        return Err(fail_artifact_job(
            state,
            &job_id,
            &remote_step_id,
            error,
            GenerationFailure::Provider,
        )
        .await);
    }
    if let Err(error) = prepared.plan.check_digest(prepared.options.plan_digest.as_deref()) {
        return Err(fail_artifact_job(
            state,
            &job_id,
            &remote_step_id,
            error,
            GenerationFailure::Provider,
        )
        .await);
    }
    let context = prepared.plan.context();
    let prompt = format!(
        "{}{}{}{}",
        prepared.prompt, plan_block, EVIDENCE_HEADER, context
    );
    let sent_chunks = prepared.plan.sent_chunks();
    let output_budget = prepared.plan.budget["output_effective"]
        .as_u64()
        .unwrap_or(8192) as usize;
    let messages = [json!({"role": "user", "content": prompt})];
    let request = crate::usage_ledger::track(
        &job_id,
        providers::source_chat(
            state,
            &provider,
            crate::notebook_chat::SYSTEM,
            &messages,
            output_budget,
        ),
    );
    let response = if scheduled {
        tokio::select! {
            biased;
            stopped = schedule::wait_until_stopped(state, &job_id) => {
                return match stopped {
                    Ok(()) => Err(jobs::conflict(GENERATION_CLOSED)),
                    Err(error) => Err(fail_artifact_job(state, &job_id, &remote_step_id,
                        error, GenerationFailure::UnknownRemote).await),
                };
            }
            result = request => result,
        }
    } else {
        request.await
    };
    drop(messages);
    let answer = match response {
        Ok((answer, _usage)) => answer,
        Err(error) => {
            let stage = if scheduled && schedule::uncertain_provider_result(&error) {
                GenerationFailure::UnknownRemote
            } else {
                GenerationFailure::Provider
            };
            return Err(fail_artifact_job(state, &job_id, &remote_step_id, error, stage).await);
        }
    };
    let (sections, evidence_rows) = match parse_generated(
        &answer,
        &sent_chunks,
        &prepared.versions,
        &prepared.effective_title,
    ) {
        Ok(content) => content,
        Err(error) => {
            return Err(fail_artifact_job(
                state,
                &job_id,
                &remote_step_id,
                error,
                GenerationFailure::Provider,
            )
            .await);
        }
    };
    let section_tuples: Vec<(String, String, String)> = sections
        .iter()
        .map(|section| {
            (
                section.id.clone(),
                section.heading.clone(),
                section.body.clone(),
            )
        })
        .collect();
    // The user-facing check: which confirmed outline items the written
    // sections actually addressed, and which stayed open.
    let follow = prepared.plan.follow_sections(&section_tuples);
    prepared.plan.follow = Some(follow);

    // Serialize cancellation against publishing the revision and completing the job.
    let PreparedGeneration {
        notebook_id,
        options,
        template,
        effective_title,
        base_revision_id,
        template_prompt_hash,
        chunks: _,
        plan: prepared_plan,
        scope_chunk_ids,
        scope_snapshot,
        ..
    } = prepared;
    let mut scope_snapshot = scope_snapshot;
    scope_snapshot["plan"] = prepared_plan.to_json();
    let GenerateOptions {
        kind,
        artifact_id: existing_artifact_id,
        source_ids: selection,
        ..
    } = options;
    let resolved_provider_id = provider["id"].as_str().map(str::to_owned);
    let resolved_model_name = provider["chat_model"].as_str().map(str::to_owned);
    let template_id_owned = template.map(|template| template.id);
    let jid_publish = job_id.clone();
    let sid_publish = remote_step_id.clone();
    let detail = state
        .db(move |db| {
            let tx = db.transaction_with_behavior(TransactionBehavior::Immediate)?;
            if !job_steps::complete_step(
                &tx,
                &sid_publish,
                &jid_publish,
                "generate_sections",
                &json!({ "sections": sections.len(), "evidence": evidence_rows.len() }),
            )? {
                return Err(jobs::conflict(GENERATION_CLOSED));
            }
            if let Some(pin) = scheduled_pin {
                pin.verify_inputs(&tx, &notebook_id)?;
            } else {
                let current = store::scoped_chunks(&tx, &notebook_id, selection.as_deref())?;
                let current_ids = current.iter().map(|chunk| chunk.id.as_str()).collect::<HashSet<_>>();
                if scope_chunk_ids.iter().any(|id| !current_ids.contains(id.as_str())) {
                    return Err(ApiError::validation(
                        "生成期间资料范围改变，未发布新版本，已有作品保持不变",
                    ));
                }
            }
            // An edited or deleted note must not silently change the plan the
            // person confirmed: the stamp is re-checked in the publishing
            // transaction, exactly like a source edit.
            plan::verify_notes(&tx, &notebook_id, &scope_snapshot["plan"])?;
            let ts = now();
            let (artifact_id, next_rev_number, parent_rev) = if let Some(aid) = existing_artifact_id
            {
                let (cur_rev, max_num): (Option<String>, i64) = tx.query_row(
                    "SELECT a.current_revision_id, COALESCE((SELECT MAX(revision_number) FROM artifact_revisions WHERE artifact_id=a.id), 0)
                     FROM artifacts a WHERE a.id=?1 AND a.notebook_id=?2",
                    params![aid, notebook_id],
                    |r| Ok((r.get(0)?, r.get(1)?)),
                )?;
                if cur_rev != base_revision_id {
                    return Err(jobs::conflict("生成期间作品已有新修订，未覆盖当前版本，请刷新后重试"));
                }
                (aid, max_num + 1, cur_rev)
            } else {
                let aid = id();
                tx.execute(
                    "INSERT INTO artifacts(id, notebook_id, kind, title, current_revision_id, created_at, updated_at)
                     VALUES(?1, ?2, ?3, ?4, NULL, ?5, ?5)",
                    params![aid, notebook_id, kind, effective_title, ts],
                )?;
                (aid, 1, None)
            };

            let rev_id = id();
            tx.execute(
                "INSERT INTO artifact_revisions(id, artifact_id, revision_number, parent_revision_id, origin, template_id, template_prompt_hash, provider_id, model_name, job_id, scope_snapshot, title, sections_json, created_at)
                 VALUES(?1, ?2, ?3, ?4, 'generated', ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12, ?13)",
                params![
                    rev_id,
                    artifact_id,
                    next_rev_number,
                    parent_rev,
                    template_id_owned,
                    template_prompt_hash,
                    resolved_provider_id,
                    resolved_model_name,
                    jid_publish,
                    scope_snapshot.to_string(),
                    effective_title,
                    serde_json::to_string(&sections)?,
                    ts
                ],
            )?;
            insert_evidence_rows(&tx, &artifact_id, &rev_id, &evidence_rows)?;
            tx.execute(
                "UPDATE artifacts SET title=?1, current_revision_id=?2, updated_at=?3 WHERE id=?4",
                params![effective_title, rev_id, ts, artifact_id],
            )?;
            let pub_result = json!({ "artifact_id": artifact_id, "revision_id": rev_id, "revision_number": next_rev_number });
            if tx.execute(
                "UPDATE jobs SET status='completed', phase='done', progress_done=2, progress_total=2, result=?1, updated_at=?2
                 WHERE id=?3 AND status='running' AND result IS NULL",
                params![pub_result.to_string(), ts, jid_publish],
            )? != 1 {
                return Err(jobs::conflict(GENERATION_CLOSED));
            }
            job_steps::emit_event(&tx, &jid_publish, None, "job_completed", &pub_result)?;
            let detail = load_artifact_detail(&tx, &artifact_id, Some(&rev_id))?;
            tx.commit()?;
            Ok(detail)
        })
        .await;

    match detail {
        Ok(value) => Ok(value),
        Err(error) => {
            let stage = if scheduled {
                GenerationFailure::Publish
            } else {
                GenerationFailure::Provider
            };
            Err(fail_artifact_job(state, &job_id, &remote_step_id, error, stage).await)
        }
    }
}

/// The static head of the generation prompt, before the writing plan and the
/// evidence. Kept in one place so the preview endpoint and the generation path
/// estimate the same bytes for the same options.
fn instructions_for(effective_prompt: &str) -> String {
    format!("{effective_prompt}\n\n{REPORT_INSTRUCTIONS}\n")
}

/// R4-T12: `POST /api/notebooks/{id}/report-plans` previews the deterministic
/// plan only. It spends no model call; confirming the returned `digest` on the
/// artifact request proves the generation uses this exact outline. An edited
/// source or note changes the digest and the confirmation is refused.
async fn preview_report_plan(
    State(state): State<AppState>,
    Path(notebook_id): Path<String>,
    Json(body): Json<Value>,
) -> Result<Json<Value>> {
    let kind = validate_kind(optional_text(&body, "kind", 40)?)?;
    if kind != "report" {
        return Err(ApiError::validation("证据计划目前仅用于研究报告"));
    }
    let transformation_id = optional_text(&body, "transformation_id", 100)?
        .map(|value| value.trim().to_owned())
        .filter(|value| !value.is_empty());
    let title = optional_text(&body, "title", 200)?
        .map(|value| value.trim().to_owned())
        .filter(|value| !value.is_empty());
    let question = optional_text(&body, "question", 500)?
        .map(|value| value.trim().to_owned())
        .filter(|value| !value.is_empty())
        .or_else(|| title.clone())
        .unwrap_or_else(|| default_title_for(&kind).to_owned());
    let source_ids = source_selection(&body)?;
    let note_ids = evidence::note_selection(&body)?;
    let purpose = plan::Purpose::parse(optional_text(&body, "purpose", 20)?.as_deref())?;
    let depth = plan::Depth::parse(optional_text(&body, "depth", 20)?.as_deref())?;
    let reader = optional_text(&body, "reader", 40)?
        .map(|value| value.trim().to_owned())
        .filter(|value| !value.is_empty());
    let provider_id = optional_text(&body, "provider_id", 100)?
        .map(|value| value.trim().to_owned())
        .filter(|value| !value.is_empty());
    let provider = providers::snapshot(&state, provider_id).await?;
    let window = context_plan::window(
        provider["source_chat_context_tokens"].as_u64(),
        provider["kind"].as_str().unwrap_or_default(),
    );
    let nb = notebook_id.clone();
    let head = state
        .db_read(move |db| {
            store::notebook(db, &nb)?;
            let default_prompt =
                store::get_setting(db, transformations::DEFAULT_PROMPT_KEY)?.unwrap_or_default();
            let template_prompt = match transformation_id.as_deref() {
                Some(id) => transformations::load(db, id)?.prompt,
                None => default_prompt_for("report").to_owned(),
            };
            let effective_prompt = transformations::compose_prompt(&default_prompt, &template_prompt);
            Ok(instructions_for(&effective_prompt))
        })
        .await?;
    let mut plan = state
        .db_read(move |db| {
            plan::build(
                db,
                &notebook_id,
                "report",
                &question,
                source_ids.as_deref(),
                note_ids.as_deref(),
                purpose,
                depth,
                reader.as_deref(),
            )
        })
        .await?;
    let fixed = crate::notebook_chat::SYSTEM.len() + head.len() + EVIDENCE_HEADER.len();
    plan.select(window, fixed)?;
    Ok(Json(plan.to_json()))
}

/// The model may append one fenced ```json block after the markdown carrying
/// the per-section layered explanations. It is stripped before the markdown is
/// parsed so the block can never leak into a section body or a claim check.
fn split_layers_json(answer: &str) -> (String, Value) {
    let Some(start) = answer.rfind("```json") else {
        return (answer.to_owned(), Value::Null);
    };
    let after = &answer[start + 7..];
    let Some(end) = after.find("```") else {
        return (answer.to_owned(), Value::Null);
    };
    let Ok(parsed) = serde_json::from_str::<Value>(after[..end].trim()) else {
        return (answer.to_owned(), Value::Null);
    };
    let mut markdown = String::new();
    markdown.push_str(&answer[..start]);
    markdown.push_str(&after[end + 3..]);
    (markdown.trim().to_owned(), parsed)
}

/// Layers are matched to the section by its heading; a missing or extra block
/// simply leaves that section without layers rather than inventing text.
fn layers_for_heading(parsed: &Value, heading: &str) -> Option<Value> {
    parsed["sections"]
        .as_array()?
        .iter()
        .find(|section| {
            section["heading"]
                .as_str()
                .is_some_and(|value| value.trim() == heading.trim())
        })
        .and_then(|section| section.get("layers"))
        .filter(|value| value.is_object())
        .cloned()
}

fn parse_generated(
    answer: &str,
    chunks: &[retrieval::Chunk],
    versions: &HashMap<String, String>,
    effective_title: &str,
) -> Result<(Vec<ArtifactSection>, Vec<EvidenceRow>)> {
    let (markdown, layer_document) = split_layers_json(answer);
    retrieval::parse_citation_labels(&markdown, chunks.len())?;
    if markdown.trim().is_empty() {
        return Err(ApiError::provider("模型未返回有效作品内容"));
    }
    let raw_sections = section_parser::parse_sections_from_markdown(&markdown, effective_title);
    if raw_sections.is_empty() {
        return Err(ApiError::provider("模型输出无法解析为有效章节"));
    }
    let mut sections = Vec::with_capacity(raw_sections.len());
    let mut evidence_rows = Vec::new();
    for (_maybe_id, heading, body_text) in raw_sections {
        let section_id = format!("sec-{}", id());
        let labels = retrieval::parse_citation_labels(&body_text, chunks.len())?;
        let mut evidence_ids = Vec::with_capacity(labels.len());
        for label in labels {
            let chunk = &chunks[label - 1];
            let note = evidence::is_note(chunk);
            let evidence_id = format!("ev-{}", id());
            evidence_ids.push(evidence_id.clone());
            evidence_rows.push(EvidenceRow {
                evidence_id,
                section_id: section_id.clone(),
                label,
                kind: if note { "note" } else { "source" }.into(),
                // A note has no source version and no source row; it stays a
                // named, read-only annotation snapshot instead of pretending
                // to be an external citation with a source id.
                source_id: (!note).then(|| chunk.source_id.clone()),
                source_version_id: (!note)
                    .then(|| versions.get(&chunk.source_id).cloned())
                    .flatten(),
                source_version_hash: None,
                chunk_id: (!note).then(|| chunk.id.clone()),
                source_title: chunk.source_title.clone(),
                page: chunk.page,
                content: chunk.content.clone(),
                content_hash: chunk.content_hash.clone(),
            });
        }
        let section_evidence = evidence_rows
            .iter()
            .filter(|row| row.section_id == section_id)
            .map(|row| ClaimEvidence {
                label: row.label,
                source_title: &row.source_title,
                content: &row.content,
            })
            .collect::<Vec<_>>();
        let claim_checks = claim_gate::gate_section(&section_id, &body_text, &section_evidence);
        // A resolvable [n] is necessary but not sufficient: every claim the
        // section makes with a measurement or an unconditional wording has to
        // be supported by the citation it belongs to.
        let status = if evidence_ids.is_empty() || claim_checks.iter().any(|check| !check.trusted()) {
            "needs_review"
        } else {
            "supported"
        };
        let layers = layers_for_heading(&layer_document, &heading);
        sections.push(ArtifactSection {
            id: section_id,
            heading,
            body: body_text,
            edited_by_user: false,
            status: status.into(),
            evidence_ids,
            layers,
        });
    }
    Ok((sections, evidence_rows))
}

enum GenerationFailure {
    Provider,
    UnknownRemote,
    Publish,
}

async fn fail_artifact_job(
    state: &AppState,
    job_id: &str,
    step_id: &str,
    error: ApiError,
    stage: GenerationFailure,
) -> ApiError {
    let jid = job_id.to_owned();
    let sid = step_id.to_owned();
    let msg = if matches!(stage, GenerationFailure::UnknownRemote) {
        format!("模型请求结果未知，未自动重试。{}", error.message)
    } else {
        error.message.clone()
    };
    let recorded = state
        .db(move |db| {
            let tx = db.transaction_with_behavior(TransactionBehavior::Immediate)?;
            if store::job(&tx, &jid)?["status"] != "running" {
                return Ok(false);
            }
            let (phase, remote_state) = match stage {
                GenerationFailure::Provider => {
                    job_steps::fail_step(&tx, &sid, &jid, "generate_sections", &msg)?;
                    ("provider", "none")
                }
                GenerationFailure::UnknownRemote => {
                    tx.execute(
                        "UPDATE workflow_steps SET state='unknown_remote',error=?1,updated_at=?2
                         WHERE id=?3 AND job_id=?4 AND state='running'",
                        params![msg, now(), sid, jid],
                    )?;
                    job_steps::emit_event(&tx, &jid, Some("generate_sections"), "step_unknown_remote", &json!({"step_id":sid}))?;
                    ("provider", "unknown")
                }
                GenerationFailure::Publish => {
                    job_steps::complete_step(&tx, &sid, &jid, "generate_sections", &json!({"validated":true}))?;
                    ("publish", "none")
                }
            };
            tx.execute(
                "UPDATE jobs SET status='failed',phase=?1,remote_state=?2,error=?3,updated_at=?4 WHERE id=?5 AND status='running'",
                params![phase, remote_state, msg, now(), jid],
            )?;
            job_steps::emit_event(&tx, &jid, None, "job_failed", &json!({ "phase":phase, "error": msg }))?;
            tx.commit()?;
            Ok(true)
        })
        .await;
    match recorded {
        Ok(false) => jobs::conflict(GENERATION_CLOSED),
        Ok(true) => error,
        Err(write_error) => {
            eprintln!("could not record artifact job failure: {write_error}");
            error
        }
    }
}

/// R4-T13. Query for the article projection and its pinned export. `revision_id`
/// only exists on the head routes; the pinned routes carry it in the path.
#[derive(Deserialize, Default)]
struct ArticleQuery {
    #[serde(default)]
    level: Option<String>,
    #[serde(default)]
    chart_artifact_id: Option<String>,
    #[serde(default)]
    revision_id: Option<String>,
}

fn trimmed(value: Option<String>) -> Option<String> {
    value.map(|value| value.trim().to_owned()).filter(|value| !value.is_empty())
}

fn article_filename(title: &str, revision_number: i64, level: Option<&str>) -> String {
    let safe: String = title
        .chars()
        .map(|character| if character.is_alphanumeric() || matches!(character, '-' | '_' | ' ') { character } else { '_' })
        .collect();
    let safe = safe.split_whitespace().collect::<Vec<_>>().join("_");
    let safe: String = safe.chars().take(60).collect();
    let safe = if safe.is_empty() { "article".to_owned() } else { safe };
    format!("{safe}-r{revision_number}-{}.html", level.unwrap_or("all"))
}

async fn article_head(
    State(state): State<AppState>,
    Path(artifact_id): Path<String>,
    Query(query): Query<ArticleQuery>,
) -> Result<Json<Value>> {
    article_view_for(
        state,
        artifact_id,
        trimmed(query.revision_id),
        trimmed(query.level),
        trimmed(query.chart_artifact_id),
    )
    .await
}

async fn article_revision(
    State(state): State<AppState>,
    Path((artifact_id, revision_id)): Path<(String, String)>,
    Query(query): Query<ArticleQuery>,
) -> Result<Json<Value>> {
    article_view_for(
        state,
        artifact_id,
        Some(revision_id),
        trimmed(query.level),
        trimmed(query.chart_artifact_id),
    )
    .await
}

async fn article_view_for(
    state: AppState,
    artifact_id: String,
    revision_id: Option<String>,
    level: Option<String>,
    chart_artifact_id: Option<String>,
) -> Result<Json<Value>> {
    let view = state
        .db_read(move |db| {
            let detail = load_artifact_detail(db, &artifact_id, revision_id.as_deref())?;
            crate::articles::spec::build_view(db, &detail, level.as_deref(), chart_artifact_id.as_deref())
        })
        .await?;
    Ok(Json(view))
}

async fn article_export_head(
    State(state): State<AppState>,
    Path(artifact_id): Path<String>,
    Query(query): Query<ArticleQuery>,
) -> Result<Json<Value>> {
    article_export_for(
        state,
        artifact_id,
        trimmed(query.revision_id),
        trimmed(query.level),
        trimmed(query.chart_artifact_id),
    )
    .await
}

async fn article_export_revision(
    State(state): State<AppState>,
    Path((artifact_id, revision_id)): Path<(String, String)>,
    Query(query): Query<ArticleQuery>,
) -> Result<Json<Value>> {
    article_export_for(
        state,
        artifact_id,
        Some(revision_id),
        trimmed(query.level),
        trimmed(query.chart_artifact_id),
    )
    .await
}

async fn article_export_for(
    state: AppState,
    artifact_id: String,
    revision_id: Option<String>,
    level: Option<String>,
    chart_artifact_id: Option<String>,
) -> Result<Json<Value>> {
    let result = state
        .db_read(move |db| {
            let detail = load_artifact_detail(db, &artifact_id, revision_id.as_deref())?;
            let view = crate::articles::spec::build_view(db, &detail, level.as_deref(), chart_artifact_id.as_deref())?;
            let html = crate::articles::export::render_document(&view, level.as_deref());
            let title = view["article"]["title"].as_str().unwrap_or("未命名作品");
            let revision_number = view["article"]["revision"]["number"].as_i64().unwrap_or(1);
            let claim_ids: Vec<Value> = view["article"]["claims"]
                .as_array()
                .map(|claims| claims.iter().filter_map(|claim| claim["id"].as_str().map(|id| json!(id))).collect())
                .unwrap_or_default();
            let mut evidence_ids: Vec<Value> = Vec::new();
            if let Some(anchors) = view["anchors"].as_array() {
                for anchor in anchors {
                    if let Some(id) = anchor["evidenceId"].as_str()
                        && !evidence_ids.iter().any(|value| value.as_str() == Some(id))
                    {
                        evidence_ids.push(json!(id));
                    }
                }
            }
            Ok(json!({
                "artifact_id": view["artifact_id"],
                "revision_id": view["revision_id"],
                "revision_number": revision_number,
                "title": title,
                "level": level,
                "filename": article_filename(title, revision_number, level.as_deref()),
                "media_type": "text/html;charset=utf-8",
                "html": html,
                "spec_digest": view["validation"]["spec_digest"],
                "claim_ids": claim_ids,
                "evidence_ids": evidence_ids,
            }))
        })
        .await?;
    Ok(Json(result))
}

/// R4-T13: the restricted preview. A caller submits draft claims/components;
/// they are validated against this revision, unknown components degrade to
/// their static fallback text, orphan claims and missing caveats are refused,
/// and the returned HTML comes from the same static renderer as the export.
/// Nothing is written to the database and no provider is called.
async fn article_preview(
    State(state): State<AppState>,
    Path((artifact_id, revision_id)): Path<(String, String)>,
    Json(body): Json<Value>,
) -> Result<Json<Value>> {
    let chart_artifact_id = trimmed(optional_text(&body, "chart_artifact_id", 100)?);
    let view = state
        .db_read(move |db| {
            let detail = load_artifact_detail(db, &artifact_id, Some(&revision_id))?;
            crate::articles::spec::build_view(db, &detail, None, chart_artifact_id.as_deref())
        })
        .await?;
    Ok(Json(crate::articles::spec::validate_preview(&view, &body)?))
}

async fn import_markdown_artifact(
    State(state): State<AppState>,
    Path(notebook_id): Path<String>,
    Json(body): Json<Value>,
) -> Result<Json<Value>> {
    let markdown = required(&body, "markdown", 500_000)?;
    let kind = validate_kind(optional_text(&body, "kind", 40)?)?;
    let explicit_title = optional_text(&body, "title", 200)?
        .map(|s| s.trim().to_owned())
        .filter(|s| !s.is_empty());

    let parsed_title = markdown
        .replace("\r\n", "\n")
        .lines()
        .find_map(|l| l.trim().strip_prefix("# ").filter(|h| !h.starts_with('#')))
        .map(|s| s.trim().to_owned())
        .filter(|s| !s.is_empty());
    let title = explicit_title
        .or(parsed_title)
        .unwrap_or_else(|| default_title_for(&kind).to_owned());

    let section_parser::ParsedDocument {
        sections: raw_sections,
        bibliography,
    } = parse_document(&markdown, &title);
    if raw_sections.is_empty() {
        return Err(ApiError::validation("Markdown 内容为空，无法导入作品"));
    }
    let raw_sections = raw_sections
        .into_iter()
        .map(|section| (section.id, section.heading, section.body))
        .collect::<Vec<_>>();
    let markers = parse_evidence_markers(&markdown);
    let legacy_refs = parse_legacy_references(&bibliography);

    let detail = state
        .db(move |db| {
            let tx = db.transaction_with_behavior(TransactionBehavior::Immediate)?;
            store::notebook(&tx, &notebook_id)?;
            let chunks = store::scoped_chunks(&tx, &notebook_id, None)?;
            let versions = store::current_versions(&tx)?;
            let chunk_by_id: HashMap<&str, &retrieval::Chunk> =
                chunks.iter().map(|c| (c.id.as_str(), c)).collect();
            let chunk_by_hash: HashMap<&str, &retrieval::Chunk> =
                chunks.iter().map(|c| (c.content_hash.as_str(), c)).collect();

            // Group structured export markers by (section_id, label).
            let mut marker_map: HashMap<(String, usize), &HashMap<String, String>> = HashMap::new();
            for m in &markers {
                if let (Some(sec), Some(lbl)) = (
                    m.get("section"),
                    m.get("label").and_then(|v| v.parse::<usize>().ok()),
                ) {
                    marker_map.insert((sec.clone(), lbl), m);
                }
            }

            let mut sections = Vec::with_capacity(raw_sections.len());
            let mut evidence_rows = Vec::new();
            let mut used_section_ids = HashSet::new();

            for (maybe_id, heading, body_text) in raw_sections {
                let sec_id = match maybe_id {
                    Some(sid) if used_section_ids.insert(sid.clone()) => sid,
                    _ => {
                        let fresh = format!("sec-{}", id());
                        used_section_ids.insert(fresh.clone());
                        fresh
                    }
                };
                let labels = extract_bracket_labels(&body_text);
                let mut sec_ev_ids = Vec::new();
                let mut all_verified = !labels.is_empty();

                for label in labels {
                    if let Some(m) = marker_map.get(&(sec_id.clone(), label)) {
                        let cid = m.get("chunk_id").map(String::as_str).unwrap_or_default();
                        let chash = m.get("hash").map(String::as_str).unwrap_or_default();
                        let matched_chunk = chunk_by_id
                            .get(cid)
                            .copied()
                            .filter(|c| chash.is_empty() || c.content_hash == chash)
                            .or_else(|| {
                                if chash.is_empty() {
                                    None
                                } else {
                                    chunk_by_hash.get(chash).copied()
                                }
                            });
                        if let Some(chunk) = matched_chunk {
                            let ev_id = m
                                .get("id")
                                .cloned()
                                .filter(|s| !s.is_empty())
                                .unwrap_or_else(|| format!("ev-{}", id()));
                            sec_ev_ids.push(ev_id.clone());
                            evidence_rows.push(EvidenceRow {
                                evidence_id: ev_id,
                                section_id: sec_id.clone(),
                                label,
                                kind: "source".into(),
                                source_id: Some(chunk.source_id.clone()),
                                source_version_id: versions.get(&chunk.source_id).cloned(),
                                source_version_hash: None,
                                chunk_id: Some(chunk.id.clone()),
                                source_title: chunk.source_title.clone(),
                                page: chunk.page,
                                content: chunk.content.clone(),
                                content_hash: chunk.content_hash.clone(),
                            });
                            continue;
                        }
                    }
                    // Fall back to honest legacy reference without fabricating verified chunk binding.
                    all_verified = false;
                    if let Some((ref_title, ref_page)) = legacy_refs.get(&label) {
                        let ev_id = format!("ev-{}", id());
                        sec_ev_ids.push(ev_id.clone());
                        evidence_rows.push(EvidenceRow {
                            evidence_id: ev_id,
                            section_id: sec_id.clone(),
                            label,
                            kind: "legacy_reference".into(),
                            source_id: None,
                            source_version_id: None,
                            source_version_hash: None,
                            chunk_id: None,
                            source_title: ref_title.clone(),
                            page: *ref_page,
                            content: format!("来自旧版 Markdown 引用 [{label}] {ref_title}（待核实）"),
                            content_hash: retrieval::hash(ref_title),
                        });
                    }
                }
                let status = if all_verified && !sec_ev_ids.is_empty() {
                    "supported".into()
                } else {
                    "needs_review".into()
                };
                sections.push(ArtifactSection {
                    id: sec_id,
                    heading,
                    body: body_text,
                    edited_by_user: false,
                    status,
                    evidence_ids: sec_ev_ids,
                    layers: None,
                });
            }

            let artifact_id = id();
            let rev_id = id();
            let ts = now();
            tx.execute(
                "INSERT INTO artifacts(id, notebook_id, kind, title, current_revision_id, created_at, updated_at)
                 VALUES(?1, ?2, ?3, ?4, ?5, ?6, ?6)",
                params![artifact_id, notebook_id, kind, title, rev_id, ts],
            )?;
            tx.execute(
                "INSERT INTO artifact_revisions(id, artifact_id, revision_number, parent_revision_id, origin, template_id, template_prompt_hash, provider_id, model_name, job_id, scope_snapshot, title, sections_json, created_at)
                 VALUES(?1, ?2, 1, NULL, 'imported_markdown', NULL, NULL, NULL, NULL, NULL, ?3, ?4, ?5, ?6)",
                params![
                    rev_id,
                    artifact_id,
                    json!({ "notebook_id": notebook_id, "imported": true }).to_string(),
                    title,
                    serde_json::to_string(&sections)?,
                    ts
                ],
            )?;
            insert_evidence_rows(&tx, &artifact_id, &rev_id, &evidence_rows)?;
            let detail = load_artifact_detail(&tx, &artifact_id, Some(&rev_id))?;
            tx.commit()?;
            Ok(detail)
        })
        .await?;

    Ok(Json(detail))
}

async fn delete_artifact(
    State(state): State<AppState>,
    Path(artifact_id): Path<String>,
) -> Result<Json<Value>> {
    state
        .db(move |db| {
            if db.execute("DELETE FROM artifacts WHERE id=?1", [&artifact_id])? == 0 {
                return Err(ApiError::missing("作品"));
            }
            Ok(())
        })
        .await?;
    Ok(Json(json!({ "ok": true })))
}

/// Export all artifacts of a notebook for `transfer.rs` v9 bundles.
pub(crate) fn export_for_bundle(db: &Connection, notebook_id: &str) -> Result<Vec<Value>> {
    let mut stmt = db.prepare(
        "SELECT id, kind, title, current_revision_id, created_at, updated_at
         FROM artifacts WHERE notebook_id=?1 ORDER BY rowid ASC",
    )?;
    let artifacts = stmt
        .query_map([notebook_id], |r| {
            Ok((
                r.get::<_, String>(0)?,
                r.get::<_, String>(1)?,
                r.get::<_, String>(2)?,
                r.get::<_, Option<String>>(3)?,
                r.get::<_, String>(4)?,
                r.get::<_, String>(5)?,
            ))
        })?
        .collect::<std::result::Result<Vec<_>, _>>()?;

    let mut out = Vec::with_capacity(artifacts.len());
    for (aid, kind, title, current_rev, created_at, updated_at) in artifacts {
        let mut rstmt = db.prepare(
            "SELECT id, revision_number, parent_revision_id, origin, template_id, template_prompt_hash, provider_id, model_name, scope_snapshot, title, sections_json, created_at
             FROM artifact_revisions WHERE artifact_id=?1 ORDER BY revision_number ASC",
        )?;
        let revs = rstmt
            .query_map([&aid], |r| {
                Ok((
                    r.get::<_, String>(0)?,
                    r.get::<_, i64>(1)?,
                    r.get::<_, Option<String>>(2)?,
                    r.get::<_, String>(3)?,
                    r.get::<_, Option<String>>(4)?,
                    r.get::<_, Option<String>>(5)?,
                    r.get::<_, Option<String>>(6)?,
                    r.get::<_, Option<String>>(7)?,
                    r.get::<_, String>(8)?,
                    r.get::<_, String>(9)?,
                    r.get::<_, String>(10)?,
                    r.get::<_, String>(11)?,
                ))
            })?
            .collect::<std::result::Result<Vec<_>, _>>()?;
        let mut revisions_json = Vec::with_capacity(revs.len());
        for (rid, rnum, parent, origin, tid, tph, pid, model, scope, rtitle, secs, rcreated) in revs
        {
            let mut evs = load_revision_evidence(db, &rid)?;
            for ev in &mut evs {
                // A version row ID names a parse in this workspace. The bundle
                // carries the parse's own hash instead, so an import can find
                // the restored row again — or honestly miss it.
                ev.source_version_hash = ev.source_version_id.take().and_then(|version_id| {
                    db.query_row(
                        "SELECT content_hash FROM source_versions WHERE id=?1",
                        [&version_id],
                        |row| row.get::<_, String>(0),
                    )
                    .optional()
                    .ok()
                    .flatten()
                });
            }
            revisions_json.push(json!({
                "id": rid,
                "revision_number": rnum,
                "parent_revision_id": parent,
                "origin": origin,
                "template_id": tid,
                "template_prompt_hash": tph,
                "provider_id": pid,
                "model_name": model,
                "scope_snapshot": serde_json::from_str::<Value>(&scope).unwrap_or_else(|_| json!({})),
                "title": rtitle,
                "sections": serde_json::from_str::<Vec<ArtifactSection>>(&secs).unwrap_or_default(),
                "evidence": evs,
                "created_at": rcreated,
            }));
        }
        out.push(json!({
            "id": aid,
            "kind": kind,
            "title": title,
            "current_revision_id": current_rev,
            "created_at": created_at,
            "updated_at": updated_at,
            "revisions": revisions_json,
        }));
    }
    Ok(out)
}

/// Import artifacts from a v9 notebook bundle inside the transfer transaction.
pub(crate) fn import_from_bundle(
    tx: &Connection,
    notebook_id: &str,
    items: &[Value],
    source_map: &HashMap<String, String>,
    chunk_map: &HashMap<String, String>,
) -> Result<()> {
    for item in items {
        let kind = validate_kind(item["kind"].as_str().map(str::to_owned))?;
        let title = item["title"].as_str().unwrap_or(default_title_for(&kind));
        let created_at = item["created_at"].as_str().map(str::to_owned).unwrap_or_else(now);
        let updated_at = item["updated_at"].as_str().map(str::to_owned).unwrap_or_else(now);
        let new_artifact_id = id();
        tx.execute(
            "INSERT INTO artifacts(id, notebook_id, kind, title, current_revision_id, created_at, updated_at)
             VALUES(?1, ?2, ?3, ?4, NULL, ?5, ?6)",
            params![new_artifact_id, notebook_id, kind, title, created_at, updated_at],
        )?;
        let revisions = item["revisions"]
            .as_array()
            .ok_or_else(|| ApiError::validation("作品缺少 revisions 数组"))?;
        let mut rev_id_map: HashMap<String, String> = HashMap::new();
        let old_current = item["current_revision_id"].as_str().map(str::to_owned);
        let mut latest_new_rev: Option<String> = None;

        for rev in revisions {
            let old_rid = rev["id"].as_str().unwrap_or_default().to_owned();
            let new_rid = id();
            rev_id_map.insert(old_rid, new_rid.clone());
            let parent_new = rev["parent_revision_id"]
                .as_str()
                .and_then(|old| rev_id_map.get(old))
                .cloned();
            let rnum = rev["revision_number"].as_i64().unwrap_or(1);
            let origin = rev["origin"].as_str().unwrap_or("imported_markdown");
            let origin = if matches!(origin, "generated" | "manual_edit" | "restored" | "imported_markdown") {
                origin
            } else {
                "imported_markdown"
            };
            let rtitle = rev["title"].as_str().unwrap_or(title);
            let rcreated = rev["created_at"].as_str().map(str::to_owned).unwrap_or_else(now);
            let sections: Vec<ArtifactSection> = serde_json::from_value(rev["sections"].clone())?;
            let scope_snapshot = rev["scope_snapshot"].to_string();

            tx.execute(
                "INSERT INTO artifact_revisions(id, artifact_id, revision_number, parent_revision_id, origin, template_id, template_prompt_hash, provider_id, model_name, job_id, scope_snapshot, title, sections_json, created_at)
                 VALUES(?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, NULL, ?10, ?11, ?12, ?13)",
                params![
                    new_rid,
                    new_artifact_id,
                    rnum,
                    parent_new,
                    origin,
                    rev["template_id"].as_str(),
                    rev["template_prompt_hash"].as_str(),
                    rev["provider_id"].as_str(),
                    rev["model_name"].as_str(),
                    scope_snapshot,
                    rtitle,
                    serde_json::to_string(&sections)?,
                    rcreated
                ],
            )?;
            let mut evs: Vec<EvidenceRow> = serde_json::from_value(rev["evidence"].clone())?;
            for ev in &mut evs {
                ev.source_id = ev
                    .source_id
                    .as_deref()
                    .and_then(|old| source_map.get(old))
                    .cloned();
                ev.chunk_id = ev
                    .chunk_id
                    .as_deref()
                    .and_then(|old| chunk_map.get(old))
                    .cloned();
                // Rebind to the restored parse by its own hash; a parse that
                // did not travel (or was already reclaimed) stays honestly
                // unresolved instead of pointing at a different version.
                ev.source_version_id = ev.source_version_hash.take().and_then(|hash| {
                    ev.source_id.as_deref().and_then(|source_id| {
                        tx.query_row(
                            "SELECT id FROM source_versions WHERE source_id=?1 AND kind='parse' AND content_hash=?2",
                            params![source_id, hash],
                            |row| row.get::<_, String>(0),
                        )
                        .optional()
                        .ok()
                        .flatten()
                    })
                });
            }
            insert_evidence_rows(tx, &new_artifact_id, &new_rid, &evs)?;
            latest_new_rev = Some(new_rid);
        }
        let mapped_current = old_current
            .as_deref()
            .and_then(|old| rev_id_map.get(old))
            .cloned()
            .or(latest_new_rev);
        tx.execute(
            "UPDATE artifacts SET current_revision_id=?1 WHERE id=?2",
            params![mapped_current, new_artifact_id],
        )?;
    }
    Ok(())
}

/// Resolving a report's evidence against the workspace it now lives in.
///
/// The snapshot is what is returned in every case: the status only says
/// whether the current text still coincides with it. When the current text has
/// moved — or the parse is gone — the answer is `snapshot_only`, and the
/// changed text is never repeated back as if it were the citation.
async fn resolve_evidence(
    State(state): State<AppState>,
    Path((artifact_id, revision, evidence_id)): Path<(String, String, String)>,
) -> Result<Json<Value>> {
    Ok(Json(
        state
            .db(move |db| resolve_evidence_in(db, &artifact_id, &revision, &evidence_id))
            .await?,
    ))
}

fn resolve_evidence_in(db: &Connection, artifact_id: &str, revision: &str, evidence_id: &str) -> Result<Value> {
    let notebook_id: String = db
        .query_row("SELECT notebook_id FROM artifacts WHERE id=?1", [artifact_id], |row| row.get(0))
        .optional()?
        .ok_or_else(|| ApiError::missing("作品"))?;
    let revision_number: i64 = revision.parse().map_err(|_| ApiError::validation("修订编号无效"))?;
    let revision_id: String = db
        .query_row(
            "SELECT id FROM artifact_revisions WHERE artifact_id=?1 AND revision_number=?2",
            params![artifact_id, revision_number],
            |row| row.get(0),
        )
        .optional()?
        .ok_or_else(|| ApiError::missing("作品修订"))?;
    let row: EvidenceRow = db
        .query_row(
            "SELECT evidence_id, section_id, label, kind, source_id, source_version_id, chunk_id, source_title, page, content, content_hash
             FROM artifact_evidence WHERE revision_id=?1 AND evidence_id=?2",
            params![revision_id, evidence_id],
            |row| {
                Ok(EvidenceRow {
                    evidence_id: row.get(0)?,
                    section_id: row.get(1)?,
                    label: row.get::<_, i64>(2)? as usize,
                    kind: row.get(3)?,
                    source_id: row.get(4)?,
                    source_version_id: row.get(5)?,
                    source_version_hash: None,
                    chunk_id: row.get(6)?,
                    source_title: row.get(7)?,
                    page: row.get(8)?,
                    content: row.get(9)?,
                    content_hash: row.get(10)?,
                })
            },
        )
        .optional()?
        .ok_or_else(|| ApiError::missing("作品证据"))?;
    let mut result = json!({
        "artifact_id": artifact_id,
        "revision_number": revision_number,
        "evidence_id": row.evidence_id,
        "kind": row.kind,
        "source_id": row.source_id,
        "chunk_id": row.chunk_id,
        "source_title": row.source_title,
        "page": row.page,
        // Always the snapshot: the current text is never substituted for it.
        "content": row.content,
        "content_hash": row.content_hash,
        // A copied report carries no answer-time evidence scope, so its
        // generation cannot be proven; saying so is the honest answer.
        "generation_proven": false,
        "generation_note": "作品证据不携带回答时的证据范围；复制或导出后无法证明生成来源",
        "open_version": false,
        "version": Value::Null,
    });

    // The parse the report was written for, where it still exists. The
    // snapshot is matched against that parse's own chunks, because that is
    // exactly what the report quoted.
    if let Some(version_id) = row.source_version_id.as_deref() {
        let stored: Option<(String, String)> = db
            .query_row(
                "SELECT content_hash, chunks FROM source_versions WHERE id=?1",
                [version_id],
                |row| Ok((row.get(0)?, row.get(1)?)),
            )
            .optional()?;
        if let Some((content_hash, chunks)) = stored {
            let chunks: Vec<Value> = serde_json::from_str(&chunks).unwrap_or_default();
            let mut pages_with_excerpt = Vec::new();
            let mut text_matches_snapshot = false;
            for chunk in &chunks {
                if chunk["content"].as_str() == Some(row.content.as_str()) {
                    text_matches_snapshot = true;
                    if let Some(number) = chunk["page"].as_i64() {
                        if !pages_with_excerpt.contains(&number) {
                            pages_with_excerpt.push(number);
                        }
                    }
                }
            }
            result["open_version"] = json!(true);
            result["version"] = json!({
                "id": version_id,
                "content_hash": content_hash,
                "pages_with_excerpt": pages_with_excerpt,
                "text_matches_snapshot": text_matches_snapshot,
            });
        }
    }

    let (Some(source_id), Some(chunk_id)) = (row.source_id.as_deref(), row.chunk_id.as_deref()) else {
        result["status"] = json!(crate::citation_resolve::SNAPSHOT_ONLY);
        result["open_current"] = json!(false);
        result["reason"] = json!("报告证据没有可核对的资料或片段 ID");
        return Ok(result);
    };
    let member: bool = db.query_row(
        "SELECT EXISTS(SELECT 1 FROM notebook_sources WHERE notebook_id=?1 AND source_id=?2)",
        params![notebook_id, source_id],
        |row| row.get(0),
    )?;
    if !member {
        result["status"] = json!(crate::citation_resolve::SNAPSHOT_ONLY);
        result["open_current"] = json!(false);
        result["reason"] = json!("资料已不在当前笔记本中，只能查看报告保存的快照");
        return Ok(result);
    }
    let current: Option<String> = db
        .query_row(
            "SELECT content_hash FROM chunks WHERE id=?1 AND source_id=?2",
            params![chunk_id, source_id],
            |row| row.get(0),
        )
        .optional()?;
    match current {
        Some(hash) if hash == row.content_hash => {
            result["status"] = json!(crate::citation_resolve::CURRENT_TEXT_MATCH);
            result["open_current"] = json!(true);
            result["reason"] = json!("当前原文与报告快照逐字一致");
        }
        Some(_) => {
            result["status"] = json!(crate::citation_resolve::SNAPSHOT_ONLY);
            result["open_current"] = json!(false);
            result["reason"] = json!("当前原文与报告快照不同，返回的是快照而不是当前文本");
        }
        None => {
            result["status"] = json!(crate::citation_resolve::SNAPSHOT_ONLY);
            result["open_current"] = json!(false);
            result["reason"] = json!("引用指向的片段已不在资料里");
        }
    }
    Ok(result)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parses_markdown_sections_and_markers() {
        let md = "# 学习指南\n\n<!-- artifact:section id=\"sec-1\" -->\n## 核心概念\n\n第一段 [1]。\n\n<!-- artifact:section id=\"sec-2\" -->\n## 自测题\n\n第二段 [2]。\n\n---\n## 引用来源\n\n- [1] 论文甲，第 1 页\n";
        let secs = section_parser::parse_sections_from_markdown(md, "默认");
        assert_eq!(secs.len(), 2);
        assert_eq!(secs[0].0.as_deref(), Some("sec-1"));
        assert_eq!(secs[0].1, "核心概念");
        assert_eq!(secs[0].2, "第一段 [1]。");
        assert_eq!(secs[1].0.as_deref(), Some("sec-2"));
        assert_eq!(secs[1].1, "自测题");
        assert_eq!(secs[1].2, "第二段 [2]。");

        let legacy = parse_legacy_references(&parse_document(md, "默认").bibliography);
        assert_eq!(legacy.get(&1), Some(&("论文甲".to_owned(), Some(1))));
    }
}
