# R4-T01 / R3-T17 回执 · 播客逐句派发与发布复核

- 日期：2026-12-15
- 原票：R3-T17（播客分段配音）· 增量：R4-T01 · 指标：Q23
- 源码：`23b627f` + 本次未提交工作树改动（见下）
- 平台：Windows x64 · Node v26.13.1 · 本机模拟 provider，无真实付费请求
- 核心 SHA256：修前 `625c3123d0787b946d858287c5bb1b669761cd62a758696f4d42396669b02e57`（与 intake 一致）；修后 `279ae365b9850eb1b2f75ea9b0fdfb5393c1dcf6a5c5a236ecab762cc8125696`

## 1. 用户场景与验收

选定一份资料、审核三句台词后开始合成。首句已送入模拟配音、尚未返回时解除资料关联。要求：只发 1 次请求、解绑后新增 0 次、不发布音频与时间线、已发请求留在账本、未发预留释放、旧成品指针与文件不变、重开节目显示需重审。解绑后再关联同一来源不得让旧任务恢复。

## 2. 修前 RED

- 联合脚本：`node agent-handoff/history/r4-20261215/R4/verification/report-podcast-probes.mjs --enforce`
- 原始输出：`RED-report-podcast.json`（exit 1）
- 当时 T01 字段：`duringDispatch=false`、`duringPublish=false`（`during.calls=3`、`callsAfterUnlink=2`、`dbBeforeDetail={voiced,audio:1,timeline:1}`）
- 对照字段已绿：`control=true`、`preRevoked=true`；`noContradictionSupport/noSilentTruncation`（T03）与 `outputBound`（T07）仍红，属各自票，未改动。

## 3. 修后 GREEN

- 同一命令：`GREEN-report-podcast.json`，核心 `279ae365…`
- T01 四个字段：`control=true`、`preRevoked=true`、`duringDispatch=true`、`duringPublish=true`
- `during`：`calls=1`、`callsAfterUnlink=0`、`status=failed`、`dbBeforeDetail={needs_review, audio:0, timeline:0}`、`usage.request_count=1`
- 联合脚本整体仍 exit 1，只因 T03/T07 断言未修（按接入指引保留整体失败，不降低其他检查）。

## 4. 改动

| 文件 | 内容 |
|---|---|
| `crates/notebook-core/src/podcast/scope.rs` | `Entry` 增加可空 `link_revision`（成员代次）；`linked_source` 读取 `notebook_sources.chat_revision`；`check_links`/`stale`/`verify_unchanged` 增加代次比较；`dispatch` 冻结当前代次。旧 scope 无该字段时沿用版本检查 |
| `crates/notebook-core/src/podcast.rs` | 取槽并 claim 后、首句派发前整体复核；每句实际派发前 `ensure_scope_current`（一次节目存在性 + 成员/版本点查）；发布写事务内先 `verify_unchanged` 再写音频/时间线 |
| `crates/notebook-core/src/jobs/speech.rs` | 撤销/版本变化类失败显示为「来源资料已撤销或变化，配音已停止，请重新审阅台词」，不再落到泛化文案 |
| `apps/desktop/src/PodcastStudio.tsx` | 失败提示附带「已发 N 句，未发 M 句」 |
| `package.json` | `test:integration` 注册 `tests/r4-01.test.mjs` |
| `tests/r4-01.test.mjs` | 新增 5 条正式回归（下节） |

设计决定：撤销发生在既有 async 路径中，不能靠 GET 详情事后改状态；成员代次复用 v4 已有的 `chat_revision`（重连即换新代次），因此「解绑再重连」可判定。网络请求期间不持有 SQLite 写事务；发布与复核同一写事务。

## 5. 正式回归（tests/r4-01.test.mjs，5/5 通过）

1. 首句在途解绑：1 次请求、解绑后 0 次、job failed、账本保留 1、预留释放 0、无音频/时间线、重启后状态不回弹。
2. 末句在途解绑：第 3 句已发（3 次）但发布事务拒写，无音频/时间线。
3. 在途解绑+重连：代次变化，仍发 1 次后停止，不发布。
4. 入队前解绑+重连：409，0 次请求，旧脚本审核不继承。
5. 旧成品保护：已成功发布的节目在重合成被撤销时，`audio_name`、时间线 ID 与音频字节均不变。

聚焦回归：`tests/r4-01 + podcast-segments + podcast + podcast-voice + podcast-playback + podcast-recording` 共 **27/27 通过**（`focused-tests.log`）。
UI：`node tests/ui-podcast-lines.mjs` PASS（`ui-podcast-lines.log`），含失败提示可见、旧节目仍可播放。
Typecheck / build:web：exit 0。

## 6. 性能记录

`perf-guard-probe.mjs` → `perf-guard.json`：每句新增的 1 次节目存在性 + 1 次成员/版本点查，100 次样本 median **0.033 ms**、p95 **0.040 ms**（合计约 4 ms/100 句，不含 HTTP/JSON 与调度）。
未跑：100 句端到端排队吞吐——标 Not Run。

## 7. 兼容与回滚

- 兼容：`link_revision` 为可选字段，旧 `source_scope` 反序列化为 `None`，仅按原有版本检查工作；无迁移、无 schema 版本变化（仍是 v53 / bundle v22）。
- 回滚：还原上述 5 个文件并 `cargo build --locked -p open-notebook-core`；无需数据回滚。

## 8. Not Run 与剩余

- 真实付费模型、真人用户手工操作（UI 解绑路径未自动化）、100 句端到端吞吐：Not Run。
- 联合脚本 T03（错数核证/局限保留）与 T07（输出上限/并发）断言仍红，分别由对应增量票处理。

## 9. §8.2 全量门禁（2026-12-15，`test-output/pi/R3-T17/20261215-182903/`）

15 步串行全部 exit 0：handoff 0、selftest 0、r4check 0、buildCore 0、rust 0（517 通过/0 失败）、rebuild 0、fresh 0、typecheck 0、buildWeb 0、guards 0（20/20）、integration 0（580/580，含 r4-01）、desktop 0（28/28）、baseline 0（11/11）、release 0（18 通过）、ui 0（`test-output/ui-validation.json` complete/passed）。逐条日志与退出码见该目录 `commands.jsonl`。
