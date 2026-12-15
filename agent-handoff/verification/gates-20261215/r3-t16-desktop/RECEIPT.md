# R3-T16 桌面交付回执（2026-12-15）

工作树：`E:\electron\notebook\open-notebook-rust`，HEAD `64af6e2`，包含全部未提交工作。
本回执覆盖 T16 断点闭环，以及并行推进的 T15、T20/T23 与集成工作。性能（T12/T31）单独回执：
`agent-handoff/verification/gates-20261215/perf-candidate-r3/`。全量门禁见 `gates-full/`。

## 0. 基线复现（RED）

| 项 | 证据 |
|---|---|
| 交接门禁 exit 0；self-test 8 类冲突被拒绝 | `baseline/handoff.log`、`baseline/handoff-selftest.log` |
| core sha `b26872413c3e…`；core+web 构建 exit 0 | `baseline/BASELINE.md` |
| 前五份脚本 exit 0（34/34 不回退） | `baseline/exit-codes.txt` |
| desktop-audit 三份 exit 1：10 条已通过、10 条未满足，名称与 `observations.json` 一致 | `baseline/slide-roundtrip.log`、`measurement-copy.log`、`desktop-plan.log` |

## 1. R3-T16 · 固定修订导出证据资格

- 需求：普通导出与 `pptx?revision=1` 共用同一“证据可用”规则；缺格/值冲突/未复核/不确定记录不得导出；历史版本使用自身快照；合法旧版仍可导出。
- RED：`no_unverified_pinned_export=false`，pinned 返回 200，XML 含 `NUMBER-1 98765 ms Data!Z9`（baseline 日志）。
- GREEN：`slide-roundtrip.mjs --check` exit 0，`no_unverified_pinned_export=true`、`historical_control=true`（`after/slide-roundtrip-after2.log`）。
- 断言：`slide-roundtrip` 8/8；备份 `historical_control` 旧版导出保持成功；正式回归 `tests/slide-plans.test.mjs` RED→GREEN（pinned 200 → 409，修复后 `未核实历史被拒`、修复后新修订可导出、旧修订仍拒绝）。
- 实现：`crates/notebook-core/src/slides/export_evidence.rs`（共享 `numbers_admissible` + 单元测试）；`slides.rs` 两个导出路径接入；revision 快照记录每页 `review_state`。

## 2. R3-T16/T07/T08 · 计划与成品页同步

- 需求：按稳定页 ID 合并；删页不复活、手改不丢失、未变页 ID/哈希/旁白绑定稳定；真实冲突展示差异；删除/覆盖/还原为三个独立操作。
- RED：`deleted_page_stays_deleted=false`、`unrelated_page_edit_survives=false`、`unchanged_page_identity_preserved=false`（baseline 日志）。
- GREEN：三断言全部 true（`after/slide-roundtrip-after2.log`）。
- 正式回归：`tests/slide-plans.test.mjs` 新增 `regeneration merges by page identity…`（6→5、5→4、先重排再删、旧窗口 409、手动恢复回到计划位置）与 `a page changed in both…`（409 消息同时给出计划“PLAN-3”/本地“LOCAL-3”，对齐计划后保留本地修改），RED→GREEN（`after/t16-sync-green2.log`）。
- 桌面：`tests/ui-slide-plans.mjs` 新增删除→“恢复这一页”→原 ID/哈希保留，PASS（`after/ui-slide-plans-after-draft2.log`）。
- 实现：`crates/notebook-core/src/slides/page_sync.rs`（plan_hash/漂移/本地改动判定 + 单元测试）；`slides.rs` generate 合并 + `POST …/pages/{page_id}/restore`；`SlideEditor.tsx` 恢复入口；`policy.cjs` 路由白名单。
- 回归：`slide-plans+slides+pptx` 16/16；Rust `slides` 单元 24/24。

## 3. R3-T16/T11 · 目标用途选材与未完成模板门禁

- 需求：goal/purpose 真正影响取材；未编辑模板不得审核/生成/导出；证据不足明确提示；起草迁出 React 并复用 `context_plan/studio`。
- RED：`distinct_purposes=false`、`no_unfinished_template_export=false`（baseline 日志）。
- GREEN：`desktop-plan.mjs --check` exit 0，四断言全 true（`after/desktop-plan-after3.log`）。
- 正式回归：`tests/slide-draft.test.mjs`（已注册 `test:integration`）RED（路由 404）→GREEN：FAQ 命中 C711、报告命中 M522、两用途不同；单句资料 1 页证据 + 4 个 `placeholder`、review 409、编辑确认后可审核/生成/导出（`after/t16-draft-green3.log`）。
- 实现：`crates/notebook-core/src/slides/draft.rs`（复用 `context_plan::studio::Goal` 排序、按 purpose 取角色、首行标题规则、指标页取首个测量单元格）；`content_plan.rs` 保留 `placeholder`；`review_plan` 门禁；`SlideEditor.createPlan` 改调核心起草路由、模板页禁审核并提示。

## 4. R3-T16 · 桌面创建→审核→重开→导出→独立解包

- `tests/ui-slide-export.mjs`（已注册 `test:ui`）exit 0：Electron 内创建计划、确认、生成、重开、点击“导出 PPTX”，经 Electron `will-download` 落盘，Python `zipfile`+`ElementTree` 独立解包断言 5 页、标题 `开场：测量!B1`、数值 `42`/`mM`、引文 `原文引用 3`（`after/ui-slide-export3.log`）。

## 5. R3-T15 · 测量边界与比较保存回跳（并行模块）

- RED：`inequality_forms_agree/no_lost_sign/no_truncated_unit=false`（baseline `measurement-copy.log`）。
- GREEN：`measurement-copy.mjs --check` exit 0，8/8 全 true（`after/measurement-copy-after.log`）。
- 正式：`tests/comparison.test.mjs` 5/5（含不等式/符号/复合单位/歧义确认）、`tests/ui-comparisons.mjs` PASS（含“原文跨度”确认与保存修订 1）；Rust `research_reports::` 30/30。
- 保存/回跳：`POST /comparisons` 的 `save` 追加修订（stale base 409），GET 可按 `comparison_id`/`revision_id` 读回每项 `original_text`+精确 locator；`App.tsx` 已把 PDF 的 `phrase/occurrence` 传给阅读器。
- 注：保存表已由集成者迁入 schema v53（见下），不再运行时建表。

## 6. R3-T20/T23 · 默认副本重置学习位置（并行模块）

- RED：`share_resets_study_cursor=false`（baseline）。
- GREEN：默认副本 `position_in_bundle=1`、`position_restored=1`、首卡 `new`；迁移副本保留 `position=3`+`known`；`migration_control`/`share_rating_control` 保持 true（`after/measurement-copy-after.log`）。
- 正式：`tests/portable-copy.test.mjs` 13/13、`tests/ui-portable-copy.mjs` PASS。

## 7. 集成（共享路由/类型/迁移/任务注册）

- 迁移 **schema v53**：`crates/notebook-core/src/store/schema_v53.rs` 把比较结果保存表纳入正式链；`store.rs` 接受范围 2..=53 并顺序执行 v52→v53；删除 `comparison.rs` 的运行时 DDL。
- 一致性门禁 exit 0 + self-test exit 0；STATE/README/CHANGELOG/validation/feature-parity/architecture/AGENT_START_HERE、`scripts/check-handoff-consistency.py` 夹具同步 v53（`integration/v53-handoff.log`、`v53-selftest.log`）。
- 版本断言同步：Rust `core/doc_blocks/insight_lifecycle/source_identity/job_notifications/source_tags` 与 Node `doc-blocks/library-index/note-revisions/source-library/source-tags/migrations` 全部改为当前 v53；迁移/比较/便携回归 14/14、16/16；`cargo test -p open-notebook-core` 全绿（`integration/v53-rust-all2.log`）。
- 领域拆分：新增 `slides/page_sync.rs`、`slides/export_evidence.rs`、`slides/draft.rs`、`research_reports/comparison_saved.rs`、`store/schema_v53.rs`；`comparison.rs` 1491→1283 行；`App.tsx` +6 行；`api.rs` 未改。
- 路由与任务注册：`policy.cjs` 增加起草/恢复两条白名单；`guards` 20/20（`integration/comparison-split-guards.log`）；`docs/contract.md` 补充起草、模板门禁、合并冲突、恢复、固定修订证据、比较保存接口。
- `npm run typecheck` exit 0。

## 8. 未覆盖 / Not Run

- 真实付费模型、真实安装包、Linux/macOS/实机验收、真实人工盲评 —— 未执行。
- 固定修订导出后的 PPTX 视觉渲染（Office）未做；文本级独立解包已做。
- 旧工作区真实 v52 数据的 v53 升级仅在迁移夹具与重建样本上验证；未用保留的原生 v52 生产库回放。
- 范围外：R3-T27/T28/T32（协作/云同步/移动端）不排期、不计缺口。
