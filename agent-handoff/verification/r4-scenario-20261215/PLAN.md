# Phase B 首个端到端场景 · 设计（待 T12/T13/T14 落地后组装）

目标（用户原文）：两篇观点存在差异的文献 + 一条个人批注 → 围绕一个具体问题生成
有逻辑、有洞察、可回查原文的研究报告；读者可切换阅读深度、查看图表、调整变量、
展开术语、查看原始证据、提出问题，并通过一个新情境验证自己是否真正理解。

## 素材（合成，禁止真实私人资料）

- **文献 A**：结论「高频采样（每分钟 1 次）显著优于低频」，证据来自雨季站点，样本仅一台设备；正文含数字 `42 ms` 与「不能外推」的局限段。
- **文献 B**：结论「低频采样足够」；证据来自干燥站点、多设备，口径为日均值而非瞬时峰值。
- **个人批注（笔记）**：本人一句话，例如「我关心干燥季节、我们自己的站点，A 的样本全是雨季」。
- **问题**：干燥条件下，两种采样策略哪个更可靠？——必须解释 A/B 的口径差异而不是平均掉。

判定：报告要指出「结论差异来自站点与口径，而不是谁的数据错」，并把阅读者自己的条件放进结论边界。

## 验收清单（逐项对应 b-scenario 合同）

| 项 | 落点 | 检查方式 |
|---|---|---|
| 大纲审核 | R4-T12 `reports/plan.rs` + `reports/Plan.tsx` | 生成前可看/可改大纲；大纲项与实际入选来源对账 |
| 逐主张证据绑定 | R4-T03 `claim_gate`（已落地）+ T12 | 每条关键主张 → 合法来源版本 + 限制；未读显式 |
| 分层阅读 | R4-T13 `articles/spec.rs` + `articles/Reader.tsx` | 同一修订多深度，事实三档一致 |
| 交互式长文 | R4-T13 | 稳定分块、可离线、无脚本外联 |
| 动态可视化 | R4-T06 `series_v2`（已落地）+ T13 嵌入 | 调变量后图/表/导出一致 |
| 术语展开 | R4-T13 | 术语卡可展开、可跳回原文 |
| 原始证据查看 | T03 回执 + T13 | 点击主张跳到来源句/页，版本正确 |
| 情境化理解验证 | R4-T14 rubric + R4-T15 next_action | 无提示跨情境达标才升级；给出下一步动作 |
| 回查原文 | 全链 | 每条主张的锚点在重启/导出后仍可达 |

## 组装顺序

1. T12 落地 → 写 `tests/r4-scenario.test.mjs` 的 API 段（两文献+批注→计划/覆盖/矛盾/主张绑定）。
2. T13 落地 → 追加 ArticleSpec/离线阅读段（三档一致、无外联、打印核对）。
3. T14/T15 落地 → 追加迁移题与下一步动作段。
4. 规模（b-scale）：同场景扩到 20 篇（含 2 篇不可解析、1 篇 >50k），再按 Study.html 与第 20 章四稿对齐体验；对齐结论写入回执。

   "同一份证据，四种读法"（20 章）：A 常规文献总结、B 专业编辑深度讲义、C 面向组会报告的研究者、D 可操作的学习文章。对齐口径：同一 claim/证据集（已落地为 claim gate + 版本快照）分别输出四种用途，事实不因读法改变（Q02/Q06）；T12 的 purpose 与 T13 的 levels 是这一对齐的机制基础。

   Study.html 交互原语（供 T13 与 UI 套件对齐）：`<details>` 折叠×3、`aria-pressed` 切换按钮×8、brief/core/deep 深度标记、分组与折序。产品须用自研组件原生复现，不执行参考页脚本，也不执行任何模型 HTML。

## 用户链路验收草案（`tests/ui-r4-scenario.mjs`，待组件落地）
1. 预置夹具（API 或 UI）后从工作室打开专题笔记本。
2. 生成报告（本机 mock 返回“先解释差异、再给条件结论”的 Markdown）。
3. 大纲页：可见入选/未读来源与预算；把用途从「学习」切到「决策」，大纲项变化且不越预算。
4. 文章阅读器：brief/core/deep 逐折切换，必需事实三档一致；展开术语卡；点主张回到原文句/页；图表调变量后图/表/导出逐点一致。
5. 离线与安全：断网重开仍可读；无自动外联；未知组件静态退化；打印不丢内容。
6. 迁移题：无提示作答→证据入账；隔日保留（合成时钟）；下一步动作接回原文且解释理由。
7. 全程不执行任何模型 HTML/脚本，不抓取真实网络。

## 批次 2 派工（待 T12/T14 完成后启动）

- **R4-T13**（依赖 T06/T12）：独占 `interactive.rs`、`artifacts.rs`、`InteractivePreview.tsx`、`VersionPassage.tsx`、`ArtifactEditor.tsx`、`articles.rs`、`articles/spec.rs`（stub）、`articles/export.rs`（stub）、`articles/Reader.tsx`（新）、`tests/r4-13.test.mjs`。合同：ArticleSpec/v1（`contracts/article_schema.json`：schemaVersion/articleId/revision/title/evidence/claims/blocks，block 含 claimIds+levels[brief,core,deep]+fallback）；未知组件静态退化；禁止模型可执行文本/外联/主进程桥接；三档事实一致；离线可读与打印核对；需求锚点保留。参考 Study.html（20 KB，1 个 script）与第 20 章四稿，但产品渲染自研、不得执行参考页脚本。
- **R4-T15**（依赖 T14）：独占 `learning/path.rs`、`learning/review_queue.rs`、`learning/projection.rs`、`LearningPath.tsx`、`LearningJournal.tsx`、`learning/next_action.rs`（stub）、`learning/Resume.tsx`（新）、`tests/r4-15.test.mjs`。合同：路径首项若已通过或未到期不得作为下一步；延期取最大值；下一步必须能接回原文；可解释且可重放。
- 批次 2 启动前先重跑本轮批次 1 的聚焦套件确保合并面干净；T13/T15 完成后统一 §8.2 与场景套件。
- 可复用库存（已核实）：`interactive.rs` 已有固定模板集 + 转义 + 严格 CSP（`default-src 'none'`）与 `<details>` 数据表；`artifacts.rs` 已有 markdown/html 导出（`export_html_for` 等）；`VersionPassage.tsx` 已有原文段落回跳 UI。T13 应在此基础上扩展 ArticleSpec，而不是新建渲染器。

## 现有可用件

- 研究报告证据已含 `note` 记录（`research_reports/snapshot.rs` 的 kind 包含 note/insight），个人批注可直接入证。
- `store::scoped_chunks`、`claim_gate`、`series_v2`、`SearchTrace` 均可复用；迁移号仍由集成者分配（本场景预计 0 迁移）。

## 实测基线（2026-12-15，`RED-baseline.json`）

- 研究报告请求**已经携带两篇文献与个人批注**（批注为证据 ref 1，`request_carries.annotation=true`），说明场景的批注入证链已通。
- 响应**没有** `plan`/`coverage` 字段，矛盾/口径差异没有显式记账——这正是 R4-T12 的缺口；`response_has_plan=false`、`response_has_coverage=false`。
- 后续场景测试在 T12 落地后断言：计划/覆盖存在且与实际发送集对账；两篇相反结论先解释差异；批注进入结论边界。
