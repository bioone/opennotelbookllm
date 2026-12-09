use crate::{
    Error, Format, SpreadsheetCell,
    xlsx::{column_name, measurement_unit},
};
use encoding_rs::{Encoding, UTF_8};

const MAX_CELLS: usize = 2_000;
const MAX_CELL_CHARS: usize = 4_000;
// Each field also appears in the searchable text, so bound the decoded data
// before doubling it and JSON-encoding the result for the desktop handoff.
const MAX_DECODED_BYTES: usize = 2 * 1024 * 1024;
const MAX_INPUT_BYTES: usize = 2 * MAX_DECODED_BYTES + 3;

pub(crate) fn extract(
    format: Format,
    bytes: &[u8],
) -> Result<(String, Vec<SpreadsheetCell>), Error> {
    let (sheet, delimiter) = match format {
        Format::Csv => ("CSV", ','),
        Format::Tsv => ("TSV", '\t'),
        _ => return Err(Error::UnsupportedPart),
    };
    if bytes.len() > MAX_INPUT_BYTES {
        return Err(Error::LimitExceeded);
    }
    let (encoding, bom_bytes) = Encoding::for_bom(bytes).unwrap_or((UTF_8, 0));
    let text = encoding
        .decode_without_bom_handling_and_without_replacement(&bytes[bom_bytes..])
        .ok_or(Error::InvalidEncoding)?;
    if text.len() > MAX_DECODED_BYTES {
        return Err(Error::LimitExceeded);
    }
    if text.contains('\0') {
        return Err(Error::InvalidEncoding);
    }
    if text.is_empty() {
        return Err(Error::NoText);
    }

    let mut cells = Vec::new();
    let mut input = text.as_ref();
    let (mut row, mut column) = (1, 1);
    loop {
        if cells.len() == MAX_CELLS {
            return Err(Error::LimitExceeded);
        }
        let (raw, rest) = field(input, delimiter)?;
        if raw.chars().count() > MAX_CELL_CHARS {
            return Err(Error::LimitExceeded);
        }
        cells.push(SpreadsheetCell {
            sheet: sheet.to_owned(),
            coordinate: format!("{}{row}", column_name(column)),
            unit: measurement_unit(raw.trim()),
            missing: raw.is_empty(),
            raw,
        });
        if let Some(next) = rest.strip_prefix(delimiter) {
            // An explicit trailing delimiter still introduces an empty cell.
            column += 1;
            input = next;
        } else if let Some(next) = record_end(rest) {
            // A final line terminator does not introduce an extra row.
            if next.is_empty() {
                break;
            }
            row += 1;
            column = 1;
            input = next;
        } else if rest.is_empty() {
            break;
        } else {
            return Err(Error::InvalidDocument);
        }
    }

    if cells.iter().all(|cell| cell.raw.trim().is_empty()) {
        return Err(Error::NoText);
    }
    Ok((format!("[{sheet}]\n{text}"), cells))
}

fn record_end(input: &str) -> Option<&str> {
    input
        .strip_prefix("\r\n")
        .or_else(|| input.strip_prefix(['\r', '\n']))
}

fn field(input: &str, delimiter: char) -> Result<(String, &str), Error> {
    if let Some(mut quoted) = input.strip_prefix('"') {
        let mut raw = String::new();
        loop {
            let (value, rest) = quoted.split_once('"').ok_or(Error::InvalidDocument)?;
            raw.push_str(value);
            if let Some(escaped) = rest.strip_prefix('"') {
                raw.push('"');
                quoted = escaped;
            } else {
                return Ok((raw, rest));
            }
        }
    }

    let end = input
        .find(|ch| ch == delimiter || matches!(ch, '\r' | '\n' | '"'))
        .unwrap_or(input.len());
    let (raw, rest) = input.split_at(end);
    if rest.starts_with('"') {
        return Err(Error::InvalidDocument);
    }
    Ok((raw.to_owned(), rest))
}
