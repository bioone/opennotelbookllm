//! Desktop plan drafting. The draft is a core service, not a React guess: the
//! goal ranks the source's own lines with the same `context_plan::studio::Goal`
//! selection the Studio uses, and the purpose picks the page roles (FAQ asks
//! questions, a report carries conclusion/support/limits, a guide walks the
//! target and its checks). Pages the source cannot fill honestly stay marked
//! `placeholder`; the review gate refuses them until a person edits and
//! confirms each one, so an unfilled template can never reach final media.
use crate::{ApiError, AppState, Result, context_plan::studio::Goal, id, retrieval, store};
use axum::{Json, extract::{Path, State}};
use rusqlite::{Connection, OptionalExtension, params};
use serde_json::{Value, json};

/// The dialog selects up to four sources; the draft keeps that bound.
const MAX_SOURCES: usize = 4;
const TARGET_PAGES: usize = 5;
const MAX_CANDIDATES: usize = 64;

fn roles_for(purpose: &str) -> &'static [&'static str] {
    match purpose {
        "faq" => &["问题", "答案", "依据", "例证", "边界"],
        "report" => &["结论", "支持", "反例", "局限", "建议"],
        "guide" => &["目标", "准备", "步骤", "检验", "排错"],
        _ => &["开场", "要点", "证据", "对比", "小结"],
    }
}

fn snippet(text: &str, limit: usize) -> String {
    let mut short: String = text.chars().take(limit).collect();
    if text.chars().count() > limit {
        short.push('…');
    }
    short
}

/// The selected source has to be linked to this notebook and ready, exactly as
/// the Studio evidence path requires.
fn ensure_linked(db: &Connection, notebook_id: &str, source_id: &str) -> Result<Value> {
    db.query_row(
        "SELECT s.title FROM sources s JOIN notebook_sources ns ON ns.source_id=s.id
         WHERE ns.notebook_id=?1 AND s.id=?2 AND s.status='ready'",
        params![notebook_id, source_id],
        |row| Ok(json!({"title": row.get::<_, String>(0)?})),
    )
    .optional()?
    .ok_or_else(|| ApiError::validation("所选资料不在当前笔记本或尚未就绪"))
}

/// The source's own short lines, in document order, deduplicated. Long
/// paragraphs are skipped instead of being cut into a fake quote.
fn line_candidates(db: &Connection, notebook_id: &str, source_id: &str, seen: &mut std::collections::HashSet<String>) -> Result<Vec<(Option<i64>, String, String)>> {
    let source = ensure_linked(db, notebook_id, source_id)?;
    let title = source["title"].as_str().unwrap_or_default().to_owned();
    let mut source_lines: Vec<(Option<i64>, String)> = Vec::new();
    for chunk in store::source_chunks(db, source_id)? {
        for raw in chunk.content.lines() {
            let text = raw.trim();
            if text.is_empty() || text.chars().count() > 500 || text == title {
                continue;
            }
            source_lines.push((chunk.page, text.to_owned()));
        }
    }
    // The first extracted line of a longer document is its header, not a fact;
    // the desktop draft has always dropped it, and every selected line has to
    // stay quotable in the pinned parse.
    if source_lines.len() > 5 {
        source_lines.remove(0);
    }
    let mut lines = Vec::new();
    for (page, text) in source_lines {
        if seen.insert(text.clone()) {
            lines.push((page, text, source_id.to_owned()));
        }
    }
    Ok(lines)
}

/// Rank every candidate line by the goal, using the Studio's own selection
/// (term weighting plus first/last and structural coverage). The user text is
/// tokenized, never interpreted as a pattern. Each entry keeps the document
/// order it came from, so the selected set can be displayed in source order
/// while the goal still decides which lines are selected.
fn ranked_candidates(db: &Connection, notebook_id: &str, source_ids: &[String], goal_text: &str) -> Result<Vec<(usize, Option<i64>, String, String)>> {
    let goal = Goal::new("slides", goal_text)?;
    let mut seen = std::collections::HashSet::new();
    let mut candidates = Vec::new();
    for source_id in source_ids {
        for (page, line, origin) in line_candidates(db, notebook_id, source_id, &mut seen)? {
            if candidates.len() < MAX_CANDIDATES {
                candidates.push((candidates.len(), page, line, origin));
            }
        }
    }
    let chunks = candidates
        .iter()
        .enumerate()
        .map(|(ordinal, (_, page, line, source_id))| retrieval::Chunk {
            id: id(),
            source_id: source_id.clone(),
            source_title: String::new(),
            content: line.clone(),
            content_hash: retrieval::hash(line),
            page: *page,
            ordinal: ordinal as i64,
            start_char: 0,
            end_char: line.chars().count() as i64,
            score: None,
        })
        .collect::<Vec<_>>();
    let mut ranked = Vec::new();
    for (index, _) in goal.rank(&chunks, candidates.len().max(1)) {
        if let Some(candidate) = candidates.get(index) {
            ranked.push(candidate.clone());
        }
    }
    Ok(ranked)
}

fn squash(text: &str) -> String {
    text.chars().filter(|ch| !ch.is_whitespace()).collect()
}

/// The first measured cell of the selected sources, if any. It becomes the one
/// metric page; it is read from the production cell list, not from the goal.
fn measured_cell(db: &Connection, notebook_id: &str, source_ids: &[String]) -> Result<Option<(String, Value)>> {
    for source_id in source_ids {
        ensure_linked(db, notebook_id, source_id)?;
        for cell in store::list_source_cells(db, source_id)? {
            let usable = cell["missing"] != true
                && cell["raw"].as_str().is_some_and(|raw| !raw.trim().is_empty());
            if usable {
                let sheet = cell["sheet"].as_str().unwrap_or_default();
                let coordinate = cell["coordinate"].as_str().unwrap_or_default();
                if !sheet.is_empty() && !coordinate.is_empty() {
                    return Ok(Some((source_id.clone(), json!({
                        "sheet": sheet,
                        "coordinate": coordinate,
                        "raw": cell["raw"].clone(),
                        "unit": cell["unit"].clone(),
                    }))));
                }
            }
        }
    }
    Ok(None)
}

/// Draft five evidence-carrying pages for the goal and purpose. The caller
/// stores them through the ordinary plan route; a placeholder page is creative
/// content the person still has to confirm.
pub(crate) fn draft_pages(db: &Connection, notebook_id: &str, source_ids: &[String], goal: &str, purpose: &str) -> Result<Value> {
    let goal = goal.trim();
    if goal.is_empty() {
        return Err(ApiError::validation("内容计划需要填写目标（goal）"));
    }
    if source_ids.is_empty() || source_ids.len() > MAX_SOURCES {
        return Err(ApiError::validation(format!("请选择 1 至 {MAX_SOURCES} 份资料")));
    }
    store::notebook(db, notebook_id)?;
    let roles = roles_for(purpose);
    let measured = measured_cell(db, notebook_id, source_ids)?;
    let mut candidates = ranked_candidates(db, notebook_id, source_ids, goal)?;
    // The metric page already shows the measured cell; its own text line must
    // not repeat as a second “fact” page.
    if let Some((_, cell)) = &measured {
        let raw = squash(cell["raw"].as_str().unwrap_or_default());
        candidates.retain(|(_, _, line, _)| squash(line) != raw);
    }
    let mut pages = Vec::new();
    if let Some((source_id, cell)) = measured {
        pages.push(json!({
            "page_id": Value::Null,
            "layout": "metric",
            "title": format!("{}：{}!{}", roles[0], cell["sheet"].as_str().unwrap_or_default(), cell["coordinate"].as_str().unwrap_or_default()),
            "bullets": [],
            "instruction": Value::Null,
            "creative": false,
            "facts": [],
            "numbers": [{
                "label": "数值",
                "value": cell["raw"],
                "unit": cell["unit"],
                "source_cell": format!("{}!{}", cell["sheet"].as_str().unwrap_or_default(), cell["coordinate"].as_str().unwrap_or_default()),
                "source_id": source_id,
            }],
        }));
    }
    // The goal decides which lines are selected; the selected lines then fill
    // their slots in document order, so a small source keeps its own sequence.
    let slots = TARGET_PAGES - pages.len();
    let mut selected = candidates.into_iter().take(slots).collect::<Vec<_>>();
    selected.sort_by_key(|(order, _, _, _)| *order);
    for (_, page, line, source_id) in selected {
        let role = roles[pages.len().min(roles.len() - 1)];
        pages.push(json!({
            "page_id": Value::Null,
            "layout": "note",
            "title": format!("{role}：{}", snippet(&line, 28)),
            "bullets": [],
            "instruction": Value::Null,
            "creative": false,
            "facts": [{"text": snippet(&line, 120), "source_id": source_id, "page": page, "quote": line}],
            "numbers": [],
        }));
    }
    while pages.len() < TARGET_PAGES {
        let role = roles[pages.len().min(roles.len() - 1)];
        pages.push(json!({
            "page_id": Value::Null,
            "layout": "note",
            "title": format!("{role}（待补证据）"),
            "bullets": ["这页还没有来源证据：补充引用，或编辑确认保留创作说明。"],
            "instruction": Value::Null,
            "creative": true,
            "placeholder": true,
            "facts": [],
            "numbers": [],
        }));
    }
    let placeholder_pages = pages.iter().filter(|page| page["placeholder"].as_bool() == Some(true)).count();
    let evidence_pages = pages.len() - placeholder_pages;
    let missing = (placeholder_pages > 0).then(|| {
        format!("资料只够 {evidence_pages} 页带证据的内容；其余 {placeholder_pages} 页需要补充引用，或逐页编辑确认为创作说明。")
    });
    Ok(json!({
        "pages": pages,
        "evidence_pages": evidence_pages,
        "placeholder_pages": placeholder_pages,
        "missing": missing,
    }))
}

pub(crate) async fn draft_plan(State(state): State<AppState>, Path(notebook_id): Path<String>, Json(body): Json<Value>) -> Result<Json<Value>> {
    let source_ids = body["source_ids"]
        .as_array()
        .map(|items| items.iter().filter_map(Value::as_str).map(str::to_owned).collect::<Vec<_>>())
        .ok_or_else(|| ApiError::validation("请选择资料（source_ids）"))?;
    let goal = body["goal"].as_str().unwrap_or_default().to_owned();
    let purpose = body["purpose"].as_str().unwrap_or("slides").to_owned();
    let draft = state
        .db(move |db| draft_pages(db, &notebook_id, &source_ids, &goal, &purpose))
        .await?;
    Ok(Json(draft))
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::{retrieval, store};

    fn seeded() -> (Connection, String, String, String) {
        let db = Connection::open_in_memory().unwrap();
        store::initialize(&db).unwrap();
        let notebook = store::create_notebook(&db, "起草", "").unwrap()["id"].as_str().unwrap().to_owned();
        let (common, _) = store::insert_library_source_with_identity(
            &db,
            Some(&notebook),
            "记录",
            "text",
            vec![store::Page {
                page: None,
                text: [
                    "位置为甲站。",
                    "设备采用方案一。",
                    "记录员为甲。",
                    "校准原因是温差，校准码 C711。",
                    "复测方法为三次取中值，复测码 M522。",
                ]
                .join("\n"),
            }],
            None,
            store::SourceIdentity::LegacyContent,
        )
        .unwrap();
        let source = common["id"].as_str().unwrap().to_owned();
        (db, notebook, source, String::new())
    }

    #[test]
    fn the_goal_ranks_the_lines_and_the_purpose_picks_the_roles() {
        let (db, notebook, source, _) = seeded();
        let faq = draft_pages(&db, &notebook, &[source.clone()], "解释校准原因及校准码 C711", "faq").unwrap();
        let report = draft_pages(&db, &notebook, &[source], "分析复测方法及复测码 M522", "report").unwrap();
        assert_ne!(faq["pages"], report["pages"], "two purposes draft different content");
        assert!(faq["pages"].to_string().contains("C711"), "the calibrating line is selected");
        assert!(report["pages"].to_string().contains("M522"), "the retest line is selected");
        assert_eq!(faq["placeholder_pages"], 0);
        assert!(faq["pages"][0]["title"].as_str().unwrap().starts_with("问题"));
        assert!(report["pages"][0]["title"].as_str().unwrap().starts_with("结论"));
    }

    #[test]
    fn a_thin_source_leaves_placeholders_with_a_reason() {
        let (db, notebook, _, _) = seeded();
        let (thin, _) = store::insert_library_source_with_identity(
            &db,
            Some(&notebook),
            "唯一记录",
            "text",
            vec![store::Page { page: None, text: "唯一测量结果为 42 ms。".into() }],
            None,
            store::SourceIdentity::LegacyContent,
        )
        .unwrap();
        let thin = thin["id"].as_str().unwrap().to_owned();
        let draft = draft_pages(&db, &notebook, &[thin], "根据唯一一条数据生成内容", "slides").unwrap();
        assert_eq!(draft["pages"].as_array().unwrap().len(), TARGET_PAGES);
        assert_eq!(draft["placeholder_pages"], 4);
        assert!(draft["missing"].as_str().unwrap().contains("补充"));
        assert!(draft["pages"][4]["placeholder"].as_bool().unwrap());
        let _ = retrieval::hash("x");
    }
}
