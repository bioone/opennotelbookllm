# Coding Agent 入口

从根目录的 [AGENT_START_HERE.md](AGENT_START_HERE.md) 开始，先运行 `python scripts/check-handoff-consistency.py`（R3 台账一致性门禁，可加 `--self-test` 验证它能拒绝注入的冲突队列）。活动队列是 [R3 backlog](agent-handoff/review/development_backlog.json)（35 张卡），首个产品代码任务是 R3-T02；R1/R2 已归档到 `agent-handoff/history/r1r2-2026-12-11/`，不再作为指令来源。

检查 [当前断点](agent-handoff/STATE.json)，直接推进当前实现票，并把下一位 Agent 的恢复位置写回该文件。源代码和测试命令以本工作树为准。
