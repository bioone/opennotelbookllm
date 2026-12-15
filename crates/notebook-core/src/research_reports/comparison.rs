//! Cross-source comparison (R3-T15): the shipped HTTP entry behind
//! `/api/notebooks/{notebook_id}/comparisons`.
//!
//! The rules are deliberately conservative. The linked source version is the
//! authority for value and unit: the entry parses the original measurement
//! (narrowed by a page+character range or a sheet+cell locator when one is
//! given) and never accepts a client `value` or `original_value` as verified.
//! Only the two controlled pairs registered in `measurements` may convert
//! units; a client claim that disagrees with that computation is refused
//! (400), while an explicitly marked manual override keeps its own value and
//! reason next to the original it was edited away from. Grouping happens by
//! metric and then by condition, repeated locators collapse to one
//! observation, and a group only compares when at least two distinct
//! independent observations carry values. Conflicts keep both items, a missing
//! value stays Unknown, and a source that is not currently linked at exactly
//! the named version is refused (404) before any result is produced.
use super::comparison_saved::{load_saved, save_result, saved_summaries};
use super::measurements::{self, Measurement, UnitRule};
use crate::{ApiError, AppState, Result, store};
use axum::{
    Json,
    extract::{Path, Query, State},
};
use rusqlite::{Connection, OptionalExtension, params};
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};

/// Where in the source an observation came from: a page plus character range,
/// or a sheet plus cell. Whichever the server can resolve travels back with the
/// item so a reader can follow it to the original.
#[derive(Clone, Debug, Default, PartialEq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub(crate) struct Locator {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub(crate) page: Option<i64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub(crate) start: Option<i64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub(crate) end: Option<i64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub(crate) sheet: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub(crate) cell: Option<String>,
}

impl Locator {
    fn key(&self) -> String {
        format!(
            "{}|{}|{}|{}|{}",
            self.page.map_or(String::new(), |value| value.to_string()),
            self.start.map_or(String::new(), |value| value.to_string()),
            self.end.map_or(String::new(), |value| value.to_string()),
            self.sheet.as_deref().unwrap_or_default(),
            self.cell.as_deref().unwrap_or_default(),
        )
    }
}

/// A person's explicit edit of a displayed value: the value, its reason and
/// nothing that claims an automatic conversion.
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub(crate) struct ManualOverride {
    pub(crate) value: f64,
    pub(crate) reason: String,
}

/// One measurement offered for comparison, together with the evidence it came
/// from. On the way in the client may name a locator and, for an edit, a manual
/// override; on the way out the entry fills `value`/`unit` with what it
/// computed itself and keeps the source original queryable.
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub(crate) struct ComparisonItem {
    pub(crate) metric: String,
    pub(crate) condition: String,
    #[serde(default)]
    pub(crate) value: Option<f64>,
    pub(crate) unit: String,
    /// The registered rule the server applied, when the source unit was not
    /// already canonical. `None` means no conversion was needed.
    #[serde(default)]
    pub(crate) conversion_path: Option<String>,
    /// The value as published by the source (or re-read from a cell).
    #[serde(default)]
    pub(crate) original_value: Option<f64>,
    /// The unit as published by the source.
    #[serde(default)]
    pub(crate) original_unit: Option<String>,
    pub(crate) source_id: String,
    pub(crate) source_version_id: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub(crate) locator: Option<Locator>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub(crate) manual: Option<ManualOverride>,
    /// The exact original characters the server read (the span text or the
    /// saved cell text), so a reader can confirm the observed measurement
    /// against the source rather than trusting a page number alone.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub(crate) original_text: Option<String>,
    /// Where that exact phrase sits in the page text, for a phrase-precision
    /// anchor instead of a page-level jump.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub(crate) original_occurrence: Option<usize>,
}

/// Record a registered conversion on an item: the value is converted and the
/// path plus the original value stay queryable. A missing value is not
/// converted and reports `false` without fabricating a path or an original.
/// Only `measurements::registered` rules reach this function.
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
    /// whether the obstruction was the experiment or the evidence.
    pub(crate) fn reason(&self) -> Option<&'static str> {
        match self {
            Group::Comparable(_) => None,
            Group::Unknown(_) => Some("missing value"),
            Group::Conflict(_) => Some("value conflict"),
            Group::NotComparable(items) => {
                if items
                    .iter()
                    .map(|item| item.condition.as_str())
                    .collect::<std::collections::HashSet<_>>()
                    .len()
                    > 1
                {
                    return Some("condition mismatch");
                }
                let valued: Vec<&ComparisonItem> =
                    items.iter().filter(|item| item.value.is_some()).collect();
                let Some(first) = valued.first() else {
                    return Some("missing value");
                };
                if valued.iter().any(|item| item.unit != first.unit) {
                    Some("unit mismatch")
                } else {
                    Some("insufficient evidence")
                }
            }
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

fn same_observation(left: &ComparisonItem, right: &ComparisonItem) -> bool {
    left.source_id == right.source_id
        && left.source_version_id == right.source_version_id
        && left.locator.as_ref().map(Locator::key) == right.locator.as_ref().map(Locator::key)
}

/// Collapse repeated evidence: the same source and version at the same locator
/// is one observation, no matter how many times it was submitted. A manual
/// override supersedes the automatic read of that same locator.
fn dedupe(items: &[ComparisonItem]) -> Vec<ComparisonItem> {
    let mut rows: Vec<ComparisonItem> = Vec::new();
    for item in items {
        match rows.iter().position(|seen| same_observation(seen, item)) {
            Some(index) => {
                if item.manual.is_some() && rows[index].manual.is_none() {
                    rows[index] = item.clone();
                }
            }
            None => rows.push(item.clone()),
        }
    }
    rows
}

/// Group the items of one metric.
///
/// * at least two distinct independent observations with values are required
///   before a group may be comparable;
/// * different conditions ⇒ `NotComparable` (nothing is ranked together), even
///   when one condition's value is missing;
/// * different units that no registered rule reconciled ⇒ `NotComparable`;
/// * the same condition with conflicting values ⇒ `Conflict` (both kept);
/// * every value missing ⇒ `Unknown`.
pub(crate) fn group(metric: &str, items: &[ComparisonItem]) -> Group {
    let rows = dedupe(
        &items
            .iter()
            .filter(|item| item.metric == metric)
            .cloned()
            .collect::<Vec<_>>(),
    );
    let mut conditions: Vec<&str> = Vec::new();
    for row in &rows {
        if !conditions.contains(&row.condition.as_str()) {
            conditions.push(&row.condition);
        }
    }
    let mut conflict = false;
    let mut unit_mismatch = false;
    let mut value_count = 0usize;
    for condition in &conditions {
        let valued: Vec<&ComparisonItem> = rows
            .iter()
            .filter(|row| row.condition == *condition && row.value.is_some())
            .collect();
        if valued.is_empty() {
            continue;
        }
        value_count += valued.len();
        if valued.iter().any(|row| row.unit != valued[0].unit) {
            unit_mismatch = true;
            continue;
        }
        if valued
            .windows(2)
            .any(|pair| !measurements::close(pair[0].value.unwrap(), pair[1].value.unwrap()))
        {
            conflict = true;
        }
    }
    if conflict {
        return Group::Conflict(rows);
    }
    if unit_mismatch {
        return Group::NotComparable(rows);
    }
    if conditions.len() > 1 {
        return Group::NotComparable(rows);
    }
    if value_count == 0 {
        return Group::Unknown(rows);
    }
    if value_count < 2 {
        return Group::NotComparable(rows);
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

fn validate_locator(locator: &Locator) -> Result<()> {
    let cell = locator.sheet.is_some() || locator.cell.is_some();
    let range = locator.page.is_some() || locator.start.is_some() || locator.end.is_some();
    if cell && range {
        return Err(ApiError::validation("定位信息不能同时指向工作表和文字区间"));
    }
    if locator.sheet.is_some() != locator.cell.is_some() {
        return Err(ApiError::validation("工作表定位需要同时给出工作表和单元格"));
    }
    if locator.start.is_some() != locator.end.is_some() {
        return Err(ApiError::validation("文字定位需要同时给出起始和结束字符"));
    }
    if let (Some(start), Some(end)) = (locator.start, locator.end)
        && (start < 0 || end < start)
    {
        return Err(ApiError::validation("文字定位区间无效"));
    }
    if !cell && !range {
        return Err(ApiError::validation("定位信息为空"));
    }
    Ok(())
}

fn validate_item(item: &ComparisonItem) -> Result<()> {
    if item.metric.trim().is_empty()
        || item.condition.trim().is_empty()
        || item.source_id.trim().is_empty()
    {
        return Err(ApiError::validation("比较项缺少指标、条件或来源"));
    }
    if let Some(locator) = &item.locator {
        validate_locator(locator)?;
    }
    if let Some(manual) = &item.manual {
        if manual.reason.trim().is_empty() {
            return Err(ApiError::validation("人工值必须说明修改原因"));
        }
        if manual.reason.chars().count() > 300 {
            return Err(ApiError::validation("人工值的修改原因过长"));
        }
        if !manual.value.is_finite() {
            return Err(ApiError::validation("人工值必须是有限数字"));
        }
        if let Some(claimed) = item.value
            && !measurements::close(claimed, manual.value)
        {
            return Err(ApiError::validation("人工值与提交的显示值不一致"));
        }
    }
    Ok(())
}

/// The evidence the server itself read from the named source version. An
/// `obstruction` is present when the original writes the number in a structure
/// (mean±error, a range, an inequality, an exponent) that must not be read as a
/// single observed value; the whole structure span travels in `locator` so a
/// reader can confirm it in the original text.
struct Evidence {
    measurement: Option<Measurement>,
    locator: Option<Locator>,
    obstruction: Option<String>,
    /// The exact original characters the server read, when it located a point.
    original_text: Option<String>,
    /// The phrase's 0-based occurrence inside its page text, for anchoring.
    occurrence: Option<usize>,
}

/// The characters a located measurement occupies, plus its occurrence inside
/// the page, so the resolved item can offer phrase-precision jump-back.
fn locate_quote(text: &str, measurement: &Measurement) -> (Option<String>, Option<usize>) {
    let Some(quote) = measurements::slice_chars(text, measurement.start, measurement.end) else {
        return (None, None);
    };
    let quote = quote.to_owned();
    let before: String = text.chars().take(measurement.start).collect();
    let occurrence = before.matches(quote.as_str()).count();
    (Some(quote), Some(occurrence))
}

fn load_pages(db: &Connection, item: &ComparisonItem) -> Result<Vec<(Option<i64>, String)>> {
    let raw: Option<String> = db
        .query_row(
            "SELECT pages FROM source_versions WHERE id=?1 AND source_id=?2",
            params![item.source_version_id, item.source_id],
            |row| row.get(0),
        )
        .optional()?;
    let Some(raw) = raw else { return Ok(Vec::new()) };
    let pages: Vec<Value> = serde_json::from_str(&raw).unwrap_or_default();
    Ok(pages
        .iter()
        .filter_map(|page| Some((page["page"].as_i64(), page["text"].as_str()?.to_owned())))
        .collect())
}

fn page_index(pages: &[(Option<i64>, String)], page: Option<i64>) -> Result<Option<usize>> {
    match page {
        Some(number) => Ok(pages.iter().position(|(candidate, _)| *candidate == Some(number))),
        None if pages.len() == 1 => Ok(Some(0)),
        None if pages.is_empty() => Ok(None),
        None => Err(ApiError::validation("文字定位需要页码")),
    }
}

fn cell_measurement(raw: &str, unit: Option<&str>) -> (Option<Measurement>, Option<String>) {
    match unit.map(str::trim).filter(|unit| !unit.is_empty()) {
        Some(unit) => {
            let Some((value, start, end)) = measurements::number_prefix_span(raw) else {
                return (None, None);
            };
            let measurement = Measurement {
                value,
                unit: unit.to_owned(),
                start,
                end,
            };
            match measurements::structure_at(raw, &measurement) {
                Some(structure) => (None, Some(structure_message(&structure))),
                None => (Some(measurement), None),
            }
        }
        None => {
            let count = raw.chars().count();
            let mut obstruction = None;
            for measurement in measurements::find_all(raw, 0..count) {
                match measurements::structure_at(raw, &measurement) {
                    Some(structure) => {
                        obstruction.get_or_insert_with(|| structure_message(&structure));
                    }
                    None => return (Some(measurement), None),
                }
            }
            (None, obstruction)
        }
    }
}

fn evidence_at_cell(
    db: &Connection,
    item: &ComparisonItem,
    locator: &Locator,
) -> Result<Evidence> {
    let sheet = locator.sheet.as_deref().unwrap_or_default();
    let cell = locator.cell.as_deref().unwrap_or_default();
    let row: Option<(String, Option<String>, bool)> = db
        .query_row(
            "SELECT raw_value,unit,missing FROM source_cells
             WHERE source_id=?1 AND sheet=?2 AND coordinate=?3",
            params![item.source_id, sheet, cell],
            |row| Ok((row.get(0)?, row.get(1)?, row.get(2)?)),
        )
        .optional()?;
    let (measurement, obstruction) = match &row {
        Some((raw, unit, false)) => cell_measurement(raw, unit.as_deref()),
        _ => (None, None),
    };
    let original_text = match (&row, measurement.as_ref()) {
        (Some((raw, _unit, false)), Some(_)) => {
            let trimmed = raw.trim();
            (!trimmed.is_empty()).then(|| trimmed.to_owned())
        }
        _ => None,
    };
    Ok(Evidence {
        measurement,
        locator: Some(locator.clone()),
        obstruction,
        original_text,
        occurrence: None,
    })
}

/// Whether a candidate verifies a client claim: same dimension under a
/// registered rule (each side normalized) or the same literal unit and value.
fn claim_matches(measurement: &Measurement, claimed: f64, claimed_unit: &str) -> bool {
    match (
        measurements::registered(&measurement.unit),
        measurements::registered(claimed_unit),
    ) {
        (Some(original), Some(claim)) if original.dimension == claim.dimension => {
            measurements::close(measurement.value * original.factor, claimed * claim.factor)
        }
        _ => measurement.unit == claimed_unit && measurements::close(measurement.value, claimed),
    }
}

/// Whether a candidate belongs to the same comparable unit family as a claim:
/// same registered dimension, or the same literal unit when unregistered.
fn same_unit_family(measurement: &Measurement, claim_unit: &str) -> bool {
    match (
        measurements::registered(&measurement.unit),
        measurements::registered(claim_unit),
    ) {
        (Some(original), Some(claim)) => original.dimension == claim.dimension,
        _ => measurement.unit == claim_unit,
    }
}

/// The message a reader gets when one source page offers more than one
/// same-unit candidate and nothing narrowed the span: the entry lists each
/// observation's original context and asks for an explicit span instead of
/// guessing which measurement the value means.
fn ambiguous_message(
    pages: &[(Option<i64>, String)],
    candidates: &[(usize, Measurement)],
) -> String {
    let parts = candidates
        .iter()
        .map(|(index, measurement)| {
            let quote = measurements::slice_chars(
                &pages[*index].1,
                measurement.start,
                measurement.end,
            )
            .unwrap_or_default();
            match pages[*index].0 {
                Some(page) => format!(
                    "第 {page} 页 字符 {}–{}“{}”",
                    measurement.start, measurement.end, quote
                ),
                None => format!(
                    "字符 {}–{}“{}”",
                    measurement.start, measurement.end, quote
                ),
            }
        })
        .collect::<Vec<_>>();
    format!(
        "同一资料中有多个同单位候选，不能自动认定测量对象；请指定原文跨度并在原文中确认观测：{}",
        parts.join("；")
    )
}

/// Pick the measurement a claim is about when no locator narrows the page.
/// A candidate that exactly verifies the claim wins first, so two same-unit
/// measurements on one page do not force the reader to accept the first one.
fn select_candidate(
    candidates: &[(usize, Measurement)],
    claim: Option<(f64, &str)>,
) -> Option<(usize, Measurement)> {
    if let Some((value, unit)) = claim {
        if let Some(found) = candidates
            .iter()
            .find(|(_, measurement)| claim_matches(measurement, value, unit))
        {
            return Some(found.clone());
        }
        let dimension = measurements::registered(unit).map(|rule| rule.dimension);
        if let Some(dimension) = dimension
            && let Some(found) = candidates.iter().find(|(_, measurement)| {
                measurements::registered(&measurement.unit).map(|rule| rule.dimension)
                    == Some(dimension)
            })
        {
            return Some(found.clone());
        }
        if let Some(found) = candidates
            .iter()
            .find(|(_, measurement)| measurement.unit == unit)
        {
            return Some(found.clone());
        }
    }
    candidates
        .iter()
        .find(|(_, measurement)| measurements::registered(&measurement.unit).is_some())
        .or_else(|| candidates.first())
        .cloned()
}

fn evidence_in_text(
    db: &Connection,
    item: &ComparisonItem,
    locator: Option<&Locator>,
) -> Result<Evidence> {
    let pages = load_pages(db, item)?;
    if let Some(locator) = locator {
        let Some(index) = page_index(&pages, locator.page)? else {
            return Ok(Evidence {
                measurement: None,
                locator: Some(locator.clone()),
                obstruction: None,
                original_text: None,
                occurrence: None,
            });
        };
        let text = &pages[index].1;
        let found = match (locator.start, locator.end) {
            (Some(start), Some(end)) => {
                let Some(slice) = measurements::slice_chars(text, start as usize, end as usize) else {
                    return Err(ApiError::validation("文字定位区间超出资料范围"));
                };
                let length = end as usize - start as usize;
                measurements::find(slice, 0..length).map(|measurement| Measurement {
                    start: measurement.start + start as usize,
                    end: measurement.end + start as usize,
                    ..measurement
                })
            }
            _ => measurements::find(text, 0..text.chars().count()),
        };
        let found = match found {
            Some(measurement) if cuts_token(text, &measurement) => {
                return Err(ApiError::validation(
                    "文字定位截断了数字或单位，不能按完整的测量值核对；请扩大定位范围后重试",
                ));
            }
            other => other,
        };
        if let Some(structure) = found
            .as_ref()
            .and_then(|measurement| measurements::structure_at(text, measurement))
        {
            let whole = Locator {
                page: pages[index].0,
                start: Some(structure.start as i64),
                end: Some(structure.end as i64),
                ..Locator::default()
            };
            return Ok(Evidence {
                measurement: None,
                locator: Some(whole),
                obstruction: Some(structure_message(&structure)),
                original_text: None,
                occurrence: None,
            });
        }
        let (original_text, occurrence) = found
            .as_ref()
            .map(|measurement| locate_quote(text, measurement))
            .unwrap_or((None, None));
        let resolved = found.as_ref().map(|measurement| Locator {
            page: pages[index].0,
            start: Some(measurement.start as i64),
            end: Some(measurement.end as i64),
            ..Locator::default()
        });
        return Ok(Evidence {
            measurement: found,
            locator: resolved.or_else(|| Some(locator.clone())),
            obstruction: None,
            original_text,
            occurrence,
        });
    }
    let mut candidates: Vec<(usize, Measurement)> = Vec::new();
    let mut obstruction: Option<String> = None;
    let mut obstruction_locator: Option<Locator> = None;
    for (index, (_, text)) in pages.iter().enumerate() {
        for measurement in measurements::find_all(text, 0..text.chars().count()) {
            if let Some(structure) = measurements::structure_at(text, &measurement) {
                if obstruction.is_none() {
                    obstruction = Some(structure_message(&structure));
                    obstruction_locator = Some(Locator {
                        page: pages[index].0,
                        start: Some(structure.start as i64),
                        end: Some(structure.end as i64),
                        ..Locator::default()
                    });
                }
                continue;
            }
            candidates.push((index, measurement));
        }
    }
    let claim = item.value.map(|value| (value, item.unit.trim()));
    if let Some((_value, unit)) = claim {
        let same: Vec<(usize, Measurement)> = candidates
            .iter()
            .filter(|(_, measurement)| same_unit_family(measurement, unit))
            .cloned()
            .collect();
        if same.len() > 1 {
            let first = &same[0];
            return Ok(Evidence {
                measurement: None,
                locator: Some(Locator {
                    page: pages[first.0].0,
                    start: Some(first.1.start as i64),
                    end: Some(first.1.end as i64),
                    ..Locator::default()
                }),
                obstruction: Some(ambiguous_message(&pages, &same)),
                original_text: None,
                occurrence: None,
            });
        }
    }
    let Some((index, found)) = select_candidate(&candidates, claim) else {
        return Ok(Evidence {
            measurement: None,
            locator: obstruction_locator,
            obstruction,
            original_text: None,
            occurrence: None,
        });
    };
    let (original_text, occurrence) = locate_quote(&pages[index].1, &found);
    let resolved = Locator {
        page: pages[index].0,
        start: Some(found.start as i64),
        end: Some(found.end as i64),
        ..Locator::default()
    };
    Ok(Evidence {
        measurement: Some(found),
        locator: Some(resolved),
        obstruction: None,
        original_text,
        occurrence,
    })
}

fn parse_evidence(db: &Connection, item: &ComparisonItem) -> Result<Evidence> {
    match item.locator.as_ref() {
        Some(locator) if locator.cell.is_some() || locator.sheet.is_some() => {
            evidence_at_cell(db, item, locator)
        }
        locator => evidence_in_text(db, item, locator),
    }
}

/// Check a client claim against the parsed original. Only the registered rules
/// are applied; an unregistered unit must match the original exactly.
fn verified_rule(
    measurement: &Measurement,
    claimed: f64,
    claimed_unit: &str,
) -> Result<Option<UnitRule>> {
    let claimed_unit = claimed_unit.trim();
    match measurements::registered(&measurement.unit) {
        Some(rule) => {
            let Some(claim) = measurements::registered(claimed_unit) else {
                return Err(ApiError::validation(format!(
                    "资料原文的单位“{}”与提交的单位“{}”之间没有已注册的换算规则",
                    measurement.unit, claimed_unit
                )));
            };
            if claim.dimension != rule.dimension {
                return Err(ApiError::validation(format!(
                    "资料原文的“{}”与提交的“{}”不是同一种量，不能比较",
                    measurement.unit, claimed_unit
                )));
            }
            let expected = measurement.value * rule.factor;
            let observed = claimed * claim.factor;
            if !measurements::close(expected, observed) {
                return Err(ApiError::validation(format!(
                    "提交的数值与资料原文不一致：{} {} 按已注册规则应为 {} {}",
                    measurement.value, measurement.unit, expected, rule.canonical
                )));
            }
            Ok(Some(rule))
        }
        None => {
            if claimed_unit == measurement.unit.as_str()
                && measurements::close(claimed, measurement.value)
            {
                Ok(None)
            } else {
                Err(ApiError::validation(
                    "提交的数值或单位与资料原文不一致，且没有已注册的换算规则",
                ))
            }
        }
    }
}

fn observation(
    item: &ComparisonItem,
    value: Option<f64>,
    unit: String,
    original: Option<&Measurement>,
    locator: Option<Locator>,
    manual: Option<ManualOverride>,
    original_text: Option<String>,
    original_occurrence: Option<usize>,
) -> ComparisonItem {
    ComparisonItem {
        metric: item.metric.clone(),
        condition: item.condition.clone(),
        value,
        unit,
        conversion_path: None,
        original_value: original.map(|measurement| measurement.value),
        original_unit: original.map(|measurement| measurement.unit.clone()),
        source_id: item.source_id.clone(),
        source_version_id: item.source_version_id.clone(),
        locator,
        manual,
        original_text,
        original_occurrence,
    }
}

fn verified(
    item: &ComparisonItem,
    measurement: &Measurement,
    rule: Option<UnitRule>,
    locator: Option<Locator>,
    original_text: Option<String>,
    original_occurrence: Option<usize>,
) -> ComparisonItem {
    let mut resolved = observation(
        item,
        Some(measurement.value),
        rule.map_or_else(|| measurement.unit.clone(), |rule| rule.canonical.to_owned()),
        Some(measurement),
        locator,
        None,
        original_text,
        original_occurrence,
    );
    if let Some(rule) = rule
        && rule.factor != 1.0
    {
        let path = format!(
            "{} -> {}: *{}",
            measurement.unit, rule.canonical, rule.factor as i64
        );
        convert(&mut resolved, rule.canonical, &path, rule.factor);
    }
    resolved
}

fn manual_observation(item: &ComparisonItem, evidence: Evidence, manual: &ManualOverride) -> ComparisonItem {
    let (value, unit) = match measurements::registered(item.unit.trim()) {
        Some(rule) => (manual.value * rule.factor, rule.canonical.to_owned()),
        None => (manual.value, item.unit.trim().to_owned()),
    };
    observation(
        item,
        Some(value),
        unit,
        evidence.measurement.as_ref(),
        evidence.locator,
        Some(manual.clone()),
        evidence.original_text,
        evidence.occurrence,
    )
}

/// Resolve one request item into the evidence the server is willing to show.
fn resolve_item(db: &Connection, item: &ComparisonItem) -> Result<ComparisonItem> {
    let evidence = parse_evidence(db, item)?;
    let original_text = evidence.original_text.clone();
    let occurrence = evidence.occurrence;
    if let Some(manual) = &item.manual {
        return Ok(manual_observation(item, evidence, manual));
    }
    match (item.value, evidence.measurement.as_ref()) {
        (None, _) => Ok(observation(
            item,
            None,
            item.unit.trim().to_owned(),
            evidence.measurement.as_ref(),
            evidence.locator,
            None,
            original_text,
            occurrence,
        )),
        (Some(claimed), Some(measurement)) => {
            let rule = verified_rule(measurement, claimed, &item.unit)?;
            Ok(verified(
                item,
                measurement,
                rule,
                evidence.locator,
                original_text,
                occurrence,
            ))
        }
        (Some(_), None) => Err(ApiError::validation(
            evidence.obstruction.unwrap_or_else(|| {
                "提交的数值无法从所选资料的原文中定位；请补充定位或改用人工值".to_owned()
            }),
        )),
    }
}

const MAX_ITEMS: usize = 200;

/// The message a reader gets when the original writes a number in a structure
/// the entry will not read as a single observed value. The wording names the
/// structure so confirmation happens in the original text, never here.
fn structure_message(structure: &measurements::Structure) -> String {
    match structure.kind {
        measurements::StructureKind::Uncertainty => format!(
            "资料原文“{}”是均值±误差的写法，误差不能当作单个测量值；请在原文中核对中心值和不确定度后再比较",
            structure.text
        ),
        measurements::StructureKind::Range => format!(
            "资料原文“{}”是一个区间，区间端点不能当作单个观测值；请核对区间范围后再比较",
            structure.text
        ),
        measurements::StructureKind::Inequality => format!(
            "资料原文“{}”带不等号或约等号，不能按单点测量值验证；请核对原文后再比较",
            structure.text
        ),
        measurements::StructureKind::Exponent => format!(
            "资料原文“{}”是指数形式的数值，当前不支持自动换算；请核对原文后改用人工值",
            structure.text
        ),
        measurements::StructureKind::CompoundUnit => format!(
            "资料原文“{}”是复合单位（如速率），不能只取已注册的单位前缀当作单个测量值；请核对完整单位后再比较",
            structure.text
        ),
    }
}

/// Whether a locator slice cut a number or unit token at either edge: the
/// character just outside the selected span would then continue the token.
fn cuts_token(text: &str, measurement: &Measurement) -> bool {
    let before = if measurement.start == 0 {
        None
    } else {
        text.chars().nth(measurement.start - 1)
    };
    if before.is_some_and(measurements::number_context_char) {
        return true;
    }
    text.chars()
        .nth(measurement.end)
        .is_some_and(measurements::number_context_char)
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
pub(super) struct SaveRequest {
    #[serde(default)]
    pub(super) title: Option<String>,
    #[serde(default)]
    pub(super) comparison_id: Option<String>,
    #[serde(default)]
    pub(super) base_revision_id: Option<String>,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct ComparisonBody {
    items: Vec<ComparisonItem>,
    #[serde(default)]
    save: Option<SaveRequest>,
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
        validate_item(item)?;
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
                let resolved = items
                    .iter()
                    .map(|item| resolve_item(db, item))
                    .collect::<Result<Vec<_>>>()?;
                Ok(by_metric(&resolved))
            }
        })
        .await?;
    if let Some(save) = body.save {
        let saved = state
            .db({
                let notebook_id = notebook_id.clone();
                let comparisons = comparisons.clone();
                move |db| save_result(db, &notebook_id, &save, &comparisons)
            })
            .await?;
        return Ok(Json(json!({ "comparisons": comparisons, "saved": saved })));
    }
    Ok(Json(json!({ "comparisons": comparisons })))
}

#[derive(Deserialize, Default)]
pub(crate) struct InfoQuery {
    comparison_id: Option<String>,
    revision_id: Option<String>,
}

/// The GET side is informational when no `comparison_id` is named, and reads a
/// saved result (a specific revision, or the current one) when it is. The
/// notebook must exist, so the path cannot answer for a notebook that does not.
pub(crate) async fn comparison_info(
    State(state): State<AppState>,
    Path(notebook_id): Path<String>,
    Query(query): Query<InfoQuery>,
) -> Result<Json<Value>> {
    let want_detail = query.comparison_id.is_some();
    let comparison_id = query.comparison_id.clone();
    let revision_id = query.revision_id.clone();
    let detail = state
        .db_read(move |db| {
            store::notebook(db, &notebook_id)?;
            match comparison_id.as_deref() {
                Some(id) => load_saved(db, &notebook_id, id, revision_id.as_deref()),
                None => Ok(json!({ "saved": saved_summaries(db, &notebook_id)? })),
            }
        })
        .await?;
    if want_detail {
        return Ok(Json(detail));
    }
    Ok(Json(json!({
        "route": "/api/notebooks/{notebook_id}/comparisons",
        "method": "POST",
        "request": {"items": [{
            "metric": "响应时间", "condition": "干燥", "value": 42.0, "unit": "ms",
            "locator": {"page": null, "start": 0, "end": 9},
            "manual": null,
            "source_id": "…", "source_version_id": "…"
        }]},
        "response": {"comparisons": [{
            "metric": "响应时间",
            "verdict": "comparable|not_comparable|conflict|unknown",
            "reason": "condition mismatch|unit mismatch|value conflict|missing value|insufficient evidence|null",
            "items": [{
                "metric": "响应时间", "condition": "干燥",
                "value": 42.0, "unit": "ms",
                "conversion_path": null, "original_value": 42.0, "original_unit": "ms",
                "locator": {"page": null, "start": 0, "end": 9}, "manual": null,
                "source_id": "…", "source_version_id": "…"
            }]
        }]},
        "saved": detail.get("saved").cloned().unwrap_or_else(|| json!([])),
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
            original_unit: None,
            source_id: source.into(),
            source_version_id: format!("{source}-v1"),
            locator: None,
            manual: None,
            original_text: None,
            original_occurrence: None,
        }
    }

    fn values(items: &[ComparisonItem]) -> Vec<Option<f64>> {
        items.iter().map(|item| item.value).collect()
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
    fn unregistered_units_under_one_condition_are_a_unit_mismatch() {
        let items = vec![
            ComparisonItem {
                unit: "rpm".into(),
                ..item("转速", "干燥", Some(42.0), "src-a")
            },
            ComparisonItem {
                unit: "Hz".into(),
                ..item("转速", "干燥", Some(0.7), "src-b")
            },
        ];
        let Group::NotComparable(rows) = group("转速", &items) else {
            panic!("units without a registered rule must not be compared directly");
        };
        assert_eq!(group("转速", &items).reason(), Some("unit mismatch"));
        assert_eq!(values(&rows), vec![Some(42.0), Some(0.7)]);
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
    fn one_value_and_one_missing_value_is_not_comparable() {
        let items = vec![
            item("响应时间", "干燥", Some(42.0), "src-a"),
            item("响应时间", "干燥", None, "src-b"),
        ];
        let Group::NotComparable(rows) = group("响应时间", &items) else {
            panic!("one-sided evidence must not be comparable");
        };
        assert_eq!(group("响应时间", &items).reason(), Some("insufficient evidence"));
        assert_eq!(values(&rows), vec![Some(42.0), None]);
    }

    #[test]
    fn a_single_observation_is_not_comparable() {
        let items = vec![item("响应时间", "干燥", Some(42.0), "src-a")];
        let Group::NotComparable(rows) = group("响应时间", &items) else {
            panic!("a single observation must not be comparable");
        };
        assert_eq!(group("响应时间", &items).reason(), Some("insufficient evidence"));
        assert_eq!(rows.len(), 1);
        assert_eq!(values(&rows), vec![Some(42.0)]);
    }

    #[test]
    fn repeated_locators_collapse_but_distinct_cells_stay_two_observations() {
        let locator = |start: i64| Locator {
            start: Some(start),
            end: Some(start + 5),
            ..Locator::default()
        };
        let repeated = vec![
            ComparisonItem {
                locator: Some(locator(9)),
                ..item("响应时间", "干燥", Some(42.0), "src-a")
            },
            ComparisonItem {
                locator: Some(locator(9)),
                ..item("响应时间", "干燥", Some(42.0), "src-a")
            },
        ];
        let Group::NotComparable(rows) = group("响应时间", &repeated) else {
            panic!("the same locator repeated is one observation");
        };
        assert_eq!(rows.len(), 1);

        let distinct = vec![
            ComparisonItem {
                locator: Some(locator(9)),
                ..item("响应时间", "干燥", Some(42.0), "src-a")
            },
            ComparisonItem {
                locator: Some(locator(24)),
                ..item("响应时间", "干燥", Some(42.0), "src-a")
            },
        ];
        let Group::Comparable(rows) = group("响应时间", &distinct) else {
            panic!("two real cells in one source are two observations");
        };
        assert_eq!(rows.len(), 2);
    }

    #[test]
    fn a_second_condition_keeps_a_comparable_pair_apart_from_a_missing_value() {
        let items = vec![
            item("响应时间", "干燥", Some(42.0), "src-a"),
            item("响应时间", "干燥", Some(42.0), "src-b"),
            item("响应时间", "湿润", None, "src-c"),
        ];
        let Group::NotComparable(rows) = group("响应时间", &items) else {
            panic!("a second condition must not rank with the dry pair");
        };
        assert_eq!(group("响应时间", &items).reason(), Some("condition mismatch"));
        assert_eq!(rows.len(), 3);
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
        assert_eq!(groups[0]["verdict"], "not_comparable");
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
