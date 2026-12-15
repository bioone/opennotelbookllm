# 架构与迁移说明

## 目标与迁移基线

目标是重建一个由 Rust 核心驱动的 Open Notebook 桌面产品：用户在 Electron / React 界面中管理资料、检索、对话和写笔记，业务状态由本地 Rust 服务统一管理。

参考项目是 [lfnovo/open-notebook](https://github.com/lfnovo/open-notebook)，基线固定到 **1.16.0 / `ef2ef536f0a22af363c03429333af699f0e643ca`**。选择固定提交，是为了让功能、源码和迁移证据有明确边界；不能将本项目状态与持续变化的上游 `main` 自动视为相同。

上游以 Next.js / React、Python FastAPI、LangGraph、SurrealDB 和后台 worker 组成服务；聊天消息还使用独立的 SQLite checkpoint。依据见[固定版本的上游架构说明](https://github.com/lfnovo/open-notebook/blob/ef2ef536f0a22af363c03429333af699f0e643ca/docs/7-DEVELOPMENT/architecture.md)。本实现重新定义了本地数据与接口，不保持全部上游 HTTP API、数据库模式或运行依赖。

## 1. 运行时职责

```mermaid
flowchart TD
  UI["React 研究工作台"] --> IPC["受限桌面桥"]
  IPC --> MAIN["Electron 主进程"]
  MAIN --> CORE["Rust 本地核心"]
  MAIN --> PDF["PDF.js 提取进程"]
  MAIN --> VAULT["系统加密密钥库"]
  PDF --> MAIN
  CORE --> DB["SQLite 工作区"]
  CORE --> MODEL["已配置的模型服务"]
```

| 层 | 当前职责 | 不承担的职责 |
| --- | --- | --- |
| React | 资料选择、对话、笔记、引用阅读、模型配置表单、任务状态展示 | 直接访问业务数据库、任意 IPC、持久化 API key |
| Electron 主进程 | 窗口、文件对话框、受限 IPC、Rust 进程生命周期、原件副本、密钥加密 | 检索排序、业务数据库、回答生成编排 |
| Electron 文档进程 | PDF.js 文本层提取、扫描页与本机 OCR、UTF-8 文本读取、文件边界校验 | 视觉版面模型、聊天 |
| Rust | 数据持久化、资料去重与切块、范围校验、检索、上下文、模型调用、引用校验、任务与备份 | 浏览器 UI、原生系统文件选择 |
| SQLite | 业务记录和向量数据持久化 | 对外独立数据库服务 |

生产运行不启动 Python、PyO3、SurrealDB、Next.js 或 Docker。使用 PDF.js 是明确的文档适配器选择；Rust 核心仍独占业务状态和模型编排。

### 维护入口与模块边界

下表中的 Rust 路径相对 `crates/notebook-core/src/`，React 路径相对 `apps/desktop/src/`。

| 变更类型 | 维护位置 | 应保留的行为 |
|---|---|---|
| 笔记与历史 | `api/notes.rs`、`note_revisions.rs`、`NoteDialog.tsx` | 新建、编辑和版本写入同事务。编辑器保留打开时的基准版本，刷新失败不能触发重复新建。 |
| 同库副本与恢复 | `transfer/identity.rs`、`transfer/reports.rs` | 独立副本重新映射身份及来源。普通备份按原合并规则恢复，历史报告显示快照。 |
| 问答与引用 | `grounded_reply/claims.rs`、`grounded_reply/measurements.rs`、`MessageRow.tsx` | 数量归属与单位换算分开验证。消息回调的生命周期跟随该消息。 |
| 深研 | `research_reports.rs`、`research_reports/`、`DeepResearch.tsx` | 入口管理路由与运行状态。检索、快照、补证调度、模型输出校验、发布、读取及候选操作由独立子模块承接。网络请求期间不持写事务。 |
| 网页批准 | `research_candidates/publish.rs` | 两个研究入口共享正文摘要与版本检查。已审阅正文不能被相同 URL 的旧记录替代。 |
| 幻灯片与视频 | `slides.rs` 与 `slides/content_plan.rs`、`slides/plan_check.rs`、`slides/sceneBindings.ts`、`slides/SceneNarration.tsx`、`video/` | 内容计划（目标/来源范围/逐页证据/修订/审核）与渲染分开；逐页事实在定版解析中按页与引句原样核对（plan_check），审核携带所见修订、来源变化标 stale；页面身份独立于位置。音频预检、场景版本、文件准备与发布分别维护，数据库提交错误时恢复上一版文件。 |
| 模型评测 | `tests/eval/baseline/` | 运行器只负责编排。场景、换版、评分和回执分别验证，模拟场景不计入真实模型分数。 |
| Studio 与来源指南 | `context_plan/studio.rs`、`studio_evidence/coverage.rs`、`source_guide/plan.rs`、`ContextCoverage.tsx` | 先确定任务和可用窗口，再选原文。按实际送出片段生成覆盖记录，旧版缺记录时显示未知。 |
| 全库词法检索 | `retrieval/lexical_index/`、`retrieval/lexical_index.rs`、`library_search/lexical.rs` | 事实表变更只标记待刷新记录。每批上限 128 条，重新检查检索范围，未就绪则回退到原扫描。 |
| 任务与用量 | `research_reports/runtime.rs`、`research_reports/steps.rs`、`usage_ledger/`、`TaskUsage.tsx` | 复用现有 jobs 和有序事件。按请求预留累计额度，远端状态未知的操作保留记录且不自动补发。 |
| 成果浏览 | `artifact_catalog.rs`、`artifact-library/catalog.ts`、`ArtifactLibrary.tsx` | 列表读取当前笔记本内的轻量摘要，打开时复用各类型已有编辑器。 |
| PDF 结构 | `anchors/roles.rs`、`PdfViewer.tsx` | 识别疑似图表标题、对齐的数值行、跨页续表和公式。保留页码、原文、单位和坐标。 |
| 数据升级 | `store/schema_v51.rs`、`store/schema_v52.rs`、`store/schema_v53.rs`、`tests/migrations/` | 覆盖、索引、账本共用外层事务，迁移失败保留原版数据库。 |
| Studio 后台任务 | `studio_jobs/admission.rs`、`ticket.rs`、`lifecycle.rs`、`useStudioTask.tsx` | 受理时只保存命令摘要与公开字段，领域模块在最终提交事务里写入任务结果。独立于已存在的文档和播客任务实现。 |
| 作品与播客 | `artifacts/submission.rs`、`artifacts/schedule.rs`、`podcast/outline.rs`、`podcast/scope.rs`、`jobs/speech.rs` | 即时文档与预约文档共用调度与版本检查。播客明细冻结选源范围（briefing/sources/notebook）及实发片段，引用只接受实发文本；提纲、台词与多段配音分别记账。 |
| 请求额度 | `usage_ledger/studio.rs`、`speech.rs`、`meter.rs`、`views.rs` | 任务共享笔记本的累计请求上限。整批预留和实际调用分开记录，终态仅释放未用余额。 |
| 首次索引 | `retrieval/lexical_index/background.rs`、`postings.rs`、`schema.rs` | 每个工作区同时仅有一个后台建索引任务。第 2 版派生格式用整数文档编号合并重复词项，与工作区表结构版本分别维护。 |

## 2. 启动、通信与桌面边界

Electron 启动 Rust 二进制，传入数据目录，并为这一运行实例生成随机 `ON_SESSION_TOKEN`。Rust 在 `127.0.0.1:0` 绑定系统分配端口，输出一个包含就绪端口的 JSON 消息。Electron 确认健康状态后开放类型化桥接。

生产 React 页面使用本地 `notebook://app/` 协议。预加载脚本只暴露允许的 API 方法和原生文件动作；Electron 校验调用页面、HTTP 方法、接口路径和数据边界。渲染层没有任意文件访问入口，生产 CSP 不允许直接网络连接。文件链接和外部网页由明确的系统动作处理，不允许任意新窗口协议进入系统。

相关代码：[`main.cjs`](../apps/desktop/electron/main.cjs)、[`preload.cjs`](../apps/desktop/electron/preload.cjs)、[`policy.cjs`](../apps/desktop/electron/policy.cjs)、[`core-process.cjs`](../apps/desktop/electron/core-process.cjs)。

模型 API key 在 Rust 中仅保存于内存。Electron 使用可用的系统加密能力保存持久化密钥，并在启动时重新交给 Rust。系统加密不可用时只保留内存 key；Linux 的明文后端不被接受为加密存储。业务 SQLite 不包含 API key 字段。

这些边界是当前实现的设计和检查范围，不表示应用已经通过外部安全审计。

## 3. 领域模型和数据生命周期

| 数据对象 | 作用与关系 |
| --- | --- |
| `notebooks` | 研究主题、说明、归档状态 |
| `sources` | 原始资料的提取内容、页面数据、来源类型和内容哈希 |
| `notebook_sources` | 资料与笔记本的多对多关联 |
| `chunks` | 可检索片段、资料 ID、真实页码或空页码、序号、字符范围和内容哈希 |
| `notes` | 归属于一本笔记本的手写笔记、回答摘录、分析产物 |
| `sessions` / `messages` | 笔记本会话、消息、每个回答实际使用的引用快照 |
| `source_chat_sessions` / `source_chat_turns` | 资料归属的独立会话、完整问答、证据快照和截断状态；用当前笔记本关联校验读写 |
| `providers` | 模型协议、地址、名称、对话模型、向量模型、单资料模型窗口和默认状态，不含 key |
| `embeddings` / `record_embeddings` | 资料片段、笔记与洞见的向量、模型指纹与维度 |
| `transformations` | 分析模板的名称、显示标题、描述、指令、默认勾选、模型连接 ID（无密钥） |
| `jobs` / `source_imports` / `index_work` | 初次批量导入、网页刷新、资料洞见、语义索引、全库索引重建与 Ask 的持久化状态、收据与重试参数 |
| `workflow_steps` / `job_events` / `notebook_digests` | 任务的步骤级回执与输入摘要、事件游标、可恢复标记；笔记本摘要任务的已发布结果 |
| `source_versions` / `source_page_geometry` | 每次解析的不可变版本（含当时的片段快照）与逐页字形框；供历史引用回看和页内框定位 |
| `source_cells` | 表格类资料的 sheet、坐标、原值、单位与真正的空单元格标记 |
| `artifacts` / `artifact_revisions` / `artifact_evidence` | 结构化作品（报告、学习指南、常见问题）的稳定小节 ID、不可变版本链与逐条证据行 |
| `research_runs` / `research_candidates` | 研究运行、录制的候选地址及其已读、已拒绝、已导入状态 |
| `podcast_lines` / `podcast_playback` / `podcast_playback_events` | 播客逐句台词及其证据绑定；播放位置、暂停状态与插话事件序列 |
| `podcast_audio_timeline` / `podcast_voice_pauses` / `podcast_voice_operations` | WAV 摘要和实际台词时标、绑定音频版本的续听位置，以及避免重复调用模型的操作状态 |
| `slide_decks` / `slide_pages` / `slide_objects`；`video_renders` / `video_scenes` | 幻灯片逐对象（数值、单位、引文分开保存）与叙述视频的分场记录、片段哈希 |
| `learning_decks` / `learning_cards` / `learning_card_revisions` / `learner_state` | 学习卡组的当前位置、卡定义版本与熟练度；熟练度与卡定义分开保存 |
| `learning_overviews` / `learning_overview_progress` | 概览保存生成的章节与证据。进度保存当前章、完成记录和同本作品的关联 |
| `short_videos` | 经审核的分镜、引用、画幅和修订号，以及最后发布的短片摘要 |
| `infographics` / `infographic_revisions` | 图的当前版本以及每版的画幅、主题、卡片图文、原始数据与展示值 |
| `cinematic_videos` / `cinematic_operations` | 有据分镜、镜头素材审核、最后发布的成片和生成操作状态 |
| `visual_answers` / `visual_answer_images` | 视觉回答、资料范围版本、PDF 页码与选区，以及按摘要复用的实际像素证据 |
| `source_identity_backfill` 及 `sources.identity_key` | 资料原件身份的内部去重键与旧记录回填状态，与对外的 `content_hash` 分离 |

所有对象使用应用自己的 ID，不继承上游 SurrealDB record ID。相同类型及相同页面内容的资料可以去重，并关联到另一本笔记本。v11 之后“同一份内容”按内部 `identity_key` 判定：带原件校验的 PDF 按原件字节、网页按规范化地址，纯文本仍按解析后的正文；对外的 `content_hash` 含义不变，仍是“类型 + 解析页面”。

“移出资料”只删除当前笔记本的关联；删除笔记本也不会删除资料实体。在全局资料库中可筛选未关联资料并逐份确认删除。Rust 在同一事务中记录文件回收意图、解除全部关系并删除资料，然后只按该资料 ID 回收 `assets/` 内的应用副本；遇到不可访问的文件时保留待办，启动重试。此流程不清除原始输入路径，也不是安全擦除。

SQLite 开启外键、WAL 和完整同步。关键写入使用事务。当前 schema 为 **v53**。工作区启动时按顺序执行 `v1–v52` 需要的迁移（v49 研究报告状态与错误、v50 报告候选随包与页文本，v51 选材覆盖、检索派生表和研究用量，v52 扩展 Studio 任务用量与配音预留，v53 将比较结果保存账本与修订索引入链），入口为 [`store::initialize`](../crates/notebook-core/src/store.rs)。升级保留原有资料、链接、片段和任务的 ID。遇到较新的数据库版本时，应用会提示使用相应的版本打开。当前 bundle 为 v22。

| 版本 | 迁移 | 归属 |
| --- | --- | --- |
| 3–4 | `store::initialize` 内联步骤 | 资料洞见表、笔记本关联代次 |
| 5–10 | `source_chat::migrate`、`transformations::migrate`、`source_library::migrate`、`jobs::migrate`、`source_imports::migrate`、`record_index::migrate` | 单资料对话、模板、资料库字段、任务收据、导入收据、记录向量 |
| 11–16 | `migrate_identity_key`、`migrate_note_origins`、`migrate_web_provenance`、`migrate_source_versions`、`migrate_media_kind`、`migrate_page_geometry` | 原件身份、笔记来源、网页落地地址、资料版本、视频字幕/简介标记、页内字形框 |
| 17 | `job_steps::migrate` | T10-A 持久任务步骤回执 |
| 18 | `artifacts::migrate` | T09-A 版本化作品 |
| 19 | `research_candidates::migrate` | T11-A 研究候选审阅 |
| 20 | `store::migrate_source_cells` | T12-A 表格单元格 |
| 21 | `podcast::migrate_lines` | T13-A 播客逐句台词 |
| 22 | `slides::migrate` | T14-A 幻灯片 |
| 23 | `video::migrate` | T15-A 分场视频 |
| 24 | `learning::migrate` | T16-A 闪卡与学习进度 |
| 25 | `podcast_playback::migrate` | T18-A 播客播放插话恢复 |
| 26 | `store::migrate_doc_blocks` | T04-B 文档块与阅读顺序（按已有几何回填） |
| 27 | `store::initialize` | Ask 保存正文摘要 |
| 28 | `data_tables::migrate` | Studio 数据表和追加式修订 |
| 29 | `mind_maps::migrate` | Studio 思维导图和节点引文 |
| 30 | `quizzes::migrate` | 测验版本、答卷、判分和反馈 |
| 31 | `learning_overviews::migrate` | 章节内容与证据、学习进度、同本作品关联 |
| 32 | `podcast::timeline::migrate`、`podcast_playback::migrate_voice` | 真实音频时标、版本化暂停点和语音插问状态 |
| 33 | `video::shorts::migrate` | 短片分镜修订、渲染占用及已发布媒体 |
| 34 | `infographics::migrate` | 信息图及其历次图文、数据和引文修订 |
| 35 | `video::cinematic::migrate` | 电影式分镜、镜头审核、成片和操作凭据 |
| 36 | `visual_answers::migrate` | 实际像素证据、同本视觉回答和原图定位 |
| 37 | `store::initialize` | 普通聊天与单资料会话保存依据状态，可随单本 v16 备份复查 |
| 38 | `store::initialize` | 笔记本保存聊天偏好，每轮助手回答保存生效的风格及长度，单本 v17 可恢复两者 |
| 39 | `job_notifications::migrate` | 保存生成通知的站内已读与桌面领取时间，迁移前的终态记录视为已读 |
| 40 | `epub_chapters::migrate` | 按 EPUB 的目录保存章节区间（Unicode 字符位置），并在资料对话回合上记录所问的章节 |
| 41 | `source_tags::migrate` | G22 来源标签及自动分类：提议、确认/撤销、按标签筛选 |
| 42 | `note_revisions::migrate` | G41 笔记修订历史、当前版本指针与基线回填 |
| 43 | `slides::migrate_outline` | G57 大纲存储、逐页内容哈希与审核状态、对象单元格证据 |
| 44 | `source_guide::migrate` | G21 来源指南：概览与有据问题、所依据的解析版本 |
| 45 | `store::migrate_media_note` | G16 媒体来源说明：字幕回落与页面文本回落的解释 |
| 46 | `research_reports::migrate` | G36 有界研究报告：证据、未解问题与停止原因 |
| 47 | `video::migrate_explainer` | G52 讲解视频审计：场景依据页与时长检查 |
| 48 | `connected_apps::migrate` | G39 连接应用：最小授权、一次性令牌与调用审计 |

`crates/notebook-core/src/` 下由此新增的模块是 `artifacts.rs`、`job_steps.rs`、`learning.rs`、`podcast_playback.rs`、`connected_apps.rs`、`portable_copy.rs`、`research_candidates.rs`、`research_reports.rs`、`slides.rs`、`note_revisions.rs`、`source_guide.rs`、`source_tags.rs`、`video.rs`；每个模块自带 `migrate()` 和 `routes()`，[`api.rs`](../crates/notebook-core/src/api.rs) 只把它们的路由 `.merge()` 进来。上面这张表描述的是**迁移链的归属**，不等于每张票的父任务已完成——见第 10 节。

来源：[`store.rs`](../crates/notebook-core/src/store.rs)、[`lib.rs`](../crates/notebook-core/src/lib.rs)。

## 4. 资料导入与证据结构

### PDF、文本、网页

桌面文件导入通过原生对话框选择文件。PDF 在独立 Electron utility process 中使用 PDF.js 提取文本；传给 Rust 的结构包含真实 `page` 和该页 `text`。纯文本与网页的页码为空，不生成假的“第一页”。

PDF.js 只读取已有文本层；没有文本层的扫描页改走另一条本机 OCR 路径：扫描页先在本地渲染成 PNG，再用随包分发的 `eng` / `chi_sim` 语言数据识别，纯 PNG/JPEG 图片走同一条路径，两者都保留真实页号与原件。任务仍在本机完成，不把图像或识别结果发给任何模型；受密码保护而未解密的文件报错。输入限制是 PNG/JPEG、像素数与边长有上限，识别质量取决于扫描清晰度，未做准确率认证。表格、双栏和公式仍可能丢失布局语义，当前没有版面模型或图像理解。

Electron 将选中的文件先复制到工作区 `import-staging/`，提取器只读取该份快照。Rust 在确认处理全部成功后安装新资料的 `assets/` 原件，再提交关联、原文、索引、洞见和成功收据。事务失败回收新装副本，重启核对暂存归属后回收孤立文件。原件无法安装时该份新资料不发布；去重保留已有共享原件。JSON 导出不携带暂存或原件字节。

公开网页由 Rust 抓取和提取 HTML 正文；它不是具备登录态和 JavaScript 渲染的浏览器采集器。需要登录、付费或脚本执行的网页应使用文字导入等已有入口。公开视频地址会单独记录它实际得到的东西：有字幕轨时的定时字幕（`media_kind='caption'`，附逐句时间轴），或只有简介时的正文（`media_kind='description'`）。阅读器必须明确显示是哪种，只有字幕轨才提供逐句跳转。

### 音频与转写

桌面文件导入额外接受 **WAV 与 MP3**（暂存副本上限 50 MiB）。音频在 Rust 内先做重采样等本地预处理，再调用默认连接的语音转写接口（OpenAI 兼容的 `/audio/transcriptions`，或 Google Gemini 的音频输入），结果落成一条没有页码的资料正文。**这条路径受外发策略约束**：`/api/egress-policy` 默认为 `local_only`，此时指向非回环地址的转写目标会在发出任何请求之前被拒绝，只有显式改为 `allow_remote` 才会外发。该策略约束的是**资料内容**而不是全部网络访问：现覆盖对话、向量、语音合成、转写、检索关键词及电影式视频提示和参考图，每条都在构造请求之前判定，拒绝返回类型化 `egress_blocked`。地址类请求按构造豁免：模型发现与连接测试只带地址（连接测试另带你刚粘贴的凭据），抓取的是你点名的公网地址（应用自己挑的地址以 `fetch_not_user_named` 拒绝）——它们不含资料内容，因此不受 `local_only` 限制。核心的 HTTP 客户端禁用代理（`no_proxy`），所以环境里的 `HTTP_PROXY` 无法把资料内容路由到策略未曾检查的目的地。视频文件本身不做转写。

XLSX、CSV 和 TSV 导入保存工作表、坐标、原值和单位。已记录的空单元格与未记录的坐标分别保留。Studio 数据表从同宽区域追加行，固定每格证据。手工修改生成新修订并保留原始快照。来源跳转使用当前笔记本关联、来源版本和单元格摘要进行核验。

数据表的 [`routes.rs`](../crates/notebook-core/src/data_tables/routes.rs) 处理请求和下载响应。`cells.rs` 定义区域、单元格和摘要规则，`sources.rs` 读取并核对原始单元格。`revisions.rs` 在事务内维护当前版本并追加修订。`backup.rs` 恢复单本备份中的本地引用，`xlsx.rs` 将版本写成含数据页和证据页的工作簿。

Studio 的 [`studio_evidence.rs`](../crates/notebook-core/src/studio_evidence.rs) 负责已选资料取样、输入预算、逐字引文和发布前的来源复核。思维导图模块拥有节点结构、编辑和布局。测验的 `model.rs` 拥有题型、公开题面、答案规则和判分，`generation.rs` 负责出题。测验 `store.rs` 在事务中保存题目版本、答卷和已提交反馈。每次作答使用开始时的题目版本。

学习概览复用 Studio 的资料与引文校验。章节生成器建议活动类型，用户决定加入哪个作品。进度写入校对版本和作品归属，章节内使用原有导图、学习卡片和测验组件。按 v13 单本备份恢复时，先重新建立作品，再把章节关联指向本次恢复的 ID。

短视频的分镜来自当前笔记本选定的资料，可用已选幻灯片页提供编排线索。旁白合成、实际时长测量和 FFmpeg 编码都在 SQLite 写锁外完成。短事务复核分镜修订和来源后发布媒体摘要。完整工作区备份核对已发布短片的文件归属和 SHA-256。

信息图的生成模块校验数字、单位和原文。编辑的展示值与原始记录一起写入新版本，出图使用同一数据计算图形和标注。SVG 版式同时供预览和 PNG 光栅化使用。单本 v14 恢复时保留各版编辑值，引文与单元格可复核时重连。

电影式视频单独保存分镜、镜头素材和审核状态。镜头可来自本地 MP4 或所选 Gemini 连接，素材先独立解码并核对运动。实际旁白决定影片切点，出处随镜头写入画面和播放器的核对入口。生成与编码在 SQLite 写锁外运行，发布时复核来源与修订。持久操作记录显示请求数量和目标时长，保留收费状态的可见性。

独立 PNG/JPEG 以实际原件 SHA-256 和格式标识来源。有字继续本地 OCR，有效无字图片留下零个文字片段。视觉提问经用户选择后单独进入外发检查。独立图提交实际受管原件；PDF 提交桌面 PDF.js 渲染的指定页面或选区，并核对原件摘要、页码和归一化坐标。回答在提交前复核资料关联和原件。完整工作区备份保护原件和像素证据；单本 v15 可保存无字图片的逻辑资料记录。

播客合成逐句解码，再拼成一个 24 kHz 单声道 PCM WAV。发布音频时一起记录样本区间、音频摘要和台词摘要。播放与插问共用该音频版本。语音操作在转写、生成回答和合成前分别复核暂停点、台词和来源关联。持久状态只有断点和操作阶段，录音、语音转写及答复在当次交互中传递。

### 切块

当前每块目标上限约 **1,400 个 Unicode 字符**，临近结尾时尽量在换行或句子标点处断开，相邻块重叠约 **180 字符**。切块保持页边界，不跨 PDF 页合并；每个片段保存：

```text
source_id / chunk_id
page / ordinal
start_char / end_char
content / content_hash
```

这里的字符范围采用 Rust Unicode 字符序列位置，不是 UTF-8 字节下标、JavaScript UTF-16 下标或 token 下标。它与上游默认约 400 token 的切块策略不同，不属于逐块等价迁移。

来源：[`extract.mjs`](../apps/desktop/electron/extract.mjs)、[`retrieval.rs`](../crates/notebook-core/src/retrieval.rs)。

## 5. 检索实现和规模边界

检索首先验证 notebook 和所选 source 的归属，再处理允许范围内的片段。省略 `source_ids` 表示本笔记本全部资料，显式空数组表示没有资料；不能用空数组触发全库回退。

当前稀疏检索在内存中**按查询计算 BM25**。英文等连续字母数字采用词项；汉字增加单字和相邻双字项，避免只依赖英文分词规则。参数为 `k1=1.2`、`b=0.75`，匹配标题和片段正文。它不是已经部署的倒排索引服务或 SQLite FTS 大规模方案。

语义索引保存于 SQLite。模型指纹包含提供商类型、服务地址和向量模型等信息，向量还记录维度。查询时读取匹配指纹的向量，限定到当前资料，逐个计算**精确余弦相似度**；当前不是 HNSW 或其他 ANN 索引。

混合检索通过 **RRF（Reciprocal Rank Fusion）** 融合词项和向量两路排序，两路各取最多 100 个候选，排序偏置常数为 60。RRF 分数用于排序，不是回答正确率、置信度或相似度概率。

缺少向量模型、没有索引、向量调用失败或维度不匹配时，接口明确返回文本回退原因。聊天检索目前使用最多 12 个候选片段。现有实现适用于验证个人桌面的研究闭环；其内存占用、延迟和最大资料规模仍需实测，不能从 Rust 语言选择推导“更快”或“支持百万文档”。

来源：[`retrieval.rs`](../crates/notebook-core/src/retrieval.rs)、[`api.rs`](../crates/notebook-core/src/api.rs)。

## 6. 对话、引用和产物

### 两种对话路径

- **检索证据**：当前问题 → 已选资料及笔记内检索 → 证据上下文 → 模型回答。笔记只做文本匹配。
- **全文上下文**：取所选资料和笔记的片段组成上下文；超出预算时拒绝，提示缩小选择或改用检索模式。

资料正文以不可信数据块放入提示词，指示模型引用本轮编号，区分事实与推论。应用不会执行资料中提到的系统操作。这是提示与进程权限的组合边界，不是对任意提示注入的形式化证明。

### 预算和历史

笔记本问答以模型窗口为上限，按 UTF-8 字节估算实际系统提示、回答偏好、问题、证据和历史，并预留对应长度的输出额度。默认、学习指南和自定义角色沿用同一选源及引用核验。请求读取笔记本偏好或采用本轮覆盖值，回答完成时与生效设置一起保存。仅当记录的资料和笔记版本都仍在本轮选择内时，旧回合才可使用。缺少范围记录的旧会话和导入会话可在历史中查看。

这不是模型 tokenizer 级预算。笔记本问答中，问题、系统提示和实际供应商分词可能仍使请求超限。独立资料对话改用连接的模型窗口与 UTF-8 字节估算，预留输出、提示、问题和有限历史，按预算保留原文前缀及整条洞见，并保存截断提示。它不使用笔记本检索、笔记或聊天历史，也不自动切换大上下文模型。

### 引用的可验证范围

回答仅保留本轮模型实际写出的 `[n]` 引用。编号越界或缺引用时，本轮不落库。资料引用保留资料 ID、片段 ID、页码、原文与内容哈希；笔记引用保留笔记 ID、标题、版本与片段快照。之后编辑或删除笔记不会重写旧证据。

**编号存在和文本可回看，不等于已证明原文支持每个结论。** 当前未实现逐条语义蕴含判断或科学结论真伪认证，用户仍需阅读证据。

上游文档明确说明其 citation 主要指向整个 source / note / insight，没有页码或高亮片段；本实现增加片段和页码证据，但尚未实现原 PDF 画布定位、框选或可视高亮。参见[上游引用说明](https://github.com/lfnovo/open-notebook/blob/ef2ef536f0a22af363c03429333af699f0e643ca/docs/3-USER-GUIDE/citations.md)。

### 消息和笔记

用户消息与经过校验的助手消息成对提交。失败不会留下半个问答对。每个会话只允许一个生成请求；提交前再次检查证据范围，避免生成过程中移出资料后继续保存过期范围的答案。

桌面笔记本对话和单资料对话可流式预览正文，正常终止并验证引用后才保存；Ask 通过可重连的事件流观察持久任务，只显示已验证的阶段内容。保存回答或运行工作室的分析模板会形成 Markdown 笔记，可按标题或正文搜索。笔记默认不参与模型上下文，显式选入后才作为证据。资料洞见随所属资料共享；生成任务只发送该份资料，重启中断后提示重新生成。洞见可显式加入当前笔记本的文本检索，并在全库索引重建中生成 `record_embeddings` 向量供全库搜索与 Ask 召回。笔记本聊天为每份资料选定排除、仅洞见或全文；全文包含资料分块及洞见，工作室分析只用设为全文的资料。范围记录包含关联代次和可用证据版本，确保删除、解绑重连或切换级别后不会通过旧回合补回已失效的上下文。

## 7. 模型协议和索引任务

当前四个适配器是：

| 协议 | 对话接口 | embedding 接口 | 语音 |
| --- | --- | --- | --- |
| OpenAI 兼容 | `/chat/completions` | `/embeddings` | `/audio/transcriptions` 转写；`/audio/speech` 合成 |
| Anthropic | `/messages` | 当前无 | 无 |
| Google Gemini | `:generateContent` / `:streamGenerateContent` | `:batchEmbedContents` | 音频输入转写 |
| Ollama | `/api/chat` | `/api/embed` | 无 |

它们不是对上游 Esperanto 20 多个 provider 的完整替代，也不覆盖各供应商的专属参数。模型名称可以由连接自动发现，也仍可手工填写；任务级默认模型组只有一般默认连接、聊天连接选择、单模板与试运行覆盖，以及 Ask 的三阶段独立选择，不是上游 chat / tools / transformation / STT / TTS / large-context 的完整默认组。语音合成目前只走 OpenAI 兼容的 `/audio/speech`，因此只有这一类连接能生成播客音频。转写只在默认连接上执行，并按第 4 节的方式先判外发策略再发请求。

embedding 工作保存 `queued / running / completed / failed / cancelled` 状态。向量批量生成后校验数量、维度和有效数值，成功才事务写入。任务开始时冻结模型配置和密钥快照，避免用户在任务中修改连接导致向量混用。

初次导入、网页刷新、索引和资料洞见共用 Tokio 后台执行限流。SQLite 持久记录任务的阶段、进度、失败原因和重试关系；入队后处理不依赖原 HTTP 请求。初次导入每项独立完成；尚未发布的正文或文件快照只供重试，不属于资料库。应用退出后未完成的任务明确失败，不自动续跑可能已计费的请求。模型快照只留在内存；任务不保存 API key 或部分模型输出。工作室同步转换仍在任务队列之外。

来源：[`providers.rs`](../crates/notebook-core/src/providers.rs)、[`api.rs`](../crates/notebook-core/src/api.rs)。

## 8. 原生备份与上游迁移

JSON `format: "open-notebook-rs"` 可导入 **v1–v9**。需要主题、失去实时目标的原文引用或旧版单资料原文摘录时导出 v6；需要“PDF 原件只有快照”的标记时导出 v7，需要“笔记保存自哪条已提交回答”的来源记录时导出 v8，包含结构化作品时导出 v9。已移出的资料仅在仍存在的历史原文分块需要它时随包保留，不重新关联或附带洞见与资料会话。已删除或刷新掉的原文、洞见和笔记引用保留快照。没有范围记录的旧回合和导入回合仅展示，不重发给模型。

导入在事务中完成，创建新的笔记本、笔记、笔记本会话和消息；资料按内容去重，引用依据原文与哈希映射。资料会话和洞见按稳定 ID 去重，同一 ID 内容冲突回滚而非覆盖共享记录。v8 的笔记来源、v9 的作品版本与证据行一并按原 ID 映射导入；低版本包携带这两类记录会被明确拒绝（“需要 v8 或更新备份”“仅可随 v9 或更新备份导入”），不会静默丢字段。向量、模型选择、凭据、任务、全局模板和原始 PDF 文件字节不随包导出。

**已有受限的上游 REST 迁移路径，尚无上游数据库导入器。** 独立的 `scripts/import-upstream.mjs` 可以从正在运行的原版服务读取指定 notebook 的资料文本和笔记，详见[上游导入说明](import-from-open-notebook.md)。它不读取上游数据库或聊天 checkpoint，也不从无法获得布局映射的提取文本反推 PDF 页码。

原版 Open Notebook 将完整内容分散在 SurrealDB、LangGraph SQLite checkpoint、上传目录和其他配置中。将原版导出文件改名成当前 JSON，并不能完成完整迁移。后续完整导入器需要映射关系、消息和原件，产生缺失报告，并通过可重复的迁移用例验收。

来源：[`transfer.rs`](../crates/notebook-core/src/transfer.rs)。

## 9. Rust Anything 的实际贡献

Rust Anything **5.1.1** 对固定上游进行了分析；当前完成的差分迁移单元限定为 `open_notebook/utils/text_utils.py`。它包含思考标签清理、内容数组文本提取等确定性逻辑。

流程为：保留未修改上游源码和哈希 → 录制输入与输出 → 实现 Rust 端口 → diff → gate。录制语料、命令结果、边界和复现脚本在 [`migration/text-utils/`](../migration/text-utils/README.md)。

生产核心通过 `open-notebook-text-utils` Rust crate 使用同一个端口源码；迁移验证用 PyO3 / Python 桥不进入生产依赖。前四个 Rust 入口的字符串合同不等于任意 Python 动态对象合同，差分证明的范围应以该迁移单元文档为准。

上游 FastAPI、数据库和 LangGraph 应用架构需要重建，不能把工具对一个函数模块的 gate 扩大为全应用逐行为兼容。Rust Anything 的基准还包括跨语言转换开销；既不能代表纯 Rust 核心性能，也不能用于承诺整应用提速。

## 10. 首批切片：已落地的产物及其边界

本节覆盖已实现的切片：v17–v26 的迁移对应其中的十张（T09-A–T16-A、T18-A 与 T04-B），T17-A（论断评分器）与 T02 的切片（音频外发策略及其通道扩展与分类）不带迁移。它们都有真实代码和测试，但**每一张都只是对应父任务的一个可验收切片**。下面只描述代码里已经成立的部分，并把已知边界写在同一个表里。

| 能力 | 入口 | 代码里已经成立的部分 | 不应误解为 |
| --- | --- | --- | --- |
| 持久任务步骤回执 | `/api/jobs/center`、`/api/jobs/:id/steps`、`/api/jobs/:id/events`、`/api/jobs/:id/resume`、`/api/notebooks/:id/digest-job` | 确定性步骤的 `completed` 收据可跨重试链路按输入摘要复用；远程状态未知的步骤标为 `unknown_remote`，未经显式确认不会自动重放；`not_before` 的延后任务在进程内调度 | 通用工作流引擎，或对所有任务类型都能断点续跑 |
| 版本化作品 | `/api/notebooks/:id/artifacts` 及其版本、小节、恢复、Markdown 往返路由 | 小节有稳定 ID，证据行按小节独立保存；改一节不会重写其它节；过期版本用 HTTP 409 拒绝覆盖 | 上游报告的等价实现，或对任意 Markdown 都能无损往返 |
| 研究候选审阅 | `/api/notebooks/:id/research-runs` 及其候选、决定路由 | 一次联网运行会真的发起 HTTP 检索（默认 MediaWiki 动作 API `zh.wikipedia.org`，端点可配置并在首次成功后记住），请求在构造之前先过外发策略；只有用户读过并批准的地址才会经现有网页资料身份入库，其余保持未导入。带 `recording` 的回放路径完整保留并标为 `origin=replay`，联网运行标 `origin=live` | 通用网页索引或 Deep Research。端点是百科语料、只取导言正文、每次运行只发一次检索、不记录 CC BY-SA 署名；相关性与排序质量未经评估 |
| 表格单元格 | `/api/sources/:id/cells` | 保留 sheet、坐标、原值、单位，并区分空单元格与缺失 | 通用电子表格计算或公式引擎 |
| 播客逐句台词 | 播客提纲路由下的台词阶段 | 每句台词绑定一条证据摘录；台词不合格时进入需修正状态且 TTS 请求数为 0 | 已完成的播客生产流水线 |
| 幻灯片 | `/api/notebooks/:id/slides`、`/api/notebooks/:id/slide-plans`、`/api/slides/:id`、计划编辑/审核/生成、页面重排、对象编辑、`/api/slides/:id/pptx` | 数值、单位、引文是分开的对象；改单位不会改数值或另一页；5–8 页计划先审核后生成，事实带来源解析版本与引句（创作页显式标记）；每次生成留下修订快照，`pptx?revision=N` 可在当前头之外导出历史修订；重排只改位置，页面身份与内容哈希不变 | 通用演示文稿编辑器；计划编辑 UI |
| 分场视频 | `/api/slides/:id/video`、`/api/videos/:id`、`/api/videos/:id/package`、`/api/videos/:id/scenes/:position` | 每场独立保存，替换一场只重建该场与最终封装；已重建/未改动可从片段哈希判断 | 可播放的视频。见下方说明 |
| 学习卡片 | `/api/notebooks/:id/learning-decks`、`/api/learning-decks/:id`、卡片编辑、`/api/learning-cards/:id/revisions/:revision` | 熟练度与卡定义分开保存，改答案会产生新版本且旧版本仍可查 | 间隔重复算法或学习曲线 |
| 播客播放插话 | `/api/notebooks/:id/podcasts/:episode_id/playback`、文字插话、语音暂停、提交和续听 | 新 WAV 以真实帧定位台词，审核主持人回答的引用后才合成语音，续听使用同一时间线与原断点。旧节目仍可文字插话，并可按原审阅台词升级 | 语音转写、回答与合成使用配置的 OpenAI 兼容连接 |

**T15-A 的“视频”曾经不是真视频，T15-B 之后是了。** T15-A 手工拼装了一个具备 `ftyp` / `moov` / `mdat` 外形的容器，`moov` 里只有一个 `mvhd` 时间轴，`mdat` 装的是幻灯片文本与旁白拼成的文本样本，另外附一个自定义 `vttc` 盒装字幕——实测交给真解码器是**零视频流、零音频流、`duration=N/A`**，而它当时的 `package` 接口靠自家 `decode_package` 返回 `decodable: true`，属于自证。T15-B 把它换成真编码：[`video.rs`](../crates/notebook-core/src/video.rs) 现在产出 h264 画面轨 + aac 音轨 + `mov_text` 字幕轨，时长取自旁白的**真实音频**（1.7 s + 2.4 s → 4.1 s，容器、画面轨与字幕轨三种时长一致），并且只有在**外部解码器**真的报出这两条轨时 `playable` / `decoder_verified` 才为真；旧的 `decodable` 字段已删除。编码器不随包分发——调用配置路径或 PATH 上的 ffmpeg，缺失时请求仍然成功、分镜完整、并给出 `encoder_missing`，不发布半成品。仍薄的部分：画面只有纯色底加一行居中字幕（无版式、无溢出检查），改一场仍整片重编。

**T11-A 没有真实搜索。** [`research_candidates.rs`](../crates/notebook-core/src/research_candidates.rs) 不发起任何网络请求：它校验录制编号、查询条数与结果数上限，把录制里的地址规范化、去重、按 `mode` 与 `budget` 截断，然后写候选行。批准并已经读过的候选才用录制到的正文走普通网页资料入库。所以“候选数 3、批准数 1、来源数 1”说明的是审阅流程，不是检索能力。

**T17-A/T17-B 的门禁已扩容，但仍不是人工盲评。** 金标现为 45 条（三类各 15 条、34 类推理、13 个学科，全部是合成语料，逐条带出处哈希与标注依据），schema 上有数据驱动的下限，评分器输出每类指标、Wilson 区间与按推理类型/学科汇总，并能拒绝改过原文哈希的输入。但标注只有一位 AI agent 的语义遍加一遍确定性机器清单遍：人工盲评一致性**没有测**，报告里的 `kappa` 0.967 是机器遍间一致率且含规则调参成分，不证明标签正确，**不足以**作为发布级的论断支持门禁。

**T02-A 当时只守住了音频转写一处，后续切片扩展了内容通道，并把地址类请求单独分类。** [`egress.rs`](../crates/notebook-core/src/egress.rs) 的策略默认 `local_only`，判定只认回环地址；[`providers.rs`](../crates/notebook-core/src/providers.rs) 和电影式视频适配器在对话、向量、语音合成、转写、检索和视频生成前检查外发策略，拒绝返回类型化 `egress_blocked`。地址类请求不在此列且是显式决定：模型发现（`GET {base}/models`、ollama `/api/tags`）与连接测试只带地址和用户刚粘贴的凭据（否则默认策略下根本无法配置远程模型），抓取公网网页只带你点名的地址（应用自选的地址以 `fetch_not_user_named` 拒绝）。核心 HTTP 客户端禁用代理，因此继承来的 `HTTP_PROXY`/`ALL_PROXY` 无法把资料内容带到一个策略未曾检查的目的地。桌面端已有这个设置项的开关（T02-C，`apps/desktop/src/egress-policy.tsx`），被拒时提示可直达该设置。

这十张票之外，T01–T24 其余父任务的完整 DoD 也都还没有关闭；上面的表只能说明“有一个可验收的切片存在”，不能用来宣称对应领域已经做完。

## 后续三个阶段

下面是后续实施顺序，不是已经交付的能力，也不附未经估算的完成日期。

### 第一阶段：研究核心语义与桌面稳定性

主线已完成笔记检索、显式上下文、引用、手动资料洞见、洞见文本检索和笔记本聊天资料上下文分级，并已补上其中几项后续：笔记与洞见的全库向量检索、单资料对话、资料不可变版本、孤立资料启动重试清理。任务恢复目前只有 T10-A 的步骤回执切片。各平台的安装、升级、签名仍单独验收。

验收重点：同一套资料、笔记和会话能持久化、删除、重新关联、备份恢复；切换资料范围不串入旧证据；任务中断后状态可解释且可恢复；安装包真正包含正确平台的 Rust 核心。

### 第二阶段：文档理解与可评估的研究流程

交付：文档解析适配器，包括 OCR、版面、表格及必要格式；音视频转写；流式回答和可取消生成；上游 Ask 类的查询规划、并行查证与汇总；模型上下文预算及可选 reranker。

其中 OCR、表格单元格、音频转写、流式回答与取消生成、Ask 式的多步查证已经存在第 10 节列出的切片；视频转写、OCR 之外的版面理解、并行查证与 reranker 仍未交付，不能按本节标题视为完成。

验收重点：用固定的中文、英文、多栏、扫描页和表格样本检查提取顺序与定位；用有标准证据的查询集评估检索召回、引用定位和结论支持；使用受控模型回复验证工作流，另行评估真实模型质量。性能结果记录机器、语料、索引大小和测量方法。

### 第三阶段：生态完整度与长期迁移

交付：按需求补充模型协议和任务级默认模型、TTS / 多角色播客；上游 SurrealDB + LangGraph + 文件卷导入器；数据格式升级、签名发布、自动更新和可复现发行流程。

验收重点：每个 provider 有协议兼容用例；播客有可编辑脚本和可追溯输入；原版迁移报告列出对象数、失败项、丢失字段和引用映射；跨版本备份恢复可重复验证。

多用户、团队权限和同步需要额外的身份、服务端和冲突处理设计。它们是独立扩展方向；上游当前的共享密码也不能被解释成已有完整多用户体系。

## 主要参考

- [固定版本的上游仓库](https://github.com/lfnovo/open-notebook/tree/ef2ef536f0a22af363c03429333af699f0e643ca)
- [上游架构](https://github.com/lfnovo/open-notebook/blob/ef2ef536f0a22af363c03429333af699f0e643ca/docs/7-DEVELOPMENT/architecture.md)
- [上游 API 契约说明](https://github.com/lfnovo/open-notebook/blob/ef2ef536f0a22af363c03429333af699f0e643ca/docs/7-DEVELOPMENT/api-reference.md)
- [上游引用能力边界](https://github.com/lfnovo/open-notebook/blob/ef2ef536f0a22af363c03429333af699f0e643ca/docs/3-USER-GUIDE/citations.md)
- [上游 MIT 许可](https://github.com/lfnovo/open-notebook/blob/ef2ef536f0a22af363c03429333af699f0e643ca/LICENSE)
- [本地 API / IPC 契约](contract.md)
