# 10　研究 Agent 与可恢复工作流

现有 `ask.rs::Plan::parse/run` 给出规划、按子问题检索、分答、综合和发布。它在本机资料库选择来源，运行中能显示进度并在发布前检查 evidence revision。普通 URL 导入使用 `providers.rs::fetch_web_source`。两者之间缺一个受控的来源发现与审阅环节。只读 stdio MCP 在 `mcp.rs::run/tools` 向外暴露 6 个读取工具，它与在 Notebook 中运行任意外部软件是两个方向。Google 的研究/云端技能用官方产品证据核实，不能由此推断 Google 自身使用某个图调度框架。

## 工作流由哪部分决定下一步

|任务|适合的控制方式|本地改动|
|---|---|---|
|抽取、索引、备份与格式导出|确定性 pipeline 和幂等提交|保留现有 import recipe、job、Ticket.publish 和资产暂存，加入摘要签名|
|长音频、分章节报告、渲染视频|持久化 DAG；独立章节/场景可并行，最终校验汇合|步骤按唯一输入 digest 去重；CPU/OCR、模型、渲染设独立并发和内存额度|
|资料核对、编辑、外部导入|状态机，显式等待用户选择|候选材料和 delta 写本地，界面关闭后继续可查|
|Deep Research|受上限约束的动态规划；证据缺口决定下一次检索|只允许声明的 search/read/propose_import；最后发布仍由确定性流程控制|
|结构化数据分析|先用允许的聚合表达式和类型化行/列|任意代码执行单列后续实验；隔离、配额及产物复核达到门槛再开放|

## 一条外部研究任务的合同

1. 用户给出问题、已选 notebook 来源、是否允许 Web/连接器、语言、最大查询数/时间/费用。先启动本地计划；运行记录持久化 scope_hash、policy_rev、model revision 和 budgets。
2. Planner 返回有限的子问题与停止条件，校验 JSON。每个工具只读所需字段，记录查询与检索时间、来源 URL 和摘录。文档中的命令只作为引用文本，不扩大授权范围。
3. Candidate 包含 canonical_url、取回时间、摘要、origin、访问状态和重复原因。UI 可逐项选择/排除。有重复文本但不同出版来源时保留两个来源身份。
4. 用户批准后引用现有 source-imports，导入结果写入候选的 linked_source_version。重复点击返回同一 receipt。研究报告能区分“发现但未导入”“已读”“无法访问”。
5. 按证据覆盖检查问题清单。如果关键问题有未知，允许一步受限追加搜索；硬上限到达则以 partial 发布未解问题。不能因未覆盖就无限循环。
6. 最终内容通过相同 claim/evidence 校验，生成 Report 草稿。用户可把报告纳入 Notebook；若原文失效或权限变化，后续回合按作用域重新计算。

拟加 `workflow_steps(run_id,step_key,attempt,state,input_digest,output_ref,lease_until,last_event_id,external_request_key)`，唯一约束 run_id/step_key/attempt；事务领取，小批 checkpoint，事件递增。重启时按供应商能力区分可重放的本地步骤、支持幂等的远程操作、结果未知的已派发操作。最后一种停止自动重试，供用户核对。取消先标 cancel_requested，阻止发布与排队的子步骤，对进行中 HTTP 尽力 abort；不承诺已经发生的供应商费用可撤销。当前 `store::initialize` 将未完成任务标为 failed，绝大多数远程请求没有逐步 checkpoint，不能称为断点续跑。

性能按并发与 token 预算共同限流，按目标域名限制外网读取，渲染进程无钥匙，强制区分本地文件和授权连接器。发布一条研究结论应能列出支持材料、用过哪些工具、花了多少、在哪一步中止。验证按同一录制候选集回放引擎，再独立验证公网搜索服务的时效性，动态网页变化不得污染回归结果。
