# NotebookLM / Gemini Notebook 产品需求更新

本轮核查日期2026-12-11。官方当前使用Gemini Notebook名称；沿用用户NotebookLM称谓讨论目标。只读取公开官方帮助/博客，未登录实际账户操作，也没有把Google未公开的模型、索引和内部agent设计当事实。

原G01–G67保持定义和分母。14个本轮官方来源、核查日期及适用功能见 [google_updates.json](google_updates.json)。其他行保留上一轮核查日期，不称全部67项本轮实测。

## 按用户结果组织需求

| 领域 | 需要完成的用户结果 | 我们的关键差距 |
|---|---|---|
| 资料 | 多种来源进入同一本，可选择、刷新、撤权、回查 | 复杂解析gold、外部连接和版本一致性 |
| Chat | 用选定来源回答，引用可回原文，记录和笔记可继续 | 每主张支持、实际覆盖和真实质量 |
| Research | 调研问题、保留来源、审阅再入库、以后找回 | gap队列、候选正文身份、短事务与任务贯通 |
| Studio | 多种可编辑成果，历史、重开、导出与局部修改 | 内容计划深度与跨模态同版本 |
| Learning | 概览、题目、卡片、可交互活动 | 目标、独立作答证据、可解释评估与复习 |
| 产品化 | 任务中断后可追踪，隐私/权限清楚，跨平台可用 | 当前UI与真实安装物/模型验收 |

来源、研究与历史产物更新规则见[官方来源帮助](https://support.google.com/gemininotebook/answer/16215270?hl=en)；问答/引用/配置见[Chat帮助](https://support.google.com/gemininotebook/answer/16179559?hl=en)；报告与学习活动见[报告帮助](https://support.google.com/gemininotebook/answer/18323649)。

## 本轮三项修订

- [跨应用帮助](https://support.google.com/gemininotebook/answer/17003757?hl=en)现在描述有条件选择Gemini历史上下文，不能延用“聊天一律不同步”。来源、聊天与Studio的同步边界分别确认。
- [幻灯片帮助](https://support.google.com/gemininotebook/answer/16757456?hl=en)支持大纲审核、单页修订、删页、排序、重开；同时明确修订阶段不重新考虑sources。本地要求新画面/旁白/证据一致是我们的增强目标。
- [质量与速度公告](https://blog.google/innovation-and-ai/products/gemini-notebook/better-quality-speed-gemini-notebook/)描述已提交回答断线后继续完成。这个用户结果值得验收；不能外推为任意远程步骤检查点恢复，更不把厂商自己的质量数字当本项目成绩。

## 新增项独立登记

[G68漫画公告](https://blog.google/innovation-and-ai/products/gemini-notebook/comic/)发表于2026-12-08，包含来源驱动的漫画风格与修订。它进入扩展backlog，不回改旧67项分母。

[Gemini Apps Study notebooks](https://support.google.com/gemini/answer/16972047?hl=en)描述诊断测验、个性化短课和进度；这是相邻产品GX01，受History/平台条件限制。借鉴学习工作流，但不混作独立Notebook的既有功能达标。

视频三种形式、外部Apps调用、互动站点各有独立产品边界，详见google_updates.json的官方链接索引。功能可用性可能受账户、年龄、语言、地区、平台影响；实施时按目标用户条件重新核实。
