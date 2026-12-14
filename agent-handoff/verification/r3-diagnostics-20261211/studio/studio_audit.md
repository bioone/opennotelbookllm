# 第三轮 Studio、学习与界面审查

基线：上传 `opennotelbookllm-main(3).zip`，SHA-256 `66ef48d48c44127b765f653cc2b93b466d220cd77f9d569b0bb001e17048c0e0`。产品源码未修改。这里的运行结果只指同目录 probe 回执；用户包内 Windows 运行日志属于提交者证据，主代理另行复验。

## 1. 判断

这版已有实质改进。历史作品恢复现在以当前头作 CAS；历史导出带所见 revision；幻灯片有按笔记本列表与按原 ID 重开；结构化作品即时/预约生成可显式选择资料；视频的缺页、页数、待复核页和文本格式问题能在 TTS 前拦截，合成临时文件用 Drop 守卫清理；后端单场重建改为按稳定 page_id 找到原页。

当前值得继续完善的是跨模态、跨页面与跨学习活动的完整性。最具体的三处剩余问题是：前端仍按位置映射旧场景；页面数字变化后旧旁白/字幕/音频可继续配新画面与依据；混合上传音频和自动 TTS 时，上传音频校验晚于部分收费步骤。这些问题不能用“全部 R2 verified”替代逐场景验收。

本子任务已运行 1 个生产 UI selector 提取执行、3 个真实 Rust HTTP 状态探针及 1 个真实模型请求捕获。它们使用临时数据库和环回模型，不调用外部服务；没有把它们表述为完整 Electron、真实语音听感或成品 MP4 播放测试。`studio-probe-results.json` 与 `studio-coverage-results.json` 是结构化回执；完整提示为 `studio-coverage-prompt.json`。运行的核心来自主代理对本版源码的编译。

## 2. R2 修复复核

| 旧任务 | 已实现的变化 | 本轮判断 | 证据 |
|---|---|---|---|
| R2-T16 历史恢复 | `ArtifactEditor.restore` 传 `artifact.current_revision_id`，服务端追加修订并校验 CAS；冲突后读回，第二次明确点按才重试。 | 原缺陷源码已修；运行结论以主代理 UI 回执为准。 | `apps/desktop/src/ArtifactEditor.tsx:123–150`；`artifacts.rs:1244–1328` |
| R2-T17 历史导出 | 两个下载都走 `/revisions/{revision_id}/export-*`；后端按 artifact_id 与 revision_id 同时读取。 | 原缺陷源码已修；保留现行无参接口兼容。 | `ArtifactEditor.tsx:151–185`；`artifacts.rs:443–497,1332–1359,1467–1490` |
| R2-T18 重开幻灯片 | 笔记本 slides 列表、workspace 卡片、`deckId` 初始加载，读回既有 video_id。 | 原“没有重开入口”已修；删页后旁白/场景映射仍部分未完成。 | `App.tsx:945–950,1091–1094`；`slides.rs:35–47,594–708`；`SlideEditor.tsx:60–90` |
| R2-T19 TTS 前预检 | `checked_pages` 和所有 `check_line` 先于 TTS；`StagedNarration` 在失败和成功时清理；发布前比较页面快照。 | 原 missing deck/count/needs_review/invalid line 与临时文件问题已修；调用者提供的音频 key/字节仍未预检。 | `video.rs:1744–1774,1913–2000`；`tests/video.test.mjs:943–1029` |
| R2-T20 单场依据 | 目标场按存储 page_id 查当前页；目标 slide_text 与 audit 同代；非目标旧 audit 保留；删除页拒绝按新位置重绑。 | 原文本/审计错代已修；字幕、旁白、音频的一致性与前端映射仍有残留。 | `video.rs:2003–2112`；`tests/video.test.mjs:1031–1092` |
| R2-T21 显式范围 | UI 共用来源选择器，空选禁生成；预约签名含排序后的 source_ids；后台 pin 验证来源/模板/模型。 | 原“全本过大而无法缩小”流程缺口已修；不代表长文生成覆盖已完成。 | `ArtifactEditor.tsx:80–86,216–228`；`ArtifactSchedule.tsx:60–99`；`artifacts/schedule.rs:25–114` |
| R2-T26 渲染稳定性 | 消息引文回调保持稳定身份，RichMarkdown 相关渲染修复与 UI 稳定性测试新增。 | 认可代码变化，验收仍 open。主代理实跑在 Linux headless 的 rAF p95=1017ms 失败；后续 DOM/点击检查尚未执行，不能直接推定全部交互失败。 | `App.tsx:543–556`；`tests/ui-render-stability.mjs`；`ui_gate_triage.json` |

## 3. 确切残留

### STUDIO-01：删页后界面把旧位置上的场景当成当前页

**触发**：A/B 两页生成视频，删除 A，B 从 position=2 变为 position=1。关闭并重开，或留在当前界面继续操作。

`SlideEditor.tsx:79–82` 用 `scene.position === page.position` 回填旁白；`152–157` 删除页只替换 deck、不调整 lines；`215–225` 依位置显示旁白、片段哈希及依据；`171–175` 的重建路由也使用当前页位置。后端已经把原 scene 2 绑定 B，因此界面会向 scene 1（已删除 A）发送重建并收到 409，B 对应 scene 2 却没有正确入口。即使未发送，展示的旁白和“这一场的依据”也可能属于 A。

**证据**：`probe-studio.mjs` 从生产 TSX 中提取实际 reopen selector 执行（不是手写另一份 mapper），P01 使用 B→1、旧 A→1/B→2 输入，返回 A narration。完整 HTTP 和 Electron 覆盖由相应回执分别注明。

P04 随后在真实核心创建两页、生成视频、删除 A，确认 UI 位置路由 `scenes/1` 返回 409，按 B 的稳定 page_id 找到 `scenes/2` 则重建成功。这证明后端 page_id 修复有效，仍需把界面路由补齐。

**修复**：旁白编辑草稿以 page_id 为键；视频场景以 scene_id 或稳定旧 scene position 为操作身份；通过 `scene.page.id` 匹配页。删除页保留历史视频的旧页面身份并标“源页已删除”，不把它挂到别的页面。当前仅一页不能创建新两页视频时在按钮旁说明；仍允许按原 scene 身份查看/重建保留页，或显式开始新成片。不要在前端用重生成覆盖已有作品来规避。

### STUDIO-02：页数据从 42 变为 99 后，旧旁白仍可配上新依据

**触发**：原第一页为 42 mM，旁白/字幕为 42。来源表更新为 99，用户点击“按最新数值重写这一页”，再按原旁白重建。

`video.rs:2059–2081` 使用请求的旧 narration/subtitle，但取当前 target_page 的 slide_text 与 evidence；旁白字符串未改时 `NarrationInput::Keep` 保留旧音频。画面与依据为 99，字幕/旁白仍为 42，page.review_state 显示 ready。`tests/video.test.mjs:1061–1068` 新测试恰好复用了原 narration/subtitle，只断言画面和 evidence 是 99，故现有绿灯没有覆盖这一事实冲突。

**边界**：本轮环回 TTS 是可解码音频夹具，不能说已经听到真实模型读错数字；能确认的是旧文本仍为 42、依据为 99，以及旧音频字节可以继续复用。完整语义正确性仍需评测。

P03 实测 `slide_text` 和 `evidence` 为 99，旁白与字幕为 42，页面状态为 ready；目标音频重建前后 SHA-256 均为 `643f8a8dc8bd9c19225afffad2becfec5426180b3749cb208abdf1a6c8354efc`。来源值变化通过隔离数据库夹具触发，采用来源与重建均走生产接口。

**修复**：将页哈希、旁白文本哈希、字幕哈希、音频哈希与审阅状态组成同一 SceneRevision；页面依据变化必须使旧旁白审核失效。最先对数字和单位做确定性比对，发现 42/99 冲突阻止“已核对”发布；更一般的语义判断另列模型评测。内容保持一致且来源未变时才可复用音频。修一场保持其他场景原样，并保留旧成片直到新版本完整可用。

**与产品对标的边界**：修改后重新核证是我们的增强目标，不宣称 Google 已保证幻灯片每次修改都会重新考虑全部 sources。

### STUDIO-03：已传入音频缺失时，仍可能先发部分 TTS

**触发**：两场 `speak=true`，第一场需要合成，第二场传一个格式合法但不存在的 `narration_audio` key。

`create_video` 预检只看页面和 narration/subtitle（1937–1947），在 1962 行直接跳过带 key 的场景。第一场会在 1965 行调用 TTS。key 格式、文件存在、大小、链接以及解码等验证要到 `publish → plan_scenes → staged_narration` 才发生（406–430、1821–1823），于是无效请求先产生一次可避免的外部调用后才失败。

P02 实测在返回“旁白音频副本不可用”的 HTTP 400 前，环回 `/audio/speech` 已被调用 1 次；未发生真实收费。

**修复**：先规范化所有 SceneInput，预读并验证所有调用者提供的音频，记录字节摘要与解码时长，再开始任何 TTS。后续步骤消费冻结字节或重新校验摘要，避免预检与使用间发生文件变化。保留现有 RAII 清理，不删除用户原有上传文件。验收需要混合“上传音频 + 自动 TTS”负例。

## 4. 不能按“已连接”理解为已完成的功能深度

### 长资料生成目前是固定采样

`studio_evidence.rs:64–67` 设置每来源最多 6 候选、最多 24 摘录、每摘录最多 500 字符；143–177 行读取前 5 块和最后一块，248–257 行截取各块前缀。传入的学习重点/出题目标不参与这一步的候选检索。因此中部章节可能根本不进入模型请求。这适用于共用该层的 Quiz、学习概览和导图，不能用普通 Chat 的修复推导这些模块已完成全文覆盖。

P05 已捕获实际模型请求：通过生产 `/api/sources` 导入 20 个已解析页，每页一个 chunk，只有第 10 页包含 731 kPa；窗口设为 131072，focus 明确要求讲解第 10 章。实际提供的页为 **1、20、2、3、4、5**，731 与中段唯一标识均未进入 messages，概览仍可成功创建。此项是已证实的能力边界，列为产品增强；不声称真实模型会生成何种答案，也不声称已验证 PDF 提取器。来源生成的短视频和电影分镜也调用同一层（`video/shorts/generation.rs:185–237`、`video/cinematic/storyboard.rs:133–159`）。

其优点也应保留：每份来源在首轮有预算份额；来源 membership/revision/version/hash 组成 stamp；生成引文必须在实际发送摘录中唯一匹配；落库前重新核对来源和 chunk。改造应替换“选什么证据”的策略，而保留“怎样验证送出的证据”的合同。

建议新增任务目标驱动的 ContextPlan：事实问答优先相关召回，学习概览先取目录/章节覆盖，论文比较强制每篇方法/结果/局限等角色覆盖，预算不够时明确部分覆盖；再把每个模块实际发送的证据范围持久化。首/中/尾固定 gold 是最低验收，不直接用模型“看起来总结完整”当覆盖证据。

### 当前幻灯片生成范围很窄

`slides.rs:568–590` 的大纲固定为一张 metric 页、一张备注页；它从带单位表格选数据。已有逐页编辑、删除、来源数值复核、PPTX 出口和视频衔接值得保留，但这尚不能代表“任意论文→完整演示文稿”。后续应加入内容大纲、用户审核、有限布局类型和逐页证据，复用已有 page_id/hash/objects。首先支持 5–8 页讲解型 deck，而不是直接生成任意网页式页面。

### 播客仍以用户简报为主要输入

`podcast.rs:247–291` 用 briefing 生成提纲；539 行限定最多 6 句、每句 180 字。它确实会在 evidence_corpus 中取笔记本资料来校验摘录，但这些资料没有作为同等完整的生成上下文进入脚本请求。需要明确区分“依据简报生成短台词”与“多来源长音频概览”。后续应冻结资料范围→内容计划→分段台词和证据→用户审阅→分段 TTS→拼接，并按台词哈希局部重生成。

### 现有学习概览已经能连接活动

不能把学习概览说成只有静态文字。`learning_overviews/store.rs:18–35` 已保存章节进度、当前章节、活动关联；`ChapterActivities.tsx` 已可添加已有导图/卡片/测验或新建；`EmbeddedActivity.tsx` 直接复用三个现有编辑器。下一步的差距是目标和评估如何驱动进度，而不是重新开发一份活动容器。

### 表格、导图和两条视频路径已有独立能力

`DataTableEditor.tsx` 已支持单元格编辑、历史版只读、恢复时以当前头作 CAS、所见修订的 XLSX 导出和返回选中格；`CellEvidence.tsx` 会区分当前原单元格与生成时快照。当前创建器是把 Excel 中同宽的矩形区域按行拼接，不能表述为任意 PDF/论文自动提取结构表格。新增派生列或文本抽取时必须保持“来源原值、原表空值、人工修订、派生值”的区别，不破坏既有证据。

`MindMapStudio.tsx` 已有节点改名、引用解析和将节点主题送入对话草稿；画布支持折叠、缩放和 PNG 导出。下一步可以增加节点与学习目标的链接、局部分支修订和覆盖提示。它已经不是一张静态示意图。

`ShortVideoStudio.tsx` 已可选择 2–4 幕、重排、修改旁白/字幕、保存分镜、渲染并区分旧成片版本；`CinematicVideoStudio.tsx` 已有生成/上传镜头、逐幕批准、任务回执、取消和远端结果 uncertain 的提示。后续统一媒体审阅视图应复用这些组件和回执，不重新假设“尚无镜头审批或版本提示”。这些源码路径不等同于本轮对真实视频模型质量或播放效果的完整验收。

## 5. 借鉴 DeepTutor 的 Rust 学习层

参考固定版本 `9fb92e0e84b9c5bebf684438964a3750c2a4ec5d`：

- [掌握策略](https://github.com/HKUDS/DeepTutor/blob/9fb92e0e84b9c5bebf684438964a3750c2a4ec5d/deeptutor/learning/policy.py)：区分独立完成、提示练习、自评和评估。
- [学习服务](https://github.com/HKUDS/DeepTutor/blob/9fb92e0e84b9c5bebf684438964a3750c2a4ec5d/deeptutor/learning/service.py)：由服务记录证据并计算状态。
- [复习安排](https://github.com/HKUDS/DeepTutor/blob/9fb92e0e84b9c5bebf684438964a3750c2a4ec5d/deeptutor/learning/scheduler.py)：学习证据与调度分离，可替换规则。
- [分块教材](https://github.com/HKUDS/DeepTutor/blob/9fb92e0e84b9c5bebf684438964a3750c2a4ec5d/deeptutor/book/compiler.py)：章节/块状态和部分完成。不是所有任务自动断点续跑，也不是每个模块都有同等引用保证。

### 可以直接复用的本地数据

`quiz_revisions(quiz_id, revision)` 与 `quiz_attempts` 已有原始 answers_json、result_json、草稿、提交状态、版本 CAS；一次提交的反馈可以逐题引用。`learning_cards` 有修订，`learner_state` 是人工 new/review/known。`learning_overview_progress` 是阅读/活动进度。这三种数据应保留各自含义。

建议最小新增：

1. `learning_objectives`：目标文本、类型、notebook_id、来源版本和可选 overview/chapter 关系，带 revision/CAS。
2. `objective_evidence`：引用现有 attempt_id + quiz_revision + question_id，保存 independent / hints_used / evidence_status / policy_version。旧作答缺少提示记录时使用 unknown，不能默认独立。
3. `objective_assessments`：对已有证据生成的评估回执；记录规则/模型版本，不覆盖原答案。人工“我会了”单独存来源。
4. `review_tasks`：due_at、objective_id、basis_event_id、规则版本、完成/跳过记录。首版用解释明确的确定性策略，避免把分数表述成校准的掌握概率。

Rust 可采用以下接口，作为新增领域模块而不增加另一套工作流数据库：

```rust
enum Independence { Independent, Assisted, Unknown }
struct AttemptEvidenceRef {
    attempt_id: String,
    quiz_revision: i64,
    question_id: String,
    independence: Independence,
}
struct LearningDecision {
    assessed_status: AssessedStatus,
    learner_override: Option<LearnerClaim>,
    next_action: NextLearningAction,
    policy_version: String,
}
trait LearningPolicy {
    fn decide(&self, objective: &ObjectiveSnapshot,
              evidence: &[LearningEvidence], now: Timestamp) -> LearningDecision;
}
```

模型用于解释、提出问题、给语义反馈；资料事实仍来自原件/证据，成绩来自原始作答和明确评估。生成器可以输出候选路线，但用户确认才写学习目标；更改路线不覆盖历史成绩。复习调度可以离线运行，跨模型切换不应改写之前的作答。

## 6. 页面级具体改造

| 页面/区域 | 当前已有 | 下一步布局与交互 | 接口与验收 |
|---|---|---|---|
| Notebook 工作区 | Sources/Chat/Studio 三栏，右栏已有多个独立成果列表。 | Studio 提供“全部/研究/学习/媒体”筛选、统一标题/更新时间/状态/来源摘要，保留现有专用编辑器；不要先迁移所有表。 | 只读 ArtifactSummary 聚合现有 IDs，点击后仍路由原 API；跨本过滤与关闭重开不创建副本。 |
| 资料阅读 | 原文阅读与引文弹窗已存在。 | 研究模式默认显示原文与引用；学习模式显示当前目标和相关原文。引用返回保存阅读位置和未发送草稿。 | 复用 citation resolver，来源变化显示历史快照；不把“有编号”当已核证。 |
| ArtifactEditor | 来源选择、历史、恢复、指定版本导出已补上。 | 生成区只显示一处共享来源范围；预约作为同一范围下的时间选项。历史版标题明确“正在查看R1，当前头R3”。 | 指定 revision 的所有读/下载一致；409 不静默覆盖；刷新后需明确再执行。 |
| 数据表 | 同宽来源区域拼接、逐格证据、人工修订、历史/恢复和所见版 XLSX。 | 工作表选择和范围预览放在创建步骤；编辑区保留来源/空值/人工/派生标识，右侧证据检查。 | 修改后生成新 revision；历史导出不受新头影响；返回原表后仍选中原格。文本/PDF 抽取作为另一步待审核候选。 |
| 思维导图 | 树形画布、缩放/折叠、节点改名、引文、PNG。 | 节点检查器增加学习目标和覆盖范围，局部分支修改展示受影响证据。 | 缩放/折叠及引用返回不丢视图；改名 CAS 保留；生成覆盖用实际 prompt 而非截图验收。 |
| 幻灯片编辑 | 列表/重开、页编辑/删除、PPTX 导出。 | 左侧稳定页 ID 缩略图，中间页面，右侧对象/证据；旁白轨道按页 ID 连接，已删页场景单列历史。 | STUDIO-01/02；新增 deck 大纲审核，不把固定两页称完整演示。 |
| 叙述视频 | TTS、字幕、时长/字节核验、成片下载。 | 分开显示“页面审阅”“旁白审阅”“成片版本”；只有三者一致才显示已核对。 | 42→99 修改必须同时检查画面、字幕、旁白和音频依据；上传/合成混合输入先全量预检。 |
| 短视频/电影视频 | 短视频幕选择与排序、分镜版本；电影镜头生成/上传、批准、回执、取消和 uncertain。 | 在统一媒体列表区分分镜版本、可用镜头和成片；继续保留逐幕审阅与旧成片入口。 | 重排按 scene ID 保持证据；改稿不复用过期批准；远端确认失败不能自动重发付费生成。 |
| 播客 | 提纲、短脚本、确认合成、播放器及插问路径。 | 选择来源→可编辑分段大纲→角色台词与证据→确认合成；逐段显示可复用/需重做状态。 | source version + script hash + voice/config hash；一次改动不强制重做未变段。 |
| Quiz | 多题型、提示、引用、草稿/提交/反馈。 | 增加“练习/独立检验”显式模式，提示点击记录在作答草稿里；提交后显示本题对应学习目标。 | 复用 quiz_attempts；旧记录 independence=unknown，答案键不进入未提交 API/活动日志。 |
| 学习概览 | 章节进度、活动推荐、加入/新建/内嵌三类活动。 | 每章可选择目标，显示“阅读完成”和“已评估能力”两个状态；活动更换不删除旧作答。 | overview progress 不直接写 assessed mastery；关联目标在同一 notebook、revision 可追踪。 |
| 卡片 | 手工三卡、修订、当前位置、人工熟练度。 | 增加自动生成并审核、翻面和复习队列；人工 known 保持自评标签。 | 对复习事件幂等，跳过不当完成，重启不丢到期项；日历提醒以后再做。 |
| 任务中心 | 已有持久任务、通知、预约与部分结果链接。 | 所有长生成任务显示阶段、取消状态、已完成产物入口；关闭编辑器后可从任务返回同一成果。 | 共用已有 jobs/events 与 artifact ID；未知远端结果不自动重付费重试。 |

## 7. 开发顺序

先完成三个确定性问题和跨入口回归，再做 Studio ContextPlan、内容规划和任务贯通，随后在已有 Quiz/概览上增加学习目标与复习。源码中五个 crate、React 页面和 Electron 壳均可保留；没有理由为这些功能引入全套 Python/Next 后端。Manim 等专门渲染器只有在对应能力被明确纳入范围时，才作为可选受约束 worker 评估。

整个产品质量仍需要真实材料、真实模型与平台成品验证。界面、契约和持久化用例能证明执行链；论文内容、教学题目、视听表达和学习收益需要另外的数据和评审。

## 8. 主代理 UI 失败日志的边界

这里只阅读日志与对应断言，没有额外重跑。`ui-render-stability` 已得到引文、`document.hidden=false`，在动画帧 p95=1017ms 的门槛处失败。其后跨轮询 DOM 身份、普通点击、三个宽度命中均未执行。Linux harness 将 `window.show` 替换为空函数，窗口初始 `show:false`，是需要对照的环境因素；不能仅凭这个因素就将失败改成通过，也不能将帧率失败当成已证明引文节点再次卸载。测试的 `not_checked=[]` 没有记录提前退出的后半段，需要改进回执准确性。

`ui-document-import` 在“短柱状图 A 的蓝色像素”断言读到白色 `[255,255,255,255]`。此前两个原件的独立 source_id、同样的抽取文字已经通过。等待“绘制完成”的条件只有中心像素 alpha=255，白底填充即可满足；它并未等待 `PdfViewer.tsx:193–200` 的 renderTask 完成状态。因此**等待条件不足是确定的，实际失败究竟是采样抢跑还是 PDF 绘制故障尚未证实**。保持 gate open，补与 source/hash/page/zoom 绑定的明确成功状态并捕获失败图/错误；保留蓝色柱形断言，不降低它。后续缩放/锚点等断言仍是未检查。

对应结构化说明在 `ui_gate_triage.json`。根因厘清前不把这一轮日志写成“所有导入失败”“原件仍被合并”或“已恢复全面 UI 稳定性”。
