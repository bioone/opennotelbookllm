# R3-T18 桌面验收回执（2026-12-16）

工作树：`E:\electron\notebook\open-notebook-rust`，HEAD `23b627f` 加全部未提交工作。
本轮依据 `agent-handoff/PI_REVIEW_20261216.md` 第六节与其基线 13/32 推进；机读回执同目录
`gate-20261216-r3-t18.json`（含 30 个源码摘要、60 份证据摘要、逐命令退出码与本回执 Not Run 清单）。

## 0. 修前基线（RED）

| 前置检查 | 退出码 |
|---|---|
| `check-handoff-consistency.py` 与其 `--self-test` | 0 / 0 |
| `check-r4-integration.py --self-test` / `--ticket R3-T18` | 0 / 0 |
| `cargo build --locked -p open-notebook-core` / `npm run build:web` | 0 / 0 |

六份复审脚本全部 exit 1，逐字段复现 `observations.json` 的 **13/32**：

| 脚本 | 修前 | 失败断言 |
|---|---:|---|
| report-reading.mjs | 3/7 | keep_downgrade_in_reading_view / keep_downgrade_in_static_export / no_cross_device_support / no_reversed_finding_support |
| style-boundaries.mjs | 4/8 | ledger_matches / enforce_cap / no_use_after_withdrawal / no_orphaned_drafts |
| learning-context.mjs | 1/4 | paraphrase_not_mastery / duplicated_source_not_transfer / no_transfer_for_reworded_copy |
| reader-desktop.mjs | 2/4 | reader_downgrade / second_citation_matches |
| writing-editor.mjs | 2/3 | desktop_rule_reachable |
| desktop-audit.mjs | 1/6 | opens_reader_in_view / depth_ready / export_allowed / style_rules_load / readable_dark_claims |

原始日志：`baseline/`（`report-reading.txt` 等六份 + `README.md`）。

## 1. 修后结果（GREEN）

六份脚本全部 exit 0，**32/32**（`after/review-summary.txt`、`after/<script>.txt`）。

| 脚本 | 修后 | 修复内容 |
|---|---:|---|
| report-reading.mjs | 7/7 | 主张检查独立记录核实状态；数值绑定引用对象；方向/否定反转判为待核实；`ArticleSpec` 携带 `verificationStatus/Reason`，阅读器与三档导出同状态，限定语不再挤掉错误原因（`spec.rs`、`claim_gate.rs`、`measurements.rs`、`export.rs`、`Reader.tsx`） |
| style-boundaries.mjs | 8/8 | 盲评两次派发复用共享账本（真实 job + running step，`style_jobs.rs`），派发前执行额度检查（cap 0 → 409、0 调用），控制稿后重读输入摘要，样本/规则变化即中止且不发风格稿；删本事务清 `authorship`/`style` 文档（`style.rs`、`authorship.rs`、`api.rs`） |
| learning-context.mjs | 4/4 | 题族上下文改为“引用记录内容”而非来源 ID；晋级要求不同题族+不同情境+不同作答+跨 24h（`rubric.rs`、`policy.rs`） |
| reader-desktop.mjs | 4/4 | 引用按 修订+claim+evidence 组合解析，迟到响应不覆盖新选择；按钮可访问名含论文标题与序号（`Reader.tsx`） |
| writing-editor.mjs | 3/3 | 桌面保存 preference 时按作品 purpose 归档体裁，三篇同体裁偏好直接形成待确认规则（`artifacts.rs`、`style.rs`） |
| desktop-audit.mjs | 6/6 | 阅读器独立视图 + 焦点进出；正文主张去重；语义配对色（暗色 claim 13:1 / 亮色 12.94:1）；200% 缩放不截断；正文主栏、版本历史窄栏 |

## 2. 新增正式测试（均已注册进 suite）

| 文件 | 覆盖 | 结果 |
|---|---|---|
| `tests/r3-t18-learning-transfer.test.mjs` | 转录只记复习；改写不算掌握；新原文跨日仍升级 | 3/3 |
| `tests/r3-t18-report-verification.test.mjs` | 错值/错对象/方向反转在编辑器、阅读器与 brief/core/deep 全导出同状态 | 1/1 |
| `tests/r3-t18-style-boundaries.test.mjs` | 正常 2 派发 2 计量；cap 0 零调用；cap 1 首稿后 409；撤回中止；删本无残留 | 4/4 |
| `tests/r3-t18-preference-loop.test.mjs` | 三条偏好→待确认→应用（style_plan 命名规则）→撤销→另一体裁不受影响 | 1/1 |
| `tests/ui-second-citation.mjs` | 真实 Electron [2]→[1]→[2] 与迟到响应（RED 移除守卫即失败） | pass |
| `tests/ui-reader-contract.mjs` | 三按钮路径、导出解包（层级/版本/主张/引用/限定）、去重、200% 缩放、返回焦点、栏宽 | pass |
| `tests/r3-t18-mainline.mjs` | 验收主线：两篇争议文献→报告→可切深度离线网页→点开第二篇→个人修订→重开仍在 | pass |
| `tests/desktop.test.mjs`（扩展） | 三条带参请求放行 + 10 类非法形状拒绝 | 21/21 |

## 3. 全量门禁

| 步骤 | 结果 | 证据 |
|---|---|---|
| handoff / self-test / r4 self-test / r4 ticket | 4× exit 0 | `after/handoff.txt` |
| build core / build web / typecheck | 3× exit 0 | `after/build.txt` |
| `test:guards` | 20 pass / 0 fail，exit 0 | `suites/guards.txt` |
| `test:desktop` | 29/29，exit 0 | `suites/desktop.txt` |
| `test:integration` | 704/704，0 skip，exit 0 | `suites/integration.txt` |
| `test:ui` | exit 0，141 PASS 行，0 FAIL | `suites/ui.txt` |
| `cargo test --locked --workspace --no-fail-fast` | 615 pass / 0 fail，exit 0 | `suites/rust.txt` |
| rebuild + `tests/fixtures.mjs` 新鲜度 | exit 0 | `after/rebuild-fresh.txt` |
| `test:baseline` | 11/11，exit 0 | `suites/baseline.txt` |
| `test:release` | 19 pass / 3 skip / 0 fail，exit 0 | `suites/release.txt` |

## 4. 性能（三轮交替）

同机、Debug 构建、单机空闲：3 轮 ×（1 万 / 5 万 / 10 万），9/9 `marker_checks_passed`，
固定题集 Top1 98、Top5 100、MRR@5 0.9867 不变。`perf-guard --replay` 未改阈值：
10k 87p/3w/0f、50k 88p/2w/0f、100k 94p/4w/0f，全部 exit 0；warm_selected 超基线比例等告警如实保留。
原始件与对照说明：`perf/`。

## 5. UI 专项

`desktop-audit.mjs` 退出 0 且 6/6；截图与 `metrics.json` 在 `test-output/ui-audit-1797393410449/`（本轮复制：
`ui/` 附 metrics 摘要）。阅读面两主题 0 条低对比候选；zoom200 仅 2 条工作区小字低对比且无横向溢出；
工作区其余 31 条小号说明文字低对比保留为已知项（未以错误消失代替结果）。`reader-dark.png`、
`reader-full.png`、`zoom200.png`、`workspace-1000.png` 等为两主题各档视口佐证。

## 6. 关键决定

- 核实状态只增字段不改旧存储：`ArticleSpec/v1` 新增 `verificationStatus/verificationReason`，旧修订读取时重算，不写回。
- 题族/情境身份只由蓝图内容派生（FNV-1a 稳定键），来源 ID 仅作追溯；晋级判据收紧为“不同题族 + 不同引用内容 + 不同作答 + ≥24h + 错误之后”。
- 盲评同步接口复用共享账本：新建 `style_review` job + 单个 running step，不改变响应契约；抽出的 `personalization/style_jobs.rs` 承担 job 记账职责。
- 桌面 preference 保存自动按 purpose 归档体裁，显式体裁优先；撤销走既有 `decision:reject`。
- 机器可读回执：`gate-20261216-r3-t18.json`。

## 7. Not Run

真实付费模型与账单；人工盲评与真人 8 对延迟试验；真人长期学习效果（D0/D1/D7/D30）；
安装包/签名与 macOS/Linux；真实复杂 PDF 解析端到端性能、百万级、OCR、外部嵌入；Office 视觉验收与全部媒体解码回归。

## 8. 下一票

按 `STATE.json` 断点继续。回执滚动索引见 `STATE.json.runs[]`，工作日志见 `WORKLOG.md`。
