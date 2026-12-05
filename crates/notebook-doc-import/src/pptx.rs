use std::collections::{HashMap, HashSet};

use roxmltree::Node;

use crate::{
    Error, RELS_NS, opc_main_part,
    package::{Package, resolve_opc_relationship},
    text::{Text, TextBudget},
    xml::parse_xml,
};

const MAIN_TYPE: &str =
    "application/vnd.openxmlformats-officedocument.presentationml.presentation.main+xml";
const PRESENTATION: &str = "http://schemas.openxmlformats.org/presentationml/2006/main";
const DRAWING: &str = "http://schemas.openxmlformats.org/drawingml/2006/main";
const OFFICE_RELS: &str = "http://schemas.openxmlformats.org/officeDocument/2006/relationships";
const STRICT_PRESENTATION: &str = "http://purl.oclc.org/ooxml/presentationml/main";
const STRICT_DRAWING: &str = "http://purl.oclc.org/ooxml/drawingml/main";
const STRICT_OFFICE_RELS: &str = "http://purl.oclc.org/ooxml/officeDocument/relationships";

pub(crate) fn extract(package: &mut Package<'_>) -> Result<String, Error> {
    let main = opc_main_part(package, MAIN_TYPE)?;
    let xml = package.read(&main)?;
    let doc = parse_xml(&xml)?;
    let presentation = doc.root_element();
    let (p, a, r) = match (
        presentation.tag_name().namespace(),
        presentation.tag_name().name(),
    ) {
        (Some(PRESENTATION), "presentation") => (PRESENTATION, DRAWING, OFFICE_RELS),
        (Some(STRICT_PRESENTATION), "presentation") => {
            (STRICT_PRESENTATION, STRICT_DRAWING, STRICT_OFFICE_RELS)
        }
        _ => return Err(Error::InvalidDocument),
    };
    let Some(list) = presentation
        .children()
        .find(|n| n.has_tag_name((p, "sldIdLst")))
    else {
        return Err(Error::NoText);
    };
    let rel_path = match main.rsplit_once('/') {
        Some((dir, name)) => format!("{dir}/_rels/{name}.rels"),
        None => format!("_rels/{main}.rels"),
    };
    let rels = package.read(&rel_path)?;
    let rels = parse_xml(&rels)?;
    let rels = rels.root_element();
    if !rels.has_tag_name((RELS_NS, "Relationships")) {
        return Err(Error::InvalidDocument);
    }
    let mut links = HashMap::new();
    for rel in rels
        .children()
        .filter(|n| n.has_tag_name((RELS_NS, "Relationship")))
    {
        if links
            .insert(rel.attribute("Id").ok_or(Error::InvalidDocument)?, rel)
            .is_some()
        {
            return Err(Error::InvalidDocument);
        }
    }
    let mut used = HashSet::new();
    let budget = TextBudget::default();
    let mut output = budget.buffer();
    for (index, reference) in list
        .children()
        .filter(|n| n.has_tag_name((p, "sldId")))
        .enumerate()
    {
        if index >= 4096 {
            return Err(Error::LimitExceeded);
        }
        let id = reference
            .attribute((r, "id"))
            .ok_or(Error::InvalidDocument)?;
        let rel = links.get(id).ok_or(Error::MissingPart)?;
        if rel.attribute("Type").and_then(|s| s.rsplit_once('/')) != Some((r, "slide")) {
            return Err(Error::UnsupportedPart);
        }
        if rel.attribute("TargetMode").unwrap_or("Internal") != "Internal" {
            return Err(Error::UnsafePath);
        }
        let target = resolve_opc_relationship(
            &main,
            rel.attribute("Target").ok_or(Error::InvalidDocument)?,
        )?;
        let bytes = package.read(&target)?;
        if !used.insert(target) {
            return Err(Error::InvalidDocument);
        }
        let document = parse_xml(&bytes)?;
        let root = document.root_element();
        if !root.has_tag_name((p, "sld")) {
            return Err(Error::InvalidDocument);
        }
        let tree = root
            .children()
            .find(|n| n.has_tag_name((p, "cSld")))
            .and_then(|n| n.children().find(|n| n.has_tag_name((p, "spTree"))))
            .ok_or(Error::InvalidDocument)?;
        let mut body = budget.buffer();
        render_shapes(tree, p, a, &mut body, &budget)?;
        output.section(&format!("Slide {}", index + 1), &body.finish())?;
    }
    Ok(output.finish())
}

fn render_shapes(
    node: Node<'_, '_>,
    p: &str,
    a: &str,
    out: &mut Text<'_>,
    budget: &TextBudget,
) -> Result<(), Error> {
    for shape in node
        .children()
        .filter(|n| n.tag_name().namespace() == Some(p))
    {
        match shape.tag_name().name() {
            "grpSp" => render_shapes(shape, p, a, out, budget)?,
            "sp" => {
                if let Some(body) = shape.children().find(|n| n.has_tag_name((p, "txBody"))) {
                    out.block(&paragraphs(body, a, "\n", budget)?, "\n")?;
                }
            }
            "graphicFrame" => {
                let tables = shape
                    .children()
                    .filter(|n| n.has_tag_name((a, "graphic")))
                    .flat_map(|n| n.children().filter(|n| n.has_tag_name((a, "graphicData"))))
                    .flat_map(|n| n.children().filter(|n| n.has_tag_name((a, "tbl"))));
                for table in tables {
                    for row in table.children().filter(|n| n.has_tag_name((a, "tr"))) {
                        let mut line = budget.buffer();
                        for (index, cell) in row
                            .children()
                            .filter(|n| n.has_tag_name((a, "tc")))
                            .enumerate()
                        {
                            if index > 0 {
                                line.append("\t")?;
                            }
                            if let Some(body) =
                                cell.children().find(|n| n.has_tag_name((a, "txBody")))
                            {
                                line.append(&paragraphs(body, a, " ", budget)?)?;
                            }
                        }
                        out.block(&line.finish(), "\n")?;
                    }
                }
            }
            _ => {}
        }
    }
    Ok(())
}

fn paragraphs(
    node: Node<'_, '_>,
    a: &str,
    separator: &str,
    budget: &TextBudget,
) -> Result<String, Error> {
    let mut text = budget.buffer();
    for paragraph in node.children().filter(|n| n.has_tag_name((a, "p"))) {
        let mut line = budget.buffer();
        for run in paragraph
            .children()
            .filter(|n| n.tag_name().namespace() == Some(a))
        {
            match run.tag_name().name() {
                "r" | "fld" => {
                    for value in run
                        .children()
                        .filter(|n| n.has_tag_name((a, "t")))
                        .filter_map(|n| n.text())
                    {
                        line.append(value)?;
                    }
                }
                "br" => line.append(separator)?,
                _ => {}
            }
        }
        text.block(line.finish().trim(), separator)?;
    }
    Ok(text.finish())
}
