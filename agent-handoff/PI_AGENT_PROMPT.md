# 直接交给 Pi Agent 的启动提示词

复制下方整段。[个人桌面版最新复审](PI_DESKTOP_REVIEW_20261215.md) · [复现命令](PI_DESKTOP_REVIEW_20261215.md#run) · [通用手册](PI_AGENT_GUIDE.md)

```text
请直接在 E:\electron\notebook\open-notebook-rust 当前工作树继续 R3 开发。先读 AGENTS.md、AGENT_START_HERE.md、agent-handoff/STATE.json、agent-handoff/PI_DESKTOP_REVIEW_20261215.md、agent-handoff/PI_AGENT_GUIDE.md 和 agent-handoff/WORKLOG.md 最近记录，按原有任务表、依赖图和验收标准执行。先核对 git status、HEAD、未跟踪文件与实际二进制。当前提交 64af6e2 不能单独代表最新工作树。保留已有工作。

用户只做个人本地桌面版，按 STATE.release_scope 排除 T27、T28、T32。多人协作、云同步、移动端不派工、不计入缺口，也不等待相关资源。保留桌面音频、模型连接、本地副本、备份与恢复。

运行 python scripts/check-handoff-consistency.py 和带 --self-test 的自测。按最新复审第 6 节构建并跑八份脚本。上轮五份 34 项保持通过；desktop-audit-20261215 三份 20 条断言（slide-roundtrip 8/8、measurement-copy 8/8、desktop-plan 4/4）现已全绿，保留为回归。若当前代码已变化，继续仍可复现的项，保留已通过的回归。

当前断点为 R3-T17（T16 导出资格/页同步/核心起草、并行 T15/T20、schema v53 已闭环，回执见 agent-handoff/verification/gates-20261215/r3-t16-desktop/）。先读 STATE.json 的 checkpoint 与下一张任务卡，按 §8.1 RED→GREEN 推进。

T12/T31 性能已单独复测：候选高频词 0.56–0.65×、质量不变；慢状态门槛按实失败，安静时段复测与导入阶段内部计时仍未做，回执见 agent-handoff/verification/gates-20261215/perf-candidate-r3/。

指定一名集成者负责共享路由、类型、迁移、任务注册、回执和台账。按领域拆分页面修订、证据校验、导出、比较和学习逻辑，避免继续向 App.tsx、slides.rs、api.rs 和 comparison.rs 堆代码。参考 E:\electron\notebook\DeepTutor-main\DeepTutor-main 与 E:\electron\notebook\open-notebook 的本地源码，不修改参考项目。

先证明失败再改生产代码。补正式回归、成功对照和异常恢复，按手册第 8、9 节执行门禁。不要通过改正确答案、降阈值、吞异常或跳过失败项获得通过。使用临时工作区与本机模拟服务，未授权时不调用真实付费模型、发送用户资料、安装发布、提交或推送。保留真实人工评审和平台实测边界。完成后同步原有 STATE、WORKLOG、任务和回执，报告交付项、实测值、未覆盖风险及下一条可执行命令。遇到外部条件只暂缓相关验收，继续其他本地工作。
```
