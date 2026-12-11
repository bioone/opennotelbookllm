use crate::{
    ApiError, Result, evidence, jobs,
    library_search::ASK_PASSAGE_POSITION,
    record_index::{self, Kind, SOURCE_REVISION},
    retrieval,
};
use regex::{Regex, RegexBuilder};
use rusqlite::{Connection, OptionalExtension, params};
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use std::{cmp::Reverse, collections::BTreeSet};

const MAX_EXCERPT_CHARS: usize = 800;
pub(super) const MAX_BLOCKS: usize = 12;
pub(super) const MAX_BLOCK_CHARS: usize = 5000;

#[derive(Clone)]
pub(super) struct Evidence {
    pub(super) number: usize,
    pub(super) hit: Value,
    revision: Option<String>,
    anchor: Option<CitationAnchor>,
}

#[derive(Clone)]
struct CitationAnchor {
    start_char: usize,
    record_hash: String,
    version_id: Option<String>,
    note_revision: Option<String>,
}

impl Evidence {
    pub(super) fn batch(
        db: &Connection,
        scope: Option<&str>,
        offset: usize,
        term: &str,
        hits: Vec<Value>,
    ) -> Result<Vec<Self>> {
        let query = ExcerptQuery::new(term);
        hits.into_iter()
            .enumerate()
            .map(|(index, hit)| Self::new(db, scope, offset + index + 1, &query, hit))
            .collect()
    }

    fn new(
        db: &Connection,
        scope: Option<&str>,
        number: usize,
        query: &ExcerptQuery,
        mut hit: Value,
    ) -> Result<Self> {
        let revision = revision(db, scope, &hit)?;
        if revision.is_none() {
            return Err(changed());
        }
        let position = hit
            .as_object_mut()
            .and_then(|fields| fields.remove(ASK_PASSAGE_POSITION));
        let passage = hit["content"].as_str().unwrap_or_default();
        let (relative_start, excerpt) = query.excerpt(passage);
        let anchor = citation_anchor(db, &hit, position.as_ref(), relative_start, passage)?;
        hit["content"] = json!(excerpt);
        hit["ref"] = json!(number);
        hit["title"] = clipped(&hit["title"], 300);
        hit.as_object_mut().unwrap().remove("score");
        Ok(Self {
            number,
            hit,
            revision,
            anchor,
        })
    }

    pub(super) fn prompt(&self) -> Value {
        json!({"ref":self.number,"title":self.hit["title"],"excerpt":self.hit["content"]})
    }

    pub(super) fn citation(&self) -> Value {
        let mut citation = self.hit.clone();
        if let Some(anchor) = &self.anchor {
            citation["excerpt_anchor"] = json!({
                "start_char": anchor.start_char,
                "record_hash": anchor.record_hash,
            });
            if let Some(version_id) = &anchor.version_id {
                citation["version_id"] = json!(version_id);
            }
            if let Some(note_revision) = &anchor.note_revision {
                citation["note_revision"] = json!(note_revision);
            }
        }
        citation
    }

    pub(super) fn verify(&self, db: &Connection, scope: Option<&str>) -> Result<()> {
        if revision(db, scope, &self.hit)? != self.revision {
            return Err(changed());
        }
        Ok(())
    }
}

fn citation_anchor(
    db: &Connection,
    hit: &Value,
    position: Option<&Value>,
    relative_start: usize,
    passage: &str,
) -> Result<Option<CitationAnchor>> {
    if passage.is_empty() {
        return Ok(None);
    }
    let Some(id) = hit["id"].as_str() else {
        return Ok(None);
    };
    let Some(kind) = hit["kind"].as_str().and_then(Kind::parse) else {
        return Ok(None);
    };
    if kind == Kind::Source {
        // Source search reads the actual chunk in every mode; the excerpt
        // starts within that chunk rather than within the full source.
        let version_id = db
            .query_row("SELECT version_id FROM sources WHERE id=?1", [id], |row| {
                row.get(0)
            })
            .optional()?
            .flatten();
        return Ok(Some(CitationAnchor {
            start_char: relative_start,
            record_hash: retrieval::hash(passage),
            version_id,
            note_revision: None,
        }));
    }
    let Some(position) = position else {
        return Ok(None);
    };
    let text: Option<(String, String)> = match kind {
        Kind::Note => db.query_row("SELECT title,content FROM notes WHERE id=?1", [id], |row| {
            Ok((row.get(0)?, row.get(1)?))
        }),
        Kind::Insight => db.query_row(
            "SELECT title,content FROM source_insights WHERE id=?1 AND source_id=?2",
            params![id, hit["source_id"].as_str()],
            |row| Ok((row.get(0)?, row.get(1)?)),
        ),
        Kind::Source => unreachable!(),
    }
    .optional()?;
    let Some((title, body)) = text else {
        return Ok(None);
    };
    let container = if body.trim().is_empty() {
        &title
    } else {
        &body
    };
    let start = position["start_char"]
        .as_u64()
        .and_then(|start| usize::try_from(start).ok())
        .or_else(|| {
            let ordinal = position["ordinal"].as_i64()?;
            // Older vector rows can be located exactly by rebuilding their
            // deterministic passage and checking it against the ranked text.
            record_index::passages(kind, id, &title, container.clone())
                .into_iter()
                .find(|chunk| chunk.ordinal == ordinal && chunk.content == passage)
                .and_then(|chunk| usize::try_from(chunk.start_char).ok())
        });
    let Some(start) = start else {
        return Ok(None);
    };
    if !container
        .char_indices()
        .nth(start)
        .is_some_and(|(byte, _)| container[byte..].starts_with(passage))
    {
        return Ok(None);
    }
    let note_revision = if kind == Kind::Note {
        evidence::live_note_revision(db, id)?
    } else {
        None
    };
    Ok(Some(CitationAnchor {
        start_char: start + relative_start,
        record_hash: retrieval::hash(container),
        version_id: None,
        note_revision,
    }))
}

struct ExcerptQuery {
    phrase: Regex,
    terms: BTreeSet<String>,
}

impl ExcerptQuery {
    fn new(term: &str) -> Self {
        Self {
            phrase: RegexBuilder::new(&regex::escape(term))
                .case_insensitive(true)
                .build()
                .expect("bounded literal Ask search phrase"),
            terms: retrieval::tokens(term).into_iter().collect(),
        }
    }

    fn excerpt<'a>(&self, text: &'a str) -> (usize, &'a str) {
        let total = text.chars().count();
        if total <= MAX_EXCERPT_CHARS {
            return (0, text);
        }
        let last = total - MAX_EXCERPT_CHARS;
        let offsets: Vec<_> = text
            .char_indices()
            .map(|(i, _)| i)
            .chain(std::iter::once(text.len()))
            .collect();
        let window = |start: usize| &text[offsets[start]..offsets[start + MAX_EXCERPT_CHARS]];
        let exact = self.phrase.find_iter(text).find(|found| {
            // See whether the match's edges are part of larger words.
            let start = text[..found.start()]
                .char_indices()
                .next_back()
                .map_or(0, |(i, _)| i);
            let end = found.end() + text[found.end()..].chars().next().map_or(0, char::len_utf8);
            let tokens = retrieval::tokens(&text[start..end]).into_iter().collect();
            self.terms.is_subset(&tokens)
        });
        if let Some(found) = exact {
            let before = text[..found.start()].chars().count();
            let margin = MAX_EXCERPT_CHARS.saturating_sub(found.as_str().chars().count()) / 2;
            let start = before.saturating_sub(margin).min(last);
            return (start, window(start));
        }
        // A multi-word query may match only some tokens. Score overlapping
        // windows with the same tokenizer as search, preferring the first on ties.
        let start = (0..last)
            .step_by(MAX_EXCERPT_CHARS / 2)
            .chain(std::iter::once(last))
            .max_by_key(|start| {
                let tokens = retrieval::tokens(window(*start)).into_iter().collect();
                (self.terms.intersection(&tokens).count(), Reverse(*start))
            })
            .unwrap_or(0);
        (start, window(start))
    }
}

fn clipped(value: &Value, limit: usize) -> Value {
    json!(
        value
            .as_str()
            .unwrap_or_default()
            .chars()
            .take(limit)
            .collect::<String>()
    )
}

fn changed() -> ApiError {
    jobs::conflict("Ask 的证据或所属笔记本在研究期间已变化；请重新提问")
}

fn revision(db: &Connection, scope: Option<&str>, hit: &Value) -> Result<Option<String>> {
    let id = hit["id"].as_str().unwrap_or_default();
    if hit["kind"] == "note" {
        return Ok(db
            .query_row(
                "SELECT json_array(notebook_id,index_revision) FROM notes WHERE id=?2
             AND (?1 IS NULL OR notebook_id IN (SELECT value FROM json_each(?1)))",
                params![scope, id],
                |row| row.get(0),
            )
            .optional()?);
    }
    let source_id = hit["source_id"].as_str().unwrap_or(id);
    let (join, record, record_id) = if hit["kind"] == "insight" {
        (
            "JOIN source_insights i ON i.source_id=s.id AND i.id=?3",
            "i.index_revision",
            id,
        )
    } else {
        (
            "JOIN chunks c ON c.source_id=s.id AND c.id=?3",
            "c.content_hash",
            hit["chunk_id"].as_str().unwrap_or_default(),
        )
    };
    // Record the selected links themselves so an unlink followed by relink
    // does not revive an earlier snapshot. Changes outside scope do not matter.
    let query = format!(
        "SELECT json_array({SOURCE_REVISION},{record},
        CASE WHEN ?1 IS NOT NULL THEN (SELECT json_group_array(chat_revision) FROM (
            SELECT chat_revision FROM notebook_sources WHERE source_id=s.id
            AND notebook_id IN (SELECT value FROM json_each(?1)) ORDER BY notebook_id
        )) END) FROM sources s {join} WHERE s.id=?2 AND s.status='ready'
        AND {}",
        crate::record_index::SOURCE_SCOPE
    );
    Ok(db
        .query_row(&query, params![scope, source_id, record_id], |row| {
            row.get(0)
        })
        .optional()?)
}

#[derive(Clone, Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
pub(super) struct Block {
    pub(super) text: String,
    pub(super) citations: Vec<usize>,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Reply {
    blocks: Vec<Block>,
}

#[derive(Deserialize, Serialize)]
#[serde(rename_all = "snake_case")]
pub(super) enum GapKind {
    Unsupported,
    Excluded,
}

#[derive(Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
pub(super) struct Gap {
    pub(super) kind: GapKind,
    pub(super) text: String,
}

#[derive(Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
pub(super) struct Conflict {
    pub(super) condition: String,
    pub(super) positions: [Block; 2],
}

#[derive(Default, Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
pub(super) struct Synthesis {
    pub(super) blocks: Vec<Block>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub(super) gaps: Vec<Gap>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub(super) conflicts: Vec<Conflict>,
    /// True when a reported conflict could not be anchored and was dropped.
    /// The reader uses this to tell "the model withdrew its findings" (gaps
    /// only) from "the model's disagreement could not be checked".
    #[serde(skip, default)]
    pub(super) filtered_conflicts: bool,
}

pub(super) fn parse_individual(raw: &str, allowed: &BTreeSet<usize>) -> Result<Vec<Block>> {
    let mut reply: Reply = serde_json::from_str(raw).map_err(|_| invalid("逐项模型"))?;
    normalize_blocks(&mut reply.blocks, allowed, "逐项模型")?;
    Ok(reply.blocks)
}

impl Synthesis {
    pub(super) fn parse(
        raw: &str,
        allowed: &BTreeSet<usize>,
        evidence: &[Evidence],
    ) -> Result<Self> {
        let stage = "汇总模型";
        let mut reply: Self = serde_json::from_str(raw).map_err(|_| invalid(stage))?;
        // An empty answer is valid as a withdrawal only when the model named at
        // least one gap; a reply with nothing at all is still invalid.
        if (reply.blocks.is_empty() && reply.conflicts.is_empty() && reply.gaps.is_empty())
            || reply.blocks.len() > MAX_BLOCKS
            || reply.gaps.len() > MAX_BLOCKS
            || reply.conflicts.len() > 4
        {
            return Err(invalid(stage));
        }
        normalize_blocks(&mut reply.blocks, allowed, stage)?;
        for gap in &mut reply.gaps {
            gap.text = normalize_label(&gap.text, 300).ok_or_else(|| invalid(stage))?;
        }
        for conflict in &mut reply.conflicts {
            conflict.condition =
                normalize_label(&conflict.condition, 240).ok_or_else(|| invalid(stage))?;
            normalize_blocks(&mut conflict.positions, allowed, stage)?;
        }
        // A reported conflict must have distinct cited excerpts containing the same
        // condition phrase. This checks the anchors, not the model's interpretation.
        let reported = reply.conflicts.len();
        reply
            .conflicts
            .retain(|conflict| conflict.has_shared_condition(evidence));
        reply.filtered_conflicts = reply.conflicts.len() < reported;
        Ok(reply)
    }

    pub(super) fn references(&self) -> BTreeSet<usize> {
        self.blocks
            .iter()
            .chain(self.conflicts.iter().flat_map(|item| &item.positions))
            .flat_map(|block| block.citations.iter().copied())
            .collect()
    }
}

impl Conflict {
    fn has_shared_condition(&self, evidence: &[Evidence]) -> bool {
        if self.positions[0].text == self.positions[1].text {
            return false;
        }
        let matching = |block: &Block| {
            evidence
                .iter()
                .filter(|hit| {
                    block.citations.contains(&hit.number)
                        && hit.hit["content"]
                            .as_str()
                            .is_some_and(|text| contains_condition(text, &self.condition))
                })
                .collect::<Vec<_>>()
        };
        let left = matching(&self.positions[0]);
        let right = matching(&self.positions[1]);
        left.iter().any(|a| {
            right.iter().any(|b| {
                a.hit["kind"] != b.hit["kind"]
                    || a.hit["id"] != b.hit["id"]
                    || a.hit["chunk_id"] != b.hit["chunk_id"]
                    || a.anchor.as_ref().map(|anchor| anchor.start_char)
                        != b.anchor.as_ref().map(|anchor| anchor.start_char)
            })
        })
    }
}

fn contains_condition(text: &str, condition: &str) -> bool {
    let takes_boundary = |letter: Option<char>| letter.is_some_and(|c| c.is_ascii_alphanumeric());
    text.match_indices(condition).any(|(start, matched)| {
        let left = text[..start].chars().next_back();
        let right = text[start + matched.len()..].chars().next();
        !(takes_boundary(condition.chars().next()) && takes_boundary(left)
            || takes_boundary(condition.chars().next_back()) && takes_boundary(right))
    })
}

fn normalize_label(value: &str, limit: usize) -> Option<String> {
    let value = value.trim();
    (!value.is_empty()
        && value.chars().count() <= limit
        && !value.contains(['[', '\0', '\r', '\n']))
    .then(|| value.to_owned())
}

fn invalid(stage: &str) -> ApiError {
    ApiError::provider(format!(
        "Ask {stage}返回了无效的结构化回答或引文；请更换模型或重试"
    ))
}

fn normalize_blocks(blocks: &mut [Block], allowed: &BTreeSet<usize>, stage: &str) -> Result<()> {
    if blocks.len() > MAX_BLOCKS {
        return Err(invalid(stage));
    }
    let mut size = 0;
    for block in blocks {
        block.text = block.text.trim().to_owned();
        size += block.text.chars().count();
        if block.text.is_empty()
            || size > MAX_BLOCK_CHARS
            || block.text.contains(['[', '\0'])
            || block.citations.is_empty()
            || block.citations.len() > 50
            || block
                .citations
                .iter()
                .any(|reference| !allowed.contains(reference))
        {
            return Err(invalid(stage));
        }
        let mut seen = BTreeSet::new();
        block.citations.retain(|reference| seen.insert(*reference));
    }
    Ok(())
}
