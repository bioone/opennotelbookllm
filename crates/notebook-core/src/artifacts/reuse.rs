//! phase-3 task-studio-reuse: one evidence/version/revision system for
//! structured artifacts. Three capabilities share the existing rows:
//!
//! * `dependencies` projects, per unit (section), which source/version/evidence
//!   rows it rests on and whether each still verifies against the workspace;
//! * `continue_artifact` starts another artifact kind from one evidence row or
//!   section, recording the same evidence identity and a retrievable job;
//! * `regenerate_section` re-runs the model for one unit only, re-anchoring its
//!   evidence to the current parse where the text is still present. Other units
//!   are copied byte-identically and the old revision stays readable. The live
//!   references are re-checked in the publishing transaction, so a source that
//!   is unlinked, republished or edited while the model is in flight cannot be
//!   published as a new basis: the call conflicts and the old revision stays
//!   current.
//!
//! Nothing here creates a table. The projection is derived from
//! `artifact_evidence`, `sources.version_id`, `source_versions` and `chunks`.
use super::{
    ARTIFACT_JOB, ArtifactSection, EvidenceRow, GENERATION_CLOSED, GenerationFailure,
    claim_gate,
    fail_artifact_job, insert_evidence_rows, journal_generation, load_artifact_detail,
    load_revision_evidence,
};
use crate::{
    ApiError, AppState, Result, id, job_steps, jobs, now, optional_text, providers, required,
    reports::{impact, merge}, retrieval, store, usage_ledger,
};
use axum::{
    Json,
    extract::{Path, State},
};
use rusqlite::{Connection, OptionalExtension, TransactionBehavior, params};
use serde_json::{Value, json};
use std::collections::{BTreeMap, HashMap, HashSet};

const UNIT_CURRENT: &str = "current";
const UNIT_STALE: &str = "stale";
const UNIT_SNAPSHOT_ONLY: &str = "snapshot_only";

fn severity(state: &str) -> u8 {
    match state {
        UNIT_STALE => 2,
        UNIT_SNAPSHOT_ONLY => 1,
        _ => 0,
    }
}

/// A unit's own text hash. The same rows must always project the same hash, so
/// it is the serialized section itself, not a view of the current sources.
fn unit_content_hash(section: &ArtifactSection) -> String {
    retrieval::hash(&serde_json::to_string(section).unwrap_or_default())
}

/// Everything one artifact revision currently rests on, grouped by unit. The
/// projection is deterministic: only the stored rows plus the live
/// `sources.version_id` / `chunks` rows decide each state.
pub(super) fn project(
    db: &Connection,
    artifact_id: &str,
    revision_id: Option<&str>,
) -> Result<Value> {
    let notebook_id: String = db
        .query_row(
            "SELECT notebook_id FROM artifacts WHERE id=?1",
            [artifact_id],
            |row| row.get(0),
        )
        .optional()?
        .ok_or_else(|| ApiError::missing("作品"))?;
    let target_revision = match revision_id {
        Some(revision) => revision.to_owned(),
        None => db
            .query_row(
                "SELECT current_revision_id FROM artifacts WHERE id=?1",
                [artifact_id],
                |row| row.get::<_, Option<String>>(0),
            )?
            .ok_or_else(|| ApiError::missing("作品版本"))?,
    };
    let (revision_number, sections_raw): (i64, String) = db
        .query_row(
            "SELECT revision_number, sections_json FROM artifact_revisions WHERE id=?1 AND artifact_id=?2",
            params![target_revision, artifact_id],
            |row| Ok((row.get(0)?, row.get(1)?)),
        )
        .optional()?
        .ok_or_else(|| ApiError::missing("作品版本"))?;
    let sections: Vec<ArtifactSection> = serde_json::from_str(&sections_raw)?;
    let evidence = load_revision_evidence(db, &target_revision)?;
    let mut by_section: HashMap<&str, Vec<&EvidenceRow>> = HashMap::new();
    for row in &evidence {
        by_section.entry(row.section_id.as_str()).or_default().push(row);
    }

    let mut overall_rank = 0u8;
    let mut units = Vec::with_capacity(sections.len());
    for section in &sections {
        let rows = by_section
            .get(section.id.as_str())
            .cloned()
            .unwrap_or_default();
        let mut unit_rank = 0u8;
        let mut dependencies = Vec::with_capacity(rows.len());
        for row in rows {
            let dependency = dependency_state(db, &notebook_id, row)?;
            unit_rank = unit_rank.max(severity(
                dependency["state"].as_str().unwrap_or(UNIT_CURRENT),
            ));
            dependencies.push(dependency);
        }
        overall_rank = overall_rank.max(unit_rank);
        let unit_status = match unit_rank {
            2 => UNIT_STALE,
            1 => UNIT_SNAPSHOT_ONLY,
            _ => UNIT_CURRENT,
        };
        units.push(json!({
            "section_id": section.id,
            "heading": section.heading,
            "content_hash": unit_content_hash(section),
            "status": unit_status,
            "affected": unit_status != UNIT_CURRENT,
            "dependencies": dependencies,
        }));
    }
    let overall = match overall_rank {
        2 => UNIT_STALE,
        1 => UNIT_SNAPSHOT_ONLY,
        _ => UNIT_CURRENT,
    };
    // R4-T19. The same rows answer "which sentence must change, and why":
    // sentence-level claims and reader anchors over the drifted evidence, plus
    // the pending reviewed-merge checkpoint when one exists.
    let impact = impact::project(db, artifact_id, &target_revision, &units)?;
    let merge_view = merge::view(db, artifact_id)?;
    Ok(json!({
        "artifact_id": artifact_id,
        "notebook_id": notebook_id,
        "revision_id": target_revision,
        "revision_number": revision_number,
        "status": overall,
        "units": units,
        "impact": impact,
        "merge": merge_view,
    }))
}

/// One evidence row against the workspace it now lives in. `stale` means the
/// source published a newer parse; `snapshot_only` means the link or the
/// current chunk cannot prove the text anymore. The saved snapshot text is
/// never replaced by the current text.
fn dependency_state(db: &Connection, notebook_id: &str, row: &EvidenceRow) -> Result<Value> {
    let mut state = UNIT_SNAPSHOT_ONLY;
    let mut reason = "引用没有可核对的资料或片段标识，只能查看保存的快照";
    let mut current_version_id: Option<String> = None;
    let mut current_content_hash: Option<String> = None;
    if let (Some(source_id), Some(chunk_id)) = (row.source_id.as_deref(), row.chunk_id.as_deref()) {
        let source: Option<(Option<String>, String)> = db
            .query_row(
                "SELECT s.version_id, s.status FROM sources s
                 JOIN notebook_sources ns ON ns.notebook_id=?1 AND ns.source_id=s.id
                 WHERE s.id=?2",
                params![notebook_id, source_id],
                |row| Ok((row.get(0)?, row.get(1)?)),
            )
            .optional()?;
        match source {
            None => reason = "资料已移出当前笔记本，只能查看保存的快照",
            Some((_, status)) if status != "ready" => {
                reason = "资料当前不可用，只能查看保存的快照";
            }
            Some((version, _)) => {
                current_version_id = version.clone();
                match (version.as_deref(), row.source_version_id.as_deref()) {
                    (Some(current), Some(snapshot)) if current == snapshot => {
                        let chunk: Option<String> = db
                            .query_row(
                                "SELECT content_hash FROM chunks WHERE id=?1 AND source_id=?2",
                                params![chunk_id, source_id],
                                |row| row.get(0),
                            )
                            .optional()?;
                        current_content_hash = chunk.clone();
                        match chunk {
                            Some(hash) if hash == row.content_hash => {
                                state = UNIT_CURRENT;
                                reason = "当前原文与作品保存的快照逐字一致";
                            }
                            Some(_) => {
                                state = UNIT_STALE;
                                reason = "当前版本中的该片段与作品快照不同";
                            }
                            None => reason = "引用片段已不在当前资料中，只能查看保存的快照",
                        }
                    }
                    (Some(_), Some(_)) => {
                        state = UNIT_STALE;
                        reason = "资料已发布新版本，引用指向生成时的版本";
                    }
                    _ => reason = "引用缺少版本标识，只能查看保存的快照",
                }
            }
        }
    }
    Ok(json!({
        "evidence_id": row.evidence_id,
        "label": row.label,
        "kind": row.kind,
        "source_id": row.source_id,
        "source_version_id": row.source_version_id,
        "chunk_id": row.chunk_id,
        "source_title": row.source_title,
        "page": row.page,
        "content_hash": row.content_hash,
        "state": state,
        "reason": reason,
        "current_version_id": current_version_id,
        "current_content_hash": current_content_hash,
    }))
}

/// Whether one evidence row is still pinned to the exact live parse a rewrite
/// would read. A row without a live source/chunk is an immutable snapshot and
/// cannot drift. A row with a live reference must still be a member of the
/// notebook, on the exact `sources.version_id` the row names, with the chunk
/// still carrying the same `content_hash` — the same rule `dependency_state`
/// projects as `current`, evaluated inside the transaction that publishes.
fn row_is_current(db: &Connection, notebook_id: &str, row: &EvidenceRow) -> Result<bool> {
    let Some(source_id) = row.source_id.as_deref() else {
        return Ok(true);
    };
    let (Some(version_id), Some(chunk_id)) =
        (row.source_version_id.as_deref(), row.chunk_id.as_deref())
    else {
        return Ok(false);
    };
    let member: Option<(Option<String>, String)> = db
        .query_row(
            "SELECT s.version_id, s.status FROM sources s
             JOIN notebook_sources ns ON ns.notebook_id=?1 AND ns.source_id=s.id
             WHERE s.id=?2",
            params![notebook_id, source_id],
            |row| Ok((row.get(0)?, row.get(1)?)),
        )
        .optional()?;
    let Some((Some(current_version), status)) = member else {
        return Ok(false);
    };
    if status != "ready" || current_version != version_id {
        return Ok(false);
    }
    let hash: Option<String> = db
        .query_row(
            "SELECT content_hash FROM chunks WHERE id=?1 AND source_id=?2",
            params![chunk_id, source_id],
            |row| row.get(0),
        )
        .optional()?;
    Ok(hash.as_deref() == Some(row.content_hash.as_str()))
}

/// Whether any row in `rows` has drifted from the workspace; `false` means the
/// whole set is still exactly what the model was shown. Callers decide the
/// user-facing conflict message.
fn any_drifted_row(db: &Connection, notebook_id: &str, rows: &[EvidenceRow]) -> Result<bool> {
    for row in rows {
        if !row_is_current(db, notebook_id, row)? {
            return Ok(true);
        }
    }
    Ok(false)
}

/// The current parse of one evidence row, for a rewrite. When the source still
/// is a member and the same text (or chunk) exists in its current parse, the
/// row moves to that parse; otherwise the saved snapshot is kept, so a rewrite
/// never silently quotes a different text.
fn resolve_current_row(
    db: &Connection,
    notebook_id: &str,
    row: &EvidenceRow,
) -> Result<EvidenceRow> {
    let (Some(source_id), Some(chunk_id)) = (row.source_id.as_deref(), row.chunk_id.as_deref())
    else {
        return Ok(row.clone());
    };
    let member: Option<(Option<String>, String)> = db
        .query_row(
            "SELECT s.version_id, s.status FROM sources s
             JOIN notebook_sources ns ON ns.notebook_id=?1 AND ns.source_id=s.id
             WHERE s.id=?2",
            params![notebook_id, source_id],
            |row| Ok((row.get(0)?, row.get(1)?)),
        )
        .optional()?;
    let Some((Some(current_version), status)) = member else {
        return Ok(row.clone());
    };
    if status != "ready" || row.source_version_id.as_deref() == Some(current_version.as_str()) {
        return Ok(row.clone());
    }
    let current: Option<(String, String, String, Option<i64>)> = db
        .query_row(
            "SELECT id,content,content_hash,page FROM chunks WHERE id=?1 AND source_id=?2",
            params![chunk_id, source_id],
            |row| Ok((row.get(0)?, row.get(1)?, row.get(2)?, row.get(3)?)),
        )
        .optional()?
        .or_else(|| {
            db.query_row(
                "SELECT id,content,content_hash,page FROM chunks WHERE source_id=?1 AND content_hash=?2 ORDER BY ordinal LIMIT 1",
                params![source_id, row.content_hash],
                |row| Ok((row.get(0)?, row.get(1)?, row.get(2)?, row.get(3)?)),
            )
            .optional()
            .ok()
            .flatten()
        });
    let Some((chunk_id, content, content_hash, page)) = current else {
        return Ok(row.clone());
    };
    let mut resolved = row.clone();
    resolved.source_version_id = Some(current_version);
    resolved.chunk_id = Some(chunk_id);
    resolved.content = content;
    resolved.content_hash = content_hash;
    resolved.page = page;
    Ok(resolved)
}

pub(super) async fn dependencies_route(
    State(state): State<AppState>,
    Path((artifact_id, revision_id)): Path<(String, String)>,
) -> Result<Json<Value>> {
    Ok(Json(
        state
            .db_read(move |db| project(db, &artifact_id, Some(&revision_id)))
            .await?,
    ))
}

/// Start another artifact from one piece of evidence (or a whole section),
/// seeded with that evidence and source/version scope. The new revision keeps
/// the originating `evidence_id` and its source/version/chunk identity, and a
/// completed `artifact_generate` job points at it through the existing result
/// path, so the task center and notification views can reopen it.
pub(super) async fn continue_artifact_route(
    State(state): State<AppState>,
    Path(notebook_id): Path<String>,
    Json(body): Json<Value>,
) -> Result<Json<Value>> {
    let artifact_id = required(&body, "artifact_id", 100)?;
    let revision_id = required(&body, "revision_id", 100)?;
    let kind = super::validate_kind(optional_text(&body, "kind", 40)?)?;
    let title = optional_text(&body, "title", 200)?
        .map(|text| text.trim().to_owned())
        .filter(|text| !text.is_empty());
    let evidence_id = optional_text(&body, "evidence_id", 100)?;
    let section_id = optional_text(&body, "section_id", 120)?;
    if evidence_id.is_none() && section_id.is_none() {
        return Err(ApiError::validation("请提供要沿用的证据或章节"));
    }

    let detail = state
        .db(move |db| {
            store::notebook(db, &notebook_id)?;
            let (owner, artifact_kind): (String, String) = db
                .query_row(
                    "SELECT notebook_id, kind FROM artifacts WHERE id=?1",
                    [&artifact_id],
                    |row| Ok((row.get(0)?, row.get(1)?)),
                )
                .optional()?
                .ok_or_else(|| ApiError::missing("作品"))?;
            if owner != notebook_id {
                return Err(ApiError::missing("作品"));
            }
            let revision_number: i64 = db
                .query_row(
                    "SELECT revision_number FROM artifact_revisions WHERE id=?1 AND artifact_id=?2",
                    params![revision_id, artifact_id],
                    |row| row.get(0),
                )
                .optional()?
                .ok_or_else(|| ApiError::missing("作品版本"))?;
            let sections_raw: String = db.query_row(
                "SELECT sections_json FROM artifact_revisions WHERE id=?1 AND artifact_id=?2",
                params![revision_id, artifact_id],
                |row| row.get(0),
            )?;
            let sections: Vec<ArtifactSection> = serde_json::from_str(&sections_raw)?;
            let evidence = load_revision_evidence(db, &revision_id)?;

            let seeds: Vec<EvidenceRow> = if let Some(wanted) = evidence_id.as_deref() {
                let row = evidence
                    .iter()
                    .find(|row| row.evidence_id == wanted)
                    .cloned()
                    .ok_or_else(|| ApiError::missing("作品证据"))?;
                vec![row]
            } else {
                let wanted = section_id
                    .as_deref()
                    .ok_or_else(|| ApiError::validation("请提供要沿用的证据或章节"))?;
                let _ = sections
                    .iter()
                    .find(|section| section.id == wanted)
                    .ok_or_else(|| ApiError::missing("作品章节"))?;
                let rows = evidence
                    .iter()
                    .filter(|row| row.section_id == wanted)
                    .cloned()
                    .collect::<Vec<_>>();
                if rows.is_empty() {
                    return Err(ApiError::validation("该章节没有可沿用的证据"));
                }
                rows
            };

            let heading = {
                let first = &seeds[0];
                let text = if seeds.len() == 1 {
                    first.source_title.trim()
                } else {
                    sections
                        .iter()
                        .find(|section| section.id == first.section_id)
                        .map(|section| section.heading.trim())
                        .unwrap_or("")
                };
                if text.is_empty() {
                    "证据".to_owned()
                } else {
                    text.chars().take(120).collect()
                }
            };
            let body = seeds
                .iter()
                .map(|row| format!("{} [{}]", row.content.trim_end(), row.label))
                .collect::<Vec<_>>()
                .join("\n\n");
            let new_section_id = format!("sec-{}", id());
            let mut seed_rows = seeds.clone();
            for row in &mut seed_rows {
                row.section_id = new_section_id.clone();
            }
            let evidence_ids = seed_rows
                .iter()
                .map(|row| row.evidence_id.clone())
                .collect::<Vec<_>>();
            // R4-T03 consistency: a reused/regenerated section passes the same
            // claim gate as freshly generated text. A resolvable [n] alone is
            // not support, so a copied claim cannot inherit "supported".
            let section_evidence = seed_rows
                .iter()
                .map(|row| claim_gate::ClaimEvidence {
                    label: row.label,
                    source_title: &row.source_title,
                    content: &row.content,
                })
                .collect::<Vec<_>>();
            let claim_checks = claim_gate::gate_section(&new_section_id, &body, &section_evidence);
            let status = if evidence_ids.is_empty() || claim_checks.iter().any(|check| !check.trusted()) {
                "needs_review"
            } else {
                "supported"
            };
            let new_sections = vec![ArtifactSection {
                id: new_section_id,
                heading,
                body,
                edited_by_user: false,
                status: status.into(),
                evidence_ids,
                layers: None,
            }];

            let mut source_ids = seeds
                .iter()
                .filter_map(|row| row.source_id.clone())
                .collect::<HashSet<_>>()
                .into_iter()
                .collect::<Vec<_>>();
            source_ids.sort_unstable();
            let mut source_versions = BTreeMap::new();
            for row in &seeds {
                if let (Some(source), Some(version)) =
                    (row.source_id.as_deref(), row.source_version_id.as_deref())
                {
                    source_versions.insert(source.to_owned(), version.to_owned());
                }
            }
            let identity = seeds
                .iter()
                .map(|row| {
                    json!({
                        "evidence_id": row.evidence_id,
                        "source_id": row.source_id,
                        "source_version_id": row.source_version_id,
                        "chunk_id": row.chunk_id,
                        "content_hash": row.content_hash,
                    })
                })
                .collect::<Vec<_>>();
            let single = (seeds.len() == 1).then(|| &seeds[0]);
            let default_title = {
                let label = if seeds.len() == 1 {
                    seeds[0].source_title.trim().to_owned()
                } else {
                    String::new()
                };
                let label = if label.is_empty() {
                    super::default_title_for(&kind).to_owned()
                } else {
                    label
                };
                format!("{label} · 证据续作")
            };
            let effective_title = title
                .unwrap_or(default_title)
                .chars()
                .take(200)
                .collect::<String>();
            let scope_snapshot = json!({
                "notebook_id": notebook_id,
                "source_ids": source_ids,
                "source_versions": source_versions,
                "seeded_from": {
                    "artifact_id": artifact_id,
                    "artifact_kind": artifact_kind,
                    "revision_id": revision_id,
                    "revision_number": revision_number,
                    "evidence_id": single.map(|row| row.evidence_id.clone()),
                    "evidence_ids": seeds.iter().map(|row| row.evidence_id.clone()).collect::<Vec<_>>(),
                    "source_id": single.and_then(|row| row.source_id.clone()),
                    "source_version_id": single.and_then(|row| row.source_version_id.clone()),
                    "identity": identity,
                },
            });

            let new_artifact_id = id();
            let new_revision_id = id();
            let job_id = id();
            let ts = now();
            let tx = db.transaction_with_behavior(TransactionBehavior::Immediate)?;
            tx.execute(
                "INSERT INTO artifacts(id, notebook_id, kind, title, current_revision_id, created_at, updated_at)
                 VALUES(?1, ?2, ?3, ?4, ?5, ?6, ?6)",
                params![new_artifact_id, notebook_id, kind, effective_title, new_revision_id, ts],
            )?;
            let result = json!({
                "artifact_id": new_artifact_id,
                "revision_id": new_revision_id,
                "revision_number": 1,
            });
            tx.execute(
                "INSERT INTO jobs(id, kind, status, phase, notebook_id, created_at, updated_at, progress_done, progress_total, result, resumable, remote_state)
                 VALUES(?1, ?2, 'completed', 'done', ?3, ?4, ?4, 2, 2, ?5, 0, 'none')",
                params![job_id, ARTIFACT_JOB, notebook_id, ts, result.to_string()],
            )?;
            tx.execute(
                "INSERT INTO artifact_revisions(id, artifact_id, revision_number, parent_revision_id, origin, template_id, template_prompt_hash, provider_id, model_name, job_id, scope_snapshot, title, sections_json, created_at)
                 VALUES(?1, ?2, 1, NULL, 'generated', NULL, NULL, NULL, NULL, ?3, ?4, ?5, ?6, ?7)",
                params![
                    new_revision_id,
                    new_artifact_id,
                    job_id,
                    scope_snapshot.to_string(),
                    effective_title,
                    serde_json::to_string(&new_sections)?,
                    ts
                ],
            )?;
            insert_evidence_rows(&tx, &new_artifact_id, &new_revision_id, &seed_rows)?;
            job_steps::emit_event(&tx, &job_id, None, "job_completed", &result)?;
            let detail = load_artifact_detail(&tx, &new_artifact_id, Some(&new_revision_id))?;
            tx.commit()?;
            Ok(detail)
        })
        .await?;
    Ok(Json(detail))
}

/// SQLite's single-transaction flow above is kept explicit: one artifact, one
/// revision and one completed job either all exist or none do.
struct BaseRevision {
    notebook_id: String,
    title: String,
    template_id: Option<String>,
    template_prompt_hash: Option<String>,
    scope_snapshot: String,
    sections: Vec<ArtifactSection>,
    evidence: Vec<EvidenceRow>,
}

fn load_base(db: &Connection, artifact_id: &str, revision_id: &str) -> Result<BaseRevision> {
    let notebook_id: String = db
        .query_row(
            "SELECT notebook_id FROM artifacts WHERE id=?1",
            [artifact_id],
            |row| row.get(0),
        )
        .optional()?
        .ok_or_else(|| ApiError::missing("作品"))?;
    let (title, template_id, template_prompt_hash, scope_snapshot, sections_raw): (
        String,
        Option<String>,
        Option<String>,
        String,
        String,
    ) = db
        .query_row(
            "SELECT title, template_id, template_prompt_hash, scope_snapshot, sections_json
             FROM artifact_revisions WHERE id=?1 AND artifact_id=?2",
            params![revision_id, artifact_id],
            |row| {
                Ok((
                    row.get(0)?,
                    row.get(1)?,
                    row.get(2)?,
                    row.get(3)?,
                    row.get(4)?,
                ))
            },
        )
        .optional()?
        .ok_or_else(|| ApiError::missing("作品版本"))?;
    Ok(BaseRevision {
        notebook_id,
        title,
        template_id,
        template_prompt_hash,
        scope_snapshot,
        sections: serde_json::from_str(&sections_raw)?,
        evidence: load_revision_evidence(db, revision_id)?,
    })
}

fn regeneration_prompt(heading: &str, body: &str, rows: &[EvidenceRow]) -> String {
    let mut evidence = String::new();
    for (index, row) in rows.iter().enumerate() {
        let page = row
            .page
            .map(|page| format!("，第 {page} 页"))
            .unwrap_or_default();
        evidence.push_str(&format!(
            "[{}] {}{}：\n{}\n\n",
            index + 1,
            row.source_title,
            page,
            row.content
        ));
    }
    format!(
        "请只重写下面这一节。只使用给出的证据，在事实处保留方括号编号引用（如 [1]），不要编造未提供的编号；只输出这一节正文，不要输出任何标题行，也不要输出其他小节。\n\n小节标题：{heading}\n\n当前正文：\n{body}\n\n可用证据：\n{evidence}"
    )
}

/// Strip any heading line the model added and require at least one verifiable
/// `[n]` reference, so a rewrite cannot silently become uncited text.
fn parse_regenerated(answer: &str, max_label: usize) -> Result<(String, Vec<usize>)> {
    let normalized = answer.replace("\r\n", "\n");
    let body = normalized
        .lines()
        .filter(|line| !line.trim_start().starts_with('#'))
        .collect::<Vec<_>>()
        .join("\n")
        .trim()
        .to_owned();
    if body.is_empty() {
        return Err(ApiError::provider("模型未返回可用的章节内容"));
    }
    let labels = retrieval::parse_citation_labels(&body, max_label)?;
    if labels.is_empty() {
        return Err(ApiError::provider(
            "模型没有给出要求的 [n] 证据引用，未发布新版本",
        ));
    }
    Ok((body, labels))
}

pub(super) async fn regenerate_section_route(
    State(state): State<AppState>,
    Path((artifact_id, section_id)): Path<(String, String)>,
    Json(body): Json<Value>,
) -> Result<Json<Value>> {
    let base_revision_id = required(&body, "base_revision_id", 100)?;
    let provider_id = optional_text(&body, "provider_id", 100)?;
    let candidate_id = optional_text(&body, "candidate_id", 120)?;
    let publish_candidate = body
        .get("candidate")
        .and_then(Value::as_bool)
        .unwrap_or(false);
    let decision = merge::Decision::parse(optional_text(&body, "decision", 20)?.as_deref())?;
    // R4-T19. A reviewed decision never spends a model call: it validates the
    // stored checkpoint and the current revision inside one write transaction.
    // An undecided manual conflict is refused there instead of overwriting.
    if candidate_id.is_some() || decision != merge::Decision::Auto {
        let candidate_id = candidate_id
            .ok_or_else(|| ApiError::validation("请提供要审的候选编号，先生成候选修订再决定"))?;
        let detail = state
            .db(move |db| {
                decide_candidate(
                    db,
                    &artifact_id,
                    &base_revision_id,
                    &candidate_id,
                    &section_id,
                    decision,
                )
            })
            .await?;
        return Ok(Json(detail));
    }

    let base = {
        let artifact_id = artifact_id.clone();
        let base_revision_id = base_revision_id.clone();
        state
            .db_read(move |db| {
                let base = load_base(db, &artifact_id, &base_revision_id)?;
                let current: Option<String> = db.query_row(
                    "SELECT current_revision_id FROM artifacts WHERE id=?1",
                    [&artifact_id],
                    |row| row.get(0),
                )?;
                if current.as_deref() != Some(base_revision_id.as_str()) {
                    return Err(jobs::conflict(
                        "作品已有新修订，未覆盖当前版本，请刷新后重试",
                    ));
                }
                Ok(base)
            })
            .await?
    };
    let target = base
        .sections
        .iter()
        .position(|section| section.id == section_id)
        .ok_or_else(|| ApiError::missing("作品章节"))?;
    let rows = base
        .evidence
        .iter()
        .filter(|row| row.section_id == section_id && row.kind == "source")
        .cloned()
        .collect::<Vec<_>>();
    if rows.is_empty() {
        return Err(ApiError::validation("该章节没有可用的资料引用，无法按证据重做"));
    }
    let notebook_id = base.notebook_id.clone();
    let resolved = {
        let notebook_id = notebook_id.clone();
        state
            .db_read(move |db| {
                let resolved = rows
                    .iter()
                    .map(|row| resolve_current_row(db, &notebook_id, row))
                    .collect::<Result<Vec<_>>>()?;
                // A source that is already unlinked or re-parsed past repair
                // must not reach the provider at all: dispatching would spend
                // a measured request to publish text nothing can cite.
                if any_drifted_row(db, &notebook_id, &resolved)? {
                    return Err(jobs::conflict(
                        "资料已在重做开始前移出或原文已变化，未派发重写请求，请刷新后重试",
                    ));
                }
                Ok(resolved)
            })
            .await?
    };

    let provider = providers::snapshot(&state, provider_id).await?;
    let resolved_provider_id = provider["id"].as_str().map(str::to_owned);
    let resolved_model_name = provider["chat_model"].as_str().map(str::to_owned);
    let prompt = regeneration_prompt(
        &base.sections[target].heading,
        &base.sections[target].body,
        &resolved,
    );
    let job_id = id();
    let input_digest = retrieval::hash(
        &json!([
            artifact_id,
            base_revision_id,
            section_id,
            resolved
                .iter()
                .map(|row| json!([
                    row.evidence_id,
                    row.source_id,
                    row.source_version_id,
                    row.chunk_id,
                    row.content_hash
                ]))
                .collect::<Vec<_>>()
        ])
        .to_string(),
    );
    let step_id = {
        let jid = job_id.clone();
        let notebook = notebook_id.clone();
        state
            .db(move |db| {
                let tx = db.transaction_with_behavior(TransactionBehavior::Immediate)?;
                let ts = now();
                tx.execute(
                    "INSERT INTO jobs(id, kind, status, phase, source_id, notebook_id, created_at, updated_at, progress_done, progress_total, resumable, remote_state)
                     VALUES(?1, ?2, 'running', 'provider', NULL, ?3, ?4, ?4, 1, 2, 0, 'none')",
                    params![jid, ARTIFACT_JOB, notebook, ts],
                )?;
                let step = journal_generation(&tx, &jid, &input_digest)?;
                tx.commit()?;
                Ok(step)
            })
            .await?
    };

    let messages = [json!({ "role": "user", "content": prompt })];
    let request = usage_ledger::track(
        &job_id,
        providers::chat(&state, &provider, crate::notebook_chat::SYSTEM, &messages),
    );
    let response = tokio::select! {
        biased;
        stopped = super::schedule::wait_until_stopped(&state, &job_id) => {
            return match stopped {
                Ok(()) => Err(jobs::conflict(GENERATION_CLOSED)),
                Err(error) => Err(fail_artifact_job(&state, &job_id, &step_id, error, GenerationFailure::UnknownRemote).await),
            };
        }
        result = request => result,
    };
    let answer = match response {
        Ok((answer, _usage)) => answer,
        Err(error) => {
            return Err(
                fail_artifact_job(&state, &job_id, &step_id, error, GenerationFailure::Provider)
                    .await,
            );
        }
    };
    let (new_body, labels) = match parse_regenerated(&answer, resolved.len()) {
        Ok(parsed) => parsed,
        Err(error) => {
            return Err(
                fail_artifact_job(&state, &job_id, &step_id, error, GenerationFailure::Provider)
                    .await,
            );
        }
    };

    let BaseRevision {
        notebook_id,
        title,
        template_id,
        template_prompt_hash,
        scope_snapshot,
        mut sections,
        evidence,
    } = base;
    let manual_edit_at_base = sections[target].edited_by_user;
    let new_revision_id = id();
    let jid_publish = job_id.clone();
    let sid_publish = step_id.clone();
    let target_section_id = section_id.clone();
    let detail = state
        .db(move |db| {
            let tx = db.transaction_with_behavior(TransactionBehavior::Immediate)?;
            let (current, max_number): (Option<String>, i64) = tx.query_row(
                "SELECT a.current_revision_id, COALESCE((SELECT MAX(revision_number) FROM artifact_revisions WHERE artifact_id=a.id), 0)
                 FROM artifacts a WHERE a.id=?1 AND a.notebook_id=?2",
                params![artifact_id, notebook_id],
                |row| Ok((row.get(0)?, row.get(1)?)),
            )?;
            if current.as_deref() != Some(base_revision_id.as_str()) {
                return Err(jobs::conflict(
                    "生成期间作品已有新修订，未覆盖当前版本，请刷新后重试",
                ));
            }
            // The model read `resolved` when it was dispatched. Re-check every
            // live reference inside the publishing transaction: an unlink,
            // republish or changed chunk after dispatch must roll this back
            // and keep the old revision current instead of writing a new one
            // whose dependency projection immediately says `snapshot_only`.
            if any_drifted_row(&tx, &notebook_id, &resolved)? {
                return Err(jobs::conflict(
                    "生成期间资料关联、版本或引用原文已变化，未发布新版本，已有作品保持不变",
                ));
            }
            if !job_steps::complete_step(
                &tx,
                &sid_publish,
                &jid_publish,
                "generate_sections",
                &json!({ "sections": 1, "regenerated_section_id": target_section_id }),
            )? {
                return Err(jobs::conflict(GENERATION_CLOSED));
            }

            let mut evidence_ids = Vec::with_capacity(labels.len());
            let mut target_rows = Vec::with_capacity(labels.len());
            for label in &labels {
                let row = resolved[*label - 1].clone();
                evidence_ids.push(row.evidence_id.clone());
                let mut row = row;
                row.section_id = target_section_id.clone();
                row.label = *label;
                target_rows.push(row);
            }
            // R4-T03 consistency: a regenerated unit passes the same claim gate
            // as fresh generation; a resolvable [n] alone must not publish a
            // contradiction as supported.
            let section_evidence = target_rows
                .iter()
                .map(|row| claim_gate::ClaimEvidence {
                    label: row.label,
                    source_title: &row.source_title,
                    content: &row.content,
                })
                .collect::<Vec<_>>();
            let claim_checks =
                claim_gate::gate_section(&target_section_id, &new_body, &section_evidence);
            let status = if evidence_ids.is_empty()
                || claim_checks.iter().any(|check| !check.trusted())
            {
                "needs_review"
            } else {
                "supported"
            };
            let candidate_section = ArtifactSection {
                id: target_section_id.clone(),
                heading: sections[target].heading.clone(),
                body: new_body.clone(),
                edited_by_user: false,
                status: status.into(),
                evidence_ids,
                layers: None,
            };
            let ts = now();
            let mut merge_payload = Value::Null;
            let mut detail;
            if publish_candidate {
                // A candidate is a proposal, not a revision: it takes no
                // revision number (a manual edit right after the review must
                // not collide with it) and never becomes current before a
                // person decides. The exact section and evidence the model
                // produced are stored in the checkpoint, so `accept` needs no
                // second model call.
                let mut candidate_sections = sections.clone();
                candidate_sections[target] = candidate_section.clone();
                let diff = merge::section_diffs(&sections, &candidate_sections);
                let candidate_id = format!("cand-{}", id());
                let checkpoint = merge::candidate_checkpoint(
                    &artifact_id,
                    &base_revision_id,
                    max_number,
                    &candidate_id,
                    &target_section_id,
                    manual_edit_at_base,
                    candidate_section,
                    target_rows,
                    resolved_provider_id,
                    resolved_model_name,
                    jid_publish.clone(),
                    diff.clone(),
                );
                merge::save_checkpoint(&tx, &artifact_id, &checkpoint)?;
                merge_payload = merge::review_payload(&checkpoint, diff, None);
                let result = json!({
                    "artifact_id": artifact_id,
                    "candidate": true,
                    "candidate_id": candidate_id,
                    "base_revision_id": base_revision_id,
                    "regenerated_section_id": target_section_id,
                });
                if tx.execute(
                    "UPDATE jobs SET status='completed', phase='done', progress_done=2, progress_total=2, result=?1, updated_at=?2
                     WHERE id=?3 AND status='running' AND result IS NULL",
                    params![result.to_string(), ts, jid_publish],
                )? != 1
                {
                    return Err(jobs::conflict(GENERATION_CLOSED));
                }
                job_steps::emit_event(&tx, &jid_publish, None, "job_completed", &result)?;
                detail = load_artifact_detail(&tx, &artifact_id, Some(&base_revision_id))?;
            } else {
                sections[target] = candidate_section;
                // Untouched units keep their exact rows; the rewritten unit's
                // rows keep their evidence identity and only move to the
                // current parse.
                let mut next_evidence: Vec<EvidenceRow> = evidence
                    .iter()
                    .filter(|row| row.section_id != target_section_id)
                    .cloned()
                    .collect();
                next_evidence.extend(target_rows);

                let mut scope: Value =
                    serde_json::from_str(&scope_snapshot).unwrap_or_else(|_| json!({}));
                if let Some(fields) = scope.as_object_mut() {
                    fields.insert(
                        "regenerated_section_id".into(),
                        json!(target_section_id.clone()),
                    );
                }
                tx.execute(
                    "INSERT INTO artifact_revisions(id, artifact_id, revision_number, parent_revision_id, origin, template_id, template_prompt_hash, provider_id, model_name, job_id, scope_snapshot, title, sections_json, created_at)
                     VALUES(?1, ?2, ?3, ?4, 'generated', ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12, ?13)",
                    params![
                        new_revision_id,
                        artifact_id,
                        max_number + 1,
                        base_revision_id,
                        template_id,
                        template_prompt_hash,
                        resolved_provider_id,
                        resolved_model_name,
                        jid_publish,
                        scope.to_string(),
                        title,
                        serde_json::to_string(&sections)?,
                        ts
                    ],
                )?;
                insert_evidence_rows(&tx, &artifact_id, &new_revision_id, &next_evidence)?;
                tx.execute(
                    "UPDATE artifacts SET current_revision_id=?1, updated_at=?2 WHERE id=?3",
                    params![new_revision_id, ts, artifact_id],
                )?;
                let result = json!({
                    "artifact_id": artifact_id,
                    "revision_id": new_revision_id,
                    "revision_number": max_number + 1,
                    "regenerated_section_id": target_section_id,
                    "candidate": false,
                });
                if tx.execute(
                    "UPDATE jobs SET status='completed', phase='done', progress_done=2, progress_total=2, result=?1, updated_at=?2
                     WHERE id=?3 AND status='running' AND result IS NULL",
                    params![result.to_string(), ts, jid_publish],
                )? != 1
                {
                    return Err(jobs::conflict(GENERATION_CLOSED));
                }
                job_steps::emit_event(&tx, &jid_publish, None, "job_completed", &result)?;
                detail = load_artifact_detail(&tx, &artifact_id, Some(&new_revision_id))?;
            }
            if !merge_payload.is_null() {
                detail["merge"] = merge_payload;
            }
            tx.commit()?;
            Ok(detail)
        })
        .await;

    match detail {
        Ok(value) => Ok(Json(value)),
        Err(error) => Err(
            fail_artifact_job(&state, &job_id, &step_id, error, GenerationFailure::Publish).await,
        ),
    }
}

/// R4-T19. Apply one reviewed decision without a model call. The candidate,
/// the checkpoint and the current revision are re-checked inside one immediate
/// transaction: a review whose base moved conflicts and writes nothing, and a
/// manually edited section is only replaced when the decision is `accept`.
fn decide_candidate(
    db: &mut Connection,
    artifact_id: &str,
    base_revision_id: &str,
    candidate_id: &str,
    section_id: &str,
    decision: merge::Decision,
) -> Result<Value> {
    let tx = db.transaction_with_behavior(TransactionBehavior::Immediate)?;
    let checkpoint = merge::load_checkpoint(&tx, artifact_id)?
        .ok_or_else(|| jobs::conflict("没有待审的候选修订，先生成候选修订再决定"))?;
    if checkpoint["candidate_id"].as_str() != Some(candidate_id) {
        return Err(jobs::conflict("待审候选已变化，请刷新后重试"));
    }
    if checkpoint["section_id"].as_str() != Some(section_id) {
        return Err(jobs::conflict("待审候选不属于该章节，请刷新后重试"));
    }
    let (current, max_number): (Option<String>, i64) = tx.query_row(
        "SELECT a.current_revision_id, COALESCE((SELECT MAX(revision_number) FROM artifact_revisions WHERE artifact_id=a.id), 0)
         FROM artifacts a WHERE a.id=?1",
        [artifact_id],
        |row| Ok((row.get(0)?, row.get(1)?)),
    )?;
    if current.as_deref() != Some(base_revision_id) {
        return Err(jobs::conflict(
            "作品已有新修订，待审候选已失效，请刷新后重试",
        ));
    }
    let base = load_base(&tx, artifact_id, base_revision_id)?;
    let candidate_section: ArtifactSection =
        serde_json::from_value(checkpoint["candidate"]["section"].clone())
            .map_err(|_| ApiError::internal("待审候选内容无效，请重新生成"))?;
    let candidate_evidence: Vec<EvidenceRow> =
        serde_json::from_value(checkpoint["candidate"]["evidence"].clone())
            .map_err(|_| ApiError::internal("待审候选证据无效，请重新生成"))?;
    let manual_edit = base
        .sections
        .iter()
        .find(|section| section.id == section_id)
        .map(|section| section.edited_by_user)
        .unwrap_or(false);
    let (sections, mut summary) = merge::merge_sections(
        &base.sections,
        &[candidate_section],
        section_id,
        decision,
        manual_edit,
    )?;
    summary["base_revision_id"] = json!(base_revision_id);
    summary["candidate_id"] = json!(candidate_id);
    let mut next_checkpoint = checkpoint.clone();
    next_checkpoint["state"] = json!("decided");
    next_checkpoint["decision"] = summary["decision"].clone();
    next_checkpoint["updated_at"] = json!(now());
    let applied = summary["applied"].as_bool().unwrap_or(false);
    let mut detail;
    let payload;
    if applied {
        let new_revision_id = id();
        let ts = now();
        let mut next_evidence: Vec<EvidenceRow> = base
            .evidence
            .iter()
            .filter(|row| row.section_id != section_id)
            .cloned()
            .collect();
        next_evidence.extend(
            candidate_evidence
                .iter()
                .filter(|row| row.section_id == section_id)
                .cloned(),
        );
        let mut scope: Value =
            serde_json::from_str(&base.scope_snapshot).unwrap_or_else(|_| json!({}));
        if let Some(fields) = scope.as_object_mut() {
            fields.insert(
                "merge".into(),
                json!({
                    "base_revision_id": base_revision_id,
                    "candidate_id": candidate_id,
                    "section_id": section_id,
                    "decision": summary["decision"].clone(),
                }),
            );
        }
        tx.execute(
            "INSERT INTO artifact_revisions(id, artifact_id, revision_number, parent_revision_id, origin, template_id, template_prompt_hash, provider_id, model_name, job_id, scope_snapshot, title, sections_json, created_at)
             VALUES(?1, ?2, ?3, ?4, 'generated', ?5, ?6, NULL, NULL, NULL, ?7, ?8, ?9, ?10)",
            params![
                new_revision_id,
                artifact_id,
                max_number + 1,
                base_revision_id,
                base.template_id,
                base.template_prompt_hash,
                scope.to_string(),
                base.title,
                serde_json::to_string(&sections)?,
                ts
            ],
        )?;
        insert_evidence_rows(&tx, artifact_id, &new_revision_id, &next_evidence)?;
        tx.execute(
            "UPDATE artifacts SET current_revision_id=?1, updated_at=?2 WHERE id=?3",
            params![new_revision_id, ts, artifact_id],
        )?;
        next_checkpoint["applied_revision_id"] = json!(new_revision_id);
        merge::save_checkpoint(&tx, artifact_id, &next_checkpoint)?;
        let diff = merge::diff_revisions(&tx, artifact_id, base_revision_id, &new_revision_id)?;
        payload = merge::review_payload(&next_checkpoint, diff, Some(&new_revision_id));
        detail = load_artifact_detail(&tx, artifact_id, Some(&new_revision_id))?;
    } else {
        next_checkpoint["applied_revision_id"] = Value::Null;
        merge::save_checkpoint(&tx, artifact_id, &next_checkpoint)?;
        let diff = checkpoint["diff"].clone();
        payload = merge::review_payload(&next_checkpoint, diff, None);
        detail = load_artifact_detail(&tx, artifact_id, Some(base_revision_id))?;
    }
    detail["merge"] = payload;
    tx.commit()?;
    Ok(detail)
}

pub(super) use continue_artifact_route as continue_artifact;
pub(super) use dependencies_route as dependencies;
pub(super) use regenerate_section_route as regenerate_section;
