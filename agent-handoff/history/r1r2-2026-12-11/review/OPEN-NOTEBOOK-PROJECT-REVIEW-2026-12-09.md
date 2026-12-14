# Open Notebook 项目复审与下一版开发建议

2026 年 12 月 9 日 · Windows x64 · 评审对象为 `open-notebook-rust` 的实际工作树，基于 Git 提交 `5987712`，含 22 个已修改文件和 4 个未跟踪文件。

**下一版建议交付一个能放心使用的研究流程。** 用户导入论文，找到支持某个数字的原句，追问适用条件，保存有据报告，再在另一份恢复出来的工作区打开同一页原文。现有 Electron、React、Rust 核心和 SQLite 已能承载这条流程。当前最值得投资的地方是备份完整性、模型真正收到的证据，以及保存后能否继续核查。

> **2026-12-09 18:00 补充（本文其余部分写于当天上午，未逐段改写）**
>
> - G19 电子书章节的主流程已接通：现在 48 项中已接通 35 项、部分实现 11 项、未实现 2 项。下文功能表和表格中的 34/12/2 是上午的数字。
> - 下文“已复现的问题”表中的 7 个问题，有 6 个已修复并通过测试：PDF 备份、Ask 摘录截断、Ask 小窗口预算、短片段漏发、取消后仍发布作品、CI 浅检出。“保存后的证据不完整”一项未逐行核对，状态不变。
> - 工作树的全部改动已分批提交，数据库版本为 v40，单本备份格式为 v18。
> - 对当时工作树跑了一次全量门禁，各项均通过，记录在 `open-notebook-rust/test-output/gate-20261209-full/summary.json`。界面测试仍使用本机模拟模型；真实付费模型、当前提交的安装包、macOS 与 Linux 未验收。

## 已确认的桌面产品范围与优先级

以 55 项有明确 Google 对标依据的能力为起点，排除协作与云服务 5 项（私有协作 G04、公开和精选本 G05、跨应用同步 G07、使用统计 G08、Drive 导入与同步 G14）及移动端 2 项（实时语音问答 G63、移动采集 G67）。最终目标为 **48 项**。其中 **代码执行与数据分析 G38、交互站点 G60 放在最后阶段**。

| 排期范围 | 能力数 | 主要流程已接通 | 部分实现 | 尚未实现 | 待接通合计 |
| --- | ---: | ---: | ---: | ---: | ---: |
| 优先推进的桌面能力 | 46 | 34 | 12 | 0 | **12** |
| 最后阶段的分析与站点 | 2 | 0 | 0 | 2 | **2** |
| 最终目标 | **48** | **34** | **12** | **2** | **14** |

12 月 9 日在 `a0f648c` 的完整评级上复核了十四项新增主流程。这里的「接通」表示用户可以从正常入口走完主要流程。发布验收与 24 个工程父任务各自跟踪。[功能定义](open-notebook-rust/agent-handoff/review/feature_matrix.csv) · [12 月 8 日完整评级](test-output/regrade/regrade-67.csv)

| 新增主流程接通 | 复核依据 |
| --- | --- |
| G29 行内引用与阅读定位 | 从聊天和已保存笔记点击引文，均可在真实桌面打开同一个 PDF 高亮框。资料失效时仍可查看摘录。[桌面验证](test-output/gate-20261209-web-citations/ui.log) |
| G32 保存带引文的回答 | 跨两本保存 Ask，编辑及重启后仍能核对原答、摘录和有权限的历史解析段落。[桌面验证](test-output/gate-20261209-ask-notes/ui-rerun.log) |
| G45 可追溯数据表 | 从结构化区域建表、编辑、核对原单元格并导出数据与证据。自由提问抽表和更复杂的单位归一仍待补充。[桌面验证](test-output/gate-20261209-studio-data-table/ui.log) · [导出读回](test-output/gate-20261209-studio-data-table/independent-xlsx-readback.json) |
| G46 思维导图 | 从两份资料生成带出处的树，展开、缩放和编辑节点，打开引用、下载 PNG 并回到对话草稿。保存后重开及单本恢复也已核对。[桌面验证](test-output/gate-20261209-studio-mind-map/ui.log) · [接口与恢复](test-output/gate-20261209-studio-mind-map/http-targeted.log) |
| G48 多题型测验 | 根据已选资料生成单选、多选和填空，重启后续答，交卷后查看判分、解析与原文。重测和重新出题都保留旧答卷，单本导入已核对草稿、旧成绩及摘录。简答评阅、题目编辑和追问入口待补充。[桌面验证](test-output/gate-20261209-studio-quiz/ui.log) · [接口与恢复](test-output/gate-20261209-studio-quiz/http-targeted.log) |
| G49 交互学习概览 | 从所选资料生成带逐字引文的 2–6 章，可选在章内使用导图、学习卡片和测验。重启恢复当前章节与完成记录，单本恢复重连了三种作品。实机核对了返回原章、嵌入测验续答和未保存编辑保护。[桌面验证](test-output/gate-20261209-learning-overviews/ui-targeted.log) · [接口与恢复](test-output/gate-20261209-learning-overviews/http-targeted.log) |
| G51 与播客主持人互动 | 用不等长的真实节目音轨逐句定位，桌面录音经转写形成有据的主持人语音答复。正常回答和提前结束均从断点续播，失败后重启保留断点。实测使用合成麦克风和本机模拟模型。[桌面验证](test-output/gate-20261209-podcast-voice/ui-targeted.log) · [接口与恢复](test-output/gate-20261209-podcast-voice/http-targeted.log) |
| G53 专用短视频 | 可从一般资料或选择的幻灯片页出分镜，先核对出处、排序与删节，再用实际旁白生成成片。真实 Electron 播放和下载 57 秒竖版 MP4，独立解码核对读数、单位、来源文字及两段字幕。重启后重新下载的成片摘要一致。[桌面验证](test-output/gate-20261209-short-videos/ui-targeted.log) |
| G58 信息图 | 从选定的 CSV 与文字资料生成单页图。真实桌面将 42 改为 142 mM，比较条排序和坐标轴同步调整，原始表格单元格仍可核对。重启、单本备份还原、SVG 和 PNG 下载均已验证。[桌面验证](test-output/gate-20261209-infographics/ui-targeted.log) · [接口与恢复](test-output/gate-20261209-infographics/http-targeted.log) |
| G54 电影式视频 | 接通有据分镜、视觉模型镜头和本地动态 MP4、逐幕预览与审核。实机播放和下载带旁白及字幕的 12 秒成片，核对了两个运动镜头、各自出处及时间点跳回原文，重启后下载 SHA-256 一致。使用本机模拟模型。[桌面验证](test-output/gate-20261209-cinematic-videos/ui-recheck.log) · [接口与取消](test-output/gate-20261209-cinematic-videos/http-targeted.log) |
| G18 图片与图表问答 | 如实保留两张同标签但柱高互换的 PNG 及无字图，发送各自原件后分别判断。PDF 第二页只发送明确选中的像素，点击证据能返回原页对应高亮。解绑并重启后仍可查看保存的像素证据。本机替身独立解码实际收到的图片。[桌面验证](test-output/gate-20261209-visual-answers/ui-visual-answers-recheck.log) · [接口与重启](test-output/gate-20261209-visual-answers/http-targeted.log) |
| G31 有证据的拒答 | 普通聊天、单资料对话与 Ask 可保存依据不足。普通对话可保留部分有据结果和分歧的双方出处，结构化回答的逐字引文及显式量值须通过核对。真实 Electron 验证了重新打开引文、删除原会话后重启复查。使用本机模拟模型。[桌面验证](test-output/gate-20261209-grounded-refusals/ui-targeted.log) · [接口与恢复](test-output/gate-20261209-grounded-refusals/http-targeted.log) · [回归记录](test-output/gate-20261209-grounded-refusals/summary.json) |
| G33 聊天配置 | 默认、学习指南、自定义角色与三档回答长度可独立选择。固定问题及资料后核对了实际发给模型的偏好和输出上限。偏好按笔记本保存，逐轮设置在重启和原生 v17 恢复后可查看。使用本机模拟模型。[桌面验证](test-output/gate-20261209-chat-settings/ui-targeted.log) · [接口与恢复](test-output/gate-20261209-chat-settings/http-targeted.log) · [回归记录](test-output/gate-20261209-chat-settings/summary.json) |
| G62 完成通知与稍后生成 | 报告、学习指南和 FAQ 可预约，真实桌面退出期间到期后重开只生成一次。未读跨重启，从另一本打开任务发布的精确修订才置为已读。取消和失败可回查，远端结果未知时保留回执。使用本机模拟模型。[桌面验证](test-output/gate-20261209-job-notifications/ui-targeted.log) · [接口与恢复](test-output/gate-20261209-job-notifications/http-targeted.log) · [回归记录](test-output/gate-20261209-job-notifications/summary.json) |

优先范围内剩 12 项要补齐已部分实现的流程。当前排期按功能矩阵优先级排列。

| 优先级 | 待接通的能力 |
| --- | --- |
| P0 | G19 电子书与授权教材 |
| P1 | G15 网页 URL、G16 YouTube 字幕、G21 Source Guide、G22 来源标签及自动分类、G36 深入外部研究、G41 可编辑笔记和导出、G57 大纲审核及单页修改、G59 多格式文件与版本 |
| P2 | G52 讲解型视频 |
| P3 | G03 复制笔记本、G39 连接应用与权限 |
| 最后阶段 | G38 代码执行与数据分析、G60 交互站点 |

## 交接包与当前进度

| 版本 | 可以据此判断什么 |
| --- | --- |
| 12 月 7 日交接 ZIP | 当时的功能矩阵、产品目标、验收设计，以及以 T03-A 为起点的开发队列。13/67 和 44/67 是当时的分级统计。 |
| 同名目录 `open-notebook-rs` | 较早的开发副本。压缩包内 321 个文件有 21 个在该目录内容已变化，交接状态已推进到 T08-A。 |
| Git 项目 `open-notebook-rust` | 已有按原始 PDF 字节区分身份、来源历史版本、文档块、普通聊天引用笔记、带修订的作品和全库混合检索服务端实现。本次复审从 Ask 的混合检索验证和契约补齐开始。最新交接点见上表及状态文件。 |

按当前计划文件统计，24 项父级评测中，E06 有 11/11 的本地模拟端点验收，另外 23 项仍标记为未按发布标准运行。这个数字衡量验收进度。旧版 Windows 候选 `4f8778a` 也有真实安装、导入、重启和卸载回执，其版本早于本次工作树。[当前交接点](open-notebook-rust/agent-handoff/STATE.json#L5) · [评测计划](open-notebook-rust/agent-handoff/review/evaluation_plan.json#L192) · [E06 回执](open-notebook-rust/agent-handoff/verification/e06/receipt.json) · [旧候选安装回执](open-notebook-rust/release/t23a-acceptance/receipt.json#L44)

## 已复现的问题

下表中的问答和生成用例走本机 Rust 接口、临时 SQLite 和可控的本机模型替身。它们能确定数据在哪一步丢失、哪个状态被改写。

| 优先处理的场景 | 本次观察 | 修复后的验收条件 |
| --- | --- | --- |
| **工作区备份漏掉已核验的 PDF** | 正常导入 654 字节 PDF，停止核心后，在临时工作区移走受管原件。备份、恢复均返回 0，恢复库仍有原件哈希，文件缺失。保留原件的对照组恢复后字节一致。[打包](open-notebook-rust/crates/notebook-core/src/workspace_backup.rs#L470) · [恢复](open-notebook-rust/crates/notebook-core/src/workspace_backup.rs#L624) | 两端按数据库中的可信原件身份检查文件存在及 SHA-256。缺失、同长度损坏都应报告具体资料，不能产生“完整恢复成功”的结果。原来就只有摘录的旧资料仍可恢复。 |
| **Ask 找到了记录，却截掉命中句** | 一条 1,019 字符的笔记，唯一事实在偏移 1,014 处。文本搜索返回记录和事实，Ask 送给子回答模型的只有前 800 字符，最后显示无证据。[摘录构造](open-notebook-rust/crates/notebook-core/src/ask/grounding.rs#L26) | 围绕匹配位置截取连续上下文，或在预算内保留完整命中块。把同一事实分别放在开头和末尾，检查实际请求、最终答案和保存的引文都含相应原句。 |
| **小窗口模型连 Ask 规划都无法完成** | 本机 OpenAI 兼容替身严格检查输出上限。窗口设为 4,096，Ask 第一次请求就声明 8,192 输出 token，被拒后任务停在规划阶段。同题设为 16,384 可完成，三个阶段都声明 8,192。[请求构造](open-notebook-rust/crates/notebook-core/src/ask.rs#L321) | 对规划、子回答、汇总分别按实际模型配置计算输入和输出预算。在严格 4K 端点完成短题，超出窗口的长题给出可操作的提示。 |
| **普通聊天会漏掉能装入窗口的短片段** | 在 4,096 窗口内，同时选择排名第一的 3,264 字节片段和第二的 16 字节片段，返回 HTTP 400；只选第二条返回 200。第一条超出剩余预算就终止了遍历。[预算选择](open-notebook-rust/crates/notebook-core/src/context_plan.rs#L529) | 检索模式继续尝试后面的整块，短片段成为实际发送的第一个证据，引用编号为 1。流式和普通请求一致。显式全文模式继续执行全量预算检查。 |
| **回答可生成，保存后的证据却不完整** | 全库 Ask 完成后保存为笔记，正文有编号和摘录，重读显示 `has_origin=false`、`origin=null`。另一条普通聊天路径中，1,400 字符的洞见引用可保存，1,401 字符的同类引用可正常生成，保存却报“引用快照内容无效”。[Ask 保存](open-notebook-rust/crates/notebook-core/src/ask/save.rs#L63) · [洞见快照验证](open-notebook-rust/crates/notebook-core/src/note_origins.rs#L47) | Ask 保存原问题、回答及按类型校验的不可变证据。普通聊天和 Ask 均用合法长洞见验证编辑、重启和导入导出，旧快照正文与哈希保持一致。跨笔记本保存时保留原范围。 |
| **Studio 确认取消后仍发布作品** | 模型请求停在本机端点时取消，接口返回 `cancelled`。放行模型响应后，任务变为 `completed`，临时笔记本新增 1 份报告。[发布事务](open-notebook-rust/crates/notebook-core/src/artifacts.rs#L807) · [写入完成状态](open-notebook-rust/crates/notebook-core/src/artifacts.rs#L865) | 在同一事务内检验任务仍可发布，再写作品和终态。收到取消确认后，迟到的成功或失败响应均不能改变终态，作品数和修订数均不增加。 |
| **Windows CI 的默认检出方式无法完成源码清单校验** | 对同一提交做本地单层浅检出，清单测试 1/3 通过，失败的是历史哈希归因和防伪校验。完整历史下 3/3 通过，95 项中有 42 项依靠旧提交归因。[检出配置](open-notebook-rust/.github/workflows/desktop-build.yml#L44) · [历史校验](open-notebook-rust/tests/source-manifest.test.mjs#L203) | 当前测试保留时，在 CI 设置 `fetch-depth: 0`。干净检出跑同一测试，再对同一提交、同一安装包哈希跑安装、导入、重启、卸载。 |

## 桌面与历史引用还应覆盖的场景

这几条来自对前后端代码的核对，适合作为下一轮桌面测试。

- **打开回答时的版本。** 服务端能返回 `open_version` 与历史片段，已保存笔记的引用弹窗只检查 `open_current`。网页更新后，用户可能只看到“只提供快照”。桌面应分别提供可用的当前原文和历史证据，并验证直接跳到旧段落。[引用弹窗](open-notebook-rust/apps/desktop/src/App.tsx#L1157) · [历史版本解析](open-notebook-rust/crates/notebook-core/src/citation_resolve.rs#L481)
- **同一网页恢复到旧正文。** 网页由 A 改为 B 又恢复 A 时，活动片段会重新分配 ID，版本表可以按正文哈希复用第一次 A 的记录。保留第一次 A 的引文，在第二次 A 再保存一条，随后更新到 C，检查两条引文都能定位各自原段落。[网页刷新](open-notebook-rust/crates/notebook-core/src/source_library.rs#L95) · [版本复用](open-notebook-rust/crates/notebook-core/src/store.rs#L372)
- **切换候选来源的目标笔记本。** 在 A 中搜索后把“放入笔记本”切到 B，界面保留 A 的候选和研究记录 ID，导入按 A 的记录归属写入。切换应清除旧候选并丢弃迟到的旧响应，或明确锁定该次搜索的目标本。[研究界面](open-notebook-rust/apps/desktop/src/ResearchInbox.tsx#L64) · [导入目标](open-notebook-rust/crates/notebook-core/src/research_candidates.rs#L461)
- **让用户用得到已实现的混合检索。** 全库搜索界面仅提供文本和向量，Rust 已支持混合排序。公开入口同时补上排序变化、分页及降级提示。给 Ask 增加“向量候选充足、精确术语只出现一次”的回归，并断言实际证据和所属笔记本。[搜索界面](open-notebook-rust/apps/desktop/src/LibrarySearch.tsx#L89) · [后端混合检索](open-notebook-rust/crates/notebook-core/src/library_search.rs#L718)

## 建议的开发顺序

1. **先保护已有资料和用户操作。** 优先修 PDF 备份、作品取消。CI 浅检出可并行修复，让后续变更能从干净环境验证。原件缺失能够被发现、已取消作品数保持为零，再切下一批。
2. **把一次有据问答做通。** 用同一份长文串起检索、窗口分配、真实发送的摘录、引用编号和笔记保存。沿用现有 Rust 核心、范围校验、版本表和引用快照。模型请求里的证据和保存的引用必须对应，普通聊天与 Ask 都用同一组材料验收。
3. **以一份可复核的报告作为内测交付。** 选一篇综述、两篇原始论文和一张数据表，准备末页才有答案、数字相同但实验条件不同、两篇结论相反、缺少分母四类题。请独立评阅者先记录可接受答案和证据位置，再从桌面导入、提问、保存、重启、恢复，在报告中逐条回到原文。把正确拒答也作为成功情形。
4. **用实测结果决定功能扩展。** 单独报告证据召回、送入模型的命中率、引文支持率、缺证据时的拒答、恢复后可打开的原件数与耗时。当前 45 条合成中文论断适合守住评分器行为；独立人工标注者为 0，且没有盲标。补上真实材料、目标模型和人工核查后，再据失败分布决定先投入表格理解、长文检索还是报告编辑。播客、视频和更多提供方沿用同样的证据链后再扩面。[现有评测数据说明](open-notebook-rust/tests/eval/claims-zh-v1.json#L21)

## 初审运行的验证范围

- Rust 工作区离线锁版测试通过，其中一项真实公网搜索测试按项目配置忽略。TypeScript 类型检查通过，桌面组件测试 18/18 通过。
- Node 集成测试 230 项，224 项通过、0 项失败、6 项跳过。跳过的是依赖 FFmpeg 或 FFprobe 的视频交叉校验，两项工具均未出现在该次运行的 PATH 中。
- 上表另列了既有测试通过时仍能触发的问题。本轮没有对真实付费模型、完整 Electron 界面或当前提交安装包作端到端验收。
