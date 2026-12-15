# Phase-3 基线覆盖矩阵审计（feature-matrix audit）

- 范围：G01–G67（`agent-handoff/review/feature_matrix.json`）+ G68、GX01（`agent-handoff/review/feature_extensions.json`），共 69 行。
- 身份：repo HEAD `64af6e2`（工作树含 phase1/2 未提交改动）。只读 grep/read + 既有回执；未重编、未启动 core、未改产品代码/测试/台账。
- R3 映射：以 `development_backlog.json` 每票 `feature_ids` 全向核对（不只 `primary_task`）；双向核对 G01–G67 一致，G68→T35，GX01 仅 extensions 声明 T18/T19。
- 票状态（同文件，v=verified，ip=in_progress）：T01–T13、T21、T29、T33=v；T14–T20、T22–T28、T30–T32、T34、T35=ip。

## 判定口径（三列分开的真值）

| 列 | 含义 |
|---|---|
| 实现证据 | 路由/模块 file:line + 桌面调用点 file:line；`backend-only` = 路由存在但 `apps/desktop/src`、`electron` 零调用；`reachable(main)` = 仅主进程原生流程 |
| 自动化证据 | `E2E✓` = 真实 Electron Playwright（tests/ui-*.mjs）；`node` = 核心 HTTP 进程测试；`cargo` = Rust 测试 |
| 本地状态 | 已闭环 = 本地可执行链（入口/动词/确定性测试）闭环；部分 = 仍有本地缺口；未实现 = 无产品能力（仅 ADR 或 `cfg(test)` 策略）；Not Run 外部 = 本地链已绿但编号绑定的验收到本机不可执行（T14/T15/T22/T23/T32 类） |

- **计数：已闭环 14 · 已闭环（参考）1（GX01）· 部分 15 · 未实现 8 · Not Run 外部 31 = 69。**
- 上游引用简称：FM=feature_matrix 行；GAPS§x 见 PI_DEEPTUTOR_LOCAL_GAPS.md §3 行（a 建本,b 迁移,c 协作,d 用量,e 文件导入,f 网页音视频,g 笔记导览,h 研究问答,i 研究成果,j 受限工具,k 成果修订,l 学习,m 播客,n 视频幻灯片,o 动画漫画,p 移动）。

## 主表

### 建本/组织（GAPS§a）

| 编号 | 上游要求 | 实现证据（file:line） | 自动化证据（E2E?） | 本地状态 | 缺口/下一步 | R3 票 |
|---|---|---|---|---|---|---|
| G01 | FM G01；GAPS§a | `api.rs:55`；`App.tsx:306` | node `core-integration.test.mjs`；E2E✓ `ui-workspace.mjs` | 已闭环 | 无本地缺口；多用户协作另见 G04 | T01v |
| G02 | FM G02；GAPS§a | `App.tsx:306,1107`；`NotebookSearch.tsx:18` | node `large-workspace.test.mjs:8`；E2E✓ `ui-sidebar-accessibility.mjs` | 部分 | T31：100 本体验/焦点返回/多窗口草稿隔离未逐项回执 | T12v T31ip |
| G61 | FM G61；GAPS§a | `App.tsx:367`；`styles.css` | E2E✓ `ui-workspace.mjs`；`ui-render-stability.mjs` | 部分 | T30 未闭（R3-I15）：ui-smoke 超时阶段、PDF 像素门禁 | T01v T21v T30ip T31ip |
| G64 | FM G64；GAPS§a | `App.tsx`；`styles.css` | E2E✓ `ui-sidebar-accessibility.mjs`；`ui-smoke.mjs` | 部分 | T30/T31：完整快捷键、多窗口、焦点返回未验 | T30ip T31ip |

### 导入格式（GAPS§e、§f）

| 编号 | 上游要求 | 实现证据（file:line） | 自动化证据（E2E?） | 本地状态 | 缺口/下一步 | R3 票 |
|---|---|---|---|---|---|---|
| G09 | FM G09；GAPS§e | `source_imports.rs:44`；`anchors.rs:213`；`PdfViewer.tsx:12,50` | node `source-imports.test.mjs`；E2E✓ `ui-document-import.mjs` | 部分 | T30：PDF 渲染像素门禁未过；T14 人工 gold 未跑 | T14ip T23ip T30ip |
| G10 | FM G10；GAPS§e | `document_worker.rs:77`；`anchors.rs:213` | node `ocr.test.mjs` | Not Run 外部 | 缺双栏/扫描/跨页表人工 gold（T14 持证标注人） | T14ip T23ip |
| G11 | FM G11；GAPS§e | `document_worker.rs:49,77` | cargo `crates/notebook-doc-import/tests/extraction.rs` | Not Run 外部 | 复杂版面图表语义需人工 gold | T14ip |
| G12 | FM G12；GAPS§e | `SourceImports.tsx:10`；`source_imports.rs:44` | E2E✓ `ui-document-import.mjs`；`ui-smoke.mjs` | Not Run 外部 | 本地 L4 UI 已验；真实模型质量 T23 未跑 | T23ip |
| G13 | FM G13；GAPS§e | `data_tables/routes.rs:22`；粘贴 `App.tsx:1134` | node `spreadsheet.test.mjs`；E2E✓ `ui-data-tables.mjs` | 部分 | 公式/派生值无受控证据绑定（属 T24 边界） | T14ip |
| G18 | FM G18；GAPS§e | `visual_answers/routes.rs:16`；`VisualAnswerStudio.tsx:35,99` | E2E✓ `ui-visual-answers.mjs` | 部分 | T30 UI 门禁 + 真实视觉质量 T23 | T14ip T23ip T30ip |
| G19 | FM G19；GAPS§e | `epub_chapters.rs`；`EpubReader.tsx:54` | node `epub-chapters.test.mjs`；E2E✓ `ui-epub-chapters.mjs` | Not Run 外部 | 授权教材生态缺（产品边界）；复杂电子书人工 gold 未跑 | T14ip |
| G15 | FM G15；GAPS§f | `source_imports.rs:44`；`SourceImports.tsx:49` | node `source-imports.test.mjs` | 已闭环 | 真实站点变化 T23 未跑 | T05v |
| G16 | FM G16；GAPS§f | `document_worker.rs:27`；`providers.rs:867,944` | node `source-imports.test.mjs` | Not Run 外部 | 真实 YouTube 端点/字幕变化未跑（T23） | T23ip |
| G17 | FM G17；GAPS§f | `jobs/speech.rs:23`；`source_imports/files.rs:154,174` | node `source-imports.test.mjs:560`（含本地音频 egress 负例） | Not Run 外部 | 真实语音质量/设备/成本未跑（T23） | T23ip |
| G24 | FM G24；GAPS§f | `providers.rs:944`；`source_imports.rs` | node `source-imports.test.mjs` | Not Run 外部 | 仅字幕 cue 可定位；任意帧链非 R3 范围；真实视频 T23 | T23ip |

### 阅读与引用（GAPS§g）

| 编号 | 上游要求 | 实现证据（file:line） | 自动化证据（E2E?） | 本地状态 | 缺口/下一步 | R3 票 |
|---|---|---|---|---|---|---|
| G20 | FM G20；GAPS§g | `note_origins.rs:114`；R3-I05 closed | node `note-evidence.test.mjs`；E2E✓ `ui-note-history.mjs` | 已闭环 | 无本地缺口 | T03v |
| G21 | FM G21；GAPS§g | `source_guide.rs:54,66`；`SourceGuide.tsx:29` | node `source-guide.test.mjs`；E2E✓ `ui-source-guide.mjs` | 已闭环 | 覆盖边界由 T33 收口 | T11v T30ip T33v |
| G22 | FM G22；GAPS§g | `source_tags.rs:71`；`SourceLibrary.tsx:73,84` | E2E✓ `ui-source-tags.mjs`；node `source-tags.test.mjs` | Not Run 外部 | 分类语义质量需真实资料（T23） | T23ip |
| G23 | FM G23；GAPS§g | `source_library.rs:29`；R3-I03 closed | node `source-library.test.mjs`；`source-imports.test.mjs` | 已闭环 | 无本地缺口 | T05v |

### 笔记（GAPS§h、§k 中的笔记动词）

| 编号 | 上游要求 | 实现证据（file:line） | 自动化证据（E2E?） | 本地状态 | 缺口/下一步 | R3 票 |
|---|---|---|---|---|---|---|
| G32 | FM G32；GAPS§h | `note_origins.rs:114`；`api.rs:92` | node `note-evidence.test.mjs` | 已闭环 | 无本地缺口 | T02v |
| G41 | FM G41；GAPS§k | `note_revisions.rs:52-54`；`ArtifactEditor.tsx:57` | E2E✓ `ui-note-history.mjs`；node `artifact-export.test.mjs` | 已闭环 | 长期跨平台导出属 T22 外项 | T21v |

### 研究问答（GAPS§d、§h）

| 编号 | 上游要求 | 实现证据（file:line） | 自动化证据（E2E?） | 本地状态 | 缺口/下一步 | R3 票 |
|---|---|---|---|---|---|---|
| G25 | FM G25；GAPS§h | `notebook_chat.rs:19`；`evidence.rs:97` | node `context-acceptance.test.mjs` | 已闭环 | 深研快照由 T03/R3-I05 closed 覆盖 | T02v T03v T12v |
| G26 | FM G26；GAPS§h | `ask.rs:31`；`LibraryAsk.tsx:10` | node `ask.test.mjs` | Not Run 外部 | 本地跨源/数值归属已验；T23 真实模型 + T15 盲评 | T02v T10v T12v T15ip T23ip |
| G27 | FM G27；GAPS§h | `context_plan.rs:68`；`source_chat/answer.rs` | node `context-acceptance.test.mjs` | Not Run 外部 | 中段覆盖 T11 已验；真实长文 T23/T15 | T10v T11v T12v T23ip T33v |
| G28 | FM G28；GAPS§h | `notebook_chat.rs:33`；`live_chat.rs:14` | node `context-routing.test.mjs` | Not Run 外部 | 真实多轮语义/记忆污染未评 | T23ip |
| G29 | FM G29；GAPS§h | `citation_resolve.rs:111`；`api.rs:96` | node `citation-locator.test.mjs`；E2E✓ `ui-citation-return.mjs`、`ui-ask-citations.mjs` | Not Run 外部 | 深研 locator/真实引用支持盲评未跑（T23/T15） | T02v T03v T10v T23ip T30ip |
| G30 | FM G30；GAPS§h | `grounded_reply.rs:169` | node `claim-outcome.test.mjs:233`（邻接借值负例，R3-I01 closed） | Not Run 外部 | 本地负例已自动化；真实模型支持率 T23/T15 | T02v T10v T15ip T23ip |
| G31 | FM G31；GAPS§h | `ask/grounding.rs`；`grounded_reply.rs` | node `grounded-refusals.test.mjs`；E2E✓ `ui-grounded-refusals.mjs` | Not Run 外部 | 本地拒答契约已验；拒答质量评分 T23 | T02v T10v T23ip |
| G33 | FM G33；GAPS§d | `notebook_chat.rs`；聊天设置 UI | node `chat-settings.test.mjs`；E2E✓ `ui-chat-settings.mjs` | 已闭环 | 供应商真实遵从/元数据 T23 外项 | T29v |
| G34 | FM G34；GAPS§h | `live_chat.rs:14,37`；`useNotebookTurn.ts:33` | node `streaming.test.mjs`；E2E✓ `ui-streaming.mjs` | 已闭环 | 跨模块预算统一 T13 已验；断线重连按 cursor | T13v |

### 成果（GAPS§d、§i、§j、§k）

| 编号 | 上游要求 | 实现证据（file:line） | 自动化证据（E2E?） | 本地状态 | 缺口/下一步 | R3 票 |
|---|---|---|---|---|---|---|
| G08 | FM G08；GAPS§d | `usage_ledger.rs:25-27`；`TaskUsage.tsx:83,142` | node `job-steps.test.mjs`；E2E✓ `ui-job-notifications.mjs` | 部分 | 团队/共享用量需 G04/G05 产品决定；本机账本已验 | T29v |
| G35 | FM G35；GAPS§i | `research_candidates.rs:46`；`ResearchInbox.tsx:78` | node `research.test.mjs` | Not Run 外部 | 供应商广度/学术搜索质量、非环回门禁未跑（T23） | T04v T12v T23ip |
| G36 | FM G36；GAPS§i | `research_reports.rs:104`；`DeepResearch.tsx:83` | node `research-reports.test.mjs`；E2E✓ `ui-deep-research.mjs` | Not Run 外部 | 本地事务/候选已验；T23/T15 真实报告盲评 | T03v T04v T05v T06v T10v T13v T15ip T23ip |
| G37 | FM G37；GAPS§i | `research_reports.rs:113-121`；`ResearchInbox.tsx:89,95` | node `research.test.mjs` | 已闭环 | 无本地缺口 | T05v T06v |
| G38 | FM G38；GAPS§j | `data_tables/analysis.rs:43`；policy `policy.cjs:44-47`；**桌面零调用** | node `data-analysis.test.mjs` | 部分 | T24：桌面无入口；任意代码隔离未实现（仅受限注册操作） | T24ip |
| G39 | FM G39；GAPS§j | `connected_apps.rs:29`；`ConnectorsDialog.tsx:32`；`outbound_tools.rs:63` **backend-only** | node `connectors.test.mjs`；E2E✓ `ui-connectors.mjs` | 部分 | T26：出站授权/调用/审计无桌面 UI；执行器仍进程内 mock | T26ip |
| G40 | FM G40；GAPS§d | `job_steps.rs:52`；`jobs.rs:31` | node `job-steps.test.mjs`、`jobs.test.mjs` | 部分 | digest-job 仅后端（`job_steps.rs:55`）且无读取路由 | T04v T06v T13v T29v |
| G42 | FM G42；GAPS§k | `artifacts.rs:59`；`ArtifactEditor.tsx:57` | node `artifacts.test.mjs`；E2E✓ `ui-artifact-history.mjs` | Not Run 外部 | FAQ 语义/覆盖需人工评审（T16） | T16ip |
| G43 | FM G43；GAPS§k | `artifacts.rs:59`；`learning_overviews/routes.rs:19` | node `artifacts.test.mjs`；E2E✓ `ui-learning-overviews.mjs` | 已闭环 | 教学效果 T23 外项 | T11v T18ip T33v |
| G44 | FM G44；GAPS§i | `research_reports.rs:104`；`artifacts.rs:59` | node `artifacts.test.mjs`、`research-reports.test.mjs` | Not Run 外部 | T15/T23 真实报告盲评与证据版本 | T03v T06v T15ip T16ip T21v |
| G45 | FM G45；GAPS§i | `data_tables/routes.rs:22`；`DataTableEditor.tsx:32` | E2E✓ `ui-data-tables.mjs`；node `comparison.test.mjs` | Not Run 外部 | 比较 UI 已闭环；真实数据抽取/盲评 T15/T23 | T15ip T23ip |
| G46 | FM G46；GAPS§k | `mind_maps/routes.rs:19`；`MindMapStudio.tsx:28` | E2E✓ `ui-mind-maps.mjs` | 已闭环 | 固定采样 T11 已改；真实结构完整性外项 | T11v T21v T30ip |
| G58 | FM G58；GAPS§k | `infographics/routes.rs:18`；`InfographicStudio.tsx:73` | E2E✓ `ui-infographics.mjs` | Not Run 外部 | 审美/复杂内容需人工评审（T16） | T16ip |
| G60 | FM G60；GAPS§j | `interactive.rs:41`；policy `policy.cjs:40-43`；**桌面零调用** | node `interactive-artifacts.test.mjs` | 部分 | T25：桌面预览/离线导出无 UI；隔离/网络禁令未真实验证 | T25ip |
| G62 | FM G62；GAPS§d | `job_notifications.rs:42`；`useJobNotifications.ts:43` | node `job-notifications.test.mjs`；E2E✓ `ui-job-notifications.mjs` | 已闭环 | 长任务返回由 T21 统一；digest 例外见 G40 | T13v T19ip T21v |
| G66 | FM G66；GAPS§d | `api.rs:120-123`；`TaskUsage.tsx`；`providers.rs` | node `ask-budget.test.mjs`；E2E✓ `ui-chat-settings.mjs` | Not Run 外部 | 本地预算/估算/unknown 已验；真实能力与成本基线 T23 | T09v T10v T23ip T29v |

### 学习（GAPS§l）

| 编号 | 上游要求 | 实现证据（file:line） | 自动化证据（E2E?） | 本地状态 | 缺口/下一步 | R3 票 |
|---|---|---|---|---|---|---|
| G47 | FM G47；GAPS§l | `learning.rs:20`；`StudySession.tsx:149,269` | node `learning-flashcards.test.mjs`、`learning-deck-budget.test.mjs`；E2E✓ `ui-flashcard-generation.mjs` | 部分 | 队列 next_action 不可执行：`LearningGoals.tsx:334-337` 仅跳过/延期（R3-I17 open） | T18ip T19ip T20ip |
| G48 | FM G48；GAPS§l | `quizzes/routes.rs:18-31`；`QuizStudio.tsx:53` | node `quizzes.test.mjs`；E2E✓ `ui-quizzes.mjs`（help 行断言 :128-140） | Not Run 外部 | 提示落库闭环；T23 真实题目覆盖/教学效果 | T11v T18ip T19ip T23ip |
| G49 | FM G49；GAPS§l | `learning_overviews/routes.rs:19`；`LearningOverviewStudio.tsx:91` | node `learning-overviews.test.mjs`；E2E✓ `ui-learning-overviews.mjs` | 部分 | R3-I17：目标—独立证据—复习未合；"继续学习/最近位置"未实现 | T11v T18ip T19ip T20ip T21v |
| GX01 | `feature_extensions.json` GX01（相邻产品，不计完成率） | 无独立实现；能力映射 G47–G49 / T18–T19 | 同 G47–G49 | 已闭环（参考） | 不单列交付；见"未分类"说明 | T18ip T19ip |

### 媒体（GAPS§m、§n）

| 编号 | 上游要求 | 实现证据（file:line） | 自动化证据（E2E?） | 本地状态 | 缺口/下一步 | R3 票 |
|---|---|---|---|---|---|---|
| G50 | FM G50；GAPS§m | `podcast.rs:105-121`；`PodcastStudio.tsx:69` | node `podcast-segments.test.mjs`、`podcast.test.mjs` | Not Run 外部 | 来源驱动分段已合（T17）；真实音频质量未跑 | T09v T17ip T23ip |
| G51 | FM G51；GAPS§m | `podcast_playback.rs:22-38`；`podcast/PodcastPlayer.tsx:27` | node `podcast-playback.test.mjs`；E2E✓ `ui-podcast-voice.mjs` | Not Run 外部 | 真实麦克风/STT 未验（T17） | T17ip |
| G52 | FM G52；GAPS§n | `video.rs:77`；`SlideEditor.tsx:262` | E2E✓ `ui-explainer-video.mjs` | Not Run 外部 | 本地场景绑定/预检已验；真实 TTS 质量 T23 | T07v T08v T09v T23ip |
| G53 | FM G53；GAPS§n | `video/shorts/routes.rs:23`；`ShortVideoStudio.tsx:88` | E2E✓ `ui-short-videos.mjs` | Not Run 外部 | 真实 TTS/视觉表达未评；可解码媒体已验 | T08v |
| G54 | FM G54；GAPS§n | `video/cinematic/routes.rs:21`；`CinematicVideoStudio.tsx:131` | E2E✓ `ui-cinematic-videos.mjs` | Not Run 外部 | 真实账号/成本/画面未验 | T08v |
| G56 | FM G56；GAPS§n | `slides.rs:44,55`；`SlideEditor.tsx:102` | node `slide-plans.test.mjs`；E2E✓ `ui-slide-outline.mjs` | 部分 | 桌面只建两页 metric（`:102 POST /slides`）；`/slide-plans` 无 renderer 调用；`ui-slide-plans.mjs` 经 API 预置 | T07v T16ip T21v |
| G57 | FM G57；GAPS§n | `slides.rs:57-59`；`SlideEditor.tsx:168,188,239` | node `slide-plans.test.mjs`；E2E✓ `ui-slide-plans.mjs` | 部分 | `pages/order` 只排 outline.pages，plan.pages 序不同步（`slides.rs:1419-1430`）；删页跨模态未自动化 | T07v T08v T16ip |

### 迁移/发布（GAPS§b）

| 编号 | 上游要求 | 实现证据（file:line） | 自动化证据（E2E?） | 本地状态 | 缺口/下一步 | R3 票 |
|---|---|---|---|---|---|---|
| G03 | FM G03；GAPS§b | `portable_copy.rs:29-31`；`PortableCopyDialog.tsx:43,53` | node `portable-copy.test.mjs`；E2E✓ `ui-portable-copy.mjs` | Not Run 外部 | 本地复制/披露闭环；跨平台成品往返未跑（T23） | T23ip |
| G06 | FM G06；GAPS§b | `App.tsx:1233`；`main.cjs:140`；`workspace_backup.rs` | cargo `notebook-core/tests/workspace_backup.rs`；node `desktop.test.mjs`（backup-roundtrip 28/28） | Not Run 外部 | 本地备份/恢复已验；真实安装升级/签名/损坏盘未跑（T22） | T22ip |
| G59 | FM G59；GAPS§b | `artifacts.rs:84-91`；`transfer.rs:15`；`slides.rs:54`；`data_tables/routes.rs:46` | node `artifact-export.test.mjs`、`pptx-structure.test.mjs` | Not Run 外部 | 成品许可/跨平台迁移与 T17 快照外项 | T01v T05v T07v T08v T17ip T21v T22ip |
| G65 | FM G65；GAPS§b | `egress.rs`；`egress-policy.tsx:82,100` | node `egress-proxy.test.mjs`；`source-imports.test.mjs:560` | Not Run 外部 | 非环回/真实成品安全门禁未跑（T22） | T22ip |

### 扩展（GAPS§c、§o、§p：仅策略/ADR 或外部设备）

| 编号 | 上游要求 | 实现证据（file:line） | 自动化证据（E2E?） | 本地状态 | 缺口/下一步 | R3 票 |
|---|---|---|---|---|---|---|
| G04 | FM G04；GAPS§c | `sharing.rs:1`：**仅 ADR-0001，cfg(test)，无路由/表** | cargo 策略单测 | 未实现 | 账号/角色/邀请/冲突未实现 | T27ip |
| G05 | FM G05；GAPS§c | `sharing.rs`（同上） | 同上 | 未实现 | 公开快照/发布目录未实现 | T27ip |
| G07 | FM G07；GAPS§c | `sync_policy.rs:1`：**仅 ADR-0002，cfg(test)** | cargo 策略单测 | 未实现 | 跨应用同步未实现；JSON 交换不等价 | T28ip |
| G14 | FM G14；GAPS§c | `sync_policy.rs`；**无 OAuth/路由** | 同上 | 未实现 | Drive OAuth/远端修订/撤权未实现 | T28ip |
| G55 | FM G55；GAPS§o | `animation_policy.rs:1`：**仅 ADR-0004，cfg(test)** | cargo 策略单测 | 未实现 | worker/渲染/数学人工评审 NotRun | T34ip |
| G63 | FM G63；GAPS§p | `pairing_policy.rs:1`（cfg(test)）；桌面播客插问为模拟 | node `podcast-playback.test.mjs`；E2E✓ `ui-podcast-voice.mjs` | 未实现 | 无移动实时语音客户端；桌面插问不等价 | T32ip |
| G67 | FM G67；GAPS§p | `pairing_policy.rs:1`；`mobile-send.test.mjs`（HTTP 模拟） | node `mobile-send.test.mjs` | 未实现 | 无移动采集 App；配对策略仅测试构建 | T32ip |
| G68 | extensions G68（baseline 外） | `comic_policy.rs:1`：**仅 ADR-0005，cfg(test)，无路由/表/图像生成** | cargo 策略单测 | 未实现 | 渲染/可读性/角色一致性人工评审 NotRun | T35ip |

## 交叉核对（最近收口项与审计 P2）

| 项 | 核对结果与证据 |
|---|---|
| 比较 UI | 已闭环：`ComparisonStudio.tsx:76` POST；`App.tsx:940-942` 模态；`ArtifactLibrary.tsx:37`「新建比较」；`comparison-ui/receipt.log` EXIT=0，`ui-comparisons.mjs` PASS |
| 测验提示记录 | 已闭环：`AttemptQuestions.tsx:35-45` 先 POST help 再显示；`ui-quizzes.mjs:128-140` 断言 `quiz_attempt_help` 前后行数；`quiz-help/ui-quizzes.log` PASS |
| 卡片历史 | 已闭环：`StudySession.tsx:110` GET review-events、`:120` GET revisions；`card-history/receipt.log`（ui-learning-overviews PASS） |
| 幻灯片排序 | 已闭环：`SlideEditor.tsx:229-244`+`:380` 上/下移；`slides.rs:1401` `reorder_pages`；`t16-reorder/integrator-verify.log` PASS（残留见 G57） |
| 出卡入口 | 已闭环：`StudySession.tsx:149-172` 后台 job+轮询；`catalog.ts:51-53` 任务中心回跳；`ui-flashcard-generation.mjs` |
| 索引状态面板 | 已闭环：`LibraryIndex.tsx:79-90`（原文可读/可检索/就绪/失败原因/维护/取消）；`index_rebuild.rs:14`；`ui-library-lexical.mjs`；WORKLOG round 14 |
| 便携学习进度披露 | 已闭环：`PortableCopyDialog.tsx:19,72-77`（学习目标与复习记录 counted omitted）；`portable_copy.rs:135-170`；`portable-copy-disclosure/tests.log` 13/13 |
| T24 分析 | P2：`data_tables/analysis.rs:43`+`policy.cjs:44-47`；renderer 零调用；T24 回执 Not Run "analysis UI" |
| T25 交互成果 | P2：`interactive.rs:41`+`policy.cjs:40-43`；renderer 零调用；回执 Not Run "desktop preview panel" |
| T26 出站工具 | P2：`outbound_tools.rs:63`+`policy.cjs:34-39`；renderer 零调用；回执 Not Run "desktop grant/audit UI"；执行器 `outbound_tools.rs:4` 为进程内 mock |
| 笔记本 digest | P2：仅 `job_steps.rs:55`+`policy.cjs:124`；无桌面前端、无读取路由 |
| 上游导入 | P2：`api.rs:71,116`；仅 `scripts/import-upstream.mjs:263,293`；测试 `tests/upstream-import.test.mjs`；桌面无流程 |
| 作品删除 | P2：`artifacts.rs:70`+`policy.cjs:151`；renderer 零 DELETE 调用（不在六类动词内） |
| 策略/ADR 类 | sharing/sync/animation/comic/pairing 无任何 HTTP 路由（`lib.rs:13-19` 为 `cfg(test)`；各文件首行自述） |

## 阶段 3 缺口清单（按优先级）

### P0（声称交付/verified 但本地不可达或未验）：无

- 前红 P0 已收口：比较 UI（上表）与提示记录（上表）有真实 Electron 回执；T24/T25/T26/digest/upstream/delete 在各自回执中标 Not Run，不属"已交付却不可达"。
- 无新增 P0 发现：所有 verified 票（T01–T13、T21、T29、T33）对应行的路由、桌面入口与测试三方一致。

### P1（可达但缺动词/证据绑定；本地可推进，按序）

1. **G47/G49 复习队列建议动作不可启动**：`LearningGoals.tsx:334-337` 只有跳过/延期；`:44` 已有 `independent_check`/`review_source` 标签，需导航到题目或原文（PI_DEEPTUTOR §2 第 4 条未落实）。
2. **G56 计划式幻灯片桌面创建缺失**：`SlideEditor.tsx:102` 只 `POST /slides`（两页 metric）；`slides.rs:55 /slide-plans` 无 renderer 调用；`ui-slide-plans.mjs` 用 API 预置计划（`planBody`），非真实创建。
3. **G57 排序只改半份状态**：`slides.rs:1419-1430` 重排 outline.pages 但不同步 `outline.plan.pages`（WORKLOG round 10 待产品决定）；删页跨模态场景未自动化。
4. **G09（T30）PDF 像素门禁未过**：`PdfViewer.tsx:12,50`；需 render 完成断言 + 与原件身份的像素对比（R3-I15 open）。
5. **G40 digest-job 无桌面入口且无读取路由**：`job_steps.rs:55`+`policy.cjs:124`；renderer 零调用（审计 P2 #4）。
6. **G02/G61/G64 T30/T31 体验门禁**：`large-workspace.test.mjs` 已过（100 本/1000 源），但窄窗可访问名、焦点返回、多窗口草稿隔离、headless 记录未闭环（R3-I15 open）。
7. **G13 公式/派生值**：无受控证据绑定（与 T24 受限分析重叠，产品范围待定）。

### P2（外部条件 Not Run，含精确缺失条件）

- **A 真实付费模型/授权（T23）**：G03、G12、G16、G17、G22、G24、G26、G27、G28、G29、G30、G31、G35、G36、G45、G48、G50、G52、G66。缺失条件：可调用的真实 provider 凭据与费用、真实素材；本地链已绿，未发真实外发。
- **B 人工标注/盲评（T14/T15/T16）**：G10、G11、G19、G44、G45、G42、G58。缺失条件：持证文档、独立标注人、评分规程与盲评表。
- **C 安装/签名/跨平台（T22/T30/T31）**：G06、G59、G65、G02、G61、G64。缺失条件：Linux/macOS 实机、签名证书、旧安装物升级样本、非环回网络门禁。
- **D 实机/实时语音（T32）**：G63、G67。缺失条件：真实移动设备与网络切换环境、供应商；现有 `mobile-send.test.mjs` 仅为 HTTP 模拟。
- **E 真实 TTS/视频/渲染（T08/T17/T23/T34/T35）**：G51、G53、G54、G55、G68。缺失条件：TTS/视频供应商与成本授权、画面/数学/可读性人工评审。
- **F 隔离/真实传输（T24/T25/T26）**：G38、G39、G60。缺失条件：OS 级隔离与真实对外传输验证（现为受限路由 + 进程内 mock）。
- **G 产品决定**：G04、G05、G07、G14。缺失条件：账号归属、外发边界、远端方向决定（ADR-0001/0002 已备）。

## 未分类

- **GX01**：不是本产品独立功能编号（相邻产品 Gemini Apps Study notebooks），extensions 明确"不计完成率"；仅映射 T18/T19。表中按"已闭环（参考）"处理，不参与产品完成率统计。
- 其余 68 行均已归类；无其他无法分类项。
