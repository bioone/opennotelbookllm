# Open Notebook Rust 代码复审与 Pi 执行指引

> 这是 12 月 14 日的历史观察，行号对应当时的代码。12 月 15 日复验时，本页两套建议检查均已通过。请按[最新复审](PI_REVIEW_20261215.md)继续。

2026-12-14 · Windows · 审查提交 `64af6e2b023bcd13d70b737462607632f3d2f976` · 应用 `0.1.0` · SQLite 工作区结构 v52 · 单本交换 v22

**建议下一次交付让用户从两篇资料得到一张可回查的比较表。** 先用真实导入入口证明数值、单位、条件和版本一致。与此同时修复播客解绑后仍会发送资料、章节出卡绕过用量限制的问题。这三件事都能用临时库和本机模拟模型推进。

[唯一入口](../AGENT_START_HERE.md) · [断点](STATE.json) · [R3 原票和验收条件](review/development_backlog.json) · [执行手册](PI_AGENT_GUIDE.md) · [可复制提示词](PI_AGENT_PROMPT.md) · [本地 DeepTutor 对照和补充验收](PI_DEEPTUTOR_LOCAL_GAPS.md)

本文给原有 R3 票补充反例和验收方法。下文 P0、P1、P2 表示本次建议的修复顺序，不改变原票优先级、依赖、状态或发布授权。先看第 1 节并跑第 2 节，再按负责的票阅读。

<a id="start"></a>

## 1. 接手时先判断能做什么

[交付报告](review/delivery-report-20261214.md)和断点把本地工作描述为已完成。新测试发现了可以在本机稳定复现的问题。**即使人工标注、真实模型和安装物仍缺条件，也有本地修复可做。** 老回执继续保留，按具体失败修正结论。

| 原票 | 现状与用户影响 | 下一项交付 | 判断完成的证据 |
|---|---|---|---|
| P0 · T17 | 解除关联的资料仍能进入播客模型请求 | 创建时显式选择范围，派发前重查，引用限定到实发片段 | 解绑后模型请求数为 0。范围内所选片段能生成，未发送原文不能通过引用校验 |
| P0 · T20 关联 T13/T29 | 请求限额为 0，出卡仍调用模型且账本记 0 | 章节出卡复用 Studio 任务、预留、用量、发布 | 零限额零调用，最后一个名额并发不超发，失败重开无重复卡组 |
| P0 · T15 关联 T14 | 手工值可伪装成单位换算，同一条证据可与自身比较 | 从真实证据定位取值，保留改值来源，完成逐格可回查的比较 | 42 mM 换算为 42,000 µM。手填 9 µM 单列。重复与缺测不能形成独立支持 |
| P1 · T16 | 不存在的页码和引句可以审核并导出 | 从桌面创建计划，事实可回原文，批准绑定所见修订 | 伪引文不能导出为已核验事实，正确的 5–8 页能导出与重开 |
| P1 · T18/T19/T20 | 看过提示的作答可能被记为独立，旧证据继续驱动新目标 | 提示事件入库，统一列表、详情和复习队列的有效证据，区分自评 | 同一本同一版本的三处结论一致。历史可查，过期证据不累计当前掌握 |
| P1 · 数据交换与升级 | 本轮样本导入单本副本后丢失目标，新增表仍在 v52 运行时安装 | 明确交换范围、补兼容对照和遗漏提示 | 单本导入前后逐类核对，整库恢复另测，未支持的类型在操作前可见 |
| P2 · T12 / T31 | 首查和高频词都读取 10 万段并重新评分 | 先测评分分段耗时，再做候选优化和大工作区实测 | 同机同输入，逐条核对结果、得分和分页，首查、后台就绪、高频耗时分别报告 |

### 派工与合并顺序

1. 集成者核对 `git status`、HEAD、实际二进制、原票和依赖。基线 35 票中 **16 verified，19 in_progress，0 planned**。断点为 T15，依赖已满足且尚未 verified 的是 T14、T16、T17、T18、T30。T15 仍依赖 T14 的完整验收，T19 依赖 T18，T20 依赖 T18/T19。可先修复已有路径和准备测试，暂缓依赖未满足的验收。
2. 多人并行时，A 负责 T14/T15 的真实导入与证据比较，B 负责 T17 播客范围，C 负责 T20 生成及用量回归，D 负责 T18/T19 的提示与有效性。T16 由 A 固定定位接口后接入。性能复测单独占用机器，避免和编译或其他测试争用。只有一名执行者时先保存 T15 的失败输入，再依次修 T17、T20、T15。
3. 集成者独占公共路由、迁移、通用类型、Electron 策略、`package.json` 和台账。每条工作线各自提交独立测试文件与回执。并行开发时不要同时重编同一路径的 core 并启动另一批验证。
4. 每条线先写一条应当成立的成功用例和一条会失败的反例，确认失败原因后再改生产代码。修复后将稳定断言纳入对应正式 suite 和项目门禁。仍缺外部条件的票保留 `in_progress`，记录可继续做的下一步。

<a id="run"></a>

## 2. 第一轮复现，约几秒即可看到核心差异

在 PowerShell 7 的产品根目录执行。若环境已准备好，已有最新二进制可直接跑诊断。改过 Rust 后先重编。使用项目自己的临时 SQLite 与回环地址模拟服务，样本都是合成文本，无需模型密钥。

```powershell
Set-Location -LiteralPath 'E:\electron\notebook\open-notebook-rust'
$env:PYTHONIOENCODING = 'utf-8'
git status --short --branch
git rev-parse HEAD
python scripts/check-handoff-consistency.py
if ($LASTEXITCODE -ne 0) { throw '先查明台账冲突' }
python scripts/check-handoff-consistency.py --self-test
if ($LASTEXITCODE -ne 0) { throw '先查明门禁自测失败' }
Remove-Item Env:ON_CORE_BIN,Env:ELECTRON_RUN_AS_NODE,Env:ON_TEST_V50_BIN,Env:ON_TEST_V51_BIN -ErrorAction SilentlyContinue
cargo build --locked -p open-notebook-core
if ($LASTEXITCODE -ne 0) { throw '构建未完成' }
Get-FileHash -Algorithm SHA256 -LiteralPath target/debug/open-notebook-core.exe
$probe = 'agent-handoff/verification/review-64af6e2-20261214/observe.mjs'
node $probe
if ($LASTEXITCODE -ne 0) { throw '诊断过程异常，核对失败场景和调用契约' }
node $probe --check
$contractExit = $LASTEXITCODE
Write-Output "建议契约检查退出码 $contractExit"
```

- [observe.mjs](verification/review-64af6e2-20261214/observe.mjs) 默认输出七组观察值，退出 0 表示脚本执行成功。与 [observed.json](verification/review-64af6e2-20261214/observed.json) 对照。
- `--check` 对同一批新建的临时样本额外执行 **11 条建议契约断言**。在本提交上退出 1，[原始输出](verification/review-64af6e2-20261214/contract-red.txt)中 2 条对照通过、9 条未满足。它是独立复审工具，不计入已有测试的失败数。先看对应的 FAIL 名字。路由不存在、准备数据异常或进程异常都不能算复现成功。
- 断言以当前 HTTP 契约为起点。若引入强制定位、明确选择范围、审核版本或异步任务，给探针补合法请求和成功对照，仍然检验相同用户结果。不能通过统一拒绝、吞异常、删输入、放松比较或把所有合法内容均拦下取得通过。遗漏范围的旧客户端处理、便携副本范围、同键异参数等设计选择单独记录，未硬编码进这 11 项。
- [定向检查记录](verification/review-64af6e2-20261214/test-results.txt)含完整文件列表、测试名及计数。不要把本页的历史数值当作新代码的运行结果。

<a id="details"></a>

## 3. 逐项审查与验收

### 3.1 T17 播客 — 用户取消关联后，旧节目仍读取资料

**本机实测**　笔记本中有 A、B 两篇，模拟桌面省略 `source_ids` 创建，节目记录了 0 个来源，台词请求却含两篇的唯一标记。第二组显式选择 A，创建后解绑 A 再生成，台词模型仍被调用 1 次，收到 A 的标记，返回两行，`scope_stale=false`。第三组只在长资料尾部放标记，模拟模型在没收到该标记时返回含标记的引文，两行仍进入 `needs_review`。这是本机模拟服务收到的内容，真实外部服务未调用。

**原因**　[桌面提交](../apps/desktop/src/PodcastStudio.tsx#L195)只带标题、简报和说话人。[提纲入口](../crates/notebook-core/src/podcast/outline.rs#L35)允许空范围，[台词生成](../crates/notebook-core/src/podcast.rs#L649)会回退整本。指定来源后取片段（旧版 `podcast.rs:905`）只按资料 ID 读。提示上限 12,000 字符，校验时却传了完整语料。请求后才[重新读取版本](../crates/notebook-core/src/podcast.rs#L688)，还有跨版本写回风险。现有 [UI 测试](../tests/ui-podcast-lines.mjs#L72)先经 API 带来源创建节目，覆盖了节目编辑，漏过桌面创建。 后续范围校验见[当前派发实现](../crates/notebook-core/src/podcast/scope.rs#L177)。

**建议实现**　把选材和校验放到 `podcast/` 内的独立模块，复用既有来源范围与版本机制。UI 明示“仅简报”“所选资料”“整本”，存下实际选择。旧节目范围不明确时先请用户确认。生成前用同一快照记录 notebook、source、version、chunk、截取区间和实际片段。派发前校验关联，返回后核对原版本，不能用返回时的版本替换旧版本。简报引用与资料引用分别展示。

**验收**　用同一本内 A/B 和另一本 C，断言请求只含选中标记。解绑、删源或重解析发生在派发前应拦截，发生在请求中不得覆盖旧完整节目。把引文分别放在截断边界内、跨界和界外，后两者不得作为资料证据通过。保留改一句只重做一句、音频与字幕时间轴一致的老测试。补从空节目点击创建的 Electron 场景，核对实际模型消息，重开再查范围。

### 3.2 T20 与 T13/T29 — 章节出卡没有共享请求上限

**本机实测**　`request_limit=0` 时报告入口返回 `409 usage_budget_exhausted`，模拟服务收到 0 次请求。随即在同一本调用带 `generate` 的 `POST /api/notebooks/{id}/learning-decks`，请求 1 次、生成 3 张卡、保存 1 个卡组，笔记本 `request_count=0`。另有一组重试把同一键的 `known` 改成 `again`，仍返回第一次事件并标为幂等。

**原因**　[章节生成](../crates/notebook-core/src/learning.rs#L185)读取范围后直接调用 `providers::chat`，未经过已验证的任务与用量路径。[复习事件](../crates/notebook-core/src/learning/review_events.rs#L82)按卡和请求键查重。[桌面评分](../apps/desktop/src/StudySession.tsx#L103)先发事件再更新位置，重试时新建请求键。已有手工建卡、练习与修改能力，未找到桌面发送 `generate` 的创建操作。

**建议实现**　拆出 `learning/` 的章节选择、生成、结果校验和发布。沿用 [Studio 接入](../crates/notebook-core/src/studio_jobs/admission.rs)、[执行票据](../crates/notebook-core/src/studio_jobs/ticket.rs)、[计量](../crates/notebook-core/src/usage_ledger/studio.rs)和 [已发布成果的测试助手](../tests/studio-learning-jobs.mjs)。同步兼容入口与后台入口共享计量。手工新增卡片保持本地操作。生成前锁定章节范围和资料版本，返回时再查，发布卡组和成果引用保持一致。

**验收**　零限额不派发、不落库、无残留预留。剩 1 次时让报告与出卡并发，实际模型调用合计恰好 1 次。相同请求重试返回同一结果，同键不同参数应明确冲突。已派发后取消或断电保留真实用量或未知状态。卡片评分附带所见修订，重复同键同内容只产生一次事件，改内容或改版后旧请求不能修改新卡。模拟评分成功、位置更新前断开，重开后不得重复评分。明确显示“自评记住”，练习翻面前在可见文本和无障碍树均找不到答案。

### 3.3 T14/T15 — 从原始资料到可复查的比较表

**本机实测**　A 原文 `42 mM`，B 原文 `9 µM`，分别有合法来源和版本。提交 A 的原值 42、换算路径 `×1000`、结果 9，与 B 一起得到 `comparable`。重复提交 B 两次、B 加缺测值也均得到 `comparable`。错配资料版本返回 404，证明版本身份检查有效。将同一条观测重复使用和只有一条有效观测都视为证据不足，是本次提出的产品契约。

**原因**　[比较请求和换算函数](../crates/notebook-core/src/research_reports/comparison.rs#L26)之间缺少原文定位和服务端换算。[分组](../crates/notebook-core/src/research_reports/comparison.rs#L120)按整个指标判断，过滤空值后没有最少独立观测数校验。[比较入口](../crates/notebook-core/src/research_reports/comparison.rs#L202)校验来源与版本后使用调用方数值。[现有用例](../tests/comparison.test.mjs#L254)给两条记录填入同一来源、同一版本和同一个修改后的值，只验证了路径回显。它另有真实 XLSX 导出与读回覆盖，不能据此认定改值与原值数学等价。[Electron 白名单](../apps/desktop/electron/policy.cjs#L129)有接口，当前 React 源码没有找到 `/comparisons` 调用。

**分三步交付**

1. 从已有表格单元格或原文锚点读取 `source_id + source_version_id + locator`。定位至少能回到页和字符区间，或工作表和单元格。服务端取原始文本、数值、单位和条件。保留手工值、修改原因与编辑版本。先以毫秒/秒和 mM/µM 这两对受控单位验证，采用明确的单位映射和精度规则，禁止把客户端字符串当作已验证的转换。
2. 先按指标和可对照条件分组，再按独立定位去重。相同资料中两个不同的真实单元格可以是两个观测。缺测原样保留，未知单位或条件要求核对。同条件冲突与异条件的记录并排存在，不能因加入第三种条件掩盖已有冲突。
3. 从桌面选两篇资料，创建比较，点击任一结果回原件，显示条件、原值、改值、规则和冲突。保存修订后重开，导出并用独立读取器检查数据页与证据页。对旧版本导出，必须读到当时的证据和改值。能复用现有数据表、修订和导出就复用，避免再建一份平行成果库。

| 判例 | 必须观察到的结果 |
|---|---|
| A 为 42 mM，B 为 42,000 µM，同条件 | 规范化结果相同，A 原值和规则可查 |
| A 为 42 mM，B 为 9 µM，同条件 | A 规范化为 42,000 µM，展示差异。若声称 A 换算为 9，拒绝或要求核对 |
| A 人工改为 9 µM | 标记人工编辑，保留 42 mM，不能充当自动换算的证据 |
| A、B 干燥时 42 与 58 ms，C 湿润时 42 ms | 显示 A/B 冲突，C 单列，不能直接跨条件比较 |
| 重复定位、单侧缺测、旧版、跨本、解绑 | 前两种不形成双侧支持，后三种不能当成本次有效证据，原有历史仍可审计 |

**T14 单独收口**　当前受控文档 [7 例报告](verification/review-64af6e2-20261214/document-gold.json)共 187 个字段通过，配套 16 个测试通过，比较器变异自测通过，7 例人工复核均未运行。取消场景有套件断言、字段比较数为 0。下一步用获准样本为双栏、扫描、跨页表、图注、中文 EPUB 各建独立人工标注。冻结文件哈希、页号基准、坐标、原句、单位、缺测与标注者，再揭示程序结果。逐项输出预期、实际、差异与回原件截图。T15 事实正确和引用支持分别盲评。T23 在同输入上再比较模型，缺真实运行时保留 Not Run。

### 3.4 T16 — 审核时校验引文和用户看到的版本

**本机实测**　只有一句话的文本资料，五页计划都写第 999 页和不存在的引文。计划返回 `reviewed`，生成五页，PPTX 接口返回非空 base64。这里只确认导出成功，未对该文件做 Office 打开或视觉验收。

[事实校验](../crates/notebook-core/src/slides/content_plan.rs#L52)检查来源、可选版本和页码或引句是否存在。应增加内容匹配与定位。编辑有 `base_revision`，[审核处理](../crates/notebook-core/src/slides.rs#L1239)却读取最新修订，[桌面审核](../apps/desktop/src/SlideEditor.tsx#L187)传空对象。并发批准错误版本是静态风险，需要补两窗口复现。[桌面创建](../apps/desktop/src/SlideEditor.tsx#L102)仍走 `/slides`，[已有 UI 用例](../tests/ui-slide-plans.mjs#L87)通过 API 预置新计划。

1. 复用 [现有引用解析](../crates/notebook-core/src/citation_resolve.rs)。在 `slides/` 中校验指定版本下的页、引文、数值与单元格。没有依据的创作性文字要明确标识，重复引句须定位消歧。引用解析成功和结论受到引用支持分开评估。
2. 审核携带实际所见计划修订，更新时检查同一版本。窗口 A 打开 r1，B 保存 r2，A 审核 r1 应冲突，r2 不能变成已审。重复批准同一版本幂等，源解除关联或变化后重审。
3. 从桌面创建新计划，逐页打开来源，局部修订、重排、删除、生成、导出。无关页 ID、旁白绑定和历史版本保持稳定。保留旧两页路径回归和 [PPTX 结构检查](../tests/pptx-structure.test.mjs)。

### 3.5 T18/T19 — 帮助记录、目标修订与复习建议

**本机实测**　提交三题正确作答并关联目标，改写目标后详情 3/3 条 `stale=true`。列表仍报 `independent_count=3`，队列改版前后均为 `developing`。列表中 `notebook_id` 实际等于目标 ID。后者是字段映射错误，尚无证据表明查询读到了其他笔记本的数据。

**静态复核**　[列表查询](../crates/notebook-core/src/learning/objectives.rs#L168)把第 0 列同时赋给两个 ID，计数查询不区分修订。[详情过期判断](../crates/notebook-core/src/learning/objectives.rs#L121)与[队列查询](../crates/notebook-core/src/learning/review_queue.rs#L72)口径不同，队列读取历史全量，使用证据关联时间。另一个入口中，[提示按钮](../apps/desktop/src/quizzes/AttemptQuestions.tsx#L46)只切换本地显示，新作答[默认可追踪帮助](../crates/notebook-core/src/quizzes/store.rs#L428)，后端[按帮助记录分类](../crates/notebook-core/src/learning/objectives.rs#L345)。本次未在 Electron 点击复现这条路径，应先补真实交互测试。

| 验证步骤 | 应当成立的结果 |
|---|---|
| 在桌面依次做一次不看提示、看提示再收起、提示记录失败、历史无追踪的测验 | 正确作答分别为独立、辅助、失败可重试或未知、未知。提示先可靠记录再显示，收起不抹历史。禁止靠测试代码代替 UI 调 `/help` |
| 编辑目标，重生成测验，移除资料，分别重开 | 列表和详情的 notebook ID 一致。旧证据可查并标原因，当前计数和队列排除失效依据。无有效答题时回到未评估 |
| 两次提交间隔 1 分钟，第二次在 24 小时后才关联 | 不能仅靠延迟关联满足 24 小时。使用权威提交时间，对缺时间的旧数据保守处理 |
| 不同作答和不同题，分别间隔 23 小时 59 分与 24 小时 | 依照[现有策略](../crates/notebook-core/src/learning/policy.rs#L51)验证边界。再答错应回到需练习。跳过、延期和自评不能创造独立通过 |
| 重复读取、重开、改变时区、撤销一条错误依据 | 到期项和事件不重复，按原事件与策略版本重算，其他目标不受影响 |

建议在 `learning/` 内共享有效证据查询或投影。列表、详情、复习使用同一有效性定义。保留历史总数时同时标明当前可用数。让 `policy.rs` 保持纯计算，提示按钮、目标详情和队列分成小组件。

### 3.6 交换、迁移和恢复

**本机实测**　在临时库中创建一个目标并绑定作答，修改目标后调用 `POST /api/notebooks/{id}/portable-copy`，将结果交给 `POST /api/portable-copy/import`。新笔记本查询返回 0 个目标，原本仍有 1 个。这个反例只涉及单本交换。[单本导出](../crates/notebook-core/src/transfer.rs#L235)包含测验、卡组和概览，[整库备份](../crates/notebook-core/src/workspace_backup.rs)另有实现。

- 先明确“单本分享”和“迁移个人学习进度”的范围。个人作答、提示、自评可能不适合默认随分享外发。产品未确定时先在复制前说明包含和遗漏的对象及数量，避免用户误以为可用它恢复全部进度。
- 对承诺可移植的数据做 A 库导出、空 B 库导入、再导入一次的测试。核对目标、修订、证据、作答、复习事件与延期关系，重映射后只能指向新本。不支持的类型不得静默宣称已恢复。整库恢复另做独立演练。
- [工作区初始化](../crates/notebook-core/src/store.rs#L259)会安装新表，[帮助追踪列](../crates/notebook-core/src/learning/objectives.rs#L66)通过存在性判断添加。现有功能能启动。需要覆盖旧 v52 仅有部分表、新库、二次启动、失败重试及迁移后旧作答仍为未知。SQLite schema、单本 bundle 和软件版本各自管理。涉及持久化变更时由集成者核对当前最高号，已有 v52 环境的迁移方案单独审查。

<a id="performance"></a>

## 4. T12 首次索引和日常搜索

[本次原始基准](verification/review-64af6e2-20261214/lexical-100000.json)使用现有 Windows Debug core、100 个来源共 10 万个人工合成页片段、1 次新临时库。走 HTTP 传入已提取的文本，排除真实 PDF 解析、OCR 和远程向量化。未清空操作系统文件缓存。可与手册 4.1 中的历史样本对照，不能用单轮数据宣布性能提升。

| 观测点 | 实测 | 解释 |
|---|---:|---|
| 导入确认 | 27.075 s | 与后续耗时分开，防止把等待移入导入 |
| 导入后首个可用结果 | 3.400 s | 首查 HTTP 3.385 s。走 `scan/background_build`，读取 100,000 段，前台维护 0 行 |
| 导入后观察到索引就绪 | 22.656 s | 首次结果返回时仍有 84,000 段待建。最终 100,000 段入索引，待建 0 |
| 导入后确认倒排查询 | 22.724 s | 查询确认实际使用索引 |
| 精确词热查 P95 | 全库 65.729 ms，5% 范围 6.796 ms | 各 12 个标记，范围外标记命中 0 |
| 高频词 P95 | 全库 4,048.133 ms，5% 范围 257.458 ms | 每组仅 3 个词，P95 即样本最大值。250 ms 为建议目标 |
| 固定双语预期 | Top 1 为 98/100，Top 5 为 100/100 | 与精确标记分开计分。独立人工标注仍未运行 |

**下一项实验有明确依据。** 首次 HTTP 里读取约 289 ms，`sparse` 阶段约 3,060 ms。热查“校准 calibration”走 `scope_scan`，读 10 万段，评分阶段约 3,506 ms。可先测 [BM25 分词、词频与排序](../crates/notebook-core/src/retrieval.rs#L199)。这里每次构造文档分词向量、集合和词频表。仅凭总分段计时还不能把耗时全部归因于某个函数。

1. 先增加分词、查询词统计、计分、排序和复制的独立计时。比较流式统计查询词频、保留文档长度与现有算法。之后再评估持久化词频和长度的收益及索引大小。保持平均长度、词频定义、并列顺序、页码和分页一致。
2. 对照[广泛命中时的扫描选择](../crates/notebook-core/src/library_search/lexical.rs#L183)和[后台维护阈值](../crates/notebook-core/src/retrieval/lexical_index/background.rs#L16)。拆开测首次可用与索引完全就绪。在导入后后台预热的实验中记录导入确认耗时、写锁等待、取消、崩溃后恢复及峰值内存。不能只报热查询。
3. 先跑 `tests/library-index.test.mjs` 与 `tests/library-search.test.mjs`。候选改动与原版在同机、同构建模式、相同输入哈希下交替运行，按手册 4.1 跑 1 万、5 万、10 万各至少三轮。核对 12 个标记、范围外零命中、100 条固定预期、逐页 ID/分数与穷举一致。跨库、删改、重解析、恢复和索引损坏均需有回归。性能未达标时保留结果，不能丢弃慢轮。

```powershell
$run = Join-Path 'test-output/pi' ('r3-audit-' + (Get-Date -Format 'yyyyMMdd-HHmmss'))
node tests/eval/lexical-bench.mjs --size 100000 --cold-runs 1 --require-background --out "$run/lexical-100000.json"
if ($LASTEXITCODE -ne 0) { throw '检索基准未通过' }
node tests/eval/document-gold/report.mjs --self-check --out "$run/t14"
if ($LASTEXITCODE -ne 0) { throw '文档对照未通过' }
```

<a id="reference"></a>

## 5. 两个参考项目中值得落到产品里的做法

最新指定的本地 DeepTutor 源码为 `E:\electron\notebook\DeepTutor-main\DeepTutor-main`，版本 1.7.7。已将 7 个关键文件与 [HKUDS/DeepTutor 固定提交](https://github.com/HKUDS/DeepTutor/commit/1961fbe95a16f03c9e0b79834c4b9344454e42a0)核对。建议先读[本地代码缺项与完整操作验收](PI_DEEPTUTOR_LOCAL_GAPS.md)，其中有本地源码链接和额外 6 项检查。Open Notebook 用本地 `E:\electron\notebook\open-notebook`，基线 `ef2ef53`，参考目录已有本地改动，未修改这两个项目。下面是源码与测试的对照，没有运行两个参考产品或进行模型质量排名。

| 参考位置 | 值得借鉴的机制 | 本项目落点与具体检验 |
|---|---|---|
| DeepTutor [多来源抽样](https://github.com/HKUDS/DeepTutor/blob/1961fbe95a16f03c9e0b79834c4b9344454e42a0/deeptutor/book/agents/source_explorer.py#L58)与[候选去重](https://github.com/HKUDS/DeepTutor/blob/1961fbe95a16f03c9e0b79834c4b9344454e42a0/deeptutor/learning/lesson_evidence.py#L117) | 来源内排序，来源间轮取，按页去重 | T11/T15/T17 在现有证据规划器中加入长短两篇竞争同一预算的样本。短篇应有可见证据或明确落选原因。比较任务还要区分同一页的不同单元格 |
| DeepTutor [证据缓存条件和目标指纹](https://github.com/HKUDS/DeepTutor/blob/1961fbe95a16f03c9e0b79834c4b9344454e42a0/deeptutor/learning/lesson_evidence.py#L194) | 目标、来源和生成条件参与复用判定 | T18/T19 对单个目标改版、测验重生成、来源失效做局部重算。保留已有 EPUB、文本、表格定位能力 |
| DeepTutor [辅助作答](https://github.com/HKUDS/DeepTutor/blob/1961fbe95a16f03c9e0b79834c4b9344454e42a0/deeptutor/learning/tests/test_mastery_pass_and_partial_completion.py#L116)与[目标调整和作废](https://github.com/HKUDS/DeepTutor/blob/1961fbe95a16f03c9e0b79834c4b9344454e42a0/deeptutor/learning/tests/test_mastery_state_integrity.py#L347) | 把帮助、重写、作废和恢复写成行为测试 | T18/T19 用不同题与时间规则验掌握。目标换序保留证据，内容重写不继承旧结论。沿用本项目 24 小时策略 |
| DeepTutor [同页合并执行](https://github.com/HKUDS/DeepTutor/blob/1961fbe95a16f03c9e0b79834c4b9344454e42a0/deeptutor/book/engine.py#L1393)与[局部重生成](https://github.com/HKUDS/DeepTutor/blob/1961fbe95a16f03c9e0b79834c4b9344454e42a0/deeptutor/book/engine.py#L1758) | 多个观察者可等待同一任务，编辑粒度精确到块 | T13/T16/T17 同一修订双击只有一次派发，关一个窗口不会误取消另一窗口任务，局部重做保留无关页和音频哈希 |
| DeepTutor [引文标识检查](https://github.com/HKUDS/DeepTutor/blob/1961fbe95a16f03c9e0b79834c4b9344454e42a0/deeptutor/agents/research/utils/citation_manager.py#L225) | 识别引用编号是否存在 | T02/T15/T16 分开报告编号有效、定位准确、事实受到支持、换算正确。设计“编号有效但引句不存在”及“引句存在但结论不符”两条负例 |
| Open Notebook [Ask 分解与汇总](../../open-notebook/open_notebook/graphs/ask.py#L112) | 搜索项携带笔记本范围，分别取得结果后汇总 | T04/T11/T15 让每个子问题保留命中、空结果、失败、预算耗尽的状态。汇总时可回到每篇论文，未覆盖项单列 |
| Open Notebook [渲染后计数](../../open-notebook/open_notebook/utils/context_builder.py#L77)与[批量加载洞察](../../open-notebook/open_notebook/utils/context_builder.py#L325) | 预算包含渲染结构，多个来源批量加载 | 对播客先确定实际送出的文本，再做引文校验。用中文、引号、换行和长标题验边界。T31 测 1,000 来源 SQL 次数与首屏，避免逐源取附属信息 |
| Open Notebook [保存、向量化和后续变换](../../open-notebook/open_notebook/graphs/source.py#L349) | 各阶段的状态与失败可以分别展示 | T12/T14 显示原文可读、可检索、索引就绪和衍生成果四个时间点。向量化失败仍可回原文并使用本地检索 |
| Open Notebook [节目和说话人配置](../../open-notebook/commands/podcast_commands.py#L163) | 节目默认配置与显式说话人选择分开解析 | T17 保存生成时选用的角色、声音和模型。用户改默认配置不改历史节目。换一个人的声音只使相关片段失效 |

**产品方向**　以一个完整操作验证每个阶段。先从两篇材料做有定位的比较，再把确认过的一行送到报告、幻灯片或节目。之后从同一证据建立学习目标、出题、提示、复习，复习时一键返回原段。把来源、资料修订和选段贯穿三个阶段。保留 Rust、SQLite、Electron 与 React，参考项目的协议和测试思想即可。

<a id="finish"></a>

## 6. 其余 R3 边界、模块和交付要求

- **T21/T29/T33** 已在台账 verified。把旧成果返回、共享用量、来源覆盖纳入回归。T20 计量缺口用失败回执关联 T13/T29，由集成者按原验收范围核对状态。本文没有直接修改任何票。
- **T30/T31** 保留已有 Windows 结果。补 100 本、1,000 来源、窄窗键盘、多窗口草稿隔离和焦点回归。分别记录正常窗口与无头环境，原 Linux 失败未做同环境复验。
- **T22/T23** 真实安装升级恢复、签名、跨平台、真实模型质量和费用分别留待具备对应授权和环境。模型共用同输入、问题、来源版本和评分表。评估引用有效、事实支持、拒答、覆盖、延迟、费用，单独保留分歧。
- **T24/T25/T26** [路由策略](../apps/desktop/electron/policy.cjs#L34)和本地测试已存在。React 主路径未找到相应路由调用，[工具执行器](../crates/notebook-core/src/outbound_tools.rs#L4)是进程内模拟实现。先完成受限操作重放、离线交互产物核对和本地授权状态测试。真实隔离、生产传输与对外发布各自验收。
- **T27/T28/T32/T34/T35** [相关策略模块](../crates/notebook-core/src/lib.rs#L13)由 `cfg(test)` 编译。保留协议、样本和模拟测试，协作、同步、移动设备、动画和漫画的端到端交付分别需要实际证据。T22 等前置条件仍生效。

### 代码组织

[store.rs](../crates/notebook-core/src/store.rs)、[artifacts.rs](../crates/notebook-core/src/artifacts.rs)、[providers.rs](../crates/notebook-core/src/providers.rs)、[video.rs](../crates/notebook-core/src/video.rs) 已各约两千行或更多，[App.tsx](../apps/desktop/src/App.tsx) 和 [slides.rs](../crates/notebook-core/src/slides.rs) 约 1,750 行。优先按变更点拆分，避免无关大规模搬动。

| 边界 | 职责 | 独立验证 |
|---|---|---|
| `research_reports/` 与 `data_tables/` | 定位读取、条件分组、单位规范化、比较投影分别测试 | 规则纯函数 + 两个真实文件的生产路由测试 |
| `podcast/` 与 `slides/` | 范围冻结、事实解析、版本核验、局部重生成 | 模拟服务实发内容 + 一次中途变更 + 历史产物哈希 |
| `learning/`、`quizzes/` | 帮助写入、有效证据读取、策略计算、复习事件、生成任务相互分离 | 可控时钟 + 临时库 + 桌面显示提示 |
| `studio_jobs/`、`usage_ledger/` | 复用预留、派发、取消、结果与重启处理 | 服务端实收、任务账本、本账本三方一致 |
| React 功能目录 | 选择器、编辑器、证据回跳和请求状态分别维护，App 只接入口 | 从空白页面创建，到重开后定位的可操作用例 |

### 本次实跑与历史证据

本次核对了 Git 和工作树，使用已有 Debug core，SHA-256 为 `05d4c54e8c0502f229937a0a36f8d42115019006699697443d4b1b35fcdd4495`。项目二进制新鲜度检查通过，摘要与历史全量门禁一致。本次没有重新编译、重跑完整 Rust 或 Electron 全量套件。新增复审文档、诊断和本机结果，不修改产品源码。

| 证据 | 结果 |
|---|---|
| 本次 [正式定向检查](verification/review-64af6e2-20261214/test-results.txt) | 两批 Node 测试分别 104/104、65/65，均 0 跳过。另有类型检查、20/20 guards、交接检查及 8 个注入冲突自测通过。文档报告的 16 项套件与定向测试存在重叠，单独报告 |
| 本次 [独立复审](verification/review-64af6e2-20261214/contract-red.txt) | 7 组场景，建议契约 2 项对照通过，9 项失败。脚本默认模式与检查模式都已跑，观察值相同 |
| [本地 DeepTutor 对照补测](verification/review-64af6e2-20261214/learning-observed.json) | 学习流程额外 6 项，3 项对照通过，3 项未满足。两组合计 17 条建议断言，5 项通过，12 项未满足。按[两组合并命令](PI_DEEPTUTOR_LOCAL_GAPS.md#red)复跑 |
| [前次全量门禁](verification/gates-20261214/final2-audit-fix/commands.jsonl) | 14 条命令记录的 HEAD 为 `bf56431`，同目录按日志文件名核对 SHA-256 全部相符。历史 Rust 472 通过、2 忽略，集成 494，desktop 27，baseline 11，release 18 通过、3 跳过，UI 日志有 95 行 PASS。行数不等于覆盖了创建、修改与重开全过程 |

### Pi 修改后的最小回归

```powershell
node --test --test-concurrency=2 tests/comparison.test.mjs tests/slide-plans.test.mjs tests/pptx-structure.test.mjs tests/podcast-segments.test.mjs tests/learning-objectives.test.mjs tests/review-queue.test.mjs tests/learning-flashcards.test.mjs tests/portable-copy.test.mjs tests/studio-jobs.mjs tests/ask-budget.test.mjs tests/library-index.test.mjs tests/library-search.test.mjs
if ($LASTEXITCODE -ne 0) { throw '专项回归失败' }
npm run typecheck
if ($LASTEXITCODE -ne 0) { throw '类型检查失败' }
npm run test:guards
if ($LASTEXITCODE -ne 0) { throw '静态门禁失败' }
node agent-handoff/verification/review-64af6e2-20261214/observe.mjs --check
```

按票运行相关 [幻灯片](../tests/ui-slide-plans.mjs)、[播客](../tests/ui-podcast-lines.mjs)、[学习目标](../tests/ui-learning-objectives.mjs)、[复习](../tests/ui-review-queue.mjs) 或 [便携副本](../tests/ui-portable-copy.mjs) 的真实桌面测试。补齐创建入口及失败场景，不能只靠预置产物。完整交付采用[手册第 8、9 节](PI_AGENT_GUIDE.md#pi-8)，先构建再执行，按新目录保存修前、修后、退出码、失败、跳过、运行环境、产物摘要和未跑条件。部分修复后明确列出剩余 FAIL，不覆盖本次基线。

交接时写清本票用户操作、旧行为、新行为、被修复的反例、正式回归位置和仍未验证的边界。更新原有 STATE、WORKLOG 和相应回执后复跑交接检查与自测。下一位执行者应能直接从一个失败用例继续。
