#![doc = include_str!("../README.md")]
#![forbid(unsafe_code)]

mod text;

use std::collections::HashSet;
use std::fmt;

/// Inclusive byte limit, including a BOM and any metadata.
pub const MAX_INPUT_BYTES: usize = 8 * 1024 * 1024;

/// Inclusive last timestamp, 99:59:59.999.
pub const MAX_TIMESTAMP_MS: u64 = 359_999_999;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Format {
    WebVtt,
    Srt,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Cue {
    pub start_ms: u64,
    pub end_ms: u64,
    pub text: String,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Subtitles {
    pub format: Format,
    pub cues: Vec<Cue>,
    pub text: String,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum ParseError {
    InputTooLarge { limit: usize },
    InvalidEncoding,
    InvalidCharacter { line: usize },
    InvalidCue { line: usize },
    InvalidTiming { line: usize },
    TimestampOutOfRange { line: usize },
    NoCues,
}

impl fmt::Display for ParseError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match *self {
            Self::InputTooLarge { limit } => {
                write!(f, "Subtitle input exceeds the {limit}-byte limit")
            }
            Self::InvalidEncoding => f.write_str("Subtitle input is not valid UTF-8"),
            Self::InvalidCharacter { line } => {
                write!(f, "Invalid control character on subtitle line {line}")
            }
            Self::InvalidCue { line } => write!(f, "Invalid subtitle block at line {line}"),
            Self::InvalidTiming { line } => write!(f, "Invalid subtitle timing at line {line}"),
            Self::TimestampOutOfRange { line } => {
                write!(f, "Subtitle timestamp out of range at line {line}")
            }
            Self::NoCues => f.write_str("No readable subtitle cues"),
        }
    }
}

impl std::error::Error for ParseError {}

/// Parse subtitle bytes into timed cues and newline-separated transcript text.
pub fn parse(bytes: &[u8]) -> Result<Subtitles, ParseError> {
    if bytes.len() > MAX_INPUT_BYTES {
        return Err(ParseError::InputTooLarge {
            limit: MAX_INPUT_BYTES,
        });
    }
    let text = std::str::from_utf8(bytes).map_err(|_| ParseError::InvalidEncoding)?;
    let text = text.strip_prefix('\u{feff}').unwrap_or(text);
    for (index, line) in source_lines(text).enumerate() {
        if line.chars().any(|ch| ch != '\t' && ch.is_control()) {
            return Err(ParseError::InvalidCharacter { line: index + 1 });
        }
    }
    let mut raw_lines = source_lines(text).peekable();
    let format = if raw_lines.peek().is_some_and(|line| {
        line.strip_prefix("WEBVTT")
            .is_some_and(|rest| rest.is_empty() || rest.starts_with([' ', '\t']))
    }) {
        Format::WebVtt
    } else {
        Format::Srt
    };
    let mut lines = raw_lines
        .enumerate()
        .map(|(index, line)| (index + 1, line.trim_matches([' ', '\t'])));

    if format == Format::WebVtt {
        skip_webvtt_block(&mut lines)?;
    }

    let mut cues = Vec::new();
    let mut seen = HashSet::new();
    while let Some((line, first)) = lines.next() {
        if first.is_empty() {
            continue;
        }
        if format == Format::WebVtt
            && (matches!(first, "STYLE" | "REGION" | "NOTE")
                || first.starts_with("NOTE ")
                || first.starts_with("NOTE\t"))
        {
            if first.contains("-->") {
                return Err(ParseError::InvalidCue { line });
            }
            skip_webvtt_block(&mut lines)?;
            continue;
        }
        let (timing_line, timing) = if first.contains("-->") {
            (line, first)
        } else {
            if format == Format::Srt && !first.bytes().all(|byte| byte.is_ascii_digit()) {
                return Err(ParseError::InvalidCue { line });
            }
            lines.next().ok_or(ParseError::InvalidCue { line })?
        };
        let (start_ms, end_ms) = interval(timing, timing_line, format)?;

        let mut cue_text = String::new();
        let mut markup = text::MarkupState::default();
        for (body_line, line) in lines.by_ref() {
            if line.is_empty() {
                break;
            }
            if let Some((start, _)) = line.split_once("-->")
                && (format == Format::WebVtt
                    || !matches!(
                        timestamp(start.trim_end_matches([' ', '\t']), body_line, format),
                        Err(ParseError::InvalidTiming { .. })
                    ))
            {
                return Err(ParseError::InvalidCue { line: body_line });
            }
            let cleaned = text::clean_line(line, format, &mut markup);
            for visible in cleaned.split('\n') {
                if visible.trim().is_empty() {
                    continue;
                }
                if !cue_text.is_empty() {
                    cue_text.push('\n');
                }
                cue_text.push_str(visible.trim_matches([' ', '\t']));
            }
        }
        if !cue_text.is_empty() && seen.insert((start_ms, end_ms, cue_text.clone())) {
            cues.push(Cue {
                start_ms,
                end_ms,
                text: cue_text,
            });
        }
    }
    if cues.is_empty() {
        return Err(ParseError::NoCues);
    }
    drop(seen);
    let text = merge_text(&cues);
    Ok(Subtitles { format, cues, text })
}

fn source_lines(text: &str) -> impl Iterator<Item = &str> {
    text.split_terminator('\n')
        .flat_map(|line| line.strip_suffix('\r').unwrap_or(line).split('\r'))
}

fn skip_webvtt_block<'a>(
    lines: &mut impl Iterator<Item = (usize, &'a str)>,
) -> Result<(), ParseError> {
    for (index, line) in lines {
        if line.is_empty() {
            break;
        }
        if line.contains("-->") {
            return Err(ParseError::InvalidCue { line: index });
        }
    }
    Ok(())
}

fn merge_text(cues: &[Cue]) -> String {
    let mut text = String::new();
    let mut previous: Option<&Cue> = None;
    for cue in cues {
        let new = match previous {
            Some(prev) if (prev.start_ms..=prev.end_ms).contains(&cue.start_ms) => {
                if prev.text == cue.text {
                    ""
                } else if cue.start_ms > prev.start_ms && cue.end_ms >= prev.end_ms {
                    novel_lines(&prev.text, &cue.text)
                } else {
                    &cue.text
                }
            }
            _ => &cue.text,
        };
        if !new.is_empty() {
            if !text.is_empty() {
                text.push('\n');
            }
            text.push_str(new);
        }
        previous = Some(cue);
    }
    text
}

/// Trim the longest sequence of whole lines carried over by rolling captions.
fn novel_lines<'a>(previous: &str, next: &'a str) -> &'a str {
    if !next.contains('\n') {
        return if previous.lines().next_back() == Some(next) {
            ""
        } else {
            next
        };
    }

    // Prefix table (KMP) avoids retrying each suffix of a long repeated cue.
    let pattern: Vec<_> = next.lines().collect();
    let mut links = vec![0; pattern.len()];
    let mut matched = 0;
    for index in 1..pattern.len() {
        matched = match_line(&pattern, &links, matched, pattern[index]);
        links[index] = matched;
    }
    matched = 0;
    for line in previous.lines() {
        matched = match_line(&pattern, &links, matched, line);
    }
    if matched == pattern.len() {
        ""
    } else {
        next.splitn(matched + 1, '\n').nth(matched).unwrap_or(next)
    }
}

fn match_line(pattern: &[&str], links: &[usize], mut matched: usize, line: &str) -> usize {
    while matched != 0 && pattern.get(matched) != Some(&line) {
        matched = links[matched - 1];
    }
    matched + usize::from(pattern[matched] == line)
}

fn interval(timing: &str, line: usize, format: Format) -> Result<(u64, u64), ParseError> {
    let invalid = ParseError::InvalidTiming { line };
    let (start, tail) = timing.split_once("-->").ok_or(invalid)?;
    if tail.contains("-->") {
        return Err(invalid);
    }
    let end = tail.split_ascii_whitespace().next().ok_or(invalid)?;
    let start = timestamp(start.trim_end_matches([' ', '\t']), line, format)?;
    let end = timestamp(end, line, format)?;
    if start >= end {
        return Err(invalid);
    }
    Ok((start, end))
}

fn timestamp(token: &str, line: usize, format: Format) -> Result<u64, ParseError> {
    let invalid = ParseError::InvalidTiming { line };
    let range = ParseError::TimestampOutOfRange { line };
    let digits = |s: &str| s.bytes().all(|byte| byte.is_ascii_digit());
    let separator = match format {
        Format::WebVtt => '.',
        Format::Srt => ',',
    };
    let (clock, fraction) = token.split_once(separator).ok_or(invalid)?;
    let (prefix, seconds) = clock.rsplit_once(':').ok_or(invalid)?;
    let (hours, minutes) = match (prefix.split_once(':'), format) {
        (Some(clock), _) => clock,
        (None, Format::WebVtt) => ("00", prefix),
        (None, Format::Srt) => return Err(invalid),
    };
    if hours.len() < 2
        || minutes.len() != 2
        || seconds.len() != 2
        || fraction.len() != 3
        || ![hours, minutes, seconds, fraction].into_iter().all(digits)
    {
        return Err(invalid);
    }
    let hours: u64 = hours.parse().map_err(|_| range)?;
    let minutes: u64 = minutes.parse().map_err(|_| invalid)?;
    let seconds: u64 = seconds.parse().map_err(|_| invalid)?;
    let fraction: u64 = fraction.parse().map_err(|_| invalid)?;
    if hours > MAX_TIMESTAMP_MS / 3_600_000 || minutes > 59 || seconds > 59 {
        return Err(range);
    }
    Ok(((hours * 60 + minutes) * 60 + seconds) * 1_000 + fraction)
}
