# Open Notebook 源码对照

固定main：`6590c0514ab57cfccad6b3a72ba63d6da474b164`；最新release v1.16.0，main晚于release。与上一轮固定commit相同。复用上一轮完整审查，并重新定向读取供应商、上下文、Ask、播客与LICENSE。逐对象blob SHA及范围见 [upstream_refs.json](upstream_refs.json)。

## 具体采用价值

| 上游文件/符号 | 可采用设计 | 本地已有 | 本轮建议 |
|---|---|---|---|
| ai/provider_registry.py / ProviderSpec | 模态、凭证、测试模型、发现能力的显式元数据 | providers.rs、endpoint-bound凭据、ProviderSnapshot | 增量加能力表和实际usage；不另起绕过原安全绑定的registry |
| utils/context_builder.py | 预算计算与实际渲染上下文使用同一表示 | context_plan.rs、窗口和输出预留 | 统一所有生成入口，保留中文估算误差说明 |
| graphs/ask.py | 策略→分项检索→汇总阶段可观测性 | ask.rs、scope、resolver | 借阶段展示，保持本地更明确的typed证据与预算 |
| commands/podcast_commands.py | 文本计划/脚本可先保存，音频失败仍有内容成果 | podcast、播放与插问 | 分离内容和媒体状态，分段hash复用 |

[Provider源码](https://github.com/lfnovo/open-notebook/blob/6590c0514ab57cfccad6b3a72ba63d6da474b164/open_notebook/ai/provider_registry.py)不是“一行配置支持所有供应商”，仍有适配点。[Ask源码](https://github.com/lfnovo/open-notebook/blob/6590c0514ab57cfccad6b3a72ba63d6da474b164/open_notebook/graphs/ask.py)在本包索引中使用准确commit链接；它是库内检索图，不能称完整外部研究。实际固定输出预算、token后备估算等限制见外部报告。

## 架构取舍

本地Rust/SQLite/Electron无需迁到Python/SurrealDB/Next才能采用这些流程。保留source原件身份、version、quote快照、读池与单写事务；上游的抽象只在存在明确本地落点时采用。

当前检索已有BM25+dense+RRF，后续重点是持久候选索引和ContextPlan。当前学习概览已内嵌活动，后续重点是目标与证据。当前job已有幂等/事件/unknown_remote，后续重点是全入口一致。对应采用卡 R3-REF01至08 见 [adoption_cards.json](adoption_cards.json)。

## 许可与限制

固定LICENSE为MIT；实际移植代码需保留适用版权许可，第三方依赖、模型、声音/素材和部署服务分别核实。未安装运行上游，未做同题模型质量比较，不能从功能列表宣称对方质量全面领先。

完整本轮对照保留于 [外部研究报告](../evidence/contributions/references/references.md)，上一轮完整源码分析位于history压缩包。历史内容未被当作当前全仓再次读取。
