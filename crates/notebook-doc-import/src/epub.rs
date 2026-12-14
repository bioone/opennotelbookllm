use std::collections::HashMap;

use roxmltree::Node;

use crate::{
    Error,
    package::{Package, resolve_epub_href, resolve_epub_toc_href},
    xml::{parse_xhtml, parse_xml},
};

const CONTAINER: &str = "urn:oasis:names:tc:opendocument:xmlns:container";
const OPF: &str = "http://www.idpf.org/2007/opf";
const XHTML: &str = "http://www.w3.org/1999/xhtml";
const EPUB: &str = "http://www.idpf.org/2007/ops";
const NCX: &str = "http://www.daisy.org/z3986/2005/ncx/";
const XMLENC: &str = "http://www.w3.org/2001/04/xmlenc#";
const XML_ID: &str = "http://www.w3.org/XML/1998/namespace";
const MAX_SPINE_ITEMS: usize = 4096;
/// The core stores at most this many chapters for one parse.
const MAX_CHAPTERS: usize = 4096;
const MAX_TITLE_CHARS: usize = 200;
/// Font obfuscation is the only encryption an EPUB may carry and still be
/// readable. Anything else protects the content.
const OBFUSCATION: [&str; 2] = [
    "http://www.idpf.org/2008/embedding",
    "http://ns.adobe.com/pdf/enc#RC",
];
/// The title of the text a publication carries in front of its first
/// directory entry.
const FRONT_MATTER: &str = "正文之前";

/// One chapter of the flattened text. Offsets count Unicode scalars, the way
/// the core counts positions, and the chapters cover the text in order with no
/// gap and no overlap.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct EpubChapter {
    pub ordinal: u32,
    pub title: String,
    pub start_char: usize,
    pub end_char: usize,
}

pub(crate) fn extract(package: &mut Package<'_>) -> Result<(String, Vec<EpubChapter>), Error> {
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

    let items: Vec<Node<'_, '_>> = children(manifest, OPF, "item").collect();
    let mut by_id = HashMap::new();
    for item in &items {
        let id = item.attribute("id").ok_or(Error::InvalidDocument)?;
        if by_id.insert(id, item).is_some() {
            return Err(Error::InvalidDocument);
        }
    }
    let mut refs = children(spine, OPF, "itemref").peekable();
    if refs.peek().is_none() {
        return Err(Error::InvalidDocument);
    }
    if !content_is_readable(package)? {
        return Err(Error::ProtectedDocument);
    }
    // The directory names the chapters. It is read before the chapters, so
    // each chapter is parsed once with the anchors the directory asks for.
    let targets = toc(package, &items, &opf_path)?;
    // Only allocate and resolve the anchors belonging to this spine document.
    // A long book with one file per chapter should not scan the full TOC once
    // per spine entry or allocate one position for every unrelated fragment.
    let mut by_path: HashMap<&str, Vec<usize>> = HashMap::new();
    for (index, target) in targets.iter().enumerate() {
        by_path.entry(&target.path).or_default().push(index);
    }

    let mut output = String::new();
    let mut length = 0usize;
    // Where each directory entry landed: a position and the entry it belongs to.
    let mut starts: Vec<(usize, Option<usize>)> = Vec::new();
    // The title of each spine document, at the position where its text begins.
    let mut doc_titles: Vec<(usize, Option<String>)> = Vec::new();
    for (index, reference) in refs.enumerate() {
        if index == MAX_SPINE_ITEMS {
            return Err(Error::LimitExceeded);
        }
        let id = reference.attribute("idref").ok_or(Error::InvalidDocument)?;
        let item = by_id.get(id).ok_or(Error::InvalidDocument)?;
        if item.attribute("media-type") != Some("application/xhtml+xml") {
            return Err(Error::UnsupportedPart);
        }
        let path = resolve_epub_href(&opf_path, item.attribute("href").ok_or(Error::InvalidDocument)?)?;
        let contents = package.read(&path)?;
        let indices = by_path.get(path.as_str()).map(Vec::as_slice).unwrap_or_default();
        let mut wanted: HashMap<&str, Vec<usize>> = HashMap::new();
        for (local, &index) in indices.iter().enumerate() {
            if let Some(fragment) = targets[index].fragment.as_deref() {
                wanted.entry(fragment).or_default().push(local);
            }
        }
        let (text, anchors, title) = chapter_text(&contents, &wanted, indices.len())?;
        if text.is_empty() {
            continue;
        }
        // Two line breaks separate one document's text from the next one's.
        let start = length + 2 * usize::from(!output.is_empty());
        doc_titles.push((start, title));
        // A document placed twice in the spine is one document. Its second
        // copy continues the chapter that is already open.
        starts.extend(indices.iter().copied()
            .filter(|&index| targets[index].fragment.is_none())
            .map(|index| (start, Some(index))));
        starts.extend(anchors.into_iter().filter_map(|(local, position)| Some((start + position?, Some(indices[local])))));
        by_path.remove(path.as_str());
        if !output.is_empty() {
            output.push_str("\n\n");
            length += 2;
        }
        output.push_str(&text);
        length += text.chars().count();
    }
    // A directory that names nothing readable leaves the spine to speak for
    // itself: every document that carries text is one chapter.
    if starts.is_empty() {
        starts = doc_titles.iter().map(|(start, _)| (*start, None)).collect();
    }
    Ok((output, chapters(length, starts, &doc_titles, &targets)?))
}

/// Whether the publication encrypts anything beyond obfuscated fonts.
fn content_is_readable(package: &mut Package<'_>) -> Result<bool, Error> {
    let encryption = match package.read("META-INF/encryption.xml") {
        Ok(bytes) => bytes,
        Err(Error::MissingPart) => return Ok(true),
        Err(error) => return Err(error),
    };
    // A list of encrypted parts that cannot be read says nothing reassuring
    // about the parts, so it is treated as protection rather than ignored.
    let Ok(document) = parse_xml(&encryption) else {
        return Ok(false);
    };
    let root = document.root_element();
    // The publication's own list, in the package namespace, holding one
    // encrypted part per entry.
    if !root.has_tag_name((CONTAINER, "encryption")) {
        return Ok(false);
    }
    for data in root.children().filter(|node| node.has_tag_name((XMLENC, "EncryptedData"))) {
        let method = data
            .children()
            .find(|node| node.has_tag_name((XMLENC, "EncryptionMethod")))
            .and_then(|node| node.attribute("Algorithm"));
        if !method.is_some_and(|algorithm| OBFUSCATION.contains(&algorithm)) {
            return Ok(false);
        }
    }
    Ok(true)
}

/// A place the directory points at.
struct Target {
    title: Option<String>,
    path: String,
    fragment: Option<String>,
}

fn toc(
    package: &mut Package<'_>,
    items: &[Node<'_, '_>],
    opf_path: &str,
) -> Result<Vec<Target>, Error> {
    let path_of = |item: Node<'_, '_>| {
        resolve_epub_href(opf_path, item.attribute("href").ok_or(Error::InvalidDocument)?)
    };
    let nav = items.iter().copied().find(|item| {
        item.attribute("media-type") == Some("application/xhtml+xml")
            && item
                .attribute("properties")
                .is_some_and(|value| value.split_whitespace().any(|value| value == "nav"))
    });
    // An entry that cannot be resolved names no chapter. Nothing is read from
    // such an entry, so leaving it out costs a boundary and nothing else.
    let links: Vec<(String, (String, Option<String>))> = if let Some(nav) = nav {
        let path = path_of(nav)?;
        let bytes = package.read(&path)?;
        let Ok(document) = parse_xhtml(&bytes) else {
            return Ok(Vec::new());
        };
        let root = document.root_element();
        let toc = root.descendants().find(|node| {
            node.has_tag_name((XHTML, "nav"))
                && node
                    .attribute((EPUB, "type"))
                    .is_some_and(|value| value.split_whitespace().any(|value| value == "toc"))
        });
        let Some(nav) = toc.or_else(|| root.descendants().find(|node| node.has_tag_name((XHTML, "nav")))) else {
            return Ok(Vec::new());
        };
        nav_links(nav)
            .filter_map(|(label, href)| Some((label, resolve_epub_toc_href(&path, &href).ok()?)))
            .take(MAX_CHAPTERS + 1)
            .collect()
    } else if let Some(ncx) = items
        .iter()
        .copied()
        .find(|item| item.attribute("media-type") == Some("application/x-dtbncx+xml"))
    {
        let path = path_of(ncx)?;
        let bytes = package.read(&path)?;
        let Ok(document) = parse_xml(&bytes) else {
            return Ok(Vec::new());
        };
        let root = document.root_element();
        if !root.has_tag_name((NCX, "ncx")) {
            return Ok(Vec::new());
        }
        root.children()
            .find(|node| node.has_tag_name((NCX, "navMap")))
            .into_iter()
            .flat_map(|map| map.descendants())
            .filter(|node| node.has_tag_name((NCX, "navPoint")))
            .filter_map(|point| {
                let label = point
                    .children()
                    .find(|node| node.has_tag_name((NCX, "navLabel")))
                    .and_then(|label| label.children().find(|node| node.has_tag_name((NCX, "text"))))?;
                let source = point
                    .children()
                    .find(|node| node.has_tag_name((NCX, "content")))
                    .and_then(|content| content.attribute("src"))?;
                Some((text_content(label), resolve_epub_toc_href(&path, source).ok()?))
            })
            .take(MAX_CHAPTERS + 1)
            .collect()
    } else {
        Vec::new()
    };
    if links.len() > MAX_CHAPTERS {
        return Err(Error::LimitExceeded);
    }
    Ok(links
        .into_iter()
        .map(|(label, (path, fragment))| Target { title: clean_title(&label), path, fragment })
        .collect())
}

/// Visit nested lists in document order. The label comes from the direct
/// link of each list item, never from the concatenated text of its children.
fn nav_links<'a, 'xml>(nav: Node<'a, 'xml>) -> impl Iterator<Item = (String, String)> {
    nav.children()
        .find(|node| node.has_tag_name((XHTML, "ol")))
        .into_iter()
        .flat_map(|list| list.descendants())
        .filter(|node| node.has_tag_name((XHTML, "li")))
        .filter_map(|item| {
            let link = item
                .children()
                .find(|node| node.has_tag_name((XHTML, "a")) && node.attribute("href").is_some())?;
            Some((text_content(link), link.attribute("href")?.to_owned()))
        })
}

fn children<'a, 'xml>(
    node: Node<'a, 'xml>,
    ns: &'static str,
    tag: &'static str,
) -> impl Iterator<Item = Node<'a, 'xml>> {
    node.children()
        .filter(move |node| node.has_tag_name((ns, tag)))
}

fn text_content(node: Node<'_, '_>) -> String {
    let mut text = String::new();
    for node in node.descendants() {
        if node.is_text() {
            text.push_str(node.text().unwrap_or_default());
        }
    }
    text
}

/// A usable chapter title: one line, no control characters, bounded in length.
fn clean_title(raw: &str) -> Option<String> {
    let mut title = String::new();
    let mut space = false;
    for ch in raw.chars() {
        if ch.is_whitespace() {
            space = !title.is_empty();
            continue;
        }
        if ch.is_control() {
            continue;
        }
        if space {
            title.push(' ');
            space = false;
        }
        title.push(ch);
        if title.chars().count() >= MAX_TITLE_CHARS {
            break;
        }
    }
    (!title.is_empty()).then_some(title)
}

/// The document's own name for itself: its first heading, or its title.
fn document_title(root: Node<'_, '_>) -> Option<String> {
    // The first heading in reading order, wherever the document nests it.
    let heading = root.descendants().find(|node| {
        node.is_element()
            && node.tag_name().namespace() == Some(XHTML)
            && matches!(
                node.tag_name().name(),
                "h1" | "h2" | "h3" | "h4" | "h5" | "h6"
            )
    });
    let title = children(root, XHTML, "head")
        .find_map(|head| children(head, XHTML, "title").next());
    heading.or(title).map(text_content).and_then(|title| clean_title(&title))
}

fn chapter_text(
    bytes: &[u8],
    wanted: &HashMap<&str, Vec<usize>>,
    count: usize,
) -> Result<(String, Vec<(usize, Option<usize>)>, Option<String>), Error> {
    let doc = parse_xhtml(bytes)?;
    let root = doc.root_element();
    if !root.has_tag_name((XHTML, "html")) {
        return Err(Error::InvalidDocument);
    }
    let body = children(root, XHTML, "body")
        .next()
        .ok_or(Error::InvalidDocument)?;
    let (text, starts) = render_body(body, wanted, count);
    Ok((
        text,
        starts
            .into_iter()
            .enumerate()
            .map(|(index, start)| (index, start))
            .collect(),
        document_title(root),
    ))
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
    /// Characters written so far, which is how the core counts positions.
    chars: usize,
    /// Fragments whose element has been entered and whose text has not begun.
    armed: Vec<usize>,
    /// The position at which each wanted fragment's text begins.
    starts: Vec<Option<usize>>,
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
                let separator = match self.pending {
                    Break::None => "",
                    Break::Space => " ",
                    Break::Line => "\n",
                    Break::Paragraph => "\n\n",
                };
                self.output.push_str(separator);
                self.chars += separator.chars().count();
            }
            // A chapter begins at its first character, after the separation
            // in front of it, so it never opens with a line break.
            for index in self.armed.drain(..) {
                self.starts[index] = Some(self.chars);
            }
            self.pending = Break::None;
            self.output.push(ch);
            self.chars += 1;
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

/// The identifiers a fragment may address: `id`, `xml:id`, and the `name` of
/// an anchor, which older publications use in place of `id`.
fn fragment_ids<'a>(node: Node<'a, 'a>) -> impl Iterator<Item = &'a str> {
    [
        node.attribute("id"),
        node.attribute((XML_ID, "id")),
        node.has_tag_name((XHTML, "a"))
            .then(|| node.attribute("name"))
            .flatten(),
    ]
    .into_iter()
    .flatten()
}

fn render_body(
    body: Node<'_, '_>,
    wanted: &HashMap<&str, Vec<usize>>,
    count: usize,
) -> (String, Vec<Option<usize>>) {
    let mut text = Text { starts: vec![None; count], ..Text::default() };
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
            if node.is_element() {
                for index in fragment_ids(node).filter_map(|id| wanted.get(id)).flatten() {
                    if text.starts[*index].is_none() {
                        text.armed.push(*index);
                    }
                }
            }
            if let Some(segment) = text_segment(node) {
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
                return (text.output, text.starts);
            }
            if let Some(sibling) = node.next_sibling() {
                node = sibling;
                break;
            }
            let Some(parent) = node.parent() else {
                return (text.output, text.starts);
            };
            node = parent;
            text.separate(boundary(node));
        }
    }
}

fn text_segment<'a>(node: Node<'a, 'a>) -> Option<&'a str> {
    node.is_text().then(|| node.text()).flatten()
}

/// Turn the located directory entries into the chapters of the whole text.
fn chapters(
    length: usize,
    starts: Vec<(usize, Option<usize>)>,
    doc_titles: &[(usize, Option<String>)],
    targets: &[Target],
) -> Result<Vec<EpubChapter>, Error> {
    let mut starts = starts;
    // The first entry at a point names it. Entries past the end of the text
    // open nothing.
    starts.sort_by_key(|(start, _)| *start);
    starts.dedup_by_key(|(start, _)| *start);
    let mut bounds: Vec<(usize, String)> = Vec::new();
    for (start, index) in starts {
        if start >= length {
            continue;
        }
        let title = index
            .and_then(|index| targets[index].title.clone())
            .or_else(|| {
                doc_titles.binary_search_by_key(&start, |(position, _)| *position)
                    .ok().and_then(|i| doc_titles[i].1.clone())
            })
            .unwrap_or_else(|| format!("第 {} 章", bounds.len() + 1));
        bounds.push((start, title));
    }
    // Text in front of the first entry belongs to a chapter of its own.
    if bounds.first().is_none_or(|(start, _)| *start > 0) {
        bounds.insert(0, (0, FRONT_MATTER.to_owned()));
    }
    if bounds.len() > MAX_CHAPTERS {
        return Err(Error::LimitExceeded);
    }
    Ok(bounds
        .iter()
        .enumerate()
        .map(|(ordinal, (start, title))| EpubChapter {
            ordinal: ordinal as u32,
            title: title.clone(),
            start_char: *start,
            end_char: bounds.get(ordinal + 1).map_or(length, |(end, _)| *end),
        })
        .collect())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn titles_are_one_line_without_control_characters_and_bounded() {
        assert_eq!(clean_title("  Eastern\n\t gate  "), Some("Eastern gate".into()));
        assert_eq!(clean_title("\u{7f}\u{85}"), None);
        assert_eq!(clean_title("   "), None);
        assert_eq!(clean_title("东门\u{3000}记录").unwrap(), "东门 记录");
        let long = "章".repeat(MAX_TITLE_CHARS + 5);
        assert_eq!(clean_title(&long).unwrap().chars().count(), MAX_TITLE_CHARS);
    }
}
