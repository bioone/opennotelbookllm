use std::collections::HashMap;

use roxmltree::Node;

use crate::{
    Error,
    package::{Package, resolve_epub_href},
    xml::{parse_xhtml, parse_xml},
};

const CONTAINER: &str = "urn:oasis:names:tc:opendocument:xmlns:container";
const OPF: &str = "http://www.idpf.org/2007/opf";
const XHTML: &str = "http://www.w3.org/1999/xhtml";
const MAX_SPINE_ITEMS: usize = 4096;

pub(crate) fn extract(package: &mut Package<'_>) -> Result<String, Error> {
    if package.read("mimetype")? != b"application/epub+zip" {
        return Err(Error::InvalidDocument);
    }
    let container = package.read("META-INF/container.xml")?;
    let container = parse_xml(&container)?;
    let root = container.root_element();
    if !root.has_tag_name((CONTAINER, "container")) {
        return Err(Error::InvalidDocument);
    }
    let full_path = children(root, CONTAINER, "rootfiles")
        .flat_map(|files| children(files, CONTAINER, "rootfile"))
        .find(|file| file.attribute("media-type") == Some("application/oebps-package+xml"))
        .and_then(|file| file.attribute("full-path"))
        .ok_or(Error::InvalidDocument)?;
    let opf_path = resolve_epub_href("", full_path)?;
    let manifest_file = package.read(&opf_path)?;
    let manifest_file = parse_xml(&manifest_file)?;
    let root = manifest_file.root_element();
    if !root.has_tag_name((OPF, "package")) {
        return Err(Error::InvalidDocument);
    }
    let manifest = children(root, OPF, "manifest")
        .next()
        .ok_or(Error::InvalidDocument)?;
    let spine = children(root, OPF, "spine")
        .next()
        .ok_or(Error::InvalidDocument)?;

    let mut by_id = HashMap::new();
    for item in children(manifest, OPF, "item") {
        let id = item.attribute("id").ok_or(Error::InvalidDocument)?;
        if by_id.insert(id, item).is_some() {
            return Err(Error::InvalidDocument);
        }
    }
    let mut output = String::new();
    let mut refs = children(spine, OPF, "itemref").peekable();
    if refs.peek().is_none() {
        return Err(Error::InvalidDocument);
    }
    for (index, reference) in refs.enumerate() {
        if index == MAX_SPINE_ITEMS {
            return Err(Error::LimitExceeded);
        }
        let id = reference.attribute("idref").ok_or(Error::InvalidDocument)?;
        let item = by_id.get(id).ok_or(Error::InvalidDocument)?;
        if item.attribute("media-type") != Some("application/xhtml+xml") {
            return Err(Error::UnsupportedPart);
        }
        let href = item.attribute("href").ok_or(Error::InvalidDocument)?;
        let contents = package.read(&resolve_epub_href(&opf_path, href)?)?;
        let text = chapter_text(&contents)?;
        if !text.is_empty() {
            if !output.is_empty() {
                output.push_str("\n\n");
            }
            output.push_str(&text);
        }
    }
    Ok(output)
}

fn children<'a, 'xml>(
    node: Node<'a, 'xml>,
    ns: &'static str,
    tag: &'static str,
) -> impl Iterator<Item = Node<'a, 'xml>> {
    node.children()
        .filter(move |node| node.has_tag_name((ns, tag)))
}

fn chapter_text(bytes: &[u8]) -> Result<String, Error> {
    let doc = parse_xhtml(bytes)?;
    let root = doc.root_element();
    if !root.has_tag_name((XHTML, "html")) {
        return Err(Error::InvalidDocument);
    }
    let body = children(root, XHTML, "body")
        .next()
        .ok_or(Error::InvalidDocument)?;
    Ok(render_body(body))
}

#[derive(Clone, Copy, Default, PartialEq, Eq, PartialOrd, Ord)]
enum Break {
    #[default]
    None,
    Space,
    Line,
    Paragraph,
}

#[derive(Default)]
struct Text {
    output: String,
    pending: Break,
}

impl Text {
    fn separate(&mut self, boundary: Break) {
        self.pending = self.pending.max(boundary);
    }

    fn push(&mut self, segment: &str) {
        for ch in segment.chars() {
            if matches!(ch, ' ' | '\t' | '\n' | '\r' | '\x0c') {
                self.separate(Break::Space);
                continue;
            }
            if !self.output.is_empty() {
                self.output.push_str(match self.pending {
                    Break::None => "",
                    Break::Space => " ",
                    Break::Line => "\n",
                    Break::Paragraph => "\n\n",
                });
            }
            self.pending = Break::None;
            self.output.push(ch);
        }
    }
}

fn boundary(node: Node<'_, '_>) -> Break {
    if node.tag_name().namespace() != Some(XHTML) {
        return Break::None;
    }
    match node.tag_name().name() {
        "br" | "li" | "dt" | "dd" | "tr" => Break::Line,
        "td" | "th" => Break::Space,
        "p" | "h1" | "h2" | "h3" | "h4" | "h5" | "h6" | "div" | "blockquote" | "pre"
        | "section" | "article" | "aside" | "header" | "footer" | "nav" | "ol" | "ul" | "dl"
        | "table" | "figure" | "figcaption" | "hr" => Break::Paragraph,
        _ => Break::None,
    }
}

fn render_body(body: Node<'_, '_>) -> String {
    let mut text = Text::default();
    let mut node = body;
    // Walk enter/exit edges without recursion. Skipping a subtree does not
    // visit its descendants, even in deeply nested untrusted XHTML.
    loop {
        let skip = node.is_element()
            && (node.tag_name().namespace() != Some(XHTML)
                || node.has_attribute("hidden")
                || matches!(node.tag_name().name(), "script" | "style" | "template"));
        if !skip {
            text.separate(boundary(node));
            if let Some(segment) = node.text().filter(|_| node.is_text()) {
                text.push(segment);
            }
            if let Some(child) = node.first_child() {
                node = child;
                continue;
            }
        }
        if !skip {
            text.separate(boundary(node));
        }
        loop {
            if node == body {
                return text.output;
            }
            if let Some(sibling) = node.next_sibling() {
                node = sibling;
                break;
            }
            let Some(parent) = node.parent() else {
                return text.output;
            };
            node = parent;
            text.separate(boundary(node));
        }
    }
}
