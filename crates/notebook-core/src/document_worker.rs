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

fn read_document(extension: &str) -> Value {
    let Some(format) = Format::from_extension(extension) else {
        return json!({"error":"document"});
    };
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
    match extract(format, &bytes) {
        Ok(content) if !content.contains('\0') => json!({"content":content}),
        Err(Error::NoText) => json!({"error":"empty_document"}),
        Err(Error::LimitExceeded) => json!({"error":"too_large"}),
        Err(Error::InvalidEncoding) => json!({"error":"encoding"}),
        _ => json!({"error":"document"}),
    }
}
