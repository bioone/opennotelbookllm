use std::borrow::Cow;

use ego_tree::iter::Edge;
use encoding_rs::{Encoding, UTF_8, UTF_16BE, UTF_16LE};
use scraper::{Html, Node, Selector};

use crate::{Error, text::TextBudget};

pub(crate) fn extract(bytes: &[u8]) -> Result<String, Error> {
    // The HTML5 tree is more memory-intensive than the input bytes. Bound it
    // before parsing, independently of the import file size and output limit.
    if bytes.len() > 2 * 1024 * 1024 {
        return Err(Error::LimitExceeded);
    }
    let input = decode(bytes)?;
    let html = Html::parse_document(&input);
    let selector = Selector::parse("body").expect("static selector");
    let body = html.select(&selector).next().ok_or(Error::NoText)?;
    let budget = TextBudget::default();
    let mut out = budget.buffer();
    let mut ignored = None;
    let mut separator = "";
    let mut cells = Vec::new();
    for edge in body.traverse() {
        let node = match edge {
            Edge::Open(node) | Edge::Close(node) => node,
        };
        if let Some(id) = ignored {
            if matches!(edge, Edge::Close(_)) && node.id() == id {
                ignored = None;
            }
            continue;
        }
        match (edge, node.value()) {
            (Edge::Open(_), Node::Element(element)) => {
                let name = element.name();
                if element.name.ns.as_ref() != "http://www.w3.org/1999/xhtml"
                    || element.attr("hidden").is_some()
                    || matches!(
                        name,
                        "script"
                            | "style"
                            | "template"
                            | "iframe"
                            | "object"
                            | "noscript"
                            | "select"
                            | "textarea"
                    )
                {
                    ignored = Some(node.id());
                } else if is_block(name) || name == "br" {
                    separator = block_separator(&cells, out.len(), separator);
                } else if matches!(name, "td" | "th") {
                    // A table cell is separated by a tab even when it is blank.
                    if node
                        .prev_siblings()
                        .find_map(|n| n.value().as_element())
                        .is_some_and(|el| matches!(el.name(), "td" | "th"))
                    {
                        if separator == "\n" && out.len() > 0 {
                            out.append(separator)?;
                        }
                        out.append("\t")?;
                        separator = "";
                    }
                    cells.push(out.len());
                }
            }
            (Edge::Close(_), Node::Element(element)) => {
                if matches!(element.name(), "td" | "th") {
                    cells.pop();
                } else if is_block(element.name()) {
                    separator = block_separator(&cells, out.len(), separator);
                }
            }
            (Edge::Open(_), Node::Text(text)) => {
                for piece in text.split_inclusive(|c: char| c.is_ascii_whitespace()) {
                    let word = piece.trim_end_matches(|c: char| c.is_ascii_whitespace());
                    if !word.is_empty() {
                        if out.len() > 0 {
                            out.append(separator)?;
                        }
                        out.append(word)?;
                        separator = "";
                    }
                    if word.len() != piece.len() && separator.is_empty() {
                        separator = " ";
                    }
                }
            }
            _ => {}
        }
    }
    Ok(out.finish().trim_matches([' ', '\n', '\r']).to_owned())
}

fn block_separator(cells: &[usize], written: usize, pending: &'static str) -> &'static str {
    match cells.last() {
        Some(start) if *start == written => pending,
        Some(_) => " ",
        None => "\n",
    }
}

fn decode(bytes: &[u8]) -> Result<Cow<'_, str>, Error> {
    let (encoding, content) = if let Some((encoding, bom)) = Encoding::for_bom(bytes) {
        (encoding, &bytes[bom..])
    } else {
        // Only accept an early head declaration; never guess an undeclared
        // legacy encoding or let a declaration in a script/comment take effect.
        let prefix = String::from_utf8_lossy(&bytes[..bytes.len().min(1024)]);
        let probe = Html::parse_document(&prefix);
        let selector = Selector::parse("head meta").expect("static selector");
        let encoding = probe.select(&selector).find_map(|meta| {
            let label = meta.attr("charset").or_else(|| {
                let method = meta.attr("http-equiv")?;
                if !method.eq_ignore_ascii_case("content-type") {
                    return None;
                }
                meta.attr("content")?.split(';').skip(1).find_map(|param| {
                    let (name, label) = param.split_once('=')?;
                    name.trim()
                        .eq_ignore_ascii_case("charset")
                        .then_some(label.trim().trim_matches(['\'', '"']))
                })
            })?;
            Encoding::for_label_no_replacement(label.as_bytes()).map(|encoding| {
                if encoding == UTF_16LE || encoding == UTF_16BE {
                    UTF_8
                } else {
                    encoding
                }
            })
        });
        (encoding.unwrap_or(UTF_8), bytes)
    };
    encoding
        .decode_without_bom_handling_and_without_replacement(content)
        .ok_or(Error::InvalidEncoding)
}

fn is_block(name: &str) -> bool {
    matches!(
        name,
        "address"
            | "article"
            | "aside"
            | "blockquote"
            | "div"
            | "dl"
            | "dt"
            | "dd"
            | "figcaption"
            | "figure"
            | "footer"
            | "h1"
            | "h2"
            | "h3"
            | "h4"
            | "h5"
            | "h6"
            | "header"
            | "hr"
            | "li"
            | "main"
            | "nav"
            | "ol"
            | "p"
            | "pre"
            | "section"
            | "table"
            | "tr"
            | "ul"
    )
}
