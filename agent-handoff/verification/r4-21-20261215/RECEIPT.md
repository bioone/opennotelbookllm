# R4-T21 / R3-T10 · R3-T14 · R3-T15 · R3-T23 · R3-T30 · R3-T31 · R3-T01 回执 · 评价体系

- 日期：2026-12-15
- 增量：R4-T21 · 指标：Q01、Q08、Q10、Q11、Q13、Q18、Q25
- 平台：Node v26.13.1 · 纯离线，无生产库写入、无网络、无付费模型
- 范围说明（r4/README Phase A）：T21 在 Phase A 先登记指标与数据采集；真人结果单独等证据，本回执不含真人结论。

## 1. 交付

| 文件 | 内容 |
|---|---|
| `tests/eval/learning-outcomes.mjs`（新） | 冻结 PLA-R4.1：26 项指标（Q01–Q26 与域）、三类独立结论来源 `model/platform/human`、写作族 14/3/3、盲评 8 对/16 包/间隔 0·1·7·30 天；`evaluateRun` 产出 `eval-receipt/v1`（`run/input_hash/condition/attempts/denominator/missing/not_run/...`）；`scorePairwise` 单人配对计分（升级/迟到/额外阅读降级，缺臂用 0 与 4 定界）；`delayedStudyStatus` 未授权即 `not_run`；可离线 CLI |
| `tests/eval/consent-regression.mjs`（新） | 本地单存：登记须显式 `local_only` 与允许来源；模型来源不能记入仅人类来源的同意；撤回留下墓碑且保留分母计数，导出不含已撤回的原始结果；`assertLocalOnly` 拒绝 URL/密钥形状/远端标志 |
| `tests/r4-21.test.mjs`（新，已注册 `test:integration`） | 7 条回归（下节） |

## 2. GREEN 与门禁拒绝证据

- `node --test tests/r4-21.test.mjs` → **7/7**（`GREEN-r4-21-tests.log`）：
  未答/拒绝/未跑/未就绪永不成为通过；分母为 0 → `NA`；撤回者留在分母且原始结果不导出；模型分不能填人类结果、锁定族不得泄漏；「事实对但读者没懂」如实记失败（`comprehension_below`）；配对缺臂保留 0/4 定界并按名降级 aided；8 对延迟研究未授权为 `not_run`；回执确定性。
- 门禁执行器拒绝虚假通过（CLI 实测）：
  - `receipt-clean.json`：exit 0，`passed=1, missing=1, metric_result=observed`，0 阻断；
  - `receipt-false-pass.json`：**exit 1**，`passed=0`，阻断 `model_substitution`、`not_ready`、`cross_family_leak`，`confounded=true`。
  - 输入与输出：`sample-clean.json`、`sample-false-pass.json`、`receipt-*.json`（本目录）。

## 3. Not Run（按计划单列）

- 真人 8 对/16 材料/0·1·7·30 天延迟验收：待本人授权与真实材料；未授权前不得用合成或模型结果替代（`delayedStudyStatus(false)`）。
- 真实模型基线与费用：无授权不调用。
- 桌面观察路径（加载完成信号、焦点与迟到覆盖）：属 Phase B 交互阅读入口，本票只冻结其拒绝语义（`not_ready`）。
- 产品内「比较开销、延迟与重做，计总时间」：随 Phase B 阅读/报告入口测量，本票不含产品计时。

## 4. 兼容与回滚

- 纯新增测试与离线模块，不改生产代码与数据库；回滚=删除三个文件与 `package.json` 注册项。
