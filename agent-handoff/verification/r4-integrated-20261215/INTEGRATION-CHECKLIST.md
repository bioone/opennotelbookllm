# Phase D 集成清单（滚动更新）

## Phase D 批次（运行中）

- [ ] **T20 低打扰建议**：独占 `job_notifications.rs`、`learning/projection.rs`、`personalization.rs`、`personalization/nudge.rs`、`JobNotifications.tsx`、`LearningJournal.tsx`、`learning/Suggestion.tsx`、`tests/r4-20.test.mjs`。完成后续：注册测试；policy.cjs 新路由；默认关闭与打扰计数核对。
- [ ] **T22 恢复与发布演练**：独占 `workspace_backup.rs`、`transfer.rs`、`store.rs`、`main.cjs`、`install-verification`/`large-workspace`/`restore-privacy`/`ui-recovery`/`r4-22` 测试。完成后续：注册测试；版本号变更需集成者分配；stability/媒体/撤销封印核对。
- [ ] **d-eval 证据**：学习效果（T21 评估器 + 8 对真人 Not Run）、写作修改成本（T17 编辑信号 + T18 盲评）、备份恢复（T22 manifest）汇总。
- [ ] Phase D 收尾：§8.2 全量门禁 + Phase D 回执 + STATE/WORKLOG/backlog + 目标完成审计。

## Phase A/B/C（已完成）

- [x] Phase A T01–T09/T21；Phase B T10–T15 + 场景；Phase C T16–T19。各自 §8.2 15/15 与回执。

## Phase C 批次 1（运行中）

- [ ] **T16 阅读深度**：独占 `context_plan.rs`、`personalization.rs`、`personalization/reader.rs`、`SelectionActions.tsx`、`LearningMemory.tsx`、`VersionPassage.tsx`、`articles/DepthSwitch.tsx`、`articles/Reader.tsx`、`tests/r4-16.test.mjs`。完成后续：注册测试；校对 reader/DepthSwitch 与 ArticleSpec levels 一致。
- [ ] **T17 作者归因**：独占 `note_revisions.rs`、`artifacts.rs`、`personalization.rs`、`personalization/{authorship,diff}.rs`、`ArtifactEditor.tsx`、`NoteDialog.tsx`、`writing/Sources.tsx`、`tests/r4-17.test.mjs`。完成后续：注册测试；校对 AI 内容不入风格样本。
- [ ] **T19 修订影响与合并**：独占 `research_reports/{snapshot,publication}.rs`、`artifacts/reuse.rs`、`reports.rs`、`reports/{impact,merge}.rs`、`DeepResearch.tsx`、`ArtifactLibrary.tsx`、`reports/Changes.tsx`、`tests/r4-19.test.mjs`。完成后续：注册测试；验证 reuse.rs 门禁交互。
- [ ] **T18 风格与盲评**（依赖 T17）：待 T17 完成后启动；独占 `transformations.rs`、`artifacts.rs`、`TemplateManager.tsx`、`ArtifactEditor.tsx`、`personalization/style.rs`、`App` 组件、`writing/RuleReview.tsx`、`tests/r4-18.test.mjs`。
- [ ] Phase C 收尾：§8.2 全量门禁 + Phase C 回执 + STATE/WORKLOG/backlog 更新。

## Phase B（已完成）

- [x] T10–T15 全部集成；§8.2 15/15；场景 4/4（含 102 源）；回执 `verification/r4-integrated-20261215/PHASE-B-RECEIPT.md`。

## 进行中

- [ ] **T10（retrieval）**：最后一个运行中的 Agent；完成后核对所有权、注册 `tests/r4-10.test.mjs`、跑 library-search/index + lexical bench + §8.2。
- [ ] **T12 与 T14 交叉回归**：`learning-overviews.test.mjs:163`（R3-T11 context-plan excerpt 数）在 T12 改 `context_plan/studio.rs` 后失败；集成时判定契约更新还是回归。
- [ ] **reuse.rs 主张门禁行为验证**（集成者改两处；已 `cargo check` 一次通过）：跑 `tests/r4-03.test.mjs tests/artifacts.test.mjs tests/artifact-dependencies.test.mjs`，并在 `artifact-dependencies` 补「引用可解析但事实矛盾 → needs_review」一例。
- [ ] **场景全链**：`tests/ui-r4-scenario.mjs`（步骤见 `verification/r4-scenario-20261215/PLAN.md`）；App.tsx 挂载 `reports/Plan.tsx`、`learning/Explain.tsx`、`personalization/Inspector.tsx`（`articles/Reader.tsx` 已由 ArtifactEditor 挂载，`learning/Resume.tsx` 已在 LearningPath 内）。
- [ ] **Phase B 收尾**：§8.2 全量门禁 + 场景/规模回执 + STATE/WORKLOG/backlog last_note 更新。

## 已完成

- [x] 批次 2 模块预接线（articles/{spec,export}、learning/next_action）并编译通过。
- [x] `tests/scenario-fixtures.mjs` 基础与规模夹具（0 chunk「解析失败」模拟）。
- [x] 场景基线 `RED-baseline.json`（批注入证成立；plan/coverage 缺失 = T12 目标）。
- [x] **T12**：所有权核对通过；`policy.cjs` 加 `POST /api/notebooks/{}/report-plans`；`tests/r4-12.test.mjs` 与 `tests/r4-scenario.test.mjs` 注册；场景 API 段对 T12 隔离二进制 **2/2** 通过。
- [x] **T11**：所有权核对通过（store.rs/policy.cjs 未动）；`tests/r4-11.test.mjs` 注册；无迁移（bookkeeping 在 app_settings）。
- [x] **T14**：`tests/r4-14.test.mjs` 注册（6/6 GREEN；probe 假升级全部消除）；无迁移。
- [x] **T13**：5 条 article 路由已入 `policy.cjs`（route-parity 现全绿）；`tests/r4-13.test.mjs` 注册；所有权核对通过；无迁移。
- [x] **T15**：`tests/r4-15.test.mjs` 注册；所有权核对通过；无迁移。
- [x] typecheck 0、build:web 0（含全部 TS 改动）。
