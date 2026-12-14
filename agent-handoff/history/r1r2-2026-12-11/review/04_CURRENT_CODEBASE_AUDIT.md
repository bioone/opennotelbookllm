# 04　当前源码与真实调用链

评审日期为 2026-12-07。对象为上传的 `opennotelbookllm-main.zip`，项目自报 0.1.0。ZIP 不含本项目的 Git 元数据；可重认的对象是 [文件哈希和归档清单](evidence/file-inventory.tsv)，不是上游仓库的提交号。下文路径均相对该 ZIP 根目录，行号对应本次内容。运行证据见 [第 18 章](18_REVIEW_COVERAGE_AND_EVIDENCE.md)。

## 工程已经有什么

|层|发布或调用入口|实际职责和接口|
|---|---|---|
|桌面容器|根 `package.json` → `apps/desktop/electron/main.cjs`，`core-process.cjs::CoreProcess.start`|生成每进程令牌，启动 sidecar，经 stdout 读取 ready 端口；在主进程代理带认证 HTTP，preload 把有限操作提供给 renderer。Rust 的 stdin 同时承担父进程生存探针。|
|React 客户端|`apps/desktop/src/main.tsx` → `App.tsx::App`、`api.ts::request`、`live-events.ts`|组件/hooks 维护当前本、来源上下文、资料与笔记选择、会话、观察中的任务和对话草稿。首页、来源、聊天、工作室和 17 个 TSX 文件的索引见附件。普通发布模式走 IPC；仅开发模式允许显式本机 HTTP。|
|服务与 SQLite|`crates/notebook-core/src/main.rs::run_server`、`lib.rs::AppState::open`、`api.rs::router`|随机端口绑定 127.0.0.1，只写连接串行，读连接可复用。启动时升级 SQLite、清理孤立媒体/暂存。HTTP 注册 83 个方法与路径组合、56 个唯一路径；preload 对主进程的 14 个频道另计。注册数不表示每个 API 都可无条件从 UI 访问。|
|知识处理|`store.rs`、`evidence.rs`、`retrieval.rs`、`library_search.rs`、`record_index.rs`、`index_rebuild.rs`|原文、分页、块、笔记、洞见分开管理；能限定 notebook、选定笔记或来源，混合稀疏与稠密排序，保留接收的证据快照。全库搜索和 Ask 走不同于普通聊天的算法。|
|任务和模型|`jobs.rs`、`ask.rs`、`providers.rs` 及 `providers/streaming.rs`|有真实 HTTP 客户端、流解析、模型指纹、凭据快照、任务票据、取消与显式 retry。全局并发信号量默认 2，环境配置接受 1–16；各入口仍须单独检查是否进入限制。|
|其他四个显式 crate|`notebook-doc-import`、`notebook-audio-preprocess`、`notebook-gemini-adapter`、`notebook-subtitles`|Office/EPUB/HTML 转文本；WAV/MP3 解码归一到 16 kHz；Gemini 请求/响应/鉴权格式；VTT/SRT 解析。在 `migration/text-utils/native` 另有由核心引用并进入锁文件的 Rust 路径包。根 manifest 显式列出五个 crate，根锁共六个本地包。|
|模型以外的集成|`main.rs::main` 分支，`mcp.rs::dispatch` 与 `workspace_backup.rs`|`--extract-document`、`--workspace-backup`、`--workspace-unpack`、只读标准输入输出 MCP。后者暴露列本/资料/笔记、搜笔记/资料和读一份资料的六个工具，读已有工作区；没有观察到聊天向外部 MCP 工具发起动作的客户端。|
|打包|`scripts/build.mjs`、`scripts/builder-config.cjs`、`.github/workflows/desktop-build.yml`|先 build Rust release，再 typecheck/Vite，Electron Builder 配置 NSIS、DMG、AppImage。GitHub Actions 所示仅 Windows x64，包含构建、测试、解包版冒烟、二进制哈希与安装器上传。配置内 publish 为 null；安装/卸载、签名及 macOS 公证需另验。|

[完整文件树](evidence/repo-tree.txt) · [HTTP 方法、路由及处理函数](evidence/http-api.tsv) · [IPC 频道清单](evidence/main-ipc.tsv) · [锁定依赖表](evidence/locked-dependencies.tsv)

### 数据库与持久化

`store.rs::initialize` 先设 WAL、外键和 synchronous=FULL，创建基础表，然后按当前 schema 决定是否调用 5–10 段领域迁移。v1 进 v2 字段分支，再执行后续阶段；v3 增洞见，v4 给资料加入笔记本的关系独立 revision，v5 为单资料对话和模型窗口，v6 模板元数据，v7 来源主题/清理，v8 任务配方/状态，v9 导入收据，v10 增笔记/洞见向量及重建。播客基础表和启动时的列兼容检查也适用于当前版本。检验结果为 23 张应用表，排除 SQLite 内部表。

|业务|表及关系|备份/恢复的意义|
|---|---|---|
|资料与组织|`notebooks ↔ notebook_sources ↔ sources → chunks`；`source_insights` 从属于来源|同一份来源可跨本复用。移出当前本与全局删除是两种不同操作，历史内容有快照。|
|研究记录|`notes`、`sessions → messages`、`source_chat_sessions → source_chat_turns`|普通会话与来源会话使用不同的模型输入和引用类型。会话收据可用 request_id 对付断线。|
|模型与作业|`providers`、`transformations`、`jobs`、`source_imports`、`source_import_settings`|任务可有 recipe、phase、result、retry_of；处于 queued/running 的任务在重启后记录 failed 并提示是否可能已调用模型，不会被自动重复收费。|
|索引|`embeddings`、`record_embeddings`、`index_work`|来源块与笔记/洞见分别入索引；模型指纹和记录 revision 参与隔离。改笔记触发旧向量失效。|
|媒体、设置、回收|`speaker_profiles`、`podcast_episodes`、`app_settings`、`schema_meta`、`pending_source_file_cleanup`|原文件、媒体字节及正在导入的暂存文件在文件系统。不要把“数据库放本地”理解为“复制一个 SQL 文件得到完整备份”。|

`transfer.rs::export/import` 是单本 JSON 路径，兼容 v1–v6，含关联摘录、选择性历史。它并不封装所有原始附件或完整工作区。主进程另有整库备份，先检验 idle、暂停核心，在暂存路径解包并交换，保留旧工作区和失败回滚。相关测试真实覆盖了目录交换与回滚函数；平台级故障注入、磁盘耗尽和整库实测仍待验证。[数据库字段与外键](evidence/schema-probe.json)

## 从入口到结果

### 一份论文的 PDF 导入、检索、聊天和点击引用

1. `SourceImports.tsx::ImportWizard` 使用系统文件选择或接收拖放的 File。preload 用 Electron webUtils 提取文件路径，仅把选择票据与文件名交给 React。主进程 `file-imports.cjs::importFiles` 将本地原件存入受管暂存目录，读大小及格式上限，向 Rust 递交带 UUID 的受管文件标识。
2. `source_imports.rs::start/admit` 保存任务和源配方，文件仍处于待抽取。主进程 `schedule/processFile` 串行抽取，向 `/api/source-imports/{id}/file` 领输入并交回结果。PDF 走 Electron utility process 里的 `extract.mjs::extractFile`；Office/字幕走 `document-imports.cjs::extractDocument` 与 Rust 一次性 `document_worker.rs::read_document`。原件仅在文件通路存在，粘贴文本或纯 JSON 还原不保证有原件。
3. PDF.js `getTextContent()` 用 `str` 与 `hasEOL` 拼文本，取真实页码。空文本页或满足“大幅栅格 + 稀少原生文字”条件时交本地 OCR。50 MiB 文件上限，PDF 导入分支另限 1,000 页和 500 万字符。前端文档导入后交给 Rust 的共用 API 允许更高的上限，这两个限制适用的入口不同。OCR 语料与复杂版面质量在本轮未测。
4. `source_imports/files.rs::finish_file/handoff` 检验页码或转录指令，`source_imports.rs` 处理正文、可选模板与向量并原子发布，`store.rs::insert_library_source_with_id` 建 source/chunks/关联。成功创建新来源时安装资产；若数据库发布失败有清理，启动时也会 reconcile。文件路径按解析内容去重的限制见下节。
5. `retrieval.rs::chunk_pages` 在每页内部按最多 1,400 个 Unicode 字符切块，尽量在第 900–1,400 字之间断句，重叠约 180 字；保存全局字符偏移与页号。没有跨页父段落、字框、表格网格或公式对象。索引是可选项，已有解析文本即可做词法搜索。
6. `useNotebookTurn.ts::send` 建/选 session，在专用流式 IPC 上请求 `/api/chat/stream`；Rust `notebook_chat.rs::run` 读取勾选状态和已选笔记，通过 `evidence.rs::chat_evidence` 构造范围戳。全文模式直接送入预算器，检索模式 `api.rs::rank_chunks` 使用稀疏/稠密信息，再取至多 12 个送模候选。该 rank 路径可回退；`retrieval.rs::fuse` 使用 reciprocal-rank fusion。返回时再校验本、会话及范围。
7. `providers.rs::chat_stream` 发实际模型请求。流式预览与最终落库分开，完成后 `evidence.rs::citations` 将存在的编号映射到快照，`store.rs::save_scoped_turn` 事务写一对消息。缺少引文的回答也能保存，目前无法区分“资料不足”的合理无引文与“无依据断言”。
8. `RichMarkdown.tsx` 有行内引文，`App.tsx::onCitation` 据证据类型打开当前资料或独立快照。`SourceDialog` 默认打开分段，滚动到原块；可切到 `PdfViewer`，可用本地 PDF 时定位对应页、缩放；当内容哈希或原件不可用时有降级提示。canvas 渲染没有词块坐标覆层，当前无法点击直接框出原句。源代码证明普通页的核心路径 L3；同版完整 Electron+Rust+模型会话本轮未执行。

### 各操作的完成边界

|用户问题或动作|有实际逻辑的路径|完成边界|
|---|---|---|
|进入某 PDF，问一条结论|单资料会话 → `source_chat/answer.rs::evidence` → `providers::source_chat/chat_stream` → `insert_turn`|与主聊天不同，本分支为原文前缀及部分完整洞见分配字节预算，正文 `source_excerpt` 的 page 为 null。尾部结论可能根本没送入模型；界面能提示截断，不能精准跳到证据那一页。|
|从全库综合多个课题|`LibraryResearch → LibraryAsk` → `ask.rs::start/admit/run` → `library_search::ask_hits/ask_text_hits` → `ask/grounding.rs` → `ask/save.rs`|最多计划五个检索子题，分阶段可选模型，evidence excerpt 至多 800 字符，验证范围和每个结果块的引用集合。生成物能保存到多个本。查询对象为本地已入库资料。没有独立 Web 搜索服务、候选来源审核与自动导入链。|
|搜全部资料|`LibrarySearch.tsx` → `/api/search` → `library_search.rs::search`，`record_index.rs`|按来源/洞见/笔记分组，支持整库或多本、文本或向量及 fallback。大库仍有加载候选和逐向量计算的成本。Ask 的 hybrid 在向量不足 10 时补文本；普通 notebook chat 的 RRF 不可外推到所有搜索。|
|将输出保存为可审计的总结|`api.rs::run_transformation` 构造上下文、解析标签及引用附录并 `create_note`；另有 `App.tsx::answerToNote`、`insights.rs`|模板可见、可运行、能生成可编辑 Markdown。普通笔记正文里的参考附录不等于可查询的 claim→version→block 外键；模板运行与修改后缺少不可变版本、对象级渲染及可定位的再生成依赖。|
|将研究资料变为播客|`PodcastStudio.tsx::submit` → `podcast.rs::create_episode` → `speak_episode/run_speech/generate_speech` → `providers.rs::synthesize_speech` → `notebook:podcast-audio`|有简报、1–3 角色、大纲、短 JSON 台词、TTS、后台收据与播放器。输入是手动简报，至多 6 句，每句最多 180 字。台词解析失败可降级为第一角色读提纲前 180 字；MP3 响应按字节追加，没有逐段版本、台词证据映射或可靠的时码/音频验收。不构成从选定来源自动制播长节目的闭环。|
|导入音频、字幕、YouTube|`source_imports/files.rs:119` → 音频归一 → `providers::transcribe_audio`；字幕 worker；`providers.rs::fetch_web_source`|WAV/MP3 在默认 OpenAI-compatible 或 Gemini 连接转录。VTT/SRT 具有解析入口，随后以带时间前缀的文字入库；YouTube 字幕提取有中/英优先、XML 备选，可降级到说明或网页正文。时间字符串并没有独立、可点击的视频 EvidenceAnchor。|
|分享或迁移|单本 JSON、整库 archive、`scripts/import-upstream.mjs` REST 迁入、只读 MCP|具备离线转移及外部只读工具访问。未见实时多人协作、链接分享 ACL、账号同步或冲突合并。历史 UI 报告使用本地假模型；质量要独立测。|

## 源码最值得处理的差异

|判定|证据及用户影响|修复验证点|
|---|---|---|
|原件身份与提取文本混同|`store.rs:231–244` 以 kind+序列化 pages 哈希查重；`source_imports.rs:640–670` 仅 created 时安装原件，然后清暂存。不同 PDF 的图或附件不同但提取文字/页码相等，逻辑可复用第一份 source，丢失“本次导入的是另一份原件”的身份。|原件字节哈希、解析版本和可共享文本索引分别建模；以两个相同文字不同图的 PDF、相同文件重导、并发导入，以及旧 JSON 无原件为验收。|
|编号属于输入并不能校验论断|`evidence.rs:279–285` 调 `parse_citation_labels`，不是要求至少一个标签的 `citation_labels`。普通聊天及单来源均可无引文发布。`tests/core-integration.test.mjs:91` 的无引文示例是合理拒答；文档对“至少一条”的描述有偏差。|保存明确 answer_kind；将每项事实与支持它的片段绑定，有证据不足状态。分别测试可靠拒答、无引文断言、数字颠倒、引用不相关原文。|
|实际模型窗口不等于本地字符上限|`notebook_chat.rs:92–118` 将两倍配置 token 数钳制为至少 50,000 字符，历史另预留最多 20,000 字符，问题还有独立上限。4K 小模型与中文材料的请求可能超实际窗口。单资料路径另按 UTF-8 byte 保守预算。|以可配置上下限和真实 tokenizer/保守估算联合核算全部消息，预留输出；用小窗口本地协议服务检验上界、截断提示及尾段命中。|
|PDF 阅读及版本退化需显式区分|`App.tsx:863–886`、`PdfViewer.tsx:55–73,124–130`。点击普通聊天引用先见快照与片段，再手动切原页；加载资产时的 IPC 失败可被显示为“缺原件”，canvas 绘制的 catch 也吞下真实失败与取消。|将 missing / read-error / render-error / cancelled 分开。版本命中进入原页与片段锚；历史快照无原件时能看到来源状态。|
|引用能力在入口间不一致|`source_chat/answer.rs:113–175` 保留前缀、page=null；`ask/grounding.rs` 剪 excerpt；`api.rs::run_transformation` 生成 Markdown。单独把普通问答的片段跳转做好，不能自动让其它输出可核验。|共享 EvidenceRef，保留每条证据输入快照；相同问题分别从单文档、普通 Chat、Ask、模板报告发起并逐条跳原文。|
|文档及测试溯源过时|`README.md` 声称无原 PDF 画布、三协议；源码有 PdfViewer、四种协议（含 Gemini）。源码清单 95 个条目有 42 条哈希与包不符。|将构建和测试导出工件绑定精确源码 SHA、平台及 lockfile；生成版本化能力页。不能从清单错配推断代码被恶意改动。|

普通 Chat 有范围校验、哈希快照及提交前再检查；Job 有 scoped tickets、显式 retry、幂等收据及启动恢复。演进时最容易损坏的恰是这些已有语义。每次引入新的读模型、索引或媒体流水线，都需复跑“删除、解绑、改笔记、改模型、执行中取消、断线后刷新”这六类旧行为。
