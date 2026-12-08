# T21-A　本地便携包与复制（方案，不做实现）

**状态：方案文档。** 项目主事人已决定 T21-A 暂缓实现，本文件只把"将来动手的人需要知道的"写清楚：首切片的可观察行为、硬前置的现状、数据与接口影响的建议形状、验收判据与"不算证明"、风险与返工点、以及暂缓的代价。**本文件不含实现，也不承诺工期。**

- 范围来源：[QUEUE.md](../QUEUE.md)（T21 行）、[development_backlog.json](../review/development_backlog.json)（T21 完整 DoD 与 7 个交付切片）、[evaluation_plan.json](../review/evaluation_plan.json)（E21）、[issue_register.json](../review/issue_register.json)（I21）、[17_CODING_AGENT_TASKS.md](../review/17_CODING_AGENT_TASKS.md)（T21 首增量表）。
- 工期只引用、不自行估算：backlog 记 T21 为 `6–15 先做方案`，且只覆盖首增量（development_backlog.json:869、17_CODING_AGENT_TASKS.md:393）；T21+T22 两票现有估算相加为 12–29 人日。
- 事实基线：本文的代码阅读在 HEAD `2dc1e3d` 上完成；**写作期间工作树被其他 agent 推进**（`cf99bc4` "feat(egress): apply the local-only policy to chat, embedding and speech" → `d664d58` → `1ca8a48`）。这三个提交都没有动 `transfer.rs`、`artifacts.rs`、`store.rs`、`api.rs`、`policy.cjs`（已在当前 HEAD 上复核：SQLite 链尾仍是 v25，`store.rs:38` 的 `2..=25`），因此本文的代码结论仍然成立；但 `1ca8a48` 改了全量门禁清单（加了 `npm run test:release`），见 5.1。落地时一律以当时的 `store.rs::initialize` 迁移链与 `transfer.rs` 为准，本文行号可能漂移。

---

## 1. 首切片的可观察行为

QUEUE 原文：**"针对一份含报告和旧来源快照的笔记本构建可复制清单；在空工作区导入后重新打开报告并解析原来的引文，改动后的当前版不得替代旧快照。"** E21 的协议是"携带作品的本地往返"。

把它细化成同一份夹具上**必须同时成立**的三条：

1. **清单可预览、可核对。** 对笔记本 X 请求一次"可复制清单"（预览），返回将随包携带的每一项及数量、每项的 SHA-256，以及**明确列出不会携带的项**（模型密钥、本机设置、索引/向量、作业历史、其他笔记本的同源成员关系等，见 4.5）。预览本身不落盘、不改数据。
2. **往返后报告与旧解析都能读。** 用同一份笔记本生成便携包，导入到**全新 data-dir 的空工作区**（新 notebook id、新 source id），重新打开报告：报告的分节、`section id`、`evidence id`、引文文本与哈希与导出前逐条一致；对报告引文执行一次"解析"，返回的状态是 `snapshot_only` 或 `current_text_match`，且**返回的文本/哈希等于导出时的快照**。
3. **改过的当前版不得冒充旧快照。** 在导入后的工作区里把被引用的资料改成不同文本（或换一次解析），再次解析同一引文：状态必须变成 `snapshot_only`，并明确说明"当前原文与快照不同"；**绝不能返回 `current_text_match` 或 `verified_original`，也不能把改动后的当前文本当成引文内容返回**。

第 3 条是这一票的"判断真伪"的地方：它要求解析路径存在一个**可以诚实地失败**的入口。

> **术语澄清（留给实现者）。** "可复制清单"有两种读法：(a) 导出前的一份可预览清单（清点 + 缺件提示）；(b) "能把笔记本复制到别处的包"本身。本方案按 (a)+(b) 同时覆盖来写：清单既能在导出前预览，也作为 `manifest.json` 内嵌进包里。这样两种读法都不需要返工，成本只是多一次序列化。

---

## 2. 依赖与前置（逐条以代码为准）

backlog 记 T21 的父级前置为 **T03、T09**（development_backlog.json:851-854）。

### 2.1 T03（原件身份与不可变来源版本）

| 切片 | 状态 | 与 T21-A 相关的**实际**能力 |
|---|---|---|
| T03-A | 已验证 | `sources.identity_key` 分离身份与文本去重（v11）；PDF 身份为 `pdf-bytes-v1:<sha256>`（`store.rs:183`、`store.rs:249`）；`SourceIdentity::{LegacyContent, VerifiedPdf, PortablePdf}`（`store.rs:222-250`）。 |
| T03-B | 已验证 | 网页按归一化地址做身份（`final_url` 记录抓取落点，v13）。 |
| T03-C | 已验证 | 不可变表 `source_versions(id, source_id, kind, content_hash, pages, chunks, created_at)`（v14，`store.rs:292-309`），唯一键 `(source_id, kind, content_hash)`；`record_version` 对同内容复用同一行（`store.rs:315-360`）。 |
| T03 父任务 | **未关闭** | STATE 明确记：跨来源共享同一份物理原件（content-addressed 存储 + 引用计数 + 回收）未做，需另设 schema、备份与回滚测试（STATE.json `checkpoint.remaining`）。 |

**结论：T03 的"旧来源快照"载体已经存在（`source_versions`），但它是本工作区本地的，且从未被导出。** 这正是 T21-A 的核心增量，见 4.4。

### 2.2 T09（版本化作品）

T09-A 已验证：`artifacts` / `artifact_revisions` / `artifact_evidence` 三表（v18，`artifacts.rs:69-122`），kind ∈ `report|study_guide|faq`；修订含 `sections_json`、`scope_snapshot`、`parent_revision_id`、乐观并发（`artifacts.rs:925` 注释处的 409）。bundle 到 v9（`transfer.rs:115-129`）。

**但 T09 留在 T21 面前的三个缺口（全部有代码位置）：**

- `artifact_evidence.source_version_id` 在导出时被剥掉（`artifacts.rs:1436`），导入时同样置空（`artifacts.rs:1544`），`job_id` 也置空（`artifacts.rs:1515`）。**"这条引文依据的是哪次解析"在包里不存在。**
- **没有针对作品证据的解析路由。** `artifacts::routes()` 只有 list/generate/import-markdown/detail/revisions/section patch/restore/export-markdown（`artifacts.rs:46-67`）；能"解析引文"的只有从回答保存的笔记引文（`citation_resolve.rs:254`，路由 `api.rs:80-83`）。**"重新打开报告并解析原来的引文"今天没有入口可点。**
- **`reclaim_versions` 不认识作品证据。** 回收时"仍被引用"的清单只查 `messages` / `note_origins` / `source_chat_turns` / `learning_cards` / `learning_card_revisions`（`store.rs:407-415`），**不含 `artifact_evidence.source_version_id`**。因此在"解析作品证据"落地之前，报告引用的版本随时可能被后台回收，解析会间歇性地从"可读旧解析"退化为 `snapshot_only`。这是实现阶段必须先决定的取舍（见 6.4）。

### 2.3 现有两条"携带"路径的实际边界

| | 单本 JSON bundle | 整库 `.onworkspace` |
|---|---|---|
| 入口 | `GET /api/notebooks/{id}/export`（`api.rs:41,1263`）→ `transfer::export`（`transfer.rs:6`）；导入手工读文件后 `POST /api/import`（`transfer.rs:150`，桌面 `main.cjs:223-241`） | `open-notebook-core --workspace-backup` / `--workspace-unpack`（`main.rs:17-22`），桌面 `main.cjs:118-161` |
| 粒度 | 单本 | **整个工作区**（所有笔记本） |
| 含字节？ | **不含。** 对 pdf 显式写 `original:"snapshot-only"` 并把版本抬到 ≥7（`transfer.rs:59-64`） | 含 `notebook.sqlite3` + `assets/*` + `import-staging/*` + `providers.secrets.json`（`workspace_backup.rs:103-177`） |
| 恢复语义 | 新增一本（新 notebook id） | **替换**当前工作区，恢复前的工作区另存一份（`main.cjs:130-161`） |
| 容量 | 服务端 240 MB（`transfer.rs:130-134`）、Electron 256 MB（`main.cjs:227`）、`/api/import` body 上限 256 MB（`api.rs:111`） | 总 128 GiB、单原件 50 MiB、单播客 24 MiB、条目 10 万（`workspace_backup.rs:14-18,27-54`） |
| 压缩 | 无（纯 JSON） | `CompressionMethod::Stored`（`workspace_backup.rs:151`） |

**T21-A 的位置就在这两者之间：单本粒度 + 带字节 + 只新增不替换。**

### 2.4 现有 bundle 实际会丢什么（每条都有代码位置）

1. **原件字节**：一律不带（`transfer.rs:59-64`）。
2. **`source_versions`（旧解析本体）**：从不导出；引文里的 `version_id` 被剥掉（`transfer.rs:22-25`）。T03-C 的理由是"版本 ID 属于本工作区，在别处读取无意义"——但那样一来，旧解析在新工作区**无法按 ID 读回**。
3. **`messages.evidence_scope`**：`store::messages` 根本不返回它（`store.rs:976`），导入的 `INSERT` 也不写（`transfer.rs:444`）。而 `generation_proven` 完全依赖它（`evidence.rs:97-108`、`citation_resolve.rs:50-80`）。**结论：任何往返后的笔记/作品，在解析时 `generation_proven` 永远为 `false`。**
4. **`notebook_sources.chat_revision`**：每次挂载由触发器随机生成（`store.rs:52-62`），`attach_source` 不显式写（`store.rs:674-683`），而实时版本哈希把它算进去（`evidence.rs:119`）。**即使把 scope 带过来，导入后记录版本也必然与实时版本不等** —— 需要显式决定（见 4.4）。
5. **`source_cells`（T12 表格）与 `source_page_geometry`（T04 页内几何）**：只在导入发布时写入（`source_imports.rs:684-690`），bundle 既不导出也不恢复。**往返后表格点格子定位、页内短语定位都会消失。** 对 T21-A 的"报告"场景，表格是常见的证据来源，这一点不能默认忽略。
6. **幻灯片 / 叙述视频 / 学习卡 / 播客**：不在 bundle 里（`transfer.rs:119-129` 只有 `artifacts`）。另外 `providers` / `transformations` 两个键**导入支持、导出从不产出**（`transfer.rs:507-512`），只有测试或外部产出的包才会命中。

### 2.5 前置判定

- **T21-A 开工前必须补的**（否则验收第 2、3 条无法成立）：作品证据的解析入口；证据与引文携带"旧解析的标识"（或明确只携带快照并如实标注）；`evidence_scope` 与 `chat_revision` 的往返语义；`reclaim_versions` 是否把 `artifact_evidence` 算作引用点。
- **T03/T09 的父任务完成与否不阻塞 T21-A 开工**，但 T21-A 的验收不能反过来声称完成了 T03 的"跨来源共享物理 blob"，也不能声称完成了 G04/G05/G07/G08/G14/G67（那些是后续独立里程碑，各有单独上线门槛）。

---

## 3. 建议的文件承载形状

（这是建议，不是既有事实；实现者可换，但换之前请把 3.1~3.4 的问题逐条回答掉。）

- 新增大致落在 `crates/notebook-core/src/portable_manifest.rs`（backlog 建议路径，development_backlog.json:862）：清点、清单生成、导入后的再绑定与缺件报告。
- 桌面侧沿用"主进程持路径、核心进程不读任意路径"的既有分工：`.onworkspace` 的备份/恢复都是 Electron 弹框拿绝对路径、再用 `execFile(binary, [--workspace-*])` 跑（`workspace-backup.cjs:8-11`、`main.cjs:118-161`），核心的 HTTP 面**没有**读任意文件系统的入口。便携包应照此办理，而不是给核心新增"读任意路径"的参数。

---

## 4. 数据与接口影响

### 4.1 便携包文件形状（建议：`.onnotebook`，zip，`Stored`）

```
manifest.json        # 见 4.2；含逐项 sha256 与"不会带上"清单
bundle.json          # 现有单本 bundle，版本抬到 v10（见 4.5）
blobs/<old_source_id>.<ext>   # 仅 include 的原件字节，assets/ 下的受管副本原样
```

不要打包 `notebook.sqlite3`：整库进包会把 `providers`（含 `base_url`）和 `app_settings` 一起带出去，并让"导入"变成"恢复"。这也符合现有的密钥纪律——bundle 从不导出密钥，导入还会**拒绝**任何带 `api_key` 的行（`transfer.rs:522-525`）。

### 4.2 `manifest.json` 建议字段

| 字段 | 含义 |
|---|---|
| `format` / `version` | `open-notebook-rust-portable` / `1`（与整库备份的 `open-notebook-rust-workspace` 区分开，`workspace_backup.rs:14`） |
| `notebook` | `{name, description, archived}`，**不含** notebook id 的承诺（导入必分配新 id） |
| `counts` | sources / linked / unlinked / blobs / artifacts / artifact_revisions / evidence / messages / notes / versions / cells / geometry |
| `items[]` | `{kind, id, sha256, bytes}`，逐项可核对 |
| `omitted[]` | `{kind, reason}`，见 4.5；**缺件必须显式**（这是切片验收句里的"缺件显式提示"） |
| `created_at` / `app_version` | 追溯用 |
| `blobs_missing[]` | 导出时点就已缺失的原件（例如旧 v10 行核验为 `missing` 的 PDF），随包如实标注，而不是让包看起来完整 |

### 4.3 迁移版本

**建议首个切片不加新表**：导入时把旧解析按内容哈希重新绑定到 `record_version` 已产生的行上即可（`record_version` 对 `(source_id, kind, content_hash)` 复用同一行，`store.rs:323-354`）。

如果决定要留"这次导入来自哪个包"的可查记录，建议 **v26** 只加一张收据表，最小形状：

```sql
CREATE TABLE notebook_copy_receipts(
  id TEXT PRIMARY KEY,
  notebook_id TEXT NOT NULL REFERENCES notebooks(id) ON DELETE CASCADE,
  manifest_sha256 TEXT NOT NULL,
  carried_json TEXT NOT NULL,   -- counts + items 摘要
  missing_json TEXT NOT NULL,   -- 缺件与降级项；诚实记录，不当作错误吞掉
  created_at TEXT NOT NULL
);
```

注意 v25 是当前链尾（`store.rs:124-126`），且并行 agent 可能已在推进新版本：**落地前必须重读 `store.rs::initialize` 再定版本号**。

### 4.4 旧解析与"生成证明"的再绑定规则（本票最容易做错的地方）

需要同时定四件事：

1. **包里带什么标识。** 引文/证据现在只有工作区本地的 `version_id` 和一个 chunk 级 `content_hash`。`source_versions` 的唯一键是 `(source_id, kind, content_hash)`，其中的 `content_hash` 是**该次解析的源级哈希**（`retrieval::hash(kind\npages-json)`，`store.rs:636`），不等于 chunk 级哈希。所以导出必须新增 `source_version_hash` 字段（或等价物），否则导入端无法把"旧解析"映射到新工作区里的某一行。
2. **导入时如何再绑定。** 新 source id 已知、`kind` + `source_version_hash` 已知 → 查 `source_versions`（导入发布已写过一行）→ 得到新 `version_id` → 写回 `artifact_evidence.source_version_id` 与引文 `version_id`。找不到时**不得静默填别的版本**，应留空并在收据里记 `missing: version_hash`。
3. **`evidence_scope` 要不要往返。** 若往返：导入要解析 scope 里的 source/note id 并重映射（和 `note_origins` 的快照重映射同构，`transfer.rs:456-492`）。若不往返：**必须把结论写进契约**——"复制来的笔记本不能证明生成"，解析永远 `generation_proven=false`。两条路都可接受，混合（带了 scope 但 schema 不认）最糟。
4. **`chat_revision` 的处理。** 实时版本哈希包含 `ns.chat_revision`（`evidence.rs:119`），而它是随机生成的。要让"复制"保持"同一次成员关系世代"，需要在导出/导入时显式带上并写入该值（触发器的默认行为会生成新的，`store.rs:52-62`）；要放弃这一点，就应该在解析结果里显式区分"复制后重设的世代"。**建议前者**（复制语义上就是同一个世代），但这是产品语义决定，不是纯技术决定。

### 4.5 新增路由与桌面白名单

| 方法 | 路径（建议） | 说明 |
|---|---|---|
| `GET` | `/api/notebooks/{id}/portable-manifest` | 预览清单：数量、逐项哈希、**不会带上**的项、当前已缺失的原件。只读、不改数据、不落盘。 |
| `POST` | `/api/notebooks/{id}/portable-copy` | 生成包（或返回 `{staging_path}` 交给桌面 worker 打包；形状取决于 3 的承载决定）。 |
| `POST` | `/api/notebooks/import-portable` | 导入：先校验清单与 `bundle.json` 哈希，再在**一个事务**内建新本、分配新 ID、按 4.4 再绑定，最后写收据。 |
| `GET` | `/api/artifacts/{id}/revisions/{rev}/evidence/{eid}/resolve` | 作品证据解析：返回 `status` / `generation_proven` / 快照文本与哈希 / `open_version` + `version_chunk`（有旧解析时）。**这是 T21-A 验收第 2、3 条需要的入口。** |

三条纪律：

- 每个新路由都要在 `apps/desktop/electron/policy.cjs` 里逐条加白名单（`policy.cjs:8-101`），并且**同一轮里跑 `npm run test:desktop`**：T09-A→T18-A 十张票都只跑各自的单测，漏掉了 `POST /api/artifacts/{id}/restore` 的白名单，导致"恢复此版本"按钮在真实应用里整轮不可用，直到 T18-A 之后重跑全量门禁才暴露（STATE.json `update_note` 与 `runs` 中 `T09-A..T18-A` 的失败记录）。顺便：`policy.cjs` 里已经存在重复条目（48-50 与 57-60、55-56 与 62-63），追加前先查重。
- 但**"白名单加了 ≠ 用户可达"，反过来也成立**：写作期间刚落地的 `cf99bc4` 自述 `policy.cjs` 从 T02-A 起就放行了 `GET/PATCH /api/egress-policy`，而渲染层至今没有任何代码读写它——所以这个开关用户在界面上根本看不到。本票的三个新入口（清单预览、生成、导入）都要在同一张票里接上真实调用方，或者明确写清"本期只做核心能力、UI 另票"，不要留下两者都不成立的状态。
- 带查询串的 GET 会被 `policy.cjs` 的通用规则拒绝（只有 `/api/sources/{id}/anchors` 有受限白名单，`policy.cjs:105-124`）。清单/解析接口**不要**设计成带查询串的形式，或者同时补白名单分支。
- 请求体上限：`policy.cjs:131` 对非 `/api/import` 的 POST 限 32 MB。如果便携包走 HTTP body，需要显式确认上限与 240/256 MB 的既有口径一致。

### 4.6 bundle 版本：抬到 v10，还是引入能力列表

现状是**一个整数同时表达"最低兼容版本"和"包含哪些可选字段"**：export 从 2 起步按内容抬升（insights→3、insight 引文→4、资料会话→5、topics/快照引文→6、pdf→7、笔记来源→8、作品→9；`transfer.rs:14,28,40,63,71,76,97,112,117`），import 只做 `1..=9` 的范围检查（`transfer.rs:152`），其余看字段在不在。

便携包至少要再加两类内容（原件字节的存在性、旧解析哈希、`evidence_scope`）。建议**抬到 v10**，并把"这个包带了什么"显式写进 `manifest.json` 的 `items[]`，让导入端的判断不再依赖对整数取最大值的推断。是否改造成 `capabilities: ["artifacts","note_origins","versions","originals"]` 值得单独决策：它比整数更可读，但会牵动 `transfer::import` 里所有 `version >= N` 的分支（`transfer.rs:243,260,273,340,347,393,399,411,495`），属于可延后的重构。

---

## 5. 验收判据

### 5.1 通过

- 固定构建（记录 commit）+ 固定夹具 + 明确命令，逐步给出退出码；本仓库的收尾门禁是：`cargo test --locked --workspace`、`npm run typecheck`、`npm run test:integration`、`npm run test:desktop`、`npm run test:release`、`env -u ELECTRON_RUN_AS_NODE npm run test:ui`（本机 shell 预设 `ELECTRON_RUN_AS_NODE=1`，UI 那一步必须 unset）。只跑本票自己的测试文件不算验收。**注意这份清单在写作期间刚被改过**：`test:release` 是 `1ca8a48` 新加进全量门禁的（`AGENT_START_HERE.md` 与 STATE.json 的 `update_note`），落地时以当时的门禁清单为准。
- 第 1 节三条断言各有独立用例：
  - 清单：同一份笔记本连续两次预览得到同一组数量与哈希；人为删掉一个 `assets/*` 原件后，预览把它列进"缺件"而**不是**静默少一项。
  - 往返：新 data-dir 导入后，`artifacts` 的 `revision_number`、`section id`、`evidence id`、`content`、`content_hash` 与导出前逐条相等；且**新旧 ID 不相等**（新 notebook id、新 source id、新 artifact id）。
  - 不得冒充：改动当前资料文本后再解析，状态为 `snapshot_only`；快照文本仍等于改动前的文本；如实现携带旧解析，再断言 `open_version=true` 且 `version_chunk` 与原页码/原文一致。
- 回归：既有的单本 JSON v1–v9 往返用例、`.onworkspace` 备份/恢复用例继续通过（新格式不得改变旧路径行为）。

### 5.2 不算证明

- **"能导入且没报错"不算证明。** 必须断言往返后的**逐条**内容与哈希，而不是本子数量对不对。
- **"报告能打开、文字看得见"不算证明旧快照成立。** 报告正文存在 `artifact_revisions.sections_json` 里，打开它永远不经过当前工作区，因此它不检验"当前版是否会替代旧快照"。
- **"解析返回 200 且带 `status` 字段"不算证明。** 必须断言状态字面量与该状态下的 `open_current`，并反问一次：把当前资料改成不同文本后，状态是否**真的会变**。
- **"`generation_proven=false`"不能当成反例证据。** 现状下往返后它必然为 `false`（见 2.4 第 3 条）；如果不把 scope 往返纳入本票，就不能用"证明为假"来宣称"诚实"。
- **`cargo test` 全绿不算证明桌面可达。** 新增路由必须在 `policy.cjs` 白名单里，并且桌面/UI 用例真的走过该按钮；T09-A→T18-A 的教训就在 STATE 里。
- **用 `workspace_backup`（整库）往返一次不算证明。** 那是替换式整库恢复、粒度与语义都不同（表见 2.3），不能覆盖"单本可复制 + 只新增"。
- **截图、手工点一遍、或只测新写的模块**都不算。

### 5.3 明确失败条件（应当判为未通过）

- 解析把改动后的当前文本当成引文内容返回，或返回 `current_text_match` / `verified_original`。
- 导入后 `source_id` / `notebook_id` 与源工作区相同（说明复用了 ID 或直接搬了 DB）。
- 缺件被吞掉：清单不体现、导入成功且不作任何提示。
- 包内出现 `providers.secrets.json`、`providers` 表内容或本机绝对路径。
- 已离线分发的复制副本被声称"可以远程回收/撤权"（backlog 明确把这条列为 T21 的风险，development_backlog.json:870）。

---

## 6. 风险与返工点

1. **最容易做错：把"作品导出已经是 v9"当成"T21-A 快做完了"。** 事实是包里没有字节、没有旧解析、没有 scope；三条验收断言里有两条今天是**没有入口**的（2.2、2.4）。
2. **第二容易做错：新格式 vs 旧 bundle 的语义混用。** 若便携包直接复用 `POST /api/import`，就必须处理 `original:"snapshot-only"` 与真实携带字节的冲突；否则导入端会按旧语义把 PDF 标成"只有快照"，用户明明拿到了原件。
3. **第三：ID 复用。** 单本导入现在是"新 notebook id + 新 source id + 新 artifact id"（`transfer.rs:164-233`、`artifacts.rs:1480`）。便携包若为了"跨本去重"而保留 source id，会与既有的 `identity_key` 语义打架（PDF 走 `portable-pdf-v1:<uuid>`，**每个旧 ID 各自一个快照**，`transfer.rs:218-222`）——T21 的 `test_plan` 要求验收"同一资源跨本去重"（development_backlog.json:866），而今天 bundle 往返上这条**是不成立的**：同一份 PDF 在导入后不会与工作区已有副本合并。实现时要显式决定并写明（是让便携包携带原始字节摘要从而能命中 `pdf-bytes-v1:`，还是明确只保证"副本不冲突"）。
4. **`reclaim_versions` 与作品证据的缺口**（2.2 第三条）：不先决定，解析会间歇性失败，而且失败方式看起来像"数据坏了"。
5. **`chat_revision` 的重置**（4.4 第 4 条）：不做决定就会出现"scope 带了、但证明恒为假"的半成品。
6. **容量与性能**：整库备份允许 128 GiB，而单本 JSON 只允许 240 MB。带字节的便携包必须自己定上限（并按现有风格给出可操作的错误文案，例如分批导出），否则会重演"备份超过上限"的报错体验。
7. **压缩方式**：`.onworkspace` 用 `Stored` 且靠 `manifest.files` 做逐项校验（`workspace_backup.rs:151-173,208-241`）。便携包若沿用 `Stored`，大 PDF 会让包体等于原件总和；若改用 `Deflate`，要同时决定"解包时是否信任压缩条目"（zip 的 entry 尺寸校验是安全边界，见 `unpack` 的 `entry.size()`/`take(length+1)` 写法）。
8. **桌面 UI 的"复制"与"备份"入口必须可区分**：`main.cjs:111` 的 filter 是 `.onworkspace`。新增 `.onnotebook` 后不要把两种对话框混用，否则用户会在"替换整库"和"新增一本"之间选错，而这条错误不可撤销（恢复是破坏性的）。
9. **误当已完成的地方**：`/api/notebooks/{id}/delete-preview` 只统计 notes/sessions/exclusive/shared sources（`api.rs:200-239`），它不是清单；不要把它扩成清单——删除预览与复制清单的"要不要计入未关联资料、几何、表格、其他本成员关系"的判断不同。

---

## 7. 为什么可以暂缓

**被挡住的是哪些能力（E21 一次要验 8 个 feature，而首切片只解 2 个）**

| feature | 说明 | 首切片是否覆盖 |
|---|---|---|
| G03 复制笔记本 | 生成私人副本，带来源与作品 | **是** |
| G06 导出与整库恢复 | 单本 JSON 与整库备份的差异与整库恢复 | **是（部分）** |
| G04 私有分享与角色 | Owner/Editor/Reader、撤权 | 否（独立服务，工作量另估） |
| G05 只读公共快照 | 剥离私密内容的公开清单 | 否 |
| G07 跨设备同步与冲突 | revision/CAS、离线游标、冲突副本 | 否 |
| G08 共享使用统计 | 访问统计与保留策略 | 否 |
| G14 Drive 导入与撤权 | OAuth 最小作用域连接器 | 否 |
| G67 移动采集收件箱 | 平台分享扩展 + 幂等 receipt | 否 |

**会长期缺失的用户场景（代价，不只是"优先级低"）**

- **换机/换工作区迁移**：今天用户有两条可用路径——单本 JSON（不带原件，PDF 一律 `snapshot-only`）与整库 `.onworkspace`（带字节，但只能整库替换）。**"把这一本（含原件、报告、以及报告所依据的旧解析）原样搬到另一台机器"没有路径。** 对研究笔记应用来说，这是最贴近"数据主权"承诺的那条缺口。
- **报告的可复验性有期限**：报告证据指向的旧解析会被后台 `reclaim_versions` 回收（`store.rs:395-418`，且不看作品证据），所以"上个月的报告为什么这么写"这件事，在同一个工作区里都可能过期，更不用说跨机器。
- **协作/公开/移动采集全部缺席**（G04/G05/G07/G08/G14/G67）：这些在 parity 矩阵里都是 L0，缺的是整链而不是能力细节。

**为什么"现在"确实可以暂缓**

- **不阻塞 P1 路线**：T23（发行与升级放行）的父级前置是 T01、T03、T19、T24（development_backlog.json:1008-1013），**不含 T21**；T24 只依赖 T01。因此暂缓 T21-A 不会挡住发行/许可/性能这几张优先级更高的票。
- **并行冲突成本高**：T21-A 必然改 `transfer.rs`、`api.rs`、`policy.cjs`、`App.tsx`——而 `policy.cjs`、`App.tsx` 正是当前多张票（T19/T20 等）同时在碰的文件；`transfer.rs` 的 bundle 版本语义又和 T03-C 刚定下的"剥掉 version_id"直接冲突，此刻动它需要先把 4.4 的四条语义决策谈定，属于产品决策而非纯实现。
- **决策前置比实现更贵**：4.4（scope 与 chat_revision 的复制语义）、4.5（路由承载）、3（don't copy DB）这三件事都需要主事人拍板；在拍板前开工只会产出要重写的代码。
- **诚实说明代价**：暂缓不是"没有损失"。损失是上面两条（跨机迁移、报告证据可复验性），而且**时间越久，旧解析被回收掉越多**——等到真做的时候，"历史报告的证据还能不能读回"取决于当时还剩多少 `source_versions`。如果主事人希望减轻这一点，成本最低的过渡动作不是做便携包，而是**先把 `artifact_evidence.source_version_id` 纳入 `reclaim_versions` 的引用点清单**（一行 SQL 级别的小改动，但属于别的票的范围，需另行开票）。

---

## 8. 本文件没有证实的部分（诚实清单）

- **没有动态验证任何一条结论**：全部事实来自只读代码阅读，本会话按约束未运行 cargo/npm/Electron，也未打开真实工作区数据库。
- **没有核对 UI 现状**：`App.tsx` 的导出/导入入口只按 `importNotebook`（`App.tsx:423`）、`exportNotebook`（`App.tsx:462`）两处符号确认存在，未逐屏核对交互与文案。
- **没有测过容量与性能**：240 MB / 256 MB / 128 GiB 三个上限都是从代码读到的常量，没有实测打包大 PDF 的时间和内存。
- **没有确认"可复制清单"的原始意图**：QUEUE 那句话是否包含"导出前预览"这层含义，是我按 E21 协议与 I21 的 resolution（"导出 manifest 分隔身份、版本、blob 和敏感设置"）做的解读（见第 1 节的术语澄清）；若主事人的原意只是"能生成包"，第 1 节第 1 条可降为可选。
- **没有确定版本号**：v26 只是"当前链尾 +1"的建议值，并行 agent 可能已经在推进；`source_version_hash` 这类字段命名也仅是本方案的建议。
- **没有估算工期**：文中的 6–15 / 12–29 人日全部引自 backlog 与任务清单，我不对它们做校准，也不对"补齐 2.2/2.4 缺口"另估。
