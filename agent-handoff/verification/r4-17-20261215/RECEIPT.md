# R4-T17 回执 · 可信作者样本与修改归因

日期：2026-12-15 · Windows · 应用 0.1.0 · SQLite 工作区结构 v53（未改动，无迁移）· bundle v22（未改动）
关联原票：R3-T16（可审核的报告与幻灯片）、R3-T21（成果库）、R3-T23（备份/迁移/恢复）
评测：Q13（写法是否可解释/可撤回）、Q14（编辑动作区分）、Q15（样本与测试族隔离）、Q17（撤销覆盖历史与恢复）
验收核心：模型原文进入本人样本为 0，无测试族泄漏；人工改一字不能证明整篇自写；一次纠错不变成风格。

## 1. 结论

人工编辑一个字不再能让整篇看起来是本人所写：

- 作品的每个修订都有逐段归因（`user_original | ai_draft | user_edit | fact_correction | temporary`，另有 `unknown` 表示来源无法证明）。归因由**已存储的修订链 + 显式编辑信号**确定性推导：段落按规范化块对齐，搬段是搬段；改块内按字素前后缀对齐，改一字只标一字；`restored` 修订复制其恢复来源修订的归因；`generated` 增量（整篇或单节重做）是 `ai_draft`。重启后重新推导，不依赖进程内存。
- 保存章节时可带 `intent`（人工修改/事实更正/一次性要求/编辑偏好/结构调整/声明本人原文）。事实更正与一次性要求各自成为独立来源，永不作为风格支持；"恢复旧稿""接受 AI 段落""只改一个错字"都不会升级为本人原作。
- 可信样本只来自**已声明、归因确为 `user_original`、且与本本内 AI 派生文本无长重合**的跨度；引用/模板段落和留出族（held_out）直接拒绝。语料只存指针（作品/修订/段落/范围）、内容摘要与统计（字数、词数、句数），**不存原文、不存提示词、不联网**。
- 反例被阻止并留痕：模型原文、改一字后的粘贴文本（`ai_overlap`）、引用（`quoted_or_template`）、非本人段（`not_user_original`）、留出族（`test_family`）都会以指针+摘要形式记为 counterexample，来源页可查看支持实例与反例。
- 三篇独立作品的同类编辑偏好才产生 `needs_confirmation` 候选；一次 `reject` 或事实更正使候选 `blocked`；同一作品多篇只算一票；留出族既不入语料也不计支持。
- 范围继承 R4-T11：写入遵守 `write_ok`；有未确认恢复代次时新样本/信号被拒绝，旧样本在读取时派生为 `restore_unverified`；每个信号同时在既有 `personalization.v1:<notebook>` 文档留一条最小事件（kind/actor/purpose/object_ref），不复制原文。

## 2. 修改文件（独占范围）

| 文件 | 说明 |
|---|---|
| `crates/notebook-core/src/personalization/diff.rs` | 纯函数对齐：段落块 LCS（识别搬段）、块内字素前后缀裁剪（改一字只标一字）、引文/模板判定、摘要统计、n-gram 重合检测；含 5 个单元测试 |
| `crates/notebook-core/src/personalization/authorship.rs` | 作者文档（`personalization.author.v1:<id>`，app_settings，无迁移）、作品/笔记归因投影、AI 文本池与降级核对、样本准入与拒绝原因、反例/撤销账本、候选规则、4 条 HTTP 处理器；含 9 个单元测试 |
| `crates/notebook-core/src/artifacts.rs` | 新增 4 条路由（writing-samples GET/POST、DELETE 单样本、edit-signals POST）；`load_artifact_detail` 注入逐段 `authorship`（修订级与逐节）；`edit_section` 接收并同事务记录 `intent` |
| `crates/notebook-core/src/note_revisions.rs` | `GET /api/notes/{id}/revisions` 为当前修订附加逐段 `authorship`（无正文的只有标题的笔记保持原响应形状不变） |
| `apps/desktop/src/writing/Sources.tsx` | 新来源页：作用域/恢复封存、作品族 14/3/3 拆分、可信样本指针与统计、反例原因、候选状态、两步撤回 |
| `apps/desktop/src/ArtifactEditor.tsx` | 修订级归因条与逐节来源徽标；保存章节时选择修改意图；提示一次修改只归到改动字句 |
| `apps/desktop/src/NoteDialog.tsx` | 当前修订归因行（自写比例、重合降级提示），一次修改不升级整篇 |
| `tests/r4-17.test.mjs` | 8 个正式场景，走真实 HTTP + 临时 SQLite + 模拟 provider，并直读 `app_settings` 证明不存原文 |

未改动：`personalization.rs`（集成入口；并行 T16 工作流在此加入了 reading-depth 路由，本次未触碰）、`personalization/{repo,revoke,lease,packing,reader}.rs`、`store.rs`、`api.rs`、`lib.rs`、`providers.rs`、`package.json`、`policy.cjs`、迁移与 STATE/WORKLOG。**无迁移、无 DDL、无 schema 版本提升。**

## 3. 命令、退出码与结果

| 命令 | 退出码 | 结果 |
|---|---|---|
| RED：`ON_CORE_BIN=test-output/r4-17/pre-fix-core.exe node --test --test-concurrency=1 tests/r4-17.test.mjs`（修前二进制 `efb227cd…`） | 1 | 8/8 失败：`authorship: undefined`，样本/信号路由 404（日志 `red.log`） |
| `CARGO_BUILD_JOBS=3 cargo build --locked -p open-notebook-core` | 0 | 期间被其他 agent 的 `reports/merge.rs`、`artifacts/reuse.rs` 保存打断一次，按手册等待后重试成功 |
| `cargo test --locked -p open-notebook-core --lib personalization::` | 0 | 25 passed / 0 failed（含本模块 14 个）（日志 `rust-unit.log`） |
| GREEN：`env -u ON_CORE_BIN … node --test --test-concurrency=1 tests/r4-17.test.mjs` | 0 | 8/8 通过；20 篇离线处理 123–158 ms，17 个可信样本，外发 0（日志 `green.log`） |
| 定向：`node --test … tests/r4-17 tests/r4-11 tests/r4-03 tests/artifacts tests/note-revisions tests/note-evidence` | 0 | 67/67 通过（日志 `focused.log`） |
| 相邻回归：`claim-outcome artifact-dependencies artifact-export interactive-artifacts r4-12 r4-13` | 0 | 32/32 通过（日志 `focused-adjacent.log`） |
| `npm run typecheck` | 0 | 通过（日志 `typecheck.log`） |
| `node --test tests/route-parity.test.mjs` | 1 | 预期失败：本票 4 条新路由尚未进 `policy.cjs`（日志 `route-parity.log`）；集成者按 §6 接线后自动转绿 |

并行说明：共享工作树同时有 3 个 agent 写入，`core-freshness` 多次因他人保存而拒绝运行；最后一轮采用"重建后立即运行、检测到 fresh 竞态即重试"的方式采集，日志中的 67/67 与 32/32 均为最终源码构建。

## 4. RED（修前）

- `a mixed artifact is attributed segment by segment …`：`AssertionError: the read must project per-segment authorship: undefined` —— 作品详情没有逐段来源。
- `a trusted sample only comes from verified user writing …`：404（`/writing-samples` 不存在）。
- `pasted model text … ai_overlap` / `a one-character manual note edit …` / `three independent works …`：404 或 `authorship` 缺失。
- 证明的是今天的缺口（无归因、无样本门、无族隔离），不是脚本错误。

## 5. GREEN（关键证据，二进制 `606432c5…`，源码摘要见 HASHES.txt）

- **逐段归因**：第 1 版全 `ai_draft`；改一字后只有 1–3 个字是 `user_edit`，`ai_draft` 仍为主，`fully_user_written=false`、自写比例 < 0.2；追加并声明后正好该句为 `user_original`；一次会话内五个来源可同时区分（`ai_draft/fact_correction/temporary/user_edit/user_original`）。
- **AI 不可回流**：从 `ai_draft` 段申请样本 → `not_user_original`；把模型草稿粘进自写笔记并改一字 → `ai_overlap` 拒绝，归因把重合段落降级为 `user_edit`（`downgraded_chars>0`）；引用 → `quoted_or_template`。
- **样本只存指针**：直读 `app_settings.personalization.author.v1:<id>`，文档不含样本原文、模型草稿文本或 `prompt` 字样；样本 `content_hash`、字数/词数/句数正确；重复申请返回同一 id（`reused=true`）。
- **重启与恢复**：同一数据目录重启后修订级 segments/字符统计逐一相等，样本摘要不变；恢复模型草稿为新修订 → 归因全部 `ai_draft`、`user_original=0`，样本数不变；笔记侧单测证明恢复旧修订复制其原归因。
- **候选与族隔离**：3 篇独立作品 → `needs_confirmation`；第 4 篇 `reject` → `blocked`；3 条事实更正不产生待确认；留出族样本被 `test_family` 拒绝且不计支持（2 篇建模族停留 `collecting`）；20 篇里 14/3/3 拆分，留出 3 篇进不去语料，全程 0 次模型调用。
- **撤回**：样本删除后语料为 0，账本只留随机 UUID；重启后仍为 0；再次明确声明得到新 id，旧 id 不复用；来源页展示支持实例与反例。

## 6. 集成者必须接线

1. `apps/desktop/electron/policy.cjs` 增加 4 条本票路由（renderer 才可达）：
   - `GET/POST /api/notebooks/{id}/writing-samples`
   - `DELETE /api/notebooks/{id}/writing-samples/{id}`
   - `POST /api/notebooks/{id}/edit-signals`
   加完后 `tests/route-parity.test.mjs` 会自动通过（无需例外表）；同文件里另有 T16 的 `context-preview`、`reading-depth` 路由同样未接线（不属本票）。
2. `package.json` 的 `test:integration` 套件注册 `tests/r4-17.test.mjs`（本次按要求未改）。
3. `App.tsx` 挂载 `apps/desktop/src/writing/Sources.tsx`（`WritingSources({notebookId})`），并重建 `apps/desktop/dist`（本次未重建，避免与其他 agent 并发写 dist）。
4. `artifacts.rs` 已被 T12/T13 等其他工作线共同修改，合并时按文件级冲突处理，本票改动集中在路由表、`load_artifact_detail` 注入点、`edit_section` 意图记录三处。

## 7. 范围与 Not Run

- 未跑：§8.2 全量门禁、`cargo test --workspace`、`npm run build:web`、`test:desktop`/`test:ui`、真实模型与安装包、真人盲评与长期学习效果。
- 未做：UI 端到端点击（Electron 真实操作）——来源页尚未挂载，只做了 TypeScript 编译与核心路径的 HTTP 证据；20 篇性能只有本机耗时与外发计数，没有峰值内存与目标平台复测。
- 真实语义质量（规则是否真的像本人）属于 R4-T18 的盲评范围，本票只保证证据来源不被污染。

## 8. 数据兼容/回退

- 全部新状态在既有通用 `app_settings`：`personalization.author.v1:<notebook>`；不新增表、不新增列、不改 schema 版本。旧工作区打开即空语料，归因仍可从既有修订推导。
- 回退：删除该 settings 键（或整体回退二进制）即可。删除后归因退化为按修订来源的粗粒度投影，样本与反例、候选全部消失；不影响任何作品、笔记、修订或导出字节。

## 9. 剩余风险

- 重合检测窗口为 9 字符：过短会误伤常见短语，过长会漏掉短句复制；当前选择偏保守（"不能证明就不学"）。后续 R4-T18 若引入检索式 few-shot，仍需沿用同一池与门槛。
- `load_artifact_detail` 现在每次读取都会重算本本内所有作品的当前归因（用于 AI 池）。本机 20 篇 <1 ms 级；大量作品时需要缓存（留待 R4-T19 的局部修订预算一起做）。
- 作品族拆分目前由调用方在样本/信号 body 里声明（`family.split`），尚未有 UI 批量分配；R4-T18 做按体裁应用时会补。
- `personalization.rs` 同时被 T16 工作流写入；我未触碰该文件，模块声明仍为 `authorship/diff/lease/packing/reader/repo/revoke`，本票路由注册在 `artifacts.rs` 以避免与该文件冲突。

下一命令：`node --test --test-concurrency=1 tests/r4-17.test.mjs`（当前已绿）；集成接线后跑 `node --test --test-concurrency=1 tests/route-parity.test.mjs tests/r4-17.test.mjs`。
