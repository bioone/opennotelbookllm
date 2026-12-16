# DeepTutor 1.7.7 源码复审与本地迁移决策

**研究日期 2026-12-15**。经 GitHub API 分别读取 [main 分支](https://github.com/HKUDS/DeepTutor/tree/1961fbe95a16f03c9e0b79834c4b9344454e42a0)、[发行页](https://github.com/HKUDS/DeepTutor/releases/tag/v1.7.7)、[带注释标签指向](https://api.github.com/repos/HKUDS/DeepTutor/git/tags/01e9f16c96b993793cea4607268fc66c9f53cd03) 和 [版本常量](https://github.com/HKUDS/DeepTutor/blob/1961fbe95a16f03c9e0b79834c4b9344454e42a0/deeptutor/__version__.py#L9)。本次可见 main HEAD 与 v1.7.7 均指向 `1961fbe95a16f03c9e0b79834c4b9344454e42a0`。发行说明正文标 12 月 12 日，GitHub 的 published_at 是 2026-12-13 00:31:37 UTC。包内 `agent-handoff/PI_DEEPTUTOR_LOCAL_GAPS.md` 记录了相同提交，故变化判断应以本地工作树为准。研究取样覆盖后端、前端、官方指南及回归测试。所有下文源码链接锁定这次提交。根目录 [许可证](https://github.com/HKUDS/DeepTutor/blob/1961fbe95a16f03c9e0b79834c4b9344454e42a0/LICENSE#L2-L4) 标示 Apache 2.0。这里提议独立实现行为契约，未复制其应用代码。

**证据范围**　源码和测试断言采用静态核对。仅 §8 的独立计算探针在本次环境实际执行。完整 DeepTutor 服务、Web/Electron、模型、官方测试套件均为 Not Run。测试名称和断言表示作者要求的行为，不能证明部署后表现或教学效果。下文 `core/` 代指上传项目的 `crates/notebook-core/src/`，`ui/` 代指 `apps/desktop/src/`。

## 先看三个会改变本地路线的结论

1. **把“学到了什么”拆成当时表现与当前判断。** 成功独立解释过、今天能迁移、今天需要复习可以同时有不同答案。DeepTutor 已把历史通过与复习风险分开。本地有不错的跨日判断，应保留，再增加新情境与无提示证据。
2. **对比两个失败就能看出边界。** 深研子任务失败会明确标记部分结果，但空知识也可生成流程上完整的报告。模型工具能记录偏好，但“偏好来自用户”的工具描述仍需程序核验。两处都应将流程结果与事实依据分开验收。
3. **最值得优先移植的交互是“上次停在哪、现在做什么、为什么”。** 做对这件事只需要按目标查询现有证据、检查版本、返回一个可执行动作。首页可以零模型调用。排第二的是带差异预览的局部修订。通用 Agent 循环、联网定时研究、任意 HTML 生成暂缓。

## 1. Agent Native Architecture 的可移植部分

[用户指南](https://github.com/HKUDS/DeepTutor/blob/1961fbe95a16f03c9e0b79834c4b9344454e42a0/docs/pages/en/docs/learning-workspace/agent-loop.md#L14-L41)把一轮问答描述为多次取证和工具调用。[Chat 入口](https://github.com/HKUDS/DeepTutor/blob/1961fbe95a16f03c9e0b79834c4b9344454e42a0/deeptutor/agents/chat/agentic_pipeline.py#L1-L12)实际复用循环，普通模式可以装配能力，掌握路径等特殊协议可以继承宿主。[AgenticLoopPipeline.run](https://github.com/HKUDS/DeepTutor/blob/1961fbe95a16f03c9e0b79834c4b9344454e42a0/deeptutor/agents/loop/pipeline.py#L454-L492) 准备工作区、延迟工具、知识库清单、执行许可，再选择工具定义与引擎。显式配置且兼容时可走 TypeScript native 路径。[CapabilityRegistry](https://github.com/HKUDS/DeepTutor/blob/1961fbe95a16f03c9e0b79834c4b9344454e42a0/deeptutor/runtime/registry/capability_registry.py#L58-L105)管注册，[循环扩展](https://github.com/HKUDS/DeepTutor/blob/1961fbe95a16f03c9e0b79834c4b9344454e42a0/deeptutor/agents/loop/pipeline.py#L1246-L1349)分别供给能力专属工具、提示块和首轮内容。它把“这轮能做什么”与“模型下一步想做什么”分开。

[DeferredToolLoader](https://github.com/HKUDS/DeepTutor/blob/1961fbe95a16f03c9e0b79834c4b9344454e42a0/deeptutor/runtime/registry/deferred_tools.py#L267-L359)让完整参数描述按需出现。[ScopedToolRegistry.execute](https://github.com/HKUDS/DeepTutor/blob/1961fbe95a16f03c9e0b79834c4b9344454e42a0/deeptutor/runtime/registry/scoped_registry.py#L137-L162)对覆盖工具及延迟提供方工具在执行处校验允许列表。这里的检查对象有范围，不能把这一个函数当作所有本地操作的授权机制。[回归测试](https://github.com/HKUDS/DeepTutor/blob/1961fbe95a16f03c9e0b79834c4b9344454e42a0/tests/runtime/registry/test_deferred_tools.py#L85-L172)要求去除失效声明，拒绝未知工具，限制描述长度，防止外部工具描述扰乱清单结构。

**本地迁移**　先在 `core/context_plan.rs:375–437` 的预算规划旁生成本轮能力表，由现有 `core/egress.rs:259–292`、选源和用户开关共同裁剪。一个阅读问题通常只需定位、比较、打开证据。答题判断、改报告、记偏好各自要求更窄的权限。模型只提议动作。提交前 Rust 再检查目标、版本、来源、预算和撤回状态。建议在任务回执保存工具名、版本、授权结果、成本与输出引用，不持久化整段提示。小成本先做静态集合，有上下文占用剖析后再做动态发现，避免新增 Python 服务和跨进程插件系统。

### Deep Solve

[SolveLoopCapability](https://github.com/HKUDS/DeepTutor/blob/1961fbe95a16f03c9e0b79834c4b9344454e42a0/deeptutor/capabilities/solve/loop.py#L22-L70)把计划、结束步骤、重规划叠加到通用问答上。[SolveSession](https://github.com/HKUDS/DeepTutor/blob/1961fbe95a16f03c9e0b79834c4b9344454e42a0/deeptutor/capabilities/solve/session.py#L22-L109)默认最多重规划两次，计划保留至多 12 步，模块级缓存最多 256 个会话。已完成步骤会留下检查点。[测试](https://github.com/HKUDS/DeepTutor/blob/1961fbe95a16f03c9e0b79834c4b9344454e42a0/tests/capabilities/test_solve_capability.py#L89-L155)拒绝未知步骤及通过重发计划绕过预算。限制值得复用。模型宣告某步完成只表示流程推进，无法证明一道推导正确。进程内会话表本身也不能提供桌面重启恢复保证。

**本地迁移**　对“解释一个公式”直接呈现一步可核验变换。对“从三个实验表判定哪个结果能比较”用 `core/job_steps.rs:145,267,293,338` 保存中间结果和可复用输入摘要，每步要有可复查证据。附上单位、假设或无法继续的理由。用户改条件后仅重算依赖步骤。不要先新建独立解题产品。

## 2. Deep Research 的叙事与证据边界

[官方工作流](https://github.com/HKUDS/DeepTutor/blob/1961fbe95a16f03c9e0b79834c4b9344454e42a0/docs/pages/en/docs/learning-workspace/research.md#L11-L21)建议先说明要作什么判断，并保留可核对的原文。[_run_inner](https://github.com/HKUDS/DeepTutor/blob/1961fbe95a16f03c9e0b79834c4b9344454e42a0/deeptutor/agents/research/pipeline.py#L590-L664)初次重述与分解后返回可确认的问题列表，已有确认结果时直接进入动态主题队列。[部分失败处理](https://github.com/HKUDS/DeepTutor/blob/1961fbe95a16f03c9e0b79834c4b9344454e42a0/deeptutor/agents/research/pipeline.py#L665-L727)保留其他块、报告未完成的标题。[_repair_report_section_coverage](https://github.com/HKUDS/DeepTutor/blob/1961fbe95a16f03c9e0b79834c4b9344454e42a0/deeptutor/agents/research/pipeline.py#L1708-L1769)检查研究块是否映射到章节，遗漏时尝试匹配，不能安放则建附录。[CitationManager](https://github.com/HKUDS/DeepTutor/blob/1961fbe95a16f03c9e0b79834c4b9344454e42a0/deeptutor/agents/research/utils/citation_manager.py#L225-L260)核对引用符号是否已登记，[参考文献整理](https://github.com/HKUDS/DeepTutor/blob/1961fbe95a16f03c9e0b79834c4b9344454e42a0/deeptutor/agents/research/utils/citation_manager.py#L698-L762)另做来源去重与编号。

一份两主题模拟任务在[阶段契约](https://github.com/HKUDS/DeepTutor/blob/1961fbe95a16f03c9e0b79834c4b9344454e42a0/tests/agents/research/test_pipeline_stage_contract.py#L255-L307)中有两次 research 循环入口、一次写作大纲、一次引言、两节正文和一次结尾。循环内部可能有更多模型交互。此处不可换算成固定七次计费。[局部失败测试](https://github.com/HKUDS/DeepTutor/blob/1961fbe95a16f03c9e0b79834c4b9344454e42a0/tests/agents/research/test_pipeline_partial_failure.py#L71-L94)模拟第一块报错，要求报告保留、partial 为真且指出 A 失败。更关键的是[反例测试](https://github.com/HKUDS/DeepTutor/blob/1961fbe95a16f03c9e0b79834c4b9344454e42a0/tests/agents/research/test_pipeline_stage_contract.py#L326-L367)允许空确认大纲、已完成却没有知识的块仍产出报告，partial 仍为假。这里验证的是阶段执行语义。即使某一编号存在，仍可能把实验组和对照组写反。

**本地迁移**　沿用 `core/research_reports/snapshot.rs:29,95,122`、`steps.rs:38`、`synthesis.rs:22–111`、`publication.rs:8`。该合成器已拒绝无引用要点和越界编号，也能只返回缺口。将三个判断分别展示。

| 判断 | 让读者看到什么 | 验收反例 |
|---|---|---|
| 执行是否完整 | 哪些问题完成、未执行、被取消或超预算 | 两块成功，一块失败时不可显示全部完成 |
| 资料是否充分 | 哪些主张有直接证据，哪些证据互相冲突或不可比 | 三个完成块均无材料时只列缺口，不凭目录补正文 |
| 读者能否用它决策 | 条件和分母相同时能比较什么，哪个变化会推翻结论 | 相同引用编号、颠倒数值方向时编号检查会通过，但事实检查应拦截 |

优先用 `core/research_reports/comparison.rs:750–911,1098–1200` 做确定性单位、条件、重复观察校验。最短报告一次合成，只有长讲义才按问题拆章节。让每一节都回答一个阻碍理解的疑问，结束处留下下一节需要解决的矛盾。缺少关键限制时局部修补，未使用材料列入取舍单，不强行塞进正文。

## 3. Immersive Reading 与 Knowledge Base

[沉浸阅读](https://github.com/HKUDS/DeepTutor/blob/1961fbe95a16f03c9e0b79834c4b9344454e42a0/docs/pages/en/docs/learning-workspace/reading.md#L32-L46)按页、章节或时间定位。[阅读桌面](https://github.com/HKUDS/DeepTutor/blob/1961fbe95a16f03c9e0b79834c4b9344454e42a0/web/components/reading/workspace/ReadingWorkspace.tsx#L319-L355)把当前定位和选段交给会话，也维护跳回标注的位置。[pre_loop_seed](https://github.com/HKUDS/DeepTutor/blob/1961fbe95a16f03c9e0b79834c4b9344454e42a0/deeptutor/capabilities/reading/capability.py#L373-L420)将视口、图注、选段标记为上下文，明确选段属于不可信引文。[pre_loop](https://github.com/HKUDS/DeepTutor/blob/1961fbe95a16f03c9e0b79834c4b9344454e42a0/deeptutor/capabilities/reading/capability.py#L422-L475)对当前文档执行确定性定位，命中可为精确、归一化或宽松匹配。检索失败可以降级。[引导扩展](https://github.com/HKUDS/DeepTutor/blob/1961fbe95a16f03c9e0b79834c4b9344454e42a0/deeptutor/reading/study_guidance.py#L28-L48)把“找证据、连概念、自己表达”限定为三个短动作。[输入及预算测试](https://github.com/HKUDS/DeepTutor/blob/1961fbe95a16f03c9e0b79834c4b9344454e42a0/tests/reading/test_study_guidance.py#L94-L164)检查长选段、空结果重试与缺选段，[跨接口测试](https://github.com/HKUDS/DeepTutor/blob/1961fbe95a16f03c9e0b79834c4b9344454e42a0/tests/reading/test_study_guidance.py#L190-L250)验证选段真实性。通用聊天选段和受验证的扩展动作是两个入口，不能把后者的验证保证泛化。

**本地迁移**　`ui/SelectionActions.tsx:23–24,63–73,98–105` 已有笔记、提问、卡片。保留三个动作，将“提问”的下拉项扩展为“带我读这一段”。保留用户选中的精确位置，服务端在同一解析版本校验原文。若一页同句重复，要求选择上下文，不以首次匹配推断唯一位置。先给一个局部问题，读者愿意再展开提示。含图问题默认带图号、图注、对应坐标，用户允许后才发像素。离线时只给定位与复述提示。

[知识库文档](https://github.com/HKUDS/DeepTutor/blob/1961fbe95a16f03c9e0b79834c4b9344454e42a0/docs/pages/en/docs/learning-workspace/knowledge.md#L30-L60)说明索引版本、解析与原图保留。[EmbeddingSignature](https://github.com/HKUDS/DeepTutor/blob/1961fbe95a16f03c9e0b79834c4b9344454e42a0/deeptutor/services/rag/index_versioning.py#L47-L69)区分向量配置，[读写与重建目录](https://github.com/HKUDS/DeepTutor/blob/1961fbe95a16f03c9e0b79834c4b9344454e42a0/deeptutor/services/rag/index_versioning.py#L506-L560)有不同语义。[索引探针](https://github.com/HKUDS/DeepTutor/blob/1961fbe95a16f03c9e0b79834c4b9344454e42a0/deeptutor/services/rag/index_probe.py#L140-L160)检查候选状态和持久化验证标记。[BM25 持久化](https://github.com/HKUDS/DeepTutor/blob/1961fbe95a16f03c9e0b79834c4b9344454e42a0/deeptutor/services/rag/pipelines/llamaindex/storage.py#L357-L428)在候选库完成后集中构建，临时目录准备、刷盘、发布，失败时移除可能遗漏新材料的陈旧索引。[测试](https://github.com/HKUDS/DeepTutor/blob/1961fbe95a16f03c9e0b79834c4b9344454e42a0/tests/services/rag/test_llamaindex_bm25_checkpointing.py#L32-L103)要求检查点后只构建一次，[失败测试](https://github.com/HKUDS/DeepTutor/blob/1961fbe95a16f03c9e0b79834c4b9344454e42a0/tests/services/rag/test_llamaindex_bm25_checkpointing.py#L306-L429)涉及残留、发布失败和可恢复降级。[签名测试](https://github.com/HKUDS/DeepTutor/blob/1961fbe95a16f03c9e0b79834c4b9344454e42a0/tests/services/rag/test_index_versioning.py#L29-L119)覆盖角色区分、旧签名与全新重建。

**本地迁移**　小范围当前页先答，跨库问题才用检索。保留 `core/retrieval/lexical_index.rs:1–55` 的实时归属过滤及 `core/index_rebuild.rs:185–203` 的版本核验。增量写入按内容摘要、解析器、分词器和模型角色分别失效。生成中的索引不能冒充全量完成。底层可复用 SQLite 的候选代及当前代标识，在短事务中切换。失败时只读可证实时效的旧集合并合并变更，做不到就公开覆盖缺口。直接搬多个检索引擎会增加安装、测试和迁移负担。

## 4. 学习记忆、学习者画像、日志与上下文

DeepTutor 这里有几套用途不同的机制。若统一成单一摘要，个人偏好、模型推测、旧结论和学习证据就会一起失去边界。

### 4.1 从工作区到可检查的个人记忆

[官方记忆说明](https://github.com/HKUDS/DeepTutor/blob/1961fbe95a16f03c9e0b79834c4b9344454e42a0/docs/pages/en/docs/learning-workspace/memory.md#L19-L33)将 L1 作为工作区实体镜像，L2 按对话、笔记、测验等来源类别整理事实，L3 跨类合成 profile、recent、scope。preferences 独立写入。[L2 更新](https://github.com/HKUDS/DeepTutor/blob/1961fbe95a16f03c9e0b79834c4b9344454e42a0/deeptutor/services/memory/consolidator/modes/update.py#L242-L277)先依据输入片段得到允许的引用集合。[L3 引用集合](https://github.com/HKUDS/DeepTutor/blob/1961fbe95a16f03c9e0b79834c4b9344454e42a0/deeptutor/services/memory/consolidator/references.py#L64-L124)通常是来源类别，粒度较粗。[validate_fact_refs](https://github.com/HKUDS/DeepTutor/blob/1961fbe95a16f03c9e0b79834c4b9344454e42a0/deeptutor/services/memory/consolidator/references.py#L125-L163)按设置处理缺失和越界引用。[默认设置](https://github.com/HKUDS/DeepTutor/blob/1961fbe95a16f03c9e0b79834c4b9344454e42a0/deeptutor/services/memory/settings.py#L21-L68)启用引用要求与无效引用移除，限制更新、审计与去重开销。显示[图中的类别簇](https://github.com/HKUDS/DeepTutor/blob/1961fbe95a16f03c9e0b79834c4b9344454e42a0/web/components/memory/MemoryGraph.tsx#L366-L390)能帮助找线索，但“来自某类笔记”无法唯一回答“哪一句话、哪一版、由谁写”。本地应把摘要视为可重建视图，精确关联事件 ID、对象修订、原文锚点与作者角色。删除一个来源时只重建受影响的条目，未证明可用前禁止注入。

法则可通过一个细节看清。[L3 自动更新](https://github.com/HKUDS/DeepTutor/blob/1961fbe95a16f03c9e0b79834c4b9344454e42a0/deeptutor/services/memory/consolidator/modes/update.py#L367-L378)和[审计](https://github.com/HKUDS/DeepTutor/blob/1961fbe95a16f03c9e0b79834c4b9344454e42a0/deeptutor/services/memory/consolidator/modes/audit.py#L264-L280)均拒绝自动改写偏好，[路由](https://github.com/HKUDS/DeepTutor/blob/1961fbe95a16f03c9e0b79834c4b9344454e42a0/deeptutor/api/routers/memory.py#L310-L324)区分去重与合并。[write_memory](https://github.com/HKUDS/DeepTutor/blob/1961fbe95a16f03c9e0b79834c4b9344454e42a0/deeptutor/tools/builtin/__init__.py#L1425-L1508)要求模型仅保存显式偏好，但工具方法检查操作名、非空文本后先发出 preference_stated 事件，再调用存储。[存储](https://github.com/HKUDS/DeepTutor/blob/1961fbe95a16f03c9e0b79834c4b9344454e42a0/deeptutor/services/memory/store.py#L195-L258)会按[空白与大小写归一化](https://github.com/HKUDS/DeepTutor/blob/1961fbe95a16f03c9e0b79834c4b9344454e42a0/deeptutor/services/memory/store.py#L35-L51)去重，编辑要求 target_id。此路径的工具参数没有提供可独立核对的用户原话位置，工具调用事件也不等于用户主动确认。未验证其他层能否弥补这一点。[绝对化措辞过滤](https://github.com/HKUDS/DeepTutor/blob/1961fbe95a16f03c9e0b79834c4b9344454e42a0/deeptutor/services/memory/consolidator/guards.py#L20-L79)可以挑出部分过度断言，依然无法判断语义、作者和有效期。

**更适合移植的做法**来自独立的 [record_learner_profile](https://github.com/HKUDS/DeepTutor/blob/1961fbe95a16f03c9e0b79834c4b9344454e42a0/deeptutor/learning/service.py#L2242-L2311)。它增量合并字段，空占位不覆盖，显式清除需引用当前消息且携带版本。[测试](https://github.com/HKUDS/DeepTutor/blob/1961fbe95a16f03c9e0b79834c4b9344454e42a0/tests/capabilities/test_mastery_profile_continuity.py#L83-L153)模拟换会话后纠正、未改字段保留、清除重放、引用不符及修订冲突。这里校验的是文本包含关系，无法独立判断“请解释‘忘记我的预算’是什么意思”的意图。本地让用户点击预览卡确认长期变更。当前轮仅临时改变不弹卡。UI 只有收到写入回执才显示“已记住”。来源是导入范文、论文、助手草稿时不具有声明资格。

### 4.2 本地已具备的基础与一个会误导用户的差异

`core/memory.rs:30–43,175–186,202–275,329–389` 已有每本 50 条、单条 500 字符、最多注入 12 条且整块 1600 UTF-8 字节，分 preference、goal、fact 三种。来自笔记或目标的条目会检查同本对象存在性。新条目追加到尾部。实际注入按存储顺序遍历，遇到超预算整条即停止。视图里 injectable_count 则只按条目启用和来源存活统计。具体调用见 `core/ask.rs:682` 与 `core/notebook_chat.rs:88`。本地现状可治理、易限流，但对象同 ID 发生修订时，存在性校验本身发现不了语境改变。

**反例**　启用 13 条极短偏好，第 13 条是“这份综述先给定量结果”。界面若把允许候选数当成实际发送数，读者会以为这句一定生效。另一种反例是早期长中文条目先用尽字节，后面关键偏好即便很短也未进入。验收时对比本轮预览与模拟提供方真实收到的文本。分别展示候选、实发、未纳入及其原因。预算截断规则必须在预览与发送共用。全局开关、当前任务、授权来源、修订、有效期先过滤，显式新纠正优先，再做预算选择。重复、互斥、超预算都给可查看的简短原因。来源失效后，排队任务、续聊与摘要须重新授权。

### 4.3 短日志、压缩历史和长期画像分开

[LearningJournalStore](https://github.com/HKUDS/DeepTutor/blob/1961fbe95a16f03c9e0b79834c4b9344454e42a0/deeptutor/services/learning_journal/store.py#L126-L159)返回完整视图和实际注入片段。只有学习使命和上次会话进入恢复文字，历史记录另查。[测试](https://github.com/HKUDS/DeepTutor/blob/1961fbe95a16f03c9e0b79834c4b9344454e42a0/tests/services/learning_journal/test_store.py#L78-L134)覆盖新用户、仅有历史记录、文件损坏和预览一致性。[日志写入](https://github.com/HKUDS/DeepTutor/blob/1961fbe95a16f03c9e0b79834c4b9344454e42a0/deeptutor/services/learning_journal/store.py#L247-L282)去重并截断存储，[上限](https://github.com/HKUDS/DeepTutor/blob/1961fbe95a16f03c9e0b79834c4b9344454e42a0/deeptutor/services/learning_journal/store.py#L25-L32)为 50。研究用途应限制上下文大小，避免用展示上限裁掉长期历史。把 `core/learning/journal.rs:163–215,278,364`、`ui/LearningJournal.tsx:95–149` 的活动和可编辑正文保留为材料。另为单个专题生成一张恢复卡，包含“上次在比较什么、哪些结论暂定、未解决的问题、下一步证据、上次修订”。首次由确定性查询填出有依据的字段，空字段允许留白。用户确认后才将允许的片段注入外部模型。

[MasteryContextBuilder](https://github.com/HKUDS/DeepTutor/blob/1961fbe95a16f03c9e0b79834c4b9344454e42a0/deeptutor/capabilities/mastery/memory.py#L253-L319)区分生成额度与保留额度，检查摘要水位是否处于所选会话分支；超出预算的一整轮可只保留指针。[短会话测试](https://github.com/HKUDS/DeepTutor/blob/1961fbe95a16f03c9e0b79834c4b9344454e42a0/tests/capabilities/test_mastery_bounded_memory.py#L159-L175)要求不额外调用摘要，[截断测试](https://github.com/HKUDS/DeepTutor/blob/1961fbe95a16f03c9e0b79834c4b9344454e42a0/tests/capabilities/test_mastery_bounded_memory.py#L249-L267)模拟模型已给合法 JSON、但结束原因是长度耗尽，仍不得推进摘要水位。[退避测试](https://github.com/HKUDS/DeepTutor/blob/1961fbe95a16f03c9e0b79834c4b9344454e42a0/tests/capabilities/test_mastery_bounded_memory.py#L441-L497)覆盖截断后避免每轮重复花费。迁移时将摘要绑定输入集合、事件上界、来源修订和授权代号，拒绝分支不符、摘要缺项、原文删除及权限撤回。只有覆盖集通过验证才原子切换。保留未压缩材料的受控读取途径。除非长会话已影响实际理解，不必每轮总结。

## 5. Mastery Path、题库、练习与学习进度

**同一系统内的几个分数回答了不同问题。**

| 实现与源码 | 记录了什么 | 本地取舍 |
|---|---|---|
| [Book 最新题目](https://github.com/HKUDS/DeepTutor/blob/1961fbe95a16f03c9e0b79834c4b9344454e42a0/deeptutor/book/progress.py#L34-L67)、[访问比例](https://github.com/HKUDS/DeepTutor/blob/1961fbe95a16f03c9e0b79834c4b9344454e42a0/deeptutor/book/progress.py#L135-L140) | 每个块与题目组合按最后一次作答算分，按是否访问独立页面算进度 | 用于导航。反复答对同题不会按次数累加。访问不能替代回忆 |
| [Question Bank](https://github.com/HKUDS/DeepTutor/blob/1961fbe95a16f03c9e0b79834c4b9344454e42a0/deeptutor/tools/question_bank.py#L404-L470)、[PracticeStorage.review](https://github.com/HKUDS/DeepTutor/blob/1961fbe95a16f03c9e0b79834c4b9344454e42a0/deeptutor/services/practice/storage.py#L219-L269) | 题目记录与练习状态分开。事务内查请求、题目版本，非自评客观题再次检查答案 | 同一意图用稳定请求键，两窗口竞态和重放须单测。自评分开显示 |
| [题库调度](https://github.com/HKUDS/DeepTutor/blob/1961fbe95a16f03c9e0b79834c4b9344454e42a0/deeptutor/services/practice/scheduler.py#L17-L60) | Again、Hard、Good、Easy 按冷启动规则算间隔，按本地时区求日界 | 可解释的起点。未拟合个人遗忘曲线。切勿直接接到“已掌握” |
| [知识类型](https://github.com/HKUDS/DeepTutor/blob/1961fbe95a16f03c9e0b79834c4b9344454e42a0/deeptutor/learning/policy.py#L36-L52)、[掌握判定](https://github.com/HKUDS/DeepTutor/blob/1961fbe95a16f03c9e0b79834c4b9344454e42a0/deeptutor/learning/policy.py#L83-L125)、[计算函数](https://github.com/HKUDS/DeepTutor/blob/1961fbe95a16f03c9e0b79834c4b9344454e42a0/deeptutor/learning/mastery.py#L15-L37) | 记忆和程序类按未作废独立证据，部分正确记半分，最近最多五次加权，一次和两次上限 0.5 与 0.8，门槛 0.9。概念和设计类要求定性通过。指定的视觉任务另受检查 | 保留本地跨日与题目差异，比只按最近三次更贴近独立复述。加入“能解释”和“能迁移”不同证据 |
| [路径调度](https://github.com/HKUDS/DeepTutor/blob/1961fbe95a16f03c9e0b79834c4b9344454e42a0/deeptutor/learning/scheduler.py#L141-L187)、[策略快照](https://github.com/HKUDS/DeepTutor/blob/1961fbe95a16f03c9e0b79834c4b9344454e42a0/deeptutor/learning/review_strategy.py#L1-L12) | 复习排序使用遗忘风险、逾期程度和优先级，模板以路径绑定快照复用 | 一个统一事件流允许不同投影。改策略应可回放，不追改过去的通过事实 |

特别值得转化为 Rust 回归夹具的行为有五项。

- [两窗口、重复提交与错误答案](https://github.com/HKUDS/DeepTutor/blob/1961fbe95a16f03c9e0b79834c4b9344454e42a0/tests/api/test_practice.py#L80-L141)。同一请求重试只生效一次，过期版本不能推进，客观错误不能靠成功评级覆盖。本地 `core/learning/review_events.rs:82–149` 已支持带版本的评分冲突检查，`ui/StudySession.tsx:205–209` 已发 revision，但每次进入 gradeCard 都生成新 UUID。补模拟“事务已提交，客户端丢失响应，再按一次”。旧入口版本字段可缺省，不能宣称所有客户端均已防旧版本。
- [独立与辅助](https://github.com/HKUDS/DeepTutor/blob/1961fbe95a16f03c9e0b79834c4b9344454e42a0/deeptutor/learning/tests/test_mastery_pass_and_partial_completion.py#L97-L178)。提示后的答对不能获得独立通过。[补全答案](https://github.com/HKUDS/DeepTutor/blob/1961fbe95a16f03c9e0b79834c4b9344454e42a0/deeptutor/learning/tests/test_mastery_pass_and_partial_completion.py#L274-L364)中，沿着反馈补出的完整答案算辅助，换一道新问题才可能独立。上传版 `core/learning/objectives.rs:504–592` 已区分未追踪、辅助、独立与错误；要再记录题目是否只是同义重写，是否处于新情境。
- [语义判分](https://github.com/HKUDS/DeepTutor/blob/1961fbe95a16f03c9e0b79834c4b9344454e42a0/tests/capabilities/test_mastery_semantic_assessment.py#L197-L276)。模型故障不写“答错”，部分正确有独立状态，判分期间标准答案或授权改变不能提交。[证据与重述测试](https://github.com/HKUDS/DeepTutor/blob/1961fbe95a16f03c9e0b79834c4b9344454e42a0/tests/capabilities/test_mastery_semantic_assessment.py#L401-L455)还要求支撑性引文真实存在、明显改述的旧题不能拿来刷独立证据。为自由回答保留原答、评价维度、提示轨迹和人工纠正，不把判分模型置信度呈现为理解概率。
- [复习失败](https://github.com/HKUDS/DeepTutor/blob/1961fbe95a16f03c9e0b79834c4b9344454e42a0/tests/capabilities/test_mastery_review_no_demotion.py#L50-L87)与[证据撤销](https://github.com/HKUDS/DeepTutor/blob/1961fbe95a16f03c9e0b79834c4b9344454e42a0/deeptutor/learning/tests/test_mastery_pass_and_partial_completion.py#L159-L178)。有过独立展示的历史不因一次失败消失。若当时证据被判无效，原通过可撤回。UI 建议显示“10 月能独立解释，今天混淆了两个分母，建议再做一个不同例子”。保持当时记录与现在状态的区别。
- [下一步策略](https://github.com/HKUDS/DeepTutor/blob/1961fbe95a16f03c9e0b79834c4b9344454e42a0/deeptutor/learning/policy.py#L314-L410)先看待答、应复习、尚未掌握的目标，并尊重先讲后测的选择。[自行跳过的测试](https://github.com/HKUDS/DeepTutor/blob/1961fbe95a16f03c9e0b79834c4b9344454e42a0/deeptutor/learning/tests/test_policy.py#L89-L121)区分用户决定前进和系统确认掌握。允许直接跳到所需章节，不给跳过动作加掌握分。

### 上传版的优先修复点

**静态推演，尚未运行桌面。** `core/learning/path.rs:42–95,131–163,364–372` 用拓扑排序排好全图，直接把第一项当作下一步。`core/learning/projection.rs:249–278,327–383` 生成的动作可以有值却没有可打开的对象。`ui/LearningPath.tsx:22–38,148,177–185` 则按目标可操作性决定是否出现按钮。今日计划另按到期和薄弱点挑选（`projection.rs:425–450`）。同一个学习者可能在两个入口得到不同建议。

| 构造场景 | 沿调用链推断的结果 | 建议验收结果 |
|---|---|---|
| A 是 B 的唯一先修，A 刚达 demonstrated，按 `policy.rs:143–151` 七天后才复习，B 待学 | A 在拓扑序首位，动作 review 在界面标为“到期复习” | 图上仍是 A 在前，但建议进入 B。A 仅显示下次日期 |
| 首个目标无作答，无 quiz_id，另有未读章节 | next_step 返回对象，未触发空值回退，继续按钮不可用 | 给出关联材料、创建检验或继续阅读的可执行入口 |
| 已延期 7 天，又显式希望改成 1 天 | `review_queue.rs:85` 取历史最大 until_ms。现有 UI 只提供延后 24 小时，尚未承诺可改短 | 要支持改期就取最后一次有效用户决定。只有追加语义则明确显示截止时刻和延长规则 |

**实施顺序**　保留全图排序，再做一个共用动作选择器。输入包括时点、依赖是否满足、当前证据、未答题、延期与入口可用性。先过滤授权和过期，再排序，每次返回一个主动作和一个明确原因。用户主动选择复习仍然可行。测试分别固定同一时点、同一事件序列、同一版本，检验学习计划、路径和继续学习的一致性。历史报告提到的无事件漂移和过去延期，当前版本已能看到稳定锚点与未来时刻检查（`objectives.rs:273–317`、`review_queue.rs:320–345`），不要沿用旧报告直接记为当前失败。

## 6. Living Books 与 Interactive Visualization

[用户手册](https://github.com/HKUDS/DeepTutor/blob/1961fbe95a16f03c9e0b79834c4b9344454e42a0/docs/pages/en/docs/learning-workspace/books.md#L15-L51)把教材拆成可讨论的页面、图、题和卡片。[引擎](https://github.com/HKUDS/DeepTutor/blob/1961fbe95a16f03c9e0b79834c4b9344454e42a0/deeptutor/book/engine.py#L542-L656)先生成建议，随后确认[骨架](https://github.com/HKUDS/DeepTutor/blob/1961fbe95a16f03c9e0b79834c4b9344454e42a0/deeptutor/book/engine.py#L998-L1050)，以页面安排[编译](https://github.com/HKUDS/DeepTutor/blob/1961fbe95a16f03c9e0b79834c4b9344454e42a0/deeptutor/book/engine.py#L1357-L1413)，保留[暂停与恢复](https://github.com/HKUDS/DeepTutor/blob/1961fbe95a16f03c9e0b79834c4b9344454e42a0/deeptutor/book/engine.py#L1149-L1211)。[单块生成](https://github.com/HKUDS/DeepTutor/blob/1961fbe95a16f03c9e0b79834c4b9344454e42a0/deeptutor/book/engine.py#L1758-L1833)通过注册表匹配生成器，成功时结合前一块修复过渡文字。这条路径会移除该块的用户编辑标记。[薄弱点补充](https://github.com/HKUDS/DeepTutor/blob/1961fbe95a16f03c9e0b79834c4b9344454e42a0/deeptutor/book/engine.py#L2512-L2544)查找相同页面、相同主题的已有补救块，避免用户重复请求越补越长。[测试](https://github.com/HKUDS/DeepTutor/blob/1961fbe95a16f03c9e0b79834c4b9344454e42a0/tests/book/test_engine_controls.py#L15-L72)要求强制编译重置保留用户笔记。这里要区分笔记与被直接重写的机器区块。

更值得借鉴的是第二条编辑路径。[预览编辑](https://github.com/HKUDS/DeepTutor/blob/1961fbe95a16f03c9e0b79834c4b9344454e42a0/deeptutor/book/authoring.py#L99-L132)生成建议，[BookEditReview](https://github.com/HKUDS/DeepTutor/blob/1961fbe95a16f03c9e0b79834c4b9344454e42a0/web/app/%28workspace%29/learning/books/components/BookEditReview.tsx#L19-L40)显示差异，修订已变时停用应用按钮。[apply_edit](https://github.com/HKUDS/DeepTutor/blob/1961fbe95a16f03c9e0b79834c4b9344454e42a0/deeptutor/book/authoring.py#L316-L367)检查状态、期望版本与文件旧值，先记事务前后快照，再落文件，重复应用返回回执。[测试](https://github.com/HKUDS/DeepTutor/blob/1961fbe95a16f03c9e0b79834c4b9344454e42a0/tests/book/test_authoring.py#L47-L140)覆盖撤销、过期预览、外部修改、落盘中断及提案范围。SQLite 可以把文件间恢复简化成单事务加修订链。

上传版 `core/artifacts/reuse.rs:656–715,790–912` 和 `ui/ArtifactEditor.tsx:132–141,340,388` 已能按证据重做单节并检查底版。`core/artifacts.rs:960–1011` 的 supported 根据有没有关联证据 ID 决定，界面 `ui/ArtifactEditor.tsx:12–14` 显示“有证据支持”。建议先改为“已关联原文”，另设数字、条件与主张是否已核验。再把直接创建新版的模型结果先变为可拒绝的修订提案。对手写段落默认保护，分开显示正文差异、证据差异、失效批注。首批验收拿三个章节，在第二节换一个单位，要求第一、三节正文与证据摘要不变，跨节引用和过渡句进入待查。旧预览在作者编辑后必须失效。

交互实现存在两种可对照的路径。

- [概念图生成器](https://github.com/HKUDS/DeepTutor/blob/1961fbe95a16f03c9e0b79834c4b9344454e42a0/deeptutor/book/blocks/concept_graph.py#L20-L98)从结构化对象生成 Mermaid，并处理标识和标签。适合关系图这种有明确约束的内容。可将节点和边绑定回主张 ID，转为本地白名单布局。
- [Visualize](https://github.com/HKUDS/DeepTutor/blob/1961fbe95a16f03c9e0b79834c4b9344454e42a0/deeptutor/agents/visualize/pipeline.py#L47-L92)暴露分析、代码生成与修复阶段。书内[交互块](https://github.com/HKUDS/DeepTutor/blob/1961fbe95a16f03c9e0b79834c4b9344454e42a0/deeptutor/book/blocks/interactive.py#L177-L235)有限次重试后走本地校验，[前端适配](https://github.com/HKUDS/DeepTutor/blob/1961fbe95a16f03c9e0b79834c4b9344454e42a0/web/app/%28workspace%29/learning/books/components/blocks/InteractiveBlock.tsx#L27-L76)包成可视化对象，[查看器](https://github.com/HKUDS/DeepTutor/blob/1961fbe95a16f03c9e0b79834c4b9344454e42a0/web/components/visualize/VisualizationViewer.tsx#L150-L215)通过带脚本能力的沙箱 iframe 显示，并处理来源窗口匹配的高度和提问事件。[预处理测试](https://github.com/HKUDS/DeepTutor/blob/1961fbe95a16f03c9e0b79834c4b9344454e42a0/web/tests/iframe-html.test.ts#L126-L165)明确保留一般 URL。可显示和隔离父窗口无法推出离线、无外发或数据正确。这里没有运行浏览器网络实验。

**本地迁移**　保留 `core/interactive.rs:18,105–117` 和 `ui/InteractivePreview.tsx:61–69` 目前的静态模板与无脚本预览。新组件首选对比表、证据抽屉、受控参数图、逐步展开推导、答题后显示解释。数据仅含允许的值与事件，交互逻辑来自随应用分发的版本化实现。模型不能提供任意执行代码、路径和外链。离线导出只携带经许可的资料摘要，调整参数后的值标为演算，原文观测保持锁定。用断网、键盘、重开、打印、异常数据和离线资源缺失验证，未知组件退回表格或正文。

## 7. 主动辅助应先成为一个可忽略的建议

[首页建议策略](https://github.com/HKUDS/DeepTutor/blob/1961fbe95a16f03c9e0b79834c4b9344454e42a0/deeptutor/services/suggestions.py#L69-L93)一次给一条，记住最近 8 个已展示标题，缓存有效期 6 小时，背景检查间隔至少 60 秒，活动回看 30 天，画像截取最多 6000 字符。[资料汇集](https://github.com/HKUDS/DeepTutor/blob/1961fbe95a16f03c9e0b79834c4b9344454e42a0/deeptutor/services/suggestions.py#L381-L436)合并近期活动和用户查询，过滤空标签、去重，结合画像与语言计算指纹。[查询接口](https://github.com/HKUDS/DeepTutor/blob/1961fbe95a16f03c9e0b79834c4b9344454e42a0/deeptutor/services/suggestions.py#L763-L795)先返回缓存并安排异步检查。[点击语义](https://github.com/HKUDS/DeepTutor/blob/1961fbe95a16f03c9e0b79834c4b9344454e42a0/web/components/chat/home/StarterSuggestions.tsx#L93-L100)是把文字填进输入框，[按钮](https://github.com/HKUDS/DeepTutor/blob/1961fbe95a16f03c9e0b79834c4b9344454e42a0/web/components/chat/home/StarterSuggestions.tsx#L215-L237)由用户决定继续。[测试](https://github.com/HKUDS/DeepTutor/blob/1961fbe95a16f03c9e0b79834c4b9344454e42a0/tests/services/test_suggestions.py#L376-L456)涉及陈旧缓存、语言切换和读取，[另一组](https://github.com/HKUDS/DeepTutor/blob/1961fbe95a16f03c9e0b79834c4b9344454e42a0/tests/services/test_suggestions.py#L540-L681)要求无材料不调模型、失败不覆盖缓存、内容不变可复用。

这里有一项值得反向学习的取舍。普通过期缓存可以保留至刷新成功，但删除记忆或撤回资料授权必须立即失效。如只凭同语言和 TTL 放行，旧建议可能先闪现。该函数在同语言时可返回旧缓存，这是本地设计需要规避的边界，未对 DeepTutor 的完整删除流程作结论。

**首版做法**　打开专题或读完一节才触发。先本地过滤无权限、已处理、已拒绝与无可行动作，再按“结论依赖的材料已变化、上次未决、到期独立复述、新资料线索”选一条。显示原因与原文，允许忽略、暂停本主题和关闭全部建议。普通建议在同一主题一天最多主动出现一次，严重证据变化只在相关结论旁给状态。用户主动刷新可再次计算。以上是待测默认值。测量一周内被主动采纳且确实完成的比例、忽略后重现次数、关闭后请求数及空建议成本。

[cron 计划](https://github.com/HKUDS/DeepTutor/blob/1961fbe95a16f03c9e0b79834c4b9344454e42a0/deeptutor/services/cron/service.py#L119-L180)及[排队期间取消与修改测试](https://github.com/HKUDS/DeepTutor/blob/1961fbe95a16f03c9e0b79834c4b9344454e42a0/tests/services/cron/test_cron_service.py#L396-L466)展示了到点之前再次核验的必要性。本地 `core/job_steps.rs:450–486,1106` 已有定时框架。普通建议不需要后台大模型。若用户明确安排了定期总结，再复用任务系统，派发之前复核本轮范围、预算与撤回状态。

## 8. 本次实际执行的独立计算探针

[复现实验脚本](deeptutor_probes.py) · [本次原始结果](deeptutor_probes.json)。使用 Python 3.12.16，在隔离字典载入固定提交的两份纯计算模块和另一个文件的两个纯函数。对每份输入先按 Git blob SHA-1 核验。只使用合成输入，无提供方请求、无用户数据库，也没有运行 DeepTutor 应用。复现需要同一提交的源码根目录，在本文件所在目录执行以下命令。

```bash
python deeptutor_probes.py /path/to/DeepTutor
```

| 计算与参数 | 本次输出 | 对本地设计的约束 |
|---|---|---|
| [compute_mastery](https://github.com/HKUDS/DeepTutor/blob/1961fbe95a16f03c9e0b79834c4b9344454e42a0/deeptutor/learning/mastery.py#L24-L37)，依次传入 1、2、3 次全部正确 | 0.5、0.8、1.0 | 函数仅看序列，不含题目语义、时间间隔或是否迁移。外围仍有独立证据过滤 |
| 前三次正确，第四次错误；先错一次再对五次 | 0.714286、1.0 | 近期分数可下降，或遗忘窗口外的旧错。不能据此抹去历史问题 |
| [题库 schedule](https://github.com/HKUDS/DeepTutor/blob/1961fbe95a16f03c9e0b79834c4b9344454e42a0/deeptutor/services/practice/scheduler.py#L30-L60)，空状态时间零，分别 Again、Hard、Good、Easy | 604.8、103680、259200、336960 秒 | Again 接近 10 分钟，间隔按天保留三位小数。天数和秒数的舍入方式必须写入测试。这个分支与掌握路径调度不同 |
| [score_answer](https://github.com/HKUDS/DeepTutor/blob/1961fbe95a16f03c9e0b79834c4b9344454e42a0/deeptutor/services/memory/evaluation.py#L227-L243)，英文句子只差一个否定词 | 精确匹配为假，词元 F1 约 0.889 | 两句话含义相反，词面重叠依然很高 |
| 负 2 与正 2 的数值文本；“算法的成本降低”与“算法成本降低” | 精确匹配均为假，F1 分别约 0.667 和 0 | 数字正负号须显式检查。连续中文的词元切分会使近义表达得零，不能作为理解度 |

[上游评估工具](https://github.com/HKUDS/DeepTutor/blob/1961fbe95a16f03c9e0b79834c4b9344454e42a0/deeptutor/services/memory/evaluation.py#L167-L242)把最近历史、词面检索和提供的 L3 快照作为不同输入，在统一预算下装配证据。本次只执行了它的分词及评分函数。完整评测仍须把“写入是否正确、召回是否正确、下游回答是否正确、是否遵守遗忘要求”拆开，尤其要测历史纠正、混合中英文、否定和相似题改述。

## 给开发者的最后一道取舍题

假设只有一天，优先实现“用户点击继续学习后，能从证据上找到要做的那一步”。固定 A 已通过、B 未评估的两节点夹具，先把图排序与当前建议分离，再检查按钮能打开目标。第二天再把“为什么显示这一条”接到限制清单与历史证据。这个顺序能让用户在没有模型额度时也能继续学习，并为后续个性化提供可追溯的反馈。暂缓大规模自动合并、自由 HTML、统一黑盒掌握分、独立 Agent 市场和全量上下文重放。
