# 02 · Google NotebookLM / Gemini Notebook 产品能力

**核实日为 2026-12-07。** 2026 年 7 月 16 日，Google 正式把独立产品 NotebookLM 更名为 Gemini Notebook。对标基线是独立产品的网页桌面体验。移动端、Gemini Apps、Search AI Mode 和订阅限定体验另记。本章核对公开说明和发布记录，没有登录不同地区、付费计划的账户进行实测，也没有用厂商演示估计本地系统的实际效果。[更名公告](https://blog.google/innovation-and-ai/products/gemini-notebook/notebooklm-gemini-notebook/) · [帮助目录](https://support.google.com/gemininotebook/?hl=en)

## 影响此次评审的版本变化

| 时间 | 用户实际可做的事 | 对本地系统的要求 |
|---|---|---|
| 2026-03-04 | Cinematic 首发为 18+ Ultra 用户的英语功能，Google 公布使用 Gemini 3、Nano Banana Pro 和 Veo 3 组合。现行帮助页继续列出年龄及英语限制，首发订阅范围不能直接外推。 | 把素材动画和电影式镜头分开验收。静态演示页配旁白已能独立交付。 [发布](https://blog.google/innovation-and-ai/products/notebooklm/generate-your-own-cinematic-video-overviews-in-notebooklm/) · [操作说明](https://support.google.com/gemininotebook/answer/16454555?hl=en) |
| 2026-06-08 至 07-16 | 官方披露 Gemini 3.5、Antigravity、安全云计算机及百余项软件技能，并公布能生成可下载的图表和 Office 文件。6 月首先覆盖部分 Ultra/Workspace，7 月宣布逐步扩至 Web Pro。当前 Chat 帮助仍将相关高级能力标为实验性。 | 研究规划、数据计算、下载文件和权限是四类可分测任务。开放格式、运行痕迹及人工确认比追赶专有模型更容易由本地掌控。 [研发公告](https://blog.google/innovation-and-ai/products/notebooklm/better-research-notebooklm/) · [Chat 帮助](https://support.google.com/gemininotebook/answer/16179559?hl=en) |
| 2026-09 至 10 | 新增约一分钟 Short、交互学习概览、更多题型，完成练习后能追问表现。资料还可包含可选笔记及获授权的电子书与教材。10 月公告确认已推出上述三类学习功能。 | 作品故障有三种截然不同的表现。短视频可能事实有误，测验可能答案不可判定，学习概览可能只引用已删除的子产物。分别验收。 [学习功能](https://blog.google/innovation-and-ai/products/gemini-notebook/three-tips-study-gemini-notebook/) · [教材](https://blog.google/innovation-and-ai/products/gemini-notebook/new-access-textbooks/) |
| 2026-10 | Chat 可引导用户确定幻灯片或视频的选题、格式和视觉方向。可选择在渲染前审阅大纲或制片说明。 | 批量媒体渲染前应先生成可编辑的小文件，确认后才发起昂贵任务。 [协作制作](https://blog.google/innovation-and-ai/products/gemini-notebook/co-create-slides-videos/) |
| 2026-11-16 至 11-24 | 交互站点在 Web 向 18+ 用户推出，支持独立预览、共享和下载。卡片获得来源原图、计时及移动学习提醒。 | 科研汇报中能探索的图表、从原文图片生成的卡片与可复用的练习状态都进入对标范围。本地首版可独立评定优先级。 [站点发布](https://workspaceupdates.googleblog.com/2026/11/transform-your-notes-and-research-into-dynamic-tools-with-Gemini-Notebook.html) · [卡片更新](https://workspaceupdates.googleblog.com/2026/11/new-study-enhancements-for-flashcards-in-Gemini-Notebook.html) |

## 典型科研用户的一次工作

一位读者导入两篇论文、一张数据表和一个讲座，先浏览每篇的 Source Guide，再仅勾选两篇论文，问“两个数值在什么实验条件下测得？”应用要把每个数值交回对应来源。Google 公开了三个可观察动作：选来源、悬停引用看原句、点开在上下文查看。很短的来源可能只引用整篇。FAQ 也明确说没有资料依据时可能无法作答。公开材料没有给出接口级流式协议、引用排序公式、版面坐标精度或自动验证器。对实现方而言，能把用户准确带回有单位、条件和图注的证据段，比一律要求模型输出引用编号更接近这段体验。[聊天与引用](https://support.google.com/gemininotebook/answer/16179559?hl=en) · [FAQ](https://support.google.com/gemininotebook/answer/16269187?hl=en)

当资料不足时，用户可以主动做 Fast/Deep Research。Fast 可从 Web 或 Drive 给出候选。Deep 针对 Web 作迭代研究并呈现报告及候选清单，允许挑选后入库，配额可能导致部分导入。额外的联网和代码执行是新的操作边界。用户可在单本关闭 Web 应用并继续使用已亲自添加的 URL 来源。产品应分别显示“原来已选的证据”“研究中发现的候选”“已确认导入的来源”，否则同一个引文按钮容易把网络候选伪装成已审阅资料。具体 planner、迭代上限、断点存储和沙箱实现均没有公开。[Sources 和 Research](https://support.google.com/gemininotebook/answer/16215270?hl=en) · [连接应用](https://support.google.com/gemininotebook/answer/18784282?hl=en)

这位读者接下来保存回答成笔记，已有表格和可点击引用随之保存。新笔记可以出现在 Sources 中、被勾选参与新问答和生成；旧 Studio notes 需转换。最后用户把材料交给 Studio，先选择报告或幻灯片，看到计划，修改重点，再决定是否生成。对某些作品可查看原自定义提示。更新原资料后，既有 Studio 作品不会自动重写，导出 Docs/Sheets 的修改和共享权限也不回写。由此产生两种不同需求：发表时锁住一版证据；下一版主动提示哪些资料有更新。[笔记](https://support.google.com/gemininotebook/answer/16262519?hl=en) · [工作区与导出](https://support.google.com/gemininotebook/answer/16206563?hl=en) · [来源生命周期](https://support.google.com/gemininotebook/answer/16215270?hl=en)

## 输入格式应如何对标

| 用户提供的输入 | 官方确认的有效材料 | 科研对照中特别需要区分 |
|---|---|---|
| PDF、DOCX、PPTX、TXT、MD | 这些本地后缀列为可选来源；多模态 PDF 可使用文字、图像、图表 | 需要分别测量 PDF 正文与扫描版、页内多栏、表格数值、公式符号和图注关联。官方没有公布这些任务的逐项精度。 |
| CSV 和表格 | 可选 CSV 和 Google Sheets，Sheets 帮助列 100k tokens；Google Slides 限 100 张 | 不能仅凭输出 XLSX 的能力推断其接受原生 XLSX 作为输入。工作表分析须保留 sheet、单元格、量纲与缺失值。 |
| 网页、YouTube | HTML 取页面文字；PDF URL 走 PDF；公有 YouTube 有字幕时导入字幕 | URL 不能代表成功获得全文；YouTube 图像来自何时何帧不能从字幕证明。 |
| 音频和照片、图像 | 音频导入时转写为可用文字；图片后缀单独列出；多模态资料也可引用图或图表 | 音频正确应引用发言而非同名网页。在软件界面把可定位时间和仅有转写文本的质量分开。 |
| Drive、Notes、ePub、Play Books | Drive 来源可同步和撤权；Note 可持续编辑并参与来源选择；合格电子书或教材按权利使用 | 更新后的内容、作品生成时的原文以及当前查看授权是三套状态。付费或授权内容还可能限制下载分享。 |

以上输入均据当前官方清单，按来源计的体积/长度限制及套餐限制可能调整。数据源上限不是本地解析可靠性指标。[输入清单](https://support.google.com/gemininotebook/answer/16215270?hl=en) · [多模态 PDF](https://workspaceupdates.googleblog.com/2025/04/updates-to-sources-for-NotebookLM-and-NotebookLMPlus.html) · [图片及图表引用](https://blog.google/innovation-and-ai/products/notebooklm-goes-global-support-for-websites-slides-fact-check/)

## Studio 作品的用户行为

| 作品 | 可调整与可审核的内容 | 作品产出及复用 |
|---|---|---|
| FAQ、Study Guide、Briefing 和 Custom Report | 选择文本报告模板或自定义内容；交互式报告另有模板，可加入建议生成的子作品。 | 导出 Docs；报告内各表可独立导出到 Sheets；交互报告中的子作品也能从 Studio 打开。 [报告](https://support.google.com/gemininotebook/answer/18323649?hl=en) · [工作区](https://support.google.com/gemininotebook/answer/16206563?hl=en) |
| 数据表 | 指定要什么行、列和输出语言，流转至 Sheets。 | 导出时可把引文放第二个工作表。字段值应能回溯；用户修正 Google Sheet 后不会自动改写 Notebook。 [数据表](https://support.google.com/gemininotebook/answer/16206563?hl=en) |
| Audio Overview | Deep Dive、Brief、Critique、Debate，重点、语言、部分长度设置。 | 后台生成、变速、下载、听的同时继续看来源；符合条件的新英语节目支持中途向主持人提问再回到节目。 [音频](https://support.google.com/gemininotebook/answer/16212820?hl=en) |
| 视频 | Explainer、Short、Cinematic；可审阅制片说明、指定语言或重点，样式受模式与年龄限制。 | 可拖动进度、变速、全屏、下载。Google 公布过叙述幻灯片和模型生成电影镜头；可编辑、可重算的科研动画源码没有公开承诺。 [视频](https://support.google.com/gemininotebook/answer/16454555?hl=en) · [早期旁白幻灯片](https://blog.google/innovation-and-ai/models-and-research/google-labs/notebooklm-video-overviews-studio-upgrades/) |
| Slide Deck | 可选择资料，审核大纲，逐页给修订意见，排序、删页，提交待改项生成新稿。 | 全屏播放、PDF/PPTX 下载；官方注明修订阶段不取源。科研项目可以在每次改单页后重新校验数字和引用。公开材料未证实导出的每个图元都能在 PowerPoint 独立编辑。 [幻灯片](https://support.google.com/gemininotebook/answer/16757456?hl=en) |
| 信息图、导图 | 前者支持方向、语言、详细程度和视觉提示。后者可折叠、缩放、从节点发问及下载。 | 信息图导出图片，思维导图提供阅读交互。任意图元均可编辑、节点级来源证据或局部重绘需要自行设计。 [信息图](https://support.google.com/gemininotebook/answer/16758265?hl=en) · [导图](https://support.google.com/gemininotebook/answer/16212283?hl=en) |
| 卡片及测验 | 挑题量、难度、提示词，翻卡、标记掌握/错题、解释与复测；多类题型及学习反馈已公开。 | 卡片可下载 CSV，状态保留；11 月发布补充原资料图、计时及移动提醒。对标时要从“答错—记录—重开—集中复习”走一遍。 [学习控件](https://support.google.com/gemininotebook/answer/16958963?hl=en) · [学习更新](https://workspaceupdates.googleblog.com/2026/11/new-study-enhancements-for-flashcards-in-Gemini-Notebook.html) |
| 交互站点、通用文件 | 输入描述后从 Chat 创建交互站点，另可请求图表和结构化文件。 | 站点预览、分享、下载；每人保留自己的输入。高级 Chat 支持文件版本与多种文档/数据格式。操作技能和一般作品渲染需采用不同授权边界。 [站点](https://support.google.com/gemininotebook/answer/18945748?hl=en) · [高级 Chat](https://support.google.com/gemininotebook/answer/16179559?hl=en) |

## 平台差异、证据冲突与计分

独立站以本内资料为核心，其 agentic 动作能显式发现额外材料。Gemini Apps 和 Search AI Mode 中打开同一笔记本时，来源归因与聊天历史另有规则，例如 AI Mode 的对话历史不跨应用，且该集成只对规定区域和英语开放。公开本的英语搜索与笔记本内部检索是不同用户任务。Google Chat View 的隐藏资料仍可能被获权 viewer 访问；本地“只看聊天”的展示模式也不应作为权限模型的验收依据。[跨产品](https://support.google.com/gemininotebook/answer/17513891?hl=en) · [共享](https://support.google.com/gemininotebook/answer/16206563?hl=en) · [公开/精选本](https://support.google.com/gemininotebook/answer/16322204?hl=en)

计划页列免费账户通常有 100 本和每本 50 个非笔记来源；高档计划的册数、非笔记来源和笔记上限不同。用量帮助说明采用算力配额、分时恢复和周上限，可在生成前查看预估。账户实验、地区、年龄、管理员控制及模型变动都影响可见入口，因此本报告不以一张定价表给所有用户做保证。Google 的使用量单位不等于用户自带 API Key 的实际费用，音视频任务不能直接按 Chat token 换算。[计划](https://support.google.com/gemininotebook/answer/16213268?hl=en) · [用量](https://support.google.com/gemininotebook/answer/17670842?hl=en)

通用 FAQ 仍残留“不支持复制笔记本”的叙述，较具体的创建/共享指南已列出复制步骤和排除的内容，我们采用后者描述 G03。Takeout 和管理员导出用于取出数据，完整恢复到原产品的流程未获证实。公开材料确认了部分模型名、视觉理解和代码执行，未披露自研向量库、检索融合公式、提示词、结构化中间表示、沙箱策略或质量数据全貌。没有基准实测的字段保留“未测”。[FAQ](https://support.google.com/gemininotebook/answer/16269187?hl=en) · [创建/复制](https://support.google.com/gemininotebook/answer/16206563?hl=en) · [数据导出](https://knowledge.workspace.google.com/admin/generative-ai/generative-ai-in-google-workspace-privacy-hub)

## 外部实测能说明哪些质量差异

一项印刷技术研究为两套 NotebookLM 助手各出 20 道受控问题，人工核实引用并检查答案。研究人员识别出有出处仍会把“热定型温度”写成“玻璃化转变温度”的重复错误。这是单领域、单专家的探索性研究；可借用其**数值、属性和适用条件分开核验**的方法，不能将成绩外推到今天整个产品。另一份实证研究将 22 篇论文导入 NotebookLM，研究者发现提问的具体程度和追加信息显著影响输出的实用性。这提示三方比较应保存每轮原问题和后续操作，至少分别跑固定提示及自然对话两组。[技术准确度案例](https://www.mdpi.com/2076-3417/16/21/10557) · [文献综述案例](https://pubmed.ncbi.nlm.nih.gov/40875632/)

高温超导文献的专家评测把论述平衡、事实覆盖、证据、配图相关性等分项评分。作者报告，当时测试的 NotebookLM 在图像证据提取上表现不稳定。该结论有特定版本和任务背景，既不能否定官方多模态 PDF 能力，也不能用一段正确图注代表图片数值提取准确。对于科研桌面，建议从同一对论文设计三题：搜到相关图、读出指定坐标轴数值、解释这个数值支持哪条结论；三项应分别计分。[论文全文](https://pmc.ncbi.nlm.nih.gov/articles/PMC12993970/)

## 按 Feature ID 核对的产品地图

表中“核心/增强/外围”表示对本地科研桌面的重要性，由本评审判断。“难度”是达到表中场景的相对工程代价，尚未折算为工期。“部分”表示这一行同时含有官方证实的可见行为与未公开的更强要求。“未证实”不等于官方否认；下列 67 行是审计约定的能力样本，并非 67 个等价的 Google 已发布功能。逐行核实日均为 2026-12-07。

### 笔记本与权限

| ID | 能力 / 场景 | 官方行为及证据边界 | 可见性 | 重要性 / 难度 |
|---|---|---|---|---|
| G01 | 创建与隔离 · 在项目之间切换 | 独立 Notebook 管理项目资料；独立站的问答以当前本为界。 [官方](https://support.google.com/gemininotebook/answer/16206563?hl=en)  | 核实 | 核心 / 中 |
| G02 | 首页查找与组织 · 找回工作区或归档旧项目 | 公开本可在首页按英文检索；独立站内自建项目的文件夹、归档和全文搜索范围待核实。 [官方](https://support.google.com/gemininotebook/answer/16322204?hl=en) [补充1](https://support.google.com/gemininotebook/answer/16206563?hl=en) | 部分 | 增强 / 中 |
| G03 | 复制笔记本 · 把研究材料作为下一项目起点 | 本人或获准者可生成私人副本，复制来源与 Studio 产物，聊天历史及 notes 不随复制。 [官方](https://support.google.com/gemininotebook/answer/16206563?hl=en) [补充1](https://support.google.com/gemininotebook/answer/16269187?hl=en) | 条件 | 增强 / 中 |
| G04 | 私有协作 · 与同事共用资料 | 支持查看者/编辑者；Chat View 改变视图，底层访问权仍须单独管理。 [官方](https://support.google.com/gemininotebook/answer/16206563?hl=en)  | 核实 | 增强 / 高 |
| G05 | 公开和精选本 · 向读者分发参考资料 | 公开索引与持链接访问有别；精选内容与搜索语言、账户类型有关。 [官方](https://support.google.com/gemininotebook/answer/16322204?hl=en)  | 条件 | 外围 / 高 |
| G06 | 导出与整库恢复 · 迁移或灾后恢复 | Workspace 管理员 Data Export 和用户 Takeout 可导出；原应用完整回灌、版本逐项恢复未证实。 [官方](https://knowledge.workspace.google.com/admin/generative-ai/generative-ai-in-google-workspace-privacy-hub) [补充1](https://support.google.com/gemininotebook/answer/16206563?hl=en) | 部分 | 增强 / 高 |
| G07 | 跨应用同步 · 从 Gemini 或 Search 打开项目 | Gemini 应用及 Search AI Mode 可关联笔记本；AI Mode 可同步来源及指令，聊天不同步，语言和地区有限制。 [官方](https://support.google.com/gemininotebook/answer/17513891?hl=en) [补充1](https://support.google.com/gemininotebook/answer/17003757?hl=en) | 条件 | 外围 / 高 |
| G08 | 使用统计 · 观察共享资料是否被团队使用 | 有过去七天的活跃用户/提问数，需要满足人数与近期活动条件。 [官方](https://support.google.com/gemininotebook/answer/16206563?hl=en)  | 条件 | 外围 / 低 |

### 来源与文档

| ID | 能力 / 场景 | 官方行为及证据边界 | 可见性 | 重要性 / 难度 |
|---|---|---|---|---|
| G09 | 数字 PDF · 上传论文并提问 | PDF 是来源；有上传体积与字数上限，文件保护可能导致失败。 [官方](https://support.google.com/gemininotebook/answer/16215270?hl=en) [补充1](https://support.google.com/gemininotebook/answer/16269187?hl=en) | 核实 | 核心 / 中 |
| G10 | 扫描与复杂版面 · 核查双栏、跨页表格或公式 | 官方支持多模态 PDF；OCR 引擎、阅读序、逐字坐标、跨页表和公式正确率未公开。 [官方](https://workspaceupdates.googleblog.com/2025/04/updates-to-sources-for-NotebookLM-and-NotebookLMPlus.html) [补充1](https://blog.google/innovation-and-ai/products/notebooklm-goes-global-support-for-websites-slides-fact-check/) | 部分 | 核心 / 高 |
| G11 | DOCX 与 PPTX · 导入文稿和讲义 | 两种文件列为可上传来源，版式、演讲者备注、页级映射保真度未承诺。 [官方](https://support.google.com/gemininotebook/answer/16215270?hl=en)  | 核实 | 增强 / 中 |
| G12 | 纯文本、Markdown 与粘贴 · 记录临时素材 | 支持 TXT、MD 和粘贴文本，可命名；新粘贴资料可保存为 Note 来源。 [官方](https://support.google.com/gemininotebook/answer/16215270?hl=en)  | 核实 | 核心 / 低 |
| G13 | CSV 与表格来源 · 比对数据中的行列 | CSV、Drive Sheets 已列入；本地 XLSX 作为来源未列入该清单。XLSX 输出另见 G59。 [官方](https://support.google.com/gemininotebook/answer/16215270?hl=en) [补充1](https://support.google.com/gemininotebook/answer/16179559?hl=en) | 部分 | 核心 / 高 |
| G14 | Drive 导入与同步 · 协作者修改源文件后重新提问 | 支持 Docs、Slides、Sheets；打开时同步，亦可手动触发，失权的来源不再供问答和新生成使用。 [官方](https://support.google.com/gemininotebook/answer/16215270?hl=en)  | 条件 | 增强 / 高 |
| G15 | 网页 URL · 收录文章 | 普通 URL 获取页面文字，不递归抓链接或嵌入媒体，无付费墙访问承诺；PDF 链接按 PDF 处理。 [官方](https://support.google.com/gemininotebook/answer/16215270?hl=en)  | 核实 | 核心 / 中 |
| G16 | YouTube 字幕 · 把讲座纳入检索 | 支持有字幕的公开视频；摄取字幕，非逐帧理解。 [官方](https://support.google.com/gemininotebook/answer/16215270?hl=en)  | 条件 | 增强 / 中 |
| G17 | 本地音频转写 · 检索录音中的内容 | 上传时转写并保存文本，可接受多种容器；需要可辨认语音，语言有限制。 [官方](https://support.google.com/gemininotebook/answer/16215270?hl=en)  | 核实 | 增强 / 高 |
| G18 | 独立图片和图表 · 问图例、图像中的数据 | 可上传多种图像；文件中图表可作为回答依据，官方未承诺数字精度。 [官方](https://blog.google/innovation-and-ai/products/notebooklm-goes-global-support-for-websites-slides-fact-check/) [补充1](https://support.google.com/gemininotebook/answer/16215270?hl=en) | 核实 | 核心 / 高 |
| G19 | 电子书与授权教材 · 把教材作为有权使用的来源 | 支持 ePub，以及符合条件的 Play Books 与教材文字。授权影响阅读、分享与下载。 [官方](https://support.google.com/gemininotebook/answer/16215270?hl=en) [补充1](https://blog.google/innovation-and-ai/products/gemini-notebook/new-access-textbooks/) | 条件 | 外围 / 高 |
| G20 | 笔记参与证据范围 · 将人工分析作为可选证据 | 新建笔记出现在来源面板；可选、可引、可供生成，旧 Studio 笔记可转换。 [官方](https://support.google.com/gemininotebook/answer/16262519?hl=en)  | 核实 | 核心 / 中 |
| G21 | Source Guide · 导入后快速决定是否细读 | 可打开来源阅读器查看整篇自动摘要，也可就选中主题请求摘要。 [官方](https://support.google.com/gemininotebook/answer/16215270?hl=en)  | 核实 | 核心 / 中 |
| G22 | 来源标签及自动分类 · 整理资料集 | 至少五个来源时可自动分类，允许人工增删、改名及调换分类。 [官方](https://support.google.com/gemininotebook/answer/16206563?hl=en)  | 核实 | 增强 / 中 |
| G23 | 变更、重复与历史引用 · 修改来源后审查旧成果 | 已有 Studio 产物不随删除或更新自动变化；公开的去重策略、可浏览来源版本及永久锚点未核实。 [官方](https://support.google.com/gemininotebook/answer/16215270?hl=en) [补充1](https://support.google.com/gemininotebook/answer/16206563?hl=en) | 部分 | 核心 / 高 |
| G24 | 视频画面/时间轴溯源 · 从视频画面定位图和时间 | YouTube 文档明确为字幕转入；音频容器可转写。任意视频帧理解与画面坐标回跳未证实。 [官方](https://support.google.com/gemininotebook/answer/16215270?hl=en)  | 未证实/限定 | 增强 / 高 |

### Chat与证据

| ID | 能力 / 场景 | 官方行为及证据边界 | 可见性 | 重要性 / 难度 |
|---|---|---|---|---|
| G25 | 选定来源参与问答 · 限定只看实验论文 | 逐项勾选和取消来源，所选集合决定回答材料，也适用于可选笔记。 [官方](https://support.google.com/gemininotebook/answer/16179559?hl=en)  | 核实 | 核心 / 中 |
| G26 | 跨来源问答 · 对照数篇论文 | 同本选中来源参与联合问答，提供相关引文；未公开各来源覆盖率。 [官方](https://support.google.com/gemininotebook/answer/16179559?hl=en)  | 核实 | 核心 / 高 |
| G27 | 长文档理解及综述 · 通读专著并提炼论证 | 可就长材料问答并汇总；厂商对比评估显示特定测试获益，全文纳入与固定精度无保证。 [官方](https://blog.google/innovation-and-ai/products/notebooklm/better-research-notebooklm/) [补充1](https://support.google.com/gemininotebook/answer/16215270?hl=en) | 核实 | 核心 / 高 |
| G28 | 多轮历史 · 隔天继续分析 | 保留个人聊天历史并可清除；帮助说明历史可参与下一轮。长期记忆压缩策略未公开。 [官方](https://support.google.com/gemininotebook/answer/16179559?hl=en) [补充1](https://support.google.com/gemininotebook/answer/16269187?hl=en) | 核实 | 核心 / 中 |
| G29 | 行内引用与阅读定位 · 从数字或结论回原文 | 悬停可读引用、点击可在上下文查看；引用可涉及文字及图片，特别短的来源可整篇被引。 [官方](https://support.google.com/gemininotebook/answer/16179559?hl=en) [补充1](https://support.google.com/gemininotebook/answer/16269187?hl=en) | 核实 | 核心 / 高 |
| G30 | 论断支持与矛盾证据 · 确认结论适用的条件 | 可借助可点击引用人工核对；自动逐断言蕴含验证、矛盾检测器及其质量未公开。 [官方](https://support.google.com/gemininotebook/answer/16179559?hl=en)  | 部分 | 核心 / 高 |
| G31 | 无证据拒答 · 提问来源未提及的指标 | FAQ 明确材料不含答案时可无法作答；拒答准确率须以含不可答题的实验测量。 [官方](https://support.google.com/gemininotebook/answer/16269187?hl=en)  | 核实 | 核心 / 高 |
| G32 | 保存带引文的回答 · 把研究结果沉淀为笔记 | 保存时保留排版、表格和可点击引用；编辑已保存回答时涉及移除引用。 [官方](https://support.google.com/gemininotebook/answer/16179559?hl=en) [补充1](https://support.google.com/gemininotebook/answer/16262519?hl=en) | 核实 | 核心 / 中 |
| G33 | 聊天配置 · 用研究或教学模式回答 | 有默认、学习、定制风格，支持长度与自定义角色。 [官方](https://support.google.com/gemininotebook/answer/16179559?hl=en)  | 核实 | 增强 / 低 |
| G34 | 对话停止与过程反馈 · 中断长请求并修订 | 可停止或继续，实验性 agent 聊天可展开过程步骤。逐 Token 协议及持久事件日志未公开。 [官方](https://support.google.com/gemininotebook/answer/16179559?hl=en)  | 核实 | 增强 / 中 |

### 研究与工具

| ID | 能力 / 场景 | 官方行为及证据边界 | 可见性 | 重要性 / 难度 |
|---|---|---|---|---|
| G35 | 快速发现来源 · 在网页或 Drive 找新材料 | Fast Research 给出候选、相关性说明和链接，用户选择导入。 [官方](https://support.google.com/gemininotebook/answer/16215270?hl=en)  | 条件 | 增强 / 高 |
| G36 | 深入外部研究 · 研究问题并生成调研报告 | Deep Research 多网站阅读并生成多页报告，任务运行时可继续工作，受年龄和配额约束。 [官方](https://support.google.com/gemininotebook/answer/16215270?hl=en)  | 条件 | 增强 / 高 |
| G37 | 研究来源审阅导入 · 决定哪些候选进入 Notebook | 可查看报告、被引用与未引用候选，再选择部分或全部导入；达到上限可能部分成功。 [官方](https://support.google.com/gemininotebook/answer/16215270?hl=en)  | 核实 | 增强 / 中 |
| G38 | 代码执行与数据分析 · 根据来源计算并生成图表 | 官方披露安全云计算环境、代码执行与软件技能；高级 Chat 仍标实验性，首发有账户限制。 [官方](https://blog.google/innovation-and-ai/products/notebooklm/better-research-notebooklm/) [补充1](https://support.google.com/gemininotebook/answer/16179559?hl=en) [补充2](https://blog.google/innovation-and-ai/products/gemini-notebook/notebooklm-gemini-notebook/) | 实验/分批 | 增强 / 高 |
| G39 | 连接应用与权限 · 限制 Notebook 可以用哪些工具 | Web 端可查看应用支持动作并按本开关，关闭 Web 连接可阻止 Chat 主动联网研究。 [官方](https://support.google.com/gemininotebook/answer/18784282?hl=en)  | 条件 | 增强 / 高 |
| G40 | 长任务恢复和预算 · 任务被打断后重新进入 | 有异步运行、用量提示和稍后生成；逐步 checkpoint、崩溃续跑及自设研究预算未公开。 [官方](https://support.google.com/gemininotebook/answer/17670842?hl=en) [补充1](https://support.google.com/gemininotebook/answer/16206563?hl=en) [补充2](https://support.google.com/gemininotebook/answer/16179559?hl=en) | 部分 | 核心 / 高 |

### Studio与学习

| ID | 能力 / 场景 | 官方行为及证据边界 | 可见性 | 重要性 / 难度 |
|---|---|---|---|---|
| G41 | 可编辑笔记和导出 · 记录结论并交付同事 | 网页笔记可编辑并导出到新 Docs，后续编辑不回写；移动能力有所不同。 [官方](https://support.google.com/gemininotebook/answer/16262519?hl=en)  | 核实 | 核心 / 低 |
| G42 | FAQ · 制作常见问答 | 文档类 Report 可选 FAQ，生成内容可导出到 Docs。 [官方](https://support.google.com/gemininotebook/answer/16206563?hl=en)  | 核实 | 增强 / 低 |
| G43 | Study Guide · 得到复习提纲 | 文档类 Report 可选 Study Guide，成为可返回查看的研究产物。 [官方](https://support.google.com/gemininotebook/answer/16206563?hl=en)  | 核实 | 增强 / 中 |
| G44 | 简报及自定义报告 · 按受众形成研究结论 | 可自定格式、选 briefing 和推荐模板；Docs 导出，报告内表格可按表转入 Sheets。 [官方](https://support.google.com/gemininotebook/answer/16206563?hl=en)  | 核实 | 核心 / 中 |
| G45 | 可追溯数据表 · 提取各研究指标 | 可指定行列和语言；导出 Sheets 第一页为数据、第二页容纳已有引文。 [官方](https://support.google.com/gemininotebook/answer/16206563?hl=en)  | 核实 | 核心 / 高 |
| G46 | 思维导图 · 围绕一个概念进一步追问 | 可收放、缩放、下载并从节点进入 Chat；直接编辑节点或局部重生成未核实。 [官方](https://support.google.com/gemininotebook/answer/16212283?hl=en)  | 核实 | 增强 / 中 |
| G47 | 学习卡片 · 检查记忆并复习错卡 | 有卡组、难度、解释、进度与 CSV。11 月另发原图、秒表和移动提醒。 [官方](https://support.google.com/gemininotebook/answer/16958963?hl=en) [补充1](https://workspaceupdates.googleblog.com/2026/11/new-study-enhancements-for-flashcards-in-Gemini-Notebook.html) | 核实 | 增强 / 中 |
| G48 | 多题型测验 · 答题并获取解释 | 可生成练习、提示、解释及复测；另有简答、多选、填空，支持题目编辑与追问反馈。 [官方](https://blog.google/innovation-and-ai/products/gemini-notebook/three-tips-study-gemini-notebook/) [补充1](https://support.google.com/gemininotebook/answer/16958963?hl=en) | 核实 | 增强 / 中 |
| G49 | 交互学习概览 · 沿学习路线完成一个主题 | Web 报告可嵌入其他 Studio 产物，部分内容有年龄限制；用户可决定加入推荐项目。 [官方](https://support.google.com/gemininotebook/answer/18323649?hl=en)  | 条件 | 增强 / 高 |
| G50 | 音频概览 · 听完各来源核心分歧 | 多种节目结构，提供语言、重点、长度等控制，后台生成、播放、变速与下载。 [官方](https://support.google.com/gemininotebook/answer/16212820?hl=en)  | 核实 | 增强 / 高 |
| G51 | 与播客主持人互动 · 听到关键概念时插问 | 特定新生成节目中可加入，对来源追问后继续原音频；互动模式限英语。 [官方](https://support.google.com/gemininotebook/answer/16212820?hl=en)  | 条件 | 增强 / 高 |
| G52 | 讲解型视频 · 观看有旁白的论文解读 | Explainer 组合视觉内容与讲述，可指导主题，后台生成、播放及下载。 [官方](https://support.google.com/gemininotebook/answer/16454555?hl=en)  | 核实 | 增强 / 高 |
| G53 | 短视频 · 约一分钟解释一个难点 | Short 提供约 60 秒的解释与动画，可分享，样式控制与 Explainer 不同。 [官方](https://support.google.com/gemininotebook/answer/16454555?hl=en)  | 核实 | 外围 / 高 |
| G54 | 电影式视频 · 以动态叙事理解概念 | Cinematic 区别于讲解型视频，帮助页限定英语及成年，首发面向 Ultra。 [官方](https://support.google.com/gemininotebook/answer/16454555?hl=en) [补充1](https://blog.google/innovation-and-ai/products/notebooklm/generate-your-own-cinematic-video-overviews-in-notebooklm/) | 条件 | 外围 / 高 |
| G55 | 编程控制的科研动画 · 可复算地展示运动和数值 | 官方可制作视频、可执行代码；未找到独立的可编辑动画源码或确定性科学视频模式。 [官方](https://support.google.com/gemininotebook/answer/16454555?hl=en)  | 未证实/本地目标 | 增强 / 高 |
| G56 | 幻灯片生成 · 将多篇论文做成汇报 | 可选来源、格式、语言、长度及主题，全屏放映，可下载 PDF 或 PPTX。 [官方](https://support.google.com/gemininotebook/answer/16757456?hl=en)  | 条件 | 增强 / 高 |
| G57 | 大纲审核及单页修改 · 修改有误的页再交付 | 可先审核大纲；逐页给指令、重排或删除后形成新稿；官方指出修订阶段不取源。 [官方](https://support.google.com/gemininotebook/answer/16757456?hl=en) [补充1](https://blog.google/innovation-and-ai/products/gemini-notebook/co-create-slides-videos/) | 核实 | 核心 / 高 |
| G58 | 信息图 · 用一页图解释机制 | 可选方向、详细程度、语言、样式和提示，支持缩放与下载。开放年龄与移动界面有限制。 [官方](https://support.google.com/gemininotebook/answer/16758265?hl=en)  | 条件 | 增强 / 高 |
| G59 | 多格式文件/版本 · 把分析交给下游软件 | 实验性 Chat 可创建文档、图表、结构化文件、XLSX、PPTX 等，也可修订作品形成版本。 [官方](https://support.google.com/gemininotebook/answer/16179559?hl=en)  | 实验/分批 | 增强 / 高 |
| G60 | 交互站点 · 用本地资料生成探索式界面 | 11 月起 Web 端 18+ 可从 Chat 创建、Studio 打开，可分享/下载；各用户输入隔离。 [官方](https://support.google.com/gemininotebook/answer/18945748?hl=en) [补充1](https://workspaceupdates.googleblog.com/2026/11/transform-your-notes-and-research-into-dynamic-tools-with-Gemini-Notebook.html) | 条件 | 外围 / 高 |

### 界面、平台及控制

| ID | 能力 / 场景 | 官方行为及证据边界 | 可见性 | 重要性 / 难度 |
|---|---|---|---|---|
| G61 | Sources、Chat、Studio 工作区 · 边核实边创作 | 来源阅读、对话、作品目录各有入口；Chat 可发起作品，已生成内容可从 Studio 再次打开。 [官方](https://support.google.com/gemininotebook/answer/16206563?hl=en)  | 核实 | 核心 / 中 |
| G62 | 完成通知与稍后生成 · 在长任务期间继续读资料 | Web 完成通知、标签页提醒、作品未读点跨会话保留；配额受限时可延后生成。 [官方](https://support.google.com/gemininotebook/answer/17670842?hl=en) [补充1](https://support.google.com/gemininotebook/answer/16206563?hl=en) | 条件 | 增强 / 中 |
| G63 | 移动实时语音问答 · 通过语音打断并追问资料 | 官方支持单独的实时语音聊天，目前帮助标为移动端 18+，可查看转写。 [官方](https://support.google.com/gemininotebook/answer/16179559?hl=en)  | 条件 | 外围 / 高 |
| G64 | 桌面快捷键和多窗口 · 并排看两个阅读位置 | 官方描述网页多面板；本地全局命令面板、桌面跨窗口身份及焦点契约未核实。 [官方](https://support.google.com/gemininotebook/answer/16206563?hl=en)  | 未证实/本地目标 | 增强 / 中 |
| G65 | 隐私及本地离线 · 控制敏感材料在哪里处理 | Google 服务有账户及反馈相关的数据使用条款；完整离线推理与私有原件留机属于目标端选择。 [官方](https://support.google.com/gemininotebook/answer/17004255?hl=en) [补充1](https://support.google.com/gemininotebook/answer/16213268?hl=en) | 部分/本地目标 | 核心 / 高 |
| G66 | 模型自由度和用量 · 自行选择提供商并预算 | 公开订阅层级及用量界面；自带任意模型密钥或可验证断网推理未见独立产品官方承诺。 [官方](https://support.google.com/gemininotebook/answer/16213268?hl=en) [补充1](https://support.google.com/gemininotebook/answer/17670842?hl=en) | 部分/本地目标 | 增强 / 中 |
| G67 | 移动端采集 · 把课堂现场资料带回 Notebook | 官方公布移动拍照、录音与相应平台限制；桌面本轮可优先接受已有录音/照片。 [官方](https://blog.google/innovation-and-ai/products/gemini-notebook/new-study-tools-september-2026/) [补充1](https://support.google.com/gemininotebook/answer/16296687?hl=en) | 条件 | 外围 / 高 |
