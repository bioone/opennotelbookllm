//! Not-shipped cross-paper comparison policy — step 1 (R3-T15). Test builds
//! only: no route, table or UI (the comparison entry is still pending).
//!
//! Semantics under test: same metric with different conditions is never
//! compared directly; a unit conversion records its path and keeps the original
//! value; conflicting values under the same condition are both retained; a
//! missing value is Unknown; every cell traces to source/version; revoking a
//! source removes its exclusive contributions and leaves no marks claiming it.
#![allow(dead_code)]

#[derive(Clone, Debug, PartialEq)]
pub(crate) struct Cell {
    pub(crate) metric: String,
    pub(crate) condition: String,
    pub(crate) value: Option<f64>,
    pub(crate) unit: String,
    pub(crate) conversion_path: Option<String>,
    pub(crate) original_value: Option<f64>,
    pub(crate) source_id: String,
    pub(crate) source_version_id: String,
}

#[derive(Clone, Debug, PartialEq)]
pub(crate) enum Group {
    Comparable(Vec<Cell>),
    NotComparable(Vec<Cell>),
    Conflict(Vec<Cell>),
    Unknown(Vec<Cell>),
}

/// Record a unit conversion: value is converted and the conversion path plus
/// the original value stay queryable. Returns false for a missing value.
pub(crate) fn convert(cell: &mut Cell, to_unit: &str, path: &str, factor: f64) -> bool {
    let Some(value) = cell.value else { return false };
    cell.original_value = Some(value);
    cell.value = Some(value * factor);
    cell.unit = to_unit.to_owned();
    cell.conversion_path = Some(path.to_owned());
    true
}

/// Group cells for one metric. Different conditions ⇒ NotComparable (nothing
/// is compared); same condition with different values ⇒ Conflict (both kept);
/// all missing ⇒ Unknown.
pub(crate) fn group(metric: &str, cells: &[Cell]) -> Group {
    let mut rows: Vec<Cell> = cells.iter().filter(|cell| cell.metric == metric).cloned().collect();
    if rows.iter().all(|cell| cell.value.is_none()) {
        return Group::Unknown(rows);
    }
    let conditions: Vec<&str> = rows.iter().map(|cell| cell.condition.as_str()).collect();
    if conditions.windows(2).any(|pair| pair[0] != pair[1]) {
        return Group::NotComparable(rows);
    }
    let values: Vec<f64> = rows.iter().filter_map(|cell| cell.value).collect();
    if values.windows(2).any(|pair| pair[0] != pair[1]) {
        return Group::Conflict(rows);
    }
    Group::Comparable(rows)
}

/// Revoke a source: its cells leave the comparison set entirely; cells from
/// other sources are untouched, so no surviving mark claims the revoked source.
pub(crate) fn revoke(cells: &[Cell], source_id: &str) -> Vec<Cell> {
    cells.iter().filter(|cell| cell.source_id != source_id).cloned().collect()
}

#[cfg(test)]
mod tests {
    use super::*;

    fn cell(metric: &str, condition: &str, value: Option<f64>, source: &str) -> Cell {
        Cell {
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

    #[test]
    fn unit_conversion_records_path_and_original() {
        let mut value = cell("响应时间", "干燥", Some(42.0), "src-a");
        assert!(convert(&mut value, "s", "ms -> s: /1000", 0.001));
        assert_eq!(value.value, Some(0.042));
        assert_eq!(value.original_value, Some(42.0));
        assert_eq!(value.conversion_path.as_deref(), Some("ms -> s: /1000"));
        assert_eq!(value.unit, "s");
        let mut missing = cell("响应时间", "干燥", None, "src-a");
        assert!(!convert(&mut missing, "s", "ms -> s: /1000", 0.001));
        assert_eq!(missing.conversion_path, None);
    }

    #[test]
    fn different_conditions_are_not_compared_directly() {
        let cells = vec![cell("响应时间", "干燥", Some(42.0), "src-a"), cell("响应时间", "湿润", Some(58.0), "src-b")];
        let Group::NotComparable(rows) = group("响应时间", &cells) else { panic!("must not compare") };
        assert_eq!(rows.len(), 2, "both samples stay visible with their attribution");
        assert_eq!(rows[0].source_id, "src-a");
        assert_eq!(rows[1].source_version_id, "src-b-v1");
    }

    #[test]
    fn conflicting_values_under_the_same_condition_are_both_kept() {
        let cells = vec![cell("响应时间", "干燥", Some(42.0), "src-a"), cell("响应时间", "干燥", Some(58.0), "src-b")];
        let Group::Conflict(rows) = group("响应时间", &cells) else { panic!("conflict expected") };
        assert_eq!(rows.iter().map(|cell| cell.value).collect::<Vec<_>>(), vec![Some(42.0), Some(58.0)]);
    }

    #[test]
    fn missing_values_are_unknown() {
        let cells = vec![cell("响应时间", "干燥", None, "src-a")];
        assert!(matches!(group("响应时间", &cells), Group::Unknown(rows) if rows.len() == 1));
    }

    #[test]
    fn revoking_a_source_removes_its_exclusive_marks_only() {
        let cells = vec![cell("响应时间", "干燥", Some(42.0), "src-a"), cell("响应时间", "湿润", Some(58.0), "src-b")];
        let remaining = revoke(&cells, "src-a");
        assert_eq!(remaining.len(), 1);
        assert_eq!(remaining[0].source_id, "src-b");
        assert!(!remaining.iter().any(|cell| cell.source_id == "src-a"));
        assert_eq!(remaining[0].source_version_id, "src-b-v1");
    }
}
