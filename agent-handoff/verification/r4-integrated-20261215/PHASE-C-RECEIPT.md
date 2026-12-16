# R4 Phase C 集成回执 · 越来越理解用户的个人学习助手（T16–T19）

- 日期：2026-12-15 · 平台：Windows x64 · Node v26.13.1 · 本机模拟服务，无真实付费/外发
- 最终核心 SHA256：`8033e7650f4c58800d5c8a5952ee6c7556f833a3dce1865d2a36cc3ec4a6c4e5`
- 全量门禁：`test-output/pi/R4-phase-c/<stamp>/`（**15/15 exit 0**，一次通过）
- 门禁数字：rust **599/0**、guards 20/20、integration **682/682**、desktop 28/28、baseline 11/11、release 18、ui complete/passed（41 步）
- 六份接入探针全部 exit 0（`phase-c-final/`）；R4 全套 **107/107**（`phase-c-final/r4-suite.log`）。

## 1. 四个增量

| 增量 | 关键交付 | 回执 |
|---|---|---|
| R4-T16 阅读深度与个性化预览 | `personalization/reader.rs`：按概念深度（`app_settings`，无迁移）；应用前预览（解释将强化/简化的内容与所用记忆）；深↔浅可逆且 `spec_digest`/claims/evidence/qualifications 字节不变；dwell/opened 只入 ignored，知识状态不变；`articles/DepthSwitch.tsx` 挂入 Reader | `verification/r4-16-20261215/` |
| R4-T17 可信作者样本与修改归因 | `personalization/{diff,authorship}.rs`：五种来源（user_original/ai_draft/user_edit/fact_correction/temporary）逐段归因；一字修改不升级整篇；AI 文本池 + 重叠降级；样本只存指针/哈希/非敏感统计；重启与版本恢复保持归因；held-out 家族拒绝 | `verification/r4-17-20261215/` |
| R4-T18 按体裁应用风格与盲评 | `personalization/style.rs`：规则只来源于明确编辑意图与可信样本；按体裁独立；盲评 A/B 隐藏标签、决定后才揭示；数字改动或丢限制经 claim gate + 保护集 409；决定只记一条编辑信号，不改样本；生成/模板预览只用当前体裁已启用规则并记 `explain_ids` | `verification/r4-18-20261215/` |
| R4-T19 修订影响与合并 | `reports/{impact,merge}.rs`：源重解析/解绑后具名受影响句子与锚点（含原因）；候选重生成不改变当前修订并返回统一 diff；未决手改 409、keep 不写、接受只合并该节并重锚到新版本、其余字节不变、旧修订可读；checkpoint 重启可续 | `verification/r4-19-20261215/` |

## 2. Phase C 合同验收

- **偏好/记忆均可追溯、可撤销**：T11 的 scope/epoch/account/依赖闭包 + T16 的预览/撤销 + T17 的样本提交/移除路径；Rust `cargo test --lib personalization::` 29 通过；`tests/r4-11/16/17/18` 覆盖写入、更新、撤销、恢复封印与请求体核对。
- **用户原作/AI 初稿/修改/纠错/临时要求可区分**：T17 五种 `origin` 逐段投影（`r4-17` 8/8：一字修改 1–3 字符 `user_edit` 且 `fully_user_written=false`；粘贴模型文本改一字 → `ai_overlap` + 降级）；T18 只从可信样本与明确意图派生规则，事实纠错不支撑风格；`r4-18` 5/5 与 6 轮分支矩阵（调整/对照、规则启用/阻止）。
- 集成接线（集成者）：`api.rs` `.merge(personalization::routes())`；`policy.cjs` 新增 T16–T18 的 15 条路径（route-parity 20/20）；`package.json` 注册 r4-16/17/18/19；typecheck/build:web 通过。

## 3. 门禁与回归

- **§8.2 全量 15/15**：handoff/selftest/r4check、buildCore、rust 599/0、rebuild、fresh、typecheck、buildWeb、guards 20/20、integration 682/682（含 r4-01..19、21 与场景）、desktop 28/28、baseline 11/11、release 18、ui complete/passed。
- 六份接入反例脚本全部 exit 0；`learning_policy_probe` 维持 Phase B 的修正结果。
- 交叉面：route-parity 全绿；既有 artifacts/note-revisions/transformations/learning 套件随全量门禁通过。

## 4. 性能记录

- T16：200 次概念切换 1295 ms（诊断脚本），深↔浅切换零模型调用、零 provider 请求。
- T17：20 部作品离线归因 123–158 ms，17 个样本，外发 0。
- T18/T19 未单列微基准；流程 API 级验证（无迁移、无新路由）。
- 旧记录（Phase A/B）保持：逐句点查 0.033 ms、槽位 1/2/4 吞吐、万版本回收、trace 开销、场景 102 源 978 ms。

## 5. Not Run

- 真实模型与费用、人工盲评/盲评耗时、真人长期学习效果、安装包与 macOS/Linux。
- T17 规模缓存（当前每次读取重算 notebook AI 池，20 部件级别可接受）；T18 三臂/性能基线；T19 100+5 与删除工件 checkpoint 清理。
- Electron 端到端 walkthrough：RuleReview/DepthSwitch/WritingSources 已按组件挂载并通过 typecheck/build:web，各组件 UI 由既有套件覆盖。

## 6. 兼容与回滚

- 无 schema/bundle 变更（v53/v22），全部本地 `app_settings` 与既有修订/证据行；回滚=还原对应文件并重建。
