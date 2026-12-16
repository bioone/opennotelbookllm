//! R4-T19. Which sentence has to change, and why.
//!
//! A source that is re-parsed or unlinked does not invalidate a whole report:
//! it invalidates the exact sentences that quote it. This module turns the
//! per-unit dependency projection `artifacts/reuse.rs` already builds into an
//! `ImpactSet`:
//!
//! * `from` is the saved revision the reader is looking at;
//! * `to` is the live material right now (`current_sources`);
//! * `changed_blocks` names every section whose evidence moved or disappeared,
//!   the sentence-level claims inside it that cite that evidence, the R4-T13
//!   anchors a reader can jump to, and a reason per block and per claim;
//! * `unresolved` keeps every evidence row that cannot be re-anchored
//!   automatically (unlinked, unavailable, no version identity);
//! * `manual` names the user-edited sections that are affected, because those
//!   are the ones where "regenerate" must wait for a person.
//!
//! The claim/anchor identities are not rebuilt here: they are read from the
//! same `ArticleSpec/v1` projection the reader sees, so an impact card and the
//! article always name the same claim after the same edit.
use crate::Result;
use rusqlite::Connection;
use serde_json::{Value, json};
use std::collections::{BTreeMap, BTreeSet, HashMap, HashSet};

/// One `ImpactSet{from,to,changed_blocks,unresolved,manual}` for a saved
/// revision. `units` is the `units` array `artifacts/reuse.rs::project`
/// produced for the same revision; only stored rows plus the live source
/// pointers decide the result, so the same workspace projects the same set.
pub(crate) fn project(
    db: &Connection,
    artifact_id: &str,
    revision_id: &str,
    units: &[Value],
) -> Result<Value> {
    let detail = crate::artifacts::load_artifact_detail(db, artifact_id, Some(revision_id))?;
    let view = crate::articles::spec::build_view(db, &detail, None, None)?;

    // The drifted evidence rows, grouped by section. `state` is `stale` (a
    // newer parse exists and the text can be re-anchored) or `snapshot_only`
    // (the row can only be read from its saved snapshot).
    let mut rows_by_section: BTreeMap<String, Vec<Value>> = BTreeMap::new();
    let mut drifted: HashMap<String, (String, String)> = HashMap::new();
    for unit in units {
        let section_id = unit["section_id"].as_str().unwrap_or_default();
        for dependency in unit["dependencies"].as_array().into_iter().flatten() {
            let state = dependency["state"].as_str().unwrap_or("current");
            if state == "current" {
                continue;
            }
            let evidence_id = dependency["evidence_id"].as_str().unwrap_or_default().to_owned();
            drifted.insert(
                evidence_id.clone(),
                (
                    state.to_owned(),
                    dependency["reason"].as_str().unwrap_or_default().to_owned(),
                ),
            );
            rows_by_section
                .entry(section_id.to_owned())
                .or_default()
                .push(dependency.clone());
        }
    }

    // Claim ids and their anchors come from the reading contract itself.
    let mut section_of_claim: HashMap<String, String> = HashMap::new();
    for section in view["sections"].as_array().into_iter().flatten() {
        let section_id = section["id"].as_str().unwrap_or_default().to_owned();
        for claim_id in section["claimIds"].as_array().into_iter().flatten() {
            section_of_claim.insert(claim_id.as_str().unwrap_or_default().to_owned(), section_id.clone());
        }
    }
    let mut anchors_by_claim: BTreeMap<String, Vec<Value>> = BTreeMap::new();
    for anchor in view["anchors"].as_array().into_iter().flatten() {
        let claim_id = anchor["claimId"].as_str().unwrap_or_default();
        anchors_by_claim
            .entry(claim_id.to_owned())
            .or_default()
            .push(anchor.clone());
    }

    let mut claims_by_section: BTreeMap<String, Vec<Value>> = BTreeMap::new();
    let mut anchors_by_section: BTreeMap<String, Vec<Value>> = BTreeMap::new();
    let mut claim_ids_by_section: BTreeMap<String, BTreeSet<String>> = BTreeMap::new();
    let mut unresolved: Vec<Value> = Vec::new();
    let manual_section_ids: HashSet<String> = detail["sections"]
        .as_array()
        .into_iter()
        .flatten()
        .filter(|section| section["edited_by_user"].as_bool() == Some(true))
        .filter_map(|section| section["id"].as_str().map(str::to_owned))
        .collect();

    for claim in view["article"]["claims"].as_array().into_iter().flatten() {
        let claim_id = claim["id"].as_str().unwrap_or_default().to_owned();
        let Some(section_id) = section_of_claim.get(&claim_id).cloned() else {
            continue;
        };
        let mut reasons: BTreeSet<String> = BTreeSet::new();
        let mut labels: BTreeSet<u64> = BTreeSet::new();
        let mut evidence_ids: Vec<String> = Vec::new();
        let mut anchors: Vec<Value> = Vec::new();
        for anchor in anchors_by_claim.get(&claim_id).into_iter().flatten() {
            let Some(evidence_id) = anchor["evidenceId"].as_str() else {
                continue;
            };
            let Some((_, reason)) = drifted.get(evidence_id) else {
                continue;
            };
            reasons.insert(reason.clone());
            if let Some(label) = anchor["label"].as_u64() {
                labels.insert(label);
            }
            if !evidence_ids.iter().any(|known| known == evidence_id) {
                evidence_ids.push(evidence_id.to_owned());
                anchors.push(json!({
                    "claim_id": anchor["claimId"].clone(),
                    "evidence_alias": anchor["evidenceAlias"].clone(),
                    "evidence_id": anchor["evidenceId"].clone(),
                    "label": anchor["label"].clone(),
                    "revision_number": anchor["revisionNumber"].clone(),
                    "source_id": anchor["sourceId"].clone(),
                    "chunk_id": anchor["chunkId"].clone(),
                    "href": anchor["href"].clone(),
                }));
            }
        }
        if reasons.is_empty() {
            continue;
        }
        claims_by_section.entry(section_id.clone()).or_default().push(json!({
            "id": claim_id,
            "anchor": format!("#claim-{claim_id}"),
            "text": claim["statement"].clone(),
            "type": claim["type"].clone(),
            "labels": labels.into_iter().collect::<Vec<_>>(),
            "evidence_ids": evidence_ids,
            "reason": reasons.into_iter().collect::<Vec<_>>().join("；"),
        }));
        anchors_by_section.entry(section_id.clone()).or_default().extend(anchors);
        claim_ids_by_section.entry(section_id).or_default().insert(claim_id);
    }

    let mut changed_blocks: Vec<Value> = Vec::new();
    let mut manual: Vec<Value> = Vec::new();
    let mut unresolved_seen: HashSet<String> = HashSet::new();
    let mut changed_claim_count = 0usize;

    for unit in units {
        let section_id = unit["section_id"].as_str().unwrap_or_default().to_owned();
        let affected = unit["affected"].as_bool().unwrap_or(false)
            || rows_by_section.contains_key(&section_id)
            || claims_by_section.contains_key(&section_id);
        if !affected {
            continue;
        }
        let rows = rows_by_section.get(&section_id).cloned().unwrap_or_default();
        let claims = claims_by_section.remove(&section_id).unwrap_or_default();
        let mut anchors = anchors_by_section.remove(&section_id).unwrap_or_default();
        let claim_ids = claim_ids_by_section.get(&section_id).cloned().unwrap_or_default();
        anchors.retain(|anchor| {
            anchor["claim_id"]
                .as_str()
                .is_some_and(|id| claim_ids.contains(id))
        });
        let mut reasons: BTreeSet<String> = BTreeSet::new();
        for row in &rows {
            if let Some(reason) = row["reason"].as_str()
                && !reason.is_empty()
            {
                reasons.insert(reason.to_owned());
            }
        }
        for claim in &claims {
            if let Some(reason) = claim["reason"].as_str()
                && !reason.is_empty()
            {
                reasons.insert(reason.to_owned());
            }
        }
        let state = unit["status"].as_str().unwrap_or("stale");
        changed_claim_count += claims.len();
        for row in &rows {
            if row["state"].as_str() != Some("snapshot_only") {
                continue;
            }
            let evidence_id = row["evidence_id"].as_str().unwrap_or_default().to_owned();
            if !unresolved_seen.insert(evidence_id.clone()) {
                continue;
            }
            unresolved.push(json!({
                "section_id": section_id.clone(),
                "heading": unit["heading"].clone(),
                "evidence_id": evidence_id,
                "kind": row["kind"].clone(),
                "label": row["label"].clone(),
                "source_id": row["source_id"].clone(),
                "source_title": row["source_title"].clone(),
                "state": "snapshot_only",
                "reason": row["reason"].clone(),
            }));
        }
        let manual_edit = manual_section_ids.contains(&section_id);
        if manual_edit {
            manual.push(json!({
                "section_id": section_id.clone(),
                "heading": unit["heading"].clone(),
                "content_hash": unit["content_hash"].clone(),
                "affected": true,
                "reason": "该节由用户手改：重新生成前必须显式选择保留手改或采用候选",
            }));
        }
        changed_blocks.push(json!({
            "section_id": section_id,
            "heading": unit["heading"].clone(),
            "state": state,
            "reason": reasons.into_iter().collect::<Vec<_>>().join("；"),
            "content_hash": unit["content_hash"].clone(),
            "manual_edit": manual_edit,
            "claims": claims,
            "anchors": anchors,
        }));
    }

    let revision_number = detail["revision"]["revision_number"].as_i64().unwrap_or(1);
    let counts = json!({
        "changed_blocks": changed_blocks.len(),
        "changed_claims": changed_claim_count,
        "unresolved": unresolved.len(),
        "manual": manual.len(),
    });
    Ok(json!({
        "artifact_id": artifact_id,
        "from": { "revision_id": revision_id, "revision_number": revision_number },
        "to": { "kind": "current_sources" },
        "changed_blocks": changed_blocks,
        "unresolved": unresolved,
        "manual": manual,
        "counts": counts,
    }))
}
