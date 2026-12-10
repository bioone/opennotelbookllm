//! Source labels with a recorded basis (G22).
//!
//! `sources.topics` stays what it was: the fields a person typed into the
//! metadata dialog, exported in bundles and searched as free text. This module
//! adds the missing half — who said this label, when, and what happened to it
//! afterwards — without rewriting that column. The automatic path only ever
//! writes a *proposal* into its own table, so no model can quietly replace the
//! topics a person wrote.
//!
//! Three rules define the table's behaviour, and each one has a test:
//!
//! * a proposal is stored as `proposed` and nothing else;
//! * a label that already exists — manual, confirmed or dismissed — is never
//!   rewritten by a later classification, so a dismissal is final;
//! * a manual label is never duplicated or taken over by the automatic path.
use crate::{
    ApiError, AppState, Result, egress, job_steps, jobs, now, optional_text, providers, required,
    retrieval, store,
};use axum::{
    Json, Router,
    extract::{Path, State},
    routing::{get, post},
};
use rusqlite::{Connection, OptionalExtension, TransactionBehavior, params};
use serde_json::{Value, json};

/// How much of the body the decision reads. The title plus the start of the
/// text is enough to name a topic, and it keeps a whole book off the wire.
pub(crate) const BODY_CHARS: i64 = 2000;
/// One classification may propose at most this many labels. More than this is
/// a model ignoring the contract, not a source with a wide subject.
pub(crate) const MAX_TAGS: usize = 8;
/// A label is a short phrase, not a sentence.
pub(crate) const MAX_TAG_CHARS: usize = 40;
/// A single label contains none of these. One of them inside a "label" means
/// the model packed several labels into one field.
const SEPARATORS: [char; 10] = [',', '，', '、', ';', '；', '|', '\n', '\r', '\t', '\0'];

pub(crate) const USER: &str = "user";
pub(crate) const PROPOSED: &str = "proposed";
pub(crate) const CONFIRMED: &str = "confirmed";
pub(crate) const DISMISSED: &str = "dismissed";
/// The step receipt a classification leaves in the task centre.
pub(crate) const STEP_KEY: &str = "classify_tags";
const OUTPUT_BUDGET: usize = 1024;

const SYSTEM: &str = "你是资料标签助手。读用户给出的资料标题和正文开头，给出 1 到 8 个分类标签。\
每个标签是 2 到 40 个字符的单一短语，不含逗号、顿号、分号、竖线或换行，彼此不重复。\
只返回 JSON，不要解释：{\"tags\":[{\"tag\":\"标签\",\"confidence\":0.8}]}。\
confidence 是 0 到 1 之间的数字，表示这个标签与资料有多贴合；没有把握就不填。";

/// v40 → v41. A new table only: no existing row changes meaning, and an old
/// workspace keeps every source, chunk and citation it had.
pub(crate) fn migrate(db: &Connection) -> Result<()> {
    db.execute_batch(
        "CREATE TABLE IF NOT EXISTS source_tags(
            source_id TEXT NOT NULL REFERENCES sources(id) ON DELETE CASCADE,
            tag TEXT NOT NULL,
            provenance TEXT NOT NULL,
            state TEXT NOT NULL,
            confidence REAL,
            created_at TEXT NOT NULL,
            PRIMARY KEY(source_id,tag)
         );
         CREATE INDEX IF NOT EXISTS idx_source_tags_tag ON source_tags(tag,state);
         UPDATE schema_meta SET version=41;",
    )?;
    Ok(())
}

pub(crate) fn routes() -> Router<AppState> {
    Router::new()
        .route("/api/sources/{id}/tags", get(list).post(add).patch(change))
        .route("/api/sources/{id}/tags/classify", post(classify))
}

/// One label the model proposed, after validation.
#[derive(Debug, Clone, PartialEq)]
pub(crate) struct ModelTag {
    pub(crate) tag: String,
    pub(crate) confidence: Option<f64>,
}

/// The single rule for what a label may look like, shared by the manual and
/// the automatic path so a client cannot store something the other would refuse.
fn normalize_tag(raw: &str) -> std::result::Result<String, &'static str> {
    let tag = raw.trim();
    if tag.is_empty() {
        return Err("标签不能为空");
    }
    if tag.chars().count() > MAX_TAG_CHARS {
        return Err("标签超过 40 个字符");
    }
    if tag.chars().any(|ch| SEPARATORS.contains(&ch)) {
        return Err("标签不能包含逗号、顿号、分号、竖线或换行，一次一个标签");
    }
    Ok(tag.to_owned())
}

pub(crate) fn validate_tag(raw: &str) -> Result<String> {
    normalize_tag(raw).map_err(ApiError::validation)
}

fn invalid_answer(reason: &str) -> ApiError {
    ApiError::provider(format!("模型返回的标签被拒绝保存：{reason}"))
}

/// A model reply is either exactly the agreed JSON or nothing at all: a
/// half-understood answer would put wrong labels on the user's material.
pub(crate) fn parse_model_tags(raw: &str) -> Result<Vec<ModelTag>> {
    let invalid = || ApiError::provider("模型返回的标签不是约定的 JSON，已拒绝保存");
    let value: Value = serde_json::from_str(unfence(raw)).map_err(|_| invalid())?;
    let items = value.get("tags").and_then(Value::as_array).ok_or_else(invalid)?;
    if items.is_empty() || items.len() > MAX_TAGS {
        return Err(ApiError::provider(format!(
            "模型必须给出 1 到 {MAX_TAGS} 条标签，本次共 {} 条，已拒绝保存",
            items.len()
        )));
    }
    let mut tags: Vec<ModelTag> = Vec::with_capacity(items.len());
    for entry in items {
        let tag = normalize_tag(entry.get("tag").and_then(Value::as_str).unwrap_or_default())
            .map_err(invalid_answer)?;
        if tags.iter().any(|item| item.tag == tag) {
            return Err(invalid_answer("同一条标签出现了多次"));
        }
        let confidence = match entry.get("confidence") {
            None | Some(Value::Null) => None,
            Some(value) => Some(
                value
                    .as_f64()
                    .filter(|score| (0.0..=1.0).contains(score))
                    .ok_or(invalid_answer("confidence 必须是 0 到 1 之间的数字"))?,
            ),
        };
        tags.push(ModelTag { tag, confidence });
    }
    Ok(tags)
}

/// A model that fences its JSON is not wrong; a model that wraps it in prose is
/// refused, because guessing which part was the answer is not a decision here.
fn unfence(raw: &str) -> &str {
    let trim = |ch: char| ch.is_whitespace() || ch == '\u{feff}';
    let raw = raw.trim_matches(trim);
    let Some(fenced) = raw.strip_prefix("```") else {
        return raw;
    };
    let Some(inner) = fenced.strip_suffix("```") else {
        return raw;
    };
    let mut inner = inner.trim_matches(trim);
    if inner
        .get(..4)
        .is_some_and(|head| head.eq_ignore_ascii_case("json"))
    {
        inner = inner[4..].trim_matches(trim);
    }
    inner
}

const TAG_COLUMNS: &str = "tag,provenance,state,confidence,created_at FROM source_tags";

fn tag_row(row: &rusqlite::Row<'_>) -> rusqlite::Result<Value> {
    Ok(json!({
        "tag": row.get::<_, String>(0)?,
        "provenance": row.get::<_, String>(1)?,
        "state": row.get::<_, String>(2)?,
        "confidence": row.get::<_, Option<f64>>(3)?,
        "created_at": row.get::<_, String>(4)?,
    }))
}

/// Every stored label of a source, whatever its state. The library list shows
/// only the active ones; a reader of this route can see a dismissal as well.
/// Labels are grouped by state — confirmed, dismissed, proposed — and the
/// rowid tiebreak keeps the order they were added (which is the model's
/// proposal order) instead of re-ordering same-instant rows by their text.
pub(crate) fn tags(db: &Connection, source_id: &str) -> Result<Vec<Value>> {
    let mut statement = db.prepare(&format!(
        "SELECT {TAG_COLUMNS} WHERE source_id=?1 ORDER BY state,created_at,rowid"
    ))?;
    Ok(statement
        .query_map([source_id], tag_row)?
        .collect::<std::result::Result<Vec<_>, _>>()?)
}

fn one(db: &Connection, source_id: &str, tag: &str) -> Result<Value> {
    db.query_row(
        &format!("SELECT {TAG_COLUMNS} WHERE source_id=?1 AND tag=?2"),
        params![source_id, tag],
        tag_row,
    )
    .optional()?
    .ok_or_else(|| ApiError::missing("标签"))
}

/// Writes one label a person typed. Adding a label that already exists is a
/// statement about it, not a second row: the label becomes the user's own, and
/// keeps the moment it first appeared.
pub(crate) fn upsert_user(db: &Connection, source_id: &str, tag: &str) -> Result<Value> {
    db.execute(
        "INSERT INTO source_tags(source_id,tag,provenance,confidence,state,created_at)
         VALUES(?1,?2,?3,NULL,?4,?5)
         ON CONFLICT(source_id,tag) DO UPDATE SET provenance=?3,confidence=NULL,state=?4",
        params![source_id, tag, USER, CONFIRMED, now()],
    )?;
    one(db, source_id, tag)
}

/// Confirming and dismissing are the same operation with a different state, and
/// neither touches the provenance: a confirmed proposal still says who proposed it.
pub(crate) fn set_state(db: &Connection, source_id: &str, tag: &str, state: &str) -> Result<Value> {
    let changed = db.execute(
        "UPDATE source_tags SET state=?3 WHERE source_id=?1 AND tag=?2",
        params![source_id, tag, state],
    )?;
    if changed == 0 {
        return Err(ApiError::missing("标签"));
    }
    one(db, source_id, tag)
}

/// Stores one classification's proposals.
///
/// The rule is deliberately blunt: a label that already exists in any state is
/// left exactly as it is. That is what makes a dismissal permanent, keeps a
/// person's label from being rewritten or duplicated, and makes a repeated
/// classification of unchanged material a no-op instead of churn.
pub(crate) fn store_proposed(
    db: &Connection,
    source_id: &str,
    provenance: &str,
    tags: &[ModelTag],
) -> Result<usize> {
    let mut statement = db.prepare("SELECT state FROM source_tags WHERE source_id=?1 AND tag=?2")?;
    let mut insert = db.prepare(
        "INSERT INTO source_tags(source_id,tag,provenance,confidence,state,created_at)
         VALUES(?1,?2,?3,?4,?5,?6)",
    )?;
    let mut proposed = 0;
    for item in tags {
        let exists: Option<String> = statement
            .query_row(params![source_id, item.tag], |row| row.get(0))
            .optional()?;
        if exists.is_some() {
            continue;
        }
        insert.execute(params![
            source_id,
            item.tag,
            provenance,
            item.confidence,
            PROPOSED,
            now()
        ])?;
        proposed += 1;
    }
    Ok(proposed)
}

/// Attaches each listed source's active labels, so one library page can show
/// every row's basis without a request per row.
pub(crate) fn attach(db: &Connection, items: &mut [Value]) -> Result<()> {
    let mut statement = db.prepare(&format!(
        "SELECT {TAG_COLUMNS} WHERE source_id=?1 AND state<>?2 ORDER BY state,created_at,rowid"
    ))?;
    for item in items.iter_mut() {
        let Some(source_id) = item["id"].as_str().map(str::to_owned) else {
            continue;
        };
        let rows = statement
            .query_map(params![source_id, DISMISSED], tag_row)?
            .collect::<std::result::Result<Vec<_>, _>>()?;
        item["tags"] = json!(rows);
    }
    Ok(())
}

async fn list(State(state): State<AppState>, Path(source_id): Path<String>) -> Result<Json<Value>> {
    Ok(Json(
        state
            .db(move |db| {
                store::source(db, &source_id)?;
                Ok(json!({"tags": tags(db, &source_id)?}))
            })
            .await?,
    ))
}

async fn add(
    State(state): State<AppState>,
    Path(source_id): Path<String>,
    Json(body): Json<Value>,
) -> Result<Json<Value>> {
    if !body.as_object().is_some_and(|fields| {
        !fields.is_empty() && fields.keys().all(|key| key.as_str() == "tag")
    }) {
        return Err(ApiError::validation("添加标签只接受一个 tag 字段"));
    }
    let tag = validate_tag(&required(&body, "tag", MAX_TAG_CHARS * 4)?)?;
    Ok(Json(
        state
            .db(move |db| {
                let tx = db.transaction_with_behavior(TransactionBehavior::Immediate)?;
                store::source(&tx, &source_id)?;
                let stored = upsert_user(&tx, &source_id, &tag)?;
                tx.commit()?;
                Ok(stored)
            })
            .await?,
    ))
}

async fn change(
    State(state): State<AppState>,
    Path(source_id): Path<String>,
    Json(body): Json<Value>,
) -> Result<Json<Value>> {
    if !body.as_object().is_some_and(|fields| {
        !fields.is_empty() && fields.keys().all(|key| matches!(key.as_str(), "tag" | "state"))
    }) {
        return Err(ApiError::validation("只可确认、撤销或恢复一条标签的状态"));
    }
    let tag = validate_tag(&required(&body, "tag", MAX_TAG_CHARS * 4)?)?;
    let state_value = required(&body, "state", 20)?;
    if !matches!(state_value.as_str(), PROPOSED | CONFIRMED | DISMISSED) {
        return Err(ApiError::validation(
            "标签状态只接受 proposed、confirmed 或 dismissed",
        ));
    }
    Ok(Json(
        state
            .db(move |db| {
                let tx = db.transaction_with_behavior(TransactionBehavior::Immediate)?;
                store::source(&tx, &source_id)?;
                let stored = set_state(&tx, &source_id, &tag, &state_value)?;
                tx.commit()?;
                Ok(stored)
            })
            .await?,
    ))
}

/// The title and the start of the body are the user's material, so this is the
/// decision that has to be taken before the request is built — and the reason a
/// remote destination under the default policy produces an error, not a request.
pub(crate) async fn check_destination(
    state: &AppState,
    provider: &providers::ProviderSnapshot,
) -> Result<()> {
    let destination = provider["base_url"]
        .as_str()
        .unwrap_or_default()
        .to_owned();
    state
        .db_read(move |db| {
            egress::check_egress(db, egress::Channel::Classification, &destination)
        })
        .await
        .map(|_| ())
}

/// The exact text one classification reads: the title plus the start of the body.
pub(crate) fn prompt_input(db: &Connection, source_id: &str) -> Result<String> {
    let (title, body): (String, String) = db
        .query_row(
            "SELECT title,substr(content,1,?2) FROM sources WHERE id=?1 AND status='ready'",
            params![source_id, BODY_CHARS],
            |row| Ok((row.get(0)?, row.get(1)?)),
        )
        .optional()?
        .ok_or_else(|| ApiError::missing("可用资料"))?;
    if body.trim().is_empty() {
        return Err(ApiError::validation("这份资料没有可用于分类的正文"));
    }
    Ok(format!("资料标题：{title}\n资料正文开头：\n{body}"))
}

async fn classify(
    State(state): State<AppState>,
    Path(source_id): Path<String>,
    Json(body): Json<Value>,
) -> Result<(axum::http::StatusCode, Json<Value>)> {
    if !body
        .as_object()
        .is_some_and(|fields| fields.keys().all(|key| key.as_str() == "provider_id"))
    {
        return Err(ApiError::validation("自动分类只接受可选的 provider_id"));
    }
    let provider_id = optional_text(&body, "provider_id", 100)?;
    jobs::submit_classify(state, source_id, provider_id).await
}

/// Runs one classification. Called by the job runner after admission, so the
/// receipt, its phases and its step exist before any model is contacted.
pub(crate) async fn run(
    state: &AppState,
    ticket: &jobs::Ticket,
    source_id: &str,
    provider: &providers::ProviderSnapshot,
) -> Result<()> {
    let pending = ticket.clone();
    let source = source_id.to_owned();
    let input = state
        .db(move |db| {
            if !pending.check(db, "running")? {
                return Ok(None);
            }
            prompt_input(db, &source).map(Some)
        })
        .await?;
    let Some(input) = input else { return Ok(()) };
    if !ticket.phase(state, "provider", 0, 1).await? {
        return Ok(());
    }
    // The title and the start of the body are the user's material, so the
    // decision is taken before the request exists. A remote destination under
    // the default policy produces this error and no request at all.
    check_destination(state, provider).await?;
    let digest = retrieval::hash(&input);
    let step = {
        let job_id = ticket.id.clone();
        let key = STEP_KEY.to_owned();
        state
            .db(move |db| {
                job_steps::begin_step(
                    db,
                    &job_id,
                    &key,
                    job_steps::StepKind::RemoteUnknown,
                    &digest,
                    None,
                )
            })
            .await?
    };
    let messages = [json!({"role":"user","content":input})];
    let answer = match providers::source_chat(state, provider, SYSTEM, &messages, OUTPUT_BUDGET)
        .await
    {
        Ok((content, _)) => content,
        Err(error) => {
            if let Some(step) = step {
                let job_id = ticket.id.clone();
                let key = STEP_KEY.to_owned();
                let message = error.message.clone();
                let _ = state
                    .db(move |db| job_steps::fail_step(db, &step, &job_id, &key, &message))
                    .await;
            }
            return Err(error);
        }
    };
    let tags = match parse_model_tags(&answer) {
        Ok(tags) => tags,
        Err(error) => {
            if let Some(step) = step {
                let job_id = ticket.id.clone();
                let key = STEP_KEY.to_owned();
                let message = error.message.clone();
                let _ = state
                    .db(move |db| job_steps::fail_step(db, &step, &job_id, &key, &message))
                    .await;
            }
            return Err(error);
        }
    };
    if let Some(step) = step {
        let job_id = ticket.id.clone();
        let key = STEP_KEY.to_owned();
        let count = tags.len();
        let _ = state
            .db(move |db| {
                job_steps::complete_step(db, &step, &job_id, &key, &json!({"tags": count}))
            })
            .await;
    }
    if !ticket.phase(state, "publish", 1, 1).await? {
        return Ok(());
    }
    // The provenance names the connection and the model that actually decided,
    // so a basis shown later is a fact rather than a guess.
    let provenance = format!(
        "auto:{}:{}",
        provider["id"].as_str().unwrap_or_default(),
        provider["chat_model"].as_str().unwrap_or_default()
    );
    let source = source_id.to_owned();
    ticket
        .publish(state, move |db| {
            let proposed = store_proposed(db, &source, &provenance, &tags)?;
            Ok(Some(json!({"proposed": proposed})))
        })
        .await
}

// The rules above, exercised without HTTP: what a label may be, which proposals
// may be stored, and what an older workspace keeps when the table appears.
#[cfg(test)]
mod tests {
    use super::*;

    fn database() -> Connection {
        let db = Connection::open_in_memory().unwrap();
        store::initialize(&db).unwrap();
        db
    }

    fn source(db: &mut Connection) -> String {
        let notebook = store::create_notebook(db, "标签测试", "").unwrap();
        let source = store::insert_source(
            db,
            notebook["id"].as_str().unwrap(),
            "抗体设计资料",
            "text",
            vec![store::Page {
                page: None,
                text: "抗体从头设计需要结构生成、序列设计与实验验证。".into(),
            }],
            None,
        )
        .unwrap();
        source["id"].as_str().unwrap().to_owned()
    }

    fn model_tags(raw: &str) -> Vec<ModelTag> {
        parse_model_tags(raw).unwrap()
    }

    fn row<'a>(rows: &'a [Value], tag: &str) -> &'a Value {
        rows.iter().find(|row| row["tag"] == tag).expect(tag)
    }

    #[test]
    fn a_label_is_one_short_phrase_and_nothing_else() {
        assert_eq!(validate_tag("  抗体设计  ").unwrap(), "抗体设计");
        for invalid in ["", "   ", "\0", "结构设计,实验验证", "实验；验证", "甲、乙", "甲|乙", "一\n二"] {
            assert!(
                validate_tag(invalid).is_err(),
                "{invalid:?} must not be storable as one label"
            );
        }
        let long = "标".repeat(MAX_TAG_CHARS + 1);
        assert!(validate_tag(&long).is_err());
        let longest = "标".repeat(MAX_TAG_CHARS);
        assert_eq!(validate_tag(&longest).unwrap(), longest);
    }

    #[test]
    fn a_model_answer_is_taken_whole_or_refused_whole() {
        let accepted = model_tags(r#"{"tags":[{"tag":"抗体设计","confidence":0.82},{"tag":"实验验证"}]}"#);
        assert_eq!(
            accepted,
            vec![
                ModelTag { tag: "抗体设计".into(), confidence: Some(0.82) },
                ModelTag { tag: "实验验证".into(), confidence: None },
            ]
        );
        // A fenced answer is still the agreed JSON; prose around it is not.
        assert_eq!(
            model_tags("```json\n{\"tags\":[{\"tag\":\"抗体设计\"}]}\n```"),
            vec![ModelTag { tag: "抗体设计".into(), confidence: None }]
        );
        for refused in [
            // over-long
            format!(r#"{{"tags":[{{"tag":"{}"}}]}}"#, "标".repeat(MAX_TAG_CHARS + 1)),
            // separators: several labels squeezed into one field
            r#"{"tags":[{"tag":"结构设计,实验验证"}]}"#.to_owned(),
            // duplicated label
            r#"{"tags":[{"tag":"抗体设计"},{"tag":" 抗体设计 "}]}"#.to_owned(),
            // not the agreed shape at all
            r#"["抗体设计"]"#.to_owned(),
            r#"{"tags":"抗体设计"}"#.to_owned(),
            r#"{"tags":[]}"#.to_owned(),
            r#"{"tags":[{"confidence":0.9}]}"#.to_owned(),
            r#"{"tags":[{"tag":"抗体设计","confidence":"高"}]}"#.to_owned(),
            r#"{"tags":[{"tag":"抗体设计","confidence":1.4}]}"#.to_owned(),
            format!(
                r#"{{"tags":[{}]}}"#,
                (0..=MAX_TAGS)
                    .map(|n| format!(r#"{{"tag":"标签{n}"}}"#))
                    .collect::<Vec<_>>()
                    .join(",")
            ),
            "抗体设计，实验验证".to_owned(),
        ] {
            assert!(parse_model_tags(&refused).is_err(), "{refused} must be refused");
        }
    }

    #[test]
    fn a_proposal_never_overwrites_an_existing_label_in_any_state() {
        let mut db = database();
        let id = source(&mut db);
        let provenance = "auto:provider-1:fixture-chat";
        upsert_user(&db, &id, "人工标签").unwrap();

        // A person's label is neither rewritten nor duplicated by the automatic path.
        let proposed = store_proposed(
            &db,
            &id,
            provenance,
            &model_tags(r#"{"tags":[{"tag":"人工标签","confidence":0.95},{"tag":"抗体设计","confidence":0.88}]}"#),
        )
        .unwrap();
        assert_eq!(proposed, 1, "only the unknown label becomes a proposal");
        let stored = tags(&db, &id).unwrap();
        assert_eq!(stored.len(), 2);
        assert_eq!(
            (row(&stored, "人工标签")["provenance"].clone(), row(&stored, "人工标签")["state"].clone()),
            (json!(USER), json!("confirmed"))
        );
        assert_eq!(row(&stored, "人工标签")["confidence"], Value::Null);
        assert_eq!(row(&stored, "抗体设计")["provenance"], provenance);
        assert_eq!(row(&stored, "抗体设计")["state"], PROPOSED);
        assert_eq!(row(&stored, "抗体设计")["confidence"], 0.88);

        // Confirming moves the state and keeps the basis, so the library can
        // still say who proposed it.
        assert_eq!(set_state(&db, &id, "抗体设计", "confirmed").unwrap()["state"], "confirmed");
        assert_eq!(row(&tags(&db, &id).unwrap(), "抗体设计")["provenance"], provenance);
        // Dismissing a person's label takes it off the source without deleting it.
        assert_eq!(set_state(&db, &id, "人工标签", DISMISSED).unwrap()["state"], DISMISSED);

        // Repeating a classification of unchanged material changes nothing: the
        // confirmed label is not sent back to proposed, and the dismissed one
        // does not come back.
        assert_eq!(
            store_proposed(
                &db,
                &id,
                provenance,
                &model_tags(r#"{"tags":[{"tag":"抗体设计"},{"tag":"人工标签"},{"tag":"新主题"}]}"#)
            )
            .unwrap(),
            1
        );
        let after = tags(&db, &id).unwrap();
        assert_eq!(after.len(), 3, "no label is stored twice");
        assert_eq!(row(&after, "抗体设计")["state"], "confirmed");
        assert_eq!(row(&after, "人工标签")["state"], DISMISSED);
        assert_eq!(row(&after, "新主题")["state"], PROPOSED);
        assert_eq!(set_state(&db, &id, "不存在", "confirmed").unwrap_err().code, "not_found");
    }

    #[test]
    fn the_library_page_shows_active_labels_and_hides_dismissed_ones() {
        let mut db = database();
        let id = source(&mut db);
        upsert_user(&db, &id, "人工标签").unwrap();
        store_proposed(&db, &id, "auto:p:m", &model_tags(r#"{"tags":[{"tag":"抗体设计"}]}"#)).unwrap();
        store_proposed(&db, &id, "auto:p:m", &model_tags(r#"{"tags":[{"tag":"已撤销"}]}"#)).unwrap();
        set_state(&db, &id, "已撤销", DISMISSED).unwrap();

        let mut items = vec![store::source(&db, &id).unwrap()];
        attach(&db, &mut items).unwrap();
        let shown: Vec<&str> = items[0]["tags"]
            .as_array()
            .unwrap()
            .iter()
            .map(|row| row["tag"].as_str().unwrap())
            .collect();
        assert_eq!(shown, vec!["人工标签", "抗体设计"]);
        assert_eq!(tags(&db, &id).unwrap().len(), 3, "the dismissal is still readable");
    }

    #[test]
    fn a_workspace_recorded_as_v40_opens_at_the_current_schema_with_every_source_kept() {
        let mut db = database();
        let id = source(&mut db);
        upsert_user(&db, &id, "既有标签").unwrap();
        db.execute_batch("DROP TABLE source_tags; UPDATE schema_meta SET version=40;").unwrap();

        // The upgrade adds a place for labels; it does not invent any, and the
        // material an older workspace already holds is untouched.
        store::initialize(&db).unwrap();
        store::initialize(&db).unwrap();
        let version: i64 = db
            .query_row("SELECT version FROM schema_meta", [], |row| row.get(0))
            .unwrap();
        assert_eq!(version, 44);
        let detail = store::source_detail(&db, &id).unwrap();
        assert_eq!(detail["source"]["title"], "抗体设计资料");
        assert_eq!(detail["source"]["topics"], json!([]), "the hand-edited column keeps its meaning");
        assert_eq!(tags(&db, &id).unwrap(), Vec::<Value>::new());
        assert_eq!(upsert_user(&db, &id, "既有标签").unwrap()["state"], "confirmed");
    }

    #[test]
    fn the_classification_reads_the_title_and_the_start_of_the_body_only() -> Result<()> {
        let mut db = database();
        let id = source(&mut db);
        db.execute(
            "UPDATE sources SET content=?2 WHERE id=?1",
            params![id, format!("{}{}", "前段文字。".repeat(600), "尾部标记")],
        )?;
        let input = prompt_input(&db, &id)?;
        assert!(input.starts_with("资料标题：抗体设计资料\n"));
        assert!(input.contains("前段文字。"));
        assert!(!input.contains("尾部标记"), "the tail of a body must not be sent");
        assert!(input.chars().count() < BODY_CHARS as usize + 40);

        db.execute("UPDATE sources SET content='' WHERE id=?1", [&id])?;
        assert_eq!(prompt_input(&db, &id).unwrap_err().code, "validation");
        Ok(())
    }
}
