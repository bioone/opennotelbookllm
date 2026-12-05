# 更新记录

## [Unreleased]

### Added

- 当前笔记本内可按标题或正文搜索笔记；在工作室勾选「加入对话」后，笔记可作为问答证据并显示可点击的引用快照。
- SQLite v1 自动迁移到 schema v2；原生备份导出 v2，仍可导入 v1。笔记编辑或删除后，旧回答里的笔记证据仍可阅读。
- 打开已导入的资料，可用分析模板后台生成独立洞见。洞见可查看、另存为笔记或单独删除，与资料一同共享。
- 当前笔记本的搜索可勾选「包含洞见（仅文本）」，按标题或正文找到所选资料的洞见，并直接打开原洞见。洞见不进入向量检索或对话上下文；现有资料搜索 API 默认不变。

### Changed

- 工作区 schema 升为 v3；含洞见的笔记本使用 v3 JSON 导出，仍能读取先前的工作区和导入 v1/v2 JSON。
- 新对话回合记录允许使用的资料与笔记版本。取消选择或修订笔记后，模型不再收到包含该笔记的旧回合。缺少范围记录的旧会话仍可阅读，但不自动重发给模型。

### Fixed

- Windows：修正 PDF.js 字符映射和字体目录的结尾分隔符，带文本层的 PDF 可以正常提取正文和页码。
- Electron 的文档解析进程显式加载 PDF.js worker，并从应用包本地加载字体和字符映射，避免 PDF 导入误用浏览器资源加载流程。

## 0.1.0 — 2026-12-04

以 [Open Notebook 1.16.0 的固定提交](https://github.com/lfnovo/open-notebook/tree/ef2ef536f0a22af363c03429333af699f0e643ca)为参照，建立独立的 Rust + Electron + React 桌面实现。本记录说明代码范围；最终通过的测试与运行平台由验证报告另行记录。

### 新增

- Rust / Axum 本地核心，SQLite 持久化，独立本地数据格式。
- Electron 进程管理、受限 IPC、原生文件选择、系统可用时的加密 API key 存储。
- 简体中文三栏 React 工作台：资料、对话、工作室。
- 笔记本创建、编辑、归档；资料多对多关联和移出。
- UTF-8 文本、Markdown、带文本层 PDF、粘贴文字、公开网页导入。
- PDF.js 独立文档提取进程，保留实际页码；保存原文件本机副本并单独报告复制警告。
- Unicode 安全切块、当前 notebook / selected sources 范围校验。
- 按需 BM25、汉字词项处理、精确余弦搜索及 RRF 混合排序。
- OpenAI 兼容、Anthropic、Ollama 对话协议；OpenAI 兼容和 Ollama embedding。
- 带引用的多轮非流式对话；证据编号验证、引用快照、片段 / 页码阅读。
- Markdown 笔记、回答保存、内置分析模板和自定义模板创建。
- embedding 任务状态、取消、失败提示及启动时的中断任务标记。
- 原生 v1 JSON 导入导出、事务恢复和引用 ID 映射。
- 从上游 Open Notebook REST API 读取指定笔记本资料文本与笔记的独立迁移 CLI；不读取数据库 / 聊天 checkpoint。
- Windows NSIS、macOS DMG、Linux AppImage 的打包配置。
- Rust Anything 5.1.1 对上游 `text_utils.py` 的有界录制、Rust 迁移、diff / gate 和复现材料。

### 相对上游的架构变化

- 核心运行时从 Python 服务与 SurrealDB 改为 Rust 本地服务与 SQLite。
- 前端从 Next.js 部署改为 Electron 内的 React 构建产物。
- 生产不依赖 Python、PyO3、LangGraph、SurrealDB 或 Docker；PDF.js 作为 Electron 文档适配器存在。
- 使用本项目 API 和备份格式，不声称与上游 HTTP API / 数据库直接兼容。
- 引用保存片段、真实页码与内容哈希，但当前阅读的是提取文本。
- 切块和上下文采用字符预算，与上游 token 切块策略不同。

### 当前仍有的边界

- 笔记尚不参与检索或对话；独立 source insight 与完整上游 Ask 尚未实现。
- OCR、版面 / 表格理解、音视频 / YouTube 转写、多角色播客未实现。
- 当前三类模型协议不等于上游 20 多个 provider 的完整覆盖。
- 流式生成、生成取消、任务自动恢复、全局资料清理、完整模型发现待实现。
- 原生备份不包含向量、密钥、全局模板或原文件字节；没有上游数据库导入器。
- 片段页码查看不等于原 PDF 高亮；有效引用编号不证明语义正确。
- 当前搜索计算方式没有大规模性能保证，也没有整应用加速结论。
- Windows / macOS 安装包尚未原生测试、签名或公证；自动更新和发布未实现。
- 单机个人工作区，没有多用户、团队权限或同步。

后续实施方向见[架构与迁移说明](docs/architecture-and-migration.md#后续三个阶段)，逐项范围见[功能对照](docs/feature-parity.md)。
