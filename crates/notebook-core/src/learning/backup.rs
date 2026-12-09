//! Portable learning decks retain answer history and learner state.
use super::mastery_name;
use crate::{ApiError, Result, id};
use rusqlite::{Connection, OptionalExtension, Row, params};
use serde::{Deserialize, Serialize};
use serde_json::Value;
use std::collections::{HashMap, HashSet};

const CARDS_PER_DECK: usize = 3;

#[derive(Deserialize, Serialize)]
struct Deck {
    id: String,
    title: String,
    position: i64,
    created_at: String,
    updated_at: String,
    cards: Vec<Card>,
}

#[derive(Deserialize, Serialize)]
struct Card {
    id: String,
    position: i64,
    #[serde(flatten)]
    content: CardContent,
    revision: i64,
    mastery: String,
    mastery_updated_at: String,
    revisions: Vec<Revision>,
}

#[derive(Deserialize, Serialize)]
struct Revision {
    revision: i64,
    #[serde(flatten)]
    content: CardContent,
    created_at: String,
}

#[derive(Deserialize, PartialEq, Eq, Serialize)]
struct CardContent {
    prompt: String,
    answer: String,
    citation: String,
    source_id: Option<String>,
    source_version_id: Option<String>,
}

fn valid_text(value: &str, max: usize) -> bool {
    !value.trim().is_empty() && value.chars().count() <= max && !value.contains('\0')
}

impl CardContent {
    fn validate(&self) -> Result<()> {
        if !valid_text(&self.prompt, 500)
            || !valid_text(&self.answer, 2_000)
            || !valid_text(&self.citation, 2_000)
            || self
                .source_id
                .as_ref()
                .is_some_and(|value| !valid_text(value, 100))
            || self
                .source_version_id
                .as_ref()
                .is_some_and(|value| self.source_id.is_none() || !valid_text(value, 100))
        {
            return Err(ApiError::validation("备份中的学习卡内容或来源引用无效"));
        }
        Ok(())
    }

    fn row(row: &Row<'_>, first: usize) -> rusqlite::Result<Self> {
        Ok(Self {
            prompt: row.get(first)?,
            answer: row.get(first + 1)?,
            citation: row.get(first + 2)?,
            source_id: row.get(first + 3)?,
            source_version_id: row.get(first + 4)?,
        })
    }

    fn export(&mut self, db: &Connection, notebook_id: &str) -> Result<()> {
        let keep_source = match (&self.source_id, &self.source_version_id) {
            (Some(source), Some(version)) => {
                matching_version(db, notebook_id, source, &self.citation)?.as_ref() == Some(version)
            }
            _ => false,
        };
        if !keep_source {
            self.source_id = None;
        }
        self.source_version_id = None;
        Ok(())
    }

    fn remap<'a>(
        &self,
        db: &Connection,
        notebook_id: &str,
        sources: &'a HashMap<String, String>,
    ) -> Result<(Option<&'a str>, Option<String>)> {
        let Some(source) = self.source_id.as_ref().and_then(|id| sources.get(id)) else {
            return Ok((None, None));
        };
        let version = matching_version(db, notebook_id, source, &self.citation)?;
        Ok((version.as_ref().map(|_| source.as_str()), version))
    }
}

fn matching_version(
    db: &Connection,
    notebook_id: &str,
    source_id: &str,
    quote: &str,
) -> Result<Option<String>> {
    Ok(db
        .prepare_cached(
            "SELECT v.id FROM notebook_sources ns
             JOIN sources s ON s.id=ns.source_id
             JOIN source_versions v ON v.id=s.version_id AND v.source_id=s.id AND v.content_hash=s.content_hash
             WHERE ns.notebook_id=?1 AND s.id=?2 AND s.status='ready' AND instr(s.content,?3)>0",
        )?
        .query_row(params![notebook_id, source_id, quote], |row| row.get(0))
        .optional()?)
}

impl Deck {
    fn validate(&self) -> Result<()> {
        if !valid_text(&self.id, 100)
            || !valid_text(&self.title, 200)
            || !valid_text(&self.created_at, 100)
            || !valid_text(&self.updated_at, 100)
            || self.cards.len() != CARDS_PER_DECK
            || !(1..=CARDS_PER_DECK as i64).contains(&self.position)
        {
            return Err(ApiError::validation("备份中的学习卡组或学习位置无效"));
        }
        let mut positions = HashSet::new();
        for card in &self.cards {
            if !valid_text(&card.id, 100)
                || !(1..=CARDS_PER_DECK as i64).contains(&card.position)
                || !positions.insert(card.position)
                || !valid_text(&card.mastery_updated_at, 100)
            {
                return Err(ApiError::validation(
                    "备份中的学习卡编号、位置或更新时间无效",
                ));
            }
            mastery_name(&card.mastery)?;
            card.content.validate()?;
            let invalid_revision = || ApiError::validation("备份中的学习卡版本与当前内容不一致");
            let latest = card.revisions.last().ok_or_else(invalid_revision)?;
            if card.revision != latest.revision || card.content != latest.content {
                return Err(invalid_revision());
            }
            for (index, revision) in card.revisions.iter().enumerate() {
                if revision.revision != (index + 1) as i64 || !valid_text(&revision.created_at, 100)
                {
                    return Err(invalid_revision());
                }
                revision.content.validate()?;
            }
        }
        Ok(())
    }
}

fn read_revisions(db: &Connection, card_id: &str) -> Result<Vec<Revision>> {
    let mut stmt = db.prepare_cached(
        "SELECT revision,prompt,answer,citation,source_id,source_version_id,created_at
         FROM learning_card_revisions WHERE card_id=?1 ORDER BY revision",
    )?;
    let rows = stmt.query_map([card_id], |row| {
        Ok(Revision {
            revision: row.get(0)?,
            content: CardContent::row(row, 1)?,
            created_at: row.get(6)?,
        })
    })?;
    Ok(rows.collect::<rusqlite::Result<_>>()?)
}

fn read_cards(db: &Connection, deck_id: &str) -> Result<Vec<Card>> {
    let mut stmt = db.prepare_cached(
        "SELECT c.id,c.position,c.prompt,c.answer,c.citation,c.source_id,c.source_version_id,c.revision,
                COALESCE(s.mastery,'new'),COALESCE(s.updated_at,d.created_at)
         FROM learning_cards c JOIN learning_decks d ON d.id=c.deck_id
         LEFT JOIN learner_state s ON s.card_id=c.id
         WHERE d.id=?1 ORDER BY c.position",
    )?;
    let mut rows = stmt.query([deck_id])?;
    let mut cards = Vec::new();
    while let Some(row) = rows.next()? {
        let card_id: String = row.get(0)?;
        let revisions = read_revisions(db, &card_id)?;
        cards.push(Card {
            id: card_id,
            position: row.get(1)?,
            content: CardContent::row(row, 2)?,
            revision: row.get(7)?,
            mastery: row.get(8)?,
            mastery_updated_at: row.get(9)?,
            revisions,
        });
    }
    Ok(cards)
}

pub(crate) fn export_for_bundle(db: &Connection, notebook_id: &str) -> Result<Vec<Value>> {
    let mut stmt = db.prepare(
        "SELECT id,title,position,created_at,updated_at
         FROM learning_decks WHERE notebook_id=?1 ORDER BY rowid",
    )?;
    let mut rows = stmt.query([notebook_id])?;
    let mut output = Vec::new();
    while let Some(row) = rows.next()? {
        let deck_id: String = row.get(0)?;
        let mut deck = Deck {
            cards: read_cards(db, &deck_id)?,
            id: deck_id,
            title: row.get(1)?,
            position: row.get(2)?,
            created_at: row.get(3)?,
            updated_at: row.get(4)?,
        };
        deck.validate()?;
        for card in &mut deck.cards {
            card.content.export(db, notebook_id)?;
            for revision in &mut card.revisions {
                revision.content.export(db, notebook_id)?;
            }
        }
        output.push(serde_json::to_value(deck)?);
    }
    Ok(output)
}

/// The caller owns the transaction for the complete notebook restore.
pub(crate) fn import_from_bundle(
    db: &Connection,
    notebook_id: &str,
    rows: &[Value],
    sources: &HashMap<String, String>,
) -> Result<HashMap<String, String>> {
    let mut deck_ids = HashMap::new();
    let mut card_ids = HashSet::new();
    for entry in rows {
        let deck = Deck::deserialize(entry)
            .map_err(|_| ApiError::validation("备份中的学习卡组格式无效"))?;
        deck.validate()?;
        if deck_ids.contains_key(&deck.id)
            || deck
                .cards
                .iter()
                .any(|card| !card_ids.insert(card.id.clone()))
        {
            return Err(ApiError::validation("备份中存在重复的学习卡组或卡片 ID"));
        }
        let deck_id = id();
        db.execute(
            "INSERT INTO learning_decks(id,notebook_id,title,position,created_at,updated_at)
             VALUES(?1,?2,?3,?4,?5,?6)",
            params![
                deck_id,
                notebook_id,
                deck.title,
                deck.position,
                deck.created_at,
                deck.updated_at
            ],
        )?;
        for card in deck.cards {
            insert_card(db, notebook_id, &deck_id, card, sources)?;
        }
        deck_ids.insert(deck.id, deck_id);
    }
    Ok(deck_ids)
}

fn insert_card(
    db: &Connection,
    notebook_id: &str,
    deck_id: &str,
    card: Card,
    sources: &HashMap<String, String>,
) -> Result<()> {
    let card_id = id();
    let (source, version) = card.content.remap(db, notebook_id, sources)?;
    db.execute(
        "INSERT INTO learning_cards(id,deck_id,position,prompt,answer,citation,source_id,source_version_id,revision)
         VALUES(?1,?2,?3,?4,?5,?6,?7,?8,?9)",
        params![card_id, deck_id, card.position, card.content.prompt, card.content.answer,
                card.content.citation, source, version, card.revision],
    )?;
    db.execute(
        "INSERT INTO learner_state(card_id,mastery,updated_at) VALUES(?1,?2,?3)",
        params![card_id, card.mastery, card.mastery_updated_at],
    )?;
    for revision in card.revisions {
        let (source, version) = revision.content.remap(db, notebook_id, sources)?;
        db.execute(
            "INSERT INTO learning_card_revisions(card_id,revision,prompt,answer,citation,source_id,source_version_id,created_at)
             VALUES(?1,?2,?3,?4,?5,?6,?7,?8)",
            params![card_id, revision.revision, revision.content.prompt, revision.content.answer,
                    revision.content.citation, source, version, revision.created_at],
        )?;
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::store;
    use serde_json::json;

    fn portable_deck() -> Value {
        let cards: Vec<_> = [
            ("old-a", "读数 42 mM", "known"),
            ("old-a", "对照组无反应", "review"),
            ("old-b", "外部资料原句", "new"),
        ]
        .into_iter()
        .enumerate()
        .map(|(index, (source, quote, mastery))| {
            json!({
                "id": format!("card-{index}"), "position": index + 1, "prompt": "读数是什么？",
                "answer": "当前答案", "citation": quote, "source_id": source, "source_version_id": null,
                "revision": 2, "mastery": mastery, "mastery_updated_at": "learner-time",
                "revisions": [
                    {"revision":1, "prompt":"读数是什么？", "answer":"旧答案","citation":quote,
                     "source_id":source,"source_version_id":null,"created_at":"revision-one"},
                    {"revision":2, "prompt":"读数是什么？", "answer":"当前答案","citation":quote,
                     "source_id":source,"source_version_id":null,"created_at":"revision-two"},
                ]
            })
        })
        .collect();
        json!({
            "id":"deck-old","title":"学习材料","position":2,
            "created_at":"created","updated_at":"updated","cards":cards,
        })
    }

    fn notebook(db: &Connection, title: &str) -> String {
        store::create_notebook(db, title, "").unwrap()["id"]
            .as_str()
            .unwrap()
            .to_owned()
    }

    fn source(db: &mut Connection, notebook_id: &str, body: &str) -> String {
        store::insert_source(
            db,
            notebook_id,
            "资料",
            "text",
            vec![store::Page {
                page: None,
                text: body.to_owned(),
            }],
            None,
        )
        .unwrap()["id"]
            .as_str()
            .unwrap()
            .to_owned()
    }

    #[test]
    fn restores_positions_history_and_mastery_and_reconnects_only_exact_scoped_quotes() {
        let mut db = Connection::open_in_memory().unwrap();
        store::initialize(&db).unwrap();
        let book = notebook(&db, "恢复目标");
        let outside = notebook(&db, "范围外");
        let exact = source(&mut db, &book, "记录显示读数 42 mM。对照组有反应。");
        let foreign = source(&mut db, &outside, "外部资料原句");
        let current_version = store::current_versions(&db).unwrap()[&exact].clone();
        let sources = HashMap::from([
            ("old-a".to_owned(), exact.clone()),
            ("old-b".to_owned(), foreign),
        ]);
        let tx = db.transaction().unwrap();
        let mapping = import_from_bundle(&tx, &book, &[portable_deck()], &sources).unwrap();
        let restored_id = &mapping["deck-old"];
        assert_ne!(restored_id, "deck-old");
        tx.commit().unwrap();

        let restored = crate::learning::load_deck(&db, restored_id).unwrap();
        assert_eq!(restored["position"], 2);
        let cards = restored["cards"].as_array().unwrap();
        assert_eq!(
            cards
                .iter()
                .map(|c| c["mastery"].as_str().unwrap())
                .collect::<Vec<_>>(),
            ["known", "review", "new"]
        );
        for (index, card) in cards.iter().enumerate() {
            assert_ne!(card["id"], format!("card-{index}"));
            assert_eq!(card["position"], index + 1);
            let revisions = read_revisions(&db, card["id"].as_str().unwrap()).unwrap();
            assert_eq!(revisions.len(), 2);
            assert_eq!(revisions[0].content.answer, "旧答案");
            assert_eq!(revisions[1].content.answer, "当前答案");
            assert_eq!(
                revisions[0].content.citation.as_str(),
                card["citation"].as_str().unwrap()
            );
            if index == 0 {
                assert_eq!(card["source_id"], exact);
                assert_eq!(card["source_version_id"], current_version);
                assert_eq!(
                    revisions[0].content.source_version_id.as_deref(),
                    Some(current_version.as_str())
                );
            } else {
                assert!(card["source_id"].is_null());
                assert!(card["source_version_id"].is_null());
                assert!(revisions[0].content.source_id.is_none());
            }
        }
        let roundtrip = export_for_bundle(&db, &book).unwrap();
        assert_eq!(
            roundtrip[0]["cards"][0]["mastery_updated_at"],
            "learner-time"
        );
        assert_eq!(
            roundtrip[0]["cards"][0]["revisions"][0]["created_at"],
            "revision-one"
        );
        assert!(roundtrip[0]["cards"][0]["source_version_id"].is_null());
    }

    #[test]
    fn invalid_ids_versions_and_mastery_fail_the_notebook_restore() {
        let mut db = Connection::open_in_memory().unwrap();
        store::initialize(&db).unwrap();
        let book = notebook(&db, "恢复目标");
        let valid = portable_deck();
        let mut duplicate_card = valid.clone();
        duplicate_card["id"] = json!("deck-second");
        duplicate_card["cards"][0]["id"] = json!("new-card-0");
        duplicate_card["cards"][1]["id"] = json!("new-card-0");
        duplicate_card["cards"][2]["id"] = json!("new-card-2");
        let mut bad_history = valid.clone();
        bad_history["cards"][0]["revisions"][1]["answer"] = json!("不一致的当前答案");
        let mut bad_state = valid.clone();
        bad_state["cards"][2]["mastery"] = json!("unsupported");
        for invalid in [valid.clone(), duplicate_card, bad_history, bad_state] {
            let tx = db.transaction().unwrap();
            assert!(
                import_from_bundle(&tx, &book, &[valid.clone(), invalid], &HashMap::new()).is_err()
            );
            tx.rollback().unwrap();
            assert!(export_for_bundle(&db, &book).unwrap().is_empty());
        }
    }
}
