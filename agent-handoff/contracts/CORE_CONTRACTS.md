# 核心证据与研究发布契约：给实施 agent 的设计草案

状态：**设计提案，未实现，未通过产品验收。**

基线：本轮上传版本，数据库 schema 50、原生交换 bundle 22。本文承接 `core_audit.md` 和 `findings.json` 的五个已定位问题，保持 Rust + React + Electron。本文不修改原项目，不把拟议结构视为当前接口。

文中的 `GroundedReplyV2`、`contract_version: 2` 是**业务契约版本**，不是数据库迁移号，也不是 bundle 版本。数据库下一个迁移号、下一个 bundle 版本以及部署开关应由集成 agent 核对当前分支后统一分配。**不得因本文而直接占用 v51，或将不兼容的新 bundle 继续冒充 v22。**

## 1. 必须守住的约束

| 契约 | 必须成立 | 禁止的替代办法 |
|---|---|---|
| 主张与引用 | 每个数值主张只能由它明确绑定的 quote 支持；展示标签由已验证记录派生 | 合并相邻标签的 refs，让某句借另一句的数值 |
| 证据与范围 | 实际 excerpt、其版本/修订、归属和初始 ScopeStamp 来自同一个数据库快照 | 先读旧正文，另一次 await 后再读“当前 stamp”并拼接 |
| 研究缺口 | 单个 gap 的无结果、不可读、重复结果有自己的结果状态；其他 pending gap 按预算继续 | 一个 gap 的 no_hits 直接代表整个任务完成 |
| 候选批准 | 批准的是用户刚查看的确定正文快照；返回可回读该快照的身份 | 仅按 URL 找到旧 source，忽略新正文，然后标 imported |
| 最终发布 | 范围复核、最终候选写入和报告 completed 更新在一个短事务内提交 | 把连接互斥锁或 spawn_blocking 称为数据库事务 |

这些约束保证程序的证据归属和状态一致性，**不等于证明自然语言结论在语义上正确**。相同数值可以属于不同主体或条件；quote 原文存在也不等于它蕴含整个回答。真实模型质量和语义支持评估仍是独立工作。

## 2. Claim/ref v2：先验证结构，再生成可展示正文

### 2.1 最小可实施的数据模型

以下 Rust 只是拟议 shape；实施时复用已有 error、ID、hash 和 outcome 类型，不要照抄为第二套基础设施。模型只能提交候选字段，不能提交 `verified=true`、source_id、版本号或服务端定位结果。

```rust
// Proposed, not implemented.
struct ReplyDraftV2 {
    contract_version: u16,        // must equal supported contract version
    outcome: ReplyIntent,        // answered | partial | insufficient | conflict
    claims: Vec<ClaimDraft>,
    quotes: Vec<QuoteDraft>,
    gaps: Vec<GapDraft>,
    conflicts: Vec<ConflictDraft>,
}

struct QuoteDraft {
    quote_id: QuoteId,            // unique within this reply
    evidence_id: EvidenceId,      // must be in THIS stage's sent evidence
    quote: String,               // verbatim text; server resolves occurrence
}

struct ClaimDraft {
    claim_id: ClaimId,
    text: String,                // one factual assertion; no trusted [n] labels
    quote_ids: Vec<QuoteId>,
    quantities: Vec<QuantityBinding>,
}

struct QuantityBinding {
    start_char: u32,             // half-open Unicode scalar span in claim.text
    end_char: u32,
    quote_id: QuoteId,           // one explicit quote for this quantity
}

struct VerifiedClaim {
    claim_id: ClaimId,
    text: String,
    quote_ids: Vec<QuoteId>,
    checked_quantities: Vec<CheckedQuantity>,
}

struct VerifiedQuote {
    quote_id: QuoteId,
    evidence_id: EvidenceId,
    quote: String,
    excerpt_start_char: u32,
    excerpt_end_char: u32,
    quote_hash: ContentHash,
}

struct VerifiedReplyV2 {
    contract_version: u16,
    outcome: AnswerOutcome,
    claims: Vec<VerifiedClaim>,
    quotes: Vec<VerifiedQuote>,
    rendered_markdown: String,   // generated only AFTER validation
    legacy_citations: Vec<CitationView>,
    validation: ValidationReceipt,
}
```

数量绑定使用明确字符区间和单一 quote，避免在一个含多个引用的 claim 内重新出现“允许任意数值来自任意引用”的旁路。服务端必须自行解析 claim.text 中所有需要检查的数量；不能相信模型报出来的 quantities 就是全集。跨度使用 Unicode scalar index，与 Rust `chars()` 对齐，不能混用 UTF-8 byte offset 或 JavaScript UTF-16 offset。

一期可以让服务端在**一个 claim 只绑定一个 quote**时自动建立数量绑定，减少模型格式负担。涉及多个 quote、多个主体或多个数量且归属不唯一的 claim，要求模型拆分或提供完整绑定；无法消歧时不得进入已验证正文。不要用“claims 字段存在”代替这项检查。

### 2.2 JSON 例子

正常输入的 shape 示例：

```json
{
  "contract_version": 2,
  "outcome": "answered",
  "claims": [
    {
      "claim_id": "claim-a",
      "text": "A: 42 ms.",
      "quote_ids": ["quote-a"],
      "quantities": [{"start_char": 3, "end_char": 8, "quote_id": "quote-a"}]
    },
    {
      "claim_id": "claim-b",
      "text": "B: 900 ms.",
      "quote_ids": ["quote-b"],
      "quantities": [{"start_char": 3, "end_char": 9, "quote_id": "quote-b"}]
    }
  ],
  "quotes": [
    {"quote_id": "quote-a", "evidence_id": "ev-a", "quote": "Record A measured an alarm delay of 42 ms."},
    {"quote_id": "quote-b", "evidence_id": "ev-b", "quote": "Record B measured an alarm delay of 900 ms."}
  ],
  "gaps": [],
  "conflicts": []
}
```

展示时可以生成 `A: 42 ms. [1]` 和 `B: 900 ms. [2]`，但 [1]/[2] 只是 `VerifiedQuote` 的展示编号。**验证不再从渲染后的 Markdown 反推引用归属。** 列表、段落和表格是这些已验证 claim 的排版；表格每个事实单元格应指向 claim_id，不接受一整段未经验证的模型 Markdown 作为旁路。模型提供的标题、表注、图注若包含事实或数值，也应作为 claim 验证或明确显示未验证，不能因在标题位置而跳过验证。

### 2.3 验证顺序与失败语义

1. 检查协议版本、总长度、数组数量、ID 唯一性、必需字段、outcome 与 claims/gaps/conflicts 的合法组合；对未知协议版本返回明确错误。
2. quote 的 evidence_id 必须存在于**本次阶段实际发送**的集合，不能来自检索命中但超预算被排除的集合。
3. quote 必须是该 immutable excerpt 的真实子串。重复出现时，服务端确定定位规则或要求可核验的位置提示；不可随意选择不同版本当前正文。
4. claim 的所有 quote_id 必须已验证。每个 quantity span 必须合法、与服务端数量解析结果一致，不能漏掉、重叠遮蔽或跨字段借数。
5. 每个数量只对它绑定的 quote 做现有单位/数值规范化检查。继续保留数字被截断、单位不一致等旧负例。计算结果若没有原文对应值，一期明确不支持自动伪装为直接证据；计算型 claim 需要另一个可验证运算契约。
6. outcome 决定是否可形成有据回答、部分回答或规范拒答。失败时没有 `VerifiedReplyV2`，不能靠显示一条 warning 后仍把其标成 v2 已验证。
7. 按已验证结构渲染，生成兼容旧 UI 所需 citation view，并连同 validation receipt 一起保存。

可以在既定总 token/费用/次数预算内做**最多一次**格式修复。修复不是绕过范围检查的第二通道，不能自动无限重试；第一次和修复调用都进入使用回执。失败返回已有客户端能理解的错误，或新客户端支持的 `validation_failed` 结果；该失败草稿不得作为“已验证答案”保存。

流式回答的 delta 只代表 provisional draft。若产品需要先显示草稿，应明确显示其状态，直到最终验证成功才开放“保存有据答案”。旧入口和新入口使用同一最终 validator，不能让 buffered 严格、streamed 宽松。用户是否可另存未验证草稿属于明确的产品功能，必须带未验证来源标签，不能与本契约的 saveable verified reply 混用。

`validation` 建议记录 `contract_version`、校验器版本、evidence bundle ID、实际使用 evidence/quote IDs 和检查项。不要将其命名为“事实为真证明”。主体、条件、否定和跨句推理的语义正确性需要评测或额外审核；仅凭数值相等不能宣布已解决。

## 3. 在一次数据库快照中创建 EvidenceBundle 与 ScopeStamp

### 3.1 可交换证据和运行期 guard 分开

```rust
// Proposed public/persistable shape.
struct EvidenceBundleV2 {
    contract_version: u16,
    bundle_id: EvidenceBundleId,
    origin_workspace: WorkspaceIdentity,
    scope: RequestedScope,
    items: Vec<EvidenceSnapshotV2>,
}

struct EvidenceSnapshotV2 {
    evidence_id: EvidenceId,
    origin: EvidenceOrigin,       // tagged enum, not ambiguous source_id reuse
    title: String,
    excerpt: String,
    excerpt_hash: ContentHash,    // exact UTF-8 bytes, no hidden normalization
    locator: SnapshotLocator,
    access: EvidenceAccess,       // live_bound | snapshot_only
}

enum EvidenceOrigin {
    Source { source_id: SourceId, version: SourceRevisionRef },
    Insight { insight_id: InsightId, parent_source_id: SourceId,
              revision: RecordRevision },
    Note { note_id: NoteId, notebook_id: NotebookId,
           revision: RecordRevision },
    Web { requested_url: CanonicalUrl, final_url: Option<CanonicalUrl>,
          fetched_body_hash: Option<ContentHash>, fetched_at: Option<Timestamp> },
    LegacySnapshot { historical_kind: Option<String>,
                     historical_identity: Option<HistoricalIdentity> },
}

// Proposed runtime-only shape. Private constructors; NO Deserialize from API/bundle.
struct EvidenceGuard {
    bundle_id: EvidenceBundleId,
    entries: Vec<ScopeStampEntry>,
    requested_scope: RequestedScope,
}

struct ScopeStampEntry {
    evidence_id: EvidenceId,
    record_identity: LocalRecordIdentity,
    revision: RecordRevision,
    ownership: ScopeOwnership,
    membership_generation: Option<MembershipGeneration>,
}

struct AcquiredEvidence {
    bundle: EvidenceBundleV2,
    guard: EvidenceGuard,
}

struct StageEvidence {
    bundle_id: EvidenceBundleId,
    sent_ids: Vec<EvidenceId>,
    excluded_ids: Vec<EvidenceId>,
    budget: ContextBudgetReceipt,
}
```

以上 ID 和 enum 的内部定义由实施 agent 对齐现有类型。`SourceRevisionRef` 要区分正文版本、解析版本和 evidence_revision；文本、网页、PDF、EPUB 并非都有相同定位能力，不能为不具备的字段填一个假 version。`SnapshotLocator` 应使用 tagged enum 表达 `source_passage / document_page / epub_chapter / note_span / insight_span / excerpt_only`，并保留定位所依赖的版本。无可核验版本或位置的旧内容可以 `excerpt_only`，不得冒充当前页面锚点。

### 3.2 获取过程

拟议调用边界：

```rust
// Pseudocode: helper does not exist yet.
let acquired = state.read_snapshot(|tx| {
    let hits = retrieve_within_scope(tx, &request.scope, &request.question)?;
    // excerpt, title, version/revision, ownership and stamp from SAME snapshot.
    build_bundle_and_guard(tx, &request.scope, hits)
}).await?;

let stage = fit_stage(&provider_snapshot, &request, &acquired.bundle)?;
check_before_dispatch(&state, &acquired.guard, &stage).await?;
let draft = call_model_with_sent_evidence(&stage, &acquired.bundle).await?;
let verified = validate_reply(draft, &stage, &acquired.bundle)?;
```

`read_snapshot` 要在同一个 SQLite read transaction 中取得所需记录；不能只把多个查询放在同一个 Rust 函数里而仍然每句 autocommit。可以在已有读池上提供短 read transaction helper，也可以暂时通过单写连接中的短事务实现；选择应服从现有连接 API，避免无意义地新建第二套数据库访问层。

如果检索需要远端 query embedding，先在事务外完成并记录 provider/预算，再在该短快照内执行本地向量/词法检索与记录读取。上面的 `retrieve_within_scope` 伪代码只允许本地数据库工作，不能将 embedding 请求隐藏在事务闭包里。

实际截取的 excerpt 和 stamp 必须由同一批 row 数据派生。不能在 `build_bundle` 之后再次根据 ID 查询最新正文来建立 expected stamp。若 chunk/index 指向旧版本，而 source 的当前版本指向新内容，即使在同一 DB 快照里也要识别这个不一致，选择真实历史 snapshot 或排除并要求重新索引，不能把旧 chunk 配上当前 source version。

guard 在构造时即检查：记录存在、kind 正确、来源/笔记/insight 的归属满足请求、locator 对应的版本存在。membership false、record missing 都是获取失败或排除原因，不是可接受的 expected state。

### 3.3 版本与变化检测

尽量复用已有 `evidence_revision`、source version、note/insight revision。若所需记录只有 content hash，没有可区分修改顺序的 revision，应追加单调 revision 或服务端生成的变更 token；更新时间字符串不能单独作为无冲突的 revision。

来源解绑后重新绑定属于 ABA 问题：最后 membership 都是 true，不表示期间没变化。如果产品约定“范围在运行期间变过就拒绝当前结果”，需要关系或 notebook 级 membership generation，不能只比布尔值。可先采用 notebook 级 scope generation，优点是简单可靠，代价是无关资料变化也可能让本次运行失效；该保守行为需记录并向用户说明。更细粒度的关系 generation 可在有性能/误失效证据后再拆。

网络和模型请求不进入数据库事务。发送前复核可以减少发送已经失效材料的机会，最终发布事务再次复核保证不会把已知失效运行提交为当前结果；两次检查不能被描述成对整个网络请求期间数据库冻结。若后续要实现实时撤销，需要独立的取消/运行调度约定，不应为了消除窗口把网络请求塞进长数据库事务。

`StageEvidence.sent_ids` 是每次实际送模材料的权威集合。预算内没有发送的 evidence 不能进入回答引用；报告可记录 excluded，但不能写“已阅读”。guard 至少覆盖实际披露/使用的材料及其依赖；保守地覆盖已获取全部材料可以接受，但要明确这是更严格的失效策略。历史对话引用若进入上下文，也需其独立 snapshot 与访问状态，不能默认为当前 source 的证据。

## 4. 每个 gap 的状态与全局停止

### 4.1 状态与尝试记录分开

```rust
// Proposed, not implemented.
struct ResearchGapV2 {
    gap_id: GapId,
    text: String,
    status: GapStatus,
    attempts: Vec<GapAttempt>,
    resolved_by: Vec<ClaimId>,
}

enum GapStatus {
    Pending,
    InFlight,
    OpenAfterAttempt,
    Satisfied,
    Exhausted,
    Failed,
    Cancelled,
    Withdrawn,                   // explicit reason; not the same as supported
}

struct GapAttempt {
    attempt_id: AttemptId,
    query: String,
    dispatch_index: u32,
    outcome: AttemptOutcome,
    found_count: u32,
    readable_count: u32,
    new_evidence_ids: Vec<EvidenceId>,
    error: Option<SafeDiagnostic>,
}

enum AttemptOutcome {
    AddedEvidence, NoHits, Unreadable, DuplicateOnly,
    SearchError, ReadError, Cancelled,
}

struct ResearchBudget {
    max_search_dispatches: u32,
    max_rounds: u32,
    max_attempts_per_gap: u32,
    max_synthesis_calls: u32,
    format_repair_allowance: u32,
}

enum GlobalStop {
    GapsSatisfied,
    AllGapsAttempted,
    BudgetExhausted,
    RoundsExhausted,
    Cancelled,
    ScopeChanged,
    ProviderFailed,
    ContextBudgetRejected,
}
```

`GapStatus` 表示该问题目前如何处理；`AttemptOutcome` 表示某次动作发生了什么；`GlobalStop` 表示本次运行为什么停止。它们不能共用一个字符串字段。

### 4.2 调度规则

- gap_id 由服务端分配并跨轮保留。模型更新已有 gap 时引用该 ID；新增 gap 经过数量上限和去重策略。文本 trim/空白规范化可用于查重，但不能仅靠语义猜测把两个不同问题合并，也不能让同一问题小幅改写无限获得新预算。
- 一期默认每 gap 最多一次搜索，保持当前整体预算范围。A 得到 NoHits/Unreadable/DuplicateOnly 后进入 Exhausted，调度器选择 B；不为了让 A 重试而绕过全局预算。
- 搜索调用发出时即计入 dispatch budget，即使超时或 provider 返回错误。若有 retry，每次外部调用都进入预算和日志。调用发出前取消的预留可以释放，但必须有可靠的“尚未发出”状态。
- 没有新增证据时不必为该 gap 单独再调用 synthesis；保存 attempt 后继续下一个 pending gap。新增证据触发 synthesis 时仍使用完整请求窗口预算与输出预留。
- gap 只有关联到通过验证的解决 claim 才能为 Satisfied。模型撤回 gap 要记录 Withdrawn 及原因，不能用它伪装为找到支持材料。
- 一期每次只执行一个 gap，状态与预算简单可审计。未来并发搜索必须先有预算预留、取消和结果顺序契约；不因参考项目使用多 agent 而直接并行。
- 没有 pending gap 时，全局为 AllGapsAttempted 或 GapsSatisfied。所有 attempt 都没有可读材料可以作为 summary detail 记录，不能在 A 的第一次 no_hits 时提前宣布整个队列 no_hits。
- ScopeChanged、ProviderFailed、ContextBudgetRejected 等是运行失败/中止原因；BudgetExhausted 可以形成清楚显示 unresolved gaps 的部分报告。不要把所有停止原因都渲染为“研究完成”。

JSON 示例，预算 2 下 A 无结果、B 有结果：

```json
{
  "contract_version": 2,
  "search_dispatches_used": 2,
  "global_stop": "all_gaps_attempted",
  "gaps": [
    {"gap_id": "gap-a", "text": "gap A", "status": "exhausted", "resolved_by": [],
     "attempts": [{"attempt_id": "a-1", "query": "gap A", "dispatch_index": 1,
                   "outcome": "no_hits", "found_count": 0, "readable_count": 0, "new_evidence_ids": []}]},
    {"gap_id": "gap-b", "text": "gap B", "status": "satisfied", "resolved_by": ["claim-b"],
     "attempts": [{"attempt_id": "b-1", "query": "gap B", "dispatch_index": 2,
                   "outcome": "added_evidence", "found_count": 1, "readable_count": 1, "new_evidence_ids": ["web-b"]}]}
  ]
}
```

这是状态 shape 示例，不代表已经实现了调度器。由于 A 未解决，示例不能标 `gaps_satisfied`。

## 5. Candidate 批准的是正文快照

### 5.1 读取与批准令牌

```rust
// Proposed, not implemented.
struct CandidateReadSnapshot {
    candidate_id: CandidateId,
    read_revision: ReadRevision,
    requested_url: CanonicalUrl,
    final_url: Option<CanonicalUrl>,
    title: String,
    body: String,
    body_hash: ContentHash,
    media: Option<WebMediaSnapshot>,
    fetched_at: Timestamp,
}

struct ApproveCandidate {
    candidate_id: CandidateId,
    expected_read_revision: ReadRevision,
    expected_body_hash: ContentHash,
    action: ApprovalAction,
    expected_current_source_revision: Option<RecordRevision>,
}

enum ApprovalAction {
    PreserveReadSnapshot,         // default
    UpdateExistingVersion,        // explicit action with current revision CAS
}

struct CandidateApprovalReceipt {
    candidate_id: CandidateId,
    approved_read_revision: ReadRevision,
    source_id: SourceId,
    source_version_id: SourceVersionId,
    approved_body_hash: ContentHash,
    decision: PublicationDecision,
}

enum PublicationDecision { Created, ReusedSameSnapshot, AddedSnapshot, UpdatedVersion }
```

这里的 body hash 指**实际提取并向用户展示的正文快照**，不是搜索摘要，也不是没有保存的原始 HTML hash。搜索/report excerpt 只能让候选进入 discovered，不能直接变成已读全文。React 在展示 read snapshot 时记住 read_revision 和 body_hash；approve 请求引用它们。候选在用户查看之后被另一个请求重新读取，要返回冲突并让用户看新内容，不能批准另一个尚未查看的正文。

读取失败可以保留此前可读 snapshot，但必须分别显示“最近读取失败”和“已有快照时间”。若允许批准旧快照，批准令牌必须明确指向它，不能模糊地批准“最新页面”。

### 5.2 身份与更新决策

| 现状 | 默认 PreserveReadSnapshot 行为 | 不允许的行为 |
|---|---|---|
| URL 尚不存在 | 创建资料与对应正文版本；返回明确 snapshot receipt | 只写候选状态而不保存正文 |
| 同 URL、正文完全相同 | 复用同一快照/版本并关联 notebook | 只比 URL，不检查 hash |
| 同 URL、正文不同 | 保存不可变的新正文快照；可复用已有 URL+body digest 身份机制 | 默默返回旧正文；默认覆盖其他 notebook 正在引用的正文 |
| 用户明确要求更新现有资料 | 按 expected current revision 做 CAS，提交新版本，保留旧版本引用 | 越过冲突无条件刷新现有 source |
| 已批准且本次令牌相同 | 返回首次 approval receipt，幂等 | 因当前 source 已刷新而返回另一份正文作为原批准结果 |
| 已批准但本次令牌不同 | 明确冲突或另启新的候选/更新操作 | 悄悄改写历史批准事实 |

复用现有 `SourceIdentity::web_url`、`portable_web` 和资料版本机制时，需要把“URL 当前资料身份”与“URL+正文快照身份”区别开。不要为解决本问题重新给全部历史 source 改 ID。现有 portable snapshot key 可作为实现基础，但建议通过共享 `WebPublicationPlan` 表达决策，不把交换导入细节散落到两个研究入口。

approval receipt 必须能回读**批准当时**的正文。单有 source_id 不够，因为 source 后续可刷新。若某类网页尚未建立可回读的 immutable version，先补该版本保存，再允许批准返回这个契约。可不保留原始 HTML，但必须保留批准的提取正文及其可核验 hash。

在短事务中重新读取 candidate、检查 read revision/hash、执行资料快照发布并写入 approval receipt；不能把 UI 发来的 source_id 当成已批准证据。目标 notebook/report/candidate 的归属也要在这时检查。网络抓取在 read 阶段完成，不放进批准事务。

## 6. 最终报告的短事务发布

### 6.1 运行进度和最终结果是两类数据

运行前的 running 条目、attempt 进度和失败原因可以独立持久化，方便重开与诊断。它们不意味着候选已经正式进入可批准收件箱。最终报告正文和最终候选必须原子提交。

如果要持久化中间抓取正文，使用带 run_id 的 staging/progress 数据，不让它看起来像已完成报告的候选。清理策略要保留诊断与用户已经批准的资料，不能简单删除 failed report 下所有 source。

拟议发布接口：

```rust
// Proposed API boundary; implementation must use an explicit SQLite transaction.
struct PreparedReportPublication {
    run_id: RunId,
    expected_run_revision: RunRevision,
    evidence_guard: EvidenceGuard,
    validated_report: ReportV2,
    candidates: Vec<PreparedCandidate>,
    publication_key: PublicationKey,
}

fn publish_report(tx: &Transaction<'_>, p: PreparedReportPublication)
    -> Result<ReportPublicationReceipt>;
```

推荐写入步骤：

1. 在后台阻塞数据库任务中开始短 `IMMEDIATE` transaction，或使用能提供同等一致性与失败回滚语义的现有 transaction helper。不要在 tx 外先 scope check，再进 tx 写入。
2. 检查 run 存在、归属有效、仍为可发布状态，且 run revision 匹配；已取消/失败的运行不能被迟到结果覆盖。
3. 在该事务中检查 guard 的记录版本、范围和 membership generation。
4. 插入候选；唯一键至少包含 run/report identity 和规范 URL/快照策略。`INSERT OR IGNORE` 后若命中已有记录，要核对内容和归属一致，不能把冲突记录当作成功。
5. 更新报告的已验证正文、证据、round/gap 状态、使用回执和 completed 状态；检查 affected rows 恰好为 1。
6. commit 后返回 publication receipt。相同 publication_key 重试返回原 receipt，不再重复插入或重播模型。

错误时整个最终发布事务 rollback。随后可在另一个短事务中将原 running 条目标为 failed，但只在状态仍允许时更新；不要覆盖同时发生的 cancelled/completed。失败标记自身失败时记录清楚日志，启动协调把残留 running 标为 interrupted，不自动重新请求付费模型。

事务中没有网络、LLM、网页抓取、耗时文件解析或大段格式转换。预算、JSON 结构验证、候选计划和正文 hash 在发布之前准备好；事务内只做必要的状态/版本复核和持久化。

## 7. v50 / bundle22 的兼容与迁移

### 7.1 数据库

- 集成 agent 先核对真实 HEAD、现有 migrations 和总项目的新增迁移，分配新编号；本文不指定 v51。
- 优先添加可空 proof/receipt/revision 字段或受版本控制的 JSON 字段，保留当前正文、旧 citations、旧 report_json。迁移不调用网络/模型，不重新生成旧回答。
- 现有新自由文本 `legacy_unverified` 保持未验证语义。已经通过旧契约的历史 cited 记录保留原有事实与状态，但在新增验证元数据中标识 `legacy_v1` 或明确的旧算法版本；**不能不重验就升级成 v2，也不要批量改写所有旧记录成新结果。**
- 新生成路径逐步切换 v2，旧记录只读适配。若某旧 UI 不能表达新 validation_failed 状态，服务端用现有错误路径返回；不能为兼容 UI 把失败改成 cited。
- membership/revision 字段可在迁移时初始化基准值，之后由所有对应变更入口统一递增/换 token。漏掉某个写入口会破坏 guard，必须列出并测这些入口。
- 历史 imported candidate 没有批准正文 hash/version 时标识 `legacy_unknown_snapshot`；不要用当前 source 正文反推批准时内容。重新读取/新批准产生新的明确 receipt，不篡改原历史。

### 7.2 bundle22 导入

继续读取既有 v22，并保留它的正文、引用快照、报告和候选来历。读适配器输出以下明确状态：

- 有旧 excerpt 但缺 v2 revision/identity proof 的报告证据为 `LegacySnapshot + snapshot_only`。
- source/note/insight/version/chunk 的本地 ID 若能通过本次导入的映射表严格重绑，则建立新本地关联；不能映射时保留有 namespace 的历史身份和 excerpt。不得按相同标题或一段相似正文猜 live target。
- 导入的 ScopeStamp 即使存在也不能作为本地新运行 guard。运行期 guard 不从 bundle/API 反序列化，必须由本机读取重新生成。
- 导入状态为 running 的报告不是本机正在运行的任务。作为 historical/interrupted snapshot 显示，保留原历史状态字段供审计，不注册自动任务、不重播付费模型。
- report_json 必须先验证是受支持的 object/旧结构，再进入展示/归一化。合法 JSON 标量、数组、未知必需结构不是合法报告；返回可诊断导入错误或明确隔离为历史不可解析记录，不让任意 JSON 进入会 panic 的索引赋值路径。

### 7.3 新 bundle 导出

业务 contract v2 与外层 bundle 版本分开。新必需字段、引用/批准身份和验证语义若无法由 v22 无损表达，应分配新的 bundle 版本，继续支持导入 22。不得仅把外层 version 保持 22，再假设所有旧读取器都能理解新保证。

如产品确需“兼容 v22 导出”，应提供显式兼容副本选项与损失清单：保留可读正文和证据快照，但不能声称旧读取器继续执行 v2 校验/解析。无法安全表示的状态必须拒绝该兼容导出或显示限制，不能丢掉验证信息后还标成同等完整导出。默认完整导出使用真实新版本。

迁移回滚原则是保留新快照/版本和旧只读数据，关闭新写入口或回退 UI 适配；不要通过删列、删除旧引用或覆盖用户资料来“回滚”。是否允许旧二进制打开已迁移 workspace，必须由现有 schema 版本门禁决定，不能在本文假定向后可写兼容。

## 8. 确定性验收矩阵

下表都是**拟议修复验收，尚未执行**。本轮原始 diagnostic 脚本保持不变；新建正确契约的回归测试，不能把诊断 PASS 继续作为修复 PASS。生产 API fixture 使用本地 mock provider 与临时数据库，不消耗真实模型费用。

| ID | 场景/可控安排 | 正确验收 | 建议层级 |
|---|---|---|---|
| C01 | A 原文 42ms，B 原文 900ms；B claim=42ms 只绑定 B quote | 拒绝/validation_failed，数据库无新的 cited 答案 | Unit + 四入口 API |
| C02 | 前句正确，错误值放首/中/末句；前置/后置展示标签 | 错误均拒绝，展示位置不改变绑定 | Unit + API |
| C03 | 一个 claim 同时含 A42、B42，两 refs，缺 B 的明确 quantity binding | 拒绝歧义或要求拆分；不能退回 refs 并集 | Unit |
| C04 | 正确单位转换、错误单位、从 142ms 截出 42ms、未声明的正文数量 | 正确转换可接受，其余失败；所有数量都被覆盖 | Unit |
| C05 | 超预算被排除 ev-b，但模型返回其 quote_id/evidence_id | 拒绝，引用集合仅限实际 sent_ids | API |
| C06 | streamed provisional draft 错误、最终 envelope 失败；格式修复也失败 | 不保存 verified 正文；最多一次受预算约束的 repair | Buffered/streamed API |
| C07 | 四入口返回自由文本；旧 bundle 保留同一自由文本 | 新 strict 路径格式失败/显式未验证草稿；旧内容可读且不升级证明 | API + UI |
| E01 | 确定性屏障放在旧实现内容读出后、stamp 读出前；解绑 source | 新实现不能构造旧正文配 false stamp；停止或重读后无该 evidence | Rust repository integration |
| E02 | 同一屏障下编辑 note、修改 insight、重解析 source | 证据与 revision 同源；不发布错配内容/locator | Rust integration |
| E03 | 模型调用暂停后修改/解绑资料，再恢复 provider | final transaction scope check 拒绝，最终候选/正文不提交 | API barrier fixture |
| E04 | 运行期间 unlink→relink，最后 membership 仍 true | 选择了 generation 契约时必须检测并拒绝 | API |
| E05 | chunk 指向旧 parse，当前 source 指向新 parse | 历史 snapshot 明确化或拒绝；不伪造当前定位 | Rust + API |
| G01 | 两 gap，预算 2；A NoHits，B 可读 | 两次 dispatch，B 被处理，A unresolved 明示 | API recording |
| G02 | A 全不可读、全重复 URL，各跑一例；B 有结果 | A 自己终止，B 继续；无额外 synthesis 空调用 | API recording |
| G03 | 同一 gap 被模型改写/重复提出；预算/轮数/每 gap 上限 | 不无限发起调用；精确计数与 stop reason | Unit + API |
| G04 | SearchError/timeout/retry/cancel-before-dispatch | 外部已发出的尝试计入预算；retry 不免费；取消无迟到发布 | API fixture |
| G05 | 全部 gap 尝试后仍未解决；部分 gap supported | 结果清楚区分 satisfied、exhausted、withdrawn，不宣称全部解决 | API + UI |
| W01 | 现有 URL 旧42ms，read snapshot 新900ms，再 approve | receipt 回读900ms快照；默认不覆盖其他 notebook 的旧版本 | API |
| W02 | 同 URL 同正文、两个 URL 同正文、重复批准 | 前者复用且幂等，后者身份独立；receipt 稳定 | API |
| W03 | 用户看完 read revision 1 后，另一次 read 产生 revision 2 | 用 revision 1 的普通 approve 触发明确冲突/选择，不静默批准2 | API + UI |
| W04 | 显式 update-existing 期间现有 source revision 改变 | CAS 失败，无覆盖、无 imported 假成功 | API |
| W05 | 批准后 source 再刷新；随后读取首次 approval receipt | 仍可读首次批准的 body/hash/version | API |
| P01 | 第二条候选 INSERT 由临时 trigger 注入失败 | 本次最终候选全部回滚；报告不 completed | API fault injection |
| P02 | 最终 report completed UPDATE 注入失败 | report failed/diagnosable；本次最终候选0；无半提交 | API fault injection |
| P03 | 最终发布重复 request/publication_key，或取消后晚到结果 | 幂等返回原结果；取消后不能 completed | API |
| X01 | 导入旧 bundle22，包括 snapshot、unknown imported candidate、running report | 可读且状态清楚；无自动运行/自动升级验证 | Exchange API + UI |
| X02 | v22 report_json 为数组/标量/错误类型；未知未来 contract | 明确报错/隔离，无 panic，无部分导入 | API negative |
| X03 | 导出新格式再导入；旧 source/note/insight/version/chunk ID 全变化 | 严格映射或 snapshot_only；approved hash 和正文保持一致 | Exchange API |

并发测试使用注入式 repository barrier、受控 provider promise 或精确事务 hook；只在测试构建/fixture 中开放，不向产品 API 添加后门。测试要断言调用次数、持久化结果和状态，不依赖 sleep 恰好撞中窗口。故障注入只修改测试自己新建的临时 DB。

## 9. 建议文件边界与实施顺序

优先对现有模块小步改动。以下新文件名是建议，不是已存在路径；集成 agent 应检查现有模块组织，避免平行实现两套 verifier 或 store。

| 文件/边界 | 责任 | 不能放入的职责 |
|---|---|---|
| `grounded_reply.rs` + `grounded_reply/claims.rs`（拟新增） | v2 parse、outcome 组合、claim/quote 绑定、兼容旧读取 | 数据库写入、provider 重试循环 |
| `grounded_reply/measurements.rs` | 对单一绑定 quote 做数值与单位校验 | 从整个 Markdown 推断相邻 refs 并集 |
| `evidence.rs` 或 `evidence_snapshot.rs`（二选一整理） | 公共 snapshot/locator/validation receipt 类型 | 可由客户端伪造的 runtime guard |
| `evidence_scope.rs`（拟新增，若现有模块不适合） | 同一 read snapshot 构造 bundle+guard，发布前复核 | 网络抓取或长事务 |
| `source_chat/answer.rs`、`notebook_chat.rs`、`ask.rs` | 选择证据、调用统一 validator、保存统一 receipt | 每入口各写一套宽松兼容验证 |
| `research_reports.rs` + `research_reports/gaps.rs`（可选拆分） | 调度 gap、预算、进度、prepared publication | 与候选网页身份相关的复制粘贴逻辑 |
| `research_candidates.rs` + `source_library.rs` | 共享 WebPublicationPlan、read/approve receipt、版本发布 | 忽略 `_created` 后无条件 imported |
| `lib.rs` / 现有数据库 helper | 明确 read snapshot / short write transaction 边界 | 让每个 API 自己用裸 BEGIN/COMMIT 拼接 |
| `transfer.rs` | v22 兼容读取、新 bundle 映射、snapshot-only 降级 | 导入运行期 guard 或自动重播任务 |
| `LibraryAsk.tsx`、`AnswerOutcomeNotice.tsx` 及候选组件 | 已验证/未验证、gap 状态、批准快照、冲突解释 | 在前端推导验证结论或信任 model 提供的 source ID |
| 现有 migration 模块 | 统一分配版本、补 revision/receipt 字段、兼容旧数据 | 从文档固定占用 v51 或破坏旧正文 |

建议先做 **短事务发布（问题04）和 gap 局部终止（问题02）**，这两项边界较小，先锁住已有反例。随后实现共享网页批准快照（问题03），与 bundle 映射一起验收。EvidenceBundle+guard（问题05）涉及获取和提交两端，应作为一组完整变更；claim/ref v2（问题01）最后接入该证据契约并同步四入口、保存/交换、UI。

这个顺序不等于可以等到最后才处理错误 cited。若 v2 契约需要较长时间，可先给当前 validator 加一个保守的归属规则，无法唯一归属的布局降级/拒绝；必须保留正确布局和单位负例，不能临时继续接受 refs 并集。该过渡实现要单独记录为 legacy contract 修补，不冒充完整 v2。

交付每一阶段时更新任务回执：基线 hash、改动文件、真实命令、运行平台、测试结果、未运行项、迁移/回滚说明。真实模型研究质量、Windows 安装包和完整 UI 仍由对应工作流单独验证；本设计文档及 mock 契约测试不能替代那些门禁。
