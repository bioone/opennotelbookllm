//! Portable infographic definitions, edited revisions, and captured evidence.
use super::{
    model::{Card, CellRef, Detail, Metric, Orientation, Settings, Style, validate_settings},
    store::{
        MAX_CARDS_BYTES, MAX_INFOGRAPHICS, MAX_LANGUAGE_CHARS, MAX_REVISIONS, MAX_TITLE_CHARS,
        encode_cards,
    },
};
use crate::{
    ApiError, Result, id, optional_text, required, retrieval,
    transfer::{export_source_citation, remap_source_citation},
};
use rusqlite::{Connection, params};
use serde::{Deserialize, Serialize, de::DeserializeOwned};
use serde_json::{Value, json};
use std::collections::{HashMap, HashSet};

#[derive(Deserialize, Serialize)]
struct PortableRevision {
    revision: i64,
    title: String,
    orientation: Orientation,
    style: Style,
    cards: Vec<Card>,
    created_at: String,
}

fn decode<T: DeserializeOwned>(value: &Value) -> Result<T> {
    T::deserialize(value).map_err(|_| ApiError::validation("备份中的信息图定义无效"))
}

fn cell_link_matches(
    db: &Connection,
    notebook_id: &str,
    citations: &[Value],
    metric: &Metric,
    cell: &CellRef,
    source_id: &str,
) -> Result<bool> {
    if !citations.iter().any(|citation| {
        citation["source_id"].as_str() == Some(source_id) && metric.supported_by(citation)
    }) {
        return Ok(false);
    }
    Ok(db
        .prepare_cached(
            "SELECT EXISTS(
                SELECT 1 FROM notebook_sources ns
                JOIN source_cells c ON c.source_id=ns.source_id
                WHERE ns.notebook_id=?1 AND c.source_id=?2
                  AND c.sheet=?3 AND c.coordinate=?4 AND c.raw_value=?5
                  AND c.unit IS ?6 AND c.missing=0
            )",
        )?
        .query_row(
            params![
                notebook_id,
                source_id,
                cell.sheet,
                cell.coordinate,
                cell.raw,
                cell.unit
            ],
            |row| row.get(0),
        )?)
}

fn detach_unmatched_export(db: &Connection, notebook_id: &str, cards: &mut [Card]) -> Result<()> {
    for card in cards {
        for citation in &mut card.citations {
            export_source_citation(db, notebook_id, citation)?;
        }
        if let Some(metric) = &mut card.metric
            && let Some(mut cell) = metric.cell.take()
        {
            if let Some(source_id) = cell.source_id.as_deref()
                && !cell_link_matches(db, notebook_id, &card.citations, metric, &cell, source_id)?
            {
                cell.source_id = None;
            }
            metric.cell = Some(cell);
        }
    }
    Ok(())
}

fn remap_cards(
    db: &Connection,
    notebook_id: &str,
    cards: &mut [Card],
    linked_sources: &HashMap<String, String>,
    chunks: &HashMap<String, retrieval::Chunk>,
) -> Result<()> {
    for card in cards {
        for citation in &mut card.citations {
            remap_source_citation(db, notebook_id, citation, linked_sources, chunks)?;
        }
        if let Some(metric) = &mut card.metric
            && let Some(mut cell) = metric.cell.take()
        {
            let candidate = cell
                .source_id
                .as_deref()
                .and_then(|old| linked_sources.get(old));
            cell.source_id = match candidate {
                Some(id)
                    if cell_link_matches(db, notebook_id, &card.citations, metric, &cell, id)? =>
                {
                    Some(id.clone())
                }
                _ => None,
            };
            metric.cell = Some(cell);
        }
    }
    Ok(())
}

pub(crate) fn export_for_bundle(db: &Connection, notebook_id: &str) -> Result<Vec<Value>> {
    let mut statement = db.prepare(
        "SELECT id,current_revision,detail,language,created_at,updated_at
         FROM infographics WHERE notebook_id=?1 ORDER BY rowid",
    )?;
    let mut history = db.prepare(
        "SELECT revision,title,orientation,style,cards_json,card_count,created_at
         FROM infographic_revisions WHERE graphic_id=?1 ORDER BY revision",
    )?;
    let mut graphics = statement.query([notebook_id])?;
    let mut output = Vec::new();
    while let Some(graphic) = graphics.next()? {
        let graphic_id: String = graphic.get(0)?;
        let mut entries = history.query([&graphic_id])?;
        let mut revisions = Vec::new();
        while let Some(entry) = entries.next()? {
            let raw: String = entry.get(4)?;
            if raw.len() > MAX_CARDS_BYTES {
                return Err(ApiError::internal("信息图卡片超过可读取大小"));
            }
            let mut cards: Vec<Card> = serde_json::from_str(&raw)?;
            if cards.len() as i64 != entry.get::<_, i64>(5)? {
                return Err(ApiError::internal("信息图卡片数量与版本记录不一致"));
            }
            encode_cards(&cards)?;
            detach_unmatched_export(db, notebook_id, &mut cards)?;
            revisions.push(PortableRevision {
                revision: entry.get(0)?,
                title: entry.get(1)?,
                orientation: decode(&json!(entry.get::<_, String>(2)?))?,
                style: decode(&json!(entry.get::<_, String>(3)?))?,
                cards,
                created_at: entry.get(6)?,
            });
        }
        let current_revision: i64 = graphic.get(1)?;
        if current_revision < 1 || current_revision != revisions.len() as i64 {
            return Err(ApiError::internal("信息图缺少当前版本"));
        }
        output.push(json!({
            "id": graphic_id,
            "current_revision": current_revision,
            "detail": graphic.get::<_, String>(2)?,
            "language": graphic.get::<_, Option<String>>(3)?,
            "created_at": graphic.get::<_, String>(4)?,
            "updated_at": graphic.get::<_, String>(5)?,
            "revisions": revisions,
        }));
    }
    Ok(output)
}

pub(crate) fn import_from_bundle(
    db: &Connection,
    notebook_id: &str,
    items: &[Value],
    linked_sources: &HashMap<String, String>,
    chunks: &HashMap<String, retrieval::Chunk>,
) -> Result<()> {
    if items.len() > MAX_INFOGRAPHICS {
        return Err(ApiError::validation("备份中的信息图数量超出限制"));
    }
    let mut ids = HashSet::new();
    for entry in items {
        if !ids.insert(required(entry, "id", 100)?) {
            return Err(ApiError::validation("备份中存在重复的信息图 ID"));
        }
        let detail: Detail = decode(&entry["detail"])?;
        let language = optional_text(entry, "language", MAX_LANGUAGE_CHARS)?;
        validate_settings(&Settings {
            detail,
            language: language.clone(),
            ..Settings::default()
        })?;
        let created_at = required(entry, "created_at", 100)?;
        let updated_at = required(entry, "updated_at", 100)?;
        let history = entry["revisions"]
            .as_array()
            .filter(|versions| (1..=MAX_REVISIONS).contains(&versions.len()))
            .ok_or_else(|| ApiError::validation("备份中的信息图版本数量无效"))?;
        let current_revision = entry["current_revision"]
            .as_i64()
            .filter(|revision| *revision == history.len() as i64)
            .ok_or_else(|| ApiError::validation("备份中的信息图当前版本无效"))?;
        let graphic_id = id();
        db.execute(
            "INSERT INTO infographics(id,notebook_id,current_revision,detail,language,created_at,updated_at)
             VALUES(?1,?2,?3,?4,?5,?6,?7)",
            params![graphic_id, notebook_id, current_revision, detail.as_str(), language, created_at, updated_at],
        )?;
        for (index, entry) in history.iter().enumerate() {
            required(entry, "title", MAX_TITLE_CHARS)?;
            required(entry, "created_at", 100)?;
            let mut revision: PortableRevision = decode(entry)?;
            if revision.revision != (index + 1) as i64 {
                return Err(ApiError::validation("备份中的信息图版本顺序无效"));
            }
            encode_cards(&revision.cards)?;
            remap_cards(db, notebook_id, &mut revision.cards, linked_sources, chunks)?;
            let encoded = encode_cards(&revision.cards)?;
            db.execute(
                "INSERT INTO infographic_revisions(graphic_id,revision,title,orientation,style,cards_json,card_count,created_at)
                 VALUES(?1,?2,?3,?4,?5,?6,?7,?8)",
                params![
                    graphic_id, revision.revision, revision.title, revision.orientation.as_str(),
                    revision.style.as_str(), encoded, revision.cards.len() as i64, revision.created_at,
                ],
            )?;
        }
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::store;

    #[test]
    fn metric_cell_requires_exact_current_bytes_unit_and_notebook_membership() {
        let db = Connection::open_in_memory().unwrap();
        store::initialize(&db).unwrap();
        let notebook = store::create_notebook(&db, "实验一", "").unwrap();
        let notebook_id = notebook["id"].as_str().unwrap();
        let other = store::create_notebook(&db, "实验二", "").unwrap();
        let other_id = other["id"].as_str().unwrap();
        let (source, _) = store::insert_library_source_with_identity(
            &db,
            Some(notebook_id),
            "实验表",
            "document",
            vec![store::Page {
                page: None,
                text: "测试值 007 mM".into(),
            }],
            None,
            store::SourceIdentity::LegacyContent,
        )
        .unwrap();
        let source_id = source["id"].as_str().unwrap();
        store::replace_source_cells(
            &db,
            source_id,
            &[store::ImportedCell {
                sheet: "测量".into(),
                coordinate: "B10".into(),
                raw: "007 mM".into(),
                unit: Some("mM".into()),
                missing: false,
            }],
        )
        .unwrap();
        let citations = [json!({"source_id": source_id, "content": "测试值 007 mM。" })];
        let metric = Metric {
            label: "测试值".into(),
            value: "007".into(),
            unit: "mM".into(),
            display_value: None,
            cell: None,
        };
        let mut cell = CellRef {
            source_id: Some(source_id.into()),
            sheet: "测量".into(),
            coordinate: "B10".into(),
            raw: "007 mM".into(),
            unit: Some("mM".into()),
        };
        let matches = |id, quotes: &[Value], cell: &CellRef| {
            cell_link_matches(&db, id, quotes, &metric, cell, source_id).unwrap()
        };
        assert!(matches(notebook_id, &citations, &cell));
        assert!(!matches(other_id, &citations, &cell));
        assert!(!matches(notebook_id, &[json!({"source_id": null})], &cell));
        assert!(!matches(
            notebook_id,
            &[json!({"source_id": source_id, "content": "测试值 007 V。" })],
            &cell,
        ));
        cell.raw = "7 mM".into();
        assert!(!matches(notebook_id, &citations, &cell));
        cell.raw = "007 mM".into();
        cell.unit = Some("M".into());
        assert!(!matches(notebook_id, &citations, &cell));
    }
}
