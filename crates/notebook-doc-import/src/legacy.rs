use std::io::Cursor;

use office_oxide::{Document, DocumentFormat, options::ParseOptions, ppt::TextType};

use crate::{Error, text::TextBudget};

pub(crate) fn extract(expected: DocumentFormat, bytes: &[u8]) -> Result<String, Error> {
    if bytes.len() > 50 * 1024 * 1024 {
        return Err(Error::LimitExceeded);
    }
    // The older formats accepted here are OLE compound files, not renamed
    // OOXML packages. This does not execute macros or open external resources.
    if !bytes.starts_with(b"\xd0\xcf\x11\xe0\xa1\xb1\x1a\xe1") {
        return Err(Error::InvalidDocument);
    }
    let mut options = ParseOptions::strict();
    options.limits.text_chars = 8_000_000;
    options.limits.memory_bytes = 128 * 1024 * 1024;
    options.limits.embedded_depth = 0;
    options.limits.embedded_packages = 0;
    options.lazy_pictures = true;
    options.include_deleted_text = false;
    options.include_hidden_text = false;
    let document = Document::from_reader_with(Cursor::new(bytes.to_vec()), expected, &options)
        .map_err(|_| Error::InvalidDocument)?;
    if document.format() != expected {
        return Err(Error::InvalidDocument);
    }

    let budget = TextBudget::default();
    let mut text = budget.buffer();
    if let Some(doc) = document.as_doc() {
        text.append(doc.plain_text_ref().trim())?;
    } else if let Some(deck) = document.as_ppt() {
        for (index, slide) in deck.slides.iter().enumerate() {
            let mut body = budget.buffer();
            for run in &slide.text_runs {
                if run.text_type != TextType::Notes {
                    body.block(&run.text.replace(['\r', '\u{b}'], "\n"), "\n")?;
                }
            }
            for table in &slide.tables {
                for row in &table.rows {
                    let mut line = budget.buffer();
                    for (column, cell) in row.iter().enumerate() {
                        if column > 0 {
                            line.append("\t")?;
                        }
                        let mut cell_text = budget.buffer();
                        for run in cell {
                            cell_text.block(&run.text, " ")?;
                        }
                        line.append(&cell_text.finish())?;
                    }
                    body.block(&line.finish(), "\n")?;
                }
            }
            text.section(&format!("Slide {}", index + 1), &body.finish())?;
        }
    } else if let Some(book) = document.as_xls() {
        for sheet in &book.sheets {
            let mut body = budget.buffer();
            for (row, cells) in sheet.rows.iter().enumerate() {
                if row > 0 {
                    body.append("\n")?;
                }
                for column in 0..cells.len() {
                    if column > 0 {
                        body.append("\t")?;
                    }
                    if let Some(saved) = sheet.display_text(row, column) {
                        body.append(&saved)?;
                    }
                }
            }
            text.section(&sheet.name, &body.finish())?;
        }
    }
    Ok(text.finish())
}
