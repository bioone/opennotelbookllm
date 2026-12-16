# R4-T06 / R3-T24 + R3-T25 回执 · 图表与分析结果共用同一序列

- 日期：2026-12-15
- 原票：R3-T24（受限分析/重放）、R3-T25（离线交互成果）· 增量：R4-T06 · 指标：Q01（数值方向/事实正确）、Q22（原表、图、说明、导出一致）
- 平台：Windows x64 · Node v26.13.1 · cargo 1.100.1 · Python 3.14.10 · 本机临时 SQLite + 合成夹具，无真实付费模型、无网络
- 核心 SHA256：修前 `543ea952…`（当时工作树，含其他并行票已合入的改动）；修后 `417d811d…`（本票 GREEN 批次的构建，见 `GREEN-core.sha256`，与 `GREEN-workspace.json` 内嵌 `coreSha256` 一致）
- 源码摘要（`source-sha256.txt`）：`analysis.rs 8e4e1a04…`、`series.rs 5ff7cf6e…`、`interactive.rs 86912e78…`、`AnalysisPanel.tsx 48615733…`、`InteractivePreview.tsx 7ccc21e4…`、`datatables/series.ts 3bb6c6e1…`、`tests/r4-06.test.mjs 7e2f56ed…`

## 1. 用户场景与验收

给含一个缺测（空单元格）和一个负数（-2）的三行表画折线图。要求：

- 缺失值保持为断点（不是 0，也不借用邻行值）；负数保持为负、画在零轴另一侧。
- 图、返回的数据表、统计量、导出字节逐点来自同一个带符号 nullable 点列（`series_v2`）。
- 非法或乱序管线（未知操作、非法筛选符、聚合在分组前、图后还有步骤）必须以带步骤定位的错误拒绝，不得静默改判。
- 正例 `[null,-2,3]`：断点、负、正各就各位；离线重开仍读同一序列。

## 2. 修前 RED

命令与原始输出：

| 命令 | 退出码 | 证据 |
|---|---|---|
| `python -B agent-handoff/history/r4-20261215/R4/verification/probe.py` | 0（观察脚本） | `RED-probe.log` `bf980b74…` |
| `env -u ON_CORE_BIN -u ON_PROJECT_ROOT -u ELECTRON_RUN_AS_NODE -u ON_JOB_CONCURRENCY node …/workspace-probes.mjs --enforce` | 1 | `RED-workspace.json` `f57d4e80…` |
| `env -u ON_CORE_BIN -u ON_PROJECT_ROOT -u ELECTRON_RUN_AS_NODE node --test --test-concurrency=1 tests/r4-06.test.mjs` | 1（0 pass / 7 fail） | `RED-r4-06.log` `505973ad…` |

观察到的缺陷：

- `probe.py` `OBS chart`：`kind:"line"` 但全部渲染为 `<rect>`；`values:[null,-2,3]` 的 `null` 被过滤后按下标错位——A（null）得到高 106.7 的柱，B（-2）按绝对值画成 +160，C（3）反而高 0.0；`exportIdentical:true` 只说明导出与错误预览一致。
- `workspace-probes.mjs` `analysis`：`valid` 表 20/60 与图 [20,60] 一致；`invalid`（`aggregate→group_by→chart`）被接受，返回表 A=33.333/B=空、图只 1 个值 [33.333]、`skipped_non_numeric:0`；`inconsistent`（`group→mean→chart→sum`）被接受，表 40/60 而图停留在旧均值 [20,60]；`filterOp`（`operator:"invalid"`）被接受为 200 且静默清空所有行。T06 检查 `tableControl=true`、`opOrder=false`、`chartTerminal=false`、`invalidFilter=false`。
- `tests/r4-06.test.mjs` 六个子用例全失败：无 `series_v2`、`readSeriesV2` 所需模块不存在、错误消息不含步骤定位。

## 3. 修后 GREEN

| 命令 | 退出码 | 证据 |
|---|---|---|
| `node --test --test-concurrency=1 tests/r4-06.test.mjs` | 0（7/7） | `GREEN-r4-06.log` `773d114c…` |
| `node --test --test-concurrency=1 tests/r4-06.test.mjs tests/data-analysis.test.mjs tests/interactive-artifacts.test.mjs tests/data-tables.test.mjs` | 0（12/12） | `GREEN-focused.log` `61e5ac62…` |
| `python -B …/probe.py` | 0 | `GREEN-probe.log` `13dea071…` |
| `node …/workspace-probes.mjs --enforce` | 0（10/10） | `GREEN-workspace.json` `17d4c078…` |
| `env -u ELECTRON_RUN_AS_NODE node tests/ui-data-analysis.mjs` | 0（PASS T24） | `GREEN-ui-data-analysis.log` `e33ce3ac…` |
| `env -u ELECTRON_RUN_AS_NODE node tests/ui-interactive-artifacts.mjs` | 0（PASS T25） | `GREEN-ui-interactive-artifacts.log` `ff7a2c8d…` |
| `npm run typecheck` / `npm run build:web` | 0 / 0 | `GREEN-build-web.log` `12fe0608…` |

关键数字：

- `probe.py` `OBS chart`：`values:[null,-2,3]`，零轴 `y1=108.0`；唯一折线段 `data-from=1 data-to=2`（A 处断线）；A 为 `series-missing` 标记（cy=108，不是柱）；B `data-value=-2` cy=172（零轴下方）；C `data-value=3` cy=12（零轴上方）；`exportIdentical:true`。
- `workspace-probes.mjs`：`valid` 行 20.000000/60.000000 与图 `[20,60]` 同列；`invalid`/`inconsistent`/`filterOp` 均 400（`第 2 步（group_by）…`、`第 4 步（aggregate）…图表之后…`、`第 1 步（filter）…筛选操作符…`）；10 项 `proposedChecks` 全 true（T07/T08 检查未削弱，本轮它们也已被各自工作线修绿）。
- `tests/r4-06.test.mjs`：点列深比 `[{A,null,missing}, {B,-2}, {C,3}]`；表逐行键/值等于点列；`valid_count=2`、`missing_count=1`；导出 base64 解码与存储页逐字节一致；桌面 `apps/desktop/src/data-tables/series.ts` 的几何向量与导出 SVG 的 `cx/cy/zeroY/segments` 在 0.11 内逐点一致；旧 `result_json`（删掉 `series_v2`）新建成果时输出 `data-chart-fallback="true"`、无 `<svg>`、保留原表；全缺组输出 `data-series-empty="true"`；`filter*` 两个连续筛选有效。
- UI：`ui-data-analysis` 真实 Electron 走 筛选→分组→聚合→图表、重放、服务端拒绝文案；`ui-interactive-artifacts` 走沙箱预览、CSP/无脚本/无网络、导出字节一致、重启零生成。

## 4. 改动与设计决定

| 文件 | 内容 |
|---|---|
| `crates/notebook-core/src/data_tables/series.rs` | 填入 `Series`/`Point`（有序、带符号、nullable）、`Stage` 顺序、`step_error` 定位、`series_v2` JSON 与表投影；`format_cell` 统一六位小数 |
| `crates/notebook-core/src/data_tables/analysis.rs` | 重写 `execute`：唯一合法顺序 `filter*→group_by?→aggregate?→chart?`，`chart` 终止；未知操作/非法筛选符/非法聚合函数/乱序/二次分组或聚合全部带 `第 N 步（op）` 拒绝；聚合一次物化 `Series`，表与兼容 `chart` 字段都由同一点列投影；`aggregate` 对全缺失组返回 `null`（不再给 sum 伪造 0）；数值解析只接受有限数 |
| `crates/notebook-core/src/interactive.rs` | 图形只读 `series_v2`：折线按缺失断线、零轴、负值在零轴下、柱状缺失只留标记；`chart` 字段与点列不一致或旧结果时 `data-chart-fallback` 只显示原表；全缺时 `data-series-empty`；几何常量（520×200）与桌面共用 |
| `apps/desktop/src/data-tables/series.ts` | 新文件：版本化点列校验、表投影、`rowsMatchSeries`、共用几何（`SERIES_GEOMETRY`/`chartGeometry`） |
| `apps/desktop/src/AnalysisPanel.tsx` | 图表只从合法 `series_v2` 渲染；旧结果或无系列时退回表格并提示；保留 `role="img" aria-label="分析图表"` |
| `apps/desktop/src/InteractivePreview.tsx` | 旧/歧义成果预览退回数据表并提示，导出仍给归档原始字节 |
| `tests/r4-06.test.mjs` | 新增 1 个测试、6 个子用例，覆盖 (a)–(d)+旧结果回退 |

设计决定：`series_v2` 与旧字段并存（`result_version:2` 仅作标记），旧前端仍读兼容 `chart`；但新前端对没有 `series_v2` 的旧结果一律退表，不猜测图形。数据表对聚合结果直接由点列生成，因此“图后求和”这类歧义管线在服务端即被拒绝，不可能返回两种统计量。无数据库迁移、无 schema/bundle 版本变化（仍 v53 / bundle v22）。

### `series_v2` 契约（新增）

```json
{"version":2,"kind":"line|bar|table","x":"分组列","unit":null,"aggregate":"mean",
 "valid_count":2,"missing_count":1,
 "points":[{"key":"A","value":null,"unit":null,"missing":true},
           {"key":"B","value":-2,"unit":null,"missing":false},
           {"key":"C","value":3,"unit":null,"missing":false}]}
```

## 5. Not Run

- 未跑 §8.2 全量门禁（按本票指令留给集成者）；未跑 `cargo test --workspace`。
- 真实付费模型、真实供应商请求：未运行。
- 万点性能基准：图形点列上限沿用既有 `MAX_GROUPS=5000`（超过即带定位拒绝，原表不改写），未做 1 万点降采样渲染测量；标 Not Run。
- 单位传播：`grid()` 仍只取单元格 `value`，`series_v2` 的 `unit` 恒为 null（图/表/导出一致但未显示原始单位）；标 Not Run。
- 安装包、跨平台（macOS/Linux）、人工盲评：未运行。
- 真实用户“离线关闭再打开桌面并核对 A/B/C”的 UI 路径由 `ui-interactive-artifacts.mjs` 的重启零生成步骤覆盖，未做真人手工。

## 6. 兼容、回滚与残风险

- 兼容：`series_v2` 为附加字段；旧 `result_json` 保留原样，新入口退表；旧成品 HTML/导出字节不变（`旧归档保留原始字节和风险提示`）。
- 回滚：还原上表 7 个文件后执行 `cargo build --locked -p open-notebook-core` 并重建 web；无 DB 迁移需要回退，已存分析 JSON 无需清理。
- 剩余风险：旧已保存分析在新 UI/新成果中不再显示图形，需重跑分析生成 `series_v2`；`step["id"]` 未由现有前端发送，错误定位使用 1-based 下标；并行开发期间核心二进制会被其他工作线重建，回执中的 SHA 仅对应所记录批次。
