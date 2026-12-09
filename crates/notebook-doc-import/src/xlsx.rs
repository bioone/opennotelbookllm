use std::{borrow::Cow, collections::HashMap};

use roxmltree::Node;

use crate::{
    Error, RELS_NS, opc_main_part,
    package::{Package, resolve_opc_relationship},
    text::{Text, TextBudget},
    xml::parse_xml,
};

const MAIN_TYPE: &str =
    "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml";
const SHEET_NS: &str = "http://schemas.openxmlformats.org/spreadsheetml/2006/main";
const STRICT_SHEET_NS: &str = "http://purl.oclc.org/ooxml/spreadsheetml/main";
const OFFICE_RELS: &str = "http://schemas.openxmlformats.org/officeDocument/2006/relationships";
const STRICT_OFFICE_RELS: &str = "http://purl.oclc.org/ooxml/officeDocument/relationships";
const MAX_SHEETS: usize = 4096;
const MAX_ROW: usize = 1_048_576;
const MAX_COLUMN: usize = 16_384;

pub(crate) fn extract(package: &mut Package<'_>) -> Result<String, Error> {
    let path = opc_main_part(package, MAIN_TYPE)?;
    let book = package.read(&path)?;
    let book = parse_xml(&book)?;
    let book = book.root_element();
    let (ns, office_rels) = match (book.tag_name().namespace(), book.tag_name().name()) {
        (Some(SHEET_NS), "workbook") => (SHEET_NS, OFFICE_RELS),
        (Some(STRICT_SHEET_NS), "workbook") => (STRICT_SHEET_NS, STRICT_OFFICE_RELS),
        _ => return Err(Error::InvalidDocument),
    };
    if child(book, ns, "externalReferences").is_some() {
        return Err(Error::UnsafePath);
    }
    let sheets = child(book, ns, "sheets").ok_or(Error::InvalidDocument)?;
    let rels = package.read(&relationships_path(&path))?;
    let rels = parse_xml(&rels)?;
    let rels = rels.root_element();
    if !rels.has_tag_name((RELS_NS, "Relationships")) {
        return Err(Error::InvalidDocument);
    }
    let mut by_id = HashMap::new();
    let mut strings_path = None;
    for link in rels
        .children()
        .filter(|n| n.has_tag_name((RELS_NS, "Relationship")))
    {
        let id = link.attribute("Id").ok_or(Error::InvalidDocument)?;
        if by_id.insert(id, link).is_some() {
            return Err(Error::InvalidDocument);
        }
        if is_relationship(link, office_rels, "externalLink") {
            return Err(Error::UnsafePath);
        }
        if is_relationship(link, office_rels, "sharedStrings") {
            if strings_path.is_some() {
                return Err(Error::InvalidDocument);
            }
            strings_path = Some(target(&path, link)?);
        }
    }
    let strings = if let Some(part) = strings_path {
        let bytes = package.read(&part)?;
        let xml = parse_xml(&bytes)?;
        let root = xml.root_element();
        if !root.has_tag_name((ns, "sst")) {
            return Err(Error::InvalidDocument);
        }
        Some(
            root.children()
                .filter(|n| n.has_tag_name((ns, "si")))
                .map(|n| rich_text(n, ns))
                .collect::<Vec<_>>(),
        )
    } else {
        None
    };

    let budget = TextBudget::default();
    let mut text = budget.buffer();
    let mut has_value = false;
    for (index, sheet) in sheets
        .children()
        .filter(|n| n.has_tag_name((ns, "sheet")))
        .enumerate()
    {
        if index == MAX_SHEETS {
            return Err(Error::LimitExceeded);
        }
        let name = sheet
            .attribute("name")
            .filter(|s| !s.trim().is_empty())
            .ok_or(Error::InvalidDocument)?;
        let id = sheet
            .attribute((office_rels, "id"))
            .ok_or(Error::InvalidDocument)?;
        let link = *by_id.get(id).ok_or(Error::MissingPart)?;
        if !is_relationship(link, office_rels, "worksheet") {
            return Err(Error::UnsupportedPart);
        }
        let sheet_path = target(&path, link)?;
        let bytes = package.read(&sheet_path)?;
        if text.len() > 0 {
            text.append("\n\n")?;
        }
        text.append("[")?;
        text.append(name)?;
        text.append("]")?;
        let header = text.len();
        text.append("\n")?;
        if write_worksheet(&bytes, ns, strings.as_deref(), &mut text)? {
            has_value = true;
        } else {
            text.truncate(header);
        }
    }
    if has_value {
        Ok(text.finish())
    } else {
        Err(Error::NoText)
    }
}

pub struct SpreadsheetCell {
    pub sheet: String,
    pub coordinate: String,
    pub raw: String,
    pub unit: Option<String>,
    pub missing: bool,
}

pub(crate) fn cells(package: &mut Package<'_>) -> Result<Vec<SpreadsheetCell>, Error> {
    let path = opc_main_part(package, MAIN_TYPE)?;
    let book = package.read(&path)?;
    let book = parse_xml(&book)?;
    let book = book.root_element();
    let (ns, office_rels) = match (book.tag_name().namespace(), book.tag_name().name()) {
        (Some(SHEET_NS), "workbook") => (SHEET_NS, OFFICE_RELS),
        (Some(STRICT_SHEET_NS), "workbook") => (STRICT_SHEET_NS, STRICT_OFFICE_RELS),
        _ => return Err(Error::InvalidDocument),
    };
    if child(book, ns, "externalReferences").is_some() {
        return Err(Error::UnsafePath);
    }
    let sheets = child(book, ns, "sheets").ok_or(Error::InvalidDocument)?;
    let rels = package.read(&relationships_path(&path))?;
    let rels = parse_xml(&rels)?;
    let rels = rels.root_element();
    if !rels.has_tag_name((RELS_NS, "Relationships")) {
        return Err(Error::InvalidDocument);
    }
    let mut by_id = HashMap::new();
    let mut strings_path = None;
    for link in rels.children().filter(|n| n.has_tag_name((RELS_NS, "Relationship"))) {
        let id = link.attribute("Id").ok_or(Error::InvalidDocument)?;
        if by_id.insert(id, link).is_some() {
            return Err(Error::InvalidDocument);
        }
        if is_relationship(link, office_rels, "externalLink") {
            return Err(Error::UnsafePath);
        }
        if is_relationship(link, office_rels, "sharedStrings") {
            if strings_path.is_some() {
                return Err(Error::InvalidDocument);
            }
            strings_path = Some(target(&path, link)?);
        }
    }
    let strings = if let Some(part) = strings_path {
        let bytes = package.read(&part)?;
        let xml = parse_xml(&bytes)?;
        let root = xml.root_element();
        if !root.has_tag_name((ns, "sst")) {
            return Err(Error::InvalidDocument);
        }
        Some(root.children().filter(|n| n.has_tag_name((ns, "si"))).map(|n| rich_text(n, ns)).collect::<Vec<_>>())
    } else {
        None
    };
    let mut cells = Vec::new();
    for (index, sheet) in sheets.children().filter(|n| n.has_tag_name((ns, "sheet"))).enumerate() {
        if index == MAX_SHEETS {
            return Err(Error::LimitExceeded);
        }
        let name = sheet.attribute("name").filter(|s| !s.trim().is_empty()).ok_or(Error::InvalidDocument)?;
        let id = sheet.attribute((office_rels, "id")).ok_or(Error::InvalidDocument)?;
        let link = *by_id.get(id).ok_or(Error::MissingPart)?;
        if !is_relationship(link, office_rels, "worksheet") {
            return Err(Error::UnsupportedPart);
        }
        let bytes = package.read(&target(&path, link)?)?;
        worksheet_cells(&bytes, ns, strings.as_deref(), name, &mut cells)?;
    }
    Ok(cells)
}

fn worksheet_cells(
    bytes: &[u8],
    ns: &str,
    strings: Option<&[String]>,
    sheet: &str,
    cells: &mut Vec<SpreadsheetCell>,
) -> Result<(), Error> {
    let xml = parse_xml(bytes)?;
    let root = xml.root_element();
    if !root.has_tag_name((ns, "worksheet")) {
        return Err(Error::InvalidDocument);
    }
    let data = child(root, ns, "sheetData").ok_or(Error::InvalidDocument)?;
    let mut last_row = 0;
    for row in data.children().filter(|n| n.has_tag_name((ns, "row"))) {
        let row_cells = row.children().filter(|n| n.has_tag_name((ns, "c")));
        let row_index = if let Some(index) = row.attribute("r") {
            number(index)?
        } else if let Some(reference) = row_cells.clone().find_map(|cell| cell.attribute("r")) {
            coordinates(reference)?.1
        } else {
            last_row + 1
        };
        if row_index <= last_row || row_index > MAX_ROW {
            return Err(Error::InvalidDocument);
        }
        last_row = row_index;
        let mut last_column = 0;
        for cell in row_cells {
            let (column, reference) = if let Some(reference) = cell.attribute("r") {
                let (column, cell_row) = coordinates(reference)?;
                if cell_row != row_index {
                    return Err(Error::InvalidDocument);
                }
                (column, reference.to_owned())
            } else {
                let column = last_column + 1;
                (column, format!("{}{row_index}", column_name(column)))
            };
            if column <= last_column || column > MAX_COLUMN {
                return Err(Error::InvalidDocument);
            }
            last_column = column;
            let raw = cell_value(cell, ns, strings)?.into_owned();
            let truly_empty = raw.trim().is_empty() && child(cell, ns, "f").is_none() && child(cell, ns, "is").is_none();
            cells.push(SpreadsheetCell {
                sheet: sheet.to_owned(),
                coordinate: reference,
                unit: if truly_empty { None } else { measurement_unit(raw.trim()) },
                missing: truly_empty,
                raw: if truly_empty { String::new() } else { raw },
            });
        }
    }
    Ok(())
}

pub(crate) fn column_name(mut column: usize) -> String {
    let mut letters = Vec::new();
    while column > 0 {
        column -= 1;
        letters.push(b'A' + (column % 26) as u8);
        column /= 26;
    }
    letters.reverse();
    String::from_utf8(letters).unwrap_or_default()
}

pub(crate) fn measurement_unit(raw: &str) -> Option<String> {
    let bytes = raw.as_bytes();
    let mut index = usize::from(matches!(bytes.first(), Some(b'+' | b'-')));
    let digits = index;
    while index < bytes.len() && bytes[index].is_ascii_digit() {
        index += 1;
    }
    if index == digits {
        return None;
    }
    if index < bytes.len() && bytes[index] == b'.' {
        index += 1;
        let fraction = index;
        while index < bytes.len() && bytes[index].is_ascii_digit() {
            index += 1;
        }
        if index == fraction {
            return None;
        }
    }
    let unit = raw[index..].trim();
    if unit.is_empty() || unit.chars().count() > 32 || unit.chars().any(char::is_whitespace) || unit.starts_with(|c: char| c.is_ascii_digit()) {
        None
    } else {
        Some(unit.to_owned())
    }
}

fn relationships_path(part: &str) -> String {
    match part.rsplit_once('/') {
        Some((dir, name)) => format!("{dir}/_rels/{name}.rels"),
        None => format!("_rels/{part}.rels"),
    }
}

fn is_relationship(link: Node<'_, '_>, ns: &str, kind: &str) -> bool {
    link.attribute("Type").and_then(|s| s.rsplit_once('/')) == Some((ns, kind))
}

fn target(base: &str, link: Node<'_, '_>) -> Result<String, Error> {
    if link.attribute("TargetMode").unwrap_or("Internal") != "Internal" {
        return Err(Error::UnsafePath);
    }
    resolve_opc_relationship(
        base,
        link.attribute("Target").ok_or(Error::InvalidDocument)?,
    )
}

fn child<'a, 'input>(node: Node<'a, 'input>, ns: &str, name: &str) -> Option<Node<'a, 'input>> {
    node.children().find(|n| n.has_tag_name((ns, name)))
}

fn write_worksheet(
    bytes: &[u8],
    ns: &str,
    strings: Option<&[String]>,
    text: &mut Text<'_>,
) -> Result<bool, Error> {
    let xml = parse_xml(bytes)?;
    let sheet = xml.root_element();
    if !sheet.has_tag_name((ns, "worksheet")) {
        return Err(Error::InvalidDocument);
    }
    let data = child(sheet, ns, "sheetData").ok_or(Error::InvalidDocument)?;
    let mut last_row = 0;
    let mut visible = false;
    for row in data.children().filter(|n| n.has_tag_name((ns, "row"))) {
        let cells = row.children().filter(|n| n.has_tag_name((ns, "c")));
        let row_index = if let Some(index) = row.attribute("r") {
            number(index)?
        } else if let Some(reference) = cells.clone().find_map(|cell| cell.attribute("r")) {
            coordinates(reference)?.1
        } else {
            last_row + 1
        };
        if row_index <= last_row || row_index > MAX_ROW {
            return Err(Error::InvalidDocument);
        }
        text.repeat("\n", row_index - last_row.max(1))?;
        last_row = row_index;
        let mut last_column = 0;
        for cell in cells {
            let column = if let Some(reference) = cell.attribute("r") {
                let (column, cell_row) = coordinates(reference)?;
                if cell_row != row_index {
                    return Err(Error::InvalidDocument);
                }
                column
            } else {
                last_column + 1
            };
            if column <= last_column || column > MAX_COLUMN {
                return Err(Error::InvalidDocument);
            }
            text.repeat("\t", column - last_column.max(1))?;
            last_column = column;
            let value = cell_value(cell, ns, strings)?;
            visible |= !value.trim().is_empty();
            text.append(&value)?;
        }
    }
    Ok(visible)
}

fn number(value: &str) -> Result<usize, Error> {
    if !value.bytes().all(|b| b.is_ascii_digit()) {
        return Err(Error::InvalidDocument);
    }
    value.parse().map_err(|_| Error::InvalidDocument)
}

fn coordinates(reference: &str) -> Result<(usize, usize), Error> {
    let letters = reference.bytes().take_while(u8::is_ascii_uppercase).count();
    if !(1..=3).contains(&letters) {
        return Err(Error::InvalidDocument);
    }
    let column = reference
        .bytes()
        .take(letters)
        .fold(0, |column, b| column * 26 + usize::from(b - b'A' + 1));
    Ok((column, number(&reference[letters..])?))
}

fn cell_value<'a>(
    cell: Node<'a, '_>,
    ns: &str,
    strings: Option<&'a [String]>,
) -> Result<Cow<'a, str>, Error> {
    let kind = cell.attribute("t").unwrap_or("n");
    if kind == "inlineStr" {
        return Ok(
            child(cell, ns, "is").map_or(Cow::Borrowed(""), |n| Cow::Owned(rich_text(n, ns)))
        );
    }
    // Only read the saved value. The formula element is not consulted.
    let saved = child(cell, ns, "v").and_then(|n| n.text()).unwrap_or("");
    if kind == "str" {
        return Ok(decode_xstring(saved));
    }
    let value = saved.trim();
    if value.is_empty() {
        return Ok(Cow::Borrowed(""));
    }
    let value = match kind {
        "n" | "d" | "e" => value,
        "b" => match value {
            "0" => "FALSE",
            "1" => "TRUE",
            _ => return Err(Error::InvalidDocument),
        },
        "s" => strings
            .ok_or(Error::MissingPart)?
            .get(number(value)?)
            .ok_or(Error::InvalidDocument)?,
        _ => return Err(Error::UnsupportedPart),
    };
    Ok(Cow::Borrowed(value))
}

fn rich_text(node: Node<'_, '_>, ns: &str) -> String {
    let mut text = String::new();
    for part in node.children() {
        let t = if part.has_tag_name((ns, "t")) {
            Some(part)
        } else if part.has_tag_name((ns, "r")) {
            child(part, ns, "t")
        } else {
            None
        };
        if let Some(t) = t {
            for value in t.children().filter(|n| n.is_text()).filter_map(|n| n.text()) {
                text.push_str(&decode_xstring(value));
            }
        }
    }
    text
}

// ST_Xstring represents UTF-16 units as _xHHHH_. Decode each text node once:
// the underscore produced by _x005F_ must not start another escape.
fn decode_xstring(text: &str) -> Cow<'_, str> {
    if !text.contains("_x") {
        return Cow::Borrowed(text);
    }
    let mut output = String::with_capacity(text.len());
    let mut remaining = text;
    while let Some(start) = remaining.find("_x") {
        output.push_str(&remaining[..start]);
        remaining = &remaining[start..];
        if let Some((ch, length)) = escaped_character(remaining) {
            output.push(ch);
            remaining = &remaining[length..];
        } else {
            output.push_str("_x");
            remaining = &remaining[2..];
        }
    }
    output.push_str(remaining);
    Cow::Owned(output)
}

fn escaped_character(text: &str) -> Option<(char, usize)> {
    fn unit(text: &str) -> Option<u16> {
        let digits = text.strip_prefix("_x")?.get(..5)?.strip_suffix('_')?;
        if !digits.bytes().all(|ch| ch.is_ascii_hexdigit()) {
            return None;
        }
        u16::from_str_radix(digits, 16).ok()
    }
    let first = u32::from(unit(text)?);
    if let Some(ch) = char::from_u32(first) {
        return Some((ch, 7));
    }
    let second = u32::from(unit(text.get(7..)?)?);
    if !(0xD800..=0xDBFF).contains(&first) || !(0xDC00..=0xDFFF).contains(&second) {
        return None;
    }
    let scalar = 0x10000 + ((first - 0xD800) << 10) + second - 0xDC00;
    char::from_u32(scalar).map(|ch| (ch, 14))
}

#[cfg(test)]
mod escape_tests {
    use super::*;

    #[test]
    fn escaped_text_is_decoded_once_per_rich_text_node() {
        let xml = format!(r#"<si xmlns="{SHEET_NS}"><r><t>_x00</t></r><r><t>0D_</t></r><r><t>_x000D__x005F_x000D__xD83E__xDDEA_</t></r></si>"#);
        let doc = parse_xml(xml.as_bytes()).unwrap();
        assert_eq!(rich_text(doc.root_element(), SHEET_NS), "_x000D_\r_x000D_🧪");
        assert_eq!(decode_xstring("_x0000_"), "\0");
        assert_eq!(decode_xstring("_xD800_/_xZZZZ_"), "_xD800_/_xZZZZ_");
    }
}
