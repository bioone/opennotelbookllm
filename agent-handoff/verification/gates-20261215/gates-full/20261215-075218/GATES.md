# R3-T16 §8.2 全量门禁 · 20261215-075218

- 工作树 HEAD `64af6e2` + 全部未提交工作；core sha256 `625c3123d0787b946d858287c5bb1b669761cd62a758696f4d42396669b02e57`（含 T16 导出/页同步/选材、并行 T15/T20、schema v53、检索候选优化）。
- 逐项 argv/exit/core sha/log sha 见同目录 `commands.jsonl`，日志见同目录 `*.log`。

| 步骤 | 结果 |
|---|---|
| handoff / selftest | exit 0（8 类注入冲突被拒绝） |
| buildCore / rust / rebuild / fresh | exit 0；Rust 39 个测试二进制 **517 passed / 0 failed / 2 ignored** |
| typecheck / buildWeb | exit 0（tsc --noEmit + vite build） |
| guards | 20/20 pass |
| integration | **575/575 pass**（含新增 slide-draft、T15/T20 正式断言） |
| desktop | 28/28 pass |
| baseline | 11/11 pass |
| release | 18 pass / 0 fail / 3 skipped（无安装物，如实跳过） |
| ui | 49 个脚本 / **138 行 PASS**（含新增 ui-slide-export；Electron 导出 + Python 解包） |

## 与性能报告的分工

- 检索质量、性能门槛、功能门禁分别报告：质量 98/100/0.9867 + marker + 穷举一致（bench）；性能门槛见 `../perf-candidate-r3/RECEIPT.md`（旧 guard replay exit 1，114 pass/13 warn/11 fail 原样保留）；功能门禁 = 本表 integration/rust/library 测试。
- 候选版在匹配的“快状态”下把全库高频词 P50 从 1990→1256 ms（100k，0.63×）、2152→1392 ms（50k，0.65×）、195→109 ms（10k，0.56×）；导入/首用无回退；索引就绪在快状态 1.14×、慢状态更快；机器存在约 2× 快慢漂移，安静时段复测为未覆盖项。
