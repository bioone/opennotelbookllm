# 18　覆盖范围、验证记录与可重认的证据

核实日期 2026-12-07。原始 ZIP 的 SHA-256 为 `dae0854eab3b0dbbfd6f8b5e9ea3f98bc9d493742d2cf613c624554eedb3b880`。本轮仅对解压工作副本和临时夹具执行操作，未更改上传包、提交代码、调用云模型或将私有材料送入第三方评测服务。Google 与 Open Notebook 的行为证据分别在 02、03，模型输出质量未做三方实测。

## 究竟覆盖了哪些文件

ZIP 共 295 个条目，含 53 个目录和 242 个文件，文件解压总量 7,267,711 字节。清点每个文件大小和 SHA-256；文本扫描包括入口、符号、所有路由和测试名。对主要流程另外逐段阅读实现。以下计数来自本地审计的逐文件台账，其他章节的专门核对可形成补充；索引扫描不等于逐行人工理解。

|一级目录|文件数|本轮用途|
|---|---:|---|
|根文件|10|manifest、lock、文档和许可。|
|apps|46|15 个普通功能 TSX 文件以外另有 App 和入口等，合计 17 个 TSX；包含主进程、preload、状态 hooks 和样式。|
|crates|80|Rust 核心、文档、音频、字幕与 Gemini 适配器及内部测试、夹具。|
|tests|48|Node 组件、集成、UI、打包 smoke、二进制资料及生成脚本。|
|migration|41|text-utils 的旧实现、差分输入、Rust 迁移工程和历史 gate。|
|docs|9|验证报告、原始 UI 结果、上游与本地差异。|
|scripts|6|开发、构建、打包、上游导入。|
|.github 与 licenses|2|Windows 构建 workflow 与随附第三方许可证。|

以 [file-inventory.tsv](evidence/file-inventory.tsv) 的 review_depth 为准。把“重点追踪”理解为阅读该文件中的业务临界路径，部分大文件并未逐行检查。二进制与旧差分的大量记录没有做逐样本语义核对。未观察到实时 Electron 画面、外部账号 UI、真实声学或摄像画面，未测试密钥服务供应商、签名、新装/卸载、多平台版本升级、GPU 或远程网络。 [所有原始路径](evidence/repo-tree.txt) · [审计分类和计数](evidence/inventory-summary.json)

## 复验命令与原始输出

环境为 Linux x86-64、Node 24.22.3、npm 11.19.1、Python 3.12.16。包中无履行本次测试所需的 Rust 预构建核心、Electron、dist 和 lockfile 依赖树。当前执行环境中未找到 cargo 或 rustc。npm registry、crates.io、Rust 分发域名的 DNS 不可用。各表的“环境阻塞”表示已尝试相应入口，不能从其退出码推出业务断言失败。

|命令或检查|实测结论|适用边界|
|---|---|---|
|`npm ci --offline --no-audit --ignore-scripts`|ENOTCACHED，例为 `@types/node@26.6.11`。|锁定依赖不能在当前环境构建。未用替代版本伪造锁版运行。 [日志](evidence/npm-ci-offline.log)|
|`cargo check/test/clippy --locked --workspace … --offline`，`cargo audit --version`|Not Run，cargo 不存在。|本轮没有 Rust 类型检查、clippy、cargo-audit 漏洞库结果或 Rust 单测绿灯。源码锁含 287 个 package 记录，其中 6 个是本地包；已逐一对照这六个 manifest 的直接依赖名称与 lock，未发现缺名。此检查不能证明可编译。 [命令退出状态](evidence/command-results.json)|
|`npm run typecheck`、`npm run build:web`、`npm start`、`npm run dist`|TS、生产构建、桌面启动、发行包因相应可执行依赖缺失未进入有效验证。|未将系统 Chromium 或纯静态页面视为 Electron。 [TS 命令](evidence/node-typecheck.log) · [打包命令](evidence/package.log)|
|`npm run test:desktop`|整组执行返回非零，core-process 通过，另两个文件在加载 `@napi-rs/canvas` 时受阻。|应用安装状态未齐全，保留完整失败记录。 [整组日志](evidence/desktop-suite.log)|
|`node --test tests/core-process.test.mjs`|原版测试 1/1 通过。|真实 Node 子进程持有 SQLite 文件句柄，父进程强退并等待 exit，随后能清理目录；没有启动实际 Rust 二进制。 [日志](evidence/core-process-original.log)|
|隔离 `tests/desktop.test.mjs` 的前 14 个无外部包测试|14/14 通过。|临时复制删去唯一依赖 PDF/OCR 的用例和两条未使用的静态 import，其余断言不变。覆盖 restore rollback、IPC 约束、可信发送方、密钥储存与只驻内存回退。测试里的模拟安全存储并非真实 Keychain 或 DPAPI。 [日志](evidence/desktop-isolated.log)|
|在临时副本中原样运行 `node --test tests/desktop.test.mjs`|15/15 通过，含中英文测试材料与真实双页 PDF 抽取。|依赖来自系统运行时，PDF.js **5.6.205**、canvas **0.1.100**、image-size **1.2.1**；目标分别为 **6.5.438**、**1.2.1**、**2.3.0**。PDF 用例仅覆盖原生文本、页码等断言。前 14 项与上一行重复；不能相加报成 29 项。 [完整结果](evidence/alternate-pdf-desktop-test.log)|
|对归档全部 50 个 `.cjs/.mjs` 用 `node --check`|50/50 语法检查通过。|未加载依赖、执行函数或检查 TSX。 [文件级结果](evidence/javascript-syntax.json)|
|在临时 SQLite 内按源码 DDL 走 v1→v10|23 张业务表。保留 v1 夹具笔记、来源关联，v4 关系 revision 已填，v10 更新笔记使旧 embedding 失效并改变 revision。integrity_check=ok，foreign_key_check 为空。|从 `initialize/migrate` 提取语句并展开两个固定 trigger 模板，使用系统 Python SQLite 驱动。未执行 Rust 业务初始化、模型/模板 seed、文件回滚、被杀时事务语义或并发升级。 [实际 SQL](evidence/schema-probe.sql) · [断言和字段表](evidence/schema-probe.json)|
|选定原版 `core-integration` 与 `upstream-import` 入口的真实 workflow|二者均未成功启动 Rust core，主流程 Not Run。|完整 HTTP 回合及上游迁移未验证。测试依赖的 mock HTTP 服务保持本地。 [本地工作流](evidence/core-integration-smoke.log) · [REST 迁移](evidence/migration-smoke.log)|
|`npm run test:ui`、`npm run test:packaged`|缺本项目的 Playwright/Electron/已构建产物；UI E2E、包启动 Not Run。|本报告没有本轮桌面截图、媒体播放实测、端到端延迟或视频渲染成功率。 [UI](evidence/ui-e2e.log) · [Packaged](evidence/packaged-test.log)|
|`sha256sum -c SOURCE-MANIFEST.sha256`|95 个条目中 53 个匹配，42 个不匹配。其余 147 个现有文件不在清单（含清单自己）。|整包逐文件计算结果固定了本次被评估的实际字节。42 个差异未能单靠 CRLF/LF 规范化解释。该清单可能对应另一阶段；无法给当前版本提供完整见证。 [原始核对](evidence/source-manifest.log)|

## 历史证据与等级边界

仓内 `docs/evidence/ui-validation.json` 有八条 passed 的历史 UI 场景，注明真实 Rust core、隐藏窗口、模拟模型、测试文件选择、替代单实例锁。`docs/validation.md` 自报 Windows 及早期 Linux 成绩，包括归档内没有附完整日志的若干套件。它们说明维护者曾针对相关行为做过验证，不能证明上传包对应的每一个现有功能在当前环境通过。相反，本轮 15 项替代依赖桌面模块测试与 SQLite DDL 的动态结果也只对各自断言负责。

因此，L4 的分子只收录本轮真实用户入口走到最终结果并验证的完整功能；组件绿灯、SQL 绿灯及 CI YAML 不足以提升该分子。能力状态、统一分母及产品化比率见 [05 三方矩阵](05_FEATURE_PARITY_MATRIX.md)。后续执行时先冻结构建哈希、模型版本和样例包，再将同一 E2E 同时绑定到 Feature、Issue、Task、Evaluation ID。

[原有测试定义索引](evidence/existing-tests.tsv) 罗列静态识别的 254 个 Rust test 标注或 Node test 调用；包括嵌套测试、迁移工程和平台条件用例，不是实际运行数。 [符号索引](evidence/symbol-index.tsv) 主要索引普通 Rust 函数和 JS/TS function 声明，箭头函数、宏展开、trait 派生等不在覆盖分母。 [HTTP API](evidence/http-api.tsv) 与 [主进程频道](evidence/main-ipc.tsv) 的注册位置可直接用来从界面逆向追踪。
