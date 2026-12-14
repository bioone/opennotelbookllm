# 增量实现合同

以下全部是设计提案，尚未进入产品代码。候选类型/API不能被描述为现存接口。数据库迁移号、bundle版本和协议版本分别管理，由集成者依据实际主干分配。

- CORE_CONTRACTS.md：claim/ref v2、同快照证据、gap调度、候选批准、短事务发布；28项拟议验收。
- STUDIO_LEARNING_CONTRACTS.md：稳定场景身份、内容哈希审阅、TTS冻结、学习目标/证据/评估/复习；23项拟议验收。
- RUNTIME_CONTEXT_CONTRACTS.md：现有jobs接入、ContextPlan覆盖、索引版本与兼容。

合同局部切片ID和总任务R3-Txx不同；总任务调度以 review/development_backlog.json 为准。细化合同与简版卡冲突时，先选择能满足同一正确性目标、保护旧数据的更具体方案，并记录决策，不私自放宽验收。
