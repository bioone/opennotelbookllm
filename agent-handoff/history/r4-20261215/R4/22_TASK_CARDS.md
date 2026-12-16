# 22　可直接派发的 R4 增量任务卡

此清单是 development_backlog.json 的阅读投影。所有 API 与新文件为建议，任务状态为提案。与原票的关系及接入步骤见 18、19。源码位置相对项目根。外部链接作取舍参照，未声称上游已解决该票。

## R4-T01　播客每句派发与发布复核

阶段 A · P0 · 负责人组 R · 复杂度 M · [Open Notebook 源码](https://github.com/lfnovo/open-notebook/blob/214788ab66734d9e17d30a3a6c851472eaf0b382/commands/podcast_commands.py#L147-L250) · [本地依据或参照](verification/report-podcast-results.json)

|项|本票要求|
|---|---|
|产品目标|阻止撤销后的新请求，旧节目可恢复|
|用户场景|播客配音中移除资料|
|已有能力|入队前已有 stale 检查|
|缺口|首句在途时解绑后仍发两次并短暂写 voiced|
|依据|01 § 受控派发。首句在途时解绑后仍发两次并短暂写 voiced。因此先做阻止撤销后的新请求，旧节目可恢复，以「撤销后新增请求和新发布均为0，旧账单保留」决定是否放行。|
|现有文件|`crates/notebook-core/src/podcast.rs`、`crates/notebook-core/src/podcast/scope.rs`、`crates/notebook-core/src/jobs.rs`、`apps/desktop/src/PodcastLineEditor.tsx`|
|新文件|`crates/notebook-core/src/podcast/dispatch_guard.rs`、`tests/r4-01.test.mjs`|
|核心实现|冻结台词、节目、成员关系、声音与版本，取槽后逐句复核，收尾同事务重验并隔离迟到媒体|
|数据接口|VoiceLease{episode,lines_hash,scope,epoch}|
|接口提案|保留 speak，返回 conflict_reason 与 sent_count|
|数据库|沿用 job_steps 与 usage，增 scope 戳|
|操作|回到需审，显示已发与阻止句数|
|实现依赖|无新增 R4 前置，保留原仓门槛|
|关联原票|R3-T17、R3-T09、R3-T13|
|风险|首句在途可计费|
|回退|停用自动续播，保留已审文本|
|验收|撤销后新增请求和新发布均为0，旧账单保留、正例成立：三句正常生成一条时间线、反例被阻止或明确降级：解绑后再发或写 audio 指针、操作验证：第三句前解绑再开节目。同时保存失败及恢复画面或可重放事件。|
|单元验证|成员代次变化即拒发|
|集成验证|首句 mock 暂停，解绑再释放，重启查库|
|用户验证|第三句前解绑再开节目|
|正例|三句正常生成一条时间线|
|反例|解绑后再发或写 audio 指针|
|性能验证|每句多一次有索引短查，测100句排队开销|
|评测|Q23|
|完成标准|在原入口和失败夹具留存修前/修后结果，单元、集成、用户路径均明确状态。、验收：撤销后新增请求和新发布均为0，旧账单保留。性能记录：每句多一次有索引短查，测100句排队开销。、合入前按19章复跑相关 R3 原条件与全量门禁，未执行项单列；不得把本包诊断当产品通过。|
|禁止|靠 GET 详情事后改状态、禁止用修改预期、绕过授权或删除失败样本换取通过。|

## R4-T02　阻止跨正文派生内容错绑

阶段 A · P0 · 负责人组 E · 复杂度 L · [Open Notebook 源码](https://github.com/lfnovo/open-notebook/blob/214788ab66734d9e17d30a3a6c851472eaf0b382/open_notebook/graphs/source.py#L196-L330) · [本地依据或参照](verification/import_identity_probe.json)

|项|本票要求|
|---|---|
|产品目标|保证搜索到的洞见确实来自那一版|
|用户场景|重复导入同一份 PDF 但解析文本变化|
|已有能力|已有身份归并和同文检查|
|缺口|关闭 embedding 时 B 洞见可挂回 A 原文|
|依据|12 § 身份与版本。关闭 embedding 时 B 洞见可挂回 A 原文。因此先做保证搜索到的洞见确实来自那一版，以「两种开关均无错绑，冲突无重复付费」决定是否放行。|
|现有文件|`crates/notebook-core/src/source_imports.rs`、`crates/notebook-core/src/store.rs`、`crates/notebook-core/src/insights.rs`、`crates/notebook-core/src/evidence.rs`、`apps/desktop/src/SourceImports.tsx`|
|新文件|`crates/notebook-core/src/source_imports/identity_check.rs`、`tests/r4-02.test.mjs`|
|核心实现|派生前查身份与文本摘要，变体先隔离，同一正文才复用，提交前 CAS 再验版本、身份、摘要|
|数据接口|DerivationKey{identity,version,body_hash,parser,recipe}|
|接口提案|导入返回 reused 或 conflict 和原因|
|数据库|为派生物登记来源版本与文本摘要，未知旧项不补 verified|
|操作|展示两个提取版本差异并让用户选|
|实现依赖|无新增 R4 前置，保留原仓门槛|
|关联原票|R3-T03、R3-T05、R3-T14|
|风险|误合并不同格式|
|回退|停用漂移源自动派生，原文可读|
|验收|两种开关均无错绑，冲突无重复付费、正例成立：同文复用且原图不动、反例被阻止或明确降级：保留 A 却命中 B 洞见、操作验证：在全库搜索 B 专属串并回跳。同时保存失败及恢复画面或可重放事件。|
|单元验证|同字节不同正文判不等|
|集成验证|重放同文件 A/B，embed 双态与并发二次导入|
|用户验证|在全库搜索 B 专属串并回跳|
|正例|同文复用且原图不动|
|反例|保留 A 却命中 B 洞见|
|性能验证|重复10次同文，核对提取数和请求数|
|评测|Q02、Q21|
|完成标准|在原入口和失败夹具留存修前/修后结果，单元、集成、用户路径均明确状态。、验收：两种开关均无错绑，冲突无重复付费。性能记录：重复10次同文，核对提取数和请求数。、合入前按19章复跑相关 R3 原条件与全量门禁，未执行项单列；不得把本包诊断当产品通过。|
|禁止|只改 embedding 路径、禁止用修改预期、绕过授权或删除失败样本换取通过。|

## R4-T03　给报告的每个主张核证

阶段 A · P0 · 负责人组 C · 复杂度 L · [DeepTutor 源码](https://github.com/HKUDS/DeepTutor/blob/1961fbe95a16f03c9e0b79834c4b9344454e42a0/tests/agents/research/test_pipeline_stage_contract.py#L326-L367) · [本地依据或参照](verification/report-podcast-results.json)

|项|本票要求|
|---|---|
|产品目标|阻止错误证据背书|
|用户场景|把含数字和局限的报告用于汇报|
|已有能力|常规报告从 Markdown 读章节与编号|
|缺口|错数获 supported，来源行后局限丢失|
|依据|09 § 每条事实的状态。错数获 supported，来源行后局限丢失。因此先做阻止错误证据背书，以「错误不能标 checked，局限完整，原文不丢」决定是否放行。|
|现有文件|`crates/notebook-core/src/artifacts.rs`、`crates/notebook-core/src/grounded_reply/claims.rs`、`crates/notebook-core/src/grounded_reply/measurements.rs`、`apps/desktop/src/ArtifactEditor.tsx`|
|新文件|`crates/notebook-core/src/artifacts/claim_gate.rs`、`crates/notebook-core/src/artifacts/section_parser.rs`、`tests/r4-03.test.mjs`|
|核心实现|先保存完整草稿，结构化区分正文与末尾书目，对测量跨度、对象、单位和限定逐句核验；异常转待审|
|数据接口|ClaimCheck{block,span,anchors,state,reason}|
|接口提案|旧详情增 claim_checks 与 missing_limits|
|数据库|先在版本侧存附加检查结果，后迁入 pla_claim|
|操作|点黄标看原句，保留失配段|
|实现依赖|无新增 R4 前置，保留原仓门槛|
|关联原票|R3-T02、R3-T06、R3-T16|
|风险|旧模板不兼容|
|回退|禁用可信徽标，正文只读|
|验收|错误不能标 checked，局限完整，原文不丢、正例成立：42 ms 对正确对象可定位、反例被阻止或明确降级：合法 [1] 旁错误数或无条件外推、操作验证：点数字、查看图注和局限。同时保存失败及恢复画面或可重放事件。|
|单元验证|来源独立行、±和否定断言|
|集成验证|真实报告入口回放42与98765，重开导出|
|用户验证|点数字、查看图注和局限|
|正例|42 ms 对正确对象可定位|
|反例|合法 [1] 旁错误数或无条件外推|
|性能验证|千条主张测检查时延，禁止逐句模型调用|
|评测|Q01、Q02、Q03|
|完成标准|在原入口和失败夹具留存修前/修后结果，单元、集成、用户路径均明确状态。、验收：错误不能标 checked，局限完整，原文不丢。性能记录：千条主张测检查时延，禁止逐句模型调用。、合入前按19章复跑相关 R3 原条件与全量门禁，未执行项单列；不得把本包诊断当产品通过。|
|禁止|按编号存在直接给整节背书、禁止用修改预期、绕过授权或删除失败样本换取通过。|

## R4-T04　让撤销覆盖历史与输出预算

阶段 A · P0 · 负责人组 P · 复杂度 L · [DeepTutor 源码](https://github.com/HKUDS/DeepTutor/blob/1961fbe95a16f03c9e0b79834c4b9344454e42a0/deeptutor/api/routers/memory.py#L310-L324) · [本地依据或参照](verification/probe.log)

|项|本票要求|
|---|---|
|产品目标|防止已撤销内容自动回流|
|用户场景|在原会话删记忆后继续问|
|已有能力|按本手工条目与字节预算|
|缺口|助手历史回显，改笔记不 stale，长条遮蔽短项|
|依据|06 § 完整请求。助手历史回显，改笔记不 stale，长条遮蔽短项。因此先做防止已撤销内容自动回流，以「受影响旧历史自动携带为0，修改来源暂停，预算解释与实发相等」决定是否放行。|
|现有文件|`crates/notebook-core/src/memory.rs`、`crates/notebook-core/src/notebook_chat.rs`、`crates/notebook-core/src/ask.rs`、`apps/desktop/src/LearningMemory.tsx`|
|新文件|`crates/notebook-core/src/personalization/lease.rs`、`crates/notebook-core/src/personalization/packing.rs`、`tests/r4-04.test.mjs`|
|核心实现|最小版删除立即切断受影响会话回放，给笔记与目标绑修订，超预算继续扫描，返回实际选中与排除理由。后续接依赖图|
|数据接口|MemoryLease{epoch,entry_revs,history_floor}|
|接口提案|现有 memory 详情加 eligible、selected、excluded|
|数据库|app_settings 独立代次与历史边界，随删本清除，后切 pla_scope|
|操作|展示实际使用与暂不使用，删除时提示历史范围|
|实现依赖|无新增 R4 前置，保留原仓门槛|
|关联原票|R3-T11、R3-T13、R3-T29|
|风险|丢上下文|
|回退|关闭注入和受影响历史自动复用|
|验收|受影响旧历史自动携带为0，修改来源暂停，预算解释与实发相等、正例成立：保留无关笔记本正常使用、反例被阻止或明确降级：只删 system、历史仍发、操作验证：添加、改来源、删除、继续聊。同时保存失败及恢复画面或可重放事件。|
|单元验证|500 汉字后短项仍入选|
|集成验证|捕获同会话、单本 Ask、流式、重启、派发竞态完整 payload|
|用户验证|添加、改来源、删除、继续聊|
|正例|保留无关笔记本正常使用|
|反例|只删 system、历史仍发|
|性能验证|50条×多字节及千条历史，记发送体大小|
|评测|Q17、Q18、Q19|
|完成标准|在原入口和失败夹具留存修前/修后结果，单元、集成、用户路径均明确状态。、验收：受影响旧历史自动携带为0，修改来源暂停，预算解释与实发相等。性能记录：50条×多字节及千条历史，记发送体大小。、合入前按19章复跑相关 R3 原条件与全量门禁，未执行项单列；不得把本包诊断当产品通过。|
|禁止|用关键词替换当删除、禁止用修改预期、绕过授权或删除失败样本换取通过。|

## R4-T05　分离未作答、帮助和判分

阶段 A · P0 · 负责人组 L · 复杂度 M · [DeepTutor 源码](https://github.com/HKUDS/DeepTutor/blob/1961fbe95a16f03c9e0b79834c4b9344454e42a0/deeptutor/learning/tests/test_mastery_pass_and_partial_completion.py#L97-L178) · [本地依据或参照](verification/probe.log)

|项|本票要求|
|---|---|
|产品目标|生成可信的学习证据|
|用户场景|测验只答一题并打开提示|
|已有能力|提交、反馈和目标绑定已经贯通|
|缺口|两道空答计错，提示后错答丢失帮助，整卷可绑无关目标|
|依据|11 § 题级观察。两道空答计错，提示后错答丢失帮助，整卷可绑无关目标。因此先做生成可信的学习证据，以「旧尝试可追溯，v2 独立错误仅计实答，重绑幂等」决定是否放行。|
|现有文件|`crates/notebook-core/src/quizzes/model.rs`、`crates/notebook-core/src/learning/objectives.rs`、`apps/desktop/src/LearningGoals.tsx`、`apps/desktop/src/QuizStudio.tsx`|
|新文件|`crates/notebook-core/src/learning/observation.rs`、`tests/r4-05.test.mjs`|
|核心实现|按题读取已提交答案与帮助事件，显式选择题到目标，未答不入错题或负证据，未知旧记录保留|
|数据接口|Observation{item,answer_state,help_state,grade,objective_rev}|
|接口提案|既有 evidence 加 selected binding 与逐题原因|
|数据库|过渡从原记录重算，后接 pla_attempt_observation|
|操作|默认不整卷绑定，空题标未答，帮助独立显示|
|实现依赖|无新增 R4 前置，保留原仓门槛|
|关联原票|R3-T18、R3-T19、R3-T20|
|风险|旧分数口径变化|
|回退|保留旧成绩并停用自动推断|
|验收|旧尝试可追溯，v2 独立错误仅计实答，重绑幂等、正例成立：有提示错误1，未答2、反例被阻止或明确降级：三条错误或提示消失、操作验证：按提示答错，打开错题本和学习日志。同时保存失败及恢复画面或可重放事件。|
|单元验证|遗漏、多选空数组、空白字符与错误提示|
|集成验证|真实 HTTP 交一题加两空，再绑异目标|
|用户验证|按提示答错，打开错题本和学习日志|
|正例|有提示错误1，未答2|
|反例|三条错误或提示消失|
|性能验证|100题单次批量加载帮助，计 SQL 次数|
|评测|Q09、Q11、Q15|
|完成标准|在原入口和失败夹具留存修前/修后结果，单元、集成、用户路径均明确状态。、验收：旧尝试可追溯，v2 独立错误仅计实答，重绑幂等。性能记录：100题单次批量加载帮助，计 SQL 次数。、合入前按19章复跑相关 R3 原条件与全量门禁，未执行项单列；不得把本包诊断当产品通过。|
|禁止|把未答改成正确或直接删除旧记录、禁止用修改预期、绕过授权或删除失败样本换取通过。|

## R4-T06　图表与分析结果共用同一序列

阶段 A · P0 · 负责人组 V · 复杂度 M · [DeepTutor 源码](https://github.com/HKUDS/DeepTutor/blob/1961fbe95a16f03c9e0b79834c4b9344454e42a0/web/app/%28workspace%29/learning/books/components/blocks/InteractiveBlock.tsx#L27-L76) · [本地依据或参照](verification/workspace-results.json)

|项|本票要求|
|---|---|
|产品目标|保持图表、数据、导出一致|
|用户场景|给含缺测和负数的表画折线图|
|已有能力|受限分析和无脚本 HTML 已有|
|缺口|缺失错位、负号消失、步骤顺序可令图表脱离表格|
|依据|10 § 图形语义。缺失错位、负号消失、步骤顺序可令图表脱离表格。因此先做保持图表、数据、导出一致，以「图、表、导出逐点等价，非法管线拒绝」决定是否放行。|
|现有文件|`crates/notebook-core/src/data_tables/analysis.rs`、`crates/notebook-core/src/interactive.rs`、`apps/desktop/src/AnalysisPanel.tsx`、`apps/desktop/src/InteractivePreview.tsx`|
|新文件|`crates/notebook-core/src/data_tables/series.rs`、`apps/desktop/src/data-tables/series.ts`、`tests/r4-06.test.mjs`|
|核心实现|定义 filter*→group→aggregate→chart 约束，允许无图分支；未知操作拒绝。单次物化带符号 nullable 点列给两端，共享金样|
|数据接口|Series{kind,points:[{key,value?,unit,missing}]}|
|接口提案|分析返回 series_v2，错误定位 step_id|
|数据库|结果 JSON 加版本，旧版图不明时只展示原表|
|操作|空值留断点，显示零轴和可读表格|
|实现依赖|无新增 R4 前置，保留原仓门槛|
|关联原票|R3-T24、R3-T25|
|风险|旧页误读|
|回退|有歧义一律退表|
|验收|图、表、导出逐点等价，非法管线拒绝、正例成立：[空,-2,3] 断点、负、正、反例被阻止或明确降级：用绝对值或三柱[2,3,0]、操作验证：离线重开并核对 A/B/C。同时保存失败及恢复画面或可重放事件。|
|单元验证|均值空组和未知过滤器|
|集成验证|重放 probe.log 及求均值后又求和，检查 SVG 数据属性|
|用户验证|离线重开并核对 A/B/C|
|正例|[空,-2,3] 断点、负、正|
|反例|用绝对值或三柱[2,3,0]|
|性能验证|万点测试，降采样保留原表并声明规则|
|评测|Q01、Q22|
|完成标准|在原入口和失败夹具留存修前/修后结果，单元、集成、用户路径均明确状态。、验收：图、表、导出逐点等价，非法管线拒绝。性能记录：万点测试，降采样保留原表并声明规则。、合入前按19章复跑相关 R3 原条件与全量门禁，未执行项单列；不得把本包诊断当产品通过。|
|禁止|只修前端显示、禁止用修改预期、绕过授权或删除失败样本换取通过。|

## R4-T07　统一预算、并发与重试身份

阶段 A · P0 · 负责人组 R · 复杂度 L · [Open Notebook 源码](https://github.com/lfnovo/open-notebook/blob/214788ab66734d9e17d30a3a6c851472eaf0b382/tests/test_quota_no_retry.py#L62-L148) · [本地依据或参照](verification/workspace-results.json)

|项|本票要求|
|---|---|
|产品目标|让用户设置的上限可验证|
|用户场景|并发生成深研、摘要与语音|
|已有能力|已有 usage_ledger 和部分槽位|
|缺口|并发1时3个深研在途，同键改源仍复用，输出上限可能只记账|
|依据|05 § 运行时。并发1时3个深研在途，同键改源仍复用，输出上限可能只记账。因此先做让用户设置的上限可验证，以「限1时峰值≤1，同键改源409，实发与账本一致」决定是否放行。|
|现有文件|`crates/notebook-core/src/research_reports/runtime.rs`、`crates/notebook-core/src/job_steps.rs`、`crates/notebook-core/src/providers.rs`、`crates/notebook-core/src/usage_ledger/meter.rs`、`crates/notebook-core/src/studio_jobs.rs`、`apps/desktop/src/TaskUsage.tsx`|
|新文件|`crates/notebook-core/src/jobs/dispatch.rs`、`crates/notebook-core/src/providers/limits.rs`、`tests/r4-07.test.mjs`|
|核心实现|叶调用统一拿槽、取消、核价与幂等，父级不得重复持槽；按适配器实际发送输出上限。未知远端不得自动重试|
|数据接口|DispatchKey{request_id,normalized_hash,step,epoch}|
|接口提案|同键异参409，usage 区分 estimated、enforced、unknown|
|数据库|新增参数摘要和限制是否落地，兼容旧 null|
|操作|显示排队、实发、预估、未知|
|实现依赖|R4-T01|
|关联原票|R3-T13、R3-T29、R3-T26|
|风险|死锁或重复扣费|
|回退|冻结未明请求，串行派发已验证路径|
|验收|限1时峰值≤1，同键改源409，实发与账本一致、正例成立：相同键同源一次扣费、反例被阻止或明确降级：同键异源沿用旧结果、操作验证：切换预算、取消、手工重试。同时保存失败及恢复画面或可重放事件。|
|单元验证|规范化顺序与异源冲突|
|集成验证|并行3深研+1 Studio，mock 输出上限与断连后重启|
|用户验证|切换预算、取消、手工重试|
|正例|相同键同源一次扣费|
|反例|同键异源沿用旧结果|
|性能验证|测1/2/4槽吞吐、公平性及等待p95|
|评测|Q19、Q23|
|完成标准|在原入口和失败夹具留存修前/修后结果，单元、集成、用户路径均明确状态。、验收：限1时峰值≤1，同键改源409，实发与账本一致。性能记录：测1/2/4槽吞吐、公平性及等待p95。、合入前按19章复跑相关 R3 原条件与全量门禁，未执行项单列；不得把本包诊断当产品通过。|
|禁止|只调 UI 禁用按钮、禁止用修改预期、绕过授权或删除失败样本换取通过。|

## R4-T08　版本保留、备份与迁移清单

阶段 A · P0 · 负责人组 I · 复杂度 L · [DeepTutor 源码](https://github.com/HKUDS/DeepTutor/blob/1961fbe95a16f03c9e0b79834c4b9344454e42a0/tests/services/rag/test_index_versioning.py#L29-L119) · [本地依据或参照](verification/comparison_gc_probe.json)

|项|本票要求|
|---|---|
|产品目标|保住可溯源的历史产物|
|用户场景|半年后重开旧比较或迁移工作区|
|已有能力|v53 保存比较，副本有两种口径|
|缺口|构造换版后旧版本回收；迁移副本漏报分析和交互页|
|依据|14 § 历史依赖。构造换版后旧版本回收；迁移副本漏报分析和交互页。因此先做保住可溯源的历史产物，以「历史可达或明确已删，携带和遗漏逐类对账，删除隐私要求优先」决定是否放行。|
|现有文件|`crates/notebook-core/src/store.rs`、`crates/notebook-core/src/lib.rs`、`crates/notebook-core/src/portable_copy.rs`、`crates/notebook-core/src/transfer.rs`、`crates/notebook-core/src/workspace_backup.rs`、`crates/notebook-core/src/research_reports/comparison_saved.rs`、`apps/desktop/src/PortableCopyDialog.tsx`|
|新文件|`crates/notebook-core/src/store/version_roots.rs`、`crates/notebook-core/src/transfer/coverage.rs`、`tests/r4-08.test.mjs`|
|核心实现|建立所有版本引用根，回收游标分页并防饥饿；预览实际导出集合、个人项和省略项，恢复后对账|
|数据接口|RetentionRoot{owner,version,action} CopyManifest{counts,omitted,stamp}|
|接口提案|预览和执行共享 stamp，冲突409|
|数据库|加反查索引；bundle 变更由集成者分配，不冒用 v22|
|操作|显示哪些随副本转移和无法携带|
|实现依赖|无新增 R4 前置，保留原仓门槛|
|关联原票|R3-T14、R3-T15、R3-T22、R3-T23、R3-T25|
|风险|回收受阻，空间增长|
|回退|暂停 GC，保留升级前整库快照|
|验收|历史可达或明确已删，携带和遗漏逐类对账，删除隐私要求优先、正例成立：保留比较仍可跳转、反例被阻止或明确降级：仅余摘录却标可回原文、操作验证：点旧版原文并核对副本清单。同时保存失败及恢复画面或可重放事件。|
|单元验证|保留根与孤儿、游标超过200|
|集成验证|复现比较GC和 workspace 副本，空库恢复固定版本|
|用户验证|点旧版原文并核对副本清单|
|正例|保留比较仍可跳转|
|反例|仅余摘录却标可回原文|
|性能验证|万历史版本后台分批，测前台阻塞|
|评测|Q02、Q24|
|完成标准|在原入口和失败夹具留存修前/修后结果，单元、集成、用户路径均明确状态。、验收：历史可达或明确已删，携带和遗漏逐类对账，删除隐私要求优先。性能记录：万历史版本后台分批，测前台阻塞。、合入前按19章复跑相关 R3 原条件与全量门禁，未执行项单列；不得把本包诊断当产品通过。|
|禁止|让用户以为便携副本等于全库备份、禁止用修改预期、绕过授权或删除失败样本换取通过。|

## R4-T09　把检索成本拆成可复算阶段

阶段 A · P1 · 负责人组 S · 复杂度 M · [Open Notebook 源码](https://github.com/lfnovo/open-notebook/blob/214788ab66734d9e17d30a3a6c851472eaf0b382/tests/test_text_search_index.py#L140-L217) · [本地依据或参照](verification/perf-r4-100000.json)

|项|本票要求|
|---|---|
|产品目标|找出正文读取与重复聚合的真实代价|
|用户场景|首导大库后急需查证|
|已有能力|已有 guard 和分词倒排|
|缺口|混合检索覆盖计数，导入分段时间与索引读取不全|
|依据|15 § 真实口径。混合检索覆盖计数，导入分段时间与索引读取不全。因此先做找出正文读取与重复聚合的真实代价，以「关键时段无漏算、质量基线不变、失败轮保留」决定是否放行。|
|现有文件|`crates/notebook-core/src/library_search.rs`、`crates/notebook-core/src/library_search/lexical.rs`、`crates/notebook-core/src/retrieval_perf.rs`、`crates/notebook-core/src/source_imports.rs`、`tests/eval/lexical-bench.mjs`|
|新文件|`crates/notebook-core/src/retrieval/stats.rs`、`tests/r4-09.test.mjs`|
|核心实现|每子路径记录解析、切片、去重、等待、提交、维护、扫描、计数、取正文、渲染，汇总采用单调累加|
|数据接口|SearchTrace{scope,mode,rows,bytes,sql_steps,wait,ready}|
|接口提案|调试回执增 trace_rev 和分支计数|
|数据库|不留查询正文，默认只输出测试回执|
|操作|区分已可读和索引就绪|
|实现依赖|无新增 R4 前置，保留原仓门槛|
|关联原票|R3-T12、R3-T31|
|风险|插桩扭曲结果|
|回退|按开关关闭详细计时|
|验收|关键时段无漏算、质量基线不变、失败轮保留、正例成立：小库精确一致、反例被阻止或明确降级：后台成本被移到导入完成之后消失、操作验证：导入时立即查询并取消。同时保存失败及恢复画面或可重放事件。|
|单元验证|两个分支相加不覆盖|
|集成验证|1万、10万多作用域同输入跑冷暖及回放|
|用户验证|导入时立即查询并取消|
|正例|小库精确一致|
|反例|后台成本被移到导入完成之后消失|
|性能验证|交替开关各5轮，报告插桩自身损耗|
|评测|Q21、Q25|
|完成标准|在原入口和失败夹具留存修前/修后结果，单元、集成、用户路径均明确状态。、验收：关键时段无漏算、质量基线不变、失败轮保留。性能记录：交替开关各5轮，报告插桩自身损耗。、合入前按19章复跑相关 R3 原条件与全量门禁，未执行项单列；不得把本包诊断当产品通过。|
|禁止|跨规模复用10万的基线、禁止用修改预期、绕过授权或删除失败样本换取通过。|

## R4-T10　范围内先排名再取原文

阶段 B · P1 · 负责人组 S · 复杂度 L · [DeepTutor 源码](https://github.com/HKUDS/DeepTutor/blob/1961fbe95a16f03c9e0b79834c4b9344454e42a0/tests/services/rag/test_llamaindex_bm25_checkpointing.py#L32-L103) · [本地依据或参照](verification/mixed_search_probe.json)

|项|本票要求|
|---|---|
|产品目标|让跨本、混合和高频查询持续可用|
|用户场景|一条笔记加入大库后反复搜索|
|已有能力|已存词频和长度|
|缺口|广泛命中仍全表正文，混入笔记后路径失效|
|依据|15 § 统计和取数。广泛命中仍全表正文，混入笔记后路径失效。因此先做让跨本、混合和高频查询持续可用，以「金集回归及15章分档预算通过才默认启用」决定是否放行。|
|现有文件|`crates/notebook-core/src/library_search/lexical.rs`、`crates/notebook-core/src/retrieval/lexical_index.rs`、`crates/notebook-core/src/retrieval/lexical_index/postings.rs`、`crates/notebook-core/src/index_rebuild.rs`、`apps/desktop/src/LibraryIndex.tsx`|
|新文件|`crates/notebook-core/src/retrieval/owner_stats.rs`、`crates/notebook-core/src/retrieval/topk.rs`、`tests/r4-10.test.mjs`|
|核心实现|按 owner 维护长度和代次，范围去重计算 N/df，稳定堆排前K后批取正文，索引未就绪明确降级，分批后台重建可断点|
|数据接口|OwnerStats{generation,n,sum_len} TopK{key,score,tie}|
|接口提案|检索增加 index_state 与成本|
|数据库|可丢弃统计表与复合索引，旧库渐进重建|
|操作|就绪状态与取消入口|
|实现依赖|R4-T09、R4-T02|
|关联原票|R3-T12、R3-T31、R3-T11|
|风险|跨本双计导致名次变动|
|回退|双读比对，分支回退旧排序|
|验收|金集回归及15章分档预算通过才默认启用、正例成立：命中相同且只取所需正文、反例被阻止或明确降级：笔记导致全部正文重读、操作验证：输入高频词再切范围，迟到请求无效。同时保存失败及恢复画面或可重放事件。|
|单元验证|同源多本、同分、删源、混合及中文分词|
|集成验证|4000片加笔记对照，10万全库与选库比 ID 顺序|
|用户验证|输入高频词再切范围，迟到请求无效|
|正例|命中相同且只取所需正文|
|反例|笔记导致全部正文重读|
|性能验证|10k/100k/1M 分别报首查、热、写入、RSS、索引体积|
|评测|Q21、Q25|
|完成标准|在原入口和失败夹具留存修前/修后结果，单元、集成、用户路径均明确状态。、验收：金集回归及15章分档预算通过才默认启用。性能记录：10k/100k/1M 分别报首查、热、写入、RSS、索引体积。、合入前按19章复跑相关 R3 原条件与全量门禁，未执行项单列；不得把本包诊断当产品通过。|
|禁止|只测稀有词或只截前N、禁止用修改预期、绕过授权或删除失败样本换取通过。|

## R4-T11　最小画像与可撤销依赖

阶段 B · P0 · 负责人组 P · 复杂度 L · [DeepTutor 源码](https://github.com/HKUDS/DeepTutor/blob/1961fbe95a16f03c9e0b79834c4b9344454e42a0/deeptutor/services/memory/consolidator/references.py#L64-L124) · [本地依据或参照](verification/probe.log)

|项|本票要求|
|---|---|
|产品目标|让历史偏好有依据且可纠正|
|用户场景|按用途查看、修改、关闭和删除个性化|
|已有能力|memory.v1 仅按本 JSON|
|缺口|没有独立的确认、依赖闭包、恢复屏蔽|
|依据|06/14 § 可删除事实。没有独立的确认、依赖闭包、恢复屏蔽。因此先做让历史偏好有依据且可纠正，以「默认关闭、撤销漏用为0、来源可解释、旧库兼容」决定是否放行。|
|现有文件|`crates/notebook-core/src/memory.rs`、`crates/notebook-core/src/store.rs`、`crates/notebook-core/src/workspace_backup.rs`、`apps/desktop/src/LearningMemory.tsx`|
|新文件|`crates/notebook-core/src/personalization/repo.rs`、`crates/notebook-core/src/personalization/revoke.rs`、`apps/desktop/src/personalization/Inspector.tsx`、`tests/r4-11.test.mjs`|
|核心实现|按06和14建作用域、事件与反向边，先影子读取再单写；恢复代次不明默认隔离，所有发送入口共用拒读检查|
|数据接口|PersonalMemory/v1 ProfileView/v1|
|接口提案|GET /api/notebooks/{id}/profile，PATCH 带 epoch，DELETE 带清理范围|
|数据库|pla_scope、signal、memory、basis、dep、revoked|
|操作|原因、范围、删除影响预览、暂停全部|
|实现依赖|R4-T04、R4-T08|
|关联原票|R3-T11、R3-T18、R3-T23|
|风险|残留副本或误清本人作品|
|回退|禁用自动读取，恢复前合并撤销记录|
|验收|默认关闭、撤销漏用为0、来源可解释、旧库兼容、正例成立：明确声明只用于授权本、反例被阻止或明确降级：摘要或旧备份复活旧项、操作验证：撤销后重开旧专题，保留历史但不自动发。同时保存失败及恢复画面或可重放事件。|
|单元验证|相反体裁与同键唯一、循环依赖|
|集成验证|多本、缓存、归档、旧备份、崩溃重启后全角色抓包|
|用户验证|撤销后重开旧专题，保留历史但不自动发|
|正例|明确声明只用于授权本|
|反例|摘要或旧备份复活旧项|
|性能验证|1万事件1000依赖，撤销先阻断再分批清|
|评测|Q16、Q17、Q18、Q19|
|完成标准|在原入口和失败夹具留存修前/修后结果，单元、集成、用户路径均明确状态。、验收：默认关闭、撤销漏用为0、来源可解释、旧库兼容。性能记录：1万事件1000依赖，撤销先阻断再分批清。、合入前按19章复跑相关 R3 原条件与全量门禁，未执行项单列；不得把本包诊断当产品通过。|
|禁止|把十种记忆做成十份可独立召回的副本、禁止用修改预期、绕过授权或删除失败样本换取通过。|

## R4-T12　一份报告的证据计划与编辑

阶段 B · P1 · 负责人组 C · 复杂度 L · [DeepTutor 源码](https://github.com/HKUDS/DeepTutor/blob/1961fbe95a16f03c9e0b79834c4b9344454e42a0/tests/agents/research/test_pipeline_stage_contract.py#L255-L307) · [本地依据或参照](verification/report-podcast-results.json)

|项|本票要求|
|---|---|
|产品目标|让报告承担推理和决策|
|用户场景|围绕一个问题读20篇论文|
|已有能力|常规报告、深研与 Studio 各自选材|
|缺口|默认摘要、长度拒绝和覆盖口径分裂|
|依据|09 § 多文献计划。默认摘要、长度拒绝和覆盖口径分裂。因此先做让报告承担推理和决策，以「关键主张全部指向合法版本和限制，未读显式，三档请求不越界」决定是否放行。|
|现有文件|`crates/notebook-core/src/artifacts.rs`、`crates/notebook-core/src/research_reports/synthesis.rs`、`crates/notebook-core/src/studio_evidence.rs`、`crates/notebook-core/src/context_plan/studio.rs`、`apps/desktop/src/StudioGenerationInputs.tsx`、`apps/desktop/src/ContextCoverage.tsx`|
|新文件|`crates/notebook-core/src/reports/plan.rs`、`crates/notebook-core/src/reports/coverage.rs`、`apps/desktop/src/reports/Plan.tsx`、`tests/r4-12.test.mjs`|
|核心实现|TaskBrief 拆问题与可比条件，按来源分批提证，反例先占位，人工确认大纲，按档限调用，保留未处理和冲突|
|数据接口|EvidencePack{version,claims,unread,contradictions} Plan{outline,budget}|
|接口提案|POST /api/notebooks/{id}/report-plans 仅预览，确认后走原 job|
|数据库|pla_claim 与 pla_anchor；未完成计划挂现有任务|
|操作|可改目标、材料、读者、反证和时长|
|实现依赖|R4-T02、R4-T03、R4-T07、R4-T08|
|关联原票|R3-T11、R3-T16、R3-T14、R3-T15、R3-T33、R3-T04|
|风险|跨段归因丢失|
|回退|回旧草稿编辑器，保留新门禁|
|验收|关键主张全部指向合法版本和限制，未读显式，三档请求不越界、正例成立：同题口径不同先解释差异、反例被阻止或明确降级：20篇只读前16却报100%、操作验证：改学习为决策，比较大纲与实际入选。同时保存失败及恢复画面或可重放事件。|
|单元验证|覆盖、重复作品与相反结论|
|集成验证|20篇含两篇不可解析和超50k，窗口不足时不冒称全文|
|用户验证|改学习为决策，比较大纲与实际入选|
|正例|同题口径不同先解释差异|
|反例|20篇只读前16却报100%|
|性能验证|记录每档总 token、等待、失败、重用|
|评测|Q01、Q02、Q03、Q04、Q05、Q07、Q23|
|完成标准|在原入口和失败夹具留存修前/修后结果，单元、集成、用户路径均明确状态。、验收：关键主张全部指向合法版本和限制，未读显式，三档请求不越界。性能记录：记录每档总 token、等待、失败、重用。、合入前按19章复跑相关 R3 原条件与全量门禁，未执行项单列；不得把本包诊断当产品通过。|
|禁止|只改系统提示或盲目放大上下文、禁止用修改预期、绕过授权或删除失败样本换取通过。|

## R4-T13　可回退的文章规格与离线阅读器

阶段 B · P1 · 负责人组 V · 复杂度 L · [DeepTutor 源码](https://github.com/HKUDS/DeepTutor/blob/1961fbe95a16f03c9e0b79834c4b9344454e42a0/web/tests/iframe-html.test.ts#L126-L165) · [本地依据或参照](verification/study.md)

|项|本票要求|
|---|---|
|产品目标|在不同呈现中保持同一事实|
|用户场景|一篇报告从速读切到推导再点出处|
|已有能力|已有 Markdown、单模板和独立样稿|
|缺口|缺稳定可交互分块及多深度绑定|
|依据|10 § 文章规范。缺稳定可交互分块及多深度绑定。因此先做在不同呈现中保持同一事实，以「必需事实三档一致、离线可读、自动外联为0」决定是否放行。|
|现有文件|`crates/notebook-core/src/interactive.rs`、`crates/notebook-core/src/artifacts.rs`、`apps/desktop/src/InteractivePreview.tsx`、`apps/desktop/src/VersionPassage.tsx`、`apps/desktop/src/ArtifactEditor.tsx`|
|新文件|`crates/notebook-core/src/articles/spec.rs`、`crates/notebook-core/src/articles/export.rs`、`apps/desktop/src/articles/Reader.tsx`、`tests/r4-13.test.mjs`|
|核心实现|验证 ArticleSpec、稳定 ID 和必要限制，以可信组件渲染，未知组件静态退化，禁止模型可执行文本，独立打包并打印|
|数据接口|ArticleSpec/v1 见 contracts/article_schema.json|
|接口提案|GET /api/artifacts/{id}/article?revision_id=... 与离线导出|
|数据库|pla_article 引用原修订，语义映射到 pla_claim|
|操作|保留阅读锚点、批注、键盘回跳，显示证据可用性|
|实现依赖|R4-T06、R4-T12|
|关联原票|R3-T16、R3-T21、R3-T25、R3-T07、R3-T08|
|风险|外联或脚本权限扩大|
|回退|只读文本表格与原有导出|
|验收|必需事实三档一致、离线可读、自动外联为0、正例成立：合法图表含原表及出处、反例被阻止或明确降级：任意脚本、外联、主进程桥接、操作验证：逐折切换，展开公式和返回引用。同时保存失败及恢复画面或可重放事件。|
|单元验证|未知组件、孤立 claim 与缺 caveat 拒绝或静态降级|
|集成验证|断网重开、无 JS、受限预览、固定修订打印核对|
|用户验证|逐折切换，展开公式和返回引用|
|正例|合法图表含原表及出处|
|反例|任意脚本、外联、主进程桥接|
|性能验证|长文200块实测首屏与切换，打印不丢内容|
|评测|Q02、Q06、Q08、Q22|
|完成标准|在原入口和失败夹具留存修前/修后结果，单元、集成、用户路径均明确状态。、验收：必需事实三档一致、离线可读、自动外联为0。性能记录：长文200块实测首屏与切换，打印不丢内容。、合入前按19章复跑相关 R3 原条件与全量门禁，未执行项单列；不得把本包诊断当产品通过。|
|禁止|直接执行模型 HTML 或 MDX、禁止用修改预期、绕过授权或删除失败样本换取通过。|

## R4-T14　测量独立解释和迁移

阶段 B · P1 · 负责人组 L · 复杂度 L · [DeepTutor 源码](https://github.com/HKUDS/DeepTutor/blob/1961fbe95a16f03c9e0b79834c4b9344454e42a0/tests/capabilities/test_mastery_semantic_assessment.py#L401-L455) · [本地依据或参照](verification/learning_policy_probe.log)

|项|本票要求|
|---|---|
|产品目标|把回忆、理解、迁移分开|
|用户场景|看懂了例子，能否处理没见过的问题|
|已有能力|v1 用题ID与跨日判定|
|缺口|同题新ID或错误时间可升级，错后快速恢复|
|依据|11 § 迁移。同题新ID或错误时间可升级，错后快速恢复。因此先做把回忆、理解、迁移分开，以「无证据升级0，跨日保留可解释且不吞反证」决定是否放行。|
|现有文件|`crates/notebook-core/src/learning/policy.rs`、`crates/notebook-core/src/learning/objectives.rs`、`crates/notebook-core/src/learning/projection.rs`、`apps/desktop/src/LearningGoals.tsx`、`apps/desktop/src/StudySession.tsx`|
|新文件|`crates/notebook-core/src/learning/state_v2.rs`、`crates/notebook-core/src/learning/rubric.rs`、`apps/desktop/src/learning/Explain.tsx`、`tests/r4-14.test.mjs`|
|核心实现|记录题族、情境、可核对解释点、提示和可信时间；新错误使相关独立证据待复核，按概念输出证据向量|
|数据接口|LearnState/v2 + Observation|
|接口提案|目标详情附 v2 证据与未知理由，旧 grade 保留|
|数据库|pla_attempt_observation，复用旧题和版本|
|操作|先作答、可跳过、给画线证据或量表复核|
|实现依赖|R4-T05|
|关联原票|R3-T18、R3-T19、R3-T20|
|风险|误判开放式答案|
|回退|回退仅显示客观作答，关闭自动升级|
|验收|无证据升级0，跨日保留可解释且不吞反证、正例成立：无提示跨情境达标，隔日保持、反例被阻止或明确降级：题干换 ID 就叫迁移、操作验证：讲给同事后判断另一站点例子并看说明。同时保存失败及恢复画面或可重放事件。|
|单元验证|坏日期、跨日边界、同题改写与高信心误答|
|集成验证|重放 learning_policy_probe，加真新情境、逆序绑定|
|用户验证|讲给同事后判断另一站点例子并看说明|
|正例|无提示跨情境达标，隔日保持|
|反例|题干换 ID 就叫迁移|
|性能验证|1万事件投影与增量结果相同|
|评测|Q09、Q10、Q11、Q12|
|完成标准|在原入口和失败夹具留存修前/修后结果，单元、集成、用户路径均明确状态。、验收：无证据升级0，跨日保留可解释且不吞反证。性能记录：1万事件投影与增量结果相同。、合入前按19章复跑相关 R3 原条件与全量门禁，未执行项单列；不得把本包诊断当产品通过。|
|禁止|用模型自评、词面相似或自信替代理解、禁止用修改预期、绕过授权或删除失败样本换取通过。|

## R4-T15　把下一步接回原文

阶段 B · P1 · 负责人组 L · 复杂度 M · [DeepTutor 源码](https://github.com/HKUDS/DeepTutor/blob/1961fbe95a16f03c9e0b79834c4b9344454e42a0/deeptutor/learning/scheduler.py#L141-L187) · [本地依据或参照](verification/learning_policy_probe.log)

|项|本票要求|
|---|---|
|产品目标|继续学习总有可执行的下一步|
|用户场景|明天从已通过的先修回到未学内容|
|已有能力|路径、今日和复习分别排序|
|缺口|路径首项可能已通过且未到期，延期取最大值|
|依据|11/16 § 恢复。路径首项可能已通过且未到期，延期取最大值。因此先做继续学习总有可执行的下一步，以「两个入口一致，跳过生效，草稿不丢」决定是否放行。|
|现有文件|`crates/notebook-core/src/learning/path.rs`、`crates/notebook-core/src/learning/review_queue.rs`、`crates/notebook-core/src/learning/projection.rs`、`apps/desktop/src/LearningPath.tsx`、`apps/desktop/src/LearningJournal.tsx`|
|新文件|`crates/notebook-core/src/learning/next_action.rs`、`apps/desktop/src/learning/Resume.tsx`、`tests/r4-15.test.mjs`|
|核心实现|先校验依赖、可打开和到期，再按问题与学习证据排序；跳过本轮和覆盖延期采用最后有效动作，拓扑顺序只用于展示|
|数据接口|NextAction{target,reason,due,anchor,valid_until}|
|接口提案|今日与路径复用一个 selector，返回空态|
|数据库|沿用 journal 和 review_events，新动作带版本|
|操作|可继续、稍后、本次跳过、修复材料|
|实现依赖|R4-T14|
|关联原票|R3-T18、R3-T19、R3-T20、R3-T21|
|风险|过度推荐到期项|
|回退|保留手工列表与书签|
|验收|两个入口一致，跳过生效，草稿不丢、正例成立：推荐 B，注明前提、反例被阻止或明确降级：回到 A 死循环或不可点击、操作验证：从路径与今日分别点击返回同一锚点。同时保存失败及恢复画面或可重放事件。|
|单元验证|A已通过未到期、B可学、C锁定，允许全完成|
|集成验证|模拟时钟、延期缩短、删除原文、重开草稿|
|用户验证|从路径与今日分别点击返回同一锚点|
|正例|推荐 B，注明前提|
|反例|回到 A 死循环或不可点击|
|性能验证|1000节点和环输入，记录排序耗时|
|评测|Q08、Q11、Q26|
|完成标准|在原入口和失败夹具留存修前/修后结果，单元、集成、用户路径均明确状态。、验收：两个入口一致，跳过生效，草稿不丢。性能记录：1000节点和环输入，记录排序耗时。、合入前按19章复跑相关 R3 原条件与全量门禁，未执行项单列；不得把本包诊断当产品通过。|
|禁止|用拓扑第一个节点做行动推荐、禁止用修改预期、绕过授权或删除失败样本换取通过。|

## R4-T16　阅读深度和个性化预览

阶段 C · P1 · 负责人组 P · 复杂度 M · [DeepTutor 源码](https://github.com/HKUDS/DeepTutor/blob/1961fbe95a16f03c9e0b79834c4b9344454e42a0/tests/reading/test_study_guidance.py#L94-L164) · [本地依据或参照](verification/probe.log)

|项|本票要求|
|---|---|
|产品目标|按概念决定讲法，随时反转|
|用户场景|会机器学习但初读统计推断的用户读评测|
|已有能力|已能选区提问与手工偏好|
|缺口|缺本次预览、独立深度和反向解释|
|依据|07 § 阅读。缺本次预览、独立深度和反向解释。因此先做按概念决定讲法，随时反转，以「切换已有层零调用，撤销后无个性化残留」决定是否放行。|
|现有文件|`crates/notebook-core/src/context_plan.rs`、`apps/desktop/src/SelectionActions.tsx`、`apps/desktop/src/LearningMemory.tsx`、`apps/desktop/src/VersionPassage.tsx`|
|新文件|`crates/notebook-core/src/personalization/reader.rs`、`apps/desktop/src/articles/DepthSwitch.tsx`、`tests/r4-16.test.mjs`|
|核心实现|读取明确需求、概念状态和偏好，单独处理自评和客观表现，允许手动覆写并把关键 caveat 固定在短版|
|数据接口|ReaderPlan{minutes,mode,expand,why,ignored}|
|接口提案|POST /api/notebooks/{id}/context-preview 本地预览|
|数据库|只用 pla_scope 和 pla_memory，可选最少事件|
|操作|3/15/60、图文、推导切换，保持焦点与草稿|
|实现依赖|R4-T11、R4-T13、R4-T14|
|关联原票|R3-T11、R3-T18、R3-T21|
|风险|自动简化遮蔽条件|
|回退|退回统一手动展示|
|验收|切换已有层零调用，撤销后无个性化残留、正例成立：已知定义可折，限定词仍可见、反例被阻止或明确降级：停留长即标不会，摘要删限制、操作验证：前后切换、关记忆重开、找出适用范围。同时保存失败及恢复画面或可重放事件。|
|单元验证|两种停留解释不得改变知识等级|
|集成验证|模拟审稿追问与真实求例，检查最终请求和恢复位置|
|用户验证|前后切换、关记忆重开、找出适用范围|
|正例|已知定义可折，限定词仍可见|
|反例|停留长即标不会，摘要删限制|
|性能验证|200块切换与token差额逐次报告|
|评测|Q06、Q08、Q16、Q19|
|完成标准|在原入口和失败夹具留存修前/修后结果，单元、集成、用户路径均明确状态。、验收：切换已有层零调用，撤销后无个性化残留。性能记录：200块切换与token差额逐次报告。、合入前按19章复跑相关 R3 原条件与全量门禁，未执行项单列；不得把本包诊断当产品通过。|
|禁止|用职业决定是否省略概念、禁止用修改预期、绕过授权或删除失败样本换取通过。|

## R4-T17　可信作者样本与修改归因

阶段 C · P1 · 负责人组 W · 复杂度 L · [DeepTutor 源码](https://github.com/HKUDS/DeepTutor/blob/1961fbe95a16f03c9e0b79834c4b9344454e42a0/deeptutor/book/authoring.py#L99-L132) · [本地依据或参照](verification/study.md)

|项|本票要求|
|---|---|
|产品目标|积累不会自我污染的规则依据|
|用户场景|导入20篇自写与混合文稿|
|已有能力|笔记和成果保留修订来源|
|缺口|人工编辑一字无法证明整篇自写|
|依据|08 § 修改。人工编辑一字无法证明整篇自写。因此先做积累不会自我污染的规则依据，以「模型原文进入本人样本为0，无测试族泄漏」决定是否放行。|
|现有文件|`crates/notebook-core/src/note_revisions.rs`、`crates/notebook-core/src/artifacts.rs`、`apps/desktop/src/ArtifactEditor.tsx`、`apps/desktop/src/NoteDialog.tsx`|
|新文件|`crates/notebook-core/src/personalization/authorship.rs`、`crates/notebook-core/src/personalization/diff.rs`、`apps/desktop/src/writing/Sources.tsx`、`tests/r4-17.test.mjs`|
|核心实现|按作品族隔离14/3/3，按块、移动、字素对齐，锁定引文与事实变更，混合只记经确认的编辑动作|
|数据接口|AuthoredSpan{origin,revision,start,end} EditIntent|
|接口提案|POST /api/notebooks/{id}/writing-samples 与 edit-signals|
|数据库|pla_signal、basis 仅存指针和非敏感统计，范围继承|
|操作|圈选自写部分、排除模板、归类纠错或一次性要求|
|实现依赖|R4-T11、R4-T03|
|关联原票|R3-T16、R3-T21、R3-T23|
|风险|自报与粘贴来源不明|
|回退|冻结提取保留原件|
|验收|模型原文进入本人样本为0，无测试族泄漏、正例成立：三篇独立编辑触发确认、反例被阻止或明确降级：接受原样 AI 文本被学成自写、操作验证：在来源页查看支持实例与反例。同时保存失败及恢复画面或可重放事件。|
|单元验证|作品族去重、搬段和改数字|
|集成验证|重放模型草稿改一字、三篇删空话、撤销样本|
|用户验证|在来源页查看支持实例与反例|
|正例|三篇独立编辑触发确认|
|反例|接受原样 AI 文本被学成自写|
|性能验证|20篇离线处理，记录耗时、峰值、外发0|
|评测|Q13、Q14、Q15、Q17|
|完成标准|在原入口和失败夹具留存修前/修后结果，单元、集成、用户路径均明确状态。、验收：模型原文进入本人样本为0，无测试族泄漏。性能记录：20篇离线处理，记录耗时、峰值、外发0。、合入前按19章复跑相关 R3 原条件与全量门禁，未执行项单列；不得把本包诊断当产品通过。|
|禁止|把人工保存等同原作、禁止用修改预期、绕过授权或删除失败样本换取通过。|

## R4-T18　按体裁应用风格并盲评

阶段 C · P2 · 负责人组 W · 复杂度 M · [Open Notebook 源码](https://github.com/lfnovo/open-notebook/blob/214788ab66734d9e17d30a3a6c851472eaf0b382/frontend/src/app/%28dashboard%29/transformations/components/TransformationPlayground.tsx#L27-L128) · [本地依据或参照](verification/study.md)

|项|本票要求|
|---|---|
|产品目标|减少个人改稿负担且不牺牲严谨|
|用户场景|一份证据分别写组会简报和科研综述|
|已有能力|已有模板编辑和版本比较基础|
|缺口|缺按体裁解释规则与局改验收|
|依据|08/17 § 风格与试验。缺按体裁解释规则与局改验收。因此先做减少个人改稿负担且不牺牲严谨，以「事实零退化，按Q13–15记录弃权和净改稿；无真人结果保持可选」决定是否放行。|
|现有文件|`crates/notebook-core/src/transformations.rs`、`crates/notebook-core/src/artifacts.rs`、`apps/desktop/src/TemplateManager.tsx`、`apps/desktop/src/ArtifactEditor.tsx`|
|新文件|`crates/notebook-core/src/personalization/style.rs`、`apps/desktop/src/writing/RuleReview.tsx`、`tests/r4-18.test.mjs`|
|核心实现|只选同体裁授权样例，显式要求覆盖本次，限定三条规则两段示例，一次重写后回查主张；拒绝可撤销|
|数据接口|StylePlan{rules,examples,protected,revision}|
|接口提案|生成 options 增 style_plan 与 explain_ids|
|数据库|pla_memory 和 pla_dep，原文不写日志|
|操作|三臂匿名预览、归因、保留本人版本|
|实现依赖|R4-T17、R4-T12|
|关联原票|R3-T16、R3-T23、R3-T29|
|风险|复制旧稿与过拟合|
|回退|去示例再去规则，恢复通用稿|
|验收|事实零退化，按Q13–15记录弃权和净改稿；无真人结果保持可选、正例成立：短报先结论，讲义先例子、反例被阻止或明确降级：改数字、删不确定性或复制客户名、操作验证：作者盲选、改稿计时并接受或关掉规则。同时保存失败及恢复画面或可重放事件。|
|单元验证|相反体裁保持独立|
|集成验证|冻结3个留出族，校验原始证据与样例不串|
|用户验证|作者盲选、改稿计时并接受或关掉规则|
|正例|短报先结论，讲义先例子|
|反例|改数字、删不确定性或复制客户名|
|性能验证|样例≤600 tokens，至多一次局改|
|评测|Q13、Q14、Q15、Q19|
|完成标准|在原入口和失败夹具留存修前/修后结果，单元、集成、用户路径均明确状态。、验收：事实零退化，按Q13–15记录弃权和净改稿；无真人结果保持可选。性能记录：样例≤600 tokens，至多一次局改。、合入前按19章复跑相关 R3 原条件与全量门禁，未执行项单列；不得把本包诊断当产品通过。|
|禁止|凭风格模型自分上线、禁止用修改预期、绕过授权或删除失败样本换取通过。|

## R4-T19　专题差异、局部修订和断点恢复

阶段 C · P1 · 负责人组 E · 复杂度 L · [DeepTutor 源码](https://github.com/HKUDS/DeepTutor/blob/1961fbe95a16f03c9e0b79834c4b9344454e42a0/deeptutor/book/engine.py#L1758-L1833) · [本地依据或参照](verification/comparison_gc_probe.json)

|项|本票要求|
|---|---|
|产品目标|知道哪句话要变以及依据|
|用户场景|半年100篇后加入4篇新作和1篇修订|
|已有能力|来源、研究和成果有历史修订|
|缺口|缺跨修订影响分析与保留手改的统一差异|
|依据|16 § 场景二。缺跨修订影响分析与保留手改的统一差异。因此先做知道哪句话要变以及依据，以「不受影响块摘要不变，手改冲突待审，旧版可回看」决定是否放行。|
|现有文件|`crates/notebook-core/src/research_reports/snapshot.rs`、`crates/notebook-core/src/research_reports/publication.rs`、`crates/notebook-core/src/artifacts/reuse.rs`、`apps/desktop/src/DeepResearch.tsx`、`apps/desktop/src/ArtifactLibrary.tsx`|
|新文件|`crates/notebook-core/src/reports/impact.rs`、`crates/notebook-core/src/reports/merge.rs`、`apps/desktop/src/reports/Changes.tsx`、`tests/r4-19.test.mjs`|
|核心实现|按作品与版本分类，反向边定位加一次问题反搜，逐项区分支持、冲突、不可比，三方合并，审后提交|
|数据接口|ImpactSet{from,to,changed_blocks,unresolved,manual}|
|接口提案|POST /api/artifacts/{id}/impact 与 apply，携 base_revision_id|
|数据库|pla_dep、claim、anchor 和旧修订，按本授权|
|操作|恢复卡解释当时、现在、下一步；逐段接受|
|实现依赖|R4-T12、R4-T11、R4-T13|
|关联原票|R3-T03、R3-T06、R3-T15、R3-T16、R3-T21、R3-T33|
|风险|错认同名作品或覆盖手写|
|回退|保留旧指针，只展示差异|
|验收|不受影响块摘要不变，手改冲突待审，旧版可回看、正例成立：105次输入、104当前独立作品、反例被阻止或明确降级：无权私注外发、整篇静默刷新、操作验证：点变化到历史原文，接受一段再撤销。同时保存失败及恢复画面或可重放事件。|
|单元验证|同名异作、换版和人工并发|
|集成验证|100+5，1冲突、1不可比、跨本未授权、重启重放|
|用户验证|点变化到历史原文，接受一段再撤销|
|正例|105次输入、104当前独立作品|
|反例|无权私注外发、整篇静默刷新|
|性能验证|记录重算段数、token和全量对照漏变率|
|评测|Q02、Q03、Q07、Q26|
|完成标准|在原入口和失败夹具留存修前/修后结果，单元、集成、用户路径均明确状态。、验收：不受影响块摘要不变，手改冲突待审，旧版可回看。性能记录：记录重算段数、token和全量对照漏变率。、合入前按19章复跑相关 R3 原条件与全量门禁，未执行项单列；不得把本包诊断当产品通过。|
|禁止|按标题去重或只看新论文、禁止用修改预期、绕过授权或删除失败样本换取通过。|

## R4-T20　低打扰建议和本地周回顾

阶段 D · P2 · 负责人组 P · 复杂度 M · [DeepTutor 源码](https://github.com/HKUDS/DeepTutor/blob/1961fbe95a16f03c9e0b79834c4b9344454e42a0/tests/services/test_suggestions.py#L376-L456) · [本地依据或参照](verification/learning_policy_probe.log)

|项|本票要求|
|---|---|
|产品目标|让提示节约时间|
|用户场景|遇到前置缺口或过时结论|
|已有能力|已有任务通知与今日安排|
|缺口|无学习价值和打扰成本的选择规则|
|依据|05 § 主动。无学习价值和打扰成本的选择规则。因此先做让提示节约时间，以「关闭后展示0，单会话≤1，每天≤2；净收益未知不默认开」决定是否放行。|
|现有文件|`crates/notebook-core/src/job_notifications.rs`、`crates/notebook-core/src/learning/projection.rs`、`apps/desktop/src/JobNotifications.tsx`、`apps/desktop/src/LearningJournal.tsx`|
|新文件|`crates/notebook-core/src/personalization/nudge.rs`、`apps/desktop/src/learning/Suggestion.tsx`、`tests/r4-20.test.mjs`|
|核心实现|按05生成本地候选，校验证据、可执行性、冷却和禁用，用户点击后才进入花费预览|
|数据接口|Nudge{rule,ref,basis_rev,action,next_ms}|
|接口提案|GET suggestions 和 PATCH dismiss/snooze/disable|
|数据库|pla_nudge，仅本地可清理|
|操作|最多一条非阻断提示，明确理由与关闭|
|实现依赖|R4-T15、R4-T16、R4-T19|
|关联原票|R3-T13、R3-T19、R3-T21|
|风险|提示疲劳|
|回退|关闭推荐，保留数据完整性警告|
|验收|关闭后展示0，单会话≤1，每天≤2；净收益未知不默认开、正例成立：新证据出现给核对入口、反例被阻止或明确降级：无证据、静默期或关闭后打扰、操作验证：忽略、延后、永久关闭，再读同段。同时保存失败及恢复画面或可重放事件。|
|单元验证|时区、跨日、重复事件和双拒绝|
|集成验证|虚拟时钟30天，重启与授权撤回|
|用户验证|忽略、延后、永久关闭，再读同段|
|正例|新证据出现给核对入口|
|反例|无证据、静默期或关闭后打扰|
|性能验证|无模型被动计算，记录每次触发耗时|
|评测|Q16、Q20、Q26|
|完成标准|在原入口和失败夹具留存修前/修后结果，单元、集成、用户路径均明确状态。、验收：关闭后展示0，单会话≤1，每天≤2；净收益未知不默认开。性能记录：无模型被动计算，记录每次触发耗时。、合入前按19章复跑相关 R3 原条件与全量门禁，未执行项单列；不得把本包诊断当产品通过。|
|禁止|按用户打开次数优化、禁止用修改预期、绕过授权或删除失败样本换取通过。|

## R4-T21　以学习与修改结果验收产品

阶段 A · P0 · 负责人组 Q · 复杂度 L · [DeepTutor 源码](https://github.com/HKUDS/DeepTutor/blob/1961fbe95a16f03c9e0b79834c4b9344454e42a0/tests/capabilities/test_mastery_semantic_assessment.py#L197-L276) · [本地依据或参照](verification/probe.log)

|项|本票要求|
|---|---|
|产品目标|把真实理解和愿意读纳入版本决策|
|用户场景|验收一次新版本能否帮我真正学会|
|已有能力|已有 gold 与回执、UI 脚本|
|缺口|模型、用户、长期保留与实际桌面证据不完整|
|依据|17 § 分母。模型、用户、长期保留与实际桌面证据不完整。因此先做把真实理解和愿意读纳入版本决策，以「门禁执行器拒绝虚假通过，真人、模型、平台独立给结论」决定是否放行。|
|现有文件|`tests/eval/score_claims.mjs`、`tests/eval/run-model-baseline.mjs`、`tests/ui-render-stability.mjs`、`tests/ui-reading-selection.mjs`、`tests/ui-wrong-answers.mjs`、`tests/ui-citation-return.mjs`、`tests/ui-learning-journal.mjs`、`tests/ui-learning-memory.mjs`、`tests/ui-outbound-tools.mjs`、`tests/ui-slide-export.mjs`|
|新文件|`tests/eval/learning-outcomes.mjs`、`tests/eval/consent-regression.mjs`、`tests/r4-21.test.mjs`|
|核心实现|冻结26项指标、对照、样本族和盲评；把新反例注册进正式门禁，按平台拆环境失败和产品失败；桌面观察必须等到当前本、日期与版本的加载完成信号，再核对真实状态和焦点，保留初始失败与迟到覆盖样本|
|数据接口|EvalReceipt{run,input_hash,condition,attempts,missing,not_run}|
|接口提案|离线评测 CLI 与现有回执，产品不新增外发|
|数据库|不改生产库，参与者记录本地单存可撤回|
|操作|评审表仅展示匿名版本和证据抽样，真机走原入口|
|实现依赖|无新增 R4 前置，保留原仓门槛|
|关联原票|R3-T10、R3-T14、R3-T15、R3-T23、R3-T30、R3-T31、R3-T01|
|风险|自选样本与学习迁移混杂|
|回退|停止真人试验，保留红例和不可推断范围|
|验收|门禁执行器拒绝虚假通过，真人、模型、平台独立给结论、正例成立：事实正确但用户不会也可如实记录、反例被阻止或明确降级：模型高分代替理解或把退出者剔除、操作验证：本人无提示解释并在新题选择划分。同时保存失败及恢复画面或可重放事件。|
|单元验证|缺失、拒答、跨族泄漏、分母和异步未就绪状态|
|集成验证|用合成输入验证 n_of_1，再经授权做八对材料延迟验收|
|用户验证|本人无提示解释并在新题选择划分|
|正例|事实正确但用户不会也可如实记录|
|反例|模型高分代替理解或把退出者剔除|
|性能验证|比较开销、延迟与重做，计总时间而非首字|
|评测|Q01、Q08、Q10、Q11、Q13、Q18、Q25|
|完成标准|在原入口和失败夹具留存修前/修后结果，单元、集成、用户路径均明确状态。、验收：门禁执行器拒绝虚假通过，真人、模型、平台独立给结论。性能记录：比较开销、延迟与重做，计总时间而非首字。、合入前按19章复跑相关 R3 原条件与全量门禁，未执行项单列；不得把本包诊断当产品通过。|
|禁止|固定睡眠刷绿、移除失败行、重写 gold 或自测自证、禁止用修改预期、绕过授权或删除失败样本换取通过。|

## R4-T22　单用户恢复与发布演练

阶段 D · P1 · 负责人组 I · 复杂度 L · [Open Notebook 源码](https://github.com/lfnovo/open-notebook/blob/214788ab66734d9e17d30a3a6c851472eaf0b382/tests/test_sources_api.py#L269-L339) · [本地依据或参照](verification/workspace-results.json)

|项|本票要求|
|---|---|
|产品目标|让长期积累真正带得走|
|用户场景|更换工作目录或升级失败后恢复|
|已有能力|已有整库备份和 Windows 发布工具|
|缺口|当前平台无法证明安装升级、私有数据恢复和稳定性|
|依据|13/14 § 回退。当前平台无法证明安装升级、私有数据恢复和稳定性。因此先做让长期积累真正带得走，以「恢复零静默丢失，跨平台与真实模型按独立回执，未跑不得放行」决定是否放行。|
|现有文件|`crates/notebook-core/src/workspace_backup.rs`、`crates/notebook-core/src/transfer.rs`、`crates/notebook-core/src/store.rs`、`tests/install-verification.test.mjs`、`tests/large-workspace.test.mjs`、`apps/desktop/electron/main.cjs`|
|新文件|`tests/restore-privacy.test.mjs`、`tests/ui-recovery.mjs`、`tests/r4-22.test.mjs`|
|核心实现|冻结候选、许可与版本，备份到新目录恢复，合并撤销账本，测试磁盘不足和升级中断，平台分别签收|
|数据接口|ReleaseProof{artifact_hash,platform,schema,restore,privacy}|
|接口提案|保留备份接口，增加兼容预检与省略警告|
|数据库|检查版本、外键、计数、媒体和撤销，旧工作区只读|
|操作|指明恢复目标、替换前验证和返回原目录|
|实现依赖|R4-T08、R4-T11、R4-T13、R4-T21、R4-T07|
|关联原票|R3-T22、R3-T23、R3-T24、R3-T25、R3-T26、R3-T30、R3-T31|
|风险|误覆写原件或撤销项复活|
|回退|切回只读旧副本并隔离个性化|
|验收|恢复零静默丢失，跨平台与真实模型按独立回执，未跑不得放行、正例成立：恢复前后已验证对象一致、反例被阻止或明确降级：损坏后覆盖旧库或把 Linux 夹具当 Windows 安装、操作验证：重开历史讲义、笔记、离线页并查删除项。同时保存失败及恢复画面或可重放事件。|
|单元验证|损坏包、版本过新、恢复缺账本|
|集成验证|真实候选在获授权平台上升级与回滚，断电模拟和副本回读|
|用户验证|重开历史讲义、笔记、离线页并查删除项|
|正例|恢复前后已验证对象一致|
|反例|损坏后覆盖旧库或把 Linux 夹具当 Windows 安装|
|性能验证|记录恢复时间、磁盘峰值和首开p95|
|评测|Q18、Q22、Q23、Q24、Q25|
|完成标准|在原入口和失败夹具留存修前/修后结果，单元、集成、用户路径均明确状态。、验收：恢复零静默丢失，跨平台与真实模型按独立回执，未跑不得放行。性能记录：记录恢复时间、磁盘峰值和首开p95。、合入前按19章复跑相关 R3 原条件与全量门禁，未执行项单列；不得把本包诊断当产品通过。|
|禁止|改 schema_meta 数字降级、禁止用修改预期、绕过授权或删除失败样本换取通过。|
