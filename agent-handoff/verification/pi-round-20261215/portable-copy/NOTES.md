# T23 便携复制清单个人内容披露 — 回执

日期：2026-12-15 · 目录：`agent-handoff/verification/pi-round-20261215/portable-copy/`

## 改动文件（仅本票归属）

| 文件 | 改动 |
|---|---|
| `crates/notebook-core/src/portable_copy.rs` | 三分类清单（content/personal/omitted）、share/migration 模式与默认值、分享模式剔除个人进度的服务端实现、`preview:true` 只回清单 |
| `apps/desktop/src/PortableCopyDialog.tsx` | 模式选择、三分类与逐项计数展示、预览被编辑后的摘要比对与二次确认（stale 提示） |
| `tests/portable-copy.test.mjs` | 新增 T23：唯一标记的正/负样本，预览 = 实际包 = 空库导入一致（13/13 通过） |
| `tests/ui-portable-copy.mjs` | 新增桌面断言：share 默认与扣留计数、migration 逐项、编辑错因后需再次确认才导入 |

未触碰其他模块（未改 `lib.rs`/`api.rs`/`transfer.rs`/`policy.cjs`/`quizzes/wrong.rs`）。无新增 SQLite 迁移；bundle 格式版本未升（剔除后的包保持 v21/v22 结构，导入端继续接受）。

## 分类与模式设计

清单新增 `mode`、`categories`（content / personal / omitted 三类，各自 counts）与 `personal`：

- `personal.counts`：`quiz_attempts`、`wrong_notes`、`quiz_help`、`practice_scopes`、`card_ratings`、`learning_records`（学习概览进度：已完成章节/活动）。
- `personal.items`：实际随包的逐项条目，kind 为 `quiz_attempt`、`wrong_answer_note`、`quiz_help`、`practice_scope`、`card_rating`、`learning_record`，每项带 `sha256`。
- migration 模式：上述计数同时并入顶层 `counts`（含 `wrong_notes`），条目在 `personal.items` / `categories[1].items`。
- share 模式（默认）：`personal.included=false`、`personal.counts` 全 0、`personal.withheld_counts` 给出完整导出中将被扣留的逐类数量，`omitted` 增加 `personal_progress` 条目说明可切换到迁移模式。

模式入口：`POST /api/notebooks/{id}/portable-copy` 的 JSON body `{ "mode": "share"|"migration", "preview": bool }`。空 body = share（默认安全）；未知值 400。`preview:true` 只返回 manifest，不返回 bundle。GET `portable-manifest` 固定为 share 默认（桌面迁移预览走 POST，因 IPC 白名单不接受查询串）。剔除在 `portable_copy.rs` 内完成：`quizzes[].attempts=[]`、卡片 `mastery="new"`、概览进度复位；`quizzes`/`learning_decks`/`learning_overviews` 不存在时不新增键。

## 已验证

- `cargo build --locked -p open-notebook-core` → 0。
- 单元测试 `portable_copy` → 3 passed（含「无 quizzes 键的包不产生 null 键」）。
- `node --test tests/portable-copy.test.mjs` → 0，13/13。
- `npm run build:web` → 0；`node tests/ui-portable-copy.mjs` → 0。
- `learning-flow.mjs --check` → 退出 1（其他票契约未过），目标两项为 true：`note_disclosed_if_exported=true`、`export_round_trip_control=true`（`green-contracts.json`）。
- RED：按收尾指令采用基线日志 `baseline/new-learning-flow.log` → `red-learning-flow.log`（`included=true`、`travels=true`、`note_disclosed_if_exported=false`）。本人首次实跑因共享树源码比二进制新而被 freshness 检查拒绝（见 `red-learning-flow.err`），未再重建历史二进制。

## 未运行 / 风险

- 未运行全工作区门禁与其他模块测试（由集成者执行）。
- 分享模式剔除后的包未经真实桌面「下载再导入」路径验证：桌面仍为复制到本工作区（原有 affordance），未新增下载按钮。
- `learning-flow.mjs` 默认走 share，因此 GREEN 的 included=false；迁移模式的披露由正式测试 T23 与 UI 用例覆盖。
- 并发写入：预览后若其他窗口编辑的是个人内容，share 模式不会因此变包（正确），migration 模式会触发 stale 二次确认（UI 用例覆盖错因编辑）。
