# R3-T19 layered explanation — minimal integrator patch (files owned outside the design line)

The design line (`crates/notebook-core/src/articles/spec.rs`, `export.rs`,
`apps/desktop/src/articles/*`, `tests/ui-reading-layers.mjs`) is complete and
verified for stored `layers`. `spec.rs` reads optional `layers` from the raw
`artifact_revisions.sections_json` read-only and normalizes/bounds them; old
revisions stay `layersSource: "missing"` and get an honest empty state, never
invented text. The only missing piece in integrator-owned files is generating
and persisting `layers` in the same single model call.

## 1. `crates/notebook-core/src/artifacts.rs`

Add an optional field to `ArtifactSection` (line ~37):

```rust
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub(crate) struct ArtifactSection {
    pub id: String,
    pub heading: String,
    pub body: String,
    #[serde(default)]
    pub edited_by_user: bool,
    #[serde(default)]
    pub status: String,
    #[serde(default)]
    pub evidence_ids: Vec<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub layers: Option<Value>,
}
```

Add `layers: None` to every existing struct literal:

- `crates/notebook-core/src/artifacts.rs`: `parse_generated` (line ~1268, set to parsed layers below) and `import_markdown_artifact` (line ~1652)
- `crates/notebook-core/src/artifacts/reuse.rs`: lines ~468 and ~929 and ~1095 candidate sections (`layers: None`)
- `crates/notebook-core/src/personalization/authorship.rs`: test literal line ~1650 (`layers: None`)
- `crates/notebook-core/src/reports/merge.rs`: test helper line ~455 (`layers: None`)

Extend `REPORT_INSTRUCTIONS` (line 34) with the same-call layered schema:

```rust
const REPORT_INSTRUCTIONS: &str = "请用二级标题（## 小节标题）组织内容，每个关键事实后使用 [n] 标明对应证据编号，不要编造未提供的编号。严格按下方写作计划分节；资料之间若有不同结论，先解释差异；证据以外的资料按未读处理。除正文外，在全部小节之后追加一个 ```json 代码块，格式为 {\"sections\":[{\"heading\":\"小节标题\",\"layers\":{\"brief\":{\"text\":\"先给结论，并写明适用条件与出处\",\"condition\":\"适用条件\",\"provenance\":\"出处\"},\"core\":{\"text\":\"要比较的条件概述\",\"link\":\"证据到结论的因果联系\",\"rows\":[{\"label\":\"条件或证据\",\"value\":\"记录值\",\"quote\":\"逐字摘录本节正文中的原句\"}]},\"deep\":{\"text\":\"机制概述\",\"mechanism\":\"机制\",\"counterexample\":\"反例\",\"changedAssumption\":\"改动一个假设并提出需要补充的对照\",\"prompt\":\"请读者自主解释或迁移的问题\"}}}]}。每层只写解释与理解任务，不新增未引用的事实；rows 最多 4 行，quote 必须逐字来自本节正文；每个字段不超过 300 字。";
```

Add these helpers in `artifacts.rs`:

```rust
fn split_layers_json(answer: &str) -> (String, Value) {
    let Some(start) = answer.rfind("```json") else { return (answer.to_owned(), Value::Null) };
    let after = &answer[start + 7..];
    let Some(end) = after.find("```") else { return (answer.to_owned(), Value::Null) };
    let Ok(parsed) = serde_json::from_str::<Value>(after[..end].trim()) else {
        return (answer.to_owned(), Value::Null);
    };
    let mut markdown = String::new();
    markdown.push_str(&answer[..start]);
    markdown.push_str(&after[end + 3..]);
    (markdown.trim().to_owned(), parsed)
}

fn layers_for_heading(parsed: &Value, heading: &str) -> Option<Value> {
    parsed["sections"].as_array()?.iter()
        .find(|section| section["heading"].as_str().is_some_and(|value| value.trim() == heading.trim()))
        .and_then(|section| section.get("layers"))
        .filter(|value| value.is_object())
        .cloned()
}
```

In `parse_generated` (line ~1205), strip the block before parsing markdown and
attach the matching layers:

```rust
let (markdown, layer_document) = split_layers_json(answer);
retrieval::parse_citation_labels(&markdown, chunks.len())?;
if markdown.trim().is_empty() {
    return Err(ApiError::provider("模型未返回有效作品内容"));
}
let raw_sections = section_parser::parse_sections_from_markdown(&markdown, effective_title);
...
for (_maybe_id, heading, body_text) in raw_sections {
    let layers = layers_for_heading(&layer_document, &heading);
    ...
    sections.push(ArtifactSection {
        id: section_id,
        heading,
        body: body_text,
        edited_by_user: false,
        status: status.into(),
        evidence_ids,
        layers,
    });
}
```

In `load_artifact_detail` (sections_with_evidence, line ~528) expose it to
other readers (spec.rs already reads the raw JSON as a fallback):

```rust
json!({
    "id": sec.id,
    "heading": sec.heading,
    "body": sec.body,
    "edited_by_user": sec.edited_by_user,
    "status": status,
    "evidence_ids": sec.evidence_ids,
    "evidence": evs,
    "claim_checks": claim_checks,
    "authorship": authorship::section_authorship(&authorship_view, &sec.id, &sec.body),
    "layers": sec.layers,
})
```

## 2. `crates/notebook-core/src/artifacts/editing.rs`

After changing a section (`new_heading`/`new_body`), clear that section's
stale explanation so the reader shows the honest missing state instead of an
explanation for the old body (untouched sections keep their `layers` through
serde):

```rust
sections[target_idx].edited_by_user = true;
if new_heading.is_some() || new_body.is_some() {
    sections[target_idx].layers = None;
}
```

## Accepted `layers` shape (normalized in spec.rs)

```json
{"sections":[{"heading":"结论","layers":{
  "brief":{"text":"...","condition":"...","provenance":"..."},
  "core":{"text":"...","link":"...","rows":[{"label":"高负载","value":"73 ms","quote":"逐字原句"}]},
  "deep":{"text":"...","mechanism":"...","counterexample":"...","changedAssumption":"...","prompt":"..."}
}}]}
```

`rows[].quote` is matched whitespace/citation-insensitively to the claim
split from the same section (`claimId`/`claimIndex` are also accepted); an
unmatched row renders without a claim link. All fields are bounded/truncated
in `spec.rs`. No schema migration, no new route, no extra model call.
