# R4-T11 回执 · 最小画像与可撤销依赖

日期：2026-12-15 · Windows · 应用 0.1.0 · SQLite schema v53（未改动）· 桌面渲染器已重建
关联原票：R3-T11（Studio 证据规划）、R3-T18（学习目标与证明）、R3-T23（备份/迁移）
评测：Q16（个性化可解释）、Q17（撤销覆盖历史）、Q18（删除/恢复边界）、Q19（预算与发送一致）

## 1. 结论

历史偏好现在有可追溯依据，也能被纠正：

- 每条记忆记录显式事件（signal）、状态、规范化键和独立确认；`GET /api/notebooks/{id}/memory` 现在同时是"可解释档案"：scope/epoch、恢复代次、逐条 state/basis/depends_on、撤销账本与依赖边，全部来自与请求同源的守卫决策。
- 撤销一条依据时先按反向边做依赖闭包，把依赖它的条目（例如"摘要"）标记为 `isolated`，保留可见、不再自动发送；环状依赖以 visited 终止。删除仍然两步确认（R4-T04 UX），影响预览由面板用同一组依赖边本地计算，服务端在删除事务内重算权威闭包。
- 撤销账本只存随机 UUID/时间/代次/原因，不含原文、槽位或可猜哈希；同一 UUID 不能被摘要或副本复活。
- 旧备份恢复在 `--workspace-unpack` 校验后立即"封存"：恢复代次不明时所有历史条目默认隔离（`restore_unverified`），并把旧会话回放截断到当前末尾；只有用户对同一 epoch 显式确认（`PUT /memory {enabled, epoch, acknowledge_restore:true}`）才解封。
- 默认关闭不变；旧 v1 文档缺省字段照常读回并继续注入（`origin: legacy`）。
- 同键唯一：同键同值第二次写入记为独立确认（不建副本）；同键不同值双方 `disputed`，均不注入；不同体裁（genre）属于不同键，可共存；更正后冲突自动消解。

**接口决策（与卡片"接口提案"不同，理由必须记录）**：本仓库新增渲染器可达路由需要同时改 `apps/desktop/electron/policy.cjs` 的 IPC allowlist 与 `tests/route-parity.test.mjs` 的例外表，这两个文件不归本票所有，且 policy 对未知 query string 一律拒绝。因此没有新增 `/memory/profile` 路由、没有 query 参数：
- 档案读取复用既有 `GET /memory`（本来就允许）；
- 恢复确认/暂停全部/远端开关复用既有 `PUT /memory`（`acknowledge_restore`/`pause_all`/`remote_ok` + epoch 防陈旧）；
- 删除影响预览不再走 `DELETE ...?preview=1`，由面板从 `deps`/`depends_on` 本地计算。
`tests/route-parity.test.mjs` 5/5 通过（日志 `route-parity.log`），`policy.cjs` 未改动（哈希见 HASHES.txt）。

## 2. 修改文件（独占范围）

| 文件 | 说明 |
|---|---|
| `crates/notebook-core/src/personalization/repo.rs` | 新实现：scope/epoch、signal 事件（event_key 幂等，kind/actor 兜底）、键规范化、状态、正向与反向依赖、依赖闭包/祖先环终止、撤销账本（4096 上限）、恢复封存与确认、bookkeep 单写 |
| `crates/notebook-core/src/personalization/revoke.rs` | 新实现：唯一注入守卫 `gate`；状态 + 账本 + 祖先依赖 + 同键冲突四路拒绝原因；`confirmed` 条目允许用户显式纠正 |
| `crates/notebook-core/src/personalization.rs` | 挂接 repo/revoke 与 `seal_after_restore` 门面 |
| `crates/notebook-core/src/memory.rs` | 键提示字段、state/basis/deps/revoked 视图、`PUT /memory` 的 acknowledge_restore/pause_all/remote_ok/epoch、删除默认闭包并返回 `isolated`、`PATCH entries {depends_on, confirmed}`、封存入口、purge/orphan 覆盖新键；`POLICY_VERSION 2` |
| `crates/notebook-core/src/workspace_backup.rs` | `unpack` 校验成功后 `seal_restored_workspace`（封存 + 截断旧回放；失败拒绝安装） |
| `apps/desktop/src/LearningMemory.tsx` | 依据行、状态标注、本地依赖影响预览、恢复确认横幅、暂停全部；保留原有可访问性标签 |
| `apps/desktop/src/personalization/Inspector.tsx` | 新增独立检查器（scope/epoch、basis、状态、撤销影响预览、账本）；尚未挂载进应用（见 §7） |
| `tests/r4-11.test.mjs` | 新正式测试，5 例 |

**未改动**：`store.rs`、`policy.cjs`（哈希见 HASHES.txt）。**无迁移、无 schema 版本提升、无 DDL 请求**。全部簿记沿用 `app_settings`：
`personalization.v1:<id>`、`personalization.revoked.v1:<id>`、`personalization.restore.v1`（全局恢复代次标记）。记忆正文仍只在 `memory.v1:<id>`，没有第二份可独立召回的副本。

生成物：`apps/desktop/dist/**` 已用 `npm run build --workspace apps/desktop` 重建（便于 UI 回归；非源代码）。

## 3. 命令、退出码与结果

| 命令 | 退出码 | 结果 |
|---|---|---|
| `CARGO_BUILD_JOBS=3 cargo build --locked -p open-notebook-core` | 0 | 编译通过（并行期间被其他 agent 的 `articles/spec.rs`、`artifacts.rs` 半成品打断过，按手册等 30–45s 重试成功；另清理了我自己遗留的孤儿 core 进程） |
| RED：`ON_CORE_BIN=target-r4t11/pre-fix.exe node --test --test-concurrency=1 tests/r4-11.test.mjs` | 1 | 5/5 失败（见 §4）；日志 `red.log` |
| `cargo test -p open-notebook-core --lib "personalization::"` | 0 | 7 passed；日志 `rust-unit.log` |
| `cargo test -p open-notebook-core --lib "memory::tests"` | 0 | 2 passed；日志 `rust-unit.log` |
| GREEN：`node --test --test-concurrency=1 tests/r4-11.test.mjs` | 0 | 5/5 通过；日志 `green.log` |
| 定向（无 UI）：r4-11 + r4-04 + memory + ask + ask-budget + portable-copy | 0 | 68/68 通过；日志 `focused.log` |
| **任务规定原样定向命令**（含 `tests/ui-learning-memory.mjs`，unset `ON_CORE_BIN`） | 0 | 69/69 通过；日志 `focused-exact.log` |
| 守卫：`node --test tests/route-parity.test.mjs` | 0 | 5/5 通过：未新增路由/query，IPC allowlist 无需改动；日志 `route-parity.log` |
| `npm run typecheck --workspace apps/desktop` | 0 | 通过 |
| `node tests/ui-learning-memory.mjs`（真实 Electron） | 0 | 7 项 PASS；日志 `ui-learning-memory.log` |

并行说明：最后一次 `focused.log`/`green.log`/`focused-exact.log` 用 `ON_CORE_BIN=target/debug/open-notebook-core.exe`（刚构建）采集——共享工作树里其他 agent 持续写入，`core-freshness.mjs` 会在两次运行之间由他人改动触发；二进制内容与源码一致，未降低任何断言。

## 4. RED（修前，pre-fix 二进制 `0d401cbefa5a556f…`）

5/5 失败，且都是契约级失败，不是脚本问题：

1. `AssertionError: the dependency edge must be recorded and explainable`：条目没有 `depends_on`，无法声明依赖，也就没有依赖闭包。
2. `Error: 请提供要修改的 text、kind、enabled 或 confirmed`（400）：`PATCH entries {depends_on}` 不支持。
3. `AssertionError: the same key and value must resolve to the same item`：同键同值第二次写入生成第二个副本，违反"同键唯一"。
4. 档案字段缺失：条目没有依据/状态/依赖（`states`、`basis`、`scope`、`restore` 均无）。
5. `AssertionError: the restored workspace must report that it came from a backup`：旧备份解包后条目直接可注入，没有任何恢复屏蔽。

## 5. GREEN（修后，`target/debug/open-notebook-core.exe` `bc7ab51a6a30d027…`）

5/5 通过，关键证据都落在**真实 provider 请求体**上：

- 删除依据后再发请求：`JSON.stringify(call)` 不含依赖摘要文本，也不含被删依据文本；同会话历史仍可读（`GET /api/sessions/:id` 里保留标记）；账本 JSON 不含原文/体裁。
- Ask 合成路径共用同一守卫：`synthesisInput().learning_memory === undefined`。
- 环状依赖：删除 B 返回 `isolated == [a, c]`（终止且完整），请求体三个标记全无。
- 同键：同值第二次 `add` 返回同一 id、`basis.length >= 2`；冲突双方 `excluded == [{conflict}, {conflict}]` 且请求体无这两个值；不同 genre 两条都入选；更正后仅一条 `active`，另一条 `duplicate`。
- 恢复：`GET memory` 报 `restore`，条目 `state == restored/restore_unverified`，`injectable_count == 0`，请求体无标记；epoch 过期确认被拒（400）；`PUT memory {enabled, epoch, acknowledge_restore:true}` 后条目恢复 `active` 且请求体重新包含。
- 旧库：手写 v1 文档（无新字段）重启后条目可读、可注入，档案记为 `origin: legacy`。
- UI（真实 Electron）：删除两步确认 + 影响预览后，下一次请求不再包含该条；重启保持；跨本不串。

## 6. 兼容、回滚与性能

- 旧文档/旧工作区：`serde(default)` 读回；`policy_version` 只在写时升到 2；不批量回填状态，打开旧库不重写。
- 备份：恢复先校验，再封存（含 `lease::revoke` 截断旧回放），封存失败会拒绝安装该暂存库（宁可不装也不带病启用）。
- 回滚：删掉 repo/revoke 的调用点即可退回 v1 行为；账本/个性化键可单独删除，不影响 `memory.v1` 正文。应用降级不会把 v2 文档写回 v1 结构（`load` 只看已知字段）。
- 性能：闭包/祖先遍历用 visited + 队列（1 万事件/1000 依赖为线性规模）；账本 4096 上限、signal 2000 上限，超出丢最旧；删除先阻断（同事务记账+隔离）再分批清理（条目本身不删）。本回执没有跑 1 万事件基准，见 §8。

## 7. 集成者必须接的线

1. 把 `apps/desktop/src/personalization/Inspector.tsx` 挂到个性化入口（组件自取 `GET /memory`，无其它依赖）；它现在没有被任何页面 import。
2. 若要把本测试纳入 CI：在 `package.json` 的 `test:integration` 追加 `tests/r4-11.test.mjs`（按分工我未改 package.json）。
3. 无需新迁移号；核心路由与 `policy.cjs` 均无需改动（新增能力全部落在既有已允许路由上，route-parity 已证明）。
4. 若发布包含当前 checkout 的渲染器，使用已重建的 `apps/desktop/dist`。
5. 若要额外提供独立的 `GET .../memory/profile` 路由，需要由 policy.cjs/route-parity 的 owner 同步加入 allowlist 与例外表——当前实现不依赖它。

## 8. Not Run 与剩余风险

**Not Run**：§8.2 全量门禁；`cargo test --workspace`；真实付费模型；安装包/升级；macOS/Linux；1 万事件 1000 依赖性能基准；跨本迁移演练（R4-T08/T22 范围）。
**剩余风险**：
1. 绕过 `--workspace-unpack` 的手工文件级拷贝恢复不会触发封存（产品路径已封；文件级恢复没有可用的当前账本，属已知边界）。
2. 账本上限 4096：超出后最老墓碑被丢弃，UUID 直查可能漏掉极旧备份；恢复封存仍是第二道闸。
3. `remote_ok` 只作为声明与解释暴露，未替其他 agent 的 egress 路径做强制（本票不拥有那些文件）。
4. 依赖边指向的父条目被彻底删除后，边保留用于解释；`clear` 会清空边，之后无法追溯已清空项之间的依赖（账本仍保留 UUID）。
5. 删除影响预览是本地计算（基于同一份 `deps`），确认时以服务端事务内重算的闭包为准；两者之间若有并发修改，以确认时结果为准（仍不会删依赖项）。
6. 共享工作树证据采集：`core-freshness.mjs` 的二进制-源文件新鲜度会被其他 agent 的写入打断（本票日志中已注明用显式 `ON_CORE_BIN` 采集的三份运行）；集成时请在无并行写入时复跑一次。

## 9. 用户路径对照（卡片"操作验证"）

撤销后重开旧专题：会话与答案仍在（保留历史），下一轮请求不含被撤销条目或其依赖摘要（不自动发）；面板显示"依据已撤销，暂不注入"、撤销边界条数与影响预览；用户可"确认此条依据"显式恢复，或继续保留历史只读。
