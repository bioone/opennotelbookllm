//! Three-card study decks. Progress lives beside the card definition, so marking
//! a card for review or closing the deck never rewrites the source version.
mod backup;
pub(crate) use backup::{export_for_bundle, import_from_bundle};
use crate::{ApiError, AppState, Result, id, now, required};
use axum::{Json, Router, extract::{Path, State}, routing::{get, post}};
use rusqlite::{Connection, OptionalExtension, params};
use serde::Deserialize;
use serde_json::{Value, json};

pub(crate) fn routes() -> Router<AppState> {
    Router::new()
        .route("/api/notebooks/{notebook_id}/learning-decks", post(create_deck))
        .route("/api/learning-decks/{id}", get(deck_detail).patch(move_position))
        .route("/api/learning-decks/{deck_id}/cards/{card_id}", axum::routing::patch(update_card))
        .route("/api/learning-cards/{id}/revisions/{revision}", get(card_revision))
}

pub(crate) fn migrate(tx: &Connection) -> Result<()> {
    tx.execute_batch(
        "CREATE TABLE IF NOT EXISTS learning_decks(
            id TEXT PRIMARY KEY,
            notebook_id TEXT NOT NULL REFERENCES notebooks(id) ON DELETE CASCADE,
            title TEXT NOT NULL,
            position INTEGER NOT NULL,
            created_at TEXT NOT NULL,
            updated_at TEXT NOT NULL
         );
         CREATE TABLE IF NOT EXISTS learning_cards(
            id TEXT PRIMARY KEY,
            deck_id TEXT NOT NULL REFERENCES learning_decks(id) ON DELETE CASCADE,
            position INTEGER NOT NULL,
            prompt TEXT NOT NULL,
            answer TEXT NOT NULL,
            citation TEXT NOT NULL,
            source_id TEXT,
            source_version_id TEXT,
            revision INTEGER NOT NULL,
            UNIQUE(deck_id, position)
         );
         CREATE TABLE IF NOT EXISTS learning_card_revisions(
            card_id TEXT NOT NULL REFERENCES learning_cards(id) ON DELETE CASCADE,
            revision INTEGER NOT NULL,
            prompt TEXT NOT NULL,
            answer TEXT NOT NULL,
            citation TEXT NOT NULL,
            source_id TEXT,
            source_version_id TEXT,
            created_at TEXT NOT NULL,
            PRIMARY KEY(card_id, revision)
         );
         CREATE TABLE IF NOT EXISTS learner_state(
            card_id TEXT PRIMARY KEY REFERENCES learning_cards(id) ON DELETE CASCADE,
            mastery TEXT NOT NULL,
            updated_at TEXT NOT NULL
         );
         UPDATE schema_meta SET version=24;",
    )?;
    Ok(())
}

pub(crate) fn list_for_notebook(db: &Connection, notebook_id: &str) -> Result<Vec<Value>> {
    let mut stmt = db.prepare(
        "SELECT d.id, d.title, d.position, d.updated_at, (SELECT COUNT(*) FROM learning_cards WHERE deck_id=d.id)
         FROM learning_decks d WHERE d.notebook_id=?1 ORDER BY d.updated_at DESC",
    )?;
    let rows = stmt.query_map([notebook_id], |row| {
        Ok(json!({
            "id": row.get::<_, String>(0)?,
            "title": row.get::<_, String>(1)?,
            "position": row.get::<_, i64>(2)?,
            "updated_at": row.get::<_, String>(3)?,
            "card_count": row.get::<_, i64>(4)?,
        }))
    })?.collect::<std::result::Result<Vec<_>, _>>()?;
    Ok(rows)
}

#[derive(Deserialize)]
struct CardInput {
    prompt: String,
    answer: String,
    citation: String,
    source_id: String,
}

#[derive(Deserialize)]
struct CreateBody {
    title: String,
    cards: Vec<CardInput>,
}

#[derive(Deserialize)]
struct PositionBody {
    position: i64,
}

#[derive(Deserialize)]
struct CardPatch {
    mastery: Option<String>,
    answer: Option<String>,
}

fn mastery_name(value: &str) -> Result<&'static str> {
    match value {
        "new" => Ok("new"),
        "review" => Ok("review"),
        "known" => Ok("known"),
        _ => Err(ApiError::validation("熟练度只能是未学习、需复习或已掌握")),
    }
}

fn bound_card(db: &Connection, notebook_id: &str, card: &CardInput) -> Result<(String, String, String, String, String)> {
    let prompt = required(&json!({"prompt": &card.prompt}), "prompt", 500)?;
    let answer = required(&json!({"answer": &card.answer}), "answer", 2_000)?;
    let citation = required(&json!({"citation": &card.citation}), "citation", 2_000)?;
    let source_id = required(&json!({"source_id": &card.source_id}), "source_id", 80)?;
    let linked: Option<(String, Option<String>)> = db.query_row(
        "SELECT s.content, s.version_id FROM sources s
         JOIN notebook_sources ns ON ns.source_id=s.id
         WHERE s.id=?1 AND ns.notebook_id=?2",
        params![source_id, notebook_id],
        |row| Ok((row.get(0)?, row.get(1)?)),
    ).optional()?;
    let Some((content, version_id)) = linked else {
        return Err(ApiError::validation("这张卡的资料不在当前笔记本"));
    };
    if !content.contains(&citation) {
        return Err(ApiError::validation("引文必须来自资料原文"));
    }
    let version_id = version_id.ok_or_else(|| ApiError::validation("资料还没有可核对的版本"))?;
    Ok((prompt, answer, citation, source_id, version_id))
}

fn load_deck(db: &Connection, deck_id: &str) -> Result<Value> {
    let (notebook_id, title, position): (String, String, i64) = db.query_row(
        "SELECT notebook_id, title, position FROM learning_decks WHERE id=?1",
        [deck_id],
        |row| Ok((row.get(0)?, row.get(1)?, row.get(2)?)),
    ).optional()?.ok_or_else(|| ApiError::missing("学习卡片"))?;
    let mut stmt = db.prepare(
        "SELECT c.id, c.position, c.prompt, c.answer, c.citation, c.source_id, c.source_version_id, c.revision, COALESCE(s.mastery, 'new')
         FROM learning_cards c LEFT JOIN learner_state s ON s.card_id=c.id
         WHERE c.deck_id=?1 ORDER BY c.position",
    )?;
    let cards = stmt.query_map([deck_id], |row| {
        Ok(json!({
            "id": row.get::<_, String>(0)?,
            "position": row.get::<_, i64>(1)?,
            "prompt": row.get::<_, String>(2)?,
            "answer": row.get::<_, String>(3)?,
            "citation": row.get::<_, String>(4)?,
            "source_id": row.get::<_, Option<String>>(5)?,
            "source_version_id": row.get::<_, Option<String>>(6)?,
            "revision": row.get::<_, i64>(7)?,
            "mastery": row.get::<_, String>(8)?,
        }))
    })?.collect::<std::result::Result<Vec<_>, _>>()?;
    Ok(json!({ "id": deck_id, "notebook_id": notebook_id, "title": title, "position": position, "cards": cards }))
}

async fn create_deck(State(state): State<AppState>, Path(notebook_id): Path<String>, Json(body): Json<CreateBody>) -> Result<Json<Value>> {
    if body.title.trim().is_empty() || body.title.chars().count() > 200 {
        return Err(ApiError::validation("卡片组需要一个不超过 200 字的标题"));
    }
    if body.cards.len() != 3 {
        return Err(ApiError::validation("一组学习卡需要正好三张"));
    }
    let detail = state.db(move |db| {
        let tx = db.transaction()?;
        let exists: bool = tx.query_row("SELECT EXISTS(SELECT 1 FROM notebooks WHERE id=?1)", [&notebook_id], |row| row.get(0))?;
        if !exists {
            return Err(ApiError::missing("笔记本"));
        }
        let deck_id = id();
        let stamp = now();
        tx.execute(
            "INSERT INTO learning_decks(id, notebook_id, title, position, created_at, updated_at) VALUES(?1,?2,?3,1,?4,?4)",
            params![deck_id, notebook_id, body.title.trim(), stamp],
        )?;
        for (index, card) in body.cards.iter().enumerate() {
            let (prompt, answer, citation, source_id, version_id) = bound_card(&tx, &notebook_id, card)?;
            let card_id = id();
            tx.execute(
                "INSERT INTO learning_cards(id, deck_id, position, prompt, answer, citation, source_id, source_version_id, revision)
                 VALUES(?1,?2,?3,?4,?5,?6,?7,?8,1)",
                params![card_id, deck_id, index as i64 + 1, prompt, answer, citation, source_id, version_id],
            )?;
            tx.execute(
                "INSERT INTO learning_card_revisions(card_id, revision, prompt, answer, citation, source_id, source_version_id, created_at)
                 VALUES(?1,1,?2,?3,?4,?5,?6,?7)",
                params![card_id, prompt, answer, citation, source_id, version_id, stamp],
            )?;
            tx.execute(
                "INSERT INTO learner_state(card_id, mastery, updated_at) VALUES(?1,'new',?2)",
                params![card_id, stamp],
            )?;
        }
        let detail = load_deck(&tx, &deck_id)?;
        tx.commit()?;
        Ok(detail)
    }).await?;
    Ok(Json(detail))
}

async fn deck_detail(State(state): State<AppState>, Path(id): Path<String>) -> Result<Json<Value>> {
    Ok(Json(state.db(move |db| load_deck(db, &id)).await?))
}

async fn move_position(State(state): State<AppState>, Path(id): Path<String>, Json(body): Json<PositionBody>) -> Result<Json<Value>> {
    let detail = state.db(move |db| {
        let tx = db.transaction()?;
        let count: i64 = tx.query_row("SELECT COUNT(*) FROM learning_cards WHERE deck_id=?1", [&id], |row| row.get(0))
            .optional()?.ok_or_else(|| ApiError::missing("学习卡片"))?;
        if count == 0 {
            return Err(ApiError::missing("学习卡片"));
        }
        if body.position < 1 || body.position > count {
            return Err(ApiError::validation("当前位置超出卡片数量"));
        }
        tx.execute("UPDATE learning_decks SET position=?1, updated_at=?2 WHERE id=?3", params![body.position, now(), id])?;
        let detail = load_deck(&tx, &id)?;
        tx.commit()?;
        Ok(detail)
    }).await?;
    Ok(Json(detail))
}

async fn update_card(
    State(state): State<AppState>,
    Path((deck_id, card_id)): Path<(String, String)>,
    Json(body): Json<CardPatch>,
) -> Result<Json<Value>> {
    if body.mastery.is_none() && body.answer.is_none() {
        return Err(ApiError::validation("请标记熟练度或修改答案"));
    }
    let mastery = body.mastery.as_deref().map(mastery_name).transpose()?.map(str::to_owned);
    let detail = state.db(move |db| {
        let tx = db.transaction()?;
        let current: Option<(String, String, String, Option<String>, Option<String>, i64)> = tx.query_row(
            "SELECT prompt, answer, citation, source_id, source_version_id, revision FROM learning_cards WHERE id=?1 AND deck_id=?2",
            params![card_id, deck_id],
            |row| Ok((row.get(0)?, row.get(1)?, row.get(2)?, row.get(3)?, row.get(4)?, row.get(5)?)),
        ).optional()?;
        let Some((prompt, answer, citation, source_id, version_id, revision)) = current else {
            return Err(ApiError::missing("学习卡片"));
        };
        if let Some(mastery) = mastery.as_deref() {
            tx.execute("UPDATE learner_state SET mastery=?1, updated_at=?2 WHERE card_id=?3", params![mastery, now(), card_id])?;
        }
        if let Some(next_answer) = body.answer.as_deref() {
            let next_answer = required(&json!({"answer": next_answer}), "answer", 2_000)?;
            if next_answer != answer {
                let revision = revision + 1;
                tx.execute(
                    "UPDATE learning_cards SET answer=?1, revision=?2 WHERE id=?3",
                    params![next_answer, revision, card_id],
                )?;
                tx.execute(
                    "INSERT INTO learning_card_revisions(card_id, revision, prompt, answer, citation, source_id, source_version_id, created_at)
                     VALUES(?1,?2,?3,?4,?5,?6,?7,?8)",
                    params![card_id, revision, prompt, next_answer, citation, source_id, version_id, now()],
                )?;
            }
        }
        tx.execute("UPDATE learning_decks SET updated_at=?1 WHERE id=?2", params![now(), deck_id])?;
        let detail = load_deck(&tx, &deck_id)?;
        tx.commit()?;
        Ok(detail)
    }).await?;
    Ok(Json(detail))
}

async fn card_revision(State(state): State<AppState>, Path((card_id, revision)): Path<(String, i64)>) -> Result<Json<Value>> {
    let detail = state.db(move |db| {
        let row: Option<(String, i64, String, String, String, Option<String>, Option<String>)> = db.query_row(
            "SELECT card_id, revision, prompt, answer, citation, source_id, source_version_id FROM learning_card_revisions WHERE card_id=?1 AND revision=?2",
            params![card_id, revision],
            |row| Ok((row.get(0)?, row.get(1)?, row.get(2)?, row.get(3)?, row.get(4)?, row.get(5)?, row.get(6)?)),
        ).optional()?;
        let Some((card_id, revision, prompt, answer, citation, source_id, source_version_id)) = row else {
            return Err(ApiError::missing("卡片版本"));
        };
        Ok(json!({
            "card_id": card_id,
            "revision": revision,
            "prompt": prompt,
            "answer": answer,
            "citation": citation,
            "source_id": source_id,
            "source_version_id": source_version_id,
        }))
    }).await?;
    Ok(Json(detail))
}
