# 21　独立复测、失败解释与可重复证据

**审计日 2026-12-15。** [机器回执](verification/run_summary.json) 记录成功和失败、额外复测、二进制和日志摘要。[ZIP 清单](evidence/archive_inventory.csv) 为 2,505 个普通文件的路径、大小、SHA-256，另有 [668 个核心路径索引](evidence/worktree-index.csv)。分组静态检查、定向深读与执行验证覆盖不同层级，未宣称逐行审查所有历史文件。上传件无 .git，无法仅凭旧记录断言对应某提交。另建运行副本安装锁定依赖、编译和做 UI 诊断；复核 2,505 个既有文件相对解压原件的内容变更数为 **0**。

## 环境与计数

Linux x64 无显示服务器，Node 24.24.0，npm 11.21.3，Electron 45.6.1，Rust 1.100.1。使用项目工具链文件所指定的编译器，开发与测试 profile 关闭 debug symbols，5 个构建作业。npm ci 使用 --ignore-scripts，另执行锁定 Electron 的 install.js。构建走真实 Rust Core，测试用独立 SQLite 与回环模拟提供商。普通构建 SHA-256 `07194681815a9840f27e065ecc849d73b8414f0ca24c82aee540fdcc2c854dda`。工作区测试期间还观察到 `fa10aa5d94881de5ed7e4cc7f7aa9ccb0f03570f6f35cc8b3f5eed4953d8e5ed`；没有把所有进程冒称同一二进制。专门再次 build 并校验 freshness，在 071946… 下重复四组新探针，见 [重跑目录](verification/recheck/report-podcast-probes.json)。

这是工程诊断，存在并行负载、不同于 Windows 的运行环境和补跑。它不是一次完整串行、可发布的 Windows 14 步回执。仓内 `gates-20261215/r3-t16-desktop/RECEIPT.md` 和 STATE 的 14/14 是历史记录。以本次输入独立判定如下。

|命令/范围|本轮结果|解释|
|---|---|---|
|`python scripts/check-handoff-consistency.py` 及 --self-test|均 0，干净投影通过，8 类注入冲突均拒绝|核对唯一入口与版本，不验证内容|
|`cargo build --locked -p open-notebook-core`、再构建、导入 fixtures|成功，有编译警告|无生产改动|
|`cargo test --locked --workspace`|101，首个失败目标 egress_directed|随后带 --no-fail-fast 重跑|
|`cargo test --locked --workspace --no-fail-fast`|511 通过，5 失败，2 忽略，退出 101|三个目标需要非回环地址，均在此前置条件失败。未证明这些外发策略成立，也没有证明发生泄漏|
|`npm run typecheck`、`npm run build:web`|均 0|类型、前端构建通过|
|`npm run test:guards`、`npm run test:desktop`|20/20、28/28|后者和 UI 分开|
|`npm run test:integration`|567/575，退出 1|7 个网卡枚举 uv_interface_addresses 失败；大工作区用例在等待恢复宽屏时超时，单独复测仍超时|
|`npm run test:baseline`|复跑 9 过、2 跳、0 失败|第一次进程 PATH 未包含本地 cargo/rustc。修复 PATH 后通过。跳过的 2 条需要 Git 历史，ZIP 无 .git|
|`npm run test:release`|13 过、5 失败、3 跳，退出 1|Windows NSIS 框架在 Linux 先给平台阻塞，与测试预期不同；无安装候选，不能解释为安装失败或通过|
|三个 tests/eval 专项|24/24|首次 core 未就绪，2 条失败，构建后全部通过，与 integration 重叠|
|`npm run test:ui`|首个 smoke 退出 1|在引用回跳等待窗口宽度恢复处失败。其他 48 个脚本独立发起，不用它们“修正”整套退出码|

## Electron 的红例值得怎样解释

初轮按脚本计 **49 个入口，39 个退出 0，8 个非零，2 个在本次外部 100 秒限制时被中断**。其余 48 个以并发 2 独立执行，可能影响时序。测试 harness 代替系统单例锁和部分系统交互，实际运行 Electron、Rust 与 React，不能外推到可见窗口、操作系统安装、原生系统对话框。

|入口|后续受控复测|建议修法|
|---|---|---|
|ui-smoke、large-workspace|都停在 `tests/ui-citation-return.mjs:146`。在窄屏返回后等待 viewport 大于 1190 超时。大库单测重试也失败|记录内容尺寸、CSS 视口、缩放与当前焦点，分别测原生窗口和无头环境。不把这条超时当成搜索慢的测量|
|ui-render-stability|本次 p95 约 1016.7 ms，阈值 120 ms，`:182`|并发与后台窗口可能限制帧，保留失败，前台独占机器再测。无证据认定用户桌面必然卡顿|
|ui-learning-overviews、ui-job-notifications|放宽**外部进程时间**至 240 秒后原脚本均 0|记录分阶段时间。首轮 124 不算产品断言失败|
|ui-slide-export|脚本未传 --headless，在 Linux 报缺 X server。仅在临时脚本加入该参数后 0|按平台统一启动，保留可视 Windows 分支|
|ui-reading-selection:194、ui-learning-memory:111、ui-outbound-tools:88|原断言检查预填完成、初态文本、删除按钮。当场读取会失败。在独立副本仅在原断言前等待 2.2 秒，三份都通过|等待选区 ID、对应本数据加载完成、指定修订载入完成，再验内容。记忆面板曾仍显示“正在读取条目”|
|ui-wrong-answers:160/178/194、ui-learning-journal:206/236/287|重复失败；只延迟第一次观察，后续重开或跨日仍可能提前取值。在三处均延迟后各通过|新建显式 ready 状态及数据版本标记，用可控屏障强制旧响应晚到，检验焦点、草稿和版本。不能认定旧日志已丢数据|

诊断脚本 [第一轮](verification/ui_timing.py)、[第二轮](verification/ui_second_timing.py)、[第三轮](verification/ui_third_timing.py) 分别配套同名 .log。第二轮日志中的 OBS 标签使用同一目标行号，实际插入点以脚本为准。固定等待只为识别时序敏感性，绝不合入正式测试。正式验收仍要让无任意等待的原用户动作稳定通过，保留旧断言。

**原交接八脚本。** 取 `PI_DESKTOP_REVIEW_20261215.md` 第 6 节清单，统一 --check。observe、learning-invariants、continuity、learning-flow、slide-roundtrip、measurement-copy 原脚本为 0。desktop-flow、desktop-plan 原脚本缺 DISPLAY，临时增加 --headless 后均为 0。可确认旧反例的指定断言在本次运行条件下成立，下午文档写的「后三份预期失败」已不适用于最新这份代码。没有修改原脚本。

## 新增反例与重放

在解压项目根目录设置 REVIEW 指向外置评审目录。安装依赖、构建后运行。请让输出保存在**新的**验证目录。本包内旧 .json/.log 保持原样。

~~~bash
python "$REVIEW/verification/probe.py"
python "$REVIEW/verification/learning_policy_probe.py"
node "$REVIEW/verification/report-podcast-probes.mjs" --enforce
node "$REVIEW/verification/workspace-probes.mjs" --enforce
node "$REVIEW/verification/import_identity_probe.mjs" --strict
node "$REVIEW/verification/comparison_gc_probe.mjs" --strict
node "$REVIEW/verification/mixed_search_probe.mjs"
node "$REVIEW/verification/observe_db.mjs"
~~~

|证据|可验证断言与局限|
|---|---|
|[probe.log](verification/probe.log)|同会话删除后的旧回答回显、500 汉字遮短项、笔记换版不 stale、两道空题被判错且提示后错答没有帮助标记、负数缺失错位。读取 OBS。图表探针复用了原测试的准备片段，另检查了导出 HTML 字节相同，未执行其重启断言|
|[learning_policy_probe.log](verification/learning_policy_probe.log)|重复题跨 ID 与坏日期可改变 demonstrated。通过临时库人为构造时间边界，不证明日常会自发发生|
|[报告和播客](verification/recheck/report-podcast-probes.json)、[任务和分析](verification/recheck/workspace-probes.json)|分别 2/7、2/10 满足新条件，--enforce 均 1。含正常对照，13 项失败有共同根因；不是 13 个独立漏洞|
|[导入](verification/recheck/import_identity_probe.json)、[旧比较](verification/recheck/comparison_gc_probe.json)|均 1；人为改变提取输出或临时库版本关系，分别命中洞见错绑和旧版 200→404。不是在真人库执行，也不证明所有 PDF 都会漂移|
|[性能](15_PERFORMANCE_OPTIMIZATION.md)|10k/100k 合成文本真实 Core，100 万仅局部 SQL。不可混报。七份专项中 57 过 1 条网卡条件失败，不与其他套件相加|
|[研究样稿](verification/study.md)、[附录探针](evidence/DEEPTUTOR_SOURCE.md)|单独验证 HTML 与 ArticleSpec；外部 DeepTutor 部分纯计算探针。没有运行竞品整套产品|

## 独立的 R4 设计检查

在本包根目录运行。受控正反例只证明检查器能识别对应合成输入。产品需输出真实投影，不能拿样例代替采集。

~~~bash
python verification/test_ddl.py
python verification/check_article.py
python verification/scenario_contract.py
python verification/scenario_contract.py --check examples/scenario_traces.json
python verification/validate_delivery.py
~~~

`scenario_contract.py` 按 16 章的首节选材、首组作答、105 个输入与 104 个当前作品、写作隔离检查 3 份正例和 12 个变异。它只能验结果投影，不会自动证明原始请求和 UI。开发时把 `--check` 后的参数换成临时 Core、模拟提供方和 Electron 的真实捕获，并另验时序、授权和崩溃。`check_article.py` 和交付校验需 Python jsonschema；浏览器脚本另需 Playwright 与可用 Chromium。

**Not Run**　完整 100 万片段产品基准、真实付费与本地生成模型质量对照、人工独立文献金标、长期学习与写作实验、真实发布签名安装升级和跨平台恢复、用户个人资料迁移、完整竞品端到端测试。新增 R4 架构、外发隔离与所有新产品能力均未接入生产。
