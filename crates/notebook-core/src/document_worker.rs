//! One-shot, stdin-only worker. No SQLite, workspace paths, HTTP or model secrets.
use notebook_doc_import::{Error, Format, extract, extract_epub, extract_table};
use serde_json::{Value, json};
use sha2::{Digest, Sha256};
use std::io::{self, Read};

const MAX_BYTES: u64 = 50 * 1024 * 1024;

pub(super) fn run(extension: &str) -> Result<(), Box<dyn std::error::Error>> {
    let result = read_document(extension);
    serde_json::to_writer(io::stdout().lock(), &result)?;
    Ok(())
}

fn format_timestamp(ms: u64) -> String {
    let total_secs = ms / 1000;
    let hours = total_secs / 3600;
    let mins = (total_secs % 3600) / 60;
    let secs = total_secs % 60;
    if hours > 0 {
        format!("[{hours:02}:{mins:02}:{secs:02}]")
    } else {
        format!("[{mins:02}:{secs:02}]")
    }
}

fn read_subtitle(bytes: &[u8]) -> Value {
    match notebook_subtitles::parse(bytes) {
        Ok(transcript) => {
            let lines = transcript
                .cues
                .iter()
                .map(|cue| format!("{} {}", format_timestamp(cue.start_ms), cue.text))
                .collect::<Vec<_>>()
                .join("\n");
            if lines.trim().is_empty() {
                json!({"error":"empty_document"})
            } else {
                json!({"content":lines})
            }
        }
        Err(notebook_subtitles::ParseError::NoCues) => json!({"error":"empty_document"}),
        Err(notebook_subtitles::ParseError::InputTooLarge { .. }) => json!({"error":"too_large"}),
        Err(notebook_subtitles::ParseError::InvalidEncoding) => json!({"error":"encoding"}),
        Err(_) => json!({"error":"document"}),
    }
}

fn read_epub(bytes: &[u8]) -> Value {
    match extract_epub(bytes) {
        Ok((content, chapters)) if !content.contains('\0') => json!({
            "content": content,
            "chapters": chapters.into_iter().map(|chapter| json!({
                "ordinal": chapter.ordinal,
                "title": chapter.title,
                "start_char": chapter.start_char,
                "end_char": chapter.end_char,
            })).collect::<Vec<_>>(),
            "epub_digest": format!("{:x}", Sha256::digest(bytes)),
        }),
        Err(error) => failure(error),
        Ok(_) => json!({"error":"document"}),
    }
}

fn failure(error: Error) -> Value {
    let code = match error {
        Error::NoText => "empty_document",
        Error::LimitExceeded => "too_large",
        Error::InvalidEncoding => "encoding",
        Error::ProtectedDocument => "protected_document",
        _ => "document",
    };
    json!({"error":code})
}

fn read_document(extension: &str) -> Value {
    let is_subtitle = matches!(extension, "vtt" | "srt");
    let format = Format::from_extension(extension);
    if !is_subtitle && format.is_none() {
        return json!({"error":"document"});
    }
    let mut bytes = Vec::new();
    if io::stdin()
        .lock()
        .take(MAX_BYTES + 1)
        .read_to_end(&mut bytes)
        .is_err()
    {
        return json!({"error":"unreadable"});
    }
    if bytes.len() as u64 > MAX_BYTES {
        return json!({"error":"too_large"});
    }
    if is_subtitle {
        return read_subtitle(&bytes);
    }
    let format = format.expect("checked above");
    if format == Format::Epub {
        return read_epub(&bytes);
    }
    let extracted = match format {
        Format::Csv | Format::Tsv | Format::Xlsx => {
            extract_table(format, &bytes).map(|(text, cells)| (text, Some(cells)))
        }
        _ => extract(format, &bytes).map(|text| (text, None)),
    };
    match extracted {
        Ok((content, Some(cells))) if !content.contains('\0') => json!({
            "content": content,
            "cells": cells.into_iter().map(|cell| json!({
                "sheet": cell.sheet,
                "coordinate": cell.coordinate,
                "raw": cell.raw,
                "unit": cell.unit,
                "missing": cell.missing,
            })).collect::<Vec<_>>()
        }),
        Ok((content, None)) if !content.contains('\0') => json!({"content": content}),
        Err(error) => failure(error),
        Ok(_) => json!({"error":"document"}),
    }
}
