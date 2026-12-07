# Open Notebook Rust

基于 **Rust + Electron + React** 的本地研究笔记本。围绕“收集资料 → 检索证据 → 带引用对话 → 保存笔记”构建独立的桌面实现。

本项目参考 [lfnovo/open-notebook](https://github.com/lfnovo/open-notebook) **1.16.0**，固定上游提交为 [`ef2ef536f0a22af363c03429333af699f0e643ca`](https://github.com/lfnovo/open-notebook/tree/ef2ef536f0a22af363c03429333af699f0e643ca)。它是 Open Notebook 业务能力的原生桌面重建，当前版本为 **0.1.0**；不是上游全部功能、接口和数据库格式的完整替代品。

**生产运行时：Rust 核心 + Electron 桌面容器 + React 界面。无需 Python、SurrealDB、Next.js 服务或 Docker。** PDF 文本提取使用 Electron 独立进程中的 PDF.js；因此“Rust 核心”不意味着每个文档解析器都由 Rust 编写。

## 当前可以做什么

- 创建、重命名、归档笔记本，在「全局资料库」管理资料并将同一资料关联到多个笔记本。
- 导入 PDF、Office（DOC/DOCX、PPT/PPTX、XLS/XLSX）、OpenDocument（ODT/ODS/ODP）、EPUB、HTML/HTM、UTF-8 TXT/Markdown。扫描 PDF 和 PNG/JPEG 可离线识别简体中文和英文。
- 在当前笔记本或「全库搜索」中跨多本笔记本检索资料、洞见与笔记（支持文本与向量检索，以及全库向量索引一键重建）。
- 使用「全库 Ask」执行多阶段研究规划 → 逐项查证 → 带引用汇总，支持独立选择各阶段模型并另存为笔记。
- 配置 OpenAI 兼容、Anthropic、Ollama 模型协议，调用实际模型完成流式多轮对话与中途停止取消。
- 查看回答引用的原文片段、真实 PDF 页码和引用时保留的证据快照。
- 编辑 Markdown 笔记，将回答保存为笔记，执行摘要、学习指南、跨资料比较和自定义分析模板。
- 在「管理分析模板」里编辑内置或自建模板、选择模型、设置导入默认勾选，或粘贴文字试运行。试运行结果不保存；导入时可取消勾选来只添加资料、不调用模型。
- 打开已导入的资料，在「洞见」中用分析模板生成结果，可查看、另存笔记或删除；当前笔记本可显式搜索洞见或将其纳入问答。
- 在资料阅读器选择「资料对话」，单独管理该资料的会话和模型，追问时只用本资料的原文与洞见。超长上下文会截断并提示，引用保留当时送给模型的内容。
- 为资料建立语义索引，观察和取消索引任务。
- 将笔记本导出为本项目的 JSON 备份，再导入到新的笔记本。
- 通过独立命令行工具，从正在运行的上游 Open Notebook REST API 读取一本文档集的资料文本与笔记。支持范围见[上游资料导入说明](docs/import-from-open-notebook.md)。

所有业务数据保存在本机 SQLite 中。云端模型仍会收到本轮回答所需的资料片段；连接本机 Ollama 时，可以让模型调用也留在本机。

当前界面以简体中文为主，使用“资料 / 对话 / 工作室”三栏布局。它不是上游多语言界面的逐项移植。

## 先明确几个边界

| 项目 | 当前状态（含主线未发布的变更） |
| --- | --- |
| Open Notebook 功能完整度 | 已实现研究笔记核心闭环，详细差异见[功能对照](docs/feature-parity.md) |
| Rust Anything 的用途 | 对上游 `text_utils.py` 进行有边界的行为录制、Rust 迁移、差分和 gate；不能将这个 gate 等同于整个应用迁移认证 |
| 文档引用 | 定位提取后的片段和 PDF 页码；没有原 PDF 画布渲染、框选或可视高亮 |
| 笔记参与问答 | 在工作室勾选「加入对话」后才发给模型；引用保留回答当时的笔记片段 |
| 对话输出 | 支持笔记本对话、单资料对话与全库 Ask 的 SSE/NDJSON 流式预览与中途停止取消；校验通过后整轮原子落库 |
| 扫描件、音视频、播客 | 离线 OCR 支持扫描 PDF 和 PNG/JPEG；音频可导入 WAV/MP3；播客可后台合成并在本地播放 |
| 备份和迁移 | 接受原生 `open-notebook-rs` v1–v6 JSON；按包含特性导出 v2–v6。SQLite v1–v9 工作区自动事务升级到 v10。另有上游资料 / 笔记迁移 CLI |
| 规模与性能 | 已支持资料、笔记、洞见三类正文向量化；检索与并发读取仍在持续优化 |
| 用户体系 | 当前是单机个人工作区，没有多用户、团队权限、云同步 |
| 安装包 | 已配置 Windows / macOS / Linux 打包目标；Windows NSIS 构建与解包版启动已通过回归，签名与公证另行验收 |

## 从源码启动

### 环境

本次开发与验证使用的版本如下。应用最终通过了哪些验证，应以随交付提供的验证记录为准，不能仅从工具版本推断。

| 工具 | 本次使用版本 | 是否为普通用户运行依赖 |
| --- | --- | --- |
| Node.js | 24.22.3 | 从源码运行需要；安装包内带 Electron 运行环境 |
| Rust | 1.100.1 | 从源码编译需要；安装包内带已编译核心 |
| Electron | 45.6.1 | 由 `npm ci` 安装或随安装包提供 |
| React | 19.3.1 | 由构建产物携带 |
| Rust Anything | 5.1.1 | 仅复现迁移验证时需要 |

`package.json` 声明 Node.js `>=22.16.0`；上述 Node.js 版本是此次实际使用的环境。先安装 [Node.js](https://nodejs.org/en/download) 和 [Rust 工具链](https://www.rust-lang.org/tools/install)，确保 `node`、`npm` 和 `cargo` 可用。源码编译还需要对应平台的编译工具，例如 Windows 的 MSVC Build Tools、macOS 的 Xcode Command Line Tools，以及 Linux 的 C/C++ 构建工具。Electron 在 Linux 上需要可用的桌面图形环境和相关系统库。

在项目根目录执行：

```bash
npm ci
npm run dev
```

`npm run dev` 会依次编译 Rust 调试核心、启动本机 Vite 开发服务器，再启动 Electron。Electron 管理 Rust 子进程；关闭开发任务时会清理相关进程。

首次下载 npm / Cargo 依赖需要访问对应包仓库。无需安装 Rust Anything 或 Python 才能启动产品。

### 构建后运行

```bash
npm run build
npm start
```

`npm run build` 编译 Rust release 核心和 React 前端。`npm start` 打开 Electron，并使用这些构建产物。直接执行 `npm start` 前，应先完成构建。

### 为当前系统生成安装包

```bash
npm run dist
```

脚本先构建应用，再运行 electron-builder，输出目录为 `release/`。配置的目标是：

| 原生构建系统 | 配置的产物 |
| --- | --- |
| Windows | NSIS 安装包 |
| macOS | DMG |
| Linux | AppImage |

请在目标操作系统及 CPU 架构上构建和验收。脚本使用当前平台的 Rust 二进制，不是跨平台自动交叉编译器。**Windows / macOS 目前仅配置了打包流程，尚未实机验证、签名或公证。** `--publish never` 保证打包命令不会发布产物。

## 第一次使用

1. 创建一本笔记本，填写研究主题。
2. 在「添加资料」中选择本地文件、粘贴文字或导入公开网页。扫描图片和无文本的 PDF 页面会在本机做 OCR。对于只有简短页眉或页码、正文主要是扫描图的页面，会保留原始文本并补充 OCR 结果。
3. 打开“模型与设置”，配置实际服务地址、对话模型和必要的 API key。
4. 点击资料旁的「全文／仅洞见／排除」按钮切换级别，或用资料栏的「上下文」菜单批量设置。「仅洞见」只提供标题和洞见；在工作室勾选「加入对话」可另外纳入笔记。默认直接使用所选上下文，也可改为「检索所选范围」。
5. 点击回答中的引用编号，查看资料片段、笔记或洞见快照；将有价值的回答保存到工作室。

如果需要语义检索，在 OpenAI 兼容或 Ollama 连接中填写向量模型，并点击资料旁的索引按钮。Anthropic 协议在当前适配器中只提供对话，不提供 embedding 接口。

未配置向量模型、没有匹配索引或向量服务出错时，搜索会明确回退到文本检索。聊天中的检索使用所选模型连接；搜索面板使用默认连接。建立索引时也应选择匹配的连接，避免为不同模型建立的向量被误当作可以互换。

没有选入资料或笔记时，桌面不会自动扩大范围。排除资料、改为仅洞见或修改笔记后，涉及不再允许证据的旧回合不会自动发给模型。旧版本和备份恢复的会话仍可阅读，但没有可靠范围记录的回合不用于新问答。

## 模型连接

| 类型 | 地址示例 | 支持范围 |
| --- | --- | --- |
| OpenAI 兼容 | `https://api.openai.com/v1`，或自己的兼容服务 | Chat Completions；兼容的 embeddings 接口 |
| Anthropic | `https://api.anthropic.com` | Messages 对话 |
| Ollama | `http://127.0.0.1:11434` | 本机 `/api/chat` 与 `/api/embed` |

在「模型与设置」中可发现连接提供的模型，也可手动填写实际模型名称。OpenAI 兼容服务的接口支持范围因服务而异。可以为连接填写单资料对话的实际模型窗口；留空时使用保守默认值。点击“保存配置”只确认配置已保存；可使用「测试连接」验证服务是否可用。

API key 不写入业务 SQLite，也不会通过模型列表回传给界面。Electron 可用的系统加密服务负责本机持久化；若系统加密不可用，密钥只在本次运行中保留。Linux 的明文回退后端不会被当作安全的持久化方式。密钥绑定到已保存的服务类型和地址。更换连接后，请为需要认证的新服务填写密钥。

升级会把已有密钥与服务绑定一起加密。无法在当前设备解密的旧密钥会保留，但在系统加密服务可用并成功迁移前无法使用。如果需要降级运行旧版，请使用升级前的工作区备份或在旧版重新填写密钥。

播客提纲生成后，可把音频合成交给后台任务。在播客面板可以查看进度或取消；关闭面板后再打开，可继续查看同一任务。应用重启后，未完成的合成会标为失败，并可手动重试。

Windows x64 的完整准备步骤、安装包构建命令和 GitHub Actions 路径见 [Windows 构建指南](docs/build-windows.md)。

## 数据与备份

默认数据目录为 Electron `app.getPath('userData')` 下的 `native/`。具体根路径由操作系统和 Electron 应用身份决定。主要内容：

| 文件 / 目录 | 内容 |
| --- | --- |
| `notebook.sqlite3` 及 SQLite 辅助文件 | 笔记本、资料文本、片段、笔记、对话、索引和任务状态 |
| `providers.secrets.json` | 系统加密后的 API key 条目；不能作为跨设备通用密钥备份 |
| `assets/` | 导入文件的本机原文件副本，包含 PDF 原件 |

“导出笔记本”包含资料文本、页面信息、片段、笔记、会话和历史引用快照。原生备份接受 v1–v6 JSON，包含资料主题、脱离实时目标的片段快照或历史单资料摘录时导出 v6，其余按使用到的特性导出 v2–v5。它不包含模型配置、凭据、向量索引或 `assets/` 中的原文件字节。SQLite v1–v9 工作区会事务升级到 v10，旧核心无法打开已升级的数据库。

要保留原文件和播客，请从侧栏打开「工作区备份」。备份生成一个 `.onworkspace` 归档，包含 SQLite 工作区、仍有资料引用的原件、已生成的播客音频、导入暂存文件和已加密的凭据文件。请把归档保存到工作区以外。换设备时，系统加密的模型密钥可能需要重新输入。

请在正在进行的导入、问答和后台任务结束或取消后开始备份。

「恢复工作区」先校验归档，再替换当前工作区，并告知恢复前的工作区副本所在位置。若应用在新工作区启动验证完成前退出，下次启动会回到原工作区，并保留已换入的目录供检查。恢复会暂停当前工作区操作，尚未完成的模型任务需要按原任务状态手动重试。

JSON 导入创建新的笔记本、笔记和笔记本会话 ID，并对资料及引用进行校验和映射。内容完全重复的资料可复用已有记录；其专属会话基于稳定 ID 去重，冲突不覆盖。导入历史可读但不自动发送给模型。桌面导入器不理解上游 Open Notebook 的 SurrealDB 数据、SQLite checkpoint 或上游 Docker 卷。

如果已有可运行的上游 Open Notebook，使用独立的 `scripts/import-upstream.mjs` 从其 REST API 读取特定 notebook 的资料文本和笔记。它不会迁移上游聊天 checkpoint、原文件字节、模型凭据或向量索引，也不会把上游没有提供的页码补成“真实页码”。见[上游导入步骤和范围](docs/import-from-open-notebook.md)。

### 开发环境变量

| 变量 | 用途 |
| --- | --- |
| `ON_DATA_DIR` | 显式指定本地工作区目录，适合开发或隔离测试 |
| `ON_CORE_BIN` | 未打包 Electron 使用的 Rust 核心路径 |
| `ON_DEV_URL` | 未打包 Electron 的本机开发页面地址，由 `npm run dev` 设置 |

正常使用无需配置内部端口或会话令牌。Rust 仅监听随机本机端口；Electron 每次启动生成新的内部鉴权令牌。

## 文件与上下文限制

- 桌面文件导入：单文件不超过 50 MiB，一批最多 50 个。HTML/HTM 上限为 2 MiB；Office / EPUB 等压缩文件另有解压、结构和输出限制。
- PDF：最多 1,000 页；提取结果最多 500 万个 JavaScript 字符单位。TXT / Markdown 要求 UTF-8。
- PDF 解析最长 10 分钟，其他文件解析最长 120 秒。PDF 保留实际页码；OCR 识别正文，复杂版式、表格及手写文字的识别结果需要核对。独立扫描图片限 2,000 万像素且单边不超过 12,000 像素。加密文件请先解密。详见[文档导入验收](docs/parity/README.md#p16-本地文档导入)。
- 证据上下文使用约 50,000 个 Unicode 字符的预算检查；历史对话另有最多 6 轮、20,000 个字符的限制。**字符预算不等同于模型 token 预算。**系统提示、当前问题和模型自己的分词仍会影响总上下文长度。
- 全文模式超过预算会提示缩小资料范围或改用检索模式，不会悄悄假装已经读完全文。
- Rust 导出本版限制约 240 MiB JSON，桌面导入文件限制 256 MiB；这些是文件边界，不代表该规模下的性能保证。

## 代码结构

```text
apps/desktop/src/            React 界面与类型化桌面桥
apps/desktop/electron/       Electron 生命周期、IPC、文档提取和密钥库
crates/notebook-core/src/    Rust API、SQLite、检索、模型适配、导入导出
migration/text-utils/       Rust Anything 迁移单元与可复现证据
scripts/                    开发、构建和打包脚本
tests/                      桌面、接口和界面验证
docs/                       架构、契约和功能差异
```

## 验证与迁移复现

应用检查命令：

```bash
npm run typecheck
npm run test:core
npm run test:desktop
npm run test:integration
npm run test:ui
```

此次交付的执行结果、实际测试环境和未验证范围见 [验证记录](docs/validation.md)。桌面操作检查使用 Playwright 驱动项目安装的 Electron，不需要另行下载 Chromium。具体环境、使用的测试服务及未验证项见[验证记录](docs/validation.md)。

Rust Anything 的有界迁移复现说明在 [`migration/text-utils/README.md`](migration/text-utils/README.md)。其生产路径直接编译被检查的 Rust 源码；PyO3 / Python 只服务于差分验证，不进入桌面运行时。迁移工具的性能输出也不能用于推导整应用的加速倍数。

## 下一步

[功能对齐路线与 REST 合同清单](docs/parity/README.md) 记录本项目与固定上游的差距、验收标准和实施顺序。

后续按三个阶段补足能力，具体产物和验收要求见[架构与迁移说明](docs/architecture-and-migration.md#后续三个阶段)：

1. 在笔记检索、洞见与独立资料对话基础上，继续补齐任务生命周期和原生系统验收。
2. 扩展文档理解与研究流程：OCR / 布局 / 表格、音视频转写、流式问答、多步骤 Ask 和可评估的检索。
3. 补足生态与长期迁移：更多模型协议、播客、上游备份导入、格式版本演进与签名发行。

完整功能差异见[功能对照](docs/feature-parity.md)，本地 API 边界见[接口契约](docs/contract.md)，本版变化见[CHANGELOG](CHANGELOG.md)。上游许可和第三方声明按仓库中的相应文件保留。
