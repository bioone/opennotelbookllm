# Coding Agent 入口

从根目录的 [AGENT_START_HERE.md](AGENT_START_HERE.md) 开始，先运行 `python scripts/check-handoff-consistency.py`（R2 台账一致性门禁，T03-A 属历史不再重跑）。检查 [当前断点](agent-handoff/STATE.json)，直接推进当前实现票，并将下一位 Agent 的恢复位置写回该文件。源代码和测试命令以本工作树为准。
