# R4-T05 / R3-T18·T19·T20 回执 · 分离未作答、帮助和判分

- 日期：2026-12-15
- 原票：R3-T18（目标证据）、R3-T19（复习队列/提交时刻）、R3-T20（学习日志）· 增量：R4-T05 · 指标：Q09、Q11、Q15
- 源码：`23b627f` + 本次未提交工作树改动（并行工作线仍在改动其他文件；本票只改下表 5 个文件）
- 平台：Windows x64 · Node v26.13.1 · 本机模拟 provider，无真实付费请求 · schema v53 / bundle v22（未变）
- 核心 SHA256：修前 `b29d0e95c159cde3d3f3537ec5cf34ecef7da92ac23d37a77d2e6ef6359d5b0d`；修后 `417d811dc8853d7ca814c48347d267947b429594330ff6f7a995a2c8dc38f4dd`

## 1. 用户场景与验收

三题测验只答第一题（先看提示后答错），两题留空。修前三条都成 `incorrect`、`help:false`；现在：

- 两道空题按 `answer_state:"omitted"`、`grade:"unknown"` 报告，**不建负证据行**、不算错题证据、不驱动薄弱点；
- 已提示的错答保留 `help_seen:true`、`help_state:"hint"`，仍按错误处理但帮助不消失；
- 独立答对才产生 `independent`；旧作答（无帮助记录）保持 `unknown`，重绑幂等；
- 默认绑定不再“整卷入账”：只报告逐题观察，只有实答题目写证据；显式只选空题会被拒绝；异本目标服务端拒绝。

## 2. 修前 RED

| 证据 | 命令 | 退出码 | 结果 |
|---|---|---|---|
| 联合探针 | `ON_CORE_BIN=…/open-notebook-core.exe python -B agent-handoff/history/r4-20261215/R4/verification/probe.py` | 0（采集完成） | `agent-handoff/verification/r4-05-20261215/RED-probe.log`；`OBS bound {"n":3,"items":[{"answered":true,"kind":"incorrect","help":false},{"answered":false,"kind":"incorrect","help":false},{"answered":false,"kind":"incorrect","help":false}]}` |
| 新正式用例（修前二进制） | `ON_CORE_BIN=… node --test --test-concurrency=1 tests/r4-05.test.mjs` | 1 | `RED-tests.log`；失败断言 `tests/r4-05.test.mjs:125`：`only the answered question creates evidence`，`3 !== 1`；5/5 文件用例全失败 |

说明：探针第一次无 `ON_CORE_BIN` 运行时因并行工作线正编辑 `personalization/packing.rs` 触发 core 新鲜度检查（exit 1），与目标缺陷无关；随后固定刚构建的二进制重跑，学习路径代码未变。

## 3. 修后 GREEN

| 证据 | 命令 | 退出码 | 结果 |
|---|---|---|---|
| 新正式用例 | `env -u ON_CORE_BIN -u ON_PROJECT_ROOT -u ELECTRON_RUN_AS_NODE node --test --test-concurrency=1 tests/r4-05.test.mjs` | 0 | `GREEN-tests.log`：6 通过 / 0 失败 |
| 聚焦回归 | 同前缀，追加 `tests/learning-objectives.test.mjs tests/quizzes.test.mjs tests/learning.test.mjs tests/review-queue.test.mjs tests/learning-overviews.test.mjs` | 0 | `GREEN-focused-suites.log`：38 通过 / 0 失败 / 0 取消 / 0 跳过 |
| 联合探针 | `python -B agent-handoff/history/r4-20261215/R4/verification/probe.py` | 0 | `GREEN-probe.log`；`OBS bound {"n":1,"items":[{"answered":true,"kind":"incorrect","help":true},{"answered":false,"kind":"omitted","help":false},{"answered":false,"kind":"omitted","help":false}]}` |
| Rust 单元 | `cargo test --locked -p open-notebook-core --lib learning::` | 0 | 18 通过 / 0 失败（含 observation 新单元 4/4） |

新正式用例（`tests/r4-05.test.mjs`，6 条，真实 quiz/attempt/help HTTP 路径）：

1. 两空题 + 提示错答：`created=1`、`skipped=2`、响应 3 条观察；空题 `kind:"omitted"`、`evidence_id:null`、无负证据行；已答题 `incorrect`+`help:true`；队列只按 1 条实答计。
2. 后续独立答对（不同作答）产生 `independent`，先前 `incorrect` 行仍在、未过期；队列以新独立答案为依据。
3. 同本无关目标默认只收实答（`created=1`、`skipped=2`，非三条）；显式只绑空题被拒；异本目标被服务端拒绝且不泄露标题；重绑幂等。
4. 旧作答（`help_tracked=0`）全为 `unknown`，重绑不追认为独立。
5. 多选空数组、填空空白字符按遗漏处理；不属于本题的 question_id 返回输入错误。
6. 模拟修前旧行（空题被记成 incorrect、提示错答 help_seen=0）：重绑同 id 就地降级为 `unknown` 并修正帮助位，`reconciled=2`，不删除、不重复计数。

## 4. 改动

| 文件 | 内容 | SHA256 |
|---|---|---|
| `crates/notebook-core/src/learning/observation.rs` | 填实（原为 stub）：显式 `AnswerState`/`HelpState`/`Grade`/`Observation`；`answer_state`（空数组、空白、重复键、非字符串按未答/不可读处理）、`help_state`（hint/evidence=hint，reasoning/answer=solution，未追踪=unknown，未知记录=unknown）、`attempt_observations` 从 `answers_json`+`result_json`+`quiz_attempt_help` 重算；帮助一次批量读取。无新表、无迁移 | `c51035be…` |
| `crates/notebook-core/src/learning/objectives.rs` | `bind` 改为按观察写证据：默认报告整卷但只为实答建行；`omitted` 不入库；`help_seen` 由帮助事件重算（答错也保留）；旧空题 incorrect 行就地降级 unknown；响应加 `skipped`/`reconciled`/`selected_count` 与逐题 `answer_state`/`help_state`/`grade`/`reason`/`evidence_id` | `397d7e95…` |
| `apps/desktop/src/LearningGoals.tsx` | 选择作答后读取真实作答并显示“未作答 N 题”；绑定时显式提交已答题目 id；提示区分绑定数与未答数；保留“绑定整份作答”名称与原有成功/幂等文案 | `5d95af36…` |
| `apps/desktop/src/QuizStudio.tsx` | 交卷头显示“未答 N 题（不计错，也不计独立证据）” | `4cb1fc36…` |
| `tests/r4-05.test.mjs` | 新增 6 条正式回归（上节） | `90d1dd0d…` |

设计决定：观察值不落新列，全部在绑定时从既有 attempt/help 记录重算；不迁移 schema（风险条款“旧分数口径变化”按“明确降级、不删旧行、不追认独立”收敛）。显式选择走 `question_ids`，服务端仍以提交记录为准，客户端不能伪造种类。

## 5. 验收逐条

| 验收 | 判定 | 证据 |
|---|---|---|
| 旧尝试可追溯，v2 独立错误仅计实答，重绑幂等 | PASS | 用例 1/2/6；旧行保留 id 就地降级；`created 1→0`、`evidence_id` 不变 |
| 正例成立：有提示错误1，未答2 | PASS | 探针 `OBS bound` 行 + 用例 1（`created=1, skipped=2`，`help:true`） |
| 反例被阻止或明确降级：三条错误或提示消失 | PASS | 用例 1（无三错）、3（显式空题拒绝）、6（旧三错行降级）；帮助不再丢失 |
| 操作验证：按提示答错，打开错题本和学习日志 | 部分 Not Run | 学习目标面板/队列/路径/测验 UI 已跑（4 个套件 PASS）；错题本与答后题卡仍由 `quizzes/wrong.rs`、`quizzes/AttemptQuestions.tsx` 按 `feedback.correct` 渲染，空题会显示“错误”，这两个文件不在本票所有权内，交由集成者跟进 |
| 单元：遗漏、多选空数组、空白字符与错误提示 | PASS | 用例 5 + observation.rs 单元 |
| 集成：真实 HTTP 交一题加两空，再绑异目标 | PASS | 用例 1/3 |
| 性能：100题单次批量加载帮助，计 SQL 次数 | PASS（源码级计数） | `a_hundred_questions_load_help_in_one_batch`：100 题、帮助批读 1 次；非墙钟基准 |

## 6. 性能记录

`observation::tests::a_hundred_questions_load_help_in_one_batch`：100 题、98 题实答、100 条帮助记录，`attempt_observations` 返回 100 条观察，测试内计数器显示帮助读取恰 1 次（绑定路径每次尝试另加 1 次 attempt 读与每题 1 次落库/回读，与题量线性）。未跑 100 题端到端排队耗时——Not Run。

## 7. 兼容与回滚

- 兼容：无 schema/迁移变化（v53 / bundle v22），`objective_evidence` 列不变；旧行可读，绑定重算只在用户重绑时发生。
- 已知边界：修前已把空题写成 incorrect 的旧库，在用户重绑该目标前，详情/队列仍会显示旧种类（行未删）；重绑即就地降级为 unknown。
- 回滚：还原 `objectives.rs`、`observation.rs`、`LearningGoals.tsx`、`QuizStudio.tsx` 并删除 `tests/r4-05.test.mjs`，`cargo build --locked -p open-notebook-core`。已降级的旧行不会自动还原（数据仍是可追溯的 unknown），无其他数据回滚。

## 8. Not Run 与剩余

- §8.2 全量门禁、`cargo test --workspace`：按任务边界未跑（只跑聚焦套件与 `--lib learning::`）。
- 真实付费模型、真人手工操作、跨平台、安装升级：Not Run。
- 错题本/答后题卡把空题显示为“错误”：文件所有权外；建议集成者在 `wrong.rs` 用观察状态跳过 `omitted`，并在 `AttemptQuestions.tsx` 显示“未作答”。
- 修前旧库中未被重绑的空题错误行：不会在读取时自动降级（避免动读取端 SQL/策略位置）。
- `package.json` 未改：`tests/r4-05.test.mjs` 需集成者注册进 `test:integration`。

## 9. 日志与摘要

- `RED-probe.log` `8adff3f0…`、`RED-tests.log` `1f954471…`、`GREEN-tests.log` `3f42fd7b…`、`GREEN-focused-suites.log` `626dd72d…`、`GREEN-probe.log` `bad17e34…`
- UI：`ui-learning-objectives.log`、`ui-learning-path.log`、`ui-review-queue.log`、`ui-quizzes.log` 均 exit 0；`npm run typecheck` 0；`npm run build:web` 0（dist 供上述 UI 套件）。
