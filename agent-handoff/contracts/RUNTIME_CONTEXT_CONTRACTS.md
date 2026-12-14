# Runtime、ContextPlan 与索引合同（拟议，未实施）

适用任务：R3-T11/T12/T13/T21/T29/T33。保留现有 jobs/workflow_steps/job_events、ProviderSnapshot、typed evidence 和 SQLite 事实模型。这里描述新增约束；字段名与路由为候选，实施前对齐现存API，不开第二套工作流数据库。

## 1. 一次生成的身份

提交载荷至少包含 notebook_id、capability_id/version、client_request_id、输入成果与来源的版本、params摘要、model_snapshot、budget。幂等键在同workspace内唯一；同键同摘要返回已有job与result_ref，同键不同摘要返回409。用户改prompt或scope必须形成新命令。

CapabilitySpec表达输入schema、输出kind、支持的scope、外发channel、资源类别、取消点和retry policy。服务端校验，不由React标签决定是否允许。先接研究报告，再接学习生成、媒体；短CRUD不为统一而强行改成长任务。

Run结果分成 succeeded、partial、failed_retryable、failed_terminal、cancelled、unknown_remote；保留原库现有状态时用明确映射，不能批量重写旧状态。unknown_remote意为请求可能已被远端处理而本地没有可信回执；重开只读，不自动再次付费。

## 2. 事件与UI协议

JobEvent含 job_id、monotonic seq、event_type、occurred_at、payload_version、公开摘要。事件不含API key、完整prompt或答案键；内部敏感trace另存受控目录。阶段如 context_planned、retrieval_complete、model_requested、artifact_saved 不等于全部完成。

读取状态与按after_seq回放持久事件；live订阅可能重复，因此UI以(job_id,seq)去重。出现gap先补历史，不重新执行步骤。现有主进程/预加载桥负责对可信renderer转发，保持CSP和loopback session token不暴露；不能让渲染层任意传HTTP URL或可执行路径。

result_ref = kind + entity_id + revision_id，是已发布成果的稳定身份。统一ArtifactSummary仅聚合原表，点击交给原编辑器。notebook切换后订阅仍属原任务，不能把结果挂到当前本。

取消请求先落持久意图，worker在明确检查点读它；提交事务前取消则不发布新成果，提交完成后取消只能停止剩余步骤，已经产生的完整成果仍可读。没有远端取消API时返回“已请求停止/远端结果未知”，不虚报无费用。

## 3. ContextPlan

建议输入：task_kind、goal、scope（typed record IDs）、source/parse版本、model窗口、输出预留、prompt模板版本、history策略。scope空列表意味着用户没有授权资料；若界面提供“全本”，用显式scope模式且在提交时解析并冻结。

规划策略按任务不同：
- 定点问答：相关段落召回、邻接块、必要图注/表头。
- 章节学习：先读目录/结构，再覆盖指定章节的目标和关键概念。
- 跨论文比较：每篇覆盖方法/条件/结果/局限；缺失字段返回unknown。
- 全书综述：分层摘要并保留章节→摘录链，预算不足明确partial。
- 媒体：先规划内容，再按段/页分配证据，音频/图像生成不替代事实依据。

输出 ContextPlanReceipt 至少含选中的EvidenceSnapshot refs、每条实际发送文本摘要、序列化后估算token、估算方法/误差边界、被排除章节及原因、covered/total范围含义、partial原因。总文档页数/块数不能作为实际阅读覆盖数。单独保存规划候选与最终送模列表，验引用只能看后者。

预算约束：system+instructions+query+history+actual evidence+tool schema+output reserve不超过window减margin。字符/字节估算明确estimated，不宣称tokenizer精确。压缩和剔除后重新计算。任何修复重试计入预算。

SourceStamp/guard从实际送模材料所在同一snapshot取得，不能事后根据当前source列表重新造。完成前验证ownership/version/parse/hash，不将当前文档新定位塞给旧摘录。

## 4. 词法索引与混合检索

当前BM25+dense cosine+RRF保留。派生索引先从SQLite读取source/chunk/version/generation构建，不能成为唯一事实源。Query强制带scope；不支持document scope的backend返回unsupported而不是全库检索再伪装过滤。

FTS5原型应显式测试中文分词与原tokenizer一致性，现成unicode tokenizer不等于中文语义分词。外部content表、触发器、删除和rebuild需同一一致性策略。Tantivy作为对照实现，只有测得收益再选择，避免同时维护两套同义事实库。

索引生成在后台完成，校验source版本和doc数后短事务/原子指针切换；读取中的旧generation使用完后回收。source更新、解绑、删除、重解析均不得暴露旧scope；缺索引时降级读SQLite而非默默漏资料。workspace恢复后可验证/重建，不要求把不兼容的派生索引强行交换。

## 5. 验收

1. 同幂等命令提交两次只执行一次；不同摘要同键409。
2. renderer关窗/重连可回放事件与结果，模型请求数不增加。
3. worker丢失与远端未知分别标记，不能重开自动重付费。
4. source变更/解绑期间规划或发布失败，不串本/版本。
5. 20页指定第10页的事实实际进入prompt；预算不足说明漏读范围。
6. 4K/8K/128K窗口都记录预算组成与实际发送证据。
7. 10k/50k/100k索引基准分冷暖、P50/P95/RSS和质量；不混合同时运行UI的噪声实验。
8. 索引损坏/升级/恢复可重建，历史引用保持可读。
9. ArtifactSummary结果与原编辑器同ID/修订，无重开生成调用。
10. 工具/模型能力不支持所请求范围或模态时在外部调用前拒绝。

所有指标阈值是拟议验收门槛，当前没有由此合同产生的产品测试通过回执。
