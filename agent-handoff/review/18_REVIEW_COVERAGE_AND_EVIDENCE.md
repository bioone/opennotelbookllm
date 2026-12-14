# 审查覆盖、运行证据与限制

## 输入和读取范围

最新 ZIP SHA256 `66ef48d48c44127b765f653cc2b93b466d220cd77f9d569b0bb001e17048c0e0`，746文件，15,979,869字节；对R2增加56、修改88、不变602，无删除。两个评审brief逻辑内容一致，原文件与哈希均保留。本轮源码未改。

全体文件均清点摘要；有记录的定向源码/测试/配置读取共 **101 个不同文件**。其余标inventory_only；测试执行可覆盖额外代码路径，但不表示逐行审完746文件。read_files_root和三个子审查ledger保留读取范围，未对上游或本产品做全仓形式化证明。

上游16个固定commit源码/许可对象及14个Google官方页面定向核查；未登录/运行上游产品。相同commit的上轮研究明确继承。

## 独立命令结果

| 门禁 | 结果 | 解释 |
|---|---|---|
| npm ci | 成功 | 工作副本安装，产品源未改 |
| cargo build --locked | 成功 | 新二进制用于独立HTTP探针 |
| build:web | 成功 | TS与Vite，存在bundle大小提示 |
| desktop tests | 23通过 | 桌面逻辑/fixture |
| guards | 20通过 | 静态/契约护栏 |
| baseline重跑 | 9通过、2跳过 | 首次缺cargo失败保留；后安装工具链重跑 |
| Rust workspace | 396通过、5失败、2ignored | 5项需非环回地址，环境不具备；命令仍exit101 |
| integration | 368通过、7失败 | uv_interface_addresses限制；命令仍exit1 |
| release | 13通过、5失败、3跳过 | 5项Windows harness因Linux平台NotRun触发fixture断言；非真实安装失败证据 |
| 31个UI脚本 | 27通过、3失败、1超时 | 逐项独立继续，未由一个失败中断后续 |

UI正常路径包括workspace、DocBlocks、引用拒答、context、数据表、导图、测验、学习概览、短视频、信息图、叙述视频、电影视频、视觉问答、聊天设置、通知、EPUB、标签、连接器、复制、笔记/作品历史、Ask引用、slides、来源导览和研究。这里的通过只限各脚本真正执行的固定输入断言。

## UI失败边界

- smoke：240秒超时，在后段生成洞见操作未完成。前段通过记录保留，未执行后段不算通过。
- render-stability：rAF p95=1017ms处失败；隐藏headless窗口可能影响计时，根因未经对照证明。后续DOM identity/点击/宽度命中未执行。
- document-import：原件双ID/同抽取文本已过，蓝柱像素检查得到白底。等待alpha=255不足以确保renderTask完成；需根因对照，不说原件身份退化。
- podcast-voice：首次预期第一条引用未出现；实际暂停时间可能越过段边界，缺point/timeline诊断。后续音频/恢复/重启断言未执行。

## 独立诊断

核心4个真实HTTP反例、Studio3个真实HTTP行为与1个实际selector提取、Studio实际prompt捕获、grader实际函数4项诊断。临时DB trigger只作用探针数据。原日志和脚本在evidence/contributions。

**诊断exit0 = 成功观察到问题，不能记产品验收通过。** scope初始读取窗口只有源码+SQL调度投影，完整API竞争未跑。音频是可解码fixture，未声称实际听到错误TTS。语义支持、教学效果、真实音视频质量均未知。

## 证据来源区别

1. 本轮独立执行：runs/ui/contributions回执，有新源码/二进制绑定。
2. 提交者自带：project/agent-handoff/verification，保留原时间/平台，不能自动等同本轮独立通过。
3. 历史R2：history完整包，保持历史日期。
4. 设计提案：contracts/tasks/evaluation，全为未实施。

155条历史path/hash绑定93与当前一致、62不同；这可能由后续共享文件改动产生，不证明伪造。最终manifest重新绑定本包完整文件。

真实模型、同题Google横评、上游运行、当前性能独立复测、Windows/macOS实际安装物均 **Not Run**。没有人为把这些写成0分或通过。
