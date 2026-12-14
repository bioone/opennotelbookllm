//! A page's review is not an endorsement of arbitrary narration. Keep the exact
//! content/audio binding in the existing audit JSON, leaving legacy rows unknown.
use super::*;
use crate::jobs::conflict;

pub(super) fn audits(
    db: &rusqlite::Connection,
    id: &str,
) -> Result<std::collections::HashMap<i64, SceneAudit>> {
    let mut stmt=db.prepare("SELECT position,page_id,page_hash,review_state,evidence_json FROM explainer_scenes WHERE render_id=?1")?;
    let mut rows = stmt.query([id])?;
    let mut audits = std::collections::HashMap::new();
    while let Some(row) = rows.next()? {
        audits.insert(
            row.get(0)?,
            SceneAudit {
                page_id: row.get(1)?,
                page_hash: row.get(2)?,
                review: row.get(3)?,
                evidence: serde_json::from_str(&row.get::<_, String>(4)?)?,
            },
        );
    }
    Ok(audits)
}

fn unit_key(unit: &str) -> &str {
    match unit {
        "mmol/L" => "mM",
        "μmol/L" | "µmol/L" | "μM" => "µM",
        "mol/L" => "M",
        _ => unit,
    }
}

fn split(text: &str) -> (&str, &str) {
    let end = text
        .find(|ch: char| !matches!(ch, '0'..='9' | '.' | '-' | '+' | ',' | '−'))
        .unwrap_or(text.len());
    let (value, unit) = text.split_at(end);
    (value, unit_key(unit))
}

fn same_value(left: &str, right: &str) -> bool {
    fn canonical(v: &str) -> &str {
        let v = v.trim_start_matches('+');
        if v.contains('.') {
            v.trim_end_matches('0').trim_end_matches('.')
        } else {
            v
        }
    }
    canonical(left) == canonical(right)
}

pub(super) fn check(input: &SceneInput, page: &Value, previous: Option<&Value>) -> Result<()> {
    if input
        .page_id
        .as_deref()
        .is_some_and(|id| Some(id) != page["id"].as_str())
        || input
            .expected_page_hash
            .as_deref()
            .is_some_and(|hash| Some(hash) != page["content_hash"].as_str())
    {
        return Err(conflict("页面已变化，请刷新幻灯片并核对场景"));
    }
    let numbers = &page["outline"]["numbers"];
    // The metric layout currently carries one measured value. Do not treat
    // unrelated dates, durations or slide indices as measurements.
    let Some(metric) = numbers.as_array().filter(|v| v.len() == 1).map(|v| &v[0]) else {
        return Ok(());
    };
    let (Some(value), Some(unit)) = (metric["value"].as_str(), metric["unit"].as_str()) else {
        return Ok(());
    };
    let old = previous.and_then(|v| v["numbers"].as_array()?.first());
    for (label, line) in [("旁白", &input.narration), ("字幕", &input.subtitle)] {
        for fact in quantities::quantities(line) {
            let (stated, stated_unit) = split(&fact);
            if stated.is_empty() {
                continue;
            }
            let wrong_value = !stated_unit.is_empty()
                && stated_unit == unit_key(unit)
                && !same_value(stated, value);
            let previous_value = old.is_some_and(|row| {
                let old_unit = unit_key(row["unit"].as_str().unwrap_or_default());
                let old_value = row["value"].as_str().unwrap_or_default();
                same_value(stated, old_value)
                    && ((!same_value(old_value, value) && stated_unit.is_empty())
                        || (stated_unit == old_unit
                            && (old_unit != unit_key(unit) || !same_value(old_value, value))))
            });
            if wrong_value || previous_value {
                return Err(ApiError::validation(format!(
                    "{label}中的测量值 {fact} 与当前页 {value} {unit} 不一致，请核对后重建"
                )));
            }
        }
    }
    Ok(())
}

fn content(audit: &SceneAudit, narration: &str, subtitle: &str) -> String {
    digest(
        json!([
            1,
            audit.page_id,
            audit.page_hash,
            audit.evidence["numbers"],
            audit.evidence["evidence"],
            narration,
            subtitle
        ])
        .to_string()
        .as_bytes(),
    )
}

pub(super) fn binding(draft: &SceneDraft, audio_hash: Option<String>) -> Value {
    let hash = content(&draft.audit, &draft.narration, &draft.subtitle);
    json!({
        "schema":1, "content_sha256":hash,
        "revision_id":digest(json!([1,hash,audio_hash]).to_string().as_bytes()),
        "audio_sha256":audio_hash,
    })
}

pub(super) fn same_page(audit: &SceneAudit, page: &Value) -> bool {
    let current = SceneAudit::from_page(Some(page));
    current.page_id == audit.page_id
        && current.page_hash.is_some()
        && current.page_hash == audit.page_hash
        && current.review == "ready"
        && current.evidence["numbers"] == audit.evidence["numbers"]
        && current.evidence["evidence"] == audit.evidence["evidence"]
}

pub(super) fn bound(audit: &SceneAudit, row: &SceneRow, directory: &FsPath) -> bool {
    let binding = &audit.evidence["binding"];
    binding["schema"] == 1
        && binding["content_sha256"] == content(audit, &row.narration, &row.subtitle)
        && binding["audio_sha256"] == json!(narration_digest(directory, row.position))
}

pub(super) fn describe(
    scene: &mut Value,
    row: &SceneRow,
    audit: &SceneAudit,
    pages: &[Value],
    directory: &FsPath,
) {
    let binding = &audit.evidence["binding"];
    let page = pages.iter().find(|page| page["id"] == audit.page_id);
    let source = match page {
        _ if audit.page_id.is_empty() || audit.page_hash.is_none() => "legacy_unknown",
        None => "missing",
        Some(page) if same_page(audit, page) => "current",
        Some(_) => "changed",
    };
    let valid = bound(audit, row, directory);
    scene["source_state"] = json!(source);
    scene["content_review"] = json!(if !binding.is_object() {
        "legacy_review_required"
    } else if source != "current" || !valid {
        "needs_review"
    } else {
        "unreviewed"
    });
    scene["audio_state"] = json!(if scene["duration_note"] == "narration_audio_unreadable" {
        "invalid"
    } else if scene["narration_audio_ms"].is_null() {
        if binding["audio_sha256"].is_string() {
            "invalid"
        } else {
            "absent"
        }
    } else if !valid || source != "current" {
        "stale"
    } else {
        "valid"
    });
    scene["revision_id"] = binding["revision_id"].clone();
    reviews::describe(scene, &audit.evidence);
    scene["page"] =
        json!({"id":audit.page_id,"content_hash":audit.page_hash,"review_state":audit.review});
    scene["evidence"] =
        json!({"numbers":audit.evidence["numbers"],"evidence":audit.evidence["evidence"]});
}
