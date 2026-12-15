# Pi R3 基线核对（2026-12-15）

工作目录：`E:\electron\notebook\open-notebook-rust`

## 1. 工作树与源码身份

| 项目 | 值 | 证据 |
|---|---|---|
| HEAD | `64af6e2b023bcd13d70b737462607632f3d2f976` | `head.txt` |
| 跟踪改动 | 101 个 `M` | `git-status.txt` / `git-status-sorted.txt` |
| 未跟踪（基线时刻，为本轮回执目录建立前） | 56 项 | `git-status-sorted.txt` |
| staged | 无 | `git-diff-cached-stat.txt` |
| 源码清单 | 2199 个跟踪+未跟踪文件（含回执历史） | `source-files.txt` |
| 源码摘要清单 SHA-256 | `a870e32d019bc10cbb6eba8cf674b0281aad398539c797f8b83641359c16436b` | `source-sha256.txt` |
| core 二进制（构建前） | `99d5ae5bb58c5dca148d8c31d76381cd392e604459f9b270dfb40bce8e5f782f` | 见 §2 |
| core 二进制（`cargo build --locked -p open-notebook-core` 后） | 同上（目标已最新，0.67s） | `core-bin-after-build.sha256` |

构建仅 1 条 `dead_code` 警告（`EvidenceKind` 未用枚举变体）。`99d5ae5b…` 与复审记录的重建后摘要一致。

## 2. 门禁与复现命令退出码

| 命令 | 退出码 | 日志 |
|---|---|---|
| `python scripts/check-handoff-consistency.py` | 0 | `handoff-check.log` |
| `python scripts/check-handoff-consistency.py --self-test` | 0 | `handoff-selftest.log` |
| `cargo build --locked -p open-notebook-core` | 0 | `build-core.log` |
| `npm run build:web` | 0 | `build-web.log` |
| `node …/review-64af6e2-20261214/observe.mjs --check` | 0（11/11 PASS） | `old-observe.log` |
| `node …/review-64af6e2-20261214/learning-invariants.mjs --check` | 0（6/6 true） | `old-learning-invariants.log` |
| `node …/review-20261215-followup/continuity.mjs --check` | 1（3/5） | `new-continuity.log` |
| `node …/review-20261215-followup/learning-flow.mjs --check` | 1（2/4） | `new-learning-flow.log` |
| `node …/review-20261215-followup/desktop-flow.mjs --check` | 1（1/2） | `new-desktop-flow.log` |

旧两套合计 17/17 通过，与复审一致。新三套合计 6 通过、11 未满足，与复审一致。

## 3. 11 条未满足断言 → R3 票/模块映射

| # | 断言 | 脚本 | R3 票 | 主模块/文件（复审定位） |
|---|---|---|---|---|
| 1 | `no_partial_number` | continuity | T14/T15 | `research_reports/measurements.rs`(单位数字扫描)、`comparison.rs` 定位切片丢首位数字 |
| 2 | `uncertainty_not_point_estimate` | continuity | T14/T15 | 同上：`180 ± 42 ms` 被提取为 42 |
| 3 | `range_not_point_estimate` | continuity | T14/T15 | 同上：`30–42 ms` 取上界 42 |
| 4 | `no_orphaned_learning_settings` | continuity | T22/T18–20 | `api.rs` 删除入口；`memory.rs`、`learning/journal.rs`、`learning/relations.rs` 按本键；`quizzes/wrong.rs` 错题键（只含作答/题/测验 ID） |
| 5 | `prevent_stale_publication` | continuity | T03/T13/T21 | `artifacts/reuse.rs` 请求前读取 + 发布事务未复核关联/版本/摘要 |
| 6 | `same_history_same_decision` | learning-flow | T18/T19/T20 | `learning/objectives.rs` 关联接口/写入（绑定时刻当提交时间）、`review_queue.rs`、`policy.rs` |
| 7 | `no_current_credit_for_removed_basis` | learning-flow | T18/T19/T20 | `learning/objectives.rs` 有效性查询只核验目标与测验修订 |
| 8 | `note_disclosed_if_exported` | learning-flow | T23/T18–20 | `quizzes/backup.rs` 导出携带错因；`portable_copy.rs` 清单条目/计数；`PortableCopyDialog.tsx` 预览 |
| 9 | `no_orphan_wrong_answer_note` | learning-flow | T22/T18–20 | `quizzes/wrong.rs` 键格式；删除笔记本未覆盖 |
| 10 | `refresh_preserves_draft` | desktop-flow | T19/T31 | `LearningJournal.tsx` 加载/刷新/重新生成共用整页加载 |
| 11 | `uncertainty_not_compared` | desktop-flow | T14/T15 | 与 #2 同一根因（HTTP+UI 共用判定） |

## 4. STATE 断点核对

- `checkpoint.ticket`/`checkpoint.next_ticket` = `R3-T15`，`status=in_progress`；backlog 中 R3-T15 同为 `in_progress`；`current_ticket` 亦为 R3-T15。断点一致。
- 已知不一致（复审已记录，属交接收尾项）：`next_action` 写 557 集成 / 48 UI，`checkpoint.done` 仍写 494/35；`checkpoint.receipt` 指向 `gates-20261214/t15/…`。本轮收尾时由集成者统一核对。
- `R3-T14` 同为 `in_progress`；其余 in-scope 票（T03、T13、T18–T23、T31）按 backlog 状态处理，保持原状态不改。

## 5. 结论

基线可复现：旧 17/17 通过；新 11 条未满足与复审报告一一对应。不要重置工作树；以下工作从本基线开始，按 `t14-t15-measurements` 为主线，其余模块并行。
