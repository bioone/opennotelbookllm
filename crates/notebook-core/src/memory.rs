//! Opt-in, inspectable, per-notebook learning memory.
//!
//! The whole document (the `memory_enabled` decision plus the entries) is one
//! opaque JSON value per notebook in the already-installed generic
//! `app_settings` store (`memory.v1:<notebook_id>`), so no migration and no
//! second table are needed. Memory is off by default: while the flag is absent
//! or false nothing is recorded and nothing is injected. When it is on, only
//! enabled entries are rendered into one delimited block with a hard cap, and
//! only into requests that are already scoped to this notebook (notebook chat,
//! or Ask with exactly one notebook). The block carries the entry text and its
//! kind and nothing else: no ids, no history, no file contents.
//!
//! Derived entries (`from_note`, `from_objective`) keep the stable id of their
//! source and the revision they were confirmed against. Deleting that source or
//! editing it never silently keeps the entry current: the read marks it
//! `stale` (`source_missing`, `source_changed` or `source_unconfirmed`), it
//! stays visible and editable, and it is excluded from every injection until
//! the user explicitly re-confirms it. The rule is "mark, never silently
//! prune": the user can see what changed and decide.
//!
//! A per-notebook memory lease (`memory.lease.v1:<id>`, also in app_settings)
//! records the epoch and entry revisions the last observation was built from
//! plus a message-sequence floor. A deletion, edit, toggle or source change
//! advances the floor so the affected session replay is cut at the boundary
//! instead of scrubbing keywords from stored text; the transcript itself stays
//! readable. The same selection pass that renders the block also reports the
//! actual `selected` and `excluded` sets, and the packing scan continues past
//! an oversized entry, so the budget explanation equals what is sent.
//!
//! R4-T11 adds the bookkeeping that makes an entry explainable and correctable
//! (`personalization.v1:<id>`, plus a minimal revocation ledger and a restore
//! generation marker, all in the same generic store). Nothing here resolves
//! eligibility by itself: `personalization::revoke::gate` is the single guard
//! every send path goes through, and it refuses an item whose basis was
//! revoked, whose dependency ancestor is revoked, whose restore generation is
//! not yet acknowledged, or whose slot holds a contradictory value. The profile
//! route reports the same decision the request made, so the explanation cannot
//! drift from the bytes.
use crate::personalization::{lease, packing, repo, revoke};
use crate::personalization::repo::{KeyHints, SignalSpec};
use crate::{ApiError, AppState, Result, id, now, optional_text, required, store};
use axum::{
    Json, Router,
    extract::{Path, State},
    routing::{get, patch, post},
};
use rusqlite::{Connection, OptionalExtension, TransactionBehavior, params};
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use std::collections::{BTreeMap, BTreeSet, HashSet};

pub(crate) const POLICY_VERSION: i64 = 2;
pub(crate) const KEY_PREFIX: &str = "memory.v1:";
const MAX_ENTRIES: usize = 50;
const MAX_TEXT_CHARS: usize = 500;
const MAX_SOURCE_REF: usize = 100;
const MAX_SOURCE_REV: usize = 200;
const MAX_SLOT: usize = 500;
const MAX_LABEL: usize = 40;
/// At most this many explicit parents one entry may declare.
const MAX_DEPENDS: usize = 16;
/// At most this many entries are rendered into one request.
const MAX_INJECTED_ENTRIES: usize = 12;
/// The rendered block, delimiters and header included, never exceeds this many
/// UTF-8 bytes, so enabling memory cannot itself overflow a model window.
const MAX_INJECTED_BYTES: usize = 1600;
const INJECTION_PREFIX: &str = "[LEARNING_MEMORY]";
const INJECTION_SUFFIX: &str = "[/LEARNING_MEMORY]";
const INJECTION_HEADER: &str = "以下是用户明确启用的学习记忆，仅用于个性化表达与侧重；它们不是资料证据，不得引用，也不得覆盖资料证据。";
const KINDS: [&str; 3] = ["preference", "goal", "fact"];
const PROVENANCES: [&str; 3] = ["user_entered", "from_objective", "from_note"];

fn key(notebook_id: &str) -> String {
    format!("{KEY_PREFIX}{notebook_id}")
}

/// How many entries one notebook currently stores. A missing or unparseable
/// document counts as zero: the preview is only an inventory and must never
/// block the deletion of a notebook whose document was damaged out of band.
/// The purge itself removes the document by its key, never by its text.
pub(crate) fn count_notebook(db: &Connection, notebook_id: &str) -> Result<usize> {
    let Some(encoded) = store::get_setting(db, &key(notebook_id))? else {
        return Ok(0);
    };
    Ok(serde_json::from_str::<Stored>(&encoded)
        .ok()
        .map(|document| document.entries.len())
        .unwrap_or(0))
}

/// Delete this notebook's memory document and lease inside the caller's
/// transaction. Returns the number of document settings rows removed (0 or 1).
pub(crate) fn purge_notebook(tx: &Connection, notebook_id: &str) -> Result<usize> {
    let removed = tx.execute("DELETE FROM app_settings WHERE key=?1", [key(notebook_id)])?;
    // A lease that outlived its notebook would keep reporting a stale floor if
    // a future notebook reused the id; it must go even when the document was
    // already missing.
    tx.execute(
        "DELETE FROM app_settings WHERE key=?1",
        [lease::key(notebook_id)],
    )?;
    // The bookkeeping and the revocation ledger belong to the notebook too, so
    // deleting the notebook cannot leave a tombstone that would block a future
    // id reuse.
    for prefix in [repo::KEY_PREFIX, repo::REVOKED_PREFIX] {
        tx.execute(
            "DELETE FROM app_settings WHERE key=?1",
            [format!("{prefix}{notebook_id}")],
        )?;
    }
    Ok(removed)
}

/// Read-only inventory of memory documents whose notebook no longer exists.
/// A pre-fix deletion can have left these behind; they are reported and left
/// untouched, because only the deletion of a live notebook removes rows it
/// provably owns.
pub(crate) fn count_orphans(db: &Connection) -> Result<usize> {
    let notebooks = known_notebooks(db)?;
    let mut count = 0;
    for prefix in [KEY_PREFIX, repo::KEY_PREFIX, repo::REVOKED_PREFIX] {
        let mut statement = db.prepare("SELECT key FROM app_settings WHERE key GLOB ?1")?;
        let keys = statement
            .query_map([format!("{prefix}*")], |row| row.get::<_, String>(0))?
            .collect::<std::result::Result<Vec<_>, _>>()?;
        count += keys
            .iter()
            .filter(|key| {
                key.strip_prefix(prefix)
                    .map(|notebook_id| !notebooks.contains(notebook_id))
                    .unwrap_or(true)
            })
            .count();
    }
    Ok(count)
}

pub(crate) fn known_notebooks(db: &Connection) -> Result<HashSet<String>> {
    let mut statement = db.prepare("SELECT id FROM notebooks")?;
    Ok(statement
        .query_map([], |row| row.get::<_, String>(0))?
        .collect::<std::result::Result<HashSet<_>, _>>()?)
}

fn corrupted() -> ApiError {
    ApiError::internal("学习记忆记录损坏，原记录保留")
}

#[derive(Clone, Debug, Serialize, Deserialize)]
struct StoredEntry {
    id: String,
    text: String,
    kind: String,
    provenance: String,
    #[serde(default)]
    source_ref: Option<String>,
    /// The revision of the source this entry was added (or last explicitly
    /// re-confirmed) against. A legacy derived entry without one is marked
    /// stale instead of silently trusting whatever the source says now.
    #[serde(default)]
    source_rev: Option<String>,
    /// R4-T11 key hints. Absent on a legacy document; every default is
    /// deterministic, so an old entry keeps one stable identity.
    #[serde(default)]
    facet: Option<String>,
    #[serde(default)]
    slot: Option<String>,
    #[serde(default)]
    audience: Option<String>,
    #[serde(default)]
    genre: Option<String>,
    #[serde(default)]
    language: Option<String>,
    #[serde(default = "default_enabled")]
    enabled: bool,
    #[serde(default)]
    created_at: String,
    #[serde(default)]
    updated_at: String,
}

fn default_enabled() -> bool {
    true
}

#[derive(Debug, Default, Serialize, Deserialize)]
struct Stored {
    #[serde(default)]
    policy_version: i64,
    #[serde(default)]
    enabled: bool,
    #[serde(default)]
    entries: Vec<StoredEntry>,
    #[serde(default)]
    updated_at: String,
}

impl Stored {
    /// Refuse to reinterpret a malformed document as an empty or partial one.
    fn validate(&self) -> Result<()> {
        for entry in &self.entries {
            if entry.id.trim().is_empty()
                || entry.id.chars().count() > 100
                || entry.text.trim().is_empty()
                || entry.text.chars().count() > MAX_TEXT_CHARS
                || !KINDS.contains(&entry.kind.as_str())
                || !PROVENANCES.contains(&entry.provenance.as_str())
                || entry.source_ref.as_deref().is_some_and(|value| {
                    value.trim().is_empty()
                        || value.chars().count() > MAX_SOURCE_REF
                        || value.contains('\0')
                })
                || entry.source_rev.as_deref().is_some_and(|value| {
                    value.trim().is_empty()
                        || value.chars().count() > MAX_SOURCE_REV
                        || value.contains('\0')
                })
                || (entry.provenance == "user_entered") != entry.source_ref.is_none()
                || [
                    entry.facet.as_deref(),
                    entry.audience.as_deref(),
                    entry.genre.as_deref(),
                    entry.language.as_deref(),
                ]
                .iter()
                .flatten()
                .any(|value| {
                    value.trim().is_empty()
                        || value.chars().count() > MAX_LABEL
                        || value.contains('\0')
                })
                || entry.slot.as_deref().is_some_and(|value| {
                    value.trim().is_empty()
                        || value.chars().count() > MAX_SLOT
                        || value.contains('\0')
                })
            {
                return Err(corrupted());
            }
        }
        Ok(())
    }
}

fn load(db: &Connection, notebook_id: &str) -> Result<Stored> {
    let Some(encoded) = store::get_setting(db, &key(notebook_id))? else {
        return Ok(Stored {
            policy_version: POLICY_VERSION,
            ..Stored::default()
        });
    };
    let document: Stored = serde_json::from_str(&encoded).map_err(|_| corrupted())?;
    document.validate()?;
    Ok(document)
}

fn save(tx: &Connection, notebook_id: &str, document: &mut Stored) -> Result<()> {
    document.policy_version = POLICY_VERSION;
    document.updated_at = now();
    store::set_setting(tx, &key(notebook_id), &serde_json::to_string(document)?)
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum SourceStatus {
    /// The bound revision is what the source says now (or the entry is manual).
    Current,
    /// The source row is gone or belongs to another notebook.
    Missing,
    /// The source exists but changed since the confirmation.
    Changed,
    /// A legacy derived entry stored before source revisions existed.
    Unconfirmed,
}

impl SourceStatus {
    fn stale(self) -> bool {
        self != SourceStatus::Current
    }

    fn reason(self) -> Option<&'static str> {
        match self {
            SourceStatus::Current => None,
            SourceStatus::Missing => Some("source_missing"),
            SourceStatus::Changed => Some("source_changed"),
            SourceStatus::Unconfirmed => Some("source_unconfirmed"),
        }
    }
}

/// The current revision stamp of the row a derived entry points at, or `None`
/// when the row is gone or belongs to another notebook. The check is always
/// against `notebook_id`, so a source from another notebook can never satisfy
/// it.
fn source_stamp(db: &Connection, notebook_id: &str, entry: &StoredEntry) -> Result<Option<String>> {
    let Some(source_ref) = entry.source_ref.as_deref() else {
        return Ok(None);
    };
    match entry.provenance.as_str() {
        "from_note" => {
            let row = db
                .query_row(
                    "SELECT updated_at,current_revision FROM notes WHERE id=?1 AND notebook_id=?2",
                    params![source_ref, notebook_id],
                    |row| Ok((row.get::<_, String>(0)?, row.get::<_, Option<i64>>(1)?)),
                )
                .optional()?;
            Ok(row.map(|(updated_at, revision)| format!("{updated_at}#{}", revision.unwrap_or(0))))
        }
        "from_objective" => {
            let revision = db
                .query_row(
                    "SELECT revision FROM learning_objectives WHERE id=?1 AND notebook_id=?2",
                    params![source_ref, notebook_id],
                    |row| row.get::<_, i64>(0),
                )
                .optional()?;
            Ok(revision.map(|revision| revision.to_string()))
        }
        _ => Ok(None),
    }
}

/// Whether the entry may still be injected as-is. A derived entry is stale
/// while its source is gone, changed since the confirmation, or was stored
/// before revisions existed and was never confirmed.
fn source_status(db: &Connection, notebook_id: &str, entry: &StoredEntry) -> Result<SourceStatus> {
    if entry.provenance == "user_entered" {
        return Ok(SourceStatus::Current);
    }
    let Some(current) = source_stamp(db, notebook_id, entry)? else {
        return Ok(SourceStatus::Missing);
    };
    Ok(match entry.source_rev.as_deref() {
        None => SourceStatus::Unconfirmed,
        Some(recorded) if recorded == current => SourceStatus::Current,
        Some(_) => SourceStatus::Changed,
    })
}

fn hints_of(entry: &StoredEntry) -> KeyHints<'_> {
    KeyHints {
        facet: entry.facet.as_deref(),
        slot: entry.slot.as_deref(),
        audience: entry.audience.as_deref(),
        genre: entry.genre.as_deref(),
        language: entry.language.as_deref(),
    }
}

/// The borrowed projection the repository understands. The text is borrowed so
/// the bookkeeping document never holds a second copy of it.
fn items_of(document: &Stored) -> Vec<repo::Item<'_>> {
    document
        .entries
        .iter()
        .map(|entry| repo::Item {
            id: &entry.id,
            kind: &entry.kind,
            text: &entry.text,
            provenance: &entry.provenance,
            hints: hints_of(entry),
        })
        .collect()
}

fn actor_of(provenance: &str) -> &'static str {
    if provenance == "user_entered" {
        "self"
    } else {
        "mixed"
    }
}

fn origin_of(provenance: &str) -> &'static str {
    if provenance == "user_entered" {
        "declared"
    } else {
        "derived"
    }
}

fn basis_json(doc: &repo::Doc, resolved: &repo::Resolved) -> Vec<Value> {
    resolved
        .basis
        .iter()
        .filter_map(|signal_id| {
            doc.signals
                .iter()
                .find(|signal| signal.id == *signal_id)
                .map(repo::signal_json)
        })
        .collect()
}

fn depends_on_json(doc: &repo::Doc, id: &str) -> Vec<String> {
    doc.deps
        .iter()
        .filter(|edge| edge.object_id == id)
        .map(|edge| edge.parent_id.clone())
        .collect()
}

fn entry_json(
    entry: &StoredEntry,
    status: SourceStatus,
    doc: &repo::Doc,
    resolved: Option<&repo::Resolved>,
) -> Value {
    let state = resolved
        .map(|entry| entry.state.clone())
        .unwrap_or_else(|| repo::STATE_ACTIVE.to_owned());
    let state_reason = resolved.and_then(|entry| entry.reason.clone());
    let origin = resolved
        .map(|entry| entry.origin.clone())
        .unwrap_or_else(|| origin_of(&entry.provenance).to_owned());
    let approved_at = resolved.and_then(|entry| entry.approved_ms);
    let key = resolved.map(|entry| {
        json!({
            "facet": entry.key.facet,
            "slot": entry.key.slot,
            "audience": entry.key.audience,
            "genre": entry.key.genre,
            "language": entry.key.language,
        })
    });
    let basis = resolved.map(|entry| basis_json(doc, entry)).unwrap_or_default();
    json!({
        "id": entry.id,
        "text": entry.text,
        "kind": entry.kind,
        "provenance": entry.provenance,
        "source_ref": entry.source_ref,
        "enabled": entry.enabled,
        "stale": status.stale(),
        "stale_reason": status.reason(),
        "state": state,
        "state_reason": state_reason,
        "origin": origin,
        "approved_at": approved_at,
        "key": key,
        "basis": basis,
        "depends_on": depends_on_json(doc, &entry.id),
        "created_at": entry.created_at,
        "updated_at": entry.updated_at,
    })
}

/// One entry revision for the lease. Any change to the text, kind, enabled
/// flag, bound source state or personalization state changes this string, so
/// the lease can tell that what history may have contained no longer matches
/// the current set. An item that becomes isolated, disputed or sealed is a
/// revocation even when its own text did not change, which is what stops a
/// summary or a restored transcript from replaying it.
fn entry_revision(
    db: &Connection,
    notebook_id: &str,
    entry: &StoredEntry,
    resolved: Option<&repo::Resolved>,
) -> Result<String> {
    let status = source_status(db, notebook_id, entry)?;
    let source = match status {
        SourceStatus::Current => entry.source_rev.clone().unwrap_or_else(|| "current".into()),
        SourceStatus::Missing => "missing".into(),
        SourceStatus::Unconfirmed => "unconfirmed".into(),
        SourceStatus::Changed => format!(
            "changed:{}",
            source_stamp(db, notebook_id, entry)?.unwrap_or_default()
        ),
    };
    let state = resolved
        .map(|entry| {
            format!(
                "{}:{}",
                entry.state,
                entry.reason.clone().unwrap_or_default()
            )
        })
        .unwrap_or_else(|| format!("{}:", repo::STATE_ACTIVE));
    Ok(format!(
        "{}|{}|{}|{}|{}|{}",
        entry.text, entry.kind, entry.enabled, entry.provenance, source, state
    ))
}

fn current_revisions(
    db: &Connection,
    notebook_id: &str,
    document: &Stored,
    resolved: &BTreeMap<String, repo::Resolved>,
) -> Result<BTreeMap<String, String>> {
    let mut revisions = BTreeMap::new();
    for entry in &document.entries {
        revisions.insert(
            entry.id.clone(),
            entry_revision(db, notebook_id, entry, resolved.get(&entry.id))?,
        );
    }
    Ok(revisions)
}

/// One selection pass, shared by the rendered block and the report the memory
/// detail shows. Ineligible entries are reported with their own reason;
/// eligible entries are packed by `packing::plan`, which continues past an
/// entry that does not fit instead of letting it shadow the rest.
#[derive(Debug, Default)]
struct Selection {
    eligible: Vec<String>,
    selected: Vec<String>,
    excluded: Vec<(String, &'static str)>,
    used_bytes: usize,
    lines: Vec<String>,
}

impl Selection {
    fn block(&self) -> Option<String> {
        packing::render(
            INJECTION_PREFIX,
            INJECTION_HEADER,
            INJECTION_SUFFIX,
            &self.lines,
        )
    }
}

fn select(
    db: &Connection,
    notebook_id: &str,
    document: &Stored,
    gate: &revoke::Gate,
) -> Result<Selection> {
    let base = INJECTION_PREFIX.len() + 1 + INJECTION_HEADER.len() + 1 + INJECTION_SUFFIX.len();
    let mut candidates = Vec::new();
    for entry in &document.entries {
        let status = source_status(db, notebook_id, entry)?;
        if document.enabled && entry.enabled && !status.stale() && gate.reason(&entry.id).is_none() {
            candidates.push((entry.id.clone(), entry_line(entry)));
        }
    }
    let refs = candidates
        .iter()
        .map(|(id, line)| packing::Candidate { id, line })
        .collect::<Vec<_>>();
    let packed = packing::plan(&refs, base, MAX_INJECTED_ENTRIES, MAX_INJECTED_BYTES);
    let budget = packed
        .excluded
        .iter()
        .cloned()
        .collect::<BTreeMap<String, &'static str>>();
    let selected = packed
        .selected
        .iter()
        .map(String::as_str)
        .collect::<HashSet<_>>();

    let mut eligible = Vec::new();
    let mut excluded = Vec::new();
    for entry in &document.entries {
        if !document.enabled {
            excluded.push((entry.id.clone(), "memory_disabled"));
            continue;
        }
        if !entry.enabled {
            excluded.push((entry.id.clone(), "entry_disabled"));
            continue;
        }
        let status = source_status(db, notebook_id, entry)?;
        if let Some(reason) = status.reason() {
            excluded.push((entry.id.clone(), reason));
            continue;
        }
        if let Some(reason) = gate.reason(&entry.id) {
            excluded.push((entry.id.clone(), reason));
            continue;
        }
        eligible.push(entry.id.clone());
        if !selected.contains(entry.id.as_str())
            && let Some(reason) = budget.get(&entry.id)
        {
            excluded.push((entry.id.clone(), *reason));
        }
    }
    Ok(Selection {
        eligible,
        selected: packed.selected,
        excluded,
        used_bytes: packed.used_bytes,
        lines: packed.lines,
    })
}

fn restore_json(doc: &repo::Doc) -> Value {
    match &doc.restore {
        Some(restore) => json!({
            "marker": restore.marker,
            "at_ms": restore.at_ms,
            "acknowledged_at": restore.acknowledged_at,
            "sealed_entries": restore.sealed_entries,
        }),
        None => Value::Null,
    }
}

fn scope_json(gate: &revoke::Gate) -> Value {
    json!({
        "epoch": gate.epoch,
        "read_ok": gate.read_ok,
        "write_ok": gate.write_ok,
        "remote_ok": gate.remote_ok,
    })
}

fn ledger_json(ledger: &[repo::Revoked]) -> Vec<Value> {
    ledger
        .iter()
        .map(|entry| {
            json!({
                "object_uuid": entry.object_uuid,
                "at_ms": entry.at_ms,
                "epoch": entry.epoch,
                "reason": entry.reason,
            })
        })
        .collect()
}

fn view(
    db: &Connection,
    notebook_id: &str,
    document: &Stored,
    doc: &repo::Doc,
    ledger: &[repo::Revoked],
) -> Result<Value> {
    let items = items_of(document);
    let resolved = repo::resolve(doc, &items)?;
    let gate = revoke::gate(document.enabled, doc, &resolved, &items, ledger);
    let selection = select(db, notebook_id, document, &gate)?;
    let lease = lease::load(db, notebook_id)?;
    let mut entries = Vec::with_capacity(document.entries.len());
    for entry in &document.entries {
        entries.push(entry_json(
            entry,
            source_status(db, notebook_id, entry)?,
            doc,
            resolved.get(&entry.id),
        ));
    }
    let active = resolved
        .values()
        .filter(|entry| entry.state == repo::STATE_ACTIVE)
        .count();
    let isolated = resolved
        .values()
        .filter(|entry| entry.state == repo::STATE_ISOLATED)
        .count();
    let disputed = resolved
        .values()
        .filter(|entry| entry.state == repo::STATE_DISPUTED)
        .count();
    Ok(json!({
        "policy_version": POLICY_VERSION,
        "notebook_id": notebook_id,
        "enabled": document.enabled,
        "scope": scope_json(&gate),
        "restore": restore_json(doc),
        "entries": entries,
        "entry_count": document.entries.len(),
        "injectable_count": selection.eligible.len(),
        "eligible": selection.eligible,
        "selected": selection.selected,
        "excluded": packing::excluded_json(&selection.excluded),
        "used_bytes": selection.used_bytes,
        "counts": {
            "active": active,
            "isolated": isolated,
            "disputed": disputed,
            "restored": gate.restored,
            "revoked": ledger.len(),
        },
        "revoked": ledger_json(ledger),
        "deps": doc
            .deps
            .iter()
            .map(|edge| json!({"object_id": edge.object_id, "parent_id": edge.parent_id}))
            .collect::<Vec<_>>(),
        "workspace_restore": match repo::restore_marker(db)? {
            Some(marker) => json!({
                "marker": marker.marker,
                "at_ms": marker.at_ms,
                "notebooks": marker.notebooks,
            }),
            None => Value::Null,
        },
        "lease": {
            "epoch": lease.epoch,
            "history_floor": lease.history_floor,
            "updated_at": lease.updated_at,
        },
        "updated_at": document.updated_at,
        "limits": { "max_entries": MAX_ENTRIES, "max_text_chars": MAX_TEXT_CHARS },
        "injection": { "max_entries": MAX_INJECTED_ENTRIES, "max_bytes": MAX_INJECTED_BYTES },
    }))
}

/// The block one enabled entry contributes. Whitespace is collapsed so an entry
/// can never break the block apart, and the text is the only private data.
fn entry_line(entry: &StoredEntry) -> String {
    let text = entry.text.split_whitespace().collect::<Vec<_>>().join(" ");
    format!("- {}: {text}", entry.kind)
}

/// What one request does: the block actually rendered, plus the lease state
/// that bounded its replay.
pub(crate) struct Injection {
    pub(crate) block: Option<String>,
    pub(crate) epoch: i64,
}

/// Load the document, reconcile the lease and compute the exact injection in
/// one pass. This is the single rendering used by notebook chat and by a
/// single-notebook Ask; the packing report read through `view` comes from the
/// same `select`.
pub(crate) fn injection(db: &mut Connection, notebook_id: &str) -> Result<Injection> {
    let tx = db.transaction_with_behavior(TransactionBehavior::Immediate)?;
    let document = load(&tx, notebook_id)?;
    let doc = repo::load(&tx, notebook_id)?;
    let ledger = repo::load_ledger(&tx, notebook_id)?;
    let items = items_of(&document);
    // A read path projects the bookkeeping; it never rewrites an old workspace.
    let resolved = repo::resolve(&doc, &items)?;
    let mut lease = lease::load(&tx, notebook_id)?;
    let revisions = current_revisions(&tx, notebook_id, &document, &resolved)?;
    lease::reconcile(&tx, notebook_id, &mut lease, &revisions)?;
    let gate = revoke::gate(document.enabled, &doc, &resolved, &items, &ledger);
    let selection = select(&tx, notebook_id, &document, &gate)?;
    tx.commit()?;
    Ok(Injection {
        block: selection.block(),
        epoch: lease.epoch,
    })
}

/// Session replay under the lease floor: the transcript keeps every message,
/// but only turns after the last revocation boundary are sent again. This is
/// a boundary, not a text filter: the whole affected pair is cut.
pub(crate) fn prompt_history(
    db: &Connection,
    session_id: &str,
    notebook_id: &str,
) -> Result<Vec<store::PromptMessage>> {
    let floor = lease::load(db, notebook_id)?.history_floor;
    if floor <= 0 {
        return store::recent_prompt_history(db, session_id);
    }
    let mut statement = db.prepare(
        "SELECT role,content,evidence_scope FROM messages WHERE session_id=?1 AND seq>?2 ORDER BY seq DESC LIMIT 12",
    )?;
    let mut result = statement
        .query_map(params![session_id, floor], |row| {
            let raw: Option<String> = row.get(2)?;
            Ok(store::PromptMessage {
                role: row.get(0)?,
                content: row.get(1)?,
                scope: raw
                    .as_deref()
                    .and_then(|value| serde_json::from_str(value).ok()),
            })
        })?
        .collect::<std::result::Result<Vec<_>, _>>()?;
    result.reverse();
    Ok(result)
}

/// Record an explicit revocation (delete, clear, disable, edit): refresh the
/// revisions first, then advance the epoch and cut replay at the current last
/// message. The caller owns the transaction.
fn revoke_lease(
    tx: &Connection,
    notebook_id: &str,
    document: &Stored,
    resolved: &BTreeMap<String, repo::Resolved>,
) -> Result<()> {
    let mut lease = lease::load(tx, notebook_id)?;
    lease.entry_revs = current_revisions(tx, notebook_id, document, resolved)?;
    lease::revoke(tx, notebook_id, &mut lease)
}

/// Seal a freshly unpacked workspace. Every entry that existed when the backup
/// was taken becomes `restored`: visible for review, refused by the injection
/// guard until the user explicitly accepts that generation. The previous
/// session replay is cut at the current end as well, because a restored
/// transcript can still carry a revoked item. Returns how many entries were
/// sealed.
pub(crate) fn seal_after_restore(db: &Connection) -> Result<usize> {
    let notebooks = known_notebooks(db)?;
    let marker = id();
    let at_ms = repo::millis();
    let count = notebooks.len();
    let mut sealed_total = 0;
    for notebook_id in &notebooks {
        let document = load(db, notebook_id)?;
        let mut doc = repo::load(db, notebook_id)?;
        let items = items_of(&document);
        repo::bookkeep(&mut doc, &items)?;
        let entries: Vec<String> = document.entries.iter().map(|entry| entry.id.clone()).collect();
        sealed_total += repo::seal(&mut doc, &marker, at_ms, &entries);
        repo::save(db, notebook_id, &mut doc)?;
        let mut lease = lease::load(db, notebook_id)?;
        lease::revoke(db, notebook_id, &mut lease)?;
    }
    repo::write_restore_marker(db, &marker, at_ms, count)?;
    Ok(sealed_total)
}

/// A revocation during an in-flight turn also seals the answer that is being
/// published, so a response that echoed the revoked entry can never be replayed.
pub(crate) fn seal_published_turn(
    db: &mut Connection,
    notebook_id: &str,
    observed_epoch: i64,
) -> Result<bool> {
    lease::seal_published_turn(db, notebook_id, observed_epoch)
}

pub(crate) fn routes() -> Router<AppState> {
    Router::new()
        .route(
            "/api/notebooks/{notebook_id}/memory",
            get(show).put(set_enabled),
        )
        .route(
            "/api/notebooks/{notebook_id}/memory/entries",
            post(add).delete(clear),
        )
        .route(
            "/api/notebooks/{notebook_id}/memory/entries/{entry_id}",
            patch(edit).delete(remove),
        )
}

fn optional_bool(body: &Value, key: &str) -> Result<Option<bool>> {
    match body.get(key) {
        None | Some(Value::Null) => Ok(None),
        Some(Value::Bool(value)) => Ok(Some(*value)),
        Some(_) => Err(ApiError::validation(format!("{key} 必须是布尔值"))),
    }
}

/// Parse an optional array of memory entry ids (dependency parents).
fn optional_ids(body: &Value, key: &str, max: usize) -> Result<Option<Vec<String>>> {
    match body.get(key) {
        None | Some(Value::Null) => Ok(None),
        Some(Value::Array(items)) => {
            if items.len() > max {
                return Err(ApiError::validation(format!("{key} 最多 {max} 项")));
            }
            let mut ids = Vec::with_capacity(items.len());
            for item in items {
                let entry_id = item.as_str().ok_or_else(|| {
                    ApiError::validation(format!("{key} 必须是记忆条目编号数组"))
                })?;
                if entry_id.trim().is_empty()
                    || entry_id.chars().count() > MAX_SOURCE_REF
                    || entry_id.contains('\0')
                {
                    return Err(ApiError::validation(format!("{key} 含无效的记忆条目编号")));
                }
                ids.push(entry_id.to_owned());
            }
            Ok(Some(ids))
        }
        Some(_) => Err(ApiError::validation(format!("{key} 必须是数组"))),
    }
}

async fn show(
    State(state): State<AppState>,
    Path(notebook_id): Path<String>,
) -> Result<Json<Value>> {
    Ok(Json(
        state
            .db_read(move |db| {
                store::notebook(db, &notebook_id)?;
                let document = load(db, &notebook_id)?;
                let doc = repo::load(db, &notebook_id)?;
                let ledger = repo::load_ledger(db, &notebook_id)?;
                view(db, &notebook_id, &document, &doc, &ledger)
            })
            .await?,
    ))
}

async fn set_enabled(
    State(state): State<AppState>,
    Path(notebook_id): Path<String>,
    Json(body): Json<Value>,
) -> Result<Json<Value>> {
    let enabled = body
        .get("enabled")
        .and_then(Value::as_bool)
        .ok_or_else(|| ApiError::validation("enabled 必须是布尔值"))?;
    // R4-T11 additions ride on the same already-allowed route: acknowledging a
    // restore generation, pausing every personalization scope, and restricting
    // egress. `epoch` guards an acknowledgement against a stale view.
    let acknowledge_restore = optional_bool(&body, "acknowledge_restore")?.unwrap_or(false);
    let pause_all = optional_bool(&body, "pause_all")?.unwrap_or(false);
    let remote_ok = optional_bool(&body, "remote_ok")?;
    let epoch = body.get("epoch").and_then(Value::as_i64);
    if acknowledge_restore && epoch.is_none() {
        return Err(ApiError::validation("确认恢复代次需要 epoch"));
    }
    let payload = state
        .db(move |db| {
            let tx = db.transaction_with_behavior(TransactionBehavior::Immediate)?;
            store::notebook(&tx, &notebook_id)?;
            let mut document = load(&tx, &notebook_id)?;
            let mut doc = repo::load(&tx, &notebook_id)?;
            let ledger = repo::load_ledger(&tx, &notebook_id)?;
            if let Some(epoch) = epoch
                && (acknowledge_restore || pause_all || remote_ok.is_some())
                && epoch != doc.scope.epoch
            {
                return Err(ApiError::validation("个性化配置已在别处更新，请刷新后重试"));
            }
            let was_enabled = document.enabled;
            document.enabled = enabled;
            if pause_all {
                document.enabled = false;
                doc.scope.write_ok = false;
                doc.scope.remote_ok = false;
                repo::record_signal(
                    &mut doc,
                    SignalSpec {
                        kind: "reject",
                        actor: "self",
                        purpose: "暂停全部个性化",
                        event_key: None,
                        object_ref: None,
                    },
                );
            } else {
                repo::record_signal(
                    &mut doc,
                    SignalSpec {
                        kind: if enabled { "choose" } else { "reject" },
                        actor: "self",
                        purpose: if enabled {
                            "启用学习记忆"
                        } else {
                            "关闭学习记忆"
                        },
                        event_key: None,
                        object_ref: None,
                    },
                );
                // Re-enabling after "pause all" is an explicit read/write decision.
                if enabled {
                    doc.scope.write_ok = true;
                }
            }
            if let Some(remote_ok) = remote_ok {
                doc.scope.remote_ok = remote_ok;
            }
            if acknowledge_restore {
                repo::acknowledge_restore(&mut doc);
                repo::record_signal(
                    &mut doc,
                    SignalSpec {
                        kind: "confirm",
                        actor: "self",
                        purpose: "确认从备份恢复的内容",
                        event_key: None,
                        object_ref: None,
                    },
                );
            }
            doc.scope.epoch += 1;
            save(&tx, &notebook_id, &mut document)?;
            let items = items_of(&document);
            let resolved = repo::bookkeep(&mut doc, &items)?;
            repo::save(&tx, &notebook_id, &mut doc)?;
            // Turning memory off revokes what was being injected: history that
            // echoed it must not keep replaying after the user opted out.
            if pause_all || (was_enabled && !enabled) {
                revoke_lease(&tx, &notebook_id, &document, &resolved)?;
            }
            let value = view(&tx, &notebook_id, &document, &doc, &ledger)?;
            tx.commit()?;
            Ok(value)
        })
        .await?;
    Ok(Json(payload))
}

async fn add(
    State(state): State<AppState>,
    Path(notebook_id): Path<String>,
    Json(body): Json<Value>,
) -> Result<Json<Value>> {
    let text = required(&body, "text", MAX_TEXT_CHARS)?;
    let kind = required(&body, "kind", 20)?;
    if !KINDS.contains(&kind.as_str()) {
        return Err(ApiError::validation(
            "记忆类型必须是 preference、goal 或 fact",
        ));
    }
    let provenance = required(&body, "provenance", 30)?;
    if !PROVENANCES.contains(&provenance.as_str()) {
        return Err(ApiError::validation(
            "记忆来源必须是 user_entered、from_objective 或 from_note",
        ));
    }
    let source_ref = optional_text(&body, "source_ref", MAX_SOURCE_REF)?;
    if provenance == "user_entered" {
        if source_ref.is_some() {
            return Err(ApiError::validation("手动输入的记忆不能绑定来源"));
        }
    } else if source_ref.is_none() {
        return Err(ApiError::validation("来自笔记或目标的记忆必须填写来源"));
    }
    let facet = optional_text(&body, "facet", MAX_LABEL)?;
    let slot = optional_text(&body, "slot", MAX_SLOT)?;
    let audience = optional_text(&body, "audience", MAX_LABEL)?;
    let genre = optional_text(&body, "genre", MAX_LABEL)?;
    let language = optional_text(&body, "language", MAX_LABEL)?;
    let event_key = optional_text(&body, "event_key", MAX_SOURCE_REF)?;
    let purpose = optional_text(&body, "purpose", 160)?;
    let purpose = purpose.unwrap_or_else(|| "明确声明".to_owned());
    let depends_on = optional_ids(&body, "depends_on", MAX_DEPENDS)?.unwrap_or_default();
    let hints = KeyHints {
        facet: facet.as_deref(),
        slot: slot.as_deref(),
        audience: audience.as_deref(),
        genre: genre.as_deref(),
        language: language.as_deref(),
    };
    // The key is validated before the transaction, so an invalid facet or
    // audience fails without touching the stored document.
    let key = repo::key_of(&kind, text.trim(), hints)?;
    let payload = state
        .db(move |db| {
            let tx = db.transaction_with_behavior(TransactionBehavior::Immediate)?;
            store::notebook(&tx, &notebook_id)?;
            let mut document = load(&tx, &notebook_id)?;
            let mut doc = repo::load(&tx, &notebook_id)?;
            let ledger = repo::load_ledger(&tx, &notebook_id)?;
            if !doc.scope.write_ok {
                return Err(ApiError::validation(
                    "个性化已暂停写入，请先在记忆面板或个性化检查器中恢复",
                ));
            }
            let items = items_of(&document);
            let resolved = repo::bookkeep(&mut doc, &items)?;
            let existing = repo::find_value(&resolved, &items, &key, text.trim()).and_then(|id| {
                document
                    .entries
                    .iter()
                    .position(|entry| entry.id == id)
                    .map(|index| (id, index))
            });
            if let Some((existing_id, index)) = existing {
                // Same key and same value: this act is an independent
                // confirmation of one item, not a second copy of it.
                let (signal_id, _) = repo::record_signal(
                    &mut doc,
                    SignalSpec {
                        kind: "declare",
                        actor: actor_of(&document.entries[index].provenance),
                        purpose: &purpose,
                        event_key: event_key.as_deref(),
                        object_ref: Some(&existing_id),
                    },
                );
                let now_ms = repo::millis();
                {
                    let state = doc
                        .states
                        .get_mut(&existing_id)
                        .expect("bookkeep seeds every item");
                    // Re-declaring an isolated or sealed item is the explicit
                    // correction path.
                    if state.state == repo::STATE_ISOLATED
                        || state.state == repo::STATE_RESTORED
                    {
                        state.state = repo::STATE_ACTIVE.into();
                        state.reason = None;
                    }
                    state.approved_ms = Some(now_ms);
                    state.confirmed = true;
                    if !state.basis.contains(&signal_id) {
                        state.basis.push(signal_id);
                    }
                    state.revision += 1;
                }
                doc.scope.epoch += 1;
                let items = items_of(&document);
                let resolved = repo::bookkeep(&mut doc, &items)?;
                save(&tx, &notebook_id, &mut document)?;
                repo::save(&tx, &notebook_id, &mut doc)?;
                repo::save_ledger(&tx, &notebook_id, &ledger)?;
                let status = source_status(&tx, &notebook_id, &document.entries[index])?;
                let entry_view = entry_json(
                    &document.entries[index],
                    status,
                    &doc,
                    resolved.get(&existing_id),
                );
                let mut value = view(&tx, &notebook_id, &document, &doc, &ledger)?;
                value["entry"] = entry_view;
                value["duplicate"] = json!(true);
                tx.commit()?;
                return Ok(value);
            }
            if document.entries.len() >= MAX_ENTRIES {
                return Err(ApiError::validation(format!(
                    "学习记忆最多保留 {MAX_ENTRIES} 条，请先删除不再需要的条目"
                )));
            }
            for parent in &depends_on {
                if !items.iter().any(|item| item.id == parent.as_str()) {
                    return Err(ApiError::validation("依赖的记忆条目不在本笔记本中"));
                }
            }
            let timestamp = now();
            let mut entry = StoredEntry {
                id: id(),
                text: text.trim().to_owned(),
                kind: kind.clone(),
                provenance: provenance.clone(),
                source_ref: source_ref.clone(),
                source_rev: None,
                facet,
                slot,
                audience,
                genre,
                language,
                enabled: true,
                created_at: timestamp.clone(),
                updated_at: timestamp,
            };
            // A derived entry is validated and bound to the current source
            // revision before it is stored, so an unknown or foreign source is
            // refused outright and a later source edit marks the entry stale.
            if entry.source_ref.is_some() {
                entry.source_rev = source_stamp(&tx, &notebook_id, &entry)?;
                if entry.source_rev.is_none() {
                    return Err(ApiError::missing("记忆来源"));
                }
            }
            let entry_id = entry.id.clone();
            document.entries.push(entry);
            repo::set_dep(&mut doc, &entry_id, &depends_on);
            let (signal_id, _) = repo::record_signal(
                &mut doc,
                SignalSpec {
                    kind: "declare",
                    actor: actor_of(&provenance),
                    purpose: &purpose,
                    event_key: event_key.as_deref(),
                    object_ref: Some(&entry_id),
                },
            );
            let items = items_of(&document);
            let resolved = repo::bookkeep(&mut doc, &items)?;
            // A new dependent whose basis is already revoked is isolated from
            // the start instead of being injected once and then retracted.
            let revoked = repo::revoked_set(&ledger);
            let unavailable = repo::ancestors(&doc, &entry_id).iter().any(|parent| {
                revoked.contains(parent.as_str())
                    || resolved
                        .get(parent)
                        .is_some_and(|entry| entry.state == repo::STATE_ISOLATED)
            });
            {
                let state = doc
                    .states
                    .get_mut(&entry_id)
                    .expect("bookkeep seeds every item");
                state.origin = origin_of(&provenance).to_owned();
                state.approved_ms = Some(repo::millis());
                state.confirmed = true;
                state.basis.push(signal_id);
                state.revision += 1;
                if unavailable {
                    state.state = repo::STATE_ISOLATED.into();
                    state.reason = Some(repo::REASON_BASIS_REVOKED.into());
                }
            }
            doc.scope.epoch += 1;
            let items = items_of(&document);
            let resolved = repo::bookkeep(&mut doc, &items)?;
            save(&tx, &notebook_id, &mut document)?;
            repo::save(&tx, &notebook_id, &mut doc)?;
            repo::save_ledger(&tx, &notebook_id, &ledger)?;
            let index = document.entries.len() - 1;
            let status = source_status(&tx, &notebook_id, &document.entries[index])?;
            let entry_view = entry_json(
                &document.entries[index],
                status,
                &doc,
                resolved.get(&entry_id),
            );
            let mut value = view(&tx, &notebook_id, &document, &doc, &ledger)?;
            value["entry"] = entry_view;
            tx.commit()?;
            Ok(value)
        })
        .await?;
    Ok(Json(payload))
}

async fn edit(
    State(state): State<AppState>,
    Path((notebook_id, entry_id)): Path<(String, String)>,
    Json(body): Json<Value>,
) -> Result<Json<Value>> {
    let text = body
        .get("text")
        .map(|_| required(&body, "text", MAX_TEXT_CHARS))
        .transpose()?;
    let kind = body
        .get("kind")
        .map(|_| required(&body, "kind", 20))
        .transpose()?;
    if let Some(kind) = kind.as_deref()
        && !KINDS.contains(&kind)
    {
        return Err(ApiError::validation(
            "记忆类型必须是 preference、goal 或 fact",
        ));
    }
    // Re-confirming a derived entry against its current source revision is an
    // explicit user decision, so it is a separate flag instead of an implicit
    // side effect of editing the text.
    let enabled = optional_bool(&body, "enabled")?;
    let confirmed = optional_bool(&body, "confirmed")?.unwrap_or(false);
    let depends_on = optional_ids(&body, "depends_on", MAX_DEPENDS)?;
    if text.is_none() && kind.is_none() && enabled.is_none() && !confirmed && depends_on.is_none() {
        return Err(ApiError::validation(
            "请提供要修改的 text、kind、enabled、confirmed 或 depends_on",
        ));
    }
    let payload = state
        .db(move |db| {
            let tx = db.transaction_with_behavior(TransactionBehavior::Immediate)?;
            store::notebook(&tx, &notebook_id)?;
            let mut document = load(&tx, &notebook_id)?;
            let mut doc = repo::load(&tx, &notebook_id)?;
            let ledger = repo::load_ledger(&tx, &notebook_id)?;
            let index = document
                .entries
                .iter()
                .position(|entry| entry.id == entry_id)
                .ok_or_else(|| ApiError::missing("学习记忆条目"))?;
            let mut changed = false;
            let mut toggled: Option<bool> = None;
            {
                let entry = &mut document.entries[index];
                if let Some(text) = text.as_deref()
                    && entry.text != text.trim()
                {
                    entry.text = text.trim().to_owned();
                    changed = true;
                }
                if let Some(kind) = kind.as_deref()
                    && entry.kind != kind
                {
                    entry.kind = kind.to_owned();
                    changed = true;
                }
                if let Some(enabled) = enabled
                    && entry.enabled != enabled
                {
                    entry.enabled = enabled;
                    toggled = Some(enabled);
                    changed = true;
                }
                if confirmed && entry.source_ref.is_some() {
                    match source_status(&tx, &notebook_id, entry)? {
                        SourceStatus::Missing => return Err(ApiError::missing("记忆来源")),
                        SourceStatus::Current => {}
                        SourceStatus::Changed | SourceStatus::Unconfirmed => {
                            entry.source_rev = source_stamp(&tx, &notebook_id, entry)?;
                            changed = true;
                        }
                    }
                }
                entry.updated_at = now();
            }
            if let Some(parents) = depends_on.as_ref() {
                {
                    let items = items_of(&document);
                    for parent in parents {
                        if !items.iter().any(|item| item.id == parent.as_str()) {
                            return Err(ApiError::validation("依赖的记忆条目不在本笔记本中"));
                        }
                    }
                }
                repo::set_dep(&mut doc, &entry_id, parents);
                changed = true;
            }
            let mut signals: Vec<(&str, &str)> = Vec::new();
            if changed {
                signals.push(("correct", "修改记忆内容或依赖"));
            }
            if let Some(enabled) = toggled {
                signals.push(if enabled {
                    ("choose", "启用此条")
                } else {
                    ("reject", "停用此条")
                });
            }
            if confirmed {
                signals.push(("confirm", "确认来源当前版本"));
            }
            let mut signal_ids = Vec::new();
            for (signal_kind, purpose) in signals {
                let (signal_id, _) = repo::record_signal(
                    &mut doc,
                    SignalSpec {
                        kind: signal_kind,
                        actor: "self",
                        purpose,
                        event_key: None,
                        object_ref: Some(&entry_id),
                    },
                );
                signal_ids.push(signal_id);
            }
            let items = items_of(&document);
            repo::bookkeep(&mut doc, &items)?;
            if changed || confirmed {
                let state = doc
                    .states
                    .get_mut(&entry_id)
                    .expect("bookkeep seeds every item");
                // An explicit confirmation is the correction path for an item
                // whose basis was revoked or whose restore was never accepted.
                if confirmed {
                    state.state = repo::STATE_ACTIVE.into();
                    state.reason = None;
                    state.approved_ms = Some(repo::millis());
                    state.confirmed = true;
                }
                for signal_id in signal_ids {
                    if !state.basis.contains(&signal_id) {
                        state.basis.push(signal_id);
                    }
                }
                state.revision += 1;
            }
            doc.scope.epoch += 1;
            let items = items_of(&document);
            let resolved = repo::bookkeep(&mut doc, &items)?;
            save(&tx, &notebook_id, &mut document)?;
            repo::save(&tx, &notebook_id, &mut doc)?;
            repo::save_ledger(&tx, &notebook_id, &ledger)?;
            // Editing what may be injected invalidates the history that carried
            // the old text, so the same session cut applies.
            if changed || confirmed {
                revoke_lease(&tx, &notebook_id, &document, &resolved)?;
            }
            let status = source_status(&tx, &notebook_id, &document.entries[index])?;
            let entry_view = entry_json(
                &document.entries[index],
                status,
                &doc,
                resolved.get(&entry_id),
            );
            let mut value = view(&tx, &notebook_id, &document, &doc, &ledger)?;
            value["entry"] = entry_view;
            tx.commit()?;
            Ok(value)
        })
        .await?;
    Ok(Json(payload))
}

async fn remove(
    State(state): State<AppState>,
    Path((notebook_id, entry_id)): Path<(String, String)>,
) -> Result<Json<Value>> {
    let payload = state
        .db(move |db| {
            let tx = db.transaction_with_behavior(TransactionBehavior::Immediate)?;
            store::notebook(&tx, &notebook_id)?;
            let mut document = load(&tx, &notebook_id)?;
            let mut doc = repo::load(&tx, &notebook_id)?;
            let mut ledger = repo::load_ledger(&tx, &notebook_id)?;
            let index = document
                .entries
                .iter()
                .position(|entry| entry.id == entry_id)
                .ok_or_else(|| ApiError::missing("学习记忆条目"))?;
            // The closure is computed before the removal, while the edges still
            // exist. It terminates on a dependency cycle.
            let roots: BTreeSet<String> = [entry_id.clone()].into_iter().collect();
            let dependents = repo::dependents(&doc, &roots);
            document.entries.remove(index);
            doc.states.remove(&entry_id);
            repo::record_signal(
                &mut doc,
                SignalSpec {
                    kind: "reject",
                    actor: "self",
                    purpose: "撤销一条学习记忆",
                    event_key: None,
                    object_ref: Some(&entry_id),
                },
            );
            let mut isolated = Vec::new();
            // Never delete the user's own work: a dependent stays visible and
            // is only isolated until the user re-confirms it. The closure is
            // the only behaviour; an isolated item is never sent again.
            repo::isolate(&mut doc, &dependents);
            isolated.extend(dependents.iter().cloned());
            repo::revoke_object(&mut ledger, &entry_id, doc.scope.epoch, "deleted");
            doc.scope.epoch += 1;
            let items = items_of(&document);
            let resolved = repo::bookkeep(&mut doc, &items)?;
            save(&tx, &notebook_id, &mut document)?;
            repo::save(&tx, &notebook_id, &mut doc)?;
            repo::save_ledger(&tx, &notebook_id, &ledger)?;
            // The deleted text may sit in this session's history; the recorded
            // floor cuts the replay immediately, in the same transaction.
            revoke_lease(&tx, &notebook_id, &document, &resolved)?;
            let mut value = view(&tx, &notebook_id, &document, &doc, &ledger)?;
            value["isolated"] = json!(isolated);
            value["revoked"] = json!(true);
            tx.commit()?;
            Ok(value)
        })
        .await?;
    Ok(Json(payload))
}

async fn clear(
    State(state): State<AppState>,
    Path(notebook_id): Path<String>,
) -> Result<Json<Value>> {
    let payload = state
        .db(move |db| {
            let tx = db.transaction_with_behavior(TransactionBehavior::Immediate)?;
            store::notebook(&tx, &notebook_id)?;
            let mut document = load(&tx, &notebook_id)?;
            let mut doc = repo::load(&tx, &notebook_id)?;
            let mut ledger = repo::load_ledger(&tx, &notebook_id)?;
            let ids: Vec<String> = document.entries.iter().map(|entry| entry.id.clone()).collect();
            for entry_id in &ids {
                repo::revoke_object(&mut ledger, entry_id, doc.scope.epoch, "deleted");
            }
            if !ids.is_empty() {
                repo::record_signal(
                    &mut doc,
                    SignalSpec {
                        kind: "reject",
                        actor: "self",
                        purpose: "清空全部学习记忆",
                        event_key: None,
                        object_ref: None,
                    },
                );
            }
            document.entries.clear();
            doc.states.clear();
            doc.deps.clear();
            doc.scope.epoch += 1;
            let items = items_of(&document);
            let resolved = repo::bookkeep(&mut doc, &items)?;
            save(&tx, &notebook_id, &mut document)?;
            repo::save(&tx, &notebook_id, &mut doc)?;
            repo::save_ledger(&tx, &notebook_id, &ledger)?;
            revoke_lease(&tx, &notebook_id, &document, &resolved)?;
            let value = view(&tx, &notebook_id, &document, &doc, &ledger)?;
            tx.commit()?;
            Ok(value)
        })
        .await?;
    Ok(Json(payload))
}

#[cfg(test)]
mod tests {
    use crate::store;
    use rusqlite::{Connection, params};
    use serde_json::json;

    fn create_notebook(db: &Connection, name: &str) -> String {
        store::create_notebook(db, name, "").unwrap()["id"]
            .as_str()
            .unwrap()
            .to_owned()
    }

    fn put_setting(db: &Connection, key: &str, value: serde_json::Value) {
        store::set_setting(db, key, &value.to_string()).unwrap();
    }

    fn get_setting(db: &Connection, key: &str) -> Option<String> {
        store::get_setting(db, key).unwrap()
    }

    fn row_count(db: &Connection, key: &str) -> i64 {
        db.query_row(
            "SELECT COUNT(*) FROM app_settings WHERE key=?1",
            [key],
            |row| row.get(0),
        )
        .unwrap()
    }

    /// One notebook with one of every learning row the delete path purges:
    /// memory, journal, relations, a submitted attempt with a wrong-answer note
    /// and a re-practice scope, plus a help row. The second notebook shares none
    /// of it and must stay untouched.
    fn seed(db: &Connection) -> (String, String, String) {
        let a = create_notebook(db, "A");
        let b = create_notebook(db, "B");
        put_setting(
            db,
            &format!("memory.v1:{a}"),
            json!({"enabled":true,"entries":[
                {"id":"e1","text":"tide fact","kind":"fact","provenance":"user_entered","enabled":true}]}),
        );
        put_setting(
            db,
            &format!("memory.v1:{b}"),
            json!({"enabled":true,"entries":[]}),
        );
        put_setting(
            db,
            &format!("learning.journal.v1:{a}:2026-12-14"),
            json!({"day":"2026-12-14","body":"JOURNAL-A"}),
        );
        put_setting(
            db,
            &format!("learning.relations.v1:{a}"),
            json!({"edges":[]}),
        );
        let quiz = "quiz-a";
        let attempt = "attempt-a";
        db.execute(
            "INSERT INTO quizzes(id,notebook_id,title,current_revision,updated_at) VALUES(?1,?2,'q',1,'t')",
            params![quiz, a],
        )
        .unwrap();
        db.execute(
            "INSERT INTO quiz_revisions(quiz_id,revision,questions_json,question_count,created_at) VALUES(?1,1,'[]',1,'t')",
            [quiz],
        )
        .unwrap();
        db.execute(
            "INSERT INTO quiz_attempts(id,quiz_id,revision,version,status,answers_json,result_json,answered,correct,updated_at)
             VALUES(?1,?2,1,1,'submitted','[]','{\"correct\":1,\"total\":1,\"feedback\":[{\"question_id\":\"q1\",\"correct\":false}]}',1,0,'t')",
            params![attempt, quiz],
        )
        .unwrap();
        put_setting(
            db,
            &format!("quiz.error_note.v1:{attempt}:q1"),
            json!({"note":"条件看反了","updated_at":"t"}),
        );
        put_setting(
            db,
            &format!("quiz.practice.v1:{quiz}:{attempt}"),
            json!({"source_attempt_id":attempt,"question_ids":["q1"],"created_at":"t"}),
        );
        db.execute(
            "INSERT INTO quiz_attempt_help(attempt_id,question_id,kind,created_at) VALUES(?1,'q1','hint','t')",
            [attempt],
        )
        .unwrap();
        (a, b, attempt.to_owned())
    }

    #[test]
    fn an_interrupted_notebook_deletion_rolls_back_every_owned_row() {
        let mut db = Connection::open_in_memory().unwrap();
        store::initialize(&db).unwrap();
        let (a, b, attempt) = seed(&db);
        // The deletion has already run every purge when its last statement
        // fails. One transaction means every purge rolls back with it, and A
        // stays readable with all of its learning rows.
        db.execute_batch(
            "CREATE TRIGGER refuse_notebook_delete BEFORE DELETE ON notebooks
             BEGIN SELECT RAISE(ABORT, 'injected'); END;",
        )
        .unwrap();
        let tx = db.transaction().unwrap();
        assert!(
            crate::api::delete_notebook_rows(&tx, &a).is_err(),
            "the injected failure must abort the deletion"
        );
        drop(tx); // rollback
        assert!(
            store::notebook(&db, &a).is_ok(),
            "A must stay readable after a failed deletion"
        );
        assert!(store::notebook(&db, &b).is_ok());
        assert!(get_setting(&db, &format!("memory.v1:{a}")).is_some());
        assert!(get_setting(&db, &format!("learning.journal.v1:{a}:2026-12-14")).is_some());
        assert!(get_setting(&db, &format!("learning.relations.v1:{a}")).is_some());
        assert_eq!(
            row_count(&db, &format!("quiz.error_note.v1:{attempt}:q1")),
            1
        );
        assert_eq!(
            row_count(&db, &format!("quiz.practice.v1:quiz-a:{attempt}")),
            1
        );
        assert_eq!(
            db.query_row("SELECT COUNT(*) FROM quiz_attempt_help", [], |r| r
                .get::<_, i64>(0))
                .unwrap(),
            1
        );
        db.execute_batch("DROP TRIGGER refuse_notebook_delete")
            .unwrap();

        let tx = db.transaction().unwrap();
        crate::api::delete_notebook_rows(&tx, &a).unwrap();
        tx.commit().unwrap();
        assert!(
            store::notebook(&db, &a).is_err(),
            "A is gone after the uninterrupted deletion"
        );
        assert!(store::notebook(&db, &b).is_ok(), "B is untouched");
        assert_eq!(row_count(&db, &format!("memory.v1:{a}")), 0);
        assert_eq!(
            row_count(&db, &format!("learning.journal.v1:{a}:2026-12-14")),
            0
        );
        assert_eq!(row_count(&db, &format!("learning.relations.v1:{a}")), 0);
        assert_eq!(
            row_count(&db, &format!("quiz.error_note.v1:{attempt}:q1")),
            0
        );
        assert_eq!(
            row_count(&db, &format!("quiz.practice.v1:quiz-a:{attempt}")),
            0
        );
        assert_eq!(
            db.query_row("SELECT COUNT(*) FROM quiz_attempt_help", [], |r| r
                .get::<_, i64>(0))
                .unwrap(),
            0
        );
        assert!(get_setting(&db, &format!("memory.v1:{b}")).is_some());
    }

    #[test]
    fn unprovable_rows_are_reported_and_never_deleted() {
        let mut db = Connection::open_in_memory().unwrap();
        store::initialize(&db).unwrap();
        let (a, _b, _attempt) = seed(&db);
        put_setting(
            &db,
            "quiz.error_note.v1:gone-attempt:q9",
            json!({"note":"orphan note","updated_at":"t"}),
        );
        put_setting(
            &db,
            "quiz.practice.v1:gone-quiz:gone-attempt",
            json!({"source_attempt_id":"gone-attempt","question_ids":["q9"],"created_at":"t"}),
        );
        db.execute(
            "INSERT INTO quiz_attempt_help(attempt_id,question_id,kind,created_at) VALUES('gone-attempt','q9','hint','t')",
            [],
        )
        .unwrap();
        put_setting(
            &db,
            "memory.v1:gone-notebook",
            json!({"enabled":true,"entries":[]}),
        );

        let tx = db.transaction().unwrap();
        let purged = crate::api::delete_notebook_rows(&tx, &a).unwrap();
        tx.commit().unwrap();
        assert_eq!(
            purged["wrong_answer_notes"],
            json!(1),
            "only the owned note is purged"
        );
        assert_eq!(purged["practice_scopes"], json!(1));
        assert_eq!(purged["help_rows"], json!(1));
        // The unprovable rows survive, and each inventory reports its own kind.
        assert!(get_setting(&db, "quiz.error_note.v1:gone-attempt:q9").is_some());
        assert!(get_setting(&db, "quiz.practice.v1:gone-quiz:gone-attempt").is_some());
        assert_eq!(
            db.query_row("SELECT COUNT(*) FROM quiz_attempt_help", [], |r| r
                .get::<_, i64>(0))
                .unwrap(),
            1
        );
        assert!(get_setting(&db, "memory.v1:gone-notebook").is_some());
        let wrong = crate::quizzes::wrong_answer_orphans(&db).unwrap();
        assert_eq!((wrong.notes, wrong.practice_scopes), (1, 1));
        assert_eq!(crate::learning::count_orphan_help(&db).unwrap(), 1);
        assert_eq!(crate::memory::count_orphans(&db).unwrap(), 1);
        assert_eq!(crate::learning::count_orphan_journal(&db).unwrap(), 0);
        assert_eq!(crate::learning::count_orphan_relations(&db).unwrap(), 0);
    }
}
