use roxmltree::Node;

use crate::{
    Error,
    package::Package,
    text::{Text, TextBudget},
    xml::parse_xml,
};

const MIME: &str = "application/vnd.oasis.opendocument.text";
const MANIFEST: &str = "urn:oasis:names:tc:opendocument:xmlns:manifest:1.0";
const OFFICE: &str = "urn:oasis:names:tc:opendocument:xmlns:office:1.0";
const TEXT: &str = "urn:oasis:names:tc:opendocument:xmlns:text:1.0";
const TABLE: &str = "urn:oasis:names:tc:opendocument:xmlns:table:1.0";

pub(crate) fn extract(package: &mut Package<'_>) -> Result<String, Error> {
    if package.read("mimetype")? != MIME.as_bytes() {
        return Err(Error::InvalidDocument);
    }
    check_manifest(&package.read("META-INF/manifest.xml")?)?;
    let bytes = package.read("content.xml")?;
    let xml = parse_xml(&bytes)?;
    let root = xml.root_element();
    if !root.has_tag_name((OFFICE, "document-content")) {
        return Err(Error::InvalidDocument);
    }
    let body = root
        .children()
        .find(|n| n.has_tag_name((OFFICE, "body")))
        .and_then(|n| n.children().find(|n| n.has_tag_name((OFFICE, "text"))))
        .ok_or(Error::InvalidDocument)?;
    if body.descendants().any(|node| {
        node.has_tag_name((TEXT, "section-source"))
            || node.has_tag_name((TABLE, "table-source"))
            || node.has_tag_name((OFFICE, "dde-source"))
    }) {
        return Err(Error::UnsafePath);
    }
    let budget = TextBudget::default();
    let mut text = budget.buffer();
    body_text(body, &mut text, &budget)?;
    Ok(text.finish())
}

fn body_text(node: Node<'_, '_>, text: &mut Text<'_>, budget: &TextBudget) -> Result<(), Error> {
    for block in node.children().filter(Node::is_element) {
        let value = if is_paragraph(block) {
            paragraph(block, budget)?
        } else if block.has_tag_name((TABLE, "table")) {
            table(block, budget)?
        } else {
            if block.tag_name().namespace() == Some(TEXT)
                && matches!(
                    block.tag_name().name(),
                    "section" | "list" | "list-item" | "list-header"
                )
            {
                body_text(block, text, budget)?;
            }
            continue;
        };
        append_block(text, &value, "\n\n")?;
    }
    Ok(())
}

fn check_manifest(bytes: &[u8]) -> Result<(), Error> {
    let xml = parse_xml(bytes)?;
    let root = xml.root_element();
    if !root.has_tag_name((MANIFEST, "manifest")) {
        return Err(Error::InvalidDocument);
    }
    for (path, mime) in [("/", MIME), ("content.xml", "text/xml")] {
        let mut found = root.children().filter(|n| {
            n.has_tag_name((MANIFEST, "file-entry"))
                && n.attribute((MANIFEST, "full-path")) == Some(path)
        });
        let part = found.next().ok_or(Error::MissingPart)?;
        if found.next().is_some() || part.attribute((MANIFEST, "media-type")) != Some(mime) {
            return Err(Error::InvalidDocument);
        }
        if part
            .children()
            .any(|n| n.has_tag_name((MANIFEST, "encryption-data")))
        {
            return Err(Error::UnsupportedPart);
        }
    }
    Ok(())
}

fn is_paragraph(node: Node<'_, '_>) -> bool {
    node.has_tag_name((TEXT, "p")) || node.has_tag_name((TEXT, "h"))
}

fn append_block(out: &mut Text<'_>, value: &str, separator: &str) -> Result<(), Error> {
    if !value.trim().is_empty() {
        if out.len() > 0 {
            out.append(separator)?;
        }
        out.append(value)?;
    }
    Ok(())
}

fn paragraph(node: Node<'_, '_>, budget: &TextBudget) -> Result<String, Error> {
    let mut text = budget.buffer();
    inline(node, &mut text, &mut false)?;
    Ok(text.finish())
}

fn inline(node: Node<'_, '_>, out: &mut Text<'_>, pending_space: &mut bool) -> Result<(), Error> {
    for child in node.children() {
        if child.is_text() {
            let value = child.text().unwrap_or("");
            for word in value.split_inclusive(|c: char| c.is_ascii_whitespace()) {
                let trimmed = word.trim_end_matches(|c: char| c.is_ascii_whitespace());
                if !trimmed.is_empty() {
                    flush_space(out, pending_space)?;
                    out.append(trimmed)?;
                }
                *pending_space = trimmed.len() != word.len();
            }
        } else if child.has_tag_name((TEXT, "span")) || child.has_tag_name((TEXT, "a")) {
            inline(child, out, pending_space)?;
        } else if child.has_tag_name((TEXT, "s")) {
            let count = repeat_count(child, TEXT, "c")?;
            flush_space(out, pending_space)?;
            out.repeat(" ", count)?;
        } else if child.has_tag_name((TEXT, "tab")) || child.has_tag_name((TEXT, "line-break")) {
            *pending_space = false;
            out.append(if child.has_tag_name((TEXT, "tab")) {
                "\t"
            } else {
                "\n"
            })?;
        }
    }
    Ok(())
}

fn flush_space(out: &mut Text<'_>, pending: &mut bool) -> Result<(), Error> {
    if std::mem::take(pending) && out.len() > 0 {
        out.append(" ")?;
    }
    Ok(())
}

fn repeat_count(node: Node<'_, '_>, ns: &str, name: &str) -> Result<usize, Error> {
    let Some(value) = node.attribute((ns, name)) else {
        return Ok(1);
    };
    let value = value.trim();
    let digits = value.strip_prefix('+').unwrap_or(value);
    if digits.is_empty() || !digits.bytes().all(|b| b.is_ascii_digit()) {
        return Err(Error::InvalidDocument);
    }
    match digits.parse::<usize>() {
        Ok(0) => Err(Error::InvalidDocument),
        Ok(count) => Ok(count),
        Err(_) => Err(Error::LimitExceeded),
    }
}

fn table(node: Node<'_, '_>, budget: &TextBudget) -> Result<String, Error> {
    let mut text = budget.buffer();
    rows(node, &mut text, &mut false, budget)?;
    Ok(text.finish())
}

fn rows(
    node: Node<'_, '_>,
    out: &mut Text<'_>,
    seen_row: &mut bool,
    budget: &TextBudget,
) -> Result<(), Error> {
    for child in node
        .children()
        .filter(|n| n.tag_name().namespace() == Some(TABLE))
    {
        match child.tag_name().name() {
            "table-row" => {
                let count = repeat_count(child, TABLE, "number-rows-repeated")?;
                append_repeated(out, &row(child, budget)?, count, "\n", seen_row)?;
            }
            "table-header-rows" | "table-rows" | "table-row-group" => {
                rows(child, out, seen_row, budget)?
            }
            _ => (),
        }
    }
    Ok(())
}

fn row(node: Node<'_, '_>, budget: &TextBudget) -> Result<String, Error> {
    let mut text = budget.buffer();
    let mut seen_cell = false;
    for cell in node.children().filter(|n| {
        n.has_tag_name((TABLE, "table-cell")) || n.has_tag_name((TABLE, "covered-table-cell"))
    }) {
        let count = repeat_count(cell, TABLE, "number-columns-repeated")?;
        let mut value = budget.buffer();
        if cell.has_tag_name((TABLE, "table-cell")) {
            for para in cell.children().filter(|n| is_paragraph(*n)) {
                append_block(&mut value, &paragraph(para, budget)?, " ")?;
            }
        }
        append_repeated(&mut text, &value.finish(), count, "\t", &mut seen_cell)?;
    }
    Ok(text.finish())
}

fn append_repeated(
    out: &mut Text<'_>,
    value: &str,
    mut count: usize,
    separator: &str,
    seen: &mut bool,
) -> Result<(), Error> {
    if !*seen {
        out.append(value)?;
        *seen = true;
        count -= 1; // repeat_count always returns a positive value.
    }
    out.repeat_prefixed(separator, value, count)
}
