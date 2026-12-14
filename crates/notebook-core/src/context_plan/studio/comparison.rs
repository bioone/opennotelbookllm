//! A comparison samples each source independently. Surface keyword hits
//! only as retrieval hints: they cannot prove the study reported a result.
use crate::retrieval::Chunk;
use regex::Regex;
use serde_json::{Value, json};
use std::sync::LazyLock;

static COMPARISON: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(r"(?i)比较|对比|对照|异同|差异|\b(compare|comparison|contrast|versus|vs)\b").unwrap()
});
static ROLES: LazyLock<[(&str, Regex); 4]> = LazyLock::new(|| {
    [
        (
            "methods",
            Regex::new(r"(?i)方法|实验设计|研究设计|\b(methods?|methodology|study design)\b")
                .unwrap(),
        ),
        (
            "conditions",
            Regex::new(r"(?i)条件|参数|适用范围|\b(conditions?|settings?|parameters?)\b").unwrap(),
        ),
        (
            "results",
            Regex::new(r"(?i)结果|结论|测量值|\b(results?|findings?|outcomes?)\b").unwrap(),
        ),
        (
            "limitations",
            Regex::new(r"(?i)局限|不足|限制|\b(limitations?|caveats?|constraints?)\b").unwrap(),
        ),
    ]
});

pub(super) fn requested(focus: &str) -> bool {
    COMPARISON.is_match(focus)
}

pub(super) fn representatives(chunks: &[Chunk]) -> Vec<(usize, usize)> {
    ROLES
        .iter()
        .filter_map(|(_, pattern)| {
            chunks.iter().enumerate().find_map(|(i, chunk)| {
                let hit = pattern.find(&chunk.content)?;
                Some((i, chunk.content[..hit.start()].chars().count()))
            })
        })
        .collect()
}

pub(super) fn terms<'a>(sent: impl Iterator<Item = &'a str>) -> Value {
    let excerpts: Vec<_> = sent.collect();
    let mut result = json!({});
    for (name, pattern) in ROLES.iter() {
        result[*name] = if excerpts.iter().any(|text| pattern.is_match(text)) {
            json!("keyword_present")
        } else {
            json!("unknown")
        };
    }
    result
}

#[cfg(test)]
mod tests {
    use crate::{context_plan::studio::Goal, retrieval, store::Page};

    #[test]
    fn compare_prefers_a_representative_per_role_and_reports_only_sent_keywords() {
        let pages = [
            "无关内容",
            "试验条件",
            "Methods",
            "普通记录",
            "局限性",
            "试验结果",
            "尾页",
        ]
        .iter()
        .enumerate()
        .map(|(i, text)| Page {
            page: Some(i as i64 + 1),
            text: text.to_string(),
        })
        .collect::<Vec<_>>();
        let chunks = retrieval::chunk_pages("id", "论文", &pages);
        let goal = Goal::new("learning_overview", "比较两篇论文").unwrap();
        let selected = goal.rank(&chunks, 4);
        assert_eq!(
            selected.iter().map(|(i, _)| *i).collect::<Vec<_>>(),
            [2, 1, 5, 4]
        );
        let actual = goal.comparison_terms(["Methods", "试验条件"].into_iter());
        assert_eq!(actual["methods"], "keyword_present");
        assert_eq!(actual["results"], "unknown");
        assert_eq!(actual["limitations"], "unknown");
    }
}
