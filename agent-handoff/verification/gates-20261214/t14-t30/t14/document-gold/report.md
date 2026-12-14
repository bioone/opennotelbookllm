# R3-T14 文档样本逐例差异报告

- 生成方式: `node tests/eval/document-gold/report.mjs --self-check`
- gold 文件: `tests/eval/document-gold/gold-cases.json` sha256 `57770eb9bf1e1227de434a0008be7ce5ce65b3e0527e5e022eed498e66fa71ff`
- core: `E:\electron\notebook\open-notebook-rust\target\debug\open-notebook-core.exe` sha256 `ae93141d15c0802fd040e4e2109dd57e67b4519d27e6701bbb0168ddd70aa481`
- human_review: **not_run**（仓库自制样本，无独立人工标注）

## 逐例结果

| 案例 | 类别 | 内容检查 | 通过/总数 | 套件用例 | human_review |
| --- | --- | --- | --- | --- | --- |
| two-column-01 | two_column_paper | pass | 33/33 | pass:T04-B: a two column page is read band by band, not half by half | not_run |
| table-continuation-01 | cross_page_table | pass | 83/83 | pass:R3-T14: table rows, captions and equations retain physical page positions and units<br>pass:R3-T14: borderless rows continue across physical pages without interleaving prose columns | not_run |
| caption-formula-01 | captions_and_formulas | pass | 37/37 | pass:R3-T14: table rows, captions and equations retain physical page positions and units | not_run |
| scanned-mixed-01 | scanned_and_mixed_page | pass | 10/10 | pass:R3-T14: OCR supplements do not inherit the native running header locator<br>pass:OCR supplements a short native heading over a full-page scan, but leaves a small illustration alone | not_run |
| chinese-epub-01 | chinese_epub | pass | 19/19 | pass:R3-T14: Chinese EPUB nested contents use spine order and scalar offsets in saved chunks | not_run |
| version-01 | version_identity | pass | 5/5 | pass:R3-T14: a duplicate PDF import cannot move a saved parse to new extraction boxes<br>pass:EPUB navigation follows the spine and splits two headings in the same XHTML without text or Unicode drift | not_run |
| cancel-01 | extraction_limits_cancel | pass | 0/0 | pass:R3-T14: PDF workers stop before and after spawn and discard late messages<br>pass:R3-T14: oversize and malformed PDF inputs fail without producing pages<br>pass:R3-T14: only a confirmed cancellation interrupts its own extraction and frees the queue | not_run |

## 比较器自检（临时副本改单字段）

| 案例 | 改动的期望字段 | 新值 | 报告出的字段 | 判定 |
| --- | --- | --- | --- | --- |
| two-column-01 | blocks[3].text | `"SUMMARY: mutated expectation"` | blocks[3].text | pass |
| two-column-01 | blocks[0].kind | `"caption"` | blocks[0].kind | pass |
| table-continuation-01 | blocks[5].text | `"Gamma 90 ms 4.8 V"` | blocks[5].text | pass |
| table-continuation-01 | table_continuations[4].continued | `false` | table_continuations[4].continued | pass |
| table-continuation-01 | anchor.x | `0.9` | anchor.x | pass |
| caption-formula-01 | blocks[3].kind | `"equation"` | blocks[3].kind | pass |
| caption-formula-01 | units[0].tokens[0] | `"42 s"` | units[0].tokens[0] | pass |
| scanned-mixed-01 | page2_block_texts[0] | `"WRONG HEADING"` | page2_block_texts[0] | pass |
| chinese-epub-01 | chapter_titles[0] | `"第二章"` | chapter_titles[0] | pass |
| chinese-epub-01 | chunk_count | `4` | chunk_count | pass |
| version-01 | duplicate_version_preserved | `false` | duplicate_version_preserved | pass |

- 原 gold 文件在自检前后哈希一致: **true**

## 仍未覆盖（Not Run）

- independent human annotation of the controlled document samples (human_review=not_run on every case)
- real licensed two-column / scanned / cross-page-table / caption / formula / Chinese-EPUB documents
- real model quality on document questions (tracked by R3-T23)
- macOS / Linux reader verification (no such environment on this machine)
