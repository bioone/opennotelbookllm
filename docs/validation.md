# 验证记录（更新至主线 SQLite v10 · 2026-12-07）

固定上游：`lfnovo/open-notebook@ef2ef536f0a22af363c03429333af699f0e643ca`。以下汇总了初始 Linux x64 基线及当前 Windows x64 主线（含文档导入、全库搜索/索引重建、Ask、流式问答、退出锁释放与音频/字幕底层 crate）实测结果；版本号不能代替真实模型回答质量或目标平台安装签名认证。

| 范围 | 已执行的验证 | 结果与边界 |
|---|---|---|
| Rust 工作区 | `cargo test --workspace` | 全部工作区 crate（`open-notebook-core`、`notebook-doc-import`、`notebook-audio-preprocess`、`notebook-subtitles` 及 `open-notebook-text-utils`）测试全部通过，覆盖 SQLite v1→v10 升级、中文检索、Office/EPUB/HTML 提取、WAV/MP3 重采样、VTT/SRT 去重解析与流式超时边界。 |
| 上游行为对照 | Rust Anything 5.1.1 的 record/build/diff/gate | `text_utils.py` 五个导出函数在约定输入类型内 942/942 对齐，gate 通过；最终保存的 gate 含 57 个新输入、200 个扰动输入。Python 可执行行命中 50/51。没有全应用等价性或端到端加速认证。见 `../migration/text-utils/evidence/gate.json`。 |
| 桌面边界、文件解析与核心关闭 | `npm run test:desktop` | 14 项通过（Windows x64）。覆盖受限 IPC、流式专用通道、可信主窗口、凭据加密、双页中英文 PDF 提取以及强制终止时等待 Rust 进程释放 SQLite 句柄（`core-process.test.mjs`）。 |
| Rust HTTP 完整工作流 | `npm run test:integration` | 9 个场景通过；Node 另计外层测试，汇总显示 10。实际启动 Rust 二进制及 SQLite，使用本地 OpenAI 兼容测试 HTTP 服务验证消息、引用、向量、回滚、备份、共享资料与重启。未发送私有数据或使用付费密钥。 |
| 上游数据迁移 | `npm run test:migration` | 2 项集成测试通过：对照上游 API 的本地测试端（含 101 份来源的跨页读取、认证、缺正文或计数不一致时不生成部分备份），真实 Rust 核心生成文件，再由另一个 Rust 核心恢复。没有连接用户的在线实例，也没有用真实上游服务做全版本兼容认证。 |
| React 生产构建 | `npm run build:web` | TypeScript 检查及 Vite production build 成功。 |
| 桌面交互 | `npm run test:ui` | 8 个场景通过，原始结果见 `evidence/ui-validation.json`。实际 Electron、preload、React、Rust、SQLite、文档提取子进程；覆盖创建笔记本、文字和本地文件导入、问答、引用、保存笔记、检索和布局。测试提供本地固定模型响应；原生文件选择器返回测试文件。 |
| 发布构建 | `cargo build --release --locked -p open-notebook-core`；`npx electron-builder --dir --config scripts/builder-config.cjs --publish never` | Linux x64 release 和 unpacked 桌面目录构建成功；确认 ASAR 内的 React、preload、PDF 组件和打包目录内的 Rust 二进制齐全。这不是 Windows/macOS 安装器验证。 |
| 核心生命周期 | 启动真实子进程并收到 ready 后认证访问 health，再关闭父进程 stdin 或发送 SIGTERM | 两条路径正常关闭、退出码为 0。源码 / CLI 启动时要保持 stdin 打开。 |

## 验证环境差异

Linux 环境没有图形显示器且禁止 Unix domain socket。为运行自动化测试，**仅在测试 harness** 替换了 OS 单实例锁、保持窗口隐藏，并在 headless 环境禁用 GPU；生产入口保留真实单实例锁、窗口显示和进程隔离。测试通过包含真实组件的交互，而不是证明 Windows 安装器、macOS 签名或系统对话框在真机通过。

导入 PDF 的验证是将原生 PDF 文本层转换成有页码的证据；不涉及扫描 OCR、图片理解和版面重排。引用校验确保编号合法、证据真实存在，并不自动证明回答在语义上正确。没有测量跨模型回答质量、召回率、百万文档性能或上游全功能等价。Anthropic/Ollama 模型适配器已实现，未用生产账号或真实外部模型对其进行质量认证。

## 复验

使用 README 指定的环境与依赖。`npm run test:integration`、`npm run test:ui` 默认启动 `target/debug/open-notebook-core`（Windows 为 `.exe`）；先 `cargo build -p open-notebook-core`，或用绝对路径 `ON_CORE_BIN` 指定 release 二进制。UI 验证前执行 `npm run build:web`。如需测试官方 CLI gate，按 `migration/text-utils/README.md` 复验。上游 REST 迁移 CLI 的转换范围与测试入口见 `import-from-open-notebook.md`。
