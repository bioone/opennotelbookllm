# R3-T18 基线复现（修前）· 2026-12-16

命令按 PI_REVIEW_20261216.md#run 执行。环境：Windows x64，Debug 核心，临时 SQLite + 回环模拟服务 + 合成样本。

| 前置检查 | 退出码 |
|---|---|
| check-handoff-consistency.py | 0 PASS（唯一 R3 队列） |
| check-handoff-consistency.py --self-test | 0 PASS（8 类注入冲突被拒） |
| check-r4-integration.py --self-test | 0 PASS（5 冲突样本被拒） |
| check-r4-integration.py --ticket R3-T18 | 0（下一票 R3-T18；关联 R4-T05/11/14/15/16） |
| cargo build --locked -p open-notebook-core | 0 |
| npm run build:web | 0 |

## 六份脚本 --check（修前）

每份均 exit 1（指定断言失败）。逐字段与 observations.json 完全一致。

| 脚本 | 通过/总数 | 失败字段 |
|---|---:|---|
| report-reading.mjs | 3/7 | keep_downgrade_in_reading_view, keep_downgrade_in_static_export, no_cross_device_support, no_reversed_finding_support |
| style-boundaries.mjs | 4/8 | ledger_matches, enforce_cap, no_use_after_withdrawal, no_orphaned_drafts |
| learning-context.mjs | 1/4 | paraphrase_not_mastery, duplicated_source_not_transfer, no_transfer_for_reworded_copy |
| reader-desktop.mjs | 2/4 | reader_downgrade, second_citation_matches |
| writing-editor.mjs | 2/3 | desktop_rule_reachable |
| desktop-audit.mjs | 1/6 | opens_reader_in_view, depth_ready, export_allowed, style_rules_load, readable_dark_claims |
| 合计 | 13/32 | 19 条未满足 |

原始输出：本目录 6 份 *.txt。断点核对：四项检查与复审均指向 R3-T18，与用户指定一致。
