# 交付报告 · Round 1（复审 64af6e2 收口）— 2026-12-14

目标：`mxndsskp-63fb4x`。基线 `64af6e2b023bcd13d70b737462607632f3d2f976`，SQLite schema v52 / bundle v22。本报告描述第一轮开发：把 `PI_REVIEW_64AF6E2.md` 与 `PI_DEEPTUTOR_LOCAL_GAPS.md` 的 17 项建议契约从「5 通过 / 12 未满足」推进到 **17/17 全绿**，补齐审计发现的桌面缺口，并在最终修订上通过 §8.2 全量门禁。

## 1. 结果一览

| 验证 | 结果 |
| --- | --- |
| `observe.mjs --check` | **11/11 PASS，exit 0**（基线 2/9） |
| `learning-invariants.mjs --check` | **6/6 true，exit 0**（基线 3/3） |
| `verify-round1.sh` | observe/invariants/minimal-regression/typecheck/guards/buildWeb + 6 份 Electron 套件，全部 exit 0 |
| §8.2 全量门禁（phase1 收尾，最终修订） | **14 步 exit 0**：rust 486/0/2、integration 513/513、ui 37 脚本/97 行 PASS、desktop 28/28、baseline 11/11、release 18/3 跳过 |
| 交叉合并回归 | cargo workspace 486/0/2；integration 511/511（当时）；随后最终 513/513 |
| 交接门禁 | `check-handoff-consistency`（含 --self-test）exit 0 |

回执：`agent-handoff/verification/gates-20261215/final-round1-phase1/20261215-001056/commands.jsonl`；逐项证据见 `agent-handoff/verification/goal-baseline-20261214/`。

## 2. 12 项未满足契约 → 修复与证据

| 契约 | 修复 | 关键证据 |
| --- | --- | --- |
| T15-conversion / duplicate / missing | 服务端从定版解析取值；注册单位（mM↔µM、ms↔s ×1000）核验客户端声称，矛盾 400；手工值隔离标记；按 source+version+locator 去重，≥2 独立观测才 `comparable` | `t15-integration/`（RED→GREEN、74/74、ui-comparisons） |
| T16-invalid-facts | 新 `slides/plan_check.rs`：页存在 + 引句逐字（空白归一）；审核必须带 `base_revision`（缺失 400、过期 409、重复幂等）；来源变化/无法核验 → 409 + `stale`，不可审核/导出 | `t16-integration/`（13/13、48/48、ui-slide-plans） |
| T17-unlinked / T17-tail | 新 `podcast/scope.rs`：创建时冻结选源（briefing/sources/notebook），派发前重查关联（解绑→拦截，0 调用）；引用只接受**实发片段**中的连续文本，伪造行丢弃；版本在调用前捕获、发布前复核 | `t17-integration/`（22/22、ui-podcast-lines/voice） |
| T20-budget | 章节出卡走 `studio_jobs::submit("learning_deck")`：零限额 409 不派发、单事务发布、用量账本计数、并发不超发、同键幂等 | `t20-integration/`、`tests/learning-deck-budget.test.mjs` |
| T18-identity / T19-stale | 列表返回真实 `notebook_id`；共享有效证据投影：历史保留、当前计数/队列排除 stale | `t18-integration/`（学习簇+回归、UI） |
| T19-read / T19-past-defer | 空目标以创建/修订时间为稳定锚点，重复读不漂移不追加；延期必须晚于服务端当前时间 | 同上 + learning-invariants 6/6 |
| T20-stale-grade | 复习事件事务内 CAS：旧卡修订 409 不落库；同 request_id 同内容幂等、异内容 409 | 同上 |

契约语义的正式回归位置：`tests/comparison.test.mjs`、`slide-plans.test.mjs`、`podcast-segments.test.mjs`、`learning-objectives.test.mjs`、`review-queue.test.mjs`、`learning-flashcards.test.mjs`、`learning-deck-budget.test.mjs`（均已注册进对应 npm suite）。

## 3. 桌面入口与数据完整性（审计 P0/P1 收口）

- **比较（P0，此前完全无 UI）**：`ComparisonStudio.tsx` + 成果库「新建比较」+ App 模态；`tests/ui-comparisons.mjs` 验证选源→条件/单位/值→结论→引用回原件→返回。
- **测验提示（P1）**：点击「显示提示」先 `POST attempts/{id}/help` 再显示；`ui-quizzes.mjs` 断言 `quiz_attempt_help` 点击前 0、后 1 且 question_id 对应。
- **学习卡历史（P1）**：`StudySession` 评分历史 + 打开任意历史卡修订；`ui-learning-overviews.mjs` 断言。
- **出卡生成入口**：手工/从资料生成两种模式（后台 job+轮询+可停止），任务中心 `打开卡组` 回跳；`tests/ui-flashcard-generation.mjs`（RED1/RED2→GREEN）。
- **幻灯片页排序（P1）**：上/下移按钮调用 `pages/order`，页 id/旁白绑定不变；`ui-slide-plans.mjs` 覆盖重开保持顺序。
- **单本复制披露**：manifest 显式列出 `learning_progress`（目标/证据/复习记录实时计数），说明测验作答随包携带、换机迁移用整库备份；`portable-copy.test.mjs` 12/12 + `ui-portable-copy.mjs`。
- **整库备份回环**：新增判例（学习目标/卡组/评分事件经 `--workspace-backup`/`--workspace-unpack` 往返 + `integrity_check=ok`），`test:desktop` 28/28。
- **迁移套件**：`tests/migrations/workspace-v51.mjs`、`studio-ledger.mjs` 2/2；数据簇 32/32。

## 4. 边界与 Not Run

- Not Run（沿用授权边界）：T14 人工 gold/盲评、T23 真实模型质量、T22 安装包/签名/升级实机、macOS/Linux 实机、协作/同步/移动真机；T24/T25/T26 桌面 UI 与稀释项按 P2/phase-3 记录（审计报告）。
- 已知差异：页排序只改 `outline.pages` 位置，`outline.plan.pages` 保持计划顺序；比较 UI 未暴露 `manual` 覆盖与 `locator` 字段（服务端已返回）；旧播客（空/legacy 范围）按 intended 语义回退为仅简报直到用户重选。
- 每张 R3 票仍保持 `in_progress`：本地子范围已收口，整票含人工/真实环境项，待用户门禁后标 `verified`。

## 5. 复现命令（最终修订）

```bash
python scripts/check-handoff-consistency.py
python scripts/check-handoff-consistency.py --self-test
cargo build --locked -p open-notebook-core
node agent-handoff/verification/review-64af6e2-20261214/observe.mjs --check
node agent-handoff/verification/review-64af6e2-20261214/learning-invariants.mjs --check
bash agent-handoff/verification/goal-baseline-20261214/verify-round1.sh
bash agent-handoff/verification/goal-baseline-20261214/gate-8.2.sh <ticket>
```

## 6. 下一阶段

phase-2（索引与检索性能）进行中：`perf-profile-optimize` 正在对 `retrieval.rs::bm25_with_corpus` / `scope_scan` 路径插桩并采集 1 万/5 万/10 万 ×3 冷启动前后数据与检索质量对比；随后完成 task-perf-bg（后台/增量/恢复/取消/可视化）、task-perf-bench、task-perf-guard（防退化门槛）。
