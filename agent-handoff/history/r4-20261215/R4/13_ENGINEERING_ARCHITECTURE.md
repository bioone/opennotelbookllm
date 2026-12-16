# 13　让同一次学习活动在各模块含义一致

**建议保留单进程 Rust 业务核心、一个本地 SQLite 工作区、Electron 系统桥和 React 渲染器。** 单用户环境的主要成本来自重复选材、模型调用、多份状态失配与历史修订兼容。当前不需要 Python 常驻服务、消息队列、外置向量库、图数据库或多 Agent 调度框架。一次提问可以很短，一份持续演化的讲义可以很长，两者应共享权限、证据和修订检查。

本章为迁移方案。第 01 章记录现状和复现实验。下面的目录和接口均为建议，附带的 [SQL 草案](contracts/pla_proposal.sql)供对照，实施时由集成者确定迁移号。

## 一、先固定不可破坏的约束

1. **数据归属**　Rust 在本地解析每个 ID 的真实归属。Electron 只负责系统能力与可信请求转发，React 展示用户选择。用户撤销一条来源关联或记忆后，仍在排队的相关操作不能在下一次派发使用它。已在途的请求不能承诺撤回。
2. **同一观察版本**　一次调用的证据、选材统计、模型能力和预算来自同一个冻结计划，引用验证仅查实际发出的片段。保存修订前重新验证。来源可用、摘录匹配、数字相符、逻辑支持和用户批准分开表示。
3. **单一写入者**　题目答卷拥有原答与帮助记录，学习投影不改原答。作品拥有修订，目录只读。记忆保存表达偏好和目标，不能生产研究事实。导出器读取指定修订，绝不重新问模型。
4. **不自动重发**　客户端断线不等于请求失败，取消订阅和取消任务是两个动作。无可靠远端结果时保留已发生的计量，显示未知，后续操作由用户决定。相同键的不同意图不能静默复用。
5. **故障边界**　磁盘不足、模型响应不合法、学习投影重建失败均不能覆盖上一份有效成果。网络与模型推理期间不持有 SQLite 写事务。第一版只做一个核心可验证的纵向流程，再迁移其他入口。

## 二、模块边界与依赖方向

下表从调用方到被调用方排列。所有新增目录先作为同一 crate 内部模块，Rust 通过私有类型和有限的 pub(crate) 暴露操作。只有出现独立编译、跨程序复用或隔离依赖的实证后才拆 crate。

| 模块（相对于 crates/notebook-core/src） | 负责 | 可以依赖 | 应禁止 |
|---|---|---|---|
| `api/`、各域 routes | 解析 DTO、映射 HTTP 状态、受理命令、构建读模型 | 领域用例及只读投影 | 直接拼提示、推断用户学习状态 |
| `study/` | 跨域用例，把 TaskBrief 变为一次确定的计划与少量步骤 | context_plan、学习和个人画像查询、已有任务框架 | 新建第二个工作流引擎，写多份任务状态 |
| `personalization/` | 从明确的信号构建候选，审阅、撤销、按范围取有效偏好 | pla_scope、pla_signal、pla_memory、pla_basis、pla_dep 等，学习只读观察 | 从资料或 AI 回答抽取用户自述，把停留时长当熟练度 |
| `evidence/`、`grounded_reply/` | 受权限约束的定位、归属与结构化主张验证 | 来源、笔记、摘录值对象及检查规则 | 为了修复错引去全库补找无授权文本，访问外部模型 |
| `context_plan/` | 基于任务目标、取证范围、模型窗口与可选偏好分配预算 | 类型明确的候选集和配置快照 | 写用户画像或扩大资料范围 |
| `artifacts/`、`research_reports/`、`slides/`、`podcast/` | 各自的内容生命周期、审核、修订、导出 | 公共证据与发布约束，现有任务、数据访问 | 分别复制权限策略与模型计费逻辑 |
| `learning/` | 记录机会、原答、帮助、评分、证据、复习和理解投影 | 题目与内容修订引用，少量跨域查询 | 以打开、看过或自评直接提升掌握 |
| `jobs/`、`job_steps/`、`usage_ledger/` | 受理、持久状态、步骤、预算、取消、事件游标 | SQL 和领域发来的命令描述 | 了解每种文体的结构或直接调用 UI |
| `providers/`、`egress.rs` | 协议适配、能力配置、发送前策略与回执 | 连接快照、派发许可、传输实现 | 隐式升级授权、自动切到云端或无限重试 |
| `store/` 与模块内 repo | schema 和少数跨域原语、各域 SQL 实现 | SQLite 和值对象 | 引入 React/HTTP 状态模型，变成全局业务服务 |

**具体编译边界。** 当前 `notebook_chat.rs:5` 引用 `api::rank_chunks`，底层会话依赖传输入口。先把 `api.rs:645–822` 的候选与排名移到 `retrieval/rank.rs`，让两边调用它，保留 SQL 选择范围和排序回归。当前 `usage_ledger.rs:57–59` 读取研究最大轮数，`usage_ledger/studio.rs` 又了解不同任务类型。用 `JobPolicy` 在受理时给出最大派发数、允许能力和预算所有者，旧 job 由适配器求值。这样新增讲义不会修改每个计量分支。

## 三、文件级迁移清单

LF 行数来自[静态索引](evidence/worktree-index.csv)，包括测试。以职责、测试边界和耦合度决定拆分，避免只为缩短文件搬动代码。

| 现有文件 | 保留在原处 | 分步移动到 | 首要回归与回退 |
|---|---|---|---|
| `store.rs` 2460 | 初始化门面、旧签名转发 | `store/bootstrap.rs` 13–270 的升级与恢复分开，`identity.rs` 277–530，`versions.rs` 625–771，`blocks.rs` 1156–1338，`scoped.rs` 1378–1600，`turns.rs` 1710–1855，`cells.rs` 1938–2027。旧 DDL 与数据迁移顺序不改 | 老库启动、复开、文档哈希、选源及 JSON 快照同值。先保留原函数路径转发，移动提交可单独回退 |
| `api.rs` 1438 | router、鉴权、请求上限和错误映射 | 沿用已有 `api/notes.rs` 方式，分出 `api/workspace.rs`、`api/sources.rs`、`api/sessions.rs`、`api/providers.rs`。导入页校验放来源域，转化执行转入 transformations | API 方法、路径、返回码、错误 code 和旧载荷快照一致。新旧路由不能同时受理同一 POST |
| `artifacts.rs` 2107 | 模块门面与共享类型 | 保留 submission/schedule/reuse。将 191–364 的 Markdown 兼容解析放 `artifacts/legacy_markdown.rs`，649–1012 拆 `prepare.rs`、`publication.rs` 与 `claims.rs`，1078–1319 放 `revision.rs`，1320–1718 放 `exchange.rs`。新增 `article.rs` 只组装带引用的块 | 用同一输入比较旧文可读性和修订 ID。新验引文失败退为待复核，不能退回旧 supported 判定 |
| `slides.rs` 2135 | 移动前先保护 page_sync、draft、plan_check、content_plan、export_evidence | 830–1097 移 `slides/page_actions.rs`，1098–1171 与 1269–1315 为 `export_gate.rs`，1357–1751 拆计划命令、生成合并、重排，1752–1875 拆 `pptx.rs` | 两种导出对同一证据得到同样结论，删页不复活，手改不丢，未变页旁白哈希不变。先跑 slide-plans、slide-draft、PPTX 解包回归 |
| `providers.rs` 2092 | ProviderSnapshot、公用状态映射、已有 streaming 和 media 子模块 | 196–391 为 chat 协议，392–514 为 embeddings，515–648 为 speech，649–818 为 capabilities，819 以后按网页读取、字幕、检索拆开。新增 `providers/dispatch.rs` 作为受控的发送入口 | 四种协议实际请求体、输出上限、超时、用量未知和凭证作用域。先移动纯构造函数，保留原公开签名 |
| `job_steps.rs` 1356、`jobs.rs` 871 | 现有 job 状态及共享事务 | `job_steps/recovery.rs`、`events.rs`、`digest.rs`、`scheduler.rs`，`jobs/admission.rs`、`jobs/dispatch.rs`。复用 studio_jobs 的票据思想，逐域替换自建受理 | 重复命令、取消前后、任务中心分页、重启后未知远端不重试。已有 job 仍能读和取消 |
| `research_reports/comparison.rs` 1283 | group / verdict 对外门面，保留 comparison_saved 与 measurements | `comparison/locator.rs`、`candidate.rs`、`decision.rs`。原始观测和值归一化分别存，定位代码供主张核验复用 | 强制多指标消歧，同表重排、换单位和旧版本回跳 |
| `podcast.rs` 842、`video.rs` 2010 | 现有 timeline、scope 和视频预检、发布模块 | 优先 `podcast/voice_guard.rs` 和 `podcast/clip_cache.rs`，再将 video 的文件准备与可播放性判断分离。保持音频和影片各自的格式验证 | 首句解绑、进程终止、缓存损坏、同连接换端点、旧时间线只读。失败只清理本次暂存文件 |
| `transfer.rs` 1597、`workspace_backup.rs` 1355、`portable_copy.rs` 762 | 保留整库与单本两个协议 | `transfer/inventory.rs` 定义对象纳入规则，`transfer/remap.rs` 集中 ID 重映射，`workspace_backup/assets.rs` 只做原件清单与校验 | 对象逐类计数，空库复原、旧包反复导入不串号、恢复中断保住原目录 |

### 桌面端

- **先从叶组件搬。** `App.tsx` 2060 行。把 1333–1443 的备份与连接设置放 `settings/`，1444–1490 和 1819–2024 的引用详情放 `reader/evidence/`，1491–1818 的 SourceDialog 拆为 `reader/SourceReader.tsx` 与 `reader/useReaderLocation.ts`。保留 `PdfViewer.tsx`、`EpubReader.tsx`、`VersionPassage.tsx` 现有定位能力。每次只搬一组，键盘回跳、焦点、选段和未发草稿必须先有回归。
- **再改容器。** `App.tsx:193–249,488–507,985–1228` 逐步缩为 Shell、WorkspaceProvider、DialogHost。以 `{notebookId, sessionId, revisionId, viewGeneration}` 校验异步回写。复用 `useNotebookTurn.ts`、`useStudioTask.tsx`，新增单个应用内 job 观察器，合并 TaskCenter、App 与各生成页的重复轮询。按 job_id 和 seq 去重，先取事件再读有变化的摘要。切本终止旧视图订阅，任务继续归原本。新组件放 `reader/`、`article/`、`personalization/` 下，类型按领域拆出，`types.ts` 暂保留 re-export。
- **最小化特权层变化。** `electron/main.cjs:213–223,312–365` 的请求校验、隔离和自定义协议保留。`electron/policy.cjs:139–145` 有重复外发规则，合并时加路由枚举检查。为新增方法提供允许及拒绝测试，桌面桥不需要暴露另一个任意网络客户端。已有 `preload.cjs` 的结构化错误码沿用。主窗口只渲染可信 React 组件；离线 HTML 沿用受限预览或独立受控导出，不能因新交互内容放开 preload。
- **多窗口不是第一阶段依赖。** `electron/main.cjs:332,358–360` 当前单窗、单实例。`docs/desktop-accessibility.md:95–103` 已标多窗口草稿隔离未跑。先用两个客户端请求模拟旧修订与迟到响应，真实双窗口另列条件，不宣称完成。首屏与长列表在真实桌面窗口测，单独记录可见和无头环境。

## 四、最薄的公共契约

以下是 Rust 模块之间的建议签名，说明数据所有权和错误边界，并非可直接编译的补丁。外部字段以第 05、06、09、10、14 章约定为准，示意类型无需逐一建表。

~~~rust
fn prepare(tx: &Transaction, brief: &TaskBrief) -> Result<Plan>;
fn verify_scope(tx: &Transaction, stamp: &ScopeStamp, epoch: u64) -> Result<()>;
fn compile(plan: &Plan, input: &EvidencePack, teach: &TeachingPlan) -> Result<RequestDraft>;
async fn dispatch(ctx: &RunContext, draft: RequestDraft) -> Result<DispatchReceipt>;
fn assess(input: &EvidencePack, draft: &Candidate) -> Result<Vec<ClaimDecision>>;
fn publish(tx: &Transaction, expected: &RevisionGuard, value: CheckedCandidate) -> Result<ResultRef>;
~~~

| 业务消息 | 必需约束 | 典型拒绝 |
|---|---|---|
| TaskBrief / Plan | 操作、明确范围、读者与目标、预算、外发权限、个人化选择、输入修订集。计划返回实选、缺口及原因 | 空范围、未知协议、预算不足不得扩成全本 |
| RevisionGuard | 工作区代次、当前本、来源关联和解析版本、派生偏好依赖及 consent_epoch、基修订、提示与模型配置摘要 | 来源改绑、已撤销、旧窗口，返回可解释冲突和可保留的用户草稿 |
| RequestDraft / DispatchReceipt | 规范化操作摘要、任务和步骤、能力、目的地类别、实际材料引用、输入估算方法、发送上限、是否已派发、回执状态、供应商计量 | 预留不足不调用，收不到结果保留 unknown_remote。不要把完整请求写进任务事件 |
| ClaimDecision | 稳定 claim_id、归属、支持和反证锚点、数值判定、语义审阅状态 | 定位失败可保留草稿，不能声称已核实。用户观点不进入原文事实池 |
| ResultRef | kind、实体 ID、固定修订、必要时具体单元 ID。旧无修订对象标示为旧格式 | 旧修订找不到时返回失联信息，不自动跳到当前成品 |

**兼容 API 路线。** 保持 `POST /api/notebooks/{id}/artifacts` 与 `/research-reports` 各自语义，新客户端在受支持版本传明确 brief 和 scope。旧服务可能忽略未知 JSON 字段，不能只靠添加字段假设授权已经生效。由客户端先核对能力版本；涉及更严格范围的操作若能力不匹配则停在预览。沿用 `GET /api/jobs/{id}`、`/steps`、`/events?after_seq=`、`/usage` 和现有取消端点。长命令统一 background + client_request_id，旧同步适配器等待同一任务，避免双派发。新错误 code 由 Rust 映射现有 ApiError，经 IPC 透传，React 按 code 分支，不能匹配中文正文。

## 五、最容易做错的四条写入链

**派发与撤销。** 根任务不持有叶请求的唯一许可。调度器只负责排队，按本轮转。每个真正发送的叶请求统一取得并发许可，查版本和授权，做短事务预留，登记派发代次，在允许发送与撤销之间建立串行顺序。撤销操作等待该短临界段退出后再返回成功，网络等待不持有数据库锁。失效后不再发下一句、不再流式显示旧结果、不能写入当前版本。已发未确认保留记录，未用预留释放。若暂时保留原有整任务占槽，先让漏掉的深研补槽，随后一次性切换到叶请求持槽。两种方式混用会在并发为 1 时自锁。

**证据与内容。** 候选选择、版本和可读权限在一致快照内确定。长文本抽取在锁外，派发前校验，发布事务再校验。按 stable block ID 三方合并 base、本地、拟议版；两边都改且不同则显示差异。当前修订指针、artifact_revisions、artifact_evidence、pla_claim、pla_anchor、pla_article、依赖及 job 完成事件原子提交。旧 HTML 或 Markdown 保留原样，旧“supported”只说明历史展示标签。严禁迁移脚本直接补 checked。

**复习与推断。** 保留原题和帮助事件，按答题时刻、版本和题族投影。不确定是否答过或求助过时选择 unknown，空答为 omitted。偏好和知识证据有不同来源，删除某一条偏好只撤销有关依赖。用户选择删除原记录时，相关个人投影、历史重注入资格、缓存和待跑任务同时失效；保留用户自有文档的可见状态与允许再次作为上下文是两项决策。

**大对象与备份。** 借用 `podcast.rs:768–802` 的临时文件、同步、唯一目标名及事务挂接策略，提交失败后按引用清理孤儿文件，不能覆盖旧版。整库沿用 `workspace_backup.rs:736–772,856+` 的 VACUUM INTO、受管原件与清单校验及 `electron/workspace-backup.cjs:80–131` 的恢复日志和回退。恢复前预览工作区身份、记忆与授权影响。恢复后先进入未外发、未注入、预约暂停的核对状态，再允许用户启用。现有 `electron/main.cjs:154–179` 成功后恢复调度，要避免旧备份中的过期授权直接驱动已到期任务。

## 六、迁移顺序和退出条件

| 批次 | 工程动作 | 放行条件 | 可逆性 |
|---|---|---|---|
| 0　记录原状 | 固定旧库、旧包、导出字节及任务事件，新增第 01 章反例与正对照 | 确认真实复现、无污染的本机 mock，运行产物标明二进制哈希 | 仅测试和文档 |
| 1　收紧语义 | 原地修复错误支持、撤销、数值、漏答、计量失配、分析步骤与历史引用，不同时大搬文件 | 新反例转绿，现有正对照、旧库恢复不回退 | 关闭新功能保留更严格检查；紧急时退为只读或待审 |
| 2　抽取纯逻辑 | 按上表逐域拆分，无新依赖。统一范围、派发和发布三个检查点 | 新旧读路径对固定样本同值，HTTP 与桌面桥协同，取消后无第二次调用 | 适配器切回原读路径，写入始终单路 |
| 3　增量数据模型 | 当前 v53 后由集成者单一分配，参考 `store/schema_v53.rs` 的迁移方式。新表仅按所需功能分批加入 | 首开、二开、升级中断、旧记录无法解析、降级到旧程序拒开、整库回退演练 | 关闭功能不删表；真正回退旧程序使用升级前工作区副本，禁止手改版本号 |
| 4　讲义纵向验收 | 同一资料分别经普通报告和深研到交互阅读、局部改写、迁移题、数日后回访 | 引文、事实、读者修改与授权一致，至少一个真实技术主题通过人工核验 | 旧作品继续通过可信 Markdown 阅读；新文章失效时展示有出处的静态正文 |
| 5　优化与扩展 | 将瓶颈观测迁入规范性能门禁，按结果向其他媒体复制 | 首查与大库操作达门槛，且正确性、旧回跳及学习反馈无损 | 关闭可重建索引或新渲染路径，保留原始记录 |

**两处持续性能成本。** `lib.rs:295–324` 保留至多 8 个空闲只读连接，但未限制并发打开的只读连接数。增加有界读许可与排队时长观测，先分离长查询和前台短事务。`lib.rs:330–337` 的 session_locks 保存强引用，持续新增会话和媒体资源时应做生命周期回收。优先用 Weak 加清扫和并发竞态测试，不能盲删仍有人持有的锁键。两项均为静态风险，先跑长时混合负载再决定优化投入。

实施时所有新计划共用一个接口负责人。优先级与多 Agent 文件分配见[第 18 章](18_DEVELOPMENT_ROADMAP.md)和[第 19 章](19_AGENT_IMPLEMENTATION_GUIDE.md)。重构成功的标志是一个入口的证据或授权规则改变后，其余入口能用同一组反例发现不一致。
