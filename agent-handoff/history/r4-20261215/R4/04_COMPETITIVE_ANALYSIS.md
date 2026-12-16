# 04 · 竞品能替读者做到哪一步

**判断日期为 2026-12-15。** 对个人研究者，最有区分度的考题是三个月后拿一篇新论文回来，能不能说明它改变了自己原来的哪句话、依据在哪里、为什么当时会那样想，能不能在另一组数据上独立作出判断。一个能把材料生成网页的产品已经很容易遇到。一个能保留这次判断过程、让作者纠正系统并让下一篇讲义随之改进的本地工具，才值得持续维护。

本章访问 Google 旧入口、帮助页、产品公告，按固定提交读 Open Notebook 源码与测试。Google、Elicit、Zotero 为公开产品资料核查，未登录操作，未对比付费账号或生成质量。Open Notebook 只做静态追踪，未运行其服务和测试。无发布日期的动态帮助页统一以本章核查日为准。Google 公告日期指公告或开始推送的日期。下文“已发布”要求有公开操作说明或已上线确认，不代表所有语言、地区和账号均可用。厂商披露的成效不计入本项目实测。

DeepTutor 的提交、核心路径、功能实质和可迁移设计见[独立源码审计](evidence/DEEPTUTOR_SOURCE.md)。文中的本地 Rust 路径以 `crates/notebook-core/src/` 为根，前端以 `apps/desktop/src/` 为根。后文的“建议”“验收”是本项目的设计判断。

## 1. 用同一套用户动作比较

| 用户此刻要做什么 | 优先观察 | 本地可以复用的实现 | 取舍与验收 |
|---|---|---|---|
| 我只想用这几篇论文判断某句话 | Gemini Notebook 的来源开关、原句回跳，Open Notebook 的选材粒度 | `ask/grounding.rs:48–104` 对摘录建立修订与定位，`studio_evidence.rs:81–95` 约束原句唯一匹配 | 用户点某句话，应在一次操作后看见原文及限定条件。引用存在、语义支持、证据独立性分开显示 |
| 我已经读过其他专题里相近的论文 | Open Notebook 的多本检索，Google 的单本边界 | `ask.rs:39–96,524–546` 已有范围和检索模式 | 让用户显式选择两个本。候选显示所属本和原始版本，合并重复来源，避免跨本自动带入私人条目 |
| 我读了几段就卡住 | Gemini Notebook 的引导式对话与互动报告、DeepTutor 的阅读与路径 | `learning_overviews/model.rs:12–31` 的活动建议、`learning/path.rs:95,253` 的路径与继续学习 | 先解释当前段落中最小的障碍，返回同一位置。次日换一道问题看能否独立回答，不能仅凭打开活动判定掌握 |
| 我想把不同研究的结果放在一起 | Elicit 的抽取列与单元格证据，Google 的表格 | `research_reports/comparison.rs:217,463,596,869` 已有条件、单元格、文本、比对逻辑 | 卡住不可比的数字。相同数据集的二次分析不重复计为独立支持。保留研究者的覆盖判断并带理由 |
| 旧稿受新证据影响 | Google 的旧 Studio 成果保留，Elicit 的监测例程 | `research_reports/snapshot.rs:29,122`、`note_revisions.rs:239,479` | 生成改动建议与依赖清单。接受前旧稿不变，拒绝后同一证据不反复触发，恢复时可看旧依据 |
| 我想将研究写成自己的东西 | Open Notebook 的模板试运行，Zotero 的批注与回跳 | `transformations.rs:148,307`、`note_origins.rs:114,585`、`note_revisions.rs:239` | 本人原文、复制引文和 AI 草稿分开。用留出的同题材料盲选成稿，检查事实遗漏和编辑分钟数 |
| 我要在通勤中听懂一段方法 | Zotero 的逐句朗读，Google 的听众插问，Open Notebook 的音频分阶段保留 | `podcast.rs:175,254,308,425` 片段键、过期检查、改行与重试 | 先做好听到一句时能标记疑问、回到讲义和来源。暂缓拟人音效与实时多人对谈 |

## 2. NotebookLM 已更名，哪些产品判断也要更新

实际打开 [notebooklm.google.com](https://notebooklm.google.com/) 跳至 [notebook.google.com](https://notebook.google.com/)。Google 在 [2026-07-16 宣布改名](https://workspaceupdates.googleblog.com/2026/07/notebooklm-now-gemini-notebook.html)，保留独立产品。本文沿用用户熟悉的 NotebookLM 指称 Gemini Notebook。应分开理解它的三种动作。第一种是依据选中资料回答。第二种是把搜索所得的外部资料纳入本。第三种是调用工具生成文件或改稿。三者要求的数据权限和验证方法各不相同。

### 2.1 从选择资料到返回原文

| 能力与状态 | 官方可核查行为 | 适用于本地的决策 |
|---|---|---|
| [来源管理](https://support.google.com/gemininotebook/answer/16215270?hl=en) · 已发布 | 上传副本和可更新的 Drive 来源并存，五份及以上支持自动归类，可人工调整。普通网页主要导入文本，YouTube 使用转录文本。Google 文件的脚注、评论未必进入材料。更新或删除来源后，已有 Studio 成果保持原样 | 入口上把“文件已保存”“正文可检索”“表格可核对”“图片未处理”分开。对新版本计算依赖影响，维持旧稿原样并标明哪些结论需要复核。用户要求彻底删除时另行预览衍生物，不把历史保留当作免除删除的理由 |
| [问答和会话](https://support.google.com/gemininotebook/answer/16179559?hl=en) · 已发布 | 选择参与问答的资料，悬停看引文，点击回原位。可保存带行内引用和表格的回答，支持研究、学习引导、自定义风格与回答长度。材料太短时可能只引用整份来源 | 选中资料后展示实际进入请求的段落。整份来源只能作为文档级指针。若支持论断的句子缺失，就降级为“需核对” |
| [笔记](https://support.google.com/gemininotebook/answer/16262519?hl=en) · 已发布 | 新笔记出现在来源区，选中后可供问答和成果生成。旧 Studio 笔记需要转换。保存的回答移除引用后可编辑 | 每条笔记标识作者、来源、编辑区间和引用状态。普通编辑不能把旧引文默认为新句子的证据，也不能把已保存的 AI 文段默认为本人风格样本 |
| [笔记本与成果](https://support.google.com/gemininotebook/answer/16206563?hl=en) · 已发布 | 帮助页明确普通 Notebook 内不能同时访问多个本。Studio 可以查看若干成果的自定义提示词。导出到 Docs 或 Sheets 后的修改不回写原成果 | 单本作为默认范围。另给“也查我选择的专题”操作，跨本可发现新例证，不能推导出跨本可传记忆。导出稿回流走版本比对和用户确认 |
| [Fast Research 与 Deep Research](https://support.google.com/gemininotebook/answer/16215270?hl=en) · 受限发布 | [2025-11-13 公告](https://blog.google/innovation-and-ai/models-and-research/google-labs/notebooklm-deep-research-file-types/) 后，快搜可选结果导入，深研可在后台产生报告与已引、未引候选，用户决定导入哪些。深研有年龄和来源数量限制，可能只导入一部分 | 独立显示“已找到、已读、已纳入、被引用”四个数和排除原因。场景二新增五篇至少要能逐篇说明去向。由模型生成的检索报告不能与原文配对后算两次支持 |
| [教材与专业内容](https://blog.google/innovation-and-ai/products/gemini-notebook/new-access-textbooks/) · 受内容与权利限制 | 2026-10-29 公告介绍新增开放教材。用户添加指定教材，回答可返回原书。帮助页说明特定电子书当前只支持文本 | 借鉴“补一份可信前置教材”的操作。用户自行添加并标作背景，本次研究问题的实证结果仍需回到研究原文。个人版无需采购目录服务 |

**一条容易读错的官方说明。** 普通对话帮助说回答依据来源，同页的高级能力允许无来源工作并调用外部工具，页面还明确将这些高级功能标为早期实验。另据 [2026-12-09 质量与速度更新](https://blog.google/innovation-and-ai/products/gemini-notebook/better-quality-speed-gemini-notebook/)，所有用户可彻底关闭对话里的联网搜索，开启后也需明确要求才联网。两条说明针对不同操作路径。产品验收必须抓取实际出站请求，只有界面的“基于来源”标签无法证明数据边界。

### 2.2 生成一次之后，用户能做什么

| 成果 | 发布证据与限制 | 对本项目的启发和不宜跟随的部分 |
|---|---|---|
| 报告、学习指南、专题简报 | [Studio 说明](https://support.google.com/gemininotebook/answer/16206563?hl=en)列出 FAQ、学习指南、简报、建议和自定义格式。[报告页](https://support.google.com/gemininotebook/answer/18323649?hl=en)区分文档和交互式报告，支持调整模板、立即或稍后生成 | 先选“我需要解释/判断什么”，再确定阅读成本和形式。高质量报告要能说清一次重要分歧，格式菜单不能证明内容质量 |
| 交互式学习概览 | [2026-09-15 公告](https://blog.google/innovation-and-ai/products/gemini-notebook/new-study-tools-september-2026/)写分批推出，[10-16 回顾](https://blog.google/innovation-and-ai/products/gemini-notebook/three-tips-study-gemini-notebook/)确认已发布。Web 在 Reports 中选 Interactive，读者点 Add 加入建议活动。部分嵌入内容有年龄限制 | 本地已有类似章节与可选活动。更有价值的是在读者真正卡住的那一段设置一个辨析问题，答完回原段，不强制每章都有题 |
| 思维导图 | [操作说明](https://support.google.com/gemininotebook/answer/16212283?hl=en)支持展开、缩放、节点追问与下载 | 概念属于什么、要先学什么、谁反驳了谁是三类关系。思维导图只负责导航。前置边交给已有 `learning/relations.rs:191` 维护，研究争议交给带出处的论断 |
| 卡片、测验、对话式学习 | [2025-09-08 引导式学习](https://blog.google/innovation-and-ai/models-and-research/google-labs/notebooklm-student-features/)引入开放追问。[卡片帮助](https://support.google.com/gemininotebook/answer/16958963?hl=en)有难度、解释、保存进度、重练错卡及 CSV 下载。[2026-10-16 已确认](https://blog.google/innovation-and-ai/products/gemini-notebook/three-tips-study-gemini-notebook/)多选、填空、简答等新题型 | 分开存“我觉得会了”“我独立答对了”“我能在新情形下说清”。同一题反复重做变熟，不能充分说明会迁移 |
| 数据表 | [2025-12-18 公告](https://blog.google/innovation-and-ai/models-and-research/google-labs/notebooklm-data-tables/)及 Studio 说明确认按指令组织行列，导出至 Sheets 后表与引用分工作表 | 对一组研究按条件而非题目排序。导出保留稳定的行列与证据 ID，排序、筛选后仍能查回原表。无数据用未知值，不能静默补零 |
| 互动网站 | [2026-11-16 公告](https://blog.google/innovation-and-ai/products/gemini-notebook/interactive-sites/)及[操作页](https://support.google.com/gemininotebook/answer/18945748?hl=en)确认 18+ 网页用户可在聊天中提出站点需求，后台生成，在 Studio 打开。支持保留输入、选择和下载 | 网页生成已是有明确入口的产品能力。下载本身并不保证所有交互离线可用。我们的要求是断网重开、每个图上读数可追溯、换版本能解释变化、导出不带私人输入 |
| 音频 | [2024-09-11 首次介绍](https://blog.google/innovation-and-ai/products/notebooklm-audio-overviews/)及[当前帮助](https://support.google.com/gemininotebook/answer/16212820?hl=en)包含双人深入讨论、短讲、多角色沉浸等。可边听边查，加入音频提问只支持英语且只适用于新生成内容 | 中文专业用户先校术语、单位和脚本。听到数字能定位逐句稿与证据，比多角色音效更实用。只在用户选择的模型和预算内合成 |
| 视频 | [视频说明](https://support.google.com/gemininotebook/answer/16454555?hl=en)有生成前审核制作说明、短视频及电影化形式。后者限 18+ 且只支持英文。[2026-10-19 更新](https://blog.google/innovation-and-ai/products/gemini-notebook/co-create-slides-videos/)说明可跳过审核，也可先确认 | 讲解有时间顺序的变化时才考虑视频。先确认原理图、旁白、镜头与限定条件，再付出渲染费用。静态数值比较优先用表格 |
| 信息图与漫画 | [信息图](https://support.google.com/gemininotebook/answer/16758265?hl=en)提供方向、风格和 PNG 下载，年龄受限。[2026-12-08 漫画公告](https://blog.google/innovation-and-ai/products/gemini-notebook/comic/)和[帮助](https://support.google.com/gemininotebook/answer/19048732?hl=en)已有逐页修订 | 复用分镜建议与局部修订。科研数据图、坐标、缩写由确定性组件绘制。暂缓漫画编辑器 |
| 幻灯片 | [帮助页](https://support.google.com/gemininotebook/answer/16757456?hl=en)列出生成前审纲、逐页修改、删除、排序、PDF/PPTX 下载。有年龄与特定出版内容限制。页面明示修订时暂不考虑来源，修订会生成新稿 | 本地 `slides.rs:445,1216,1269,1425` 有证据复核、导出门槛与审核入口。保留这些能力，补“这次改稿让哪条数字或引文失去支持”。不能把文件打开成功当作修订已核验 |

### 2.3 近期发布与概念的分界

- [2026-06-08 研究升级公告](https://blog.google/innovation-and-ai/products/notebooklm/better-research-notebooklm/)中的高级推理、生成下载文件等最初只向部分套餐推出。当前[聊天帮助](https://support.google.com/gemininotebook/answer/16179559?hl=en)仍将运行代码、制作文件、版本化修改等高级动作列为实验能力。本地保留注册好的数值与可视化算子，先不开放任意代码执行。
- 2026-12-09 公告说明面向 Google AI 订阅者的模型升级、多步分解查询、计算、引用和断开后的后台完成。文中“几周内”接入 Gemini Decisions API 自动快慢分流属于预告，不可作为已普及能力。厂商 NotebookBench 的相对偏好和错误变化也不能用来推断特定中文综述的准确率。
- [用量说明](https://support.google.com/gemininotebook/answer/17670842?hl=en)按计算消耗给出预计用量和延后生成，另有周期上限。低成本借鉴是执行前给出预计调用量、预计出站范围和节省一档的选项。真实单价未知时显示未知，不能显示免费。
- [隐私说明](https://support.google.com/gemininotebook/answer/17004255?hl=en)区分普通使用、主动评价及不同账户条件。对本地单人版，“不喜欢这段”应默认只在本机生效。外发诊断需另选，报告修改记录也不应随诊断自动上传。
- 本次公开材料不足以确认它能够从编辑差异中学习跨体裁的个人文风、以无提示迁移验证长期掌握、按原始依赖精确撤销所有派生记忆。将这些列作**本地待验证的产品假设**，不武断宣称其他产品绝无同类能力。

## 3. Open Notebook 源码走读

读取 [lfnovo/open-notebook](https://github.com/lfnovo/open-notebook) 默认分支近期提交，固定到 [214788ab，2026-12-12 UTC](https://github.com/lfnovo/open-notebook/commit/214788ab66734d9e17d30a3a6c851472eaf0b382)。[pyproject.toml](https://github.com/lfnovo/open-notebook/blob/214788ab66734d9e17d30a3a6c851472eaf0b382/pyproject.toml#L1-L45) 声明 1.16.0，[更新日志](https://github.com/lfnovo/open-notebook/blob/214788ab66734d9e17d30a3a6c851472eaf0b382/CHANGELOG.md#L8-L36)将 2026-11-29 的该版本与之后的 Unreleased 明确分开。下述迁移 29、重试串行化和额度分类等属于后者，不能假设仅安装 1.16.0 就具备。以下链接均固定至上述提交。

### 3.1 一本笔记如何组织多种材料

[前端依赖](https://github.com/lfnovo/open-notebook/blob/214788ab66734d9e17d30a3a6c851472eaf0b382/frontend/package.json#L50-L54)为 Next.js 与 React。后端使用 Python、FastAPI、SurrealDB、LangGraph、Esperanto、content-core 和 podcast-creator。[笔记本页面](https://github.com/lfnovo/open-notebook/blob/214788ab66734d9e17d30a3a6c851472eaf0b382/frontend/src/app/%28dashboard%29/notebooks/%5Bid%5D/page.tsx#L64-L134)分别计算来源与笔记选择，支持单项与批量修改，桌面布局把剩余宽度给聊天栏。[类型定义](https://github.com/lfnovo/open-notebook/blob/214788ab66734d9e17d30a3a6c851472eaf0b382/frontend/src/lib/types/notebook-context.ts#L1-L8)给来源三个模式 off、insights、full，笔记只有 off、full。[聊天图](https://github.com/lfnovo/open-notebook/blob/214788ab66734d9e17d30a3a6c851472eaf0b382/open_notebook/graphs/chat.py#L21-L91)使用单个调用节点加 SQLite 检查点，和业务数据的 SurrealDB 分工清楚。运行这套后端会带来另一组进程、依赖版本和恢复边界。现成 Rust 工作区移植几条行为规则就能获得大部分收益。

一个重要细节是“保存到笔记”与“原始证据”具有不同语义。[SourceInsight.save_as_note](https://github.com/lfnovo/open-notebook/blob/214788ab66734d9e17d30a3a6c851472eaf0b382/open_notebook/domain/notebook.py#L407-L417)复制生成内容，设置 AI 类型，并可挂到某本。这个函数内看不到同时写入原文定位、来源版本和引用支持关系的步骤。它让成果可编辑，却不足以独立支持可追溯写作。另一个可取点是 [get_delete_preview 与 delete](https://github.com/lfnovo/open-notebook/blob/214788ab66734d9e17d30a3a6c851472eaf0b382/open_notebook/domain/notebook.py#L181-L326)区分仅属于当前笔记本的来源和仍被其他本引用的来源。建议本地删除前展示独占、解除关联、保留历史、需要重新判断的派生记忆四类影响，不把“删除这个本”自动解释为“遗忘本中出现过的所有人和主题”。

### 3.2 单篇精读、笔记本问答、跨本研究的三条工作流

| 入口 | 源码中的真实行为 | 值得保留的边界 |
|---|---|---|
| 对一篇提问 | [source_chat.py](https://github.com/lfnovo/open-notebook/blob/214788ab66734d9e17d30a3a6c851472eaf0b382/open_notebook/graphs/source_chat.py#L69-L143)向构建器传入 50,000 的材料预算。[context_builder.py](https://github.com/lfnovo/open-notebook/blob/214788ab66734d9e17d30a3a6c851472eaf0b382/open_notebook/utils/context_builder.py#L362-L509)尽量保留原文，原文单独超限时允许为洞察分出至多约 20% 的候选预算，再按剩余空间截原文并报告状态 | 可借鉴 available、truncated、missing、omitted_budget 以及按实际渲染文本计费。50,000 并非模型总窗口上限。连续截开头容易漏讨论末尾反例。本地 `source_guide/plan.rs:42,57,131,218` 的章节抽样与回执更适合长论文 |
| 对一本提问 | [build_notebook_context](https://github.com/lfnovo/open-notebook/blob/214788ab66734d9e17d30a3a6c851472eaf0b382/open_notebook/utils/context_builder.py#L262-L359)按选择读取原文或洞察，缺省时批量取洞察。按项读取失败可跳过。[Source.get_context](https://github.com/lfnovo/open-notebook/blob/214788ab66734d9e17d30a3a6c851472eaf0b382/open_notebook/domain/notebook.py#L524-L544)的 short 只有 ID、标题和洞察，long 才含全文。[构建接口](https://github.com/lfnovo/open-notebook/blob/214788ab66734d9e17d30a3a6c851472eaf0b382/api/routers/chat.py#L721-L746)返回字符和 token 估计 | 没有洞察时“已选短模式”不能证明模型读到正文。对本地界面分别呈现选中了什么、模型看到了什么、没读到什么。用户指定的关键论文没读到时先报告缺口 |
| Ask 研究问答 | [API 层](https://github.com/lfnovo/open-notebook/blob/214788ab66734d9e17d30a3a6c851472eaf0b382/api/routers/search.py#L139-L181)先校验检索范围，再找模型。[ask.py](https://github.com/lfnovo/open-notebook/blob/214788ab66734d9e17d30a3a6c851472eaf0b382/open_notebook/graphs/ask.py#L47-L161)由模型规划检索式，分支继承本的范围，每个查询向量召回最多 10 项，有结果时逐项提炼。[综合阶段](https://github.com/lfnovo/open-notebook/blob/214788ab66734d9e17d30a3a6c851472eaf0b382/open_notebook/graphs/ask.py#L169-L203)汇总子回答。[最终提示](https://github.com/lfnovo/open-notebook/blob/214788ab66734d9e17d30a3a6c851472eaf0b382/prompts/ask/final_answer.jinja#L13-L41)要求沿用完整文档 ID | 这条链查已收集的知识库。不能仅凭“Research”把它等同于联网深研。分支中丢失限定条件，最终仅凭子回答难以弥补。保留本地摘录、版本与最终发布前再验 |

逐级拆解有实际代价。设策略生成 k 个非空检索式，其中 m 个有结果且进入提炼，在成功路径上通常需 1 次规划、m 次提炼、1 次综合，另有查询嵌入。并行只能缩短等待，不能消除费用。Open Notebook 的 Strategy 用字段描述提醒五条，所查 [解析和派发代码](https://github.com/lfnovo/open-notebook/blob/214788ab66734d9e17d30a3a6c851472eaf0b382/open_notebook/graphs/ask.py#L89-L125)未见硬性长度裁剪。本地 `ask.rs:315–345` 已硬拒绝多于五条并去重，还可选择 text、vector、hybrid，`ask.rs:484–506` 能复核发给模型的材料，值得保留。短追问若已有足够的同版证据，优先复用原段，不必重新跑整条研究链。

**隐私上的差异。** 上游[范围解析](https://github.com/lfnovo/open-notebook/blob/214788ab66734d9e17d30a3a6c851472eaf0b382/open_notebook/domain/notebook.py#L839-L896)与[测试](https://github.com/lfnovo/open-notebook/blob/214788ab66734d9e17d30a3a6c851472eaf0b382/tests/test_ask_graph.py#L169-L241)均把缺省范围当全库。本地 `ask.rs:524–526` 也把空集合折为无特定范围。显式全库搜索可以保留。自动建议若原来选中的两个本都遭移除，应中止，绝不能自动退成全库。另看 `ask.rs:675–689`，单本才携带记忆。即使用户同意查多个本，也不推导出可以合并多个本的个人画像。

### 3.3 从导入到音频，哪些行为值得转成回归用例

| 代码链与查证依据 | 借鉴、反例与本地落点 |
|---|---|
| [source.py](https://github.com/lfnovo/open-notebook/blob/214788ab66734d9e17d30a3a6c851472eaf0b382/open_notebook/graphs/source.py#L196-L330)按配置传文档引擎、OCR、公式、图像描述和可选视觉端点，拒绝空提取。[后续步骤](https://github.com/lfnovo/open-notebook/blob/214788ab66734d9e17d30a3a6c851472eaf0b382/open_notebook/graphs/source.py#L349-L448)保存正文、可选提交向量化，再分发转换任务 | UI 切换引擎时，当前引擎用不到的选项应显示原因。运行前预览图像是否发给模型，失败后仍可读已解析的页。检查本地 `document_worker.rs`、`source_imports/` 与 `egress.rs:259`，无需把整个 Docling 栈设成启动依赖 |
| [分块](https://github.com/lfnovo/open-notebook/blob/214788ab66734d9e17d30a3a6c851472eaf0b382/open_notebook/utils/chunking.py#L365-L491)按格式分段，再针对过长段二次切分。[测试](https://github.com/lfnovo/open-notebook/blob/214788ab66734d9e17d30a3a6c851472eaf0b382/tests/test_chunking.py#L244-L357)覆盖中文、混合语言、超长小节、极短片段与过滤后不得清空 | 借鉴边界样本，额外测一行短图注含统计显著性或分母的情况。短不代表没信息。保留页、图号、表头与脚注位置，再拼到邻段 |
| [Transformation 实体](https://github.com/lfnovo/open-notebook/blob/214788ab66734d9e17d30a3a6c851472eaf0b382/open_notebook/domain/transformation.py#L9-L29)、[试运行 UI](https://github.com/lfnovo/open-notebook/blob/214788ab66734d9e17d30a3a6c851472eaf0b382/frontend/src/app/%28dashboard%29/transformations/components/TransformationPlayground.tsx#L27-L128)、[执行图](https://github.com/lfnovo/open-notebook/blob/214788ab66734d9e17d30a3a6c851472eaf0b382/open_notebook/graphs/transformation.py#L27-L99)将全局说明、模板、材料分开，用户指令作为变量进入固定模板。拒绝空输入，检查截断和空输出，在有来源时保存洞察 | 本地 `transformations.rs:148,307` 及 `providers/streaming.rs:51–87` 已有模板拼接、试运行和结束原因检查。下一步是给“对比、教学解释、决策”各留一组输入与人工改稿，变更模板时查看同材料下的差异、成本和证据损失 |
| [转换 API](https://github.com/lfnovo/open-notebook/blob/214788ab66734d9e17d30a3a6c851472eaf0b382/api/routers/transformations.py#L94-L125)优先请求设置，再取模板模型。[模型供应](https://github.com/lfnovo/open-notebook/blob/214788ab66734d9e17d30a3a6c851472eaf0b382/open_notebook/ai/provision.py#L24-L42)却在估算超过 105,000 token 时先挑长上下文模型，甚至先于显式模型。[默认模型](https://github.com/lfnovo/open-notebook/blob/214788ab66734d9e17d30a3a6c851472eaf0b382/open_notebook/ai/models.py#L329-L355)还有回退 | 这是两层决策的真实顺序。未证明上游一定外发，但“我选了本地模型”不能只在最上层兑现。验收时选本地小窗口模型并配置外部大模型，超窗后只能缩小输入、拆分或要求另行授权，外部调用计数必须为零 |
| [节目任务](https://github.com/lfnovo/open-notebook/blob/214788ab66734d9e17d30a3a6c851472eaf0b382/commands/podcast_commands.py#L147-L250)分别解析大纲、逐字稿和语音配置。[音频合并异常](https://github.com/lfnovo/open-notebook/blob/214788ab66734d9e17d30a3a6c851472eaf0b382/commands/podcast_commands.py#L417-L459)在依赖回传特定错误时仍先保存稿件和大纲，再判任务失败 | 让本地 `PodcastLineEditor.tsx` 给出“保留稿件，只重试音频”。仅改一行时，未改片段不重付费。上游这段逻辑只证明一种失败分支能保稿，不保证任意崩溃点都能恢复 |

### 3.4 真正值得移植的五组测试

| 参考位置 | 上游测试具体约束 | 建议本地验收 |
|---|---|---|
| [迁移 26](https://github.com/lfnovo/open-notebook/blob/214788ab66734d9e17d30a3a6c851472eaf0b382/open_notebook/database/migrations/26.surrealql#L1-L103)、[迁移 29](https://github.com/lfnovo/open-notebook/blob/214788ab66734d9e17d30a3a6c851472eaf0b382/open_notebook/database/migrations/29.surrealql#L1-L47)、[计划回归](https://github.com/lfnovo/open-notebook/blob/214788ab66734d9e17d30a3a6c851472eaf0b382/tests/test_text_search_index.py#L140-L217) | 前者修复分组后截断排序，后者把带范围与不带范围的查询分开，避免计划退化。测试检查六类检索分支、回退后重现扫描、升级后结果与顺序一致，以及本之间的隔离 | 对 `library_search/lexical.rs:133,227,286,311` 测真实 SQLite 查询计划与访问行数，按冷启动、无命中、稀有词、高频词、限定本拆开。高频词扫描候选可能是合理选择，应结合实际读行、延迟和排序质量判断。不可直接照抄 SurrealQL 索引提示 |
| [Ask 测试](https://github.com/lfnovo/open-notebook/blob/214788ab66734d9e17d30a3a6c851472eaf0b382/tests/test_ask_graph.py#L96-L241)、[搜索 API 测试](https://github.com/lfnovo/open-notebook/blob/214788ab66734d9e17d30a3a6c851472eaf0b382/tests/test_search_api.py#L251-L353) | 丢空查询、跳过仅含推理的部分答案、向每个分支传递范围，错误的范围先于模型查找失败 | 伪造两个本里有同名相反结果，删去授权后重试。检查所有子查询、证据、最终引用、候选保存都未读另一本 |
| [重试处理](https://github.com/lfnovo/open-notebook/blob/214788ab66734d9e17d30a3a6c851472eaf0b382/api/routers/sources.py#L1173-L1232)、[并发测试](https://github.com/lfnovo/open-notebook/blob/214788ab66734d9e17d30a3a6c851472eaf0b382/tests/test_sources_api.py#L269-L339) | 同一来源两次并发重试只入队一次，测试断言 HTTP 200 与 400。状态查询故障则仍可入队。源码用进程内锁 | 在 `jobs.rs:350,383,436` 观察同一任务是否只产生一个有效结果。扩展到跨重启和已扣费但结果未落库。后者先显示状态未知并核对，不自动再扣一次 |
| [模型异常](https://github.com/lfnovo/open-notebook/blob/214788ab66734d9e17d30a3a6c851472eaf0b382/tests/test_empty_model_reply.py#L157-L233)、[额度测试](https://github.com/lfnovo/open-notebook/blob/214788ab66734d9e17d30a3a6c851472eaf0b382/tests/test_quota_no_retry.py#L62-L148) | 未完成一轮不应污染随后重试。余额不足与分钟级限流要分开 | 同时读任务状态和 `usage_ledger.rs:72` 记录，确认空回答不会入记忆、普通限流有界重试、永久额度不足停在明确原因。只看 HTTP 错误码不够 |
| [转换 API 测试](https://github.com/lfnovo/open-notebook/blob/214788ab66734d9e17d30a3a6c851472eaf0b382/tests/test_transformations_api.py#L80-L254)、[播客模板](https://github.com/lfnovo/open-notebook/blob/214788ab66734d9e17d30a3a6c851472eaf0b382/tests/test_podcast_templates.py#L22-L57) | 试运行选模、回退和不完整输出错误，以及模板能渲染 | 增加跨层用例，验证最终使用的真实连接和出站类型。模板渲染成功还要检查讲稿中单位、数字、条件和读音，没有真人盲听就保留“听感未验证” |

## 4. 两个容易被同类生成工具掩盖的参考

### Zotero 把阅读者刚才听到的那句话保留下来

[Zotero 9 发布于 2026-04-10](https://www.zotero.org/blog/zotero-9/)。PDF、EPUB 与网页快照可以逐句、逐段听读，读到哪里即可标记刚听过的句子，也能使用离线系统语音。[批注与笔记说明，2026-05-05 更新](https://www.zotero.org/support/pdf_reader)说明移入笔记时保留回原页入口和书目引用，外部改动 PDF 页序会影响定位。

这给本地工具一个成本更小的选择。先用现有 `PdfViewer.tsx`、`EpubReader.tsx`、`SelectionActions.tsx` 做“此句没听明白”。若朗读的是原句，直接回来源。若听到的是模型重述，先显示逐字稿与其证据，不把重述着色成原文。验收时替换一份增加封面的 PDF，旧锚点只能定位原版本或显示位置待确认，不能按旧页码跳到新页后声称命中。

### Elicit 让人查看一篇论文为什么被排除

[2026-11-06 版系统综述说明](https://support.elicit.com/en/articles/14759154-systematic-reviews-in-elicit)将研究问题、筛选条件、标题摘要、全文、抽取列和最终综合分开。排除理由有原文引用，允许人工覆盖，先在一小组论文上试列，再批量抽取。可查单元格支持语句。入选规模与最终报告实际覆盖规模有差异，不能把索引了多少篇作为综合了多少篇。[2026-09-30 更新记录](https://support.elicit.com/en/articles/14823097-changelog)进一步把监测新证据、更新成果和摘要通知做成可计划的例程。

本地优先的轻量版本可以完全由导入事件驱动。用户打开旧专题时看一张变化清单，只有出现可比的新证据才建议局部修改。没有外部搜索授权时，只处理已导入的五篇。每次明确显示新读几篇、改变几句、哪条证据仍有争议，不能自动重写用户结论。暂缓搭建全领域外部索引或无人值守的付费监测。

## 5. 把同一条研究判断带过四个工作区

下面用一个**合成问题**隔离产品差异。“这篇论文的随机五折成绩很高，能否证明模型换到从未出现过的新组仍然有效？”假设论文 A 只有行级随机五折结果，论文 B 改用整组留出，还改变了人群和样本构成。没有可直比的第二个数。以下是基于公开能力设计的对照试验，不是实际向各产品提问后获得的回答。

| 场合 | 让用户做的最短动作 | 观察哪些信息 | 还需本地工具补什么 |
|---|---|---|---|
| NotebookLM / Gemini Notebook | 只勾 A 和 B，要求各给出划分细节和出处 | 是否能点回两篇对应的方法段。人工核对同一组在 A 的两侧是否实际重叠或仅存在可能性 | 保存“尚不能支持跨组泛化”这条个人判断和限定条件，允许新论文到来时复核 |
| Open Notebook | 用单篇原文模式核对 A，再用带范围的 Ask 寻找另一笔记本中的 B | 洞察模式可能只传标题和摘要。分支检索是否保留原始完整条件、两篇是否同时进入综合 | 把引用粒度从“提到这篇论文”推进到“这一句由这段实验设置支持” |
| DeepTutor 1.7.7 | 在阅读位置发起一次解释，再布置换情境的题 | 确认用户可从原文进入练习和下次学习。其[独立函数探针](evidence/deeptutor_probes.json)显示连续三个正确输入可让一项掌握分到 1，分数本身不带题目语义 | 把无提示迁移和原题重复分开，先验选择划分方式，再要求说明为什么。不能把独立计算函数当成完整产品行为 |
| Elicit | 先设计“划分单元、训练与测试能否共享同组、评估人群、指标分母”四列，再试填 A、B | 查看抽取格的支持句，缺失项留空。比较“论文未报告”和“确认无重叠” | 收集例外和不确定项。保留人工订正，不能让后一次生成覆盖已经核验的判断 |

一次完整的本地体验应留下四件能分别纠正的东西。**证据**是 A、B 中的原句及各自版本。**研究判断**是“由 A 不能推出新组表现，B 的差异也不能全归因于划分，因为人群同时变了”。**学习证据**来自用户隔天能否解释“同一设备的连续时间片预测新设备”该如何拆分。**个人偏好**只有用户明确表示“以后先给我看方法表”才可以直接登记。用户将报告里的“证明了无泛化能力”改为“尚未证明跨组泛化”，首先是修正推断强度。由此无法断定用户偏好消极措辞。

小成本先做一条真实可走通的路径。选 A、B，打开两句方法引文，写下本人判断并关闭应用。第二天重开，仍能回到位置和个人判断。此时插入一个新组问题，用户可以拒绝。再加只修正标题的新版 A，系统可以更新元数据，不应把结论标成反转。最后加一份报告了对应条件下整组留出的 C，才建议回看原来的证据缺口。如果只能做到第一天问答，后两天仍要从头找资料，产品尚未形成长期价值。

## 6. 三项值得验证的差异，及何时应停止

以下为建议的小规模产品实验，尚未执行。对照组采用本地当前功能或同证据、同预算的简单版本，不把未运行的外部产品列为落败者。

1. **能找到读不懂的具体原因。** 给同一用户难度配对的陌生小节，交替提供普通概览和带辨析问题的段落。先看是否自愿进入下一段，再在 24 小时后用未见过的数据检查无提示解释。若只增加停留时间和点击，停止自动插题，保留按需解释。
2. **能看清新证据改变了什么。** 给旧稿追加五篇。在这组专门检验辨别能力的变体中，预置重复、条件不同、真正反例、支持和无关各一篇。由人事先圈定受影响句与应保留例外。对照整稿再生与局部变更，测错误覆盖、遗漏、回原文时间和复核总分钟。任何无提示覆盖手改内容，都应退回只标记待复核。
3. **写得像本人且愿意承认没看过。** 将 20 篇本人文章按体裁、时间和课题拆分，保证同一稿各版本落在同组。已有报告与 AI 初稿单独标注。比较仅指定体裁、加入已确认偏好、再加同类自写例句三档。若偏好不稳定、事实错误增加或许多稿件无编辑节省，停在最简单有效档，保留用户手动指定写法。

这三项实验都应先做一次覆盖检查。当前 `StudioGenerationInputs.tsx:4` 与 `studio_evidence.rs:68–70,399–404` 对这条 Studio 路径限制为 16 份资料、合计至多 24 段、每段至多 500 字符。`learning_overviews/generation.rs:117–128` 确实走这条路径。**把 20 篇论文导入本地并不意味着一次学习概览就能读完 20 篇。** 先按问题构建 20 行盘点，列出原文可得性、主题、可能的前置概念、是否入选与缺口。生成某一节时才从相关论文取证。对未入选文献提供补读入口。若全量综合仍然超预算，给出部分范围和未完成原因。简单把常量 16 改成 100，既不能解决选材，也不能解决读者理解。
