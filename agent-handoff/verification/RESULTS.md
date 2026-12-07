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
