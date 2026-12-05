# 功能对齐与迭代顺序

对照基线是上游 Open Notebook 的固定提交 [`ef2ef536f0a22af363c03429333af699f0e643ca`](https://github.com/lfnovo/open-notebook/tree/ef2ef536f0a22af363c03429333af699f0e643ca)。起始 ZIP 的源码与校验清单保留在本仓库的首个导入提交 `834ef79`，根目录 `SOURCE-MANIFEST.sha256` 仅代表起始 ZIP，不是后续 Git 修订的文件清单。

| 顺序 | 交付 | 放行条件 |
| --- | --- | --- |
| Windows 基线 | 构建本地打包产物；文本层 PDF、原件和工作区重启回归 | Windows 对打包后的 Electron、React、Rust 实际启动验证；安装器安装、卸载与签名另外验收 |
| 0.2 研究核心 | 已完成：笔记检索、按需上下文和引用快照；资料洞见手动和导入流程、文本检索、笔记本聊天资料上下文分级、独立单资料会话、模板管理及试运行 | HTTP 与 Electron 分别验证范围、持久化和桌面操作；不把文本命中当成向量检索或播客覆盖 |
| 研究流程 | 已实现：全局资料库、资料生命周期、批量初次导入与持久资料任务、全库和多笔记本搜索、三类向量与全量重建、多步 Ask、流式问答及桌面生成取消 | 中英文样本、确定性模型响应、任务/流的中断与失败路径 |
| 模型和导入生态 | Office/EPUB、OCR、音视频和播客，分阶段补齐供应商与任务级模型 | 逐项验读、转写、播放、真实模型连接，不以设置表单代替功能 |
| 替换原版 | 专门验收 REST/MCP 合同、原版工作区迁移和正式发行 | 合同重放、源/目标数量、附件、会话与引用核对；目标平台验证升级和回滚 |

[API 基线清单](api-baseline.csv) 从上游挂载的 FastAPI 路由声明提取，包含 114 个 `/api` 操作和两个根级操作。`rust_v0_1_same_method_path` 仅标记与 Rust 0.1.0 方法及路径形状重合（忽略路径形参名），不证明兼容。`compat_status` 初始为 `unverified`；验收后再记录覆盖请求、错误、响应、SSE 或落库行为的用例。用户流程和数据迁移也单独记验收，不能用 API 数量代替。

## 逐项验收：资料洞见

以[上游转换说明](https://github.com/lfnovo/open-notebook/blob/ef2ef536f0a22af363c03429333af699f0e643ca/docs/3-USER-GUIDE/transformations.md#running-a-transformation)为准；下表记录用户行为，不宣称 REST 接口兼容。

| 上游行为 | Rust 主线 | 证据或缺口 |
| --- | --- | --- |
| 对已有资料选择模板并后台生成洞见 | 已实现 | [HTTP 测试](../../tests/source-insights.test.mjs)：仅发送所选单份原文，局限于关联资料 |
| 查看洞见、重复执行后保留多个结果 | 已实现 | 同一 HTTP 测试；[真实 Electron 流程](../../tests/ui-smoke.mjs)验证打开资料后的洞见面板 |
| 洞见另存为笔记、删除洞见不删除笔记 | 已实现 | HTTP 与 Electron 流程覆盖 |
| 添加资料时选模板并自动生成 | 已实现（桌面） | 下方模板验收覆盖默认勾选、取消、批量逐份生成和失败隔离 |
| 文本检索洞见并打开原条目 | 已实现（当前笔记本） | 据[上游搜索指南](https://github.com/lfnovo/open-notebook/blob/ef2ef536f0a22af363c03429333af699f0e643ca/docs/3-USER-GUIDE/search.md)；本版显式包含洞见，同时匹配标题和正文。上述 HTTP 测试验证归属、空选择、同名条目、解绑/删除、恢复与旧请求；Electron 验证打开所属资料的对应原洞见 |
| 向量检索洞见 | 已实现（全库入口） | 见下方全量索引验收；当前笔记本旧混合检索和聊天证据选择不变 |
| 「仅洞见」笔记本对话 | 已实现 | 见下方验收；单资料会话为独立流程，不依赖笔记本的上下文选项 |

`POST /api/search` 的[当前笔记本请求](../contract.md#endpoints-bearer-authenticated)用 `notebook_id` 限定单本笔记本，以 `source_ids` 缩小资料与洞见范围，并用 `include_insights: true` 显式启用。跨笔记本的搜索入口和合同见下方，不将同名路由视为上游线协议兼容。

## 逐项验收：笔记本聊天资料上下文

依据固定提交的[聊天指南](https://github.com/lfnovo/open-notebook/blob/ef2ef536f0a22af363c03429333af699f0e643ca/docs/3-USER-GUIDE/chat-effectively.md)和[上下文组装源码](https://github.com/lfnovo/open-notebook/blob/ef2ef536f0a22af363c03429333af699f0e643ca/open_notebook/utils/context_builder.py)。

| 行为 | 已验证的范围 |
| --- | --- |
| 逐条循环和批量切换 | [Windows Electron smoke](../../tests/ui-smoke.mjs)：排除、仅洞见、全文；无洞见时批量仅洞见会排除；在同一打开的工作区重新关联不会清掉排除，重新加载则回到默认值。笔记维持显式勾选，与上游默认包含笔记不同。 |
| 仅洞见不附带资料正文 | [真实 Rust HTTP/SQLite + 确定性模型](../../tests/source-insights.test.mjs)核对出站消息，验证全文含正文及洞见，未选和外部资料不会混入。另有本版「检索所选范围」；只给当前允许的证据排序，不生成洞见向量。 |
| 历史范围随证据变更 | 模型请求体验证：未引用的资料也受范围约束、降级为仅洞见后不重发旧原文、解绑重连期间不发陈旧聊天请求、生成中删除洞见不保存过期回合。历史仍本地可读。 |
| 引用和兼容 | Electron 可从洞见引用打开快照及对应原洞见，删除后照常查看快照。HTTP 验证 v4 近预算快照、孤立快照不带原文、篡改回滚、导入历史仅显示；旧资料/笔记引用和 v1–v3 原生 JSON 仍可读取。 |
| SQLite 升级 | Rust 回归测试覆盖 v1 工作区和不改写引用；本机还用前一版核心写入 v3 工作区，再由新版迁移、重启，核对旧引用可读、旧回合不重发、新范围跨重启有效。 |

这是本地 [`POST /api/chat`](../contract.md#endpoints-bearer-authenticated) 行为交付，不是上游 `/api/chat/context`、`/api/chat/execute` 的线路兼容。保留 50,000 字符预算，超限报错，不切换上游的大上下文模型；未使用真实外部模型账户验证。

## 逐项验收：单资料对话

基线：[用户指南的 Source Chat](https://github.com/lfnovo/open-notebook/blob/ef2ef536f0a22af363c03429333af699f0e643ca/docs/3-USER-GUIDE/chat-effectively.md#source-chat)、[路由](https://github.com/lfnovo/open-notebook/blob/ef2ef536f0a22af363c03429333af699f0e643ca/api/routers/source_chat.py)、[上下文组装](https://github.com/lfnovo/open-notebook/blob/ef2ef536f0a22af363c03429333af699f0e643ca/open_notebook/utils/context_builder.py)。

| 行为 | 已验证的范围 |
| --- | --- |
| 创建、重命名、删除、切换、选择会话模型 | [Windows Electron smoke](../../tests/ui-smoke.mjs)覆盖从资料打开、首次问答、重命名、新建、切换、删除和关闭重开；[HTTP/SQLite](../../tests/source-chat.test.mjs)另测本地模型覆盖和服务重启。一个资料跨笔记本关联时共享其会话，只有仍关联的笔记本可读写。 |
| 单资料取证和超长截断 | HTTP fixture 捕获实际出站请求：只发送选定资料原文与自身洞见，不读其他资料、笔记或笔记本会话。按连接的窗口和输出余量保守估算，截断保留 UTF-8 前缀、可容纳的整条洞见，并在回答中提示。不是上游约 50,000 token 的同一算法。 |
| 原文和洞见引用、失败与并发 | 引用显示本轮快照；被删洞见造成旧证据范围失效，即使该洞见未被引用也不重发该回合。并发闸门、解绑再关联与删除会话时丢弃迟到结果；服务错误和无效编号不会留下半条问答。 |
| 兼容与迁移 | 前一版 Windows 核心建立的 v4 工作区已实际迁移到 v5 并重启，核对旧引用、模型元数据和独立资料会话。原生 JSON v1–v5 可导入，包含资料会话时才导出 v5。HTTP 验证大体积引用、删除洞见后的快照、精确去重、冲突回滚、未关联资料不带会话、无凭据及导入历史不重发。 |

六个上游操作均有[本地行为入口](../contract.md#endpoints-bearer-authenticated)，但需同时提供笔记本关联，重命名用 `PATCH`，旧消息路径返回最终 JSON（P11 新增独立 SSE 路径），引用为编号快照且不提供 LangGraph checkpoint、上游 DTO 或原版备份兼容。使用本机确定性协议 fixture，真实外部模型和安装版手动验收未覆盖。

## 逐项验收：分析模板管理和试运行

基线：[转换指南](https://github.com/lfnovo/open-notebook/blob/ef2ef536f0a22af363c03429333af699f0e643ca/docs/3-USER-GUIDE/transformations.md)、[路由](https://github.com/lfnovo/open-notebook/blob/ef2ef536f0a22af363c03429333af699f0e643ca/api/routers/transformations.py)、[预设种子](https://github.com/lfnovo/open-notebook/blob/ef2ef536f0a22af363c03429333af699f0e643ca/open_notebook/database/migrations/5.surrealql)。

| 行为 | 证据和边界 |
| --- | --- |
| 创建、编辑、删除、描述、内置模板 | [真实 Electron](../../tests/ui-smoke.mjs)验证窄窗口图标侧栏仍能按可访问名称打开模板管理，以及管理页与 IPC；[Rust HTTP/SQLite](../../tests/transformations.test.mjs)验证字段、失败回滚、重启和删除不级联。六种内置模板保持上游名称、标题和默认选择，指令/描述本地化；三个原生预设保留。 |
| 模型覆盖 | 试运行、资料洞见和工作室均按单次显式覆盖 → 模板连接 → 默认连接。HTTP fixture 检查实际请求的选定模型，覆盖清空和连接删除；删除覆盖连接不隐式改投其他模型。模板只存连接 ID，不存凭据。 |
| 粘贴文字试运行 | 只向所选模型发送模板指令和本次粘贴的文字，不取笔记本证据、不建任务、不落库。验证原样文本、空输入和 50,000 字符边界、模型截断报错、试运行前后工作区与 SQLite 内容。 |
| 默认勾选、导入执行 | 有可用模型时按默认标记勾选；取消模板与索引后不调用模型。转换和所选索引完成才发布该份新资料，不发布部分洞见，见下方批量导入验收。 |
| 旧数据 | SQLite v5→v6 实际用前一版 Windows 核心建库再升级、重启。保持旧模板 ID、名称、提示和其他工作区记录；同名旧模板优先且不会变成默认，删除/改名的内置模板不会在重启时恢复。原生笔记本 JSON 仍为 v1–v5，不携带全局模板。 |

本地[接口](../contract.md#endpoints-bearer-authenticated)与上游不等价：同名 GET/POST 的响应字段、模型 ID 和错误形状不同；更新用 `PATCH`，试运行用 `POST /api/transformations/:id/preview` 而非 `/execute`，删除返回 `{ok:true}`。资料洞见入口带笔记本关联且批量版本返回同一资料的任务收据，不是上游 DTO。全局共享转换提示词、专用转换默认模型组和大上下文模型自动路由不在本轮范围。使用本机确定性 OpenAI 兼容 HTTP fixture；未实测真实外部模型。

## 逐项验收：全局资料库与资料生命周期

固定上游：[添加资料指南](https://github.com/lfnovo/open-notebook/blob/ef2ef536f0a22af363c03429333af699f0e643ca/docs/3-USER-GUIDE/adding-sources.md)、[资料路由](https://github.com/lfnovo/open-notebook/blob/ef2ef536f0a22af363c03429333af699f0e643ca/api/routers/sources.py)、[笔记本关联路由](https://github.com/lfnovo/open-notebook/blob/ef2ef536f0a22af363c03429333af699f0e643ca/api/routers/notebooks.py)。

| 行为 | 可重放验收证据 |
| --- | --- |
| 全库浏览、搜索、筛选、未关联导入 | [真实 Electron](../../tests/ui-smoke.mjs) 和 [Rust HTTP/SQLite](../../tests/source-library.test.mjs)：关键词、类型和笔记本筛选、分页、未关联导入；匹配资料，不混入笔记、洞见或向量召回。 |
| 共享关联和元数据 | HTTP 验证多目标原子失败与幂等、标题和主题对所有笔记本生效、内容不被替换；Electron 走真实 IPC。原生备份恢复新资料的主题但不覆盖已有共享元数据。 |
| 移出与全局删除 | Electron 验证移出仍保留另一笔记本、全局删除有单独确认和取消。HTTP 验证历史引用快照、篡改回滚、未触及的文件、重定向目录拒绝与重启后回收；Electron 导入 PDF 后比较原件和副本字节，确认只回收应用副本。 |
| 链接重新处理 | [Rust 测试](../../crates/notebook-core/src/source_library/tests.rs) 用本机 HTTP 正文及真实任务发布事务验证共享 ID、旧索引/洞见失效、原文快照、无变化/重复/过期响应；实际 HTTP 路由用生产网络规则拒绝本机链接，失败保留原数据。无登录网页或脚本渲染，不调用模型。 |
| 旧数据 | v6 SQLite 表结构的隔离工作区升级到 v7，重开核对旧资料 ID、关联、片段和本地副本；v1–v5 原生 JSON 仍可读，v6 的孤立引用和旧摘录可导入但不会用于历史提示。 |

[本地合同](../contract.md#endpoints-bearer-authenticated)与上游 REST 不等价：列表的筛选和封装、ID、错误与删除收据不同；元数据用 `PATCH`，多目标关联用本地批量接口，刷新为 `/reprocess` 而不是上游命令 `/retry`。现有 `rust_v0_1_same_method_path` 列保持初版统计。Web 正文和模型使用隔离的确定性 fixture，不代表真实供应商或安装版的完整覆盖。

## 逐项验收：持久资料任务

对照固定上游的[资料进度与重试](https://github.com/lfnovo/open-notebook/blob/ef2ef536f0a22af363c03429333af699f0e643ca/api/routers/sources.py#L1077)、[资料与嵌入命令](https://github.com/lfnovo/open-notebook/tree/ef2ef536f0a22af363c03429333af699f0e643ca/commands)和[通用命令服务](https://github.com/lfnovo/open-notebook/blob/ef2ef536f0a22af363c03429333af699f0e643ca/api/command_service.py)。上游的通用列表和取消在此提交仍是占位；本地列表与取消有实际 SQLite 行为，不以相同路径作为证据。

| 行为 | 可重放证据与边界 |
| --- | --- |
| 入队、阶段、进度和失败原因 | [真实 Rust HTTP/SQLite](../../tests/jobs.test.mjs) 覆盖两任务并发、同资料同类互斥、排队取消、已完成状态不回滚；[Rust 断开请求测试](../../crates/notebook-core/tests/insight_lifecycle.rs) 验证入队与执行不因 HTTP 断开而分离。 |
| 取消、重试和重启 | HTTP fixture 验证解绑再关联阻止旧结果、重复重试只返回同一个新任务、保留原模型连接 ID、杀掉核心后不重放已发出的请求。重启将所有未完成任务明确标为失败，不做自动断点续跑；已发请求不能撤回，手动重跑可能重新计费。 |
| 成功才发布 | 后续 embedding 批次失败、第二条向量写入失败和第二模板生成失败不发布部分结果；预先存在的索引不会被覆盖。网页刷新只在成功时替换正文，结果与收据一并提交。 |
| 桌面与旧数据 | [真实 Electron](../../tests/ui-smoke.mjs) 在工作区刷新失败时仍显示索引任务失败并可重试、重开和取消洞见、重开和重试网页刷新。隔离的 SQLite v7 表保留旧任务 ID，未完成旧任务明确失败且不伪造参数。原生 JSON v1–v6 不携带任务或凭据。 |

本地 [`/api/jobs`](../contract.md#endpoints-bearer-authenticated) 使用收据、阶段和错误文本，不使用 SurrealDB `command_id`、上游 DTO、注册表或自动重试策略。全库 embedding 重建、笔记/洞见向量生成、工作室同步转换和真实外部供应商不属于本轮验收。

## 逐项验收：批量添加资料与导入处理

对照固定提交的[向导与默认行为](https://github.com/lfnovo/open-notebook/blob/ef2ef536f0a22af363c03429333af699f0e643ca/docs/3-USER-GUIDE/adding-sources.md)、[提交逻辑](https://github.com/lfnovo/open-notebook/blob/ef2ef536f0a22af363c03429333af699f0e643ca/frontend/src/components/sources/AddSourceDialog.tsx)和[资料处理命令](https://github.com/lfnovo/open-notebook/blob/ef2ef536f0a22af363c03429333af699f0e643ca/commands/source_commands.py)。

| 行为 | 可重放证据与边界 |
| --- | --- |
| 来源、批次和关联 | [Electron smoke](../../tests/ui-smoke.mjs) 实际选择多份 PDF/TXT/Markdown 或粘贴文字；按行分割多链接，错误逐项显示。当前笔记本预选，多选目标原子关联；资料库可不选。单文件/链接可手动命名，批量分别使用文件名或网页标题（缺失时用域名/路径）。本机使用两个公开 URL 验证批量成功和自动命名，自动测试不依赖外网。每批最多 50 份，单文件 50 MiB，粘贴按纯文本处理；后续文件扩展见 [P16](#p16-本地文档导入)。 |
| 默认和模型数据隔离 | [HTTP/SQLite fixture](../../tests/source-imports.test.mjs) 验证 Ask／Always／Never、默认模型缺失时的纯文本路径、模板和索引失败不发布、重试保持选择且只发该份资料；Electron 在窄窗通过「模型与设置」图标修改并验证默认值，还验证默认模板和索引、只重试批次中的失败项。转换沿用原文加标题 50,000 字符预算，不自动全量压缩长文。 |
| 可见性、失败与恢复 | 每项的资料、笔记本关联、索引、洞见与成功收据在同一 SQLite 事务发布。原件来自只读用户选择的暂存快照，提交回滚会回收新安装的原件；重启清理孤立副本并标记未完成任务，不自动重发。HTTP 验证实际进程中断、模拟原件安装后提交前中断、SQLite 拒绝完成、原件逐字节保存与删除、密钥不入库。只有已发布资料进入搜索或详情；资料库可只读查看该资料的已提交洞见。 |
| 兼容与限度 | SQLite v1–v8 升级到 v9；v1–v6 本地 JSON 不含任务、暂存、原件或模型凭据。失败输入留作显式重试，可丢弃；无法解析的文件可重新选择有效文件。重试从头运行并可能计费。保留原有同类型同正文去重，不替换已有共享原件。本地 Files/URL 提取不是上游引擎矩阵；未使用收费模型账户。 |

本地[接口](../contract.md#endpoints-bearer-authenticated)返回 `source_import` 收据而非上游 multipart/JSON 的 `SourceResponse` 或 `command_id`；原生工作流在整份资料的选定处理完成后才公开原文，上游可先显示已提取正文。`POST /api/sources` 仍保留原有直接入库行为供兼容调用方使用。不将 `GET /api/sources/:id/insights` 的同名路径、局部设置或这套工作流计作上游线协议通过。

## 逐项验收：全库及多笔记本搜索

对照固定提交的[搜索指南](https://github.com/lfnovo/open-notebook/blob/ef2ef536f0a22af363c03429333af699f0e643ca/docs/3-USER-GUIDE/search.md)、[范围 ADR](https://github.com/lfnovo/open-notebook/blob/ef2ef536f0a22af363c03429333af699f0e643ca/docs/7-DEVELOPMENT/decisions/ADR-008-notebook-scoped-search.md)和[先分组后排序的数据库函数](https://github.com/lfnovo/open-notebook/blob/ef2ef536f0a22af363c03429333af699f0e643ca/open_notebook/database/migrations/26.surrealql)。

| 行为 | 可重放证据与边界 |
| --- | --- |
| 全库、选多本、按类型筛选 | [Rust HTTP/SQLite](../../tests/library-search.test.mjs) 核对不传/空 `notebook_ids` 的全库行为、多个笔记本取并集、非法/已删除 ID 报错、未关联记录、共享资料和洞见去重、暂存与失败导入不可见。旧 API 的 `source_ids:[]` 和桌面「仅搜索已选资料」仍表示不搜资料。 |
| 明确的相关性与分页 | 先按范围和类型限定候选，用相关性最高的片段代表每条记录，再排序、统计总数、分页。分数相同按类型和 ID 稳定排序；HTTP 验证 106 条同分记录跨页和重启一致、末页和越界；各页读取当前已提交状态，不冻结正在编辑的库。 |
| 打开原记录 | [真实 Electron](../../tests/ui-library-search.mjs) 验证窄窗侧栏入口、单项类型、精准页数、定位 PDF 第二页、编辑其他笔记本的原笔记并回读、打开未关联资料的完整洞见，以及取消延迟读取不会覆盖新草稿；HTTP 验证洞见 ID 不能用于错误的父资料。 |
| 资料向量与回退 | 使用已存在的资料向量和配置指纹，精确余弦排序；HTTP fixture 验证仅发送搜索词、解绑后不返回旧资料、失败时回退、未配置或无索引时不调用模型、凭据不入库。Electron 在模型恢复后明确提示从第一页重开，不混用文本和向量的页码。笔记和洞见的后续扩展见下节。 |

P08 不改变 SQLite 或原生 JSON 版本。上游同名 `POST /api/search` 的 `type`、`search_sources`、`search_notes`、`search_type` 和上游记录 ID 不等于本地 `mode`、`kinds`、`offset` 与记录 DTO；上游的 `total_count` 在固定版本中仅计返回条数。新本地 `GET /api/notes/:id` 的字段与上游 `note_type`、`created`、`updated` 不同，仅记录原生行为证据，不宣称线路兼容。不含 Ask 或真实外部模型验收。

## 逐项验收：笔记、洞见向量与全量索引（P09）

对照固定提交的[搜索指南](https://github.com/lfnovo/open-notebook/blob/ef2ef536f0a22af363c03429333af699f0e643ca/docs/3-USER-GUIDE/search.md)、[重建接口](https://github.com/lfnovo/open-notebook/blob/ef2ef536f0a22af363c03429333af699f0e643ca/api/routers/embedding_rebuild.py)和[嵌入命令](https://github.com/lfnovo/open-notebook/blob/ef2ef536f0a22af363c03429333af699f0e643ca/commands/embedding_commands.py)。

| 行为 | 可重放证据与边界 |
| --- | --- |
| 资料、笔记、洞见的正文向量 | [Rust HTTP/SQLite fixture](../../tests/library-index.test.mjs) 用不同语言、没有字面交集的查询与正文验证三个类型；匹配真实笔记本并集、全库内未关联资料、共享记录去重与类型筛选。查询模型只收到查询词。按模型类型、地址与向量模型隔离，维度不兼容、当前范围无索引或服务失败则使用同范围文本检索；部分索引不混入文本命中。 |
| 编辑、删除与旧证据 | 修改笔记/洞见的标题或正文会移除该记录所有模型的向量。修改再复原、删除、解绑及模型调用中修改也不会返回旧索引；保留聊天引用快照，旧笔记本搜索及聊天选择不改变。向量分页遇到排名变化提示回第一页。 |
| 全量重建与失败 | [真实 Electron](../../tests/ui-library-index.mjs) 验证窄窗确认、重载后进度、用向量打开原笔记、删除后回退；HTTP 证明确认后按入队时的模型和记录版本逐项提交，真实进度按已处理记录计数。延迟回复、失败、取消及强制终止不发布不完整记录，保留已提交记录；显式重试只处理余项，拒绝模型配置或维度冲突，不自动重发。 |
| 迁移与备份 | SQLite v9→v10 隔离样本保留原有资料向量、笔记、洞见和任务；v1、v2、v5 等旧 schema 回归仍运行。原生 JSON 仍为 v1–v6，不记录派生索引、队列和凭据；fixture 验证 SQLite/WAL 不包含测试密钥。 |

本轮仅实现经确认的全量重建，不在每次保存或导入笔记/洞见后自动向服务发送正文，也不实现上游仅重建已有索引和按类型重建选项。上游进度计提交的子任务；本地 [GET/POST `/api/search/index`](../contract.md#endpoints-bearer-authenticated) 和 `/api/jobs/:id` 返回实际处理进度和持久收据，不兼容上游 `/api/embeddings/rebuild` 的请求、DTO 或 `command_id`。未验证真实外部模型账户，不算作 Ask 或旧 REST 线协议覆盖。

## 逐项验收：全库 Ask（P10）

基线：[Ask 指南](https://github.com/lfnovo/open-notebook/blob/ef2ef536f0a22af363c03429333af699f0e643ca/docs/3-USER-GUIDE/search.md#ask)、[三阶段图](https://github.com/lfnovo/open-notebook/blob/ef2ef536f0a22af363c03429333af699f0e643ca/open_notebook/graphs/ask.py)、[HTTP 入口](https://github.com/lfnovo/open-notebook/blob/ef2ef536f0a22af363c03429333af699f0e643ca/api/routers/search.py#L141)。

| 行为 | 可重放证据与边界 |
| --- | --- |
| 规划、逐项查证、汇总 | [真实 Rust HTTP/SQLite](../../tests/ask.test.mjs) 使用确定性 OpenAI 兼容 HTTP fixture，核对出站模型、顺序、检索词与阶段。使用最多五个检索词，依次（非上游并行）查询默认模型索引，覆盖资料、洞见与笔记，不回退文本。 |
| 范围、结构化失败与引用 | 多本笔记本取并集；非法/不存在的范围不出站，范围内没有索引则不发向量请求。检查实际请求中只有检索词和该阶段可用的证据。后续检索中修改未引用证据、汇总时解绑再关联，都阻止后续泄露或落库。逐项只允许本次命中编号，汇总只允许已引用编号。无命中或模型弃答不生成汇总；畸形规划/引文错误不落库。校验引用出处不等于证明每条事实。 |
| 桌面进度及保存 | [真实 Electron](../../tests/ui-ask.mjs) 在紧凑窗口选择两本笔记本和汇总模型，观察检索计划、逐项回答、刷新恢复、最终回答和原证据，保存到两本笔记本并回读。HTTP 验证所有目的地预校验、重复保存不重复建笔记及原生备份的证据快照。 |
| 持久化和兼容 | 使用 SQLite v10 既有任务收据；原生 JSON v1–v6 不带 Ask 收据或凭据，选择保存的回答是常规 `answer` 笔记。强制终止核心后重开核对：阶段保留、问题未重发，SQLite/WAL 不含未完成回答或测试凭据；完成结果才原子发布。 |

[本地 Ask 合同](../contract.md#endpoints-bearer-authenticated)保留 HTTP 202 与读取收据的路径，P11 新增 SSE 观察。仍使用本地模型连接 ID 和证据快照，不兼容上游同名 SSE 路由，未实现 `/api/search/ask/simple` 的上游 DTO。

## 逐项验收：流式问答、Ask 与取消（P11）

固定上游：[笔记本对话 JSON 执行](https://github.com/lfnovo/open-notebook/blob/ef2ef536f0a22af363c03429333af699f0e643ca/api/routers/chat.py#L316)、[资料问答事件](https://github.com/lfnovo/open-notebook/blob/ef2ef536f0a22af363c03429333af699f0e643ca/api/routers/source_chat.py#L367)、[Ask 阶段 SSE](https://github.com/lfnovo/open-notebook/blob/ef2ef536f0a22af363c03429333af699f0e643ca/api/routers/search.py#L90)、[Ask 前端的空闲超时与停止](https://github.com/lfnovo/open-notebook/blob/ef2ef536f0a22af363c03429333af699f0e643ca/frontend/src/lib/hooks/use-ask.ts#L39)。上游单资料在生成前发用户事件、生成后整条发送回答和上下文提示；本地先显示临时问题和正文分片，最终显示已校验的引用与截断提示。Ask 保留规划、逐项回答、汇总与结束/失败的可见行为，不发送未校验的 JSON 分片。

| 行为 | 证据与边界 |
| --- | --- |
| 真实正文流 | [HTTP/SQLite 分片 fixture](../../tests/streaming.test.mjs) 覆盖 OpenAI 兼容 SSE、Anthropic Messages SSE、Ollama NDJSON，跨 UTF-8、SSE 帧、推理标签的分片。先读正文再放行模型终止事件；独立推理字段和 `<think>` 块不进入预览。只返回一个正常 JSON 时显示最终结果，不再请求。 |
| 原子保存与失败 | 途中读不到半条问答；异常 EOF、错误事件、畸形负载、截断、范围或原文改变不能发布迟到结果。短 deadline 的[真实模型 HTTP fixture](../../crates/notebook-core/src/live_chat/tests.rs) 验证先读正文再超时、没有回合落库。每次模型 HTTP 最多 120 秒（连接最多 15 秒），不是上游浏览器默认的 10 分钟空闲设置。 |
| 停止、断线、重复请求 | [真实 Electron](../../tests/ui-streaming.mjs) 验证预览无保存入口、停止后清掉预览且保留问题、重载放弃单资料生成，以及丢失提交确认后用历史记录恢复且不重发；HTTP 验证断开关闭本地模型连接，同会话并发只发一次，已提交的请求 ID 不重发。若停止时完整回合已提交，以回读记录为准，不回滚；已请求模型仍可能计费。 |
| Ask | 通过 SSE 观察持久任务；状态快照包含已验证的计划和逐项回答，完成才见可保存的结果，快速阶段可合并。刷新/断开观察不重发或取消；显式停止会关闭正在等待的模型请求，且不会保存最终结果。真实 Electron 验证恢复与停止，HTTP 分片验证最终保存、断开观察与重新连接、SQLite/WAL 不含未发布逐项回答或测试凭据。 |

没有改动 SQLite v10 或原生 JSON v1–v6。原 JSON 聊天路径与 Ask 状态读取仍可用；新的[本地流式合同](../contract.md#streaming)不承诺上游接口、事件结构或可续传的逐 token 历史，也未使用真实外部模型账户或手动安装发行包验收。

## P16 本地文档导入

对照固定提交的[文件格式表](https://github.com/lfnovo/open-notebook/blob/ef2ef536f0a22af363c03429333af699f0e643ca/docs/3-USER-GUIDE/adding-sources.md#supported-content)、[资料处理图](https://github.com/lfnovo/open-notebook/blob/ef2ef536f0a22af363c03429333af699f0e643ca/open_notebook/graphs/source.py)及[上传前置检查](https://github.com/lfnovo/open-notebook/blob/ef2ef536f0a22af363c03429333af699f0e643ca/api/routers/sources.py#L60)。上游交给 `content-core`，常规简单引擎不保证布局，空正文会失败。本地保留三步向导和逐项收据，提取固定为离线纯文本，不复用上游引擎。

| 上游文档扩展名 | 已验收行为及边界 |
| --- | --- |
| PDF、TXT、MD | 沿用原路径；PDF.js 只取文本层及真实页码，TXT/MD 按 UTF-8。`.markdown` 也可选。本卡未实现 OCR。 |
| DOC / DOCX | DOC 读取常见 Word 97–2003 OLE 正文；DOCX 读取 WordprocessingML 正文及基本表格。没有 Word 布局分页，不还原嵌套表格、页眉页脚或隐藏/修订版式。 |
| PPT / PPTX / ODP | 正文保留幻灯片顺序，`[Slide n]` 为文本标签，不能作为 PDF 页码。PPTX/ODP 保留基本表格行列；旧 PPT 仅当解析器识别到表格时保留行列，否则只提取单元文字；不重建空间布局或讲者备注。 |
| XLS / XLSX / ODS | 保留工作表顺序和基本行列，读保存值，不执行公式、不读取外部表。XLSX 不应用数字格式；ODS 不展开末尾仅有样式的空网格。 |
| ODT | 正文段落、标题和表格；不打开外链章节、嵌入内容，不保留布局。 |
| EPUB | 按本地 XHTML spine 阅读顺序，跳过脚本等；不处理 DRM、远程资源或非 XHTML 章节。 |
| HTML / HTM | 离线解析正文、基本表格与实体；UTF-8、BOM 或文件头明确声明的常见编码（样本含 Windows-1252）。不运行 JavaScript、CSS 或打开原 HTML，也不加载图像或其他资源。 |

- [独立 Rust 解析](../../crates/notebook-doc-import/) 和 [stdin 子进程回归](../../crates/notebook-core/tests/document_extract.rs) 使用[可分发的合成样本](../../tests/fixtures/document-import/)；检查二进制容器类型、UTF-8/旧编码、顺序、空白文档、外部关系、超限与结构。ZIP 按读取成员限制解压，HTML 限 2 MiB，桌面一般文件限 50 MiB，120 秒截止；不承诺所有密码保护、旧版变体、复杂布局、合并单元格或 Markdown 内容等同上游。
- [真实 Electron](../../tests/ui-document-import.mjs) 替换系统对话框的选中路径，不替换解析器、React、IPC、HTTP 或 SQLite。12 个新扩展名同批成功，合法空 DOCX/HTM 与错标 XLSX 仅逐项失败；可重试无正文项。验证不加载 HTML 资源、笔记本隔离、无虚构页码、原件逐字节保留、移除选中文件后重启仍可读、JSON 还原及解绑与全局删除区别。[打包 smoke](../../tests/packaged-smoke.test.mjs) 在 Windows CI 用该提交的打包核心验证 PDF 和 DOCX 原件及重启；不等同于手动安装、其他平台或所有格式的打包实测。
- [本地 API](../contract.md#endpoints-bearer-authenticated) 新增源类型 `document`，仍走原生 `source_import` 202 收据和仅限主进程的文件交接；不接受上游 `POST /api/sources` multipart，未新增上游下载接口。SQLite v10 和 JSON v1–v6 旧输入仍可读；新的 `document` 记录要求支持该类型的版本，JSON 只含提取文本，不含原件。抽取阶段不启用模型；只有显式选定的既有转换/索引可以发送正文。

用 `rust-anything` 对有界、确定的逻辑做 `record → diff → gate`，以保存的输入输出作为证据。模型、工作区状态、队列和迁移用隔离实例与固定模型回复进行端到端验证，Python/PyO3 不进入桌面包。已知限制和本版范围详见[功能对照](../feature-parity.md)与[迁移说明](../architecture-and-migration.md)。
