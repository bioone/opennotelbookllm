use crate::{
    ApiError, Result, note_origins,
    studio_evidence::{canonical_id, validate_citation},
};
use serde::{Deserialize, Serialize};
use serde_json::Value;
use std::collections::HashSet;

pub(super) const MAX_MAP_BYTES: usize = 2 * 1024 * 1024;
pub(super) const MAX_NODES: usize = 48;
pub(super) const MAX_DEPTH: usize = 5;
pub(super) const MAX_CHILDREN: usize = 12;
pub(super) const MAX_CITATIONS: usize = 4;
pub(super) const MAX_NODE_TITLE_CHARS: usize = 160;
pub(super) const MAX_NODE_SUMMARY_CHARS: usize = 600;
pub(super) const MAX_QUOTE_CHARS: usize = 500;

#[derive(Clone, Debug, Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
pub(super) struct MindNode {
    pub(super) id: String,
    pub(super) title: String,
    pub(super) summary: String,
    pub(super) edited: bool,
    pub(super) citations: Vec<Value>,
    pub(super) children: Vec<MindNode>,
}

pub(super) fn validate_tree(root: &MindNode) -> Result<usize> {
    if root.children.is_empty() {
        return Err(ApiError::validation("思维导图至少需要一个子主题"));
    }
    let mut ids = HashSet::new();
    validate_node(root, 1, &mut ids)?;
    Ok(ids.len())
}

fn validate_node<'a>(node: &'a MindNode, depth: usize, ids: &mut HashSet<&'a str>) -> Result<()> {
    if depth > MAX_DEPTH || ids.len() >= MAX_NODES || node.children.len() > MAX_CHILDREN {
        return Err(ApiError::validation("思维导图的层级或节点数量超出限制"));
    }
    if !canonical_id(&node.id) || !ids.insert(&node.id) {
        return Err(ApiError::validation("思维导图的节点标识无效或重复"));
    }
    if node.title.chars().count() > MAX_NODE_TITLE_CHARS
        || !node.title.chars().any(char::is_alphanumeric)
        || node.title.chars().any(char::is_control)
        || node.summary.chars().count() > MAX_NODE_SUMMARY_CHARS
        || node.summary.contains('\0')
    {
        return Err(ApiError::validation("思维导图主题或摘要无效"));
    }
    if node.citations.len() > MAX_CITATIONS
        || (depth > 1 && !node.edited && node.citations.is_empty())
    {
        return Err(ApiError::validation("生成的主题需要可核对的来源引文"));
    }
    note_origins::validate_snapshots(&node.citations)?;
    for (index, citation) in node.citations.iter().enumerate() {
        validate_citation(citation, index + 1, MAX_QUOTE_CHARS)?;
    }
    for child in &node.children {
        validate_node(child, depth + 1, ids)?;
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::id;

    fn edited(children: Vec<MindNode>) -> MindNode {
        MindNode {
            id: id(),
            title: "研究主题".into(),
            summary: String::new(),
            edited: true,
            citations: Vec::new(),
            children,
        }
    }

    #[test]
    fn rejects_duplicate_node_ids() {
        let child = edited(Vec::new());
        let root = edited(vec![child.clone(), child]);
        assert!(validate_tree(&root).unwrap_err().message.contains("重复"));
    }

    #[test]
    fn enforces_tree_depth_and_total_node_count() {
        let mut deep = edited(Vec::new());
        for _ in 1..MAX_DEPTH {
            deep = edited(vec![deep]);
        }
        assert_eq!(validate_tree(&deep).unwrap(), MAX_DEPTH);
        assert!(validate_tree(&edited(vec![deep])).is_err());

        let wide = edited(
            (0..12)
                .map(|_| edited((0..3).map(|_| edited(Vec::new())).collect()))
                .collect(),
        );
        assert!(validate_tree(&wide).is_err());
    }
}
