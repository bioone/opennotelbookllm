# R4-T08 侦察记录（待实现）

日期 2026-12-15 · 关联 R3-T14/T15/T22/T23/T25 · Q02/Q24 · 负责人：集成者（共享文件独占）

## RED（本树复现，核心 110a9822）

1. `node agent-handoff/history/r4-20261215/R4/verification/comparison_gc_probe.mjs --strict` → exit 1
   - `saved_points_to_old=true`、重启后旧版本 `after=404`、当前版本 200。
   - 日志：`agent-handoff/verification/r4-08-20261215/RED-comparison-gc.log`。
2. `workspace-probes.mjs` portable：`tableCount=1, sourceAnalyses=1, sourceInteractive=1` → `importTables=1, importAnalyses=0, importInteractive=0`；`tableListed/analysisListed/pageListed` 全 false；`omitted` 无这三类。
   - 原文：`agent-handoff/verification/r4-07-20261215/GREEN-workspace-probe.json` 的 `portable`/`proposedChecks`。

## 根因

- `store::reclaim_versions`（`crates/notebook-core/src/store.rs:731`）的「引用根」SQL 缺少**已保存比较**：
  `comparison_results` / `comparison_result_revisions.result_json`（v53，`store/schema_v53.rs`）里含 `source_version_id` 指针，未被引用即被回收。也可能缺其它 LIKE 根（需逐表对照 acceptance）。
- 启动只跑一次 `reclaim_versions(&connection, 200)`（`lib.rs:269`）：候选按 `created_at,id LIMIT 200` 取出后再跳过被引用项 → 前 200 个若都被引用，靠后的可回收版本永远轮不到（饥饿）。需要游标/分页且 LIMIT 只作用于真正可回收集合。
- `portable_copy.rs` 的 manifest `items`/`counts`/`omitted`（约 350–470 行）没有 `data_tables`/`data_table_analyses`/`interactive_artifacts` 三类；`transfer.rs` 导出/导入集合（1597 行）与 `bundle.data_tables` 已有但清单未披露。
- bundle 版本：如需新增携带类别，由集成者分配（不得冒用 v22；当前 v22）。

## 实现要点（来自 22_TASK_CARDS.md R4-T08）

- `RetentionRoot{owner,version,action}`：为所有版本引用根建反查索引（含比较保存、artifacts、学习卡、视频等已有根）。
- 回收游标分页、防饥饿；预览与执行共享 `stamp`，冲突 409。
- `CopyManifest{counts,omitted,stamp}`：预览实际导出集合、个人项与省略项；恢复后逐类对账；删除隐私要求优先（来源已删除时不恢复私人内容通过历史回跳）。
- 正例：保留比较仍可跳转；反例：仅余摘录却标可回原文；操作：点旧版原文并核对副本清单。
- 集成验证：复现比较 GC 与 workspace 副本、空库恢复固定版本；性能：万历史版本后台分批测前台阻塞。
- 新文件建议：`store/version_roots.rs`、`transfer/coverage.rs`、`tests/r4-08.test.mjs`。

## 决策（待实现时确认）

- 比较根：先修 `reclaim_versions` 引用根 + 游标防饥饿（最小闭环），再按 acceptance 全表审计。
- 便携副本：倾向「迁移模式携带 analyses/pages，清单逐类披露」；若代价过大，则显式列入 `omitted` 并给计数与理由（探针接受二者之一，但不能不报）。bundle 变更由集成者分配版本。
