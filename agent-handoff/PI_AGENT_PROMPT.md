# 直接交给 Pi Agent 的启动提示词

把下面文本交给能访问当前工作树的 Pi。若只提供这份文件，请同时提供仓库访问与 [完整手册](PI_AGENT_GUIDE.md)。这里没有第二份任务清单。

```text
请在 E:\electron\notebook\open-notebook-rust 当前工作树继续 Open Notebook Rust 的 R3 研发。以实现真实用户目标为主，维持模块边界，执行到能验证结果。外层 notebook 是多项目目录，进产品目录后再执行 Git、Cargo 和 npm。

先读 AGENTS.md、AGENT_START_HERE.md、agent-handoff/PI_AGENT_GUIDE.md，执行 python scripts/check-handoff-consistency.py 与 python scripts/check-handoff-consistency.py --self-test。读取 agent-handoff/STATE.json 的 checkpoint、next_action 和 agent-handoff/WORKLOG.md 最近记录，以 agent-handoff/review/development_backlog.json 和配套依赖图、问题表、验收表为依据。先核对 git status、已有暂存和未跟踪文件。不要重新解压旧 ZIP、覆盖当前代码或根据 Pi 旧任务快照从 T04 重做。不要手动改 Pi 的内部调度数据。

按手册第 1.2 节动态核对依赖，按 M0 到 M5 顺序收口。文档拟定时断点为 R3-T14，T30 尚缺原 Linux 环境对照；若已推进，跟随最新有效断点。先交付复杂文档逐例差异、失败用例和修复。没有独立人工样本时，先完成受控回归与可复用的比对工具，明确标出未验收项。只跳过缺少条件的部分，继续可做且依赖已满足的工作。阶段条件未满足时，允许按 R3 并行约定准备独立模块和测试，不提前宣称完成或开放受限入口。

可以并行时由一个集成者分配独占文件和验收案例。共享表结构、路由、公共类型和入口由集成者统一接线。生成能力复用现有证据、任务、用量、版本和成果标识。独立领域逻辑放到子模块，避免把执行细节堆进 App.tsx、store.rs、api.rs、video.rs 和 providers.rs。不要引入第二套任务库或改换主技术栈。

每票先列验收条件和输入，保存修复前能失败的正确契约断言，再改生产路径，复验正常、失败、重启、并发和兼容性。历史反例脚本退出 0 表示观察到缺陷。不得通过修改 gold、降低阈值、强制点击或省略失败项获得绿灯。按手册第 8 节跑全量门禁，检查执行数、失败、跳过和实际产物。使用临时工作区和本机模拟服务，不接触日常笔记库。没有新的授权与预算时，真实付费模型、安装发布、macOS/Linux 实机和外部数据发送保留 Not Run。

收尾归档可核验日志和回执。同步 STATE.json、WORKLOG.md、任务和问题状态，校验断点与回执路径，再跑一致性检查和自测。不要擅自提交、推送或发布。向我报告交付了什么、实测数字、仍未覆盖的风险和下一票。无需另写一轮泛化评审。
```
