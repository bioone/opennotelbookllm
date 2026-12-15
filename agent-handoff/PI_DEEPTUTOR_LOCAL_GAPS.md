# 对照本地 DeepTutor 1.7.7，Open Notebook Rust 还要完成什么

2026-12-14 · 供 Pi Agent 执行 · 主项目 `64af6e2` · [主复审与性能数据](PI_REVIEW_64AF6E2.md) · [R3 原票](review/development_backlog.json) · [验收手册](PI_AGENT_GUIDE.md)

> 2026-12-15 范围更新。以 [个人桌面版范围](STATE.json) 为准。下表仍保留历史编号，范围外条目不安排开发，也不计入发布缺口。

**下一版要解决一个用户问题。** 我拿两篇论文和一张表，能否复查差异、写成带依据的成果、从错题回到原文，明天重开后接着做。当前已有导入、检索、研究、成果、学习和任务管理。断点集中在跨步骤的证据、修订、用量和恢复。先把这条路径做完整。

**本地参考已核实。** 指定目录为 `E:\electron\notebook\DeepTutor-main\DeepTutor-main`，[版本文件](../../DeepTutor-main/DeepTutor-main/deeptutor/__version__.py#L9)声明 1.7.7，目录未带 Git 历史。复审前面引用的候选选取、书籍引擎、引文管理、学习证据、两份掌握度测试及笔记服务共 7 个文件，与 [GitHub 固定提交](https://github.com/HKUDS/DeepTutor/commit/1961fbe95a16f03c9e0b79834c4b9344454e42a0)去除行尾差异和末尾空白后逐一相同。这只证明抽查文件一致。下文直接引用本地源码、Web 入口和用例。未运行 DeepTutor 或 Python 版 Open Notebook。参考做法都要用本项目的 Rust、SQLite 和 Electron 验证。

<a id="red"></a>

## 1. 先处理已有证据的失败

主复审 [7 组场景](PI_REVIEW_64AF6E2.md#run)有 11 条断言。本轮从本地 DeepTutor 的[练习回归](../../DeepTutor-main/DeepTutor-main/tests/api/test_practice.py#L80)、[题目状态](../../DeepTutor-main/DeepTutor-main/tests/book/test_progress.py#L66)和[掌握度维护](../../DeepTutor-main/DeepTutor-main/deeptutor/learning/tests/test_mastery_state_integrity.py#L392)提炼了另外 6 条断言。两组共 **17 条，5 条对照通过、12 条建议契约未满足**。不等同于 12 个独立根因。现有正式套件的结果另计。

| 新实测 | 原因和影响 | 修复后的验收 |
|---|---|---|
| 新建一个无作答目标，隔 45 ms 连读队列三次，得到 3 个不同到期时间，`review_decisions` 行数为 1、2、3 | [无事件时取当前时间](../crates/notebook-core/src/learning/policy.rs#L37)，[读取时比较到期时间并写入](../crates/notebook-core/src/learning/review_queue.rs#L110)。刷新会改变记录 | 空目标用创建或修订时间作稳定锚点。重复 100 次、重启、两个窗口读取，同一依据和策略的决策行数不增加。允许首次物化或完全只读 |
| 传昨天的正毫秒时间戳，延期请求成功，未来时间也成功 | [延期入口](../crates/notebook-core/src/learning/review_queue.rs#L205)只排除非正数。历史最大延期时间还会压过后续较短的选择 | 用服务端当前时间检查。过去或等于当前时间返回可解释的输入错误，不新增动作。明确允许改期时以后一次有效操作为准。测本地午夜及夏令时 |
| 窗口 A 读卡片 r1，窗口 B 改答案到 r2，A 带 `card_revision=1` 延迟提交，事件被写到 r2，事件数从 1 变 2 | [评分入口](../crates/notebook-core/src/learning/review_events.rs#L82)只取当前修订。这是对旧入口新增的防并发契约，当前桌面也未发送该字段 | 提交所见版本，事务内比较。过期返回 409，展示刷新操作，r2 状态不变。同键同版本同内容重试返回原事件，同键改内容报冲突 |

**另一个产品决定**　修改答案后 `mastery` 仍为 `known`，原评分事件继续指向 r1。建议把“上一版自评记住”和“本版待复习”分开显示。用户若只改错别字，可显式确认沿用。不要把历史自评直接计入新版本独立掌握。

### 本机复现

从[主复审第 2 节](PI_REVIEW_64AF6E2.md#run)完成环境检查与构建后，在产品目录执行。以下命令会跑完两组再汇总，基线预期两个退出码都为 1。新版本需检查具体失败原因，尤其是输入契约变更。

```powershell
$folder = 'agent-handoff/verification/review-64af6e2-20261214'
node "$folder/observe.mjs" --check
$mainExit = $LASTEXITCODE
node "$folder/learning-invariants.mjs" --check
$learningExit = $LASTEXITCODE
Write-Output "主复审 $mainExit  学习补充 $learningExit"
if (($mainExit -ne 0) -or ($learningExit -ne 0)) { throw '仍有未满足的断言或执行异常，按场景核对' }
```

[补充脚本](verification/review-64af6e2-20261214/learning-invariants.mjs)只通过生产 HTTP 写入临时库，用只读 SQLite 连接核对决策行数。[本次观察值](verification/review-64af6e2-20261214/learning-observed.json)保留了 3 个问题和未来延期、相同提交幂等、历史版本保留这 3 个成功对照。正式修复时把对应测试移入 [review-queue](../tests/review-queue.test.mjs) 与 [learning-flashcards](../tests/learning-flashcards.test.mjs)，加入同一时钟、重开和旧库样本。

<a id="route"></a>

## 2. 按用户能完成的操作推进

阶段描述的是建议的交付顺序。沿用 R3 的 35 张票和依赖，新增体验先记录为建议，不把它们自动写成原票的硬性要求。每次交付至少带用户入口、成功样本、故障样本、历史兼容和可追溯回执。

### 第一批　优先修正会让用户做出错误判断的行为

1. **T17、T20 与 T13/T29** 先保住用户选择和预算。解绑后的正文不进入新请求，未实际送出的引句不成为有效证据。零限额下所有计量生成入口均不派发。并发只消费一个剩余额度。包括直接 HTTP、桌面、重试和恢复。
2. **T14/T15** 完成真实的比较入口。选择两份材料，指标按条件分组，核对原值、换算、手工值、冲突和缺项。用户点击表格能回到指定版本的原文或单元格。导出后用独立工具检查同样的结果。保留 T14 人工标注门槛。
3. **T16** 证据不实的幻灯片不能标为已审。编辑、批准和导出绑定具体修订。新计划从桌面创建，旧计划继续可读。按 [DeepTutor 笔记修改冲突测试](../../DeepTutor-main/DeepTutor-main/tests/notes/test_block_pages.py#L57)的思路设计 A/B 窗口竞争。
4. **T18–T20** 先修本页三项及主复审中的目标 ID、提示记录和失效依据，再让用户在“到期复习”旁直接开始相应题目或返回原文。目前[队列行](../apps/desktop/src/LearningGoals.tsx#L320)能展示状态与原因，主要操作为跳过、延期，仍需把建议落实为可启动的复习。
5. **T03/T21/T22/T23 相关数据路径** 明示单本复制与整库恢复的范围。个人历史默认如何处理需产品确认。每类对象都有包含或省略说明，用户不能到换机后才发现缺失。

### 第二批　用同一份原文串起阅读、研究和学习

| 用户需要做什么 | 当前落点与应补能力 | 本地参考和最小验收 |
|---|---|---|
| 导入百页材料后立即开始读，知道哪些内容能搜 | [向量索引面板](../apps/desktop/src/LibraryIndex.tsx#L52)已有重建、取消和失败信息。补词法索引状态、逐源阶段、失败原因和可复用检查点，区分已读、可搜、完全就绪 | [索引运行记录](../../DeepTutor-main/DeepTutor-main/deeptutor/knowledge/indexing_run.py#L342)与[中断测试](../../DeepTutor-main/DeepTutor-main/tests/knowledge/test_indexing_run.py#L96)。导入中断、重启、替换一份原件、换嵌入模型，验证可复用解析仅用于相同原件和解析配置。中断候选不能覆盖旧可用索引 |
| 指着“图 2b”和表下注释问问题 | [PDF 定位](../crates/notebook-core/src/anchors.rs#L213)和[EPUB 阅读器](../apps/desktop/src/EpubReader.tsx#L54)继续复用。补跨文件同名图、图组、原页区域、表头单位脚注、图文冲突和缺图提示 | [原页处理](../../DeepTutor-main/DeepTutor-main/deeptutor/services/rag/source_visuals.py#L66)和[图证据测试](../../DeepTutor-main/DeepTutor-main/tests/services/rag/test_source_visual_grounding.py#L113)。两个文件均有图 2，选 B 只能回 B。原件变化不得替换为同名图。多面板只看局部不够时显示整页 |
| 从 PDF、EPUB 或音视频选一段，保存笔记、提问、出题 | 复用 [笔记来源](../crates/notebook-core/src/note_origins.rs)、[版本片段](../apps/desktop/src/VersionPassage.tsx)和资料会话。补统一的选段操作，保存原句、来源版本、页/章节/时间区间，以及由此生成的笔记或题目 | [阅读采集实现](../../DeepTutor-main/DeepTutor-main/deeptutor/reading/knowledge_capture.py#L31)、[引用保留](../../DeepTutor-main/DeepTutor-main/tests/reading/test_knowledge_capture.py#L16)、[选区测试](../../DeepTutor-main/DeepTutor-main/web/tests/reading-selection.test.ts#L20)。缩放、滚动、关窗、换本后回跳，不能串会话。缺可靠时间码时降级到转写片段 |
| 用同一条已核实结论生成笔记、图表、报告、幻灯片或播客 | 从 [成果库](../apps/desktop/src/ArtifactLibrary.tsx)打开来源和依赖。补“用这条证据继续制作”、依赖修订、局部过期、只重做受影响单元 | [单块重生成](../../DeepTutor-main/DeepTutor-main/deeptutor/book/engine.py#L1758)、[提案按 ID 合并](../../DeepTutor-main/DeepTutor-main/tests/notes/test_block_pages.py#L72)、[台词引用](../../DeepTutor-main/DeepTutor-main/tests/capabilities/test_audio_overview.py#L61)。编辑一个结论后旧版仍可打开，未受影响的页、旁白和音频保持原身份及内容 |
| 做错题后看到错因、原文和下一次练习 | [测验](../apps/desktop/src/QuizStudio.tsx)、[目标](../apps/desktop/src/LearningGoals.tsx)、[学习卡](../apps/desktop/src/StudySession.tsx)已有分立能力。补题库、错题收集、重试、复习理由和到期直达，分开记原答、复答、提示与自评 | [练习首页](../../DeepTutor-main/DeepTutor-main/web/components/learning/practice/PracticePage.tsx#L20)、[练习接口测试](../../DeepTutor-main/DeepTutor-main/tests/api/test_practice.py#L56)、[本地日界线](../../DeepTutor-main/DeepTutor-main/deeptutor/services/practice/scheduler.py#L17)。一次错误仅收一次，两窗口只推进一次，未判分题不算错，错题不能靠点“熟练”变正确 |
| 选择“继续学习”回到上次章节和薄弱目标 | [学习概览](../apps/desktop/src/LearningOverviewStudio.tsx)连接学习目标、章节和练习。增加最近位置、章节依据、先修关系、薄弱项、下一步。阅读完成与独立通过各自计数 | [目标依赖](../../DeepTutor-main/DeepTutor-main/deeptutor/learning/objective_relations.py#L72)、[修订差异](../../DeepTutor-main/DeepTutor-main/deeptutor/learning/outline_revision.py#L33)、[章节进度](../../DeepTutor-main/DeepTutor-main/tests/book/test_progress.py#L27)。拒绝自依赖、循环、悬空来源。换序后记录随稳定 ID，重写单个目标只使相关证据过期 |
| 长任务断开后知道有没有产生结果、花了多少 | [任务中心](../apps/desktop/src/TaskCenter.tsx)与[用量](../apps/desktop/src/TaskUsage.tsx)已存在。对每个生成入口核对“接收请求、派发、预留、发布、返回原成果”的行为，特别是出卡和重新生成 | [持久交互服务](../../DeepTutor-main/DeepTutor-main/deeptutor/app/service.py#L281)、[丢失回执重放](../../DeepTutor-main/DeepTutor-main/tests/app/test_turn_application_service.py#L476)、[跨工作区迟到消息](../../DeepTutor-main/DeepTutor-main/web/tests/task-board-scope.spec.tsx#L57)。断开订阅与取消分开，恢复后不重复计量，切本后迟到响应不覆盖当前页面 |

### 第三批　把单次生成变成可持续使用的工作区

以下是对照后的扩展建议，先用本地样本做小范围验证。与本轮 R3 原目标没有直接对应的项，保留为后续产品选择。

- **持续更新的专题讲义**。沿用概览、报告修订和章节 ID，目录中显示来源覆盖、已读位置、已练与待复习。某一来源更新时让用户预览受影响的段落，再局部重做。验证用户手改文字、无关章节和笔记回链都保留。参考[本地书籍引擎](../../DeepTutor-main/DeepTutor-main/deeptutor/book/engine.py#L1393)。
- **分步解题与提示**。从题目开始，先收用户尝试，再给提示、指出证据、让用户修正并用新题验证。复用目标和帮助事件。限制轮数和重规划次数，取消后可查看已完成步骤。参考[解题模式入口](../../DeepTutor-main/DeepTutor-main/deeptutor/capabilities/solve/capability.py#L62)。不要求复制模型内部思考过程。
- **学习日志与今日安排**。根据错题、目标和用户明确保存的学习笔记生成可编辑摘要、今日复习和下次起点。后台生成任务继续留在任务中心。先支持本地日程及按需导出，优先测重复导出不重复建项。参考[会话摘要](../../DeepTutor-main/DeepTutor-main/deeptutor/services/learning_journal/store.py#L218)、[日历导出](../../DeepTutor-main/DeepTutor-main/deeptutor/services/calendar/ics.py#L43)和[学习卡稳定标识](../../DeepTutor-main/DeepTutor-main/tests/notes/test_anki_export.py#L140)。
- **可检查的个性化**。只在用户选择启用时记录学习偏好。给出来源、修改、删除、清空和作用范围，验证删后新请求不再引用、切本不混入其他项目材料。参考[记忆操作](../../DeepTutor-main/DeepTutor-main/deeptutor/services/memory/ops.py#L25)。优先使用已保存的目标与用户笔记，跨库记忆和外部伙伴待产品决策。
- **桌面任务管理**。复用已有 Studio 任务，注明每项能力的输入范围、计量方式、取消语义和返回类型。

<a id="coverage"></a>

## 3. 对照原功能表逐项查漏

以 [G01–G67 功能表](review/feature_matrix.json)和 [G68、GX01 扩展表](review/feature_extensions.json)为准。下面按用户操作分组，每个编号仅归一次，便于 Pi 按编号回查任务、依赖与验收。**覆盖编号只表示纳入审查范围，不表示功能已经实现或验收。** 按 `task_ids` 查全部关联票，尤其要避免只读 `primary_task`。

| 功能编号 | 后续必须核实的结果 | 典型失败用例 |
|---|---|---|
| G01 G02 G61 G64 | 建本、组织、三栏工作区、键盘与多窗口在大库可用 | 100 本和 1,000 来源下快速切本、窄窗、迟到响应或未发草稿误入别本 |
| G03 G06 G59 G65 | 单本副本、格式、整库恢复、本地隐私有逐对象清单和真实恢复回执 | 版本缺失、旧库部分升级、恢复中断、用户未预期的省略或随副本带出私有进度 |
| G04 G05 G07 G14 | 原协作、公开共享与云同步组合票不排期 | 保留本地手动导入、导出和备份恢复 |
| G08 G33 G40 G62 G66 | 各生成入口展示有效配置、预留、实际用量与结果位置 | 最后一个额度、失败费用未知、断线重连、重复通知、任务完成但无法返回成品 |
| G09 G10 G11 G12 G13 G18 G19 | PDF、扫描、Office、文本、表格、图和 EPUB 从真实文件入库并可定位 | 双栏错序、合并单元格、缺单位、同名图、跨页表、标题层级、Unicode、损坏与取消 |
| G15 G16 G17 G24 | 网页、字幕、本地音频和视频的采集依据可核对 | 页面内容变化、无字幕、时间码缺失、转写不确定、画面与旁白不同步 |
| G20 G21 G22 G23 | 笔记入选范围、导览、标签、重复来源和历史版本一致 | 同名不同内容、缺章节、自动标签错误、笔记编辑后旧引用仍冒充当前值 |
| G25 G26 G27 G28 G29 G30 G31 G32 G34 | 选源、跨源、长文、多轮、引用、矛盾、拒答、保存和停止均保持范围 | 收窄选源后沿用旧轮、无依据仍下结论、编号存在但原文不支持、停止后发布半成品 |
| G35 G36 G37 G44 G45 | 快速发现、研究、审核导入、报告和数据表能从结果反查候选与原件 | 缺口无结果、预算耗尽、审批前正文变化、错误单位、人工改值或重复观测 |
| G38 G39 G60 | 受限分析、外部工具、交互成果有明确可用范围与可重放结果 | 输入覆盖、无授权请求、撤回、未知结果重复写入、离线打开依赖网络 |
| G41 G42 G43 G46 G58 | 笔记、FAQ、学习指南、导图和信息图修订时保留事实依据 | 改一块重写全部、删节点丢别处引用、未知字段填成确定数值 |
| G47 G48 G49 GX01 | 卡片、测验、学习概览与学习本联通。扩展项只借鉴体验 | 未翻面暴露答案、看提示被算独立、换版串分、错题重复、过期记录驱动当前状态 |
| G50 G51 | 音频概览、可回查台词和互动分开验收 | 解绑仍发送、超出实发范围引用、改一句重做整期、交互中断无法恢复 |
| G52 G53 G54 G56 G57 | 讲解、短片、电影式视频和幻灯片共用稳定页与场景修订 | 删除或换序后旁白错页、旧视频混入新字幕、过期计划被批准、文件不可解码 |
| G55 G68 | 科研动画与漫画保留受控实验边界 | 只校验策略却没有可复核成品、无法重放或证据索引断裂 |
| G63 G67 | 移动端采集和移动实时语音移出范围 | 桌面音频功能继续按原票验证 |

<a id="bar"></a>

## 4. 高标准验收的判定方法

以下是建议新增的质量要求。原有验收条件继续有效。新阈值由产品方采用后再写入正式契约。凡涉及外部条件，明确写出未执行部分。结果必须能回到原始样本、命令和产物。

### 贯穿主路径的验收样本

使用两个临时笔记本、同一本内两篇不同文件、一张含空值和单位的 XLSX、另一本的干扰资料，另配一段带时间码的本地转写。每份资料都有唯一标记，两篇都使用标题“图 2”，其中一处表格故意写相反结论。先建人工预期再运行。至少走完下列步骤。

1. 从空工作区通过真实文件选择导入。观察原文可读、首查、词法索引就绪、可选向量化的时间点，模拟中断后恢复。两篇同名图可消歧。
2. 只选择 A 和表格提问。捕获模拟服务实际收到的请求，仅出现 A 和表格的允许内容。再加入 B，比较同条件、异条件、冲突、缺测。检查原文、定位和单位，单独记录事实是否成立。
3. 用同一行生成报告、计划、播客。保存一个用户编辑。两个窗口分别打开旧版和新版。在派发前、派发中和发布后分别解绑资料，检查对外请求、状态、用量和已有成果。恢复授权后仅重新生成所选内容。
4. 从原文开始测验。先答错，再看提示答对，最后换题独立作答。刷新、延期、换时区、重启。回到原文后能说清每次复习为什么出现。用旧窗口给已更新卡片打分必须被拒绝。
5. 导出报告、PPTX、XLSX 和音频，在独立读取器中确认文件可打开、数据和引用相符、音视频可解码。再做单本交换与完整恢复。清点每类对象，记录纳入、明确省略、损坏、失联和重复数量。
6. 全流程重复一次，按请求键、任务 ID、成果修订、资料版本、复习事件 ID 复查。用户只重试原操作时不增加重复成果、远端派发或评分。

### 每次提交给审查者的证据

| 维度 | 建议通过条件 | 必须保存 |
|---|---|---|
| 数据完整性 | 所有承诺保存的数据恢复一致，历史版本无覆盖、无跨本错链 | 导入前后按对象类型的数量、ID 对应、规范化摘要及明确排除项 |
| 范围与用量 | 受控负例中未授权片段、零限额请求、重复派发和错误计费均为 0 | 模拟服务计数、允许标记命中情况、账本与任务步序对照。日志不含真实原文、密钥和个人内容 |
| 证据质量 | 确定性用例的错源、错版、伪引文、错换算、漏冲突均为 0 | 原句、定位、版本、规则、预期和实际。盲评分别给出正确事实数/可判事实数、受支持主张数/需引用主张数、应拒答和误拒答各自分母 |
| 学习状态 | 提示、自评、未知记录不能提升独立掌握。相同依据重复读不新增决策，换版或并发不串分 | 受控时钟、事件、目标与题目修订、每次操作前后状态、重启后状态 |
| 操作与可访问性 | 从空界面可找到入口，仅键盘可走完主路径，焦点返回正确，翻面前答案不可见也不可被读屏读出 | 可见 Electron 操作记录、无障碍树关键断言、关键页面截图。单独记录无头测试 |
| 性能 | 与同机同模式原版对比，保留完整冷暖样本、失败轮、内存和库大小。不得牺牲排序、范围或召回来换低延迟 | [基准命令和当前数据](PI_REVIEW_64AF6E2.md#performance)。至少三轮冷启动用于初筛，发布时另提供足量样本和分布，不凭单轮或三个点承诺 P95 |
| 恢复与发布 | 中断、重启、升级、取消、断连和恢复都有明确的处理结果。未跑平台、真实模型或安装物分别列出 | 构建与安装物身份、运行环境、退出码、失败与跳过、恢复后的可打开产物。模拟、真机和人工证据分栏 |

### Pi 的停止条件

先消除能在本机重现的失败，或给出明确的产品取舍和替代验证。将正式回归放回对应测试目录，保留本次复审快照。在原票回执写明哪些已跑、哪些还缺条件。每个待办都要给出下一条命令、预期和负责模块。涉及真实付费模型、真实对外操作、安装发布和未获授权的平台，保留已有边界。不要为了减少失败数更改正确答案或直接关闭原票。
