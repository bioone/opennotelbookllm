# R4 Phase A 集成回执 · 可靠性基础（T01–T09、T21）

- 日期：2026-12-15 · 平台：Windows x64 · Node v26.13.1 · 本机模拟服务，无真实付费/外发
- 最终核心 SHA256：`3f2901567c0e17026141a5efed05a8617a4b1426c91f082a38f5ce7590af7d1b`
- 全量门禁：`test-output/pi/R4-phase-a-final/20261215-200204/`（15/15 exit 0）

## 1. 接入反例全部转绿（五份脚本逐一核对）

| 脚本 | 修前（intake 2026-12-15） | 修后 |
|---|---|---|
| `report-podcast-probes.mjs --enforce` | exit 1：5/7 失败 | **exit 0，7/7**（`r4-integrated-20261215/report-podcast.json`） |
| `workspace-probes.mjs --enforce` | exit 1：8/10 失败 | **exit 0，10/10**（`workspace.json`） |
| `import_identity_probe.mjs --strict` | exit 1：错绑洞见 | **exit 0**（drift 两种开关均隔离、0 次付费调用） |
| `comparison_gc_probe.mjs --strict` | exit 1：404 | **exit 0**（`after=200`，快照保留） |
| `probe.py` | exit 0 观察：记忆/学习/图表缺陷 | **exit 0，全部观测项符合契约**（`probe.log`） |

`learning_policy_probe.py` 仍为观察模式（`bad_first_date=demonstrated` 等），属 R4-T14/T15（Phase B）范围，本批未动，保留失败样本（`learning_policy.log`）。

## 2. 十个增量与回执

| 增量 | 关联 R3 | 正式回归 | 回执 |
|---|---|---|---|
| R4-T01 播客逐句派发/发布复核 | T17、T09、T13 | `tests/r4-01.test.mjs` 5/5（在途/末句/重连/入队/旧成品+重启） | `verification/r4-01-20261215/` |
| R4-T02 跨正文派生错绑 | T03、T05、T14 | `tests/r4-02.test.mjs`；strict 双开关 | `verification/r4-02-20261215/` |
| R4-T03 报告逐主张核证 | T02、T06、T16 | `tests/r4-03.test.mjs`；局限保留 | `verification/r4-03-20261215/` |
| R4-T04 撤销/历史/预算 | T11、T13、T29 | `tests/r4-04.test.mjs`；双点击删除确认 | `verification/r4-04-20261215/` |
| R4-T05 未答/帮助/判分 | T18、T19、T20 | `tests/r4-05.test.mjs`；省略不入错 | `verification/r4-05-20261215/` |
| R4-T06 图表共用序列 | T24、T25 | `tests/r4-06.test.mjs`；[null,-2,3] 语义 | `verification/r4-06-20261215/` |
| R4-T07 预算/并发/幂等 | T13、T29、T26 | `tests/r4-07.test.mjs` 5/5；槽位 1 峰值 1、同键异参 409、实发=账本 | `verification/r4-07-20261215/` |
| R4-T08 版本保留/迁移清单 | T14、T15、T22、T23、T25 | `tests/r4-08.test.mjs` 3/3；比较版本存活、防饥饿、清单披露 | `verification/r4-08-20261215/` |
| R4-T09 检索成本拆分 | T12、T31 | `tests/r4-09.test.mjs` 4/4；`stats.rs` 单测 4/4 | `verification/r4-09-20261215/` |
| R4-T21 评价体系 | T10、T14、T15、T23、T30、T31、T01 | `tests/r4-21.test.mjs` 7/7；门禁执行器拒绝虚假通过 | `verification/r4-21-20261215/` |

## 3. 全量门禁（最终，15/15）

handoff 0、selftest 0、r4check 0、buildCore 0、rust 0（**532/0**）、rebuild 0、fresh 0、typecheck 0、buildWeb 0、guards 0（20/20）、integration 0（**625/625**，含 r4-01/02/03/04/05/06/07/08/09/21）、desktop 0（28/28）、baseline 0（11/11）、release 0（18）、ui 0（`ui-validation.json` complete/passed，41 步）。

中途两次 UI 集成冲突已按新契约修正（非放水）：`ui-learning-memory` 改为「删除→确认删除」两步；`ui-wrong-answers` 在读取式投影就绪后再计数（并修 `tests/research/usage.mjs` 的 T07 `queued` 入场契约）。

## 4. 性能记录（均在并行 Agent 停止后独立运行）

- T07 槽位（6 深研 × 150 ms 模拟）：1/2/4 槽总耗时 1096/564/394 ms，每次 6 次调用无重复。
- T08 万版本回收：单次启动 58–85 ms 就绪，批次 200 条/启动，回收期间前台 GET 中位 3–4 ms（最大 ~160 ms 首请求毛刺）；安静基线 5 次 GET 共 8 ms。
- T09 插桩开销：explain 开关交替 5 轮，中位 3.71 → 3.68 ms（差 −0.03 ms，噪声内）。
- T01 逐句复核点查：median 0.033 ms / p95 0.040 ms。

## 5. 已验证 / Not Run

- 已验证：临时库真实 core HTTP、真实 Electron UI、故障注入、重启查库、真实导出字节、账本与预留、两套一致性门禁与自测。
- Not Run：真实付费模型与费用、人工听审/盲评、8 对延迟真人试验、真实安装包与 macOS/Linux、导入阶段（accept/parse/chunk/write/enqueue/commit）内部计时、100 句端到端吞吐、万点图表基准、Office 视觉渲染。均在各票回执中单列。
- 范围外：多人协作、移动端、云同步；R3-T27/T28/T32。

## 6. 交接位置

- 活动台账保持 R3 唯一：STATE.json / WORKLOG.md 已同步本批回执与运行记录；backlog 仅在相关原票 `last_note` 追加 R4 ID、指标与证据路径，不覆盖历史回执。
- 下一阶段：Phase B（R4-T10–T15）。首项建议 `python scripts/check-r4-integration.py --ticket R4-T10`；首个面向用户的成果按 r4/README：两篇有分歧的文献 + 一条批注 → 可回查报告与分层阅读。
