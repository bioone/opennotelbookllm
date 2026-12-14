# 目标架构与增量路径

本图描述建议的责任关系，不表示所有新模块已实现。

```mermaid
flowchart TD
    UI["React：来源、对话、成果、学习"] --> Bridge["Electron：受限 IPC 与本地资源"]
    Bridge --> Core["Rust 应用服务"]
    Core --> Evidence["来源版本与证据合同"]
    Core --> Jobs["现有 Jobs 与事件"]
    Core --> Artifacts["成果与学习领域"]
    Jobs --> Evidence
    Jobs --> Artifacts
    Evidence --> Store["SQLite 与原件存储"]
    Artifacts --> Store
    Store --> Index["可重建检索索引"]
    Jobs --> Worker["可选解析或媒体 Worker"]
    Worker --> Artifacts
```

## 可执行的增量顺序

第一步修领域合同，不换通信协议：claim/ref、证据snapshot、candidate批准、scene stable IDs、事务。
第二步将已有不同入口接到统一ContextPlan和CapabilitySpec，每次接一条完整业务链，保留旧读取。
第三步新增目标学习与分段成果，复用既有attempt和artifact IDs。
第四步按真实质量/规模证据选择索引或worker，再推进独立多端功能。

## 数据所有权

SourceIdentity回答“哪份资料”；SourceVersion/ParseVersion回答“哪次内容和解析”；EvidenceSnapshot回答“本次实际使用哪段”；ClaimEvidence回答“哪项断言由哪份证据支持”；ArtifactRevision回答“用户看到哪一版”；Attempt回答“用户当时做了什么”。这些不是可以互换的ID。

工作区/笔记本scope、当前revision与来源快照同时进入生成命令；不能后续根据当前界面选中值替换。历史snapshot与当前可定位来源显示不同状态。模型选择是ProviderSnapshot，不是前端任意URL+key。

## 接口与迁移

候选接口和状态详见三份 contracts 文档。保留旧JSON输入/历史成果读取；旧字段不足时标unknown/snapshot_only，不能回填虚假的独立掌握或验证状态。数据库迁移号在集成时分配，业务payload schema单独版本化。

任务停止、草稿、partial、failed、unknown_remote的含义必须贯通API/任务中心/成果列表。数据落库成功才显示published，音频存在但不可解码不能显示完成。UI错误信息应告诉用户保留了什么、可继续哪一步、可能发生了哪些已知外部请求。
