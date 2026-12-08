# T22-A　受限只读分组汇总（方案，不做实现）

**状态：方案文档。** 项目主事人已决定 T22-A 暂缓实现，本文件只写清将来动手的人需要知道的事：首切片可观察行为、硬前置现状、**安全边界（允许什么、明确不允许什么，以及为什么不允许通用 SQL 或任意代码执行）**、数据与接口影响的建议形状、验收判据与"不算证明"、风险与返工点、暂缓的代价。**本文件不含实现，也不承诺工期。**

- 范围来源：[QUEUE.md](../QUEUE.md)（T22 行）、[development_backlog.json](../review/development_backlog.json)（T22 完整 DoD；T22 无 delivery_slices，只有一句首增量）、[evaluation_plan.json](../review/evaluation_plan.json)（E22）、[issue_register.json](../review/issue_register.json)（I22）、[17_CODING_AGENT_TASKS.md](../review/17_CODING_AGENT_TASKS.md)（T22 卡）。
- 工期只引用、不自行估算：backlog 记 T22 为 `6–14 试验`（development_backlog.json:985、17_CODING_AGENT_TASKS.md:412）；T21+T22 现有估算相加 12–29 人日。
- 事实基线：代码阅读在 HEAD `2dc1e3d` 上完成；**写作期间工作树被其他 agent 推进**（`cf99bc4` → `d664d58` → `1ca8a48`），其中 `cf99bc4` 恰好改了本文依赖的 `egress.rs` 与 `providers.rs`（T02 的续切片），因此 2. 里 T02 那一行已在它之上复核并改写；后两个提交只动 `docs/*`、`package.json`、`AGENT_START_HERE.md` 与 STATE.json，**未触及 `transfer.rs`、`artifacts.rs`、`store.rs`、`mcp.rs`、`xlsx.rs`、`api.rs`、`policy.cjs`**，所以除 T02 边界与门禁清单以外的结论在 `1ca8a48` 上仍然成立。SQLite 链尾仍是 v25（`store.rs:38` 的 `2..=25`）。工作树另有未提交改动（`crates/notebook-core/src/lib.rs` 等），行号可能漂移；落地前重读 `store.rs::initialize` 与 `api.rs::router`。

---

## 1. 首切片的可观察行为

QUEUE 原文：**"接通预先定义的只读分组汇总，输入三行带单位的表，输出分组值和参与计算的行 ID；请求未注册操作时返回类型化错误且不启动外部执行器。"** E22 的协议是"撤权、超时、配额、非授权网络/文件均不可用；统计结果与手算一致；关闭预览清资源"。

细化成同一份夹具上必须同时成立的五条：

1. **金标算得对。** 一份已导入的表格资料（一期导入即有 3 行以上带单位的测量值，见 5.1 的夹具要求）上执行分组汇总，按分组返回的结果与**离线手算的金标逐项相等**，包括：组键、聚合值、单位、以及**参与计算的每一行**。
2. **参与计算的行可追。** 响应里对每个分组给出参与计算的行标识（建议形状见 4.4），并且能把被排除的行**单独列出原因**（空单元格 / 无法解析的数值 / 单位不一致）——排除必须是可解释的，不能只是"少了几行"。
3. **未注册操作是类型化错误。** 请求一个未注册的工具名或不支持的算子，返回 HTTP 400 且 `code` 是一个**专门的类型化错误码**（建议 `unsupported_operation`，见 4.3），不是 `validation` 泛化错误、不是 500、也不是"执行了但结果为空"。
4. **不启动外部执行器。** 整个请求过程中：核心进程没有创建任何子进程；没有出站网络请求（含模型调用，计数为 0）；没有写入 `sources` / `chunks` / `artifacts` / `assets`，除了一条审计收据（见 4.5）。
5. **输入/输出可追踪。** 每次成功的调用留下一条审计收据，记录工具名与版本、调用作用域（哪本笔记本、哪些资料）、请求参数的规范化形式与摘要、输出的摘要与参与行数。收据**不复制被读到的正文**，避免把隐私再存一份。

> **不在本票范围内、也不得被声称为已完成**：E22 协议里的"**关闭预览清资源**"指的是 `ArtifactPreview.tsx` 那条交互站点预览链（G60），backlog 把它列在 T22 的实现里（"站点预览使用无 preload、无原件句柄、无业务凭据的隔离上下文"，development_backlog.json:980），但它不是首切片。首切片通过**不能**声称交互站点、外部技能或隔离执行已实现。

---

## 2. 依赖与前置（逐条以代码为准）

backlog 记 T22 的父级前置为 **T02、T09、T10、T12**（development_backlog.json:965-970）。

| 前置 | 切片状态 | 本票真正要用到的能力 | 边界（不能顺带声称的部分） |
|---|---|---|---|
| T02 外发策略 | T02-A 已验证；**写作期间又落了续切片 `cf99bc4`** | "发送前先判断目的地"的机制与"本地计数服务 + 断言请求数为 0"的验证手法都已存在，可直接照抄（`tests/source-imports.test.mjs` 的 T02-A 用例、`crates/notebook-core/tests/egress_policy.rs`、`tests/egress-guard.test.mjs`）。`egress.rs` 现在有 `Channel { Chat, Embedding, Speech, Transcription }` 与单一类型化错误码 `egress_blocked`，`check_egress` 是 `request_chat` / `embed` / `synthesize_speech` / 转写的第一条语句（`providers.rs:257,364,496,530`），未识别的策略值**失败关闭**（fail closed） | **它仍不是进程级网络闸门**：判断是在 provider 调用点做的，且该提交自己写明仍绕过策略的出站调用有——provider 发现（`GET {base}/models`、ollama `/api/tags`）、连接测试、以及抓取任意公开网页资料。所以"工具不会联网"必须由工具自身不联网来保证与断言，不能写成"已有策略会自动拦住"。**另一条与本文有关的现状**：`policy.cjs` 早已放行 `GET/PATCH /api/egress-policy`，但渲染层没有任何代码读写它（该提交自述的未闭合项之一）——说明"白名单加了 ≠ 用户可达"，本票的 `GET /api/tools` 同样要有真实调用方或明确标注为暂不接 UI。 |
| T09 版本化作品 | T09-A 已验证 | `artifacts` / `artifact_revisions` / `artifact_evidence`（v18，`artifacts.rs:69-122`），作品可作为分析结果的落点（收据与结果如果要发布成作品，走既有修订机制） | 作品 kind 仅 `report/study_guide/faq`；证据的 `source_version_id` 在 bundle 往返时会被剥掉（`artifacts.rs:1436,1544`）——分析结果若要做成"可携带的作品"，会撞上 T21 的同一组问题。 |
| T10 持久任务与收据 | T10-A 已验证 | `workflow_steps`（`kind ∈ local_deterministic / remote_idempotent / remote_unknown`，含 `input_digest`、`output_json`、`UNIQUE(job_id,step_key,attempt)`，`job_steps.rs:69-85`），`begin_step` / `complete_step` / `find_reusable_output`（`job_steps.rs:224-345`），`reconcile_on_startup`（`job_steps.rs:121`） | `begin_step` 要求所属 job 状态为 `running`（`job_steps.rs:258-263`）；`jobs::Recipe` 枚举**封闭**在 `embed / insight / refresh`（`jobs.rs:102-130`）。想复用这套收据就必须新增 job kind 与 recipe 变体，会牵动任务中心的展示与恢复语义。 |
| T12 科研表格 | T12-A 已验证 | `source_cells(source_id, sheet, coordinate, raw_value, unit, missing, ordinal)`（v20，`store.rs:1136-1150`）、`replace_source_cells`（`store.rs:1162-1190`，**上限 2000 单元格**）、`list_source_cells`（`store.rs:1192-1203`）、`GET /api/sources/{id}/cells`（`api.rs:86,757-760`）；XLSX 单元格抽取与"真正的空单元格"判定（`crates/notebook-doc-import/src/xlsx.rs:197-252`），界面点格子回位已在 T12-A 验收 | `source_cells` 没有行号列、没有列含义、没有表头语义；数值以**原始字符串**保存；`unit` 是文本启发式（见 4.4）；单元格只在导入发布时写入（`source_imports.rs:688-690`）；**bundle 不导出 cells**（`transfer.rs` 无该字段）。 |

**结论：T22-A 的四个硬前置都"有可用的最小能力"**，但它要新造的东西一个都不在前置里：工具注册表、作用域检查、类型化错误、审计收据、以及表格的行/列/单位语义。前置满足**不等于**T12/T10 的父任务 DoD 已关闭（STATE.json `checkpoint.remaining` 明确记 24 个父任务都未关闭）。

还有一条硬约束必须先写清楚：

- **MCP 侧是只读进程，写不了收据。** `mcp.rs` 用 `SQLITE_OPEN_READ_ONLY` 打开数据库并 `PRAGMA query_only=ON`（`mcp.rs:16-20`），现有 6 个工具全是只读查询（`mcp.rs:85-94`）。所以**首切片把分析工具只暴露在 HTTP 面上**（收据可写），MCP 暴露单独决策；若将来要在 MCP 上暴露，就必须先解决"只读进程如何留收据"（例如由宿主写、或另开销路），不能悄悄放宽 `query_only`。

---

## 3. 安全边界

### 3.1 允许（首切片的白名单，逐条都要能被断言）

- **固定算子**：`count` / `sum` / `mean` / `min` / `max` 之一，作用在**调用方显式指定的两列**（分组列、数值列）上。
- **固定参数形状**：笔记本 + 资料（必须仍为该本成员） + 工作表名 + 列字母 + 算子（+ 可选 `expected_unit`）。全部是结构化字段，逐字段做形状校验。
- **只读数据访问**：走既有的只读连接池 `AppState::db_read`（只读打开 + `query_only=ON`，工作树当前位于 `lib.rs:230`），只读 `source_cells`（必要时读 `sources`/`notebook_sources` 做作用域与存在性校验）。现成的例子就是 `GET /api/sources/{id}/cells`（`api.rs:758`）与 `egress::check_egress` 的调用点（`providers.rs:257`），照抄即可。
- **确定性输出**：同一输入必得同一输出（顺序与分组键的排序规则固定），否则"与手算一致"这条验收无法复核。
- **写一条审计收据**：仅此一次写入；不含被读正文。
- **返回类型化错误**：每一种拒绝都有独立的 `code`（4.3）。

### 3.2 明确不允许（写进契约，并由用例反向断言）

- **不接受任意 SQL 文本**：不接收 SQL 片段、表名、`WHERE`/`ORDER BY`/表达式字符串；不拼字符串生成 SQL（列只能是**校验过的列字母**，参数一律绑定）。
- **不接受任何代码/表达式求值**：没有 eval、没有 JS/JSONata/公式解析器；表格里的公式（`xlsx.rs:400` 明确"只读保存值，不读公式元素"）也不被求值。
- **不启动外部执行器**：不调用 `std::process::Command` / `tokio::process` / Node `utilityProcess` / Python / SQLite CLI / 容器。生产 Rust 代码今天在 `crates/**/src` 下**没有任何 `Command::new`**（只有 `crates/notebook-core/tests/mcp_stdio.rs`、`document_extract.rs`、`notebook-gemini-adapter/tests/protocol.rs` 三处测试）；外部进程只由 Electron 主进程启动（core sidecar `core-process.cjs:32`、文档 worker `document-imports.cjs:18`、PDF/Office 的 `utilityProcess.fork(extract.mjs)` `main.cjs:67`）。首切片必须让这条现状保持不变。
- **不发网络请求**：包括模型调用、单位换算查询、遥测。
- **不写用户数据**：不改 `sources` / `chunks` / `source_versions` / `artifacts` / `assets/*`；不改笔记本；不删收据之外的东西。
- **不读原件字节**：不需要打开 `assets/<id>.<ext>`（首切片只用已解析出的 cells）。
- **不接受文档内容决定权限**：工具名、作用域、可选算子都不允许来自资料正文或模型对正文的解读（见 3.3）。

### 3.3 为什么不允许通用 SQL 或任意代码执行

1. **输入不可信。** 工作区文件是用户可携带、可导入、可恢复的（单本 JSON、`.onworkspace` 整库替换，`workspace_backup.rs`）。资料正文里出现 `'; DROP TABLE`、`ATTACH`、`PRAGMA`、超长递归 CTE 之类的内容是**普通的用户内容**，不是攻击者的特殊行为。任何"把文本喂给 SQL/表达式引擎"的设计都必须同时防注入、防 DDL/DML、防 `ATTACH`/扩展加载、防资源耗尽；这四类防线里任何一条漏了，损失都落在用户的本地数据上——而"本地优先 + 可恢复"正是这个产品的核心承诺。
2. **同一个 SQLite 文件里既有用户内容也有应用状态。** `notebook.sqlite3` 里有 `notebooks/sources/chunks/notes/messages`，也有 `jobs`、`workflow_steps`、`job_events`、`providers`、`schema_meta`、凭据相关表。通用 SQL 会把"只读"变成一句需要靠包装来维持的承诺：`query_only` 之外还有 `ATTACH`、`VACUUM INTO`、临时表、触发器、扩展加载等面。固定算子把这些面全部关掉，只剩一条读取路径。
3. **隔离成本是这张票自己承认的风险。** I22 的 impact 就写着"操作系统隔离实现成本"（issue_register.json:640），backlog 的 implementation 也把隔离执行划给"再单独评估"（development_backlog.json:980）。在没有 OS 级隔离的前提下提供"跑代码"，等于把与本进程同等的**数据访问权与网络权**交出去——这与 E22 要求的"非授权网络/文件均不可用"直接冲突。
4. **可复验性。** 本仓库的验收风格要求"统计结果与手算一致""输入/输出可追踪"。固定算子的输出可以被独立复算（给出行 ID 与单位，人工/脚本都能验）；通用 SQL 或代码的输出只能被**信任**，与 T17（论断盲评，冻结金标 + 混淆矩阵）确立的风格相反。
5. **与 T02 的关系必须写清楚。** `cf99bc4` 之后，聊天/嵌入/语音/转写四条 provider 通道有了统一的"目的地判断 + `egress_blocked` 类型化拒绝"，但它是在**调用点**判断的，且该提交自述仍有绕过（provider 发现、连接测试、抓取公开网页）。因此"读资料 + 顺带喊一次模型"在 T22 里默认就是禁止项，而不是"已有策略会拦"；反过来，本票要新增的类型化错误码应当**复用 `egress_blocked` 那种"码 + 指明被保护的对象"的形状**（见 4.3）。

### 3.4 `ScopeGrant` 在单用户本地应用里的落点

T22 的契约字段里有 `ScopeGrant`（development_backlog.json:981），但本应用是单用户、无多租户服务端。首切片里它应该是**每次调用的作用域声明 + 服务端校验**，而不是账户体系：

- 调用方声明 `notebook_id` 与 `source_ids`（或"本本全部资料"）；
- 服务端校验：笔记本存在、资料确实**是**该本成员（`notebook_sources`，与 `citation_resolve.rs:120-128` 同构），否则 `scope_denied`；
- 作用域只能由结构化字段给出，**不能让资料正文或模型输出扩大它**：即使某天允许模型发起工具调用，参数也只能在调用方给定的作用域内被接受，超出即拒绝（这就是"文档中的自然语言不能触发权限扩大"的可测形式）。

---

## 4. 数据与接口影响

### 4.1 工具注册表（建议：代码内静态表，不落库）

放在 backlog 建议的 `crates/notebook-core/src/tool_policy.rs`（development_backlog.json:977）：

```rust
// 建议形状（示意，非实现）
struct ToolManifest { name: &'static str, version: u32, read_only: bool,
                      params: &'static [ParamSpec], aggregates: &'static [&'static str] }
```

关键点：**工具定义必须住在代码里、随二进制版本锁定。** 不能存在数据库里、不能从作品/资料推导、不能被导入的数据影响。理由：如果"有哪些工具"是数据，那么导入一份恶意笔记本就等于注册了一个新工具，3.3 的整条推理会失效，`unsupported_operation` 也不再是稳定边界。

### 4.2 路由（建议）

| 方法 | 路径 | 说明 |
|---|---|---|
| `GET` | `/api/tools` | 列出已注册工具与版本、参数形状、是否只读。无参数、无查询串。 |
| `POST` | `/api/tools/{name}/invoke` | 统一调用入口；`{name}` 必须在注册表中，否则 `unsupported_operation`。body 为固定参数对象。 |

为什么用**统一入口**而不是 `POST /api/analysis/group-summary` 这种单一具名路由：前者让"未注册操作"成为一个**真实可触发**的路径（否则"未注册"只能在单元测试里造），E22 的判据才有可能被真实验证。代价是白名单要按前缀放行——`policy.cjs` 的规则是精确正则（`policy.cjs:8-101`），建议写成 `['POST', '^/api/tools/(?:group_summary)/invoke$']` 这种**显式枚举**，而不是 `/api/tools/.*`，保持"只放行确切路由"的既有纪律。

`policy.cjs` 的既有约束：非 `/api/import` 的 POST 体积上限 32 MB、body 必须是对象（`policy.cjs:125-132`）；带查询串的 GET 会被通用规则拒绝（只有 anchors 有受限白名单，`policy.cjs:105-124`）。因此 `GET /api/tools` 不要带查询串。

### 4.3 类型化错误

现有错误是 `ApiError { status, code: &'static str, message }`，`code` 取值只有 `validation / not_found / provider / internal`（工作树当前位于 `lib.rs:54-103`）。首切片需要新增构造器与错误码——**`egress.rs` 已经给出可照抄的形状**：一个常量 `pub const EGRESS_BLOCKED: &str = "egress_blocked"`，拒绝时指明"保护的是什么"（`Channel::subject()` 会说出"对话内容/资料正文/播客台词/音频"），并且注释明确"调用方可以只按 code 分支，不必匹配面向人的文案"。建议：

| code | 触发 | HTTP |
|---|---|---|
| `unsupported_operation` | 工具名未注册、算子不在注册表内 | 400 |
| `invalid_parameter` | 参数形状/类型/长度不合法（列字母、sheet 名、算子） | 400 |
| `scope_denied` | 资料不是该笔记本成员、或超出声明作用域 | 403（或与既有风格一致的 400，**实现时必须统一并写进契约**） |
| `unit_mismatch` | 同一组内单位不一致，或与 `expected_unit` 不同 | 422 |
| `unparsable_value` | 数值列出现无法按既定语法解析的文本 | 422 |
| `quota_exceeded` | 超出单元格/分组/行数配额（见 4.6） | 429 或 400（同上，需统一） |

"类型化"的最低标准：**调用方能只按 `code` 分支**，不需要读 message 文案；message 面向人，code 面向程序。

### 4.4 表格语义（本票最容易做错的地方，全部是现有数据的真实缺口）

1. **没有行实体。** `source_cells` 是扁平的 `(sheet, coordinate)` 列表，没有行号列（`store.rs:1138-1147`）。"参与计算的行 ID"必须**定义出来**：建议输出 `{"sheet": "...", "row": <十进制行号>}`，行号从坐标后缀解析（坐标形状受 `store::valid_coordinate` 约束：1–3 个大写字母 + 十进制数字、无前导零，`store.rs:1128-1134`），并同时给每个参与单元格的坐标，好让界面继续用 `GET /api/sources/{id}/cells` 做点格子回位（T12-A 已建立的路径）。**不要**把 `Sheet!B2` 这种**单元格**引文（`slides.rs:111` 的既有约定）当成行 ID。
2. **单位是启发式，不是字段语义。** `unit` 由 `measurement_unit`（`xlsx.rs:265-291`）从 raw 文本尾部截取：要求前缀是数字（可带正负号与一个小数点）、后缀非空白、≤32 字符、不以数字开头。因此 `"42 mM"` → `mM` 会成功，而 `"42"`、`"42 mg/mL (n=3)"` 之类会得到 `None` 或截断结果。**聚合必须显式处理单位**：同一组里单位不一致 → `unit_mismatch` 类型化错误，**不能直接把数字加起来**（42 mM + 0.5 M 相加是错的答案，而不是"精度问题"）。
3. **数值解析要重新定义，不要直接复用 `number_prefix`。** 现有的 `slides.rs:57-62` 按**字符集**截断（`[0-9.+-]`），`1.2.3`、`+-` 这类文本会得到"看起来像数字"的字符串。首切片需要一份明确的数值语法 + `unparsable_value` 错误。
4. **"空"有两种。** `missing=true` 表示真正的空单元格（值空 且 无 `<f>` 且 无 `<is>`）；**带公式但没有缓存值的单元格是 `raw=""` 且 `missing=false`**（`xlsx.rs:241-248`）。聚合必须同时定义这两种行的处置与计数，否则"与手算一致"会在含公式的表上直接不成立。
5. **没有表头语义。** 哪些列是分组列、哪一列是数值列，只能由调用方按列字母给出；**不允许**让模型从表头文字猜（这也是 3.3 第 4 条的可复验性要求）。
6. **只有 2000 个单元格。** `replace_source_cells` 超过 2000 直接拒绝导入（`store.rs:1163-1165`）。因此"配额"这条判据要在这个既有上限之内定义（分组数、行数、单元格数），不要设计出永远触发不到的配额。
7. **逻辑删除/重导入会整表替换。** `replace_source_cells` 先 `DELETE` 再插入（`store.rs:1184-1188`），所以行号在重导入后会变。收据里记的是"某个输入摘要下的结果"，重导入后旧收据**不应**被当作当前表的结果（收据要带输入的规范化摘要）。

### 4.5 审计收据（`audit_receipt`）

两个候选，建议**不要**复用 `workflow_steps`：

- 复用 `workflow_steps`（`job_steps.rs:69-85`）需要为每次分析建一个 job（`begin_step` 要求 job `running`，`job_steps.rs:258-263`），而 `Recipe` 是封闭枚举（`jobs.rs:102-130`），且 job 会出现在任务中心列表里（`store::list_jobs` 带 phase/progress/resumable，`store.rs:1082`）。**每次点一下汇总就在任务中心多一条记录**，这不是用户想要的副作用。
- **建议新增一张收据表（v26）**，最小形状：

```sql
CREATE TABLE tool_receipts(
  id TEXT PRIMARY KEY,
  tool TEXT NOT NULL,
  tool_version INTEGER NOT NULL,
  notebook_id TEXT,
  scope_json TEXT NOT NULL,     -- ScopeGrant 的规范化形式（source_ids 已排序）
  input_json TEXT NOT NULL,     -- 规范化参数（不含正文）
  input_sha256 TEXT NOT NULL,
  output_json TEXT NOT NULL,    -- 摘要：分组数、参与行数、单位；必要时可存完整结果
  output_sha256 TEXT NOT NULL,
  status TEXT NOT NULL,         -- ok / rejected
  error_code TEXT,              -- 类型化错误码；被拒绝的调用也留痕
  created_at TEXT NOT NULL
);
```

`status='rejected'` 也要留痕：E22 关心的是"未授权/未注册被拒绝"这件事本身可被审计。v25 是当前链尾（`store.rs:124-126`），**并行 agent 可能已推进新版本，落地前重读迁移链**。

### 4.6 配额与超时（对应 E22 的"超时、配额"）

- 只读 + ≤2000 单元格的计算量本身极小，超时不是主要风险；**真正的风险是"分组键基数爆炸"**（每行一个组）与"重复调用刷收据"。建议配额：`max_groups`、`max_rows_scanned`、以及每分钟调用数上限（或收据条数上限）。
- 超时仍然要定义：结果必须原子返回（要么完整结果 + 收据，要么类型化错误 + 收据），不能出现"收据写了、结果没返回"。

---

## 5. 验收判据

### 5.1 通过

- **夹具**：一张真实 XLSX，含至少 3 行带单位的测量值（例如 `对照组/B2=42 mM`、`对照组/B3=40 mM`、`处理组/B4=3 mM`）、一个**真正的空单元格**、一个**带公式无缓存值**的单元格，以及一行**单位不同的数值**（用来触发 `unit_mismatch`）。导入走既有的文件导入链（T12-A 已验），不新建旁路。
- **金标**：手算结果以固定 JSON 写在测试里（组键、聚合值、单位、参与行、被排除行及原因），逐项比对，不做模糊匹配。
- **命令与回执**：固定 commit + 夹具哈希 + 明确命令 + 各步退出码；收尾跑全量门禁 `cargo test --locked --workspace`、`npm run typecheck`、`npm run test:integration`、`npm run test:desktop`、`npm run test:release`、`env -u ELECTRON_RUN_AS_NODE npm run test:ui`（本机 shell 预设 `ELECTRON_RUN_AS_NODE=1`；`test:release` 是写作期间 `1ca8a48` 刚加进全量门禁的，落地时以当时的清单为准）。只跑本票的测试文件不算验收。
- **桌面可达**：新路由必须在 `policy.cjs` 白名单里，并且有桌面/集成用例真的走过它（T09-A→T18-A 漏白名单、`POST /api/artifacts/{id}/restore` 整轮不可用的教训写在 STATE.json 的 `update_note` 里）。
- **反向断言（本仓库的既有风格）**：临时移除"未注册即拒绝"的守卫后，对应的用例必须变红；临时让单位不一致时直接相加，金标比对应变红。没有反向断言，不算证明了断言在检查真实行为。

### 5.2 不算证明

- **"不启动外部执行器"不能用单元测试证明。** 对纯函数断言"没 spawn"什么也没证明。可接受的证据至少两条并用：(a) **结构断言**——`tool_policy` 相关模块与调用链上不出现 `std::process::Command` / `tokio::process`（比照 `store::scoped_chunks_sql` 那样"直接断言实现事实"的既有做法，STATE.json `t07a_what_changed`）；(b) **运行时断言**——在集成/桌面用例里观察**核心进程的子进程数在调用前后保持 0**（core 由测试宿主启动，可以按 pid 枚举子进程），或用哨兵可执行文件（把伪造的 `sh`/`python` 放到 `PATH` 前面并断言标记文件未被写出）。只有 (a) 不够（编译期之外还有 FFI/依赖）；只有 (b) 也不够（只在被测用例的那条路径上）。
- **"返回 200 且字段齐全"不算算得对。** 必须与手算金标逐项相等；并且要覆盖：单位不一致、无法解析的数值、`missing=true`、`raw=''` 但 `missing=false`。
- **"未注册操作返回 400"不算类型化错误。** 必须断言 `code === 'unsupported_operation'`，且断言这一次调用**没有产生任何副作用**（无收据?——建议拒绝也留痕，那就断言收据 `status='rejected'` 且 `error_code` 正确；无论选哪种，都要断言没有新建 job、没有写 `workflow_steps`、没有落任何输出文件）。
- **"没有拼 SQL"不算证明没有通用 SQL 能力。** 必须真的传恶意/越界输入并断言被拒绝且**没有读取越界数据**：注入 SQL 片段作为列名、`; ATTACH ...` 作为 sheet 名、超长/超深输入、指向其他笔记本的资料 ID，全部必须得到类型化拒绝。
- **"零网络"只用单元测试不算。** 沿用 T02-A 的做法（本地计数服务 + 断言请求数为 0，`tests/source-imports.test.mjs` 的 T02-A 用例）在同一轮里断言模型/外发请求计数为 0。
- **MCP 工具列表里出现了这个工具，不算本票完成**（只读进程写不了收据，见 2 的硬约束）。
- **截图、手工点一遍、或只测新模块**都不算。

### 5.3 明确失败条件（应判为未通过）

- 单位不一致时仍然返回数值（无论是否附警告）。
- 无法解析的数值被静默跳过且不出现在"被排除行"里。
- 未注册操作返回 500、返回空结果或返回 `validation`。
- 任何子进程被创建、任何出站请求发生、任何用户数据被改写。
- "作用域"来自资料正文或模型输出，或超出 `notebook_sources` 成员关系仍能读到数据。
- 计算依赖收据或缓存却无法从输入摘要复算。

---

## 6. 风险与返工点

1. **最大的返工点：把"受限分析"实现成"拼一条 SELECT"。** 一旦出现动态 SQL，3.3 的五条理由全部反向成立，而且白名单列/参数的校验会被"顺手"跳过——它看起来只是个小工具，实际是安全边界。
2. **第二：单位与数值语义含糊。** 用户看到的 `raw` 是 `"42 mM"`，不是数字（`store.rs:1138-1147`）；`unit` 是启发式（`xlsx.rs:265-291`）。任何"先 sum 再说"的实现都会给出错误答案，并且**看起来是对的**。
3. **第三：`missing` 的双重语义**（`xlsx.rs:241-248`）。带公式无缓存值的行会被当成"有值但空"，很容易在分组计数上与手算差一行，然后被误判成夹具问题。
4. **第四：行 ID 的定义漂移。** 若不同接口对"行"给出不同表示（行号 / `Sheet!B2` / 单元格坐标），T12 的点格子回位、本票的"参与计算的行 ID"、以及将来 T14 的引文就会互相不一致。
5. **第五：误把 E22 整条协议当成首切片。** "撤权、超时、配额、非授权网络/文件、关闭预览清资源"是一整套协议，其中"关闭预览清资源"属于 `ArtifactPreview`（G60）。首切片只覆盖只读聚合这几项，**必须在验收里写明未覆盖项**（这也符合 backlog 的"云与移动各有单独上线门槛"式写法）。
6. **第六：`unsupported_operation` 退化成泛化错误。** 如果实现里只有一条具名路由，未注册操作永远不会真实发生，"类型化错误"只会在单测里被造出来——判据就变成了自证。
7. **第七：收据把隐私复制一遍。** `input_json`/`output_json` 里如果存了被读到的正文或整表内容，等于在数据库里又存了一份用户资料；收据只应存摘要与统计。
8. **第八：并行冲突。** 本票必然改 `api.rs`（路由表）、`policy.cjs`（白名单）、可能改 `lib.rs`（`ApiError` 新构造器）。这三处正是当前多张票同时在碰的文件（`crates/notebook-core/src/store.rs`、`api.rs`、`apps/desktop/electron/policy.cjs` 都在 STATE 的 `product_files_changed` 里），此刻开工的合并成本明显高于晚做。

---

## 7. 为什么可以暂缓

**被挡住的是哪些能力**（T22 对应 G38 代码执行与数据分析 / G39 连接应用与权限 / G60 交互站点 / G65 隐私与本地离线）。其中：

- **G38 数据分析**：现状是"只读 MCP server；未查到用户资料上受限代码/数据分析执行器"（05_FEATURE_PARITY_MATRIX.md:52）。首切片要补的只是"受限聚合"这一小步，**不是**任意代码执行。
- **G39 连接应用与权限**：L2，本票完全不碰（外部连接器与逐次授权是另一条链）。
- **G60 交互站点**：L0，本票完全不碰（`ArtifactPreview.tsx` 的隔离上下文属于同票的其他部分）。
- **G65 隐私与本地离线**：L2，T22 只贡献了"工具不联网、不 spawn"这一条局部证据。

**会长期缺失的用户场景（代价）**

- **表格资料在问答链路上只能当文本用。** 用户导入一张实验表后，可以点格子回位（T12-A）、可以做一页幻灯片（T14 已经取第一个带单位的测量值，`slides.rs:106-111`），但**问不出"按组求和的均值是多少、哪几行参与了"**这种最小的问题；模型只能读渲染成文本的表格去"心算"，答案既无行 ID 也无法复算——这恰好是 T17 那套"金标 + 混淆矩阵"想要消掉的形态。
- **"受限执行"这条信任链没有起点。** 将来要做真正的隔离执行（G38 的另一半），必须先有一个可审计的只读工具层：注册表、作用域、收据、类型化拒绝。没有这一层，隔离执行的输入/输出边界就没有承载物。

**为什么"现在"确实可以暂缓**

- **不阻塞 P1 路线。** T23（发行放行）的前置是 T01/T03/T19/T24，T24 只依赖 T01，都不含 T22（development_backlog.json:1008-1013、T24 段落）。T22 是 P3。
- **这是一张"安全边界"票，不是"功能"票。** 它的价值主要在"把不允许的东西写进契约并反向断言"，而不是让用户多一个按钮。这类工作与正在进行的 T19（性能基线）/T20（引用检查器 UX）相比，用户可感知收益更低，而且**必须在没有并行冲突时做**（见 6.8）。
- **前置的价值已被部分兑现。** T12-A 的 `source_cells` 已经在 T14 的幻灯片链路上产生用户可见效果，因此"表格进得来、点得回去"这件事不因暂缓而完全悬空。
- **诚实说明代价**：暂缓意味着"用户资料上的受限数据分析"继续为零，且**将来真做隔离执行时会回头改这一层的接口**（注册表/收据的形状会随着隔离方案变）。降低这段代价的最小动作是：本文件第 3、4 节的两条决定（注册表住在代码里、收据不存正文）如果被主事人认可，就先写进任何一份契约文档，避免将来重新讨论。

---

## 8. 本文件没有证实的部分（诚实清单）

- **没有动态验证任何一条结论**：全部事实来自只读代码阅读；按本次任务约束未运行 cargo/npm/Electron，也未对真实工作区数据库执行查询。
- **没有测过 XLSX 夹具**：`measurement_unit` 的具体行为（例如 `"42 mg/mL (n=3)"`、`"1.2.3"`、全角字符、`"42mM"` 无空格）我是按 `xlsx.rs:265-291` 的代码读出来的，没有实际跑过样例。
- **没有确认 `source_cells` 的既有上限会不会变**：2000 是当前值（`store.rs:1163`），配额设计要在这个上限内，但上限本身可能被别的票调整。
- **没有确定错误码的 HTTP 状态**：`scope_denied` / `quota_exceeded` 该用 403/429 还是与既有风格一致的 400，我给出了选项但没有定论；现有代码里没有 403/429 的先例可对照。
- **没有核对 `ArtifactPreview.tsx` 的任何现状**（该文件是 backlog 建议新增的文件，未确认是否已存在）。
- **没有验证"子进程数为 0"这条断言在现有测试宿主里怎么实现最省事**（例如 Windows 上按父 pid 枚举子进程的可行性）；我只给出了候选手法与其局限。
- **没有估算工期**：文中的 6–14 / 12–29 人日全部引自 backlog 与任务清单，我不做校准。
- **没有确认 T22 是否要与其他票共享 `tool_policy.rs`**（例如 T02 的外发策略、T19 的可观测）：backlog 只给了文件路径，未给模块边界约定。
