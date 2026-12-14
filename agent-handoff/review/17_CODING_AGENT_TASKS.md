# Coding Agent 任务卡

全部35票当前planned；首票T01，首个产品代码票T02。主数据为development_backlog.json；优先级不表示所有P1同时阻塞远期设计。

## R3-T01 · 统一唯一交接入口与可验证台账

阶段 M0；P2；预计 0.5–1 人日。依赖：无。

功能：G01, G59, G61；问题：R3-I11；验收：R3-E01。

**改造位置：** AGENT_START_HERE.md；agent-handoff/STATE.json；scripts/check-handoff-consistency.py；agent-handoff/review/development_backlog.json

**实施：** 将 R3 计划接入受控工作树；旧 R1/R2 指令保留到 history 并明确日期。活动入口只包含一个 first_task 和 next_action，校验 JSON 引用、任务 DAG、源码版本和历史标识，不靠关键词存在性。

**接口/迁移：** 只改交接资料与校验脚本；产品 schema 不变。

**验收：**

- 新 agent 只读活动入口即可得出 R3-T02 为首个产品代码任务
- 当前票/next_action 不再指向 v48 或 T03-A
- 保留旧回执且不冒称其 SHA 对应当前 ZIP
- 校验器能拒绝注入的互相冲突当前队列

**命令：**

- `python scripts/check-handoff-consistency.py`
- `python ../checks/verify_delivery.py --structure-only`

**风险：** 错误删除历史会丢失设计上下文。

**回滚：** 保留 history 原件与任务 alias；回退文档提交，不回写产品数据库。

## R3-T02 · 将每条事实主张绑定至自己的引用

阶段 M1；P1；预计 3–5 人日。依赖：R3-T01。

功能：G25, G26, G29, G30, G31, G32；问题：R3-I01；验收：R3-E02。

**改造位置：** crates/notebook-core/src/grounded_reply.rs；crates/notebook-core/src/grounded_reply/measurements.rs；crates/notebook-core/src/evidence.rs；crates/notebook-core/src/notebook_chat.rs；crates/notebook-core/src/source_chat/answer.rs

**拟新增：** crates/notebook-core/src/grounded_reply/claims.rs

**实施：** 按 contracts/CORE_CONTRACTS.md 引入版本化 claim/refs 块，先对每个 claim 的实际 refs 验证，再统一渲染。四个生成入口保持同一 outcome 语义。新自由文本可以保留 unverified 提示，但不能升级 cited；历史数据不追认为已核验。

**接口/迁移：** envelope schema_version 升级；SQLite 是否增字段由兼容存储评估决定，旧记录继续显示原验证状态。

**验收：**

- A=42[1]、B错误42[2]且B原文900不得 cited
- 前置/后置引用、段落、列表、表格正确输入可用
- 同值不同主体、单位换算、条件冲突分别覆盖
- 原四入口 legacy_unverified 风险修复保持
- 流式暂存与最终可保存结果明确区分

**命令：**

- `node --test tests/grounded-refusals.test.mjs tests/claim-outcome.test.mjs`
- `cargo test --locked -p open-notebook-core grounded_reply`

**风险：** 格式修复可能多调模型；按原预算最多一次，失败降级并解释。

**回滚：** 保留旧只读渲染器；回退功能开关不能重新允许跨引用借值。

## R3-T03 · 在同一资料快照内生成证据和范围戳

阶段 M1；P1；预计 2–3 人日。依赖：R3-T01。

功能：G20, G25, G29, G36, G44；问题：R3-I05；验收：R3-E03。

**改造位置：** crates/notebook-core/src/research_reports.rs；crates/notebook-core/src/evidence.rs；crates/notebook-core/src/store.rs；crates/notebook-core/src/lib.rs

**拟新增：** crates/notebook-core/src/research_reports/snapshot.rs

**实施：** 一次受控读事务或同一读取结果产生 evidence+expected_stamp，携带 kind、record ID、version/revision、摘录摘要、locator 和 ownership；发送前拒绝无效所属，发布时对实际送模快照复核。

**接口/迁移：** report/evidence JSON 版本化；旧 v50 报告未知版本字段不伪造；bundle22 输入保持只读兼容。

**验收：**

- 确定性屏障下读取内容后解绑必须停止或重读
- 笔记编辑、同文重解析、source版本变更都不配错 locator
- 模型调用期间变化的已有回归保持
- source/note/insight 类型与身份空间不混
- 导入历史报告显示 snapshot_only

**命令：**

- `运行本票对应生产入口的确定性回归，再运行受影响 Rust/React 编译；第14章列完整集成门禁。`

**风险：** 事务不能跨模型/网络等待；过度锁住写连接会卡界面。

**回滚：** 保留历史快照展示，暂时阻止不完整新发布；不复活跨 await 的隐式一致性。

## R3-T04 · 为每个研究缺口记录结果并继续调度

阶段 M1；P2；预计 1–2 人日。依赖：R3-T01。

功能：G35, G36, G40；问题：R3-I02；验收：R3-E04。

**改造位置：** crates/notebook-core/src/research_reports.rs；apps/desktop/src/LibraryResearch.tsx

**拟新增：** crates/notebook-core/src/research_reports/gaps.rs

**实施：** no_hits/unreadable/duplicate 是单个 gap 的结果。每轮从尚未尝试的 gap 取任务，全局只按预算、总轮数、全部耗尽、取消或明确错误策略停止；保留搜索和读取开销。

**接口/迁移：** report JSON 增可选 gap 状态；旧报告未记录即 unknown，不自动补跑。

**验收：**

- 预算2时A无结果仍搜索B
- A全不可读或重复URL后B仍可尝试
- 只有A时正常结束
- 预算/总轮数不超且无隐式无限重试
- 报告区分未研究和已研究但无证据

**命令：**

- `node --test tests/research-reports.test.mjs`

**风险：** 更多合法搜索会使用剩余预算，必须提前明示。

**回滚：** 保留 round 历史；禁用继续研究时标明停止原因。

## R3-T05 · 批准研究候选时保存用户真正审阅的正文

阶段 M1；P1；预计 2–4 人日。依赖：R3-T03。

功能：G15, G23, G36, G37, G59；问题：R3-I03；验收：R3-E05。

**改造位置：** crates/notebook-core/src/research_candidates.rs；crates/notebook-core/src/research_reports.rs；crates/notebook-core/src/source_library.rs；crates/notebook-core/src/store.rs；crates/notebook-core/src/transfer.rs；apps/desktop/src/ResearchInbox.tsx

**拟新增：** crates/notebook-core/src/research_candidates/publish.rs

**实施：** 共用网页快照发布器，比较 canonical URL 与 incoming digest；同正文复用，不同正文显式创建快照/审阅版本更新或返回冲突。候选记录 approved_version/hash，避免忽略 created 后静默把新正文挂到旧实体。

**接口/迁移：** 新增可空批准版本/摘要字段，旧 imported 标 legacy_unknown；整库及 native 交换同迁移。

**验收：**

- 已存在42ms来源、读入900ms再批准后可回查900ms批准快照
- 同URL同正文幂等
- 不同URL同正文不合并
- 批准前并发刷新按CAS处理
- 重复批准和交换后重开不丢已审阅内容

**命令：**

- `运行本票对应生产入口的确定性回归，再运行受影响 Rust/React 编译；第14章列完整集成门禁。`

**风险：** 直接覆盖共享 source 可能改变其他 notebook。

**回滚：** 优先不可变快照；回滚新入口时保留已创建版本，不删除用户资料。

## R3-T06 · 让报告和候选的最终发布成为一次事务

阶段 M1；P1；预计 1–2 人日。依赖：R3-T03, R3-T05。

功能：G36, G37, G40, G44；问题：R3-I04；验收：R3-E06。

**改造位置：** crates/notebook-core/src/research_reports.rs；crates/notebook-core/src/research_candidates.rs；crates/notebook-core/src/lib.rs

**实施：** 显式短事务覆盖发布范围复核、候选 INSERT、report completed UPDATE，全部成功后 commit。running/failed 状态保留单独生命周期；失败诊断不得留下本次半发布候选。

**接口/迁移：** 通常无 schema 改动；复用同一 Connection 的事务，不把 mutex 当事务。

**验收：**

- 第二个候选INSERT失败回滚所有新候选
- 最终UPDATE失败不留下候选
- 成功发布幂等
- 失败报告可重开且不会自动再调模型
- 历史failed候选只审计不批量误删

**命令：**

- `运行本票对应生产入口的确定性回归，再运行受影响 Rust/React 编译；第14章列完整集成门禁。`

**风险：** 事务边界跨网络会阻塞并延长锁。

**回滚：** 保持失败可读；可暂停新发布，不能返回 autocommit 半成功。

## R3-T07 · 以稳定页身份贯通旁白草稿与场景操作

阶段 M1；P1；预计 1–2 人日。依赖：R3-T01。

功能：G52, G56, G57, G59；问题：R3-I06；验收：R3-E07。

**改造位置：** apps/desktop/src/SlideEditor.tsx；crates/notebook-core/src/video.rs；crates/notebook-core/src/slides.rs

**实施：** 草稿以 page_id 为键；用 scene.page.id 查当前页，操作原 scene 的稳定身份，位置仅用于展示。删页后的历史场景单列已删除状态；重开不串页、不重新生成。

**接口/迁移：** 若目前只有 position 路由，先保持已存 scene position 作为操作ID，后续可加 scene_id 兼容别名。

**验收：**

- A/B生成后删A，B仍显示B旁白
- B重建命中原scene2而非新position1
- 重排、关闭、重开、撤销保持绑定
- 删除页不重绑到其他页
- 实际Electron入口覆盖上述动作

**命令：**

- `运行本票对应生产入口的确定性回归，再运行受影响 Rust/React 编译；第14章列完整集成门禁。`

**风险：** 历史视频包含已删除页，不能自动裁掉历史成果。

**回滚：** 保留原成片与 scene映射；界面可只读历史但不串内容。

## R3-T08 · 将画面、旁白、字幕、音频组成同一场景修订

阶段 M1；P1；预计 3–5 人日。依赖：R3-T07。

功能：G52, G53, G54, G57, G59；问题：R3-I07；验收：R3-E08。

**改造位置：** crates/notebook-core/src/video.rs；crates/notebook-core/src/slides.rs；apps/desktop/src/SlideEditor.tsx；tests/video.test.mjs

**拟新增：** crates/notebook-core/src/video/scene_revision.rs

**实施：** SceneRevision 绑定 page_id/page_hash/evidence_hash/narration_hash/subtitle_hash/audio_hash/review状态。页面依据变更使旧旁白审核失效；数字单位确定性冲突不得发布为ready。新成片全部验证后切换头，旧成片继续可读。

**接口/迁移：** 新增场景修订/摘要与审阅状态；旧无绑定场景标 legacy_review_required，不能逆推音频实际语义。

**验收：**

- 42→99时旧42旁白、字幕或音频不能带新依据标ready
- 旁白哈希不变且页面/证据未变才复用音频
- 重建一场不重写其他场审计
- 中途失败保留完整旧成片
- 语义评测与确定性检查分别记分

**命令：**

- `运行本票对应生产入口的确定性回归，再运行受影响 Rust/React 编译；第14章列完整集成门禁。`

**风险：** 要求重审会增加操作；需清晰列出变更点。

**回滚：** 可停用新重建，保留旧成片与快照，禁止虚假已核对状态。

## R3-T09 · 在所有 TTS 前冻结并核验全部输入音频

阶段 M1；P1；预计 1–2 人日。依赖：R3-T01。

功能：G50, G52, G66；问题：R3-I08；验收：R3-E09。

**改造位置：** crates/notebook-core/src/video.rs；tests/video.test.mjs

**实施：** 对全部 SceneInput 规范化，预检 caller audio key、存在、大小、链接边界和可解码性；冻结受控字节/摘要后再发任何TTS。沿用 RAII 清理，区分用户原件与本次暂存。

**接口/迁移：** 无需业务表迁移；预检计划是本次运行临时数据。

**验收：**

- 第一场需TTS第二场音频缺失时speech调用0次
- 损坏、空文件、路径错误、混合输入均先失败
- 预检后替换文件不能静默使用新字节
- 成功失败取消都清本次暂存并保留上传原件

**命令：**

- `node --test tests/video.test.mjs`

**风险：** 预检解码本身有开销，应限大小与并发。

**回滚：** 回退时禁止混合不安全输入，保留全部用户音频。

## R3-T10 · 修复质量评测器的身份、拒答和场景执行逻辑

阶段 M1；P1；预计 2–3 人日。依赖：R3-T01。

功能：G26, G27, G29, G30, G31, G36, G66；问题：R3-I10；验收：R3-E10。

**改造位置：** tests/eval/run-model-baseline.mjs；tests/eval/model-baseline.test.mjs；tests/eval

**实施：** 导入时保留fixtureID到真实source/version映射，读结构化引用解析；拒答也检查禁止事实；空答单独失败；source_update执行旧→新更新与重开；本地完整fixture跑通authorized分支后再接受真实模型成绩。remote需按既有egress授权，不吞PATCH错误。

**接口/迁移：** 评测结果schema版本化；旧成绩标评分器不适用，不篡改历史日志。

**验收：**

- 正常[1]引用映射到真实source后不误判
- 无法回答但夹带42ms错误必须失败
- 空字符串不能通过withdrawal
- source_update真实经历两版本且gold对应指定状态
- local fixture完整执行到评分、receipt绑定输入模型和源码
- 未授权默认不发remote且正确标NotRun

**命令：**

- `node --test tests/eval/model-baseline.test.mjs`
- `运行本地mock authorized路径及评分器反例；不使用真实付费API`

**风险：** 先修评分器再跑付费模型，避免对错误评分调prompt。

**回滚：** 保留原评测receipt；禁止复用旧错误分数作为产品质量结论。

## R3-T11 · 用任务目标驱动 Studio 证据规划并展示覆盖

阶段 M2；P1；预计 4–7 人日。依赖：R3-T02, R3-T03。

功能：G21, G27, G43, G46, G48, G49；问题：R3-I09；验收：R3-E11。

**改造位置：** crates/notebook-core/src/context_plan.rs；crates/notebook-core/src/studio_evidence.rs；crates/notebook-core/src/quizzes.rs；crates/notebook-core/src/learning_overviews.rs；crates/notebook-core/src/mind_maps.rs

**拟新增：** crates/notebook-core/src/context_plan/studio.rs；apps/desktop/src/ContextCoverage.tsx

**实施：** 复用现有预算/证据验证，把固定前5块+末块采样改为任务类型驱动：问答相关召回、概览章节覆盖、比较角色覆盖。保存实际送模材料与coverage，不足时显示partial；保持quote唯一匹配与发布stamp。

**接口/迁移：** ContextPlan与CoverageReceipt版本化；缓存按source版本/parse版本/任务目标/模型窗口区分。

**验收：**

- 20页中指定第10页的731kPa进入实际messages
- 多资料每份可获必要覆盖，超预算不隐式声称全读
- 4K/8K/128K均保留输出和系统预算
- 引用只能来自实际发送摘录
- UI显示覆盖与漏读范围，重点变化重新规划

**命令：**

- `运行本票对应生产入口的确定性回归，再运行受影响 Rust/React 编译；第14章列完整集成门禁。`

**风险：** 覆盖扩大会增成本；层次摘要也必须保留证据映射。

**回滚：** 保留旧规划策略作明确limited模式，不能隐藏范围限制。

## R3-T12 · 建立可重建的持久词法索引并测规模

阶段 M2；P2；预计 5–8 人日。依赖：R3-T11。

功能：G02, G25, G26, G27, G35；问题：R3-I13；验收：R3-E12。

**改造位置：** crates/notebook-core/src/retrieval.rs；crates/notebook-core/src/store.rs；crates/notebook-core/src/library_search.rs；crates/notebook-core/src/index_rebuild.rs；crates/notebook-core/tests/retrieval_scale.rs

**拟新增：** crates/notebook-core/src/retrieval/lexical_index.rs

**实施：** 优先用SQLite FTS5原型验证与现有中文tokenizer的可比性；索引按generation派生，先scope过滤再取候选并与现有dense/RRF融合。若FTS5无法满足中文/规模需求，再对照Tantivy，不新增第二业务数据库。

**接口/迁移：** 新增派生索引与schema/generation标识；原sources/chunks/versions仍为事实源；升级失败可重建。

**验收：**

- 10k/50k/100k同硬件相同语料冷暖P50/P95/RSS可复现
- 至少100条标注查询与12条marker用例分开计分
- source删除/解绑/编辑重解析不泄漏旧范围
- 索引损坏可从SQLite事实重建并原子切换
- 拟议P95≤250ms单独列为目标，未达到不得写通过

**命令：**

- `运行本票对应生产入口的确定性回归，再运行受影响 Rust/React 编译；第14章列完整集成门禁。`

**风险：** FTS默认分词不能假设适合中文；写放大与索引一致性需评估。

**回滚：** 开关回退原BM25；不能丢原chunk或覆盖历史引用。

## R3-T13 · 把研究与 Studio 接入现有持久任务和事件流

阶段 M2；P1；预计 5–8 人日。依赖：R3-T03, R3-T04, R3-T05, R3-T06, R3-T09。

功能：G34, G36, G40, G62；问题：R3-I19；验收：R3-E13。

**改造位置：** crates/notebook-core/src/jobs.rs；crates/notebook-core/src/job_steps.rs；crates/notebook-core/src/research_reports.rs；crates/notebook-core/src/job_notifications.rs；apps/desktop/src/TaskCenter.tsx

**拟新增：** crates/notebook-core/src/capabilities.rs

**实施：** 以现有jobs/workflow_steps/job_events为底座，给研究/媒体注册CapabilitySpec。UI入口提交同一JobCommand；记录序号事件、result_ref、取消与retryability。可读取已完成结果，未知远端完成状态不得自动付费重播。

**接口/迁移：** 增量扩展job kind与payload schema版本；旧DIGEST_JOB恢复路径保持，不伪装所有阶段都能断点恢复。

**验收：**

- 关窗重开能回到同一job与成果
- 订阅断线按cursor补事件且不重复执行
- 取消发生在publish前后有确定语义
- 进程中断区分安全重试和unknown_remote
- 不存在第二套主workflow数据库
- 预算耗尽保存部分成果和明确原因

**命令：**

- `运行本票对应生产入口的确定性回归，再运行受影响 Rust/React 编译；第14章列完整集成门禁。`

**风险：** 抽象范围过大会变成重写；每次接入一个完整纵向流程。

**回滚：** 按capability开关回退旧入口但保留jobs和结果只读。

## R3-T14 · 补齐复杂文档结构和解析质量评测

阶段 M2；P2；预计 6–10 人日。依赖：R3-T03, R3-T11。

功能：G09, G10, G11, G13, G18, G19；问题：R3-I14；验收：R3-E14。

**改造位置：** crates/notebook-doc-import；crates/notebook-core/src/document_worker.rs；crates/notebook-core/src/anchors.rs；apps/desktop/src/PdfViewer.tsx；apps/desktop/src/EpubReader.tsx

**拟新增：** tests/eval/document-gold

**实施：** 保留原件bytes→parse版本→DocBlock→chunk→locator层次，增强标题/段落/表格/图注/公式角色与阅读顺序；先用真实合法样本定位错误，再决定可选解析worker，避免仅换解析库。

**接口/迁移：** 结构增字段应optional和版本化；原件身份与历史版本不变。

**验收：**

- 双栏论文、扫描、跨页表、图注、中文EPUB各有人工gold
- 页码/坐标/字符offset能回原件
- 重新解析产生新parse版本不重写历史locator
- 表格数值单位保留，提取不确定性可见
- 损坏大文件限资源且可取消

**命令：**

- `运行本票对应生产入口的确定性回归，再运行受影响 Rust/React 编译；第14章列完整集成门禁。`

**风险：** 真实复杂解析可能需可选模型/worker；必须基于质量增益与分发成本选型。

**回滚：** 保留原解析结果；新parse generation可删除重建，历史引用不迁移重定位。

## R3-T15 · 形成跨论文比较的结构化证据工作流

阶段 M3；P2；预计 4–6 人日。依赖：R3-T02, R3-T11, R3-T14。

功能：G26, G30, G36, G44, G45；问题：R3-I14；验收：R3-E15。

**改造位置：** crates/notebook-core/src/ask.rs；crates/notebook-core/src/data_tables.rs；crates/notebook-core/src/research_reports.rs；apps/desktop/src/DataTableEditor.tsx

**拟新增：** crates/notebook-core/src/research_reports/comparison.rs

**实施：** 围绕用户问题列出条件/对象/方法/结果/局限字段，用可追溯数据表保存各论文的claim与定位；冲突不多数投票合并，缺失写unknown；再生成带条件的综合结论。

**接口/迁移：** 比较schema作为现有Artifact/表格payload版本；不把模型填空当原始事实。

**验收：**

- 同名指标不同实验条件不直接比较
- 单位换算写转换规则，原值可回查
- 相互冲突证据同屏可见
- 表格单元格可回具体source/version
- 真实问题盲评事实准确和引用支持分别打分

**命令：**

- `运行本票对应生产入口的确定性回归，再运行受影响 Rust/React 编译；第14章列完整集成门禁。`

**风险：** 领域泛化需要多领域gold；先限定两三种比较模板。

**回滚：** 表格快照与报告历史保留，禁用自动综合不影响人工编辑。

## R3-T16 · 扩展报告与幻灯片为可审阅内容计划

阶段 M3；P2；预计 5–8 人日。依赖：R3-T07, R3-T08, R3-T11, R3-T13。

功能：G42, G43, G44, G56, G57, G58；问题：R3-I16；验收：R3-E16。

**改造位置：** crates/notebook-core/src/artifacts.rs；crates/notebook-core/src/slides.rs；apps/desktop/src/ArtifactEditor.tsx；apps/desktop/src/SlideEditor.tsx

**拟新增：** crates/notebook-core/src/slides/content_plan.rs

**实施：** 从选定资料和用途生成带证据的大纲，审核后生成5–8页有限布局，复用page_id/objects/revision/export；FAQ/指南/报告按各自schema规划，不用一个prompt改标题冒充全部模式。

**接口/迁移：** 新增deck plan版本和页类型，不改变旧两页deck可读性。

**验收：**

- 两页metric演示扩展为真实资料5–8页内容链
- 大纲修订保留来源范围和revision
- 删页重排不破坏旁白映射
- 每个事实对象有证据或明确创作标记
- 历史所见版本导出与局部编辑保持
- 真实内容与视觉人工评审另留receipt

**命令：**

- `运行本票对应生产入口的确定性回归，再运行受影响 Rust/React 编译；第14章列完整集成门禁。`

**风险：** 任意HTML布局会增加复杂度；首版有限模板。

**回滚：** 保留旧deck渲染与导出；新计划失败不覆盖旧成果。

## R3-T17 · 把播客升级为基于资料的分段内容与音频流水线

阶段 M3；P2；预计 6–9 人日。依赖：R3-T09, R3-T11, R3-T13。

功能：G50, G51, G59；问题：R3-I16；验收：R3-E17。

**改造位置：** crates/notebook-core/src/podcast.rs；crates/notebook-core/src/podcast_playback.rs；apps/desktop/src/PodcastStudio.tsx

**拟新增：** crates/notebook-core/src/podcast/segments.rs

**实施：** 冻结资料范围→分段大纲→角色台词/证据→用户审核→分段TTS→拼接；script/source/voice hash决定复用，现有短简报模式保留。插问回到当前片段相关证据，不丢原播放进度。

**接口/迁移：** podcast segment及revision版本化；旧六句脚本仍可播放与导出。

**验收：**

- 脚本实际收到目标资料而非仅briefing
- 一段改动只重做该段TTS
- 源版本变化标需要复核
- 多段时长/字幕/音频可解码且引用可回查
- 失败保留旧完整节目
- 真实声音、插话延迟与事实密度单独评测

**命令：**

- `运行本票对应生产入口的确定性回归，再运行受影响 Rust/React 编译；第14章列完整集成门禁。`

**风险：** 音频成本和等待增长；先提供可预览文字再合成。

**回滚：** 保留旧短模式和成片；按segment禁用重生成，不删除旧音频。

## R3-T18 · 在现有测验与学习概览上增加学习目标证据

阶段 M3；P2；预计 4–7 人日。依赖：R3-T10, R3-T11。

功能：G43, G47, G48, G49；问题：R3-I17；验收：R3-E18。

**改造位置：** crates/notebook-core/src/quizzes.rs；crates/notebook-core/src/learning.rs；crates/notebook-core/src/learning_overviews.rs；apps/desktop/src/QuizStudio.tsx；apps/desktop/src/LearningOverviewStudio.tsx

**拟新增：** crates/notebook-core/src/learning/objectives.rs；apps/desktop/src/LearningGoals.tsx

**实施：** 新增learning_objectives/objective_evidence，引用既有attempt_id+quiz_revision+question_id；记录independent/assisted/unknown，分开阅读完成、自评、评估。复用概览已有活动容器与历史成绩。

**接口/迁移：** 新增领域表与bundle字段，迁移号在集成时分配；旧进度维持reading/self_report含义。

**验收：**

- 旧测验记录提示使用不明时为unknown
- 看答案/有提示不算独立掌握
- 目标改版不重写旧attempt
- 未提交API不泄漏答案键
- 一个概览可连接已有测验与目标且跨本拒绝
- 同一attempt幂等关联

**命令：**

- `运行本票对应生产入口的确定性回归，再运行受影响 Rust/React 编译；第14章列完整集成门禁。`

**风险：** 不要把规则分数写成已校准掌握概率。

**回滚：** 关闭目标评估仍保留原测验/概览/卡片可用及所有原始作答。

## R3-T19 · 为评估证据建立可解释的复习策略

阶段 M3；P2；预计 3–5 人日。依赖：R3-T18。

功能：G47, G48, G49, G62；问题：R3-I17；验收：R3-E19。

**改造位置：** crates/notebook-core/src/learning.rs；crates/notebook-core/src/job_notifications.rs；apps/desktop/src/StudySession.tsx

**拟新增：** crates/notebook-core/src/learning/policy.rs；crates/notebook-core/src/learning/review_queue.rs

**实施：** LearningPolicy从不可变attempt evidence计算assessed状态与next action，单列learner_override；规则版本化，确定性生成due_at review_tasks。先实现简单可解释策略，再考虑更复杂调度算法。

**接口/迁移：** objective_assessments/review_tasks增量表，策略版本与basis_event_id持久化。

**验收：**

- 自评会了与独立测验通过分别显示
- 旧unknown不自动转为independent
- 重启和时区变化不重复到期事件
- 跳过复习不算完成
- 提示作答与独立作答产生不同状态
- 政策升级可重算但保留原始记录

**命令：**

- `运行本票对应生产入口的确定性回归，再运行受影响 Rust/React 编译；第14章列完整集成门禁。`

**风险：** 阈值是产品政策非学习效果科学结论；需真实教学评估。

**回滚：** 恢复前一policy版本重新计算投影；原作答和自评不改。

## R3-T20 · 补自动出卡、翻面练习与到期复习入口

阶段 M3；P2；预计 3–5 人日。依赖：R3-T11, R3-T18, R3-T19。

功能：G47, G49；问题：R3-I16, R3-I17；验收：R3-E20。

**改造位置：** crates/notebook-core/src/learning.rs；apps/desktop/src/StudySession.tsx

**拟新增：** apps/desktop/src/FlashcardStudio.tsx

**实施：** 基于ContextPlan生成可审核卡片，关联证据与目标；前后面互斥展示，作答/揭示/评分事件进入复习策略。手填三卡与人工known继续可用。

**接口/迁移：** 复用卡片修订和新增review_event，不把旧manual状态视作测验成绩。

**验收：**

- 从指定章节生成卡片且引用正确
- 翻面前答案不在可见或无障碍树泄露
- 人工known只标自评
- 重复提交复习事件幂等
- 旧卡修订与新卡隔离
- 到期队列可中断续接

**命令：**

- `运行本票对应生产入口的确定性回归，再运行受影响 Rust/React 编译；第14章列完整集成门禁。`

**风险：** 低质量卡片会损害学习；必须有编辑审核。

**回滚：** 关掉自动生成保留手填与原复习记录。

## R3-T21 · 统一成果入口与任务返回体验

阶段 M2；P2；预计 3–5 人日。依赖：R3-T07, R3-T13。

功能：G41, G44, G46, G49, G56, G59, G61, G62；问题：R3-I19；验收：R3-E21。

**改造位置：** apps/desktop/src/App.tsx；apps/desktop/src/TaskCenter.tsx；crates/notebook-core/src/api.rs

**拟新增：** apps/desktop/src/ArtifactLibrary.tsx；crates/notebook-core/src/artifact_catalog.rs

**实施：** 只读ArtifactSummary聚合既有成果表，提供研究/学习/媒体筛选和统一title/status/source-summary/result_ref；编辑器继续使用原ID/API。任务完成、历史、搜索、关闭重开返回同一成果。

**接口/迁移：** 先增加只读投影API，避免第一步统一迁移所有artifact表。

**验收：**

- 跨本隔离
- 无模型请求的重开
- 历史版标题和导出一致
- 键盘可到所有操作且窄窗名称不丢
- source已变与旧快照提示可理解
- 任务结果与成果列表同一ID

**命令：**

- `运行本票对应生产入口的确定性回归，再运行受影响 Rust/React 编译；第14章列完整集成门禁。`

**风险：** 过度聚合造成N+1或错误状态合并。

**回滚：** 保留原列表入口，聚合页可关闭；不迁移或删原成果。

## R3-T22 · 对真实安装物做发布、升级恢复和许可验收

阶段 M4；P1；预计 4–7 人日/首平台。依赖：R3-T01, R3-T02, R3-T03, R3-T05, R3-T06, R3-T08, R3-T09, R3-T30。

功能：G06, G59, G65；问题：R3-I12；验收：R3-E22。

**改造位置：** apps/desktop/package.json；apps/desktop/electron/main.cjs；scripts；tests/install-verification.test.mjs；licenses/DISTRIBUTED_COMPONENTS.json；THIRD_PARTY_NOTICES.md

**实施：** 在Windows目标机产出与源码SHA绑定的安装物，枚举实际asar/resources/sidecar/worker/OCR数据及transitive依赖，生成组件版本/许可/源码供给；验证安装启动导入升级备份回滚卸载。再分别做macOS/Linux结果，不能用Linux fixture代替Windows验收。

**接口/迁移：** 不为发行改业务schema；已新增字段必须具备前向读取与受控回滚方案。

**验收：**

- 签名/未签名策略、哈希、build env明确
- 实际Chromium版本来自打包Electron运行时而非Electron版本号
- 删任一实际组件声明或源码供给后门禁失败
- 旧工作区升级失败不损坏可恢复副本
- 无Python必需依赖
- 各平台未做项明确NotRun

**命令：**

- `运行本票对应生产入口的确定性回归，再运行受影响 Rust/React 编译；第14章列完整集成门禁。`

**风险：** 真实平台、签名证书和分发基础设施是外部前置条件。

**回滚：** 保留上一安装器与备份；自动更新失败不切活动版本。

## R3-T23 · 完成同资料同问题的真实模型质量基线

阶段 M4；P1；预计 4–8 人日+模型预算。依赖：R3-T02, R3-T10, R3-T11, R3-T14。

功能：G09, G10, G18, G26, G27, G29, G30, G31, G36, G45, G48, G50, G52, G66, G03, G12, G16, G17, G22, G24, G28；问题：R3-I14；验收：R3-E23。

**改造位置：** tests/eval；tests/eval/model-baseline.test.mjs；docs/validation.md

**拟新增：** tests/eval/gold-v2

**实施：** 评分器修复后，以合法可分享资料和私有本地gold分别做源提取、召回、证据支持、回答、教学、媒体多层评价；固定模型版本/temperature/窗口/预算/成本，至少两次运行记录波动；外发需沿现有用户授权和预算。

**接口/迁移：** 结果receipt独立于产品数据库；schema版本对应评分器版本。

**验收：**

- 无真实调用时只能NotRun
- gold与source ID/version精确映射
- 引用有效性、主张支持率、拒答率、覆盖率、延迟成本分列
- 跨产品使用同输入并保存产品条件与日期
- 盲评有评分规程与分歧处理
- 不因模型分数低修改事实gold

**命令：**

- `运行本票对应生产入口的确定性回归，再运行受影响 Rust/React 编译；第14章列完整集成门禁。`

**风险：** 目前没有真实模型质量证据；供应商版本漂移影响比较。

**回滚：** 保留每轮原输出与评判记录，可撤回错误分数但不重写历史。

## R3-T24 · 加入受限分析与代码执行能力

阶段 M5；P2；预计 6–12 人日/受限首版。依赖：R3-T13, R3-T22。

功能：G38；问题：R3-I18；验收：R3-E24。

**改造位置：** crates/notebook-core/src/connected_apps.rs；crates/notebook-core/src/egress.rs；apps/desktop/src/TaskCenter.tsx

**拟新增：** crates/notebook-core/src/analysis_runtime.rs；apps/desktop/src/AnalysisStudio.tsx

**实施：** 先交付注册数据操作的可审计分析（筛选、分组、统计、绘图）及输入/输出证据；任意代码作为独立后续模式，需真实OS级隔离资源/文件/网络/时间配额。复用CapabilitySpec与Job，不给生成代码Node/preload权限。

**接口/迁移：** 新增AnalysisArtifact/operation schema与capability，旧成果不变。

**验收：**

- 注册操作可复现、原数据不变
- 输出表/图保留输入版本和步骤
- 任意代码模式未具备隔离时明确不可用
- 超时取消限资源
- 公式/脚本注入负例
- 不把utility_process或child_process本身称安全沙箱

**命令：**

- `运行本票对应生产入口的确定性回归，再运行受影响 Rust/React 编译；第14章列完整集成门禁。`

**风险：** 任意代码跨平台隔离成本高，需按首平台实现。

**回滚：** 可禁用执行worker，保留已生成静态成果及运行记录。

## R3-T25 · 生成可隔离预览和导出的交互成果

阶段 M5；P2；预计 5–9 人日。依赖：R3-T13, R3-T21, R3-T22。

功能：G60；问题：R3-I18；验收：R3-E25。

**改造位置：** apps/desktop/electron/main.cjs；apps/desktop/electron/policy.cjs；crates/notebook-core/src/artifacts.rs

**拟新增：** apps/desktop/src/InteractiveArtifact.tsx；crates/notebook-core/src/interactive_artifacts.rs

**实施：** 先支持数据驱动的受限交互模板，生成schema→受控renderer；需要任意HTML/JS时在无preload/凭据的隔离webContents，固定CSP与导航下载策略；外网发布为独立显式动作。

**接口/迁移：** Artifact payload schema版本化；preview资源只读，导出带manifest。

**验收：**

- 生成内容不能调用业务IPC或读取主workspace
- 预览默认不访问网络
- 页面关闭销毁运行资源
- 离线导出能重放并保留证据索引
- 重新打开不重新生成
- 发布需有可审阅成品和目标

**命令：**

- `运行本票对应生产入口的确定性回归，再运行受影响 Rust/React 编译；第14章列完整集成门禁。`

**风险：** HTML净化与Electron隔离不能仅靠字符串替换。

**回滚：** 关闭交互执行仍可查看静态导出，保留生成源码快照。

## R3-T26 · 增加由用户控制的外部工具调用方向

阶段 M5；P3；预计 5–8 人日。依赖：R3-T13, R3-T22。

功能：G39；问题：R3-I18；验收：R3-E26。

**改造位置：** crates/notebook-core/src/connected_apps.rs；crates/notebook-core/src/mcp.rs；crates/notebook-core/src/egress.rs；apps/desktop/src/ConnectorsDialog.tsx

**拟新增：** crates/notebook-core/src/tool_clients.rs

**实施：** 保留现有只读MCP服务端；新增出站client capability独立权限范围，工具发现不等于调用授权。读/写动作分类、workspace绑定、凭据仅Rust/Electron可信侧、审计与撤销。

**接口/迁移：** connector/client/grant区分方向并版本化；老grant不自动提升。

**验收：**

- 只读MCP不被误当已支持出站Apps
- 工具schema变化需重新验证
- 撤销后下一次调用失败且无数据外发
- 写动作能展示对象与payload供审阅
- 注入文档不能改权限
- 未知远端结果不自动重试写入

**命令：**

- `运行本票对应生产入口的确定性回归，再运行受影响 Rust/React 编译；第14章列完整集成门禁。`

**风险：** 第三方工具可产生外部副作用，权限模型需先验收。

**回滚：** 禁用出站client不影响现有只读服务与用户数据。

## R3-T27 · 补齐协作与公开笔记本的独立产品方案

阶段 M5；P3；预计 设计3–5 人日，实施另估。依赖：R3-T22。

功能：G04, G05；问题：R3-I18；验收：R3-E27。

**改造位置：** crates/notebook-core/src/store.rs；crates/notebook-core/src/mcp.rs

**拟新增：** docs/design/collaboration.md

**实施：** 先完成账号/空间/成员/角色/邀请/撤销/分享快照的协议与部署模型，明确本机数据与服务端副本；实现一个双用户只读共享纵向流程后再开放编辑协作。完整目标保留，优先级晚于本地可信闭环。

**接口/迁移：** 会增加同步/服务端信任边界，不在v50中预埋无用账号字段；独立ADR通过后实施。

**验收：**

- 两个用户越权/撤销/分享过期场景有验收
- 公开快照不会隐含发布整个工作区
- 来源授权和个人凭据不进入分享包
- 离线修改冲突可解释
- 公开目录与私有协作分别验收

**命令：**

- `运行本票对应生产入口的确定性回归，再运行受影响 Rust/React 编译；第14章列完整集成门禁。`

**风险：** 涉及部署、账户与持续服务成本，不能从本地隔离推定已完成。

**回滚：** 关闭共享不删本地笔记；远端副本按明确撤销策略处理。

## R3-T28 · 规划 Drive 和跨应用同步的版本冲突契约

阶段 M5；P3；预计 设计2–3 人日，首连接器6–10 人日。依赖：R3-T03, R3-T05, R3-T22, R3-T26。

功能：G07, G14；问题：R3-I18；验收：R3-E28。

**改造位置：** crates/notebook-core/src/source_library.rs；crates/notebook-core/src/egress.rs；apps/desktop/src/SourceImports.tsx

**拟新增：** docs/design/sync-connectors.md

**实施：** 先单向Drive导入+手工刷新，保存远端fileID/revision/权限状态与本地source version；再增订阅同步、断网队列和冲突处理。资料同步、聊天历史同步与Studio同步分开，不能用JSON交换等价。

**接口/迁移：** source provenance新可选字段与独立sync_cursor；不改变既有文件身份。

**验收：**

- OAuth token只存可信凭据侧
- 撤权停止刷新且旧快照标状态
- 同远端文件修订不制造身份碰撞
- 本地笔记与远端来源冲突不覆盖
- 同步范围明确且可关闭

**命令：**

- `运行本票对应生产入口的确定性回归，再运行受影响 Rust/React 编译；第14章列完整集成门禁。`

**风险：** 服务可用性、配额与地区条件需实施时再次核实。

**回滚：** 停用连接保留已导入快照与凭据撤销入口。

## R3-T29 · 统一模型能力、费用预算与实际用量记录

阶段 M2；P2；预计 3–5 人日。依赖：R3-T09, R3-T10, R3-T13。

功能：G08, G33, G40, G66；问题：R3-I20；验收：R3-E29。

**改造位置：** crates/notebook-core/src/providers.rs；crates/notebook-core/src/context_plan.rs；crates/notebook-core/src/egress.rs；apps/desktop/src/ChatPreferences.tsx；apps/desktop/src/TaskCenter.tsx

**拟新增：** crates/notebook-core/src/usage_ledger.rs

**实施：** 借鉴ProviderSpec，区分文本/视觉/embedding/TTS等capability、窗口来源和token估算；Job记录请求次数、预算、实际provider usage与estimated标记，展示本次/按本统计。价格随模型配置版本，不硬编码永远有效价格。

**接口/迁移：** usage ledger为追加记录；credential不写日志；旧任务unknown不能反推。

**验收：**

- 不支持视觉/语音模型被预检拦截
- provider没返usage时显示估算
- 失败/取消/unknown_remote不写成0成本
- 并发任务共享预算不超发
- 本地模型可运行且联网搜索/TTS的外发条件清楚

**命令：**

- `运行本票对应生产入口的确定性回归，再运行受影响 Rust/React 编译；第14章列完整集成门禁。`

**风险：** tokenizer/价格模型不一致会产生估算误差。

**回滚：** 统计失败不影响本地阅读，预算保护仍生效。

## R3-T30 · 闭合本轮 UI 门禁失败并保留可解释回执

阶段 M1；P1；预计 2–4 人日。依赖：R3-T01。

功能：G09, G18, G21, G29, G46, G61, G64；问题：R3-I15；验收：R3-E30。

**改造位置：** tests/ui-smoke.mjs；tests/ui-render-stability.mjs；tests/ui-document-import.mjs；tests/electron-harness.cjs；apps/desktop/src/PdfViewer.tsx；apps/desktop/src/RichMarkdown.tsx

**实施：** 按 evidence/ui 与 studio/ui_gate_triage 分别复现：隐藏窗口rAF阈值与绘制就绪条件等；对照可见正常桌面和受控headless。普通鼠标点击、定位、遮挡与DOM identity必须实际执行；不能仅放宽性能阈值或force click。

**接口/迁移：** 只在确认根因后改产品/夹具；测试器环境参数显式记录，不降低生产sandbox。

**验收：**

- 记录ui-smoke超时准确阶段，不声称后续步骤通过
- PDF等待真正render完成后验证图像像素与原件身份
- rAF与DOM/点击各自独立断言，前置失败不会被当作后项通过
- 1000/1190/1191/1280与键盘路径
- 本轮其他UI失败逐项有根因与修复或平台限制

**命令：**

- `运行本票对应生产入口的确定性回归，再运行受影响 Rust/React 编译；第14章列完整集成门禁。`

**风险：** 隐藏窗口计时与本机桌面不同；未做对照不能归因性能退化。

**回滚：** 保留原始失败日志与新对照；回退新测试时不得宣称全面绿灯。

## R3-T31 · 完善大量笔记本组织与桌面可访问操作

阶段 M4；P2；预计 3–5 人日。依赖：R3-T21, R3-T30。

功能：G02, G61, G64；问题：R3-I18；验收：R3-E31。

**改造位置：** apps/desktop/src/App.tsx；apps/desktop/src/NotebookSearch.tsx；apps/desktop/src/SourceLibrary.tsx

**拟新增：** apps/desktop/src/NotebookHome.tsx

**实施：** 增加首页筛选/最近使用/归档与键盘路径；来源阅读返回保留位置与草稿。多窗口若纳入，先定义每窗口选源和job订阅、单workspace写入边界，复用Rust状态。

**接口/迁移：** 首页组织字段可选迁移，归档不删数据。

**验收：**

- 100本和1000来源下可查找归档
- 窄窗图标有可访问名称
- 焦点返回原操作控件
- 多窗口不会互改未发送草稿或越本范围
- 正常窗口和headless分别记录体验与性能

**命令：**

- `运行本票对应生产入口的确定性回归，再运行受影响 Rust/React 编译；第14章列完整集成门禁。`

**风险：** 前端状态过度共享导致范围串用。

**回滚：** 可关闭新首页保留旧列表；归档状态可逆。

## R3-T32 · 保留移动采集和实时语音为完整目标

阶段 M5；P3；预计 设计3–5 人日，实施另估。依赖：R3-T22, R3-T28。

功能：G63, G67；问题：R3-I18；验收：R3-E32。

**改造位置：** docs

**拟新增：** docs/design/mobile-capture.md

**实施：** 先定义手机分享文件/URL到本地workspace的同步队列和授权、重复处理、离线冲突；语音问答区分音频上传与实时双向流。独立客户端和传输服务需另行实现，桌面Electron麦克风不算移动端完成。

**接口/迁移：** 仅完成协议ADR后再定客户端schema，原桌面表保持兼容。

**验收：**

- 采集时明确目标本和实际上传范围
- 断网重试幂等
- 撤销配对阻止新上传
- 语音转写与回答证据可回查
- 移动端实机和网络切换有回执

**命令：**

- `运行本票对应生产入口的确定性回归，再运行受影响 Rust/React 编译；第14章列完整集成门禁。`

**风险：** 多端运维和连接服务成本需预算。

**回滚：** 断开配对保留已成功导入资料，不自动公开本机端口。

## R3-T33 · 让来源导览使用实际覆盖范围

阶段 M2；P2；预计 2–3 人日。依赖：R3-T11。

功能：G21, G27；问题：R3-I09；验收：R3-E33。

**改造位置：** crates/notebook-core/src/source_guide.rs；apps/desktop/src/App.tsx

**实施：** 替换固定正文前6000字符生成的导览策略，先用章节结构生成分层概要；Scope展示明确区分文档总规模与实际送模范围。建议问题绑定原文覆盖，不凭总chunk数暗示已分析全文。

**接口/迁移：** guide receipt新增coverage/plan version可选字段；旧guide未知覆盖。

**验收：**

- 中部与末部关键主题进入概要规划
- 预算不足显示部分覆盖
- 用户点击建议问题仍走当前source相关检索
- source更新使guide缓存失效
- 历史guide标其source版本

**命令：**

- `运行本票对应生产入口的确定性回归，再运行受影响 Rust/React 编译；第14章列完整集成门禁。`

**风险：** 分层总结会积累误差，需要原文可回查。

**回滚：** 保留旧guide但标limited，禁用新生成不影响阅读。

## R3-T34 · 评估可选科研动画 worker 的价值与边界

阶段 M5；P3；预计 验证3–5 人日，产品化另估。依赖：R3-T22, R3-T24。

功能：G55；问题：R3-I18；验收：R3-E34。

**改造位置：** crates/notebook-core/src/video.rs；crates/notebook-core/src/document_worker.rs

**拟新增：** docs/design/scientific-animation-worker.md

**实施：** 以一个函数图像或物理演示为试点，定义结构化SceneSpec→受控renderer→音视频manifest；若选择Manim/Python，只作为按需可选worker，并分别核实运行时、FFmpeg、字体和公式工具许可与资源约束。

**接口/迁移：** 新增worker manifest/capability版本；不迁移主业务数据。

**验收：**

- 主产品无Python仍能安装运行
- worker缺失时功能清晰不可用
- 输入不允许任意宿主shell
- 输出bytes/时长/帧率/公式渲染可测
- 复杂学术动画的正确性人工验收

**命令：**

- `运行本票对应生产入口的确定性回归，再运行受影响 Rust/React 编译；第14章列完整集成门禁。`

**风险：** 生成代码不等于安全执行；OS隔离与分发成本需实证。

**回滚：** 删除可选worker不影响普通研究/学习/视频已有成果。

## R3-T35 · 将漫画能力作为新增扩展单独评估

阶段 M5；P3；预计 设计2–3 人日，试点4–6 人日。依赖：R3-T11, R3-T16, R3-T22。

功能：G68；问题：R3-I18；验收：R3-E35。

**改造位置：** crates/notebook-core/src/infographics.rs；crates/notebook-core/src/artifacts.rs

**拟新增：** docs/design/comic-artifact.md

**实施：** 沿用证据→内容计划→分镜→图像→排版→审阅的链条，先一页科普漫画；来源事实、叙事创作与图像说明分开标记，不挤入原67项统计。

**接口/迁移：** 新增comic artifact kind，不影响旧67项定义。

**验收：**

- 事实对白能回来源
- 多格角色一致性和文字可读性有评审
- 局部重画不重置全部内容
- 引用与导出在独立证据页保留
- 未实施时矩阵明确L0

**命令：**

- `运行本票对应生产入口的确定性回归，再运行受影响 Rust/React 编译；第14章列完整集成门禁。`

**风险：** 图像成本与一致性质量未知，优先级晚于事实闭环。

**回滚：** 保留内容计划与静态导出，随时停用图像生成。

## 所有任务共同完成标准

- 先保存修复前可复现的反例或缺失能力证据；新断言验证正确契约，不能拿诊断脚本 exit 0 当修复成功。
- 保存准确命令、平台、源码/输入摘要、输出摘要、退出码、已执行断言与限制。未跑真实模型或平台就写 Not Run。
- 旧 workspace/schema v50 与 bundle v22 可读，迁移按集成后的实际版本分配；失败不覆盖旧原件、旧成果或已提交作答。
- 实际 UI 入口相关票必须从该入口验收；更新 handoff/STATE.json 和 WORKLOG，引用回执后才能标 verified。

禁止用mock当真实质量，禁止放宽生产策略，禁止删除负例，禁止自动重放unknown_remote。

## R3-T30 最终UI补充

加入 tests/ui-podcast-voice.mjs；首次预期引用未显示需记录实际暂停point.ms、timeline和host内容，不能由seek目标时间直接假定所在台词。修复后完整跑恢复、第二次插问、STT失败和重启路径。
