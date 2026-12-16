//! R4-T03. Markdown reading for structured artifacts, split into body and
//! trailing bibliography.
//!
//! A report is not only `## heading` runs. Models and older exports also place
//! their bibliography inside the body with an unlabelled `来源：` line, and a
//! limitations section can follow that bibliography. The reader therefore
//! tracks the two regions separately:
//!
//!   * a bibliography begins at `来源：`/`来源:` or at a `## 引用来源`
//!     heading (including the named variants below);
//!   * it absorbs every following line — blank lines, `---` separators and
//!     reference entries — until the next `## ` heading, which is body again.
//!
//! The old single-region reader treated everything after `来源：` as the end of
//! the document, so `## 局限` after the sources was silently truncated. The
//! bibliography is returned separately instead of being replayed as a section
//! body, so a resolvable bibliography line can never be mistaken for a claim.

pub(crate) const BIBLIOGRAPHY_HEADINGS: &[&str] = &[
    "来源：",
    "来源:",
    "## 引用来源",
    "## 引用与出处",
    "## 来源",
    "## 参考文献",
    "## 参考资料",
];

/// True when the trimmed line begins the bibliography region.
pub(crate) fn starts_bibliography(line: &str) -> bool {
    BIBLIOGRAPHY_HEADINGS.contains(&line)
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) struct ParsedSection {
    pub(crate) id: Option<String>,
    pub(crate) heading: String,
    pub(crate) body: String,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) struct ParsedDocument {
    pub(crate) sections: Vec<ParsedSection>,
    /// Every raw line of the trailing bibliography, in order. Kept so callers
    /// can read legacy `[n] title` references from the same parse that found
    /// the region, and so the content is never silently dropped.
    pub(crate) bibliography: Vec<String>,
}

/// Split Markdown into body sections (`## Heading`) and a trailing bibliography.
pub(crate) fn parse_document(markdown: &str, default_heading: &str) -> ParsedDocument {
    let normalized = markdown.replace("\r\n", "\n").replace('\r', "\n");
    let mut raw_sections: Vec<(Option<String>, String, Vec<String>)> = Vec::new();
    let mut bibliography: Vec<String> = Vec::new();
    let mut pending_id: Option<String> = None;
    let mut in_bibliography = false;

    for line in normalized.lines() {
        let trimmed = line.trim();

        if in_bibliography {
            if let Some(heading) = trimmed.strip_prefix("## ") {
                let clean = heading.trim();
                if !clean.is_empty() && !starts_bibliography(trimmed) {
                    // A new body section ends the bibliography region.
                    in_bibliography = false;
                    raw_sections.push((pending_id.take(), clean.to_owned(), Vec::new()));
                    continue;
                }
            }
            bibliography.push(line.to_owned());
            continue;
        }

        if starts_bibliography(trimmed) {
            in_bibliography = true;
            // Do not keep the separator that introduced the bibliography.
            if let Some(last) = raw_sections.last_mut() {
                while last
                    .2
                    .last()
                    .is_some_and(|line| line.trim().is_empty() || line.trim() == "---")
                {
                    last.2.pop();
                }
            }
            continue;
        }

        if trimmed == "---" {
            if let Some(last) = raw_sections.last_mut() {
                last.2.push(line.to_owned());
            }
            continue;
        }

        if let Some(section_id) = parse_section_marker(trimmed) {
            pending_id = Some(section_id);
            continue;
        }

        if trimmed.starts_with("# ") && !trimmed.starts_with("## ") && raw_sections.is_empty() {
            // Top-level title line; skip as section body.
            continue;
        }

        if let Some(heading) = trimmed.strip_prefix("## ") {
            let clean = heading.trim();
            if !clean.is_empty() {
                raw_sections.push((pending_id.take(), clean.to_owned(), Vec::new()));
                continue;
            }
        }

        if raw_sections.is_empty() {
            if trimmed.is_empty() {
                continue;
            }
            raw_sections.push((pending_id.take(), default_heading.to_owned(), vec![line.to_owned()]));
        } else if let Some(last) = raw_sections.last_mut() {
            last.2.push(line.to_owned());
        }
    }

    let mut sections = Vec::new();
    for (id, heading, lines) in raw_sections {
        let body = lines.join("\n").trim().to_owned();
        if !heading.is_empty() || !body.is_empty() {
            sections.push(ParsedSection { id, heading, body });
        }
    }

    if sections.is_empty() {
        let trimmed = normalized.trim();
        if !trimmed.is_empty() {
            sections.push(ParsedSection {
                id: None,
                heading: default_heading.to_owned(),
                body: trimmed.to_owned(),
            });
        }
    }

    ParsedDocument { sections, bibliography }
}

/// Compatibility projection used by generation and import before the
/// bibliography was a separate region.
pub(crate) fn parse_sections_from_markdown(
    markdown: &str,
    default_heading: &str,
) -> Vec<(Option<String>, String, String)> {
    parse_document(markdown, default_heading)
        .sections
        .into_iter()
        .map(|section| (section.id, section.heading, section.body))
        .collect()
}

fn parse_section_marker(line: &str) -> Option<String> {
    let rest = line.strip_prefix("<!-- artifact:section id=\"")?;
    let end = rest.find('"')?;
    let id = rest[..end].trim();
    if id.is_empty() || id.len() > 120 {
        return None;
    }
    Some(id.to_owned())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn keeps_a_limitation_section_after_the_source_block() {
        let markdown = "## 结论\n本实验测得延迟 98765 ms。[1]\n\n来源：\n测试台 A\n\n## 局限\n只测了一台设备，不能外推。[1]";
        let document = parse_document(markdown, "默认");
        assert_eq!(
            document.sections.iter().map(|s| s.heading.as_str()).collect::<Vec<_>>(),
            vec!["结论", "局限"]
        );
        assert_eq!(document.sections[1].body, "只测了一台设备，不能外推。[1]");
        assert!(document.bibliography.iter().any(|line| line.contains("测试台 A")));
        assert!(
            !document.sections.iter().any(|s| s.body.contains("测试台 A")),
            "the bibliography is not replayed as a body"
        );
    }

    #[test]
    fn reads_exported_bibliography_and_the_manifest_after_it() {
        let markdown = "# 报告\n\n<!-- artifact:section id=\"sec-1\" -->\n## 结论\n\n第一段 [1]。\n\n---\n## 引用来源\n\n- [1] 论文甲，第 1 页\n<!-- artifact:evidence id=\"ev-1\" -->\n\n---\n## 生成清单\n\n- 作品版本：第 1 版\n";
        let document = parse_document(markdown, "默认");
        assert_eq!(
            document.sections.iter().map(|s| s.heading.as_str()).collect::<Vec<_>>(),
            vec!["结论", "生成清单"]
        );
        assert_eq!(document.sections[0].body, "第一段 [1]。");
        assert!(document.bibliography.iter().any(|line| line.contains("论文甲")));
        assert!(document.bibliography.iter().any(|line| line.contains("artifact:evidence")));
    }
}
