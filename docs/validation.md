# 验证记录（更新至主线 SQLite v26 · 2026-12-08）

> **2026-12-09 补注：下表的计数已落后于代码，只应作为当时的原始记录阅读。**
> 迁移链此后已推进到 v40（v40 随 G19 电子书章节加入），逐版归属见 [架构与迁移](architecture-and-migration.md) 的版本表。`npm run test:integration` 现列出 46 个测试文件，`npm run test:ui` 现依次运行 19 个界面场景脚本，`npm run test:guards` 另检查接口白名单、核心新鲜度和测试是否都被门禁运行（`tests/gate-coverage.test.mjs`）。12 月 9 日各主流程的逐项证据在 `test-output/gate-20261209-*/`，汇总见 [项目复审](../OPEN-NOTEBOOK-PROJECT-REVIEW-2026-12-09.md)。2026-12-09 17:55 对当时的工作树完整执行了一次上述命令，各项退出码见 `test-output/gate-20261209-full/summary.json`。

固定上游：`lfnovo/open-notebook@ef2ef536f0a22af363c03429333af699f0e643ca`。以下汇总了初始 Linux x64 基线及当前 Windows x64 主线（含文档导入、全库搜索/索引重建、Ask、流式问答、退出锁释放与音频/字幕底层 crate）实测结果；版本号不能代替真实模型回答质量或目标平台安装签名认证。

**本页的边界：** 下表的命令、计数和结论是当时运行的原始记录。本次修订只更新了 schema 版本号并补上 v11–v26 的来源说明，**没有重新执行表中任何一行命令，也没有复跑新增切片的测试**。迁移链当前已到 v26，对应的逐票运行记录在 [`agent-handoff/STATE.json`](../agent-handoff/STATE.json) 的 `runs` 段；那一份记录同样不是本页复验的结果。

| 范围 | 已执行的验证 | 结果与边界 |
|---|---|---|
| Rust 工作区 | `cargo test --workspace` | 全部工作区 crate（`open-notebook-core`、`notebook-doc-import`、`notebook-audio-preprocess`、`notebook-subtitles` 及 `open-notebook-text-utils`）测试全部通过。迁移相关用例覆盖的是几个旧库起点：v1、v2、v5、v10→v11，而不是一条从 v1 走到 v25 的连续升级用例。中文检索、Office/EPUB/HTML 提取、WAV/MP3 重采样、VTT/SRT 去重解析与流式超时边界仍在其内。 |
| 上游行为对照 | Rust Anything 5.1.1 的 record/build/diff/gate | `text_utils.py` 五个导出函数在约定输入类型内 942/942 对齐，gate 通过；最终保存的 gate 含 57 个新输入、200 个扰动输入。Python 可执行行命中 50/51。没有全应用等价性或端到端加速认证。见 `../migration/text-utils/evidence/gate.json`。 |
| 桌面边界、文件解析与核心关闭 | `npm run test:desktop` | 14 项通过（Windows x64）。覆盖受限 IPC、流式专用通道、可信主窗口、凭据加密、双页中英文 PDF 提取以及强制终止时等待 Rust 进程释放 SQLite 句柄（`core-process.test.mjs`）。 |
| Rust HTTP 完整工作流 | `npm run test:integration` | 9 个场景通过；Node 另计外层测试，汇总显示 10。实际启动 Rust 二进制及 SQLite，使用本地 OpenAI 兼容测试 HTTP 服务验证消息、引用、向量、回滚、备份、共享资料与重启。未发送私有数据或使用付费密钥。 |
| 上游数据迁移 | `npm run test:migration` | 2 项集成测试通过：对照上游 API 的本地测试端（含 101 份来源的跨页读取、认证、缺正文或计数不一致时不生成部分备份），真实 Rust 核心生成文件，再由另一个 Rust 核心恢复。没有连接用户的在线实例，也没有用真实上游服务做全版本兼容认证。 |
| React 生产构建 | `npm run build:web` | TypeScript 检查及 Vite production build 成功。 |
| 桌面交互 | `npm run test:ui` | 8 个场景通过，原始结果见 `evidence/ui-validation.json`。实际 Electron、preload、React、Rust、SQLite、文档提取子进程；覆盖创建笔记本、文字和本地文件导入、问答、引用、保存笔记、检索和布局。测试提供本地固定模型响应；原生文件选择器返回测试文件。 |
| 发布构建 | `cargo build --release --locked -p open-notebook-core`；`npx electron-builder --dir --config scripts/builder-config.cjs --publish never` | Linux x64 release 和 unpacked 桌面目录构建成功；确认 ASAR 内的 React、preload、PDF 组件和打包目录内的 Rust 二进制齐全。这不是 Windows/macOS 安装器验证。 |
| 核心生命周期 | 启动真实子进程并收到 ready 后认证访问 health，再关闭父进程 stdin 或发送 SIGTERM | 两条路径正常关闭、退出码为 0。源码 / CLI 启动时要保持 stdin 打开。 |

## v11–v26 迁移与切片的记录来源

上表写于 schema 到 v10 的阶段。迁移链此后推进到 v26，每一步的归属如下（`crates/notebook-core/src/store.rs` 的 `initialize` 逐条判断 `if version < N`）：

| 版本 | 迁移 | 归属票 |
|---|---|---|
| 11–16 | `migrate_identity_key`、`migrate_note_origins`、`migrate_web_provenance`、`migrate_source_versions`、`migrate_media_kind`、`migrate_page_geometry` | T03-A 原件身份、T08-A 笔记来源、T03-B 网页出处、T03-C 不可变资料版本、T05-A 媒体来源、T04-A 页内锚点 |
| 17 | `job_steps::migrate` | T10-A 持久任务步骤收据 |
| 18 | `artifacts::migrate` | T09-A 版本化作品 |
| 19 | `research_candidates::migrate` | T11-A 研究候选审阅 |
| 20 | `store::migrate_source_cells` | T12-A 表格单元格 |
| 21 | `podcast::migrate_lines` | T13-A 播客逐句台词 |
| 22 | `slides::migrate` | T14-A 幻灯片 |
| 23 | `video::migrate` | T15-A 分场视频 |
| 24 | `learning::migrate` | T16-A 闪卡与学习进度 |
| 25 | `podcast_playback::migrate` | T18-A 播客播放插话恢复 |
| 26 | `store::migrate_doc_blocks` | T04-B 文档块与阅读顺序（按已有几何回填） |

这些步骤的逐票运行记录（命令、平台、退出码、断言原文）保存在 [`agent-handoff/STATE.json`](../agent-handoff/STATE.json) 的 `runs` 段，对应的检查文件是 `tests/job-steps.test.mjs`、`tests/artifacts.test.mjs`、`tests/research.test.mjs`、`tests/spreadsheet.test.mjs`、`tests/podcast.test.mjs`、`tests/slides.test.mjs`、`tests/video.test.mjs`、`tests/learning.test.mjs`、`tests/podcast-playback.test.mjs` 与 `tests/eval/score-claims.test.mjs`。本页**没有**重新执行这些命令，因此这里只把它们列为记录来源，不重复其结论。

需要同时记住这些记录各自**没有**证明什么：T15-A 的断言只覆盖“按盒子可解码、时长与字幕对应、只重建改动的那一场”，该产物没有画面和音轨，任何真实播放器都放不了；T11-A 的候选当时来自请求携带的录制载荷、不含任何网络检索，该缺口已由 T11-B 补上（真实 MediaWiki 检索、受外发策略约束、`local_only` 下零请求），但端点是百科语料、只取导言、每次运行只发一次检索，相关性未评估；T17-A/T17-B 的金标已扩到 45 条（支持/相反/信息不足各 15 条、34 类推理、13 个学科，全为合成语料），但标注只有一位 AI agent 的语义遍加一遍确定性机器清单遍：人工盲评一致性未测，报告里的 `kappa` 0.967 是机器遍间一致率，不证明标签正确；它仍不是发布级论断支持门禁；T02-A 的外发策略最初只守住音频转写一处，该缺口已由后续切片补齐：现在是**五条内容通道**（对话、embedding、语音合成、转写、检索关键词）先判后发，拒绝为类型化 `egress_blocked`；地址类请求按构造豁免（连接测试、模型发现、用户点名的公网网页，应用自选的地址以 `fetch_not_user_named` 拒绝），核心 HTTP 客户端禁用代理，因此环境里的 `HTTP_PROXY` 无法把资料内容路由到策略未检查的目的地（`tests/egress-proxy.test.mjs` 用计数代理断言其为 0，并做过反向验证）。桌面端已有这个开关（T02-C），被拒时提示可直达该设置。这些切片都只是对应父任务的第一个可验收切片。

**T06 上下文预算与长文路由（E06）** 另记一条，它是第一个**按整条协议在本机跑完并留下回执**的父任务线：`agent-handoff/verification/e06/receipt.json`（`schema: 2`，五个契约字段齐备，`verdict: passed`）由 `scripts/e06-acceptance.mjs` 一次生成，含四个记录在案的命令——`tests/context-acceptance.test.mjs` 的用例矩阵（4K/8K/16K × 中英 × 答案置末页、答案置首页、六轮长历史、整篇装得下的完整用例、超长提问在任何外发前被拒）、真实 Electron 的读数断言 `tests/ui-context-coverage.mjs`，以及同一条末页夹具在 `6be06bc` **之前**（源码修订 `dd3312a`，另建二进制）与之后的两次对比。两处关键点：**“没有超预算请求”由收到请求的一端证明**——`tests/budget-fixture.mjs` 是假端点，它在收到请求时按规划器同一口径（UTF-8 字节，1 字节按 1 token，另加逐消息框架）复算，超预算就回 413 并记一次拒收；同一端点被故意调小预算做反向验证，必须拒收一次，否则前面的零拒收不算数。**对比是真的换过结论**：同一问题、同一夹具，`dd3312a` 的二进制约 5,631 字节的请求里排进来的是中段页面（具体是哪几页在重复运行之间会漂，回执因此只钉稳定量），末页从未送入，模型如实回答“本次证据中没有停机校验码的记录”、引用条数为 0；当前二进制送入 5,907 字节、末页在列并被引用为第 14 页，`coverage.mode = ranked_with_tail`、`tail_covered = true`、覆盖 5/14 节（`agent-handoff/verification/e06/comparison/before.json` 与 `after.json`，两个二进制的 sha256 也记在回执里）。

这条线**没有**证明什么，逐条写明：预算是 **UTF-8 字节估算**（`crates/notebook-core/src/context_plan.rs` 自述 `utf8-bytes-estimate`，`exact: false`），**不是任何供应商 tokenizer 的精确 token 数**，所以回执里只写“按字节估算口径不超预算”，不写“保证不超预算”；最紧的一个通过用例只有约 10 字节估算余量（16K 中文那例），余量同样是估算；全部用例走假端点，`real_provider.used` 是探针实测的 `false`（32 次连接全部回环），因此**没有**关于真实模型、回答质量或真实限额漂移的结论；注入探针只看得到 Node 侧套接字，Rust 核心自己的出网连接不在其视野内；**桌面端显示的是当轮实测的已读章节，`context_plan` 没有随回答落库（需要给 `messages` 加列，属未做），所以重开会话或重启应用后同一条回答看不到覆盖章节**——这不是缺陷被藏起来，而是这条交付明确写下的边界，`tests/ui-context-coverage.mjs` 专门断言了“重启后不显示”；比较用的旧二进制是**另外编译**的，两次运行不在同一时刻；T06 的 `depends_on` 是 T01，而 **T01 尚未关闭**，回执只记录 T01-B 的收据契约（五字段 + CI 步骤）已落地，不声称 T01 已完成；所有命令只在 Windows x64 上跑过。

## 验证环境差异

Linux 环境没有图形显示器且禁止 Unix domain socket。为运行自动化测试，**仅在测试 harness** 替换了 OS 单实例锁、保持窗口隐藏，并在 headless 环境禁用 GPU；生产入口保留真实单实例锁、窗口显示和进程隔离。测试通过包含真实组件的交互，而不是证明 Windows 安装器、macOS 签名或系统对话框在真机通过。

导入 PDF 的验证是将原生 PDF 文本层转换成有页码的证据；这条文本层路径不经过 OCR，也不做图片理解和版面重排（扫描件的 OCR 是另一条独立路径）。引用校验确保编号合法、证据真实存在，并不自动证明回答在语义上正确。没有测量跨模型回答质量、召回率、百万文档性能或上游全功能等价。四个模型适配器（OpenAI 兼容、Anthropic、Google Gemini、Ollama）均已实现，未用生产账号或真实外部模型对其进行质量认证；音频转写只在默认连接上执行，且默认受“仅本机”外发策略限制。

## 复验

使用 README 指定的环境与依赖。`npm run test:integration`、`npm run test:ui` 默认启动 `target/debug/open-notebook-core`（Windows 为 `.exe`）；先 `cargo build -p open-notebook-core`，或用绝对路径 `ON_CORE_BIN` 指定 release 二进制。UI 验证前执行 `npm run build:web`。如需测试官方 CLI gate，按 `migration/text-utils/README.md` 复验。上游 REST 迁移 CLI 的转换范围与测试入口见 `import-from-open-notebook.md`。上表与 `agent-handoff/STATE.json` 的切片记录按各自写明的命令单独复验；本页不代表它们之间存在一次统一的端到端复跑。
