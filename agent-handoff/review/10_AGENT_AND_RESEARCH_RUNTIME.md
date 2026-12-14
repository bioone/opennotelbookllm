# Agent 与研究运行时

## 当前状态

现有jobs/workflow_steps/job_events具备幂等、事件序号及unknown_remote，TaskCenter已有结果与有限恢复。研究报告先保存running，再tokio::spawn，关闭请求不等于取消任务；重启将中断报告标失败。R2-T14的“没有重开”问题已修，不重新建报告数据库。

剩余主要是不同入口语义不统一，以及确定研究缺陷：gap无结果提前break、候选同URL新正文错误复用、证据初始snapshot窗口、最终候选/报告半提交。先修这些，再抽取共享调度器。

## 建议能力服务

CapabilitySpec描述scope、输入schema、输出kind、所需模态、资源/网络channel、预算和重试性质。一个用户动作形成持久JobCommand，返回job与result_ref。React只展示进度，不能以当前页面状态重造后端范围。

研究分为计划/检索/读取/证据/综合/检查/发布。每gap有attempt与结果，全部gap耗尽、预算、最大轮数、取消是全局停止原因。no_hits属于一个gap，不应饿死后续gap；外部请求发出就记预算。

## 恢复语义

区分renderer断线、core退出、worker崩溃、远端请求已发但回执丢失。已完成安全步骤可复用，未知远端结果不得自动重放；用户明确重试应展示可能已产生费用。事件回放只是重建UI，不再次执行工具。

发布阶段短事务同时复核scope、写候选、完成报告。模型和网页请求不进入事务。运行进度和失败原因可以提前保存，完整成果头只有全部成功才切换。候选批准也独立校验用户读过的revision/hash。

## 借鉴 DeepTutor 的边界

TurnApplicationService的持久提交、subscribe_turn序号与worker_lost值得采用；当前Rust已有相近基础。不要把多agent数量当效果。上游Research有引用不意味着每claim已证实，worker_lost可重试也不等于任意调用exactly-once。

Book的READY块复用/partial可读对长生成有价值。PAUSED打开不自动续作，但非lazy COMPILING可能重开恢复；本地可选择显式继续，这是自己的产品决策。

任务T03–T06/T13/T21/T29与三份合同给出具体实施和验收。
