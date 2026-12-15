# §8.2 全量门禁（最终修订，2026-12-15）

运行目录：`agent-handoff/verification/pi-round-20261215/gates-full/20261215-044445/`
命令：`bash agent-handoff/verification/pi-round-20261215/gates-full/run-gates.sh R3-T15`
逐步退出码、日志 SHA-256、core 摘要见同目录 `commands.jsonl`；二进制 `b26872413c3ee22dc1c61d372bc6533cf6276fc2434d5d0f47b7f9b3dc15a301`。

| # | 步骤 | 退出码 | 结果 |
|---|---|---|---|
| 1 | handoff | 0 | 台账一致 |
| 2 | selftest | 0 | 8 类注入冲突全部被拒 |
| 3 | buildCore | 0 | 1 条既有 dead_code 警告 |
| 4 | rust（workspace，no-fail-fast） | 0 | 39 个测试二进制，**505 passed / 0 failed** |
| 5 | rebuild | 0 | 恢复最终 core `b26872413c3e` |
| 6 | fresh | 0 | 新鲜度检查通过 |
| 7 | typecheck | 0 | — |
| 8 | buildWeb | 0 | 既有 chunk 大小警告 |
| 9 | guards | 0 | 20/20 |
| 10 | integration | 0 | **571/571**，跳过 0 |
| 11 | desktop | 0 | 28/28 |
| 12 | baseline | 0 | 11/11 |
| 13 | release | 0 | 18 passed / 0 failed / 3 skipped（既有跳过） |
| 14 | ui | 0 | 48 个 Electron 脚本，137 行 PASS |

前两次全量运行暴露并修复了两个测试夹具与新规则的冲突（`ui-review-queue` 依据随随机题目 ID 摆动、`ui-learning-journal` 仍钉旧关联时间/今日活动计数），修正后单测多连绿并在本目录一次跑完全部 14 步。
