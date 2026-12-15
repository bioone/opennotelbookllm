//! A slide content plan: goal, source scope, and per-page evidence.
//!
//! The plan is phase zero of a deck. It is stored inside
//! `slide_decks.outline_json` under `plan` (outline version 2), so a plan can be
//! reviewed and revised before any page or media exists. Validation lives here,
//! away from the routes: page count stays inside 5–8, every non-creative page
//! has to carry evidence that points at one of the selected sources, and a
//! source whose parse version moved on invalidates the review instead of being
//! silently re-cited.
use crate::{ApiError, Result};
use serde_json::{Value, json};

pub const PLAN_VERSION: i64 = 1;
pub const MIN_PAGES: usize = 5;
pub const MAX_PAGES: usize = 8;
pub const MAX_BULLETS: usize = 12;
pub const MAX_TITLE: usize = 120;
pub const MAX_TEXT: usize = 300;
pub const MAX_QUOTE: usize = 500;

/// A source the plan is allowed to cite, with the parse version it currently
/// points at. Evidence recorded against another version is stale.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct SourceScope {
    pub source_id: String,
    pub version_id: Option<String>,
}

impl SourceScope {
    pub fn new(source_id: impl Into<String>, version_id: Option<String>) -> Self {
        Self { source_id: source_id.into(), version_id }
    }
}

fn bounded_text(value: &Value, field: &str, limit: usize, page: usize) -> Result<String> {
    let text = value
        .as_str()
        .map(str::trim)
        .filter(|text| !text.is_empty() && text.chars().count() <= limit && !text.contains('\0'))
        .ok_or_else(|| {
            ApiError::validation(format!(
                "第 {page} 页的 {field} 必须是非空、不含空字符且不超过 {limit} 个字符的文本"
            ))
        })?;
    Ok(text.to_owned())
}

fn scope_for<'a>(scope: &'a [SourceScope], source_id: &str) -> Option<&'a SourceScope> {
    scope.iter().find(|entry| entry.source_id == source_id)
}

fn validate_facts(page: &Value, page_number: usize, source_ids: &[String], scope: &[SourceScope]) -> Result<Vec<Value>> {
    let mut facts = Vec::new();
    for fact in page.get("facts").and_then(Value::as_array).into_iter().flatten() {
        let text = bounded_text(&fact["text"], "fact.text", MAX_TEXT, page_number)?;
        let source_id = fact["source_id"]
            .as_str()
            .filter(|value| !value.is_empty())
            .ok_or_else(|| ApiError::validation(format!("第 {page_number} 页的事实缺少 source_id")))?
            .to_owned();
        if !source_ids.iter().any(|id| id == &source_id) {
            return Err(ApiError::validation(format!(
                "第 {page_number} 页的事实引用了计划来源之外的资料 {source_id}"
            )));
        }
        let known = scope_for(scope, &source_id)
            .ok_or_else(|| ApiError::validation(format!("第 {page_number} 页引用的资料 {source_id} 不在当前笔记本")))?;
        if let Some(version_id) = fact["version_id"].as_str().filter(|value| !value.is_empty())
            && known.version_id.as_deref() != Some(version_id)
        {
            return Err(ApiError::validation(format!(
                "第 {page_number} 页引用的资料 {source_id} 版本已经变化，请刷新后重新引用"
            )));
        }
        let page = fact["page"].as_i64();
        let quote = fact["quote"].as_str().map(str::trim).filter(|value| !value.is_empty());
        if page.is_none() && quote.is_none() {
            return Err(ApiError::validation(format!(
                "第 {page_number} 页的事实必须带页码或原文引句，才能回到实际发送的资料"
            )));
        }
        if let Some(quote) = quote
            && quote.chars().count() > MAX_QUOTE
        {
            return Err(ApiError::validation(format!("第 {page_number} 页的引句超过 {MAX_QUOTE} 个字符")));
        }
        facts.push(json!({
            "text": text,
            "source_id": source_id,
            "version_id": known.version_id.clone(),
            "page": page,
            "quote": quote,
        }));
    }
    Ok(facts)
}

fn validate_numbers(page: &Value, page_number: usize, source_ids: &[String], scope: &[SourceScope]) -> Result<Vec<Value>> {
    let mut numbers = Vec::new();
    for number in page.get("numbers").and_then(Value::as_array).into_iter().flatten() {
        let value = bounded_text(&number["value"], "number.value", MAX_TEXT, page_number)?;
        let source_cell = number["source_cell"]
            .as_str()
            .map(str::trim)
            .filter(|value| !value.is_empty())
            .ok_or_else(|| ApiError::validation(format!("第 {page_number} 页的数值缺少来源单元格")))?
            .to_owned();
        let source_id = number["source_id"].as_str().map(str::to_owned);
        if let Some(source_id) = &source_id {
            if !source_ids.iter().any(|id| id == source_id) {
                return Err(ApiError::validation(format!(
                    "第 {page_number} 页的数值引用了计划来源之外的资料 {source_id}"
                )));
            }
            if scope_for(scope, source_id).is_none() {
                return Err(ApiError::validation(format!("第 {page_number} 页引用的资料 {source_id} 不在当前笔记本")));
            }
        } else if source_ids.len() > 1 {
            return Err(ApiError::validation(format!(
                "第 {page_number} 页的数值需要写明 source_id（计划包含多份资料）"
            )));
        }
        let unit = number["unit"].as_str().map(str::trim).filter(|value| !value.is_empty()).map(str::to_owned);
        numbers.push(json!({
            "label": number["label"].as_str().map(str::trim).filter(|v| !v.is_empty()).unwrap_or("数值"),
            "value": value,
            "unit": unit,
            "source_cell": source_cell,
            "source_id": source_id,
        }));
    }
    Ok(numbers)
}

fn validate_page(page: &Value, index: usize, source_ids: &[String], scope: &[SourceScope]) -> Result<Value> {
    let page_number = index + 1;
    let title = bounded_text(&page["title"], "title", MAX_TITLE, page_number)?;
    let layout = page["layout"].as_str().unwrap_or("note");
    if !matches!(layout, "note" | "metric") {
        return Err(ApiError::validation(format!("第 {page_number} 页的布局只能是 note 或 metric")));
    }
    let creative = page["creative"].as_bool().unwrap_or(false);
    let bullets = page
        .get("bullets")
        .and_then(Value::as_array)
        .map(|items| {
            if items.len() > MAX_BULLETS {
                return Err(ApiError::validation(format!("第 {page_number} 页最多 {MAX_BULLETS} 条要点")));
            }
            items
                .iter()
                .map(|item| bounded_text(item, "bullet", MAX_TEXT, page_number))
                .collect::<Result<Vec<_>>>()
        })
        .transpose()?
        .unwrap_or_default();
    let facts = validate_facts(page, page_number, source_ids, scope)?;
    let numbers = validate_numbers(page, page_number, source_ids, scope)?;
    if layout == "metric" && numbers.is_empty() {
        return Err(ApiError::validation(format!("第 {page_number} 页是 metric 布局，至少需要一个带来源的数值")));
    }
    if !creative && facts.is_empty() && numbers.is_empty() {
        return Err(ApiError::validation(format!(
            "第 {page_number} 页没有任何来源证据；请补充引用，或把这页标记为 creative（创作说明）"
        )));
    }
    let instruction = page["instruction"].as_str().map(str::trim).filter(|value| !value.is_empty()).map(str::to_owned);
    Ok(json!({
        "page_id": page["page_id"].clone(),
        "position": page_number,
        "layout": layout,
        "title": title,
        "bullets": bullets,
        "instruction": instruction,
        "creative": creative,
        "placeholder": page["placeholder"].as_bool().unwrap_or(false),
        "facts": facts,
        "numbers": numbers,
    }))
}

/// Validate and normalize one plan. `scope` is the set of sources the notebook
/// actually links; anything outside it is rejected before a plan is stored.
pub fn validate(plan: &Value, scope: &[SourceScope]) -> Result<Value> {
    let goal = plan
        .get("goal")
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|goal| !goal.is_empty() && goal.chars().count() <= 200 && !goal.contains('\0'))
        .ok_or_else(|| ApiError::validation("内容计划缺少目标（goal，非空且不超过 200 字）"))?
        .to_owned();
    let purpose = plan["purpose"]
        .as_str()
        .map(str::trim)
        .filter(|value| matches!(*value, "slides" | "report" | "guide" | "faq"))
        .unwrap_or("slides")
        .to_owned();
    let source_ids = plan
        .get("source_ids")
        .and_then(Value::as_array)
        .map(|items| items.iter().filter_map(Value::as_str).map(str::to_owned).collect::<Vec<_>>())
        .filter(|items| !items.is_empty())
        .ok_or_else(|| ApiError::validation("内容计划必须选定至少一份资料（source_ids）"))?;
    for source_id in &source_ids {
        if !scope.iter().any(|entry| entry.source_id == *source_id) {
            return Err(ApiError::validation(format!("资料 {source_id} 不在当前笔记本里")));
        }
    }
    let pages = plan
        .get("pages")
        .and_then(Value::as_array)
        .ok_or_else(|| ApiError::validation("内容计划缺少页面列表（pages）"))?;
    let count = pages.len();
    if !(MIN_PAGES..=MAX_PAGES).contains(&count) {
        let hint = if count < MIN_PAGES {
            "资料不足时不要用重复内容凑页，请补充资料或降低目标"
        } else {
            "最多 8 页，请合并或删减"
        };
        return Err(ApiError::validation(format!(
            "内容计划需要 {MIN_PAGES}–{MAX_PAGES} 页；当前 {count} 页。{hint}"
        )));
    }
    let mut normalized = Vec::new();
    let mut seen = std::collections::HashSet::new();
    for (index, page) in pages.iter().enumerate() {
        let page = validate_page(page, index, &source_ids, scope)?;
        let key = json!({
            "title": page["title"],
            "bullets": page["bullets"],
            "facts": page["facts"],
            "numbers": page["numbers"],
        })
        .to_string();
        if !seen.insert(key) {
            return Err(ApiError::validation(format!(
                "第 {} 页与前面的页面内容完全相同；不要复制内容凑页",
                index + 1
            )));
        }
        normalized.push(page);
    }
    Ok(json!({
        "version": PLAN_VERSION,
        "goal": goal,
        "purpose": purpose,
        "source_ids": source_ids,
        "sources": source_ids
            .iter()
            .map(|id| {
                let version = scope_for(scope, id).and_then(|entry| entry.version_id.clone());
                json!({"source_id": id, "version_id": version})
            })
            .collect::<Vec<_>>(),
        "pages": normalized,
    }))
}

/// Mark a reviewed plan stale when any source it cites now points at another
/// parse version. Returns true when the scope moved.
pub fn scope_moved(plan: &Value, scope: &[SourceScope]) -> bool {
    for recorded in plan["sources"].as_array().into_iter().flatten() {
        let Some(source_id) = recorded["source_id"].as_str() else { return true };
        let Some(known) = scope_for(scope, source_id) else { return true };
        let recorded_version = recorded["version_id"].as_str();
        if recorded_version.is_some() && recorded_version != known.version_id.as_deref() {
            return true;
        }
    }
    let selected = plan["source_ids"].as_array().cloned().unwrap_or_default();
    for source_id in selected.iter().filter_map(Value::as_str) {
        let Some(known) = scope_for(scope, source_id) else { return true };
        let recorded = plan["pages"]
            .as_array()
            .into_iter()
            .flatten()
            .flat_map(|page| page["facts"].as_array().into_iter().flatten())
            .find(|fact| fact["source_id"].as_str() == Some(source_id));
        if let Some(fact) = recorded {
            let version = fact["version_id"].as_str();
            if version.is_some() && version != known.version_id.as_deref() {
                return true;
            }
        }
    }
    false
}

#[cfg(test)]
mod tests {
    use super::*;

    fn scope() -> Vec<SourceScope> {
        vec![SourceScope::new("src-a", Some("v1".into())), SourceScope::new("src-b", Some("v2".into()))]
    }

    fn fact_page(index: usize, text: &str) -> Value {
        json!({
            "title": format!("第 {index} 页"),
            "layout": "note",
            "bullets": [format!("{text} 的要点")],
            "facts": [{"text": text, "source_id": "src-a", "version_id": "v1", "page": index, "quote": format!("引用 {text}")}],
        })
    }

    fn pages(count: usize) -> Vec<Value> {
        (1..=count).map(|index| fact_page(index, &format!("事实{index}"))).collect()
    }

    fn plan(page_count: usize) -> Value {
        json!({"goal": "解释实验", "purpose": "slides", "source_ids": ["src-a"], "pages": pages(page_count)})
    }

    #[test]
    fn five_and_eight_pages_pass_four_and_nine_fail() {
        assert!(validate(&plan(5), &scope()).is_ok());
        assert!(validate(&plan(8), &scope()).is_ok());
        let too_few = validate(&plan(4), &scope()).unwrap_err().message;
        assert!(too_few.contains("5–8"), "{too_few}");
        assert!(too_few.contains("不要用重复内容凑页"), "{too_few}");
        let too_many = validate(&plan(9), &scope()).unwrap_err().message;
        assert!(too_many.contains("5–8"), "{too_many}");
    }

    #[test]
    fn a_page_without_evidence_is_rejected_unless_creative() {
        let mut value = plan(5);
        value["pages"][2] = json!({"title": "没有证据", "layout": "note", "bullets": ["凭空写的"]});
        let error = validate(&value, &scope()).unwrap_err().message;
        assert!(error.contains("第 3 页"), "{error}");
        assert!(error.contains("creative"), "{error}");
        value["pages"][2]["creative"] = json!(true);
        assert!(validate(&value, &scope()).is_ok());
    }

    #[test]
    fn evidence_outside_the_scope_or_at_another_version_is_rejected() {
        let mut value = plan(5);
        value["pages"][0]["facts"][0]["source_id"] = json!("src-outside");
        assert!(validate(&value, &scope()).unwrap_err().message.contains("计划来源之外"));

        let mut value = plan(5);
        value["source_ids"] = json!(["src-a", "src-b"]);
        value["pages"][0]["facts"][0]["source_id"] = json!("src-b");
        value["pages"][0]["facts"][0]["version_id"] = json!("v1");
        assert!(validate(&value, &scope()).unwrap_err().message.contains("版本已经变化"));
    }

    #[test]
    fn duplicate_pages_are_rejected_as_padding() {
        let mut value = plan(5);
        value["pages"][3] = value["pages"][2].clone();
        assert!(validate(&value, &scope()).unwrap_err().message.contains("不要复制内容凑页"));
    }

    #[test]
    fn metric_pages_need_a_sourced_number() {
        let mut value = plan(5);
        value["pages"][0] = json!({"title": "指标", "layout": "metric", "bullets": []});
        assert!(validate(&value, &scope()).unwrap_err().message.contains("metric"));
        value["pages"][0] = json!({
            "title": "指标", "layout": "metric",
            "numbers": [{"value": "42", "unit": "ms", "source_cell": "Sheet1!B2", "source_id": "src-a"}],
        });
        assert!(validate(&value, &scope()).is_ok());
    }

    #[test]
    fn scope_move_is_detected_from_recorded_versions() {
        let value = validate(&plan(5), &scope()).unwrap();
        assert!(!scope_moved(&value, &scope()));
        let moved = vec![SourceScope::new("src-a", Some("v2".into())), SourceScope::new("src-b", Some("v2".into()))];
        assert!(scope_moved(&value, &moved));
    }
}
