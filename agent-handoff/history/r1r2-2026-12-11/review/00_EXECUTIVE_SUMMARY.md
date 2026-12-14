# 本地化 NotebookLM 产品与工程深度评审

**2026-12-07 · 当前项目 0.1.0 · 上游对照 Open Notebook v1.16.0 及其后两笔 main 提交**

**结论：保留 Rust + React + Electron。当前项目具备研究笔记本的可用骨架，具备条件把“从论文到可核查作品”做深；决定下个版本价值的环节是来源身份、论断证据、长文覆盖，以及跨作品保留这些信息。** 当前源码已接通本地文件导入、真实 PDF 阅读、资料范围、多个模型协议、持久对话、引用快照、库内多步 Ask、文本转换与一条短播客合成路径。现有证据不足以宣称完整复现 Google 产品、复杂论文理解达到某水平或三端均可发布。

## 现在做到什么程度

全量矩阵有 **67 个用户能力项**，包括官方产品、条件提供的功能和少量本地增强目标。各行等权，**13 项达到 L3，31 项为 L2，23 项为 L0**。至少部分实现为 44/67（65.7%）；按该行定义，用户主链在源码中接通为 13/67（19.4%）。本轮复验达到整条真实桌面路径的 L4 为 0/67，具备质量/健壮性/平台证据的 L5 为 0/67。核心子集 25 项中 23 项有部分实现，只有 8 项达到 L3。L4/L5 描述证据强度；产品实际成功率、真实模型质量与整机性能仍要实测。若只取 Google 明确公布、限定或实验分批的 55 行，源码接通 12/55，至少部分覆盖 33/55。

Google 在 2026-07-16 将 NotebookLM 更名为 Gemini Notebook。对标要把来源发现、多种 Studio 产物、交互学习、权限与来源变更加进去；移动、套餐和分批发布分别记录。Google 未公开的检索与生成内核不作为事实。Open Notebook 以公开 main `ef2ef536f0a22af363c03429333af699f0e643ca`（2026-12-01）核实，另比对 v1.16.0 发布提交 `556f25b4ee6b84352105ab22d2cef45077a442db`（2026-11-29）。用户上传 ZIP 无自己的 Git SHA，使用第 18 章的整包 SHA-256 标识。[Google 更名](https://blog.google/innovation-and-ai/products/gemini-notebook/notebooklm-gemini-notebook/) · [Google 来源和 Research](https://support.google.com/gemininotebook/answer/16215270?hl=en) · [交互学习](https://blog.google/innovation-and-ai/products/gemini-notebook/three-tips-study-gemini-notebook/) · [Open Notebook 正式版本](https://github.com/lfnovo/open-notebook/releases/tag/v1.16.0)

## 影响路线的六项源码发现

|优先关注|使用者会遇到什么|证据及处理|
|---|---|---|
|同文异图可能被归为同一原件|两篇图不同、页面文字完全相同的论文，第二份可能只挂到旧记录，后续难以核对原图|store.rs::insert_library_source_with_id 以 kind+pages 作键，source_imports.rs::run 仅为 created 安装原件。独立构造两份 PDF 验证了哈希条件，真实桌面复现仍待。先引入资产字节哈希与不可变 SourceVersion。|
|普通聊天的引文质量取决于入口|合法编号只说明片段存在；无编号也可落库。单资料长文可只读开头。阅读器有分段高亮与原页，缺原页字句框|evidence.rs::citations 用 parse_citation_labels；source_chat/answer.rs::evidence 使用受预算前缀；App.tsx::SourceDialog 与 PdfViewer.tsx 提供画布。共享 claim/evidence/定位器与显式拒答。|
|核查成果在保存后变薄|一条答复可以保存为笔记，再编辑；原文摘录会以 Markdown 文本保存，后续研究和导出的稳定引用关系缺失|App.tsx::answerToNote、ask/save.rs::format_note、api.rs::run_transformation。把引用和作品版本作为数据库关系，Markdown 作为一种展示/导出。|
|整本、单资料与 Ask 的“已读”含义不同|小模型窗口可能收进过大输入；索引已满时 Ask 的 hybrid 可能遗漏只能靠准确术语匹配的结果|notebook_chat.rs::run 的字符预算下限为 50,000；ask.rs::run 在稠密命中不足十条时才补文本。统一预算、范围与检索回执。|
|库内研究能做多步，外网发现仍缺关键步骤|全库 Ask 能规划多个搜索词、逐项找本地证据并综合，用户输入 URL 也能抓网页；缺少从未知网址开始发现、审核、选入的工作流|ask.rs::Plan::parse/run、providers.rs::fetch_web_source。先把候选来源和审批记录接到已有导入体系，再加有限补查。|
|能合成短播客，资料驱动的长节目还未接通|提纲来自用户输入的简报和角色。脚本无效时可改为第一角色朗读提纲前 180 字，并发布为有音频。现 mock 的字节不足以验证播放器|podcast.rs::create_episode/generate_speech/parse_script、providers.rs::synthesize_speech。保留票据、播放和 TTS，补选源、逐句出处、真实解码、分段缓存和脚本审核。|

## 架构和竞争力

现有 sidecar 仅监听随机环回端口，主进程持有随机令牌与系统凭据，渲染进程有隔离和 IPC 白名单。原件/音频存文件系统，SQLite 管事务、关系与任务。首轮保留这些边界。优先把范围过滤推进 SQL、消除重复序列化、补原件身份和文档结构；索引始终可由版本化来源重建。新步骤表和作品元数据可在原核心内增量加入。对每项后台操作记录成本/资源、是否允许外发、是否已产生外部副作用。离线工作区以实际外发控制与验证为准。

可直接吸收上游经许可的模板/限定算法和行为夹具，借鉴全文/洞见/排除、独立笔记、多阶段 Ask 与节目/声音 profile；后端继续采用 Rust/SQLite，研究引用采用原件版本+块/图/单元格，而非简单迁移记号；文件系统、恢复和分发按单机桌面重新实现。差异化的价值集中在三件能实测的事：私有论文全程在受控机器上处理，同一套资料在多个模型上公平复验，论文中的一行数据能一路追到幻灯片或视频解说。Rust 可降低部分处理成本，加速幅度需测；真实回答仍受模型、文档和预算共同影响。

## 推荐的首次交付与优先十项

用一份科研综述、两篇原始研究和一张比较表验证一次完整操作。让用户核对成功率的分母和实验条件，并把结果保存为报告，重启后点回原证据；若材料没有分母，系统要能明确说明。首个 Studio 增量选可编辑综述、可追溯表格、来源驱动短播客。视频从讲解型分镜和可重渲染单景切入，电影式生成列为独立实验。

优先投入顺序为 **T01 可复现基线 → T03 原件版本 → T02 外发策略 → T04 文档块与坐标 → T06 上下文预算 → T07 检索范围 → T08 引用与笔记 → T10 任务恢复 → T09 版本化报告 → T17 盲评门禁**。该序列是重要性排序，工程可以并行；T17 的数据标注自 T01 后即可启动。第 15 章给阶段退出条件，第 17 章给 24 张可分派任务卡和延后能力的独立实施切片。

## 本轮验证及未验证部分

- 枚举并哈希上传 ZIP 内全部 **242 个文件**，75 个按关键函数/节选深入追踪，112 个文本作结构扫描，41 个迁移/历史文件机器索引，14 个二进制夹具校验。产出 83 个 HTTP 方法+路径、56 条唯一路径、14 个 IPC 频道及 23 张应用表的证据。
- 50 个 JS 文件语法通过。原始强制退出测试 1/1；拆出 14 个无需额外依赖的断言通过；在另一独立副本用环境已有的**非锁定版本** PDF.js/Canvas 等运行原版 desktop.test.mjs，15/15 通过，含双页 PDF。用例之间有重叠，不能加总。按源码回放 SQLite DDL 验证 v1→v10、引用完整性与旧向量失效。
- 源码清单列出的 95 项中 53 项哈希相符，42 项不同，另 147 个归档文件未列。旧清单能反映曾有基线，本次无法用它将历史结果绑定到上传快照。
- 当前环境缺 Cargo/Rust 工具链与完整锁版 npm 依赖。完整 Rust check/test/clippy、锁版 React 构建、Electron 用户端到端、真实模型、真实语音、三端安装/签名/更新及 GPU 跑分没有本轮成绩。随包日志有各命令失败/未运行的原因。Google 和 Open Notebook 对标以已核对的公开文档及真实源码为据；本轮未测三方实际质量和速度。独立 SQLite 微测、音频夹具解码与 PDF 哈希实验均注明范围。
- 本轮仅生成评审与规划文件。保留上传原项目；没有向第三方模型发送私有源码或用户资料，也未创建提交或 PR。

## 阅读索引

|要作的决定|文件|
|---|---|
|产品定位、官方功能和上游可移植资产|[01 第一性原理](01_FIRST_PRINCIPLES.md) · [02 Google 产品地图](02_NOTEBOOKLM_PRODUCT_ANALYSIS.md) · [03 上游源码](03_OPEN_NOTEBOOK_SOURCE_REVIEW.md)|
|现有产品能做什么，哪些尚缺运行证据|[04 代码审计](04_CURRENT_CODEBASE_AUDIT.md) · [05 三方矩阵](05_FEATURE_PARITY_MATRIX.md) · [18 复验与覆盖](18_REVIEW_COVERAGE_AND_EVIDENCE.md)|
|架构、文档理解、引用、研究与 Studio|[06 架构选择](06_ARCHITECTURE_REVIEW.md) · [07 目标与接口](07_TARGET_ARCHITECTURE.md) · [08 文档](08_DOCUMENT_INTELLIGENCE.md) · [09 检索与引用](09_RETRIEVAL_CONTEXT_CITATION.md) · [10 Agent](10_AGENT_AND_RESEARCH_RUNTIME.md) · [11 多媒体与学习](11_STUDIO_AND_ARTIFACT_ENGINE.md)|
|UI、性能、许可和量化验收|[12 UI/UX](12_UI_UX_REDESIGN.md) · [13 安全与性能](13_SECURITY_PERFORMANCE_REVIEW.md) · [14 评测](14_EVALUATION_AND_BENCHMARK.md) · [19 许可](19_OPEN_SOURCE_LICENSE_REVIEW.md)|
|直接交付 Coding Agent|[15 路线图](15_IMPLEMENTATION_ROADMAP.md) · [16 文件改造计划](16_FILE_LEVEL_REFACTOR_PLAN.md) · [17 开发任务](17_CODING_AGENT_TASKS.md)|
|机器可读数据|[功能 CSV](feature_matrix.csv) · [问题 JSON](issue_register.json) · [任务 JSON](development_backlog.json) · [依赖 JSON](task_dependency_graph.json) · [评测 JSON](evaluation_plan.json)|
