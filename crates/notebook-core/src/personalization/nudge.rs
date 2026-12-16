//! R4-T20: low-disturbance suggestions and the local weekly review.
//!
//! The product goal is that a suggestion saves time instead of adding noise.
//! Everything in this module exists to keep one promise: a suggestion appears
//! only when the learning value of showing it beats the interruption cost of
//! showing it, it always says why it exists, what it costs and how to dismiss
//! it, and a dismissal never comes back on its own.
//!
//! * **Off by default.** The document lives in the already-installed generic
//!   `app_settings` store (`nudge.v1:<notebook>`) next to the R4-T11 profile and
//!   the R4-T16 reading direction, so no migration and no new table are needed.
//!   `enabled` starts false; a net benefit that is not known means not on.
//! * **Value vs interruption.** `evaluate` scores every local candidate — the
//!   due learning state prepared by the R4-T15 selector and the R4-T19 impact
//!   dates where an artifact cites an older source version — and delivers at
//!   most one when `value - cost` clears the threshold. The cost grows with
//!   recent deliveries, snoozes and dismissals; quiet windows and caps bound the
//!   worst case: one per session, two per local day. Nothing here calls a model.
//! * **Dismissal is durable.** Dismiss, snooze and permanent disable are stored
//!   decisions, not UI state. A dismissed suggestion stays in the excluded list
//!   with its reason instead of silently reappearing; a snooze returns only
//!   after its deadline and is labelled with its history.
//! * **The weekly review is local.** `weekly` reads the same committed document
//!   and never calls a provider.
//!
//! The HTTP handlers live in `learning/projection.rs`: the learning basis is
//! private to the learning module, so the handler there builds the candidates
//! from the shared selector and hands them over; this module owns the store, the
//! scoring, the caps, the decisions and the counters.
use crate::{ApiError, Result, store};
use axum::http::StatusCode;
use chrono::{Days, NaiveDate};
use rusqlite::Connection;
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use std::collections::BTreeMap;

pub(crate) const VERSION: i64 = 1;
pub(crate) const KEY_PREFIX: &str = "nudge.v1:";
/// One non-blocking suggestion per session is the documented user contract.
pub(crate) const PER_SESSION_CAP: i64 = 1;
/// Two per local day is the worst case; the scoring usually stays below it.
pub(crate) const PER_DAY_CAP: i64 = 2;
/// After one delivery the same local day stays quiet for this long.
pub(crate) const QUIET_MS: i64 = 4 * 3_600_000;
pub(crate) const DEFAULT_SNOOZE_MS: i64 = 24 * 3_600_000;
/// A candidate must beat its interruption cost by this many points.
pub(crate) const NET_THRESHOLD: i64 = 25;
const BASE_COST: i64 = 10;
const MAX_DELIVERIES: usize = 400;
const MAX_EVENTS: usize = 2_000;
const MAX_SESSIONS: usize = 200;

fn corrupted() -> ApiError {
    ApiError::internal("建议记录损坏，原记录保留")
}

fn conflict(message: &str) -> ApiError {
    ApiError {
        status: StatusCode::CONFLICT,
        code: "conflict",
        message: message.into(),
    }
}

fn iso(ms: i64) -> String {
    chrono::DateTime::from_timestamp_millis(ms)
        .map(|time| time.to_rfc3339_opts(chrono::SecondsFormat::Millis, true))
        .unwrap_or_default()
}

/// One local candidate prepared outside this module. `value` is the learning
/// value of acting on it, `reason_code`/`reason` say why it exists, `basis_rev`
/// names the committed revision it was derived from, `action` is the UI target
/// and `reoffer_ms` is the earliest honest re-offer delay.
#[derive(Clone, Debug)]
pub(crate) struct Basis {
    pub rule: String,
    pub ref_id: String,
    pub basis_rev: String,
    pub title: String,
    pub value: i64,
    pub reason_code: String,
    pub reason: String,
    pub action: Value,
    pub reoffer_ms: i64,
    pub basis_at_ms: Option<i64>,
}

/// The explicit local day and session of one read or one claim. `day` is the
/// user's calendar date (YYYY-MM-DD), never a server guess; `session_id` is
/// absent on read-only views, which never disturb anyone.
#[derive(Clone, Debug)]
pub(crate) struct Request {
    pub day: String,
    pub day_start_ms: i64,
    pub day_end_ms: i64,
    pub tz_offset_minutes: i64,
    pub session_id: Option<String>,
    pub now_ms: i64,
}

#[derive(Clone, Debug, Default, Serialize, Deserialize)]
struct Totals {
    delivered: i64,
    dismissed: i64,
    snoozed: i64,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
struct Delivery {
    nudge_id: String,
    rule: String,
    ref_id: String,
    basis_rev: String,
    day: String,
    delivered_ms: i64,
    value: i64,
    cost: i64,
    next_ms: i64,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
struct Decision {
    decision: String,
    day: String,
    at_ms: i64,
    until_ms: Option<i64>,
    rule: String,
    ref_id: String,
    basis_rev: String,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
struct StoredEvent {
    at_ms: i64,
    day: String,
    kind: String,
    nudge_id: String,
    rule: String,
    detail: String,
}

#[derive(Clone, Debug, Default, Serialize, Deserialize)]
struct SessionState {
    delivered: i64,
    first_ms: i64,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
struct Doc {
    #[serde(default = "version")]
    version: i64,
    #[serde(default)]
    enabled: bool,
    #[serde(default)]
    totals: Totals,
    #[serde(default)]
    decisions: BTreeMap<String, Decision>,
    #[serde(default)]
    deliveries: Vec<Delivery>,
    #[serde(default)]
    sessions: BTreeMap<String, SessionState>,
    #[serde(default)]
    events: Vec<StoredEvent>,
    #[serde(default)]
    updated_at: String,
}

fn version() -> i64 {
    VERSION
}

impl Default for Doc {
    fn default() -> Self {
        Self {
            version: VERSION,
            enabled: false,
            totals: Totals::default(),
            decisions: BTreeMap::new(),
            deliveries: Vec::new(),
            sessions: BTreeMap::new(),
            events: Vec::new(),
            updated_at: String::new(),
        }
    }
}

fn load(db: &Connection, notebook_id: &str) -> Result<Doc> {
    let Some(encoded) = store::get_setting(db, &format!("{KEY_PREFIX}{notebook_id}"))? else {
        return Ok(Doc::default());
    };
    let doc: Doc = serde_json::from_str(&encoded).map_err(|_| corrupted())?;
    if doc.version > VERSION {
        return Err(corrupted());
    }
    Ok(doc)
}

fn save(tx: &Connection, notebook_id: &str, doc: &mut Doc) -> Result<()> {
    doc.version = VERSION;
    doc.updated_at = crate::now();
    store::set_setting(
        tx,
        &format!("{KEY_PREFIX}{notebook_id}"),
        &serde_json::to_string(doc)?,
    )
}

fn push_event(doc: &mut Doc, event: StoredEvent) {
    doc.events.push(event);
    if doc.events.len() > MAX_EVENTS {
        let excess = doc.events.len() - MAX_EVENTS;
        doc.events.drain(0..excess);
    }
}

fn shift_day(day: &str, days: i64) -> Option<String> {
    let date = NaiveDate::parse_from_str(day, "%Y-%m-%d").ok()?;
    let shifted = if days >= 0 {
        date.checked_add_days(Days::new(days as u64))?
    } else {
        date.checked_sub_days(Days::new((-days) as u64))?
    };
    Some(shifted.format("%Y-%m-%d").to_string())
}

/// Whole local days from `past` to `current`; `None` when either label is not a
/// date, so a damaged row can never be reinterpreted as "recent".
fn day_distance(current: &str, past: &str) -> Option<i64> {
    let current = NaiveDate::parse_from_str(current, "%Y-%m-%d").ok()?;
    let past = NaiveDate::parse_from_str(past, "%Y-%m-%d").ok()?;
    Some((current - past).num_days())
}

fn gate(code: &str, reason: String, until_ms: Option<i64>) -> Value {
    json!({"code": code, "reason": reason, "until_ms": until_ms})
}

struct Offer {
    id: String,
    basis: Basis,
    cost: i64,
    net: i64,
    cost_reasons: Vec<String>,
}

struct Evaluation {
    gates: Vec<Value>,
    excluded: Vec<Value>,
    offers: Vec<Offer>,
}

fn excluded_row(basis: &Basis, id: &str, code: &str, reason: String, cost: i64, until_ms: Option<i64>) -> Value {
    json!({
        "id": id,
        "rule": basis.rule,
        "ref": basis.ref_id,
        "code": code,
        "reason": reason,
        "value": basis.value,
        "cost": cost,
        "net": basis.value - cost,
        "until_ms": until_ms,
    })
}

/// The interruption cost of one candidate, grown by the recent history the
/// document itself can prove. The reasons are shown to the reader, so the cost
/// is never an opaque number.
fn cost_of(doc: &Doc, request: &Request, basis: &Basis) -> (i64, Vec<String>) {
    let mut cost = BASE_COST;
    let mut reasons = Vec::new();
    let recent = |day: &str| -> bool { day_distance(&request.day, day).map(|days| (0..7).contains(&days)).unwrap_or(false) };
    let deliveries_7d = doc
        .deliveries
        .iter()
        .filter(|row| row.rule == basis.rule && recent(&row.day))
        .count();
    if deliveries_7d > 0 {
        cost += 8 * deliveries_7d.min(3) as i64;
        reasons.push(format!("近 7 天已有 {deliveries_7d} 条同类提示"));
    }
    let snoozes_7d = doc
        .events
        .iter()
        .filter(|event| event.kind == "snooze" && recent(&event.day))
        .count();
    if snoozes_7d > 0 {
        cost += 6 * snoozes_7d.min(2) as i64;
        reasons.push(format!("近 7 天已延后 {snoozes_7d} 次"));
    }
    let dismissals_30d = doc
        .events
        .iter()
        .filter(|event| {
            event.kind == "dismiss"
                && day_distance(&request.day, &event.day).map(|days| (0..30).contains(&days)).unwrap_or(false)
        })
        .count();
    if dismissals_30d > 0 {
        cost += 5 * dismissals_30d.min(3) as i64;
        reasons.push(format!("近 30 天已忽略 {dismissals_30d} 条"));
    }
    (cost, reasons)
}

fn already_delivered_today(doc: &Doc, request: &Request, id: &str) -> bool {
    doc.deliveries.iter().any(|row| row.nudge_id == id && row.day == request.day)
}

fn last_delivery_of_day<'a>(doc: &'a Doc, day: &str) -> Option<&'a Delivery> {
    doc.deliveries
        .iter()
        .filter(|row| row.day == day)
        .max_by_key(|row| row.delivered_ms)
}

/// Score every candidate once: global gates first, then the per-candidate
/// filters, then `value - cost`. The eligible list is ordered by net benefit,
/// then learning value, then the stable id.
fn evaluate(doc: &Doc, request: &Request, learning: Vec<Basis>, impacts: Vec<Basis>) -> Evaluation {
    let mut gates = Vec::new();
    let day_delivered = doc.deliveries.iter().filter(|row| row.day == request.day).count() as i64;
    let session_delivered = request
        .session_id
        .as_ref()
        .and_then(|session| doc.sessions.get(session))
        .map(|session| session.delivered)
        .unwrap_or(0);
    let quiet_until = if doc.enabled {
        last_delivery_of_day(doc, &request.day)
            .filter(|row| request.now_ms - row.delivered_ms < QUIET_MS)
            .map(|row| row.delivered_ms + QUIET_MS)
    } else {
        None
    };
    let blocking = if !doc.enabled {
        Some((
            "disabled",
            "学习建议默认关闭；开启后只会在价值高于打扰成本时出现一条。".to_owned(),
            None,
        ))
    } else if session_delivered >= PER_SESSION_CAP {
        Some((
            "session_cap",
            format!("这个会话已经收到过 {session_delivered} 条建议，本次不再打扰。"),
            None,
        ))
    } else if day_delivered >= PER_DAY_CAP {
        Some((
            "daily_cap",
            format!("今天已经收到 {day_delivered} 条建议（每天最多 {PER_DAY_CAP} 条）。"),
            None,
        ))
    } else if let Some(until) = quiet_until {
        Some((
            "quiet",
            format!("上一条建议之后保持安静到 {}，避免连续打扰。", iso(until)),
            Some(until),
        ))
    } else {
        None
    };
    if let Some((code, reason, until)) = &blocking {
        gates.push(gate(code, reason.clone(), *until));
    }

    let mut excluded = Vec::new();
    let mut eligible = Vec::new();
    let mut seen = Vec::<String>::new();
    for basis in learning.into_iter().chain(impacts) {
        let id = format!("{}:{}", basis.rule, basis.ref_id);
        if seen.iter().any(|known| known == &id) {
            continue;
        }
        seen.push(id.clone());
        let (cost, cost_reasons) = cost_of(doc, request, &basis);
        // The candidate's own history comes first: a dismissed suggestion keeps
        // saying it was dismissed even on a quiet or capped day, and a global
        // gate only explains why an otherwise eligible candidate is held back.
        let mut own: Option<(&str, String, Option<i64>)> = None;
        if let Some(decision) = doc.decisions.get(&id) {
            if decision.decision == "dismiss" {
                own = Some(("dismissed", "这条建议已经被忽略，不会再自动出现。".to_owned(), None));
            } else if decision.decision == "snooze" && decision.until_ms.unwrap_or(0) > request.now_ms {
                let until = decision.until_ms;
                own = Some((
                    "snoozed",
                    format!(
                        "这条建议已延后到 {}，到期前不出现。",
                        until.map(iso).unwrap_or_default()
                    ),
                    until,
                ));
            }
        }
        if own.is_none() && already_delivered_today(doc, request, &id) {
            own = Some(("already_today", "同一条建议今天已经出现过，不再重复。".to_owned(), None));
        }
        let net = basis.value - cost;
        if own.is_none() && net < NET_THRESHOLD {
            own = Some((
                "low_net",
                format!("学习价值 {net} 不足以抵消这次的打扰成本（门槛 {NET_THRESHOLD}）。"),
                None,
            ));
        }
        if let Some((code, reason, until)) = own {
            excluded.push(excluded_row(&basis, &id, code, reason, cost, until));
            continue;
        }
        if let Some((code, reason, until)) = &blocking {
            excluded.push(excluded_row(&basis, &id, code, reason.clone(), cost, *until));
            continue;
        }
        eligible.push(Offer { id, basis, cost, net, cost_reasons });
    }
    eligible.sort_by(|one, two| {
        (two.net, two.basis.value, &one.id).cmp(&(one.net, one.basis.value, &two.id))
    });
    Evaluation { gates, excluded, offers: eligible }
}

/// R4-T19 impact dates: an artifact whose saved evidence cites a source version
/// that is no longer the live one is the "new evidence appeared" case. Only a
/// genuine version move counts; a source without version identity is not
/// guessed at.
fn impact_basis(db: &Connection, notebook_id: &str) -> Result<Vec<Basis>> {
    let mut statement = db.prepare(
        "SELECT a.id, a.title, a.current_revision_id, COUNT(DISTINCT e.source_id)
         FROM artifacts a
         JOIN artifact_evidence e ON e.revision_id=a.current_revision_id
         JOIN sources s ON s.id=e.source_id
         WHERE a.notebook_id=?1 AND a.current_revision_id IS NOT NULL
           AND e.kind='source' AND e.source_id IS NOT NULL
           AND s.version_id IS NOT NULL AND e.source_version_id IS NOT NULL
           AND e.source_version_id<>s.version_id
         GROUP BY a.id, a.title, a.current_revision_id
         ORDER BY a.updated_at DESC, a.id
         LIMIT 20",
    )?;
    let rows = statement
        .query_map([notebook_id], |row| {
            Ok((
                row.get::<_, String>(0)?,
                row.get::<_, String>(1)?,
                row.get::<_, Option<String>>(2)?,
                row.get::<_, i64>(3)?,
            ))
        })?
        .collect::<std::result::Result<Vec<_>, _>>()?;
    let mut basis = Vec::new();
    for (artifact_id, title, revision_id, drifted) in rows {
        let Some(revision_id) = revision_id else {
            continue;
        };
        basis.push(Basis {
            rule: "new_impact".into(),
            ref_id: artifact_id.clone(),
            basis_rev: revision_id.clone(),
            title: title.clone(),
            value: 80,
            reason_code: "new_evidence".into(),
            reason: format!("《{title}》引用的 {drifted} 份资料有了新版本；先看受影响的句子再决定是否重写。"),
            action: json!({
                "action": "open_artifact",
                "label": format!("核对受影响句子：{title}"),
                "artifact_id": artifact_id,
                "revision_id": revision_id,
            }),
            reoffer_ms: 7 * 24 * 3_600_000,
            basis_at_ms: None,
        });
    }
    Ok(basis)
}

fn history_of(doc: &Doc, id: &str) -> Value {
    let snoozes = doc.events.iter().filter(|event| event.nudge_id == id && event.kind == "snooze").count() as i64;
    let deliveries = doc.deliveries.iter().filter(|row| row.nudge_id == id).count() as i64;
    json!({
        "snoozes": snoozes,
        "deliveries": deliveries,
        "previously_snoozed": snoozes > 0,
    })
}

fn cost_level(cost: i64) -> &'static str {
    if cost < 30 {
        "low"
    } else if cost < 60 {
        "medium"
    } else {
        "high"
    }
}

fn compose(doc: &Doc, request: &Request, offer: &Offer, delivered_at: Option<i64>) -> Value {
    let day_delivered = doc.deliveries.iter().filter(|row| row.day == request.day).count() as i64;
    let cost_text = if offer.cost_reasons.is_empty() {
        format!("一次非阻断提示，可立即忽略；今天已打扰 {day_delivered} 次。")
    } else {
        format!(
            "一次非阻断提示，可立即忽略；{}；今天已打扰 {day_delivered} 次。",
            offer.cost_reasons.join("，")
        )
    };
    let next_ms = delivered_at.unwrap_or(request.now_ms) + offer.basis.reoffer_ms;
    let mut value = json!({
        "id": offer.id,
        "rule": offer.basis.rule,
        "ref": offer.basis.ref_id,
        "basis_rev": offer.basis.basis_rev,
        "title": offer.basis.title,
        "action": offer.basis.action,
        "reason": {"code": offer.basis.reason_code, "text": offer.basis.reason},
        "cost": {
            "level": cost_level(offer.cost),
            "score": offer.cost,
            "net": offer.net,
            "text": cost_text,
            "deliveries_today": day_delivered,
            "quiet_ms": QUIET_MS,
        },
        "dismiss": {
            "how": "忽略后这条建议不再出现；延后到期后才回来；永久关闭会停用所有建议。",
            "decisions": ["dismiss", "snooze", "disable"],
        },
        "history": history_of(doc, &offer.id),
        "basis_at_ms": offer.basis.basis_at_ms,
        "next_ms": next_ms,
    });
    if let Some(at) = delivered_at {
        value["delivered_at_ms"] = json!(at);
    }
    value
}

fn counts_between(doc: &Doc, start_day: &str, end_day_exclusive: &str) -> (i64, i64, i64, BTreeMap<String, i64>) {
    let within = |day: &str| day >= start_day && day < end_day_exclusive;
    let mut delivered = 0;
    let mut dismissed = 0;
    let mut snoozed = 0;
    let mut by_rule = BTreeMap::new();
    for event in &doc.events {
        if !within(&event.day) {
            continue;
        }
        match event.kind.as_str() {
            "delivered" => {
                delivered += 1;
                *by_rule.entry(event.rule.clone()).or_insert(0) += 1;
            }
            "dismiss" => dismissed += 1,
            "snooze" => snoozed += 1,
            _ => {}
        }
    }
    (delivered, dismissed, snoozed, by_rule)
}

fn counters_for(doc: &Doc, request: &Request) -> Value {
    let next_day = shift_day(&request.day, 1).unwrap_or_else(|| request.day.clone());
    let week_start = shift_day(&request.day, -6).unwrap_or_else(|| request.day.clone());
    let (day_delivered, day_dismissed, day_snoozed, _) = counts_between(doc, &request.day, &next_day);
    let (week_delivered, week_dismissed, week_snoozed, by_rule) = counts_between(doc, &week_start, &next_day);
    json!({
        "totals": {
            "delivered": doc.totals.delivered,
            "dismissed": doc.totals.dismissed,
            "snoozed": doc.totals.snoozed,
            "interruptions": doc.totals.delivered,
        },
        "day": {
            "day": request.day,
            "delivered": day_delivered,
            "dismissed": day_dismissed,
            "snoozed": day_snoozed,
            "interruptions": day_delivered,
        },
        "week": {
            "start": week_start,
            "end": request.day,
            "delivered": week_delivered,
            "dismissed": week_dismissed,
            "snoozed": week_snoozed,
            "interruptions": week_delivered,
            "by_rule": by_rule,
        },
    })
}

fn render(doc: &Doc, request: &Request, evaluation: Evaluation, suggestion: Option<Value>, preview: Option<Value>) -> Value {
    let gates = evaluation.gates;
    let quiet_until = gates
        .iter()
        .find(|gate| gate["code"] == "quiet")
        .and_then(|gate| gate["until_ms"].as_i64());
    json!({
        "version": VERSION,
        "enabled": doc.enabled,
        "day": request.day,
        "tz_offset_minutes": request.tz_offset_minutes,
        "day_start_ms": request.day_start_ms,
        "day_end_ms": request.day_end_ms,
        "now_ms": request.now_ms,
        "limits": {
            "per_session": PER_SESSION_CAP,
            "per_day": PER_DAY_CAP,
            "quiet_ms": QUIET_MS,
            "net_threshold": NET_THRESHOLD,
            "default_snooze_ms": DEFAULT_SNOOZE_MS,
        },
        "gates": gates,
        "quiet_until_ms": quiet_until,
        "suggestions": suggestion.map(|item| vec![item]).unwrap_or_default(),
        "preview": preview,
        "excluded": evaluation.excluded,
        "counters": counters_for(doc, request),
    })
}

/// A read-only view: it scores exactly like a claim but never records, so a
/// reader can inspect the counters (or what would appear) without disturbing
/// anyone.
pub(crate) fn view(db: &Connection, notebook_id: &str, request: &Request, learning: Vec<Basis>) -> Result<Value> {
    let doc = load(db, notebook_id)?;
    let impacts = impact_basis(db, notebook_id)?;
    let evaluation = evaluate(&doc, request, learning, impacts);
    let preview = evaluation.offers.first().map(|offer| compose(&doc, request, offer, None));
    Ok(render(&doc, request, evaluation, None, preview))
}

/// A claim: the same scoring, then at most one recorded delivery for this
/// session when a candidate earns it.
pub(crate) fn deliver(tx: &Connection, notebook_id: &str, request: &Request, learning: Vec<Basis>) -> Result<Value> {
    let mut doc = load(tx, notebook_id)?;
    let impacts = impact_basis(tx, notebook_id)?;
    let evaluation = evaluate(&doc, request, learning, impacts);
    let mut suggestion = None;
    if let Some(session) = request.session_id.clone() {
        if let Some(offer) = evaluation.offers.first() {
            let delivered_at = request.now_ms;
            doc.totals.delivered += 1;
            doc.deliveries.push(Delivery {
                nudge_id: offer.id.clone(),
                rule: offer.basis.rule.clone(),
                ref_id: offer.basis.ref_id.clone(),
                basis_rev: offer.basis.basis_rev.clone(),
                day: request.day.clone(),
                delivered_ms: delivered_at,
                value: offer.basis.value,
                cost: offer.cost,
                next_ms: delivered_at + offer.basis.reoffer_ms,
            });
            if doc.deliveries.len() > MAX_DELIVERIES {
                let excess = doc.deliveries.len() - MAX_DELIVERIES;
                doc.deliveries.drain(0..excess);
            }
            let first_ms = doc
                .sessions
                .get(&session)
                .map(|state| state.first_ms)
                .unwrap_or(delivered_at);
            let delivered = doc.sessions.get(&session).map(|state| state.delivered).unwrap_or(0) + 1;
            doc.sessions.insert(session.clone(), SessionState { delivered, first_ms });
            if doc.sessions.len() > MAX_SESSIONS {
                let oldest = doc
                    .sessions
                    .iter()
                    .min_by_key(|(_, state)| state.first_ms)
                    .map(|(key, _)| key.clone());
                if let Some(key) = oldest {
                    doc.sessions.remove(&key);
                }
            }
            push_event(
                &mut doc,
                StoredEvent {
                    at_ms: delivered_at,
                    day: request.day.clone(),
                    kind: "delivered".into(),
                    nudge_id: offer.id.clone(),
                    rule: offer.basis.rule.clone(),
                    detail: format!("value={} cost={} session={session}", offer.basis.value, offer.cost),
                },
            );
            suggestion = Some(compose(&doc, request, offer, Some(delivered_at)));
            save(tx, notebook_id, &mut doc)?;
        }
    }
    Ok(render(&doc, request, evaluation, suggestion, None))
}

/// Dismiss or snooze one delivered suggestion. A dismissed suggestion is
/// terminal: asking to dismiss or snooze it again is an explicit conflict
/// instead of a silent second count.
pub(crate) fn decide(
    tx: &Connection,
    notebook_id: &str,
    nudge_id: &str,
    decision: &str,
    until_ms: Option<i64>,
    day: &str,
    now_ms: i64,
) -> Result<Value> {
    if decision != "dismiss" && decision != "snooze" {
        return Err(ApiError::validation("决定只能是忽略或延后"));
    }
    let mut doc = load(tx, notebook_id)?;
    let Some(row) = doc.deliveries.iter().find(|row| row.nudge_id == nudge_id).cloned() else {
        return Err(ApiError::missing("建议"));
    };
    if let Some(existing) = doc.decisions.get(nudge_id) {
        if existing.decision == "dismiss" {
            return Err(conflict("这条建议已经忽略，不会再出现"));
        }
    }
    let until_ms = if decision == "snooze" {
        Some(until_ms.unwrap_or(now_ms + DEFAULT_SNOOZE_MS))
    } else {
        None
    };
    doc.decisions.insert(
        nudge_id.to_owned(),
        Decision {
            decision: decision.into(),
            day: day.into(),
            at_ms: now_ms,
            until_ms,
            rule: row.rule.clone(),
            ref_id: row.ref_id.clone(),
            basis_rev: row.basis_rev.clone(),
        },
    );
    match decision {
        "dismiss" => doc.totals.dismissed += 1,
        _ => doc.totals.snoozed += 1,
    }
    push_event(
        &mut doc,
        StoredEvent {
            at_ms: now_ms,
            day: day.into(),
            kind: decision.into(),
            nudge_id: nudge_id.to_owned(),
            rule: row.rule,
            detail: until_ms.map(|until| format!("until_ms={until}")).unwrap_or_default(),
        },
    );
    save(tx, notebook_id, &mut doc)?;
    let request = Request {
        day: day.into(),
        day_start_ms: 0,
        day_end_ms: 0,
        tz_offset_minutes: 0,
        session_id: None,
        now_ms,
    };
    Ok(json!({
        "ok": true,
        "id": nudge_id,
        "decision": decision,
        "until_ms": until_ms,
        "day": day,
        "counters": counters_for(&doc, &request),
    }))
}

/// The explicit switch. Disabling keeps every decision and counter, so turning
/// suggestions back on can never resurrect a dismissed one.
pub(crate) fn set_enabled(tx: &Connection, notebook_id: &str, enabled: bool, day: &str, now_ms: i64) -> Result<Value> {
    let mut doc = load(tx, notebook_id)?;
    doc.enabled = enabled;
    push_event(
        &mut doc,
        StoredEvent {
            at_ms: now_ms,
            day: day.into(),
            kind: if enabled { "enable".into() } else { "disable".into() },
            nudge_id: String::new(),
            rule: String::new(),
            detail: String::new(),
        },
    );
    save(tx, notebook_id, &mut doc)?;
    Ok(json!({
        "ok": true,
        "enabled": enabled,
        "note": if enabled {
            "学习建议已开启：每会话最多一条，每天最多两条，随时可以在建议卡片上忽略、延后或永久关闭。"
        } else {
            "学习建议已关闭：不会再有新的提示，已有的决定和计数保留。"
        },
    }))
}

/// The local weekly summary of suggestion activity. Day labels are the explicit
/// local calendar dates the caller passes, so the same document always produces
/// the same week.
pub(crate) fn weekly(db: &Connection, notebook_id: &str, start_day: &str, end_day_exclusive: &str) -> Result<Value> {
    let doc = load(db, notebook_id)?;
    let within = |day: &str| day >= start_day && day < end_day_exclusive;
    let mut by_day: BTreeMap<String, [i64; 3]> = BTreeMap::new();
    let mut by_rule: BTreeMap<String, i64> = BTreeMap::new();
    for event in &doc.events {
        if !within(&event.day) {
            continue;
        }
        let row = by_day.entry(event.day.clone()).or_insert([0, 0, 0]);
        match event.kind.as_str() {
            "delivered" => {
                row[0] += 1;
                *by_rule.entry(event.rule.clone()).or_insert(0) += 1;
            }
            "dismiss" => row[1] += 1,
            "snooze" => row[2] += 1,
            _ => {}
        }
    }
    let (delivered, dismissed, snoozed, by_rule) = counts_between(&doc, start_day, end_day_exclusive);
    let days = by_day
        .into_iter()
        .map(|(day, counts)| {
            json!({
                "day": day,
                "delivered": counts[0],
                "interruptions": counts[0],
                "dismissed": counts[1],
                "snoozed": counts[2],
            })
        })
        .collect::<Vec<_>>();
    Ok(json!({
        "delivered": delivered,
        "interruptions": delivered,
        "dismissed": dismissed,
        "snoozed": snoozed,
        "by_rule": by_rule,
        "by_day": days,
        "totals": {
            "delivered": doc.totals.delivered,
            "dismissed": doc.totals.dismissed,
            "snoozed": doc.totals.snoozed,
            "interruptions": doc.totals.delivered,
        },
    }))
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::store;

    fn notebook(db: &Connection) -> String {
        let book = store::create_notebook(db, "建议测试本", "").unwrap();
        book["id"].as_str().unwrap().to_owned()
    }

    fn basis(rule: &str, reference: &str, value: i64) -> Basis {
        Basis {
            rule: rule.into(),
            ref_id: reference.into(),
            basis_rev: "rev-1".into(),
            title: format!("目标 {reference}"),
            value,
            reason_code: "due".into(),
            reason: "到期复习".into(),
            action: json!({"action": "review", "label": "复习"}),
            reoffer_ms: 24 * 3_600_000,
            basis_at_ms: None,
        }
    }

    fn request(day: &str, session: Option<&str>, now_ms: i64) -> Request {
        Request {
            day: day.into(),
            day_start_ms: 0,
            day_end_ms: 0,
            tz_offset_minutes: 480,
            session_id: session.map(str::to_owned),
            now_ms,
        }
    }

    fn enabled_doc(db: &Connection, notebook_id: &str) {
        let mut doc = load(db, notebook_id).unwrap();
        doc.enabled = true;
        save(db, notebook_id, &mut doc).unwrap();
    }

    #[test]
    fn default_is_off_and_writes_nothing() {
        let db = Connection::open_in_memory().unwrap();
        store::initialize(&db).unwrap();
        let book = notebook(&db);
        let view = view(&db, &book, &request("2026-12-15", Some("s1"), 1_000), vec![basis("due_review", "a", 90)]).unwrap();
        assert_eq!(view["enabled"], false);
        assert_eq!(view["suggestions"].as_array().unwrap().len(), 0);
        assert!(view["gates"].as_array().unwrap().iter().any(|gate| gate["code"] == "disabled"));
        assert_eq!(view["counters"]["totals"]["delivered"], 0);
        assert!(store::get_setting(&db, &format!("{KEY_PREFIX}{book}")).unwrap().is_none(), "a read must not write a document");
    }

    #[test]
    fn day_math_survives_month_boundaries() {
        assert_eq!(shift_day("2026-01-31", 1).unwrap(), "2026-02-01");
        assert_eq!(shift_day("2026-03-01", -1).unwrap(), "2026-02-28");
        assert_eq!(shift_day("2026-12-31", 1).unwrap(), "2027-01-01");
        assert_eq!(day_distance("2026-12-15", "2026-12-01").unwrap(), 14);
        assert!(day_distance("not-a-day", "2026-12-01").is_none());
    }

    #[test]
    fn one_per_session_and_two_per_day_hold() {
        let db = Connection::open_in_memory().unwrap();
        store::initialize(&db).unwrap();
        let book = notebook(&db);
        enabled_doc(&db, &book);
        let learning = vec![basis("due_review", "a", 90), basis("due_review", "b", 90)];
        let first = request("2026-12-15", Some("s1"), 1_000);
        let delivered = deliver(&db, &book, &first, learning.clone()).unwrap();
        assert_eq!(delivered["suggestions"].as_array().unwrap().len(), 1);
        assert_eq!(delivered["counters"]["totals"]["delivered"], 1);
        let again = deliver(&db, &book, &first, learning.clone()).unwrap();
        assert_eq!(again["suggestions"].as_array().unwrap().len(), 0);
        assert!(again["gates"].as_array().unwrap().iter().any(|gate| gate["code"] == "session_cap"));
        let quiet = deliver(&db, &book, &request("2026-12-15", Some("s2"), 2_000), learning.clone()).unwrap();
        assert_eq!(quiet["suggestions"].as_array().unwrap().len(), 0);
        assert!(quiet["gates"].as_array().unwrap().iter().any(|gate| gate["code"] == "quiet"));

        // Move the recorded delivery out of the quiet window: the day cap then
        // allows one more, and the third read of the day is refused.
        let mut doc = load(&db, &book).unwrap();
        doc.deliveries.iter_mut().for_each(|row| row.delivered_ms -= 5 * 3_600_000);
        save(&db, &book, &mut doc).unwrap();
        let second = deliver(&db, &book, &request("2026-12-15", Some("s2"), 3_000), learning.clone()).unwrap();
        assert_eq!(second["suggestions"].as_array().unwrap().len(), 1);
        assert_eq!(second["counters"]["day"]["delivered"], 2);
        let third = deliver(&db, &book, &request("2026-12-15", Some("s3"), 4_000), learning).unwrap();
        assert_eq!(third["suggestions"].as_array().unwrap().len(), 0);
        assert!(third["gates"].as_array().unwrap().iter().any(|gate| gate["code"] == "daily_cap"));
    }

    #[test]
    fn dismissal_is_permanent_and_double_rejection_conflicts() {
        let db = Connection::open_in_memory().unwrap();
        store::initialize(&db).unwrap();
        let book = notebook(&db);
        enabled_doc(&db, &book);
        let learning = vec![basis("due_review", "a", 90)];
        let delivered = deliver(&db, &book, &request("2026-12-15", Some("s1"), 1_000), learning.clone()).unwrap();
        let id = delivered["suggestions"][0]["id"].as_str().unwrap().to_owned();
        decide(&db, &book, &id, "dismiss", None, "2026-12-15", 2_000).unwrap();
        let error = decide(&db, &book, &id, "dismiss", None, "2026-12-15", 3_000).unwrap_err();
        assert_eq!(error.status, StatusCode::CONFLICT);
        let error = decide(&db, &book, &id, "snooze", None, "2026-12-15", 4_000).unwrap_err();
        assert_eq!(error.status, StatusCode::CONFLICT);
        let tomorrow = deliver(&db, &book, &request("2026-12-16", Some("s2"), 90_000_000), learning).unwrap();
        assert_eq!(tomorrow["suggestions"].as_array().unwrap().len(), 0);
        assert!(tomorrow["excluded"].as_array().unwrap().iter().any(|row| row["id"] == id && row["code"] == "dismissed"));
        assert_eq!(tomorrow["counters"]["totals"]["dismissed"], 1);
    }

    #[test]
    fn snooze_returns_after_deadline_with_history() {
        let db = Connection::open_in_memory().unwrap();
        store::initialize(&db).unwrap();
        let book = notebook(&db);
        enabled_doc(&db, &book);
        let learning = vec![basis("due_review", "a", 90)];
        let delivered = deliver(&db, &book, &request("2026-12-15", Some("s1"), 1_000), learning.clone()).unwrap();
        let id = delivered["suggestions"][0]["id"].as_str().unwrap().to_owned();
        decide(&db, &book, &id, "snooze", Some(5_000), "2026-12-15", 2_000).unwrap();
        let waiting = deliver(&db, &book, &request("2026-12-15", Some("s2"), 3_000), learning.clone()).unwrap();
        assert!(waiting["excluded"].as_array().unwrap().iter().any(|row| row["id"] == id && row["code"] == "snoozed"));
        let returned = deliver(&db, &book, &request("2026-12-16", Some("s3"), 90_000_000), learning).unwrap();
        let item = &returned["suggestions"][0];
        assert_eq!(item["id"], id);
        assert_eq!(item["history"]["previously_snoozed"], true);
        assert_eq!(returned["counters"]["totals"]["snoozed"], 1);
    }

    #[test]
    fn weekly_counts_follow_the_local_day_labels() {
        let db = Connection::open_in_memory().unwrap();
        store::initialize(&db).unwrap();
        let book = notebook(&db);
        enabled_doc(&db, &book);
        let learning = vec![basis("due_review", "a", 90), basis("new_impact", "artifact", 80)];
        let monday = deliver(&db, &book, &request("2026-12-14", Some("s1"), 1_000), learning.clone()).unwrap();
        let tuesday = deliver(&db, &book, &request("2026-12-15", Some("s2"), 90_000_000), learning).unwrap();
        let id = tuesday["suggestions"][0]["id"].as_str().unwrap();
        decide(&db, &book, id, "dismiss", None, "2026-12-15", 90_000_001).unwrap();
        assert_eq!(monday["counters"]["totals"]["delivered"], 1);
        let week = weekly(&db, &book, "2026-12-14", "2026-12-21").unwrap();
        assert_eq!(week["delivered"], 2);
        assert_eq!(week["interruptions"], 2);
        assert_eq!(week["dismissed"], 1);
        assert_eq!(week["by_day"].as_array().unwrap().len(), 2);
        let outside = weekly(&db, &book, "2026-12-21", "2026-12-28").unwrap();
        assert_eq!(outside["delivered"], 0);
    }
}
