//! Measured playback context, source checks and persistent seek checkpoints.
use super::LINE_MS;
use crate::{
    ApiError, Result, id, now,
    podcast::{self, timeline::Timeline},
    retrieval,
};
use rusqlite::{Connection, OptionalExtension, params};
use serde_json::{Value, json};
use std::path::Path;

#[derive(Clone, PartialEq, Eq)]
pub(super) struct Line {
    pub(super) position: i64,
    pub(super) text: String,
    pub(super) evidence_id: String,
    pub(super) evidence: String,
    pub(super) speaker_name: String,
    pub(super) voice: String,
}

pub(super) struct Episode {
    pub(super) briefing: String,
    pub(super) timeline: Option<Timeline>,
    lines: Vec<Line>,
    legacy: bool,
}

impl Episode {
    pub(super) fn timeline_id(&self) -> Option<&str> {
        self.timeline.as_ref().map(|timeline| timeline.id.as_str())
    }

    pub(super) fn line_at(&self, position_ms: i64) -> Result<&Line> {
        let position = if let Some(timeline) = &self.timeline {
            timeline.line_at(position_ms)
        } else if self.legacy && (0..self.duration_ms()).contains(&position_ms) {
            self.lines
                .get((position_ms / LINE_MS) as usize)
                .map(|line| line.position)
        } else {
            None
        };
        position
            .and_then(|position| self.lines.iter().find(|line| line.position == position))
            .ok_or_else(|| ApiError::validation("插话时间超出节目时长，或节目时间轴已不可用"))
    }

    fn duration_ms(&self) -> i64 {
        match &self.timeline {
            Some(timeline) => timeline.duration_ms,
            None if self.legacy => self.lines.len() as i64 * LINE_MS,
            None => 0,
        }
    }
}

pub(super) fn load_episode(
    db: &Connection,
    assets: &Path,
    notebook: &str,
    episode: &str,
) -> Result<Episode> {
    let (status, briefing, audio_name): (String, String, String) = db.query_row(
        "SELECT status,briefing,audio_name FROM podcast_episodes WHERE notebook_id=?1 AND id=?2",
        params![notebook, episode],
        |row| Ok((row.get(0)?, row.get(1)?, row.get(2)?)),
    ).optional()?.ok_or_else(|| ApiError::missing("播客提纲"))?;
    if status != "voiced" {
        return Err(ApiError::validation("只有已合成音频的播客可以插话"));
    }
    let mut statement = db.prepare(
        "SELECT l.position,l.text,l.evidence_id,l.evidence,
                COALESCE(s.name,'主持人'),COALESCE(s.voice,'alloy')
         FROM podcast_lines l LEFT JOIN speaker_profiles s ON s.id=l.speaker_id
         WHERE l.episode_id=?1 ORDER BY l.position",
    )?;
    let lines: Vec<Line> = statement
        .query_map([episode], |row| {
            Ok(Line {
                position: row.get(0)?,
                text: row.get(1)?,
                evidence_id: row.get(2)?,
                evidence: row.get(3)?,
                speaker_name: row.get(4)?,
                voice: row.get(5)?,
            })
        })?
        .collect::<std::result::Result<_, _>>()?;
    if lines.is_empty() {
        return Err(ApiError::validation("播客还没有可定位的台词"));
    }
    let measured = podcast::timeline::load(db, episode)?;
    let timeline = match measured {
        Some(timeline)
            if podcast::has_audio_file(assets, &audio_name)
                && timeline.matches_lines(db, episode)? =>
        {
            Some(timeline)
        }
        _ => None,
    };
    Ok(Episode {
        briefing,
        timeline,
        lines,
        legacy: audio_name.ends_with(".mp3"),
    })
}

#[derive(Clone, PartialEq, Eq)]
pub(super) enum EvidenceScope {
    Briefing(String),
    Source {
        membership: String,
        source: String,
        revision: String,
        version: Option<String>,
        digest: String,
    },
}

pub(super) fn verify_evidence(
    db: &Connection,
    notebook: &str,
    episode: &Episode,
    line: &Line,
) -> Result<EvidenceScope> {
    let changed = || crate::jobs::conflict("当前台词的原文证据已不可用，请重新生成播客");
    if line.evidence.trim().is_empty() {
        return Err(changed());
    }
    if line.evidence_id == "briefing" {
        if episode.briefing.contains(&line.evidence) {
            return Ok(EvidenceScope::Briefing(retrieval::hash(&episode.briefing)));
        }
        return Err(changed());
    }
    let current: Option<(EvidenceScope, String)> = db
        .query_row(
            "SELECT ns.chat_revision,s.id,s.evidence_revision,s.version_id,c.content_hash,c.content
         FROM chunks c JOIN sources s ON s.id=c.source_id
         JOIN notebook_sources ns ON ns.source_id=s.id
         WHERE ns.notebook_id=?1 AND c.id=?2 AND s.status='ready'",
            params![notebook, line.evidence_id],
            |row| {
                Ok((
                    EvidenceScope::Source {
                        membership: row.get(0)?,
                        source: row.get(1)?,
                        revision: row.get(2)?,
                        version: row.get(3)?,
                        digest: row.get(4)?,
                    },
                    row.get(5)?,
                ))
            },
        )
        .optional()?;
    let (scope, content) = current.ok_or_else(changed)?;
    if let EvidenceScope::Source { digest, .. } = &scope
        && content.contains(&line.evidence)
        && digest == &retrieval::hash(&content)
    {
        return Ok(scope);
    }
    Err(changed())
}

#[derive(Clone, PartialEq, Eq)]
pub(super) struct Bookmark {
    pub(super) position_ms: i64,
    pub(super) status: String,
    updated_at: Option<String>,
}

pub(super) fn raw_bookmark(db: &Connection, episode: &str) -> Result<Bookmark> {
    Ok(db
        .query_row(
            "SELECT position_ms,status,updated_at FROM podcast_playback WHERE episode_id=?1",
            [episode],
            |row| {
                Ok(Bookmark {
                    position_ms: row.get(0)?,
                    status: row.get(1)?,
                    updated_at: row.get(2)?,
                })
            },
        )
        .optional()?
        .unwrap_or_else(new_bookmark))
}

fn new_bookmark() -> Bookmark {
    Bookmark {
        position_ms: 0,
        status: "playing".into(),
        updated_at: None,
    }
}

pub(super) fn bookmark(db: &Connection, episode: &str, context: &Episode) -> Result<Bookmark> {
    if let Some(timeline) = context.timeline_id()
        && !anchor(db, episode)?.is_some_and(|anchor| anchor.timeline_id == timeline)
    {
        return Ok(new_bookmark());
    }
    Ok(raw_bookmark(db, episode)?)
}

#[derive(Clone, PartialEq, Eq)]
pub(super) struct Anchor {
    pub(super) timeline_id: String,
    pub(super) position_ms: i64,
    pub(super) pause_id: Option<String>,
}

pub(super) fn anchor(db: &Connection, episode: &str) -> Result<Option<Anchor>> {
    Ok(db
        .query_row(
            "SELECT timeline_id,position_ms,pause_id FROM podcast_voice_pauses WHERE episode_id=?1",
            [episode],
            |row| {
                Ok(Anchor {
                    timeline_id: row.get(0)?,
                    position_ms: row.get(1)?,
                    pause_id: row.get(2)?,
                })
            },
        )
        .optional()?)
}

pub(super) fn save_anchor(
    db: &Connection,
    episode: &str,
    timeline: Option<&str>,
    position_ms: i64,
    pause_id: Option<&str>,
) -> Result<()> {
    if let Some(timeline) = timeline {
        db.execute(
            "INSERT INTO podcast_voice_pauses(episode_id,timeline_id,position_ms,pause_id)
             VALUES(?1,?2,?3,?4)
             ON CONFLICT(episode_id) DO UPDATE SET
             timeline_id=excluded.timeline_id,position_ms=excluded.position_ms,pause_id=excluded.pause_id",
            params![episode, timeline, position_ms, pause_id],
        )?;
    } else {
        db.execute(
            "DELETE FROM podcast_voice_pauses WHERE episode_id=?1",
            [episode],
        )?;
    }
    Ok(())
}

pub(super) fn upsert_playback(
    db: &Connection,
    episode: &str,
    position_ms: i64,
    status: &str,
) -> Result<()> {
    db.execute(
        "INSERT INTO podcast_playback(episode_id,position_ms,status,updated_at) VALUES(?1,?2,?3,?4)
         ON CONFLICT(episode_id) DO UPDATE SET position_ms=excluded.position_ms,
            status=excluded.status,updated_at=excluded.updated_at",
        params![episode, position_ms, status, now()],
    )?;
    Ok(())
}

pub(super) fn next_seq(db: &Connection, episode: &str) -> Result<i64> {
    let seq: Option<i64> = db.query_row(
        "SELECT MAX(seq) FROM podcast_playback_events WHERE episode_id=?1",
        [episode],
        |row| row.get(0),
    )?;
    Ok(seq.unwrap_or(-1) + 1)
}

pub(super) fn insert_event(
    db: &Connection,
    episode: &str,
    seq: i64,
    kind: &str,
    position_ms: i64,
    question: Option<&str>,
    answer: Option<&str>,
    evidence_excerpt: Option<&str>,
    evidence_id: Option<&str>,
) -> Result<()> {
    db.execute(
        "INSERT INTO podcast_playback_events(id,episode_id,seq,kind,position_ms,question,answer,
           evidence_excerpt,evidence_id,created_at) VALUES(?1,?2,?3,?4,?5,?6,?7,?8,?9,?10)",
        params![
            id(),
            episode,
            seq,
            kind,
            position_ms,
            question,
            answer,
            evidence_excerpt,
            evidence_id,
            now()
        ],
    )?;
    Ok(())
}

pub(super) fn detail(db: &Connection, episode: &str, context: &Episode) -> Result<Value> {
    let bookmark = bookmark(db, episode, context)?;
    let mut statement = db.prepare(
        "SELECT kind,position_ms,question,answer,evidence_excerpt,evidence_id,created_at,seq
         FROM podcast_playback_events WHERE episode_id=?1 ORDER BY seq",
    )?;
    let events = statement.query_map([episode], |row| Ok(json!({
        "kind":row.get::<_,String>(0)?,"position_ms":row.get::<_,i64>(1)?,
        "question":row.get::<_,Option<String>>(2)?,"answer":row.get::<_,Option<String>>(3)?,
        "evidence_excerpt":row.get::<_,Option<String>>(4)?,"evidence_id":row.get::<_,Option<String>>(5)?,
        "created_at":row.get::<_,String>(6)?,"seq":row.get::<_,i64>(7)?,
    })))?.collect::<std::result::Result<Vec<_>, _>>()?;
    let segments: Vec<Value> = context
        .timeline
        .as_ref()
        .map(|timeline| {
            timeline.segments.iter().map(|segment| json!({
            "position":segment.position,"start_ms":segment.start_ms,"end_ms":segment.end_ms
        })).collect()
        })
        .unwrap_or_default();
    Ok(json!({
        "position_ms":bookmark.position_ms,"status":bookmark.status,
        "line_duration_ms":LINE_MS,"duration_ms":context.duration_ms(),
        "voice_ready":context.timeline.is_some(),"timeline_id":context.timeline_id(),
        "segments":segments,"events":events,
    }))
}
