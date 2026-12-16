//! R4-T19. Three-way merge, unified diff and the resumable review checkpoint.
//!
//! Regeneration never has to overwrite the text a person is reading. A rewrite
//! can be published as a *candidate* revision — stored, readable, but not
//! current — and this module then answers the only two questions the reader
//! needs: what exactly would change (`section_diffs` / `unified_diff`) and
//! which of those changes collide with a user-edited section (`manual_edit`).
//!
//! A decision is explicit: `accept` replaces exactly the reviewed section with
//! the candidate text, `keep` writes nothing. The pending review is one
//! `app_settings` row per artifact, so it survives a restart and the same
//! decision replays onto the same candidate; nothing new is migrated.
use crate::artifacts::{ArtifactSection, EvidenceRow};
use crate::{ApiError, Result, now};
use rusqlite::{Connection, OptionalExtension, params};
use serde_json::{Value, json};
use std::collections::HashMap;

/// `app_settings` key of the pending review. One row per artifact; the JSON is
/// self-describing (`base_revision_id`, `candidate_id`, `section_id`,
/// `state`, `decision`).
pub(crate) const CHECKPOINT_PREFIX: &str = "artifact.merge.v1:";

const UNIFIED_CONTEXT: usize = 3;
/// A section is at most one body; a body beyond this many lines falls back to
/// a marked, coarse diff instead of a quadratic table.
const MAX_DIFF_LINES: usize = 1500;

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) enum Decision {
    Accept,
    Keep,
    /// No explicit decision: accepted only when the base section was not
    /// hand-edited; otherwise the caller must refuse with a conflict.
    Auto,
}

impl Decision {
    pub(crate) fn parse(raw: Option<&str>) -> Result<Self> {
        match raw.map(str::trim).filter(|value| !value.is_empty()) {
            None => Ok(Self::Auto),
            Some("accept") => Ok(Self::Accept),
            Some("keep") => Ok(Self::Keep),
            Some(_) => Err(ApiError::validation("合并决定必须是 accept 或 keep")),
        }
    }

    pub(crate) fn name(self) -> &'static str {
        match self {
            Self::Accept => "accept",
            Self::Keep => "keep",
            Self::Auto => "auto",
        }
    }
}

pub(crate) fn checkpoint_key(artifact_id: &str) -> String {
    format!("{CHECKPOINT_PREFIX}{artifact_id}")
}

pub(crate) fn load_checkpoint(db: &Connection, artifact_id: &str) -> Result<Option<Value>> {
    let raw: Option<String> = db
        .query_row(
            "SELECT value FROM app_settings WHERE key=?1",
            [checkpoint_key(artifact_id)],
            |row| row.get(0),
        )
        .optional()?;
    Ok(raw.and_then(|raw| serde_json::from_str::<Value>(&raw).ok()))
}

pub(crate) fn save_checkpoint(db: &Connection, artifact_id: &str, value: &Value) -> Result<()> {
    db.execute(
        "INSERT INTO app_settings(key, value) VALUES(?1, ?2)
         ON CONFLICT(key) DO UPDATE SET value=excluded.value",
        params![checkpoint_key(artifact_id), value.to_string()],
    )?;
    Ok(())
}

pub(crate) fn clear_checkpoint(db: &Connection, artifact_id: &str) -> Result<()> {
    db.execute(
        "DELETE FROM app_settings WHERE key=?1",
        [checkpoint_key(artifact_id)],
    )?;
    Ok(())
}

pub(crate) fn load_sections(
    db: &Connection,
    artifact_id: &str,
    revision_id: &str,
) -> Result<Vec<ArtifactSection>> {
    let raw: Option<String> = db
        .query_row(
            "SELECT sections_json FROM artifact_revisions WHERE id=?1 AND artifact_id=?2",
            params![revision_id, artifact_id],
            |row| row.get(0),
        )
        .optional()?;
    let raw = raw.ok_or_else(|| ApiError::missing("作品版本"))?;
    Ok(serde_json::from_str(&raw)?)
}

fn current_revision(db: &Connection, artifact_id: &str) -> Result<Option<String>> {
    Ok(db
        .query_row(
            "SELECT current_revision_id FROM artifacts WHERE id=?1",
            [artifact_id],
            |row| row.get(0),
        )
        .optional()?
        .flatten())
}

/// The pending review as the dependency projection exposes it: the stored
/// checkpoint plus the live validity (is its base still the current revision?)
/// and the recomputed unified diff, so a reader who reopens the app gets the
/// same card back without a second write.
pub(crate) fn view(db: &Connection, artifact_id: &str) -> Result<Value> {
    let Some(mut checkpoint) = load_checkpoint(db, artifact_id)? else {
        return Ok(Value::Null);
    };
    let current = current_revision(db, artifact_id)?;
    let base = checkpoint["base_revision_id"].as_str().map(str::to_owned);
    let base_is_current = base.as_deref() == current.as_deref();
    let state = checkpoint["state"].as_str().unwrap_or("pending").to_owned();
    checkpoint["base_is_current"] = json!(base_is_current);
    checkpoint["invalidated"] = json!(state == "pending" && !base_is_current);
    checkpoint["current_revision_id"] = json!(current);
    Ok(checkpoint)
}

/// `--- a/<section>\n+++ b/<section>\n` plus the line diff, so one `unified`
/// string is directly renderable and directly testable.
pub(crate) fn diff_revisions(
    db: &Connection,
    artifact_id: &str,
    base_revision_id: &str,
    candidate_revision_id: &str,
) -> Result<Value> {
    let base = load_sections(db, artifact_id, base_revision_id)?;
    let candidate = load_sections(db, artifact_id, candidate_revision_id)?;
    Ok(section_diffs(&base, &candidate))
}

pub(crate) fn section_diffs(base: &[ArtifactSection], candidate: &[ArtifactSection]) -> Value {
    let base_by_id: HashMap<&str, &ArtifactSection> =
        base.iter().map(|section| (section.id.as_str(), section)).collect();
    let candidate_ids: std::collections::HashSet<&str> =
        candidate.iter().map(|section| section.id.as_str()).collect();
    let mut sections: Vec<Value> = Vec::new();
    let mut changed = 0usize;
    let mut unchanged = 0usize;
    let mut added = 0usize;
    let mut removed = 0usize;
    let mut manual_conflicts = 0usize;
    for cand in candidate {
        match base_by_id.get(cand.id.as_str()) {
            Some(base_section) => {
                let differs = base_section.heading != cand.heading || base_section.body != cand.body;
                if differs {
                    changed += 1;
                    if base_section.edited_by_user {
                        manual_conflicts += 1;
                    }
                } else {
                    unchanged += 1;
                }
                sections.push(json!({
                    "section_id": cand.id,
                    "heading": cand.heading,
                    "state": if differs { "changed" } else { "unchanged" },
                    "changed": differs,
                    "manual_edit": base_section.edited_by_user,
                    "unified": if differs { section_unified(&base_section.id, &base_section.body, &cand.body) } else { String::new() },
                }));
            }
            None => {
                added += 1;
                sections.push(json!({
                    "section_id": cand.id,
                    "heading": cand.heading,
                    "state": "added",
                    "changed": true,
                    "manual_edit": false,
                    "unified": section_unified(&cand.id, "", &cand.body),
                }));
            }
        }
    }
    for base_section in base {
        if candidate_ids.contains(base_section.id.as_str()) {
            continue;
        }
        removed += 1;
        sections.push(json!({
            "section_id": base_section.id,
            "heading": base_section.heading,
            "state": "removed",
            "changed": true,
            "manual_edit": base_section.edited_by_user,
            "unified": section_unified(&base_section.id, &base_section.body, ""),
        }));
    }
    json!({
        "sections": sections,
        "stats": {
            "changed": changed,
            "unchanged": unchanged,
            "added": added,
            "removed": removed,
            "manual_conflicts": manual_conflicts,
        },
    })
}

fn section_unified(section_id: &str, base: &str, candidate: &str) -> String {
    format!(
        "--- a/{section_id}\n+++ b/{section_id}\n{}",
        unified_diff(base, candidate)
    )
}

/// A line-based unified diff with `UNIFIED_CONTEXT` lines of context. A body
/// longer than `MAX_DIFF_LINES` is compared coarsely and says so; that keeps
/// one pathological section from building a quadratic table.
pub(crate) fn unified_diff(base: &str, candidate: &str) -> String {
    if base == candidate {
        return String::new();
    }
    let a: Vec<&str> = base.split('\n').map(|line| line.strip_suffix('\r').unwrap_or(line)).collect();
    let b: Vec<&str> = candidate
        .split('\n')
        .map(|line| line.strip_suffix('\r').unwrap_or(line))
        .collect();
    if a.len() > MAX_DIFF_LINES || b.len() > MAX_DIFF_LINES {
        let mut out = String::from("@@ 内容过长，仅标记差异 @@\n");
        for line in a.iter().take(MAX_DIFF_LINES) {
            out.push('-');
            out.push_str(line);
            out.push('\n');
        }
        if a.len() > MAX_DIFF_LINES {
            out.push_str(&format!("-…（其余 {} 行省略）\n", a.len() - MAX_DIFF_LINES));
        }
        for line in b.iter().take(MAX_DIFF_LINES) {
            out.push('+');
            out.push_str(line);
            out.push('\n');
        }
        if b.len() > MAX_DIFF_LINES {
            out.push_str(&format!("+…（其余 {} 行省略）\n", b.len() - MAX_DIFF_LINES));
        }
        return out;
    }

    // LCS table, then one walk that emits equals/deletes/inserts.
    let mut table = vec![vec![0u32; b.len() + 1]; a.len() + 1];
    for i in (0..a.len()).rev() {
        for j in (0..b.len()).rev() {
            table[i][j] = if a[i] == b[j] {
                table[i + 1][j + 1] + 1
            } else {
                table[i + 1][j].max(table[i][j + 1])
            };
        }
    }
    let mut ops: Vec<(char, &str)> = Vec::new();
    let (mut i, mut j) = (0usize, 0usize);
    while i < a.len() || j < b.len() {
        if i < a.len() && j < b.len() && a[i] == b[j] {
            ops.push((' ', a[i]));
            i += 1;
            j += 1;
        } else if j < b.len() && (i == a.len() || table[i][j + 1] >= table[i + 1][j]) {
            ops.push(('+', b[j]));
            j += 1;
        } else {
            ops.push(('-', a[i]));
            i += 1;
        }
    }
    if ops.iter().all(|(kind, _)| *kind == ' ') {
        return String::new();
    }

    let mut out = String::new();
    let mut cursor = 0usize;
    while cursor < ops.len() {
        if ops[cursor].0 == ' ' {
            cursor += 1;
            continue;
        }
        let start = cursor.saturating_sub(UNIFIED_CONTEXT);
        let mut last_change = cursor;
        let mut scan = cursor;
        while scan < ops.len() {
            if ops[scan].0 != ' ' {
                last_change = scan;
            }
            if scan - last_change >= UNIFIED_CONTEXT {
                break;
            }
            scan += 1;
        }
        let end = (last_change + 1 + UNIFIED_CONTEXT).min(ops.len());
        let (a_before, b_before) = ops[..start]
            .iter()
            .fold((0usize, 0usize), |(a_count, b_count), (kind, _)| match kind {
                ' ' => (a_count + 1, b_count + 1),
                '-' => (a_count + 1, b_count),
                _ => (a_count, b_count + 1),
            });
        let (a_count, b_count) = ops[start..end]
            .iter()
            .fold((0usize, 0usize), |(a_count, b_count), (kind, _)| match kind {
                ' ' => (a_count + 1, b_count + 1),
                '-' => (a_count + 1, b_count),
                _ => (a_count, b_count + 1),
            });
        let a_start = if a_count == 0 { a_before } else { a_before + 1 };
        let b_start = if b_count == 0 { b_before } else { b_before + 1 };
        out.push_str(&format!("@@ -{a_start},{a_count} +{b_start},{b_count} @@\n"));
        for (kind, line) in &ops[start..end] {
            out.push(*kind);
            out.push_str(line);
            out.push('\n');
        }
        cursor = end;
    }
    out
}

#[allow(clippy::too_many_arguments)]
pub(crate) fn candidate_checkpoint(
    artifact_id: &str,
    base_revision_id: &str,
    base_revision_number: i64,
    candidate_id: &str,
    section_id: &str,
    manual_edit: bool,
    section: ArtifactSection,
    evidence: Vec<EvidenceRow>,
    provider_id: Option<String>,
    model_name: Option<String>,
    job_id: String,
    diff: Value,
) -> Value {
    let ts = now();
    json!({
        "artifact_id": artifact_id,
        "base_revision_id": base_revision_id,
        "base_revision_number": base_revision_number,
        "candidate_id": candidate_id,
        "section_id": section_id,
        "manual_edit": manual_edit,
        "state": "pending",
        "decision": Value::Null,
        "applied_revision_id": Value::Null,
        "candidate": {
            "section": serde_json::to_value(&section).unwrap_or(Value::Null),
            "evidence": serde_json::to_value(&evidence).unwrap_or(Value::Null),
            "provider_id": provider_id,
            "model_name": model_name,
            "job_id": job_id,
        },
        "diff": diff,
        "created_at": ts,
        "updated_at": ts,
    })
}

/// Apply a decision to the candidate. `accept` replaces exactly the reviewed
/// section with the candidate text; `keep` writes nothing. Returns the merged
/// section list and the summary the route reports back.
/// The review card both the candidate route and the decision route answer
/// with: same keys whether the review is still pending or already decided.
pub(crate) fn review_payload(checkpoint: &Value, diff: Value, applied_revision_id: Option<&str>) -> Value {
    json!({
        "state": checkpoint["state"].clone(),
        "base_revision_id": checkpoint["base_revision_id"].clone(),
        "candidate_id": checkpoint["candidate_id"].clone(),
        "section_id": checkpoint["section_id"].clone(),
        "manual_edit": checkpoint["manual_edit"].clone(),
        "decision": checkpoint["decision"].clone(),
        "applied": applied_revision_id.is_some(),
        "applied_revision_id": applied_revision_id,
        "candidate": json!({
            "id": checkpoint["candidate_id"].clone(),
            "section_id": checkpoint["candidate"]["section"]["id"].clone(),
            "heading": checkpoint["candidate"]["section"]["heading"].clone(),
            "body": checkpoint["candidate"]["section"]["body"].clone(),
            "edited_by_user": checkpoint["candidate"]["section"]["edited_by_user"].clone(),
            "evidence_ids": checkpoint["candidate"]["section"]["evidence_ids"].clone(),
        }),
        "diff": diff,
    })
}

pub(crate) fn merge_sections(
    base: &[ArtifactSection],
    candidate: &[ArtifactSection],
    target: &str,
    decision: Decision,
    manual_edit: bool,
) -> Result<(Vec<ArtifactSection>, Value)> {
    let base_section = base
        .iter()
        .find(|section| section.id == target)
        .ok_or_else(|| ApiError::missing("作品章节"))?;
    let candidate_section = candidate
        .iter()
        .find(|section| section.id == target)
        .ok_or_else(|| ApiError::missing("作品章节"))?;
    let resolved = match decision {
        Decision::Accept => Decision::Accept,
        Decision::Keep => Decision::Keep,
        Decision::Auto if manual_edit => {
            return Err(crate::jobs::conflict(
                "该节由用户手改，重新生成不会自动覆盖；请明确选择保留手改（keep）或采用候选（accept）",
            ));
        }
        Decision::Auto => Decision::Accept,
    };
    let mut sections = base.to_vec();
    let index = sections
        .iter()
        .position(|section| section.id == target)
        .ok_or_else(|| ApiError::missing("作品章节"))?;
    let mut resolved_section = candidate_section.clone();
    resolved_section.edited_by_user = false;
    if resolved == Decision::Accept {
        sections[index] = resolved_section;
    } else {
        sections[index] = base_section.clone();
    }
    let summary = json!({
        "applied": resolved == Decision::Accept,
        "decision": resolved.name(),
        "section_id": target,
        "manual_edit": manual_edit,
        "base_revision_id": Value::Null,
        "candidate_id": Value::Null,
        "evidence_ids": if resolved == Decision::Accept { candidate_section.evidence_ids.clone() } else { base_section.evidence_ids.clone() },
    });
    Ok((sections, summary))
}

#[cfg(test)]
mod tests {
    use super::*;

    fn section(id: &str, body: &str, edited: bool) -> ArtifactSection {
        ArtifactSection {
            id: id.to_owned(),
            heading: "小节".to_owned(),
            body: body.to_owned(),
            edited_by_user: edited,
            status: "supported".to_owned(),
            evidence_ids: Vec::new(),
            layers: None,
        }
    }

    #[test]
    fn unified_diff_says_what_changed_and_what_stayed() {
        let diff = unified_diff("标题\n用户手改 A\n共享结尾", "标题\n候选 B\n共享结尾");
        assert!(diff.contains("@@ "), "{diff}");
        assert!(diff.contains("-用户手改 A"), "{diff}");
        assert!(diff.contains("+候选 B"), "{diff}");
        assert!(diff.contains(" 标题"), "{diff}");
        assert_eq!(unified_diff("一样", "一样"), "");
    }

    #[test]
    fn a_hand_edited_section_is_a_manual_conflict_not_a_silent_change() {
        let base = vec![section("sec-a", "用户手改 A", true), section("sec-b", "不动", false)];
        let candidate = vec![section("sec-a", "候选 B", false), section("sec-b", "不动", false)];
        let diff = section_diffs(&base, &candidate);
        assert_eq!(diff["stats"]["changed"], 1);
        assert_eq!(diff["stats"]["unchanged"], 1);
        assert_eq!(diff["stats"]["manual_conflicts"], 1);
        let (kept, summary) =
            merge_sections(&base, &candidate, "sec-a", Decision::Keep, true).unwrap();
        assert_eq!(kept[0].body, "用户手改 A");
        assert_eq!(summary["applied"], json!(false));
        assert_eq!(summary["decision"], json!("keep"));
        assert!(
            merge_sections(&base, &candidate, "sec-a", Decision::Auto, true).is_err(),
            "an undecided manual conflict must refuse"
        );
        let (accepted, summary) =
            merge_sections(&base, &candidate, "sec-a", Decision::Accept, true).unwrap();
        assert_eq!(accepted[0].body, "候选 B");
        assert_eq!(accepted[0].edited_by_user, false);
        assert_eq!(summary["applied"], json!(true));
        assert_eq!(accepted[1].body, "不动");
    }

    #[test]
    fn decision_parser_accepts_the_two_reviewed_answers_only() {
        assert_eq!(Decision::parse(None).unwrap(), Decision::Auto);
        assert_eq!(Decision::parse(Some("accept")).unwrap(), Decision::Accept);
        assert_eq!(Decision::parse(Some("keep")).unwrap(), Decision::Keep);
        assert!(Decision::parse(Some("overwrite")).is_err());
    }
}
