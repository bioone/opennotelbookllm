# 文件级改造

完整逐任务映射在file_refactor_map.csv。以下抽取都服务于具体正确性合同，先保持原入口兼容并做纵向回归，再移动内部实现；不做纯行数驱动的大拆分。

| 当前文件 | 建议职责边界 | 关联票 |
|---|---|---|
| grounded_reply.rs / measurements.rs | parse v1/v2、claim refs、数量单位校验、最终render | T02 |
| research_reports.rs | snapshot、gap调度、生命周期、最终publish | T03–T06/T13 |
| research_candidates.rs / source_library.rs | 网页read snapshot与统一批准发布 | T05 |
| video.rs | 预检冻结、SceneRevision、TTS/渲染、发布与清理 | T08/T09 |
| SlideEditor.tsx | 按稳定ID的页/旁白draft、scene操作与审核展示 | T07/T08 |
| context_plan.rs / studio_evidence.rs | 任务策略、预算、实际发送receipt | T11/T33 |
| retrieval.rs / store.rs | scope读取、索引candidate、rank/fusion | T12 |
| jobs.rs / job_steps.rs | 沿已有store注册capabilities、事件与结果 | T13 |
| artifacts.rs / slides.rs / podcast.rs | 内容计划与媒体渲染分别持久化 | T16/T17 |
| learning.rs / quizzes.rs / overviews | 既有attempt事实、新目标证据与策略投影 | T18–T20 |
| App.tsx | 不改变原ID的成果聚合和页面组合 | T21/T31 |

## 数据兼容

migration按集成主干分配，旧schema50/bundle22数据可读；新payload schema独立版本化。跨模块同时新增字段时一人合并序号。旧消息状态、旧音频/成片、旧测验答案和原件不可批量回写“修复”。派生索引/策略投影可重建，事实不可伪造。

## 测试组织

负例使用生产API与确定性屏障/临时数据库trigger，避免只测抽出的平行逻辑。前端stable ID修复需实际Electron删页/重排/重开。预检计数用本地provider，不能为零调用负例花真实费用。模型质量与平台发布单独记录。

拆文件后检查所有调用方、序列化和错误状态；新文件路径是建议，实施时可调整并记录，不能让“文件名一致”取代合同正确。
