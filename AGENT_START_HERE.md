# Open Notebook RS 开发交接 · R3 队列（2026-12-11）

你接手的是一款本地优先的研究笔记桌面应用，沿用现有 Rust core、SQLite、Electron 与 React。**本文件是唯一活动入口。**

**产品范围（2026-12-15）**　按 [STATE.json](agent-handoff/STATE.json) 的 `release_scope` 交付个人本地桌面版。多人协作、云同步、移动端不再开发或验收。R3-T27、T28、T32 仅保留历史，不计入待办、成熟度或发布阻塞。原始台账保留 35 张卡，桌面范围为 32 张。单机备份恢复、手动导入导出、桌面音频和可选模型服务继续保留。

交给 Pi Agent 时可复制[启动提示词](agent-handoff/PI_AGENT_PROMPT.md)。[后续开发与验收手册](agent-handoff/PI_AGENT_GUIDE.md)提供按票复现、专项断言、全量门禁、证据归档与交接步骤。实际任务和下一票仍由下方 R3 台账决定。

**2026-12-16 下午复审**　[当前全项目审查](agent-handoff/PI_REVIEW_20261216_PM.md)和[风格面板专项](agent-handoff/UI_CRITIQUE_20261216_PM.md)记录新样本。下一票 R3-T19，按[复现指引](agent-handoff/PI_REVIEW_20261216_PM.md#run)检查复习策略、报告、写作授权和视觉体验。以最新 STATE 及原 R3 依赖为准。

**2026-12-15 晚交付**　T16 断点已闭环：固定修订导出证据资格、计划/成品页按稳定 ID 合并（删页不复活、手改保留）、目标用途核心起草与未填模板门禁；并行完成 T15 测量/保存回跳与 T20/T23 默认副本位置；schema v53 入链，§8.2 全量 14/14，T12 候选优化实测（高频词 0.56–0.65×，质量不变，慢状态门槛如实失败）。回执见 [r3-t16-desktop](agent-handoff/verification/gates-20261215/r3-t16-desktop/RECEIPT.md) 与 [perf](agent-handoff/verification/gates-20261215/perf-candidate-r3/RECEIPT.md)。该回执当时的断点为 R3-T17。

## 当前状态

- **活动队列**：`agent-handoff/review/development_backlog.json` 的 35 张 R3 任务卡（M0–M5）。配套依据是 `agent-handoff/review/issue_register.json`、`evaluation_plan.json`、`task_dependency_graph.json`、`feature_matrix.csv/json`、`r2_closure.json` 与 `agent-handoff/contracts/` 的三份设计合同。
- **首个产品代码任务**为 R3-T02。最新进度以 [STATE.json](agent-handoff/STATE.json) 的 checkpoint 为准，下一张票由 next_ticket 指定。
- **版本**：SQLite schema v53、bundle v22；旧工作区与 v1–v22 原生 JSON 保持可读。迁移号自 v54 起由集成者单一分配。
- **历史归档**：R1/R2 的队列、任务卡与评审章节在 `agent-handoff/history/r1r2-2026-12-11/`，只作设计背景，不再是指令来源；不要从旧的 T03-A 或 R2 第一张卡重新开始。
- **本轮边界**：真实付费模型、真实安装包与 macOS/Linux 验收一律 **Not Run**；未授权、无预算的事项不要自行执行。DeepTutor 只作协议级参考，不引入 Python/Next 运行时。

## 可直接发给开发 Agent 的指令

> 读取根目录 `AGENT_START_HERE.md`、`agent-handoff/STATE.json` 和 `agent-handoff/r4/README.md`，运行两项一致性检查，按 checkpoint.next_ticket 核对原票、关联增量与回执。先用正确契约复现失败，再修改生产代码。各诊断的退出码含义以相应脚本和回执为准。

## 第一次打开仓库

1. 跑一致性门禁（无需模型与网络）：

~~~bash
python scripts/check-handoff-consistency.py             # 台账一致
python scripts/check-handoff-consistency.py --self-test # 门禁能拒绝注入冲突
python scripts/check-r4-integration.py --self-test      # 只读校验 R4 摘要、双向关联与范围
~~~

2. 按[本轮复现方法](agent-handoff/PI_REVIEW_20261216_PM.md#run)运行新增四份脚本，保留[上午六份脚本](agent-handoff/PI_REVIEW_20261216.md#run)作为已通过的回归。采集类诊断的退出码 0 仅说明采集完成，仍要核对逐项结果。

3. 若需回查 R3 早期问题，可单独复现以下历史反例（需要已构建的 core）。

~~~bash
cargo build --locked -p open-notebook-core
export ON_PROJECT_ROOT="$PWD"
export ON_CORE_BIN="$PWD/target/debug/open-notebook-core"
export ON_REVIEW_OUTPUT="$PWD/test-output/r3-diagnostics"
node --test --test-concurrency=1 agent-handoff/verification/r3-diagnostics-20261211/core/production_core_probes.mjs
~~~

这四个历史反例故意断言缺陷仍存在，退出码 0 表示观察到原问题。修复后要看逐例输出，使用 `tests/claim-outcome.test.mjs`、`tests/research-reports.test.mjs` 和 `tests/research.test.mjs` 验收。

4. 读 `agent-handoff/STATE.json` 的 `current_ticket` / `next_action` / `checkpoint`，从断点继续。

## 判断证据

- source/static：代码与调用顺序；projection/selector：提取实际函数或 SQL 调度投影；production_http：真实临时 SQLite/路由 + 本地固定 provider；electron_ui：项目 harness 的真实 Electron；real_model / installer：本轮 Not Run。
- 诊断 exit 0 只说明缺陷复现；契约测试必须先 RED 后 GREEN，未跑真实模型或平台就写 Not Run。

## 从代码哪里进入

| 问题 | 先打开 | 当前票 |
|---|---|---|
| 回答里的数值引用归属 | `crates/notebook-core/src/grounded_reply.rs`、`grounded_reply/claims.rs` | R3-T02 |
| 深研证据与发布 | `research_reports/` 下的 `snapshot.rs`、`gaps.rs`、`publication.rs` 及 `research_candidates/publish.rs` | R3-T03/T04/T05/T06 |
| 视频场景与旁白/音频 | `video/` 下的 `preflight.rs`、`scene_revision.rs` 和 `publication.rs`，桌面端 `slides/sceneBindings.ts` | R3-T07/T08/T09 |
| 质量评测器 | `tests/eval/run-model-baseline.mjs` | R3-T10 |
| UI 门禁 | `tests/ui-*.mjs`、`tests/electron-harness.cjs` | R3-T30 |
| 选材与上下文预算 | `context_plan.rs`、`studio_evidence.rs` | R3-T11 |
| 任务与事件流 | `jobs.rs`、`job_steps.rs` | R3-T13 |

契约是**设计提案**，不是现存 API：`agent-handoff/contracts/`（CORE_CONTRACTS、STUDIO_LEARNING_CONTRACTS、RUNTIME_CONTEXT_CONTRACTS）。候选字段名与路由施工前先对齐现有实现。
| 全库文本检索 | `retrieval/lexical_index.rs`、`library_search/lexical.rs`、`tests/eval/lexical-bench.mjs` | R3-T12 |
| 深研任务与用量 | `research_reports/runtime.rs`、`usage_ledger.rs`、`TaskUsage.tsx` | R3-T13/T29 |
| 来源指南与覆盖 | `source_guide/plan.rs`、`context_plan/studio.rs`、`ContextCoverage.tsx` | R3-T11/T33 |
| 文档角色与定位 | `anchors/roles.rs`、`tests/eval/document-gold/` | R3-T14 |
| 成果库 | `artifact_catalog.rs`、`ArtifactLibrary.tsx`、`artifact-library/catalog.ts` | R3-T21 |

## 推进规则

- 依赖与并行以 `task_dependency_graph.json` 为准；`research_reports.rs`、`research_candidates.rs`、`video.rs`、`SlideEditor.tsx`、`learning*`、`context_plan.rs` 被多张卡共享，同一文件请串行。
- 不得跨 await 持有数据库事务；发布路径必须单事务；历史数据不得回填 cited/ready/已验证状态。
- 修改 Rust 生产源码或 Cargo 清单后，先 `cargo build --locked -p open-notebook-core`，再运行 Node 测试；使用独立 `CARGO_TARGET_DIR` 时用 `ON_CORE_BIN` 指明刚构建的二进制。
- 新增迁移版本时，同步更新启动接受的版本范围与现行版本断言，并让一致性门禁能拦住版本漂移（`scripts/check-handoff-consistency.py` 会读代码里的 schema/bundle 常量）。

## 每次交接要留下什么

更新 `agent-handoff/STATE.json` 的 `current_ticket`、`tickets`、`runs`、`checkpoint`，并在 `agent-handoff/WORKLOG.md` 按模板记录：

- 任务与原始问题：
- 修改文件与设计决定：
- 改动前 RED 反例（命令/输出）：
- 改动后 GREEN（命令/平台/退出码/回执）与全量门禁逐条退出码：
- 已验证范围与 Not Run：
- 数据兼容/回滚：
- 剩余问题与下一票、下一命令：

**每张票收尾必须跑一次全量门禁**（不只跑本票测试）：

~~~bash
cargo test --locked --workspace
npm run typecheck
npm run test:integration
npm run test:desktop
npm run test:baseline
npm run test:release
env -u ELECTRON_RUN_AS_NODE npm run test:ui
~~~

各步退出码逐条写进 `runs`。产品资料与评审材料的唯一活动台账就是本文件、`STATE.json` 与 `agent-handoff/review/`；历史上的一份旧入口已归档，不要并行维护第二套队列。
