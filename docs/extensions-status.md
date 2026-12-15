# 扩展状态：本轮已接通的本地入口与 Not Run 清单

本文件对应当前树的 `task-r3-ext` 切片（审计 `PI_REVIEW_64AF6E2` P2 G39/T26、P1 #5 digest、P2 作品删除）。它只记录两件事：

1. **本轮已接通的本地入口**：已有后端路由、策略与本地测试，只缺桌面调用方或读取路由的部分，现已有真实 Electron 回执。
2. **Not Run 清单**：需要产品决定、真实设备、真实外发传输或人工评审的扩展。每一行给出精确缺失条件与前置决定；未运行就是未运行，不用本地模拟或 `cfg(test)` 策略模块代替端到端交付。

## 1. 本轮接通（Run，本地可执行，证据为 `agent-handoff/verification/goal-baseline-20261214/phase3-ext-tools/`）

| 扩展 | 状态 | 证据 |
| --- | --- | --- |
| T26 出站工具授权/调用/审计 UI | Run（本地） | `tests/ui-outbound-tools.mjs`：无授权 → 403/拒绝且执行数为 0；授权 `lookup.read`/`record.write`；`write_preview` 只预览不计执行数；写入执行；参数不符 schema → 4xx 且执行数不变；撤销后同一调用再次拒绝且执行数不动；审计执行数与核心 `GET …/audit` 逐次一致。文档正文声称有权限不会授予权限（同一场景覆盖） |
| 笔记本 digest 启动与读取 | Run（本地） | 新增 `GET /api/notebooks/{id}/digest`（返回最新发布的 `summary` 原文与 `published_at`）；桌面「资料清单」可启动任务并读取已发布结果；`tests/job-steps.test.mjs` 断言未发布为 `null`、发布后摘要/来源/哈希与存储一致，`tests/ui-outbound-tools.mjs` 断言重开后仍是同一条已存记录 |
| 作品删除（编辑器入口） | Run（本地） | `ArtifactEditor` 的「删除作品」带显式确认，确认后调用既有 `DELETE /api/artifacts/{id}`；库刷新后条目消失，`GET /api/artifacts/{id}` 404；`tests/artifacts.test.mjs` 为 API 回归，E2E 覆盖取消与确认两条路径 |

边界：T26 执行器仍是 `crates/notebook-core/src/outbound_tools.rs` 的**进程内模拟**。本地授权、预览、拒绝与审计已被证明；**真实对外传输与 OS 级隔离仍 Not Run**（见下表 F 行）。digest 为确定性本机任务，不调用模型。

## 2. Not Run（外部条件或产品决定，含精确缺失条件）

| 扩展 | 状态 | 精确缺失条件 | 前置决定 / 依赖 |
| --- | --- | --- | --- |
| 协作与公开分享（T27，G04/G05） | Not Run | 账号/空间/成员/角色/邀请/撤销/分享快照的协议与部署模型；本机数据与服务端副本的边界；无任何 HTTP 路由（`sharing.rs` 仅 `cfg(test)`） | ADR-0001/0002：账号归属与外发边界先定；依赖 T22；按 R3-E27 双用户越权/撤销/分享过期验收 |
| 外部同步 / Drive（T28，G07/G14） | Not Run | OAuth token 的可信凭据存放、远端 fileID/revision/权限状态、`sync_cursor`、断网队列与版本冲突契约；未实现任何连接器连接 | 依赖 T03/T05/T22/T26；先单向 Drive 导入 + 手工刷新，再谈订阅同步；按 R3-E28 验收 |
| 移动采集与实时语音（T32，G63/G67） | Not Run | 真实移动设备与网络切换环境、供应商；`mobile-send.test.mjs` 仅为 HTTP 模拟，桌面 Electron 麦克风不算移动端完成 | 依赖 T22/T28；先定分享队列/配对撤销/离线冲突 ADR，再定客户端 schema；按 R3-E32 验收 |
| 可选科研动画 worker（T34，G55） | Not Run | 真实 renderer（如 Manim/Python 可选 worker）的运行时、FFmpeg/字体/公式工具许可与资源约束；公式渲染需人工验收 | 依赖 T22/T24；主产品无 Python 也必须可安装运行；按 R3-E34 验收 |
| 来源驱动漫画（T35，G68） | Not Run | 未实现 `comic` artifact kind；图像成本与多格角色一致性、文字可读性需要人工评审 | 依赖 T11/T16/T22；先一页科普漫画试点，未实施时矩阵保持 L0；按 R3-E35 验收 |
| T26 残余：真实出站传输与隔离（F：G38/G39/G60） | Not Run | OS 级隔离与真实对外传输验证；当前为受限路由 + 进程内 mock | 路由与授权面已收敛，独立验收真实传输、凭据与副作用边界后再改状态 |
| 真实付费模型/授权（T23）、人工标注/盲评（T14–T16）、安装/签名/跨平台（T22/T30/T31） | Not Run | 可调用的真实 provider 凭据与费用；持证文档、独立标注人、评分规程；Linux/macOS 实机、签名证书、旧安装升级样本、非环回网络门禁 | 审计 P2 A/B/C 类；本地链已绿但未发真实外发，不用模拟冒充质量 |
| 真实 TTS/视频渲染与画面评审（T08/T17/T34/T35） | Not Run | TTS/视频供应商与成本授权；画面/数学/可读性人工评审 | 审计 P2 E 类；与上表动画、漫画共用前置条件 |

**本轮无"本地可做却未完成"项。** 四项交付（T26 UI、digest 读取与入口、作品删除、Not-Run 记录）均有本地回执；唯一保留的模拟边界（T26 执行器）是审计明确列为独立验收的外部条件，不是遗漏。
