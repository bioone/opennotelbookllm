//! One materialized, signed, nullable point series shared by the chart, the
//! result table and the offline export (R4-T06).
//!
//! `execute()` in `analysis.rs` builds exactly one [`Series`] per aggregated
//! analysis and derives both the returned table and the legacy `chart` object
//! from it. `interactive.rs` renders the stored `series_v2` JSON, so the
//! preview page, the in-app chart and the exported bytes cannot drift apart.
//! A legacy `result_json` without `series_v2` is never reinterpreted as a
//! graph: callers fall back to showing the original table.

use crate::ApiError;
use serde_json::{Value, json};

/// `series_v2` carries a version so an old page can refuse to guess. A page
/// that does not know this version must show the original table only.
pub(crate) const SERIES_VERSION: u64 = 2;

/// The one declared pipeline order: `filter* -> group_by? -> aggregate? ->
/// chart?`, with `chart` terminal. Steps must move forward through this order.
#[derive(Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord)]
pub(crate) enum Stage {
    Filter,
    Group,
    Aggregate,
    Chart,
}

pub(crate) fn stage_of(op: &str) -> Option<Stage> {
    match op {
        "filter" => Some(Stage::Filter),
        "group_by" => Some(Stage::Group),
        "aggregate" => Some(Stage::Aggregate),
        "chart" => Some(Stage::Chart),
        _ => None,
    }
}

/// A located refusal: the message names the 1-based position and, when the
/// caller sent one, the step id, so a client can point at the offending step
/// instead of guessing which input was coerced.
pub(crate) fn step_error(position: usize, step: &Value, message: &str) -> ApiError {
    let op = step["op"].as_str().unwrap_or("?");
    let id = step["id"]
        .as_str()
        .filter(|id| !id.is_empty())
        .map(|id| format!("#{id}"))
        .unwrap_or_default();
    ApiError::validation(format!("分析第 {} 步{id}（{op}）：{message}", position + 1))
}

/// One point of the materialized series. `None` is a real missing value, kept
/// distinct from zero, and never borrowed from a neighbouring row.
#[derive(Debug, Clone, PartialEq)]
pub(crate) struct Point {
    pub key: String,
    pub value: Option<f64>,
}

impl Point {
    pub(crate) fn defined(key: impl Into<String>, value: f64) -> Self {
        Self { key: key.into(), value: Some(value) }
    }

    pub(crate) fn missing(key: impl Into<String>) -> Self {
        Self { key: key.into(), value: None }
    }

    fn json(&self) -> Value {
        json!({
            "key": self.key,
            "value": self.value.map_or(Value::Null, |value| json!(value)),
            "unit": Value::Null,
            "missing": self.value.is_none(),
        })
    }
}

/// The single materialized nullable series. `kind` is the chart kind
/// (`bar`/`line`) when a chart is requested and `table` for the no-chart
/// branch, so every returned result declares how its points should be read.
#[derive(Debug, Clone, PartialEq)]
pub(crate) struct Series {
    pub kind: String,
    pub x: String,
    pub aggregate: Option<String>,
    pub points: Vec<Point>,
}

impl Series {
    pub(crate) fn valid_count(&self) -> usize {
        self.points.iter().filter(|point| point.value.is_some()).count()
    }

    pub(crate) fn missing_count(&self) -> usize {
        self.points.len() - self.valid_count()
    }

    /// Labels and values for the compatibility `chart` field, in point order
    /// and including explicit `null` break points.
    pub(crate) fn chart_parts(&self) -> (Vec<String>, Vec<Value>) {
        (
            self.points.iter().map(|point| point.key.clone()).collect(),
            self.points
                .iter()
                .map(|point| point.value.map_or(Value::Null, |value| json!(value)))
                .collect(),
        )
    }

    /// The returned table is a projection of the same points.
    pub(crate) fn table(&self) -> (Vec<String>, Vec<Vec<String>>) {
        (
            vec![self.x.clone(), "value".to_owned()],
            self.points
                .iter()
                .map(|point| vec![point.key.clone(), point.value.map_or_else(String::new, format_cell)])
                .collect(),
        )
    }

    pub(crate) fn json(&self) -> Value {
        json!({
            "version": SERIES_VERSION,
            "kind": self.kind,
            "x": self.x,
            "unit": Value::Null,
            "aggregate": self.aggregate,
            "valid_count": self.valid_count(),
            "missing_count": self.missing_count(),
            "points": self.points.iter().map(Point::json).collect::<Vec<_>>(),
        })
    }
}

/// The textual form the result table always used for one scalar.
pub(crate) fn format_cell(value: f64) -> String {
    format!("{value:.6}")
}
