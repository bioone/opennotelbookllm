# R4-T08 / R3-T14 · R3-T15 · R3-T22 · R3-T23 · R3-T25 回执 · 版本保留、备份与迁移清单

- 日期：2026-12-15
- 增量：R4-T08 · 指标：Q02、Q24
- 平台：Windows x64 · Node v26.13.1 · 临时工作区与合成数据，无真实付费/外发
- 核心 SHA256：修前对照 `fa6e224591b1b77a3b869a4cad12d41ad16c87b25b25fb27a723fca7f21c3054`（pre-T08）；修后 `71c3ce28da4c07f099999b48d08f88b2ba675454c2c6f98fdba15c1e247832aa`
- 说明：与 5 个并行 Agent 同树推进；修后核心由 T08 源码构建，之后其他 Agent 的编辑不影响本回执结论。

## 1. 缺口与验收

| 缺口 | 旧行为（本树复现） | 应当成立 |
|---|---|---|
| 版本回收漏根 | 已保存比较仍指向旧版本，重启后回收线程删除它：`--strict` 退出 1（`after=404`，当前 200） | 比较引用的版本可读，跳回原文 200 |
| 回收饥饿 | 候选先取 `LIMIT 200` 再跳过被引用项：前 200 被引用时，后面的可回收版本永远回收不到 | 游标推进，引用前缀不阻塞其后可回收版本 |
| 迁移清单漏报 | 副本清单无 `data_tables` item，也无 `data_table_analyses` / `interactive_artifacts`；恢复后分析/交互页为 0 且未披露 | 携带项逐类列出；不携带项带实时计数与理由 |

## 2. 改动

| 文件 | 内容 |
|---|---|
| `crates/notebook-core/src/store.rs` | `reclaim_versions` 重写：新增 `comparison_result_revisions.result_json` 引用根；keyset 游标（`app_settings.source_version_reclaim_cursor`）按 `(created_at,id)` 推进，被引用项跳过但不再阻塞其后候选；单次扫描上限防长引用前缀拖慢启动；引用判定抽为 `cited_version`。未改 schema（v53 / bundle v22 不变） |
| `crates/notebook-core/src/portable_copy.rs` | 清单为每个随包 `data_tables` 生成 `data_table` item 与计数；`omitted` 增加 `data_table_analyses`、`interactive_artifacts`，带本库实时计数与「换机用整库备份」理由；恢复对账用 |
| `tests/r4-08.test.mjs`（新，已注册 `test:integration`） | 3 条正式回归（下节） |

## 3. RED

- `comparison_gc_probe.mjs --strict` → 退出 1，`saved_points_to_old=true`、`after=404`（`agent-handoff/verification/r4-08-20261215/RED-comparison-gc.log`）。
- 正式套件对修前核心 `fa6e2245` → **3/3 失败**（`RED-r4-08-tests.log`）：比较引用的旧版本重启后被回收（404 / 断言失败）；引用前缀后的 10 个未引用版本始终不回收；清单缺 `data_table`、`data_table_analyses`、`interactive_artifacts`。
- 接入工作区探针同时显示 `tableListed/analysisListed/pageListed=false`。

## 4. GREEN

- `comparison_gc_probe.mjs --strict` → **退出 0**：`saved_points_to_old=true`、`after=200`、`current=200`，比较快照 `42 ms` 保留（`GREEN-comparison-gc.log`）。
- `workspace-probes.mjs --enforce` → **退出 0，全部 10 项断言通过**（`GREEN-workspace-probe.json`）：`tableListed/analysisListed/pageListed=true`，`tableControl/opOrder/chartTerminal/invalidFilter` 与 T07 三字段同绿。
- 正式套件 **3/3**（`GREEN-r4-08-tests.log`）：
  1. 已保存比较在解析版本切换 + 真实重启回收后仍可读，条目 `source_version_id` 与原文快照不变，当前版本正常；
  2. 210 个合成版本、前 200 被比较引用、后 10 未引用：一次启动回收后 200 个引用版本全部保留、10 个未引用全部回收（修复前永不回收）；
  3. 迁移副本清单列出 `data_table` item；`data_table_analyses`/`interactive_artifacts` 以实时计数与理由披露；导入恢复后表到达、披露的省略项如预览所述不在副本中。
- 聚焦回归 **40/40**（`GREEN-focused-tests.log`）：`r4-08`、`comparison`、`portable-copy`、`source-library`（含 `reclaim_versions` 既有单测）。

## 5. 兼容与回滚

- 兼容：游标为新增 `app_settings` 键，缺失时从最旧候选开始，旧工作区行为不变；回收仍是「当前版本 + 所有引用根可见」；不携带的派生类别只做披露，不改变既有包内容；schema v53、bundle v22 不变。
- 回滚：还原上述两个文件并重建 core；游标键可留在 `app_settings`（无副作用）。

## 6. Not Run

- 万历史版本后台分批与前台阻塞性能：待独立时段，本票不与其他高负载同测。
- `PortableCopyDialog` 桌面手工路径：本票为 API 级端到端；真实换机/安装包恢复属 T22/T23，维持 Not Run。
- 迁移副本携带 `data_table_analyses`/`interactive_artifacts`（而非披露省略）：产品增强项，本票按卡片的「携带和遗漏逐类对账」以披露 + 计数交付，已列入后续增量。
