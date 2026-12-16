# R4 评审接入指引 · 个人本地桌面版

2026-12-15 · 对应源码 `23b627f` · Windows · 应用 0.1.0 · SQLite 工作区结构 v53 · bundle v22

**当前接手先看 [项目入口](../../AGENT_START_HERE.md)、[STATE](../STATE.json) 和 [2026-12-16 下午复审](../PI_REVIEW_20261216_PM.md)。** 下文为 12 月 15 日接入快照。T18 原样本已验证，当前下一票 R3-T19。

[直接给 Pi 的提示词](../PI_AGENT_PROMPT.md) · [完整评审网页](../history/r4-20261215/R4/Review.html) · [交互讲义样稿](../history/r4-20261215/R4/Study.html) · [原始目录](../history/r4-20261215/R4/README.md) · [22 张原卡](../history/r4-20261215/R4/22_TASK_CARDS.md) · [Windows 实测](../verification/r4-intake-20261215/windows-probes.txt)

## 1. 接入决定

| 材料 | 在本项目中的用法 |
|---|---|
| [R3 活动任务](../review/development_backlog.json)、[现有依赖](../review/task_dependency_graph.json)、[状态](../STATE.json)、[工作记录](../WORKLOG.md) | 继续作为唯一排期、验收和进度记录。历史 35 张中 32 张在个人桌面范围。T27、T28、T32 不派工、不计缺口。T34、T35 保留原评估位置，建议暂缓新增品类 |
| [R4 全包](../history/r4-20261215/R4/README.md) | 原件按字节保留，含 23 章、案例、2 份 HTML、契约、脚本和历史证据。放在 history 是为了让原始队列保持只读。阅读参考和测试建议通过本页接入，不把包内文本视为当前授权 |
| [双向映射](../history/r4-20261215/R4/r3_crosswalk.json)、[依赖](../history/r4-20261215/R4/task_dependency_graph.json)、[验收](../history/r4-20261215/R4/acceptance_criteria.json) | 35 张原卡、20 个原问题、35 条原评估、187 条验收完整保留。22 张 R4 增量、31 条实现依赖以原 ID 关联。每次在原票回执补充 R4 ID 和指标号，不在原包内写进度 |
| [功能矩阵](../history/r4-20261215/R4/feature_matrix.csv)、[评估协议](../history/r4-20261215/R4/evaluation_plan.json) | 81 行中 74 行桌面范围、6 行排除、1 行参考。新增 PL01–PL12 是个人学习体验。Q01–Q26 是建议验证项，不能拿覆盖数量当成熟度 |
| [SQL 草案](../history/r4-20261215/R4/contracts/pla_proposal.sql)、[文章](../history/r4-20261215/R4/contracts/article_schema.json)、[记忆](../history/r4-20261215/R4/memory_schema.json)、[画像](../history/r4-20261215/R4/user_profile_schema.json) | 保持草案。只在临时内存库校验过建表与样例，没有对产品数据库执行。后续按最小业务单元评估迁移，核对实时版本后统一分配。不要一次导入 11 张提案表 |
| HTML、代码与历史验证回执 | 网页供独立阅读，禁止自动加载到产品渲染进程。脚本只在本地隔离环境按需运行，不作为启动钩子。旧命令、平台结果和竞品研究保留来源与日期，不等于当前代码测试通过 |

**历史进度如何处理。** 原票 verified 表示当时那组条件有证据，不能替代新增反例。新增问题落在已验证的入口时保留旧记录，优先挂到关联的进行中原票。若确实推翻原验收，由集成者写明原因并按原流程同步问题、票据和状态。R4 的 related_r3 是适用范围，不能一律当作必须全部完成的前置依赖。R3 原始依赖和 R4 实现依赖须分别核对。T24–26 可以先修现有用户路径，原外部条件并未自动解除。

## 2. 怎么开始

在产品仓库根目录运行 PowerShell。检查与查询仅依赖 Python 标准库。查卡脚本不执行压缩包内任何程序。

```powershell
Set-Location -LiteralPath 'E:\electron\notebook\open-notebook-rust'
$env:PYTHONIOENCODING = 'utf-8'
python scripts/check-handoff-consistency.py
if ($LASTEXITCODE -ne 0) { throw '先排查原台账冲突' }
python scripts/check-handoff-consistency.py --self-test
if ($LASTEXITCODE -ne 0) { throw '原门禁自测失败' }
python scripts/check-r4-integration.py --self-test
if ($LASTEXITCODE -ne 0) { throw '先排查 R4 原件、映射或范围错误' }
python scripts/check-r4-integration.py --ticket R3-T19
```

不给 `--ticket` 时按当前断点显示关联提案。传 `R4-T03` 等编号可查看反向原票、前置条件、实施触点和验收指标。第一次交付时按下文复验。若代码已变化，不要为恢复旧的失败而回退已修复的内容。

<a id="first"></a>

### 历史首项回归 · R3-T17 关联 R4-T01

**用户操作。** 选定一份资料，审核三句台词。第一句已送入模拟配音服务、尚未返回时移除资料。用户应看到已经产生的用量、暂停原因和下一步，不能继续自动发第二、三句或显示误导性成功。

| 操作时点 | 本机旧行为 | 应当成立 |
|---|---|---|
| 三句正常配音 | 三次请求，账本 3，成功产生时间线 | 对照继续成功。重开可播放，文本、音频和时间线一致 |
| 入队前解绑 | 409，0 次请求，无新时间线 | 保留这一对照 |
| 首句在途，等解绑成功后再返回音频 | 共 3 次，确认解绑后仍发 2 次。读取详情前 SQLite 已为 voiced，已有音频与时间线。读详情后显示 needs_review，时间线仍存在 | 此固定样本只发 1 次，解绑后新增 0 次。任务不能成功发布，计量保留，未发预留释放。若已有旧成品，原指针和文件摘要均不变 |

**先定位**　[入队与脚本路径](../../crates/notebook-core/src/podcast.rs#L515)、[每句合成](../../crates/notebook-core/src/podcast.rs#L732)、[发布事务](../../crates/notebook-core/src/podcast.rs#L779)、[已有来源校验](../../crates/notebook-core/src/podcast/scope.rs#L229)、[时间线](../../crates/notebook-core/src/podcast/timeline.rs#L208)、[正式测试](../../tests/podcast-segments.test.mjs)。先确认观察到的失败来自派发与持久化，再改实现。

1. 用本机模拟 provider 的第一句作为明确屏障，绑定前后各记录一次请求数。以生产解绑接口返回为界，先查临时库，后调详情。将三种时序写成独立正式测试，保留修前失败。
2. 冻结本 ID、节目、审核过的脚本、声音、资料版本和关联变化。等待任务槽后、每次实际派发前，以及产物生效的同一写事务内分别核验。解绑再重连不能让旧任务恢复许可。网络请求期间不持有 SQLite 写事务。
3. 复用现有任务、事件和账本。新增逻辑放在 `podcast/` 子模块。覆盖缓存复用、最后一句在途撤销、修改台词、取消、崩溃重开、重复点击和重试。失败时不覆盖旧媒体，处理迟到返回的临时资产。桌面明确显示已发几句与未发原因。
4. 只修 T01 后，联合脚本仍有 T03 报告和 T07 用量断言。逐字段判定 T01 的 `control`、`preRevoked`、`duringDispatch`、`duringPublish`，再验账本和旧文件。保留整体失败，不降低其他检查。

```powershell
Remove-Item Env:ON_CORE_BIN,Env:ON_PROJECT_ROOT,Env:ELECTRON_RUN_AS_NODE,Env:ON_JOB_CONCURRENCY -ErrorAction SilentlyContinue
cargo build --locked -p open-notebook-core
if ($LASTEXITCODE -ne 0) { throw '核心构建失败' }
$review = 'agent-handoff/history/r4-20261215/R4/verification'
node "$review/report-podcast-probes.mjs" --enforce
$combined = $LASTEXITCODE
node --test --test-concurrency=1 tests/podcast-segments.test.mjs tests/podcast.test.mjs tests/podcast-voice.test.mjs
$podcast = $LASTEXITCODE
Write-Output "联合检查 $combined，正式播客回归 $podcast"
```

### 同期可以分开的修复

- **普通报告 T03，关联 R3-T02/T06/T16。** 用 `42 ms` 正例、`98765 ms [1]` 错数、扩大到所有设备、正文中的“来源”标题及其后的局限段验证。[解析](../../crates/notebook-core/src/artifacts.rs#L191)和[状态赋值](../../crates/notebook-core/src/artifacts.rs#L1000)分层处理。编号可解析、引句存在、事实受支持应分别报告。无法核实时保留正文，明确待核对。子模块处理分段与逐主张校验，新增报告和局部重做共用。
- **记忆 T04，关联 R3-T11/T13/T29。** 同会话、换本、重开、修改原笔记和禁用后检查整个请求。明确区分“历史仍可见”“以后不自动带入”和“删除历史”。预算按真正发送的消息验证。未经本人许可，阅读行为或 AI 生成内容不得成为长期写作偏好。
- **学习 T05，关联 R3-T18/T19/T20。** 同一份三题只答一题。结果保留一次已提示的错误和两次未答，助记信息不因答错消失。再测未交卷、全空、提示后改对、独立答对、旧库未知与复习重放。不得把旧记录批量改判为掌握。
- **输入与展示 T02/T06/T08。** 先锁定相同文件的不同解析结果、缺失值与负数、旧版本重开。比较快照、正文、统计、图形、导出与迁移回读要逐项对照。来源已主动删除时尊重删除边界，不为通过历史回跳测试恢复私人内容。

多人并行只用于开发分工。共享路由、事务、公共类型、测试注册、迁移和台账由一名集成者负责。其他工作线各自拥有领域模块与测试文件。文件所有权参考[原手册的分工表](../history/r4-20261215/R4/19_AGENT_IMPLEMENTATION_GUIDE.md)，不要同时构建同一核心或在性能测量期间并行测其他任务。

<a id="path"></a>

## 3. 让产品最终能帮助人读进去、读懂、写得像自己

**第一份真正可体验的成果**　两篇对同一问题有不同结论的文章、一条用户批注、一个新情境。先给出一个需要判断的问题，让读者做预测。随后呈现原始证据、口径差异和不能外推的条件。读者可随时回原文、自行写下一句话，之后在不同情境中验证是否理解。先用确定性样本贯通一次，再扩成 20 篇。验证用户是否理解由本人实际操作决定。

| 阶段 | 用户拿到什么 | 可交付边界 |
|---|---|---|
| A · 先保证判断可信 | 来源撤回后停止后续使用，数值有依据，未答不误判，图表与原数据一致 | T01–09、T21。冻结当前反例和对照，明确失败状态。T21 先登记指标和数据采集，真人结果单独等证据 |
| B · 第一篇能学进去的报告 | 同一修订具备报告、可分层阅读的网页、一次可调整条件的演示、可跳过的自我解释与迁移题 | T10–15。覆盖 20 篇中已选、未选、解析失败的来源。短版也保留关键限制。原文、练习和再次打开可串联。T11 前只用本次明确设置 |
| C · 理解读者和作者 | 按知识基础展开解释，区分写给自己、组会和决策者的文体。100 篇加 5 份材料时只重审受影响处 | T16–19。本人原作、引用、AI 稿和编辑动作分开。一次纠错不变成风格。按作品族隔离 14/3/3，证据与观点变化要本人确认，保护手工修改 |
| D · 验证长期价值 | 低打扰提示、可关闭的偏好、可恢复的专题与长期成果 | T20、T22，回看 T21。建议默认关闭。按[评估协议](../history/r4-20261215/R4/evaluation_plan.json)可做 8 对、16 个互不复用的材料包，分 D0/D1/D7/D30 观察。重点看 D7 迁移与净改稿时间。尚未开展用户试验 |

**保留与取舍。** 使用现在的 Rust、SQLite、React、Electron。报告、可交互文章和简短版引用同一份主张与来源版本。先做受控组件和可离线阅读的回退正文。记忆选择带上来源、适用任务、确认记录和可撤销标识。本人可看、可改、可撤回，不自动跨本汇总私人材料。暂不增加新 Agent 运行时、独立任务库、任意网页脚本和训练流水线。R4-T01 是当前 T17 的具体回归，报告与阅读仍是后续产品主线。

### 增量对照表

仅供查阅。第三列是关联的 R3 票，第四列才是 R4 内部的前置增量。实时状态请查 [STATE](../STATE.json)。原卡的完整实现、反例、风险和回滚见[任务卡](../history/r4-20261215/R4/22_TASK_CARDS.md)。每组先固定失败样本，行序不代表可以跳过前置条件。

| 阶段 | R4 建议 | 关联 R3 | R4 前置 | 评估 |
|---|---|---|---|---|
| A · P0 | R4-T01 播客每句派发与发布复核 | T17、T09、T13 | 无 | Q23 |
| A · P0 | R4-T02 阻止跨正文派生内容错绑 | T03、T05、T14 | 无 | Q02、Q21 |
| A · P0 | R4-T03 给报告的每个主张核证 | T02、T06、T16 | 无 | Q01、Q02、Q03 |
| A · P0 | R4-T04 让撤销覆盖历史与输出预算 | T11、T13、T29 | 无 | Q17、Q18、Q19 |
| A · P0 | R4-T05 分离未作答、帮助和判分 | T18、T19、T20 | 无 | Q09、Q11、Q15 |
| A · P0 | R4-T06 图表与分析结果共用同一序列 | T24、T25 | 无 | Q01、Q22 |
| A · P0 | R4-T07 统一预算、并发与重试身份 | T13、T29、T26 | T01 | Q19、Q23 |
| A · P0 | R4-T08 版本保留、备份与迁移清单 | T14、T15、T22、T23、T25 | 无 | Q02、Q24 |
| A · P1 | R4-T09 把检索成本拆成可复算阶段 | T12、T31 | 无 | Q21、Q25 |
| A · P0 | R4-T21 以学习与修改结果验收产品 | T10、T14、T15、T23、T30、T31、T01 | 无 | Q01、Q08、Q10、Q11、Q13、Q18、Q25 |
| B · P1 | R4-T10 范围内先排名再取原文 | T12、T31、T11 | T09、T02 | Q21、Q25 |
| B · P0 | R4-T11 最小画像与可撤销依赖 | T11、T18、T23 | T04、T08 | Q16、Q17、Q18、Q19 |
| B · P1 | R4-T12 一份报告的证据计划与编辑 | T11、T16、T14、T15、T33、T04 | T02、T03、T07、T08 | Q01、Q02、Q03、Q04、Q05、Q07、Q23 |
| B · P1 | R4-T13 可回退的文章规格与离线阅读器 | T16、T21、T25、T07、T08 | T06、T12 | Q02、Q06、Q08、Q22 |
| B · P1 | R4-T14 测量独立解释和迁移 | T18、T19、T20 | T05 | Q09、Q10、Q11、Q12 |
| B · P1 | R4-T15 把下一步接回原文 | T18、T19、T20、T21 | T14 | Q08、Q11、Q26 |
| C · P1 | R4-T16 阅读深度和个性化预览 | T11、T18、T21 | T11、T13、T14 | Q06、Q08、Q16、Q19 |
| C · P1 | R4-T17 可信作者样本与修改归因 | T16、T21、T23 | T11、T03 | Q13、Q14、Q15、Q17 |
| C · P2 | R4-T18 按体裁应用风格并盲评 | T16、T23、T29 | T17、T12 | Q13、Q14、Q15、Q19 |
| C · P1 | R4-T19 专题差异、局部修订和断点恢复 | T03、T06、T15、T16、T21、T33 | T12、T11、T13 | Q02、Q03、Q07、Q26 |
| D · P2 | R4-T20 低打扰建议和本地周回顾 | T13、T19、T21 | T15、T16、T19 | Q16、Q20、Q26 |
| D · P1 | R4-T22 单用户恢复与发布演练 | T22、T23、T24、T25、T26、T30、T31 | T08、T11、T13、T21、T07 | Q18、Q22、Q23、Q24、Q25 |

### 阅读顺序

- 产品判断看 [00](../history/r4-20261215/R4/00_EXECUTIVE_SUMMARY.md)、[01](../history/r4-20261215/R4/01_CURRENT_CODE_AUDIT.md)、[02](../history/r4-20261215/R4/02_PRODUCT_VISION.md)。[03 研究](../history/r4-20261215/R4/03_LATEST_RESEARCH.md)和[04 竞品](../history/r4-20261215/R4/04_COMPETITIVE_ANALYSIS.md)按原文时间与版本理解。
- 个性化看 [05 架构](../history/r4-20261215/R4/05_PERSONAL_AGENT_ARCHITECTURE.md)、[06 记忆](../history/r4-20261215/R4/06_MEMORY_SYSTEM.md)、[07 阅读](../history/r4-20261215/R4/07_PERSONALIZED_READING.md)、[08 写作](../history/r4-20261215/R4/08_PERSONALIZED_WRITING.md)。
- 用户体验先读 [20 同源四稿](../history/r4-20261215/R4/20_EXAMPLES_AND_PROTOTYPES.md)并打开 [Study.html](../history/r4-20261215/R4/Study.html)，再看 [09 报告](../history/r4-20261215/R4/09_REPORT_GENERATION_ENGINE.md)、[10 交互文章](../history/r4-20261215/R4/10_INTERACTIVE_LEARNING_WEB.md)、[11 学习](../history/r4-20261215/R4/11_LEARNING_INTELLIGENCE.md)、[16 三个场景](../history/r4-20261215/R4/16_UX_AND_INTERACTION.md)。
- 工程落地看 [12 检索与证据](../history/r4-20261215/R4/12_RETRIEVAL_AND_EVIDENCE.md)、[13 模块](../history/r4-20261215/R4/13_ENGINEERING_ARCHITECTURE.md)、[14 数据库](../history/r4-20261215/R4/14_DATABASE_DESIGN.md)、[15 性能](../history/r4-20261215/R4/15_PERFORMANCE_OPTIMIZATION.md)。
- 派工与评价看 [17](../history/r4-20261215/R4/17_QUALITY_AND_EVALUATION.md)、[18](../history/r4-20261215/R4/18_DEVELOPMENT_ROADMAP.md)、[19](../history/r4-20261215/R4/19_AGENT_IMPLEMENTATION_GUIDE.md)、[21](../history/r4-20261215/R4/21_VERIFICATION.md)、[22](../history/r4-20261215/R4/22_TASK_CARDS.md)。优先用[当前执行手册](../PI_AGENT_GUIDE.md)中的 Windows 命令和工作树已有脚本。

<a id="evidence"></a>

## 4. 本机核对结果

**来源身份**　整合前 Git HEAD `23b627f218cfa12c9ba1558a7d4b48c57f301f16`。原包清单所列的 2,505 个文件与 Git 跟踪路径集合相同，逐文件 SHA-256 与当时的工作树全部相符，668 个核心索引也全部相符。交接文件在本次整合中有变动，未来比对应使用上述历史提交，不应要求开发后的源码仍然保持旧摘要。桌面 R4 ZIP 的摘要与 Pro 收到的源码 ZIP 摘要是两个不同概念，见[本机收件记录](../verification/r4-intake-20261215/intake.json)。

**资料与能力的区别**　原包 96 个文件中的 95 份内容经 SHA256SUMS 验证，清单本身另行固定摘要。交付校验已用 jsonschema 4.25.1 在隔离测试目录运行。三类合成场景、12 个变异、文章正例和 10 个负例、模型样例与临时内存 SQL 检查通过。测试重新创建了 97 张现有表并叠加 11 张草案表，未运行真实迁移。项目原有 15 份定向套件合计 **118 项通过，0 失败、0 跳过**，见[校验和现有回归](../verification/r4-intake-20261215/checks.txt)。

**Windows 复现**　读取并检查目标脚本后，使用现有 Windows 核心 `625c3123d078…`、Node v26.13.1、临时 SQLite 与合成回环服务，运行 7 组。四组带强断言的检查均退出 1，三组采集退出 0。全部输出见[现场日志](../verification/r4-intake-20261215/windows-probes.txt)。采集成功不等同于产品行为符合预期。

| 脚本及模式 | 实际现象 | 关联建议 |
|---|---|---|
| `report-podcast-probes.mjs --enforce` | 7 条中 2 条对照通过，5 条失败。在途解绑后仍发 2 次且发布。原文 42 ms，模拟模型写 98765 ms，报告标成 supported，“来源”后的局限消失。实发未带上限，账本记录 8192 | T01、T03、T07 |
| `workspace-probes.mjs --enforce` | 10 条中 2 条对照通过，8 条失败。并发设 1，模拟服务峰值 3。同键换来源取回旧结果。图值 20 与表值 40 冲突，非法筛选未拒。迁移恢复表 1、分析 0、交互页 0，清单没说清去向 | T06、T07、T08 |
| `import_identity_probe.mjs --strict` | 使用项目 PDF 原件及两份模拟提取正文。不启用嵌入时，A 的正文配上 B 的洞见且可以搜到。相同正文对照正常，启用嵌入时检测到冲突 | T02 |
| `comparison_gc_probe.mjs --strict` | 在已经停止的临时库中切换合成版本指针并真实重启，保存比较仍指旧版，旧版读取从 200 变 404，当前版 200。不能外推到所有正常重解析 | T08 |
| `probe.py` | 删除偏好后同会话的历史 assistant 仍带标记，新会话没有。原笔记更新后旧记忆仍入请求。三题只答一题且看提示，三条都成错误且未记帮助。折线数据含缺值和负数，导出与预览字节一致但图形错误 | T04、T05、T06 |
| `learning_policy_probe.py` | 合成时间。相同题干不同 ID 间隔 24 小时、第一条时间损坏、答错后 1 小时再答对等情形均可能回到 demonstrated | T14、T15 |
| `mixed_search_probe.mjs` | 4,000 段。默认查询中位约 39 ms，限定同一批资料约 159 ms，加一条无关笔记后默认约 173 ms，显式仅资料约 43 ms。向量与混合查询均用回环模型 | T09、T10，单次微型观察，不能作为 10 万性能结论 |

**分级处理。** 优先比较相同平台、构建和输入的结果。包中 Linux 无头运行的网卡、窗口和安装检查失败保留其环境标签，不能直接推翻 [Windows 14 步回执](../verification/gates-20261215/gates-full/20261215-075218/GATES.md)，也不能忽略已在两边重现的问题。真实性能、真实模型与费用、安装升级、百万规模产品验证、人工盲评、长期学习结果及跨平台验证各自留证。本次没有运行上述外部项目，未更改产品程序、正式门禁或原有票状态。

## 5. 后续回执

每个改动使用新目录 `agent-handoff/verification/<日期与原票及增量号>/`，记录 R3 ID、R4 ID、Q 指标、样本、源码及核心摘要、修前修后、退出码、未覆盖项和回退方式。用产品输出填充评测协议，禁止把合成示例标作产品或真人通过。验收脚本如果同时覆盖多个问题，只能对实际验证的子项下结论。

参考包不可直接改写，扩充或修复应用应落在当前工程。先跑目标测试，然后按 [Pi 手册第 8、9 节](../PI_AGENT_GUIDE.md#pi-8)做全量门禁与回执，更新 STATE、WORKLOG 和相关原票记录。再次运行 R3 与 R4 两项一致性检查。
