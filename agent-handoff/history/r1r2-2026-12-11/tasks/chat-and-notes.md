# 首轮实施卡 · 小窗口聊天预算与可核查的笔记引用

建议拆成三个可独立验收的改动。T06-A 与 T08-A 可并行，两者可在各自独立分支完成；T08-B 只依赖 T08-A。安装/测试使用仓库支持的 Node ≥22.16 和 Rust 工作区。下列新增接口、字段、文件和测试均为本次实施约定。命令在仓库根目录运行，运行凭证由实现者实际生成。

## T06-A · 4K 模型发出的整轮请求符合配置，并保留证据编号

**入口**　`App.tsx::sendMessage` → `useNotebookTurn.ts::send` → `POST /api/chat/stream`；缓冲入口 `POST /api/chat` 同走 `crates/notebook-core/src/notebook_chat.rs::run`。当前 91–95 行把配置 token 数乘 2 后再以 50,000 **字符作为下限**；97–125 行另加最多 20,000 字符历史及当前问题。缓冲/流式在 142–146 行分别用无输出上限的 `chat` / `chat_stream(..., None, ...)`。更改这两处才能从正常桌面入口触达。单资料问答已有不同的字节预算策略，见 `source_chat/answer.rs::Budget::for_provider`。

**输入和输出**

- 延用 `source_chat_context_tokens`（设置 UI 与后端已接受 2048–1,048,576），避免首卡新增持久字段。未配置采用已显示的默认值 Ollama 4096、其他 8192。预留 `min(window / 4, 8192)` 个输出 token；最终按相同限额传给两种 API。输出一份轻量 `ContextPlan`，含所用编码计量策略、窗口、输出余量、已选择的 chunk IDs/顺序、纳入/省略历史对数和省略原因。普通响应或流终态可附加 plan 的数量摘要；不把文献正文写到日志。
- 在 `notebook_chat.rs` 内或小型 `context_plan.rs` 实现纯规划函数；已有 provider snapshot、最终 `SYSTEM`、问题、带 `ScopeStamp` 的历史、经筛选或排序的证据为输入。复用 `retrieval.rs::context_with_budget` 的证据序号、实体类型和定界表示，可抽取单块格式化；把实际头部、角色、分隔、问题及对话计入。能精确计数时注明 tokenizer；无准确 tokenizer 时采用单资料实现已有的保守 UTF-8 字节估算，另加逐消息框架开销，报告为估算。资源上限与模型窗口分别核算。
- 保留用户明确选的全文模式：删除旧历史仍装不下全部证据时，返回可理解的预算错误，给出使用检索模式/缩小范围的操作；不能悄悄截取前几块却显示“全文”。检索模式从已排好序的候选按预算取完整块，所有引用只能指向实际发送的那组；塞不进任何一块时提示缩小请求或增大窗口。不拆历史的问答对；`scope.allows`、剥离历史编号、发前/落库前范围复核及断流取消都保留。若需照顾长问题，先裁旧历史，再判断必需消息和最小证据能否容纳，不能把用户问题截掉后代答。
- 复用 `providers.rs::source_chat` 的有上限缓冲请求或为它起通用名称并保留单资料调用，流式调用已有 `chat_stream(..., Some(output_budget), ...)`。确认 OpenAI 官方及兼容端、Gemini、Anthropic、Ollama 分别用现有适配器写正确字段。由于 `api.rs::rank_chunks` 可能先调用 embedding，预算不足声明“零生成调用”须按实际 endpoint 核对；可提前诊断的超长问题应在排序/任何外发之前失败。API 传输错误不自动重发，不插入半轮。

**真实测试与 DoD**　扩展 `tests/streaming.test.mjs` 和 `tests/note-evidence.test.mjs`，用 `tests/fixtures.mjs::mockProvider` 检查实际收到的消息及输出字段。为 4096 与 8192 分别跑中文、英文、长历史、全文超窗、检索可容纳部分、全空、首尾来源和停流。2048 下极长问题应在发送前说明；返回的 [n] 必须对应已送证据。现有 “201 个笔记引文 v2 往返” 测试刻意验证较大的上下文，给它的 provider **显式设置足够大的窗口**，继续断言 201 个引用均往返，不删除该断言；检查现有长窗测试并按它们的原始意图设置模型。缓存/流式在同输入下应接收同一证据与预算，新窗口策略不改变旧数据库/备份格式。下列命令成功并附短的中英请求计量例后完成：

```bash
cargo test --workspace
cargo build -p open-notebook-core
node --test tests/note-evidence.test.mjs tests/streaming.test.mjs tests/source-chat.test.mjs tests/core-integration.test.mjs
npm run typecheck
```

**此卡完成后的产品结果**　小窗口模型可以从正常 Notebook 流式界面做受控检索；无法装下全文时用户可决定改用检索。单资料自动找回末章、多篇分层综述、按 claim 语义评分仍是后续工作。回滚仅恢复旧规划与 provider 调用；不涉及数据降级。

## T08-A · 从已提交的回答保存不可变引用快照，重开和迁移后仍可查看

**入口与当前缺口**　`apps/desktop/src/App.tsx:460 answerToNote` 把 `message.citations` 转成文本附录；`NoteDialog::submit` 只交 title、content、kind；`api.rs::create_note/update_note`、`store.rs::create_note/note_row` 以及 React `Note` 没有来源关系。原消息在 `messages.citations` 保留来源、笔记或洞见的真实快照。此卡先交付“能重看当时真正引的内容”，无需等 PDF 几何或完整来源版本系统。

**存储与 API**

1. 使用下一个可用的单一 SQLite 迁移编号（上传包当前 v10）。新增 `note_origins(note_id PK/FK notes ON DELETE CASCADE, origin_message_id nullable, original_answer, body_hash, snapshots_json, save_request_id UNIQUE)` 或等价结构。保留原来可编辑的 `notes.content`，不要因删除原聊天而级联删除已明确保存的笔记；`origin_message_id` 删除可置空。过量字段按消息已有上限校验。已有笔记不填 origin，不从 [1] 或文本相似度重造快照。
2. 新增 `POST /api/notebooks/{nid}/messages/{mid}/save-as-note`（body 含 title、可选编辑正文、单次用户保存的 request_id）。同一客户端保存重试复用相同 request_id；用户明确再次另存用新 ID。服务端通过 messages → sessions 查回已提交的 assistant 消息、所属 notebook 及已持久化的 citations，拒绝 user/uncommitted/跨本消息；调用端不可自带/覆盖“原始证据”。在同一事务里写 note、原始答案和三种快照、更新时间以及回执；重复键仅用于相同目标与请求，复用键但输入不同应返回冲突。失败不遗留空笔记。note detail 返回 provenance；工作区列表只带 has_origin 等轻量字段，打开需按 note ID 读取详情，避免列表拉取所有片段。
3. 快照只描述**原回答当时附上的证据**。对照原答 hash 与当前笔记正文。原答完全一致可给原文 [n] 绑定快照；初次保存时编辑过或再次改正文，保留“原回答及引用”单独只读视图，不在改写的事实下挂旧引。仅改标题不必失去原文关联。纯手写笔记沿用旧 `POST /api/notes`；原回答无引文时如实显示。检查 schema 初始化、`source-library.test.mjs`、`library-index.test.mjs` 及其他构造旧库的 fixtures，让原有 v6/v9 迁移回归同时覆盖新增版本。备份升级前保留原库，不能靠旧二进制读更高版本。
4. 单本 JSON 与 SQLite schema 版本单独管理。`transfer.rs::export_notebook/import_notebook` 当前导出 notes，消息在笔记之后恢复并重建 ID，单本格式目前 v1–6。只有含新 origin 才按需升级 bundle 版本；原有 v2 的大量引用往返仍保持 v2。新格式附原答及按类型校验的快照；ID 通过本次 import 的映射重写，无法映射时保留只读快照。不得保留来自前一个工作区的裸 ID 去本机搜索“同名”资料。可把新 origin 作为延迟阶段，在所有合法 note、message、source、insight ID 映射完成后同事务插入。独立验证 label 唯一、content_hash 与内容匹配、大小与类型；坏包整体回滚。工作区包依赖 `workspace_backup.rs::validate_staged_database` 和 `store::initialize`，另做真实往返。
5. `apps/desktop/electron/policy.cjs::validateRequest` 只新增上述确切 POST 路由，`types.ts`、`App.tsx::answerToNote/renderNote/NoteDialog` 与搜索入口同时消费结构化数据。保留已有保存前编辑/取消交互。展示来源、页码、原文片段、生成时状态；本卡点击只开快照。内联渲染复用现有 Markdown/Citation 组件，正文中的代码块、旧内容里的字面 [1] 不能自行产生新证据。

**测试与验收**　给 `tests/note-evidence.test.mjs` 增加初始导入→A/B 有三个类型引用的已提交回答→保存→重新读笔记→删原消息/会话后仍能核对已保存的原答与快照。覆盖双击、并发重试、改字再保存、只改标题、无引文、旧普通笔记、原本与导入本 ID 不同、v1–6、snapshot-only、篡改 hash、事务回滚。单独验证旧备份内只有文本的笔记显示历史文本，不能点击成 live；将当前流程允许用户阅读的历史快照与明确的隐私清除操作分别测试。UI 用 `tests/ui-workspace.mjs` 所在现有桌面测试流程增加第一次保存、重启和从全库搜索打开笔记的断言；新路由进 `tests/desktop.test.mjs` 的白名单测试。

```bash
cargo build -p open-notebook-core
node --test tests/note-evidence.test.mjs tests/library-index.test.mjs tests/source-library.test.mjs tests/desktop.test.mjs
npm run typecheck
npm run test:ui
```

**DoD**　桌面点击一条已保存笔记的 [n]，出现与原消息逐字一致、可对 hash 的证据。更改一个事实后，“当前编辑稿”与“原回答的引用”分开。单本交换和工作区恢复后保留语义；转移旧数据未被推定为实时可访问的原件。此卡独立可发布；若迁移回退，恢复升级前备份。

## T08-B · 核对身份和范围后才允许“打开当前原文”

**前置**　T08-A 可读快照；精确跳原 PDF/框仅在对应原件、版本和定位信息实际存在时开放。T03 完成前允许交付“匹配当前提取文本”层级；无法证明原件身份的旧资料不标“原版 PDF 已核对”。T04 提供真实坐标后才逐步开放页内精确高亮。

- 增加 Rust 范围受限的 `GET /api/notebooks/{nid}/notes/{noteId}/citations/{label}/resolve`。服务端核对本、笔记、原答和 label 所属关系，再验证来源仍在该笔记本、本次 membership generation/版本可匹配（如有）、chunk_id、content_hash、原文及可用 locator。区分 `snapshot_only`、`current_text_match`、`verified_original`，不可见或按用户策略已清除的材料返回不可访问状态。切勿仅凭源 ID 存在、同名、文本前缀或相同页码宣布旧 PDF 已验证。旧 note/insight 引文按相应 revision/hash 核验；删后重建或解绑后重新关联的历史不能自动升级。没有凸显当时 membership/version 的证据就保持 snapshot，或把另开当前资源明确标作新视图。
- React 从笔记自身的 notebookId 发 resolve；`App.tsx::onCitation/SourceDialog/NoteCitationDialog/InsightCitationDialog` 中的当前活动本、笔记 ID 存在、洞见 GET 成功都不足以替代这次核对。快照立即可看，只有验证成功才给“去当前段落/打开已核实原件”按钮；异步响应回到其他笔记时丢弃。后端/前端都拒绝裸路径；白名单只加确定的 GET。再次打开时可重新解析，避免在 UI 缓存中延续已经失效的状态。
- 用同一正文不同图像的 PDF、改内容不改标题、移除/重新挂接、旧 JSON import 改 ID、当前笔记来自另一个 Notebook、有洞见 ID 但内容已改、已移除/明确清除材料等场景追加测试。原件和 locator 齐全的正例验证点击页与片段；文本匹配但原件哈希未知的样例只允许看当前文本；旧的截图和 stub 不能替代这些断言。复用卡 A 的回归命令并增加 `node --test tests/source-insights.test.mjs tests/core-integration.test.mjs`。

**DoD**　每个可见“打开当前”按钮有可重放的服务端身份核验。移动、改版、删除或另库恢复最坏退回诚实快照或按策略不可见，界面仍可正常关闭和继续阅读。原文可定位、声明所引是否真的支持结论应分开验收；本卡交付定位契约，不给历史文字猜测新论断。
