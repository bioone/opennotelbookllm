//! Content checks for a slide plan: every fact must point at a page the pinned
//! source parse really has and quote words that page really carries, and every
//! number must name a sheet the source table really has. Shape and scope are
//! `content_plan`'s job; this module is the part that reads the source itself,
//! so a plan cannot be approved or exported on invented evidence.
//!
//! Quotes are matched on their non-whitespace characters, the same form
//! `citation_resolve` uses, because extractors place line breaks and run
//! separators differently on the two sides. A quote with no page resolves to
//! the first page that carries it; a quote that repeats is pinned to its first
//! occurrence and the repeat count is recorded beside it.
use super::content_plan::SourceScope;
use crate::{ApiError, Result, citation_resolve};
use rusqlite::{Connection, OptionalExtension, params};
use serde_json::{Value, json};

/// One page of a source parse; its text is compared on its non-whitespace
/// characters, squashed only for the pages a fact actually cites.
pub struct MaterialPage {
    page: Option<i64>,
    text: String,
}

impl MaterialPage {
    fn new(page: Option<i64>, text: &str) -> Self {
        Self { page, text: text.to_owned() }
    }
}

/// The parse and table one selected source holds. A recorded version is read
/// from its immutable `source_versions` snapshot, so a historical revision is
/// checked against the parse it cited instead of whatever the source looks like
/// now.
pub struct SourceMaterial {
    source_id: String,
    version_id: Option<String>,
    pages: Vec<MaterialPage>,
    sheets: Vec<String>,
}

/// Load the materials behind one plan scope. A source that no longer exists is
/// left out; callers that need a membership error run their scope check first.
pub fn load_materials(db: &Connection, scope: &[SourceScope]) -> Result<Vec<SourceMaterial>> {
    let mut materials = Vec::new();
    for entry in scope {
        let (version_id, encoded) = match pinned_pages(db, entry)? {
            Some(row) => row,
            None => match current_pages(db, &entry.source_id)? {
                Some(row) => row,
                None => continue,
            },
        };
        let pages = serde_json::from_str::<Value>(&encoded)
            .ok()
            .and_then(|value| value.as_array().cloned())
            .unwrap_or_default()
            .iter()
            .map(|page| MaterialPage::new(page["page"].as_i64(), page["text"].as_str().unwrap_or_default()))
            .collect();
        let mut stmt = db.prepare("SELECT DISTINCT sheet FROM source_cells WHERE source_id=?1")?;
        let sheets = stmt
            .query_map([&entry.source_id], |row| row.get::<_, String>(0))?
            .collect::<std::result::Result<Vec<_>, _>>()?;
        materials.push(SourceMaterial {
            source_id: entry.source_id.clone(),
            version_id,
            pages,
            sheets,
        });
    }
    Ok(materials)
}

/// The versions a plan recorded for its sources, falling back to the selected
/// ids when the plan predates the `sources` list.
pub fn scopes_of_plan(plan: &Value) -> Vec<SourceScope> {
    let mut scope = Vec::new();
    for recorded in plan["sources"].as_array().into_iter().flatten() {
        if let Some(source_id) = recorded["source_id"].as_str() {
            push_scope(&mut scope, source_id, recorded["version_id"].as_str().map(str::to_owned));
        }
    }
    if scope.is_empty() {
        for source_id in plan["source_ids"].as_array().into_iter().flatten().filter_map(Value::as_str) {
            push_scope(&mut scope, source_id, None);
        }
    }
    scope
}

/// The versions the facts of already generated pages recorded. Used to check a
/// pinned revision against the parse it was generated from.
pub fn scopes_of_pages(plan: &Value, pages: &[Value]) -> Vec<SourceScope> {
    let mut scope = Vec::new();
    let fallback = plan["source_ids"][0].as_str();
    for page in pages {
        for fact in page["facts"].as_array().into_iter().flatten() {
            if let Some(source_id) = fact["source_id"].as_str() {
                push_scope(&mut scope, source_id, fact["version_id"].as_str().map(str::to_owned));
            }
        }
        for number in page["numbers"].as_array().into_iter().flatten() {
            if let Some(source_id) = number["source_id"].as_str().or(fallback) {
                push_scope(&mut scope, source_id, None);
            }
        }
    }
    scope
}

fn push_scope(scope: &mut Vec<SourceScope>, source_id: &str, version_id: Option<String>) {
    if !scope.iter().any(|entry| entry.source_id == source_id) {
        scope.push(SourceScope::new(source_id, version_id));
    }
}

fn pinned_pages(db: &Connection, entry: &SourceScope) -> Result<Option<(Option<String>, String)>> {
    let Some(version_id) = entry.version_id.as_deref() else { return Ok(None) };
    let pages: Option<String> = db
        .query_row(
            "SELECT pages FROM source_versions WHERE id=?1 AND source_id=?2",
            params![version_id, entry.source_id],
            |row| row.get(0),
        )
        .optional()?;
    Ok(pages.map(|pages| (Some(version_id.to_owned()), pages)))
}

fn current_pages(db: &Connection, source_id: &str) -> Result<Option<(Option<String>, String)>> {
    Ok(db
        .query_row("SELECT version_id, pages FROM sources WHERE id=?1", [source_id], |row| {
            Ok((row.get(0)?, row.get(1)?))
        })
        .optional()?)
}

/// Check and resolve every fact and number against the materials. Returns the
/// plan with a quote-only fact's page filled in and the occurrence it is pinned
/// to recorded (with the repeat count when the page carries it more than once).
pub fn validate(mut plan: Value, materials: &[SourceMaterial]) -> Result<Value> {
    let selected: Vec<String> = plan["source_ids"]
        .as_array()
        .into_iter()
        .flatten()
        .filter_map(Value::as_str)
        .map(str::to_owned)
        .collect();
    {
        let pages = plan["pages"]
            .as_array_mut()
            .ok_or_else(|| ApiError::validation("内容计划缺少页面列表（pages）"))?;
        for (index, page) in pages.iter_mut().enumerate() {
            let page_number = index + 1;
            if let Some(facts) = page["facts"].as_array_mut() {
                for fact in facts.iter_mut() {
                    validate_fact(page_number, fact, materials)?;
                }
            }
            if let Some(numbers) = page["numbers"].as_array_mut() {
                for number in numbers.iter_mut() {
                    validate_number(page_number, &selected, number, materials)?;
                }
            }
        }
    }
    Ok(plan)
}

fn material_for<'a>(materials: &'a [SourceMaterial], source_id: &str) -> Result<&'a SourceMaterial> {
    materials
        .iter()
        .find(|entry| entry.source_id == source_id)
        .ok_or_else(|| ApiError::validation(format!("引用的资料 {source_id} 不在当前笔记本")))
}

fn validate_fact(page_number: usize, fact: &mut Value, materials: &[SourceMaterial]) -> Result<()> {
    let source_id = fact["source_id"].as_str().unwrap_or_default();
    let material = material_for(materials, source_id)?;
    if let Some(version) = fact["version_id"].as_str()
        && material.version_id.as_deref() != Some(version)
    {
        return Err(ApiError::validation(format!(
            "第 {page_number} 页引用的资料 {source_id} 版本已经变化，请刷新后重新引用"
        )));
    }
    let quote = fact["quote"].as_str().map(str::trim).filter(|value| !value.is_empty());
    let cited = fact["page"].as_i64();
    match quote {
        Some(quote) => {
            let located = locate(material, cited, quote).ok_or_else(|| {
                let where_ = cited.map(|page| format!("第 {page} 页")).unwrap_or_else(|| "任何一页".to_owned());
                ApiError::validation(format!("第 {page_number} 页的引句在资料 {source_id} 的{where_}找不到"))
            })?;
            if fact["page"].is_null() {
                fact["page"] = json!(located.page);
            }
            fact["quote_occurrence"] = json!(located.occurrence);
            if located.count > 1 {
                fact["quote_repeats"] = json!(located.count);
            }
        }
        None => {
            if let Some(cited) = cited
                && !material.pages.iter().any(|page| page.page == Some(cited))
            {
                return Err(ApiError::validation(format!(
                    "第 {page_number} 页引用的资料 {source_id} 没有第 {cited} 页"
                )));
            }
        }
    }
    Ok(())
}

fn validate_number(page_number: usize, selected: &[String], number: &mut Value, materials: &[SourceMaterial]) -> Result<()> {
    let source_id = number["source_id"]
        .as_str()
        .filter(|value| !value.is_empty())
        .map(str::to_owned)
        .or_else(|| (selected.len() == 1).then(|| selected[0].clone()))
        .ok_or_else(|| ApiError::validation(format!("第 {page_number} 页的数值缺少 source_id")))?;
    let material = material_for(materials, &source_id)?;
    let reference = number["source_cell"].as_str().unwrap_or_default().trim().to_owned();
    if reference.is_empty() {
        return Err(ApiError::validation(format!("第 {page_number} 页的数值缺少来源单元格")));
    }
    if material.sheets.is_empty() {
        return Err(ApiError::validation(format!(
            "第 {page_number} 页的数值引用了没有表格单元格的资料 {source_id}"
        )));
    }
    let (mut sheet, coordinate) = reference.rsplit_once('!').unwrap_or(("", reference.as_str()));
    if sheet.is_empty() && material.sheets.len() == 1 {
        sheet = material.sheets[0].as_str();
    }
    if sheet.is_empty() || !material.sheets.iter().any(|known| known == sheet) {
        return Err(ApiError::validation(format!(
            "第 {page_number} 页的数值引用了 {source_id} 里不存在的工作表 {}",
            if sheet.is_empty() { "（未写明）" } else { sheet }
        )));
    }
    if coordinate.trim().is_empty() {
        return Err(ApiError::validation(format!("第 {page_number} 页的数值缺少单元格坐标")));
    }
    number["source_id"] = json!(source_id);
    let normalized = format!("{sheet}!{}", coordinate.trim());
    if reference != normalized {
        number["source_cell"] = json!(normalized);
    }
    Ok(())
}

struct Located {
    page: Option<i64>,
    occurrence: usize,
    count: usize,
}

/// Where the quote sits: on the cited page when there is one, otherwise on the
/// first page that carries it. `occurrence` is the 1-based occurrence the plan
/// is pinned to (the first) and `count` how many times the page carries it.
fn locate(material: &SourceMaterial, cited: Option<i64>, quote: &str) -> Option<Located> {
    let needle = citation_resolve::squash(quote);
    if needle.is_empty() {
        return None;
    }
    if let Some(cited) = cited {
        let page = material.pages.iter().find(|page| page.page == Some(cited))?;
        let (occurrence, count) = occurrences(&citation_resolve::squash(&page.text), &needle);
        return (occurrence > 0).then_some(Located { page: Some(cited), occurrence, count });
    }
    material.pages.iter().find_map(|page| {
        let (occurrence, count) = occurrences(&citation_resolve::squash(&page.text), &needle);
        (occurrence > 0).then_some(Located { page: page.page, occurrence, count })
    })
}

/// Non-overlapping occurrences: the first one is 1, zero when there is none.
fn occurrences(haystack: &str, needle: &str) -> (usize, usize) {
    let mut count = 0usize;
    let mut from = 0usize;
    while let Some(at) = haystack[from..].find(needle) {
        count += 1;
        from += at + needle.len();
    }
    (usize::from(count > 0), count)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn material() -> SourceMaterial {
        SourceMaterial {
            source_id: "src-a".into(),
            version_id: Some("v1".into()),
            pages: vec![
                MaterialPage::new(Some(1), "第 1 页正文。重复引句在此。"),
                MaterialPage::new(Some(2), "第 2 页正文。重复引句在此。"),
                MaterialPage::new(Some(3), "第 3 页正文。"),
            ],
            sheets: vec!["测量".into()],
        }
    }

    fn fact(fact: Value) -> Value {
        json!({"source_ids": ["src-a"], "pages": [{"facts": [fact]}, {"facts": []}]})
    }

    fn at(page: i64, quote: &str) -> Value {
        json!({"text": "结论", "source_id": "src-a", "version_id": "v1", "page": page, "quote": quote})
    }

    #[test]
    fn absent_pages_and_quotes_are_rejected_with_the_reason() {
        let materials = [material()];
        let absent_page = validate(fact(at(999, "第 1 页正文。")), &materials).unwrap_err().message;
        assert!(absent_page.contains("999"), "{absent_page}");
        let absent_quote = validate(fact(at(2, "ABSENT-QUOTE")), &materials).unwrap_err().message;
        assert!(absent_quote.contains("引句"), "{absent_quote}");
    }

    #[test]
    fn a_quote_without_a_page_resolves_and_repeats_are_counted() {
        let materials = [material()];
        let resolved = validate(
            fact(json!({"text": "结论", "source_id": "src-a", "version_id": "v1", "quote": "第 3 页正文。"})),
            &materials,
        )
        .unwrap();
        assert_eq!(resolved["pages"][0]["facts"][0]["page"], json!(3));
        let repeated = validate(
            fact(json!({"text": "结论", "source_id": "src-a", "version_id": "v1", "quote": "重复引句在此。"})),
            &materials,
        )
        .unwrap();
        assert_eq!(repeated["pages"][0]["facts"][0]["page"], json!(1));
        assert_eq!(repeated["pages"][0]["facts"][0]["quote_occurrence"], json!(1));
    }

    #[test]
    fn numbers_must_name_a_sheet_the_source_has() {
        let materials = [material()];
        let plan = json!({"source_ids": ["src-a"], "pages": [{"numbers": [{"source_cell": "测量!B1"}]}]});
        assert_eq!(validate(plan, &materials).unwrap()["pages"][0]["numbers"][0]["source_cell"], json!("测量!B1"));
        let missing = json!({"source_ids": ["src-a"], "pages": [{"numbers": [{"source_cell": "别的表!B1"}]}]});
        assert!(validate(missing, &materials).unwrap_err().message.contains("工作表"));
        let no_table = [SourceMaterial {
            source_id: "src-a".into(),
            version_id: None,
            pages: vec![MaterialPage::new(None, "一段文字")],
            sheets: vec![],
        }];
        let number = json!({"source_ids": ["src-a"], "pages": [{"numbers": [{"source_cell": "测量!B1"}]}]});
        assert!(validate(number, &no_table).unwrap_err().message.contains("表格"));
    }

    #[test]
    fn a_recorded_version_that_moved_is_rejected() {
        let materials = [material()];
        let moved = json!({"text": "结论", "source_id": "src-a", "version_id": "v0", "page": 1, "quote": "第 1 页正文。"});
        assert!(validate(fact(moved), &materials).unwrap_err().message.contains("版本"));
    }
}
