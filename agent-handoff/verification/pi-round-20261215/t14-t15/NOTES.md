# T14/T15 · 完整数字、误差/区间识别与逐条确认（2026-12-15）

## 修改文件

| 文件 | 改动 |
|---|---|
| `crates/notebook-core/src/research_reports/measurements.rs` | 新增整体结构识别 `structure_at`（均值±误差、区间、不等号/约等号、指数）、`Structure`/`StructureKind`、`number_prefix_span`、`number_context_char`；Unicode 上下标进入边界字符，`42 ms₂` 不再读成普通 ms 点；4 个新单测（模块共 11 个） |
| `crates/notebook-core/src/research_reports/comparison.rs` | 文字定位切片后新增 `cuts_token` 截断守卫（400）；`Evidence` 增加 `obstruction`；非点结构按整段跨度拒收并给出指名结构的核对消息；`select_candidate` 先选能精确验证声明值的候选（同页两个同单位测量不再总取第一个）；表格单元格同样识别结构 |
| `apps/desktop/src/ComparisonStudio.tsx` | 每条记录独立“单独确认”条件覆盖（留空沿用组条件）；结果显示服务端定位（页/字符区间或工作表!单元格）；“查看资料”携带定位打开原文；结构提示文案 |
| `apps/desktop/src/App.tsx` | 比较结果的 renderSource 接收定位；仅 PDF 来源用页锚点打开（文本来源保持分块视图） |
| `tests/comparison.test.mjs` | 新增正式契约测试：截断定位拒绝、误差/区间/不等号/指数拒绝、负数/前导小数/千分位/同页双测量/Unicode 下标/图号负例 |
| `tests/ui-comparisons.mjs` | 新增：逐条条件覆盖导致“条件不同”、定位文本展示、误差原文经 UI 拒绝、打开资料并返回 |

## RED（修复前）

- `red-continuity.log`（基线复制）：`no_partial_number=false`（`[1,6)` 定位返回 42 comparable）、`uncertainty_not_point_estimate=false`（`180 ± 42 ms` 提取 42）、`range_not_point_estimate=false`（`30–42 ms` 取上界 42）。
- `red-desktop-flow.log`（基线复制）：`uncertainty_not_compared=false`（界面显示“可比”）。

## GREEN（修复后，本目录日志）

| 命令 | 退出码 | 结果 |
|---|---|---|
| `node …/review-20261215-followup/continuity.mjs --check` | 0 | 8/8 契约 true（本次三项 + 既有对照全绿） |
| `node …/review-20261215-followup/desktop-flow.mjs --check` | 0 | 3/3 checks true |
| `node --test tests/comparison.test.mjs` | 0 | 4/4 通过 |
| `node tests/ui-comparisons.mjs` | 0 | PASS |
| `npm run typecheck` / `npm run build:web` | 0 | 见基线目录 |

## 设计决定

- 未支持的写法一律保守拒收（HTTP 400，消息指名结构与原文），不伪造单点观感；为将来“逐项确认数值/不确定度分列”的产品形态留出整段跨度与类型信息。
- 定位截断（切片首尾紧邻数字/单位字符）直接要求重新定位，避免“切片开头丢一位数字”类误证。
- 条件由用户逐条确认；服务端无法从正文可靠推断实验条件，因此不自动改写用户标注（复审将此列为产品改进建议）。
- 同页多个同单位测量：只有当候选能精确验证声明值时优先选中，否则维持原“同量纲首个”行为（冲突用例仍拒绝）。

## 已验证范围与 Not Run

- 已验证：真实 core HTTP、真实 Electron（创建比较、逐条条件、定位展示、打开资料返回、误差拒收）。
- Not Run：T14 人工标注、T15 人工盲评；比较结果的“保存修订/导出”仍是既有产品缺口（复审 §3 已列），本轮未新增；PDF 页级跳转已接，短语级回跳未实现，结果中显示精确字符区间供人工核对。

## 剩余风险

- 更激进的“±”写法（如 `42 ± 5%`）会因百分号不被识别为测量单位而按无法定位拒收——保守方向一致，但错误消息提示需回到原文。
- 条件推断未实现：正文条件与用户标注冲突时依赖逐条确认 UI。
