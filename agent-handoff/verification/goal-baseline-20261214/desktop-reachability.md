# 桌面端可达性缺口报告（goal-baseline-20261214）

> 2026-12-14 补充：下方矩阵是审计当时的快照。P0「结构比较表」已实现桌面入口（`ComparisonStudio.tsx` + `ArtifactLibrary`「新建比较」+ App 模态）并由 `tests/ui-comparisons.mjs` 在真实 Electron 中验证；P1「测验提示未落库」已修复（`AttemptQuestions.tsx` 先 POST help 再显示，`tests/ui-quizzes.mjs` 断言 `quiz_attempt_help` 前后行数）。剩余 P1/P2 以 WORKLOG 最新记录为准。

- 目标：核对 Rust HTTP 后端的用户可见能力是否真正接入桌面端（React renderer + Electron main），保证用户能从实际界面完成创建 / 编辑 / 保存 / 重开 / 引用 / 导出。
- 代码点：`git rev-parse HEAD` = `64af6e2b023bcd13d70b737462607632f3d2f976`（工作树有未提交改动）。范围：`crates/notebook-core/src`、`apps/desktop/src`、`apps/desktop/electron`。
- 只读审计：未修改任何产品代码 / 测试 / 台账。未运行 cargo、未启动 core/Electron。

## 0. 方法与判定口径

实际执行的检索命令（所有 file:line 均来自这些命令的输出）：

```
grep -rn "\.route(" crates/notebook-core/src --include="*.rs"          # 208 处注册
grep -rn "fn routes" crates/notebook-core/src --include="*.rs"          # 40 个 route set
grep -rn "/api/" apps/desktop/src --include="*.ts" --include="*.tsx"    # 178 行 renderer 调用
grep -rn "/api/" apps/desktop/electron/*.cjs apps/desktop/electron/*.mjs
grep -rni "<capability>" apps/desktop/src                               # 逐能力反查
# 各组件内 const base = /api/... 的动态拼接：逐文件读 request/task.run 行
```

判定口径：

| 判定 | 含义 |
|---|---|
| reachable | renderer 存在调用点（直接字面量，或 `const base` / 回调传参等可验证的间接）；Electron `policy.cjs` 允许该路径 |
| reachable(main) | 只有 Electron 主进程调用，属于用户触发的原生对话框 / 备份流程；renderer 白名单有意不含该路径（`policy.cjs` 注释） |
| backend-only | 后端已注册路由，但 `apps/desktop/src` 与 `apps/desktop/electron` 都没有调用点（"无桌面调用"；policy 是否放行另注） |
| UI-without-backend | UI 动作存在，但没有调用后端的记录 / 落库路由 |
| intentional | 已验证无 HTTP 路由（ADR/策略模块），或有等价 reachable 变体 |

“可验证的间接”只承认两类：组件内 `const base = …` 后拼接（如 `DataTableEditor.tsx:32`），以及父组件通过 props 传入 `path`（如 `StudioSourceCitation` `path` 由各 studio 构造）。没有第三类。

## 1. 后端与桌面面清单

- 后端：208 处 `.route(` 注册、40 个 `routes()` 汇聚点（含 `api.rs` 的 `.merge()`），`docs/contract.md` 逐条描述。领域：sources/library、notebooks、chat/ask/research、artifacts/reports、tables/analysis/interactive、slides/video/podcast/media、quizzes/learning/review、jobs/usage、transfer/backup、connectors/tools/sharing/sync、providers/transformations/egress。
- 桌面：React 侧 178 行 `/api/` 调用（`grep` 计数）分散在 App.tsx 与 40+ 组件；Electron main 另有 20 处调用（导出/导入/备份/调度/通知/文件交接）；`policy.cjs` 183 条规则。

## 2. 可达性矩阵

### 2.1 Sources / library（资料库）

| 能力 | 后端路由 | 桌面入口（file:line） | 判定 |
|---|---|---|---|
| 资料列表 / 过滤 | GET /api/sources | `SourceLibrary.tsx:52,57` | reachable |
| 创建（粘贴 / 网页） | POST /api/sources | `App.tsx:1134` | reachable |
| 编辑标题 / 主题 | PATCH /api/sources/{id} | `App.tsx:1134`（edit 分支） | reachable |
| 关联已有资料到笔记本 | POST /api/sources/{id}/notebooks | `App.tsx:1134`（link 分支，经 `App.tsx:447` 的 library-form） | reachable |
| 解除关联 / 全局删除 | DELETE /api/notebooks/{nb}/sources/{sid}; DELETE /api/sources/{id} | `App.tsx:817`; `App.tsx:451` | reachable |
| 资料详情 / 阅读器 | GET /api/sources/{id}; /cells; /anchors | `App.tsx:1460,1469,1449` | reachable |
| Source Guide | GET/POST /api/sources/{id}/guide | `SourceGuide.tsx:29` | reachable |
| 标签 / 自动分类 | /tags, /tags/classify | `SourceLibrary.tsx:73,84` | reachable |
| 资料洞见列表 / 生成 / 保存为笔记 / 删除 | insights 路由族 | `SourceInsights.tsx:30,77,101,129,137` | reachable |
| 导入向导（文件 / 网页） | POST/GET /api/source-imports | `SourceImports.tsx:49,179`; 文件选择 `file-imports.cjs:93,147` | reachable |
| 抽取交接（core↔main） | GET/POST /api/source-imports/{id}/file | `file-imports.cjs:147` | reachable(main)（renderer 白名单有意排除，见 `docs/contract.md`） |
| 导入设置 | GET/PATCH /api/source-import-settings | `SourceImports.tsx:11,276`; `App.tsx:308` | reachable |
| 网页刷新 | GET/POST /api/sources/{id}/reprocess | `App.tsx:1145,1197` | reachable |
| 语义索引 | POST /api/sources/{id}/embed | `App.tsx:621` | reachable |
| 上游 insights 导入 | POST /api/sources/{id}/imported-insights | 无桌面调用；仅 `scripts/import-upstream.mjs:263` | backend-only（脚本） |
| 来源版本 | GET /api/source-versions/{id} | `StudySession.tsx:65` | reachable |

### 2.2 Notebooks（笔记本）

| 能力 | 后端路由 | 桌面入口 | 判定 |
|---|---|---|---|
| 列表 / 创建 / 编辑 / 归档 / 删除 | /api/notebooks* | `App.tsx:1120,1025,1022` | reachable |
| 工作区聚合 | GET /api/notebooks/{id}/workspace | `App.tsx:365,422` | reachable |
| JSON 导出 | GET /api/notebooks/{id}/export | `App.tsx:676-678` → `main.cjs:280` | reachable（原生保存框） |
| JSON 导入（重开） | POST /api/import | `App.tsx:637-639,769` → `main.cjs:295` | reachable（原生打开框） |
| 删除预览 | GET /api/notebooks/{id}/delete-preview | `App.tsx:1022` | reachable |
| 便携清单 / 复制 / 导入 | portable-manifest / portable-copy / portable-copy/import | `PortableCopyDialog.tsx:43,53,54` | reachable |
| 用量上限 | GET/PATCH /api/notebooks/{id}/usage | `TaskUsage.tsx:83,99` | reachable |
| **结构比较表** | **GET/POST /api/notebooks/{id}/comparisons** | **无；仅 `policy.cjs:129-130`** | **backend-only → P0** |
| 笔记本摘要任务 | POST /api/notebooks/{id}/digest-job | 无；仅 `policy.cjs:124`（且无 digest 读取路由） | backend-only |

### 2.3 Chat / Ask / Research

| 能力 | 后端路由 | 桌面入口 | 判定 |
|---|---|---|---|
| 笔记本对话（流式） | POST /api/chat/stream | `useNotebookTurn.ts:33` | reachable |
| 会话 CRUD | /api/sessions* | `App.tsx:327,1734,828`; `useNotebookTurn.ts:28` | reachable |
| 回答保存为笔记 | POST .../messages/{id}/save-as-note | `NoteDialog.tsx:111` | reachable |
| 消息 / 笔记引用定位 | GET .../citations/{label}/resolve | `App.tsx:543,1617` | reachable |
| 单资料对话（含流式 / 改名 / 删除 / 存笔记） | source chat 路由族 | `SourceChat.tsx:48,59,85,96,105,122,189` | reachable |
| 库检索 / 笔记本检索 | POST /api/search | `LibrarySearch.tsx:52`; `NotebookSearch.tsx:18` | reachable |
| Ask（提交 / 观察 / 引用 / 保存） | /api/search/ask* | `LibraryAsk.tsx:80,100,219,257`; `useAskObservation.ts:20` | reachable |
| Research Run | /api/notebooks/{id}/research-runs; /research-runs/{id}/... | `ResearchInbox.tsx:78,89,95` | reachable |
| Research Report + 候选收件箱 | /research-reports* | `DeepResearch.tsx:83,160,181,256,266-268` | reachable |
| 上游 turns 导入 | POST /api/sessions/{id}/imported-turns | 无桌面调用；仅 `scripts/import-upstream.mjs:293` | backend-only（脚本） |
| 索引重建 | GET/POST /api/search/index | `LibraryIndex.tsx:8,28,58,60` | reachable |
| 非流式对话变体 | POST /api/chat | 无直接调用（流式覆盖同一能力） | intentional（等价 reachable） |

### 2.4 Artifacts / 报告

| 能力 | 后端路由 | 桌面入口 | 判定 |
|---|---|---|---|
| 生成（同步 / 后台）/ 读取 / 改节 / 恢复 | /api/artifacts* | `ArtifactEditor.tsx:57-58,85,105,133`; `ArtifactSchedule.tsx:96` | reachable |
| 导入 Markdown | POST .../artifacts/import-markdown | `ArtifactEditor.tsx:188` | reachable |
| 导出 MD / HTML | GET .../export-markdown, export-html（含 revision 变体） | `ArtifactEditor.tsx:159,174` | reachable |
| 证据 resolve | GET .../evidence/{id}/resolve | `ArtifactEditor.tsx:77` | reachable |
| 历史版本 / 任务回执 | GET /api/artifacts/{id}/revisions/{rev}；jobs/steps | `artifact-library/task-results.ts:61`; `TaskHistory.tsx:27` | reachable |
| 删除作品 | DELETE /api/artifacts/{id} | 无；仅 `policy.cjs:151` | backend-only |

### 2.5 Tables / analysis / interactive

| 能力 | 后端路由 | 桌面入口 | 判定 |
|---|---|---|---|
| 数据表创建 / 读取 / 版本 / 改格 / 恢复 / xlsx | /api/notebooks/{id}/data-tables* | `DataTableEditor.tsx:32,54,70,87,93,116` | reachable |
| 单元格证据回查 | GET .../cells/{row}/{col}/resolve | `DataTableEditor.tsx:144` → `CellEvidence.tsx:22` | reachable |
| **注册分析集 + 重放（T24）** | POST/GET /api/notebooks/{id}/data-table-analyses; GET /api/data-table-analyses/{id}(/replay) | 无；仅 `policy.cjs:44-47` | backend-only → P2/T24 |
| **交互成果预览 / 离线导出（T25）** | interactive-artifacts 路由族 | 无；仅 `policy.cjs:40-43` | backend-only → P2/T25 |

### 2.6 Slides / video / podcast / media

| 能力 | 后端路由 | 桌面入口 | 判定 |
|---|---|---|---|
| 幻灯片生成 / 编辑页与对象 / 删除页 / plan / review / generate / PPTX | slides 路由族 | `SlideEditor.tsx:102,117,145,168,187,198,209,219,281` | reachable |
| 讲解视频（场景生成 / 改 / 审核 / 媒体 / 字幕） | video 路由族 | `SlideEditor.tsx:240,253,267,379,384` | reachable |
| 视频 storyboard 包 | GET /api/videos/{id}/package | 无；仅 `policy.cjs:202`（UI 改用 /media + /subtitles） | backend-only |
| 幻灯片页排序 | PATCH /api/slides/{id}/pages/order | 无（`SlideEditor.tsx` 无该调用） | backend-only → P1 |
| 短视频（创建 / 编辑 / 重排场景 / 渲染 / 媒体 / 引用） | short-videos 路由族 | `ShortVideoStudio.tsx:65,88,108,127,130`; `VideoPreview.tsx:7`; `StoryboardScene.tsx:31` | reachable |
| 电影式视频（创建 / 编辑 / 分镜生成上传审核 / 渲染 / 媒体 / 取消 / 引用） | cinematic-videos 路由族 | `CinematicVideoStudio.tsx:69,81,122,131,140,156,165,169,171,177,186`; `SceneReview.tsx:47` | reachable |
| 播客（创建 / 台词 / speak / voice / 行编辑） | podcasts 路由族 | `PodcastStudio.tsx:64,80,100,146-150,182,200` | reachable |
| 播客播放 / 文字与语音插问 / 暂停 / 恢复 | playback 路由族 | `PodcastPlayer.tsx:62,98,137`; `useEpisodePlayback.ts:99` | reachable |
| 视觉问答（列表 / 生成 / 证据 / 原图） | visual-answers 路由族 | `VisualAnswerStudio.tsx:57,67,99,105,149`; `VisualQuestionForm.tsx:28`; `App.tsx:1352` | reachable |
| 信息图（生成 / 编辑 / 引用 / 前端导出 PNG/SVG） | infographics 路由族 | `InfographicStudio.tsx:50,73,89,95`; `CardEditor.tsx:34` | reachable |

### 2.7 Quizzes / learning / review

| 能力 | 后端路由 | 桌面入口 | 判定 |
|---|---|---|---|
| 测验生成 / 再生成 / 开始 / 读取 / 交卷 | quizzes 路由族 | `QuizStudio.tsx:53,86-87,93,96,110` | reachable |
| **提示 / 看答案事件落库** | POST .../attempts/{id}/help | UI 仅本地展开提示 `AttemptQuestions.tsx:46-51`，无请求；仅 `policy.cjs:56` | **UI-without-backend → P1** |
| 测验反馈引用 | GET .../feedback citations resolve | `QuizStudio.tsx:130` | reachable |
| 学习卡组 / 卡片编辑 / 评分 | learning-decks, learning-cards review-events POST | `StudySession.tsx:43,78,93,107` | reachable |
| 卡片版本历史 / 评分历史读取 | GET /api/learning-cards/{id}/revisions/{revision}; GET review-events | 无；仅 `policy.cjs:32,210` | backend-only → P1（弱） |
| 学习目标 / 修订 / 证据绑定 | learning-objectives 路由族 | `LearningGoals.tsx:127,153,229,246,272` | reachable |
| 复习队列 / skip / defer | review-queue 路由族 | `LearningGoals.tsx:130,199,211` | reachable |
| 学习概览 / 进度 / 章节活动 / 引用 | learning-overviews 路由族 | `LearningOverviewStudio.tsx:91,102,126,187` | reachable |

### 2.8 Jobs / usage

| 能力 | 后端路由 | 桌面入口 | 判定 |
|---|---|---|---|
| 任务中心 / 详情 / 取消 / 重试 / 恢复 | jobs 路由族 | `TaskCenter.tsx:37,42,102,144`; `useStudioTask.tsx:97`; `App.tsx:630,1197-1198` | reachable |
| 事件流 / 步骤 | GET jobs/{id}/events, /steps | `DeepResearch.tsx:90`; `TaskHistory.tsx:27` | reachable |
| 通知列表 / 已读 | jobs/notifications, notification/read | `useJobNotifications.ts:43,89` | reachable |
| 任务用量 / 笔记本用量 | GET jobs/{id}/usage; notebooks/{id}/usage | `TaskUsage.tsx:67,83,142` | reachable |
| 活动态 / 调度暂停恢复 / desktop-claim | jobs/activity, scheduler/*, notifications/desktop-claim | `workspace-backup.cjs:137`; `main.cjs:117,122,38` | reachable(main)（白名单有意排除，`policy.cjs:122-123` 注释） |

### 2.9 Transfer / backup

| 能力 | 后端路由 | 桌面入口 | 判定 |
|---|---|---|---|
| 整库备份 / 恢复 | 无 HTTP（本地文件 + 原生 IPC） | `App.tsx:1221-1222` → preload `backupWorkspace/restoreWorkspace` | reachable |
| 单本导出 / 导入 / 便携复制 | export; import; portable-copy* | 见 2.2 | reachable |

### 2.10 Connectors / tools / sharing / sync

| 能力 | 后端路由 | 桌面入口 | 判定 |
|---|---|---|---|
| 连接器列表 / 新建 / 撤销 / 审计 | connectors 路由族 | `ConnectorsDialog.tsx:32,41,53,61` | reachable |
| 连接器审计单独路由 | GET /api/connectors/{id}/audit | 无直接调用；detail GET 已返回 audit（`ConnectorsDialog.tsx:53`） | reachable（间接） |
| **出站工具授权 / 预览 / 调用 / 审计（T26）** | outbound-tools 路由族 | 无；仅 `policy.cjs:34-39` | backend-only → P2/T26 |
| sharing / sync / animation / comic / pairing | 无 HTTP 路由（已验证） | n/a | intentional（策略 / ADR） |

### 2.11 Providers / settings / misc

| 能力 | 后端路由 | 桌面入口 | 判定 |
|---|---|---|---|
| 模型连接 CRUD / 测试 / 发现 | providers 路由族 | `App.tsx:295,1265,1268,1279,1287` | reachable |
| 凭据解密 | POST /api/credentials/decrypt | `App.tsx:1305` | reachable |
| 模板 CRUD / 预览 / 运行 / 默认提示词 | transformations 路由族 | `TemplateManager.tsx:44,60,98,105,159`; `App.tsx:610` | reachable |
| 出站策略 | GET/PATCH /api/egress-policy | `egress-policy.tsx:82,100` | reachable |
| 健康检查 | GET /api/health | `App.tsx:307` | reachable |
| 全局单条洞见读取 | GET /api/sources/{id}/insights/{insight_id} | 无直接调用；笔记本作用域变体已用（`App.tsx:1703`） | intentional（等价可达） |

### 2.12 六类用户动词覆盖（按能力组）

| 能力组 | 创建 | 编辑 | 保存 | 重开 | 引用 | 导出 |
|---|---|---|---|---|---|---|
| 资料 / 导图阅读 | 有 | 有（标题/主题） | 有 | 有 | 有（anchors/cells/版本） | xlsx（表格）、无来源级导出（按设计） |
| 笔记本 | 有 | 有 | 有 | 有（workspace/导入） | 有 | 有（JSON/portable） |
| 对话 / Ask / Research | 有 | 会话改名 | 存笔记 | 有（GET 回执/工作区） | 有 | Ask 结果无独立导出（存笔记） |
| 作品（report/study guide/FAQ） | 有 | 有 | 有 | 有 | 有 | 有（MD/HTML） |
| 数据表 | 有 | 有（改格/恢复） | 有 | 有 | 有 | 有（xlsx） |
| 分析 / 交互成果（T24/T25） | 无 | 无 | 无 | 无 | 无 | 无 |
| 幻灯片 / 视频 | 有 | 有（**排序缺失**） | 有 | 有 | 有 | 有（PPTX/MP4/VTT） |
| 播客 / 视觉问答 / 信息图 | 有 | 有 | 有 | 有 | 有 | 播客音频（main）、信息图 PNG/SVG |
| 测验 / 学习 | 有 | 有（卡） | 有（draft/submit） | 有 | 有 | 无（按设计） |
| 连接器 / 工具 | 连接器有；**工具无** | 连接器有 | 有 | 有 | 有 | 审计读有 |

## 3. 优先级缺口

### P0 — 已声称交付但用户完全不可达

1. **结构比较表 `/api/notebooks/{id}/comparisons`**
   - 后端：`crates/notebook-core/src/research_reports.rs:98`（GET/POST 同挂载点）；策略：`apps/desktop/electron/policy.cjs:129-130` 放行 renderer。
   - 桌面：`grep -rni "comparisons" apps/desktop/src` 零命中；`grep -rni "compari" apps/desktop/src` 仅命中 infographics 的文案（`rendering.ts:26-40,219-253`，与本能力无关）。
   - 交付声明：`agent-handoff/review/delivery-report-20261214.md:8` 称 "T15 生产比较入口" 已修复；T15 回执 `agent-handoff/verification/gates-20261214/t15/gate-20261214-t15.md` 标题为 "入口 + 独立解包核对"。
   - 测试：只有后端 `tests/comparison.test.mjs`；`ls tests | grep ui-` 无 comparisons UI 用例。
   - 结论：不是 policy 挡住，而是 React 从未发起该请求 → 从实际界面不可达（grep 证明无调用点；若将来新增调用，白名单已就绪）。

### P1 — 已可达但缺少必要动词 / 记录

1. **测验提示 / 看答案没有落库**：`apps/desktop/src/quizzes/AttemptQuestions.tsx:46-51` 仅本地 `hintOpen` 展开 `question.hint`；`grep -rn "help" apps/desktop/src/quizzes apps/desktop/src/QuizStudio.tsx` 零命中；后端 `crates/notebook-core/src/quizzes/routes.rs:30` 与 `policy.cjs:56` 均已就绪。后果与复审 T18 一致：看过提示的作答仍会被判为 independent。
2. **幻灯片页排序缺失**：`crates/notebook-core/src/slides.rs:58` 的 `PATCH /api/slides/{deck_id}/pages/order`（`policy.cjs:191` 的 `pages/{ID}` 顺带放行）在 `apps/desktop/src` 无任何 `pages/order` 调用（grep 零命中）；幻灯片其余编辑/审核/导出均可达。
3. **学习卡历史读取缺失**：`crates/notebook-core/src/learning.rs:23`（`GET /learning-cards/{id}/revisions/{revision}`）与 `crates/notebook-core/src/learning/review_events.rs:31`（GET；`policy.cjs:32,210` 放行）无桌面调用；`StudySession.tsx:107` 只写 `POST review-events`。用户可评分但看不到某个历史版本和历次评分。

### P2 — 规划中 / 有意策略级（逐条已验证）

> 按任务口径核查：下列前三项 **不是** "只存在于 policy/ADR 的模块"，而是有真实后端与测试的功能模块；回执明确写 UI Not Run。因此它们是下一阶段目标的真实待办，只是不属于"已交付却不可达"。

1. **T24 注册分析 / 重放**：`crates/notebook-core/src/data_tables/analysis.rs:42,46,47`；`policy.cjs:44-47`；renderer 零调用；回执 `agent-handoff/verification/gates-20261214/t24/gate-20261214-t24.md`：`status: in_progress`，Not Run 含 "analysis UI"。
2. **T25 交互成果预览 / 离线导出**：`crates/notebook-core/src/interactive.rs:40,44,45`；`policy.cjs:40-43`；renderer 零调用；回执 `gates-20261214/t25/gate-20261214-t25.md`：Not Run 含 "desktop preview panel"。
3. **T26 出站工具授权 / 调用 / 审计**：`crates/notebook-core/src/outbound_tools.rs:63,64,68,69,73`；`policy.cjs:34-39`；renderer 零调用；回执 `gates-20261214/t26/gate-20261214-t26.md`：Not Run 含 "desktop grant/audit UI"；执行器仍是 in-process mock。
4. **笔记本摘要任务**：`crates/notebook-core/src/job_steps.rs:55`；`policy.cjs:124`；renderer 零调用，且没有 digest 读取路由，今天无法形成 UI 闭环（backend-only）。
5. **上游迁移入口**：`crates/notebook-core/src/api.rs:71,116` 的 imported-insights / imported-turns；`policy.cjs:76-77` 放行；仅 `scripts/import-upstream.mjs:263,293` 使用；桌面无上游导入流。
6. **视频 storyboard 包**：`crates/notebook-core/src/video.rs:79`；`policy.cjs:202`；UI 用 verified `/media` + `/subtitles` 替代（`SlideEditor.tsx:379,384`）。
7. **作品删除**：`crates/notebook-core/src/artifacts.rs:70`；`policy.cjs:151`；renderer 零 DELETE artifacts 调用（grep 零命中）；删除不在六类动词内。
8. **已确认有意不可达**：sharing/sync/animation/comic/pairing 策略模块无任何 HTTP 路由（`grep -n "fn routes\|\.route(\|Router" crates/notebook-core/src/{sharing,sync_policy,animation_policy,comic_policy,pairing_policy}.rs` 零命中）；主进程专用路由（jobs/activity、scheduler、desktop-claim、source-imports file handoff）按 `policy.cjs:122-123,42-44` 注释有意排除 renderer。

## 4. 计数与未分类

- 矩阵行判定统计（2.1–2.11 共 82 行）：reachable 65、reachable(main) 2、backend-only 11、UI-without-backend 1、intentional 3（等价/策略）。
- 未能分类：无。所有检索到的后端路由族都能归入上表；两处"路由存在但 renderer 不直接调用"的项（notebook artifacts GET、connectors audit GET）已按 workspace 载荷 / detail 内嵌判定为 reachable（间接）。
- 注意：本报告只证明 "apps/desktop 范围内无调用点"。`api.ts:18-30` 的开发逃生通道（`VITE_CORE_URL`）不构成产品路径，不改变任何判定。
