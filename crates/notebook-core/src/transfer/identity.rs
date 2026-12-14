//! Identity policy for notebook transfers. A normal JSON restore merges
//! existing library records. A portable copy must be independently editable.
use crate::{ApiError, Result, id, store};
use rusqlite::{Connection, OptionalExtension};
use serde_json::{Value, json};
use std::collections::{HashMap, HashSet};

#[derive(Clone, Copy, PartialEq, Eq)]
pub(super) enum ImportMode {
    Restore,
    Independent,
}

impl ImportMode {
    pub(super) fn source_identity(
        self,
        db: &Connection,
        kind: &str,
        pages: &[store::Page],
        url: Option<&str>,
        has_chapters: bool,
        image_snapshot: bool,
    ) -> Result<store::SourceIdentity> {
        use store::SourceIdentity;
        // These three retain their own snapshot markers so a copy can never
        // be mistaken for a managed original. Each constructor uses a fresh ID.
        if kind == "pdf" {
            return Ok(SourceIdentity::portable_pdf());
        }
        if has_chapters {
            return Ok(SourceIdentity::portable_epub());
        }
        if image_snapshot {
            return Ok(SourceIdentity::portable_image());
        }
        if self == Self::Independent {
            if kind == "web"
                && let Some(address) = url
            {
                store::web_url_digest(address)?;
            }
            return Ok(SourceIdentity::IndependentCopy { snapshot_key: id() });
        }
        let Some(address) = url.filter(|_| kind == "web") else {
            return Ok(SourceIdentity::LegacyContent);
        };
        // A regular restore of an older web body must not overwrite the
        // workspace's current text, or silently attach to a different body.
        let url_digest = store::web_url_digest(address)?;
        let canonical_key = format!("{}{url_digest}", store::WEB_URL_PREFIX);
        let current: Option<String> = db
            .query_row(
                "SELECT content_hash FROM sources WHERE identity_key=?1",
                [&canonical_key],
                |row| row.get(0),
            )
            .optional()?;
        let incoming = store::content_version_hash(kind, pages)?;
        if current.as_deref().is_none_or(|hash| hash == incoming) {
            SourceIdentity::web_url(address)
        } else {
            SourceIdentity::portable_web(url_digest)
        }
    }
}

/// References in a transcript can only target an insight restored with its
/// own source. Record the old owner as well as the destination UUID.
pub(crate) struct ChildIds {
    mode: ImportMode,
    insights: HashMap<String, (String, String)>,
    sessions: HashSet<String>,
    turns: HashSet<String>,
}

impl ChildIds {
    pub(super) fn new(mode: ImportMode) -> Self {
        Self {
            mode,
            insights: HashMap::new(),
            sessions: HashSet::new(),
            turns: HashSet::new(),
        }
    }

    pub(crate) fn independent(&self) -> bool {
        self.mode == ImportMode::Independent
    }

    pub(crate) fn register_insight(&mut self, old: String, owner: &str) -> Result<String> {
        let target = if self.independent() {
            id()
        } else {
            old.clone()
        };
        if self
            .insights
            .insert(old, (owner.to_owned(), target.clone()))
            .is_some()
        {
            return Err(ApiError::validation("导入文件包含重复洞见 ID"));
        }
        Ok(target)
    }

    pub(crate) fn insight(&self, old: &str, owner: &str) -> Option<&str> {
        self.insights
            .get(old)
            .filter(|(source, _)| source == owner)
            .map(|(_, target)| target.as_str())
    }

    // Reassign only after validating the original UUID. Duplicate input must
    // still fail even though the database would accept two freshly minted IDs.
    pub(crate) fn session(&mut self, old: String) -> Result<String> {
        if !self.independent() {
            return Ok(old);
        }
        if !self.sessions.insert(old) {
            return Err(ApiError::validation("备份包含重复的资料会话 ID"));
        }
        Ok(id())
    }

    pub(crate) fn turn(&mut self, old: String) -> Result<String> {
        if !self.independent() {
            return Ok(old);
        }
        if !self.turns.insert(old) {
            return Err(ApiError::validation("备份包含重复的资料问答 ID"));
        }
        Ok(id())
    }
}

/// Revision provenance can reference a different note that occurs later in
/// the bundle. Restore it after the entire notebook's ID map is available.
pub(super) struct CopiedHistory<'a> {
    pub note: String,
    pub request_id: String,
    pub rows: &'a [Value],
}

impl CopiedHistory<'_> {
    pub(super) fn restore(
        self,
        db: &rusqlite::Transaction<'_>,
        sources: &HashMap<String, String>,
        chunks: &HashMap<String, crate::retrieval::Chunk>,
        notes: &HashMap<String, String>,
        ids: &ChildIds,
    ) -> Result<()> {
        crate::note_revisions::import_from_bundle(db, &self.note, self.rows, |origin| {
            if let Some(request) = origin.get_mut("save_request_id") {
                *request = json!(self.request_id);
            }
            // A note saved from a single insight records IDs directly. A note
            // saved from an answer carries the cited records as snapshots.
            super::remap_origin_citation(db, origin, sources, chunks, notes, ids)?;
            if let Some(entries) = origin.get_mut("snapshots").and_then(Value::as_array_mut) {
                for citation in entries {
                    super::remap_origin_citation(db, citation, sources, chunks, notes, ids)?;
                }
            }
            Ok(())
        })
    }
}
