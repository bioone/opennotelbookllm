# R3-T19 修前基线（2026-12-16 下午复审复现）

复核时间：2026-12-16（工作树未提交）
HEAD：23b627f218cfa12c9ba1558a7d4b48c57f301f16
worktree_sha256：e33143537f5b138e78fa6e9befe33405ebf28ab4fe43c19957e87ed97027c228（772 文件，与下午复审 snapshot.json 相同）
core 可执行文件：target/debug/open-notebook-core.exe，SHA-256 `a12bc98ecf2c0e0c133e913537d8133ff0b19d73c6800932a0d1b5e0cb68aa9e`
renderer：apps/desktop/dist（8 文件，清单见 renderer-sha256.txt）
schema v53 / bundle v22

## 两项一致性检查

| 命令 | 退出码 | 输出 |
|---|---:|---|
| `python scripts/check-handoff-consistency.py` | 0 | PASS 交接台账一致：唯一 R3 队列、编号互引、CSV 投影、STATE 投影、入口文档与版本标记全部符合 |
| `python scripts/check-r4-integration.py --ticket R3-T19` | 0 | PASS 95 份原件摘要、35 张原票、22 张提案、31 条依赖、26 个指标及桌面范围；下一票 R3-T19，桌面原票 verified 17 / in_progress 15 |

原始输出：`handoff-check.txt`、`r4-check.txt`。

## 当前工作树

`status-before.txt` 为完整 `git status --short --branch`；`untracked.txt` 为 apps/desktop、crates、tests 下基线时刻的 80 个未跟踪文件逐文件清单（`git status --porcelain -uall`，apps 12、crates 33、tests 35，与下午复审所述 12/33/35 一致；本回复审新增的 5 个文件 WorkspaceHome.tsx、reading.css、rule-review.css、ui-reading-layers.mjs、ui-style-panel.mjs 不在基线清单内）。实际断点是 HEAD 23b627f 加未提交工作树，不是 HEAD 本身。

## 构建

| 步骤 | 退出码 | 证据 |
|---|---:|---|
| `cargo build --locked -p open-notebook-core` | 0 | cargo-build-core.log（增量，Finished 0.64s） |
| `npm run build:web` | 0 | build-web.log（716ms，仅存量 chunk 体积警告） |

## 上午六份脚本（正式回归）

| 脚本 | 成立/总数 | 退出码 |
|---|---:|---:|
| report-reading | 7/7 | 0 |
| style-boundaries | 8/8 | 0 |
| learning-context | 4/4 | 0 |
| reader-desktop | 4/4 | 0 |
| writing-editor | 3/3 | 0 |
| desktop-audit | 6/6 | 0 |

合计 32/32。原始 JSON：`morning-*.json`。

## 下午四份脚本（修前 RED）

| 脚本 | 成立/总数 | 退出码 | 未满足断言 |
|---|---:|---:|---|
| claim-context | 4/10 | 1 | latinLabel、contextSwitch、twoMetrics、negated、englishPaper、sameUnit |
| writing-integrity | 4/7 | 1 | both_drafts_must_match_original、late_withdrawal_not_published、unlink_prevents_next_call |
| study-and-calendar | 4/7 | 1 | punctuation_not_transfer、extended_quote_not_transfer、calendar_uses_same_skip |
| style-panel | 1/3 | 1 | visible_permission_label、informative_copy_without_overlap |

合计 13/27，14 条未满足，与 `PI_REVIEW_20261216_PM.md` 第 2 节一致。逐字段观察值见各 `*.json`。

### 关键失败字段

- claim-context：`latinLabel`（设备 B 42 ms 判 supported）、`contextSwitch`（高负载 42 ms 判 supported）、`twoMetrics`（只答“准确率提高”被判 needs_review，方向词跨指标误用）、`negated`（“差异显著”判 supported，checkCount 0）、`englishPaper`（Model B 42 ms 判 supported）、`sameUnit`（第二轮 42 ms 判 supported）。
- writing-integrity：`bothWrong`（两稿同为 98765 ms，saved 1、equivalent true、displaysWrongNumber true、trusted 0/1）、`withdrawLate`（mutated true 仍 calls 2、saved 1、returned true）、`unlink`（mutated true 仍 calls 2、saved 1）。
- study-and-calendar：`without_period` 与 `within_same_sentence`（promotion demonstrated、transfer 1）；`skipped` 与 `restarted`（planDue 0 但 ics 1）。
- style-panel：`checkboxWidth` 722.67px、`checkboxHeight` 14、`labelHeight` 176、`textStartsAtX` 730.67 越出面板、`hintHeaderOverlapPx` 7、`toggledOffCenter` true（点空白改变勾选）；`isolatedCssControl` 证明 16px 框 + 正间距即可对照修复。
