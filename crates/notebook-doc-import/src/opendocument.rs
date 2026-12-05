use roxmltree::Node;

use crate::{
    Error, Format,
    package::Package,
    text::{Text, TextBudget},
    xml::parse_xml,
};

const MANIFEST: &str = "urn:oasis:names:tc:opendocument:xmlns:manifest:1.0";
const OFFICE: &str = "urn:oasis:names:tc:opendocument:xmlns:office:1.0";
const TEXT: &str = "urn:oasis:names:tc:opendocument:xmlns:text:1.0";
const TABLE: &str = "urn:oasis:names:tc:opendocument:xmlns:table:1.0";
const DRAW: &str = "urn:oasis:names:tc:opendocument:xmlns:drawing:1.0";

pub(crate) fn extract(format: Format, package: &mut Package<'_>) -> Result<String, Error> {
    let kind = match format {
        Format::Odt => "text",
        Format::Ods => "spreadsheet",
        Format::Odp => "presentation",
        _ => return Err(Error::InvalidDocument),
    };
    let mime = format!("application/vnd.oasis.opendocument.{kind}");
    if package.read("mimetype")? != mime.as_bytes() {
        return Err(Error::InvalidDocument);
    }
    check_manifest(&package.read("META-INF/manifest.xml")?, &mime)?;
    let bytes = package.read("content.xml")?;
    let xml = parse_xml(&bytes)?;
    let root = xml.root_element();
    if !root.has_tag_name((OFFICE, "document-content")) {
        return Err(Error::InvalidDocument);
    }
    let body = root
        .children()
        .find(|n| n.has_tag_name((OFFICE, "body")))
        .and_then(|n| n.children().find(|n| n.has_tag_name((OFFICE, kind))))
        .ok_or(Error::InvalidDocument)?;
    if body.descendants().any(|node| {
        node.has_tag_name((TEXT, "section-source"))
            || node.has_tag_name((TABLE, "table-source"))
            || node.has_tag_name((TABLE, "cell-range-source"))
            || node.has_tag_name((OFFICE, "dde-source"))
    }) {
        return Err(Error::UnsafePath);
    }
    let budget = TextBudget::default();
    let mut text = budget.buffer();
    match format {
        Format::Odt => body_text(body, &mut text, &budget)?,
        Format::Ods => {
            for sheet in body.children().filter(|n| n.has_tag_name((TABLE, "table"))) {
                let name = sheet
                    .attribute((TABLE, "name"))
                    .filter(|n| !n.trim().is_empty())
                    .ok_or(Error::InvalidDocument)?;
                text.section(name, &table(sheet, &budget, true)?)?;
            }
        }
        Format::Odp => {
            for (index, slide) in body
                .children()
                .filter(|n| n.has_tag_name((DRAW, "page")))
                .enumerate()
            {
                let mut content = budget.buffer();
                slide_text(slide, &mut content, &budget)?;
                text.section(&format!("Slide {}", index + 1), &content.finish())?;
            }
        }
        _ => return Err(Error::InvalidDocument),
    }
    Ok(text.finish())
}

fn body_text(node: Node<'_, '_>, text: &mut Text<'_>, budget: &TextBudget) -> Result<(), Error> {
    for block in node.children().filter(Node::is_element) {
        let value = if is_paragraph(block) {
            paragraph(block, budget)?
        } else if block.has_tag_name((TABLE, "table")) {
            table(block, budget, false)?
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

fn slide_text(node: Node<'_, '_>, text: &mut Text<'_>, budget: &TextBudget) -> Result<(), Error> {
    for child in node.children().filter(Node::is_element) {
        if child.has_tag_name((TABLE, "table")) {
            text.block(&table(child, budget, true)?, "\n")?;
        } else if child.has_tag_name((DRAW, "text-box"))
            || child.has_tag_name((DRAW, "custom-shape"))
        {
            let mut shape = budget.buffer();
            body_text(child, &mut shape, budget)?;
            text.block(&shape.finish(), "\n")?;
        } else if child.has_tag_name((DRAW, "frame")) || child.has_tag_name((DRAW, "g")) {
            slide_text(child, text, budget)?;
        }
    }
    Ok(())
}

fn check_manifest(bytes: &[u8], media_type: &str) -> Result<(), Error> {
    let xml = parse_xml(bytes)?;
    let root = xml.root_element();
    if !root.has_tag_name((MANIFEST, "manifest")) {
        return Err(Error::InvalidDocument);
    }
    for (path, mime) in [("/", media_type), ("content.xml", "text/xml")] {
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

fn table(node: Node<'_, '_>, budget: &TextBudget, read_scalar: bool) -> Result<String, Error> {
    let mut text = budget.buffer();
    rows(node, &mut text, &mut Axis::default(), budget, read_scalar)?;
    Ok(text.finish())
}

fn rows(
    node: Node<'_, '_>,
    out: &mut Text<'_>,
    axis: &mut Axis,
    budget: &TextBudget,
    read_scalar: bool,
) -> Result<(), Error> {
    for child in node
        .children()
        .filter(|n| n.tag_name().namespace() == Some(TABLE))
    {
        match child.tag_name().name() {
            "table-row" => {
                let count = repeat_count(child, TABLE, "number-rows-repeated")?;
                axis.append(
                    out,
                    &row(child, budget, read_scalar)?,
                    count,
                    "\n",
                    read_scalar,
                )?;
            }
            "table-header-rows" | "table-rows" | "table-row-group" => {
                rows(child, out, axis, budget, read_scalar)?;
            }
            _ => (),
        }
    }
    Ok(())
}

fn row(node: Node<'_, '_>, budget: &TextBudget, read_scalar: bool) -> Result<String, Error> {
    let mut text = budget.buffer();
    let mut axis = Axis::default();
    for cell in node.children().filter(|n| {
        n.has_tag_name((TABLE, "table-cell")) || n.has_tag_name((TABLE, "covered-table-cell"))
    }) {
        let count = repeat_count(cell, TABLE, "number-columns-repeated")?;
        let mut value = budget.buffer();
        if cell.has_tag_name((TABLE, "table-cell")) {
            for para in cell.children().filter(|n| is_paragraph(*n)) {
                append_block(&mut value, &paragraph(para, budget)?, " ")?;
            }
            if read_scalar
                && value.len() == 0
                && let Some(saved) = stored_value(cell)
            {
                value.append(saved)?;
            }
        }
        axis.append(&mut text, &value.finish(), count, "\t", read_scalar)?;
    }
    Ok(text.finish())
}

fn stored_value<'a>(cell: Node<'a, '_>) -> Option<&'a str> {
    let attribute = match cell.attribute((OFFICE, "value-type"))? {
        "float" | "percentage" | "currency" => "value",
        "boolean" => "boolean-value",
        "date" => "date-value",
        "time" => "time-value",
        "string" => "string-value",
        _ => return None,
    };
    cell.attribute((OFFICE, attribute))
}

#[derive(Default)]
struct Axis {
    seen: bool,
    gap: usize,
}

impl Axis {
    fn append(
        &mut self,
        out: &mut Text<'_>,
        value: &str,
        count: usize,
        separator: &str,
        trim_unused: bool,
    ) -> Result<(), Error> {
        // Spreadsheet exporters can describe the whole unused styled grid as
        // repeat counts. Only materialize empty positions before saved data.
        if trim_unused && value.is_empty() {
            self.gap = self.gap.checked_add(count).ok_or(Error::LimitExceeded)?;
            return Ok(());
        }
        let gap = std::mem::take(&mut self.gap);
        if gap > 0 {
            self.emit(out, "", gap, separator)?;
        }
        self.emit(out, value, count, separator)
    }

    fn emit(
        &mut self,
        out: &mut Text<'_>,
        value: &str,
        mut count: usize,
        separator: &str,
    ) -> Result<(), Error> {
        if !self.seen {
            out.append(value)?;
            self.seen = true;
            count -= 1;
        }
        out.repeat_prefixed(separator, value, count)
    }
}
