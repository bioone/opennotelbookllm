# R4-T20 低打扰建议和本地周回顾 — 验证回执

- 票号：R4-T20（阶段 D · P2）。关联原票：R3-T13、R3-T19、R3-T21。实现依赖（均已集成）：R4-T15（next-action 选择器）、R4-T16（阅读深度/预览）、R4-T19（影响日期）。
- 评测项：Q20（主动 · 净帮助，主要）、Q26（研究 · 专题复开），Q16（记忆 · 准确相关召回）仅间接覆盖（本票不读写长期记忆条目）。
- 平台：Windows 10.0.26300 / MSYS2；Node v26.13.1；rustc 1.100.1 / cargo 1.100.1；SQLite 工作区结构 v53、bundle v22（**未迁移、未改 schema**）。
- 工作树：非 git 仓库、未提交；证据目录 `agent-handoff/verification/r4-20-20261215/`。

## 1. 结论摘要

建议默认关闭；开启后每条建议都带 `reason`（为何存在）、`cost`（打扰成本与评分）、`dismiss`（如何忽略/延后/永久关闭）；忽略永久生效且跨重启；延后到期前不出现、到期后带“曾被延后”标注返回；单会话 ≤1、每个本地日 ≤2、同日两跳之间 4 小时静默；送达/忽略/延后/打扰计数可观察且与实际送达一致；本地周回顾不产生任何 provider 请求。正例“资料换版 → 报告给出核对入口”成立；无证据/静默期/关闭后均 0 打扰，并有命令级证据。

## 2. 修前 RED（输入与失败）

命令（改动前，默认 core 二进制 0d65bd9e… 的上一版）：

```
env -u ON_CORE_BIN -u ON_PROJECT_ROOT -u ELECTRON_RUN_AS_NODE node --test --test-concurrency=1 tests/r4-20.test.mjs
```

退出码 1，`tests 6 / pass 0 / fail 6`。每例在首个请求上失败：

```
Error: 接口不存在或已删除        status: 404, code: 'not_found'
  at tests/r4-20.test.mjs:95:15   (GET /api/notebooks/{id}/suggestions)
```

即：当时没有“学习价值 vs 打扰成本”的选择规则，没有可持久忽略的入口，也没有本地周回顾入口。日志：`red-r4-20.log`（sha256 `5693cff1…`）。RED 只证明入口缺失，后续 GREEN 覆盖完整正常/错误路径（含 400/409）。

## 3. 修后 GREEN

```
CARGO_BUILD_JOBS=3 cargo build --locked -p open-notebook-core          # exit 0
cargo test --locked -p open-notebook-core --lib personalization::nudge # exit 0, 6 passed 0 failed
env -u ON_CORE_BIN -u ON_PROJECT_ROOT -u ELECTRON_RUN_AS_NODE node --test --test-concurrency=1 tests/r4-20.test.mjs
                                                                       # exit 0, 6 passed 0 failed
env -u ON_CORE_BIN -u ON_PROJECT_ROOT -u ELECTRON_RUN_AS_NODE node --test --test-concurrency=1 \
  tests/r4-20.test.mjs tests/r4-15.test.mjs tests/r4-16.test.mjs tests/r4-19.test.mjs \
  tests/job-notifications.test.mjs tests/learning.test.mjs             # exit 0, 30 passed 0 failed
npm run typecheck                                                      # exit 0
```

日志：`green-r4-20.log`（`fc94dcdf…`）、`focused-r4-20.log`（`a93f11aa…`）、`unit-nudge.log`（`8e30326b…`）、`typecheck.log`（`6ec7ff79…`）。core 二进制摘要 `0d65bd9e94b583793c63b98f142e0d3345434c2872378bccf4a2792852f97b58`；测试文件摘要 `4d511cf5…`（完整清单见 `hashes.txt`）。

### 逐条验收对应

| 验收点（卡） | 用例 | 证据 |
|---|---|---|
| 关闭后展示 0，净收益未知不默认开 | R4-T20(a) | `enabled:false`、`suggestions:[]`、`gates` 给出 disabled 理由、计数为 0；只读预览不计数 |
| 关闭后仍不打扰（重新开启也不复活忽略项） | R4-T20(c) | 重启后 GET 仍 0 条；`excluded` 保留 `dismissed` 原因 |
| 单会话 ≤1 | R4-T20(b)（同 session 第二次、Rust 单测） | `session_cap` gate；送达计数不变 |
| 每天 ≤2 + 同日静默期 | R4-T20(b)、R4-T20(f) | 同日第二跳被 `quiet` 挡下；移动静默后可为 2；第三跳 `daily_cap`；30 个虚拟本地日全部 ≤2 |
| 每条建议有理由/代价/关闭方式 | R4-T20(b) | `reason.text`、`cost.text+score+net`、`dismiss.how+decisions`、`basis_rev`、`action.label`、`next_ms` |
| 忽略、延后、永久关闭 | R4-T20(c)(d) | `PATCH …/suggestions/{id}`（dismiss/snooze）与 `PATCH …/suggestions/preferences`（disable）；延后到期回归带 `history.previously_snoozed` |
| 忽略后不静默返回、跨重启 | R4-T20(c) | 重启后同 id 仍 `dismissed`；`totals.dismissed` 保留 |
| 双拒绝 | R4-T20(c)、Rust 单测 | 重复 dismiss / dismiss→snooze 都是 409，不重复计数 |
| 正例：新证据出现给核对入口 | R4-T20(b) | 资料换版后 `new_impact` 候选给出 `artifact_id+revision_id` 的核对入口（复用 R4-T19 版本漂移判定） |
| 反例：无证据/静默期/关闭后 0 打扰 | R4-T20(a)(b)(c) | 关闭 0；无候选 0；静默期 0；本地日超限 0 |
| 本地周回顾、不外发 | R4-T20(e) | 生成前后 `provider.calls.length` 不变；`local:true`、`model_calls:0`、`egress.sent:false`；摘要带本周真实打扰数 |
| 打扰次数可观察且与送达一致 | R4-T20(b)(e)(f) | `counters.totals/interruptions/day/week` 与逐次返回的 suggestion 数一致 |
| 时区/跨日/重复事件 | Rust 单测 + R4-T20(f) | 日期边界含月末/年末；显式 `day+tz` 校验（901 → 400）；30 日切换 |
| 无模型被动计算 | R4-T20(b)(e)、`nudge.rs` | 建议与周回顾只有 SQL/内存计算，无 provider 调用 |

## 4. 实现与数据兼容

- 新文件 `crates/notebook-core/src/personalization/nudge.rs`：`app_settings` 键 `nudge.v1:<notebook>` 承载设置、决定、送达、会话、计数与可重放事件；默认 `enabled:false`；价值-打扰评分（价值 55–90；基价 10，近 7 天同类送达 +8/条、近 7 天延后 +6/次、近 30 天忽略 +5/条；门槛 25）；4 小时同日静默；每会话 1、每日 2。
- `crates/notebook-core/src/personalization.rs`：模块文档更新（nudge 归属）；无路由改动。
- `crates/notebook-core/src/learning/projection.rs`：新增 4 条路由与处理器（`GET /suggestions`、`PATCH /suggestions/preferences`、`PATCH /suggestions/{id}`、`GET /weekly-review/{week_start}/{tz}`）。处理器放在 learning 模块内，因为学习依据（R4-T15 选择器的 `plan` 输出、R4-T19 版本漂移）被模块私有性限定；候选、动作目标、依据版本直接来自共享选择器，不另造一套判定。
- 前端：新增 `apps/desktop/src/learning/Suggestion.tsx`（理由/代价/关闭 + 本地周回顾）；`LearningJournal.tsx` 在“今日安排”上方挂载；`JobNotifications.tsx` 增加只读打扰计数行（无 session_id，不产生打扰）。
- `job_notifications.rs` 在授权范围内但无需改动：任务回执通道保持原样，建议计数在通知面板以只读方式展示。
- 无迁移、无新表；回退：置 `nudge.v1:*` 的 `enabled=false` 或删除该键，学习/作品数据不受影响；已有决定与计数保留。

## 5. 集成者必须接线（本票未做，按分工不属本文件）

1. `apps/desktop/electron/policy.cjs` 增加 4 条白名单（否则 `tests/route-parity.test.mjs` 故意失败，证据见 `route-parity-policy-gap.log`，exit 1）：
   - `GET ^/api/notebooks/${ID}/suggestions$`
   - `PATCH ^/api/notebooks/${ID}/suggestions/preferences$`
   - `PATCH ^/api/notebooks/${ID}/suggestions/${ID}$`
   - `GET ^/api/notebooks/${ID}/weekly-review/${ID}/${ID}$`
2. `package.json` 把 `tests/r4-20.test.mjs` 注册进目标 suite（本票按指令未改 package.json）。
3. 界面挂载无需改 `App.tsx`：`LearningJournal` 已挂在 `LearningGoals`（`LearningGoals.tsx:579`），建议面板随之可达；如需放进其他入口，直接复用 `LearningSuggestions`。

## 6. Not Run

- 全量 §8.2 门禁（按本票指令不执行）；`npm run test:ui`、`build:web` 未跑（前端改动已过 `tsc --noEmit`）。
- Q20 的真人部分：建议完成率、与关闭建议时的配对净改稿时间、误报人工复核；本票只留了机器可观察的打扰/忽略/延后计数。
- Q16 的记忆专项（本票不触碰记忆条目）与 Q26 的 100+5 规模实测。
- 真实模型、安装包、Linux/macOS 平台验证。

## 7. 风险与回滚

- 评分数值与静默/再现窗口是产品判断，尚未经真人校准；因此默认关闭是硬边界。
- 每日上限按客户端显式 `day` 标签计数；本机单用户场景下不是安全边界，但改系统时钟/伪造 day 可放宽上限。
- 周活动的 SQL 与 `learning/journal.rs` 的日活动查询同构；journal 模块私有，若其口径变化需同步（已在代码注明）。
- 回滚：关闭开关或删除 `nudge.v1:*` 键；无 schema/迁移影响，重启后立即生效。

## 8. 证据索引

- RED：`red-r4-20.log`（6/6 404）
- GREEN：`green-r4-20.log`（6/6）＋ `focused-r4-20.log`（30/30）
- 单元：`unit-nudge.log`（6/6）、`typecheck.log`（0）
- 集成缺口：`route-parity-policy-gap.log`（4 条待接线，exit 1，非产品失败）
- 摘要：`hashes.txt`（二进制、源码、全部日志）
- 上游复用证据：`agent-handoff/verification/r4-15-20261215/`（选择器）、`r4-19-20261215/`（影响日期）、`r4-16-20261215/`（阅读深度）、`r4-13-20261215/`（任务/事件流）。
