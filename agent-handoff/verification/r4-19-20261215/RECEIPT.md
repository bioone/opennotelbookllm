# R4-T19 回执：专题差异、局部修订和断点恢复（2026-12-15/16）

- 票号：R4-T19（阶段 C·P1，负责人组 E）
- 关联原票：R3-T03（证据快照与发布）、R3-T06（报告主张与发布）、R3-T15（版本保留/恢复）、R3-T16（计划合并与手改保留）、R3-T21（成果库入口）、R3-T33（来源指南与覆盖）
- 评测：Q02（依据可核对）、Q03（逐主张核证）、Q07（修订与编辑）、Q26（断点/恢复）
- 状态：本票实现与本地确定性回归完成；整票 verified 待集成者接线与全量门禁
- 环境：Windows 11（win32）、Node v26.13.1、cargo 1.100.1；临时 SQLite + 回环固定 provider；schema v53，**无迁移、无新表、无 DDL 请求**

## 1. 结论

来源换版或解绑后，用户现在能看到"哪句话要改、为什么、点了会不会覆盖手改"：

- `GET /api/artifacts/{id}/revisions/{revision_id}/dependencies` 在原来的逐单元依赖之上增加 `impact`（ImpactSet）：`from` 是正在看的修订，`to` 是当前资料；`changed_blocks` 逐段给出状态/原因/内容摘要，并在段内给出**句级 claim**（正文句子、`[n]` 编号、`#claim-…` 定位）和 **R4-T13 锚点**（`evidence_id`/`href`）；`unresolved` 是无自动重绑方案（解绑/不可用/缺版本）的证据；`manual` 是受影响的手改章节。
- 再生成走既有逐节路由 `POST /api/artifacts/{id}/sections/{section_id}/regenerate`，`candidate: true` 时产生**候选**：它不占修订号、不改变当前修订，并返回 `merge.diff` 统一差异（`--- a/…`/`+++ b/…`/`@@`），因此"整篇静默刷新"和"覆盖手写"都不会发生。
- 决定必须显式：`decision: "keep"` 什么都不写；`decision: "accept"` 只把被审的这一节换成候选并写一条新修订；没有决定且该节有手改时是 **409 明确冲突**，不是静默覆盖。决定后当前修订已变化时同样 409（人工并发）。
- 待审/已决状态是**检查点**：每个作品一行 `app_settings`（`artifact.merge.v1:<artifact_id>`），保存候选正文、候选证据、差异与决定。核心重启后同一候选、同一决定仍可重放；`accept` 不需要第二次模型调用。
- 界面：`ArtifactLibrary` 每个作品多一个"查看变化"，内嵌 `reports/Changes.tsx` 面板展示受影响句/锚点/未决项/统一差异，并提供"生成候选修订 / 采用这一段 / 保留手改 / 撤销本次采用"。只调用既有已允许路由，未新增路由、未改 `policy.cjs`。

**接口决策（与卡片"接口提案"不同，理由必须记录）**：本仓库新增渲染器可达路由需要同时改 `apps/desktop/electron/policy.cjs` 的 allowlist 与 `tests/route-parity.test.mjs` 的例外表，这两个文件不归本票所有（现工作树中其他工作线的未接线路由已让 route-parity 变红）。因此没有新增 `POST /api/artifacts/{id}/impact` 与 `apply`：
- 影响分析挂在既有 `GET …/dependencies`（它本来就是"这条修订依赖什么、现在是否成立"的投影）；
- 候选与决定挂在既有 `POST …/sections/{id}/regenerate`（它本来就是"只重写这一段"的入口，新增字段才改变行为）。
`tests/route-parity.test.mjs` 的失败条目全部来自 `artifacts.rs`/`personalization.rs` 的其他工作线，与 `reports/*`、`reuse.rs` 无关（日志 `route-parity.log`）。

## 2. 修改文件（独占范围）

| 文件 | 改动 |
|---|---|
| `crates/notebook-core/src/reports.rs` | 声明 `pub(crate) mod impact; pub(crate) mod merge;`（父文件原本只有 coverage/plan） |
| `crates/notebook-core/src/reports/impact.rs`（新） | ImpactSet 投影：逐段状态/原因、句级 claims（复用 `articles::spec::build_view` 的 claim id/statement）、R4-T13 锚点、unresolved、manual、counts |
| `crates/notebook-core/src/reports/merge.rs`（新） | 行级统一差异（`@@`/上下文/超长降级）、`section_diffs`、三路合并与决定（accept/keep/auto）、`app_settings` 检查点读写与视图、候选载荷；3 个 Rust 单测 |
| `crates/notebook-core/src/artifacts/reuse.rs` | `project()` 增加 `impact`+`merge`；`regenerate` 增加 `candidate:true`（候选不占修订号、不设为当前，检查点保存候选正文+证据+差异）与 `candidate_id`+`decision`（无模型调用的事务内审批，人工并发 409）；`decide_candidate` |
| `apps/desktop/src/reports/Changes.tsx`（新） | 修订影响面板：受影响句/锚点/原因、未决证据、手改提示、统一差异、生成候选/采用/保留/撤销 |
| `apps/desktop/src/ArtifactLibrary.tsx` | 每个作品增加"查看变化"入口并内嵌 Changes 面板（`data-testid="changes-<id>"`） |
| `tests/r4-19.test.mjs`（新） | 真实 HTTP 路径 5 个用例（a 影响命名、b 候选+差异、c 冲突/keep、d 并发失效、e 重启重放） |

**未改动**：`store.rs`、`api.rs`、`lib.rs`、`artifacts.rs`、`artifacts/{claim_gate,section_parser}.rs`、`personalization/*`、`policy.cjs`、`package.json`。`research_reports/snapshot.rs`、`publication.rs`、`DeepResearch.tsx` 本票未改：卡片的 ImpactSet/from/to/changed_blocks 与"claims/sections/anchors"对应的是成果修订（R4-T13 锚点体系）；深研报告的读取投影在 `views.rs`（不归本票），另加一条只有本票内部可见的函数会是无调用者的死代码，因此没有为改而改。相关能力已在依赖图这一层统一。

## 3. RED（修前反例）

先固定修前二进制：

```
cp target/debug/open-notebook-core.exe agent-handoff/verification/r4-19-20261215/red-core.exe
sha256(red-core.exe) = efb227cda9ad0ca4ff407f6eb9a41ee24ce53032dcf174e429ca3a97922e9bc7
env -u ON_PROJECT_ROOT -u ELECTRON_RUN_AS_NODE \
  ON_CORE_BIN="$PWD/agent-handoff/verification/r4-19-20261215/red-core.exe" \
  node --test --test-concurrency=1 tests/r4-19.test.mjs
```

退出码 1；`tests 5 / pass 0 / fail 5`（日志 `RED-tests.log`）。失败即缺陷本身：

- (a) `AssertionError: the dependency projection must carry the impact set, not only a unit table` —— 换版/解绑后只有单元级 `stale`/`snapshot_only`，没有句级 claim、锚点和原因。
- (b) `AssertionError: the regeneration must answer with the reviewed merge, not only a published revision` —— `candidate:true` 被忽略，直接发布新当前修订，没有差异、没有待审。
- (c)(d)(e) 级联失败：没有候选编号/检查点，`decision` 被当成普通重做（要么 409"作品已被更新"，要么走到模型路径），重启后没有任何待审状态。

## 4. GREEN（修后）

隔离固定修后二进制（共享 `target/debug` 会被并行构建覆盖，故复制后再跑）：

```
cp target/debug/open-notebook-core.exe agent-handoff/verification/r4-19-20261215/green-core.exe
sha256(green-core.exe) = 71dac59bb8b8e55cda96daf10dd0f04d7392ee34adae8786dcc0329129b5c06b
env -u ON_PROJECT_ROOT -u ELECTRON_RUN_AS_NODE \
  ON_CORE_BIN="$PWD/agent-handoff/verification/r4-19-20261215/green-core.exe" \
  node --test --test-concurrency=1 tests/r4-19.test.mjs
# exit 0，5/5 通过（GREEN-tests.log）
```

关键证据（都落在真实 HTTP 响应上）：

- 换版：`impact.changed_blocks[]` 给出 `state=stale`、原因、句级 claim（`BETA-MARKER 7`、`labels=[2]`、`#claim-…`）和锚点（`evidence_id` 等于该修订证据行，`href=#evidence-…`）；未动的甲节不出现。解绑：同一段 `state=snapshot_only`，该证据进入 `unresolved` 并带"移出/不在/不可用"原因；`counts` 与列表一致。
- 候选：先手改目标节（`edited_by_user=true`，修订 2）再换版，`candidate:true` 返回 `merge.diff.sections[].unified` 含 `@@`、`-用户手改 MANUAL-MARKER 内容。[1]`、`+甲站复核后结论 REWRITE-MARKER 核验完成。[1]`；`GET /api/artifacts/{id}` 仍是修订 2、手改正文原样。检查点 `merge.state=pending`、`manual_edit=true`。
- 冲突/keep：只有 `candidate_id` 没有 `decision` → `409 手改…确认`，当前修订不动；`decision:"keep"` → `applied=false`，手改正文与 `edited_by_user` 保持，检查点 `state=decided/decision=keep`。
- 并发：候选等待期间手改另一节（修订 3），再用旧 base `accept` → 409，修订 3 的两处文本都在；检查点 `invalidated=true`。
- 重启重放：停核心、同目录重启，`dependencies.merge.state` 仍是 `pending` 且候选编号一致；重启后 `accept` → `applied=true`、新修订 parent=修订 2、目标句换成候选并被**重新锚定到换版后的 `source_version_id`**、`edited_by_user=false`；不受影响的乙节 `JSON.stringify` 逐字节相同且 `content_hash` 不变；旧修订仍可读出手改正文；检查点 `state=decided/decision=accept/applied_revision_id`。

Rust 单测：`cargo test --locked -p open-notebook-core --lib "reports::merge"` exit 0，3/3（`rust-unit.log`）。

## 5. 命令、退出码与结果

| 命令 | 退出码 | 结果 |
|---|---|---|
| `CARGO_BUILD_JOBS=3 cargo build --locked -p open-notebook-core` | 0 | 编译通过（期间被其他 agent 的 `personalization/authorship.rs` 半成品打断 1 次，等 30s 重试成功；共享二进制被并行构建覆盖过 1 次，故复制 `green-core.exe` 后取证） |
| RED（red-core.exe） `node --test tests/r4-19.test.mjs` | 1 | 5/5 失败（见 §3） |
| GREEN（green-core.exe） `node --test tests/r4-19.test.mjs` | 0 | 5/5 通过（`GREEN-tests.log`） |
| 定向：r4-19 + r4-12 + r4-13 + r4-08 + artifact-dependencies + research-reports | 0 | 78/78 通过（`focused.log`） |
| `cargo test --locked -p open-notebook-core --lib "reports::merge"` | 0 | 3/3 通过（`rust-unit.log`） |
| `npm run typecheck` | 0 | 通过（`typecheck.log`） |
| `node --test tests/route-parity.test.mjs`（守卫参照，非本票范围） | 1 | 8 条未接线路由全部来自 `artifacts.rs`/`personalization.rs` 其他工作线；本票新增 0 条路由（`route-parity.log`） |

## 6. 兼容、回滚与性能

- 无迁移：影响从 `artifact_revisions`/`artifact_evidence`/`sources.version_id`/`chunks` 与 `articles::spec::build_view` 投影；检查点沿用既有 `app_settings`（与 R4-T11 相同的用法）。旧工作区、旧修订照常读取，不批量回填。
- 旧调用不变：不带 `candidate`/`candidate_id`/`decision` 的 `regenerate` 与旧 `dependencies` 字段保持原语义（定向套件 78/78 证明，尤其 `artifact-dependencies.test.mjs` 的逐字节保持与竞态用例）。
- 回滚：删除 `reports/{impact,merge}.rs` 的调用点即可退回旧投影；`app_settings` 的 `artifact.merge.v1:*` 行可单独删除，不影响任何修订或证据。
- 性能：影响投影每次 `dependencies` 重算一次 ArticleSpec/claim 检查（未基准测量）；统一差异按行 LCS，单节超过 1500 行降级为带说明的粗差异，避免二次方表。本回执未跑 100+5 规模基准，见 §8。

## 7. 集成者必须接的线

1. 把 `tests/r4-19.test.mjs` 追加到 `package.json` 的定向套件（按分工未改 `package.json`）。
2. `Changes.tsx` 已由 `ArtifactLibrary` 挂载（"查看变化"）；若还希望从 `ArtifactEditor` 进入，在同一页 import 即可（无新路由、无新依赖）。
3. **无需改 `policy.cjs` 或 route-parity 例外表**：新能力只使用既已允许的 `GET …/dependencies`、`POST …/sections/{id}/regenerate`、`POST …/restore`、`GET /api/artifacts/{id}`。当前 route-parity 的红色是其他工作线未接线路由（`writing-samples`/`edit-signals`/`reading-depth`/`context-preview`）。
4. 若要覆盖"整篇静默刷新"这一反例，需在 `artifacts.rs` 的整篇生成路径（不归本票）也改为先出候选再审；本票已提供 `section_diffs`/`merge_sections`/检查点，接线即可。
5. 无迁移号需求。

## 8. Not Run 与剩余风险

**Not Run**：§8.2 全量门禁；`cargo test --locked --workspace`；真实付费模型；Electron UI 实机（仅 `typecheck`）；安装包/升级；macOS/Linux；100+5 规模与 token/漏变率性能记录；深研报告的跨修订影响路由（`views.rs` 不归本票）。

**剩余风险**：
1. 每个作品同时只有一个待审候选；再次生成候选会覆盖检查点（旧候选正文随检查点消失，决定过的修订仍在 `artifact_revisions`）。
2. 删除作品不会清理 `artifact.merge.v1:<id>` 行（无外键、无新表；同名作品不会复用 id，故只占极少空间）。
3. `impact` 的句级 claim 依赖 ArticleSpec 上限（超长修订的其余句子只出现在 `unresolved`/锚点缺失中，不误报为已覆盖）。
4. 手工并发下的失效候选要重新生成，不自动重放旧候选（与既有"生成期间新修订即拒绝"一致）。
