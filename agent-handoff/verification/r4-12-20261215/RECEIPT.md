# R4-T12 回执：一份报告的证据计划与编辑（2026-12-15）

- 票号：R4-T12（阶段 B·P1，负责人组 C）
- 关联原票：R3-T11、R3-T16、R3-T14、R3-T15、R3-T33、R3-T04
- 关联增量：R4-T02（快照/版本）、R4-T03（逐主张核证）、R4-T07（预算）、R4-T08（版本保留）；本票复用 `artifacts/claim_gate.rs`、`artifacts/section_parser.rs`，未修改
- 评测：Q01、Q02、Q03、Q04、Q05、Q07、Q23
- 状态：本票实现与本地确定性回归完成；整票 verified 待集成者接线与全量门禁
- 环境：Windows 11（win32）、Node v26.13.1、rustc 1.100.1、cargo 1.100.1；临时 SQLite + 回环固定 provider；schema v53，无迁移

## 1. 改动文件与摘要

| 文件 | 改动 |
|---|---|
| `crates/notebook-core/src/reports.rs` | 声明 `pub(crate) mod plan; pub(crate) mod coverage;` |
| `crates/notebook-core/src/reports/plan.rs`（新） | TaskBrief、按来源分批选材、差异/相反结论检测、合法来源版本绑定、限制保留、按档预算、计划摘要 digest、批注只读快照与发布期校验、大纲落实对照 |
| `crates/notebook-core/src/reports/coverage.rs`（新） | 读取/未读口径：按片段 basis 计算百分比、未读闭区间、clipped 永不 100%、重复作品标记 |
| `crates/notebook-core/src/context_plan/studio.rs` | `Depth`（quick/guided/deep）与策略上限（1/3/8 次调用，6k/14k/64k 输入，1.2k/4k/14k 输出），按任务种类给默认档 |
| `crates/notebook-core/src/artifacts.rs` | 报告生成改走计划：`POST …/report-plans` 预览（不调模型）、`purpose/depth/reader/question/note_ids/plan_digest` 选项、去掉 report 的「摘要」默认模板、按档选材与窗口校验、发布计划快照与 coverage、批注状态（current/edited/deleted）、计划摘要过期 409 |
| `crates/notebook-core/src/research_reports/synthesis.rs` | 合成提示词带上 `unread`（存在但未送达的记录），在剩余预算内列出，未读不得当已读 |
| `crates/notebook-core/src/studio_evidence.rs` | Studio 各产物按档限调用与输入/输出预算；coverage 顶层记录档位、有效预算与重复作品 |
| `apps/desktop/src/StudioGenerationInputs.tsx` | 报告用途/深度/读者/问题输入与“预览并确认大纲（不调用模型）”动作 |
| `apps/desktop/src/ContextCoverage.tsx` | `ReportCoverage`：已读 x/y、未读清单与原因、partial 时明确“不得声称覆盖全文” |
| `apps/desktop/src/reports/Plan.tsx`（新） | 计划预览：任务简报、先解释差异、大纲项的证据版本/限制、批注状态、预算、确认/取消 |
| `tests/r4-12.test.mjs`（新） | 真实 HTTP 路径的 7 个用例（a–f + 批注扩展） |

未新建数据库表、未迁移；计划存于既有 `artifact_revisions.scope_snapshot.plan`，coverage 由该快照投影。未触碰 `claim_gate.rs`、`section_parser.rs`、`api.rs`、`lib.rs`、`store.rs`、`jobs.rs`、`providers.rs`、`package.json`。

## 2. RED（修前反例）

命令与输入：先复制修前二进制并固定摘要，再运行新用例。

```
sha256(red-core.exe) = 0d401cbefa5a556fc5822e655bc287c5c611a714a5cdf3c8c75be9dae86cf1fd
env -u ON_PROJECT_ROOT -u ELECTRON_RUN_AS_NODE \
  ON_CORE_BIN="$PWD/agent-handoff/verification/r4-12-20261215/red-core.exe" \
  node --test --test-concurrency=1 tests/r4-12.test.mjs
```

退出码 1；`tests 7 / pass 0 / fail 7`（日志 `RED-tests.log`）。失败即缺陷本身：

- (a) `AssertionError: the report carries an explicit coverage receipt` —— 作品详情没有读取/未读口径，无法与实际发送集合对照。
- (b)(c)(d) 与批注扩展：`404 接口不存在或已删除` —— 没有 `POST /api/notebooks/{id}/report-plans`，大纲、差异与版本绑定无处可确认。
- (e) `quick: request 16111 bytes exceeds the 6000-byte input ceiling` —— 生成无档位上限（红线 16111 字节仍然发出）。
- (f) `所选上下文约 89007 个字符，超过当前窗口 50000 字符预算` —— 52k 级输入走旧限额直接拒绝，既未降级也未显式说明未读。

## 3. GREEN（修后）

构建（其他 agent 占用默认 `target/debug` exe 文件锁，改用隔离构建目录，符合手册“独立 CARGO_TARGET_DIR 用 ON_CORE_BIN 指明”）：

```
CARGO_BUILD_JOBS=3 CARGO_TARGET_DIR=target/r4-12 cargo build --locked -p open-notebook-core
# exit 0；sha256 = ffa25c8996ea77fab578087e9bbe983ca34431055f6f5b7d7098215e1e1c971d
```

本票用例：

```
env -u ON_PROJECT_ROOT -u ELECTRON_RUN_AS_NODE \
  ON_CORE_BIN="$PWD/target/r4-12/debug/open-notebook-core.exe" \
  ON_R4_12_DUMP="$PWD/agent-handoff/verification/r4-12-20261215/provider-requests.json" \
  node --test --test-concurrency=1 tests/r4-12.test.mjs
# exit 0；tests 7 / pass 7 / fail 0
```

焦点回归（`tests/studio-evidence.test.mjs` 不存在，已跳过并在此说明）：

```
node --test --test-concurrency=1 tests/r4-12.test.mjs tests/r4-03.test.mjs tests/artifacts.test.mjs \
  tests/research-reports.test.mjs tests/context-routing.test.mjs tests/context-acceptance.test.mjs
# exit 0；tests 83 / pass 83 / fail 0 / skipped 0
```

附加相关套件（作品导出/依赖/任务通知）：`tests/artifact-export.test.mjs tests/artifact-dependencies.test.mjs tests/job-notifications.test.mjs` → exit 0，18/18 通过。

路由对齐（预期失败，见“集成者需要接线”）：`tests/route-parity.test.mjs` → exit 1，5 项中 4 通过；失败列表同时包含本票新路由与另一工作线的 memory 路由（`POST /api/notebooks/{}/report-plans` 尚不在 `policy.cjs` 白名单）。

### 实测数字（provider 端点自己测量收到的请求；`provider-requests.json`）

| 档 | 调用次数 | 请求字节（≤ 输入上限） | max_tokens | 送出片段 | 口径 |
|---|---|---|---|---|---|
| quick | 1（上限 1） | 5760（≤ 6000） | 1200 | 3/12 | partial 25% |
| guided | 1（上限 3） | 13870（≤ 14000） | 4000 | 10/12 | partial 79% |
| deep | 1（上限 8） | 17125（≤ 64000） | 8192（=min(14000, 窗口预留)） | 12/12 | complete 100% |

- (a) quick 8 份资料：`partial`、`read_percent=37`、已读 3/8 份、送出 3/8 片段、未读 5；每个 `coverage.sent` 片段在请求中逐字出现，每个未读片段逐字不出现；小范围 deep 为 `complete/100`。
- (f) 60k+ 字符长文 + 无法解析资料（20 篇集成中的极端两篇）：`partial`、未读闭区间 `[[9,11],[13,16],[18,22],[24,27],[29,38],[40,43]]`、`read_percent=32`、不可解析资料 `reason=not_ready`；未读片段从未离开核心；短记录正常送达。
- (b)(c) 同题异口径：`contradictions[0].kind=different_conditions`，两方都带 `source_version_id` 且 `version_legal=true`；“不能外推”限制保留在大纲项。
- (d) learning ↔ decision：同一预算（tier/上限/有效值一致），大纲与结尾项不同；预览 digest 确认后生成，过期 digest 在零模型调用前 409。
- 批注扩展：批注作为只读证据进入计划与 coverage（kind=note），有自己的 ref/hash；预览后、发布前修改批注 → 409 且不改变已确认计划；发布后修改/删除 → 详情 `notes[].state` 分别为 `edited`/`deleted`，快照原文保留。

## 4. 逐条验收对照

| 验收 | 结果 | 证据 |
|---|---|---|
| 关键主张全部指向合法版本和限制 | PASS | (c)：`version_legal=true`、`source_version_id` 等于当前 parse；限制留在项内 |
| 未读显式 | PASS | (a)(f)：`coverage.unread` + 未读区间；页面组件列出原因 |
| 三档请求不越界 | PASS | (e) 实发字节与 max_tokens 均在档内；调用 1/1/1 ≤ 1/3/8 |
| 正例：同题口径不同先解释差异 | PASS | (b)：`difference` 大纲项在证据项之前，输出双方条件与文本 |
| 反例被阻止或明确降级：20 篇只读前 16 却报 100% | PASS | coverage 口径 basis 计算，partial 时 `claimed_full_text=false` 且 `read_percent<100` |
| 操作验证：改学习为决策，比较大纲与实际入选 | PASS（API + 组件） | (d) 预览→确认→生成；`plan.follow` 给出已写/未写项；`Plan.tsx` 展示 |
| 单元：覆盖、重复作品、相反结论 | 部分 NOT RUN | `reports/plan.rs`、`reports/coverage.rs` 内已有单元测试，但 `cargo test` 被其他工作在中途的 `personalization/revoke.rs` 测试编译错误阻塞（详见 Not Run）；HTTP 级用例已覆盖同样的三个事实 |
| 集成：20 篇含两篇不可解析与超 50k，窗口不足不冒称全文 | PASS（等价子集） | (f) 超长 + 不可解析 + 正常资料混合；无 20 篇整批夹具，未跑 20 篇端到端 |
| 性能：每档 token/等待/失败/重用 | NOT RUN | 真实模型不授权；本地只记录了每档字节与 max_tokens |

## 5. Not Run 与阻塞

- `cargo test --locked -p open-notebook-core reports::`（本票 Rust 单元测试）被 `personalization/revoke.rs` 的测试编译错误 `E0618`（另一工作线在途）阻塞，双向尝试 3 次仍失败；核心库 `cargo check`/`cargo build` 均为 exit 0。
- 默认 `target/debug/open-notebook-core.exe` 被其他并行 agent 的运行进程占用（`os error 5`），共重试 11 次（含 30 s/45 s 等待）；本回执使用隔离构建目录 `target/r4-12` + `ON_CORE_BIN`，来源哈希已固定。默认二进制留在修前版本（fixtures 的新鲜度检查会拒绝它，集成者需在锁释放后重建）。
- 全量 §8.2 门禁、真实模型/费用、安装包、Electron UI 脚本均未运行（按本票指示不做）。
- `npm run typecheck`（apps/desktop `tsc --noEmit`）exit 0；UI 组件仅类型检查，未跑 Electron 渲染。
- 20 篇整批集成夹具（两篇不可解析 + 一篇超 50k + 其余可读）未跑；当前用 3 篇混合证明同一条规则。

## 6. 集成者需要接线

1. `apps/desktop/electron/policy.cjs`：允许 `POST /api/notebooks/{notebook_id}/report-plans`（当前 `validateRequest` 拒绝，`tests/route-parity.test.mjs` 会要求给出决定）。
2. `package.json`：把 `tests/r4-12.test.mjs` 注册进合适的 suite。
3. UI：把 `ReportPlanInputs` + `ReportPlanPreview` 接到报告创建入口；确认后用同一 `purpose/depth/reader/question/note_ids/plan_digest` 调用原 `POST /api/notebooks/{id}/artifacts`。
4. 共享类型：`ReportPlan`、`ReportCoverageReceipt` 目前定义在 `apps/desktop/src/{ContextCoverage.tsx,reports/Plan.tsx}`，若要跨组件复用可迁移到 `types.ts`。

## 7. 残余风险与回退

- 差异检测是确定性的词形/条件启发式，可能漏报长距离反例或误报同义改写；未读与版本绑定不依赖该启发式，最坏情况是“有冲突未提示”，不会把未读当已读。
- 计划 digest 覆盖窗口与选择，模型连接在预览后变化会 409（有意保守）。
- 回退：报告请求不带 `purpose/depth/plan_digest/note_ids` 时仍可按 guided/learning 生成；旧 revision 无 `plan` 时详情返回 `plan=null/coverage=null`，读取路径不变。

## 8. 命令与日志

| 命令 | 退出码 | 日志 | sha256 |
|---|---|---|---|
| 修前 RED 用例 | 1 | `RED-tests.log` | `7558d8ab…` |
| 修后 GREEN 用例 | 0 | `GREEN-tests.log` | `c2345584…` |
| 焦点 6 套（83 项） | 0 | `focused-tests.log` | `ce5c6cfa…` |
| 附加 3 套（18 项） | 0 | `/tmp/r4-12-extra.log`（本机临时） | — |
| 路由对齐（预期缺口） | 1 | `/tmp/r4-12-route-parity.log`（本机临时） | — |
| 固定 provider 请求体 | — | `provider-requests.json` | `08a7069b…` |
| 隔离构建 | 0 | `/tmp/r4-12-isolated-build*.log`（本机临时） | 二进制 `ffa25c89…` |
| 源码摘要 | — | `source.sha256`（11 个文件） | 见文件 |
| 最终 `cargo check` | 0 | 0 错误 | — |
