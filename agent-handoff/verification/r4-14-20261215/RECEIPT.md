# R4-T14 / R3-T18·T19·T20 回执 · 测量独立解释和迁移

- 日期：2026-12-15
- 原票：R3-T18（目标证据）、R3-T19（复习队列与提交时刻）、R3-T20（学习日志）· 增量：R4-T14 · 指标：Q09、Q10、Q11、Q12
- 源码：`23b627f` + 本次未提交工作树改动（四线并行；本票只动下表 9 个文件）
- 平台：Windows x64 · Node v26.13.1 · 本机模拟 provider，无真实付费请求、无新迁移（schema v53 / bundle v22 未变）
- 核心 SHA256：修前默认二进制 `0d401cbefa5a556fc5822e655bc287c5c611a714a5cdf3c8c75be9dae86cf1fd`（20:18）；修后默认二进制 `e8c517e4f764e9962ae52005d5848263045495070b1060938b8c8434f078c8d3`（21:11，锁解除后重建，GREEN 主证据）；隔离构建 `ee9e7fb6bf519d4129694f4d903f23da2d117679a0a406608489dc1f538f05cd`（`target/r4-14`，锁占用期间的替代）

## 1. 用户场景与验收

同一位学习者可能在卡片上认识一个词、能解释它，却在新的判断里用错它。修前：第一条作答时间损坏、题干换 ID 的 24 小时重复、错后一小时快速答对，都能把目标升到 `demonstrated`。现在：

- 回忆、理解、迁移分维度统计（`state_v2.dimensions`），题族与情境按已提交的题目蓝图推导（`state_v2.concepts`）；
- 升级只由两条独立证据支持：不同作答、**不同题族**、间隔 ≥24 小时、且**都在最后一次有效错误之后**；未翻面/未受帮助的独立正确才算数；
- 提交时间缺失或无法解析的记录保留可读，但 `time_trusted:false`、列入 `unknowns`，不参与跨日配对；时间无法核对的错误阻止升级而不是被排序吞掉；
- 新错误把相关独立证据标记为 `review_required`（“这里要复核”），快速答对不会抹掉错误；
- 目标详情给出可读说明：升级就写明两条例证（题族、情境、间隔）、未升级就列出具体缺少什么（`Explain.tsx`）；自评、把握度、打开原文都不构成独立证据。

## 2. 修前 RED

| 证据 | 命令（在仓库根） | 退出码 | 结果 |
|---|---|---|---|
| 原始探针 | `ON_CORE_BIN=…/target/debug/open-notebook-core.exe python -B agent-handoff/history/r4-20261215/R4/verification/learning_policy_probe.py` | 0（采集完成） | `RED-learning-policy.log`；`OBS {"control_1h":"developing","bad_first_date":"demonstrated","identical_question_24h":"demonstrated","then_error":"needs_practice","one_new_correct_one_hour_after_error":"demonstrated"}` —— 三处不该升级都升级 |
| 正式用例（修前二进制） | `env -u ON_PROJECT_ROOT -u ELECTRON_RUN_AS_NODE ON_CORE_BIN=…/target/debug/open-notebook-core.exe node --test --test-concurrency=1 tests/r4-14.test.mjs` | 1 | `RED-tests.log`；6/6 失败：`(a)` 坏日期仍 `demonstrated`；`(b)` 同题新 ID 仍 `demonstrated`；`(c)` 错后一小时仍 `demonstrated`；`(d)` 无 `state_v2`（`Cannot read properties of undefined`）；`(e)` 无 `confidence` 字段；`(f)` 逆序绑定改变判定 |

RED 用例先按真实 HTTP 路径写入：出题、作答、绑定目标证据、查询复习队列与目标详情；时间用临时 SQLite 直接钉在 `quiz_attempts.updated_at` 上（与 R3-T19 的既有方法一致）。

## 3. 修后 GREEN

| 证据 | 命令 | 退出码 | 结果 |
|---|---|---|---|
| 正式用例 | `env -u ON_CORE_BIN -u ON_PROJECT_ROOT -u ELECTRON_RUN_AS_NODE node --test --test-concurrency=1 tests/r4-14.test.mjs` | 0 | `GREEN-tests-default.log`：6 通过 / 0 失败 |
| 聚焦回归 | 同前缀，追加 `tests/r4-05.test.mjs tests/learning-objectives.test.mjs tests/learning.test.mjs tests/review-queue.test.mjs tests/learning-overviews.test.mjs` | 1 | `GREEN-focused-suites-default.log`：36 项 35 通过 / 1 失败；唯一失败是 `learning-overviews.test.mjs:163` 的 `R3-T11: focus reaches the middle of a long source…`（上下文窗口/发送摘录），属并行工作线的 `context_plan/studio.rs`（20:27 起改动），与本票代码路径无关；同一用例在 20:18 旧二进制上通过，本票学习改动不涉及 dispatch |
| 原始探针 | `env -u ON_CORE_BIN -u ON_PROJECT_ROOT -u ELECTRON_RUN_AS_NODE python -B agent-handoff/history/r4-20261215/R4/verification/learning_policy_probe.py` | 0 | `GREEN-probe-default.log`；逐字段：`same_prompt_a_b:true`、`different_ids:true`、`control_1h:developing`、`bad_first_date:developing`（修前 demonstrated）、`identical_question_24h:developing`（修前 demonstrated）、`then_error:needs_practice`、`one_new_correct_one_hour_after_error:developing`（修前 demonstrated） |
| Rust 单元 | `cargo test --locked -p open-notebook-core --lib learning::` | 0 | `GREEN-rust-learning-default.log`：35 通过 / 0 失败（含本票新增 25 个纯函数单元：rubric 4、policy 13、state_v2 8） |
| UI 类型 | `npx tsc --noEmit -p apps/desktop/tsconfig.json` | 0 | 含新增 `Explain.tsx` 与两处改动 |

## 4. 改动

| 文件 | 内容 | SHA256 |
|---|---|---|
| `crates/notebook-core/src/learning/rubric.rs`（stub 填实） | 题族/情境/可核对要点推导：题干规范化（空白、大小写、标点）→ FNV-1a 稳定键；引用 `source_id` 集排序去重 → 情境键；`rubric_points` 优先、否则存题 `explanation`，只暴露计数 | 见 `source-hashes.txt` |
| `crates/notebook-core/src/learning/state_v2.rs`（stub 填实） | `STATE_MODEL_VERSION=2`；`Confidence`/`Verdict`（自报把握度永不改判，高把握答错仍是错误）；`confidence_of` 保守解析；三维度扫描；按 (题族,情境) 的概念向量；新错误标记 `review_required`；升级说明（pair/held/unknowns），纯函数、与读时钟无关 | 同上 |
| `crates/notebook-core/src/learning/policy.rs` | 事件加 `family/family_label/context/context_sources/evidence_id`；`order_events` 共享全序；`promotion_pair` 单一规则（不同作答、不同题族、≥24h、都在最后错误之后、无未定时错误）；`held_reasons` 逐条解释未升级；未定时记录不参与跨日证明；`POLICY_VERSION` 保持 1（队列契约与 R3-T19 断言），语义升级由 `state_model_version` 标识 | 同上 |
| `crates/notebook-core/src/learning/objectives.rs` | `EvidenceDetail` 加 `quiz_revision/family/family_label/context/context_sources`；从 `quiz_revisions.questions_json` 按修订缓存推导（不落库）；`assess` 返回 `details`+`vector`；目标详情加 `state_model_version`/`state_v2`；历史行加 `time_trusted/family/context/…`；绑定响应加同字段与 `confidence/confidence_note`，kind 统一走 `state_v2::verdict`（委托 observation） | 同上 |
| `crates/notebook-core/src/learning/projection.rs` | 排序与 policy 全序一致（加入 family）；目标投影复用 `assess` 的当前行，附 `state_model_version`/`state_v2`；进度、计划一并带版本 | 同上 |
| `apps/desktop/src/learning/Explain.tsx`（新） | “为什么是这个状态”：升级就写两条例证与间隔、未升级就列原因；三维度、题族/情境与 `review_required`、未计入记录；只渲染服务端结果 | 同上 |
| `apps/desktop/src/LearningGoals.tsx` | 队列说明写明升级条件；目标详情嵌入 `Explain`；证据行显示未可信时间与题族/要点数 | 同上 |
| `apps/desktop/src/StudySession.tsx` | 翻面前提供“仅本地草稿”的先写解释；翻面后明确标注“记住了”只作复习自评、不构成独立通过证据、不提升目标状态 | 同上 |
| `tests/r4-14.test.mjs`（新） | 6 条真实 HTTP 用例：坏日期、同题新 ID、错后一小时、新情境隔日保持并保留反证、高把握误答、逆序绑定幂等 | 同上 |

设计决定：

- **无迁移**。题族/情境/要点全部在读取时从已提交的 `quiz_revisions.questions_json` 重算；可信时间是 `quiz_attempts.updated_at`（提交时服务端写入）。若未来要把“可核对解释点”作为用户可编辑量，需独立子表与迁移，本票不做。
- **不信任客户端自报**。`Answer` 结构拒绝未知字段，因此把握度只能来自已存记录；`verdict` 委托 `observation::evidence_kind`，自报只显示、不改判。
- **`POLICY_VERSION` 保持 1**：`review_queue` 的 5 处既有断言与 ICS 导出读取它；本票把规则升级显式记为 `state_model_version=2`。集成者若要统一版本号，需同时更新 `tests/review-queue.test.mjs`、`tests/learning.test.mjs`、`tests/learning-relations.test.mjs`（本票所有权外）。
- 详情 JSON 不新增 `explanation`/`citations`/`accepted_answers`/`correct_option_ids` 子串，R3-T18 的答案键泄漏断言保持有效。
- **说明与判定同源**：`state_v2` 只在判定状态确实为 `demonstrated` 时展示升级 pair（最新一条带提示的作答仍可把状态压在 `not_assessed`，说明不得承诺没有发生的升级）；pair、held、unknowns 都由 `policy` 的同一规则函数产出。

## 5. 验收逐条（对应票面）

| 验收 | 判定 | 证据 |
|---|---|---|
| 无证据升级 0 | PASS | 用例 (a)(b)(c)(e)；三个探针字段由 demonstrated → developing；`promotion_pair` 无证据不升级 |
| 跨日保留可解释且不吞反证 | PASS | 用例 (d)：跨情境 pair 注明证据、间隔、题族/情境差异；随后错误 → `needs_practice`，历史与反证都保留；新错误标记 `review_required` |
| 正例：无提示跨情境达标，隔日保持 | PASS | 用例 (a) 修复日期后、用例 (d) 初始：不同题族、不同来源情境、25 小时、均在最后错误之后 → `demonstrated` |
| 反例被阻止：题干换 ID 就叫迁移 | PASS | 用例 (b)：同题干新 ID 24 小时 → `developing`，原因“同一题族”；探针 `identical_question_24h:developing` |
| 单元：坏日期、跨日边界、同题改写、高信心误答 | PASS | `GREEN-rust-learning-default.log`（35/0，含新单元）；探针 + 用例 (a)(b)(c)(e) |
| 集成：重放 probe、真新情境、逆序绑定 | PASS | `GREEN-probe-default.log`；用例 (d)(f) |
| 操作验证：讲给同事后判断另一站点例子并看说明 | 部分 Not Run | `Explain.tsx` 把升级/保持原因、维度与题族/情境呈现给用户；真人讲解与另一站点判断未执行 |

## 6. 性能记录

未跑 1 万事件投影基准（票面性能验证）——Not Run。实现上是 `order_events` 的一次排序 + 概念 `BTreeMap` 单遍扫描，新增读取为每个题目修订一次 `questions_json` 查询（按 quiz revision 缓存），绑定路径每题一次答案读取；无墙钟依赖，重复读取逐字节一致（用例 (a) 末、R3-T19 重放断言均通过）。

## 7. 环境说明：默认二进制被并行工作线占用（已在 21:11 解除）

20:18–21:11 期间，默认 `target/debug` 多次报 `failed to remove open-notebook-core.exe: 拒绝访问`：两个仍存活的测试核心 `--data-dir ...\on-r4-11-legacy-JFHwWD`、`on-r4-11-restore-4TaXDe`（父进程 node 仍存活）占用该文件。按手册不终止无关进程，期间改用隔离 `CARGO_TARGET_DIR=target/r4-14` 构建并验证（`GREEN-tests.log`、`GREEN-focused-suites.log`、`GREEN-probe.log`、`GREEN-rust-learning.log`）。21:11 锁解除后已重建默认二进制并按任务指定命令重跑主证据（`*-default.log`、`GREEN-rust-learning-default.log`），结论一致。

## 8. Not Run 与剩余

- 聚焦套件唯一失败 `learning-overviews.test.mjs:163`（R3-T11 上下文发送摘录）：属并行工作线 `context_plan/studio.rs`，需其收口后复跑；已复现“旧二进制通过、当前源失败”对照，与本票学习改动无关。
- 1 万事件投影性能、真人用户验证、UI 自动化（`test:ui`）、真实模型与跨平台：Not Run（本票按指示不跑 §8.2 全量门禁）。
- 未注册 `tests/r4-14.test.mjs` 到 `package.json`（所有权外，交集成者）。UI 测试建议：在 `tests/ui-learning-goals.mjs` 断言 `[data-state-model="2"]`、`[data-promotion-pair]`、`[data-concept-review="true"]` 与“未升级原因”列表。

## 9. 兼容与回滚

- 兼容：schema v53 / bundle v22 不变；`objective_evidence` 列不变；旧行照常可读，`time_trusted`/题族字段为读取时推导；`review_decisions` 追加行保留，`policy_version` 仍为 1。
- 回滚：还原 `policy.rs`、`objectives.rs`、`projection.rs`、`rubric.rs`、`state_v2.rs`、`LearningGoals.tsx`、`StudySession.tsx`，删除 `Explain.tsx` 与 `tests/r4-14.test.mjs`，重建 core 即可；不改库内数据。

## 10. 文件与日志摘要

- `source-hashes.txt`（9 个改动文件）、`binary-hashes.txt`（修前/修后二进制）
- 主证据：`GREEN-tests-default.log`、`GREEN-probe-default.log`、`GREEN-focused-suites-default.log`、`GREEN-rust-learning-default.log`；锁占用期间：`GREEN-tests.log`、`GREEN-probe.log`、`GREEN-focused-suites.log`、`GREEN-rust-learning.log`；反例：`RED-learning-policy.log`、`RED-tests.log`
- 复现命令（均已按默认路径执行，无需 `ON_CORE_BIN`）：

```bash
CARGO_BUILD_JOBS=3 cargo build --locked -p open-notebook-core
env -u ON_CORE_BIN -u ON_PROJECT_ROOT -u ELECTRON_RUN_AS_NODE node --test --test-concurrency=1 \
  tests/r4-14.test.mjs tests/r4-05.test.mjs tests/learning-objectives.test.mjs tests/learning.test.mjs \
  tests/review-queue.test.mjs tests/learning-overviews.test.mjs
python -B agent-handoff/history/r4-20261215/R4/verification/learning_policy_probe.py
```
