//! R3-T18 split: the manual editing surface of an artifact — one section
//! rewritten by the author, or an older revision restored as a new head. Both
//! keep the original evidence rows and only touch the sections involved.
use super::{
    ArtifactSection, EvidenceRow, extract_bracket_labels, insert_evidence_rows, load_artifact_detail,
    load_revision_evidence,
};
use crate::{
    ApiError, AppState, Result, id, jobs, now, optional_text, personalization::authorship, required,
};
use axum::{
    Json,
    extract::{Path, State},
};
use rusqlite::{OptionalExtension, TransactionBehavior, params};
use serde_json::Value;
use std::collections::HashMap;

pub(super) async fn edit_section(
    State(state): State<AppState>,
    Path((artifact_id, section_id)): Path<(String, String)>,
    Json(body): Json<Value>,
) -> Result<Json<Value>> {
    let base_revision_id = required(&body, "base_revision_id", 100)?;
    let new_heading = optional_text(&body, "heading", 400)?;
    let new_body = optional_text(&body, "body", 200_000)?;
    // R4-T17: the intent is the author's own classification of the change. It is
    // recorded with the revision so the attribution projection can keep a fact
    // correction, a temporary instruction and an ordinary edit apart. It never
    // changes the text and never turns a whole piece into self-written work.
    let intent = optional_text(&body, "intent", 40)?;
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

            let heading_changed = new_heading.is_some();
            let body_changed = new_body.is_some();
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
            // R3-T19: a layered explanation describes the body it was written
            // for. Once the heading or body is edited it is stale, so it is
            // dropped instead of explaining text that no longer exists;
            // untouched sections keep theirs through serde.
            if heading_changed || body_changed {
                sections[target_idx].layers = None;
            }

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
            if let Some(intent) = intent.as_deref() {
                // Same transaction as the revision: the signal and the revision
                // cannot disagree after a crash.
                let notebook_id: String = tx.query_row(
                    "SELECT notebook_id FROM artifacts WHERE id=?1",
                    [&artifact_id],
                    |r| r.get(0),
                )?;
                authorship::record_intent(
                    &tx,
                    &notebook_id,
                    &artifact_id,
                    &new_rev_id,
                    &section_id,
                    intent,
                    Some(&base_revision_id),
                )?;
                if intent == "preference" {
                    // The desktop path owns the whole loop: marking an edit as a
                    // preference also files the work under its purpose-derived
                    // genre, so three independently saved preferences can become
                    // one confirmable rule without a hidden API step. An
                    // explicit genre the author assigned earlier is kept.
                    let purpose: Option<String> = tx
                        .query_row(
                            "SELECT json_extract(scope_snapshot,'$.plan.purpose') FROM artifact_revisions WHERE id=?1",
                            [&new_rev_id],
                            |r| r.get(0),
                        )
                        .optional()?
                        .flatten();
                    let genre = crate::personalization::style::genre_for_purpose(purpose.as_deref());
                    crate::personalization::style::ensure_work_genre(&tx, &notebook_id, &artifact_id, &genre)?;
                }
            }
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

pub(super) async fn restore_revision(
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

