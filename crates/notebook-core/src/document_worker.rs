//! One-shot, stdin-only worker. No SQLite, workspace paths, HTTP or model secrets.
use notebook_doc_import::{Error, Format, extract};
use serde_json::{Value, json};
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
    match extract(format.expect("checked above"), &bytes) {
        Ok(content) if !content.contains('\0') => {
            if extension == "xlsx" {
                match notebook_doc_import::extract_spreadsheet(&bytes) {
                    Ok(cells) => json!({
                        "content": content,
                        "cells": cells.into_iter().map(|cell| json!({
                            "sheet": cell.sheet,
                            "coordinate": cell.coordinate,
                            "raw": cell.raw,
                            "unit": cell.unit,
                            "missing": cell.missing,
                        })).collect::<Vec<_>>()
                    }),
                    Err(notebook_doc_import::Error::NoText) => json!({"content": content, "cells": []}),
                    Err(_) => json!({"error": "document"}),
                }
            } else {
                json!({"content": content})
            }
        }
        Err(Error::NoText) => json!({"error":"empty_document"}),
        Err(Error::LimitExceeded) => json!({"error":"too_large"}),
        Err(Error::InvalidEncoding) => json!({"error":"encoding"}),
        _ => json!({"error":"document"}),
    }
}
