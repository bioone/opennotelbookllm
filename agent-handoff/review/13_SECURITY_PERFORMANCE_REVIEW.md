# 13　安全边界、性能证据与发布条件

本章的“观察”针对上传的 0.1.0 源码，源码及外部官方资料核实于 2026-12-07。SQLite 查询尺寸试验有实际读数。Electron 隔离、真实密钥库、全离线流量、用户机器上的 GPU/长任务性能及安装包签名尚未做三端运行验证。安全部分为防守性代码审阅。

## 哪些数据离开设备

| 工作模式 | 用户实际得到什么 | 在这个产品中怎样验证 |
|---|---|---|
| Local-first | Notebook、正文、笔记、工作区 SQLite 和原件/产物目录主要在本机。持久化位置与模型推理位置可分别选。 | 在 `main.cjs:31` 追踪 dataDir，`lib.rs:121` 追踪 DB 和资产目录。新建、编辑、重启后核对文件及记录。 |
| Hybrid | Chat、embedding、转换或语音使用云 provider 时，选中证据、问题、笔记、派生脚本等会按对应功能送至配置的服务。网页导入会访问外部 URL。设置页有隐私提醒，恢复笔记本后重建索引也有发送提示。 | `apps/desktop/src/App.tsx:434,826`、`notebook_chat.rs`、`providers.rs`、`podcast.rs:472`。在任务提交页显示目标 host、资料种类、数量与本地/云标识，记录本轮实际 provider 并在导出/历史中可查。 |
| Fully offline | 仅使用已安装应用、已随包或预先装好的 OCR/模型资源与回环模型端点，离线仍能完成指定用例。未接入本地 TTS 或没有模型时，应明确哪些步骤不可用。 | 预建本地模型，阻断所有非回环出站，验证 PDF 导入/OCR、全文检索、问答、引用点击与重启；记录每项结果。另测“离线模式误选云模型/外部 URL”在派发前可理解地失败。本次未实测整条链。 |

**实际差距。** `providers.rs::validate_base_url`（L11）允许任意 host 的 HTTP/HTTPS。当前能通过 HTTP 接本机 Ollama，也能配置未加密的远程服务。非回环 endpoint 若使用 HTTP，模型输入和认证信息缺少 TLS 传输保护。这是配置可导致的问题，本次没有观察到实际泄露。建议保留回环 HTTP，对远程默认要求 HTTPS，并为确有需求的企业内网自托管提供显式策略和界面提示。现有凭据按 kind 和规范化 base URL 绑定，应保留此约束。离线偏好须在 Rust 的最终派发点执行，涵盖聊天、检索嵌入、图像/音频和未来研究工具；仅前端隐藏按钮不足以证明零出站。

## 本地攻击面与现有保护

| 边界 | 源码观察 | 修复、强化与验收 |
|---|---|---|
| Renderer → Main | `electron/main.cjs:277` 已启用 sandbox/contextIsolation/webSecurity 并禁用 Node；WebView 附着、非预期导航和页面权限被拦截。自定义 notebook 协议检查 realpath、文件类型和尺寸，响应 CSP 禁止 connect/frame/object。仅特定 http(s) 链接交给系统浏览器。 | 保留生产和开发 origin 的区分。对发布版实际记录 webPreferences、协议头、外链系统处理结果、渲染器权限拒绝与无任意文件访问结果。[Electron 安全建议](https://www.electronjs.org/docs/latest/tutorial/security) |
| Preload → 业务 API | `preload.cjs` 使用 freeze 的 contextBridge，含 request 和 open/read/closeStream；主进程 `register` 先检查 sender、主 frame 和页面，`policy.cjs:47,75,86` 按 method/path 放行，限制 body、query 和来源类型。导入 JSON 有较高的专门限额。 | 一张 TS/Rust 生成契约同步 IPC、API、类型和大小限制；新增特殊写操作按命名能力公开，普通资源操作可沿用校验后的通道。逐条对照正常业务是否可达、未定义方法是否拒绝、旧客户端能否获得结构化错误。 |
| Main → Rust | `core-process.cjs:11,32,75` 生成 32 随机字节作为令牌，进程 ready 协议只携端口；`main.rs:47` 绑定回环随机端口，`api.rs::authenticate` 验证请求，父进程 stdin 关闭会触发退出。没有必要为此更换协议。 | 进程启动 env 目前复制 process.env；按运行需要列出可继承变量，独立配置代理/证书。用虚拟凭据检查 stderr、存档、诊断包和历史。保留断开后结束流与回收子进程的行为。 |
| 密钥保管 | `key-vault.cjs::init/get/set/persist` 按 OS 能力保护本地 key，Linux 明确检查可信 secret-store backend，无法保护时以内存保存；保存临时文件后原子重命名。Rust `ProviderCredential::for_endpoint` 检查 endpoint；UI 不需要已有 key 即可修改常规配置。 | Windows、macOS、支持密钥环及无密钥环 Linux 分别测保存、重启、换 host、跨机恢复。跨设备备份里的 OS 加密材料未必可解，提供重新填写流程；迁移解密的明文只作为用户明确发起动作的临时结果。[safeStorage 平台行为](https://www.electronjs.org/docs/latest/api/safe-storage) |
| 文件与外部命令 | `file-imports.cjs::acceptFiles/importFiles` 为选择结果生成受控选择句柄，复制到工作区 staging 后检查；`document-imports.cjs:18` 固定 binary/参数、shell:false、空 env、stdin 传内容并限制时间和大小。PDF/OCR 经 `main.cjs::extract` 的 Electron utility process，非同一套 OS 级沙箱或相同环境承诺。 | 保持文件 ID 而非任意 path 进入渲染器；针对无需网络的可选解析器给出 OS 支持矩阵和权限清单。已有超时/隔离应通过损坏文档、超限尺寸、取消等普通回归验证；下游崩溃须留下可重试记录。 |
| 网页与模型目的地 | `providers.rs::fetch_public_bytes` 对每跳解析地址、调用 public_address，禁代理、禁自动重定向、固定解析结果，限制跳数/读取大小；与允许本机模型服务的配置具有不同语义。 | 保持用途分开，按更新的保留地址规范补全防守性地址测试；在注册表/本机假服务离线验证。联网研究仅有权限访问用户声明的公共来源或已授权连接器。 |
| Markdown、数学与指令 | `RichMarkdown.tsx:457` 用 ReactMarkdown；外部图片转提示，本地数学支路用自建 escapeXml 和生成的 MathML 传给 dangerouslySetInnerHTML。存在该 API 本身不能证明 XSS。Notebook 和 Source chat 限定资料仅作为数据，结算引用通过 evidence 模块。 | 整理数学转换成固定允许节点/属性或可信解析库；检查格式和长度边界，保留生产 CSP。文档对系统权限的要求只能进入引用文本，绝不提高工具权限；用人工标注的间接提示文档验证无外部动作、无越界材料进入回答。 |
| MCP/未来工具执行 | `mcp.rs::run/call_tool` 以 SQLite READ_ONLY 打开本地库，暴露限定读取与搜索；由外部客户端读取的内容受该客户端后续设置约束。核心未见让模型生成 arbitrary code 再执行的产品路径。 | MCP 若用于共享机器或部分笔记本授权，增加显式允许范围；导出审计只记录 notebook、数据类别、数量等。未来代码分析另建无凭据的独立任务、网络开关、CPU/内存/超时限额和只读输入，不把自由 shell 接入现有通道。 |
| 备份恢复 | `workspace_backup.rs::export/unpack` 用 VACUUM INTO 快照、受限条目及大小、manifest、暂存校验。`main.cjs:130` 恢复前提示，保留原工作区，`workspace-backup.cjs` 留恢复日志。全工作区包包括数据库、可用资产以及可选**已加密**凭据文件；Zip Stored 容器对一般研究正文/资产没有提供密码加密。 | UI 清楚标注备份可能包含源文档和生成物，敏感单位提供可选加密归档或 OS 加密盘策略。测磁盘不足、旧机迁移、恢复切换失败、断电重启，验证正文/附件/任务引用及交易一致性。 |
| 日志与支持 | `core-process.cjs:62` 消费 stderr 不存 provider 响应；这降低意外保留正文/密钥的概率，也减少启动失败的诊断信息。 | 提供本地结构化事件（run_id、阶段、耗时、错误类别、软件版本），正文、key、完整路径和模型回复不进默认诊断包；导出前用户可预览。未对成品的所有第三方日志作动态审计。 |

## 性能：已知上限与实测边界

全库文本查询的关键段落是 `library_search.rs::Candidates::load → retrieval::bm25 → Candidates::page`。它读取条件内所有 ready 来源块，并可加载笔记与洞见，然后在阻塞线程中重算 BM25 及排序。全库向量分支按 fingerprint 扫候选，逐条解析向量、算 cosine，之后排序并为分页计算排名摘要。分页返回少量结果仍可能花费全量候选开销。证据为 `library_search.rs:142,307,445`、`retrieval.rs:185,241` 和 `record_index.rs:35`。有价值的第一步是把 scope 和初筛压进数据库；观察 Recall@k 与耗时之后再决定是否引入 ANN。索引重建中要保住已有引用和已发布索引。

**受控 SQL 试验**从 `store.rs::CHUNK_SELECT` 和 `record_index.rs::SOURCE_SCOPE` 直接提取全库文本候选 SELECT。在内存 SQLite 建最小对应表、一条 ready source，每块正文恰为 1,024 个 ASCII 字节，五次热读取中位数，计时覆盖 Python SQLite fetchall。这是验证该查询取回的数据量，不能当作 Rust 应用实际延迟、磁盘吞吐或模型性能。[原始查询、运行环境与五次读数](evidence/library-search-materialization.json)

| 来源范围内分块数 | 单次读回正文合计 | 热缓存 fetchall 中位数 |
|---:|---:|---:|
| 1,000 | 1,024,000 bytes | 1.65 ms |
| 10,000 | 10,240,000 bytes | 20.98 ms |
| 50,000 | 51,200,000 bytes | 121.98 ms |

其他应优先测量的拐点如下。阈值若作为产品验收，需指定机器、文件集、网络与模型，再用第 14 章基线签订。以下没有把未经测量的目标写成现有成绩。

| 场景 | 主耗时/风险与依据 | 测法、优化触发条件 |
|---|---|---|
| 冷启动 / 热启动 | `AppState::open` 同步完成 SQLite 初始化、资产清理和导入协调，之后才在 stdout 发 ready；桌面再注册表面和创建窗口。 | 分开记录进程启动→DB 可用→首屏→首次可交互，空库与含残留导入的大库各 30 次，报告 p50/p95；仅将不影响正确性的清理延后。 |
| PDF/OCR 和批导入 | JS 抽取读取整文件，50 MiB/500 万字符限制；OCR 限像素并按页识别。主进程 PDF 超时 600 秒，其他抽取路径有各自限制。一个 FileImports 实例把本地文件提取串行排队，Rust 另有作业槽。 | 普通/双栏/扫描混合，记录 MB/s、页/s、失败页、识别覆盖、主进程+worker 峰值 RSS 与取消释放耗时。批导 1/10/100 文件做交互并发，超限必须有入口说明及恢复选项。 |
| DB 锁与读并发 | WAL、synchronous FULL、busy_timeout 5 s；一个写连接 Mutex + spawn_blocking，读连接从缓存取或新开，空闲缓存最多 8 个，8 不是并发硬限。单会话有 mutex，job_slots 默认为 2，可调 1–16。 | 同时导入/聊天/建索引，记录等待写锁 p95、busy、事务时长、WAL 大小、读连接峰值。尽量在写事务外生成模型结果，短事务提交与复验版本；仅在指标过线时扩展池/分工，不关闭持久性来换成绩。[SQLite WAL](https://sqlite.org/wal.html) |
| 读原文/听播客 | `main.cjs:199,211` 将最多 24 MiB 音频或 50 MiB PDF 整体读入再过 IPC，前端另建 PDF.js 文档或 Blob URL。单页渲染可取消，但长文/连续预览有多处存储与复制。 | 固定 PDF 尺寸反复翻页、换文件；记录首次可见页、主/renderer/worker 峰值和释放后 RSS。先引入按 ID 表示、可 Range 的本机 asset 读取，再决定是否扩大限制。 |
| TTFT/流式与中止 | 流桥按需 read，最多 8 个句柄、45 s 空闲超时；Rust SSE keep-alive 与供应商 token 到达不同。网络正常不代表首个可读词快。 | 固定模型或录制响应，将“排队、构证据、首事件、首文字、终止确认、持久提交”分开；用高延迟和断连的本地假服务测关闭窗口、取消、重试。 |
| GPU / 语音 / 视频 | 本项目调用配置的模型服务，GPU 多由该进程管理；当前播客语音逐段请求并扩展内存中的音频 bytes，`podcast.rs:472–489`；高级视频缺完整渲染链。 | 同时记录客户端和本地模型服务的 RSS/显存与请求并行度；按片段持久化语音，跨顺序拼接；视频待引擎接通，再对字幕/帧数、字体、音画同步及导出不丢素材做基线。 |
| 长任务与恢复 | jobs 记录重试来源并有唯一索引，部分命令专属重试；在 `jobs.rs::retry`、`source_imports::reconcile`、`index_rebuild.rs` 能追到恢复逻辑。一个命令有检查点不可外推出每种任务都能逐阶段续跑。 | 对每个 job.kind 至少覆盖排队、外部请求完成但未发布、文件已写但 DB 尚未确认三个时点；验证不产生重复产物、保持一致状态，明确哪些调用会再次产生费用。 |

## 交付与维护

`scripts/builder-config.cjs` 定义 Windows NSIS、macOS DMG、Linux AppImage。唯一附带的 `.github/workflows/desktop-build.yml` 在 Windows x64 执行锁定版本依赖、Rust、桌面集成、UI 和 packaged smoke，检查侧车哈希、输出安装包 SHA256SUMS。工作流存在说明维护者设计了检查过程；上传物没有提供该次运行日志、安装包或 macOS/Linux 的等效核验证据。本轮没有动原仓库，也没有触发 CI 发布。

- **先让 Windows 安装交付可重复。** 在干净账户做安装、首次运行、导入/问答、备份、更新/回退保留旧库、卸载再安装；签名走发布环境。CI 当前 `CSC_IDENTITY_AUTO_DISCOVERY=false` 且 `--publish never`，当前配置不能证明发布版已签或自动更新已接通。把实际包、哈希、架构和 smoke 日志作为同一候选版本的证据。
- **再开 macOS/Linux 验证矩阵。** 分别检查 CPU 架构和原生 canvas/OCR 模块、密钥库可用性、应用签名/公证（macOS）、桌面门面/权限（Linux）、非 ASCII 用户目录与恢复。让每一种平台状态在下载页有具体证据。
- **发布门槛与回退。** 读取旧库必须有迁移前快照和可验证回滚路径。自动更新如要启用，先验证签名、版本通道、同版本数据兼容规则及更新中断后的恢复。按真实产物检查第三方 notices 与源代码取得说明，见第 19 章。依赖漏洞清单应绑定 lock/hash、扫描日期、适用平台与是否位于生产路径；本章没有把尚未完成的全量公告库匹配写成“零漏洞”。
