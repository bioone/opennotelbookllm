# 随包验证记录

2026-12-07，在 Linux x64、Node v24.22.3 运行。源码和测试驱动的指纹在 [基线回执](baseline/receipt.json)，实际命名断言及测试数在 [TAP 原文](baseline/core-process.tap)。

|检查|本次结果|覆盖内容|
|---|---|---|
|node scripts/review-baseline.mjs --out <新目录>|通过 · 退出 0|生产 CoreProcess.stop 关闭持有临时 SQLite 文件的进程，一项实际断言通过。|
|node tests/baseline-receipt.mjs|通过 · 退出 0|正常断言、临时副本中反向断言、缺少测试文件的子进程退出码分别是 0、1、2；输入及日志哈希经复验。|
|node --check agent-handoff/checks/source-identity.mjs|通过 · 退出 0|桥接验收脚本可解析。|
|node agent-handoff/checks/source-identity.mjs --fixtures-only|通过 · 退出 0|两个不同的 PDF 各自与随包原始字节摘要相同。|
|Python 重建；Poppler 提取与 72dpi 渲染|通过|生成器在临时目录重建的 A、B 逐字节等于样本。两个 PDF 的标题文字相同，页面像素摘要各自匹配记录且彼此不同。[样本原始记录](../fixtures/verification.json)|
|node agent-handoff/checks/source-identity.mjs|前置缺失 · 退出 2|执行停在加载锁定版 Playwright。当前环境也缺少 cargo 和已构建的 Rust 核心；桌面产品断言仍待在开发机执行。|

桌面脚本通过测试对话框选择两份固定 PDF 后调用真实桥接，不需要模型凭据。正常通过时应能分别读取原件，重启后仍可读到各自字节。对当前实现的故障判断来自生产中按页文本哈希全局去重的代码和两份夹具的提取实验。修复后的实测、旧库迁移回归、单本交换、整库恢复和 UI 回归由实施者补录。历史评审的其他命令输出保存在 [评审证据](../review/evidence/command-results.json)。

## 2026-12-10 十步门禁归档

以下为本机（Windows x64、Node v26.13.1、cargo 1.100.1、Electron 45.6.1，含本机 ffmpeg/ffprobe）逐批次的十步门禁汇总，原始 JSON 已随仓库归档在 [gates-20261210/](gates-20261210/)。每份汇总含命令、退出码与断言原文；日志本体留在本机 `test-output/`（被 `.gitignore` 排除）。

|记录|覆盖|结果|
|---|---|---|
|[gate-20261209-full.json](gates-20261210/gate-20261209-full.json)|2026-12-09 全量基线|各项退出 0| 
|[gate-20261210-t11d.json](gates-20261210/gate-20261210-t11d.json)|T11-D（G15）|各项退出 0| 
|[gate-20261210-batch1.json](gates-20261210/gate-20261210-batch1.json)|批次一 T20-C/T09-B/T14-C|core 377/0、integration 310/310、UI 19 脚本 62 PASS| 
|[gate-20261210-ui-entries.json](gates-20261210/gate-20261210-ui-entries.json)|T09-D/T14-D 桌面入口|core 377/0、UI 22 场景 65 PASS| 
|[gate-20261210-batch2.json](gates-20261210/gate-20261210-batch2.json)|批次二 T20-B/T05-B/T09-C（v44/v45、bundle v20）|core 385/0、integration 314/314、UI 23 场景 66 PASS| 
|[gate-20261210-batch3.json](gates-20261210/gate-20261210-batch3.json)|批次三前两票 T11-E/T15-E（v46/v47）|core 385→392/0、integration 321/321、UI 25 脚本 68 PASS| 
|[gate-20261210-batch3b.json](gates-20261210/gate-20261210-batch3b.json)|T21-A（bundle v21）|core 394/0、integration 324/324、UI 26 脚本 69 PASS| 
|[gate-20261210-batch4.json](gates-20261210/gate-20261210-batch4.json)|T22-B（v48）|core 398/0、integration 327/327、UI 27 脚本 70 PASS| 

逐轮 regrade（48 项范围内 35/11/2 → 46/0/2）与每轮依据见 [regrade-20261210.md](regrade-20261210.md)；同时期的项目级审查归入 [评审目录](../review/)：`OPEN-NOTEBOOK-PROJECT-REVIEW-2026-12-09.md`、`OPEN-NOTEBOOK-KEEP-CUT-REVIEW-2026-12-10.md`、`OPEN-NOTEBOOK-RUST-ROADMAP.md`。尚未运行的发布级验收（E01–E24）仍为 0/24，需要真实付费模型、当前提交的安装包与 macOS/Linux 环境。
