//! R3-T18: the blind A/B review surface, split out of `style.rs`.
//!
//! Everything here is about one review: the sealed pair, the rigor comparison
//! that must hold before it is offered, the two model dispatches anchored in the
//! shared usage ledger (`style_jobs`) and the author's decision. The rule
//! derivation and the reviewable rule surface stay in `style.rs`; the two
//! modules share one `app_settings` document.
use super::style::{
    MAX_DRAFT_CHARS, MAX_GENRE, MAX_REVIEWS, action_label, caveat_markers, compose_block, labels,
    limit_set, load, measures, normalize_genre, plan, record_style_signal, resolve_snippets,
    restore_blocks_writes, rule_ref_json, save,
};
use crate::personalization::{authorship, repo};
use crate::{
    ApiError, AppState, Result, artifacts, id, jobs, optional_text, providers, required, retrieval,
    store, usage_ledger,
};
use axum::{
    Json,
    extract::{Path, State},
};
use rusqlite::{Connection, OptionalExtension, TransactionBehavior, params};
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use std::collections::BTreeMap;

#[derive(Clone, Debug, Serialize, Deserialize)]
pub(crate) struct ReviewDecision {
    pub choice: String,
    pub adjusted: bool,
    pub at_ms: i64,
}

/// The authorization scope of one review: what the author consented to send
/// (examples or not, genre, revision, section) and the digest of the exact
/// plan, snippets, body, evidence and authorization state that was read.
#[derive(Clone, Debug, Serialize, Deserialize)]
pub(crate) struct ReviewConsent {
    pub include_examples: bool,
    pub genre: String,
    pub revision_id: String,
    pub section_id: String,
    pub digest: String,
}

/// One sealed blind comparison. `labels` maps the shown label to the arm; it is
/// never serialized into an HTTP response before the decision is recorded.
#[derive(Clone, Debug, Serialize, Deserialize)]
pub(crate) struct BlindReview {
    pub id: String,
    pub artifact_id: String,
    pub revision_id: String,
    pub section_id: String,
    pub genre: String,
    /// Single-use consent captured when the review was authorized. Older
    /// stored reviews predate the field and still load.
    #[serde(default)]
    pub consent: Option<ReviewConsent>,
    #[serde(default)]
    pub model_name: Option<String>,
    pub labels: BTreeMap<String, String>,
    pub drafts: BTreeMap<String, String>,
    pub rigor: Value,
    #[serde(default)]
    pub rule_refs: Vec<Value>,
    #[serde(default)]
    pub explain_ids: Vec<String>,
    pub created_ms: i64,
    #[serde(default)]
    pub decision: Option<ReviewDecision>,
}

struct ReviewEvidence {
    label: usize,
    source_title: String,
    content: String,
}

/// The rigor comparison that must hold before a blind pair is offered. Each
/// draft is checked on its own against the cited evidence (every claim must be
/// trusted) and against the immutable original section (protected measurements,
/// citation labels, caveat markers and missing limits), not merely draft to
/// draft, so two identically wrong drafts can never pass. The claim gate is the
/// authority on facts; this compares and explains.
fn rigor(
    section_id: &str,
    original: &str,
    control: &str,
    adjusted: &str,
    evidence: &[ReviewEvidence],
) -> Value {
    let evidence = evidence
        .iter()
        .map(|item| crate::artifacts::claim_gate::ClaimEvidence {
            label: item.label,
            source_title: &item.source_title,
            content: &item.content,
        })
        .collect::<Vec<_>>();
    let control_claims = crate::artifacts::claim_gate::gate_section(section_id, control, &evidence);
    let adjusted_claims =
        crate::artifacts::claim_gate::gate_section(section_id, adjusted, &evidence);
    let control_measures = measures(control);
    let adjusted_measures = measures(adjusted);
    let original_measures = measures(original);
    let control_labels = labels(control);
    let adjusted_labels = labels(adjusted);
    let original_labels = labels(original);
    let control_markers = caveat_markers(control);
    let adjusted_markers = caveat_markers(adjusted);
    let original_markers = caveat_markers(original);
    let control_missing = limit_set(&crate::artifacts::claim_gate::missing_limits(
        &[control],
        &evidence,
    ));
    let adjusted_missing = limit_set(&crate::artifacts::claim_gate::missing_limits(
        &[adjusted],
        &evidence,
    ));
    let original_missing = limit_set(&crate::artifacts::claim_gate::missing_limits(
        &[original],
        &evidence,
    ));
    let control_trusted = control_claims.iter().filter(|claim| claim.trusted()).count();
    let adjusted_trusted = adjusted_claims.iter().filter(|claim| claim.trusted()).count();
    let control_all_trusted = control_claims.iter().all(|claim| claim.trusted());
    let adjusted_all_trusted = adjusted_claims.iter().all(|claim| claim.trusted());
    let measures_match = control_measures == adjusted_measures
        && control_measures == original_measures
        && adjusted_measures == original_measures;
    let labels_match = control_labels == adjusted_labels
        && control_labels == original_labels
        && adjusted_labels == original_labels;
    let markers_match = control_markers == adjusted_markers
        && control_markers == original_markers
        && adjusted_markers == original_markers;
    let missing_match = control_missing == adjusted_missing
        && control_missing == original_missing
        && adjusted_missing == original_missing;
    let trusted_match = control_all_trusted
        && adjusted_all_trusted
        && control_trusted == adjusted_trusted;
    let mut differences = Vec::new();
    if !measures_match {
        differences.push(format!(
            "数字或单位与原文不一致（原文 {original_measures:?}，控制稿 {control_measures:?}，风格稿 {adjusted_measures:?}）"
        ));
    }
    if !labels_match {
        differences.push(format!(
            "引用编号与原文不一致（原文 {original_labels:?}，控制稿 {control_labels:?}，风格稿 {adjusted_labels:?}）"
        ));
    }
    if !markers_match {
        differences.push(format!(
            "限定条件与原文不一致（原文 {original_markers:?}，控制稿 {control_markers:?}，风格稿 {adjusted_markers:?}）"
        ));
    }
    if !missing_match {
        differences.push(format!(
            "来源限定重复与原文不一致（原文 {} 条，控制稿 {} 条，风格稿 {} 条）",
            original_missing.len(),
            control_missing.len(),
            adjusted_missing.len()
        ));
    }
    if !control_all_trusted || !adjusted_all_trusted {
        differences.push(format!(
            "草稿存在未通过核实的主张（控制稿 {control_trusted}/{}，风格稿 {adjusted_trusted}/{}）",
            control_claims.len(),
            adjusted_claims.len()
        ));
    }
    if control_trusted != adjusted_trusted {
        differences.push(format!(
            "可信主张数量变化（控制稿 {control_trusted}，风格稿 {adjusted_trusted}）"
        ));
    }
    let matched = measures_match
        && labels_match
        && markers_match
        && missing_match
        && trusted_match;
    json!({
        "equivalent": differences.is_empty() && matched,
        "differences": differences,
        "claims": {
            "control": { "total": control_claims.len(), "trusted": control_trusted },
            "adjusted": { "total": adjusted_claims.len(), "trusted": adjusted_trusted },
        },
        "evidence": {
            "control": { "labels": control_labels },
            "adjusted": { "labels": adjusted_labels },
        },
        "caveats": {
            "control": { "missing_limits": control_missing.len(), "markers": control_markers },
            "adjusted": { "missing_limits": adjusted_missing.len(), "markers": adjusted_markers },
        },
        "protected": {
            "measurements": { "control": control_measures, "adjusted": adjusted_measures },
            "matched": matched,
        },
    })
}

/// The stored plan is projected for a review creation. `include_examples`
/// resolves the sample pointers to local text; the text is never stored in the
/// style document.
fn review_system(heading: &str, plan_value: &Value, snippets: &[String]) -> String {
    let mut system = format!(
        "你是严谨的写作助手。只重写下面这一节，保持事实、数字、单位、否定、比较对象、引用编号和限制条件不变；不得新增资料、证据或编号；只输出正文，不要输出标题。本节标题：{heading}"
    );
    if plan_value["applied"] == true {
        system.push_str("\n\n");
        system.push_str(&compose_block(plan_value, snippets));
    }
    system
}

fn review_user_content(heading: &str, body: &str, evidence: &[ReviewEvidence]) -> String {
    let mut content = format!("小节标题：{heading}\n\n当前正文：\n{body}\n\n可用证据：");
    if evidence.is_empty() {
        content.push_str("\n（本节没有可用的来源片段）");
    }
    for item in evidence {
        content.push_str(&format!("\n[{}] {}：{}", item.label, item.source_title, item.content));
    }
    content
}

fn review_json(review: &BlindReview, reveal: bool) -> Value {
    let drafts = ["a", "b"]
        .iter()
        .map(|label| {
            json!({
                "label": label,
                "body": review.drafts.get(*label).cloned().unwrap_or_default(),
            })
        })
        .collect::<Vec<_>>();
    let mut value = json!({
        "review_id": review.id,
        "artifact_id": review.artifact_id,
        "revision_id": review.revision_id,
        "section_id": review.section_id,
        "genre": review.genre,
        "consent": review.consent.clone(),
        "model_name": review.model_name,
        "blind": review.decision.is_none(),
        "decided": review.decision.is_some(),
        "drafts": drafts,
        "rules": review.rule_refs,
        "explain_ids": review.explain_ids,
        "rigor": review.rigor,
        "created_ms": review.created_ms,
    });
    if reveal && let Some(decision) = &review.decision {
        value["revealed"] = json!({
            "a": review.labels.get("a"),
            "b": review.labels.get("b"),
        });
        value["decision"] = json!({
            "choice": decision.choice,
            "adjusted": decision.adjusted,
            "at_ms": decision.at_ms,
        });
    }
    value
}

/// Re-read every input a review dispatch rests on and return their digest:
/// the style plan and the resolved snippets, the report revision and section
/// body actually shown to the model, the section's current evidence rows
/// (including whether each cited source is still linked and its chunk still
/// matches), and the personalization authorization state. Re-reading this
/// between the two dispatches and again inside the publish transaction makes a
/// withdrawal, source unlink, edit or rule change abort the pair instead of
/// publishing a decision built from stale authorization.
fn review_scope_digest(
    db: &Connection,
    notebook_id: &str,
    artifact_id: &str,
    revision_id: &str,
    section_id: &str,
    genre: &str,
    include_examples: bool,
) -> Result<String> {
    let artifact_row: Option<Option<String>> = db
        .query_row(
            "SELECT current_revision_id FROM artifacts WHERE id=?1 AND notebook_id=?2",
            params![artifact_id, notebook_id],
            |row| row.get(0),
        )
        .optional()?;
    let Some(current_revision_id) = artifact_row else {
        return Err(ApiError::missing("作品"));
    };
    let sections_raw: Option<String> = db
        .query_row(
            "SELECT sections_json FROM artifact_revisions WHERE id=?1 AND artifact_id=?2",
            params![revision_id, artifact_id],
            |row| row.get(0),
        )
        .optional()?;
    let Some(sections_raw) = sections_raw else {
        return Err(ApiError::missing("作品版本"));
    };
    let sections: Vec<artifacts::ArtifactSection> =
        serde_json::from_str(&sections_raw).unwrap_or_default();
    let section = sections
        .iter()
        .find(|section| section.id == section_id)
        .ok_or_else(|| ApiError::missing("小节"))?;
    let rows: Vec<(
        String,
        i64,
        String,
        Option<String>,
        Option<String>,
        String,
        Option<i64>,
        String,
        String,
    )> = {
        let mut stmt = db.prepare(
            "SELECT evidence_id, label, kind, source_id, chunk_id, source_title, page, content, content_hash
             FROM artifact_evidence WHERE revision_id=?1 AND section_id=?2
             ORDER BY label, evidence_id",
        )?;
        let rows = stmt
            .query_map(params![revision_id, section_id], |row| {
                Ok((
                    row.get::<_, String>(0)?,
                    row.get::<_, i64>(1)?,
                    row.get::<_, String>(2)?,
                    row.get::<_, Option<String>>(3)?,
                    row.get::<_, Option<String>>(4)?,
                    row.get::<_, String>(5)?,
                    row.get::<_, Option<i64>>(6)?,
                    row.get::<_, String>(7)?,
                    row.get::<_, String>(8)?,
                ))
            })?
            .collect::<std::result::Result<Vec<_>, _>>()?;
        rows
    };
    let mut evidence_scope = Vec::new();
    for (
        evidence_id,
        label,
        kind,
        source_id,
        chunk_id,
        source_title,
        page,
        content,
        content_hash,
    ) in rows
    {
        let mut resolvable = true;
        let mut current_chunk_hash: Option<String> = None;
        if kind == "source" {
            resolvable = match source_id.as_deref() {
                Some(source_id) => db.query_row(
                    "SELECT EXISTS(SELECT 1 FROM notebook_sources WHERE notebook_id=?1 AND source_id=?2)",
                    params![notebook_id, source_id],
                    |row| row.get(0),
                )?,
                None => false,
            };
            if let (Some(source_id), Some(chunk_id)) = (source_id.as_deref(), chunk_id.as_deref()) {
                current_chunk_hash = db
                    .query_row(
                        "SELECT content_hash FROM chunks WHERE id=?1 AND source_id=?2",
                        params![chunk_id, source_id],
                        |row| row.get(0),
                    )
                    .optional()?;
            }
        } else if kind == "note" {
            let note_id = chunk_id
                .as_deref()
                .and_then(|id| id.strip_prefix("note:"))
                .and_then(|rest| rest.rsplit_once(':').map(|(note_id, _)| note_id));
            resolvable = match note_id {
                Some(note_id) => db.query_row(
                    "SELECT EXISTS(SELECT 1 FROM notes WHERE id=?1 AND notebook_id=?2)",
                    params![note_id, notebook_id],
                    |row| row.get(0),
                )?,
                None => false,
            };
        }
        evidence_scope.push(json!({
            "evidence_id": evidence_id,
            "label": label as usize,
            "kind": kind,
            "source_id": source_id,
            "chunk_id": chunk_id,
            "source_title": source_title,
            "page": page,
            "content": content,
            "content_hash": content_hash,
            "resolvable": resolvable,
            "current_chunk_hash": current_chunk_hash,
        }));
    }
    let plan_value = plan(db, notebook_id, genre)?;
    let snippets = if include_examples {
        resolve_snippets(db, &plan_value)?
    } else {
        Vec::new()
    };
    let repo_doc = repo::load(db, notebook_id)?;
    let sealed = restore_blocks_writes(db, &repo_doc)?;
    let scope = json!({
        "artifact_id": artifact_id,
        "current_revision_id": current_revision_id,
        "revision_id": revision_id,
        "section_id": section_id,
        "heading": section.heading.clone(),
        "body": section.body.clone(),
        "genre": genre,
        "include_examples": include_examples,
        "plan": plan_value,
        "snippets": snippets,
        "evidence": evidence_scope,
        "authorization": {
            "write_ok": repo_doc.scope.write_ok,
            "remote_ok": repo_doc.scope.remote_ok,
            "epoch": repo_doc.scope.epoch,
            "sealed": sealed,
        },
    });
    Ok(retrieval::hash(&serde_json::to_string(&scope).unwrap_or_default()))
}

/// Create the blind pair. Two calls, same evidence, one control and one styled;
/// the mapping stays sealed in the style document until a decision exists. A
/// draft whose rigor differs from the control is refused before it is offered.
pub(crate) async fn create_review(
    State(state): State<AppState>,
    Path(notebook_id): Path<String>,
    Json(body): Json<Value>,
) -> Result<Json<Value>> {
    let artifact_id = required(&body, "artifact_id", 160)?;
    let revision_id = optional_text(&body, "revision_id", 160)?;
    let section_id = required(&body, "section_id", 160)?;
    let genre = normalize_genre(&required(&body, "genre", MAX_GENRE)?)?;
    let provider_id = optional_text(&body, "provider_id", 100)?;
    let include_examples = body
        .get("include_examples")
        .and_then(Value::as_bool)
        .unwrap_or(false);

    let prepared = state
        .db_read({
            let notebook_id = notebook_id.clone();
            let artifact_id = artifact_id.clone();
            let revision_id = revision_id.clone();
            let section_id = section_id.clone();
            let genre = genre.clone();
            move |db| {
                store::notebook(db, &notebook_id)?;
                let detail =
                    artifacts::load_artifact_detail(db, &artifact_id, revision_id.as_deref())?;
                if detail["artifact"]["notebook_id"].as_str() != Some(notebook_id.as_str()) {
                    return Err(ApiError::missing("作品"));
                }
                let section = detail["sections"]
                    .as_array()
                    .and_then(|sections| {
                        sections.iter().find(|section| section["id"] == section_id.as_str())
                    })
                    .cloned()
                    .ok_or_else(|| ApiError::missing("小节"))?;
                let evidence = section["evidence"]
                    .as_array()
                    .cloned()
                    .unwrap_or_default()
                    .iter()
                    .filter_map(|item| {
                        Some(ReviewEvidence {
                            label: item["label"].as_u64()? as usize,
                            source_title: item["source_title"].as_str().unwrap_or_default().to_owned(),
                            content: item["content"].as_str().unwrap_or_default().to_owned(),
                        })
                    })
                    .collect::<Vec<_>>();
                let plan_value = plan(db, &notebook_id, &genre)?;
                if plan_value["sealed"] == true {
                    return Err(jobs::conflict(
                        "备份恢复尚未确认，风格盲评暂不可用，先确认恢复代次",
                    ));
                }
                if plan_value["applied"] != true {
                    return Err(ApiError::validation(
                        "该体裁还没有已确认的风格规则，先在规则列表中确认后再盲评",
                    ));
                }
                let snippets = if include_examples {
                    resolve_snippets(db, &plan_value)?
                } else {
                    Vec::new()
                };
                Ok((
                    detail["revision"]["id"].as_str().unwrap_or_default().to_owned(),
                    section["heading"].as_str().unwrap_or_default().to_owned(),
                    section["body"].as_str().unwrap_or_default().to_owned(),
                    evidence,
                    plan_value,
                    snippets,
                ))
            }
        })
        .await?;
    let (resolved_revision, heading, body, evidence, plan_value, snippets) = prepared;

    let provider = providers::snapshot(&state, provider_id).await?;
    let model_name = provider["chat_model"].as_str().map(str::to_owned);
    let user_content = review_user_content(&heading, &body, &evidence);
    let messages = [json!({"role": "user", "content": user_content})];
    // The review's two dispatches reuse the shared ledger: a real job row with
    // one running step makes the notebook request cap and the durable
    // reservation apply exactly as they do to every other model call. With the
    // notebook cap exhausted the first reserve fails with 409 before any
    // request is built.
    let job_id = state
        .db({
            let notebook_id = notebook_id.clone();
            let artifact_id = artifact_id.clone();
            let resolved_revision = resolved_revision.clone();
            let section_id = section_id.clone();
            let genre = genre.clone();
            move |db| {
                super::style_jobs::open_review_job(
                    db,
                    &notebook_id,
                    &artifact_id,
                    &resolved_revision,
                    &section_id,
                    &genre,
                )
            }
        })
        .await?;
    // Capture what the pair rests on (plan, snippets, revision/body, evidence
    // rows and authorization state), then re-read it between the two dispatches
    // and again inside the publish transaction: a sample withdrawn, source
    // unlinked, section edited or rule changed while a call is in flight must
    // never publish a decision built from stale authorization.
    let before_digest = state
        .db({
            let notebook_id = notebook_id.clone();
            let artifact_id = artifact_id.clone();
            let resolved_revision = resolved_revision.clone();
            let section_id = section_id.clone();
            let genre = genre.clone();
            move |db| {
                review_scope_digest(
                    db,
                    &notebook_id,
                    &artifact_id,
                    &resolved_revision,
                    &section_id,
                    &genre,
                    include_examples,
                )
            }
        })
        .await?;
    let outcome: Result<(String, String)> = usage_ledger::track(&job_id, async {
        let control = providers::complete_text(
            &state,
            &provider,
            &review_system(&heading, &json!({"applied": false}), &[]),
            &messages,
        )
        .await?;
        let after_digest = state
            .db({
                let notebook_id = notebook_id.clone();
                let artifact_id = artifact_id.clone();
                let resolved_revision = resolved_revision.clone();
                let section_id = section_id.clone();
                let genre = genre.clone();
                move |db| {
                    review_scope_digest(
                        db,
                        &notebook_id,
                        &artifact_id,
                        &resolved_revision,
                        &section_id,
                        &genre,
                        include_examples,
                    )
                }
            })
            .await?;
        if after_digest != before_digest {
            return Err(jobs::conflict(
                "盲评过程中样本、资料、正文或规则发生变化（可能已撤回授权或修改内容），本次未发送风格稿，请重新发起盲评",
            ));
        }
        let adjusted = providers::complete_text(
            &state,
            &provider,
            &review_system(&heading, &plan_value, &snippets),
            &messages,
        )
        .await?;
        Ok((control, adjusted))
    })
    .await;
    let (control, adjusted) = match outcome {
        Ok(pair) => pair,
        Err(error) => {
            let message = error.message.clone();
            state
                .db(move |db| super::style_jobs::close_review_job(db, &job_id, Some(&message)))
                .await?;
            return Err(error);
        }
    };
    for draft in [&control, &adjusted] {
        if draft.trim().is_empty() || draft.contains('\0') {
            let message = "模型返回了无效的盲评草稿".to_owned();
            state
                .db({
                    let message = message.clone();
                    move |db| super::style_jobs::close_review_job(db, &job_id, Some(&message))
                })
                .await?;
            return Err(ApiError::provider(&message));
        }
    }
    let rigor = rigor(&section_id, &body, &control, &adjusted, &evidence);
    if rigor["equivalent"] != true {
        let details = rigor["differences"]
            .as_array()
            .cloned()
            .unwrap_or_default()
            .iter()
            .filter_map(|value| value.as_str().map(str::to_owned))
            .collect::<Vec<_>>()
            .join("；");
        let message = format!("风格调整没有通过严谨性核对，未生成盲评：{details}");
        state
            .db({
                let message = message.clone();
                move |db| super::style_jobs::close_review_job(db, &job_id, Some(&message))
            })
            .await?;
        return Err(jobs::conflict(&message));
    }

    let adjusted_label = if repo::millis() % 2 == 0 { "a" } else { "b" };
    let control_label = if adjusted_label == "a" { "b" } else { "a" };
    let mut labels = BTreeMap::new();
    labels.insert(adjusted_label.to_owned(), "adjusted".to_owned());
    labels.insert(control_label.to_owned(), "control".to_owned());
    let mut drafts = BTreeMap::new();
    drafts.insert(
        adjusted_label.to_owned(),
        adjusted.chars().take(MAX_DRAFT_CHARS).collect(),
    );
    drafts.insert(
        control_label.to_owned(),
        control.chars().take(MAX_DRAFT_CHARS).collect(),
    );
    let rule_refs = plan_value["rules"]
        .as_array()
        .cloned()
        .unwrap_or_default()
        .iter()
        .map(rule_ref_json)
        .collect::<Vec<_>>();
    let review = BlindReview {
        id: id(),
        artifact_id: artifact_id.clone(),
        revision_id: resolved_revision.clone(),
        section_id: section_id.clone(),
        genre: genre.clone(),
        consent: Some(ReviewConsent {
            include_examples,
            genre: genre.clone(),
            revision_id: resolved_revision.clone(),
            section_id: section_id.clone(),
            digest: before_digest.clone(),
        }),
        model_name,
        labels,
        drafts,
        rigor,
        rule_refs,
        explain_ids: plan_value["explain_ids"]
            .as_array()
            .cloned()
            .unwrap_or_default()
            .iter()
            .filter_map(|value| value.as_str().map(str::to_owned))
            .collect(),
        created_ms: repo::millis(),
        decision: None,
    };
    let stored = review.clone();
    let publish = state
        .db({
            let notebook_id = notebook_id.clone();
            let artifact_id = artifact_id.clone();
            let revision_id = resolved_revision;
            let section_id = section_id.clone();
            let genre = genre.clone();
            let expected_digest = before_digest.clone();
            let close_job_id = job_id.clone();
            move |db| {
                let tx = db.transaction_with_behavior(TransactionBehavior::Immediate)?;
                store::notebook(&tx, &notebook_id)?;
                let fresh_digest = review_scope_digest(
                    &tx,
                    &notebook_id,
                    &artifact_id,
                    &revision_id,
                    &section_id,
                    &genre,
                    include_examples,
                )?;
                if fresh_digest != expected_digest {
                    return Err(jobs::conflict(
                        "盲评结果返回前样本、资料、正文或规则发生变化（可能已撤回授权或修改内容），本次未发布盲评结果，请重新发起",
                    ));
                }
                let mut doc = load(&tx, &notebook_id)?;
                doc.reviews.push(stored);
                if doc.reviews.len() > MAX_REVIEWS {
                    let excess = doc.reviews.len() - MAX_REVIEWS;
                    doc.reviews.drain(0..excess);
                }
                save(&tx, &notebook_id, &mut doc)?;
                super::style_jobs::close_review_job(&tx, &close_job_id, None)?;
                tx.commit()?;
                Ok(())
            }
        })
        .await;
    if let Err(error) = publish {
        let message = error.message.clone();
        state
            .db(move |db| super::style_jobs::close_review_job(db, &job_id, Some(&message)))
            .await?;
        return Err(error);
    }
    Ok(Json(review_json(&review, false)))
}

pub(crate) async fn list_reviews(
    State(state): State<AppState>,
    Path(notebook_id): Path<String>,
) -> Result<Json<Value>> {
    let value = state
        .db_read(move |db| {
            store::notebook(db, &notebook_id)?;
            let doc = load(db, &notebook_id)?;
            Ok(json!({
                "notebook_id": notebook_id,
                "reviews": doc.reviews.iter().map(|review| json!({
                    "review_id": review.id,
                    "artifact_id": review.artifact_id,
                    "revision_id": review.revision_id,
                    "section_id": review.section_id,
                    "genre": review.genre,
                    "blind": review.decision.is_none(),
                    "decided": review.decision.is_some(),
                    "choice": review.decision.as_ref().map(|decision| decision.choice.clone()),
                    "created_ms": review.created_ms,
                })).collect::<Vec<_>>(),
            }))
        })
        .await?;
    Ok(Json(value))
}

pub(crate) async fn get_review(
    State(state): State<AppState>,
    Path((notebook_id, review_id)): Path<(String, String)>,
) -> Result<Json<Value>> {
    let value = state
        .db_read(move |db| {
            store::notebook(db, &notebook_id)?;
            let doc = load(db, &notebook_id)?;
            let review = doc
                .reviews
                .iter()
                .find(|review| review.id == review_id)
                .cloned()
                .ok_or_else(|| ApiError::missing("盲评"))?;
            Ok(review_json(&review, review.decision.is_some()))
        })
        .await?;
    Ok(Json(value))
}

pub(crate) async fn decide_review(
    State(state): State<AppState>,
    Path((notebook_id, review_id)): Path<(String, String)>,
    Json(body): Json<Value>,
) -> Result<Json<Value>> {
    let choice = required(&body, "choice", 20)?;
    if !matches!(choice.as_str(), "a" | "b" | "tie" | "skip") {
        return Err(ApiError::validation("选择必须是 a、b、tie 或 skip"));
    }
    let value = state
        .db(move |db| {
            let tx = db.transaction_with_behavior(TransactionBehavior::Immediate)?;
            store::notebook(&tx, &notebook_id)?;
            let mut style = load(&tx, &notebook_id)?;
            let index = style
                .reviews
                .iter()
                .position(|review| review.id == review_id)
                .ok_or_else(|| ApiError::missing("盲评"))?;
            if style.reviews[index].decision.is_some() {
                return Err(ApiError::validation("这次盲评已经记录过选择"));
            }
            let review = style.reviews[index].clone();
            let adjusted = matches!(choice.as_str(), "a" | "b")
                && review.labels.get(&choice).map(String::as_str) == Some("adjusted");
            if choice == "a" || choice == "b" {
                let mut repo_doc = repo::load(&tx, &notebook_id)?;
                if !repo_doc.scope.write_ok {
                    return Err(jobs::conflict("个性化范围已暂停写入，未记录盲评选择"));
                }
                if restore_blocks_writes(&tx, &repo_doc)? {
                    return Err(jobs::conflict("备份恢复尚未确认，盲评选择暂不记录"));
                }
                let mut author = authorship::load(&tx, &notebook_id)?;
                for rule in &review.rule_refs {
                    let slot = rule["slot"].as_str().unwrap_or("general");
                    let action = rule["action"].as_str();
                    let rule_id = rule["id"].as_str().unwrap_or_default();
                    // A rejection keeps the action so it blocks exactly the
                    // rules that were applied in this review.
                    let intent = if adjusted { "preference" } else { "reject" };
                    record_style_signal(
                        &tx,
                        &notebook_id,
                        &mut author,
                        &mut repo_doc,
                        &review.artifact_id,
                        Some(&review.revision_id),
                        Some(&review.section_id),
                        intent,
                        slot,
                        action,
                        &format!("style-review:{}:{rule_id}", review.id),
                    )?;
                }
            }
            style.reviews[index].decision = Some(ReviewDecision {
                choice: choice.clone(),
                adjusted,
                at_ms: repo::millis(),
            });
            save(&tx, &notebook_id, &mut style)?;
            tx.commit()?;
            Ok(review_json(&style.reviews[index], true))
        })
        .await?;
    Ok(Json(value))
}


#[cfg(test)]
mod tests {
    use super::*;

    fn evidence() -> Vec<ReviewEvidence> {
        vec![ReviewEvidence {
            label: 1,
            source_title: "实测记录".into(),
            content: "甲设备延迟 42 ms。只测了一台设备，不能外推。".into(),
        }]
    }

    #[test]
    fn two_identically_wrong_drafts_fail_against_the_original_and_evidence() {
        let original = "甲设备延迟 42 ms。[1] 只测了一台设备，不能外推。";
        let wrong = "甲设备延迟 98765 ms。[1] 只测了一台设备，不能外推。";
        let result = rigor("sec-1", original, wrong, wrong, &evidence());
        assert_eq!(result["equivalent"], false);
        assert_eq!(result["claims"]["control"]["trusted"], 0);
        assert_eq!(result["claims"]["adjusted"]["trusted"], 0);
    }

    #[test]
    fn two_drafts_dropping_the_original_limit_are_refused() {
        let original = "甲设备延迟 42 ms。[1] 只测了一台设备，不能外推。";
        let dropped = "甲设备延迟 42 ms。[1] 只测了一台设备。";
        let result = rigor("sec-1", original, dropped, dropped, &evidence());
        assert_eq!(result["equivalent"], false);
    }

    #[test]
    fn differently_worded_drafts_that_keep_the_original_facts_and_limits_pass() {
        let original = "甲设备延迟 42 ms。[1] 只测了一台设备，不能外推。";
        let adjusted = "实测表明，甲设备延迟 42 ms。[1] 只测了一台设备，不能外推。";
        let result = rigor("sec-1", original, original, adjusted, &evidence());
        assert_eq!(result["equivalent"], true);
    }
}
