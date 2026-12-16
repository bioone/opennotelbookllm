# R4 Phase B 集成回执 · 深度阅读与高质量报告（T10–T15 + 首个端到端场景）

- 日期：2026-12-15 · 平台：Windows x64 · Node v26.13.1 · 本机模拟服务，无真实付费/外发
- 最终核心 SHA256：`65fcbc8d86fdf70c56ec0cd672ecf21e34e2ebcaf91794be432735fc31083be9`
- 全量门禁：`test-output/pi/R4-phase-b/20261215-232759/`（**15/15 exit 0**）
- 门禁数字：rust **574/0**、guards 20/20、integration **661/661**、desktop 28/28、baseline 11/11、release 18、ui complete/passed（41 步）
- 门禁后仅测试增补（产品代码未再改）：`tests/r4-scenario.test.mjs` 第 3/4 例 + 三处 UI 契约/时序修正 → `npm run test:integration` **663/663**、R4 全套 **88/88**（`phase-b-final/r4-suite.log`）。

## 1. 接入反例（Phase A 回归底 + Phase B 新反例）

- 六份脚本全部 exit 0：`report-podcast`、`workspace`、`import_identity`、`comparison_gc`、`probe.py`、`learning_policy_probe`（`phase-b-final/`）。`learning_policy_probe` 的假升级已清零：`bad_first_date/identical_question_24h/one_new_correct_one_hour_after_error = developing`。

## 2. 六个增量

| 增量 | 关键结果 | 回执 |
|---|---|---|
| R4-T10 检索先排名再取正文 | 文本路径只取页面正文（4,000 语料 rows_read 10，中位 24–31 ms，原 50–238 ms）；10k 分档全过；100k 若干档仍超提案（debug/共享机）→ 不默认启用；金集 Top1 98/Top5 100/MRR .9867 不变 | `verification/r4-10-20261215/` |
| R4-T11 最小画像与可撤销依赖 | 撤销闭包/祖先拒绝/循环安全；恢复备份被封印直到 epoch 确认；请求体无已撤内容；无迁移（app_settings） | `verification/r4-11-20261215/` |
| R4-T12 报告证据计划与编辑 | TaskBrief/逐源分批/矛盾先占位/大纲审核 digest/三档预算/read-unread 对账；批注以自身身份入计划；7/7 RED→GREEN | `verification/r4-12-20261215/` |
| R4-T13 文章规格与离线阅读器 | ArticleSpec/v1；brief⊆core⊆deep 且 claims/evidence 字节一致；未知组件静态退化；CSP `default-src 'none'`、零外联；锚点重启后可达；长修订 39 ms spec/47 ms export | `verification/r4-13-20261215/` |
| R4-T14 独立解释与迁移测量 | 两次独立、跨族、≥24h、错误后重算；坏日期/同题新 ID/错后速恢复都不再升级；`learning_policy_probe` 全字段修正；无迁移 | `verification/r4-14-20261215/` |
| R4-T15 下一步接回原文 | passed_not_due/deferred/skipped_this_round/prerequisite_unmet 排除并解释；延期取最近有效；resolve 返回 open_current 与原文；路径/日计划/继续学习一致；可重放 | `verification/r4-15-20261215/` |

## 3. 首个端到端场景（b-scenario）验收映射

夹具：`tests/scenario-fixtures.mjs`（两篇观点差异文献 + 一条个人批注；合成、带标记）。

| 合同项 | 证据 |
|---|---|
| 大纲审核 | `tests/r4-12.test.mjs` (b)(d)：差异先成大纲项、确认 digest 后生成、改用途不越预算；UI 确认流在 `ArtifactEditor`（typecheck/build + `ui-artifact-*`、`ui-context-coverage` 通过） |
| 逐主张证据绑定 | `tests/r4-03.test.mjs` + 场景套件：计划 outline/claims → 合法版本与限制；报告 `coverage` 与实际发送集合一致 |
| 分层阅读/交互长文 | `tests/r4-13.test.mjs`：三档 claims/evidence 一致、`brief⊆core⊆deep`、导出离线、无脚本/外联 |
| 术语展开与原文回跳 | `r4-13` 术语卡 + 锚点 resolve；`ui-artifact-history/-continue` 通过 |
| 动态可视化 | `tests/r4-06.test.mjs` + `ui-data-analysis`/`ui-interactive-artifacts`（图/表/导出逐点一致） |
| 情境化理解验证 | `tests/r4-14.test.mjs`（迁移/保留/反证） + `tests/r4-15.test.mjs`（下一步接回原文） |
| 个人批注入证 | 场景套件 1/2：计划命名批注、请求包含批注标记、批注证据带自身 id+hash |
| 可回查原文 | `r4-03` 回跳 + `r4-13` anchors + `ui-*artifact*` 系列 |
| 场景正式套件 | `tests/r4-scenario.test.mjs` **4/4**：计划差异+批注；报告保计划/批注/诚实覆盖；文章三档一致+证据绑定；100+ 源规模诚实覆盖 |

## 4. 规模（b-scale）

- `r4-scenario` 第 4 例：**102 源**（2 反例文献 + 97 合成对照 + 1 篇 >50k + 2 不可解析）→ 计划/报告声明 `partial`、`claimed_full_text=false`、read 7% 级、不可解析源以 `not_ready` 具名；批注仍在计划中；978 ms。
- 100k 语料的检索规模由 T10 基准覆盖（10k 全过、100k 部分超提案并如实记录）。
- 第 20 章"同一份证据，四种读法"对齐机制：同一 claim/证据集 + `purpose`（学习/决策）× `levels`（brief/core/deep）× 报告/文章/导出共用版本；像素级对照与真实 20 篇人工体验对照 Not Run。

## 5. 集成期间修复的交叉问题（均非放水）

1. **T12 档位上限误伤学习概览**：`studio_evidence::generate_for` 恢复窗口预算（档位只约束报告路径），`learning-overviews` 6/6 恢复。
2. **工件幂等 digest 行序敏感**：`input_digest` 的 chunk 序列规范化排序，消除并发重复请求的假冲突（`artifacts` 连续 6/6）。
3. **报告证据标签 off-by-one**：`plan.context()` 对 `render_item` 双重 +1，导致模型看到 [2]..[N+1] 而校验只认 1..N（真实模型会误拒）；修正后 `ui-job-notifications` 通过。
4. 契约更新：`tests/research/usage.mjs` queued 入场；`ui-learning-overviews` 自评标签；`ui-outbound-tools` 就绪等待；`search_scale_10k.rs` 改为"排名全覆盖、正文只取页面，hybrid 仍读全域（残余风险在 T10 回执）"。

## 6. Not Run

- 真实模型/费用、人工盲评、8 对真人延迟试验、安装包与 macOS/Linux。
- Electron 全链单测（各组件 UI 由各自套件覆盖；端到端 UI walkthrough 未写）。
- T14 万事件投影 perf、T13 打印的浏览器差异、T10 1M 规模/RSS。
- 100+ 源真实人工阅读体验对照。
