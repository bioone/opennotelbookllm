# R4-T07 / R3-T13 · R3-T29 · R3-T26 回执 · 预算、并发与重试身份

- 日期：2026-12-15
- 原票：R3-T13（深研任务与用量）、R3-T29（用量视图）、R3-T26（任务重试）；增量：R4-T07 · 指标：Q19、Q23
- 平台：Windows x64 · Node v26.13.1 · 本机模拟 provider，无真实付费请求
- 核心 SHA256：修前对照 `fa6e224591b1b77a3b869a4cad12d41ad16c87b25b25fb27a723fca7f21c3054`（含 T01 修复、未含 T07 修复）；修后 `110a9822364b8674f5d4b31db86cfed2c9ce644fb30614171a46e7882d30deae`
- 说明：本票与 5 个并行 Agent 同树推进；上述修后核心由 T07 源码构建，之后其他 Agent 的编辑不影响本回执结论。

## 1. 缺口与验收

| 缺口 | 旧行为（接入复现） | 应当成立 |
|---|---|---|
| 并发 | `ON_JOB_CONCURRENCY=1` 时 3 个深研同时在途（模拟服务峰值 3） | 限 1 时峰值 ≤ 1，排队可见 |
| 幂等 | 同键改选源静默沿用旧结果（`changedReturnsFirst:true, conflict:false`） | 同键同参复用一次；同键异参 409，不重复计费 |
| 输出上限 | 报告首个摘要调用未发上限，账本记 8192（`requestLimit:null, ledgerLimit:8192`） | 适配器实发上限与账本一致 |

## 2. 改动

| 文件 | 内容 |
|---|---|
| `crates/notebook-core/src/research_reports/runtime.rs` | 深研任务先落 `queued` 并立即回执；取共享槽位后再原子 claim 为 `running`；取槽前已取消的任务不再派发 |
| `crates/notebook-core/src/job_steps.rs` | digest 幂等键改为「同键同规范化 recipe 才复用」；`source_ids` 排序去重，异参 409 |
| `crates/notebook-core/src/providers.rs` | OpenAI 兼容适配器始终发送生效输出上限（`max_tokens` 或官方 `max_completion_tokens`），与账本 `output_limit` 一致 |

未改 schema（v53 / bundle v22 不变）；未改 Studio 既有取槽逻辑（`studio_jobs` 原本已排队取槽，本票新增跨类共享验证）。

## 3. RED

- 接入反例：`windows-probes.txt` / `intake.json`（核心 625c3123）——`workspace-probes` 退出 1，`simultaneousMockRequests=3`、`changedReturnsFirst=true/conflict=false`；`report-podcast-probes` 退出 1，`requestLimit=null, ledgerLimit=8192`。
- 正式测试 RED：`tests/r4-07.test.mjs` 对修前核心 `fa6e2245` 运行 4/4 失败（`RED-r4-07-tests.log`）：入场回执为 `running` 且峰值 3；同键异参未 409（Missing expected rejection）；首个报告摘要调用未发上限；排队中取消仍会派发。

## 4. GREEN

- `tests/r4-07.test.mjs` **5/5**（`GREEN-r4-07-tests.log`）：并发限 1 时 3 个深研全部 `completed` 且模拟服务峰值 1、入场回执 `queued`；同键异序复用同一 job、同键异源 409 且不触达 provider；每个 chat 请求实发上限与账本逐行一致；排队中取消后释放槽位也不派发；深研与 Studio（播客提纲）共享同一槽位池。
- `workspace-probes.mjs --enforce`：`sameKey=true`、`changedKeyConflict=true`、`concurrency=true`（`parallel.simultaneousMockRequests=1`，`idempotency.changedReturnsFirst=false`）。整体仍退出 1，仅剩 T08 迁移清单字段（`tableListed/analysisListed/pageListed`）。
- `report-podcast-probes.mjs --enforce`：**退出 0**，全部 7 个断言通过，含 `outputBound=true`（`requestLimit=8192 == ledgerLimit=8192`）与 T01/T03 字段。
- 聚焦回归 **79/79**（`focused-tests.log`）：`tests/r4-07`、`job-steps`、`research-reports`、`research`、`job-notifications`、`grounded-refusals`、`eval/model-baseline`。

## 5. 兼容与回滚

- 兼容：同键同请求行为不变；深研入场多了一个可观察的 `queued` 状态（客户端本就轮询任务）；旧账本 `output_limit` 已记录，本次只是让实发与之一致。
- 回滚：还原上述 3 个文件并重建 core；无需数据回滚。

## 6. Not Run

- 1/2/4 槽吞吐、公平性与等待 p95：**已完成**（隔离时段）——见下节；本票闭环。
- 真实付费模型、真实断连/重启的端到端人工操作：Not Run；重启后的中断判定沿用既有 `job-steps`/`job-notifications` 回归（本票聚焦回归已通过）。

## 7. 性能记录（隔离时段，6 个深研 × 150 ms 模拟调用）

`slot-throughput.mjs` → `perf-slot-throughput.json`：

| 槽位 | 总耗时 | 首次完成 | 完成 P95 | 完成离散 | mock 调用 |
|---|---|---|---|---|---|
| 1 | 1096 ms | 208 ms | 1097 ms | 845 ms | 6 |
| 2 | 564 ms | 258 ms | 619 ms | 361 ms | 6 |
| 4 | 394 ms | 259 ms | 435 ms | 189 ms | 6 |

吞吐随槽位扩展（1→2→4 近似 2.8×/1.4×），无重复派发；等待离散随槽位下降。测量为队列自身开销，不含真实 provider 方差；无其他高负载并行。
