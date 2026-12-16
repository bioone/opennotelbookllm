# R4 Phase D 集成回执 · 长期使用价值验证（T20、T22 + 全阶段收口）

- 日期：2026-12-16（首轮 2026-12-15 起）· 平台：Windows x64 · Node v26.13.1 · 本机模拟服务
- 最终核心 SHA256：`2134bafdcb3ba42ebf46999187403f36ed16035699a4fdc0dbd9fe8118393496`
- **最终全量门禁：15/15 exit 0**（`test-output/pi/R4-phase-d/20261216-033839/`）——rust **609/0**、guards 20/20、integration **695/695**、desktop 28/28、baseline 11/11、release 19、ui complete/passed（41 步）
- 六份接入探针全部 exit 0（`verification/r4-integrated-20261215/phase-d-final/`）；最终 R4 全套 **120/120**（含 r4-01..22、restore-privacy、场景 4/4）。

## 1. 两个增量

| 增量 | 关键交付 | 回执 |
|---|---|---|
| R4-T20 低打扰建议与本地周回顾 | `personalization/nudge.rs`：默认关闭；价值-打扰评分（55–90 价值、基础 10 + 最近投递/延后/忽略罚分、净阈 25）、同日 4h 安静、每会话 1/日 2 条上限；持久忽略/延后（重启不复活，重复忽略 409）；本地周回顾 `local:true`、`model_calls:0`；计数与实际投递一致；候选来自 T15 选择器与 T19 影响日期 | `verification/r4-20-20261215/` |
| R4-T22 单用户恢复与发布演练 | `workspace_backup.rs`：恢复演练（quick_check、schema 窗口 1..53：过旧/过新只读且零写入、外键检查、内容表前后计数、媒体摘要/时长逐字节、账本合并与隔离、封印、确定性单行 manifest）；`store.rs` 窗口常量；`main.cjs` 实时撤销账本交给 worker、manifest 门禁安装、可重放 `ON_RESTORE_DRILL_*`（exit 0/2/1）；删除私密项及其依赖不会回到 provider | `verification/r4-22-20261215/` |

## 2. Phase D 合同验收

- **跨月恢复与主动建议真实入口验证 + 打扰控制记录**：`tests/r4-20.test.mjs` 6/6（默认关、理由/成本齐备、忽略跨重启、30 虚拟日上限/安静、周回顾零模型调用、计数一致）；`ui-recovery` 3 PASS（旧副本只读、linux 证明不能冒充、恢复合并账本且删除项不回 provider）；`ui-learning-journal`/`ui-learning-overviews`/`ui-learning-path` 通过。
- **学习效果评价**：R4-T21 评估器（Phase A）冻结 26 指标/三来源/8 对盲评并拒绝虚假通过；真人 8 对延迟试验与真实模型 **Not Run**（无授权）。
- **写作修改成本评估**：`verification/r4-d-eval-20261215/writing-cost.json` —— 合成样例：草稿 34 字符、1 轮修改 67 字符、归因 3 段（`ai_draft`+`user_edit`）、0 样本、1 次模型调用；盲评记为 Not Run（需先有用户样本确认的体裁规则，T18 套件已独立验证流程）。
- **备份恢复实测**：T22 manifest 样例（verified：schema 53/53、FK 0、表计数一致、播客媒体逐字节；merged：`{merged:1,isolated:1,tombstones:1,sealed:2}`；read-only：版本不变零写入；100/1000/1001 行保留，恢复 358 ms、首开 6 ms；同档+handoff 两次 manifest 相同）。
- 集成者接线：`policy.cjs` 新增 T20 有界查询机制（day/tz/session 白名单与格式校验，非法组合拒绝）；`package.json` 注册 r4-20/22、restore-privacy、ui-recovery；`api.rs`/`learning::routes` 无需新增（projection 路由已合并）。

## 3. 全阶段收口（R4 Phase A–D 共 22 卡）

- **A（T01–T09、T21）**：五份接入反例脚本全部转绿；回执 r4-01..09、21。
- **B（T10–T15 + 场景）**：首个端到端场景 + 102 源规模；回执 `PHASE-B-RECEIPT.md`。
- **C（T16–T19）**：阅读深度/作者归因/体裁风格盲评/修订影响与合并；回执 `PHASE-C-RECEIPT.md`。
- 全程 R3 唯一台账：STATE/WORKLOG/backlog last_note 随每阶段更新，`check-handoff-consistency`（含 self-test）与 `check-r4-integration` 持续 PASS；无 schema/bundle 版本漂移（v53/v22）。
- 集成期间修复的真实缺陷：学习概览档位误伤、工件幂等 digest 行序敏感、报告证据标签 off-by-one、策略层建议查询未列入白名单、若干 UI 时序/契约。

## 4. 最终 Not Run（如实保留）

- 真实付费模型与费用、人工盲评与真人 8 对延迟试验、跨月真人学习效果、真实安装包/升级签名与 macOS/Linux、1M 规模与 RSS、Office 视觉渲染、桌面端到端 walkthrough 单测。
- 所有 Not Run 均在对应回执单列；未用合成/模型结果替代真人结论。
