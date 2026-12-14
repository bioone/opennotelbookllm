# 架构评审：保留主栈，修正责任边界

## 为什么当前主栈适合继续

Rust负责本地数据、原件、证据验证、预算和长任务，React负责复杂编辑/状态，Electron负责桌面分发与受控系统访问，能承接当前目标。现有代码已围绕这些边界积累功能与测试，整体迁移会同时改变持久化、解析、权限和前端桥，当前没有收益证据支持这项成本。

Rust不会自动让检索快：现在的BM25仍按请求全量分词建DF排序。Electron也不会自动带来不安全：当前contextIsolation/sandbox/受限preload等约束已存在，但新的可执行内容和远端工具必须继续遵守。语言选择不能替代正确事务和证据设计。

## 需要加强的四层

| 层 | 已有 | 应加强 | 保持边界 |
|---|---|---|---|
| Domain | 来源/版本、问答、Quiz、成果 | Claim绑定、SceneRevision、ObjectiveEvidence | 不把UI位置当ID |
| Orchestration | jobs/steps/events、research running | Capability接入、事件回放、预算、结果返回 | 不自动重试unknown_remote |
| Data | SQLite事实+文件原件 | 同snapshot读、短事务发布、派生索引 | 原件与历史不可变 |
| Presentation | 三栏与专用编辑器 | 统一成果摘要、覆盖说明、真实进度 | React不持API key或任意执行权限 |

## SQLite 与索引

继续用SQLite事务存结构化事实。读池已经存在；需要修的是报告最后发布没有transaction、初始证据与guard不是同一次snapshot。事务不得包含模型请求或音视频渲染。

FTS5/Tantivy均可评估为派生候选索引，先同硬件测中文质量与规模，不能因为Rust就默认换向量数据库。现有dense/RRF可保留；索引坏了应能从原文重建，历史引用不依赖索引当前状态。

## Worker 和 Python

解析/媒体等重工作可以受控worker执行，但进程独立不等于OS安全沙箱。现在主产品应打包原生Rust core；用户无需安装Python、Node或Rust编译器。

如果未来Manim等专用能力有明确价值，评估按需worker/runtime包，其版本、资源和许可独立验证。DeepTutor的Python运行包可以参考分发协议，不需要复制它的整套后端。具体采用证据在第20章。
