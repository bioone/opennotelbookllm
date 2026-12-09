//! Extract text from in-memory document packages without filesystem or network access.

#![forbid(unsafe_code)]

mod delimited;
mod epub;
mod html;
mod legacy;
mod opendocument;
mod package;
mod pptx;
mod text;
mod xlsx;
mod xml;

use xml::parse_xml;

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub enum Format {
    Csv,
    Docx,
    Epub,
    Xlsx,
    Odt,
    Ods,
    Odp,
    Html,
    Doc,
    Ppt,
    Pptx,
    Tsv,
    Xls,
}

impl Format {
    pub const EXTENSIONS: &[&str] = &[
        "doc", "docx", "ppt", "pptx", "xls", "xlsx", "csv", "tsv", "odt", "ods", "odp", "epub",
        "html", "htm",
    ];

    pub fn from_extension(extension: &str) -> Option<Self> {
        match extension {
            "csv" => Some(Self::Csv),
            "doc" => Some(Self::Doc),
            "docx" => Some(Self::Docx),
            "ppt" => Some(Self::Ppt),
            "pptx" => Some(Self::Pptx),
            "tsv" => Some(Self::Tsv),
            "xls" => Some(Self::Xls),
            "epub" => Some(Self::Epub),
            "xlsx" => Some(Self::Xlsx),
            "odt" => Some(Self::Odt),
            "ods" => Some(Self::Ods),
            "odp" => Some(Self::Odp),
            "html" | "htm" => Some(Self::Html),
            _ => None,
        }
    }
}

/// Extract the document's text from its original bytes.
pub fn extract(format: Format, bytes: &[u8]) -> Result<String, Error> {
    let text = match format {
        Format::Csv | Format::Tsv => delimited::extract(format, bytes).map(|(content, _)| content),
        Format::Html => html::extract(bytes),
        Format::Doc => legacy::extract(office_oxide::DocumentFormat::Doc, bytes),
        Format::Ppt => legacy::extract(office_oxide::DocumentFormat::Ppt, bytes),
        Format::Pptx => pptx::extract(&mut package::Package::open(bytes)?),
        Format::Xls => legacy::extract(office_oxide::DocumentFormat::Xls, bytes),
        Format::Docx => extract_docx(&mut package::Package::open(bytes)?),
        Format::Epub => extract_epub(bytes).map(|(content, _)| content),
        Format::Xlsx => xlsx::extract(&mut package::Package::open(bytes)?),
        Format::Odt | Format::Ods | Format::Odp => {
            opendocument::extract(format, &mut package::Package::open(bytes)?)
        }
    }?;
    if text.trim().is_empty() {
        return Err(Error::NoText);
    }
    Ok(text)
}

pub use epub::EpubChapter;

/// Extract an EPUB's reading-order text and chapter spans from its original bytes.
pub fn extract_epub(bytes: &[u8]) -> Result<(String, Vec<EpubChapter>), Error> {
    epub::extract(&mut package::Package::open(bytes)?)
}

pub use xlsx::SpreadsheetCell;

/// Cells from an XLSX package: sheet, coordinate, saved text, trailing unit, and
/// whether the cell element itself is empty. A formula without a saved value is
/// not treated as empty.
pub fn extract_spreadsheet(bytes: &[u8]) -> Result<Vec<xlsx::SpreadsheetCell>, Error> {
    xlsx::cells(&mut package::Package::open(bytes)?)
}

/// Extract searchable text and cell values from a structured table format.
pub fn extract_table(
    format: Format,
    bytes: &[u8],
) -> Result<(String, Vec<SpreadsheetCell>), Error> {
    match format {
        Format::Csv | Format::Tsv => delimited::extract(format, bytes),
        Format::Xlsx => {
            let content = extract(format, bytes)?;
            let cells = match extract_spreadsheet(bytes) {
                Ok(cells) => cells,
                Err(Error::NoText) => Vec::new(),
                Err(error) => return Err(error),
            };
            Ok((content, cells))
        }
        _ => Err(Error::UnsupportedPart),
    }
}

/// Stable error categories with messages that do not include document data.
#[derive(Debug, Eq, PartialEq, thiserror::Error)]
#[non_exhaustive]
pub enum Error {
    #[error("Invalid or damaged ZIP archive")]
    InvalidArchive,
    #[error("A required document part is missing")]
    MissingPart,
    #[error("Unsupported document part (type, link, encryption, or compression)")]
    UnsupportedPart,
    #[error("Protected document text cannot be extracted")]
    ProtectedDocument,
    #[error("Document extraction limit exceeded")]
    LimitExceeded,
    #[error("Invalid or unsupported document XML")]
    InvalidXml,
    #[error("Invalid document structure")]
    InvalidDocument,
    #[error("Document reference is not a safe package path")]
    UnsafePath,
    #[error("Document contains no extractable text")]
    NoText,
    #[error("Document uses an invalid or unrecognized text encoding")]
    InvalidEncoding,
}

const WORD_NS: &str = "http://schemas.openxmlformats.org/wordprocessingml/2006/main";
const STRICT_WORD_NS: &str = "http://purl.oclc.org/ooxml/wordprocessingml/main";
const RELS_NS: &str = "http://schemas.openxmlformats.org/package/2006/relationships";
const MAIN_REL: &str =
    "http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument";
const STRICT_MAIN_REL: &str =
    "http://purl.oclc.org/ooxml/officeDocument/relationships/officeDocument";
const TYPES_NS: &str = "http://schemas.openxmlformats.org/package/2006/content-types";
const DOCX_MAIN: &str =
    "application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml";

fn opc_main_part(
    package: &mut package::Package<'_>,
    expected_content_type: &str,
) -> Result<String, Error> {
    let rels = package.read("_rels/.rels")?;
    let rels = parse_xml(&rels)?;
    let root = rels.root_element();
    if !root.has_tag_name((RELS_NS, "Relationships")) {
        return Err(Error::InvalidDocument);
    }
    let mut links = root.children().filter(|node| {
        node.has_tag_name((RELS_NS, "Relationship"))
            && matches!(node.attribute("Type"), Some(MAIN_REL | STRICT_MAIN_REL))
    });
    let link = links.next().ok_or(Error::InvalidDocument)?;
    if links.next().is_some() {
        return Err(Error::InvalidDocument);
    }
    if link.attribute("TargetMode").unwrap_or("Internal") != "Internal" {
        return Err(Error::UnsafePath);
    }
    let target = link.attribute("Target").ok_or(Error::InvalidDocument)?;
    let part = package::resolve_opc_target(target)?;

    let types = package.read("[Content_Types].xml")?;
    let types = parse_xml(&types)?;
    let root = types.root_element();
    if !root.has_tag_name((TYPES_NS, "Types")) {
        return Err(Error::InvalidDocument);
    }
    let mut overrides = root.children().filter_map(|node| {
        if !node.has_tag_name((TYPES_NS, "Override")) {
            return None;
        }
        let name = node
            .attribute("PartName")
            .filter(|name| name.starts_with('/'))?;
        package::resolve_opc_target(name)
            .ok()
            .filter(|name| name == &part)?;
        Some(node)
    });
    let content_type = if let Some(node) = overrides.next() {
        if overrides.next().is_some() {
            return Err(Error::InvalidDocument);
        }
        node.attribute("ContentType")
    } else {
        let filename = part.rsplit('/').next().unwrap_or(&part);
        let (_, extension) = filename.rsplit_once('.').ok_or(Error::InvalidDocument)?;
        let mut defaults = root.children().filter(|node| {
            node.has_tag_name((TYPES_NS, "Default"))
                && node
                    .attribute("Extension")
                    .is_some_and(|ext| ext.eq_ignore_ascii_case(extension))
        });
        let default = defaults.next().ok_or(Error::InvalidDocument)?;
        if defaults.next().is_some() {
            return Err(Error::InvalidDocument);
        }
        default.attribute("ContentType")
    };
    if content_type != Some(expected_content_type) {
        return Err(Error::InvalidDocument);
    }
    Ok(part)
}

fn extract_docx(package: &mut package::Package<'_>) -> Result<String, Error> {
    let path = opc_main_part(package, DOCX_MAIN)?;
    let part = package.read(&path)?;
    let xml = parse_xml(&part)?;
    let root = xml.root_element();
    let ns = match (root.tag_name().namespace(), root.tag_name().name()) {
        (Some(ns @ (WORD_NS | STRICT_WORD_NS)), "document") => ns,
        _ => return Err(Error::InvalidDocument),
    };
    let body = root
        .children()
        .find(|node| node.has_tag_name((ns, "body")))
        .ok_or(Error::InvalidDocument)?;
    let mut output = String::new();
    for block in body.children() {
        let text = if block.has_tag_name((ns, "p")) {
            paragraph_text(block, ns)
        } else if block.has_tag_name((ns, "tbl")) {
            table_text(block, ns)
        } else {
            continue;
        };
        if !text.trim().is_empty() {
            if !output.is_empty() {
                output.push_str("\n\n");
            }
            output.push_str(&text);
        }
    }
    Ok(output)
}

fn paragraph_text(paragraph: roxmltree::Node<'_, '_>, ns: &str) -> String {
    let mut text = String::new();
    for node in paragraph.descendants().filter(|node| {
        node.tag_name().namespace() == Some(ns)
            && node
                .parent()
                .is_some_and(|parent| parent.has_tag_name((ns, "r")))
    }) {
        match node.tag_name().name() {
            "t" => {
                for child in node
                    .children()
                    .filter(|node| node.is_text())
                    .filter_map(|node| node.text())
                {
                    text.push_str(child);
                }
            }
            "tab" => text.push('\t'),
            "br" | "cr" => text.push('\n'),
            _ => (),
        }
    }
    text.truncate(text.trim_end().len());
    let leading = text.len() - text.trim_start().len();
    text.drain(..leading);
    text
}

fn table_text(table: roxmltree::Node<'_, '_>, ns: &str) -> String {
    let mut text = String::new();
    for (row_index, row) in table
        .children()
        .filter(|node| node.has_tag_name((ns, "tr")))
        .enumerate()
    {
        if row_index != 0 {
            text.push('\n');
        }
        for (cell_index, cell) in row
            .children()
            .filter(|node| node.has_tag_name((ns, "tc")))
            .enumerate()
        {
            if cell_index != 0 {
                text.push('\t');
            }
            let mut has_text = false;
            for paragraph in cell.children().filter(|node| node.has_tag_name((ns, "p"))) {
                let paragraph = paragraph_text(paragraph, ns);
                if !paragraph.is_empty() {
                    if has_text {
                        text.push(' ');
                    }
                    text.push_str(&paragraph);
                    has_text = true;
                }
            }
        }
    }
    text
}
