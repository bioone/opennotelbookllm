# R4-T18 回执 · 按体裁应用风格并盲评

日期：2026-12-15 · Windows · 应用 0.1.0 · SQLite 工作区结构 v53（未改动，无迁移）· bundle v22（未改动）
关联原票：R3-T16（可审核的报告与保护人工修改）、R3-T23（备份/迁移/恢复边界）、R3-T29（用量与任务身份）
评测：Q13（写法可解释/可撤回）、Q14（编辑动作区分）、Q15（样本与测试族隔离）、Q19（预算与派发边界）
验收核心：规则只来自同体裁可信样例与显式编辑意图；盲评隐藏哪份是调整稿；两份稿的严谨性逐项一致；AI 原文不能成为风格来源。

## 1. 结论

按体裁的风格规则现在可看、可审、可撤，且绝不动事实：

- `GET /api/notebooks/{id}/style-rules?genre=…` 给出该体裁的规则清单：槽位、可读写法、状态（collecting / needs_confirmation / active / blocked / rejected）、支持作品数与族、逐条 `basis_signal_ids`（确切编辑信号）、反例信号、同体裁可信样例指针与描述统计、受保护字段。同一 slot 在另一体裁是另一条规则（不同 id、不同支持），事实更正永不产生规则。
- 规则只从显式编辑意图（`preference` 支持、`reject` 阻止）与 R4-T17 已核实为 `user_original` 的样例推导；AI 草稿段、引用/模板、留出族都进不来。`plan.examples` 只有指针、摘要与哈希，不含原文。
- 生成路径（`POST /api/notebooks/{id}/artifacts`，`purpose` 映射到体裁或显式 `style_genre`）与既有 transformation/template 预览路径（`POST /api/transformations/{id}/preview` + `notebook_id`/`style_genre`）在计划启用时追加至多 3 条已确认规则、至多 2 段短示范（示范需显式 `include_examples`），并把 `style_plan` 与 `explain_ids` 存进该修订的 scope_snapshot / 返回体。
- 盲评（`POST /api/notebooks/{id}/style-reviews`）用同一证据做两次调用：对照稿与风格稿以 A/B 两层标签展示，哪一份是调整稿封存在核心，未决定前任何响应都不含 `labels`/`adjusted_label`；决定后才揭晓。选择记为编辑信号（不自动进样本）。
- 盲评前先用 R4-T03 的 claim gate 加受保护集合核对两份稿：数字/单位、引用编号、限定短语、来源限定缺失数、可信主张数必须一致，否则 409 冲突并列出差异（改数字、删“不能外推”都被打回）。风格调整因此不能悄悄降低严谨性。
- 全部状态在 `app_settings` 的 `personalization.style.v1:<notebook>`：无新表、无 DDL、schema 保持 v53。未确认的备份恢复代次会封存规则（沿用 R4-T11 语义），规则决定与盲评选择在 `write_ok=false` 或恢复未确认时拒绝写入。

## 2. 修改文件（独占范围）

| 文件 | 说明 |
|---|---|
| `crates/notebook-core/src/personalization/style.rs`（新） | 体裁规则推导（仅信号+可信样例）、规则视图与决定、受保护集与 claim gate 复核、盲评创建/揭晓/决定、演示指针解析（哈希复核）、生成/预览的规则块与 plan；含 4 个单元测试 |
| `crates/notebook-core/src/personalization.rs` | 声明 `style` 模块并注册 7 条路由（rules / genre / rule decision / reviews GET+POST / review GET / review decision） |
| `crates/notebook-core/src/artifacts.rs` | `claim_gate` 模块可见性改为 crate 内复用；`GenerateOptions.style_genre`；`read_generation` 走模板路径追加规则块并在 scope_snapshot 存 `style`；详情返回 `style_plan` |
| `crates/notebook-core/src/transformations.rs` | `preview` 支持 `notebook_id` + `style_genre` + `include_examples`，返回 `style_plan`/`explain_ids` |
| `apps/desktop/src/writing/RuleReview.tsx`（新） | 规则卡（状态、依据、反例、受保护字段、启用/拒绝）与盲评面板（A/B、严谨性行、决定与揭晓） |
| `apps/desktop/src/ArtifactEditor.tsx` | 作品头部“风格规则与盲评”入口，按 purpose 映射体裁并在小节上打开 `RuleReview` |
| `tests/r4-18.test.mjs`（新） | 5 个正式场景，走真实 HTTP + 临时 SQLite + 模拟 provider，并直读 `app_settings` 证明无原文、无迁移 |

未改动：`personalization/{repo,revoke,lease,packing,reader,authorship,diff}.rs`、`artifacts/{claim_gate,section_parser,reuse}.rs`、`reports/*`、`store.rs`、`api.rs`、`lib.rs`、`providers.rs`、`package.json`、`policy.cjs`、迁移与 STATE/WORKLOG。`TemplateManager.tsx` 未改：模板试运行需要笔记本上下文才带风格，入口放在作品编辑器（生成本身已走该路径）。**无迁移、无 DDL。**

## 3. 命令、退出码与结果

| 命令 | 退出码 | 结果 |
|---|---|---|
| RED：`ON_CORE_BIN=test-output/r4-18/pre-fix-core.exe node --test --test-concurrency=1 tests/r4-18.test.mjs`（修前二进制 `626c9d43…`） | 1 | 5/5 失败：`接口不存在或已删除`（style-rules / style-genre / style-reviews 均 404）（`red.log`） |
| `CARGO_BUILD_JOBS=3 cargo build --locked -p open-notebook-core` | 0 | 成功（二进制 `8033e765…`） |
| `cargo test --locked -p open-notebook-core --lib personalization::` | 0 | 29 passed / 0 failed（含 style 4 个）（`rust-unit.log`） |
| GREEN：`env -u ON_CORE_BIN … node --test --test-concurrency=1 tests/r4-18.test.mjs` | 0 | 5/5 通过（`green.log`） |
| 盲选分支矩阵：同命令串行 6 次 | 0 | 6/6 通过；`adjusted` 与 `control` 各 3 次，规则状态分别为 active / blocked，`equivalent=true`（`branch-matrix.log`） |
| 定向：`node --test … tests/r4-18 tests/r4-17 tests/r4-12 tests/r4-03 tests/artifacts tests/transformations` | 0 | 39/39 通过（`focused.log`） |
| `npm run typecheck` | 0 | 通过（`typecheck.log`） |
| `node --test tests/route-parity.test.mjs` | 1 | 预期失败：本票 7 条新路由尚未进 `policy.cjs`（`route-parity.log`）；集成者按 §6 接线后自动转绿 |

## 4. RED（修前）

- 五个场景全部失败，首条为 `Error: 接口不存在或已删除 (status=404)`：没有按体裁的规则视图，没有规则决定，也没有盲评入口；`tests/r4-18.test.mjs` 的断言与最终契约一致，因此 404 就是今天的缺口，而不是脚本错误。

## 5. GREEN（关键证据，二进制 `8033e765…`，源码摘要见 HASHES.txt）

- **按体裁且可解释**：3 条同体裁 `preference` 信号 → `needs_confirmation`、支持 3 个独立作品族，`basis_signal_ids` 精确等于三条信号 id；另一体裁同 slot 是不同 id、不同依据；3 条 `fact_correction` 不产生任何规则；启用后 `plan.applied=true` 且 `plan.rules` 只含该规则，`explain_ids` 含依据；拒绝立即停用、再次启用可撤销。
- **AI 不能成为风格来源**：模型草稿段申请样本被 `not_user_original` 拒绝，规则与 examples 均为空，风格响应里不含模型原文；只有声明为 `user_original` 并过 R4-T17 门的跨度才成为 1 条样例指针（含哈希与统计、无原文）。
- **盲评隐藏映射**：创建返回 `blind=true`、`decided=false`，只有 `{a,b}` 两稿，无 `labels`/`adjusted_label`/`revealed`；重载后仍隐藏。两次 provider 调用中恰有一次含规则（含可读写法“先给可支持的结论”），另一条不含；两条都带同一 `42 ms` / `[1]` / `不能外推`。盲选后揭晓映射、`decision.adjusted` 与之一致；6 次运行两分支各 3 次，规则状态分别为 active / blocked。
- **选择是编辑信号而非样本**：决定后 `counts.signals +1`、`counts.samples` 不变；选择对照稿立即成为反例（`counterexample_works ≥ 1`）。
- **严谨性先核对**：改 `42 ms→24 ms` 与删“不能外推”都在创建盲评时 409（`conflict`），错误信息列出控制稿/风格稿的数字或限定集合；两份都保留时 `rigor.equivalent=true`、claims/evidence/caveats 计数逐项相等。
- **既有路径**：`POST /artifacts` 带 `purpose:"brief"` 时模型请求含该体裁规则、详情 `style_plan` 记录规则与 `explain_ids`；`purpose:"learning"`（映射 review 体裁）无规则时 `style_plan=null` 且请求不含 brief 规则；`POST /transformations/{id}/preview` 带 `notebook_id`+`style_genre` 同样返回 `style_plan`/`explain_ids`。
- **无迁移**：直读 `app_settings.personalization.style.v1:<id>`，只含规则决定、体裁归属、盲评与时间戳，不含样例原文与 `prompt`。

## 6. 集成者必须接线

1. `apps/desktop/electron/policy.cjs` 增加 7 个方法（renderer 才可达）：
   - `GET /api/notebooks/{id}/style-rules`
   - `POST /api/notebooks/{id}/style-genre`
   - `POST /api/notebooks/{id}/style-rules/{rule_id}/decision`
   - `GET/POST /api/notebooks/{id}/style-reviews`
   - `GET /api/notebooks/{id}/style-reviews/{review_id}`
   - `POST /api/notebooks/{id}/style-reviews/{review_id}/decision`
   接线后 `tests/route-parity.test.mjs` 自动通过（同文件里 T16/T17 的路由若无例外表也影响该测试，不属本票）。
2. `package.json` 的套件注册 `tests/r4-18.test.mjs`（本次按要求未改）。
3. UI：`RuleReview` 已从 `ArtifactEditor.tsx` 的作品头部挂载（“风格规则与盲评”），无需改 `App.tsx`；需要重建 `apps/desktop/dist`（本次未重建，避免与其他 agent 并发写 dist）。
4. `artifacts.rs` 与 `transformations.rs` 同时被其他工作线修改，合并时按文件级冲突处理；本票改动集中在 `read_generation` 的规则块、`load_artifact_detail` 的 `style_plan`、`GenerateOptions` 与 `preview`。

## 7. 范围与 Not Run

- 未跑：§8.2 全量门禁、`cargo test --workspace`、`npm run build:web`、`test:desktop`/`test:ui`、真实模型与安装包。
- 未做：真人盲选与改稿计时（无真人结果，保持可选）；三臂（通用/仅规则/规则+示范）独立成对测量——本票按任务口径是两臂（对照 vs 规则，示范为调整臂内的显式可选）；样例 token 实测只做了 600 字上限，没有单独的性能基线与峰值内存；恢复代次封存行为只靠复用 R4-T11 既有单测证明，未在本票新增端到端用例。
- Q13–15 的“弃权”会有记录（`tie`/`skip` 存在评审记录里，不产生信号、不改规则），但没有真人样本可统计。

## 8. 数据兼容/回退

- 新状态全部在既有通用 `app_settings` 键 `personalization.style.v1:<notebook>`；旧工作区打开即空规则，生成提示与既有字节一致（`applied=false` 时不追加任何内容）。
- 回退：删除该 settings 键（或整体回退二进制）即回到无风格规则；不影响作品、修订、样本、证据或导出字节。

## 9. 剩余风险

- 盲评两臂共用同一模型与证据，但顺序固定为“先对照后风格”；标签随机，顺序侧信道只在服务端，未发现客户端可见通道。
- 规则 id 由 `genre+slot+action` 决定：同一个动作换名字会成为新规则；已知动作有中文可读标签，未知动作原样展示。
- 受保护核对是保守的：数字/单位必须多重集相等，限定短语集合必须相等；改写单位写法（`42 ms`→`42毫秒`）会被打回而不是自动换算。宁可放弃一次训练机会。
- 盲评草稿保存在本地 `app_settings`（每侧最多 4 万字，最多 100 次）；R4-T19 做局部预算时若需要更小的存储可再裁剪。
- 体裁归属目前由调用方在 `style-genre` 声明（UI 从 purpose 默认），作品族 14/3/3 的批量 UI 仍在 R4-T17 的后续里。

下一命令：`node --test --test-concurrency=1 tests/r4-18.test.mjs`（当前已绿）。
