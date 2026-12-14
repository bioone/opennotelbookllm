# DeepTutor 对本项目的具体参考价值

**领域与交互设计参考价值高，整体后端迁移价值低。** 这是结合当前Rust项目已有资产作出的工程判断，不是对两个产品质量的总排名。没有在同一真实语料上跑两个产品，因此不报“领先多少百分比”。

固定版本：DeepTutor main `9fb92e0e84b9c5bebf684438964a3750c2a4ec5d`，v1.7.6；与上一轮相同。重新核实元数据与采用点源码；完整索引在upstream_refs.json，8张采用卡在adoption_cards.json。以下实现建议均未落入产品代码。

## 功能关系

| 维度 | 我们现有重心 | DeepTutor值得借鉴 | 本地落点 |
|---|---|---|---|
| 资料与研究 | 原件版本、引用快照、笔记、研究候选 | typed document scope、不支持范围时明确拒绝 | 现有evidence/retrieval，不静默全库 |
| 任务 | jobs/steps/events，报告running与重开 | 提交幂等、序号回放、worker丢失状态 | 沿Rust现有runtime接入，T13 |
| 学习 | Quiz attempts、手工卡、章节进度及活动内嵌 | 目标路线、自评/独立证据、复习 | 目标层引用现有attempt，T18–T20 |
| 长内容 | 报告、概览、媒体原型 | Book块级ready/partial、有限重做 | 输入hash和块状态，T11/T16/T17 |
| 供应商/预算 | 多provider、凭据快照和预算 | 结合Open Notebook能力元数据 | ProviderSpec与usage，T29 |
| 桌面 | Electron+原生Rust core | runtime manifest、签名/摘要/staging | 本产品自身发布门禁，T22 |

DeepTutor官方[Mastery Path](https://docs.deeptutor.info/learning-workspace/mastery/)将目标、原材料、独立作答和自评区分；[Research](https://docs.deeptutor.info/learning-workspace/research/)形成带来源报告。其用户路径可以参考，不能从页面介绍推定每个模块都达到同一引用精度。

## 源码中的采用点与限制

- `deeptutor/app/service.py`：start_turn、subscribe_turn体现持久提交与事件cursor；`runtime/coordination/recovery.py`标记worker_lost。事件重放不保证任意远端调用exactly-once。
- `services/rag/service.py`：带document_keys而backend不支持scope时明确错误。引入新索引必须保留本地typed范围。
- `book/compiler.py`：ready块复用、partial可读和有界并发。`book/engine.py`中PAUSED不自动继续，但非lazy COMPILING打开可能恢复；不要声称“重开永不生成”。
- `learning/policy.py`与`learning/service.py`：区分独立结果、练习、自评与评估，快照约束语义判分。策略分数不是校准概率，真实教学效果仍需测。
- `apps/desktop/src/bundles.mjs`：manifest协议/平台/身份/签名/摘要、staging和原子替换。参考运行包管理即可，主core不需要换Python。

所有固定commit源码链接均在索引，便于agent精确查阅。这里没有运行上游、复制上游整仓或将其第三方依赖加入本项目。

## 实施时保留的本地优势

source原件身份/历史引用、quiz答案键与revision CAS、endpoint-bound凭据、default local_only、unknown_remote和明确费用边界都是已有资产。不能为了“参考DeepTutor”降低这些约束。

普通Quiz与Mastery模式不同，某个严格PDF/学习路径的校验不能代表DeepTutor全产品；同理本项目某个UI脚本通过也不能代表所有真实内容正确。研究循环增加agent数量不能解决gap饥饿与引用错配。

主应用继续打包Electron、React静态资源和Rust原生core；用户不需Python工具链。只有未来科研动画等单独能力证明需要Python时，才评估可选worker及真实OS隔离，避免增加每个用户的基础依赖。

完整外部报告、评测器反例和许可边界见 [references.md](../evidence/contributions/references/references.md)。
