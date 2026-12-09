//! Audio and playback spans share the exact normalized PCM frames.
use crate::{ApiError, Result, id, retrieval};
use notebook_audio_preprocess::{
    AudioError, PreparedAudio, PreprocessOptions, concatenate_prepared, normalized_frame_count,
    preprocess,
};
use rusqlite::{Connection, OptionalExtension, params};
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};

pub(crate) const MAX_AUDIO_BYTES: usize = 24 * 1024 * 1024;
pub(crate) const SAMPLE_RATE_HZ: u32 = 24_000;
const MAX_LINES: usize = 6;
const HEADER_BYTES: usize = 44;
const MAX_FRAMES: u64 = ((MAX_AUDIO_BYTES - HEADER_BYTES) / 2) as u64;

pub(crate) fn migrate(tx: &Connection) -> Result<()> {
    tx.execute_batch(
        "CREATE TABLE IF NOT EXISTS podcast_audio_timeline(
            episode_id TEXT PRIMARY KEY REFERENCES podcast_episodes(id) ON DELETE CASCADE,
            timeline_id TEXT NOT NULL UNIQUE,
            audio_hash TEXT NOT NULL,
            duration_ms INTEGER NOT NULL CHECK(duration_ms > 0),
            segments TEXT NOT NULL,
            script_hash TEXT NOT NULL
         );",
    )?;
    Ok(())
}

#[derive(Serialize)]
pub(super) struct ScriptLine {
    pub(super) position: i64,
    pub(super) speaker_id: String,
    pub(super) text: String,
    pub(super) evidence_id: String,
    pub(super) evidence: String,
}

pub(super) fn read_lines(db: &Connection, episode_id: &str) -> Result<Vec<ScriptLine>> {
    let mut stmt = db.prepare(
        "SELECT position,speaker_id,text,evidence_id,evidence
         FROM podcast_lines WHERE episode_id=?1 ORDER BY position",
    )?;
    let rows = stmt.query_map([episode_id], |row| {
        Ok(ScriptLine {
            position: row.get(0)?,
            speaker_id: row.get(1)?,
            text: row.get(2)?,
            evidence_id: row.get(3)?,
            evidence: row.get(4)?,
        })
    })?;
    Ok(rows.collect::<rusqlite::Result<_>>()?)
}

pub(super) fn script_hash(lines: &[ScriptLine]) -> Result<String> {
    Ok(retrieval::hash(&serde_json::to_string(lines)?))
}

pub(super) fn valid_script(lines: &[ScriptLine]) -> bool {
    (1..=MAX_LINES).contains(&lines.len())
        && lines.iter().enumerate().all(|(index, line)| {
            line.position == index as i64
                && !line.speaker_id.trim().is_empty()
                && !line.text.trim().is_empty()
                && line.text.chars().count() <= 180
                && !line.evidence_id.trim().is_empty()
                && !line.evidence.trim().is_empty()
        })
}

#[derive(Debug, Clone, PartialEq, Eq, Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
pub(crate) struct Segment {
    pub(crate) position: i64,
    pub(crate) start_ms: i64,
    pub(crate) end_ms: i64,
    pub(crate) start_frame: u64,
    pub(crate) end_frame: u64,
}

#[derive(Debug, Clone)]
pub(crate) struct Timeline {
    pub(crate) id: String,
    pub(crate) audio_hash: String,
    pub(crate) duration_ms: i64,
    pub(crate) segments: Vec<Segment>,
    pub(crate) script_hash: String,
}

fn ceil_ms(frames: u64) -> i64 {
    (frames * 1000).div_ceil(u64::from(SAMPLE_RATE_HZ)) as i64
}

fn digest(bytes: &[u8]) -> String {
    format!("{:x}", Sha256::digest(bytes))
}

fn valid_digest(value: &str) -> bool {
    value.len() == 64
        && value
            .bytes()
            .all(|byte| byte.is_ascii_digit() || (b'a'..=b'f').contains(&byte))
}

fn bad_timeline() -> ApiError {
    ApiError::validation("播客音频与已保存的时间线不一致，请重新合成")
}

impl Timeline {
    pub(crate) fn audio_name(&self) -> String {
        format!("{}.wav", self.id)
    }

    fn valid(&self) -> bool {
        if !uuid::Uuid::parse_str(&self.id).is_ok_and(|id| id.to_string() == self.id)
            || !valid_digest(&self.audio_hash)
            || !valid_digest(&self.script_hash)
            || !(1..=MAX_LINES).contains(&self.segments.len())
        {
            return false;
        }
        let mut end_frame = 0;
        for (index, segment) in self.segments.iter().enumerate() {
            if segment.position != index as i64
                || segment.start_frame != end_frame
                || segment.end_frame > MAX_FRAMES
                || segment.end_frame <= end_frame
                || segment.start_ms != ceil_ms(end_frame)
                || segment.end_ms != ceil_ms(segment.end_frame)
                || segment.start_ms >= segment.end_ms
            {
                return false;
            }
            end_frame = segment.end_frame;
        }
        self.duration_ms == ceil_ms(end_frame)
    }

    /// Integer time points belong to half-open spans. Boundaries are rounded
    /// up from frame times so the previous line retains times before an edge.
    pub(crate) fn line_at(&self, position_ms: i64) -> Option<i64> {
        self.segments
            .iter()
            .find(|segment| (segment.start_ms..segment.end_ms).contains(&position_ms))
            .map(|segment| segment.position)
    }

    pub(crate) fn matches_lines(&self, db: &Connection, episode_id: &str) -> Result<bool> {
        let lines = read_lines(db, episode_id)?;
        Ok(valid_script(&lines)
            && self.segments.len() == lines.len()
            && self.script_hash == script_hash(&lines)?)
    }

    pub(crate) fn validate_audio(&self, bytes: &[u8]) -> Result<()> {
        if !self.valid()
            || bytes.len() > MAX_AUDIO_BYTES
            || normalized_frame_count(bytes, SAMPLE_RATE_HZ).ok()
                != self.segments.last().map(|segment| segment.end_frame)
            || self.audio_hash != digest(bytes)
        {
            return Err(bad_timeline());
        }
        Ok(())
    }
}

pub(crate) fn load(db: &Connection, episode_id: &str) -> Result<Option<Timeline>> {
    let row = db
        .query_row(
            "SELECT t.timeline_id,t.audio_hash,t.duration_ms,t.segments,t.script_hash,p.audio_name
             FROM podcast_audio_timeline t JOIN podcast_episodes p ON p.id=t.episode_id
             WHERE t.episode_id=?1",
            [episode_id],
            |row| {
                Ok((
                    row.get::<_, String>(0)?,
                    row.get::<_, String>(1)?,
                    row.get::<_, i64>(2)?,
                    row.get::<_, String>(3)?,
                    row.get::<_, String>(4)?,
                    row.get::<_, String>(5)?,
                ))
            },
        )
        .optional()?;
    let Some((id, audio_hash, duration_ms, raw_segments, script_hash, name)) = row else {
        return Ok(None);
    };
    if raw_segments.len() > 4096 {
        return Err(bad_timeline());
    }
    let result = Timeline {
        id,
        audio_hash,
        duration_ms,
        segments: serde_json::from_str(&raw_segments).map_err(|_| bad_timeline())?,
        script_hash,
    };
    if !result.valid() || result.audio_name() != name {
        return Err(bad_timeline());
    }
    Ok(Some(result))
}

pub(super) fn save(db: &Connection, episode_id: &str, timeline: &Timeline) -> Result<()> {
    db.execute(
        "INSERT INTO podcast_audio_timeline(episode_id,timeline_id,audio_hash,duration_ms,segments,script_hash)
         VALUES(?1,?2,?3,?4,?5,?6)
         ON CONFLICT(episode_id) DO UPDATE SET timeline_id=excluded.timeline_id,
         audio_hash=excluded.audio_hash,duration_ms=excluded.duration_ms,segments=excluded.segments,
         script_hash=excluded.script_hash",
        params![episode_id, timeline.id, timeline.audio_hash, timeline.duration_ms,
                serde_json::to_string(&timeline.segments)?, timeline.script_hash],
    )?;
    Ok(())
}

fn audio_error(error: AudioError) -> ApiError {
    if matches!(error, AudioError::LimitExceeded(_)) {
        ApiError::validation("合成音频超过 24 MB，请缩短提纲")
    } else {
        ApiError::provider("语音服务返回的台词音频无法解码")
    }
}

pub(super) fn prepare_clip(bytes: &[u8]) -> Result<PreparedAudio> {
    preprocess(
        bytes,
        PreprocessOptions {
            target_sample_rate_hz: SAMPLE_RATE_HZ,
            max_output_bytes: MAX_AUDIO_BYTES,
            ..PreprocessOptions::default()
        },
    )
    .map_err(audio_error)
}

#[derive(Default)]
pub(super) struct AudioBuilder {
    clips: Vec<PreparedAudio>,
    segments: Vec<Segment>,
    frames: u64,
}

impl AudioBuilder {
    pub(super) fn append(&mut self, position: i64, clip: PreparedAudio) -> Result<()> {
        let next = self.frames + clip.metadata.output_frames;
        if next > MAX_FRAMES {
            return Err(ApiError::validation("合成音频超过 24 MB，请缩短提纲"));
        }
        let start_ms = ceil_ms(self.frames);
        let end_ms = ceil_ms(next);
        if start_ms >= end_ms {
            return Err(ApiError::provider(
                "语音服务返回的台词音频过短，无法建立时间线",
            ));
        }
        self.segments.push(Segment {
            position,
            start_ms,
            end_ms,
            start_frame: self.frames,
            end_frame: next,
        });
        self.frames = next;
        self.clips.push(clip);
        Ok(())
    }

    pub(super) fn finish(self, script_hash: String) -> Result<(Timeline, Vec<u8>)> {
        let wav = concatenate_prepared(&self.clips, MAX_AUDIO_BYTES).map_err(audio_error)?;
        let timeline = Timeline {
            id: id(),
            audio_hash: digest(&wav),
            duration_ms: ceil_ms(self.frames),
            segments: self.segments,
            script_hash,
        };
        Ok((timeline, wav))
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn clip(rate: u32, frames: usize, sample: i16) -> Vec<u8> {
        let data_bytes = (frames * 2) as u32;
        let mut wav = b"RIFF".to_vec();
        wav.extend((data_bytes + 36).to_le_bytes());
        wav.extend(b"WAVEfmt ");
        wav.extend(16_u32.to_le_bytes());
        wav.extend([1, 0, 1, 0]);
        wav.extend(rate.to_le_bytes());
        wav.extend((rate * 2).to_le_bytes());
        wav.extend([2, 0, 16, 0]);
        wav.extend(b"data");
        wav.extend(data_bytes.to_le_bytes());
        for _ in 0..frames {
            wav.extend(sample.to_le_bytes());
        }
        wav
    }

    #[test]
    fn different_voice_lengths_publish_one_wav_with_exact_frame_offsets() {
        let first = prepare_clip(&clip(24_000, 25, 500)).unwrap();
        let second = prepare_clip(&clip(16_000, 1600, -700)).unwrap();
        let mut builder = AudioBuilder::default();
        builder.append(0, first).unwrap();
        builder.append(1, second).unwrap();
        let (timeline, mut wav) = builder.finish("a".repeat(64)).unwrap();
        assert_eq!(timeline.duration_ms, 102);
        assert_eq!(timeline.segments[1].start_frame, 25);
        assert_eq!(timeline.segments[1].end_frame, 2425);
        assert_eq!(timeline.line_at(1), Some(0));
        assert_eq!(timeline.line_at(2), Some(1));
        assert_eq!(timeline.line_at(102), None);
        assert_eq!(&wav[44..46], &500_i16.to_le_bytes());
        assert_eq!(&wav[94..96], &(-700_i16).to_le_bytes());
        timeline.validate_audio(&wav).unwrap();
        *wav.last_mut().unwrap() ^= 1;
        assert!(timeline.validate_audio(&wav).is_err());
    }

    #[test]
    fn malformed_speech_has_no_playable_frames() {
        let mut incomplete = clip(24_000, 7200, 1000);
        incomplete.pop();
        assert!(prepare_clip(&incomplete).is_err());
        assert!(prepare_clip(b"ID3 not playable audio").is_err());
    }
}
