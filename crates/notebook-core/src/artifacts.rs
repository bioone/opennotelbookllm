//! Versioned structured artifacts and grounded reports (T09): Report, Study Guide, FAQ.
mod schedule;

pub(crate) use schedule::run_scheduled_generation;

use crate::{
    ApiError, AppState, Result, id, job_steps, jobs, now, optional_text, providers, required,
    retrieval, source_selection, store, transformations,
};
use axum::{
    Json, Router,
    extract::{Path, State},
    routing::{get, patch, post},
};
use rusqlite::{Connection, OptionalExtension, TransactionBehavior, params};
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use std::collections::{BTreeMap, HashMap, HashSet};

pub(crate) const ARTIFACT_JOB: &str = "artifact_generate";
const GENERATION_CLOSED: &str = "作品生成任务已取消或结束，未发布新版本";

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
            "/api/notebooks/{notebook_id}/artifacts/import-markdown",
            post(import_markdown_artifact),
        )
        .route("/api/artifacts/{id}", get(artifact_detail).delete(delete_artifact))
        .route(
            "/api/artifacts/{id}/revisions/{revision_id}",
            get(revision_detail),
        )
        .route(
            "/api/artifacts/{id}/sections/{section_id}",
            patch(edit_section),
        )
        .route("/api/artifacts/{id}/restore", post(restore_revision))
        .route(
            "/api/artifacts/{id}/revisions/{revision}/evidence/{evidence_id}/resolve",
            get(resolve_evidence),
        )
        .route("/api/artifacts/{id}/export-markdown", get(export_markdown))
        .route("/api/artifacts/{id}/export-html", get(export_html))
        .route(
            "/api/artifacts/{id}/revisions/{revision_id}/export-markdown",
            get(export_markdown_revision),
        )
        .route(
            "/api/artifacts/{id}/revisions/{revision_id}/export-html",
            get(export_html_revision),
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

/// Split generated or imported Markdown into structured sections (`## Heading`).
pub(crate) fn parse_sections_from_markdown(markdown: &str, default_heading: &str) -> Vec<(Option<String>, String, String)> {
    let normalized = markdown.replace("\r\n", "\n");
    let mut sections: Vec<(Option<String>, String, Vec<String>)> = Vec::new();
    let mut pending_id: Option<String> = None;
    let mut in_reference_footer = false;

    for line in normalized.lines() {
        let trimmed = line.trim();
        if trimmed == "---" {
            // Check if followed by a reference footer later; handle explicit footer heading too.
            if let Some(last) = sections.last_mut() {
                last.2.push(line.to_owned());
            }
            continue;
        }
        if trimmed == "## 引用来源" || trimmed == "## 引用与出处" || trimmed == "来源：" {
            in_reference_footer = true;
            // Remove trailing separator if any.
            if let Some(last) = sections.last_mut() {
                while last.2.last().is_some_and(|l| l.trim().is_empty() || l.trim() == "---") {
                    last.2.pop();
                }
            }
            continue;
        }
        if in_reference_footer {
            continue;
        }
        if let Some(sec_id) = parse_section_marker(trimmed) {
            pending_id = Some(sec_id);
            continue;
        }
        if trimmed.starts_with("# ") && !trimmed.starts_with("## ") && sections.is_empty() {
            // Top-level title line; skip as section body.
            continue;
        }
        if let Some(heading) = trimmed.strip_prefix("## ") {
            let clean = heading.trim();
            if !clean.is_empty() {
                sections.push((pending_id.take(), clean.to_owned(), Vec::new()));
                continue;
            }
        }
        if sections.is_empty() {
            if trimmed.is_empty() {
                continue;
            }
            sections.push((pending_id.take(), default_heading.to_owned(), vec![line.to_owned()]));
        } else if let Some(last) = sections.last_mut() {
            last.2.push(line.to_owned());
        }
    }

    let mut out = Vec::new();
    for (sid, heading, lines) in sections {
        let body = lines.join("\n").trim().to_owned();
        if !heading.is_empty() || !body.is_empty() {
            out.push((sid, heading, body));
        }
    }
    if out.is_empty() {
        let trimmed = normalized.trim();
        if !trimmed.is_empty() {
            out.push((None, default_heading.to_owned(), trimmed.to_owned()));
        }
    }
    out
}

fn parse_section_marker(line: &str) -> Option<String> {
    let rest = line.strip_prefix("<!-- artifact:section id=\"")?;
    let end = rest.find('"')?;
    let id = rest[..end].trim();
    if id.is_empty() || id.len() > 120 {
        return None;
    }
    Some(id.to_owned())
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

fn parse_legacy_references(markdown: &str) -> HashMap<usize, (String, Option<i64>)> {
    let mut refs = HashMap::new();
    let normalized = markdown.replace("\r\n", "\n");
    let mut in_refs = false;
    for line in normalized.lines() {
        let trimmed = line.trim();
        if trimmed == "来源：" || trimmed == "## 引用来源" || trimmed == "## 引用与出处" {
            in_refs = true;
            continue;
        }
        if !in_refs {
            continue;
        }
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

fn extract_bracket_labels(text: &str) -> Vec<usize> {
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

fn load_revision_evidence(db: &Connection, revision_id: &str) -> Result<Vec<EvidenceRow>> {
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

fn insert_evidence_rows(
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

    let sections_with_evidence = rev
        .1
        .iter()
        .map(|sec| {
            let evs = sec
                .evidence_ids
                .iter()
                .filter_map(|eid| evidence_by_id.get(eid.as_str()).copied())
                .collect::<Vec<_>>();
            json!({
                "id": sec.id,
                "heading": sec.heading,
                "body": sec.body,
                "edited_by_user": sec.edited_by_user,
                "status": sec.status,
                "evidence_ids": sec.evidence_ids,
                "evidence": evs,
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

    Ok(json!({
        "artifact": artifact,
        "revision": rev.0,
        "sections": sections_with_evidence,
        "evidence": evidence_rows,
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
        })
    }
}

struct PreparedGeneration {
    notebook_id: String,
    options: GenerateOptions,
    template: Option<transformations::Transformation>,
    effective_title: String,
    base_revision_id: Option<String>,
    prompt: String,
    template_prompt_hash: String,
    chunks: Vec<retrieval::Chunk>,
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
    let chunks = store::scoped_chunks(db, &notebook_id, options.source_ids.as_deref())?;
    if chunks.is_empty() {
        return Err(ApiError::validation(
            "当前范围没有可用资料片段，请先添加或勾选资料",
        ));
    }
    let default_template = match options.kind.as_str() {
        "study_guide" => Some("学习指南"),
        "report" => Some("摘要"),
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
    let context = retrieval::context(&chunks)?;
    let prompt = format!(
        "{effective_prompt}\n\n请用二级标题（## 小节标题）组织内容，每个关键事实后使用 [n] 标明对应证据编号，不要编造未提供的编号。\n\n本次证据：\n{context}"
    );
    let versions = store::current_versions(db)?;
    let scope_snapshot = json!({
        "notebook_id": notebook_id,
        "source_ids": chunks.iter().map(|c| c.source_id.clone()).collect::<std::collections::BTreeSet<_>>().into_iter().collect::<Vec<_>>(),
        "chunk_ids": chunks.iter().map(|c| c.id.clone()).collect::<Vec<_>>(),
        "source_versions": chunks.iter()
            .filter_map(|c| versions.get(&c.source_id).map(|v| (c.source_id.clone(), v.clone())))
            .collect::<BTreeMap<_, _>>(),
    });
    Ok(PreparedGeneration {
        notebook_id,
        options,
        template,
        effective_title,
        base_revision_id,
        prompt,
        template_prompt_hash,
        chunks,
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

async fn generate_artifact(
    State(state): State<AppState>,
    Path(notebook_id): Path<String>,
    Json(body): Json<Value>,
) -> Result<Json<Value>> {
    let options = GenerateOptions::parse(&body)?;
    let prepared = state
        .db_read(move |db| read_generation(db, notebook_id, options, true))
        .await?;
    let provider = generation_provider(&state, &prepared).await?;
    let job_id = id();
    let jid = job_id.clone();
    let nb_for_job = prepared.notebook_id.clone();
    let input_digest = retrieval::hash(&prepared.scope_snapshot.to_string());
    let step_id = state.db(move |db| {
        let tx = db.transaction_with_behavior(TransactionBehavior::Immediate)?;
        let ts = now();
        tx.execute(
            "INSERT INTO jobs(id, kind, status, phase, source_id, notebook_id, created_at, updated_at, progress_done, progress_total, resumable, remote_state)
             VALUES(?1, ?2, 'running', 'provider', NULL, ?3, ?4, ?4, 1, 2, 0, 'none')",
            params![jid, ARTIFACT_JOB, nb_for_job, ts],
        )?;
        let step = journal_generation(&tx, &jid, &input_digest)?;
        tx.commit()?;
        Ok(step)
    }).await?;
    generate_and_publish(&state, prepared, provider, job_id, step_id, None)
        .await
        .map(Json)
}

async fn generate_and_publish(
    state: &AppState,
    prepared: PreparedGeneration,
    provider: providers::ProviderSnapshot,
    job_id: String,
    remote_step_id: String,
    scheduled_pin: Option<schedule::Pin>,
) -> Result<Value> {
    let scheduled = scheduled_pin.is_some();
    let messages = [json!({"role": "user", "content": prepared.prompt})];
    let request = providers::chat(state, &provider, crate::notebook_chat::SYSTEM, &messages);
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
    let (sections, evidence_rows) = match parse_generated(&answer, &prepared) {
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

    // Serialize cancellation against publishing the revision and completing the job.
    let PreparedGeneration {
        notebook_id,
        options,
        template,
        effective_title,
        base_revision_id,
        template_prompt_hash,
        chunks,
        scope_snapshot,
        ..
    } = prepared;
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
                if chunks.iter().any(|chunk| !current_ids.contains(chunk.id.as_str())) {
                    return Err(ApiError::validation(
                        "生成期间资料范围改变，未发布新版本，已有作品保持不变",
                    ));
                }
            }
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

fn parse_generated(
    answer: &str,
    prepared: &PreparedGeneration,
) -> Result<(Vec<ArtifactSection>, Vec<EvidenceRow>)> {
    retrieval::parse_citation_labels(answer, prepared.chunks.len())?;
    if answer.trim().is_empty() {
        return Err(ApiError::provider("模型未返回有效作品内容"));
    }
    let raw_sections = parse_sections_from_markdown(answer, &prepared.effective_title);
    if raw_sections.is_empty() {
        return Err(ApiError::provider("模型输出无法解析为有效章节"));
    }
    let mut sections = Vec::with_capacity(raw_sections.len());
    let mut evidence_rows = Vec::new();
    for (_maybe_id, heading, body_text) in raw_sections {
        let section_id = format!("sec-{}", id());
        let labels = retrieval::parse_citation_labels(&body_text, prepared.chunks.len())?;
        let mut evidence_ids = Vec::with_capacity(labels.len());
        for label in labels {
            let chunk = &prepared.chunks[label - 1];
            let evidence_id = format!("ev-{}", id());
            evidence_ids.push(evidence_id.clone());
            evidence_rows.push(EvidenceRow {
                evidence_id,
                section_id: section_id.clone(),
                label,
                kind: "source".into(),
                source_id: Some(chunk.source_id.clone()),
                source_version_id: prepared.versions.get(&chunk.source_id).cloned(),
                source_version_hash: None,
                chunk_id: Some(chunk.id.clone()),
                source_title: chunk.source_title.clone(),
                page: chunk.page,
                content: chunk.content.clone(),
                content_hash: chunk.content_hash.clone(),
            });
        }
        let status = if evidence_ids.is_empty() {
            "needs_review"
        } else {
            "supported"
        };
        sections.push(ArtifactSection {
            id: section_id,
            heading,
            body: body_text,
            edited_by_user: false,
            status: status.into(),
            evidence_ids,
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

async fn edit_section(
    State(state): State<AppState>,
    Path((artifact_id, section_id)): Path<(String, String)>,
    Json(body): Json<Value>,
) -> Result<Json<Value>> {
    let base_revision_id = required(&body, "base_revision_id", 100)?;
    let new_heading = optional_text(&body, "heading", 400)?;
    let new_body = optional_text(&body, "body", 200_000)?;
    if new_heading.is_none() && new_body.is_none() {
        return Err(ApiError::validation("请提供要修改的章节标题或正文"));
    }

    let detail = state
        .db(move |db| {
            let tx = db.transaction_with_behavior(TransactionBehavior::Immediate)?;
            let (cur_rev_id, title): (Option<String>, String) = tx
                .query_row(
                    "SELECT current_revision_id, title FROM artifacts WHERE id=?1",
                    [&artifact_id],
                    |r| Ok((r.get(0)?, r.get(1)?)),
                )
                .optional()?
                .ok_or_else(|| ApiError::missing("作品"))?;
            let Some(cur_rev_id) = cur_rev_id else {
                return Err(ApiError::missing("作品版本"));
            };
            // Optimistic concurrency: reject stale edits with HTTP 409 Conflict.
            if cur_rev_id != base_revision_id {
                return Err(jobs::conflict(&format!(
                    "作品已被更新（当前版本 {cur_rev_id}），请刷新后再编辑，避免覆盖他人或之前的修改"
                )));
            }

            let (rev_num, scope_snapshot, template_id, template_prompt_hash, provider_id, model_name, sections_raw): (
                i64,
                String,
                Option<String>,
                Option<String>,
                Option<String>,
                Option<String>,
                String,
            ) = tx.query_row(
                "SELECT revision_number, scope_snapshot, template_id, template_prompt_hash, provider_id, model_name, sections_json
                 FROM artifact_revisions WHERE id=?1",
                [&base_revision_id],
                |r| {
                    Ok((
                        r.get(0)?,
                        r.get(1)?,
                        r.get(2)?,
                        r.get(3)?,
                        r.get(4)?,
                        r.get(5)?,
                        r.get(6)?,
                    ))
                },
            )?;

            let mut sections: Vec<ArtifactSection> = serde_json::from_str(&sections_raw)?;
            let base_evidence = load_revision_evidence(&tx, &base_revision_id)?;

            let target_idx = sections
                .iter()
                .position(|s| s.id == section_id)
                .ok_or_else(|| ApiError::missing("作品章节"))?;

            if let Some(h) = new_heading {
                if h.trim().is_empty() {
                    return Err(ApiError::validation("章节标题不能为空"));
                }
                sections[target_idx].heading = h.trim().to_owned();
            }
            if let Some(b) = new_body {
                sections[target_idx].body = b;
            }
            sections[target_idx].edited_by_user = true;

            // Preserve ALL untouched sections and their exact evidence_id rows verbatim!
            let mut next_evidence: Vec<EvidenceRow> = base_evidence
                .iter()
                .filter(|row| row.section_id != section_id)
                .cloned()
                .collect();

            // Re-validate citations referenced in the edited section against known evidence in base revision.
            let known_by_label: HashMap<usize, &EvidenceRow> = base_evidence
                .iter()
                .map(|row| (row.label, row))
                .collect();
            let existing_target_by_label: HashMap<usize, &EvidenceRow> = base_evidence
                .iter()
                .filter(|row| row.section_id == section_id)
                .map(|row| (row.label, row))
                .collect();

            let edited_labels = extract_bracket_labels(&sections[target_idx].body);
            let mut edited_evidence_ids = Vec::new();
            let mut has_unverified_ref = false;
            for label in edited_labels {
                if let Some(prev) = existing_target_by_label.get(&label) {
                    edited_evidence_ids.push(prev.evidence_id.clone());
                    next_evidence.push((*prev).clone());
                } else if let Some(other) = known_by_label.get(&label) {
                    let ev_id = format!("ev-{}", id());
                    edited_evidence_ids.push(ev_id.clone());
                    let mut cloned = (*other).clone();
                    cloned.evidence_id = ev_id;
                    cloned.section_id = section_id.clone();
                    next_evidence.push(cloned);
                } else {
                    has_unverified_ref = true;
                }
            }
            sections[target_idx].evidence_ids = edited_evidence_ids;
            sections[target_idx].status = if has_unverified_ref {
                "needs_review".into()
            } else {
                "manual_edited".into()
            };

            let new_rev_id = id();
            let ts = now();
            tx.execute(
                "INSERT INTO artifact_revisions(id, artifact_id, revision_number, parent_revision_id, origin, template_id, template_prompt_hash, provider_id, model_name, job_id, scope_snapshot, title, sections_json, created_at)
                 VALUES(?1, ?2, ?3, ?4, 'manual_edit', ?5, ?6, ?7, ?8, NULL, ?9, ?10, ?11, ?12)",
                params![
                    new_rev_id,
                    artifact_id,
                    rev_num + 1,
                    base_revision_id,
                    template_id,
                    template_prompt_hash,
                    provider_id,
                    model_name,
                    scope_snapshot,
                    title,
                    serde_json::to_string(&sections)?,
                    ts
                ],
            )?;
            insert_evidence_rows(&tx, &artifact_id, &new_rev_id, &next_evidence)?;
            tx.execute(
                "UPDATE artifacts SET current_revision_id=?1, updated_at=?2 WHERE id=?3",
                params![new_rev_id, ts, artifact_id],
            )?;
            let detail = load_artifact_detail(&tx, &artifact_id, Some(&new_rev_id))?;
            tx.commit()?;
            Ok(detail)
        })
        .await?;

    Ok(Json(detail))
}

async fn restore_revision(
    State(state): State<AppState>,
    Path(artifact_id): Path<String>,
    Json(body): Json<Value>,
) -> Result<Json<Value>> {
    let target_revision_id = required(&body, "revision_id", 100)?;
    let expected_base = optional_text(&body, "base_revision_id", 100)?;

    let detail = state
        .db(move |db| {
            let tx = db.transaction_with_behavior(TransactionBehavior::Immediate)?;
            let (cur_rev_id, max_num): (Option<String>, i64) = tx
                .query_row(
                    "SELECT a.current_revision_id, COALESCE((SELECT MAX(revision_number) FROM artifact_revisions WHERE artifact_id=a.id), 0)
                     FROM artifacts a WHERE a.id=?1",
                    [&artifact_id],
                    |r| Ok((r.get(0)?, r.get(1)?)),
                )
                .optional()?
                .ok_or_else(|| ApiError::missing("作品"))?;
            if let Some(base) = expected_base
                && cur_rev_id.as_deref() != Some(base.as_str())
            {
                return Err(jobs::conflict("作品当前版本已变化，请刷新后再执行恢复"));
            }

            let (title, scope_snapshot, template_id, template_prompt_hash, provider_id, model_name, sections_raw): (
                String,
                String,
                Option<String>,
                Option<String>,
                Option<String>,
                Option<String>,
                String,
            ) = tx
                .query_row(
                    "SELECT title, scope_snapshot, template_id, template_prompt_hash, provider_id, model_name, sections_json
                     FROM artifact_revisions WHERE id=?1 AND artifact_id=?2",
                    params![target_revision_id, artifact_id],
                    |r| {
                        Ok((
                            r.get(0)?,
                            r.get(1)?,
                            r.get(2)?,
                            r.get(3)?,
                            r.get(4)?,
                            r.get(5)?,
                            r.get(6)?,
                        ))
                    },
                )
                .optional()?
                .ok_or_else(|| ApiError::missing("目标作品版本"))?;

            let target_evidence = load_revision_evidence(&tx, &target_revision_id)?;
            let new_rev_id = id();
            let ts = now();
            tx.execute(
                "INSERT INTO artifact_revisions(id, artifact_id, revision_number, parent_revision_id, origin, template_id, template_prompt_hash, provider_id, model_name, job_id, scope_snapshot, title, sections_json, created_at)
                 VALUES(?1, ?2, ?3, ?4, 'restored', ?5, ?6, ?7, ?8, NULL, ?9, ?10, ?11, ?12)",
                params![
                    new_rev_id,
                    artifact_id,
                    max_num + 1,
                    cur_rev_id,
                    template_id,
                    template_prompt_hash,
                    provider_id,
                    model_name,
                    scope_snapshot,
                    title,
                    sections_raw,
                    ts
                ],
            )?;
            insert_evidence_rows(&tx, &artifact_id, &new_rev_id, &target_evidence)?;
            tx.execute(
                "UPDATE artifacts SET title=?1, current_revision_id=?2, updated_at=?3 WHERE id=?4",
                params![title, new_rev_id, ts, artifact_id],
            )?;
            let detail = load_artifact_detail(&tx, &artifact_id, Some(&new_rev_id))?;
            tx.commit()?;
            Ok(detail)
        })
        .await?;
    Ok(Json(detail))
}

async fn export_markdown(
    State(state): State<AppState>,
    Path(artifact_id): Path<String>,
) -> Result<Json<Value>> {
    export_markdown_for(state, artifact_id, None).await
}

/// The same export pinned to one revision: what the user was reading when the
/// download started, not the head that may move while they read.
async fn export_markdown_revision(
    State(state): State<AppState>,
    Path((artifact_id, revision_id)): Path<(String, String)>,
) -> Result<Json<Value>> {
    export_markdown_for(state, artifact_id, Some(revision_id)).await
}

async fn export_markdown_for(
    state: AppState,
    artifact_id: String,
    revision_id: Option<String>,
) -> Result<Json<Value>> {
    let result = state
        .db_read(move |db| {
            let detail = load_artifact_detail(db, &artifact_id, revision_id.as_deref())?;
            let title = detail["revision"]["title"].as_str().unwrap_or("未命名作品");
            let rev_num = detail["revision"]["revision_number"].as_i64().unwrap_or(1);
            let kind = detail["artifact"]["kind"].as_str().unwrap_or("report");
            let mut md = format!("# {title}\n\n");
            let mut all_evidence: Vec<&Value> = Vec::new();
            if let Some(sections) = detail["sections"].as_array() {
                for sec in sections {
                    let sid = sec["id"].as_str().unwrap_or_default();
                    let heading = sec["heading"].as_str().unwrap_or("小节");
                    let body = sec["body"].as_str().unwrap_or_default();
                    md.push_str(&format!("<!-- artifact:section id=\"{sid}\" -->\n"));
                    md.push_str(&format!("## {heading}\n\n{body}\n\n"));
                    if let Some(evs) = sec["evidence"].as_array() {
                        for ev in evs {
                            all_evidence.push(ev);
                        }
                    }
                }
            }
            if !all_evidence.is_empty() {
                md.push_str("---\n## 引用来源\n\n");
                let mut seen_labels = HashSet::new();
                for ev in &all_evidence {
                    let label = ev["label"].as_u64().unwrap_or(0);
                    let src_title = ev["source_title"].as_str().unwrap_or("未知资料");
                    let page_str = ev["page"]
                        .as_i64()
                        .map(|p| format!("，第 {p} 页"))
                        .unwrap_or_default();
                    if seen_labels.insert(label) {
                        md.push_str(&format!("- [{label}] {src_title}{page_str}\n"));
                    }
                    let eid = ev["evidence_id"].as_str().unwrap_or_default();
                    let sid = ev["section_id"].as_str().unwrap_or_default();
                    let hash = ev["content_hash"].as_str().unwrap_or_default();
                    let source_id = ev["source_id"].as_str().unwrap_or_default();
                    let chunk_id = ev["chunk_id"].as_str().unwrap_or_default();
                    md.push_str(&format!(
                        "<!-- artifact:evidence id=\"{eid}\" section=\"{sid}\" label=\"{label}\" hash=\"{hash}\" source_id=\"{source_id}\" chunk_id=\"{chunk_id}\" -->\n"
                    ));
                }
            }
            md.push_str("\n---\n## 生成清单\n\n");
            for (key, value) in manifest_rows(&detail, "Markdown") {
                md.push_str(&format!("- {key}：{value}\n"));
            }
            Ok(json!({
                "artifact_id": artifact_id,
                "kind": kind,
                "revision_id": detail["revision"]["id"],
                "revision_number": rev_num,
                "title": title,
                "markdown": md,
            }))
        })
        .await?;
    Ok(Json(result))
}

/// The generation record both export formats carry, so the same revision can be
/// handed to another tool with where it came from and how many sources it rests on.
fn manifest_rows(detail: &Value, format: &str) -> Vec<(String, String)> {
    let revision = &detail["revision"];
    let origin = match revision["origin"].as_str() {
        Some("generated") => "模型生成",
        Some("manual_edit") => "人工修订",
        Some("restored") => "恢复旧版",
        Some("imported_markdown") => "Markdown 导入",
        Some(other) => other,
        None => "未记录",
    };
    let mut labels = std::collections::HashSet::new();
    if let Some(sections) = detail["sections"].as_array() {
        for section in sections {
            if let Some(evidence) = section["evidence"].as_array() {
                for item in evidence {
                    labels.insert(item["label"].as_u64().unwrap_or(0));
                }
            }
        }
    }
    vec![
        ("作品版本".to_owned(), format!("第 {} 版", revision["revision_number"].as_i64().unwrap_or(1))),
        ("修订标识".to_owned(), revision["id"].as_str().unwrap_or("未记录").to_owned()),
        ("作品类型".to_owned(), detail["artifact"]["kind"].as_str().unwrap_or("report").to_owned()),
        ("修订来源".to_owned(), origin.to_owned()),
        ("生成模型".to_owned(), revision["model_name"].as_str().unwrap_or("未记录").to_owned()),
        ("模板提示哈希".to_owned(), revision["template_prompt_hash"].as_str().unwrap_or("未记录").to_owned()),
        ("生成时间".to_owned(), revision["created_at"].as_str().unwrap_or("").to_owned()),
        ("引用来源数".to_owned(), labels.len().to_string()),
        ("导出格式".to_owned(), format.to_owned()),
    ]
}

fn html_escape(text: &str) -> String {
    text.chars()
        .map(|character| match character {
            '&' => "&amp;".to_owned(),
            '<' => "&lt;".to_owned(),
            '>' => "&gt;".to_owned(),
            '"' => "&quot;".to_owned(),
            '\'' => "&#39;".to_owned(),
            other => other.to_string(),
        })
        .collect()
}

/// The same revision as the Markdown export, in a standalone HTML document:
/// sections, the sources they rest on and the generation manifest. Every value
/// is escaped; section bodies keep their line breaks without being rendered as
/// HTML, so a body that contains markup stays text.
async fn export_html(
    State(state): State<AppState>,
    Path(artifact_id): Path<String>,
) -> Result<Json<Value>> {
    export_html_for(state, artifact_id, None).await
}

async fn export_html_revision(
    State(state): State<AppState>,
    Path((artifact_id, revision_id)): Path<(String, String)>,
) -> Result<Json<Value>> {
    export_html_for(state, artifact_id, Some(revision_id)).await
}

async fn export_html_for(
    state: AppState,
    artifact_id: String,
    revision_id: Option<String>,
) -> Result<Json<Value>> {
    let result = state
        .db_read(move |db| {
            let detail = load_artifact_detail(db, &artifact_id, revision_id.as_deref())?;
            let title = detail["revision"]["title"].as_str().unwrap_or("未命名作品");
            let rev_num = detail["revision"]["revision_number"].as_i64().unwrap_or(1);
            let kind = detail["artifact"]["kind"].as_str().unwrap_or("report");
            let generated = detail["revision"]["created_at"].as_str().unwrap_or("");
            let mut html = String::new();
            html.push_str("<!DOCTYPE html>\n<html lang=\"zh\">\n<head>\n<meta charset=\"utf-8\">\n");
            html.push_str(&format!("<title>{}</title>\n", html_escape(title)));
            html.push_str("<style>body{font-family:system-ui,'Microsoft YaHei',sans-serif;max-width:760px;margin:40px auto;padding:0 20px;line-height:1.8;color:#263a32}h2{margin-top:28px}.meta,.manifest{color:#7c8a79;font-size:13px}.body{white-space:pre-wrap}</style>\n</head>\n<body>\n");
            html.push_str(&format!("<h1>{}</h1>\n", html_escape(title)));
            html.push_str(&format!(
                "<p class=\"meta\">{} · 第 {} 版 · 生成于 {}</p>\n",
                html_escape(kind),
                rev_num,
                html_escape(generated)
            ));
            if let Some(sections) = detail["sections"].as_array() {
                for section in sections {
                    let id = section["id"].as_str().unwrap_or_default();
                    let heading = section["heading"].as_str().unwrap_or("小节");
                    let body = section["body"].as_str().unwrap_or_default();
                    html.push_str(&format!(
                        "<section id=\"section-{}\">\n<h2>{}</h2>\n<p class=\"body\">{}</p>\n</section>\n",
                        html_escape(id),
                        html_escape(heading),
                        html_escape(body)
                    ));
                }
            }
            let mut labels = std::collections::HashSet::new();
            let mut sources = Vec::new();
            if let Some(sections) = detail["sections"].as_array() {
                for section in sections {
                    if let Some(evidence) = section["evidence"].as_array() {
                        for item in evidence {
                            if labels.insert(item["label"].as_u64().unwrap_or(0)) {
                                sources.push(item);
                            }
                        }
                    }
                }
            }
            if !sources.is_empty() {
                html.push_str("<h2>引用来源</h2>\n<ul>\n");
                for item in &sources {
                    let label = item["label"].as_u64().unwrap_or(0);
                    let source_title = item["source_title"].as_str().unwrap_or("未知资料");
                    let page = item["page"].as_i64().map(|page| format!("，第 {page} 页")).unwrap_or_default();
                    html.push_str(&format!("<li>[{label}] {}{}</li>\n", html_escape(source_title), html_escape(&page)));
                }
                html.push_str("</ul>\n");
            }
            html.push_str("<h2>生成清单</h2>\n<ul class=\"manifest\">\n");
            for (key, value) in manifest_rows(&detail, "HTML") {
                html.push_str(&format!("<li>{}</li>\n", html_escape(&format!("{key}：{value}"))));
            }
            html.push_str("</ul>\n</body>\n</html>\n");
            Ok(json!({
                "artifact_id": artifact_id,
                "kind": kind,
                "revision_id": detail["revision"]["id"],
                "revision_number": rev_num,
                "title": title,
                "media_type": "text/html;charset=utf-8",
                "html": html,
            }))
        })
        .await?;
    Ok(Json(result))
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

    let raw_sections = parse_sections_from_markdown(&markdown, &title);
    if raw_sections.is_empty() {
        return Err(ApiError::validation("Markdown 内容为空，无法导入作品"));
    }
    let markers = parse_evidence_markers(&markdown);
    let legacy_refs = parse_legacy_references(&markdown);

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
        let secs = parse_sections_from_markdown(md, "默认");
        assert_eq!(secs.len(), 2);
        assert_eq!(secs[0].0.as_deref(), Some("sec-1"));
        assert_eq!(secs[0].1, "核心概念");
        assert_eq!(secs[0].2, "第一段 [1]。");
        assert_eq!(secs[1].0.as_deref(), Some("sec-2"));
        assert_eq!(secs[1].1, "自测题");
        assert_eq!(secs[1].2, "第二段 [2]。");

        let legacy = parse_legacy_references(md);
        assert_eq!(legacy.get(&1), Some(&("论文甲".to_owned(), Some(1))));
    }
}
