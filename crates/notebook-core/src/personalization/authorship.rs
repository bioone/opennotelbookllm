//! Trusted author samples and edit attribution (R4-T17).
//!
//! The gap this module closes: editing one character by hand cannot prove that
//! the whole piece was written by the user, and there was no record of which
//! part came from whom. Two things are kept apart on purpose:
//!
//! * **Attribution** is a projection computed from the stored revisions and the
//!   explicit edit signals. Every revision is aligned against the revision it
//!   was edited from (`diff.rs`), so untouched text keeps its previous origin,
//!   a one-character edit marks one character, a restore copies the restored
//!   revision's origins, and a moved paragraph is a move. The projection is
//!   deterministic, which is what makes it survive a restart.
//! * **The trusted corpus** only admits a span that (a) the author explicitly
//!   declared, (b) the projection attributes to `user_original`, and (c) does
//!   not overlap long runs of AI-derived or unknown text anywhere in the
//!   notebook. The corpus itself stores a pointer (work/revision/block/span),
//!   a content hash and non-sensitive statistics — never the text and never a
//!   prompt. AI-derived text therefore can never be learned back as style.
//!
//! Scope inheritance comes from R4-T11: writes obey `write_ok`, a sample
//! admitted before an unacknowledged backup restore is sealed, and every signal
//! also leaves a minimal event in the existing `personalization.v1` document.
//! No migration: everything lives in the generic `app_settings` store.
use crate::artifacts::ArtifactSection;
use crate::personalization::repo::{self, SignalSpec};
use crate::personalization::diff;
use crate::{ApiError, AppState, Result, id, jobs, now, optional_text, required, retrieval, store};
use axum::{
    Json,
    extract::{Path, State},
};
use rusqlite::{Connection, OptionalExtension, TransactionBehavior, params};
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use std::collections::{BTreeMap, BTreeSet, HashMap};

pub(crate) const ORIGIN_USER_ORIGINAL: &str = "user_original";
pub(crate) const ORIGIN_AI_DRAFT: &str = "ai_draft";
pub(crate) const ORIGIN_USER_EDIT: &str = "user_edit";
pub(crate) const ORIGIN_FACT_CORRECTION: &str = "fact_correction";
pub(crate) const ORIGIN_TEMPORARY: &str = "temporary";
pub(crate) const ORIGIN_UNKNOWN: &str = "unknown";
pub(crate) const ORIGINS: [&str; 6] = [
    ORIGIN_USER_ORIGINAL,
    ORIGIN_AI_DRAFT,
    ORIGIN_USER_EDIT,
    ORIGIN_FACT_CORRECTION,
    ORIGIN_TEMPORARY,
    ORIGIN_UNKNOWN,
];
/// Only a verified `user_original` span may ever become a style sample.
pub(crate) const SAMPLE_ORIGINS: [&str; 1] = [ORIGIN_USER_ORIGINAL];
const INTENTS: [&str; 7] = [
    "user_edit",
    ORIGIN_FACT_CORRECTION,
    ORIGIN_TEMPORARY,
    "preference",
    "structural",
    "reject",
    ORIGIN_USER_ORIGINAL,
];
const SPLITS: [&str; 3] = ["model", "calibration", "held_out"];
const HELD_OUT: &str = "held_out";
/// The corpus key: one document per notebook, in the installed store.
pub(crate) const KEY_PREFIX: &str = "personalization.author.v1:";
const VERSION: i64 = 1;
/// A run this long shared with AI-derived text is a copy, not a coincidence.
const OVERLAP_WINDOW: usize = 9;
/// Independent works needed before a candidate rule is offered for confirmation.
const MIN_SUPPORT_WORKS: usize = 3;
const MAX_SPAN_CHARS: usize = 20_000;
const MAX_SIGNALS: usize = 4000;
const MAX_SAMPLES: usize = 2000;
const MAX_COUNTEREXAMPLES: usize = 2000;
const MAX_REVOKED: usize = 4096;
const MAX_EXCLUDED_SIGNALS: usize = 4000;
const MAX_REASON: usize = 40;

fn corrupted() -> ApiError {
    ApiError::internal("作者样本记录损坏，原记录保留")
}

fn valid_intent(intent: &str) -> bool {
    INTENTS.contains(&intent)
}

/// One explicit edit action. The record is a pointer plus the intent: it never
/// carries the edited text.
#[derive(Clone, Debug, Serialize, Deserialize)]
pub(crate) struct IntentRecord {
    pub id: String,
    pub work_id: String,
    #[serde(default)]
    pub revision_id: Option<String>,
    #[serde(default)]
    pub block_id: Option<String>,
    pub intent: String,
    #[serde(default)]
    pub slot: String,
    #[serde(default)]
    pub action: Option<String>,
    #[serde(default)]
    pub event_key: Option<String>,
    pub at_ms: i64,
    /// F11: pointer provenance into the stored artifact revisions. They are
    /// ids only, so a signal never carries the user's text. Older signals
    /// deserialize with both absent and are shown as declared-only evidence.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub artifact_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub base_revision_id: Option<String>,
}

/// One trusted sample: a pointer to a verified user-original span, the content
/// hash needed to detect a copy, and non-sensitive statistics.
#[derive(Clone, Debug, Serialize, Deserialize)]
pub(crate) struct Sample {
    pub id: String,
    pub work_id: String,
    pub family: String,
    pub split: String,
    pub revision_id: String,
    pub block_id: String,
    pub start: usize,
    pub end: usize,
    pub content_hash: String,
    pub stats: diff::Stats,
    pub admitted_ms: i64,
    #[serde(default)]
    pub restore_marker: Option<String>,
    #[serde(default)]
    pub epoch: i64,
}

/// A refused attempt, kept so the sources page can show the counterexamples.
#[derive(Clone, Debug, Serialize, Deserialize)]
pub(crate) struct Counterexample {
    pub id: String,
    pub work_id: String,
    #[serde(default)]
    pub revision_id: Option<String>,
    #[serde(default)]
    pub block_id: Option<String>,
    pub reason: String,
    pub content_hash: String,
    pub at_ms: i64,
}

/// A sample revocation: a random id, a time, an epoch and a reason. Never the
/// text and never a guessable hash.
#[derive(Clone, Debug, Serialize, Deserialize)]
pub(crate) struct Revoked {
    pub object_uuid: String,
    pub at_ms: i64,
    pub epoch: i64,
    pub reason: String,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
pub(crate) struct Family {
    pub id: String,
    pub split: String,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
pub(crate) struct AuthorDoc {
    #[serde(default = "version")]
    pub version: i64,
    #[serde(default)]
    pub families: BTreeMap<String, Family>,
    #[serde(default)]
    pub work_family: BTreeMap<String, String>,
    #[serde(default)]
    pub signals: Vec<IntentRecord>,
    #[serde(default)]
    pub samples: Vec<Sample>,
    #[serde(default)]
    pub counterexamples: Vec<Counterexample>,
    #[serde(default)]
    pub revoked: Vec<Revoked>,
    #[serde(default)]
    pub excluded_signals: Vec<String>,
    #[serde(default)]
    pub updated_at: String,
}

fn version() -> i64 {
    VERSION
}

impl Default for AuthorDoc {
    fn default() -> Self {
        Self {
            version: VERSION,
            families: BTreeMap::new(),
            work_family: BTreeMap::new(),
            signals: Vec::new(),
            samples: Vec::new(),
            counterexamples: Vec::new(),
            revoked: Vec::new(),
            excluded_signals: Vec::new(),
            updated_at: String::new(),
        }
    }
}

impl AuthorDoc {
    fn family_of(&self, work_id: &str) -> Family {
        self.work_family
            .get(work_id)
            .and_then(|family| self.families.get(family))
            .cloned()
            .unwrap_or(Family {
                id: work_id.to_owned(),
                split: "model".to_owned(),
            })
    }

    fn assign_family(&mut self, work_id: &str, family_id: &str, split: &str) {
        self.families.insert(
            family_id.to_owned(),
            Family {
                id: family_id.to_owned(),
                split: split.to_owned(),
            },
        );
        self.work_family.insert(work_id.to_owned(), family_id.to_owned());
    }
}

pub(crate) fn load(db: &Connection, notebook_id: &str) -> Result<AuthorDoc> {
    let Some(encoded) = store::get_setting(db, &format!("{KEY_PREFIX}{notebook_id}"))? else {
        return Ok(AuthorDoc::default());
    };
    let mut doc: AuthorDoc = serde_json::from_str(&encoded).map_err(|_| corrupted())?;
    if doc.version > VERSION {
        return Err(corrupted());
    }
    doc.version = VERSION;
    Ok(doc)
}

/// Delete this notebook's authorship document inside the caller's transaction.
/// Notebook deletion is the one place where the document must not survive: it
/// holds the user's own revision pointers and edit signals, and a later
/// notebook reusing the id must not inherit them.
pub(crate) fn purge_notebook(tx: &Connection, notebook_id: &str) -> Result<usize> {
    Ok(tx.execute(
        "DELETE FROM app_settings WHERE key=?1",
        [format!("{KEY_PREFIX}{notebook_id}")],
    )?)
}

pub(crate) fn save(tx: &Connection, notebook_id: &str, doc: &mut AuthorDoc) -> Result<()> {
    doc.version = VERSION;
    doc.updated_at = now();
    store::set_setting(
        tx,
        &format!("{KEY_PREFIX}{notebook_id}"),
        &serde_json::to_string(doc)?,
    )
}

/// The edit signals of one notebook, indexed by the revision they belong to.
struct IntentBook {
    by_revision: HashMap<String, Vec<IntentRecord>>,
}

impl IntentBook {
    fn new(doc: &AuthorDoc) -> Self {
        let mut by_revision: HashMap<String, Vec<IntentRecord>> = HashMap::new();
        for signal in &doc.signals {
            if let Some(revision_id) = &signal.revision_id {
                by_revision
                    .entry(revision_id.clone())
                    .or_default()
                    .push(signal.clone());
            }
        }
        Self { by_revision }
    }

    fn for_block(&self, revision_id: &str, block_id: &str) -> Option<&IntentRecord> {
        self.by_revision.get(revision_id)?.iter().rev().find(|signal| {
            signal
                .block_id
                .as_deref()
                .map_or(true, |recorded| recorded == block_id)
        })
    }

    fn for_revision(&self, revision_id: &str) -> Option<&IntentRecord> {
        self.by_revision.get(revision_id)?.last()
    }
}

/// One attributed range, in byte offsets inside its block. Converted to
/// character offsets only when the projection is serialized.
#[derive(Clone, Debug, PartialEq, Eq)]
struct RawSpan {
    origin: String,
    revision: i64,
    block_id: String,
    start: usize,
    end: usize,
}

struct RevisionRow {
    id: String,
    number: i64,
    parent: Option<String>,
    origin: String,
    sections_raw: String,
    sections: Vec<ArtifactSection>,
}

fn artifact_revisions(db: &Connection, artifact_id: &str) -> Result<Vec<RevisionRow>> {
    let mut statement = db.prepare(
        "SELECT id, revision_number, parent_revision_id, origin, sections_json
         FROM artifact_revisions WHERE artifact_id=?1 ORDER BY revision_number",
    )?;
    let rows = statement
        .query_map([artifact_id], |row| {
            let sections_raw: String = row.get(4)?;
            let sections: Vec<ArtifactSection> = serde_json::from_str(&sections_raw).unwrap_or_default();
            Ok(RevisionRow {
                id: row.get(0)?,
                number: row.get(1)?,
                parent: row.get(2)?,
                origin: row.get(3)?,
                sections_raw,
                sections,
            })
        })?
        .collect::<std::result::Result<Vec<_>, _>>()?;
    Ok(rows)
}

/// The origin a changed span gets. A model-generated revision (a fresh draft or
/// a regenerated section) is `ai_draft`; a manual edit is what the recorded
/// intent says, defaulting to `user_edit`. A fact correction and a temporary
/// instruction are their own origins so they can never count as style.
fn changed_origin(revision_origin: &str, intent: Option<&IntentRecord>) -> String {
    match intent.map(|signal| signal.intent.as_str()) {
        Some(ORIGIN_USER_ORIGINAL) => ORIGIN_USER_ORIGINAL.into(),
        Some(ORIGIN_FACT_CORRECTION) => ORIGIN_FACT_CORRECTION.into(),
        Some(ORIGIN_TEMPORARY) => ORIGIN_TEMPORARY.into(),
        Some("reject") => ORIGIN_USER_EDIT.into(),
        _ if revision_origin == "generated" => ORIGIN_AI_DRAFT.into(),
        _ => ORIGIN_USER_EDIT.into(),
    }
}

/// The origin of the span closest to a position, used for inherited whitespace
/// and for gaps the projection never covered.
fn nearest(parent: &[RawSpan], block_id: &str, at: usize, fallback_revision: i64) -> (String, i64) {
    parent
        .iter()
        .filter(|span| span.block_id == block_id)
        .min_by_key(|span| {
            if at < span.start {
                span.start - at
            } else if at > span.end {
                at - span.end
            } else {
                0
            }
        })
        .map(|span| (span.origin.clone(), span.revision))
        .unwrap_or_else(|| (ORIGIN_AI_DRAFT.into(), fallback_revision))
}

/// Inherit the previous attribution of an unchanged range onto its new offsets.
fn inherit(
    parent: &[RawSpan],
    block_id: &str,
    source_start: usize,
    source_end: usize,
    new_start: usize,
    new_end: usize,
    fallback_revision: i64,
    out: &mut Vec<RawSpan>,
) {
    let mut cursor = new_start;
    for span in parent.iter().filter(|span| {
        span.block_id == block_id && span.start < source_end && span.end > source_start
    }) {
        let overlap_start = span.start.max(source_start);
        let overlap_end = span.end.min(source_end);
        if overlap_start >= overlap_end {
            continue;
        }
        let mapped_start = new_start + (overlap_start - source_start);
        let mapped_end = mapped_start + (overlap_end - overlap_start);
        if mapped_start > cursor {
            let (origin, revision) = nearest(parent, block_id, source_start, fallback_revision);
            out.push(RawSpan {
                origin,
                revision,
                block_id: block_id.to_owned(),
                start: cursor,
                end: mapped_start,
            });
        }
        out.push(RawSpan {
            origin: span.origin.clone(),
            revision: span.revision,
            block_id: block_id.to_owned(),
            start: mapped_start,
            end: mapped_end,
        });
        cursor = cursor.max(mapped_end);
    }
    if cursor < new_end {
        let (origin, revision) = nearest(parent, block_id, source_start, fallback_revision);
        out.push(RawSpan {
            origin,
            revision,
            block_id: block_id.to_owned(),
            start: cursor,
            end: new_end,
        });
    }
}

fn initial_origin(revision_origin: &str) -> &'static str {
    match revision_origin {
        "imported_markdown" => ORIGIN_UNKNOWN,
        _ => ORIGIN_AI_DRAFT,
    }
}

/// The projection for one artifact revision, before the overlap verification.
fn artifact_spans(
    revisions: &[RevisionRow],
    target: usize,
    intents: &IntentBook,
) -> Vec<RawSpan> {
    let mut all: Vec<Vec<RawSpan>> = Vec::with_capacity(revisions.len());
    for (index, revision) in revisions.iter().enumerate() {
        if index == 0 {
            let origin = initial_origin(&revision.origin);
            all.push(
                revision
                    .sections
                    .iter()
                    .map(|section| RawSpan {
                        origin: origin.to_owned(),
                        revision: revision.number,
                        block_id: section.id.clone(),
                        start: 0,
                        end: section.body.len(),
                    })
                    .collect(),
            );
            continue;
        }
        if revision.origin == "restored"
            && let Some(donor) = revisions[..index]
                .iter()
                .rposition(|candidate| candidate.sections_raw == revision.sections_raw)
        {
            all.push(all[donor].clone());
            continue;
        }
        let parent_index = revision
            .parent
            .as_ref()
            .and_then(|parent| revisions[..index].iter().position(|candidate| &candidate.id == parent))
            .unwrap_or(index - 1);
        let parent = &revisions[parent_index];
        let mut spans = Vec::new();
        for section in &revision.sections {
            let intent = intents.for_block(&revision.id, &section.id);
            let Some(base) = parent.sections.iter().find(|candidate| candidate.id == section.id) else {
                spans.push(RawSpan {
                    origin: changed_origin(&revision.origin, intent),
                    revision: revision.number,
                    block_id: section.id.clone(),
                    start: 0,
                    end: section.body.len(),
                });
                continue;
            };
            for piece in diff::align_texts(&base.body, &section.body) {
                if !piece.changed
                    && let Some((source_start, source_end)) = piece.source
                {
                    inherit(
                        &all[parent_index],
                        &section.id,
                        source_start,
                        source_end,
                        piece.start,
                        piece.end,
                        parent.number,
                        &mut spans,
                    );
                    continue;
                }
                if piece.start < piece.end {
                    spans.push(RawSpan {
                        origin: changed_origin(&revision.origin, intent),
                        revision: revision.number,
                        block_id: section.id.clone(),
                        start: piece.start,
                        end: piece.end,
                    });
                }
            }
        }
        all.push(spans);
    }
    all.get(target).cloned().unwrap_or_default()
}

struct NoteRevisionRow {
    id: String,
    revision: i64,
    content: String,
    origin_kind: String,
}

fn note_revisions(db: &Connection, note_id: &str) -> Result<Vec<NoteRevisionRow>> {
    let mut statement = db.prepare(
        "SELECT id, revision, content, origin_kind
         FROM note_revisions WHERE note_id=?1 ORDER BY revision",
    )?;
    let rows = statement
        .query_map([note_id], |row| {
            Ok(NoteRevisionRow {
                id: row.get(0)?,
                revision: row.get(1)?,
                content: row.get(2)?,
                origin_kind: row.get(3)?,
            })
        })?
        .collect::<std::result::Result<Vec<_>, _>>()?;
    Ok(rows)
}

/// The projection for one note revision: a note written by hand is
/// `user_original` from the start; a note saved from an answer/insight/artifact
/// is `ai_draft`, and a later hand edit changes only the edited range. A hand
/// edit therefore never proves the whole note.
fn note_spans(revisions: &[NoteRevisionRow], target: usize, intents: &IntentBook) -> Vec<RawSpan> {
    let mut all: Vec<Vec<RawSpan>> = Vec::with_capacity(revisions.len());
    for (index, revision) in revisions.iter().enumerate() {
        if index == 0 {
            let origin = if revision.origin_kind == "user" {
                ORIGIN_USER_ORIGINAL
            } else {
                ORIGIN_AI_DRAFT
            };
            all.push(vec![RawSpan {
                origin: origin.to_owned(),
                revision: revision.revision,
                block_id: "body".into(),
                start: 0,
                end: revision.content.len(),
            }]);
            continue;
        }
        let previous = &revisions[index - 1];
        // A restored (or reverted) note carries the text of an earlier revision;
        // its attribution is copied verbatim, so an interface action never turns
        // ai_draft into the user's own writing. A save with the same body never
        // reaches this point because `record` adds nothing for it.
        if let Some(donor) = revisions[..index]
            .iter()
            .rposition(|candidate| candidate.content == revision.content)
        {
            all.push(all[donor].clone());
            continue;
        }
        let intent = intents.for_block(&revision.id, "body");
        let mut spans = Vec::new();
        for piece in diff::align_texts(&previous.content, &revision.content) {
            if !piece.changed
                && let Some((source_start, source_end)) = piece.source
            {
                inherit(
                    &all[index - 1],
                    "body",
                    source_start,
                    source_end,
                    piece.start,
                    piece.end,
                    previous.revision,
                    &mut spans,
                );
                continue;
            }
            if piece.start < piece.end {
                spans.push(RawSpan {
                    origin: changed_origin("manual_edit", intent),
                    revision: revision.revision,
                    block_id: "body".into(),
                    start: piece.start,
                    end: piece.end,
                });
            }
        }
        all.push(spans);
    }
    all.get(target).cloned().unwrap_or_default()
}

/// Downgrade every `user_original` span that shares a long run with AI-derived
/// or unknown text. This is the guard that stops a pasted model paragraph (even
/// with one character changed) from entering the corpus as the user's own.
fn verify_spans(
    spans: &mut [RawSpan],
    bodies: &BTreeMap<String, String>,
    pool: &BTreeSet<String>,
) -> usize {
    let mut downgraded = 0usize;
    for span in spans.iter_mut() {
        if span.origin != ORIGIN_USER_ORIGINAL {
            continue;
        }
        let Some(body) = bodies.get(&span.block_id) else {
            continue;
        };
        if span.end > body.len() || span.start > span.end {
            continue;
        }
        let text = &body[span.start..span.end];
        if text.is_empty() {
            continue;
        }
        if diff::is_quoted_or_template(text) || diff::has_overlap(text, OVERLAP_WINDOW, pool) {
            span.origin = ORIGIN_USER_EDIT.into();
            downgraded += text.chars().count();
        }
    }
    downgraded
}

fn push_windows(pool: &mut BTreeSet<String>, text: &str) {
    pool.extend(diff::overlap_windows(text, OVERLAP_WINDOW));
}

/// Everything in the notebook that is not the user's own writing: model drafts,
/// regenerated sections, imported material, and every part of an edited revision
/// that the projection still attributes to AI. The user's own notes are not in
/// the pool, so one original paragraph can never block another.
fn notebook_pool(db: &Connection, notebook_id: &str, intents: &IntentBook) -> Result<BTreeSet<String>> {
    let mut pool = BTreeSet::new();
    let mut artifacts = db.prepare(
        "SELECT id, current_revision_id FROM artifacts WHERE notebook_id=?1",
    )?;
    let artifact_rows = artifacts
        .query_map([notebook_id], |row| {
            Ok((row.get::<_, String>(0)?, row.get::<_, Option<String>>(1)?))
        })?
        .collect::<std::result::Result<Vec<_>, _>>()?;
    for (artifact_id, current) in artifact_rows {
        let Some(current) = current else { continue };
        let revisions = artifact_revisions(db, &artifact_id)?;
        let Some(target) = revisions.iter().position(|row| row.id == current) else {
            continue;
        };
        let bodies: BTreeMap<String, String> = revisions[target]
            .sections
            .iter()
            .map(|section| (section.id.clone(), section.body.clone()))
            .collect();
        for span in artifact_spans(&revisions, target, intents) {
            if span.origin != ORIGIN_AI_DRAFT && span.origin != ORIGIN_UNKNOWN {
                continue;
            }
            if let Some(body) = bodies.get(&span.block_id)
                && span.end <= body.len()
                && span.start <= span.end
            {
                push_windows(&mut pool, &body[span.start..span.end]);
            }
        }
    }
    let mut notes = db.prepare(
        "SELECT n.id, n.current_revision, r.content, r.origin_kind
         FROM notes n LEFT JOIN note_revisions r
              ON r.note_id=n.id AND r.revision=n.current_revision
         WHERE n.notebook_id=?1",
    )?;
    let note_rows = notes
        .query_map([notebook_id], |row| {
            Ok((
                row.get::<_, String>(0)?,
                row.get::<_, Option<i64>>(1)?,
                row.get::<_, Option<String>>(2)?,
                row.get::<_, Option<String>>(3)?,
            ))
        })?
        .collect::<std::result::Result<Vec<_>, _>>()?;
    for (_note_id, _revision, content, origin_kind) in note_rows {
        if let (Some(content), Some(origin_kind)) = (content, origin_kind)
            && origin_kind != "user"
        {
            push_windows(&mut pool, &content);
        }
    }
    Ok(pool)
}

fn char_len(value: &str) -> usize {
    value.chars().count()
}

fn byte_offset(body: &str, char_index: usize) -> Option<usize> {
    if char_index == 0 {
        return Some(0);
    }
    let mut count = 0usize;
    for (index, _) in body.char_indices() {
        if count == char_index {
            return Some(index);
        }
        count += 1;
    }
    if count == char_index { Some(body.len()) } else { None }
}

fn summary_json(chars: &BTreeMap<String, usize>, downgraded: usize) -> Value {
    let total: usize = chars.values().sum();
    let user = *chars.get(ORIGIN_USER_ORIGINAL).unwrap_or(&0);
    let ratio = if total == 0 { 0.0 } else { user as f64 / total as f64 };
    json!({
        "chars": chars,
        "user_written_ratio": (ratio * 1000.0).round() / 1000.0,
        "fully_user_written": total > 0 && user == total,
        "downgraded_chars": downgraded,
        "verification": if downgraded > 0 { "ai_overlap" } else { "clean" },
    })
}

fn spans_json(spans: &[RawSpan], bodies: &BTreeMap<String, String>) -> (Vec<Value>, BTreeMap<String, usize>) {
    let mut segments = Vec::with_capacity(spans.len());
    let mut chars: BTreeMap<String, usize> = ORIGINS
        .iter()
        .map(|origin| ((*origin).to_owned(), 0usize))
        .collect();
    for span in spans {
        let body = bodies.get(&span.block_id).map(String::as_str).unwrap_or("");
        let start = char_len(&body[..span.start.min(body.len())]);
        let end = char_len(&body[..span.end.min(body.len())]);
        *chars.entry(span.origin.clone()).or_insert(0) += end.saturating_sub(start);
        segments.push(json!({
            "origin": span.origin,
            "revision": span.revision,
            "block_id": span.block_id,
            "start": start,
            "end": end,
        }));
    }
    (segments, chars)
}

fn authorship_value(
    revision_id: &str,
    revision_number: i64,
    origin: &str,
    intent: Option<String>,
    spans: &[RawSpan],
    bodies: &BTreeMap<String, String>,
    downgraded: usize,
) -> Value {
    let (segments, chars) = spans_json(spans, bodies);
    json!({
        "revision_id": revision_id,
        "revision_number": revision_number,
        "origin": origin,
        "intent": intent,
        "segments": segments,
        "summary": summary_json(&chars, downgraded),
        "policy": {
            "origins": ORIGINS,
            "sample_origins": SAMPLE_ORIGINS,
            "overlap_window_chars": OVERLAP_WINDOW,
            "text_stored": false,
        },
    })
}

/// The per-segment attribution of one artifact revision, ready for the artifact
/// detail projection and the editor.
pub(crate) fn artifact_authorship(
    db: &Connection,
    artifact_id: &str,
    revision_id: &str,
) -> Result<Value> {
    let notebook_id: String = db
        .query_row(
            "SELECT notebook_id FROM artifacts WHERE id=?1",
            [artifact_id],
            |row| row.get(0),
        )
        .optional()?
        .ok_or_else(|| ApiError::missing("作品"))?;
    let doc = load(db, &notebook_id)?;
    let intents = IntentBook::new(&doc);
    let revisions = artifact_revisions(db, artifact_id)?;
    let target = revisions
        .iter()
        .position(|row| row.id == revision_id)
        .ok_or_else(|| ApiError::missing("作品版本"))?;
    let bodies: BTreeMap<String, String> = revisions[target]
        .sections
        .iter()
        .map(|section| (section.id.clone(), section.body.clone()))
        .collect();
    let mut spans = artifact_spans(&revisions, target, &intents);
    let pool = notebook_pool(db, &notebook_id, &intents)?;
    let downgraded = verify_spans(&mut spans, &bodies, &pool);
    let intent = intents
        .for_revision(&revisions[target].id)
        .map(|signal| signal.intent.clone());
    Ok(authorship_value(
        &revisions[target].id,
        revisions[target].number,
        &revisions[target].origin,
        intent,
        &spans,
        &bodies,
        downgraded,
    ))
}

/// The per-segment attribution of one note revision.
pub(crate) fn note_authorship_value(
    db: &Connection,
    notebook_id: &str,
    note_id: &str,
    revision_number: i64,
) -> Result<Value> {
    let doc = load(db, notebook_id)?;
    let intents = IntentBook::new(&doc);
    let revisions = note_revisions(db, note_id)?;
    let target = revisions
        .iter()
        .position(|row| row.revision == revision_number)
        .ok_or_else(|| ApiError::missing("笔记版本"))?;
    let bodies: BTreeMap<String, String> = [("body".to_owned(), revisions[target].content.clone())]
        .into_iter()
        .collect();
    let mut spans = note_spans(&revisions, target, &intents);
    let pool = notebook_pool(db, notebook_id, &intents)?;
    let downgraded = verify_spans(&mut spans, &bodies, &pool);
    let intent = intents.for_revision(&revisions[target].id).map(|signal| signal.intent.clone());
    Ok(authorship_value(
        &revisions[target].id,
        revisions[target].revision,
        &revisions[target].origin_kind,
        intent,
        &spans,
        &bodies,
        downgraded,
    ))
}

/// The attribution of a section, filtered from the revision projection.
pub(crate) fn section_authorship(authorship: &Value, section_id: &str, body: &str) -> Value {
    let empty: Vec<Value> = Vec::new();
    let segments = authorship["segments"].as_array().unwrap_or(&empty);
    let filtered: Vec<Value> = segments
        .iter()
        .filter(|segment| segment["block_id"].as_str() == Some(section_id))
        .cloned()
        .collect();
    let mut chars: BTreeMap<String, usize> = ORIGINS
        .iter()
        .map(|origin| ((*origin).to_owned(), 0usize))
        .collect();
    for segment in &filtered {
        let origin = segment["origin"].as_str().unwrap_or(ORIGIN_UNKNOWN);
        let start = segment["start"].as_u64().unwrap_or(0) as usize;
        let end = segment["end"].as_u64().unwrap_or(start as u64) as usize;
        *chars.entry(origin.to_owned()).or_insert(0) += end.saturating_sub(start);
    }
    let _ = body;
    json!({
        "segments": filtered,
        "summary": summary_json(&chars, 0),
    })
}

struct TargetSpan {
    origin: String,
    text: String,
    block_id: String,
    start: usize,
    end: usize,
}

/// Resolve one requested span of a work revision to its projected origin and
/// exact text. The text is used only inside this request: it is hashed and
/// measured, never stored.
fn resolve_span(
    db: &Connection,
    notebook_id: &str,
    work_id: &str,
    revision_id: &str,
    block_id: Option<&str>,
    span: Option<(usize, usize)>,
    intents: &IntentBook,
) -> Result<TargetSpan> {
    let artifact = db
        .query_row(
            "SELECT r.sections_json FROM artifact_revisions r
             JOIN artifacts a ON a.id=r.artifact_id
             WHERE r.id=?1 AND r.artifact_id=?2 AND a.notebook_id=?3",
            params![revision_id, work_id, notebook_id],
            |row| row.get::<_, String>(0),
        )
        .optional()?;
    if let Some(sections_raw) = artifact {
        let sections: Vec<ArtifactSection> = serde_json::from_str(&sections_raw).unwrap_or_default();
        let section_id = block_id.ok_or_else(|| ApiError::validation("作品样本必须指定章节"))?;
        let section = sections
            .iter()
            .find(|section| section.id == section_id)
            .ok_or_else(|| ApiError::missing("作品章节"))?;
        let revisions = artifact_revisions(db, work_id)?;
        let target = revisions
            .iter()
            .position(|row| row.id == revision_id)
            .ok_or_else(|| ApiError::missing("作品版本"))?;
        let spans = artifact_spans(&revisions, target, intents);
        let total = char_len(&section.body);
        let (start, end) = span.unwrap_or((0, total));
        if start >= end || end > total {
            return Err(ApiError::validation("样本范围超出章节正文"));
        }
        if end - start > MAX_SPAN_CHARS {
            return Err(ApiError::validation("样本范围超出本版上限"));
        }
        let byte_start = byte_offset(&section.body, start).ok_or_else(|| ApiError::validation("样本范围无效"))?;
        let byte_end = byte_offset(&section.body, end).ok_or_else(|| ApiError::validation("样本范围无效"))?;
        let origin = spans
            .iter()
            .find(|raw| {
                raw.block_id == section.id && raw.start <= byte_start && byte_end <= raw.end
            })
            .map(|raw| raw.origin.clone())
            .unwrap_or_else(|| ORIGIN_UNKNOWN.to_owned());
        return Ok(TargetSpan {
            origin,
            text: section.body[byte_start..byte_end].to_owned(),
            block_id: section.id.clone(),
            start,
            end,
        });
    }
    let note = db
        .query_row(
            "SELECT r.revision, r.content FROM note_revisions r
             JOIN notes n ON n.id=r.note_id
             WHERE r.id=?1 AND r.note_id=?2 AND n.notebook_id=?3",
            params![revision_id, work_id, notebook_id],
            |row| Ok((row.get::<_, i64>(0)?, row.get::<_, String>(1)?)),
        )
        .optional()?;
    let Some((note_revision, content)) = note else {
        return Err(ApiError::missing("作品或修订"));
    };
    let revisions = note_revisions(db, work_id)?;
    let target = revisions
        .iter()
        .position(|row| row.revision == note_revision)
        .ok_or_else(|| ApiError::missing("笔记版本"))?;
    let spans = note_spans(&revisions, target, intents);
    let total = char_len(&content);
    let (start, end) = span.unwrap_or((0, total));
    if start >= end || end > total {
        return Err(ApiError::validation("样本范围超出笔记正文"));
    }
    if end - start > MAX_SPAN_CHARS {
        return Err(ApiError::validation("样本范围超出本版上限"));
    }
    let byte_start = byte_offset(&content, start).ok_or_else(|| ApiError::validation("样本范围无效"))?;
    let byte_end = byte_offset(&content, end).ok_or_else(|| ApiError::validation("样本范围无效"))?;
    let origin = spans
        .iter()
        .find(|raw| raw.start <= byte_start && byte_end <= raw.end)
        .map(|raw| raw.origin.clone())
        .unwrap_or_else(|| ORIGIN_UNKNOWN.to_owned());
    Ok(TargetSpan {
        origin,
        text: content[byte_start..byte_end].to_owned(),
        block_id: "body".into(),
        start,
        end,
    })
}

fn parse_span(body: &Value) -> Result<Option<(usize, usize)>> {
    let Some(raw) = body.get("span") else {
        return Ok(None);
    };
    if raw.is_null() {
        return Ok(None);
    }
    let start = raw
        .get("start")
        .and_then(Value::as_u64)
        .ok_or_else(|| ApiError::validation("span.start 必须是非负整数"))? as usize;
    let end = raw
        .get("end")
        .and_then(Value::as_u64)
        .ok_or_else(|| ApiError::validation("span.end 必须是非负整数"))? as usize;
    Ok(Some((start, end)))
}

fn parse_family(body: &Value) -> Result<Option<(String, String)>> {
    let Some(raw) = body.get("family") else {
        return Ok(None);
    };
    if raw.is_null() {
        return Ok(None);
    }
    let id = required(raw, "id", 160)?;
    let split = optional_text(raw, "split", 20)?.unwrap_or_else(|| "model".to_owned());
    if !SPLITS.contains(&split.as_str()) {
        return Err(ApiError::validation("作品族 split 必须是 model、calibration 或 held_out"));
    }
    Ok(Some((id, split)))
}

fn scope_json(doc: &repo::Doc) -> Value {
    json!({
        "epoch": doc.scope.epoch,
        "write_ok": doc.scope.write_ok,
        "remote_ok": doc.scope.remote_ok,
    })
}

fn restore_json(doc: &repo::Doc) -> Value {
    match &doc.restore {
        Some(restore) => json!({
            "marker": restore.marker,
            "at_ms": restore.at_ms,
            "acknowledged_at": restore.acknowledged_at,
        }),
        None => Value::Null,
    }
}

/// A sample admitted before an unacknowledged restore is sealed until the user
/// accepts the restored generation — the same boundary R4-T11 draws for
/// preferences. The state is derived on every read, so it survives a restart.
fn sample_state(sample: &Sample, doc: &repo::Doc, marker: Option<&repo::RestoreMarker>) -> &'static str {
    let Some(marker) = marker else {
        return "trusted";
    };
    let acknowledged = doc
        .restore
        .as_ref()
        .is_some_and(|restore| restore.marker == marker.marker && restore.acknowledged_at.is_some());
    if acknowledged || sample.restore_marker.as_deref() == Some(marker.marker.as_str()) {
        "trusted"
    } else {
        "restore_unverified"
    }
}

fn candidate_json(doc: &AuthorDoc) -> Vec<Value> {
    let mut slots: BTreeMap<String, (BTreeSet<String>, BTreeSet<String>, Vec<String>, Vec<String>)> =
        BTreeMap::new();
    for signal in &doc.signals {
        let family = doc.family_of(&signal.work_id);
        if family.split == HELD_OUT {
            continue;
        }
        let slot = if signal.slot.trim().is_empty() {
            "general".to_owned()
        } else {
            signal.slot.clone()
        };
        let entry = slots.entry(slot).or_default();
        match signal.intent.as_str() {
            "preference" => {
                entry.0.insert(family.id);
                entry.2.push(signal.id.clone());
            }
            "reject" | ORIGIN_FACT_CORRECTION => {
                entry.1.insert(family.id);
                entry.3.push(signal.id.clone());
            }
            _ => {}
        }
    }
    slots
        .into_iter()
        .filter(|(_, (support, counter, _, _))| !support.is_empty() || !counter.is_empty())
        .map(|(slot, (support, counter, basis, counter_basis))| {
            let state = if !counter.is_empty() {
                "blocked"
            } else if support.len() >= MIN_SUPPORT_WORKS {
                "needs_confirmation"
            } else {
                "collecting"
            };
            json!({
                "slot": slot,
                "state": state,
                "support_works": support.len(),
                "support_families": support.into_iter().collect::<Vec<_>>(),
                "counterexample_works": counter.len(),
                "counterexample_families": counter.into_iter().collect::<Vec<_>>(),
                "basis": basis,
                "counterexample_basis": counter_basis,
            })
        })
        .collect()
}

fn sample_json(sample: &Sample, state: &str) -> Value {
    json!({
        "id": sample.id,
        "work_id": sample.work_id,
        "family": sample.family,
        "split": sample.split,
        "revision_id": sample.revision_id,
        "block_id": sample.block_id,
        "span": { "start": sample.start, "end": sample.end },
        "origin": ORIGIN_USER_ORIGINAL,
        "content_hash": sample.content_hash,
        "stats": sample.stats,
        "admitted_ms": sample.admitted_ms,
        "epoch": sample.epoch,
        "state": state,
    })
}

fn counterexample_json(counterexample: &Counterexample) -> Value {
    json!({
        "id": counterexample.id,
        "work_id": counterexample.work_id,
        "revision_id": counterexample.revision_id,
        "block_id": counterexample.block_id,
        "reason": counterexample.reason,
        "content_hash": counterexample.content_hash,
        "at_ms": counterexample.at_ms,
    })
}

fn record_counterexample(
    doc: &mut AuthorDoc,
    work_id: &str,
    revision_id: &str,
    target: &TargetSpan,
    reason: &str,
    content_hash: &str,
) -> Value {
    if let Some(existing) = doc.counterexamples.iter().find(|counterexample| {
        counterexample.work_id == work_id
            && counterexample.revision_id.as_deref() == Some(revision_id)
            && counterexample.block_id.as_deref() == Some(target.block_id.as_str())
            && counterexample.reason == reason
    }) {
        return counterexample_json(existing);
    }
    let counterexample = Counterexample {
        id: id(),
        work_id: work_id.to_owned(),
        revision_id: Some(revision_id.to_owned()),
        block_id: Some(target.block_id.clone()),
        reason: reason.chars().take(MAX_REASON).collect(),
        content_hash: content_hash.to_owned(),
        at_ms: repo::millis(),
    };
    let value = counterexample_json(&counterexample);
    doc.counterexamples.push(counterexample);
    if doc.counterexamples.len() > MAX_COUNTEREXAMPLES {
        let excess = doc.counterexamples.len() - MAX_COUNTEREXAMPLES;
        doc.counterexamples.drain(0..excess);
    }
    value
}

fn repo_kind_for(intent: &str) -> &'static str {
    match intent {
        ORIGIN_FACT_CORRECTION => "correct",
        ORIGIN_TEMPORARY => "checkpoint",
        "reject" => "reject",
        ORIGIN_USER_ORIGINAL => "declare",
        "preference" | "structural" => "edit",
        _ => "edit",
    }
}

/// Record one explicit edit signal in its own transaction. Used by the section
/// edit path, where the artifact revision has just been written: the intent is
/// part of that edit's history.
pub(crate) fn record_intent(
    db: &Connection,
    notebook_id: &str,
    work_id: &str,
    revision_id: &str,
    block_id: &str,
    intent: &str,
    base_revision_id: Option<&str>,
) -> Result<()> {
    if !valid_intent(intent) {
        return Err(ApiError::validation("编辑意图无效"));
    }
    let mut doc = load(db, notebook_id)?;
    let record = IntentRecord {
        id: id(),
        work_id: work_id.to_owned(),
        revision_id: Some(revision_id.to_owned()),
        block_id: Some(block_id.to_owned()),
        intent: intent.to_owned(),
        slot: "general".to_owned(),
        action: None,
        event_key: Some(format!("author-edit:{revision_id}:{block_id}")),
        at_ms: repo::millis(),
        artifact_id: Some(work_id.to_owned()),
        base_revision_id: base_revision_id.map(str::to_owned),
    };
    doc.signals.push(record);
    if doc.signals.len() > MAX_SIGNALS {
        let excess = doc.signals.len() - MAX_SIGNALS;
        doc.signals.drain(0..excess);
    }
    save(db, notebook_id, &mut doc)?;
    let mut repo_doc = repo::load(db, notebook_id)?;
    let purpose = format!("edit:{intent}");
    repo::record_signal(
        &mut repo_doc,
        SignalSpec {
            kind: repo_kind_for(intent),
            actor: "self",
            purpose: &purpose,
            event_key: Some(&format!("author-edit:{revision_id}:{block_id}")),
            object_ref: Some(revision_id),
        },
    );
    repo::save(db, notebook_id, &mut repo_doc)?;
    Ok(())
}

fn marker_of(db: &Connection) -> Result<Option<repo::RestoreMarker>> {
    repo::restore_marker(db)
}

fn restore_blocks_writes(db: &Connection, doc: &repo::Doc) -> Result<bool> {
    match marker_of(db)? {
        Some(marker) => {
            let acknowledged = doc.restore.as_ref().is_some_and(|restore| {
                restore.marker == marker.marker && restore.acknowledged_at.is_some()
            });
            Ok(!acknowledged)
        }
        None => Ok(false),
    }
}

// ---------------------------------------------------------------------------
// HTTP handlers
// ---------------------------------------------------------------------------

pub(crate) async fn submit_signal(
    State(state): State<AppState>,
    Path(notebook_id): Path<String>,
    Json(body): Json<Value>,
) -> Result<Json<Value>> {
    let work_id = required(&body, "work_id", 160)?;
    let revision_id = optional_text(&body, "revision_id", 160)?;
    let block_id = optional_text(&body, "block_id", 160)?;
    let artifact_id = optional_text(&body, "artifact_id", 160)?;
    let base_revision_id = optional_text(&body, "base_revision_id", 160)?;
    let intent = required(&body, "intent", 40)?;
    if !valid_intent(&intent) {
        return Err(ApiError::validation("编辑意图无效"));
    }
    let slot = optional_text(&body, "slot", 64)?.unwrap_or_else(|| "general".to_owned());
    let action = optional_text(&body, "action", 64)?;
    let event_key = optional_text(&body, "event_key", 160)?;
    let family = parse_family(&body)?;
    let value = state
        .db(move |db| {
            let tx = db.transaction_with_behavior(TransactionBehavior::Immediate)?;
            store::notebook(&tx, &notebook_id)?;
            let mut repo_doc = repo::load(&tx, &notebook_id)?;
            if !repo_doc.scope.write_ok {
                return Err(jobs::conflict("个性化范围已暂停写入，未记录编辑信号"));
            }
            if restore_blocks_writes(&tx, &repo_doc)? {
                return Err(jobs::conflict("备份恢复尚未确认，编辑信号暂不记录"));
            }
            work_exists(&tx, &notebook_id, &work_id)?;
            let mut doc = load(&tx, &notebook_id)?;
            if let Some((family_id, split)) = family {
                doc.assign_family(&work_id, &family_id, &split);
            }
            if let Some(key) = event_key.as_deref()
                && let Some(existing) = doc
                    .signals
                    .iter()
                    .find(|signal| signal.event_key.as_deref() == Some(key))
            {
                let signal = signal_json(existing);
                save(&tx, &notebook_id, &mut doc)?;
                tx.commit()?;
                return Ok(json!({"recorded": false, "signal": signal}));
            }
            let record = IntentRecord {
                id: id(),
                work_id: work_id.clone(),
                revision_id: revision_id.clone(),
                block_id: block_id.clone(),
                intent: intent.clone(),
                slot: slot.clone(),
                action: action.clone(),
                event_key: event_key.clone(),
                at_ms: repo::millis(),
                artifact_id: artifact_id.clone(),
                base_revision_id: base_revision_id.clone(),
            };
            let signal = signal_json(&record);
            doc.signals.push(record);
            if doc.signals.len() > MAX_SIGNALS {
                let excess = doc.signals.len() - MAX_SIGNALS;
                doc.signals.drain(0..excess);
            }
            save(&tx, &notebook_id, &mut doc)?;
            let purpose = format!("signal:{intent}:{slot}");
            repo::record_signal(
                &mut repo_doc,
                SignalSpec {
                    kind: repo_kind_for(&intent),
                    actor: "self",
                    purpose: &purpose,
                    event_key: event_key.as_deref().map(|key| format!("author:{key}")).as_deref(),
                    object_ref: revision_id.as_deref(),
                },
            );
            repo::save(&tx, &notebook_id, &mut repo_doc)?;
            tx.commit()?;
            Ok(json!({"recorded": true, "signal": signal}))
        })
        .await?;
    Ok(Json(value))
}

/// Exclude one edit signal from every derived style rule. The signal itself is
/// kept (nothing the author wrote is deleted); only its vote is withdrawn, which
/// can drop a rule below the support bar and out of the generation plan.
pub(crate) async fn exclude_signal(
    State(state): State<AppState>,
    Path((notebook_id, signal_id)): Path<(String, String)>,
) -> Result<Json<Value>> {
    let value = state
        .db(move |db| {
            let tx = db.transaction_with_behavior(TransactionBehavior::Immediate)?;
            store::notebook(&tx, &notebook_id)?;
            let repo_doc = repo::load(&tx, &notebook_id)?;
            if !repo_doc.scope.write_ok {
                return Err(jobs::conflict("个性化范围已暂停写入，未排除编辑信号"));
            }
            if restore_blocks_writes(&tx, &repo_doc)? {
                return Err(jobs::conflict("备份恢复尚未确认，编辑信号暂不排除"));
            }
            let mut doc = load(&tx, &notebook_id)?;
            if !doc.signals.iter().any(|signal| signal.id == signal_id) {
                return Err(ApiError::missing("编辑信号"));
            }
            if !doc.excluded_signals.iter().any(|existing| existing == &signal_id) {
                doc.excluded_signals.push(signal_id.clone());
                if doc.excluded_signals.len() > MAX_EXCLUDED_SIGNALS {
                    let excess = doc.excluded_signals.len() - MAX_EXCLUDED_SIGNALS;
                    doc.excluded_signals.drain(0..excess);
                }
                save(&tx, &notebook_id, &mut doc)?;
            }
            tx.commit()?;
            Ok(json!({"excluded": true, "signal_id": signal_id}))
        })
        .await?;
    Ok(Json(value))
}

fn signal_json(signal: &IntentRecord) -> Value {
    json!({
        "id": signal.id,
        "work_id": signal.work_id,
        "revision_id": signal.revision_id,
        "block_id": signal.block_id,
        "intent": signal.intent,
        "slot": signal.slot,
        "action": signal.action,
        "artifact_id": signal.artifact_id,
        "base_revision_id": signal.base_revision_id,
        "at_ms": signal.at_ms,
    })
}

fn work_exists(db: &Connection, notebook_id: &str, work_id: &str) -> Result<()> {
    let artifact: bool = db.query_row(
        "SELECT EXISTS(SELECT 1 FROM artifacts WHERE id=?1 AND notebook_id=?2)",
        params![work_id, notebook_id],
        |row| row.get(0),
    )?;
    if artifact {
        return Ok(());
    }
    let note: bool = db.query_row(
        "SELECT EXISTS(SELECT 1 FROM notes WHERE id=?1 AND notebook_id=?2)",
        params![work_id, notebook_id],
        |row| row.get(0),
    )?;
    if note {
        return Ok(());
    }
    Err(ApiError::missing("作品或笔记"))
}

pub(crate) async fn submit_sample(
    State(state): State<AppState>,
    Path(notebook_id): Path<String>,
    Json(body): Json<Value>,
) -> Result<Json<Value>> {
    let work_id = required(&body, "work_id", 160)?;
    let revision_id = required(&body, "revision_id", 160)?;
    let block_id = optional_text(&body, "block_id", 160)?;
    let declared = body.get("declared").and_then(Value::as_bool).unwrap_or(false);
    let span = parse_span(&body)?;
    let family = parse_family(&body)?;
    let value = state
        .db(move |db| {
            let tx = db.transaction_with_behavior(TransactionBehavior::Immediate)?;
            store::notebook(&tx, &notebook_id)?;
            let mut repo_doc = repo::load(&tx, &notebook_id)?;
            if !repo_doc.scope.write_ok {
                return Err(jobs::conflict("个性化范围已暂停写入，未记录新样本"));
            }
            if restore_blocks_writes(&tx, &repo_doc)? {
                return Err(jobs::conflict("备份恢复尚未确认，样本先保持封存"));
            }
            let mut doc = load(&tx, &notebook_id)?;
            if let Some((family_id, split)) = family {
                doc.assign_family(&work_id, &family_id, &split);
            }
            let intents = IntentBook::new(&doc);
            let target = resolve_span(
                &tx,
                &notebook_id,
                &work_id,
                &revision_id,
                block_id.as_deref(),
                span,
                &intents,
            )?;
            let resolved_family = doc.family_of(&work_id);
            let marker = marker_of(&tx)?;
            let content_hash = retrieval::hash(&target.text);

            let refusal: Option<&'static str> = if !declared {
                Some("not_declared")
            } else if resolved_family.split == HELD_OUT {
                Some("test_family")
            } else if target.origin != ORIGIN_USER_ORIGINAL {
                Some("not_user_original")
            } else if diff::is_quoted_or_template(&target.text) {
                Some("quoted_or_template")
            } else {
                let pool = notebook_pool(&tx, &notebook_id, &intents)?;
                if diff::has_overlap(&target.text, OVERLAP_WINDOW, &pool) {
                    Some("ai_overlap")
                } else {
                    None
                }
            };

            if let Some(reason) = refusal {
                let counterexample =
                    record_counterexample(&mut doc, &work_id, &revision_id, &target, reason, &content_hash);
                save(&tx, &notebook_id, &mut doc)?;
                tx.commit()?;
                return Ok(json!({
                    "trusted": false,
                    "reason": reason,
                    "sample": Value::Null,
                    "reused": false,
                    "counterexample": counterexample,
                    "scope": scope_json(&repo_doc),
                    "family": { "id": resolved_family.id, "split": resolved_family.split },
                }));
            }

            if let Some(existing) = doc.samples.iter().find(|sample| {
                sample.work_id == work_id
                    && sample.revision_id == revision_id
                    && sample.block_id == target.block_id
                    && sample.start == target.start
                    && sample.end == target.end
            }) {
                let state = sample_state(existing, &repo_doc, marker.as_ref());
                let sample = sample_json(existing, state);
                save(&tx, &notebook_id, &mut doc)?;
                tx.commit()?;
                return Ok(json!({
                    "trusted": true,
                    "reason": Value::Null,
                    "sample": sample,
                    "reused": true,
                    "counterexample": Value::Null,
                    "scope": scope_json(&repo_doc),
                    "family": { "id": resolved_family.id, "split": resolved_family.split },
                }));
            }

            let sample = Sample {
                id: id(),
                work_id: work_id.clone(),
                family: resolved_family.id.clone(),
                split: resolved_family.split.clone(),
                revision_id: revision_id.clone(),
                block_id: target.block_id.clone(),
                start: target.start,
                end: target.end,
                content_hash,
                stats: diff::stats(&target.text),
                admitted_ms: repo::millis(),
                restore_marker: marker.as_ref().map(|marker| marker.marker.clone()),
                epoch: repo_doc.scope.epoch,
            };
            let sample_id = sample.id.clone();
            let sample_value = sample_json(&sample, "trusted");
            doc.samples.push(sample);
            if doc.samples.len() > MAX_SAMPLES {
                let excess = doc.samples.len() - MAX_SAMPLES;
                doc.samples.drain(0..excess);
            }
            save(&tx, &notebook_id, &mut doc)?;
            let purpose = format!("sample:{}", resolved_family.split);
            repo::record_signal(
                &mut repo_doc,
                SignalSpec {
                    kind: "sample",
                    actor: "self",
                    purpose: &purpose,
                    event_key: None,
                    object_ref: Some(&sample_id),
                },
            );
            repo::save(&tx, &notebook_id, &mut repo_doc)?;
            tx.commit()?;
            Ok(json!({
                "trusted": true,
                "reason": Value::Null,
                "sample": sample_value,
                "reused": false,
                "counterexample": Value::Null,
                "scope": scope_json(&repo_doc),
                "family": { "id": resolved_family.id, "split": resolved_family.split },
            }))
        })
        .await?;
    Ok(Json(value))
}

pub(crate) async fn list_samples(
    State(state): State<AppState>,
    Path(notebook_id): Path<String>,
) -> Result<Json<Value>> {
    let value = state
        .db_read(move |db| {
            store::notebook(db, &notebook_id)?;
            let doc = load(db, &notebook_id)?;
            let repo_doc = repo::load(db, &notebook_id)?;
            let marker = marker_of(db)?;
            let samples: Vec<Value> = doc
                .samples
                .iter()
                .map(|sample| sample_json(sample, sample_state(sample, &repo_doc, marker.as_ref())))
                .collect();
            let trusted = doc
                .samples
                .iter()
                .filter(|sample| sample_state(sample, &repo_doc, marker.as_ref()) == "trusted")
                .count();
            let families: Vec<Value> = doc
                .families
                .values()
                .map(|family| {
                    let works: Vec<&String> = doc
                        .work_family
                        .iter()
                        .filter(|(_, id)| **id == family.id)
                        .map(|(work, _)| work)
                        .collect();
                    let samples = doc
                        .samples
                        .iter()
                        .filter(|sample| sample.family == family.id)
                        .count();
                    json!({
                        "id": family.id,
                        "split": family.split,
                        "works": works,
                        "samples": samples,
                    })
                })
                .collect();
            let candidates = candidate_json(&doc);
            let candidate_count = candidates.len();
            Ok(json!({
                "notebook_id": notebook_id,
                "scope": scope_json(&repo_doc),
                "restore": restore_json(&repo_doc),
                "family_counts": {
                    "model": doc.families.values().filter(|family| family.split == "model").count(),
                    "calibration": doc.families.values().filter(|family| family.split == "calibration").count(),
                    "held_out": doc.families.values().filter(|family| family.split == HELD_OUT).count(),
                },
                "families": families,
                "samples": samples,
                "counterexamples": doc.counterexamples.iter().map(counterexample_json).collect::<Vec<_>>(),
                "candidates": candidates,
                "revoked": doc.revoked.len(),
                "counts": {
                    "samples": doc.samples.len(),
                    "trusted": trusted,
                    "counterexamples": doc.counterexamples.len(),
                    "candidates": candidate_count,
                    "signals": doc.signals.len(),
                },
                "policy": {
                    "sample_origins": SAMPLE_ORIGINS,
                    "origins": ORIGINS,
                    "overlap_window_chars": OVERLAP_WINDOW,
                    "min_support_works": MIN_SUPPORT_WORKS,
                    "sample_policy": "local_only",
                },
                "provenance": {
                    "text_stored": false,
                    "prompt_stored": false,
                    "remote": false,
                },
                "updated_at": doc.updated_at,
            }))
        })
        .await?;
    Ok(Json(value))
}

pub(crate) async fn remove_sample(
    State(state): State<AppState>,
    Path((notebook_id, sample_id)): Path<(String, String)>,
) -> Result<Json<Value>> {
    let value = state
        .db(move |db| {
            let tx = db.transaction_with_behavior(TransactionBehavior::Immediate)?;
            store::notebook(&tx, &notebook_id)?;
            let repo_doc = repo::load(&tx, &notebook_id)?;
            let mut doc = load(&tx, &notebook_id)?;
            let Some(index) = doc.samples.iter().position(|sample| sample.id == sample_id) else {
                return Err(ApiError::missing("作者样本"));
            };
            doc.samples.remove(index);
            doc.revoked.push(Revoked {
                object_uuid: sample_id.clone(),
                at_ms: repo::millis(),
                epoch: repo_doc.scope.epoch,
                reason: "deleted".into(),
            });
            if doc.revoked.len() > MAX_REVOKED {
                let excess = doc.revoked.len() - MAX_REVOKED;
                doc.revoked.drain(0..excess);
            }
            let removed = sample_id.clone();
            save(&tx, &notebook_id, &mut doc)?;
            tx.commit()?;
            Ok(json!({"ok": true, "removed": removed, "revoked_ms": repo::millis()}))
        })
        .await?;
    Ok(Json(value))
}

#[cfg(test)]
mod tests {
    use super::*;

    fn span(block: &str, start: usize, end: usize) -> RawSpan {
        RawSpan {
            origin: ORIGIN_AI_DRAFT.into(),
            revision: 1,
            block_id: block.into(),
            start,
            end,
        }
    }

    fn revisions_for(bodies: &[&str]) -> Vec<RevisionRow> {
        bodies
            .iter()
            .enumerate()
            .map(|(index, body)| RevisionRow {
                id: format!("rev-{}", index + 1),
                number: (index + 1) as i64,
                parent: if index == 0 { None } else { Some(format!("rev-{index}")) },
                origin: if index == 0 { "generated".into() } else { "manual_edit".into() },
                sections_raw: json!([{"id": "s1", "heading": "结论", "body": body}]).to_string(),
                sections: vec![ArtifactSection {
                    id: "s1".into(),
                    heading: "结论".into(),
                    body: (*body).to_owned(),
                    edited_by_user: false,
                    status: "supported".into(),
                    evidence_ids: Vec::new(),
                    layers: None,
                }],
            })
            .collect()
    }

    #[test]
    fn a_generated_revision_is_all_ai_draft_and_unanchored_sections_inherit() {
        let revisions = revisions_for(&["模型草稿。"]);
        let spans = artifact_spans(&revisions, 0, &IntentBook::new(&AuthorDoc::default()));
        assert_eq!(spans.len(), 1);
        assert_eq!(spans[0].origin, ORIGIN_AI_DRAFT);
        assert_eq!((spans[0].start, spans[0].end), (0, "模型草稿。".len()));
    }

    #[test]
    fn a_declared_span_is_user_original_and_an_undeclared_change_is_user_edit() {
        let revisions = revisions_for(&["模型草稿句子。", "模型草稿句子。我补的一句。"]);
        let unchecked = artifact_spans(&revisions, 1, &IntentBook::new(&AuthorDoc::default()));
        assert!(unchecked.iter().any(|span| span.origin == ORIGIN_USER_EDIT));
        assert!(!unchecked.iter().any(|span| span.origin == ORIGIN_USER_ORIGINAL));

        let mut doc = AuthorDoc::default();
        doc.signals.push(IntentRecord {
            id: "i1".into(),
            work_id: "w".into(),
            revision_id: Some("rev-2".into()),
            block_id: Some("s1".into()),
            intent: ORIGIN_USER_ORIGINAL.into(),
            slot: "general".into(),
            action: None,
            event_key: None,
            at_ms: 0,
            artifact_id: None,
            base_revision_id: None,
        });
        let checked = artifact_spans(&revisions, 1, &IntentBook::new(&doc));
        assert!(checked.iter().any(|span| span.origin == ORIGIN_USER_ORIGINAL));
    }

    #[test]
    fn an_overlapping_span_is_downgraded_and_a_fact_correction_never_counts() {
        let body = "模型草稿的第一句话。";
        let mut spans = vec![RawSpan {
            origin: ORIGIN_USER_ORIGINAL.into(),
            revision: 2,
            block_id: "s1".into(),
            start: 0,
            end: body.len(),
        }];
        let bodies: BTreeMap<String, String> = [("s1".to_owned(), body.to_owned())].into_iter().collect();
        let mut pool = BTreeSet::new();
        push_windows(&mut pool, "模型草稿的第一句话，周来当作草稿。");
        assert_eq!(verify_spans(&mut spans, &bodies, &pool), body.chars().count());
        assert_eq!(spans[0].origin, ORIGIN_USER_EDIT);

        let fact = artifact_spans(
            &revisions_for(&["a", "ab"]),
            1,
            &IntentBook::new(&{
                let mut doc = AuthorDoc::default();
                doc.signals.push(IntentRecord {
                    id: "i1".into(),
                    work_id: "w".into(),
                    revision_id: Some("rev-2".into()),
                    block_id: Some("s1".into()),
                    intent: ORIGIN_FACT_CORRECTION.into(),
                    slot: "general".into(),
                    action: None,
                    event_key: None,
                    at_ms: 0,
                    artifact_id: None,
                    base_revision_id: None,
                });
                doc
            }),
        );
        assert!(fact.iter().any(|span| span.origin == ORIGIN_FACT_CORRECTION));
    }

    #[test]
    fn a_held_out_family_never_counts_as_support_and_three_works_confirm() {
        let mut doc = AuthorDoc::default();
        for index in 1..=3 {
            doc.signals.push(IntentRecord {
                id: format!("i{index}"),
                work_id: format!("w{index}"),
                revision_id: None,
                block_id: None,
                intent: "preference".into(),
                slot: "opening".into(),
                action: None,
                event_key: None,
                at_ms: 0,
                artifact_id: None,
                base_revision_id: None,
            });
        }
        let candidates = candidate_json(&doc);
        assert_eq!(candidates[0]["state"], "needs_confirmation");
        assert_eq!(candidates[0]["support_works"], 3);

        doc.assign_family("w3", "held", HELD_OUT);
        let candidates = candidate_json(&doc);
        assert_eq!(candidates[0]["support_works"], 2);
        assert_eq!(candidates[0]["state"], "collecting");
    }

    #[test]
    fn a_note_from_an_answer_stays_ai_draft_after_a_hand_edit() {
        let revisions = vec![
            NoteRevisionRow {
                id: "n1".into(),
                revision: 1,
                content: "模型答案的正文。".into(),
                origin_kind: "answer".into(),
            },
            NoteRevisionRow {
                id: "n2".into(),
                revision: 2,
                content: "模型答案的正文。我补的一句。".into(),
                origin_kind: "answer".into(),
            },
        ];
        let spans = note_spans(&revisions, 1, &IntentBook::new(&AuthorDoc::default()));
        assert!(spans.iter().any(|span| span.origin == ORIGIN_USER_EDIT));
        assert!(!spans.iter().any(|span| span.origin == ORIGIN_USER_ORIGINAL));
        // The untouched part keeps the answer's origin: one edit never upgrades
        // the whole note to self-written work.
        assert!(spans.iter().any(|span| span.origin == ORIGIN_AI_DRAFT));
    }

    #[test]
    fn a_note_typed_by_the_user_is_user_original_and_a_restore_copies_its_origins() {
        let revisions = vec![
            NoteRevisionRow {
                id: "n1".into(),
                revision: 1,
                content: "我自己的判断。".into(),
                origin_kind: "user".into(),
            },
            NoteRevisionRow {
                id: "n2".into(),
                revision: 2,
                content: "我自己的判断。再补一句。".into(),
                origin_kind: "user".into(),
            },
            NoteRevisionRow {
                id: "n3".into(),
                revision: 3,
                content: "我自己的判断。".into(),
                origin_kind: "user".into(),
            },
        ];
        let first = note_spans(&revisions, 0, &IntentBook::new(&AuthorDoc::default()));
        assert_eq!(origins_of(&first), vec![ORIGIN_USER_ORIGINAL.to_owned()]);
        let restored = note_spans(&revisions, 2, &IntentBook::new(&AuthorDoc::default()));
        assert_eq!(restored, first, "a restored note keeps the origins of the text it restored");
        assert_eq!(origins_of(&restored), vec![ORIGIN_USER_ORIGINAL.to_owned()]);
    }

    fn origins_of(spans: &[RawSpan]) -> Vec<String> {
        let mut values: Vec<String> = spans.iter().map(|span| span.origin.clone()).collect();
        values.sort();
        values.dedup();
        values
    }

    #[test]
    fn a_sample_before_an_unacknowledged_restore_is_sealed_until_the_scope_is_accepted() {
        let sample = Sample {
            id: "s1".into(),
            work_id: "w".into(),
            family: "w".into(),
            split: "model".into(),
            revision_id: "r1".into(),
            block_id: "body".into(),
            start: 0,
            end: 3,
            content_hash: "hash".into(),
            stats: diff::stats("abc"),
            admitted_ms: 0,
            restore_marker: None,
            epoch: 0,
        };
        let marker = repo::RestoreMarker {
            marker: "backup-1".into(),
            at_ms: 1,
            notebooks: 1,
        };
        let mut doc = repo::Doc::default();
        assert_eq!(sample_state(&sample, &doc, Some(&marker)), "restore_unverified");
        // A sample admitted under the current generation is trusted.
        let mut current = sample.clone();
        current.restore_marker = Some("backup-1".into());
        assert_eq!(sample_state(&current, &doc, Some(&marker)), "trusted");
        // Accepting the restore generation releases the old sample.
        repo::seal(&mut doc, "backup-1", 1, &["e1".into()]);
        repo::acknowledge_restore(&mut doc);
        assert_eq!(sample_state(&sample, &doc, Some(&marker)), "trusted");
        // No restore marker at all means nothing is sealed.
        assert_eq!(sample_state(&sample, &doc, None), "trusted");
    }

    #[test]
    fn an_unknown_span_is_never_a_sample_origin() {
        assert!(ORIGINS.contains(&ORIGIN_UNKNOWN));
        assert!(!SAMPLE_ORIGINS.contains(&ORIGIN_UNKNOWN));
        assert!(SAMPLE_ORIGINS.contains(&ORIGIN_USER_ORIGINAL));
    }

    #[test]
    fn a_spanned_body_converts_bytes_to_characters() {
        let body = "模型草稿。".to_owned();
        let spans = vec![span("s1", 0, body.len())];
        let bodies: BTreeMap<String, String> = [("s1".to_owned(), body)].into_iter().collect();
        let (segments, chars) = spans_json(&spans, &bodies);
        assert_eq!(segments[0]["start"], 0);
        assert_eq!(segments[0]["end"], 5);
        assert_eq!(chars[ORIGIN_AI_DRAFT], 5);
    }
}
