# 07　目标架构与兼容合同

## 应用边界

```mermaid
flowchart TD
 UI["React 工作区"] --> Bridge["类型化 preload"]
 Bridge --> Main["Electron Main 与系统凭据"]
 Main --> Core["Rust 应用服务"]
 Main --> Extract["受限解析 worker"]
 Extract --> Core
 Core --> Store["SQLite 与不可变原件"]
 Core --> Context["范围、检索与证据包"]
 Core --> Jobs["任务与步骤"]
 Context --> Gateway["模型网关"]
 Jobs --> Context
 Jobs --> Artifact["作品版本与渲染"]
 Artifact --> Store
 Context --> Store
```

源码基线是五个显式 workspace members（另有本地 text-utils 路径依赖），一个主服务和若干小型专用 crate。保留 `notebook-core` 作为组合根和稳定 API，先在 crate 内按依赖拆模块。现有 doc-import、audio-preprocess、subtitles、gemini-adapter 继续编译。将来只有需要独立渲染进程或第二个调用者时，再把格式/渲染抽独立 crate。避免按功能名新建十几个空 crate。

|模块及依赖方向|当前落点|建议的演进与公共结果|
|---|---|---|
|Sources/Document → Store|source_imports、source_library、document_worker、doc-import|产出有版本的 SourceRevision、DocumentBlock、AssetRef；旧文本文档走兼容投影|
|Search/Context → Evidence|retrieval、record_index、library_search、evidence、source_chat|范围先过滤，检索器只读合格版本；上下文包记录完整相对位置、实际传输预算和来源角色|
|Chat/Research → Context、Model、Jobs|notebook_chat、live_chat、ask、providers、jobs|问答、研究和作品复用证据合同；区分 answered/partial/insufficient；发布前复核范围|
|Studio → Context、Jobs、Render|transformations、insights、podcast|生成可编辑版本；数据库保存结构及依赖，媒体文件保存不可变字节，段/页渲染缓存可丢|
|桌面入口与可观测性|main.cjs、preload.cjs、policy.cjs、React App、API|服务侧校验并控制外发；UI 消费同一契约的结果/能力；按 run id 观察耗时与失败阶段|

## 数据模型与迁移顺序（设计草案）

现有 `sources/notebook_sources/chunks/messages/notes/jobs` 是真值；当前 schema v10。拟拆迁移逐版本前进。字段类型和约束如下，接口/表名均是提案。

```sql
CREATE TABLE assets_v2 (
  hash TEXT PRIMARY KEY, relpath TEXT UNIQUE NOT NULL, byte_len INTEGER NOT NULL
);
CREATE TABLE source_versions (
  id TEXT PRIMARY KEY, source_id TEXT NOT NULL REFERENCES sources(id),
  asset_hash TEXT REFERENCES assets_v2(hash), origin TEXT, parser_rev TEXT NOT NULL,
  normalized_hash TEXT NOT NULL, created_at TEXT NOT NULL
);
CREATE TABLE doc_blocks (
  id TEXT PRIMARY KEY, version_id TEXT NOT NULL REFERENCES source_versions(id),
  parent_id TEXT REFERENCES doc_blocks(id), kind TEXT NOT NULL,
  ordinal INTEGER NOT NULL, text TEXT, locator_json TEXT NOT NULL,
  UNIQUE(version_id, ordinal)
);
CREATE TABLE evidence_refs (
  id TEXT PRIMARY KEY, version_id TEXT REFERENCES source_versions(id), block_id TEXT REFERENCES doc_blocks(id),
  locator_json TEXT, quote TEXT NOT NULL, quote_hash TEXT NOT NULL, availability TEXT NOT NULL
);
CREATE TABLE artifact_versions (
  id TEXT PRIMARY KEY, artifact_id TEXT NOT NULL, revision INTEGER NOT NULL,
  notebook_id TEXT NOT NULL REFERENCES notebooks(id), parent_version TEXT REFERENCES artifact_versions(id),
  schema_version INTEGER NOT NULL, ir_json TEXT NOT NULL, run_id TEXT, UNIQUE(artifact_id,revision)
);
CREATE TABLE artifact_claim_evidence (
  artifact_version TEXT NOT NULL REFERENCES artifact_versions(id),
  claim_id TEXT NOT NULL, evidence_id TEXT NOT NULL REFERENCES evidence_refs(id),
  relation TEXT NOT NULL, PRIMARY KEY(artifact_version,claim_id,evidence_id,relation)
);
```

先在新表 backfill 旧行并对照行数和哈希。旧资产缺失时引用标记 snapshot_only；未知旧坐标保持 NULL。原件级去重需要调整 `sources.content_hash UNIQUE` 或增加按来源版本的关联，单独增加哈希列无法允许同文本不同来源。通过事务重建旧表或新增 canonical-source 投影，迁移后校验 FK、触发器、全库跨本共享、索引 revision 和导出往返。source 删除需按产品选择保留可授权快照或清除，区分用户主动清除内容和普通解绑，保留审计状态时不能悄悄复活原文。旧版程序拒绝新 schema，应提供**升级前工作区快照**，禁用特性开关不能使旧二进制读新库。

## 核心类型与请求（提案，非仓库现有代码）

```rust
enum EvidenceLocator {
    Pdf { page: u32, quads: Vec<[f32; 8]>, quote: String },
    Sheet { name: String, range_a1: String },
    Time { start_ms: u64, end_ms: u64 },
    Text { start_scalar: u64, end_scalar: u64 },
    SnapshotOnly,
}
trait Extractor {
    fn extract(&self, input: &AssetRef, limits: &ParseLimits)
        -> Result<DocumentRevision, ExtractError>;
}
trait RetrievalBackend {
    fn search(&self, scope: &FrozenScope, query: &RetrievalQuery)
        -> Result<Vec<EvidenceHit>, RetrievalError>;
}
```

```typescript
type AnswerOutcome = 'answered' | 'partial' | 'insufficient'
interface Claim {
  id: string
  text: string
  evidence: { id: string; relation: 'supports' | 'contradicts' | 'qualifies' }[]
}
interface ArtifactRevision {
  revisionId: string
  artifactId: string
  parentRevisionId: string | null
  schemaVersion: number
  runId: string
  claims: Claim[]
}
```

`POST /api/research/runs` 接受 notebook_id、选源 revision、任务模式、外部目的地/预算；返回 202、job_id、scope_hash。`GET /api/evidence/{id}` 返回 quote、版本、locator、live/snapshot_only/changed；原件按授权 asset 另取。`POST /api/artifacts` 接受 evidence_set、kind、template_version 及客户端幂等键。`PATCH /api/artifacts/{id}` 带 base_version 与对象 id，冲突回 409；生成 draft 与人工编辑版本分开。订阅沿用 open/read/close Stream，补递增 event_id、最后状态拉取、重连去重。所有新路由同步注册 Axum、preload allowlist 和前端类型；契约测试从真实 renderer 入口走一遍。

## 生命周期

导入先固化字节与来源修订，再提取、校验、提交文本及块；检索索引在后台独立标记 ready/stale，必要时走精确文本降级。用户删除 Notebook 仅影响该本成员关系；全库删除需列出依赖作品及历史快照处理方式。长任务每阶段存 input digest、scope、output asset、attempt、模型记录，进行中可取消；如果外部请求是否已执行未知，恢复停在待确认。作品版本发布成功后才替换当前可见指针，保留老版本与缓存的独立回收策略。

所有变更先双读或 shadow compare，再小比例切换一个入口，最后对账后取消双写。API v1 的 Markdown 与历史 [n] 仍可显示。schema v11+ 的备份需提升格式版本或显式报告旧格式会丢哪些资产；不得为了“兼容”将未知锚点映射成第一页。
