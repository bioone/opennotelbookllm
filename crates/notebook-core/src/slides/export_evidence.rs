//! The one evidence-admissibility rule shared by the head export and a pinned
//! revision. A slide may leave the product as verified media only when every
//! number it renders rests on a recorded source cell that existed and carried
//! that exact value.
//!
//! The head export checks the record the current pages hold; a pinned revision
//! checks the record stored when that revision was generated. The rule never
//! consults the current parse for a pinned revision, so repairing a missing
//! cell today cannot grant an old revision retroactive eligibility.
use serde_json::Value;

/// True when every rendered number object carries its own evidence and that
/// evidence records a present cell with the same numeric value the slide shows.
/// A null record, a `missing` cell record, a record without a cell reference,
/// or a recorded value different from the displayed one cannot stand as fact.
pub fn numbers_admissible(objects: &[Value]) -> bool {
    for object in objects.iter().filter(|object| object["kind"].as_str() == Some("chart")) {
        let shown = object["value"].as_str().unwrap_or_default();
        let evidence = &object["evidence"];
        if evidence.is_null() {
            return false;
        }
        if evidence["missing"].as_bool() == Some(true) {
            return false;
        }
        if evidence["source_cell"].as_str().unwrap_or_default().is_empty() {
            return false;
        }
        if evidence["value"].as_str().unwrap_or_default() != shown {
            return false;
        }
    }
    true
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    fn chart(value: &str, evidence: Value) -> Value {
        json!({"kind": "chart", "text": value, "value": value, "citation": "测量!B1", "evidence": evidence})
    }

    #[test]
    fn a_present_cell_with_the_same_value_is_admissible() {
        let objects = [chart(
            "42",
            json!({"source_cell": "测量!B1", "raw": "42 mM", "unit": "mM", "missing": false, "value": "42"}),
        )];
        assert!(numbers_admissible(&objects));
    }

    #[test]
    fn a_missing_cell_or_a_value_that_disagrees_is_refused() {
        let missing = [chart(
            "98765",
            json!({"source_cell": "测量!Z9", "raw": Value::Null, "unit": Value::Null, "missing": true, "value": Value::Null}),
        )];
        assert!(!numbers_admissible(&missing), "an absent cell must not export");
        let conflict = [chart(
            "42",
            json!({"source_cell": "测量!B1", "raw": "7 mM", "unit": "mM", "missing": false, "value": "7"}),
        )];
        assert!(!numbers_admissible(&conflict), "a displayed value different from the record must not export");
        let uncited = [chart("42", json!({"source_cell": "", "raw": "42 mM", "missing": false, "value": "42"}))];
        assert!(!numbers_admissible(&uncited), "a number without a named cell must not export");
        let no_evidence = [chart("42", Value::Null)];
        assert!(!numbers_admissible(&no_evidence), "a number without evidence must not export");
    }

    #[test]
    fn non_number_objects_do_not_take_part_in_the_rule() {
        let objects = [json!({"kind": "title", "text": "标题", "value": null, "evidence": Value::Null})];
        assert!(numbers_admissible(&objects));
    }
}
