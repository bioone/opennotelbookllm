//! Cross-source comparison (R3-T15): the shipped HTTP entry behind
//! `/api/notebooks/{notebook_id}/comparisons`.
//!
//! The rules are deliberately conservative. Two measurements of the same metric
//! are only compared when they were taken under the same condition and in the
//! same unit; a conversion that reconciled units records its path and keeps the
//! original value queryable. A conflicting value under one condition keeps both
//! items, and a missing value is `Unknown` rather than zero. Every item names
//! the source and the immutable parse version it came from, and the entry
//! refuses (404) any item whose source is not currently linked to the notebook
//! and ready at exactly that version — before it produces a result.
use crate::{ApiError, AppState, Result, store};
use axum::{
    Json,
    extract::{Path, State},
};
use rusqlite::{Connection, OptionalExtension, params};
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};

/// One measurement offered for comparison, together with the evidence it came
/// from. The fields are the wire contract; a response always carries them back
/// unchanged so a reader can follow an item to its source.
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub(crate) struct ComparisonItem {
    pub(crate) metric: String,
    pub(crate) condition: String,
    #[serde(default)]
    pub(crate) value: Option<f64>,
    pub(crate) unit: String,
    /// The path a unit conversion took, when one happened. `None` means the
    /// item's unit is the one its source published.
    #[serde(default)]
    pub(crate) conversion_path: Option<String>,
    /// The value before `conversion_path` was applied, kept queryable.
    #[serde(default)]
    pub(crate) original_value: Option<f64>,
    pub(crate) source_id: String,
    pub(crate) source_version_id: String,
}

/// Record a unit conversion on an item: the value is converted and the path
/// plus the original value stay queryable. A missing value is not converted and
/// reports `false` without fabricating a path or an original.
///
/// The desktop records conversions before submitting an item; this function is
/// that record's contract and is exercised by the module tests. Remove the
/// `allow` once a caller inside the router needs it directly.
#[allow(dead_code)]
pub(crate) fn convert(item: &mut ComparisonItem, to_unit: &str, path: &str, factor: f64) -> bool {
    let Some(value) = item.value else {
        return false;
    };
    item.original_value = Some(value);
    item.value = Some(value * factor);
    item.unit = to_unit.to_owned();
    item.conversion_path = Some(path.to_owned());
    true
}

/// The verdict for one metric. Every variant keeps the full item list; the
/// variant is a statement about whether the values may be read together, not a
/// reason to discard evidence.
#[derive(Clone, Debug, PartialEq)]
pub(crate) enum Group {
    Comparable(Vec<ComparisonItem>),
    NotComparable(Vec<ComparisonItem>),
    Conflict(Vec<ComparisonItem>),
    Unknown(Vec<ComparisonItem>),
}

impl Group {
    pub(crate) fn verdict(&self) -> &'static str {
        match self {
            Group::Comparable(_) => "comparable",
            Group::NotComparable(_) => "not_comparable",
            Group::Conflict(_) => "conflict",
            Group::Unknown(_) => "unknown",
        }
    }

    /// Why the items may not be read together, for a reader who needs to know
    /// whether the obstruction was the experiment or the arithmetic.
    pub(crate) fn reason(&self) -> Option<&'static str> {
        match self {
            Group::Comparable(_) => None,
            Group::Unknown(_) => Some("missing value"),
            Group::Conflict(_) => Some("value conflict"),
            Group::NotComparable(items) if differs(items, |item| &item.condition) => {
                Some("condition mismatch")
            }
            Group::NotComparable(_) => Some("unit mismatch"),
        }
    }

    pub(crate) fn into_items(self) -> Vec<ComparisonItem> {
        match self {
            Group::Comparable(items)
            | Group::NotComparable(items)
            | Group::Conflict(items)
            | Group::Unknown(items) => items,
        }
    }
}

fn differs(items: &[ComparisonItem], field: impl Fn(&ComparisonItem) -> &str) -> bool {
    items
        .windows(2)
        .any(|pair| field(&pair[0]) != field(&pair[1]))
}

/// Group the items of one metric.
///
/// * different conditions ⇒ `NotComparable` (nothing is compared);
/// * different units at the same condition ⇒ `NotComparable` (a direct
///   comparison would add milliseconds to seconds);
/// * the same condition with conflicting values ⇒ `Conflict` (both kept);
/// * every value missing ⇒ `Unknown`.
pub(crate) fn group(metric: &str, items: &[ComparisonItem]) -> Group {
    let rows: Vec<ComparisonItem> = items
        .iter()
        .filter(|item| item.metric == metric)
        .cloned()
        .collect();
    if rows.iter().all(|item| item.value.is_none()) {
        return Group::Unknown(rows);
    }
    if differs(&rows, |item| &item.condition) {
        return Group::NotComparable(rows);
    }
    if differs(&rows, |item| &item.unit) {
        return Group::NotComparable(rows);
    }
    let values: Vec<f64> = rows.iter().filter_map(|item| item.value).collect();
    if values.windows(2).any(|pair| pair[0] != pair[1]) {
        return Group::Conflict(rows);
    }
    Group::Comparable(rows)
}

/// Group every distinct metric, in the order the caller listed them, so the
/// response reads back like the request.
pub(crate) fn by_metric(items: &[ComparisonItem]) -> Vec<Value> {
    let mut comparisons: Vec<Value> = Vec::new();
    for item in items {
        if comparisons
            .iter()
            .any(|entry| entry["metric"].as_str() == Some(item.metric.as_str()))
        {
            continue;
        }
        let grouped = group(&item.metric, items);
        comparisons.push(json!({
            "metric": item.metric.clone(),
            "verdict": grouped.verdict(),
            "reason": grouped.reason(),
            "items": grouped.into_items(),
        }));
    }
    comparisons
}

/// Revoke a source: only that source's items leave the comparison set; items
/// from other sources keep their attribution and nothing survives claiming the
/// revoked source. No route consumes it yet — it is the set's own operation and
/// is exercised by the module tests; remove the `allow` once a route revokes
/// items from a stored comparison.
#[allow(dead_code)]
pub(crate) fn revoke(items: &[ComparisonItem], source_id: &str) -> Vec<ComparisonItem> {
    items
        .iter()
        .filter(|item| item.source_id != source_id)
        .cloned()
        .collect()
}

/// Refuse (404) unless the item's source is linked to this notebook, ready, and
/// currently parsed at exactly the version the item names.
fn require_linked_ready(db: &Connection, notebook_id: &str, item: &ComparisonItem) -> Result<()> {
    let current: Option<Option<String>> = db
        .query_row(
            "SELECT s.version_id FROM sources s
             JOIN notebook_sources ns ON ns.source_id=s.id
             WHERE ns.notebook_id=?1 AND s.id=?2 AND s.status='ready'",
            params![notebook_id, item.source_id],
            |row| row.get(0),
        )
        .optional()?;
    match current {
        Some(version) if version.as_deref() == Some(item.source_version_id.as_str()) => Ok(()),
        _ => Err(ApiError::missing("比较来源")),
    }
}

const MAX_ITEMS: usize = 200;

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct ComparisonBody {
    items: Vec<ComparisonItem>,
}

pub(crate) async fn compare_items(
    State(state): State<AppState>,
    Path(notebook_id): Path<String>,
    Json(body): Json<Value>,
) -> Result<Json<Value>> {
    let body: ComparisonBody =
        serde_json::from_value(body).map_err(|_| ApiError::validation("比较请求字段无效"))?;
    if body.items.is_empty() {
        return Err(ApiError::validation("至少需要一条比较项"));
    }
    if body.items.len() > MAX_ITEMS {
        return Err(ApiError::validation("一次比较最多 200 条"));
    }
    for item in &body.items {
        if item.metric.trim().is_empty()
            || item.condition.trim().is_empty()
            || item.source_id.trim().is_empty()
        {
            return Err(ApiError::validation("比较项缺少指标、条件或来源"));
        }
    }
    let comparisons = state
        .db_read({
            let notebook_id = notebook_id.clone();
            let items = body.items.clone();
            move |db| {
                store::notebook(db, &notebook_id)?;
                for item in &items {
                    require_linked_ready(db, &notebook_id, item)?;
                }
                Ok(by_metric(&items))
            }
        })
        .await?;
    Ok(Json(json!({"comparisons": comparisons})))
}

/// The GET side is informational: the comparison itself is a POST. The
/// notebook must exist, so the path cannot answer for a notebook that does not.
pub(crate) async fn comparison_info(
    State(state): State<AppState>,
    Path(notebook_id): Path<String>,
) -> Result<Json<Value>> {
    state
        .db_read(move |db| {
            store::notebook(db, &notebook_id)?;
            Ok(())
        })
        .await?;
    Ok(Json(json!({
        "route": "/api/notebooks/{notebook_id}/comparisons",
        "method": "POST",
        "request": {"items": [{
            "metric": "响应时间", "condition": "干燥", "value": 42.0, "unit": "ms",
            "conversion_path": null, "original_value": null,
            "source_id": "…", "source_version_id": "…"
        }]},
        "response": {"comparisons": [{
            "metric": "响应时间",
            "verdict": "comparable|not_comparable|conflict|unknown",
            "reason": "condition mismatch|unit mismatch|value conflict|missing value|null",
            "items": []
        }]}
    })))
}

#[cfg(test)]
mod tests {
    use super::*;

    fn item(metric: &str, condition: &str, value: Option<f64>, source: &str) -> ComparisonItem {
        ComparisonItem {
            metric: metric.into(),
            condition: condition.into(),
            value,
            unit: "ms".into(),
            conversion_path: None,
            original_value: None,
            source_id: source.into(),
            source_version_id: format!("{source}-v1"),
        }
    }

    fn values(items: &[ComparisonItem]) -> Vec<Option<f64>> {
        items.iter().map(|item| item.value).collect()
    }

    #[test]
    fn different_conditions_are_not_compared_directly() {
        let items = vec![
            item("响应时间", "干燥", Some(42.0), "src-a"),
            item("响应时间", "湿润", Some(58.0), "src-b"),
        ];
        let Group::NotComparable(rows) = group("响应时间", &items) else {
            panic!("different conditions must not be compared");
        };
        assert_eq!(
            group("响应时间", &items).reason(),
            Some("condition mismatch")
        );
        assert_eq!(values(&rows), vec![Some(42.0), Some(58.0)]);
        assert_eq!(rows[0].source_id, "src-a");
        assert_eq!(rows[1].source_version_id, "src-b-v1");
    }

    #[test]
    fn conversion_records_its_path_and_keeps_the_original_queryable() {
        let mut converted = item("响应时间", "干燥", Some(42.0), "src-a");
        assert!(convert(&mut converted, "s", "ms -> s: /1000", 0.001));
        assert_eq!(converted.value, Some(0.042));
        assert_eq!(converted.unit, "s");
        assert_eq!(converted.original_value, Some(42.0));
        assert_eq!(converted.conversion_path.as_deref(), Some("ms -> s: /1000"));

        let mut missing = item("响应时间", "干燥", None, "src-a");
        assert!(!convert(&mut missing, "s", "ms -> s: /1000", 0.001));
        assert_eq!(missing.value, None);
        assert_eq!(missing.original_value, None);
        assert_eq!(missing.conversion_path, None);
        assert_eq!(missing.unit, "ms", "a missing value is not re-labelled");
    }

    #[test]
    fn different_units_without_a_conversion_are_a_unit_mismatch() {
        let items = vec![
            item("响应时间", "干燥", Some(42.0), "src-a"),
            ComparisonItem {
                unit: "s".into(),
                value: Some(0.058),
                ..item("响应时间", "干燥", None, "src-b")
            },
        ];
        let Group::NotComparable(rows) = group("响应时间", &items) else {
            panic!("milliseconds and seconds must not be compared directly");
        };
        assert_eq!(group("响应时间", &items).reason(), Some("unit mismatch"));
        assert_eq!(values(&rows), vec![Some(42.0), Some(0.058)]);

        // With the conversion recorded against a common unit, the same
        // measurements become comparable and the original stays readable.
        let mut converted = item("响应时间", "干燥", Some(42.0), "src-a");
        assert!(convert(&mut converted, "s", "ms -> s: /1000", 0.001));
        let converted = vec![
            converted,
            ComparisonItem {
                unit: "s".into(),
                value: Some(0.042),
                ..item("响应时间", "干燥", None, "src-b")
            },
        ];
        let Group::Comparable(rows) = group("响应时间", &converted) else {
            panic!("converted units must be comparable");
        };
        assert_eq!(group("响应时间", &converted).reason(), None);
        assert_eq!(rows[0].original_value, Some(42.0));
        assert_eq!(rows[0].conversion_path.as_deref(), Some("ms -> s: /1000"));
    }

    #[test]
    fn conflicting_values_under_the_same_condition_keep_both_items() {
        let items = vec![
            item("响应时间", "干燥", Some(42.0), "src-a"),
            item("响应时间", "干燥", Some(58.0), "src-b"),
        ];
        let Group::Conflict(rows) = group("响应时间", &items) else {
            panic!("conflicting values must be reported as a conflict");
        };
        assert_eq!(group("响应时间", &items).reason(), Some("value conflict"));
        assert_eq!(values(&rows), vec![Some(42.0), Some(58.0)]);
    }

    #[test]
    fn a_missing_value_is_unknown() {
        let items = vec![item("响应时间", "干燥", None, "src-a")];
        let Group::Unknown(rows) = group("响应时间", &items) else {
            panic!("a missing value must be Unknown");
        };
        assert_eq!(group("响应时间", &items).reason(), Some("missing value"));
        assert_eq!(rows.len(), 1);
        assert_eq!(values(&rows), vec![None]);
    }

    #[test]
    fn every_grouped_item_echoes_its_source_and_version() {
        let items = vec![
            item("响应时间", "干燥", Some(42.0), "src-a"),
            item("published_weight", "批次一", Some(5.0), "src-b"),
        ];
        let groups = by_metric(&items);
        assert_eq!(groups.len(), 2);
        assert_eq!(groups[0]["metric"], "响应时间");
        assert_eq!(groups[0]["verdict"], "comparable");
        assert_eq!(groups[1]["metric"], "published_weight");
        assert_eq!(groups[1]["items"][0]["source_id"], "src-b");
        assert_eq!(groups[1]["items"][0]["source_version_id"], "src-b-v1");
        assert_eq!(
            groups[0]["items"][0]["source_version_id"], "src-a-v1",
            "the version travels back with the result"
        );
    }

    #[test]
    fn revoking_a_source_removes_only_its_own_items() {
        let items = vec![
            item("响应时间", "干燥", Some(42.0), "src-a"),
            item("响应时间", "湿润", Some(58.0), "src-b"),
            item("响应时间", "干燥", Some(42.0), "src-b"),
        ];
        let remaining = revoke(&items, "src-a");
        assert_eq!(remaining.len(), 2);
        assert!(remaining.iter().all(|item| item.source_id == "src-b"));
        assert_eq!(values(&remaining), vec![Some(58.0), Some(42.0)]);
        assert_eq!(remaining[1].source_version_id, "src-b-v1");
    }
}
