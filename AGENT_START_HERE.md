# Open Notebook RS 开发交接 · 从真实 PDF 导入开始

> **状态更新（2026-12-11，R2 基线）**：本仓库当前按 `../opennotebook-review2-agent-package-2026-12-10.zip` 的 review/ 作为唯一任务依据：`agent-handoff/review/feature_matrix.json` 与 `feature_matrix.csv`（67 项功能）、`development_backlog.json`（R2-T01 … R2-T26）、`issue_register.json`、`evaluation_plan.json`、`task_dependency_graph.json`、`id_aliases.json`。本次交接时的实现状态：**SQLite schema v50、备份 bundle v22**，STEP 证据逐票在 `agent-handoff/verification/gates-20261211/`，运行台账在 [`agent-handoff/STATE.json`](agent-handoff/STATE.json)。**T03-A 等旧队列（T01–T24）是历史参考，已由 R2 卡取代；新 Agent 不要从 T03-A 重新开始。**机器可跑的一致性门禁：`python scripts/check-handoff-consistency.py`。判据提醒：评审反例脚本**退出码 0 表示缺陷仍存在**（脚本自身反向断言失败才会非 0），exit 0 绝不算修复通过；只有对应契约测试修复前 RED、修复后 GREEN 并有回执才算。

你接手的是一款本地优先的研究笔记桌面应用。用户在 Notebook 中组织来源，向选定材料提问，沿引用回到原文，把答案保存为笔记，随后生成可编辑成果。沿用当前 Rust 核心、SQLite、Electron 和 React。此包已包含工作树、两把依赖锁、评审、任务和验收输入；从本文件所在目录运行命令。首轮交接的 T03-A 已完成并封存为历史；当前待办以 R2 台账为准。

## 可直接发给开发 Agent 的指令

> 读取根目录 AGENT_START_HERE.md 和 agent-handoff/STATE.json，在此仓库直接改代码。用随包基线确认运行环境，先跑 `python scripts/check-handoff-consistency.py` 核对台账，再从 `agent-handoff/review/development_backlog.json` 里第一张未 verified 的 R2 卡开始（T03-A 是历史，不再重跑）。先用两份真实 PDF 建立失败用例，再修导入、迁移和恢复，运行验收并记录结果。之后按队列推进能独立验证的票。每张票完成或遇到具体阻塞时，更新 STATE.json，写明改了什么、跑了什么、还差什么，以及下一位从哪条命令继续。

## 第一次打开仓库

1. 读 [当前状态](agent-handoff/STATE.json) 的当前票及断点。首次从本包接手时，工作树保留上传源码中的 242 个原文件，新增部分为交接资料、测试工具与测试输入。以实际工作树为准接续别人的改动。
2. 在根目录运行下面两条快速检查。第一条执行真实的核心进程关闭断言，还在临时副本内验证失败与缺前置会得到不同退出码。第二条核对两份 PDF 的字节与清单。两者无需模型或 npm 下载。
3. 读 [T03-A 详细实施卡](agent-handoff/tasks/T03-A.md)。打开其中的 Rust 导入与存储入口、SQLite 升级逻辑和现有测试，执行下节真实路径。首次改动的目标是一次正确的文件导入、读取和恢复；当前同页文本去重会混淆不同原件。
4. 若从仓库以外接收此 ZIP，先解压并进入唯一的顶层目录 open-notebook-rs。若工具要求 Git，按该工具的普通工作方式导入此目录。开始前无需寻找旧对话。

~~~bash
node tests/baseline-receipt.mjs
node agent-handoff/checks/source-identity.mjs --fixtures-only
~~~

要留下本机基线回执，执行下条命令。重复运行时换一个新的目录名。生产断言的 TAP 输出和含输入哈希的 receipt.json 都在该目录。

~~~bash
node scripts/review-baseline.mjs --out test-output/baseline-001
~~~

## 首个产品改动与红绿判据

**场景**　同一笔记本先导入 A，再导入 B，最后把 A 改名再导入一次。A/B 的提取文本均为 “Figure 1. Same extracted caption.”，柱状图长短不同。在新建数据库、旧库迁移和备份恢复场景分别核对身份；现有引用应继续指向原来的来源及分块。

|操作|必须观察到的结果|
|---|---|
|导入 A、B|两次作业均完成，提取文本一致、来源 ID 不同；能分别打开各自原件，读回字节的 SHA-256 与各自夹具一致。|
|再次导入改名的 A|复用 A 的来源 ID；笔记本仍只有两个来源。|
|关闭应用并重开同一工作区|列表仍有两项。分别读取 A/B，得到各自的原件字节。|
|升级旧库、再做备份往返|旧来源、分块和引用的 ID 保持可用。新来源的身份在恢复后仍可靠。缺原件的历史资料保留可证明的文本和状态。详细测试矩阵见 T03-A。|

**工作顺序**　先在原版运行附带的桌面桥接验收，记录第一个失败断言及导入作业状态。给核心的导入/迁移测试补等价的失败场景；按详细票修改生产路径后重跑。在有 Node、Rust 和桌面运行环境的机器使用两把锁，按下列顺序运行。Node 和 Rust 版本可参照 [现有 Windows CI](.github/workflows/desktop-build.yml)。若平台要求图形会话，可使用已有桌面会话或 Linux Xvfb。

~~~bash
npm ci
cargo build --locked -p open-notebook-core
npm run build:web
node agent-handoff/checks/source-identity.mjs
node --test tests/source-imports.test.mjs tests/source-library.test.mjs
cargo test --locked --workspace
npm run typecheck
npm run test:integration
npm run test:ui
~~~

桥接验收依次查找 target/debug 和 target/release，支持自定义 CARGO_TARGET_DIR；设置 ON_CORE_BIN 可明确指定本次测试的二进制。脚本使用临时工作区，从文件选择的桌面桥接向下经过文件提取、Rust 作业、SQLite 和原件读取；选择文件对话框由测试代填。该脚本覆盖表格前三行；第四行须在实施时添加迁移和恢复回归。包内当前测试记录见 [验证结果](agent-handoff/verification/RESULTS.md)。记录真实断言失败、工具链缺失或桌面无法启动的具体原因，只有执行到产品断言并通过才能标成已验收。

## 从代码哪里进入

|问题|先打开|应追到的状态|
|---|---|---|
|文件何时成为来源|[Electron 文件导入](apps/desktop/electron/file-imports.cjs)、[Rust 导入作业](crates/notebook-core/src/source_imports.rs)、[暂存文件](crates/notebook-core/src/source_imports/files.rs)|选中的文件、提取页、托管原件、作业完成时返回的 source_id。|
|为什么旧实现合并|[来源插入和结构升级](crates/notebook-core/src/store.rs)、[原件登记](crates/notebook-core/src/source_imports/assets.rs)|查 insert_library_source_with_id、sources.content_hash 的 UNIQUE 约束和相同 ID 再装入另一份 PDF 的处理。|
|怎样保证恢复仍正确|[单本交换](crates/notebook-core/src/transfer.rs)、[整库备份](crates/notebook-core/src/workspace_backup.rs)|分别验证含原件与仅含提取文本的两条恢复路径。|
|接下来的问答和笔记|[聊天规划](crates/notebook-core/src/notebook_chat.rs)、[桌面应用](apps/desktop/src/App.tsx)、[任务卡](agent-handoff/tasks/chat-and-notes.md)|实际发给模型的消息与预算、已提交的回答、保存后留存的证据、打开原文的服务端判断。|

## 默认开发顺序

|顺序|下一项用户可见结果|结束条件|
|---|---|---|
|1 · T03-A|同文异图 PDF 可分别读取|上述 A/B/改名 A/重启通过；为旧库和两种交换路径提供独立测试。|
|2 · T06-A|4K 配置的聊天请求能装进实际窗口|在 mock provider 收到的消息和输出额度上断言，覆盖流式、缓冲、中文和超窗；既有大窗口的 201 个引用往返继续通过。|
|3 · T08-A|从回答保存笔记，稍后可核对当时的引文|保存按已提交消息取证；重开、编辑、删除原会话和交换后，仍按任务卡展示原答快照或相应状态。|
|4 · T08-B|从笔记引文打开经核对的当前来源|服务端按笔记本与来源身份核验；对只有历史快照、只有当前文本匹配、能证明原件相同分别提供准确操作。|
|后续|[24 项父任务的实施队列](agent-handoff/QUEUE.md)|按对应父任务的依赖、验收指标和实际通过的测试推进。每个切片单独记录；子项完成后再核对父任务其余条件。|

上表是单 Agent 的默认顺序。多人开发时，T06-A 与 T08-A 可以并行；T08-B 要等 T08-A 的快照契约。涉及同一 SQLite 迁移的改动须依据集成分支上最新版本顺序合并。T04 的坐标能力决定何时能宣称“精确框选原文”；能读到正确原件即可先交付 T03-A。完整桌面构建和目标平台发行验收可沿 T01 继续推进。

## 每次交接要留下什么

更新 [STATE.json](agent-handoff/STATE.json) 的 current_ticket、tickets、runs 和 next_action。每条运行写命令、平台、退出码、实际断言、回执路径；对缺工具链或依赖的项目写清原因。若在改动中间切换 Agent，把已改文件、最后一次真实失败和下一条可执行命令放进 checkpoint。新 Agent 应能从该处继续，不必再做一轮全库评审。

**每张票收尾必须跑一次全量门禁**，而不是只跑这张票自己的测试文件。T09-A 到 T18-A 十张票就是这样各自只跑了自己的一个测试文件，漏掉了一处桌面白名单缺失（作品的「恢复此版本」按钮调用的路由不在允许清单里，按钮始终不可用），直到 T18-A 之后重跑全量门禁才暴露。全量门禁至少包含：`cargo test --locked --workspace`、`npm run typecheck`、`npm run test:integration`、`npm run test:desktop`、`npm run test:baseline`、`npm run test:release`、`env -u ELECTRON_RUN_AS_NODE npm run test:ui`；各步退出码逐条写进 `runs`。

**修改 Rust 生产源码或 Cargo 清单后，先运行 `cargo build --locked -p open-notebook-core`，再运行 Node 测试。** 集成、桌面与 UI 测试默认加载 `target/debug/open-notebook-core.exe`。使用独立的 `CARGO_TARGET_DIR` 构建时，用 `ON_CORE_BIN` 指定刚构建的核心。只修改 crate 下的 `tests/` 集成测试时，运行相应的 `cargo test` 目标即可。

**新增迁移版本时，同步更新启动接受的版本范围和现行版本断言。** 用 `rg -n -C 3 'schema_meta|PRAGMA user_version' crates/notebook-core/tests tests` 查找迁移 fixture，再用旧现行版本号补查跨行断言。历史 fixture 设置的旧起点继续用于验证迁移。验收覆盖旧库升级及按新版本再次打开工作区。

需要某项设计背景时，从 [24 项详细 backlog](agent-handoff/review/development_backlog.json)、[依赖图](agent-handoff/review/task_dependency_graph.json)、[验收指标](agent-handoff/review/evaluation_plan.json) 定位到对应任务。产品原意保存在 [原始委托](agent-handoff/review/original-brief.txt)，全量评审从 [执行摘要](agent-handoff/review/00_EXECUTIVE_SUMMARY.md) 进入。
