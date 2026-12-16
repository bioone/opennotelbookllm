# 文风面板与授权设计 · R3-T19 设计线证据（2026-12-16）

## 改动文件

- `apps/desktop/src/writing/RuleReview.tsx`：重做规则、授权、首用、加载/失败/重试、恢复未决对比与两稿对比状态。
- `apps/desktop/src/writing/rule-review.css`（新）：面板专用样式（16px 复选框、13px 提示、8/12/16 间距、浅/深色对比度 ≥4.5:1、窄容器逐稿切换、等宽双栏）。
- `apps/desktop/src/ArtifactEditor.tsx`：`风格规则与盲评` 入口 `aria-expanded`/`aria-controls`、焦点归还、把修订号/模型连接/`onEditSection` 传给面板；“编辑此节并标记写法”直接以「编辑偏好候选」意图打开该节并聚焦正文。
- `apps/desktop/src/styles.css`：作品编辑器全宽输入只作用于非 checkbox/radio 的输入，修复 722px 宽复选框。
- `tests/ui-style-panel.mjs`（新）：真实 Electron（临时 profile、合成数据、仅本机回环 mock provider）8 步验收。
- 证据输出：本目录。

## 验收命令与结果

| 命令 | 退出码 | 结果文件 |
|---|---:|---|
| `env -u ELECTRON_RUN_AS_NODE -u ON_CORE_BIN node agent-handoff/verification/desktop-review-20261216-pm/style-panel.mjs --check` | 0 | `style-panel-check.json`（3/3 通过） |
| `node tests/ui-style-panel.mjs` | 0 | `ui-style-panel-run.json`（8 步 PASS） |
| `node agent-handoff/verification/desktop-review-20261216/desktop-audit.mjs --check` | 0 | `desktop-audit-check.txt`（6/6） |
| `node agent-handoff/verification/desktop-review-20261216/reader-desktop.mjs --check` | 0 | `reader-desktop-check.txt`（4/4） |
| `node agent-handoff/verification/desktop-review-20261216/writing-editor.mjs --check` | 0 | `writing-editor-check.txt`（3/3） |
| `node tests/ui-reader-contract.mjs` | 0 | `ui-reader-contract-check.txt` |
| `npm run typecheck` | 0 | 终端结果 |
| `npm run build:web` | 0 | 终端结果 |

说明：`desktop-audit.mjs` / `reader-desktop.mjs` / `writing-editor.mjs` 每次运行前均按 `tests/core-freshness.mjs` 确认默认核心二进制不旧于 `crates/**` 源码。

### style-panel.mjs 关键测量（修前 → 修后）

| 字段 | 修前（baseline JSON） | 修后（`style-panel-check.json`） |
|---|---:|---:|
| `checkboxWidth` × `checkboxHeight` | 722.67 × 14 | 16 × 16 |
| `labelHeight` | 176 | 21.7 |
| `textStartsAtX` | 730.67（越出面板） | 57.33（面板内、紧邻复选框） |
| `textStartsBeyondPanel` | true | false |
| `hintHeaderOverlapPx` | 7 | 0 |
| `hintSize` | 11px | 13px |
| `toggledOffCenter`（点框左缘 6px） | true | false（禁用态；启用态由 `ui-style-panel.mjs` 验证远离复选框不切换） |
| `checks` | 1/3 | 3/3 |

`ui-style-panel.mjs` 另外断言：只有一个 checkbox；勾选前 0 次模型调用；生成恰好 +2 次；体裁/小节/示范范围/本轮结束都会清空授权；延迟旧体裁响应不覆盖当前视图；加载/失败/重试；空体裁使用真实 `works` 数（1/3）；「更喜欢 A/B」、无「保留 A/B」、不改变正文文案；宽屏双栏等宽同底色；窄容器（640px 视口）标签切换与逐稿滚动位置保留；浅/深色 40 个可见文本节点均 ≥4.5:1（0 失败）；200% 缩放 0 溢出；关闭面板焦点回到触发按钮；重开恢复未决对比 0 次模型调用；跳过结束本轮不改规则；首用按钮直接进入编辑并聚焦正文。

## Impeccable 证据

- 工具：`test-output/impeccable-audit-tool/node_modules/@impeccable/cli-windows-x64/bin/impeccable.exe detect`。
- 源码扫描：修前 `RuleReview.tsx` 0 条（`agent-handoff/verification/desktop-review-20261216-pm/style/source.json`）；修后 `RuleReview.tsx` + `rule-review.css` 0 条（`impeccable-source-after.json`）。
- 真实 Electron CDP 扫描（面板打开、有规则与两稿状态）：修前全窗 69 条、面板内 4 条（3 处 11px 提示 + 1 处 4.1:1 低对比；`baseline-pm-cdp.json`，与 `UI_CRITIQUE_20261216_PM.md` 一致）；修后全窗 65/60 条（均为背景既有问题，不在本线范围），**面板内 0 条**（`detect-panel-rules.json`、`detect-panel-pair.json`，见 `impeccable-before-after.json`）。
- 启发式基线：18/40（P1 8 项、P2 7 项、P3 1 项，`UI_CRITIQUE_20261216_PM.md`）。本线处理了 F1/F2/F3/F4/F5/F6/F7/F8/F9/F10/F12/F13/F15；面板相关的低对比/11px/授权溢出/旧响应/首用/双稿都已实测验证。F11 仅能展示 API 实际提供的作品数、信号数、时间、信号/作品族 ID（详见下节缺口）；F14/F16 不在本线面板范围。

## 截图（本目录）

- `panel-rules-light.png`：有规则 + 本次授权（浅色，正常宽度 1466×898）。
- `panel-pair-light.png`：两稿对比（浅色，宽屏等宽双栏）。
- `panel-pair-dark.png`：同一状态深色主题。
- `panel-pair-narrow.png`：640px 视口窄容器逐稿切换。
- `panel-zoom200.png`：200% 缩放无溢出。
- `panel-empty-light.png`：无规则首用引导（文献综述 1/3 篇不同作品）。
- `style-panel-actual.png` / `style-panel-css-only.png`：`style-panel.mjs` 采集的当前与隔离 CSS 对照。
- 基线对照：`baseline-pm-measure.json`、`baseline-pm-cdp.json` 直接复制自 2026-12-16 下午复审。

## API / 策略缺口（未改 Rust 与 policy.cjs）

1. **F11 缺少改前/改后句子字段**：`GET /api/notebooks/{id}/style-rules` 的每条规则只返回 `support_works`、`support_families`、`basis_signal_ids`、`counterexample_*`、`last_evidence_ms` 等标识与计数；`GET /writing-samples` 也只有样本/反例指针与哈希，没有真实编辑的改前/改后文本、作品标题或时间线。面板只展示真实可得的依据摘要与 `<details>` 内的信号/作品族 ID，没有编造原句。建议后端在 rule JSON 增加如 `evidence: [{signal_id, work_id, work_title, before, after, at_ms}]`（或在允许的只读路由返回编辑记录），并允许“排除这条依据/撤销偏好”的现有或新增动作。
2. **模型连接名称不在 `style-rules` 视图**：`POST /style-reviews` 支持 `provider_id`，但规则视图没有默认 provider/model 字段。面板由 `ArtifactEditor` 传入当前 provider 名称 + chat model 并随请求发送 `provider_id`；若没有传入则显示“默认模型连接”。
3. 所有使用的路由均已存在于 `policy.cjs` 白名单：`GET /style-rules?genre=`、`GET/POST /style-reviews`、`GET /style-reviews/{id}`、`POST /style-reviews/{id}/decision`、`POST /style-rules/{id}/decision`。无需新增路由/查询白名单。
4. 授权里的示范可选数量来自 `plan.examples.length`（后端按 `max_examples=2` 截断后的真实指针数）；同体裁全部已确认样例数在 `genres[].samples`。

## 新测试注册行

在根 `package.json` 的 `test:ui` 脚本中、`node tests/ui-reader-contract.mjs` 之后加入 ` && node tests/ui-style-panel.mjs`（即 `... && node tests/ui-reader-contract.mjs && node tests/ui-style-panel.mjs && node tests/r3-t18-mainline.mjs`）。
