# 检索、上下文与引用

## 当前实现与剩余问题

现有BM25+dense cosine+RRF、选源过滤、输出预留和单资料相关段落选择应保留。Chat不再仅用长文头部，深研已复用完整预算。这些修复不能自动推广到Studio：实际概览prompt捕获仍只有前五块与末块。

引用分成三个问题：能否解析到真实摘录；摘录是否属于本次送模/授权版本；摘录是否支持当前主张。当前quote匹配有帮助，但相邻标签引用并集会把A的数值借给B。修复应绑定claim与各数量的证据，而非扩大可接受引用范围。

## ContextPlan

任务驱动选材：定点问题优先相关段落与必要邻接块；章节概览按章节目标覆盖；论文比较按方法/结果/限制角色覆盖；整书综述分层。最后发送列表需要独立receipt，记录内容摘要、token估算方法和排除理由。

预算要计system、历史、问题、工具schema、实际证据和输出预留。128K窗口存在不意味着应用真的送入了全书；前端展示实际覆盖数和总数的含义。token估算是估算，不用精确数字包装未知精度。

## 证据与引用合同

一次snapshot建立EvidenceBundle与预期ScopeStamp，保留source/note/insight、revision/parse、membership与摘录hash。模型等待之后再检查一次范围；不能事后读取新stamp替代原输入身份。共享来源变化与本内解除关联都影响发布资格。

新结构化回答按claim refs验证后渲染；未验证自由文本明确unverified，历史记录不被改写成新contract通过。数值检查、单位转换、主体与条件支持分开，不宣称机械数值检查解决全部语义幻觉。

## 检索规模

当前词法查询仍物化所选chunks并重新分词建DF/全排序。已有SQL范围过滤、spawn_blocking与读池，因此优化焦点是索引和候选集，不是简单“把SQL放线程池”。

先测FTS5与中文tokenizer策略；Tantivy作为备选对照。scope必须在后端强制，索引不支持范围则报unsupported。索引版本、删除与rebuild遵守[SQLite FTS5官方一致性说明](https://www.sqlite.org/fts5.html)。

真实语义召回、跨文档推理和引用支持率仍Not Run。详细合同见CORE_CONTRACTS与RUNTIME_CONTEXT_CONTRACTS，具体任务T02/T03/T11/T12/T15/T33。
