//! Minimal personalization repository for R4-T11.
//!
//! This module owns the bookkeeping that makes a stored preference explainable
//! and correctable: the scope and its epoch, the explicit events (signals) that
//! justify an item, the per-item state, the dependency edges between items, the
//! restore generation and the revocation ledger. It deliberately stores no
//! preference text: the entry stays in the existing `memory.v1:<notebook>`
//! document, so there is exactly one copy of what may be sent, and everything
//! here lives in the already-installed generic `app_settings` store. No schema
//! change and no new table are needed.
//!
//! Two reads exist on purpose:
//!
//! * `resolve` is the read-only projection used by every GET. It explains an
//!   item a legacy document never bookkept (origin `legacy`) without writing.
//! * `bookkeep` is the single write path: it seeds those missing states, derives
//!   slot conflicts and removes states for entries that no longer exist. Only an
//!   explicit user action calls it, so opening an old workspace never rewrites
//!   it.
//!
//! `revoke.rs` builds the single injection guard on top of `resolve`; this
//! module only says what the state is, never whether it may be sent.
use crate::{ApiError, Result, id, now, store};
use rusqlite::Connection;
use serde::{Deserialize, Serialize};
use std::collections::{BTreeMap, BTreeSet, VecDeque};

pub(crate) const KEY_PREFIX: &str = "personalization.v1:";
pub(crate) const REVOKED_PREFIX: &str = "personalization.revoked.v1:";
/// A global marker that this workspace was installed from a backup archive.
pub(crate) const RESTORE_KEY: &str = "personalization.restore.v1";
pub(crate) const VERSION: i64 = 1;
/// Older tombstones are dropped past this many revocations. A tombstone is a
/// random UUID, never text or a low-entropy hash.
const REVOKED_LIMIT: usize = 4096;
/// Signals are minimal facts about actions; past this many the oldest go.
const SIGNAL_LIMIT: usize = 2000;
const MAX_SLOT: usize = 500;
const MAX_LABEL: usize = 40;
const FACETS: [&str; 7] = [
    "background",
    "experience",
    "interest",
    "goal",
    "reading",
    "writing",
    "project",
];
const AUDIENCES: [&str; 3] = ["self", "group", "decision"];
pub(crate) const SIGNAL_KINDS: [&str; 8] = [
    "declare",
    "choose",
    "edit",
    "reject",
    "sample",
    "checkpoint",
    "correct",
    "confirm",
];
const ACTORS: [&str; 3] = ["self", "mixed", "unknown"];

pub(crate) const STATE_ACTIVE: &str = "active";
pub(crate) const STATE_DISPUTED: &str = "disputed";
pub(crate) const STATE_ISOLATED: &str = "isolated";
pub(crate) const STATE_RESTORED: &str = "restored";
pub(crate) const STATE_SUPERSEDED: &str = "superseded";
pub(crate) const REASON_CONFLICT: &str = "conflict";
pub(crate) const REASON_BASIS_REVOKED: &str = "basis_revoked";
pub(crate) const REASON_RESTORE_UNVERIFIED: &str = "restore_unverified";
pub(crate) const REASON_DUPLICATE: &str = "duplicate";

fn corrupted() -> ApiError {
    ApiError::internal("个性化记录损坏，原记录保留")
}

pub(crate) fn millis() -> i64 {
    chrono::Utc::now().timestamp_millis()
}

/// The normalized identity of one preference: a facet, one slot, the audience,
/// the genre and the language. Two values share a slot only when all five
/// fields agree, so opposite genres keep their own rules.
#[derive(Clone, Debug, PartialEq, Eq, PartialOrd, Ord, Serialize, Deserialize)]
pub(crate) struct Key {
    pub facet: String,
    pub slot: String,
    pub audience: String,
    pub genre: String,
    pub language: String,
}

/// The optional key fields one request may carry. Every field has a
/// deterministic default, so a legacy entry keeps a stable key.
#[derive(Clone, Copy, Default)]
pub(crate) struct KeyHints<'a> {
    pub facet: Option<&'a str>,
    pub slot: Option<&'a str>,
    pub audience: Option<&'a str>,
    pub genre: Option<&'a str>,
    pub language: Option<&'a str>,
}

fn label(value: &str, field: &str) -> Result<String> {
    let value = value.trim();
    if value.is_empty() || value.chars().count() > MAX_LABEL || value.contains('\0') {
        return Err(ApiError::validation(format!(
            "{field} 不能为空、包含空字符或超过 {MAX_LABEL} 个字符"
        )));
    }
    Ok(value.to_owned())
}

fn default_facet(kind: &str) -> &'static str {
    match kind {
        "preference" => "writing",
        "goal" => "goal",
        _ => "background",
    }
}

/// Whitespace-collapsed, case-folded text. It is the default slot, never sent.
pub(crate) fn normalize(text: &str) -> String {
    text.split_whitespace().collect::<Vec<_>>().join(" ").to_lowercase()
}

pub(crate) fn key_of(kind: &str, text: &str, hints: KeyHints<'_>) -> Result<Key> {
    let facet = match hints.facet.map(str::trim).filter(|value| !value.is_empty()) {
        Some(value) if FACETS.contains(&value) => value.to_owned(),
        Some(_) => {
            return Err(ApiError::validation(format!(
                "facet 必须是 {} 之一",
                FACETS.join("、")
            )));
        }
        None => default_facet(kind).to_owned(),
    };
    let slot = match hints.slot.map(str::trim).filter(|value| !value.is_empty()) {
        Some(value) => {
            if value.chars().count() > MAX_SLOT || value.contains('\0') {
                return Err(ApiError::validation(format!(
                    "slot 不能为空、包含空字符或超过 {MAX_SLOT} 个字符"
                )));
            }
            value.to_owned()
        }
        None => normalize(text),
    };
    let audience = match hints.audience.map(str::trim).filter(|value| !value.is_empty()) {
        Some(value) if AUDIENCES.contains(&value) => value.to_owned(),
        Some(_) => {
            return Err(ApiError::validation(format!(
                "audience 必须是 {} 之一",
                AUDIENCES.join("、")
            )));
        }
        None => "self".to_owned(),
    };
    let genre = match hints.genre.map(str::trim).filter(|value| !value.is_empty()) {
        Some(value) => label(value, "genre")?,
        None => "general".to_owned(),
    };
    let language = match hints.language.map(str::trim).filter(|value| !value.is_empty()) {
        Some(value) => label(value, "language")?,
        None => "und".to_owned(),
    };
    Ok(Key {
        facet,
        slot,
        audience,
        genre,
        language,
    })
}

/// One entry as this module sees it. Only the fields the key depends on and the
/// provenance are needed; the text is borrowed, never stored here.
pub(crate) struct Item<'a> {
    pub id: &'a str,
    pub kind: &'a str,
    pub text: &'a str,
    pub provenance: &'a str,
    pub hints: KeyHints<'a>,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
pub(crate) struct Signal {
    pub id: String,
    pub event_key: String,
    pub kind: String,
    pub actor: String,
    pub purpose: String,
    pub occurred_ms: i64,
    #[serde(default)]
    pub object_ref: Option<String>,
}

pub(crate) struct SignalSpec<'a> {
    pub kind: &'a str,
    pub actor: &'a str,
    pub purpose: &'a str,
    pub event_key: Option<&'a str>,
    pub object_ref: Option<&'a str>,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
pub(crate) struct EntryState {
    pub state: String,
    #[serde(default)]
    pub reason: Option<String>,
    pub origin: String,
    #[serde(default)]
    pub approved_ms: Option<i64>,
    #[serde(default)]
    pub basis: Vec<String>,
    #[serde(default)]
    pub revision: i64,
    /// Set by one explicit user act (add, re-declaration or `confirmed`). A
    /// confirmed item may override the ancestor walk: revocation stops
    /// automatic use, an explicit correction is the user's decision.
    #[serde(default)]
    pub confirmed: bool,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
pub(crate) struct Edge {
    pub object_id: String,
    pub parent_id: String,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
pub(crate) struct Scope {
    #[serde(default)]
    pub epoch: i64,
    #[serde(default = "yes")]
    pub write_ok: bool,
    #[serde(default = "yes")]
    pub remote_ok: bool,
    #[serde(default)]
    pub updated_at: String,
}

fn yes() -> bool {
    true
}

impl Default for Scope {
    fn default() -> Self {
        Self {
            epoch: 0,
            write_ok: true,
            remote_ok: true,
            updated_at: String::new(),
        }
    }
}

/// The restore generation of one notebook: which backup installed it, when,
/// and whether the user has explicitly accepted the restored history.
#[derive(Clone, Debug, Serialize, Deserialize)]
pub(crate) struct Restore {
    pub marker: String,
    pub at_ms: i64,
    #[serde(default)]
    pub acknowledged_at: Option<String>,
    #[serde(default)]
    pub sealed_entries: usize,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
pub(crate) struct Doc {
    #[serde(default = "version")]
    pub version: i64,
    #[serde(default)]
    pub scope: Scope,
    #[serde(default)]
    pub signals: Vec<Signal>,
    #[serde(default)]
    pub states: BTreeMap<String, EntryState>,
    #[serde(default)]
    pub deps: Vec<Edge>,
    #[serde(default)]
    pub restore: Option<Restore>,
    #[serde(default)]
    pub updated_at: String,
}

fn version() -> i64 {
    VERSION
}

impl Default for Doc {
    fn default() -> Self {
        Self {
            version: VERSION,
            scope: Scope::default(),
            signals: Vec::new(),
            states: BTreeMap::new(),
            deps: Vec::new(),
            restore: None,
            updated_at: String::new(),
        }
    }
}

/// The read-only projection of one entry. `state` is `active`, `isolated`,
/// `restored`, `disputed` or `superseded`; `reason` is the machine-readable
/// explanation for anything that is not active.
#[derive(Clone, Debug)]
pub(crate) struct Resolved {
    pub state: String,
    pub reason: Option<String>,
    pub origin: String,
    pub approved_ms: Option<i64>,
    pub basis: Vec<String>,
    pub key: Key,
    pub confirmed: bool,
}

fn reason_of(state: &str) -> Option<String> {
    match state {
        STATE_ISOLATED => Some(REASON_BASIS_REVOKED.into()),
        STATE_RESTORED => Some(REASON_RESTORE_UNVERIFIED.into()),
        STATE_DISPUTED => Some(REASON_CONFLICT.into()),
        STATE_SUPERSEDED => Some(REASON_DUPLICATE.into()),
        _ => None,
    }
}

pub(crate) fn load(db: &Connection, notebook_id: &str) -> Result<Doc> {
    let Some(encoded) = store::get_setting(db, &format!("{KEY_PREFIX}{notebook_id}"))? else {
        return Ok(Doc::default());
    };
    let mut doc: Doc = serde_json::from_str(&encoded).map_err(|_| corrupted())?;
    if doc.version > VERSION {
        return Err(corrupted());
    }
    doc.version = VERSION;
    Ok(doc)
}

pub(crate) fn save(tx: &Connection, notebook_id: &str, doc: &mut Doc) -> Result<()> {
    doc.version = VERSION;
    doc.scope.updated_at = now();
    doc.updated_at = now();
    store::set_setting(
        tx,
        &format!("{KEY_PREFIX}{notebook_id}"),
        &serde_json::to_string(doc)?,
    )
}

fn seed(state: &str) -> EntryState {
    EntryState {
        state: state.into(),
        reason: None,
        origin: "legacy".into(),
        approved_ms: None,
        basis: Vec::new(),
        revision: 0,
        confirmed: false,
    }
}

/// The state an item gets when the bookkeeping never saw it: a row the user
/// typed is explained as `legacy` (no recorded confirmation), a row derived
/// from a source as `derived`. Neither is presented as a new declaration.
fn seed_for(item: &Item<'_>) -> EntryState {
    let mut state = seed(STATE_ACTIVE);
    if item.provenance != "user_entered" {
        state.origin = "derived".into();
    }
    state
}

/// Project every item, deriving disputes and duplicates from the current slot
/// groups. Persisted `isolated` and `restored` win: only an explicit user act
/// clears them. This never writes.
pub(crate) fn resolve(doc: &Doc, items: &[Item<'_>]) -> Result<BTreeMap<String, Resolved>> {
    let mut resolved: BTreeMap<String, Resolved> = BTreeMap::new();
    let mut groups: BTreeMap<Key, Vec<(String, String)>> = BTreeMap::new();
    for item in items {
        let key = key_of(item.kind, item.text, item.hints)?;
        let stored = doc
            .states
            .get(item.id)
            .cloned()
            .unwrap_or_else(|| seed_for(item));
        // Conflicts and duplicates are derived from the live slot groups on
        // every read; only isolation and the restore seal are stored states.
        // This is what lets a correction clear a dispute by itself.
        let state = match stored.state.as_str() {
            STATE_ISOLATED | STATE_RESTORED => stored.state.clone(),
            _ => STATE_ACTIVE.into(),
        };
        groups
            .entry(key.clone())
            .or_default()
            .push((item.id.to_owned(), normalize(item.text)));
        resolved.insert(
            item.id.to_owned(),
            Resolved {
                reason: reason_of(&state),
                state,
                origin: stored.origin,
                approved_ms: stored.approved_ms,
                basis: stored.basis,
                key,
                confirmed: stored.confirmed,
            },
        );
    }
    for group in groups.values_mut() {
        let mut values = BTreeSet::new();
        let mut active = Vec::new();
        for (id, value) in group.iter() {
            values.insert(value.clone());
            if resolved
                .get(id)
                .is_some_and(|entry| entry.state == STATE_ACTIVE)
            {
                active.push(id.clone());
            }
        }
        if active.len() < 2 {
            continue;
        }
        if values.len() > 1 {
            // Same slot, contradictory values: both stay visible as disputed
            // and neither is injectable.
            for id in active {
                if let Some(entry) = resolved.get_mut(&id) {
                    entry.state = STATE_DISPUTED.into();
                    entry.reason = Some(REASON_CONFLICT.into());
                }
            }
        } else {
            // One slot, one value, more than one row: the first stays active,
            // the rest are duplicates.
            for id in active.into_iter().skip(1) {
                if let Some(entry) = resolved.get_mut(&id) {
                    entry.state = STATE_SUPERSEDED.into();
                    entry.reason = Some(REASON_DUPLICATE.into());
                }
            }
        }
    }
    Ok(resolved)
}

/// The single write path: seed missing states as `legacy`, drop states for rows
/// that no longer exist, keep only live edges and persist the derived conflicts.
/// Callers own the transaction and call `save` once.
pub(crate) fn bookkeep(
    doc: &mut Doc,
    items: &[Item<'_>],
) -> Result<BTreeMap<String, Resolved>> {
    let live: BTreeSet<&str> = items.iter().map(|item| item.id).collect();
    for item in items {
        doc.states
            .entry(item.id.to_owned())
            // A row with no bookkeeping predates this increment (or was written
            // by hand): it is explained as legacy, not as a new declaration.
            .or_insert_with(|| seed_for(item));
    }
    doc.states.retain(|id, _| live.contains(id.as_str()));
    doc.deps.retain(|edge| live.contains(edge.object_id.as_str()));
    let resolved = resolve(doc, items)?;
    for (id, entry) in resolved.iter() {
        if let Some(stored) = doc.states.get_mut(id) {
            stored.state = entry.state.clone();
            stored.reason = entry.reason.clone();
        }
    }
    Ok(resolved)
}

/// The existing item that already carries this exact key and value, if any.
pub(crate) fn find_value(
    resolved: &BTreeMap<String, Resolved>,
    items: &[Item<'_>],
    key: &Key,
    text: &str,
) -> Option<String> {
    let normalized = normalize(text);
    items.iter().find_map(|item| {
        resolved
            .get(item.id)
            .filter(|entry| &entry.key == key && normalize(item.text) == normalized)
            .map(|_| item.id.to_owned())
    })
}

/// Replace the parents of one item. Duplicate edges collapse.
pub(crate) fn set_dep(doc: &mut Doc, child: &str, parents: &[String]) {
    doc.deps.retain(|edge| edge.object_id != child);
    for parent in parents {
        doc.deps.push(Edge {
            object_id: child.to_owned(),
            parent_id: parent.clone(),
        });
    }
}

fn reverse_edges(doc: &Doc) -> BTreeMap<&str, Vec<&str>> {
    let mut reverse: BTreeMap<&str, Vec<&str>> = BTreeMap::new();
    for edge in &doc.deps {
        reverse
            .entry(edge.parent_id.as_str())
            .or_default()
            .push(edge.object_id.as_str());
    }
    reverse
}

/// Every item that transitively depends on one of `roots`, excluding the roots
/// themselves. The visited set makes a dependency cycle terminate.
pub(crate) fn dependents(doc: &Doc, roots: &BTreeSet<String>) -> BTreeSet<String> {
    let reverse = reverse_edges(doc);
    let mut seen: BTreeSet<String> = BTreeSet::new();
    let mut queue: VecDeque<String> = roots.iter().cloned().collect();
    while let Some(id) = queue.pop_front() {
        if !seen.insert(id.clone()) {
            continue;
        }
        if let Some(children) = reverse.get(id.as_str()) {
            for child in children {
                if !seen.contains(*child) {
                    queue.push_back((*child).to_owned());
                }
            }
        }
    }
    for root in roots {
        seen.remove(root);
    }
    seen
}

/// Every item one item transitively depends on. Used to decide whether a new
/// dependent already rests on an unavailable basis.
pub(crate) fn ancestors(doc: &Doc, id: &str) -> BTreeSet<String> {
    let mut direct: BTreeMap<&str, Vec<&str>> = BTreeMap::new();
    for edge in &doc.deps {
        direct
            .entry(edge.object_id.as_str())
            .or_default()
            .push(edge.parent_id.as_str());
    }
    let mut seen: BTreeSet<String> = BTreeSet::new();
    let mut queue: VecDeque<String> = VecDeque::new();
    queue.push_back(id.to_owned());
    while let Some(current) = queue.pop_front() {
        if !seen.insert(current.clone()) {
            continue;
        }
        if let Some(parents) = direct.get(current.as_str()) {
            for parent in parents {
                if !seen.contains(*parent) {
                    queue.push_back((*parent).to_owned());
                }
            }
        }
    }
    seen.remove(id);
    seen
}

/// Persistently isolate a set of dependents. The entries stay visible; only the
/// automatic use is blocked. The user can re-confirm an isolated item.
pub(crate) fn isolate(doc: &mut Doc, ids: &BTreeSet<String>) -> usize {
    let mut count = 0;
    for child in ids {
        let state = doc.states.entry(child.clone()).or_insert_with(|| seed(STATE_ISOLATED));
        if state.state != STATE_RESTORED {
            state.state = STATE_ISOLATED.into();
            state.reason = Some(REASON_BASIS_REVOKED.into());
            count += 1;
        }
    }
    count
}

#[derive(Clone, Debug, Serialize, Deserialize)]
pub(crate) struct Revoked {
    pub object_uuid: String,
    pub at_ms: i64,
    pub epoch: i64,
    pub reason: String,
}

pub(crate) fn load_ledger(db: &Connection, notebook_id: &str) -> Result<Vec<Revoked>> {
    let Some(encoded) = store::get_setting(db, &format!("{REVOKED_PREFIX}{notebook_id}"))? else {
        return Ok(Vec::new());
    };
    serde_json::from_str(&encoded).map_err(|_| corrupted())
}

pub(crate) fn save_ledger(tx: &Connection, notebook_id: &str, ledger: &[Revoked]) -> Result<()> {
    store::set_setting(
        tx,
        &format!("{REVOKED_PREFIX}{notebook_id}"),
        &serde_json::to_string(ledger)?,
    )
}

/// Record one irreversible revocation. The ledger holds only a random UUID,
/// the time, the scope epoch and a reason: never text, never a slot name and
/// never a guessable hash.
pub(crate) fn revoke_object(ledger: &mut Vec<Revoked>, uuid: &str, epoch: i64, reason: &str) {
    if ledger
        .iter()
        .any(|entry| entry.object_uuid == uuid)
    {
        return;
    }
    ledger.push(Revoked {
        object_uuid: uuid.to_owned(),
        at_ms: millis(),
        epoch,
        reason: reason.to_owned(),
    });
    if ledger.len() > REVOKED_LIMIT {
        let excess = ledger.len() - REVOKED_LIMIT;
        ledger.drain(0..excess);
    }
}

pub(crate) fn revoked_set(ledger: &[Revoked]) -> BTreeSet<&str> {
    ledger.iter().map(|entry| entry.object_uuid.as_str()).collect()
}

/// Record one explicit event. `event_key` is idempotent: the same retried
/// request never adds evidence twice and never increments anything.
pub(crate) fn record_signal(doc: &mut Doc, spec: SignalSpec<'_>) -> (String, bool) {
    let event_key = spec
        .event_key
        .map(str::trim)
        .filter(|value| !value.is_empty())
        .map(str::to_owned)
        .unwrap_or_else(id);
    if let Some(existing) = doc
        .signals
        .iter()
        .find(|signal| signal.event_key == event_key)
    {
        return (existing.id.clone(), false);
    }
    // A signal log must never fail a user action, so an unexpected kind or
    // actor is recorded as the least specific truthful value.
    let kind = if SIGNAL_KINDS.contains(&spec.kind) {
        spec.kind
    } else {
        "checkpoint"
    };
    let actor = if ACTORS.contains(&spec.actor) {
        spec.actor
    } else {
        "unknown"
    };
    let signal = Signal {
        id: id(),
        event_key,
        kind: kind.to_owned(),
        actor: actor.to_owned(),
        purpose: spec.purpose.trim().chars().take(160).collect(),
        occurred_ms: millis(),
        object_ref: spec.object_ref.map(str::to_owned),
    };
    let signal_id = signal.id.clone();
    doc.signals.push(signal);
    if doc.signals.len() > SIGNAL_LIMIT {
        let excess = doc.signals.len() - SIGNAL_LIMIT;
        doc.signals.drain(0..excess);
    }
    (signal_id, true)
}

pub(crate) fn signal_json(signal: &Signal) -> serde_json::Value {
    serde_json::json!({
        "id": signal.id,
        "kind": signal.kind,
        "actor": signal.actor,
        "purpose": signal.purpose,
        "occurred_ms": signal.occurred_ms,
    })
}

/// Seal every restored entry behind an explicit acknowledgement. The state is
/// stored, not derived, so the seal survives a restart and a later sync.
pub(crate) fn seal(doc: &mut Doc, marker: &str, at_ms: i64, entry_ids: &[String]) -> usize {
    let mut sealed = 0;
    for entry_id in entry_ids {
        let state = doc
            .states
            .entry(entry_id.clone())
            .or_insert_with(|| seed(STATE_RESTORED));
        if state.state == STATE_ISOLATED {
            continue;
        }
        state.state = STATE_RESTORED.into();
        state.reason = Some(REASON_RESTORE_UNVERIFIED.into());
        sealed += 1;
    }
    doc.restore = Some(Restore {
        marker: marker.to_owned(),
        at_ms,
        acknowledged_at: None,
        sealed_entries: sealed,
    });
    sealed
}

/// The user accepted the restored generation: every sealed entry becomes active
/// again and the marker records who and when, as a separate explicit act.
pub(crate) fn acknowledge_restore(doc: &mut Doc) -> usize {
    let mut cleared = 0;
    for state in doc.states.values_mut() {
        if state.state == STATE_RESTORED {
            state.state = STATE_ACTIVE.into();
            state.reason = None;
            state.confirmed = true;
            cleared += 1;
        }
    }
    if let Some(restore) = doc.restore.as_mut() {
        restore.acknowledged_at = Some(now());
    }
    cleared
}

#[derive(Clone, Debug, Serialize, Deserialize)]
pub(crate) struct RestoreMarker {
    pub marker: String,
    pub at_ms: i64,
    pub notebooks: usize,
}

pub(crate) fn restore_marker(db: &Connection) -> Result<Option<RestoreMarker>> {
    let Some(encoded) = store::get_setting(db, RESTORE_KEY)? else {
        return Ok(None);
    };
    serde_json::from_str(&encoded).map_err(|_| corrupted())
}

pub(crate) fn write_restore_marker(
    db: &Connection,
    marker: &str,
    at_ms: i64,
    notebooks: usize,
) -> Result<()> {
    store::set_setting(
        db,
        RESTORE_KEY,
        &serde_json::to_string(&RestoreMarker {
            marker: marker.to_owned(),
            at_ms,
            notebooks,
        })?,
    )
}

#[cfg(test)]
mod tests {
    use super::*;

    fn item<'a>(id: &'a str, kind: &'a str, text: &'a str, hints: KeyHints<'a>) -> Item<'a> {
        Item {
            id,
            kind,
            text,
            provenance: "user_entered",
            hints,
        }
    }

    #[test]
    fn one_key_has_one_active_value_and_a_contradiction_is_disputed() {
        let lead = item("a", "preference", "先给结论", KeyHints::default());
        let lecture = item(
            "b",
            "preference",
            "先给结论",
            KeyHints {
                genre: Some("讲义"),
                ..KeyHints::default()
            },
        );
        let other = item(
            "c",
            "preference",
            "先给结论",
            KeyHints {
                slot: Some("closing"),
                ..KeyHints::default()
            },
        );
        let mut doc = Doc::default();
        let resolved = resolve(&doc, &[lead, lecture, other]).unwrap();
        // The genre is part of the key: opposite genres do not merge.
        assert_ne!(resolved["a"].key, resolved["b"].key);
        assert_ne!(resolved["a"].key, resolved["c"].key);
        assert!(resolved.values().all(|entry| entry.state == STATE_ACTIVE));

        // Same key, two contradictory values: both are disputed, none active.
        let first = item(
            "d",
            "preference",
            "用一句话收尾",
            KeyHints {
                slot: Some("closing"),
                ..KeyHints::default()
            },
        );
        let second = item(
            "e",
            "preference",
            "用清单收尾",
            KeyHints {
                slot: Some("closing"),
                ..KeyHints::default()
            },
        );
        let mut doc = Doc::default();
        let resolved = bookkeep(&mut doc, &[first, second]).unwrap();
        assert_eq!(resolved["d"].state, STATE_DISPUTED);
        assert_eq!(resolved["e"].state, STATE_DISPUTED);
        assert_eq!(resolved["d"].reason.as_deref(), Some(REASON_CONFLICT));
        // Removing one side clears the dispute on the next derive.
        let only = item(
            "e",
            "preference",
            "用清单收尾",
            KeyHints {
                slot: Some("closing"),
                ..KeyHints::default()
            },
        );
        let resolved = bookkeep(&mut doc, &[only]).unwrap();
        assert_eq!(resolved["e"].state, STATE_ACTIVE);

        // Same key and same value: one active row, the other a duplicate.
        let original = item(
            "f",
            "preference",
            "收尾用清单",
            KeyHints {
                slot: Some("closing"),
                ..KeyHints::default()
            },
        );
        let copy = item(
            "g",
            "preference",
            "收尾用清单",
            KeyHints {
                slot: Some("closing"),
                ..KeyHints::default()
            },
        );
        let resolved = bookkeep(&mut doc, &[original, copy]).unwrap();
        assert_eq!(resolved["f"].state, STATE_ACTIVE);
        assert_eq!(resolved["g"].state, STATE_SUPERSEDED);
        assert_eq!(resolved["g"].reason.as_deref(), Some(REASON_DUPLICATE));
    }

    #[test]
    fn a_dependency_cycle_terminates_and_the_closure_is_exact() {
        let mut doc = Doc::default();
        set_dep(&mut doc, "b", &["a".into()]);
        set_dep(&mut doc, "a", &["b".into()]); // cycle a <-> b
        set_dep(&mut doc, "c", &["b".into()]);
        set_dep(&mut doc, "d", &["c".into()]);
        let roots: BTreeSet<String> = ["a".to_owned()].into_iter().collect();
        let dependents = dependents(&doc, &roots);
        assert_eq!(
            dependents,
            ["b".to_owned(), "c".to_owned(), "d".to_owned()]
                .into_iter()
                .collect::<BTreeSet<_>>(),
            "the closure must include the cycle member and the transitive tail exactly once"
        );
        let ancestors = ancestors(&doc, "d");
        assert_eq!(
            ancestors,
            ["a".to_owned(), "b".to_owned(), "c".to_owned()]
                .into_iter()
                .collect::<BTreeSet<_>>()
        );
    }

    #[test]
    fn a_restored_entry_is_sealed_until_the_user_acknowledges() {
        let mut doc = Doc::default();
        doc.states.insert(
            "e1".into(),
            EntryState {
                state: STATE_ACTIVE.into(),
                reason: None,
                origin: "declared".into(),
                approved_ms: Some(1),
                basis: Vec::new(),
                revision: 1,
                confirmed: true,
            },
        );
        assert_eq!(seal(&mut doc, "marker-1", 10, &["e1".into()]), 1);
        assert_eq!(doc.states["e1"].state, STATE_RESTORED);
        assert_eq!(acknowledge_restore(&mut doc), 1);
        assert_eq!(doc.states["e1"].state, STATE_ACTIVE);
        assert!(doc.restore.unwrap().acknowledged_at.is_some());
    }

    #[test]
    fn a_revoked_uuid_is_recorded_once_and_never_carries_text() {
        let mut ledger = Vec::new();
        revoke_object(&mut ledger, "abc", 2, "deleted");
        revoke_object(&mut ledger, "abc", 3, "deleted");
        assert_eq!(ledger.len(), 1);
        assert_eq!(ledger[0].object_uuid, "abc");
        assert_eq!(ledger[0].epoch, 2);
        let encoded = serde_json::to_string(&ledger).unwrap();
        assert!(!encoded.contains("收尾"));
    }
}
