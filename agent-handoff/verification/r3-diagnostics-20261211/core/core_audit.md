# 第三轮核心审查：资料、问答、引用与研究

审查日期：2026-12-11（Asia/Shanghai）。本报告审查最新上传的 Rust + React + Electron 代码，并对照 R2 原始任务卡。原始源码未修改。本文的局部问题编号 `R3-CORE-*` 供总报告合并时映射。

## 结论

这版确实修复了多项上一轮的实际问题：网页资料身份不再只由正文决定；原生交换能区分同 URL 的不同正文快照；网页正文与字幕状态一并提交；EPUB 原文件进入备份校验；旧 EPUB 引用可脱离当前资料而保留；新自由文本答案不再被自动标为有据；深研请求开始按模型窗口计入系统提示、问题、证据和输出预留；Ask 引用有服务端解析入口；单资料长文开始按问题寻找段落；Ask 撤回分项结论后可以保存干净拒答；报告有可重开记录与候选收件箱。

但不应将 R2-T01 至 T15 全部按同一强度标为完成。我们用本轮新编译的核心二进制，经过真实 HTTP 路由、真实临时 SQLite 数据库、本地 mock provider，独立复现了四个具体缺陷：数值可以借用相邻引用而误标有据；第一个缺口没有结果会停止整个研究；批准刚读取的新网页正文却回到同 URL 的旧资料；报告最终保存失败后候选已经提交。另一个范围校验读取窗口由严格源码调用顺序和 SQLite 调度投影确认，尚未做完整 API 竞争复现。

这些结论涉及程序契约，不是对模型研究能力的评分。mock provider 的回答是固定反例。它证明后端面对该输入时会怎样处理，不能说明某一真实模型在真实资料上的正确率。

## 证据范围与复现方式

最新源码：`review3/source/opennotelbookllm-main`；R2 基线：`review3/prior/notebook-review2-with-deeptutor/review2/project`。最新 ZIP SHA256：`66ef48d48c44127b765f653cc2b93b466d220cd77f9d569b0bb001e17048c0e0`。

独立 API 探针运行于主审查代理从相同源码工作副本新编译的二进制：`review3/work/project/target/debug/open-notebook-core`。探针只创建自己的临时 workspace 和本地 HTTP fixture。报告发布失败用临时数据库 trigger 注入，不修改生产源码或用户资料。

```bash
ON_PROJECT_ROOT=/workspace/scratch/6573f7c2286d/review3/work/project \
ON_CORE_BIN=/workspace/scratch/6573f7c2286d/review3/work/project/target/debug/open-notebook-core \
node --test --test-concurrency=1 \
  /workspace/scratch/6573f7c2286d/review3/contributions/core/production_core_probes.mjs
```

本次结果：4 个诊断用例，4 个成功观察到反例，退出码 0。**这里的 PASS 表示成功复现缺陷，不表示产品验收通过。** 原始日志见 `production_core_probes.tap`。后续 agent 应将相应断言改写为正确契约的回归测试，保留本轮原始诊断和日志。

`offline_projections.py` 另有 5 个投影。前四个已由真实 API 诊断补强；范围读取窗口仍只有源码与精确生产 SQL 的调度投影。不得把投影写成已运行 Rust/桌面。全量构建、既有测试与 UI 结果由总审查统一报告，本文件不重复宣称。

## 已确认问题

### R3-CORE-01：错误主张借用相邻引用的数值，仍发布为 cited（P1）

**证据等级：本轮真实核心 API 复现。关联 R2-T12 / R2-I11。**

位置：`crates/notebook-core/src/grounded_reply/measurements.rs::verify` 191–254，尤其 247–250；调用入口为 `grounded_reply.rs::resolve` 166–245，其中 229 调用数值验证。

该实现为兼容 `[1] 42 ms` 与 `42 ms [1]`，将两个相邻引用标签之间的全部文字，交给这两个标签的引用并集检查。它不再沿用旧版首标签决定全文方向的规则，这是明确改进；但引用并集会给错误主张提供另一个来源的合法数值。

实际反例：资料 A 的完整引用是 `Record A measured an alarm delay of 42 ms.`；资料 B 是 `Record B measured an alarm delay of 900 ms.`。模型返回结构化 envelope，正文是 `Record A: 42 ms [1]. Record B: 42 ms [2].`，两个 quote 都真实存在。B 的 42 ms 在 [1] 与 [2] 之间，得到两个引用的并集，因此借用了 A 的 42 ms。`POST /api/chat` 返回 `outcome.kind = cited`，错误正文入库。

已有测试用“两边都交换数值”的负例时，首段或末段可独立挡住错误；它没有覆盖“前句正确，后句错误，但错误值来自前句”的情况。不能以已有负例通过为依据关闭该问题。

建议先将 claim 与 refs 绑定为结构化块，再做数值检查并渲染 Markdown。若仍支持自由 Markdown，需要明确句子、列表项、表格行的归属规则；无法确定归属时降级或拒绝，不能简单扩大可用 refs。数值相同不等于主体、条件、比较关系正确，这次修复也不应宣称覆盖全部语义蕴含。

### R3-CORE-02：单个缺口无可读结果会饿死后续缺口（P2）

**证据等级：本轮真实核心 API 复现。关联 R2-T13 / R2-I12。**

位置：`research_reports.rs::execute_report` 894–970；967–968 在 `read == 0` 时直接 `break "no_hits"`。

当前 attempts 表会选择第一个尚未尝试的 gap，确实修复了“重复 A 导致 B 永远排不到”的原始分支。剩余反例是：第一轮 synthesis 提出 A、B 两个 gap；预算 2；A 搜索没有 hits，B 的 recording 有可读页面。真实调用结果 `searches_used=1`、rounds 只有 A、stop_reason 为 `no_hits`，B 没有被搜索。不可读结果或全部 URL 被去重导致 `read=0` 时同样走这条终止分支。

将 no_hits 记录为当前 gap 的结果，再继续其他待尝试 gap。全局停止应由预算、轮数、全部 gap 已尝试或明确取消决定。单 gap 无结果仍可自然结束。搜索失败是否继续应有明确分类；不要隐式无限重试或重复计费。

### R3-CORE-03：批准新读取的同 URL 网页，实际关联的是旧正文（P1）

**证据等级：本轮真实核心 API 复现。关联 R2-T15，以及共享网页身份契约。**

位置：`research_candidates.rs::import_web_source` 91–111；`research_reports.rs::approve_report_candidate` 632–675；`store.rs::insert_library_source_with_id` 992–1049，尤其 1015–1026 的按 identity 查重并直接返回既有 source。

候选批准调用 `SourceIdentity::web_url(url)`，将刚读取的 `page_text` 传入插入函数，但忽略 `_created`。当同 URL 资料已存在时，store 只关联并返回旧 source，不比较、保存或显式拒绝新正文。随后候选被标为 imported。

真实复现先保存正文 `OLD_SENSOR_PAGE: sensor latency is 42 ms.`，研究同一 URL 的候选页面由本地网页 fixture 返回 `NEW_SENSOR_PAGE: sensor latency is 900 ms.`；执行 read，再 approve。候选成为 imported 且 source_id 等于旧 source；读取该资料仍只有旧的 42 ms，批准的 900 ms 没有进入资料正文。

避免把候选批准解释成无条件刷新已有资料。正确操作应显式比较 incoming digest 与当前版本：相同则复用；不同则保存可追溯新快照，或以可审阅冲突/版本更新流程提交，并对旧版本变化作 CAS 检查。候选至少记录其实际批准的 digest/version，不能仅有一个会指向旧正文的 source_id。可复用本轮 portable web snapshot 的已有身份规则，而不必引入 Python。

### R3-CORE-04：报告与候选不在事务中提交，最终保存失败留下已提交候选（P1）

**证据等级：本轮真实核心 API 故障注入复现。关联 R2-T15。**

位置：`research_reports.rs::execute_report` 1012–1033；`research_candidates.rs::store_report_candidates` 117–140；`lib.rs::AppState::db` 252–265；失败标记位于 `research_reports.rs::run_report` 861–878。

发布处注释写“same transaction”，但调用的 `AppState::db` 只是通过 spawn_blocking 获得连接锁再执行闭包。项目确有单写连接和读池，不应概括为没有读写隔离；这里具体缺的是 SQL 事务。candidate 的每次 INSERT 与最后 UPDATE 在 autocommit 下分别提交。

在探针自己的临时数据库加入一个只阻止 report status 更新为 completed 的 trigger 后，走真实研究接口。请求失败，run_report 把报告标为 failed，report_json 仍为 `{}`，但关联候选已经存在 1 条。该注入模拟发布末步 SQLite 错误，证明失败回滚边界有缺口，不等于普通运行必然触发该故障。

应在同一个显式事务中完成范围复核、候选 INSERT 和最终报告 UPDATE，最后 commit。保留先前 running 记录和失败原因没有问题，但最终候选与完成报告不能半提交。增加“第二条候选 INSERT 失败”和“最终 UPDATE 失败”两个回滚验收。

### R3-CORE-05：实际证据与预期 ScopeStamp 分开读取，存在旧证据配新 stamp 的窗口（P1）

**证据等级：严格源码证据 + 精确 SQL 调度投影；未做完整 API 竞争复现。关联 R2-T08 / R2-I07。**

位置：`research_reports.rs::start_report` 729–801；`scope_stamp` 415–468；发布复核 1020。

实际内容先通过 `.db(...ask_text_hits...)` 读取，await 返回后构造 evidence；随后另一次 `.db_read(...)` 才生成 expected_stamp。scope_stamp 会记录 membership false 或缺失状态，并不拒绝它。若在两次读取之间来源被解除关联：evidence 保留旧正文，expected_stamp 则已是 false；此后没有其他变化，发布时 false 与 false 相等，旧证据可被视为未变化。笔记编辑也有同类旧正文/新 hash 配对问题。

新版本在模型回答期间做二次范围检查是实质修复，已有“暂停模型后修改资料”的测试覆盖该段。但它覆盖不了首次证据与初始 stamp 之间的窗口。单写连接锁也不能跨两个 await 保证同一快照。

在一次受控数据库快照/事务中获取 evidence 与对应 stamp，或者让检索返回创建 evidence 时同源取得的 revision/version/hash/ownership，并以该数据构造预期 stamp。开始发送前也必须拒绝无效归属。补测试应使用确定性屏障控制两个步骤，不以随机压力循环碰撞作为唯一验收。

## R2 闭环判断

详细机器可读状态见 `r2_closure.json`。以下“源码修复”说明原始缺陷对应的实现已改变，不替代总审查的运行门禁。

| 任务 | 本轮判定 | 已确认的改进与剩余边界 |
|---|---|---|
| R2-T01 | 源码修复 | 批量网页保存 requested/final URL，用 web URL identity；真实外网与平台流程由总审查报告。 |
| R2-T02 | 源码修复 | portable web 使用 URL + 正文快照身份避免覆盖不同正文；候选批准路径仍有独立问题 03。 |
| R2-T03 | 源码修复 | WebMedia 与 WebSnapshot 贯穿导入、刷新、交换；新正文没有字幕时清掉旧字幕。 |
| R2-T04 | 源码修复 | EPUB 原件加入共享备份完整性检查。 |
| R2-T05 | 源码修复 | 交换导入允许已脱离关联的 EPUB 历史章节引用，不强迫重新关联。 |
| R2-T06 | 关键风险已修、严格输出契约部分完成 | 四入口新自由文本显式 legacy_unverified，不再 cited；旧文本可读。原任务“新生成 typed envelope、最终验证后发布可保存正文”的更强设计尚未全部实现。不能说原漏洞原样存在，也不能称全部结构化验证已完成。 |
| R2-T07 | 源码修复 | 深研完整请求预算与输出预留统一；UTF-8 字节是保守估算，不是精确 tokenizer。 |
| R2-T08 | 部分完成 | kind/record_id/标题/excerpt_hash 与发布二次检查已增加；问题 05，版本/修订/定位字段与版本化 report schema 仍需补齐。 |
| R2-T09 | 源码修复 | Ask receipt 服务端解析引用，不信任客户端任意 source_id；历史快照与状态经过共享解析。 |
| R2-T10 | 已修复头部裁剪核心问题，能力有界 | 单资料在 4K/8K 下按问题词寻找段落，测试覆盖中英文头中尾与其他来源隔离；仍是有界词法检索，不能外推为整书综述/语义覆盖或所有 chapter 入口均有同等策略。 |
| R2-T11 | 源码修复 | synthesis 撤回全部 findings 且给出 gaps 时保存 no_evidence，不悄悄复活旧分项。 |
| R2-T12 | 部分完成，不能关闭 | 标题、前置标签、列表/表格兼容增强；问题 01 仍能使错误引用数值通过。 |
| R2-T13 | 部分完成，不能关闭 | repeated gap 队列前进已修；问题 02 中 no_hits 仍提前结束整个运行。 |
| R2-T14 | 源码修复 | 运行前写 running、可列出重开、请求断开不取消任务、重启后将中断任务标记失败且不自动重播付费请求。不是全流程可恢复执行引擎。 |
| R2-T15 | 部分完成，不能关闭 | 报告候选可读/批准/拒绝，bundle v22 携带报告候选；问题 03/04。 |

### 关于 R2-T06 的准确口径

原任务卡的验收条目明确说：`42ms证据→900ms[1]在notebook/source buffered/streamed四入口都不发布cited`。本版新增测试确实针对这四入口断言 `legacy_unverified`，实现也明确分类，因此“错误文本仍被假装有据”这一旧风险应认可已修。原卡同时要求新生成与 legacy_import 分开、typed envelope、流式验证后发布可保存正文；本版对新自由文本仍允许保存，只显示未验证状态。后续需要补齐的是这项强契约和产品解释，不应把“不是 JSON”本身扩写成新的已证明事实错误。

## 给后续 agent 的具体任务

### CORE-FIX-01：主张与引用绑定

- 输入：本版代码、`R3-CORE-01` 的真实 API 反例、现有单位换算与边界负例。
- 输出：明确 `claim + refs` 数据契约；新格式解析、验证、渲染；旧消息继续只读兼容；四生成入口一致。
- 迁移：若新增 envelope schema，设置版本；旧记录不重写成“已验证”。不必修改原文资料结构。
- 验收：原反例必须拒绝或未验证；正确首/中/末句、前置/后置标签、列表/表格、同值不同主体、单位换算与数值截断负例同时覆盖。真实模型质量另行评估。
- 风险：供应商格式不稳定；最多一次受既定预算限制的修复，不增加隐式无限请求。
- 回滚：可回退新渲染器；不得恢复跨相邻引用借数值的校验或将未验证变成 cited。

### CORE-FIX-02：每个研究缺口独立记结果

- 输入：A 无结果、B 有结果的预算 2 recording；当前 attempts/rounds/state。
- 输出：gap 状态与 attempt 结果（read/no_hits/unreadable/error/duplicate）；全局停止原因；UI 明确未尝试/已尝试。
- 迁移：报告 JSON 新字段可选并版本化；旧报告展示“历史未记录”。无需自动重跑旧任务。
- 验收：A 无结果/全不可读/重复 URL 后 B 在预算允许时被尝试；单 gap 无结果正常停止；预算与最大轮数严格不超；取消和网络错误按明示策略处理。
- 风险：继续下一 gap 可能多耗一次已授权预算内检索，必须记录；不可无限重试。
- 回滚：保留已写 round 历史；通过功能开关禁用后续尝试可以，但需展示原因，不能称全部 gap 已研究。

### CORE-FIX-03：统一网页候选发布与快照身份

- 输入：同 URL 旧 body、新候选 body；现有 SourceIdentity::web_url / portable_web / WebSnapshot。
- 输出：显式 `reuse_same_body / create_snapshot / update_version / conflict` 决策；候选批准对应的 digest/version；两个研究入口共用同一发布函数。
- 迁移：新增候选 approved_content_hash / approved_version_id（可空）；旧 imported 记录按 legacy/unknown 显示，不凭当前正文反推历史批准正文。
- 验收：空库、同 URL 同正文、同 URL 新正文、两个 URL 同正文、并发刷新、重复批准、native 交换后批准；所保存 snapshot 必须等于用户实际读取/批准正文。
- 风险：直接覆盖已有 source 会改变其他 notebook；优先不可变快照或显式版本更新，保持旧引用可解析。
- 回滚：旧字段继续可读；保留已创建版本/快照，不删除原资料。

### CORE-FIX-04：报告发布原子提交

- 输入：问题 04 的真实 API fault-injection 测试。
- 输出：显式 SQLite 事务覆盖 ScopeStamp 复核、候选插入与完成报告更新；错误路径写清楚失败，不留下半发布候选。
- 迁移：通常无需 schema 变化；历史 failed 记录下候选先审计，不能批量误删用户已批准资料。
- 验收：两候选中第二 INSERT 失败、最终 UPDATE 失败都回滚本次最终候选；成功路径幂等；running/failed 记录可重开且不自动重播模型请求。
- 风险：事务不能跨网络/模型调用；只包发布数据库动作。
- 回滚：保留旧 schema；可停止报告发布并显示明确失败，不能回到假事务注释。

### CORE-FIX-05：同一快照创建证据与范围戳

- 输入：问题 05 的精确调度投影、当前 typed evidence 与 source/note/insight 检索。
- 输出：同一 snapshot 的 evidence + scope stamp，包含适用的 ownership、revision/version、hash、locator；发送前与提交前检查。
- 迁移：给 report/evidence 加 schema_version；历史报告明确 snapshot_only，不伪装为当前可定位证据；导入时映射本地身份或保持历史身份域。
- 验收：确定性控制在“内容读出之后、预期 stamp 建立之前”解绑/编辑/重解析，必须停止或重读；模型调用后修改原有测试保持；三类记录身份不混淆；同正文新 parse/version 不误指当前 locator。
- 风险：一次读取里的重排序/全文截断也会改变实际 evidence；stamp 必须来自实际送模材料，不只来自源列表。
- 回滚：旧报告仍可读；不能回退到不区分快照和当前文档的解析。

## 后续完善方向

继续保持 Rust core 管理资料身份、版本、证据、任务状态与数据库事务；React 负责展示引用、已读范围、gap 状态和候选决策；Electron 负责本地进程与桌面分发。这些修复不需要加入 Python runtime 或重写现有架构。

借鉴研究型 agent 项目时，优先借鉴有边界的任务分解、缺口记忆、证据记录和结果检查。当前问题 02 表明多轮次数存在并不代表缺口调度完整；问题 01 表明有引用标签并不代表主张被对应证据支持。多 agent 数量、图检索或更多生成菜单不能替代上述基础契约。

长资料后续可以在现有 bounded lexical passage selection 上补 parent/section coverage、语义检索、阶段摘要和覆盖率报告，但应按真实用户问题评估，而不是用一个埋藏关键词命中测试宣称“读完整本书”。研究报告导入目前保存 JSON 快照，后续要为版本、身份映射与 snapshot_only 制定显式契约；本审查没有对未运行的导入边界宣称已复现错误。

## 交接文件

- `findings.json`：5 条问题及精确定位、证据和任务建议。
- `r2_closure.json`：R2-T01 至 T15 的逐项复核。
- `read_files.json`：本子审查实际读取的文件与范围；不声称覆盖所有 746 文件。
- `production_core_probes.mjs`、`production_core_probes.tap`、`production_probe_receipt.json`：真实 API 反例、原始日志与运行元数据。
- `offline_projections.py`、`offline_projection_receipt.json`：早期离线投影与范围读取窗口证据。
