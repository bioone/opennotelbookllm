//! Scoped infographic reads and append-only presentation revisions.
use super::{
    generation::{self, GeneratedInfographic},
    model::{Card, CellRef, Detail, Orientation, Settings, Style, validate_cards},
};
use crate::{ApiError, Result, citation_resolve, id, jobs, now, store};
use rusqlite::{Connection, OptionalExtension, Row, TransactionBehavior, params};
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use std::{collections::HashSet, path::Path};

pub(super) const MAX_INFOGRAPHICS: usize = 50;
pub(super) const MAX_REVISIONS: usize = 50;
pub(super) const MAX_CARDS_BYTES: usize = 2 * 1024 * 1024;
pub(super) const MAX_TITLE_CHARS: usize = 200;
pub(super) use super::model::MAX_LANGUAGE_CHARS;

pub(crate) fn migrate(db: &Connection) -> Result<()> {
    db.execute_batch(
        "CREATE TABLE IF NOT EXISTS infographics(
            id TEXT PRIMARY KEY,
            notebook_id TEXT NOT NULL REFERENCES notebooks(id) ON DELETE CASCADE,
            current_revision INTEGER NOT NULL CHECK(current_revision>0),
            detail TEXT NOT NULL CHECK(detail IN ('concise','standard','detailed')),
            language TEXT,
            created_at TEXT NOT NULL,
            updated_at TEXT NOT NULL
         );
         CREATE INDEX IF NOT EXISTS idx_infographics_notebook ON infographics(notebook_id,updated_at,id);
         CREATE TABLE IF NOT EXISTS infographic_revisions(
            graphic_id TEXT NOT NULL REFERENCES infographics(id) ON DELETE CASCADE,
            revision INTEGER NOT NULL CHECK(revision>0),
            title TEXT NOT NULL,
            orientation TEXT NOT NULL CHECK(orientation IN ('portrait','landscape','square')),
            style TEXT NOT NULL CHECK(style IN ('editorial','technical','warm')),
            cards_json TEXT NOT NULL,
            card_count INTEGER NOT NULL CHECK(card_count>0),
            created_at TEXT NOT NULL,
            PRIMARY KEY(graphic_id,revision)
         );
         UPDATE schema_meta SET version=34;",
    )?;
    Ok(())
}

#[derive(Serialize)]
pub(crate) struct GraphicSummary {
    id: String,
    title: String,
    revision: i64,
    updated_at: String,
    orientation: Orientation,
    detail: Detail,
    style: Style,
    #[serde(skip_serializing_if = "Option::is_none")]
    language: Option<String>,
    card_count: u32,
}

#[derive(Serialize)]
pub(super) struct GraphicDetail {
    id: String,
    title: String,
    revision: i64,
    updated_at: String,
    orientation: Orientation,
    detail: Detail,
    style: Style,
    #[serde(skip_serializing_if = "Option::is_none")]
    language: Option<String>,
    cards: Vec<Card>,
}

struct GraphicRow {
    id: String,
    title: String,
    revision: i64,
    updated_at: String,
    orientation: String,
    detail: String,
    style: String,
    language: Option<String>,
    card_count: u32,
}

const FIELDS: &str = "i.id,r.title,i.current_revision,i.updated_at,r.orientation,i.detail,r.style,i.language,r.card_count";
const GRAPHICS: &str = "FROM infographics i JOIN infographic_revisions r
    ON r.graphic_id=i.id AND r.revision=i.current_revision WHERE i.notebook_id=?1";

fn read_graphic(row: &Row<'_>) -> rusqlite::Result<GraphicRow> {
    Ok(GraphicRow {
        id: row.get(0)?,
        title: row.get(1)?,
        revision: row.get(2)?,
        updated_at: row.get(3)?,
        orientation: row.get(4)?,
        detail: row.get(5)?,
        style: row.get(6)?,
        language: row.get(7)?,
        card_count: row.get(8)?,
    })
}

fn setting<T: serde::de::DeserializeOwned>(encoded: String) -> Result<T> {
    serde_json::from_value(Value::String(encoded))
        .map_err(|_| ApiError::internal("已保存的信息图排版设置无效"))
}

impl GraphicRow {
    fn summary(self) -> Result<GraphicSummary> {
        Ok(GraphicSummary {
            id: self.id,
            title: self.title,
            revision: self.revision,
            updated_at: self.updated_at,
            orientation: setting(self.orientation)?,
            detail: setting(self.detail)?,
            style: setting(self.style)?,
            language: self.language,
            card_count: self.card_count,
        })
    }
}

pub(crate) fn list_for_notebook(db: &Connection, notebook: &str) -> Result<Vec<GraphicSummary>> {
    let mut statement = db.prepare(&format!(
        "SELECT {FIELDS} {GRAPHICS} ORDER BY i.updated_at DESC,i.id"
    ))?;
    statement
        .query_map([notebook], read_graphic)?
        .map(|row| row?.summary())
        .collect()
}

pub(super) fn checked_list(db: &Connection, notebook: &str) -> Result<Vec<GraphicSummary>> {
    store::notebook(db, notebook)?;
    list_for_notebook(db, notebook)
}

pub(super) fn ensure_capacity(db: &Connection, notebook: &str) -> Result<()> {
    store::notebook(db, notebook)?;
    let count: i64 = db.query_row(
        "SELECT count(*) FROM infographics WHERE notebook_id=?1",
        [notebook],
        |row| row.get(0),
    )?;
    if count >= MAX_INFOGRAPHICS as i64 {
        return Err(ApiError::validation("这个笔记本已达到 50 张信息图"));
    }
    Ok(())
}

pub(super) fn encode_cards(cards: &[Card]) -> Result<String> {
    validate_cards(cards)?;
    let encoded = serde_json::to_string(cards)?;
    if encoded.len() > MAX_CARDS_BYTES {
        return Err(ApiError::validation("信息图内容超出存储上限"));
    }
    Ok(encoded)
}

pub(super) fn detail(db: &Connection, notebook: &str, graphic_id: &str) -> Result<GraphicDetail> {
    let (row, encoded): (GraphicRow, String) = db
        .query_row(
            &format!("SELECT {FIELDS},r.cards_json {GRAPHICS} AND i.id=?2"),
            params![notebook, graphic_id],
            |row| Ok((read_graphic(row)?, row.get(9)?)),
        )
        .optional()?
        .ok_or_else(|| ApiError::missing("信息图"))?;
    if encoded.len() > MAX_CARDS_BYTES {
        return Err(ApiError::internal("已保存的信息图超出读取上限"));
    }
    let cards: Vec<Card> = serde_json::from_str(&encoded)?;
    validate_cards(&cards)?;
    if cards.len() != row.card_count as usize {
        return Err(ApiError::internal("信息图的卡片数量与记录不符"));
    }
    let row = row.summary()?;
    Ok(GraphicDetail {
        id: row.id,
        title: row.title,
        revision: row.revision,
        updated_at: row.updated_at,
        orientation: row.orientation,
        detail: row.detail,
        style: row.style,
        language: row.language,
        cards,
    })
}

fn write_revision(db: &Connection, graphic: &GraphicDetail, timestamp: &str) -> Result<()> {
    db.execute(
        "INSERT INTO infographic_revisions(graphic_id,revision,title,orientation,style,cards_json,card_count,created_at)
         VALUES(?1,?2,?3,?4,?5,?6,?7,?8)",
        params![
            graphic.id, graphic.revision, graphic.title, graphic.orientation.as_str(), graphic.style.as_str(),
            encode_cards(&graphic.cards)?, graphic.cards.len() as u32, timestamp,
        ],
    )?;
    Ok(())
}

pub(super) fn create(
    db: &mut Connection,
    notebook: &str,
    title: String,
    settings: Settings,
    generated: GeneratedInfographic,
    ticket: &crate::studio_jobs::Ticket,
) -> Result<GraphicDetail> {
    let tx = db.transaction_with_behavior(TransactionBehavior::Immediate)?;
    ensure_capacity(&tx, notebook)?;
    generation::verify_sources(&tx, notebook, &generated)?;
    let graphic = GraphicDetail {
        id: id(),
        title,
        revision: 1,
        updated_at: now(),
        orientation: settings.orientation,
        detail: settings.detail,
        style: settings.style,
        language: settings.language,
        cards: generated.cards,
    };
    tx.execute(
        "INSERT INTO infographics(id,notebook_id,current_revision,detail,language,created_at,updated_at)
         VALUES(?1,?2,1,?3,?4,?5,?5)",
        params![graphic.id, notebook, graphic.detail.as_str(), graphic.language, graphic.updated_at],
    )?;
    write_revision(&tx, &graphic, &graphic.updated_at)?;
    store::touch(&tx, notebook)?;
    ticket.publish(&tx, &graphic.id, Some(&graphic.revision.to_string()))?;
    tx.commit()?;
    Ok(graphic)
}

#[derive(Default)]
enum DisplayEdit {
    #[default]
    Keep,
    Set(Option<String>),
}

fn decode_display<'de, D: serde::Deserializer<'de>>(
    decoder: D,
) -> std::result::Result<DisplayEdit, D::Error> {
    Option::<String>::deserialize(decoder).map(DisplayEdit::Set)
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
pub(super) struct CardEdit {
    id: String,
    heading: String,
    body: String,
    #[serde(default, deserialize_with = "decode_display")]
    display_value: DisplayEdit,
}

fn patch_cards(cards: &[Card], changes: Vec<CardEdit>) -> Result<Vec<Card>> {
    if cards.len() != changes.len() {
        return Err(ApiError::validation("编辑信息图需要提交全部当前卡片"));
    }
    let mut seen = HashSet::new();
    changes
        .into_iter()
        .map(|change| {
            if !seen.insert(change.id.clone()) {
                return Err(ApiError::validation("每张卡片只能编辑一次"));
            }
            let mut card = cards
                .iter()
                .find(|card| card.id == change.id)
                .cloned()
                .ok_or_else(|| ApiError::validation("该卡片不属于当前信息图"))?;
            let text_changed = card.heading != change.heading || card.body != change.body;
            card.heading = change.heading;
            card.body = change.body;
            let mut metric_changed = false;
            if let DisplayEdit::Set(value) = change.display_value {
                match card.metric.as_mut() {
                    Some(metric) => {
                        let value = value.map(|value| value.trim().to_owned());
                        metric_changed = value != metric.display_value;
                        metric.display_value = value;
                    }
                    None if value.is_none() => {}
                    None => return Err(ApiError::validation("只有含数值的卡片可以编辑展示值")),
                }
            }
            card.edited |= text_changed || metric_changed;
            Ok(card)
        })
        .collect()
}

fn revision_conflict() -> ApiError {
    jobs::conflict("信息图已更新，请重新载入后再编辑")
}

pub(super) fn edit(
    db: &mut Connection,
    notebook: &str,
    graphic_id: &str,
    revision: i64,
    title: String,
    orientation: Orientation,
    style: Style,
    edits: Vec<CardEdit>,
) -> Result<GraphicDetail> {
    let tx = db.transaction_with_behavior(TransactionBehavior::Immediate)?;
    let mut graphic = detail(&tx, notebook, graphic_id)?;
    if graphic.revision != revision {
        return Err(revision_conflict());
    }
    let cards = patch_cards(&graphic.cards, edits)?;
    if graphic.title == title
        && graphic.orientation.as_str() == orientation.as_str()
        && graphic.style.as_str() == style.as_str()
        && graphic.cards == cards
    {
        return Ok(graphic);
    }
    if graphic.revision >= MAX_REVISIONS as i64 {
        return Err(ApiError::validation(
            "信息图已达到 50 个修订，请新建一张信息图",
        ));
    }
    graphic.title = title;
    graphic.orientation = orientation;
    graphic.style = style;
    graphic.cards = cards;
    graphic.revision += 1;
    graphic.updated_at = now();
    write_revision(&tx, &graphic, &graphic.updated_at)?;
    let changed = tx.execute(
        "UPDATE infographics SET current_revision=?1,updated_at=?2
         WHERE notebook_id=?3 AND id=?4 AND current_revision=?5",
        params![
            graphic.revision,
            graphic.updated_at,
            notebook,
            graphic_id,
            revision
        ],
    )?;
    if changed != 1 {
        return Err(revision_conflict());
    }
    store::touch(&tx, notebook)?;
    tx.commit()?;
    Ok(graphic)
}

fn current_cell(db: &Connection, notebook: &str, cell: &CellRef) -> Result<bool> {
    let Some(source_id) = cell.source_id.as_deref() else {
        return Ok(false);
    };
    Ok(db
        .prepare_cached(
            "SELECT EXISTS(SELECT 1 FROM source_cells c
         JOIN notebook_sources ns ON ns.source_id=c.source_id
         JOIN sources s ON s.id=c.source_id
         WHERE ns.notebook_id=?1 AND c.source_id=?2 AND s.status='ready'
           AND c.sheet=?3 AND c.coordinate=?4 AND c.raw_value=?5 AND c.unit IS ?6 AND c.missing=0)",
        )?
        .query_row(
            params![
                notebook,
                source_id,
                cell.sheet,
                cell.coordinate,
                cell.raw,
                cell.unit
            ],
            |row| row.get(0),
        )?)
}

pub(super) fn resolve_citation(
    db: &Connection,
    assets: &Path,
    notebook: &str,
    graphic_id: &str,
    card_id: &str,
    label: u64,
) -> Result<Value> {
    let tx = db.unchecked_transaction()?;
    let graphic = detail(&tx, notebook, graphic_id)?;
    let card = graphic
        .cards
        .iter()
        .find(|card| card.id == card_id)
        .ok_or_else(|| ApiError::missing("信息图卡片"))?;
    let citation = card
        .citations
        .iter()
        .find(|citation| citation["label"].as_u64() == Some(label))
        .ok_or_else(|| ApiError::missing("卡片引用"))?;
    let mut result = citation_resolve::resolve_snapshot(&tx, assets, notebook, citation)?;
    if let Some(cell) = card.metric.as_ref().and_then(|metric| metric.cell.as_ref())
        && cell.source_id.as_deref() == citation["source_id"].as_str()
    {
        result["cell"] = json!(cell);
        result["cell_open_current"] =
            json!(result["open_current"] == true && current_cell(&tx, notebook, cell)?);
    }
    Ok(result)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn omitted_display_value_keeps_an_override_but_null_clears_it() {
        let base = json!({"id":"card","heading":"标题","body":"文字"});
        let kept: CardEdit = serde_json::from_value(base.clone()).unwrap();
        assert!(matches!(kept.display_value, DisplayEdit::Keep));
        let mut explicit = base;
        explicit["display_value"] = Value::Null;
        let reset: CardEdit = serde_json::from_value(explicit).unwrap();
        assert!(matches!(reset.display_value, DisplayEdit::Set(None)));
    }
}
