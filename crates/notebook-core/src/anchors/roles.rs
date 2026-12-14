//! Narrow text-layer hints for isolated lines. Never synthesize missing cells,
//! rewrite measurements or join two physical pages into one bounding box.
use super::BlockKind;
use regex::Regex;
use std::sync::LazyLock;

static CAPTION: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(
        r"(?i)^(?:(?:fig(?:ure)?|table|tab)(?:\.\s*|\s+)|(?:图|表|附图|附表)\s*)(?:[A-Z]?\d+(?:[.\-]\d+)*[a-z]?|[一二三四五六七八九十百]+)(?:[.:：、．\s\-]|$)",
    ).expect("numbered captions")
});

static REFERENCE: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(r"(?i)^(?:(?:shows?|lists?|illustrates?|describes?|depicts?|presents?|contains?|is|was|provides?|summarizes?)\b|显示|展示|表明|给出|列出|说明|为|中|所示)").unwrap()
});

static EQUATION: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(
        r"^[\p{Latin}\p{Greek}][\p{Latin}\p{Greek}\d_₀-₉]{0,8}(?:\([^()]{1,20}\))?(?:\s*[+−\-*/×^]\s*[\p{Latin}\p{Greek}\d_₀-₉]{1,8})*\s*[=≈≡]\s*[\p{Latin}\p{Greek}\d\s.+−\-*/^×÷√∫∑²³₀-₉(){}]+$",
    ).expect("single line equation")
});

pub(super) fn isolated(text: &str) -> Option<BlockKind> {
    let text = text.trim();
    if let Some(prefix) = CAPTION.find(text)
        && !REFERENCE.is_match(text[prefix.end()..].trim_start())
    {
        return Some(BlockKind::Caption);
    }
    // Require at least three explicit fields. Whitespace alone can also
    // indicate ordinary prose or a gutter in a two-column paper.
    if text.contains('|')
        && text
            .trim_matches('|')
            .split('|')
            .filter(|cell| !cell.trim().is_empty())
            .take(3)
            .count()
            == 3
    {
        return Some(BlockKind::TableRow);
    }
    if text.contains(['=', '≈', '≡'])
        && text.contains([
            '+', '-', '−', '*', '/', '^', '×', '÷', '√', '∑', '∫', '²', '³',
        ])
        && EQUATION.is_match(text)
    {
        return Some(BlockKind::Equation);
    }
    None
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn roles_require_structural_evidence() {
        for label in [
            "图 2.1：校验",
            "表三 测量结果",
            "Fig. 4a. Sample",
            "Fig.3: Sampling window",
            "Table 2: Results",
        ] {
            assert_eq!(isolated(label), Some(BlockKind::Caption));
        }
        assert_eq!(isolated("β = x² + 1"), Some(BlockKind::Equation));
        assert_eq!(isolated("x₁ + x₂ = 42 (7)"), Some(BlockKind::Equation));
        assert_eq!(isolated("A | 3.5 mM | 42 ms"), Some(BlockKind::TableRow));
        for line in [
            "图像分析",
            "Figure out the difference.",
            "Figure 4 shows the calibration.",
            "图 4 显示测量结果。",
            "table tennis",
            "A | B",
            "这是 A = 3 的说明",
            "ID = AB120",
            "42 ms",
        ] {
            assert_eq!(isolated(line), None, "{line}");
        }
    }
}
