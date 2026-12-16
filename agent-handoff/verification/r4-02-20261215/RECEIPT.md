# R4-T02 阻止跨正文派生内容错绑 · 验证回执

- 票号：**R4-T02**（阶段 A · P0，关联原票 **R3-T03 / R3-T05 / R3-T14**）
- 验收指标：**Q02、Q21**；账目编号：R3-I02（错数背书同源问题域）、本地反例 `verification/import_identity_strict.log`
- 日期 / 平台：2026-12-15，Windows（win32），Node v26.13.1，rustc 1.100.1
- 工作区：`E:\electron\notebook\open-notebook-rust`；本地临时 SQLite + 本机 mock provider；**未调用真实付费模型**
- 结论：本地生产路径修复完成，反例由 `mismatch: true` 转为 `mismatch: false`；**整票仍需集成者完成测试注册、全量门禁与 UI 走查后才能标 verified**

## 1. 用户场景与修前反例

重复导入同一份 PDF，但第二次提取出的正文不同（解析漂移）。关闭 embedding 时，第二次导入复用了来源 A 的正文，却把 B 生成的洞见挂到 A 上，全库搜索 B 专属串返回该洞见（`mismatch: true`）；开启 embedding 时虽然最终报“片段版本不同”失败，但已先花掉一次文本与一次向量调用。

修前命令与输出（`exit=1`）：

```
env -u ON_CORE_BIN -u ON_PROJECT_ROOT -u ELECTRON_RUN_AS_NODE -u ON_JOB_CONCURRENCY \
  node agent-handoff/history/r4-20261215/R4/verification/import_identity_probe.mjs --strict
```

- 关键行：`drift, embed=false` → `status:"completed"`、`created:false`、`same_id:true`、
  `visible_insights:["DerivedFromB","DerivedFromA"]`、`derived_B_search_result_types:["insight"]`、`mismatch:true`
- 失败断言：`AssertionError [ERR_ASSERTION]: Wrong-version insight published`（`true !== false`）
- 原始日志：`RED-import-identity.log`（sha256 `73e57905…`），当时核心摘要 `543ea952…`

自有契约测试修前同样失败（`exit=1`）：`tests/r4-02.test.mjs` 第一处断言
`AssertionError: drift import (embed=false) must not complete`，见 `RED-r4-02-test.log`（sha256 `5dfd8c67…`）。

## 2. 修复内容（生产路径，无迁移）

| 文件 | 修改 |
|---|---|
| `crates/notebook-core/src/source_imports/identity_check.rs` | 由 stub 填实：`ParseKey{identity_key,body_hash}`、`StoredParse{source_id,identity_key,body_hash,version_id}`、`Admission::{New,SameVersion,Divergent}`；`parse_key`/`admission`/`verify_commit`/`version_conflict`。统一构造 store 的 identity key（`pdf-bytes-v1:`、`image-bytes-v1:`、`epub-bytes-v1:`、`web-url-v1:`，LegacyContent 用正文摘要），保证预查命中事务将要归并的那一行。附带单元测试，与 store 真实写入的 `identity_key` 逐字比对。 |
| `crates/notebook-core/src/source_imports.rs` | 把身份、正文摘要与版本解析提前到任何转换/向量调用之前：计算 `identity` + `store::content_version_hash(kind,pages)`，先做 `admission`。**有派生请求**（转换或 embedding）且正文与已保存解析不同 → 立即以 409 冲突报错，零付费调用；**无任何派生请求**的重复导入保留 R3-T14 契约：completed 空操作，`content_adopted:false`，不动正文/版本/几何/媒体/单元格。发布事务内 `verify_commit` 做身份 CAS 并重新比对正文摘要；仅当 `same_body` 时才写 final_url/媒体/几何/单元格/向量/洞见（单元格原先无条件覆写，已收紧）。作业 `result` 登记 `identity_key/content_hash/version_id/content_adopted`，旧作业无此字段也不回填。 |
| `crates/notebook-core/src/insights.rs` | 手动“对单份资料生成洞见”路径同样做提交前 CAS：`Target::prompt_input` 同时取回 `content_hash`，`generate` 经新增 `insert_generated_for_hash` 在发布事务内复验；生成期间正文被改写 → 409，不落库。 |
| `apps/desktop/src/SourceImports.tsx` | 冲突失败项加显著说明“这一版解析不可复用：原资料与已有洞见保持原样，本次派生内容已丢弃。”；completed 但 `content_adopted:false` 的空操作项提示“本次提取的正文与已保存的解析不同，未采用”。 |
| `tests/r4-02.test.mjs`（新） | 走真实文件交接 + HTTP 导入路径覆盖 (a)–(e) 与 10 次同文性能观察。 |

设计取舍：

- **变体隔离**采用“拒绝并报告”而非“两个版本同时可寻址”。在现有路由/表结构下新增“采用新解析”接口或版本选择 UI 需要 `api.rs`、迁移或共享接口，不在本文件所有权内；按票面允许的“明确降级”处理：冲突项保留为可重试的失败记录并给出原因，绝不静默合并。
- 未做 DB 迁移：`sources.identity_key/content_hash/version_id`、`source_versions` 与 `jobs.result` 足够表达本票需要的身份、正文摘要与版本指针。
- 未改 `evidence.rs`：修复后 B 洞见根本不会入库，搜索/问答不存在新错绑入口；历史错绑洞见无法在没有迁移的情况下与合法旧洞见区分，按“未知旧派生保持现状”处理（见第 6 节风险）。

## 3. 修后 GREEN（同输入、同断言）

| 命令（仓库根目录） | 退出码 | 结果 | 证据 |
|---|---|---|---|
| `CARGO_BUILD_JOBS=3 cargo build --locked -p open-notebook-core` | 0 | 编译通过 | 最终核心 `sha256=417d811dc8853d7ca814c48347d267947b429594330ff6f7a995a2c8dc38f4dd` |
| `env -u ON_CORE_BIN … import_identity_probe.mjs --strict` | **0**（修前 1） | `identical`：`created:false`、`same_id:true`、复用 DerivedFromA；`drift, embed=true` 与 `drift, embed=false`：`status:"failed"`、冲突文案、`provider_calls: []`、`visible_insights:["DerivedFromA"]`、`derived_B_search_result_types:[]`；三行全部 `mismatch:false` | `GREEN-import-identity.log`（sha256 `df5085bf…`） |
| `node --test --test-concurrency=1 tests/r4-02.test.mjs tests/source-imports.test.mjs tests/source-insights.test.mjs tests/note-evidence.test.mjs tests/library-search.test.mjs` | 0 | **74/74 pass，0 fail，0 skipped** | `GREEN-focused-suites.log`（sha256 `770ee2bf…`） |
| `cargo test --locked -p open-notebook-core --lib identity_check` | 0 | `1 passed; 0 failed`（同字节不同正文判不等；预查 key == store key） | `GREEN-rust-unit.log`（sha256 `6fca89d7…`） |
| 追加邻域回归：epub-chapters/doc-blocks/figure-citation/citation-locator/egress-guard/route-parity/data-tables/spreadsheet | 0 | 34/34 pass | `GREEN-import-adjacent-suites.log`（sha256 `1c0b27f2…`），含 R3-T14“duplicate PDF import cannot move a saved parse” |
| 追加邻域回归：source-chat/jobs/transformations/source-library | 0 | 38/38 pass | `GREEN-insight-generation-suites.log`（sha256 `2ed423de…`） |
| `env -u ELECTRON_RUN_AS_NODE npm.cmd run typecheck` | 0 | `tsc --noEmit` 通过（仅前端类型） | 见第 4 节 |

`tests/r4-02.test.mjs` 逐条覆盖：

- (a) 控制组：同正文再导入 → `source_id` 不变、`created:false`、A 洞见仍可搜索（1 次转换调用）。
- (b)+(e) 反例（embed=false 与 embed=true）：导入 failed、错误含“解析版本不同”、A 正文与洞见不变、搜索 `DerivedFromB` 无 insight 命中。
- (c) 冲突期间 `provider_calls` 增量为 0（文本与向量均无），即已有成功派生后不再重复付费。
- (d) 显式操作：对失败项 `POST /api/jobs/{id}/retry` 并重交 B 解析 → 再次 409 失败，`/api/source-imports` 中可见同一原因；库中仍只有 1 个来源、A 正文，绝不合并。
- 边界：不带派生的重复导入 completed 空操作、`content_adopted:false`（保住 R3-T14 既有契约）。
- 性能：连续 10 次同文再导入 → `sources:1`、正文不变、`derivation_calls:10`（每次请求的派生各 1 次）、`embedding_calls:0`。派生结果复用未实现（见第 6 节）。

## 4. 命令与日志摘要

- 修改文件 SHA256：
  - `source_imports.rs` `6d64c5eeee…`
  - `source_imports/identity_check.rs` `8aa09cc252…`
  - `insights.rs` `366e38f13e…`
  - `SourceImports.tsx` `b5c675b918…`
  - `tests/r4-02.test.mjs` `78a1a839a9…`
- 核心二进制：`417d811dc8853d7ca814c48347d267947b429594330ff6f7a995a2c8dc38f4dd`（最终构建，紧邻最终 GREEN 批次；并行工作树下其他 agent 的改动可能在该构建之后继续出现）
- 输入夹具：`agent-handoff/fixtures/same-text-bars-a.pdf` `22fe455b5d…`（探针日志内记录）
- 修前日志：`RED-import-identity.log` `73e57905…`、`RED-r4-02-test.log` `5dfd8c67…`
- 修后日志：见第 3 节各 sha256；`GREEN-r4-02-test.log`（单独运行，含性能行）`06e895c8…`、`GREEN-r4-02-and-r3-t14.log` `f94d08e4…`

## 5. 未运行（Not Run）

- 真实付费模型 / 真实账单；仅本机 mock provider。
- SQLite 迁移升级与旧库回读（本票无迁移；schema 仍 v53，bundle v22）。
- 桌面 UI 自动化 / Electron 走查（`tests/ui-*` 未跑；UI 文案改动未做真实渲染截图）。
- §8.2 Windows 全量 14 步门禁（按要求本轮不跑）与 `npm run build:web`。
- Excel/EPUB/图片等其它身份的漂移组合只由单元/既有邻域套件覆盖，未逐一构造 10 次重复样本。
- macOS/Linux 平台验证。

## 6. 剩余风险与集成者待办

1. **派生结果复用未实现**：10 次同文仍产生 10 次派生调用。若要“同输入摘要+模型指纹+模板参数复用等价结果”，需要为已生成洞见登记可核验的派生来源（现有表无此列），属共享接口/迁移决策，本文未擅自迁移。
2. **历史错绑洞见不可识别**：修复前已入库的跨正文洞见无法在没有来源版本证明的情况下与合法旧洞见区分；按票面“未知旧派生保持现状、不补 verified”处理。若产品要求标“待复核”，需由集成者分配 schema 字段与迁移号。
3. **“采用新解析”入口缺失**：当前冲突项只能保留原解析/丢弃暂存，没有“展示两版差异后采用 B”的显式路径（需要新路由与 UI，超出本文件所有权）。
4. 集成者需：把 `tests/r4-02.test.mjs` 注册进 `package.json` 的相应 suite（未改 package.json）；复核 `jobs.result` 新增字段 `identity_key/content_hash/version_id/content_adopted` 的对外接口与 `ImportJob` 类型；补 UI 自动化断言；跑 §8.2 全量门禁并更新 STATE/WORKLOG/关联票。

## 7. 回滚

- 生产行为回滚：单独 revert `source_imports.rs`、`source_imports/identity_check.rs`、`insights.rs`、`SourceImports.tsx` 四处即可；不涉及数据库结构，无需降级脚本。回滚后 workspace 数据保持可读（新写入的 `jobs.result` 字段是附加信息，旧代码忽略）。
- 数据面：失败导入保留暂存与 `source_imports.input`，用户可在导入记录中重试或丢弃；成功导入的 `source_versions`、`sources.version_id`、`identity_key` 语义未变。
- 单元/验证脚本：`tests/r4-02.test.mjs` 与 `agent-handoff/verification/r4-02-20261215/` 可整体删除，不影响产品代码。
