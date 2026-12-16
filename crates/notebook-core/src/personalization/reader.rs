//! R4-T16: per-concept reading depth with an explicit preview and a reversible
//! direction.
//!
//! The reader chooses a depth per concept; the choice lives in the
//! already-installed generic `app_settings` store (`reader.v1:<notebook>`) next
//! to the R4-T11 profile document, so no migration and no new table are needed.
//! Three properties are load-bearing and each is reported instead of implied:
//!
//! * **Preview before apply.** `preview` and `current` compute the same plan a
//!   write would produce and never write; a reader sees which items will be
//!   expanded or simplified, which memory entries were used and why, and the
//!   request-cost delta in the same unit `context_plan` uses, before choosing.
//! * **Independence and reversal.** Every concept carries its own depth. Deep
//!   and brief are two stored directions over the *same* ArticleSpec items:
//!   applying one after the other never rewrites a claim, a qualification or an
//!   evidence link, it only selects the already-existing explanation layer.
//!   Reset clears the personalization residue and keeps a replayable event log.
//! * **Behavioral signals never change knowledge.** Dwell time, scroll depth
//!   and opened details are listed under `ignored` with the reason; the
//!   knowledge state comes from the learning evidence rows only, and a
//!   self-reported memory entry stays labelled as self-report.
//!
//! Facts are depth-independent by construction: items come from the R4-T13
//! ArticleSpec (`crate::articles::spec::build_view`), and this module only
//! decides which of them are shown, folded or hidden. Qualifications are never
//! filtered, so a brief summary cannot drop the limits.
use crate::context_plan;
use crate::personalization::{repo, revoke};
use crate::{ApiError, Result, now, store};
use rusqlite::Connection;
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use std::collections::{BTreeMap, BTreeSet};

pub(crate) const KEY_PREFIX: &str = "reader.v1:";
pub(crate) const VERSION: i64 = 1;
pub(crate) const LEVELS: [&str; 3] = ["brief", "core", "deep"];
pub(crate) const DEFAULT_DEPTH: &str = "core";
const DEFAULT_MINUTES: i64 = 15;
const MAX_MINUTES: i64 = 600;
const MODES: [&str; 3] = ["study", "review", "decision"];
const DEFAULT_MODE: &str = "study";
const MAX_CHOICES: usize = 200;
const MAX_EVENTS: usize = 500;
const ORIGIN_USER: &str = "user";
const ORIGIN_DERIVED: &str = "derived";
const EVENT_LIMIT: usize = 50;

fn corrupted() -> ApiError {
    ApiError::internal("阅读深度记录损坏，原记录保留")
}

fn valid_depth(depth: &str) -> bool {
    LEVELS.contains(&depth)
}

fn rank(depth: &str) -> i64 {
    match depth {
        "brief" => 0,
        "deep" => 2,
        _ => 1,
    }
}

/// One stored per-concept direction. `origin` separates the user's explicit
/// choice (survives memory being switched off) from a suggestion derived from
/// the learning evidence (paused with the memory).
#[derive(Clone, Debug, Serialize, Deserialize)]
pub(crate) struct StoredChoice {
    pub depth: String,
    pub origin: String,
    #[serde(default)]
    pub basis: Vec<String>,
    pub updated_ms: i64,
}

/// A minimal replayable event. It records the direction change, never article
/// text, so a failure can be explained after the fact without a second copy of
/// the reading material.
#[derive(Clone, Debug, Serialize, Deserialize)]
pub(crate) struct Event {
    pub at_ms: i64,
    pub concept_id: String,
    pub from: String,
    pub to: String,
    pub action: String,
    #[serde(default)]
    pub basis: Vec<String>,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
pub(crate) struct Doc {
    #[serde(default = "version")]
    pub version: i64,
    #[serde(default)]
    pub concepts: BTreeMap<String, StoredChoice>,
    #[serde(default)]
    pub events: Vec<Event>,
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
            concepts: BTreeMap::new(),
            events: Vec::new(),
            updated_at: String::new(),
        }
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
    doc.updated_at = now();
    store::set_setting(
        tx,
        &format!("{KEY_PREFIX}{notebook_id}"),
        &serde_json::to_string(doc)?,
    )
}

fn push_event(doc: &mut Doc, event: Event) {
    doc.events.push(event);
    if doc.events.len() > MAX_EVENTS {
        let excess = doc.events.len() - MAX_EVENTS;
        doc.events.drain(0..excess);
    }
}

/// One requested direction. The HTTP layer hands these over after validation;
/// the store keeps the last one per concept id.
#[derive(Clone, Debug)]
pub(crate) struct Choice {
    pub concept_id: String,
    pub depth: String,
}

/// The parsed request shared by preview, apply, reset and current reads.
#[derive(Clone, Debug)]
pub(crate) struct Request {
    pub notebook_id: String,
    pub artifact_id: Option<String>,
    pub revision_id: Option<String>,
    pub minutes: i64,
    pub mode: String,
    pub default_depth: String,
    pub choices: Vec<Choice>,
    pub signals: Value,
    pub reset: bool,
}

impl Request {
    fn explicit(&self, concept_id: &str) -> Option<&str> {
        self.choices
            .iter()
            .find(|choice| choice.concept_id == concept_id)
            .map(|choice| choice.depth.as_str())
    }

    fn choice_map(&self) -> BTreeMap<String, &str> {
        self.choices
            .iter()
            .map(|choice| (choice.concept_id.clone(), choice.depth.as_str()))
            .collect()
    }
}

fn text_field(value: Option<&Value>, field: &str, max: usize) -> Result<Option<String>> {
    match value {
        None | Some(Value::Null) => Ok(None),
        Some(Value::String(text)) => {
            let text = text.trim();
            if text.is_empty() || text.chars().count() > max || text.contains('\0') {
                return Err(ApiError::validation(format!(
                    "{field} 不能为空、包含空字符或超过 {max} 个字符"
                )));
            }
            Ok(Some(text.to_owned()))
        }
        Some(_) => Err(ApiError::validation(format!("{field} 必须是字符串"))),
    }
}

const REQUEST_FIELDS: [&str; 8] = [
    "artifact_id",
    "revision_id",
    "minutes",
    "mode",
    "default_depth",
    "choices",
    "signals",
    "reset",
];

/// Parse one preview/apply body. Unknown fields are refused on purpose: a
/// request that tries to change the contract (for example `mode: "summary"` or
/// a `hide_claims` flag) fails loudly instead of silently dropping limits.
pub(crate) fn parse_request(notebook_id: &str, body: &Value) -> Result<Request> {
    let object = body
        .as_object()
        .ok_or_else(|| ApiError::validation("阅读深度请求必须是对象"))?;
    for key in object.keys() {
        if !REQUEST_FIELDS.contains(&key.as_str()) {
            return Err(ApiError::validation(format!(
                "不支持的阅读深度字段 {key}；简要视图不能删除主张或限定条件"
            )));
        }
    }
    let artifact_id = text_field(object.get("artifact_id"), "artifact_id", 100)?;
    let revision_id = text_field(object.get("revision_id"), "revision_id", 100)?;
    let mode = text_field(object.get("mode"), "mode", 30)?.unwrap_or_else(|| DEFAULT_MODE.to_owned());
    if !MODES.contains(&mode.as_str()) {
        return Err(ApiError::validation(format!(
            "mode 必须是 {} 之一",
            MODES.join("、")
        )));
    }
    let default_depth =
        text_field(object.get("default_depth"), "default_depth", 10)?.unwrap_or_else(|| DEFAULT_DEPTH.to_owned());
    if !valid_depth(&default_depth) {
        return Err(ApiError::validation("阅读深度必须为 brief、core 或 deep"));
    }
    let minutes = match object.get("minutes") {
        None | Some(Value::Null) => DEFAULT_MINUTES,
        Some(value) => value
            .as_i64()
            .filter(|value| (1..=MAX_MINUTES).contains(value))
            .ok_or_else(|| ApiError::validation(format!("minutes 必须是 1 到 {MAX_MINUTES} 之间的整数")))?,
    };
    let mut choices: BTreeMap<String, String> = BTreeMap::new();
    if let Some(list) = object.get("choices") {
        let list = list
            .as_array()
            .ok_or_else(|| ApiError::validation("choices 必须是数组"))?;
        if list.len() > MAX_CHOICES {
            return Err(ApiError::validation(format!("choices 最多 {MAX_CHOICES} 项")));
        }
        for raw in list {
            let entry = raw
                .as_object()
                .ok_or_else(|| ApiError::validation("choices 的每一项必须是对象"))?;
            for key in entry.keys() {
                if key != "concept_id" && key != "depth" {
                    return Err(ApiError::validation(format!(
                        "不支持的阅读深度选择字段 {key}；不能把概念或限定条件从页面中删除"
                    )));
                }
            }
            let concept_id = text_field(entry.get("concept_id"), "concept_id", 100)?
                .ok_or_else(|| ApiError::validation("choices 缺少 concept_id"))?;
            let depth = text_field(entry.get("depth"), "depth", 10)?
                .ok_or_else(|| ApiError::validation("choices 缺少 depth"))?;
            if !valid_depth(&depth) {
                return Err(ApiError::validation("阅读深度必须为 brief、core 或 deep"));
            }
            // A repeated concept keeps the last direction, like a form field.
            choices.insert(concept_id, depth);
        }
    }
    let signals = match object.get("signals") {
        None | Some(Value::Null) => Value::Object(serde_json::Map::new()),
        Some(value) if value.is_object() => value.clone(),
        Some(_) => return Err(ApiError::validation("signals 必须是对象")),
    };
    let reset = match object.get("reset") {
        None | Some(Value::Null) => false,
        Some(Value::Bool(value)) => *value,
        Some(_) => return Err(ApiError::validation("reset 必须是布尔值")),
    };
    Ok(Request {
        notebook_id: notebook_id.to_owned(),
        artifact_id,
        revision_id,
        minutes,
        mode,
        default_depth,
        choices: choices
            .into_iter()
            .map(|(concept_id, depth)| Choice { concept_id, depth })
            .collect(),
        signals,
        reset,
    })
}

// ---------------------------------------------------------------------------
// Local reads: the ArticleSpec, the memory entries and the learning evidence.
// ---------------------------------------------------------------------------

struct SpecItem {
    id: String,
    kind: String,
    claim_ids: Vec<String>,
    levels: Vec<String>,
    fallback: String,
}

struct Spec {
    notebook_id: String,
    digest: String,
    claims: Vec<Value>,
    section_headings: BTreeMap<String, String>,
    claim_ids: BTreeSet<String>,
    items: Vec<SpecItem>,
}

fn load_spec(db: &Connection, notebook_id: &str, artifact_id: &str, revision_id: Option<&str>) -> Result<Spec> {
    let detail = crate::artifacts::load_artifact_detail(db, artifact_id, revision_id)?;
    if detail["artifact"]["notebook_id"].as_str() != Some(notebook_id) {
        return Err(ApiError::missing("交互成果"));
    }
    let view = crate::articles::spec::build_view(db, &detail, None, None)?;
    let mut section_headings = BTreeMap::new();
    for section in view["sections"].as_array().into_iter().flatten() {
        let heading = section["heading"].as_str().unwrap_or_default().to_owned();
        for claim_id in section["claimIds"].as_array().into_iter().flatten() {
            if let Some(claim_id) = claim_id.as_str() {
                section_headings.insert(claim_id.to_owned(), heading.clone());
            }
        }
    }
    let mut claim_ids = BTreeSet::new();
    let claims: Vec<Value> = view["article"]["claims"].as_array().cloned().unwrap_or_default();
    for claim in &claims {
        if let Some(id) = claim["id"].as_str() {
            claim_ids.insert(id.to_owned());
        }
    }
    let mut items = Vec::new();
    for block in view["article"]["blocks"].as_array().into_iter().flatten() {
        items.push(SpecItem {
            id: block["id"].as_str().unwrap_or_default().to_owned(),
            kind: block["kind"].as_str().unwrap_or("prose").to_owned(),
            claim_ids: string_list(&block["claimIds"]),
            levels: string_list(&block["levels"]),
            fallback: block["fallback"].as_str().unwrap_or_default().to_owned(),
        });
    }
    for component in view["components"].as_array().into_iter().flatten() {
        items.push(SpecItem {
            id: component["id"].as_str().unwrap_or_default().to_owned(),
            kind: component["kind"].as_str().unwrap_or("component").to_owned(),
            claim_ids: string_list(&component["claimIds"]),
            levels: string_list(&component["levels"]),
            fallback: component
                .get("fallback")
                .and_then(Value::as_str)
                .unwrap_or_default()
                .to_owned(),
        });
    }
    Ok(Spec {
        notebook_id: notebook_id.to_owned(),
        digest: view["validation"]["spec_digest"].as_str().unwrap_or_default().to_owned(),
        claims,
        section_headings,
        claim_ids,
        items,
    })
}

fn string_list(value: &Value) -> Vec<String> {
    value
        .as_array()
        .into_iter()
        .flatten()
        .filter_map(|item| item.as_str().map(str::to_owned))
        .collect()
}

fn spec_for(db: &Connection, request: &Request) -> Result<Option<Spec>> {
    match request.artifact_id.as_deref() {
        None => Ok(None),
        Some(artifact_id) => Ok(Some(load_spec(
            db,
            &request.notebook_id,
            artifact_id,
            request.revision_id.as_deref(),
        )?)),
    }
}

#[derive(Clone, Debug, Deserialize)]
struct RawMemoryEntry {
    id: String,
    text: String,
    kind: String,
    provenance: String,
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
}

#[derive(Clone, Debug, Deserialize)]
struct RawMemoryDoc {
    #[serde(default)]
    enabled: bool,
    #[serde(default)]
    entries: Vec<RawMemoryEntry>,
}

/// What the plan consulted. `used` holds only entries the gate lets through;
/// refused entries keep their reason so the explanation cannot drift from the
/// decision the memory module already made.
struct MemoryUsage {
    enabled: bool,
    degraded: bool,
    entries: Vec<RawMemoryEntry>,
    refused: BTreeMap<String, Value>,
}

fn memory_usage(db: &Connection, notebook_id: &str) -> Result<MemoryUsage> {
    let Some(encoded) = store::get_setting(db, &format!("{}{notebook_id}", crate::memory::KEY_PREFIX))? else {
        return Ok(MemoryUsage {
            enabled: false,
            degraded: false,
            entries: Vec::new(),
            refused: BTreeMap::new(),
        });
    };
    let Ok(document) = serde_json::from_str::<RawMemoryDoc>(&encoded) else {
        // A damaged memory document must not take the reading page down: the
        // plan reports itself as degraded and uses no entry.
        return Ok(MemoryUsage {
            enabled: false,
            degraded: true,
            entries: Vec::new(),
            refused: BTreeMap::new(),
        });
    };
    let usage = |enabled: bool| MemoryUsage {
        enabled,
        degraded: false,
        entries: document.entries.clone(),
        refused: BTreeMap::new(),
    };
    let doc = repo::load(db, notebook_id)?;
    let items: Vec<repo::Item<'_>> = document
        .entries
        .iter()
        .map(|entry| repo::Item {
            id: &entry.id,
            kind: &entry.kind,
            text: &entry.text,
            provenance: &entry.provenance,
            hints: repo::KeyHints {
                facet: entry.facet.as_deref(),
                slot: entry.slot.as_deref(),
                audience: entry.audience.as_deref(),
                genre: entry.genre.as_deref(),
                language: entry.language.as_deref(),
            },
        })
        .collect();
    let Ok(resolved) = repo::resolve(&doc, &items) else {
        let mut value = usage(false);
        value.degraded = true;
        return Ok(value);
    };
    let ledger = repo::load_ledger(db, notebook_id)?;
    let gate = revoke::gate(document.enabled, &doc, &resolved, &items, &ledger);
    let mut refused = BTreeMap::new();
    for entry in &document.entries {
        if entry.facet.as_deref() != Some("reading") {
            continue;
        }
        if let Some(reason) = gate.reason(&entry.id) {
            refused.insert(entry.id.clone(), json!({"id": entry.id, "reason": reason}));
        }
    }
    Ok(MemoryUsage {
        enabled: gate.read_ok,
        degraded: false,
        entries: document.entries,
        refused,
    })
}

fn reading_entries<'a>(memory: &'a MemoryUsage, concept_id: &str) -> Vec<&'a RawMemoryEntry> {
    let exact = concept_id.to_owned();
    let prefixed = format!("concept:{concept_id}");
    memory
        .entries
        .iter()
        .filter(|entry| {
            entry.facet.as_deref() == Some("reading")
                && entry
                    .slot
                    .as_deref()
                    .is_some_and(|slot| slot == exact || slot == prefixed)
        })
        .collect()
}

struct Objective {
    id: String,
    title: String,
    independent: i64,
    assisted: i64,
    unknown: i64,
}

/// Read-only projection of the learning evidence counts. It mirrors the
/// current-revision rule the learning list uses; this module never writes
/// evidence and never promotes anything, so a reader opening a page cannot
/// change a knowledge level.
fn objectives(db: &Connection, notebook_id: &str) -> Result<Vec<Objective>> {
    let mut statement = db.prepare(
        "SELECT o.id,o.title,
            (SELECT COUNT(*) FROM objective_evidence e WHERE e.objective_id=o.id AND e.evidence_kind='independent'
                AND e.objective_revision=(SELECT o2.revision FROM learning_objectives o2 WHERE o2.id=e.objective_id)
                AND e.quiz_revision=(SELECT q.current_revision FROM quizzes q WHERE q.id=e.quiz_id)),
            (SELECT COUNT(*) FROM objective_evidence e WHERE e.objective_id=o.id AND e.evidence_kind='assisted'
                AND e.objective_revision=(SELECT o2.revision FROM learning_objectives o2 WHERE o2.id=e.objective_id)
                AND e.quiz_revision=(SELECT q.current_revision FROM quizzes q WHERE q.id=e.quiz_id)),
            (SELECT COUNT(*) FROM objective_evidence e WHERE e.objective_id=o.id AND e.evidence_kind='unknown'
                AND e.objective_revision=(SELECT o2.revision FROM learning_objectives o2 WHERE o2.id=e.objective_id)
                AND e.quiz_revision=(SELECT q.current_revision FROM quizzes q WHERE q.id=e.quiz_id))
         FROM learning_objectives o
         WHERE o.notebook_id=?1 AND o.status='active'
         ORDER BY o.created_at DESC,o.id",
    )?;
    let rows = statement
        .query_map([notebook_id], |row| {
            Ok(Objective {
                id: row.get(0)?,
                title: row.get(1)?,
                independent: row.get(2)?,
                assisted: row.get(3)?,
                unknown: row.get(4)?,
            })
        })?
        .collect::<std::result::Result<Vec<_>, _>>()?;
    Ok(rows)
}

fn objective_for<'a>(
    objective_rows: &'a [Objective],
    claim: &Value,
    heading: &str,
) -> Option<&'a Objective> {
    let statement = claim["statement"].as_str().unwrap_or_default().to_lowercase();
    let heading = heading.to_lowercase();
    objective_rows.iter().find(|objective| {
        let title = objective.title.trim().to_lowercase();
        title.chars().count() >= 2 && (statement.contains(&title) || heading.contains(&title))
    })
}

// ---------------------------------------------------------------------------
// Planning: the same computation feeds preview and apply, so the preview can
// never disagree with what the write would store.
// ---------------------------------------------------------------------------

struct Concept {
    id: String,
    statement: String,
    qualification: String,
    knowledge: Value,
    self_report: Value,
    current: String,
    proposed: String,
    origin: String,
    basis: Vec<String>,
    emphasis: Vec<String>,
    simplified: Vec<String>,
    why: Vec<String>,
}

fn knowledge_of(objective: Option<&Objective>) -> Value {
    match objective {
        None => json!({"state": "unassessed", "independent": 0, "assisted": 0, "unknown": 0}),
        Some(objective) => {
            let state = if objective.independent > 0 {
                "independent"
            } else if objective.assisted > 0 {
                "assisted"
            } else if objective.unknown > 0 {
                "attempted"
            } else {
                "unassessed"
            };
            json!({
                "state": state,
                "independent": objective.independent,
                "assisted": objective.assisted,
                "unknown": objective.unknown,
                "objectiveId": objective.id,
                "objectiveTitle": objective.title,
            })
        }
    }
}

fn self_report_of(entries: &[&RawMemoryEntry]) -> Value {
    let Some(entry) = entries.first() else {
        return json!({"state": "none", "basis": []});
    };
    let state = match entry.kind.as_str() {
        "goal" => "wants_deep",
        "preference" => "wants_brief",
        "fact" => "self_reported_known",
        _ => "none",
    };
    json!({
        "state": state,
        "basis": entries.iter().map(|entry| entry.id.clone()).collect::<Vec<_>>(),
        "note": "自评只作为陈述展示，不改变客观知识等级；需要用独立作答或明确选择来生效。",
    })
}

/// The depth one item is read at: an item whose claims carry an override uses
/// the first override, otherwise the session default applies.
fn item_depth(item: &SpecItem, depths: &BTreeMap<String, String>, default_depth: &str) -> String {
    item.claim_ids
        .iter()
        .find_map(|claim_id| depths.get(claim_id).cloned())
        .unwrap_or_else(|| default_depth.to_owned())
}

/// Whether one item is rendered expanded. A prose block is *folded* (kept in
/// the page, collapsed) at brief instead of being deleted, so a known
/// definition can fold while its claim and qualification stay visible. A
/// component follows the ArticleSpec levels exactly: at a level its `levels`
/// list does not contain, it is hidden.
fn item_expanded(item: &SpecItem, depths: &BTreeMap<String, String>, default_depth: &str) -> bool {
    let depth = item_depth(item, depths, default_depth);
    if item.kind == "prose" {
        depth != "brief"
    } else {
        item.levels.iter().any(|level| level == &depth)
    }
}

fn visible_texts(spec: &Spec, depths: &BTreeMap<String, String>, default_depth: &str) -> Vec<String> {
    spec.items
        .iter()
        .filter(|item| item_expanded(item, depths, default_depth))
        .map(|item| item.fallback.clone())
        .collect()
}

/// The rendered bytes that one stored doc makes visible, in the module's
/// declared estimate unit. `apply` uses it to report the real switch delta
/// (what was visible before this call versus after), which is the number a
/// reader choosing a direction actually changes.
fn visible_bytes_under(doc: &Doc, spec: &Spec, memory_enabled: bool, fallback_depth: &str) -> usize {
    let mut depths: BTreeMap<String, String> = BTreeMap::new();
    for claim in &spec.claims {
        let Some(id) = claim["id"].as_str() else { continue };
        let depth = doc
            .concepts
            .get(id)
            .filter(|choice| memory_enabled || choice.origin == ORIGIN_USER)
            .map(|choice| choice.depth.clone())
            .unwrap_or_else(|| fallback_depth.to_owned());
        depths.insert(id.to_owned(), depth);
    }
    visible_texts(spec, &depths, fallback_depth)
        .iter()
        .map(|text| context_plan::estimate_block(text))
        .sum()
}

fn depth_map(concepts: &[Concept], field: fn(&Concept) -> &String) -> BTreeMap<String, String> {
    concepts
        .iter()
        .map(|concept| (concept.id.clone(), field(concept).clone()))
        .collect()
}

fn ignored_signals(signals: &Value) -> Vec<Value> {
    let mut ignored = Vec::new();
    if let Some(object) = signals.as_object() {
        for key in object.keys() {
            let reason = match key.as_str() {
                "dwell_ms" | "reading_ms" | "time_on_page_ms" => {
                    "停留时长至少有三种解释：感兴趣、一时看不懂、暂时离开；不改变知识等级，也不自动折叠。"
                }
                "opened_detail" | "expanded" => "展开过详情只说明当时想看，可能是核对或偏好，不证明掌握。",
                "scroll_depth" | "scroll_ratio" => "滚动深度是浏览行为，不能区分理解与赶时间，因此不改变深度。",
                "selection_count" | "highlight_count" => "选段与高亮可能是赞同、反对或稍后核查，保持无立场。",
                _ => "未定义的阅读信号不参与决策，只用于让读者知道系统没有使用它。",
            };
            ignored.push(json!({"signal": key, "reason": reason}));
        }
    }
    ignored
}

fn memory_view(memory: &MemoryUsage, used: &BTreeMap<String, Value>) -> Value {
    json!({
        "enabled": memory.enabled,
        "degraded": memory.degraded,
        "used": used.values().cloned().collect::<Vec<_>>(),
        "refused": memory.refused.values().cloned().collect::<Vec<_>>(),
        "count": memory.entries.len(),
        "note": if memory.enabled {
            "只有通过个性化门禁的记忆条目会进入预览；关闭学习记忆后，自动建议停止，明确的手动选择仍保留。"
        } else {
            "学习记忆已关闭：自动建议停止，预览不会使用任何记忆条目。"
        },
    })
}

struct PlanResult {
    concepts: Vec<Concept>,
    memory: Value,
    why: Vec<String>,
    ignored: Vec<Value>,
    estimate: context_plan::DepthEstimate,
    spec_digest: String,
}

#[allow(clippy::too_many_arguments)]
fn build_concepts(
    spec: &Spec,
    objective_rows: &[Objective],
    memory: &MemoryUsage,
    doc: &Doc,
    request: &Request,
) -> (Vec<Concept>, BTreeMap<String, Value>, Vec<String>) {
    let mut concepts = Vec::new();
    let mut used_memory: BTreeMap<String, Value> = BTreeMap::new();
    let mut why = Vec::new();
    for claim in &spec.claims {
        let Some(id) = claim["id"].as_str() else { continue };
        let heading = spec.section_headings.get(id).cloned().unwrap_or_default();
        let objective = objective_for(objective_rows, claim, &heading);
        let knowledge = knowledge_of(objective);
        let entries = reading_entries(memory, id);
        let self_report = self_report_of(&entries);
        if memory.enabled {
            for entry in &entries {
                used_memory.insert(
                    entry.id.clone(),
                    json!({
                        "id": entry.id,
                        "kind": entry.kind,
                        "slot": entry.slot,
                        "reason": format!("与概念 {id} 关联的阅读自评；仅作陈述展示"),
                    }),
                );
            }
        }
        let stored = doc.concepts.get(id);
        let stored_active = stored.filter(|choice| {
            memory.enabled || choice.origin == ORIGIN_USER
        });
        let current = stored_active
            .map(|choice| choice.depth.clone())
            .unwrap_or_else(|| request.default_depth.clone());
        // The proposal order: an explicit request in this call, then the stored
        // direction, then the evidence-derived suggestion, then the default.
        let derived = knowledge["state"].as_str() == Some("independent")
            && memory.enabled
            && spec
                .items
                .iter()
                .any(|item| item.claim_ids.iter().any(|claim| claim == id));
        let (proposed, origin, basis) = if let Some(explicit) = request.explicit(id) {
            (explicit.to_owned(), "explicit".to_owned(), Vec::new())
        } else if let Some(choice) = stored_active {
            (choice.depth.clone(), choice.origin.clone(), choice.basis.clone())
        } else if derived {
            (
                "brief".to_owned(),
                ORIGIN_DERIVED.to_owned(),
                objective.map(|objective| vec![objective.id.clone()]).unwrap_or_default(),
            )
        } else {
            (request.default_depth.clone(), "default".to_owned(), Vec::new())
        };
        let mut emphasis = Vec::new();
        let mut simplified = Vec::new();
        for item in spec.items.iter().filter(|item| item.claim_ids.iter().any(|claim| claim == id)) {
            let expanded = if item.kind == "prose" {
                proposed != "brief"
            } else {
                item.levels.iter().any(|level| level == &proposed)
            };
            if expanded {
                emphasis.push(item.id.clone());
            } else {
                simplified.push(item.id.clone());
            }
        }
        let mut reasons = Vec::new();
        match knowledge["state"].as_str() {
            Some("independent") => reasons.push(format!(
                "概念 {id} 已有独立解释（{} 次），可以考虑折叠定义；限定条件始终保留。",
                knowledge["independent"]
            )),
            Some("assisted") => reasons.push(format!("概念 {id} 只有带帮助的作答（{} 次），本次不自动折叠。", knowledge["assisted"])),
            Some("attempted") => reasons.push(format!("概念 {id} 有未完成的作答记录，保持默认深度，不做能力判断。")),
            _ => reasons.push(format!("概念 {id} 尚无客观证据，保持会话默认深度。")),
        }
        if self_report["state"].as_str() != Some("none") {
            reasons.push(format!(
                "概念 {id} 的自评是 {}；自评不改变知识等级，需要明确选择才会生效。",
                self_report["state"].as_str().unwrap_or("none")
            ));
        }
        if request.explicit(id).is_some() && origin == "explicit" {
            if knowledge["state"].as_str() == Some("independent") && proposed == "core" {
                reasons.push(format!("概念 {id} 的明确选择优先于自动建议；可以随时切回折叠。"));
            }
        }
        concepts.push(Concept {
            id: id.to_owned(),
            statement: claim["statement"].as_str().unwrap_or_default().to_owned(),
            qualification: claim["qualification"].as_str().unwrap_or_default().to_owned(),
            knowledge,
            self_report,
            current,
            proposed,
            origin,
            basis,
            emphasis,
            simplified,
            why: reasons,
        });
    }
    why.sort();
    (concepts, used_memory, why)
}

fn plan_result(
    db: &Connection,
    request: &Request,
    doc: &Doc,
    memory: &MemoryUsage,
    spec: Option<Spec>,
) -> Result<PlanResult> {
    let objective_rows = objectives(db, &request.notebook_id)?;
    let (concepts, used_memory, why) = match spec.as_ref() {
        Some(spec) => build_concepts(spec, &objective_rows, memory, doc, request),
        None => (Vec::new(), BTreeMap::new(), Vec::new()),
    };
    let mut why = why;
    why.dedup();
    let current_depths = depth_map(&concepts, |concept| &concept.current);
    let proposed_depths = depth_map(&concepts, |concept| &concept.proposed);
    let (estimate, spec_digest) = match spec.as_ref() {
        Some(spec) => {
            let current_texts = visible_texts(spec, &current_depths, &request.default_depth);
            let proposed_texts = visible_texts(spec, &proposed_depths, &request.default_depth);
            let current_refs: Vec<&str> = current_texts.iter().map(String::as_str).collect();
            let proposed_refs: Vec<&str> = proposed_texts.iter().map(String::as_str).collect();
            (
                context_plan::depth_estimate(&current_refs, &proposed_refs),
                spec.digest.clone(),
            )
        }
        None => (
            context_plan::depth_estimate(&[], &[]),
            String::new(),
        ),
    };
    Ok(PlanResult {
        concepts,
        memory: memory_view(memory, &used_memory),
        why,
        ignored: ignored_signals(&request.signals),
        estimate,
        spec_digest,
    })
}

fn expand_collapse(concepts: &[Concept]) -> (Vec<Value>, Vec<Value>) {
    let mut expand = Vec::new();
    let mut collapse = Vec::new();
    for concept in concepts {
        if concept.proposed == concept.current {
            continue;
        }
        let entry = json!({
            "conceptId": concept.id,
            "from": concept.current,
            "to": concept.proposed,
            "origin": concept.origin,
            "itemIds": if rank(&concept.proposed) > rank(&concept.current) { concept.emphasis.clone() } else { concept.simplified.clone() },
        });
        if rank(&concept.proposed) > rank(&concept.current) {
            expand.push(entry);
        } else {
            collapse.push(entry);
        }
    }
    (expand, collapse)
}

fn render_plan(request: &Request, result: &PlanResult, doc: &Doc, applied: bool) -> Value {
    let (expand, collapse) = expand_collapse(&result.concepts);
    let events: Vec<Value> = doc
        .events
        .iter()
        .rev()
        .take(EVENT_LIMIT)
        .map(|event| {
            json!({
                "at_ms": event.at_ms,
                "conceptId": event.concept_id,
                "from": event.from,
                "to": event.to,
                "action": event.action,
            })
        })
        .collect();
    json!({
        "plan": {
            "minutes": request.minutes,
            "mode": request.mode,
            "defaultDepth": request.default_depth,
            "applied": applied,
            "expand": expand,
            "collapse": collapse,
            "why": result.why,
            "ignored": result.ignored,
            "memory": result.memory,
            "estimate": {
                "unit": result.estimate.unit,
                "current": result.estimate.current,
                "proposed": result.estimate.proposed,
                "delta": result.estimate.delta,
                "note": "与请求预算使用同一 UTF-8 字节估算（1 字节按 1 token 计）；只统计当前可见的阅读项。",
            },
            "specDigest": result.spec_digest,
            "events": events,
            "stored": doc.concepts.iter().map(|(concept_id, choice)| json!({
                "conceptId": concept_id,
                "depth": choice.depth,
                "origin": choice.origin,
                "updatedMs": choice.updated_ms,
            })).collect::<Vec<_>>(),
        },
        "concepts": result.concepts.iter().map(|concept| json!({
            "id": concept.id,
            "statement": concept.statement,
            "qualification": concept.qualification,
            "caveatFixed": true,
            "knowledge": concept.knowledge,
            "selfReport": concept.self_report,
            "currentDepth": concept.current,
            "proposedDepth": concept.proposed,
            "origin": concept.origin,
            "basis": concept.basis,
            "emphasis": concept.emphasis,
            "simplified": concept.simplified,
            "why": concept.why,
        })).collect::<Vec<_>>(),
    })
}

/// Refuse a choice that does not belong to the revision before either preview
/// or apply computes anything, so the preview cannot describe a plan that the
/// write would reject.
fn validate_choices(request: &Request, spec: Option<&Spec>) -> Result<()> {
    if request.choices.is_empty() {
        return Ok(());
    }
    let Some(spec) = spec else {
        return Err(ApiError::validation(
            "阅读深度选择需要同时给出作品与修订，避免把选择存到一个不存在的概念上",
        ));
    };
    for choice in &request.choices {
        if !spec.claim_ids.contains(&choice.concept_id) {
            return Err(ApiError::validation(format!(
                "概念 {} 不属于这个修订，未保存任何阅读深度",
                choice.concept_id
            )));
        }
    }
    Ok(())
}

/// Compute the preview for one request. Nothing in this path writes.
pub(crate) fn preview(db: &Connection, request: &Request) -> Result<Value> {
    let doc = load(db, &request.notebook_id)?;
    let memory = memory_usage(db, &request.notebook_id)?;
    let spec = spec_for(db, request)?;
    validate_choices(request, spec.as_ref())?;
    let result = plan_result(db, request, &doc, &memory, spec)?;
    Ok(render_plan(request, &result, &doc, false))
}

/// The applied plan, with no in-call proposals. `applied` is false: nothing in
/// this read would be stored, it only reports what is in effect.
pub(crate) fn current(db: &Connection, request: &Request) -> Result<Value> {
    let doc = load(db, &request.notebook_id)?;
    let memory = memory_usage(db, &request.notebook_id)?;
    let mut effective = request.clone();
    effective.choices.clear();
    effective.reset = false;
    let spec = spec_for(db, request)?;
    let result = plan_result(db, &effective, &doc, &memory, spec)?;
    Ok(render_plan(&effective, &result, &doc, false))
}

/// Store one explicit direction per concept. The ArticleSpec is loaded first so
/// a concept id that does not belong to the revision is refused, never stored
/// as a dangling preference.
pub(crate) fn apply(tx: &Connection, request: &Request) -> Result<Value> {
    store::notebook(tx, &request.notebook_id)?;
    let spec = spec_for(tx, request)?;
    validate_choices(request, spec.as_ref())?;
    let mut doc = load(tx, &request.notebook_id)?;
    let memory = memory_usage(tx, &request.notebook_id)?;
    let before = spec
        .as_ref()
        .map(|spec| visible_bytes_under(&doc, spec, memory.enabled, &request.default_depth));
    let at_ms = repo::millis();
    for choice in &request.choices {
        let previous = doc
            .concepts
            .get(&choice.concept_id)
            .map(|stored| stored.depth.clone())
            .unwrap_or_else(|| request.default_depth.clone());
        let action = match rank(&choice.depth).cmp(&rank(&previous)) {
            std::cmp::Ordering::Less => "reverse",
            std::cmp::Ordering::Greater => "expand",
            std::cmp::Ordering::Equal => "apply",
        };
        doc.concepts.insert(
            choice.concept_id.clone(),
            StoredChoice {
                depth: choice.depth.clone(),
                origin: ORIGIN_USER.to_owned(),
                basis: Vec::new(),
                updated_ms: at_ms,
            },
        );
        push_event(&mut doc, Event {
            at_ms,
            concept_id: choice.concept_id.clone(),
            from: previous,
            to: choice.depth.clone(),
            action: action.to_owned(),
            basis: Vec::new(),
        });
    }
    save(tx, &request.notebook_id, &mut doc)?;
    let after = spec
        .as_ref()
        .map(|spec| visible_bytes_under(&doc, spec, memory.enabled, &request.default_depth));
    let result = plan_result(tx, request, &doc, &memory, spec)?;
    let mut value = render_plan(request, &result, &doc, true);
    if let (Some(before), Some(after)) = (before, after) {
        value["plan"]["estimate"]["current"] = json!(before);
        value["plan"]["estimate"]["proposed"] = json!(after);
        value["plan"]["estimate"]["delta"] = json!(after as i64 - before as i64);
    }
    Ok(value)
}

/// Clear every stored direction and keep one replayable reset event per
/// concept. The ArticleSpec is never touched, so the reading page is unchanged
/// except for the removed personalization.
pub(crate) fn reset(tx: &Connection, notebook_id: &str) -> Result<Value> {
    store::notebook(tx, notebook_id)?;
    let mut doc = load(tx, notebook_id)?;
    let at_ms = repo::millis();
    let cleared: Vec<(String, StoredChoice)> = doc.concepts.iter().map(|(id, choice)| (id.clone(), choice.clone())).collect();
    doc.concepts.clear();
    for (concept_id, choice) in cleared {
        push_event(&mut doc, Event {
            at_ms,
            concept_id,
            from: choice.depth,
            to: DEFAULT_DEPTH.to_owned(),
            action: "reset".to_owned(),
            basis: Vec::new(),
        });
    }
    save(tx, notebook_id, &mut doc)?;
    let request = Request {
        notebook_id: notebook_id.to_owned(),
        artifact_id: None,
        revision_id: None,
        minutes: DEFAULT_MINUTES,
        mode: DEFAULT_MODE.to_owned(),
        default_depth: DEFAULT_DEPTH.to_owned(),
        choices: Vec::new(),
        signals: Value::Object(serde_json::Map::new()),
        reset: false,
    };
    let memory = memory_usage(tx, notebook_id)?;
    let result = plan_result(tx, &request, &doc, &memory, None)?;
    Ok(render_plan(&request, &result, &doc, true))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_depth_request_refuses_unknown_fields_and_invalid_depths() {
        let error = parse_request("book", &json!({"mode": "summary"})).unwrap_err();
        assert!(error.message.contains("mode"));
        let error = parse_request("book", &json!({"hide_claims": true})).unwrap_err();
        assert!(error.message.contains("hide_claims"));
        let error = parse_request("book", &json!({"choices": [{"concept_id": "c1", "depth": "hidden"}]})).unwrap_err();
        assert!(error.message.contains("brief"));
        let request = parse_request(
            "book",
            &json!({"choices": [{"concept_id": "c1", "depth": "brief"}, {"concept_id": "c1", "depth": "deep"}]}),
        )
        .unwrap();
        assert_eq!(request.choices.len(), 1);
        assert_eq!(request.choices[0].depth, "deep");
    }

    #[test]
    fn signals_are_ignored_with_a_reason_and_never_touch_the_plan() {
        let ignored = ignored_signals(&json!({"dwell_ms": 600000, "opened_detail": 4}));
        assert_eq!(ignored.len(), 2);
        for entry in ignored {
            assert!(entry["reason"].as_str().unwrap().contains("不"));
        }
    }

    #[test]
    fn a_visibility_override_uses_the_concept_depth_not_the_session_default() {
        let item = SpecItem {
            id: "blk".into(),
            kind: "prose".into(),
            claim_ids: vec!["c1".into()],
            levels: vec!["brief".into(), "core".into(), "deep".into()],
            fallback: "text".into(),
        };
        let mut depths = BTreeMap::new();
        depths.insert("c1".to_owned(), "brief".to_owned());
        // The definition folds at brief but stays on the page; the session
        // default must not expand it back.
        assert!(!item_expanded(&item, &depths, "deep"));
        depths.insert("c1".to_owned(), "deep".to_owned());
        assert!(item_expanded(&item, &depths, "brief"));
        let component = SpecItem {
            id: "cmp".into(),
            kind: "chart".into(),
            claim_ids: vec!["c1".into()],
            levels: vec!["core".into(), "deep".into()],
            fallback: "chart".into(),
        };
        depths.insert("c1".to_owned(), "brief".to_owned());
        assert!(!item_expanded(&component, &depths, "deep"));
        depths.insert("c1".to_owned(), "core".to_owned());
        assert!(item_expanded(&component, &depths, "brief"));
    }

    #[test]
    fn the_estimate_is_the_same_unit_the_request_planner_uses() {
        let estimate = context_plan::depth_estimate(&["aaaa"], &["aaaa", "bb"]);
        assert_eq!(estimate.unit, context_plan::ESTIMATE_UNIT);
        assert_eq!(estimate.current, 4 + context_plan::MESSAGE_FRAMING);
        assert!(estimate.delta > 0);
    }
}
