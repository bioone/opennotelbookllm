# Personal Learning Agent · R4 评审包

2026-12-15。建议解压到项目仓库外，在本地浏览器打开 [Review.html](Review.html) 阅读全文。用目录筛选关键字，或展开全文后用浏览器搜索。网页内的 Study.html 链接可下载独立副本，也可以直接打开包内 [Study.html](Study.html)。两份网页均无需启动服务。外部参考文献需点击后联网。

**交接给开发者**　先读 19 和 21，核对真实断点，再看 18 和 22。当前输入是原仓 R3，不要用本包覆盖 agent-handoff/review。所有新实现与接口均为设计提案。包内不含完整生产源码、个人库或模型权重。验证命令与限制见 21。

## 阅读目录

- [00　十个产品决策](00_EXECUTIVE_SUMMARY.md)
- [01　当前代码审计](01_CURRENT_CODE_AUDIT.md)
- [02　产品定义与边界](02_PRODUCT_VISION.md)
- [03　研究与论文](03_LATEST_RESEARCH.md)
- [04　竞品与开源实现](04_COMPETITIVE_ANALYSIS.md)
- [05　个人助手架构](05_PERSONAL_AGENT_ARCHITECTURE.md)
- [06　长期记忆与遗忘](06_MEMORY_SYSTEM.md)
- [07　个性化阅读](07_PERSONALIZED_READING.md)
- [08　写作风格与修改](08_PERSONALIZED_WRITING.md)
- [09　报告生成引擎](09_REPORT_GENERATION_ENGINE.md)
- [10　交互长文设计](10_INTERACTIVE_LEARNING_WEB.md)
- [11　学习效果与迁移](11_LEARNING_INTELLIGENCE.md)
- [12　检索与原文证据](12_RETRIEVAL_AND_EVIDENCE.md)
- [13　工程拆分](13_ENGINEERING_ARCHITECTURE.md)
- [14　SQLite 数据模型](14_DATABASE_DESIGN.md)
- [15　性能与费用](15_PERFORMANCE_OPTIMIZATION.md)
- [16　三个场景推演](16_UX_AND_INTERACTION.md)
- [17　质量与真人评估](17_QUALITY_AND_EVALUATION.md)
- [18　R4 路线与映射](18_DEVELOPMENT_ROADMAP.md)
- [19　Coding Agent 手册](19_AGENT_IMPLEMENTATION_GUIDE.md)
- [20　同源四种样稿](20_EXAMPLES_AND_PROTOTYPES.md)
- [21　独立测试记录](21_VERIFICATION.md)
- [22　22 张增量任务卡](22_TASK_CARDS.md)
- [附录　DeepTutor 源码附录](evidence/DEEPTUTOR_SOURCE.md)

## 机器入口

[任务](development_backlog.json) · [依赖](task_dependency_graph.json) · [风险](issue_register.json) · [原票全映射](r3_crosswalk.json) · [原票表](r3_crosswalk.csv) · [功能清单](feature_matrix.csv) · [功能 JSON](feature_matrix.json) · [验收](acceptance_criteria.json) · [评估](evaluation_plan.json) · [复测汇总](verification/run_summary.json)

[记忆](memory_schema.json) · [用户模型](user_profile_schema.json) · [数据库](contracts/pla_proposal.sql) · [文章](contracts/article_schema.json) · [三个合成场景投影](examples/scenario_traces.json) · [盲评记录](examples/blind_review.csv)

本包完整性检查在解压根目录运行 Python 3.10+ 的 `python verification/validate_delivery.py`，需要 jsonschema 4。文件摘要记录于 SHA256SUMS。浏览器检查另需 Playwright。请不要对真实个人库执行故障试验。
