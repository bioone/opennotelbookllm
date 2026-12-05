# 功能对齐与迭代顺序

对照基线是上游 Open Notebook 的固定提交 [`ef2ef536f0a22af363c03429333af699f0e643ca`](https://github.com/lfnovo/open-notebook/tree/ef2ef536f0a22af363c03429333af699f0e643ca)。起始 ZIP 的源码与校验清单保留在本仓库的首个导入提交 `834ef79`，根目录 `SOURCE-MANIFEST.sha256` 仅代表起始 ZIP，不是后续 Git 修订的文件清单。

| 顺序 | 交付 | 放行条件 |
| --- | --- | --- |
| Windows 基线 | 构建本地打包产物；文本层 PDF、原件和工作区重启回归 | Windows 对打包后的 Electron、React、Rust 实际启动验证；安装器安装、卸载与签名另外验收 |
| 0.2 研究核心 | 已完成：笔记文本检索、按需上下文和引用快照；资料洞见手动流程、文本检索、笔记本聊天资料上下文分级。待补：洞见向量检索、单资料会话 | HTTP 与 Electron 分别验证范围、持久化和桌面操作；不把文本命中当成向量检索或播客覆盖 |
| 研究流程 | 可恢复的导入和索引任务、全库搜索、多步 Ask、流式回答与取消 | 中英文样本、确定性模型响应、任务/流的中断与失败路径 |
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
| 添加资料时选模板并自动生成 | 待补 | 尚未接入导入后台流程 |
| 文本检索洞见并打开原条目 | 已实现（当前笔记本） | 据[上游搜索指南](https://github.com/lfnovo/open-notebook/blob/ef2ef536f0a22af363c03429333af699f0e643ca/docs/3-USER-GUIDE/search.md)；本版显式包含洞见，同时匹配标题和正文。上述 HTTP 测试验证归属、空选择、同名条目、解绑/删除、恢复与旧请求；Electron 验证打开所属资料的对应原洞见 |
| 向量检索洞见 | 待补 | 文本检索不创建洞见向量；与资料混合检索分开 |
| 「仅洞见」笔记本对话 | 已实现 | 见下方验收；单资料会话和播客仍分别验收 |

`POST /api/search` 的[本地合同](../contract.md#endpoints-bearer-authenticated)与上游不等价：上游 `search_sources` 会搜索关联洞见正文，客户端用类型和记录 ID 打开洞见；本版以 `notebook_id` 限定单本笔记本，以 `source_ids` 缩小资料与洞见范围，用 `include_insights: true` 显式启用。`api-baseline.csv` 的同名路由仍不算上游合同兼容。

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

用 `rust-anything` 对有界、确定的逻辑做 `record → diff → gate`，以保存的输入输出作为证据。模型、工作区状态、队列和迁移用隔离实例与固定模型回复进行端到端验证，Python/PyO3 不进入桌面包。已知限制和本版范围详见[功能对照](../feature-parity.md)与[迁移说明](../architecture-and-migration.md)。
