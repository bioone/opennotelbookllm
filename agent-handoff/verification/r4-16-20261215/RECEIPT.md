# R4-T16 · 阅读深度和个性化预览 — 开发回执

- 原票：R3-T11（选材与上下文预算）、R3-T18（学习记录/掌握度）、R3-T21（成果库）
- 增量：R4-T16；依赖 R4-T11（画像/撤销）、R4-T13（ArticleSpec/阅读器）、R4-T14（知识状态 v2）
- 评估：Q06、Q08、Q16、Q19
- 环境：Windows / Node v26.13.1 / Rust 1.100.1 / SQLite v53 / bundle v22 / 本地模拟 provider
- 结论：**GREEN（需要集成者一行路由合并，见下）**。核心未合并到 `api.rs` 是按本票的独占文件约束执行，合并后实测全绿。

## 1. 修改文件

| 文件 | 内容 |
|---|---|
| `crates/notebook-core/src/personalization/reader.rs`（新） | 按概念深度存储（`reader.v1:<notebook>`，app_settings，**无迁移**）、预览/应用/撤销/读取、知识状态读取（learning 证据计数，只读）、记忆门禁复用、忽略信号、可重放事件、字节估算 |
| `crates/notebook-core/src/personalization.rs` | `routes()` 与 4 个处理器：`POST /api/notebooks/{id}/context-preview`、`GET/POST/DELETE /api/notebooks/{id}/reading-depth` |
| `crates/notebook-core/src/context_plan.rs` | `estimate_block` / `depth_estimate`：预览的 token 差额使用与请求预算相同的 UTF-8 字节估算 |
| `apps/desktop/src/articles/DepthSwitch.tsx`（新） | 每概念深度切换：先预览（强调/折叠项、记忆条目、成本差额），再“应用这次选择”，可“撤销全部” |
| `apps/desktop/src/articles/Reader.tsx` | 挂载 DepthSwitch；按概念覆盖层：速读折叠 prose（保留在页面）并显示省略内容；组件严格跟 ArticleSpec levels |
| `apps/desktop/src/VersionPassage.tsx` | 新增 `omission`：展示“此处按速读省略了解释（原文保留）” |
| `apps/desktop/src/SelectionActions.tsx` | 可选 `onDepth('brief'|'deep')`，宿主传入时出现“讲浅一点/讲深一点”（调用方在 App.tsx/EpubReader/PdfViewer，集成者接线） |
| `apps/desktop/src/LearningMemory.tsx` | “阅读深度”面板：列出已存方向与来源，一次确认撤销全部（可回溯的 undo 入口） |
| `tests/r4-16.test.mjs`（新） | 真实 HTTP 主路径的 RED/GREEN 用例 |

## 2. RED（修前，真实 HTTP）

```
env -u ON_CORE_BIN -u ON_PROJECT_ROOT -u ELECTRON_RUN_AS_NODE node --test --test-concurrency=1 tests/r4-16.test.mjs
```
- 退出码 1；`RED.log`；断言：`Error: 接口不存在或已删除`，`status: 404`，`tests/r4-16.test.mjs:180`（`POST …/context-preview`）。
- 修前核心 SHA256：`3de0bec3e178ed274c511a4a4884280768a387268726ababffc31d53819b686d`（`core-sha-red.txt`）。
- 该运行同时证明：没有“本次预览”入口；深度只能走整篇 `level`；没有反向/撤销入口。

## 3. GREEN（真实 HTTP + 模拟 provider）

核心侧全部逻辑都在本票文件内；唯一未落地的是 `api.rs` 的路由合并（独占约束禁止修改）。为得到可复跑 GREEN，用当前树副本加下面**一行**后构建，并冻结为 `target/debug/r4-16-merged-core.exe`：

```rust
// crates/notebook-core/src/api.rs, after .merge(crate::memory::routes())
        .merge(crate::personalization::routes())
```

- `integrator-api-merge.txt`；合并构建产物 SHA256：`339ce7334d5877889e1c725b15620ef36e5be792c919d56a5ea76e242626c46a`（`core-sha-merged.txt` / `core-sha-final.txt`）。
- GREEN：
  ```
  ON_CORE_BIN=<r4-16-merged-core.exe> env -u ON_PROJECT_ROOT -u ELECTRON_RUN_AS_NODE node --test --test-concurrency=1 tests/r4-16.test.mjs
  ```
  退出码 **0**（`GREEN.log`）。诊断：`200 concept switches: 1295 ms; first deltas 0, -132, 132, -132, 132, -132`。
- 聚焦套件（同一合并二进制）：
  ```
  ON_CORE_BIN=<merged> … node --test --test-concurrency=1 tests/r4-16.test.mjs tests/r4-11.test.mjs tests/r4-13.test.mjs tests/r4-14.test.mjs tests/r4-scenario.test.mjs
  ```
  退出码 **0**，21/21（`focused.log`）。
- Rust 单测：`cargo test --locked -p open-notebook-core --lib personalization::reader` → 4 passed / 0 failed（`rust-unit.log`）。
- `npm run typecheck` → 退出码 0。
- 主树无路由二进制已恢复：SHA256 `4cdbd3b00afbcab82928236c08aad686cad103110841b7f2405ed474736ff028`，路由标记 0（`core-sha-main-restored.txt` / `core-sha-final.txt`），`cargo build --locked -p open-notebook-core` 退出码 0。

## 4. 验收映射

| 卡上验收 | 证据（tests/r4-16.test.mjs） |
|---|---|
| 切换已有层零调用，撤销后无个性化残留 | 全程 `provider.calls` 计数不变；`DELETE reading-depth` 后 `plan.stored == []`、DB 中 `reader.v1:*` 的 `concepts == {}` 且保留 `reset` 事件 |
| 正例：已知定义可折，限定词仍可见 | “干燥站点”绑定 1 次独立作答；预览给出 `origin=derived/brief`，`caveatFixed=true`，`qualification` 保留；brief/deep 两次文章请求 claims/evidence/spec_digest 完全一致 |
| 反例：停留长即标不会、摘要删限制 | `signals.dwell_ms=900000` 只进 `ignored` 且知识状态逐项不变；`hide_claims`、`depth='hidden'`、未知概念均 400，且预览中的 `emphasis/simplified` 由 ArticleSpec levels 复算一致 |
| 操作验证：前后切换、关记忆重开、适用范围 | A=deep/B=brief 独立；A deep→brief 反向不动 B；关记忆并重启后自动建议停（origin=default）而知识记录仍可读；手动选择仍生效直到撤销 |
| 200 块切换与 token 差额逐次报告 | 200 次切换 1295 ms，逐次返回 `estimate.{current,proposed,delta}` 且 `delta=proposed-current` |
| 预览先于应用 | `POST context-preview` 返回 `applied=false`；随后 GET 仍为旧方向；应用响应 `applied=true` |

## 5. 数据兼容 / 回滚

- 无迁移、无新表：唯一持久物是 `app_settings` 的 `reader.v1:<notebook>`（版本 1，损坏即报错且保留原记录）。
- 回滚：DELETE `reading-depth`（撤销全部）或删除该 setting；文章、claims、evidence 完全不受影响。
- 旧工作区没有该键时默认全 `core`，阅读页面照常工作。

## 6. 集成者接线（必须）

1. `crates/notebook-core/src/api.rs`：在 `.merge(crate::memory::routes())` 后加 `.merge(crate::personalization::routes())`（一行）。
2. `apps/desktop/electron/policy.cjs`：允许 `POST /api/notebooks/{id}/context-preview`、`GET/POST/DELETE /api/notebooks/{id}/reading-depth`（route-parity 会逐条要求）。
3. `package.json`：在 `test:integration` 注册 `tests/r4-16.test.mjs`（本票未改 package.json）。
4. 可选 UI 接线：`SelectionActions` 的 `onDepth` 由 App.tsx/EpubReader/PdfViewer 传入“讲浅一点/讲深一点”；`DepthSwitch` 已由 `Reader.tsx` 自动挂载，`LearningMemory` 的“阅读深度”撤销面板已随现有面板挂载。

## 7. Not Run 与残余风险

- Not Run：真实付费模型/费用、Electron UI 套件（本票未新增 `ui-*`）、完整 §8.2 全量门禁（按任务要求不跑）、人工阅读试验。
- 残余风险：① 未合并路由前一切新接口 404（集成后按上面的命令复跑即可）；② 每概念速读折叠的是 UI 层 prose（原文块保留、限定在主张上），未改变 ArticleSpec/导出字节，这一取舍以测试中的 spec_digest/claims/evidence 全等固定；③ `reading-depth` 目前按 revision 的 claim 概念寻址，跨修订的同一概念不会自动迁移（默认回 core，可手动重选）。

## 8. 证据清单

- `RED.log` / `RED-assertion.txt`、`GREEN.log`、`focused.log`、`rust-unit.log`（`GREEN-first.log` 为中间一次“重置后 origin”断言语义修正前的失败记录，保留作过程证据）
- `core-sha-red.txt`、`core-sha-merged.txt`、`core-sha-main-restored.txt`
- `source-sha256.txt`、`changed-files.txt`、`integrator-api-merge.txt`
