# 给 Pi Agent 的启动指令 · 2026-12-16 下午

[全项目复审](PI_REVIEW_20261216_PM.md) · [设计专项](UI_CRITIQUE_20261216_PM.md) · [交互示意](STYLE_REVIEW_PREVIEW_20261216.html) · [测试清单](PI_REVIEW_20261216_PM.md#run)

```text
请在 E:\electron\notebook\open-notebook-rust 继续开发个人桌面学习助手。先读 AGENTS.md、AGENT_START_HERE.md、agent-handoff/STATE.json、agent-handoff/WORKLOG.md 最近记录、agent-handoff/PI_REVIEW_20261216_PM.md、agent-handoff/UI_CRITIQUE_20261216_PM.md。保留已有工作树，不能只按 HEAD 23b627f 判断。R3 是唯一活动台账，R4 是增量和评估参考。排除多人协作、移动端和云同步。

当前下一票 R3-T19。运行 python scripts/check-handoff-consistency.py 与 python scripts/check-r4-integration.py --ticket R3-T19，先核对当前文件与实际断点。按下午复审第 8 节构建并复跑四份新增脚本，保留原样本回归。上午 32 项已通过，下午新增 27 条建议验收中 14 条未满足。不能只看退出码，要看每个失败字段和对照。

先做三条能独立验证的工作线。第一条按 R3-T19 修同一事实换个引用边界就算迁移的问题，统一跳过、延期、重开、今日安排和 ICS。第二条按 R4-T03/T12/T13 核对设备 A/B、条件、轮次、中英混合和统计显著性，防止两个指标同时变化时错判。第三条处理文风与授权。修正看不见说明却能误选的整行复选框，单次授权不得跨体裁、小节和轮次复用。两稿必须分别对齐原文，不能只比较两稿是否相同。材料解绑后停止下一次请求，第二稿在途撤销后不发布失效结果，已发计量保留。

用户要求高审美标准。打开 agent-handoff/STYLE_REVIEW_PREVIEW_20261216.html 看首次使用、偏好就绪和两稿对读。样稿用于评审，未连接产品逻辑。按当前真实规则、来源、预算和版本设计生产路径，补齐加载、失败、无数据、错误恢复和授权预览。不要把空白页面和置灰按钮留给用户猜测。用真实 Electron 和 Impeccable 在正常宽度、窄窗、深浅主题及缩放下验收。继续改善首页、文章排版和分层讲解，主线是让读者能从证据形成判断并解释新情境。

支持多 Agent 时按独占文件并行，集成者协调公共接口、事务、版本、测试和回执。每项先证明失败再改代码，保留有效正例及新反例。性能测量独占机器，保留真实慢轮。按 PI_AGENT_GUIDE.md 第 8、9 节做完整门禁。用临时库和本机合成样本，未经授权不发私人材料、不调用付费模型、不安装发布、不提交或推送。收尾同步原有 STATE、WORKLOG、任务和证据，报告实际结果、未跑条件与下一条命令。直接开始实现。
```
