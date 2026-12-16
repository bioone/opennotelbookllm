# R4-T22 · 单用户恢复与发布演练 · 回执

- 日期：2026-12-15 · Windows x64 · Node v26.13.1 · Electron 45.6.1（Node 24.23.0）
- 增量：R4-T22 · 指标：Q18、Q22、Q23、Q24、Q25 · 关联原票：R3-T22、R3-T23、R3-T24、R3-T25、R3-T26、R3-T30、R3-T31
- SQLite schema v53、bundle v22 **未改动**（未新增迁移号）；无新路由、无新 IPC 通道、未改 `policy.cjs`
- 核心 SHA256（本回执 GREEN，最终）：`2134bafdcb3ba42ebf46999187403f36ed16035699a4fdc0dbd9fe8118393496`
- 源码/测试/样本摘要：`HASHES.txt`；样例清单：`sample-manifest-verified.json`、`sample-manifest-merged.json`、`sample-manifest-read-only.json`

## 1. 缺口与本次关闭方式

| 缺口（修前） | 修后行为 | 证据 |
|---|---|---|
| `--workspace-unpack` 只做 `quick_check`+迁移+媒体校验，不检查外键、不说清计数、不产出可重放的清单 | 恢复演练在同一个生产入口里：归档格式 → `quick_check` → 版本分类 → 外键 → 迁移前后内容表计数 → 媒体摘要 → 撤销账本 → 封存，逐项写入一行 JSON 清单并从 stdout 打印 | `GREEN-r4-22.log` 5/5；`sample-manifest-verified.json` |
| 旧/新版本工作区被当作普通错误或误迁移，没有“只读打开 + 具名原因” | schema 1..53 迁移；>53 记为 `schema_too_new`，<1/无 `schema_meta` 记为 `schema_too_old`：只读打开、不做任何写入、不封存，CLI 退出 1、桌面演练退出 2，当前工作区保持不变 | `GREEN-r4-22.log`、`GREEN-ui-recovery.log`、`sample-manifest-read-only.json` |
| 备份之后删除的私人条目在恢复+确认后会复活；依赖它的转述也可能复活 | 桌面把**当前**撤销账本原样交给 worker；worker 合并墓碑（按 UUID、`at_ms` 重排、4096 上限），并在封存前把新墓碑的依赖闭包 `isolate`（依赖不会被“确认恢复”打开）。归档自带的墓碑在无当前账本的机器上仍生效 | `GREEN-restore-privacy.log` 2/2；`sample-manifest-merged.json`（merged=1, isolated=1, sealed=2） |
| 恢复不可重放、无法作为发布证据 | 清单确定（无时钟、无随机、BTreeMap 排序）；桌面入口新增无窗口演练模式，输出 `ReleaseProof{artifact_hash, platform, schema, restore, privacy}`，可写文件，退出码 0/2/1，同输入同清单 | `GREEN-ui-recovery.log`（drill + replay + 平台不符）、`GREEN-install-verification.log` |
| 外键损坏/数据库损坏的副本会静默安装 | `PRAGMA foreign_key_check` 非空或 `quick_check` 失败 → 清单 `status=failed` + 具名原因，退出 1，不替换当前工作区 | `GREEN-r4-22.log`（FK 夹具、撕裂页夹具） |

## 2. 修改文件（独占范围）

| 文件 | 内容 |
|---|---|
| `crates/notebook-core/src/workspace_backup.rs` | 新增恢复演练：`run_drill`、`HandoffState`/`parse_handoff`/`merge_handoff`、内容表计数、`foreign_key_check`、媒体验证重构（`validate_media`）、只读分类与具名原因、确定性清单打印；`unpack` 接受暂存目录里唯一一个 `restore-ledger.json` 交接文件并在读取后删除；未改备份格式（`manifest.version=1`） |
| `crates/notebook-core/src/store.rs` | 新增 `SCHEMA_VERSION = 53`、`OLDEST_MIGRATABLE_SCHEMA = 1`；启动版本闸门改用常量；新增窗口一致性单测 |
| `apps/desktop/electron/main.cjs` | 还原路径：从当前库读取撤销账本（`node:sqlite` 只读 + busy_timeout）交给 worker；解析并校验演练清单（未 verified 不安装）；成功对话框在保留“恢复前路径为最后一行”的前提下附上清单摘要；新增 `ON_RESTORE_DRILL_*` 无窗口演练模式与平台核对 |
| `tests/r4-22.test.mjs`（新） | 5 例：健康副本（计数/外键/媒体字节/账本/封存）、过旧与过新只读、FK 损坏与不可读交接、撕裂页、确定性与桌面契约守卫 |
| `tests/restore-privacy.test.mjs`（新） | 2 例：备份后删除经账本合并后确认仍拒绝（含依赖闭包）；备份前删除在无当前账本的新机器上仍拒绝；断言落在真实 provider 请求体 |
| `tests/ui-recovery.mjs`（新） | 真实 Electron：演练模式（verified→replay→只读退出 2→平台不符退出 1）+ 真实恢复 IPC（对话框报告合并、确认后删除项仍拒绝、请求体证明） |
| `tests/install-verification.test.mjs` | 新增发布证明绑定测试：`artifact_hash` 等于归档字节、`platform` 为运行平台、schema 53、ReleaseProof 五个字段齐全；Linux/Windows 互认反例由平台字段挡住 |
| `tests/large-workspace.test.mjs` | 100 笔记本 / 1000 资料副本的恢复演练：迁移前后逐表相等、共享成员关系保留、恢复后检索可用，记录恢复耗时与首开耗时 |

## 3. RED（修前二进制的失败断言）

| 命令 | 退出码 | 结果 |
|---|---|---|
| `env -u ON_CORE_BIN -u ON_PROJECT_ROOT -u ELECTRON_RUN_AS_NODE node --test --test-concurrency=1 tests/r4-22.test.mjs` | 1 | 0/5 通过：`a healthy copy must restore: 1 恢复需要空的暂存目录和绝对路径。`（交接文件被旧 unpack 拒绝）；过旧副本 “must not report success”（旧行为直接成功）；FK 损坏 “must not be restorable”（旧行为成功）；无清单可读；`main.cjs` 无交接契约 |
| 同上 `tests/restore-privacy.test.mjs` | 命令超时（124） | 第一例 459 ms 失败（合并路径不存在）；第二例在修前二进制下挂起被 900 s 超时终止，日志保留 |

日志：`RED-r4-22-1.log`、`RED-restore-privacy-1.log`。

## 4. GREEN（命令、退出码、结果）

| 命令 | 退出码 | 结果 / 日志 |
|---|---|---|
| `CARGO_BUILD_JOBS=3 cargo build --locked -p open-notebook-core` | 0 | 编译通过 |
| `CARGO_BUILD_JOBS=3 cargo test --locked -p open-notebook-core --lib` | 0 | 408 passed / 0 failed（含新增 4 条单测） |
| `env -u … node --test --test-concurrency=1 tests/r4-22.test.mjs` | 0 | **5/5** `GREEN-r4-22.log` |
| `env -u … node --test --test-concurrency=1 tests/restore-privacy.test.mjs` | 0 | **2/2** `GREEN-restore-privacy.log` |
| 最终合并复跑：`r4-22 + restore-privacy`（最终二进制，含只读墓碑计数） | 0 | **7/7** `GREEN-r4-22+privacy-final.log` |
| 任务定向：`r4-22 + restore-privacy + r4-08 + portable-copy + install-verification + large-workspace` | 0 | **33 tests / 31 pass / 0 fail / 2 skipped**（installer 候选未提供）`GREEN-focused.log` |
| `env -u … node --test tests/r4-11.test.mjs tests/desktop.test.mjs`（受影响回归） | 0 | **25/25** `GREEN-affected.log` |
| `env -u … node --test tests/install-verification.test.mjs` | 0 | 9 tests / 7 pass / 2 skipped（`ON_INSTALLER` 未设）`GREEN-install-verification.log` |
| `npm run typecheck` | 0 | `GREEN-typecheck.log` |
| `env -u … node tests/ui-recovery.mjs` | 0 | 3 PASS：drill verified+replayed；`schema_too_old` 只读退出 2；真实恢复合并且删除项未发 `GREEN-ui-recovery.log` |
| `env -u … node tests/ui-workspace.mjs` | 0 | PASS（既有恢复路径未被破坏）`GREEN-ui-workspace.log` |
| `node --check apps/desktop/electron/main.cjs` | 0 | 语法通过 |
| `python scripts/check-handoff-consistency.py` | 0 | 台账一致（v53/v22 未漂移） |
| `python scripts/check-r4-integration.py --ticket R4-T22` | 0 | 原票/增量/Q 映射可读 |

样例清单（最终二进制生成）：`sample-manifest-merged.json`（`privacy={merge:"merged",merged:1,isolated:1,tombstones:1,sealed:2}`）、`sample-manifest-verified.json`（无当前账本：`merge:"paused_missing_ledger"，sealed:2`）、`sample-manifest-read-only.json`（`schema_too_old`，未迁移、未写标记）。

大工作区演练数字（本机、热缓存、单次观察）：`restore_ms=358`、`first_open_ms=6`、100 笔记本 / 1000 资料 / 1001 成员关系逐表一致（`GREEN-focused.log` 内 `T31 restore metrics`）。

## 5. 验收对照

- **恢复零静默丢失**：迁移前后 9 张内容表计数逐表相等；不一致即 `counts_decreased` 拒绝安装；1000 资料规模同样通过。
- **schema 版本 / 外键 / 计数 / 媒体 / 撤销**：五类检查都在清单里逐项命名；媒体包含播客 WAV 的时长与 SHA 校验、视频渲染记录、原件字节身份，测试还逐字节比对恢复后的 WAV。
- **旧工作区只读**：过旧/过新副本不改版本号、不写恢复标记、退出非零、桌面不替换当前工作区；可迁移的 v52 副本仍正常迁移到 v53（清单 `schema.found=52`）。
- **隐私优先于恢复**：三种删除边界（归档内墓碑、当前账本合并墓碑、新墓碑的依赖闭包）在用户显式确认恢复之后仍被守卫拒绝，并在真实请求体中验证。
- **可重放清单**：同一归档 + 同一交接 = 完全相同的清单（deepEqual）；桌面演练同输入同输出，证据可落盘。
- **失败及恢复画面**：ui-recovery 断言对话框摘要含“已合并当前删除记录 / 已隔离待确认”；config 失败路径返回具名原因且当前工作区不变。

关联 R3 原票进度：T22 恢复半边（发布证明 + 升级后恢复）本票有证据，安装包/签名仍 Not Run；T23 在 R4-T08 之上补“校验+清单+账本合并”；T31 补大规模可恢复性；T30 桌面入口证据（ui-recovery/ui-workspace）；T24、T25、T26 本票未触及相应领域模块，维持 Not Run。

## 6. 集成者必须接的线

1. **测试注册**（本票未改 `package.json`）：`tests/r4-22.test.mjs`、`tests/restore-privacy.test.mjs` → `test:integration`；`tests/ui-recovery.mjs` → `test:ui`（或作为发布演练脚本单独调用）。`install-verification` 的发布证明用例已在 `test:release` 文件内。
2. **无需改 `policy.cjs`**：没有新路由/IPC；演练模式由环境变量驱动，恢复仍走既有 `notebook:workspace-restore`。
3. **Electron 运行时必须带 `node:sqlite`**（本机 45.6.1 / Node 24.23.0 已验证）。若运行时缺失，`revocationHandoff` 返回不可读交接 → 恢复被拒绝（安全方向），需要 UI 文案。
4. 若要发布演练进入发行流程，`scripts/verify-windows-install.mjs` 可调用桌面演练做平台/工件证明（该文件不在本票所有权内，未改）。
5. 桌面渲染器如需展示完整清单（而不只是对话框摘要），把 `main.cjs` 中的 `drillSummary`/manifest 经新 IPC 暴露；本票不新增通道。

## 7. Not Run

- 真实安装包/升级/卸载/回滚与签名（`ON_INSTALLER` 未提供；外部前置条件）。
- macOS/Linux 实机；本回执仅 Windows x64。
- 断电、磁盘写满、升级中断下的新演练（既有 `installWorkspace` 日志回退仍由 `tests/desktop.test.mjs` 覆盖，本票未在新入口重放）。
- 真实付费模型与任何外发。
- §8.2 全量门禁、`cargo test --workspace`、`npm run test:integration/test:desktop/test:release` 全量套件（按任务要求未跑）。

## 8. 剩余风险

1. 交接账本在 core 运行期间只读抓取：抓取之后、`pauseWorkspace` 之前提交的删除不会进入本次合并（窗口极小；读失败即拒绝恢复，不会静默放行）。
2. 合并后的墓碑受 4096 上限约束，极旧的删除会像正常操作一样被挤出最老记录；恢复封存仍是第二道闸。
3. 绕过 `--workspace-unpack` 的文件级拷贝恢复不会触发封存/合并（R4-T11 已知边界，产品路径已封）。
4. 只读降级时清单把媒体检查记为 skip：过旧副本的媒体没有逐项校验（不安装，故不影响激活数据）。
5. 性能数字为单机热缓存单次观察，不是固定机器基准；未测 10 万资料。
6. `--workspace-unpack` 现在总会打印一行清单到 stdout；任何解析 stdout 的调用方需要容忍该行（桌面 worker 已改为解析它）。

## 9. 下一命令

~~~bash
env -u ON_CORE_BIN -u ON_PROJECT_ROOT -u ELECTRON_RUN_AS_NODE node --test --test-concurrency=1 tests/r4-22.test.mjs tests/restore-privacy.test.mjs
env -u ON_CORE_BIN -u ON_PROJECT_ROOT -u ELECTRON_RUN_AS_NODE node tests/ui-recovery.mjs
~~~
