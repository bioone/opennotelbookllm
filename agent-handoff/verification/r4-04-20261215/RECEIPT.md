# R4-T04 / R3-T11 + R3-T13 + R3-T29 回执 · 让撤销覆盖历史与输出预算

- 日期：2026-12-15
- 原票：R3-T11（选材与上下文预算）、R3-T13（任务与事件流）、R3-T29（任务与用量）· 增量：R4-T04 · 指标：Q17（更新与拒写）、Q18（删除与禁用）、Q19（解释与预算）
- 平台：Windows x64 · Node v26.13.1 · cargo 1.100.1 · Python 3.14.10 · 本机临时 SQLite + `fixtures.mjs` 回环 provider，无真实付费模型、无网络
- 核心 SHA256：修后 `417d811dc8853d7ca814c48347d267947b429594330ff6f7a995a2c8dc38f4dd`（`core.sha256`；与本目录 GREEN 批次核心一致，且与并行 R4-T06 回执记录的核心相同）。修前 RED 使用当时工作树构建（已被其他并行票修改，未单独留存摘要；RED-probe.log 记录了当时行为）。
- 源码摘要：`source-sha256.txt`（8 个文件，含 2 个新子模块与 1 个新测试）

## 1. 用户场景与验收

在原会话里删除一条记忆或偏好，然后继续提问；修改记忆绑定的笔记正文；预算里先放一条 500 字长条目再放短目标。应当成立：

| 验收条件 | 判据 |
|---|---|
| 受影响旧历史自动携带为 0 | 删除后同会话的后续请求（含助手历史回放）不再携带被删标记；切片按持久化消息序号边界，不是关键词替换 |
| 修改来源暂停 | 笔记正文修改后派生项标记 `source_changed` 并停止注入，用户显式确认后才恢复；来源删除标记 `source_missing`，不能确认 |
| 预算解释与实发相等 | 长条超预算后继续扫描，后面的短项仍入选；`eligible`/`selected`/`excluded` 与真实 provider 请求逐项一致 |
| 正例 | 无关笔记本照常使用自己的记忆，互不泄漏 |
| 反例被阻止 | 已删记忆不得再从 system 或历史回流；对话记录本身仍然可见（比“只删 system”更严格） |
| 未经许可不得写入 | 阅读行为或 AI 生成内容不能自行成为长期写作偏好；provenance 白名单之外的来源 400 |

## 2. 修前 RED

| 命令 | 退出码 | 证据（SHA 前 12 位） |
|---|---|---|
| `python -B agent-handoff/history/r4-20261215/R4/verification/probe.py` | 0（采集） | `RED-probe.log` `954c59923f73` |
| `env -u ON_CORE_BIN -u ON_PROJECT_ROOT -u ELECTRON_RUN_AS_NODE node --test --test-concurrency=1 tests/r4-04.test.mjs` | 1（0 pass / 6 fail） | `RED-tests.log` `48ae0aa1a17d` |
| 同上，仅 `--test-name-pattern "dispatch"`（临时停用发布封口以取得竞态 RED） | 1（0/1） | `RED-race.log` `3557f0ab0e82` |

关键原始输出（RED-probe）：

```text
OBS recall {"first":"MEMORY_ALPHA: The log is recorded at noon [1].","afterDelete":[["system",false],["user",false],["assistant",true],["user",false]],"fresh":false}
OBS budget {"count":2,"hasBlock":false,"beta":false}
OBS revision {"stale":false,"oldInSystem":true}
```

对应缺陷：删除后历史助手消息仍带 `MEMORY_ALPHA`；500 字长条先入文档时整块预算被 `break` 截断，短目标 `MEMORY_BETA` 未入选；改笔记后派生记忆既不 stale 也仍在 system。

`RED-tests.log` 断言摘录：

- `deletion must record a history floor` —— 删除响应没有持久化边界。
- `a changed source marks the derived entry stale` —— `stale=false`。
- `the short entry is still selected behind oversized ones` —— `selected` 不存在且短项未入选。
- `a changed source stops reaching Ask` —— Ask 合成仍带旧派生记忆。
- 控件用例 `Cannot read properties of undefined (reading 'history_floor'/'length')` —— 选择报告与租约未实现。

`RED-race.log`：`AssertionError: the late answer is sealed behind the revocation floor`（发布封口关闭时，删除期间在途返回的答复会在同会话重放）。

## 3. 修后 GREEN

| 命令 | 退出码 | 结果 | 证据 |
|---|---|---|---|
| `env -u ON_CORE_BIN … node --test --test-concurrency=1 tests/r4-04.test.mjs` | 0 | 8/8 | `GREEN-tests.log` `0f11063285d1` |
| 同上，仅 dispatch 用例 | 0 | 1/1 | `GREEN-race.log` `8bff0a4e8dd8` |
| `python -B …/probe.py` | 0 | 见下 | `GREEN-probe.log` `952250866ff1` |
| `env -u ON_CORE_BIN … node --test --test-concurrency=1 tests/r4-04.test.mjs tests/memory.test.mjs tests/streaming.test.mjs tests/chat-settings.test.mjs tests/context-acceptance.test.mjs` | 0 | 50/50 | `focused-core-mine.log` `5c7cb5a07e0d` |
| 指定聚焦套件（含 `tests/ask.test.mjs`、`tests/ask-budget.test.mjs`） | 1 | 79 pass / 6 fail | `focused.log` `d2c36f572e11` |
| `tests/ask-budget.test.mjs` 单独 | 1 | 9 pass / 6 fail | `ask-budget.log` `d7602757aef4` |
| `npx tsc --noEmit -p apps/desktop/tsconfig.json` | 0 | 桌面类型检查通过 | 见下第 6 节 |

> `tests/ask.test.mjs` 与 `tests/ask-budget.test.mjs` 都会 `import './research/usage.mjs'`。6 个失败全部属于 T29 research-reports 用量用例，来自并行工作线正在修改的 `crates/notebook-core/src/research_reports/runtime.rs`（把准入响应从 `running` 改为 `queued`），与本票文件无关，详见第 7 节。

GREEN-probe 关键行：

```text
OBS recall {"first":"MEMORY_ALPHA: The log is recorded at noon [1].","afterDelete":[["system",false],["user",false]],"fresh":false}
OBS budget {"count":2,"hasBlock":true,"beta":true}
OBS revision {"stale":true,"oldInSystem":false}
```

- `afterDelete` 不再出现 `assistant,true`：旧历史回放被记录边界截断。
- `hasBlock:true, beta:true`：长条不再遮蔽短项。
- `stale:true, oldInSystem:false`：改笔记后旧记忆不再进入 system。

`tests/r4-04.test.mjs` 覆盖（真实 HTTP + 捕获 provider 请求体）：

1. 同会话删除后：删除响应返回 `lease.history_floor`，等于删除时该笔记本的最大 `messages.seq`（用 `node:sqlite` 只读核验）；下一轮请求整对旧问答都不再发送（不是按关键词行过滤）；会话详情里助手消息仍在；边界之后的轮次继续回放。
2. 改来源：`stale_reason=source_changed`、`selected=[]`、`injectable_count=0`、请求不含旧文本；`PATCH {confirmed:true}` 后恢复；删除来源后 `source_missing` 且确认返回 404/400。
3. 预算：两条约 490 字多字节长条 + 短目标；`selected` 恰为短项，`excluded` 恰为两条 `over_budget`，`block.len() <= max_bytes`，且对每个条目断言“报告入选 ⇔ 块内出现该行”。
4. 无关笔记本：撤销另一本后，本本的 `lease.history_floor=0`、自己的记忆照常注入，撤销本标记不泄漏。
5. 单本 Ask：新鲜的派生项进入 synthesis `learning_memory`；改来源后消失；删除后不再出现。
6. 派发竞态：provider 挂起时删除条目，放行后答复仍可发布，但同会话下一轮不再重放该答复。
7. 流式：`/api/chat/stream` 走同一租约；删除后流式请求不再回放被删标记。
8. 拒写：连续聊天后记忆仍为空；`from_model`、`observed`、`inferred`、`ai_generated`、`reading_history` 均 400。

## 4. 改动与设计决定

无数据库迁移。租约与来源修订都落在既有 `app_settings`：

| 文件 | 内容 |
|---|---|
| `crates/notebook-core/src/personalization/lease.rs`（新，先前为占位） | `MemoryLease{epoch, entry_revs, history_floor}`；键 `memory.lease.v1:<notebook_id>`；`reconcile` 比较上次观察到的条目修订，删除/编辑/开关/来源变化即 `epoch+1` 并把 `history_floor` 设为该笔记本当前最大消息序号；`seal_published_turn` 处理派发竞态 |
| `crates/notebook-core/src/personalization/packing.rs`（新，先前为占位） | 唯一打包算法：超预算条目记 `over_budget` 后继续扫描，超条数记 `entry_limit`；`render` 与 `used_bytes` 保证块字节与报告一致 |
| `crates/notebook-core/src/memory.rs` | `StoredEntry` 增 `source_rev`（serde 默认，旧文档可读）；`source_stamp`/`source_status` 取代 `source_exists`：`Current/Missing/Changed/Unconfirmed`；`entry_json` 增 `stale_reason`；`view` 增 `eligible/selected/excluded/used_bytes/lease`；`injection` 单次装载 + 租约对账 + 选择；`prompt_history` 按边界过滤回放（`floor=0` 时仍走 `store::recent_prompt_history`）；`remove/clear/set_enabled(false)/edit` 显式记录撤销；`purge_notebook` 一并删除租约键；`PATCH {confirmed:true}` 重新绑定来源修订 |
| `crates/notebook-core/src/notebook_chat.rs` | 先对账租约再读历史；用 `memory.block` 渲染 system；发布事务内 `seal_published_turn(observed_epoch)` |
| `crates/notebook-core/src/ask.rs` | 单本 Ask 的记忆装载从只读连接改为写路径 `memory::injection`（需要时可持久化边界），仍只在恰好一本范围时注入 synthesis |
| `crates/notebook-core/src/personalization.rs` | 子模块改为 `pub(crate)` 供 memory 使用 |
| `apps/desktop/src/LearningMemory.tsx` | 显示 `selected/excluded/used_bytes` 与暂不使用原因；来源更新显示“待重新确认”并提供“重新确认”按钮；删除改为二次确认并提示历史回放边界；`stale_reason` 逐项展示 |
| `tests/r4-04.test.mjs`（新） | 上述 8 个用例 |

设计取舍：

- 用“消息序号边界 + 租约代次”覆盖历史，而不是改写/删除历史文本；对话记录保持可见，只影响回放（符合“历史仍可见 / 以后不自动带入”）。
- 派生项绑定来源修订而不是只判断存在；无法证明已确认的旧派生项标记 `source_unconfirmed`（可见、可确认、不静默）。
- 新增条目本身不撤销历史（历史从未包含它）；只有“曾经可注入的内容变化/消失”才推进边界，尽量少丢上下文。
- 编辑记忆、停用记忆、清空同样推进边界；来源变化在下一次记忆观察时被对账发现。
- 未新增 provenance 通道；聊天/阅读不写记忆，写入必须显式 POST 且来源合法。

## 5. 数据兼容与回滚

- 兼容：`memory.v1:<id>` 文档仍是同一个 JSON，仅新增可缺省字段 `source_rev`；旧客户端读写不受影响。旧派生项第一次读取即 `stale_reason=source_unconfirmed`，用户确认后恢复注入。
- 无迁移；`app_settings` 新增 `memory.lease.v1:<id>`，随删本同一事务删除，孤儿键不计入 `count_orphans` 的既有口径（`memory.v1:*`）。
- 回滚：恢复本表 8 个文件即可；`memory.lease.v1:*` 键可安全删除（缺失即 floor=0、无边界），`memory.v1:*` 文档本身不因本改动迁移，删除租约不影响记忆条目。

## 6. Not Run

- 全量 §8.2 门禁（按任务边界不执行）；`npm run test:integration` / `test:desktop` / `test:ui`、真实 Electron 操作“添加、改来源、删除、继续聊”。
- 仅执行了 `npx tsc --noEmit -p apps/desktop/tsconfig.json`（退出码 0）；未跑 `build:web`。
- `cargo test --locked -p open-notebook-core --lib` 全量：326 pass / 1 fail，失败在并行线的 `artifacts::claim_gate`（字符边界 panic），非本票；本票相关 `cargo test -p open-notebook-core --lib memory::` 为 2/2 通过（见第 7 节）。
- 真实模型、付费服务、安装包、macOS/Linux。
- 性能测量“50 条 × 多字节 + 千条历史发送体大小”：未运行；本票只验证单次块字节上限与报告一致。
- 历史泄漏的其他通道（向量缓存、重试、意译、周报）未单测；本票只覆盖 chat/Ask/流式/重启（`tests/memory.test.mjs` 已覆盖重启后行为）与派发竞态。
- 其他工作线的 UI 组件与 R4-T11 依赖图不涉及。

## 7. 非本票失败（并行工作线在途）

| 现象 | 责任文件（非本票所有权） | 证据 |
|---|---|---|
| `tests/research/usage.mjs` 6 个 T29 用例期望准入 `status='running'`，实得 `'queued'`（经 `ask.test.mjs`/`ask-budget.test.mjs` import 触发） | `crates/notebook-core/src/research_reports/runtime.rs`（`git diff` 显示他方把 INSERT/应答改为 queued + 后台 claim） | `focused.log`、`ask-budget.log` |
| `cargo test -p open-notebook-core --lib`：`artifacts::claim_gate::tests::a_contradicted_measurement_is_not_trusted_but_keeps_its_span` panic（byte index 20 not a char boundary） | `crates/notebook-core/src/artifacts/claim_gate.rs`（他方正编辑，构建亦曾在该文件短暂失败） | 本回执记录，未改动 |

本票 50/50 聚焦套件不含上述用例；`tests/ask.test.mjs` 自身的其余用例与 `tests/ask-budget.test.mjs` 自身预算用例均通过。

## 8. 交接事项（集成者）

1. 把 `tests/r4-04.test.mjs` 纳入正式套件/注册（本票按要求未改 `package.json`）；建议与 R4-T07 的 T29 期望更新一起复核后并入。
2. `STATE.json`/`WORKLOG.md`/原票回执由集成者更新；本票涉及 R3-T11/T13/T29 的关联记录，未自行改台账。
3. 桌面 `LearningMemory.tsx` 依赖服务端新增字段（`stale_reason`、`eligible/selected/excluded/used_bytes/lease`）；旧核心 + 新前端时会退化为不显示选择摘要（字段缺省），不报错。
4. `PATCH /api/notebooks/{id}/memory/entries/{entry_id}` 新增 `{confirmed:true}`；前端“重新确认”按钮已使用该字段。

## 9. 剩余风险

- 历史边界是“笔记本级最大消息序号”：一次撤销会截断该本全部会话在边界前的回放，可能比最小必要范围更宽（权衡“丢上下文”）。同一笔记本的不同会话共享边界。
- 来源修订用 `notes.updated_at + current_revision` / `learning_objectives.revision`；若外部工具绕过 API 直接改库不更新 `updated_at`，变化可能观察不到。
- 租约文档损坏时按空处理（宁可少截断不阻塞聊天）；极端情况下会失去一次边界证明。
- 编辑/停用/清空同样会推进边界，连续编辑会连续损失上下文；这是安全优先的取舍。
- 发布封口依赖“请求构建时观察到的 epoch”；若删除发生在构建之前但请求仍持旧内存块（同一时窗），下一轮会被边界覆盖，但本轮仍会发出旧块——与既有并发窗口同级。

## 10. 下一命令

```bash
env -u ON_CORE_BIN -u ON_PROJECT_ROOT -u ELECTRON_RUN_AS_NODE node --test --test-concurrency=1 tests/r4-04.test.mjs
python -B agent-handoff/history/r4-20261215/R4/verification/probe.py
```
