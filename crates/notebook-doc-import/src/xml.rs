use quick_xml::{Reader, events::Event};
use roxmltree::{Document, ParsingOptions};

use crate::Error;

const MAX_DEPTH: usize = 128;
const MAX_ATTRIBUTES_PER_ELEMENT: usize = 128;
const MAX_ATTRIBUTES: usize = 250_000;
const MAX_NAMESPACES: usize = 256;
const MAX_NODES: u32 = 250_000;

pub(crate) fn parse_xml(bytes: &[u8]) -> Result<Document<'_>, Error> {
    parse(bytes, false)
}

pub(crate) fn parse_xhtml(bytes: &[u8]) -> Result<Document<'_>, Error> {
    parse(bytes, true)
}

fn parse(bytes: &[u8], xhtml: bool) -> Result<Document<'_>, Error> {
    let xml = std::str::from_utf8(bytes).map_err(|_| Error::InvalidXml)?;
    let allow_dtd = preflight(xml, xhtml)?;
    Document::parse_with_options(
        xml,
        ParsingOptions {
            allow_dtd,
            nodes_limit: MAX_NODES,
            entity_resolver: None,
        },
    )
    .map_err(|err| match err {
        roxmltree::Error::NodesLimitReached => Error::LimitExceeded,
        _ => Error::InvalidXml,
    })
}

// Bound work before the DOM parser builds namespace and attribute tables.
// This reader performs no entity resolution. Only standalone XHTML DOCTYPEs
// without an internal subset are allowed; the DOM has no external resolver.
fn preflight(xml: &str, xhtml: bool) -> Result<bool, Error> {
    let mut reader = Reader::from_str(xml);
    let mut depth = 0usize;
    let mut attributes = 0;
    let mut namespaces = 0;
    let mut allow_dtd = false;
    loop {
        let event = reader.read_event().map_err(|_| Error::InvalidXml)?;
        let opens_element = matches!(event, Event::Start(_));
        match event {
            Event::Start(tag) | Event::Empty(tag) => {
                if depth == MAX_DEPTH {
                    return Err(Error::LimitExceeded);
                }
                for (i, attribute) in tag.attributes().with_checks(false).enumerate() {
                    if i == MAX_ATTRIBUTES_PER_ELEMENT || attributes == MAX_ATTRIBUTES {
                        return Err(Error::LimitExceeded);
                    }
                    let attribute = attribute.map_err(|_| Error::InvalidXml)?;
                    attributes += 1;
                    if attribute.key.as_namespace_binding().is_some() {
                        namespaces += 1;
                        if namespaces > MAX_NAMESPACES {
                            return Err(Error::LimitExceeded);
                        }
                    }
                }
                depth += usize::from(opens_element);
            }
            Event::End(_) => depth = depth.checked_sub(1).ok_or(Error::InvalidXml)?,
            Event::DocType(declaration) => {
                if !xhtml || allow_dtd || declaration.as_ref().contains('[') {
                    return Err(Error::InvalidXml);
                }
                allow_dtd = true;
            }
            Event::Eof => return Ok(allow_dtd),
            _ => (),
        }
    }
}
