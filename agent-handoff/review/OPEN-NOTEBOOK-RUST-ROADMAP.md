# Open Notebook Rust：功能对齐路线图

**建议：以 `open-notebook-rust-0.1.0-source.zip` 为唯一产品基线，延续 Electron + React + Rust；`open-notebook` 是产品行为参考，`rust-anything` 是迁移验证工具。** 栈不需要重选，也不建议在现有 Python 桌面启动器里继续叠加一套业务实现。后续把 ZIP 解到单独的 `open-notebook-rust/` 工作仓库，不改两个参考仓库。以下是建议的范围与验收顺序，不代表已开发。

## 1. 基线与本次复测

- **目标快照**：`lfnovo/open-notebook@ef2ef536f0a22af363c03429333af699f0e643ca`，与 ZIP 固定提交和本地 `open-notebook` 的 HEAD 相同。固定的是提交，不是跟随 `main` 变动的目标，也不是 `v1.16.0` 标签本身。
- **0.1.0 实际边界**：SQLite、文字和 Markdown、文本层 PDF、基础网页导入、资料检索、非流式问答、证据片段及页码、笔记和有限备份已有实现。`open-notebook/desktop/README.md` 描述的旧 Windows 方案仍启动 FastAPI、Next.js、SurrealDB 和 Python worker；它可用于对照，不是最终运行拓扑。
- **Windows x64 本次实际运行**：`cargo test --locked --workspace` 通过 13 项；`npm run build:web` 通过；HTTP 集成通过 9 个子场景（Node 汇总 10 项）；上游导入通过 2 个场景；真实 Electron + React + Rust 的 UI smoke 通过 8 个场景，使用本地固定模型回复和替身文件选择对话框，不代表发行安装包已验收。当前 UI 脚本的报告环境字符串写死为 Linux，不应拿它判断执行平台。
- **Windows 首个已复现阻塞**：未改的 ZIP 执行 `npm run test:desktop` 为 4/5。`apps/desktop/electron/extract.mjs` 给 PDF.js 的 `cMapUrl` 和 `standardFontDataUrl` 用了 `path.sep`；依赖解码前要求以字面 `/` 结尾。只在临时解包副本把两个后缀改为 `/` 后，双页 PDF 回归和桌面 5/5 通过，UI smoke 仍为 8/8。原 ZIP 和参考仓库未改。尚未验证 NSIS 安装、系统密钥链实机行为或真实模型账户。
- **REST 盘点**：[OPEN-NOTEBOOK-API-BASELINE.csv](OPEN-NOTEBOOK-API-BASELINE.csv) 从固定快照中实际挂载的 FastAPI 路由声明提取，含 22 个 router 的 114 个 `/api` 方法/路径，外加根路径和 `/health`。0.1.0 Rust 路由中只有 13 个方法/路径形状重合；形状重合不代表请求、响应或行为兼容。CSV 所有兼容状态初始均为 `unverified`；不计框架自动生成的文档路由。

## 2. 最终架构和「完全覆盖」的判定

```text
React 工作台 ──类型化 IPC── Electron 主进程 ──私有 loopback── Rust / Axum
                           窗口、文件选择、系统密钥库       业务、搜索、模型、任务、迁移
                           受限文件解析进程（保留 PDF.js）     └── SQLite + 受管原件/媒体目录
                                     可选：独立启用的 Rust REST 兼容入口 / MCP 适配器
```

- **桌面能力对等**：对固定提交已发布且可用的用户流程建立功能清单，以可观察的步骤、数据结果、失败和取消语义验收。不要求像素相同；0.1.0 的页码、证据快照和混合检索都值得保留。桌面默认不对局域网开放。不把 Docker、Python、SurrealDB 或验证期桥接装进桌面包。
- **集成对等**：REST/MCP 是独立验收轴，不能用 UI 截图替代。建议让按需开启的 Rust 兼容入口复用同一个核心，逐项对齐状态码、错误、分页、multipart、鉴权、SSE 事件和副作用；桌面内部 IPC 继续独立版本化。若也要求浏览器远程自托管，另提供鉴权的 `serve` 模式和调用同一核心的 React 浏览器入口，不给桌面版默认开公网监听。原版共享密码不等于多租户、权限体系或同步，不把这些算作本次对等缺口。
- **数据可迁移**：保留 SQLite，不要求兼容 SurrealDB 的底层格式。目标是有可核对的迁移路径：旧 ID 映射、笔记本关系、原件、洞见、历史会话与引用、播客与配置元数据。凭据默认重新授权；向量在目标模型下重建。区分上游迁移、Rust 内部 schema 升级、完整工作区备份三套验收。
- **完成条件**：每项记录 `上游证据 → 实现场景/API → 自动化用例 → 已验证的平台`。界面存在、HTTP 路径重合、单元 gate 通过都不能单独算覆盖。允许有明确记录并经确认的产品差异，但不得把有意不支持的功能计为已覆盖。

## 3. 分阶段实施

| 阶段 | 交付重点 | 放行条件 |
| --- | --- | --- |
| **P0 · Windows 基线** | 合入双页 PDF 回归修复；在独立仓库保留锁文件与 MIT 归属；现有 CI 测试扩到 Win x64 的 UI 和打包产物启动。修正导入文档中的 Cargo 包名为 `open-notebook-core`。 | 对打包产物而非开发源树做启动、中文路径 PDF、关闭重开和干净环境无 Python/SurrealDB 检查；NSIS 安装和卸载另验，验证记录写实际 OS/架构。 |
| **P1 · 0.2 研究核心** | SQLite v1 → v2 事务迁移；笔记可搜索、可加入上下文、可被引用；独立 `SourceInsight`、模板 CRUD/默认勾选/模型覆盖；每条资料的排除/洞见/全文选择；专属 Source Chat 和会话管理。补全资料库的共享关联、重新处理和删除语义。 | 来自 A 的笔记不能进入 B 的检索或模型请求；排除项不得从历史串回；编辑、重启、备份导入后历史证据仍能解释；删除关联不删共享资料。用真实 SQLite、固定模型 HTTP 响应及 Electron 流程覆盖。 |
| **P2 · 研究流程与长任务** | 持久化队列统一导入/转写/索引/洞见等任务；补全全库/选中笔记本搜索、Note/Insight 向量化、重建索引和 Ask 的规划 → 并行检索与子答案 → 汇总；实现流式 Chat/Ask、取消和 token 预算。 | 重启后按任务类型安全恢复或显式失败；幂等提交不重复产物，不自动重放不确定且可能扣费的任务；取消/无效引用不把半条对话标成成功；中英文固定语料验召回和引文。 |
| **P3 · 导入生态与播客** | 逐项盘点支持的 Office/EPUB、扫描与图片 OCR、网页引擎、YouTube 字幕、音视频 STT；将模型连接、模型清单、任务默认模型拆开，按上游 24 项 provider × modality 能力表做适配与验证（先复用兼容协议，再做专有认证/协议）。补多说话人播客：角色/节目配置、提纲、脚本、分段 TTS、合成/播放/下载/重试。i18n、快捷操作和 Markdown/Mermaid 等查漏项纳入 UI 账本。 | 每类格式有可分发的真实样本，检查文本/页码/时间戳及失败；每种 provider 的「发现／对话／embedding／STT／TTS」分别标记支持和验证；播客按配置快照重现，验证多角色媒体文件及失败重试。 |
| **P4 · 替换原版与发行** | 原版备份导入、完整工作区包、按需 REST/MCP；按目标平台完成安装、更新、回滚、签名/公证。 | 真上游隔离实例的合同重放；一套已知的旧工作区能导入并核对数量、关联、消息、原件和引用，生成缺失报告；用户不必安装开发工具即可运行。兼容设计从 P0 开始，不等此阶段才制定。 |

### 首个可合并的 0.2 功能：笔记保存后可搜、可问、可引用

1. **先补三条红测**：A 的笔记含唯一标记，A 能搜到、B 搜不到；显式选中笔记时模型请求含其当前内容，关闭后不发送（含历史）；引用可点击、编辑或删除笔记不改写已保存的旧引用快照。用确定性模型 fixture 验证实际请求，不只看界面文字。
2. **Rust 先打通一条纵向链路**：`store.rs` 的版本迁移和存取 → `retrieval.rs` 的笔记候选 → `api.rs` 的 typed evidence → `transfer.rs` 的版本兼容。引用类型区分 `SourceChunk`、`Note`、`Insight`，保存目标、正文快照、版本/哈希及可选页码。先让两个类型跑通，再接 Insight；旧 `[n]` 与 v1 备份解码不能损坏。
3. **React 做最小 UI**：在工作台笔记卡加参与上下文开关、在搜索结果和引用弹层显示笔记类型。先跑一条真实 Electron 流程“保存 → 搜索 → 选入对话 → 打开引用 → 重开仍可见”，再推广到洞见和单资料会话。
4. **不扩大当前上下文**：聊天保持显式空选择 = 无证据；全库搜索是新的显式范围，不能把当前的空数组偷换为所有资料。先走已有 BM25 以隔离语义变更，再用中英文语料决定是否引入 SQLite FTS5、分词和向量索引优化，不先换数据库或上 ANN。

### 两项提前做的设计决定

- **任务与流式**：Rust 定义可测试的状态、阶段、进度、错误和取消语义；模型流从 Rust 到 Electron main，再经 allowlist 事件送给 React，renderer 不接触私有 token。只有完成且引用和范围校验通过才原子提交消息；预览流和已提交的会话历史分开。区分可恢复的本地步骤与可能产生重复计费的外部请求。
- **旧数据导入**：0.1 的 REST CLI 只迁移某个 notebook 的资料文本和笔记。过渡阶段先建立带校验和的交换格式和 manifest：从隔离的上游备份副本读取 SurrealDB 对象/边、LangGraph `checkpoints.sqlite`、上传和音频文件；试运行输出缺失与 ID 对照，确认后事务导入并可重跑。不要从没有位置信息的提取文本伪造 PDF 页码，也不要用 API fixture 通过来证明真实原版迁移成功。

## 4. `rust-anything` 如何进入工程流程

| 层次 | 方法 | 通过代表什么 |
| --- | --- | --- |
| **确定性的迁移单元** | 从上游挑有业务价值的边界：资料内容类型判断、Source Chat 上下文 Markdown 格式化、引用 ID/缺项处理、受控输入下的 provider 错误分类。给动态输入包一层 JSON façade，抽样上游测试和中文/空值/异常；`analyze`/`record` → Rust 实现 → `diff`/`gate`。 | 仅该单元、约定输入类型与录制/留出用例对齐。记录工具版本和上游 SHA，差异用 ADR，不删用例换绿灯。现有 `text_utils.py` 的 942/942 是 ZIP 随附记录，本次只重跑了生产 Rust 测试，未重跑那套差分。 |
| **数据库和业务服务** | Tokio/Axum 重建，不逐行翻译 FastAPI/LangGraph/SurrealDB。用 `obligations`（按选定工具版能力）和 REST 清单双向检查漏项；对隔离旧实例和新核心做合同重放，固定时钟、测试数据、模型响应，比较记录关系、错误、任务状态和 SSE 顺序。 | 证明的是有用的工作流或接口合同，不是对所有输入的证明；不可只比较 JSON 或自由生成的答案文本。 |
| **发行与产品** | Windows 等原生安装后跑 UI，干净机器验证启动/关闭及原件读取；独立验证真实模型、本地离线链路、检索召回和迁移恢复。生产 crate 只链接 Rust 实现，PyO3/原 Python/工具本体在开发与 CI，最终没有 Python fallback。 | 可准确区分本地源码通过、打包通过、实机通过和真正对等。 |

## 核对入口

- ZIP 内：`docs/feature-parity.md`、`docs/contract.md`、`docs/validation.md`、`docs/import-from-open-notebook.md`、`migration/text-utils/README.md`。
- 原版固定提交：[架构](open-notebook/docs/7-DEVELOPMENT/architecture.md) · [对话与上下文](open-notebook/docs/3-USER-GUIDE/chat-effectively.md) · [引用](open-notebook/docs/3-USER-GUIDE/citations.md) · [搜索与 Ask](open-notebook/docs/3-USER-GUIDE/search.md) · [资料格式](open-notebook/docs/3-USER-GUIDE/adding-sources.md) · [Transformations](open-notebook/docs/3-USER-GUIDE/transformations.md) · [模型供应商](open-notebook/docs/4-AI-PROVIDERS/index.md) · [播客](open-notebook/docs/3-USER-GUIDE/creating-podcasts.md) · [MCP](open-notebook/docs/5-CONFIGURATION/mcp-integration.md)。
- 工具参考：本地 `rust-anything@ed5795afd300672b7e4f6ba1374d00ce6ebd1d73` 的 [迁移 Skill](rust-anything/skills/rust-anything/SKILL.md)、[whole-app 验证说明](rust-anything/skills/rust-anything/whole-app.md) 和 [能力边界](rust-anything/docs/STATUS.md)。不把 whole-app 工具工作流理解为要求 React/Electron 也迁移成 Rust。
