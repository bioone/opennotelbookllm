//! Plan/rendered page sync. A plan page and the rendered page it generated keep
//! one stable identity: the rendered page's `page_id`. Regeneration merges the
//! two sides by that identity instead of rebuilding the deck.
//!
//! The revision snapshot records, for each page, the plan fingerprint
//! (`plan_hash`) and the rendered fingerprint (`content_hash`) it was generated
//! from. A later generate compares the current plan page and the current head
//! page against that record:
//!
//! - both unchanged      → the head page is reused (identity, hash, narration);
//! - only the plan moved → the page is overwritten from the plan, same id;
//! - only the head moved → the local edit is kept; the plan edit waits;
//! - both moved          → a shown conflict, never a silent overwrite.
//!
//! Records written by older revisions have no `plan_hash`; the tolerant
//! fallback below compares the fields the generator copies verbatim, so a
//! legacy deck keeps working without letting a value that is derived from the
//! source cells look like a plan edit.
use crate::{Result, retrieval};
use serde_json::{Value, json};

/// The plan page's content fingerprint. Identity (`page_id`, `position`) is not
/// part of it, and neither is anything the generator derives from source cells,
/// so saving an unrelated page cannot move it.
pub fn plan_hash(page: &Value) -> Result<String> {
    Ok(retrieval::hash(&serde_json::to_string(&plan_fingerprint(page))?))
}

fn plan_fingerprint(page: &Value) -> Value {
    json!({
        "layout": page["layout"],
        "title": page["title"],
        "bullets": page["bullets"],
        "instruction": page["instruction"],
        "creative": page["creative"],
        "facts": page["facts"],
        "numbers": page["numbers"],
    })
}

/// Whether the current plan page differs from what the snapshot recorded when
/// the page was generated. A snapshot with a `plan_hash` is exact; a legacy
/// snapshot falls back to the fields the generator copies verbatim.
pub fn plan_drifted(plan_page: &Value, snapshot: &Value) -> bool {
    if let Some(recorded) = snapshot["plan_hash"].as_str() {
        return plan_hash(plan_page).map(|hash| hash != recorded).unwrap_or(true);
    }
    legacy_plan_drifted(plan_page, snapshot)
}

fn legacy_plan_drifted(plan_page: &Value, snapshot: &Value) -> bool {
    for field in ["layout", "title", "bullets", "instruction", "creative", "facts"] {
        if plan_page[field] != snapshot[field] {
            return true;
        }
    }
    let identity = |number: &Value| {
        json!({
            "label": number["label"],
            "unit": number["unit"],
            "source_cell": number["source_cell"],
        })
    };
    let planned = plan_page["numbers"].as_array().map(|items| items.iter().map(identity).collect::<Vec<_>>()).unwrap_or_default();
    let generated = snapshot["numbers"].as_array().map(|items| items.iter().map(identity).collect::<Vec<_>>()).unwrap_or_default();
    planned != generated
}

/// Whether the rendered head page moved away from the revision that generated
/// it. A snapshot without its own `content_hash` cannot prove the page was
/// untouched, so the answer is `true`: a local edit must never be overwritten
/// on a guess, and a plan-only change then surfaces as a conflict instead.
pub fn locally_changed(head_hash: Option<&str>, snapshot: &Value) -> bool {
    match (head_hash, snapshot["content_hash"].as_str()) {
        (Some(current), Some(recorded)) => current != recorded,
        _ => true,
    }
}

/// A short difference for one page that both the plan and the rendered deck
/// changed. The message names both versions so the person can decide.
pub fn conflict_note(position: i64, plan_page: &Value, head_page: &Value) -> Value {
    json!({
        "page_id": plan_page["page_id"],
        "position": position,
        "plan_title": plan_page["title"],
        "local_title": head_page["title"],
        "plan_bullets": plan_page["bullets"],
        "local_bullets": head_page["bullets"],
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    fn plan_page(title: &str) -> Value {
        json!({
            "page_id": "p1", "position": 1, "layout": "note", "title": title,
            "bullets": ["要点"], "instruction": null, "creative": false,
            "facts": [{"text": "事实", "source_id": "s1", "page": 1, "quote": "引文"}],
            "numbers": [],
        })
    }

    fn snapshot(title: &str) -> Value {
        let mut page = plan_page(title);
        page["plan_hash"] = json!(plan_hash(&page).unwrap());
        page["content_hash"] = json!("rendered-hash");
        page
    }

    #[test]
    fn an_unchanged_plan_matches_its_snapshot_but_a_text_change_does_not() {
        let recorded = snapshot("原标题");
        assert!(!plan_drifted(&plan_page("原标题"), &recorded));
        assert!(plan_drifted(&plan_page("改过的标题"), &recorded));
    }

    #[test]
    fn a_number_value_derived_from_the_cell_is_not_a_plan_edit_in_a_legacy_snapshot() {
        // A legacy snapshot has no plan_hash: the number value differs because
        // the generator read it from the cell, not because the plan moved.
        let mut legacy = plan_page("标题");
        legacy["plan_hash"] = Value::Null;
        legacy["numbers"] = json!([{"label": "数值", "value": "42", "unit": "mM", "source_cell": "测量!B1"}]);
        let mut planned = plan_page("标题");
        planned["numbers"] = json!([{"label": "数值", "value": "42 mM", "unit": "mM", "source_cell": "测量!B1", "source_id": "s1"}]);
        assert!(!plan_drifted(&planned, &legacy), "the same cell is not a plan edit");
        planned["title"] = json!("改过的标题");
        assert!(plan_drifted(&planned, &legacy));
    }

    #[test]
    fn an_unknown_head_baseline_counts_as_a_local_edit() {
        let recorded = snapshot("标题");
        assert!(locally_changed(Some("rendered-hash"), &recorded) == false);
        assert!(locally_changed(Some("other-hash"), &recorded));
        assert!(locally_changed(None, &recorded), "a missing baseline must not be overwritten");
        let mut legacy = snapshot("标题");
        legacy["content_hash"] = Value::Null;
        assert!(locally_changed(Some("rendered-hash"), &legacy));
    }
}
