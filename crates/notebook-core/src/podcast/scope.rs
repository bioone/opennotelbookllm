//! Frozen podcast source scope.
//!
//! The scope is chosen explicitly when the outline episode is created and then
//! follows the episode: which notebook, which sources and which parse versions
//! the script was written against. When the script request is dispatched the
//! same scope is resolved again, every actually-sent chunk slice is recorded,
//! and citations are only accepted when they are a contiguous fragment of that
//! sent text. An omitted scope is briefing-only; it is never an implicit
//! whole-notebook read.
use crate::{ApiError, Result, jobs, store};
use rusqlite::{Connection, OptionalExtension, params};
use serde::{Deserialize, Serialize};
use serde_json::Value;

/// The prompt budget shared by every scoped source chunk of one script call.
pub(super) const MAX_EXCERPT_CHARS: usize = 12_000;

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub(super) enum Mode {
    /// Only the briefing may ground the script.
    Briefing,
    /// Exactly the sources selected in the request.
    Sources,
    /// The sources that belonged to the notebook when the episode was created.
    Notebook,
}

/// One chunk slice that was really part of the model request.
#[derive(Clone, Debug, Serialize, Deserialize)]
pub(super) struct SentSlice {
    pub chunk_id: String,
    pub start_char: i64,
    pub end_char: i64,
}

/// One source of the frozen scope with the version and slices it was read at.
#[derive(Clone, Debug, Serialize, Deserialize)]
pub(super) struct Entry {
    pub source_id: String,
    pub title: String,
    #[serde(default)]
    pub version_id: Option<String>,
    /// The notebook-link generation this entry was captured at. Unlinking and
    /// relinking the same source gets a fresh revision, so an old episode or a
    /// running job can never resume against a later membership.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub link_revision: Option<String>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub sent: Vec<SentSlice>,
}

/// The persisted scope of one episode.
#[derive(Clone, Debug, Serialize, Deserialize)]
pub(super) struct Frozen {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub notebook_id: Option<String>,
    pub mode: Mode,
    #[serde(default)]
    pub entries: Vec<Entry>,
}

/// A chunk slice exactly as it travels into the prompt.
pub(super) struct Fragment {
    pub chunk_id: String,
    pub text: String,
}

/// The scope of one dispatch together with the fragments actually sent.
pub(super) struct Dispatch {
    pub frozen: Frozen,
    pub fragments: Vec<Fragment>,
}

/// Tolerant reader for the persisted scope. Episodes created before the scope
/// object existed stored a bare `[{source_id,title,version_id}]` array; an
/// empty array keeps the legacy briefing-only meaning.
pub(super) fn decode(raw: &str) -> Frozen {
    if let Ok(frozen) = serde_json::from_str::<Frozen>(raw) {
        return frozen;
    }
    let entries = serde_json::from_str::<Vec<Entry>>(raw).unwrap_or_default();
    Frozen {
        notebook_id: None,
        mode: if entries.is_empty() { Mode::Briefing } else { Mode::Sources },
        entries,
    }
}

/// The explicit scope requested by `POST /podcasts`. `scope` is the modern
/// field (`briefing` | `sources` | `notebook`); a request that only carries
/// `source_ids` selects exactly those sources. Neither field means briefing
/// only.
pub(super) fn requested(body: &Value) -> Result<(Mode, Option<Vec<String>>)> {
    let explicit = match body.get("scope") {
        None | Some(Value::Null) => None,
        Some(Value::String(raw)) => Some(match raw.as_str() {
            "briefing" => Mode::Briefing,
            "sources" => Mode::Sources,
            "notebook" => Mode::Notebook,
            _ => return Err(ApiError::validation("未知的播客选源范围")),
        }),
        Some(_) => return Err(ApiError::validation("播客选源范围格式不正确")),
    };
    let source_ids = body
        .get("source_ids")
        .and_then(Value::as_array)
        .map(|items| items.iter().filter_map(Value::as_str).map(str::to_owned).collect::<Vec<_>>());
    if let Some(mode) = explicit {
        if mode != Mode::Sources && source_ids.as_ref().is_some_and(|ids| !ids.is_empty()) {
            return Err(ApiError::validation("所选资料与选源范围不一致"));
        }
        return Ok((mode, source_ids));
    }
    Ok((if source_ids.is_some() { Mode::Sources } else { Mode::Briefing }, source_ids))
}

/// Resolve and freeze the requested scope at episode creation time.
pub(super) fn freeze(db: &Connection, notebook_id: &str, body: &Value) -> Result<Frozen> {
    let (mode, source_ids) = requested(body)?;
    let mut frozen = Frozen { notebook_id: Some(notebook_id.to_owned()), mode, entries: Vec::new() };
    match mode {
        Mode::Briefing => {}
        Mode::Sources => {
            for id in source_ids.unwrap_or_default() {
                frozen.entries.push(lookup(db, notebook_id, &id)?);
            }
        }
        Mode::Notebook => {
            for source in store::list_sources(db, notebook_id)? {
                if let Some(id) = source["id"].as_str() {
                    frozen.entries.push(lookup(db, notebook_id, id)?);
                }
            }
        }
    }
    Ok(frozen)
}

fn lookup(db: &Connection, notebook_id: &str, source_id: &str) -> Result<Entry> {
    let Some(link) = linked_source(db, notebook_id, source_id)? else {
        return Err(ApiError::validation("所选资料不在当前笔记本里"));
    };
    Ok(Entry {
        source_id: source_id.to_owned(),
        title: link.title,
        version_id: link.version_id,
        link_revision: Some(link.link_revision),
        sent: Vec::new(),
    })
}

/// A source still linked to the notebook: its title, parse version and the
/// membership generation of this link.
struct SourceLink {
    title: String,
    version_id: Option<String>,
    link_revision: String,
}

/// The title and current parse version of a source that is still linked to the
/// notebook. `None` means unlinked or deleted. The link generation changes when
/// the source is unlinked and linked again, even if id and contents match.
fn linked_source(db: &Connection, notebook_id: &str, source_id: &str) -> Result<Option<SourceLink>> {
    let link_revision: Option<String> = db
        .query_row(
            "SELECT chat_revision FROM notebook_sources WHERE notebook_id=?1 AND source_id=?2",
            params![notebook_id, source_id],
            |row| row.get(0),
        )
        .optional()?;
    let Some(link_revision) = link_revision else {
        return Ok(None);
    };
    let Some((title, version_id)) = db
        .query_row("SELECT title,version_id FROM sources WHERE id=?1", [source_id], |row| {
            Ok((row.get(0)?, row.get(1)?))
        })
        .optional()?
    else {
        return Ok(None);
    };
    Ok(Some(SourceLink { title, version_id, link_revision }))
}

/// Whether the episode can still be dispatched. A removed link or deleted
/// source is a hard stop: the scope choice must be made again explicitly.
pub(super) fn check_links(db: &Connection, notebook_id: &str, stored: &Frozen) -> Result<()> {
    if stored.notebook_id.as_deref().is_some_and(|id| id != notebook_id) {
        return Err(jobs::conflict("节目范围属于另一个笔记本，请重新选择资料后再生成台词"));
    }
    for entry in &stored.entries {
        let Some(link) = linked_source(db, notebook_id, &entry.source_id)? else {
            return Err(jobs::conflict("来源资料已删除或解除关联，请重新选择资料后再生成台词"));
        };
        if entry.link_revision.as_deref().is_some_and(|revision| revision != link.link_revision) {
            return Err(jobs::conflict("来源资料的关联关系已变化，请重新选择资料后再生成台词"));
        }
    }
    Ok(())
}

/// Resolve the stored scope for one script request and slice the prompt budget
/// over the selected chunks. Versions are captured here, before the provider
/// call, so a change during the request cannot silently rebind the script.
pub(super) fn dispatch(db: &Connection, notebook_id: &str, stored: &Frozen) -> Result<Dispatch> {
    check_links(db, notebook_id, stored)?;
    let mut frozen = stored.clone();
    frozen.notebook_id = Some(notebook_id.to_owned());
    let mut fragments = Vec::new();
    let mut used = 0usize;
    for entry in &mut frozen.entries {
        let Some(link) = linked_source(db, notebook_id, &entry.source_id)? else {
            return Err(jobs::conflict("来源资料已删除或解除关联，请重新选择资料后再生成台词"));
        };
        entry.title = link.title;
        entry.version_id = link.version_id;
        entry.link_revision = Some(link.link_revision);
        entry.sent.clear();
        for chunk in store::source_chunks(db, &entry.source_id)? {
            let remaining = MAX_EXCERPT_CHARS.saturating_sub(used);
            if remaining == 0 {
                break;
            }
            let text: String = chunk.content.chars().take(remaining).collect();
            if text.is_empty() {
                continue;
            }
            let sent_chars = text.chars().count() as i64;
            entry.sent.push(SentSlice {
                chunk_id: chunk.id.clone(),
                start_char: chunk.start_char,
                end_char: chunk.start_char + sent_chars,
            });
            used += text.chars().count();
            fragments.push(Fragment { chunk_id: chunk.id, text });
        }
    }
    Ok(Dispatch { frozen, fragments })
}

/// True when any entry moved on: unlinked, deleted or reparsed.
pub(super) fn stale(db: &Connection, notebook_id: &str, stored: &Frozen) -> Result<bool> {
    for entry in &stored.entries {
        match linked_source(db, notebook_id, &entry.source_id)? {
            None => return Ok(true),
            Some(link) => {
                if entry.version_id.is_some() && entry.version_id != link.version_id {
                    return Ok(true);
                }
                if entry.link_revision.as_deref().is_some_and(|revision| revision != link.link_revision) {
                    return Ok(true);
                }
            }
        }
    }
    Ok(false)
}

/// The dispatch-time snapshot must still hold when publishing. Never replace
/// the recorded version with whatever the sources look like after the request.
pub(super) fn verify_unchanged(db: &Connection, notebook_id: &str, frozen: &Frozen) -> Result<()> {
    for entry in &frozen.entries {
        match linked_source(db, notebook_id, &entry.source_id)? {
            None => return Err(jobs::conflict("来源资料在生成期间发生变化，请重新生成台词")),
            Some(link) => {
                if link.version_id != entry.version_id {
                    return Err(jobs::conflict("来源资料版本在生成期间已变化，请重新生成台词"));
                }
                if entry.link_revision.as_deref().is_some_and(|revision| revision != link.link_revision) {
                    return Err(jobs::conflict("来源资料的关联关系在生成期间已变化，请重新合成语音"));
                }
            }
        }
    }
    Ok(())
}

/// The evidence id of the sent fragment that really contains `excerpt`, or
/// `briefing` when the briefing body does. A citation is accepted only when it
/// is a contiguous part of what the model received; a cross-slice citation is
/// not.
pub(super) fn cite(dispatch: &Dispatch, briefing: &str, excerpt: &str) -> Option<String> {
    if let Some(fragment) = dispatch.fragments.iter().find(|fragment| fragment.text.contains(excerpt)) {
        return Some(fragment.chunk_id.clone());
    }
    briefing.contains(excerpt).then(|| "briefing".to_owned())
}
