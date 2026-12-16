//! R4-T18: per-genre style rules, a reviewable rule surface and a blind A/B.
//!
//! This module closes the gap between "the author fixed a phrase by hand" and
//! "the next draft is written that way" without letting style guidance touch
//! facts:
//!
//! * A rule only exists when the author declared the same explicit edit intent
//!   on independent works of the same genre (`preference`); a `reject` blocks
//!   it and a fact correction never supports it. Rules are per genre: the same
//!   slot in another genre is a different rule with its own support.
//! * The examples are pointers into samples the R4-T17 gate already verified as
//!   `user_original`. The shared corpus stores no text, and the style document
//!   stores no text either; raw sample text is read from the user's own stored
//!   revision only when the author explicitly asks to include examples.
//! * Applying a plan appends at most three rules (and, on explicit request, at
//!   most two short verified snippets) to the existing transformation/template
//!   prompt path. The stored plan names the rule ids and the signal/sample ids
//!   that justify them, so the user can always see what was applied and why.
//! * A blind A/B review spends exactly two calls on the same evidence: one
//!   control draft and one style-adjusted draft. Which label is which is sealed
//!   until the author decides. Before the pair is offered, the same claim gate
//!   the report reader uses must produce identical rigor for both drafts
//!   (claims, citation labels, protected measurements and caveat markers); a
//!   rewrite that changes a number or drops a limitation is refused.
//! * The author's local choice is recorded as an explicit edit signal, never as
//!   a writing sample. Submitting the chosen text as a sample stays a separate,
//!   explicit act through R4-T17.
//!
//! Everything lives in the already-installed `app_settings` store under
//! `personalization.style.v1:<notebook>`: no migration and no new table.
use super::style_review::BlindReview;
use crate::personalization::{authorship, repo};
use crate::{
    ApiError, AppState, Result, artifacts, id, jobs, optional_text, providers, required,
    retrieval, store, usage_ledger,
};
use axum::{
    Json,
    extract::{Path, Query, State},
};
use regex::Regex;
use rusqlite::{Connection, OptionalExtension, TransactionBehavior, params};
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use std::collections::{BTreeMap, BTreeSet};
use std::sync::LazyLock;

pub(crate) const KEY_PREFIX: &str = "personalization.style.v1:";
const VERSION: i64 = 1;
/// The applied plan never exceeds three rules and two examples.
pub(crate) const MAX_RULES: usize = 3;
pub(crate) const MAX_EXAMPLES: usize = 2;
/// Three independent works of the same genre, the same bar R4-T17 uses.
const MIN_SUPPORT_WORKS: usize = 3;
pub(super) const MAX_GENRE: usize = 40;
const MAX_RULE_DECISIONS: usize = 2000;
pub(super) const MAX_REVIEWS: usize = 100;
pub(super) const MAX_DRAFT_CHARS: usize = 40_000;
const MAX_SNIPPET_CHARS: usize = 240;
const MAX_SNIPPET_TOTAL_CHARS: usize = 600;
const MAX_AUTHOR_SIGNALS: usize = 4000;
/// F11: real before/after evidence is read from stored revisions and bounded
/// per rule so one rule cannot flood the review panel.
const MAX_EVIDENCE_BASIS: usize = 5;
const MAX_EVIDENCE_COUNTER: usize = 3;
const MAX_EVIDENCE_CHARS: usize = 240;

/// The fields a style edit may never alter. The claim gate enforces the facts;
/// this list is what the plan shows and what the preview gate compares.
pub(crate) const PROTECTED: [&str; 6] = ["数字", "单位", "否定", "比较对象", "证据归属", "限制条件"];

/// The same limitation phrases the claim gate recognizes. Kept here so the
/// blind gate can compare the two drafts before the claim gate runs; the claim
/// gate remains the authority on what a cited source states.
const CAVEAT_MARKERS: [&str; 9] = [
    "不能外推",
    "不可外推",
    "无法外推",
    "不能推广",
    "不能泛化",
    "不具代表性",
    "not generalizable",
    "cannot generaliz",
    "cannot extrapolat",
];

static MEASURE: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(
        r"(?i)\d+(?:[.,]\d+)?\s*(?:%|‰|℃|℉|毫秒|微秒|纳秒|分钟|小时|秒|千米|公里|厘米|毫米|微米|纳米|千克|公斤|毫克|微克|纳克|毫升|微升|纳升|毫伏|微伏|伏特|摄氏度|华氏度|个百分点|百分点|ms|us|µs|μs|ns|min|hr|hrs|km|cm|mm|um|µm|μm|nm|kg|mg|µg|μg|ng|ml|µl|μl|ul|nl|kb|mb|gb|kbps|mbps|hz|khz|mhz|ghz|mv|kv|kw|kwh|dpi|px|fps|s|h|m|g|l|v|w)",
    )
    .expect("explicit number and unit")
});
static LABEL: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"\[\s*(\d+)\s*\]").expect("citation label"));

fn corrupted() -> ApiError {
    ApiError::internal("风格记录损坏，原记录保留")
}

fn version() -> i64 {
    VERSION
}

/// One explicit decision about one derived rule. `state` is `accepted` or
/// `rejected`; the newest explicit act wins over the accumulated signals, so a
/// rejection stays revocable.
#[derive(Clone, Debug, Serialize, Deserialize)]
pub(crate) struct RuleDecision {
    pub state: String,
    pub at_ms: i64,
    #[serde(default)]
    pub genre: String,
    #[serde(default)]
    pub slot: String,
    #[serde(default)]
    pub action: String,
}

/// The whole genre-style document of one notebook.
#[derive(Clone, Debug, Serialize, Deserialize)]
pub(crate) struct StyleDoc {
    #[serde(default = "version")]
    pub version: i64,
    #[serde(default)]
    pub work_genre: BTreeMap<String, String>,
    #[serde(default)]
    pub rule_decisions: BTreeMap<String, RuleDecision>,
    #[serde(default)]
    pub reviews: Vec<BlindReview>,
    #[serde(default)]
    pub updated_at: String,
}

impl Default for StyleDoc {
    fn default() -> Self {
        Self {
            version: VERSION,
            work_genre: BTreeMap::new(),
            rule_decisions: BTreeMap::new(),
            reviews: Vec::new(),
            updated_at: String::new(),
        }
    }
}

pub(crate) fn load(db: &Connection, notebook_id: &str) -> Result<StyleDoc> {
    let Some(encoded) = store::get_setting(db, &format!("{KEY_PREFIX}{notebook_id}"))? else {
        return Ok(StyleDoc::default());
    };
    let mut doc: StyleDoc = serde_json::from_str(&encoded).map_err(|_| corrupted())?;
    if doc.version > VERSION {
        return Err(corrupted());
    }
    doc.version = VERSION;
    Ok(doc)
}

/// Delete this notebook's style document inside the caller's transaction. The
/// document can hold sealed blind-review drafts, so a deleted notebook must
/// not leave that text behind in `app_settings`.
pub(crate) fn purge_notebook(tx: &Connection, notebook_id: &str) -> Result<usize> {
    Ok(tx.execute(
        "DELETE FROM app_settings WHERE key=?1",
        [format!("{KEY_PREFIX}{notebook_id}")],
    )?)
}

pub(crate) fn save(tx: &Connection, notebook_id: &str, doc: &mut StyleDoc) -> Result<()> {    doc.version = VERSION;
    doc.updated_at = crate::now();
    store::set_setting(
        tx,
        &format!("{KEY_PREFIX}{notebook_id}"),
        &serde_json::to_string(doc)?,
    )
}

pub(super) fn normalize_genre(raw: &str) -> Result<String> {
    let genre = raw.trim();
    if genre.is_empty() || genre.chars().count() > MAX_GENRE || genre.contains('\0') {
        return Err(ApiError::validation(format!(
            "genre 不能为空、包含空字符或超过 {MAX_GENRE} 个字符"
        )));
    }
    Ok(genre.to_owned())
}

/// The report purpose maps to a default genre so a plain generation still
/// gets the genre rules the author confirmed for that kind of writing.
pub(crate) fn genre_for_purpose(purpose: Option<&str>) -> String {
    match purpose.map(str::trim) {
        Some("brief") => "brief".to_owned(),
        Some("decision") => "decision".to_owned(),
        _ => "review".to_owned(),
    }
}

/// A human-readable label for the known actions. Unknown actions stay as they
/// are: the explicit intent remains explainable without a central registry.
pub(crate) fn action_label(action: &str) -> String {
    match action {
        "lead_with_conclusion" => "先给可支持的结论，再交代条件".to_owned(),
        "lead_with_example" => "先给具体例子或情境，再引出概念".to_owned(),
        "short_paragraphs" => "句子和段落更短，一段只推进一个判断".to_owned(),
        "explicit_limits" => "把适用条件紧跟在结论之后".to_owned(),
        "prefer" => "保持本篇体裁的一般编辑偏好".to_owned(),
        other => other.to_owned(),
    }
}

fn rule_id(genre: &str, slot: &str, action: &str) -> String {
    format!(
        "style-{}",
        &retrieval::hash(&format!("{genre}\u{1f}{slot}\u{1f}{action}"))[..20]
    )
}

/// One rule derived from the stored edit signals. It never holds text.
#[derive(Clone, Default)]
struct DerivedRule {
    id: String,
    genre: String,
    slot: String,
    action: String,
    support_families: BTreeSet<String>,
    basis: Vec<String>,
    counter_families: BTreeSet<String>,
    counter_basis: Vec<String>,
    last_at_ms: i64,
    last_counter_ms: i64,
    work_id: Option<String>,
}

fn family_of(author: &authorship::AuthorDoc, work_id: &str) -> (String, String) {
    let family_id = author
        .work_family
        .get(work_id)
        .cloned()
        .unwrap_or_else(|| work_id.to_owned());
    let split = author
        .families
        .get(&family_id)
        .map(|family| family.split.clone())
        .unwrap_or_else(|| "model".to_owned());
    (family_id, split)
}

/// Rules come only from the author's explicit edit intents on genre-assigned
/// works. `preference` supports, `reject` blocks; everything else (a manual
/// edit, a fact correction, a one-off requirement, a declaration of original
/// text) is deliberately not style evidence.
fn derive_rules(author: &authorship::AuthorDoc, style: &StyleDoc) -> Vec<DerivedRule> {
    let excluded: BTreeSet<&str> = author
        .excluded_signals
        .iter()
        .map(String::as_str)
        .collect();
    let mut rules: BTreeMap<String, DerivedRule> = BTreeMap::new();
    for signal in &author.signals {
        if excluded.contains(signal.id.as_str()) {
            continue;
        }
        let Some(genre) = style
            .work_genre
            .get(&signal.work_id)
            .map(|genre| genre.trim().to_owned())
            .filter(|genre| !genre.is_empty())
        else {
            continue;
        };
        let (family_id, split) = family_of(author, &signal.work_id);
        if split == "held_out" {
            continue;
        }
        let slot = if signal.slot.trim().is_empty() {
            "general".to_owned()
        } else {
            signal.slot.trim().to_owned()
        };
        let action = signal
            .action
            .as_deref()
            .map(str::trim)
            .filter(|action| !action.is_empty())
            .unwrap_or("prefer")
            .to_owned();
        let id = rule_id(&genre, &slot, &action);
        let entry = rules.entry(id.clone()).or_insert_with(|| DerivedRule {
            id,
            genre,
            slot,
            action,
            ..DerivedRule::default()
        });
        entry.work_id.get_or_insert_with(|| signal.work_id.clone());
        match signal.intent.as_str() {
            "preference" => {
                entry.support_families.insert(family_id);
                entry.basis.push(signal.id.clone());
                entry.last_at_ms = entry.last_at_ms.max(signal.at_ms);
            }
            "reject" => {
                entry.counter_families.insert(family_id);
                entry.counter_basis.push(signal.id.clone());
                entry.last_counter_ms = entry.last_counter_ms.max(signal.at_ms);
            }
            _ => {}
        }
    }
    rules
        .into_values()
        .filter(|rule| !rule.support_families.is_empty() || !rule.counter_families.is_empty())
        .collect()
}

fn effective_state(rule: &DerivedRule, decision: Option<&RuleDecision>) -> &'static str {
    let accepted = decision
        .filter(|decision| decision.state == "accepted")
        .map(|decision| decision.at_ms);
    let rejected = decision
        .filter(|decision| decision.state == "rejected")
        .map(|decision| decision.at_ms);
    let last_reject = rejected.unwrap_or(i64::MIN).max(if rule.counter_families.is_empty() {
        i64::MIN
    } else {
        rule.last_counter_ms
    });
    if let Some(at) = accepted
        && at >= last_reject
        && rule.support_families.len() >= MIN_SUPPORT_WORKS
    {
        return "active";
    }
    if rejected.is_some() {
        return "rejected";
    }
    if !rule.counter_families.is_empty() {
        return "blocked";
    }
    if rule.support_families.len() >= MIN_SUPPORT_WORKS {
        "needs_confirmation"
    } else {
        "collecting"
    }
}

/// A sample is trusted unless an unacknowledged restore generation sealed it —
/// the same boundary R4-T17 derives on every read.
fn sample_trusted(
    sample: &authorship::Sample,
    doc: &repo::Doc,
    marker: Option<&repo::RestoreMarker>,
) -> bool {
    let Some(marker) = marker else {
        return true;
    };
    let acknowledged = doc.restore.as_ref().is_some_and(|restore| {
        restore.marker == marker.marker && restore.acknowledged_at.is_some()
    });
    acknowledged || sample.restore_marker.as_deref() == Some(marker.marker.as_str())
}

struct GenreSample {
    genre: String,
    sample: authorship::Sample,
}

fn trusted_samples(
    author: &authorship::AuthorDoc,
    style: &StyleDoc,
    doc: &repo::Doc,
    marker: Option<&repo::RestoreMarker>,
) -> Vec<GenreSample> {
    author
        .samples
        .iter()
        .filter(|sample| sample_trusted(sample, doc, marker))
        .filter_map(|sample| {
            style
                .work_genre
                .get(&sample.work_id)
                .map(|genre| GenreSample {
                    genre: genre.clone(),
                    sample: sample.clone(),
                })
        })
        .collect()
}

fn examples_json(samples: &[&authorship::Sample]) -> Vec<Value> {
    samples
        .iter()
        .take(MAX_EXAMPLES)
        .map(|sample| {
            json!({
                "sample_id": sample.id,
                "work_id": sample.work_id,
                "revision_id": sample.revision_id,
                "block_id": sample.block_id,
                "span": { "start": sample.start, "end": sample.end },
                "content_hash": sample.content_hash,
                "stats": sample.stats,
                "state": "trusted",
            })
        })
        .collect()
}

fn percentile(values: &[usize], fraction: f64) -> usize {
    if values.is_empty() {
        return 0;
    }
    let index = ((values.len() - 1) as f64 * fraction).round() as usize;
    values[index.min(values.len() - 1)]
}

fn descriptive_json(samples: &[&authorship::Sample]) -> Value {
    let mut chars = samples.iter().map(|sample| sample.stats.chars).collect::<Vec<_>>();
    chars.sort_unstable();
    let works = samples
        .iter()
        .map(|sample| sample.work_id.as_str())
        .collect::<BTreeSet<_>>();
    json!({
        "documents": works.len(),
        "paragraph_chars": {
            "p25": percentile(&chars, 0.25),
            "p50": percentile(&chars, 0.50),
            "p75": percentile(&chars, 0.75),
        },
    })
}

fn rule_json(
    rule: &DerivedRule,
    decision: Option<&RuleDecision>,
    applied: bool,
    sample_ids: &[String],
    evidence: &[Value],
) -> Value {
    let state = effective_state(rule, decision);
    json!({
        "id": rule.id,
        "genre": rule.genre,
        "slot": rule.slot,
        "action": rule.action,
        "value": action_label(&rule.action),
        "label": format!("{} · {}", rule.slot, action_label(&rule.action)),
        "state": state,
        "applied": applied && state == "active",
        "support_works": rule.support_families.len(),
        "support_families": rule.support_families.iter().cloned().collect::<Vec<_>>(),
        "basis_signal_ids": rule.basis,
        "counterexample_works": rule.counter_families.len(),
        "counterexample_families": rule.counter_families.iter().cloned().collect::<Vec<_>>(),
        "counterexample_signal_ids": rule.counter_basis,
        "sample_ids": sample_ids,
        "evidence": evidence,
        "last_evidence_ms": rule.last_at_ms.max(rule.last_counter_ms),
        "decision": decision.map(|decision| json!({"state": decision.state, "at_ms": decision.at_ms})),
    })
}

pub(super) fn rule_ref_json(rule: &Value) -> Value {
    json!({
        "id": rule["id"],
        "slot": rule["slot"],
        "action": rule["action"],
        "value": rule["value"],
    })
}

/// Split a section body into sentences at 。！？ and line breaks. Each sentence
/// keeps its terminator so a real before/after line reads naturally.
fn split_sentences(body: &str) -> Vec<String> {
    let mut out = Vec::new();
    let mut current = String::new();
    for ch in body.chars() {
        if ch == '\r' {
            continue;
        }
        if ch == '\n' {
            let trimmed = current.trim();
            if !trimmed.is_empty() {
                out.push(trimmed.to_owned());
            }
            current.clear();
            continue;
        }
        current.push(ch);
        if matches!(ch, '。' | '！' | '？') {
            let trimmed = current.trim();
            if !trimmed.is_empty() {
                out.push(trimmed.to_owned());
            }
            current.clear();
        }
    }
    let trimmed = current.trim();
    if !trimmed.is_empty() {
        out.push(trimmed.to_owned());
    }
    out
}

fn clip_evidence_sentence(text: &str) -> String {
    let trimmed = text.trim();
    if trimmed.chars().count() <= MAX_EVIDENCE_CHARS {
        return trimmed.to_owned();
    }
    let mut out: String = trimmed.chars().take(MAX_EVIDENCE_CHARS).collect();
    out.push('…');
    out
}

/// The first differing sentence between the old and new section body. A side
/// that has no sentence at that index (an appended or deleted sentence) stays
/// `None`; unreadable/missing sections yield `(None, None)` so no text is ever
/// invented.
fn sentence_diff(old_body: Option<&str>, new_body: Option<&str>) -> (Option<String>, Option<String>) {
    let (Some(old_body), Some(new_body)) = (old_body, new_body) else {
        return (None, None);
    };
    let old = split_sentences(old_body);
    let new = split_sentences(new_body);
    let max = old.len().max(new.len());
    let Some(index) = (0..max).find(|index| old.get(*index) != new.get(*index)) else {
        return (None, None);
    };
    (
        old.get(index).map(|sentence| clip_evidence_sentence(sentence)),
        new.get(index).map(|sentence| clip_evidence_sentence(sentence)),
    )
}

fn work_title(db: &Connection, notebook_id: &str, work_id: &str) -> Result<Option<String>> {
    let artifact: Option<String> = db
        .query_row(
            "SELECT title FROM artifacts WHERE id=?1 AND notebook_id=?2",
            params![work_id, notebook_id],
            |row| row.get(0),
        )
        .optional()?;
    if artifact.is_some() {
        return Ok(artifact);
    }
    let note: Option<String> = db
        .query_row(
            "SELECT title FROM notes WHERE id=?1 AND notebook_id=?2",
            params![work_id, notebook_id],
            |row| row.get(0),
        )
        .optional()?;
    Ok(note)
}

/// Read one section `(heading, body)` from a stored artifact revision, scoped
/// to its notebook. Missing rows or unparseable sections return `None`.
fn artifact_section_at(
    db: &Connection,
    notebook_id: &str,
    artifact_id: &str,
    revision_id: &str,
    block_id: &str,
) -> Result<Option<(String, String)>> {
    let raw: Option<String> = db
        .query_row(
            "SELECT r.sections_json FROM artifact_revisions r
             JOIN artifacts a ON a.id=r.artifact_id
             WHERE r.id=?1 AND r.artifact_id=?2 AND a.notebook_id=?3",
            params![revision_id, artifact_id, notebook_id],
            |row| row.get(0),
        )
        .optional()?;
    let Some(raw) = raw else {
        return Ok(None);
    };
    let sections: Vec<artifacts::ArtifactSection> = serde_json::from_str(&raw).unwrap_or_default();
    Ok(sections
        .into_iter()
        .find(|section| section.id == block_id)
        .map(|section| (section.heading, section.body)))
}

/// One evidence entry for a rule: the declared pointer plus the real first
/// changed sentence read on demand from the stored revisions. Signals never
/// store user text, so an old/declaration-only signal honestly says `declared`.
fn evidence_entry(db: &Connection, notebook_id: &str, signal: &authorship::IntentRecord) -> Result<Value> {
    let title = work_title(db, notebook_id, &signal.work_id)?;
    let mut section_heading: Option<String> = None;
    let mut before: Option<String> = None;
    let mut after: Option<String> = None;
    let mut source = "declared";
    if let (Some(artifact_id), Some(base_revision_id), Some(revision_id), Some(block_id)) = (
        signal.artifact_id.as_deref(),
        signal.base_revision_id.as_deref(),
        signal.revision_id.as_deref(),
        signal.block_id.as_deref(),
    ) {
        let old = artifact_section_at(db, notebook_id, artifact_id, base_revision_id, block_id)?;
        let new = artifact_section_at(db, notebook_id, artifact_id, revision_id, block_id)?;
        if let Some((heading, _)) = &new {
            section_heading = Some(heading.clone());
        }
        let (old_sentence, new_sentence) = sentence_diff(
            old.as_ref().map(|(_, body)| body.as_str()),
            new.as_ref().map(|(_, body)| body.as_str()),
        );
        if old_sentence.is_some() || new_sentence.is_some() {
            before = old_sentence;
            after = new_sentence;
            source = "artifact_revision";
        }
    }
    Ok(json!({
        "signal_id": signal.id,
        "intent": signal.intent,
        "work_id": signal.work_id,
        "work_title": title,
        "at_ms": signal.at_ms,
        "revision_id": signal.revision_id,
        "base_revision_id": signal.base_revision_id,
        "block_id": signal.block_id,
        "section_heading": section_heading,
        "before": before,
        "after": after,
        "source": source,
    }))
}

/// Basis evidence first, then counterexamples, both bounded per rule.
fn evidence_json(
    db: &Connection,
    notebook_id: &str,
    basis: &[String],
    counter: &[String],
    author: &authorship::AuthorDoc,
) -> Result<Vec<Value>> {
    let by_id: BTreeMap<&str, &authorship::IntentRecord> = author
        .signals
        .iter()
        .map(|signal| (signal.id.as_str(), signal))
        .collect();
    let mut out = Vec::new();
    for signal_id in basis.iter().take(MAX_EVIDENCE_BASIS) {
        if let Some(signal) = by_id.get(signal_id.as_str()) {
            out.push(evidence_entry(db, notebook_id, signal)?);
        }
    }
    for signal_id in counter.iter().take(MAX_EVIDENCE_COUNTER) {
        if let Some(signal) = by_id.get(signal_id.as_str()) {
            out.push(evidence_entry(db, notebook_id, signal)?);
        }
    }
    Ok(out)
}

/// The plan for one genre: bounded active rules plus pointer-only examples and
/// the ids that justify them. Raw text never appears here.
pub(super) fn plan(db: &Connection, notebook_id: &str, genre: &str) -> Result<Value> {
    let author = authorship::load(db, notebook_id)?;
    let style = load(db, notebook_id)?;
    let repo_doc = repo::load(db, notebook_id)?;
    let marker = repo::restore_marker(db)?;
    let derived = derive_rules(&author, &style);
    let samples = trusted_samples(&author, &style, &repo_doc, marker.as_ref());
    // R4-T11: an unacknowledged restore generation seals the rules until the
    // user accepts the restored history. The view still explains them.
    let sealed = restore_blocks_writes(db, &repo_doc)?;
    let genre_samples = samples
        .iter()
        .filter(|entry| entry.genre == genre)
        .map(|entry| &entry.sample)
        .collect::<Vec<_>>();
    let sample_ids = genre_samples
        .iter()
        .take(MAX_EXAMPLES)
        .map(|sample| sample.id.clone())
        .collect::<Vec<_>>();
    let mut rules = derived
        .iter()
        .filter(|rule| rule.genre == genre)
        .map(|rule| rule_json(rule, style.rule_decisions.get(&rule.id), false, &sample_ids, &[]))
        .collect::<Vec<_>>();
    rules.sort_by(|left, right| {
        (
            left["slot"].as_str(),
            left["action"].as_str(),
            left["id"].as_str(),
        )
            .cmp(&(
                right["slot"].as_str(),
                right["action"].as_str(),
                right["id"].as_str(),
            ))
    });
    let applied_ids = rules
        .iter()
        .filter(|rule| rule["state"] == "active")
        .take(MAX_RULES)
        .map(|rule| rule["id"].as_str().unwrap_or_default().to_owned())
        .collect::<BTreeSet<_>>();
    for rule in rules.iter_mut() {
        let applied = !sealed
            && rule["state"] == "active"
            && rule["id"]
                .as_str()
                .is_some_and(|id| applied_ids.contains(id));
        rule["applied"] = json!(applied);
    }
    let applied_rules = rules
        .iter()
        .filter(|rule| rule["applied"] == true)
        .cloned()
        .collect::<Vec<_>>();
    let mut explain_ids: Vec<String> = Vec::new();
    for rule in &applied_rules {
        for signal_id in rule["basis_signal_ids"].as_array().cloned().unwrap_or_default() {
            if let Some(signal_id) = signal_id.as_str()
                && !explain_ids.iter().any(|existing| existing == signal_id)
            {
                explain_ids.push(signal_id.to_owned());
            }
        }
    }
    for sample_id in &sample_ids {
        if !explain_ids.iter().any(|existing| existing == sample_id) {
            explain_ids.push(sample_id.clone());
        }
    }
    let revision = retrieval::hash(
        &serde_json::to_string(&json!({
            "genre": genre,
            "rules": applied_rules.iter().map(|rule| rule["id"].clone()).collect::<Vec<_>>(),
            "examples": sample_ids,
        }))
        .unwrap_or_default(),
    );
    Ok(json!({
        "genre": genre,
        "revision": revision,
        "applied": !sealed && !applied_rules.is_empty(),
        "sealed": sealed,
        "rules": applied_rules.iter().map(rule_ref_json).collect::<Vec<_>>(),
        "examples": examples_json(&genre_samples),
        "protected": PROTECTED,
        "explain_ids": explain_ids,
        "max_rules": MAX_RULES,
        "max_examples": MAX_EXAMPLES,
        "descriptive": descriptive_json(&genre_samples),
    }))
}

/// All rules of one genre for the review surface, including the ones that are
/// still collecting, blocked or rejected, each with its basis.
fn rules_view(db: &Connection, notebook_id: &str, genre: Option<&str>) -> Result<Value> {
    let author = authorship::load(db, notebook_id)?;
    let style = load(db, notebook_id)?;
    let repo_doc = repo::load(db, notebook_id)?;
    let marker = repo::restore_marker(db)?;
    let derived = derive_rules(&author, &style);
    let samples = trusted_samples(&author, &style, &repo_doc, marker.as_ref());
    let sealed = restore_blocks_writes(db, &repo_doc)?;

    let mut genres: BTreeMap<String, Value> = BTreeMap::new();
    for genre in style.work_genre.values() {
        genres.entry(genre.clone()).or_insert_with(|| {
            json!({"genre": genre, "works": 0, "samples": 0, "rules_active": 0, "rules_pending": 0, "rules_blocked": 0})
        });
    }
    for genre in derived.iter().map(|rule| rule.genre.clone()) {
        genres.entry(genre.clone()).or_insert_with(|| {
            json!({"genre": genre, "works": 0, "samples": 0, "rules_active": 0, "rules_pending": 0, "rules_blocked": 0})
        });
    }
    for entry in genres.values_mut() {
        let name = entry["genre"].as_str().unwrap_or_default().to_owned();
        entry["works"] = json!(style.work_genre.values().filter(|genre| **genre == name).count());
        entry["samples"] = json!(samples.iter().filter(|sample| sample.genre == name).count());
    }
    let selected = genre.map(normalize_genre).transpose()?;
    let rules = match selected.as_deref() {
        Some(genre) => {
            let samples_for_genre = samples
                .iter()
                .filter(|entry| entry.genre == genre)
                .map(|entry| &entry.sample)
                .collect::<Vec<_>>();
            let sample_ids = samples_for_genre
                .iter()
                .take(MAX_EXAMPLES)
                .map(|sample| sample.id.clone())
                .collect::<Vec<_>>();
            let mut rules = derived
                .iter()
                .filter(|rule| rule.genre == genre)
                .map(|rule| {
                    let evidence =
                        evidence_json(db, notebook_id, &rule.basis, &rule.counter_basis, &author)?;
                    Ok(rule_json(
                        rule,
                        style.rule_decisions.get(&rule.id),
                        false,
                        &sample_ids,
                        &evidence,
                    ))
                })
                .collect::<Result<Vec<Value>>>()?;
            rules.sort_by(|left, right| {
                (
                    left["slot"].as_str(),
                    left["action"].as_str(),
                    left["id"].as_str(),
                )
                    .cmp(&(
                        right["slot"].as_str(),
                        right["action"].as_str(),
                        right["id"].as_str(),
                    ))
            });
            let applied_ids = rules
                .iter()
                .filter(|rule| rule["state"] == "active")
                .take(MAX_RULES)
                .map(|rule| rule["id"].as_str().unwrap_or_default().to_owned())
                .collect::<BTreeSet<_>>();
            for rule in rules.iter_mut() {
                rule["applied"] = json!(!sealed
                    && rule["state"] == "active"
                    && rule["id"]
                        .as_str()
                        .is_some_and(|id| applied_ids.contains(id)));
            }
            rules
        }
        None => Vec::new(),
    };
    for entry in genres.values_mut() {
        let name = entry["genre"].as_str().unwrap_or_default().to_owned();
        let genre_rules = derived
            .iter()
            .filter(|rule| rule.genre == name)
            .map(|rule| effective_state(rule, style.rule_decisions.get(&rule.id)))
            .collect::<Vec<_>>();
        entry["rules_active"] = json!(genre_rules.iter().filter(|state| **state == "active").count());
        entry["rules_pending"] = json!(genre_rules.iter().filter(|state| **state == "needs_confirmation").count());
        entry["rules_blocked"] = json!(genre_rules
            .iter()
            .filter(|state| **state == "blocked" || **state == "rejected")
            .count());
    }
    let plan_value = match selected.as_deref() {
        Some(genre) => plan(db, notebook_id, genre)?,
        None => Value::Null,
    };
    Ok(json!({
        "notebook_id": notebook_id,
        "genre": selected,
        "sealed": sealed,
        "genres": genres.into_values().collect::<Vec<_>>(),
        "rules": rules,
        "plan": plan_value,
        "policy": {
            "sample_policy": "local_only",
            "min_support_works": MIN_SUPPORT_WORKS,
            "max_rules": MAX_RULES,
            "max_examples": MAX_EXAMPLES,
            "protected": PROTECTED,
            "rule_source": "explicit_edit_intents",
            "example_source": "verified_user_original_samples",
            "review": "blind_ab",
        },
        "provenance": {
            "text_stored": false,
            "prompt_stored": false,
            "remote": false,
            "ai_pool_guard": true,
        },
    }))
}

/// Append at most three active rules for `genre` to the generation prompt and
/// return the stored plan. Returns `None` when the genre has no active rule,
/// so a workspace that never confirmed one is byte-identical to before.
pub(crate) fn generation_plan(
    db: &Connection,
    notebook_id: &str,
    genre: &str,
) -> Result<Option<(String, Value)>> {
    let plan_value = plan(db, notebook_id, genre)?;
    if plan_value["applied"] != true {
        return Ok(None);
    }
    let block = compose_block(&plan_value, &[]);
    Ok(Some((block, plan_value)))
}

/// The preview helper behind `preview_plan`. `include_examples` stays opt-in:
/// raw sample text is never sent to a provider otherwise, and even then only
/// the short verified snippet is read from the user's own stored revision.
pub(crate) fn preview_plan(
    db: &Connection,
    notebook_id: &str,
    genre: &str,
    include_examples: bool,
) -> Result<Option<(String, Value)>> {
    let plan_value = plan(db, notebook_id, genre)?;
    if plan_value["applied"] != true {
        return Ok(None);
    }
    let snippets = if include_examples {
        resolve_snippets(db, &plan_value)?
    } else {
        Vec::new()
    };
    let block = compose_block(&plan_value, &snippets);
    Ok(Some((block, plan_value)))
}

pub(super) fn compose_block(plan_value: &Value, snippets: &[String]) -> String {
    let mut out = String::from(
        "写作风格（按体裁确认，只调整表达方式；受保护内容：数字、单位、否定、比较对象、证据归属、限制条件；不得删除或弱化限定语，不得新增证据或引用编号）：",
    );
    for (index, rule) in plan_value["rules"]
        .as_array()
        .cloned()
        .unwrap_or_default()
        .iter()
        .enumerate()
    {
        out.push_str(&format!(
            "\n{}. [{}] {}（{}）",
            index + 1,
            rule["slot"].as_str().unwrap_or("general"),
            rule["value"].as_str().unwrap_or_default(),
            rule["action"].as_str().unwrap_or_default(),
        ));
    }
    if !snippets.is_empty() {
        out.push_str("\n风格示范（来自本人已确认段落，只作表达参考，不得借用其中事实）：");
        for snippet in snippets {
            out.push_str(&format!("\n「{snippet}」"));
        }
    }
    out
}

fn slice_chars(body: &str, start: usize, end: usize) -> String {
    body.chars()
        .skip(start)
        .take(end.saturating_sub(start))
        .collect()
}

fn resolve_span_text(
    db: &Connection,
    work_id: &str,
    revision_id: &str,
    block_id: &str,
    start: usize,
    end: usize,
) -> Result<Option<String>> {
    let sections_raw: Option<String> = db
        .query_row(
            "SELECT sections_json FROM artifact_revisions WHERE id=?1 AND artifact_id=?2",
            params![revision_id, work_id],
            |row| row.get(0),
        )
        .optional()?;
    if let Some(raw) = sections_raw {
        let sections: Vec<artifacts::ArtifactSection> =
            serde_json::from_str(&raw).unwrap_or_default();
        let Some(section) = sections.iter().find(|section| section.id == block_id) else {
            return Ok(None);
        };
        return Ok(Some(slice_chars(&section.body, start, end)));
    }
    let content: Option<String> = db
        .query_row(
            "SELECT content FROM note_revisions WHERE id=?1 AND note_id=?2",
            params![revision_id, work_id],
            |row| row.get(0),
        )
        .optional()?;
    Ok(content.map(|content| slice_chars(&content, start, end)))
}

/// Read at most two verified snippets from the user's own revisions. A pointer
/// whose stored text no longer matches its admitted hash is skipped: a changed
/// or restored work must never leak through a stale sample.
pub(super) fn resolve_snippets(db: &Connection, plan_value: &Value) -> Result<Vec<String>> {
    let mut out = Vec::new();
    let mut total = 0usize;
    for example in plan_value["examples"]
        .as_array()
        .cloned()
        .unwrap_or_default()
    {
        if out.len() >= MAX_EXAMPLES || total >= MAX_SNIPPET_TOTAL_CHARS {
            break;
        }
        let work_id = example["work_id"].as_str().unwrap_or_default();
        let revision_id = example["revision_id"].as_str().unwrap_or_default();
        let block_id = example["block_id"].as_str().unwrap_or_default();
        let start = example["span"]["start"].as_u64().unwrap_or(0) as usize;
        let end = example["span"]["end"].as_u64().unwrap_or(0) as usize;
        let Some(text) = resolve_span_text(db, work_id, revision_id, block_id, start, end)? else {
            continue;
        };
        if retrieval::hash(&text) != example["content_hash"].as_str().unwrap_or_default() {
            continue;
        }
        let clipped = text.chars().take(MAX_SNIPPET_CHARS).collect::<String>();
        if clipped.trim().is_empty() {
            continue;
        }
        total += clipped.chars().count();
        out.push(clipped);
    }
    Ok(out)
}

pub(super) fn measures(body: &str) -> Vec<String> {
    let mut out = MEASURE
        .find_iter(body)
        .map(|found| {
            found
                .as_str()
                .split_whitespace()
                .collect::<String>()
                .to_lowercase()
        })
        .collect::<Vec<_>>();
    out.sort_unstable();
    out
}

pub(super) fn labels(body: &str) -> Vec<String> {
    let mut out = LABEL
        .captures_iter(body)
        .filter_map(|captures| captures.get(1).map(|value| value.as_str().to_owned()))
        .collect::<Vec<_>>();
    out.sort_unstable();
    out
}

pub(super) fn caveat_markers(body: &str) -> BTreeSet<String> {
    let lower = body.to_lowercase();
    CAVEAT_MARKERS
        .iter()
        .filter(|marker| lower.contains(*marker))
        .map(|marker| (*marker).to_owned())
        .collect()
}

pub(super) fn limit_set(limits: &[crate::artifacts::claim_gate::MissingLimit]) -> BTreeSet<(usize, String, String)> {
    limits
        .iter()
        .map(|limit| (limit.label, limit.phrase.clone(), limit.text.clone()))
        .collect()
}

fn ensure_work(db: &Connection, notebook_id: &str, work_id: &str) -> Result<()> {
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

/// Give a work the genre derived from the report purpose, unless the author
/// already assigned one. The editor calls this when an explicit preference is
/// saved, so "mark this as my preference" on a brief report is enough to teach
/// that genre; the first explicit assignment always wins over the derivation.
pub(crate) fn ensure_work_genre(
    db: &Connection,
    notebook_id: &str,
    work_id: &str,
    genre: &str,
) -> Result<bool> {
    let genre = normalize_genre(genre)?;
    let mut doc = load(db, notebook_id)?;
    if doc.work_genre.contains_key(work_id) {
        return Ok(false);
    }
    doc.work_genre.insert(work_id.to_owned(), genre);
    save(db, notebook_id, &mut doc)?;
    Ok(true)
}

pub(super) fn restore_blocks_writes(db: &Connection, doc: &repo::Doc) -> Result<bool> {
    match repo::restore_marker(db)? {
        Some(marker) => {
            let acknowledged = doc.restore.as_ref().is_some_and(|restore| {
                restore.marker == marker.marker && restore.acknowledged_at.is_some()
            });
            Ok(!acknowledged)
        }
        None => Ok(false),
    }
}

/// Record one explicit style act as the same kind of edit signal R4-T17
/// consumes. It never admits a sample: the text itself stays exactly where the
/// user wrote it.
#[allow(clippy::too_many_arguments)]
pub(super) fn record_style_signal(
    db: &Connection,
    notebook_id: &str,
    author: &mut authorship::AuthorDoc,
    repo_doc: &mut repo::Doc,
    work_id: &str,
    revision_id: Option<&str>,
    block_id: Option<&str>,
    intent: &str,
    slot: &str,
    action: Option<&str>,
    event_key: &str,
) -> Result<Value> {
    if let Some(existing) = author
        .signals
        .iter()
        .find(|signal| signal.event_key.as_deref() == Some(event_key))
    {
        return Ok(json!({"id": existing.id, "recorded": false}));
    }
    let record = authorship::IntentRecord {
        id: id(),
        work_id: work_id.to_owned(),
        revision_id: revision_id.map(str::to_owned),
        block_id: block_id.map(str::to_owned),
        intent: intent.to_owned(),
        slot: slot.to_owned(),
        action: action.map(str::to_owned),
        event_key: Some(event_key.to_owned()),
        at_ms: repo::millis(),
        artifact_id: Some(work_id.to_owned()),
        base_revision_id: None,
    };
    let value = json!({
        "id": record.id,
        "work_id": record.work_id,
        "revision_id": record.revision_id,
        "block_id": record.block_id,
        "intent": record.intent,
        "slot": record.slot,
        "action": record.action,
        "recorded": true,
    });
    author.signals.push(record);
    if author.signals.len() > MAX_AUTHOR_SIGNALS {
        let excess = author.signals.len() - MAX_AUTHOR_SIGNALS;
        author.signals.drain(0..excess);
    }
    authorship::save(db, notebook_id, author)?;
    let kind = match intent {
        "reject" => "reject",
        "preference" | "structural" => "edit",
        _ => "checkpoint",
    };
    let purpose = format!("style:{intent}:{slot}");
    repo::record_signal(
        repo_doc,
        repo::SignalSpec {
            kind,
            actor: "self",
            purpose: &purpose,
            event_key: Some(&format!("style:{event_key}")),
            object_ref: revision_id,
        },
    );
    repo::save(db, notebook_id, repo_doc)?;
    Ok(value)
}

// ---------------------------------------------------------------------------
// HTTP handlers
// ---------------------------------------------------------------------------

#[derive(Deserialize)]
pub(crate) struct RulesQuery {
    genre: Option<String>,
}

pub(crate) async fn list_rules(
    State(state): State<AppState>,
    Path(notebook_id): Path<String>,
    Query(query): Query<RulesQuery>,
) -> Result<Json<Value>> {
    let value = state
        .db_read(move |db| {
            store::notebook(db, &notebook_id)?;
            rules_view(db, &notebook_id, query.genre.as_deref())
        })
        .await?;
    Ok(Json(value))
}

pub(crate) async fn assign_genre(
    State(state): State<AppState>,
    Path(notebook_id): Path<String>,
    Json(body): Json<Value>,
) -> Result<Json<Value>> {
    let work_id = required(&body, "work_id", 160)?;
    let genre = optional_text(&body, "genre", MAX_GENRE)?;
    let value = state
        .db(move |db| {
            let tx = db.transaction_with_behavior(TransactionBehavior::Immediate)?;
            store::notebook(&tx, &notebook_id)?;
            ensure_work(&tx, &notebook_id, &work_id)?;
            let mut doc = load(&tx, &notebook_id)?;
            let assigned = genre
                .as_deref()
                .map(str::trim)
                .filter(|genre| !genre.is_empty())
                .map(normalize_genre)
                .transpose()?;
            match &assigned {
                Some(genre) => {
                    doc.work_genre.insert(work_id.clone(), genre.clone());
                }
                None => {
                    doc.work_genre.remove(&work_id);
                }
            }
            save(&tx, &notebook_id, &mut doc)?;
            tx.commit()?;
            Ok(json!({
                "work_id": work_id,
                "genre": assigned,
                "assigned": assigned.is_some(),
                "genres": doc.work_genre.values().cloned().collect::<BTreeSet<_>>(),
            }))
        })
        .await?;
    Ok(Json(value))
}

pub(crate) async fn decide_rule(
    State(state): State<AppState>,
    Path((notebook_id, rule_id)): Path<(String, String)>,
    Json(body): Json<Value>,
) -> Result<Json<Value>> {
    let decision = required(&body, "decision", 20)?;
    if decision != "accept" && decision != "reject" {
        return Err(ApiError::validation("决定必须是 accept 或 reject"));
    }
    let value = state
        .db(move |db| {
            let tx = db.transaction_with_behavior(TransactionBehavior::Immediate)?;
            store::notebook(&tx, &notebook_id)?;
            let mut repo_doc = repo::load(&tx, &notebook_id)?;
            if !repo_doc.scope.write_ok {
                return Err(jobs::conflict("个性化范围已暂停写入，未记录风格规则决定"));
            }
            if restore_blocks_writes(&tx, &repo_doc)? {
                return Err(jobs::conflict("备份恢复尚未确认，风格规则决定暂不记录"));
            }
            let mut author = authorship::load(&tx, &notebook_id)?;
            let mut style = load(&tx, &notebook_id)?;
            let derived = derive_rules(&author, &style);
            let rule = derived
                .iter()
                .find(|rule| rule.id == rule_id)
                .cloned()
                .ok_or_else(|| ApiError::missing("风格规则"))?;
            let state_name = if decision == "accept" {
                "accepted"
            } else {
                "rejected"
            };
            style.rule_decisions.insert(
                rule.id.clone(),
                RuleDecision {
                    state: state_name.to_owned(),
                    at_ms: repo::millis(),
                    genre: rule.genre.clone(),
                    slot: rule.slot.clone(),
                    action: rule.action.clone(),
                },
            );
            if style.rule_decisions.len() > MAX_RULE_DECISIONS {
                let stale = style
                    .rule_decisions
                    .iter()
                    .min_by_key(|(_, decision)| decision.at_ms)
                    .map(|(id, _)| id.clone());
                if let Some(stale) = stale
                    && stale != rule.id
                {
                    style.rule_decisions.remove(&stale);
                }
            }
            save(&tx, &notebook_id, &mut style)?;
            let work_id = rule.work_id.clone().unwrap_or_default();
            // The action travels with a rejection too, so the negative signal
            // lands on the same rule instead of inventing a slot-level one.
            let intent = if decision == "accept" { "preference" } else { "reject" };
            let action = Some(rule.action.as_str());
            let mut recorded = json!(null);
            if !work_id.is_empty() {
                recorded = record_style_signal(
                    &tx,
                    &notebook_id,
                    &mut author,
                    &mut repo_doc,
                    &work_id,
                    None,
                    Some(&format!("style-rule:{}", rule.id)),
                    intent,
                    &rule.slot,
                    action,
                    &format!("style-rule:{}:{state_name}", rule.id),
                )?;
            }
            let samples = trusted_samples(
                &author,
                &style,
                &repo_doc,
                repo::restore_marker(&tx)?.as_ref(),
            );
            let sample_ids = samples
                .iter()
                .filter(|entry| entry.genre == rule.genre)
                .map(|entry| entry.sample.id.clone())
                .take(MAX_EXAMPLES)
                .collect::<Vec<_>>();
            let evidence =
                evidence_json(&tx, &notebook_id, &rule.basis, &rule.counter_basis, &author)?;
            let reply = rule_json(
                &rule,
                style.rule_decisions.get(&rule.id),
                false,
                &sample_ids,
                &evidence,
            );
            tx.commit()?;
            Ok(json!({"rule": reply, "recorded": recorded}))
        })
        .await?;
    Ok(Json(value))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_number_with_a_unit_is_a_protected_measurement() {
        assert_eq!(measures("实验测得 42 ms，另一个 0.5 s。"), vec!["0.5s", "42ms"]);
        assert_eq!(measures("第 1 篇里没有单位"), Vec::<String>::new());
    }

    #[test]
    fn citation_labels_and_caveats_are_compared_and_not_paraphrased() {
        assert_eq!(labels("结论 [1]，补充 [ 2 ]。"), vec!["1", "2"]);
        assert_eq!(
            caveat_markers("只测了一台设备，不能外推。"),
            BTreeSet::from(["不能外推".to_owned()])
        );
    }

    #[test]
    fn rule_ids_are_per_genre_and_stable() {
        assert_eq!(
            rule_id("brief", "opening", "lead_with_conclusion"),
            rule_id("brief", "opening", "lead_with_conclusion")
        );
        assert_ne!(
            rule_id("brief", "opening", "lead_with_conclusion"),
            rule_id("review", "opening", "lead_with_conclusion")
        );
    }

    #[test]
    fn the_purpose_maps_to_a_default_genre() {
        assert_eq!(genre_for_purpose(Some("brief")), "brief");
        assert_eq!(genre_for_purpose(Some("decision")), "decision");
        assert_eq!(genre_for_purpose(None), "review");
        assert_eq!(genre_for_purpose(Some("learning")), "review");
    }

    fn preference_author(signal_ids: &[&str]) -> authorship::AuthorDoc {
        let mut author = authorship::AuthorDoc::default();
        for signal_id in signal_ids {
            author.signals.push(authorship::IntentRecord {
                id: (*signal_id).to_owned(),
                work_id: format!("w-{signal_id}"),
                revision_id: None,
                block_id: None,
                intent: "preference".into(),
                slot: "opening".into(),
                action: Some("lead_with_conclusion".into()),
                event_key: None,
                at_ms: 1,
                artifact_id: None,
                base_revision_id: None,
            });
        }
        author
    }

    fn brief_style_for(signal_ids: &[&str]) -> StyleDoc {
        let mut style = StyleDoc::default();
        for signal_id in signal_ids {
            style
                .work_genre
                .insert(format!("w-{signal_id}"), "brief".into());
        }
        style
    }

    #[test]
    fn excluded_signals_are_skipped_when_rules_are_derived() {
        let ids = ["s1", "s2", "s3"];
        let style = brief_style_for(&ids);
        let author = preference_author(&ids);
        let derived = derive_rules(&author, &style);
        assert_eq!(derived.len(), 1);
        assert_eq!(derived[0].support_families.len(), 3);
        assert_eq!(effective_state(&derived[0], None), "needs_confirmation");

        let mut reduced_author = preference_author(&ids);
        reduced_author.excluded_signals.push("s2".into());
        let reduced = derive_rules(&reduced_author, &style);
        assert_eq!(reduced.len(), 1, "the rule still exists while collecting");
        assert_eq!(reduced[0].support_families.len(), 2);
        assert_eq!(reduced[0].basis, vec!["s1".to_owned(), "s3".to_owned()]);
        assert!(!reduced[0].basis.contains(&"s2".to_owned()));
        assert_eq!(effective_state(&reduced[0], None), "collecting");
    }

    #[test]
    fn an_accepted_rule_is_active_only_while_support_meets_the_bar() {
        let ids = ["s1", "s2", "s3"];
        let style = brief_style_for(&ids);
        let author = preference_author(&ids);
        let derived = derive_rules(&author, &style);
        let rule = &derived[0];
        let accepted = RuleDecision {
            state: "accepted".into(),
            at_ms: 10,
            genre: "brief".into(),
            slot: "opening".into(),
            action: "lead_with_conclusion".into(),
        };
        assert_eq!(effective_state(rule, Some(&accepted)), "active");

        let mut reduced_author = preference_author(&ids);
        reduced_author.excluded_signals.push("s3".into());
        let reduced = derive_rules(&reduced_author, &style);
        assert_eq!(
            effective_state(&reduced[0], Some(&accepted)),
            "collecting",
            "support below the bar withdraws an accepted rule"
        );

        let rejected = RuleDecision {
            state: "rejected".into(),
            at_ms: 20,
            ..accepted
        };
        assert_eq!(effective_state(rule, Some(&rejected)), "rejected");
    }

    #[test]
    fn real_sentence_diff_handles_replace_append_delete_and_bounds_text() {
        // Replaced sentence.
        let (before, after) = sentence_diff(Some("旧结论。保留句。"), Some("新结论。保留句。"));
        assert_eq!(before.as_deref(), Some("旧结论。"));
        assert_eq!(after.as_deref(), Some("新结论。"));

        // Appended sentence: the old side has no sentence at that index.
        let (before, after) = sentence_diff(Some("保留句。"), Some("保留句。新增句。"));
        assert_eq!(before, None);
        assert_eq!(after.as_deref(), Some("新增句。"));

        // Deleted sentence: the new side is absent.
        let (before, after) = sentence_diff(Some("保留句。要删的句。"), Some("保留句。"));
        assert_eq!(before.as_deref(), Some("要删的句。"));
        assert_eq!(after, None);

        // Line breaks and full-width marks both separate sentences.
        let (before, after) = sentence_diff(Some("甲\n乙"), Some("甲\n丙"));
        assert_eq!(before.as_deref(), Some("乙"));
        assert_eq!(after.as_deref(), Some("丙"));

        // Missing/unreadable sections never invent text.
        assert_eq!(sentence_diff(None, Some("新句。")), (None, None));
        assert_eq!(sentence_diff(Some("旧句。"), None), (None, None));
        assert_eq!(sentence_diff(None, None), (None, None));
        assert_eq!(sentence_diff(Some("同句。"), Some("同句。")), (None, None));

        // A long sentence is bounded with an ellipsis.
        let long = "长".repeat(MAX_EVIDENCE_CHARS + 30);
        let (before, after) = sentence_diff(Some(&format!("{long}。")), Some("短句。"));
        let clipped = before.expect("the old long sentence is present");
        assert_eq!(clipped.chars().count(), MAX_EVIDENCE_CHARS + 1);
        assert!(clipped.ends_with('…'));
        assert_eq!(after.as_deref(), Some("短句。"));
    }
}
