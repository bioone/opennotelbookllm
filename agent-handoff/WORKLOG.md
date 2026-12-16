# R3 工作记录

> 每票按模板追加。写清真实命令、平台、退出码、实际断言与 Not Run；
> 诊断脚本 exit 0 表示缺陷仍在，不是修复通过。

## 2026-12-11 · R3-T01 统一唯一交接入口与可验证台账

- **任务与原始问题**：R3-I11——当前交接入口同时指向旧 R2 队列与新 R3 计划；
  review §3.5 的六处版本/状态漂移（STATE、validation、CHANGELOG、README、
  feature-parity、QUEUE）；R2 issue_register 22 条 open 与 26 张 verified 卡并存；
  STATE tickets 有重复 ID `T04-C`；R3 诊断脚本在 Windows 上断言通过后挂住。
- **修改文件与设计决定**：
  - 接入：`.tmp/review3` 包内 `review/` 复制为 `agent-handoff/review/`，`contracts/` 复制为
    `agent-handoff/contracts/`；R3 诊断脚本复制为
    `agent-handoff/verification/r3-diagnostics-20261211/`（四个核心探针 + studio/grader 探针 + 原始回执）。
  - 归档：R1/R2 的 `review/`、`tasks/`、`QUEUE.md`、`PACKAGE_MANIFEST.json` 移入
    `agent-handoff/history/r1r2-2026-12-11/`（`git mv`），旧 STATE 段落另存
    `STATE-r2-sections.json`。
  - 重写：`scripts/check-handoff-consistency.py` 改为 R3 门禁（唯一活动队列、
    R3 编号互引、依赖图、CSV↔JSON 投影、STATE↔backlog 投影、入口文档与
    代码版本标记），并加 `--self-test` 注入 7 类冲突。
  - 文档对齐：`AGENT_START_HERE.md`、`AGENTS.md`、`agent-handoff/STATE.json`、
    `README.md`、`CHANGELOG.md`、`docs/validation.md`、`docs/feature-parity.md`、
    `docs/architecture-and-migration.md` 全部对齐 v50 / bundle v22 与 R3 队列。
  - 一处数据修正：`feature_matrix.csv` 从 `feature_matrix.json` 重新生成，
    消除 47 处 `google_current_sources` 漂移，恢复“CSV 是 JSON 声明列投影”。
  - 诊断收尾：`production_core_probes.mjs` 把 `DatabaseSync` 改为 `finally` 显式关闭，
    修掉 Windows 上断言成功后 EBUSY 标 ✖ 且进程不退出的问题（不改任何断言）。
- **改动前 RED 反例**：
  - 旧 R2 门禁 exit 0，但六处漂移 + 重复 ID + 22 条 open issue 全部存在
    （`gates-20261211/r3-t01/checker-before.log`、`drift-before.log`）。
  - 诊断第 4 例：`EBUSY: resource busy or locked, unlink ...notebook.sqlite3`，
    断言已通过仍标 ✖ 并挂住（`probe-ebusy.log`）。
- **改动后命令与回执**（2026-12-11，win32-x64）：
  | 命令 | 退出码 | 结果 |
  |---|---|---|
  | `python scripts/check-handoff-consistency.py` | 0 | 唯一队列/互引/CSV/STATE/版本标记全部通过 |
  | `python scripts/check-handoff-consistency.py --self-test` | 0 | 7 类注入冲突全被拒绝，干净副本通过 |
  | `node --test --test-concurrency=1 .../core/production_core_probes.mjs` | 0 | tests 4 / pass 4，缺陷仍复现且进程正常退出 |
  | `cargo test --locked --workspace` | 0 | 39 targets，401 pass / 0 fail / 2 ignored |
  | `npm run typecheck` | 0 | tsc --noEmit 通过 |
  | `npm run test:integration` | 0 | 375/375 |
  | `npm run test:desktop` | 0 | 23/23 |
  | `npm run test:baseline` | 0 | 11/11 |
  | `npm run test:release` | 0 | 18 pass / 0 fail / 3 skip（无安装物的 NotRun 规则） |
  | `env -u ELECTRON_RUN_AS_NODE npm run test:ui` | 0 | 31 脚本链，75 行 PASS |
  | `npm run test:guards` | 0 | 20/20 |

  回执：`agent-handoff/verification/gates-20261211/gate-20261211-r3-t01.json`；
  入口文档：`AGENT_START_HERE.md`（首个产品代码任务 R3-T02）。
- **已验证范围与 Not Run**：只改了交接资料、门禁脚本与诊断收尾，**未改产品源码与 schema**；
  真实付费模型、真实安装包与 macOS/Linux 验收 Not Run。
- **数据兼容/回滚**：旧 R2 材料与旧 STATE 段落原样归档，可整体回滚到归档目录；
  产品数据库不动，v50/bundle v22 不变。
- **剩余问题**：R3 其余 34 张卡与 19 条 open issue 见
  `agent-handoff/review/development_backlog.json`、`issue_register.json`；
  `python ../checks/verify_delivery.py --structure-only` 是评审包自身校验，仓库内不适用。
- **下一票与下一命令**：R3-T02（claim/ref 绑定）——先跑
  `cargo build --locked -p open-notebook-core`，再
  `node --test --test-concurrency=1 agent-handoff/verification/r3-diagnostics-20261211/core/production_core_probes.mjs`
  （`CORE-NUMERIC-REF-UNION` 转正式 RED 回归）。

## 2026-12-11 · R3-T02 每条事实主张绑定自己的引用

- **任务与原始问题**：R3-I01——相邻引用的文本用两组 refs 的并集校验，B 原文 900 ms
  仍可借 A 的 42 ms 并以 `cited` 保存（生产 HTTP 反例已复现）。
- **修改文件与设计决定**：
  - `crates/notebook-core/src/grounded_reply/measurements.rs`：把“相邻标签并集校验”
    改为**条款级最近引用归属**。答案先按句子/行边界切分为条款（小数点不再误切）；
    每个数量归属其所在条款的最近引用组，跨空白紧邻的标签仍属于该条款；数值条款
    没有引用、或并列引用的歧义不予通过；数值必须由归属引用的原文支持。旧信封与
    四个入口共用同一 validator，不改协议字段，历史/legacy_unverified 语义不变
    （实现 CORE_CONTRACTS §2 的行为契约，v2 wire 字段留待后续票）。
  - `crates/notebook-core/src/grounded_reply.rs`：新增单元回归
    `a_claim_cannot_borrow_a_neighbouring_references_quantity`（先 RED 后 GREEN）。
  - `tests/claim-outcome.test.mjs`：新增真实 HTTP e2e——用 mock 模型返回
    `Record A: 42 ms [1]. Record B: 42 ms [2].`，断言 `/api/chat` 拒绝且不提交部分回合。
  - `tests/ui-doc-blocks.mjs`：修复门禁中发现的断言竞态——单文件导入成功后向导会
    自动关闭（`SourceImports.tsx` singleSuccess），原断言无条件求值
    `importDialog.innerText()` 会与自动关闭竞争；改为失败时才做 best-effort 读取。
- **改动前 RED 反例**：
  - 单元：`cargo test -p open-notebook-core --lib grounded_reply` → 新回归失败
    （6 passed / 1 failed，panicked “B 的 42 ms 只能由引用 [1] 支持”）。
  - HTTP：诊断 `CORE-NUMERIC-REF-UNION` observed=cited。
  - 证据：`gates-20261211/r3-t02/red-transcript.md`、`gates-20261211/r3-t01/core-probes.log`。
- **改动后命令与回执**（2026-12-11，win32-x64）：
  | 命令 | 退出码 | 结果 |
  |---|---|---|
  | `cargo test --locked -p open-notebook-core --lib grounded_reply` | 0 | 7/7（含新回归） |
  | `node --test tests/grounded-refusals.test.mjs tests/claim-outcome.test.mjs` | 0 | 10/10（含新 e2e） |
  | 诊断四例 | 1（预期） | 借值例不再复现；gap/同 URL/事务三例仍复现（T04–T06） |
  | `cargo test --locked --workspace` | 0 | 402 pass / 0 fail / 2 ignored |
  | `npm run test:integration` | 0 | 376/376 |
  | `npm run typecheck` | 0 | 通过 |
  | `npm run test:desktop` / `test:baseline` / `test:release` / `test:guards` | 0 | 23/23、11/11、18/0/3skip、20/20 |
  | `env -u ELECTRON_RUN_AS_NODE npm run test:ui` | 0 | 75 PASS |
  回执：`gates-20261211/gate-20261211-r3-t02.json`。
- **已验证范围与 Not Run**：覆盖同值不同主体（借值拒绝）、单位换算、条件冲突、
  前置/后置引用、段落/列表/表格；四入口 legacy_unverified 与流式暂存语义未变。
  真实付费模型质量、安装包与跨平台验收 Not Run。
- **数据兼容/回滚**：无 schema/协议字段变化；旧会话与历史回答读取不变。
- **剩余问题**：契约 §2 的 v2 声明式 wire 字段（claims/quote_ids/数量绑定）未引入，
  当前以条款归属实现同一行为契约；R3-I02/I03/I04 等仍属后续票。
- **下一票与下一命令**：R3-T03 同快照证据与 ScopeStamp——先跑
  `core/offline_projections.py` 与 `probe-studio.mjs` 的相关反例，再按 R3-T03 卡实施。

## 2026-12-12 · R3-T03 同一资料快照内生成证据与范围戳

- **任务与原始问题**：R3-I05——`start_report` 先在 `state.db` 读库内检索与证据，再在
  `state.db_read` 单独取 expected stamp；两次独立 await 之间的解绑/编辑/重解析会被
  写成 expected state，最终复核相等而允许发布（评审包的 SQL 交错投影已复现）。
- **修改文件与设计决定**：
  - 新增 `crates/notebook-core/src/research_reports/snapshot.rs`：`acquire()` 在调用方的
    同一短事务里做检索、构建 evidence、生成 stamp，并 `validate_stamp()` 在发送模型前拒绝
    不存在或已解绑的记录；无模型/网络调用在事务内。
  - `research_reports.rs`：`start_report` 的两段读合并为一次 `state.db` 闭包 + 显式
    `db.transaction()`（提交后 run 才 spawn）；`scope_stamp` 改为结构化条目并加入
    `sources.version_id`（同文重解析指针）；未知记录保留 `exists:false` 以参与一致性比较。
  - `transfer.rs`：导入报告的 `report_json` 标记 `access = "snapshot_only"`，历史报告不再
    假装引用当前记录。
- **改动前 RED 反例**：评审包 `offline_projection_receipt.json` 的
  `CORE-REPORT-READ-STAMP-RACE`：`expected == publish`（membership=false）→ 允许发布；
  加上 version_id 缺失、获取阶段不校验 membership、导入报告无访问状态三项能力缺口。
  证据：`gates-20261211/r3-t03/red-transcript.md`。
- **改动后命令与回执**（2026-12-12，win32-x64）：
  | 命令 | 退出码 | 结果 |
  |---|---|---|
  | `cargo test --locked -p open-notebook-core --lib research_reports` | 0 | 9/9（含 3 个新确定性测试） |
  | `node --test tests/research-reports.test.mjs tests/portable-copy.test.mjs` | 0 | 37/37（409 回归与 snapshot_only 断言） |
  | `cargo test --locked --workspace -j1` | 0 | 405 pass / 0 fail / 2 ignored |
  | `npm run test:integration` | 0 | 376/376 |
  | `npm run typecheck`；`test:desktop`；`test:baseline`；`test:release`；`test:guards` | 0 | 23/23、11/11、18/0/3skip、20/20 |
  | `env -u ELECTRON_RUN_AS_NODE npm run test:ui` | 0 | 75 PASS |
  回执：`gates-20261211/gate-20261211-r3-t03.json`。
- **已验证范围与 Not Run**：单事务获取与获取期校验由确定性单元测试覆盖；旧交错在单事务后
  结构上不可构造（如实记录，未伪造生产竞争探针）；真实模型质量、安装包、跨平台 Not Run。
- **数据兼容/回滚**：无 schema 变更；stamp 只在内存中使用；旧报告读取与 v50/bundle22 不变。
- **环境备注**：门禁期间机器多次出现 `STATUS_DLL_INIT_FAILED`（rustc/测试进程无法启动），
  目标逐次重试后全绿；非代码错误。
- **剩余问题**：R3-I02（gap 饥饿）与 R3-I03/I04（候选旧正文/发布非原子）仍属 T04–T06。
- **下一票与下一命令**：R3-T04——先跑诊断 `CORE-GAP-NO-HITS`，再按卡改每 gap 独立 attempt
  与全局停止条件。

## 2026-12-14 · M1 并行实现与 Windows 集成回归

[整组回执及逐项日志](verification/gates-20261214/gate-20261214-m1.json) 记录了代码摘要、命令、结果与早期失败。以 bf56431 和原工作树改动为基线。本次按模块并行，合并后对同一工作树执行整组门禁，未逐票重复全套运行。

### 产品变化

- 普通笔记的正文、修订和时间戳同事务保存，编辑和删除支持基准版本冲突检查。模板分析完成不覆盖正在编辑的草稿。解决恢复后重新打开、保存后刷新失败、回答转笔记回执的处理问题。
- 同工作区的便携副本重新分配资料、洞见、资料会话、轮次和笔记历史来源。普通 JSON 恢复保留原合并规则。原生单本和便携副本都能恢复 501 个修订。损坏 v22 报告在导入事务中拒绝。
- T02/T03 兼容路径补强，T04–T06 覆盖逐问题结果、同 URL 正文变更、已读版本摘要、重开和副本回查、发布事务与错误回滚。检查显式量值与引用归属，未对自然语言语义作完整保证。
- T07 解决跨幻灯片的单位编辑错误及重排、删除后的旁白绑定。T08 更新场景绑定摘要并暂存渲染文件，最终写入或提交失败恢复原版。T09 在合成前冻结全部上传音频。
- T10 的本地评测覆盖引用、拒答、撤回、换版、失败与部分执行。未授权运行返回 Not Run。T30 完成 Windows 可见窗口的实际点击、键盘、像素和播客时间线复验。
- 工程入口见 [模块边界](../docs/architecture-and-migration.md)。交接脚本会拒绝错票回执及过期的 next_action，负例不再假设第一条问题一定处于开放状态。

### 验收与边界

- 旧程序已复现修订失败残留正文、501 版恢复失败、跨副本影响、同句错引、审批错绑、发布失败残留候选和视频文件回滚不完整。首次集成中对历史来源、问题排序、报告格式和保存回执的失败均已修正后复跑。
- Rust 工作区 408 通过、2 忽略。Node 集成 405 通过，定向 118 项为其子集。桌面 23、工程检查 20、基线 11 全部通过。发布 18 通过、3 项安装物检查跳过。类型与生产构建通过，Vite 仍提示大块资源。
- 完整 Windows UI 串 31 个脚本通过，75 条 PASS。随后补强的 PDF、播客及引用可访问性三项单独复测通过。首轮引用宽度等待在原生窗口临界值超时，改为断言真实 CSS 视口尺寸。保留帧率阈值和鼠标命中检查。
- 数据库仍为 v50，bundle v22，无新增迁移。可回退到旧读取器，但旧版的 500 修订限制和副本语义仍然存在。真实模型、实际安装升级和跨平台未验收。Windows 文件换版覆盖正常错误和数据库提交失败，未证明进程强退及断电一致性。
- T08、T30 继续保留为进行中。T08 下一步检查人工审阅和中断恢复，T30 仍需原 Linux 环境对照。T11 在独立模块继续做长文档选材。下一命令见 [STATE.json](STATE.json)。

## 2026-12-14 · M2 模块化交付与 T08 后续验收

[本轮验证记录](verification/gates-20261214/m2/gate-20261214-m2.json) 附每项测试的命令、日志、源码摘要和首轮失败。本轮多个模块在同一工作树并行开发，按合并结果统一验证。

### 交付范围

- T11、T33 从固定开头取样切换到任务、章节和窗口驱动的选材。旧核心在 20 页资料里把第 1 页当成目标，现已验证第 10 页的 731 kPa 实际进入模型请求。覆盖信息保存在本地，旧版与 v22 JSON 交换后未附回执的内容保留“覆盖未知”。
- T08 画面、旁白和音频按场景修订进行人工审核。启动恢复按数据库记录核验摘要和目录，无法核实的文件予以保留。测试模拟目录切换前后重启，未进行物理断电测试。
- T21 成果库聚合当前笔记本内的条目，支持分类、标题和来源搜索、历史版本打开与任务返回。缺少原始身份的旧记录不猜测目标。
- T13、T29 先接深研。任务支持后台运行、重复提交去重、按游标补读、取消和重启恢复。按本限制累计请求次数，未确认的调用计入预算。未统一所有媒体和供应商能力，价格未知时不填费用。
- T14 保留 PDF 页码、单位和原坐标，增加推测角色。有跨页的真实 PDF.js 样例，但尚未覆盖所有复杂表格、扫描件和公式的人工标注。
- T12 使用 SQLite 倒排表和原有分词，保证文本检索的 BM25 口径。首次建立和后续更新按每批最多 128 条进行，批间释放写锁。第二批故障注入、重启、范围变更、损坏回退与重建已验证。

### 检索实测

独立 Debug 工作区，每档一次含首次建索引的全库请求。热查询每个范围各 12 条精确标记，均为 12/12，范围外标记均未命中。5% 子范围高频词查询与原路径的结果、分值和分页相同，但仍需读取全部命中正文。以下数据不代表自然语言召回率。

| 片段数 | 首次查询 | 提交批次 | 全库热查询 P95 | 5% 范围热查询 P95 | 重启后首查 |
|---:|---:|---:|---:|---:|---:|
| 10,000 | 7.38 s | 79 | 7.08 ms | 4.23 ms | 11.44 ms |
| 50,000 | 55.44 s | 391 | 55.24 ms | 35.42 ms | 59.17 ms |
| 100,000 | 119.30 s | 782 | 81.02 ms | 64.92 ms | 83.59 ms |

### 验证与接续

工作区数据库结构从 v50 迁移到 v51，应用版本 0.1.0 与交换格式上限 v22 保持不变。独立旧二进制生成的 v50 样本通过末步故障回滚、重试升级、历史记录和检索回查。旧应用不能打开 v51 库，回退需使用升级前的整库备份。

Rust 417 通过、2 忽略，集成 434 通过。桌面 24、工程约束 20、基线 11 全部通过。发布 18 通过、3 跳过。Windows UI 初版专项 8 项通过，第三次构建完整 31 脚本记录 76 行 PASS。最终构建再次验证了视频场景 UI、104 项接口子集和完整集成。Vite 仍提示部分资源块过大。一次视频目录切换失败的具体原因未确定，后续四次单独运行及最终整组通过。

下一步按 [STATE.json](STATE.json) 推进 T12 的后台预建与人工评测，保留 T13、T14、T29、T30 未覆盖部分。未做真实付费模型、实际安装升级和跨平台验收。

## 2026-12-14 · M2 后台索引、Studio 任务与用量统一

[本轮回执、代码摘要、命令日志和测量原始数据](verification/gates-20261214/m2-studio/gate-20261214-m2-studio.json) 按 Windows 工作树合并验收。独立模块和接口分别见 [架构说明](../docs/architecture-and-migration.md) 与 [API 契约](../docs/contract.md)。

### T12 首次检索

后台工作器在启动和导入后准备索引，按批次归并重复词，复用 SQLite 中的整数文档号。待处理范围超过 512 条时，查询可以先按当前范围执行 BM25。索引缺失、落库失败和待更新时不跳过原文。命中范围极广时顺序读取，避免按 UUID 大量随机查找。

同一台机器、相同语料摘要、Debug 核心。旧版一轮首次请求包括同步建索引。新版从最后一份导入确认开始计时，三次独立工作区取中位数。每档另用最终高频词策略复验一次。索引就绪由 SQLite 待更新队列清空时间观测，另查实际倒排路径确认。时间不含导入，导入用时单列。

| 片段 | 旧版首次查询 | 新版导入中位数 | 新版首个可用结果 | 新版索引就绪 | 最终复验首个结果 | 最终复验索引就绪 |
|---:|---:|---:|---:|---:|---:|---:|
| 10,000 | 7.38 s | 2.10 s | 0.42 s | 1.56 s | 0.59 s | 2.62 s |
| 50,000 | 55.44 s | 15.93 s | 2.09 s | 13.25 s | 2.02 s | 16.53 s |
| 100,000 | 119.30 s | 58.54 s | 5.35 s | 35.61 s | 3.99 s | 27.80 s |

每档全库、限定范围各 12 个标记，全部命中，范围外无误命中。另用 25 份双语合成资料及 100 条有指定来源、页码和原句的查询单独测量，首位 98/100，前五 100/100，与全量扫描逐例核对。10 万片段模式调整前，高频词最慢 50.16 秒。调整后单轮三个高频词最慢 5.03 秒，全库精确词热查询 P95 为 79.92 毫秒。高频词和冷查询都未达到拟议的 250 毫秒。此数据不能代表人工评测、真实模型质量或发布版性能。

### T13 和 T29

- 用户可关闭编辑器，任务继续运行。任务中心打开原成果或提示版本已变。相同提交不重复派发，取消与发布共用事务边界，未知远程状态不自动重发。已覆盖同步旧客户端、队列、跨本、关窗重启、提交故障及取消时序。
- 学习概览、测验、导图、信息图、视觉问答、播客和三类视频均接入。即时报告、学习指南、FAQ 复用原文档调度和修订。首轮 UI 发现切换任务出现重复用量区，改为按任务重挂详情后专项和全套通过。
- 深研与 Studio 共用笔记本累计请求额度。两句配音只剩一次额度的固定测试由旧程序发两次变为零次，预留期间其他任务不能挪用。未确认的请求不退款，语音记录字符数，价格未知保留空值。普通聊天、独立 Ask、播放时插问和转写未纳入额度。

### T14 和验证范围

- 已覆盖三列及以上对齐数值行、跨页续表、重复表头、图注、公式、扫描及混合 OCR 提示、中文 EPUB 嵌套目录和单任务提取取消。同一原件重复导入保留旧定位，无法精确定位的文本不伪造坐标。详见[样本说明](../tests/eval/document-gold/README.md)。独立人工标注仍待完成。
- 表结构升至 v52，单本 JSON 上限 v22，应用版本 0.1.0。独立 v51 程序建库，注入升级末步失败后原账本、限额与旧索引保留。重试成功后，新旧任务共用原额度。回退到旧程序要用升级前备份。
- Windows 全套工作区 422 项通过、2 忽略；接口 466 项通过；UI 31 个脚本、76 行 PASS；桌面 27、工程约束 20、基线 11 通过；发布 18 通过、3 项无安装物跳过。最后的高频检索调整后又运行核心库 221 项、全部接口 466 项、检索与升级专项 17 项及三档单轮复验。前端构建仍有大块资源提示，未做实际安装、跨平台和付费模型验收。
- 下一步见 [STATE.json](STATE.json) 的 T14 断点，并继续跟踪常见词排序开销。

## 2026-12-14 · T14 受控文档逐例差异报告与 T30 Windows UI 回执

[合并回执](verification/gates-20261214/t14-t30/gate-20261214-t14-t30.json) · [逐例差异报告](verification/gates-20261214/t14-t30/t14/document-gold/report.json) · [T30 摘要](verification/gates-20261214/t14-t30/t30/t30-summary.json)

### 任务与原始问题

- R3-T14：五类复杂文档（双栏、扫描/混合、跨页表、图注/公式、中文 EPUB）需要逐例差异报告、可复用的比对工具、单字段突变自检与版本/取消证据；真实文档与独立人工 gold 仍缺。
- R3-T30：复核 Windows 上的 UI 门禁并保留可解释回执，原环境的 Linux 对照暂缺。

### 修改文件与设计决定

- 新增 `tests/eval/document-gold/gold-cases.json`（6 个受控案例的期望数据，`human_review=not_run`）与 `tests/eval/document-gold/report.mjs`（独立适配器：真实导入入口 + 逐字段 expected/observed + `--self-check` 单字段突变 + 注册 suite TAP 映射）。不改动任何既有测试与生产代码。
- 负例探针：新增“正文含 `=` 与 `-` 的句子必须仍是 paragraph”“Figure out… 不是图注”“同版重复导入不移动 locator”“真正换版建立新 source/version”等断言。
- 比对输出不写死 UUID：报告按本次导入记录 `sample_sha256`、`source_id`、`version_id`，锚点误差按绝对误差加容差输出。

### 改动前的 RED 反例（适配器调试，非生产缺陷）

- 首次 `report.mjs` 运行：`caption-formula-01` 期望 9 块/实际 8 块 —— 相邻两行正文按生产规则正确合并为一段；等待把负例行放到独立块后通过。`table-continuation-01` 的 re-import 检查因适配器变量名误用报 false，修正后通过。两处均在适配器修复，生产路径未动。
- 首次 `cargo test --locked --workspace --no-fail-fast` 在 rustc 增量依赖图解码阶段内存不足（exit 101，日志保留）；按手册 8.3 以 `-j 2` 重跑通过。

### 改动后 GREEN 与全量门禁（每步退出码与日志见回执 commands）

- 逐例差异报告：7 案例、187/187 字段检查通过、16/16 注册回归、11/11 单字段突变自检命中、原 gold 哈希保持不变（exit 0）。
- 全量门禁：handoff 0、selftest 0、buildCore 0、rust-j2 0（422 通过/0 失败/2 忽略：真实网络端点与重负载基线，原因单列）、rebuild 0、fresh 0、typecheck 0、buildWeb 0、guards 0、integration 0（466/466）、desktop 0（27/27）、baseline 0（11/11）、release 0（18 通过/3 跳过：无安装物，`win-unpacked` 与 `ON_INSTALLER` 候选缺失）、ui 0（31 脚本至终点、76 行 PASS）。
- T30 六个 UI 脚本单独回执：ui-smoke 41/41、ui-render-stability（rAF P95=6 ms）、ui-sidebar-accessibility（4 档宽、空/有笔记本）、ui-document-import、ui-doc-blocks、ui-podcast-voice（3185/8284 ms 暂停点）全部 exit 0。

### 已验证范围与 Not Run

- 已验：仓库自制受控样本上的角色/顺序/单位/页码/字符 offset/定位/版本/取消；Windows UI 六项与全量 UI 链。
- Not Run：独立人工标注与真实授权复杂文档（T14/T15/T23）；Linux/macOS 实机 UI 对照（T30）；真实付费模型与账单；真实安装物安装/升级/卸载。T14/T30 保持 in_progress。

### 数据兼容/回滚

- 本批未改生产代码与 schema（v52、bundle v22 未动）。新增文件可整体删除回滚；报告只写 `test-output/`，正式证据在 `agent-handoff/verification/gates-20261214/t14-t30/`。

### 剩余问题与下一票

- R3-I14 仍 open（T15/T23 未验收）。下一票 R3-T16，先跑 `node --test tests/slides.test.mjs tests/artifacts.test.mjs tests/artifact-export.test.mjs`；T17/T18 可并行准备。

## 2026-12-14 · T16 内容计划、审核门与可核验导出的幻灯片

[回执](verification/gates-20261214/t16/gate-20261214-t16.json) · [逐例回归](verification/gates-20261214/t16/targeted/slides-run3.log) · [PPTX 结构校验](verification/gates-20261214/t16/targeted/pptx-structure-run1.log)

### 任务与原始问题

- R3-T16：把固定两页 metric+备注演示扩展为资料驱动的 5–8 页内容计划；先审核后生成最终页面与媒体；每页事实有证据或显式创作；修订可回溯、历史 R1 可在当前头导出；PPTX 结构、长标题/中文/12 要点/大数字不越界不重叠。

### 修改文件与设计决定

- 新增 `crates/notebook-core/src/slides/content_plan.rs`：计划模型与校验（5–8 页边界、4/9 拒绝并提示“不要复制内容凑页”、逐页 facts/numbers 证据、creative 例外、来源范围与解析版本校验、重复页视为 padding）。
- `slides.rs`：计划模式 outline v2（plan/plan_revision/review_state/reviewed_revision/revisions 快照）；新增 `POST /api/notebooks/:id/slide-plans`、`PATCH /api/slides/:id/plan`（CAS，过期 409）、`POST /api/slides/:id/plan/review`（来源版本移动 → stale + 409）、`POST /api/slides/:id/generate`（审核后生成、按修订幂等、缺单元格 → needs_review）、`PATCH /api/slides/:id/pages/order`（身份与哈希不变）；`pptx?revision=N` 固定历史快照，当前头导出受审核/来源/生成闸门；`slide_xml` 改为自适应堆叠；证据审查支持文档级 fact 的 version_id。
- 未改 schema（v52 / bundle v22）：计划与修订快照存于 `slide_decks.outline_json` version 2；outline v1 的旧演示路径保持原样。
- `apps/desktop/electron/policy.cjs` 补 4 条计划路由白名单；`package.json` 注册两个新测试；`docs/contract.md` 与 `docs/architecture-and-migration.md` 同步接口与模块边界。

### 改动前的 RED / 失败（保留日志）

- 门禁首次 `test:guards` 失败于 route-parity：核心挂载的 4 条计划路由未在桌面桥白名单（gate/guards.log）；补齐后 guards 20/20。
- `slide-plans` 首轮：导出闸门把“来源版本变化”与“未审核”都报成通用文案，调整检查顺序后通过（targeted/slide-plans-run1.log 保留）。
- 旧 PPTX 几何固定 `y=index*700000、cy=500000`，12 个对象会越出 6858000 画布；新增 `layout_boxes` 自适应堆叠并以结构校验证明。

### 改动后 GREEN 与全量门禁

- 结构：`sldSz 12192000×6858000`；压力页（64 字中文标题、中文引句、12 条要点、10 位数与单位）全部 shape 界内且两两不重叠；旧两页演示同验。
- 回归：slides+plans+structure+artifacts+artifact-export+video 47/47；integration-final 472/472；desktop 27/27；baseline 11/11；release 18 通过/3 跳过（安装物缺失）；guards 20/20；rust 工作区全绿；ui 链 76 行 PASS 到终点；ui-slide-outline、ui-artifact-history、ui-explainer-video 单独 exit 0。

### 已验证范围与 Not Run

- 已验：计划边界与证据规则、审核门、幂等重试、修订快照与历史导出、重排身份保持、PPTX 结构与版式。
- Not Run：真实付费模型生成与语义质量；独立人工视觉评审；计划编辑的桌面 UI 入口（本切片 API 为生产入口，现有 SlideEditor 流程由 UI 回归覆盖）。T16 保持 in_progress。

### 数据兼容/回滚

- outline v1 不受影响；v2 为新写入格式。删除计划/快照或忽略 v2 字段即可回滚；导出只读快照或当前页，不写来源。

### 剩余问题与下一票

- R3-I16 仍 open（T17/T20 未验收）。下一票 R3-T17，先跑 `node --test tests/podcast.test.mjs tests/podcast-playback.test.mjs tests/podcast-voice.test.mjs tests/podcast-recording.test.mjs`；R3-T18 可并行准备。

## 2026-12-14 · T17 基于选定资料的分段播客与逐行音频复用

[回执](verification/gates-20261214/t17/gate-20261214-t17.json) · [作用域/复用测试](verification/gates-20261214/t17/targeted/segments-run6.log) · [UI 链](verification/gates-20261214/t17/gate/ui-2.log)

### 任务与原始问题

- R3-T17：脚本实际收到的资料必须只是选定资料；每句台词能定位到原句；只改一段时其余段音频复用；来源版本变化后旧稿需复核且未复核语音不继承审核；额度不足不发首句；语音/拼接/取消/最终写入失败后旧完整节目仍可用；解码段边界与暂停点正确。

### 修改文件与设计决定

- `podcast.rs`/`podcast/outline.rs`：`podcast_episodes` 经 `seed` 增加 `source_scope`（JSON `[{source_id,title,version_id}]`，旧节目默认 `[]`，不改 schema 号）；创建节目可带 `source_ids` 并冻结范围。脚本阶段把选定来源的片段（上限 12k 字）放入真实请求，证据语料只含范围来源 + 简报；发布时复核版本并把当前版本写回范围。
- 新增 `GET /api/notebooks/:id/podcasts/:episode_id`（详情含 lines/sources/scope_stale，读取时把过期范围记为 needs_review）与 `PATCH …/lines/:position`（改台词回到 needs_review）。
- 语音阶段：`voice` 准入先检查范围版本，过期返回 409 且 0 请求；逐行内容寻址缓存 `assets/podcasts/clips/<hash>.audio`（provider+voice+text），未命中才预留与合成，`tts_requests` 记录实际合成数；缓存目录仅在真正写入时创建。
- `policy.cjs` 补两条新路由白名单；`package.json` 注册 `tests/podcast-segments.test.mjs`；`docs/contract.md` 同步。
- `ui-smoke.mjs` 一处预期更新：重新生成但内容相同的脚本复用未变行音频，新增计时线但不重复发送语音请求（before+4 → before+3，注释说明，非阈值放宽）。

### 改动前的 RED / 失败（保留日志）

- 首次 integration 失败：语音前就创建空 `clips` 目录，被 egress 用例 `expected [] got ['clips']` 拒绝；改为写入时才创建目录后通过。
- 首次 `podcast-segments` 编辑行用例：详情缺 `timeline_id` 导致 undefined；补详情字段后通过。
- 音轨复用断言起初按原始字节偏移比较，被预处理对编辑行造成的少量帧位移掩盖；改为按 PCM 数据块定位并在小窗口内查找未变片段。

### 改动后 GREEN 与全量门禁

- 新测试 7 项：标记范围（选定标记入请求、禁止标记不入）、外源证据拒绝、版本失效（stale + 409 + 0 请求 + 重新生成清除）、只改 B 仅 1 次新 TTS 且 A/C 复用、TTS 失败、最终写入失败（DB 触发器）后旧节目与 WAV 不变、预算为 0 时 0 请求且无音频。
- 回归：podcast 全量 15/15；integration-final 479/479；desktop 27/27；baseline 11/11；release 18 通过/3 跳过；guards 20/20；rust 428 通过/0 失败/2 忽略；ui-2 链 76 行 PASS。

### 已验证范围与 Not Run

- 已验：来源范围、逐行复用、版本失效、预算与失败保全、段边界与暂停恢复（含 UI）。
- Not Run：真实声音/延迟/事实密度人工听评；字幕轨（播客无字幕模型，按段与音频帧验证）；端到端 concat 故障注入（拼接校验由 timeline 单元测试覆盖）；播客台词编辑的桌面 UI（本切片 API 入口）。T17 保持 in_progress。

### 数据兼容/回滚

- `source_scope` 为可加列，旧节目为空即沿用原“简报 + 全库语料”行为；缓存目录可整体删除；未改 schema 号（v52/bundle v22）。

### 剩余问题与下一票

- R3-I16 仍 open（T17/T20 未验收）。下一票 R3-T18，先跑 `node --test tests/quizzes.test.mjs tests/learning.test.mjs tests/learning-overviews.test.mjs`；T19、T20 依赖其后。

## 2026-12-14 · T18 学习目标与独立作答证据

[回执](verification/gates-20261214/t18/gate-20261214-t18.json) · [目标证据测试](verification/gates-20261214/t18/targeted/objectives-run1.log) · [UI 链](verification/gates-20261214/t18/gate/ui.log)

### 任务与原始问题

- R3-T18：在现有测验/学习概览上增加有版本的学习目标；每条证据能回到原始 attempt、题号、题目修订、目标修订与帮助状态；区分独立/提示/未知；改目标、重出测验、撤销资料不改写历史；跨本拒绝且不泄漏答案。

### 修改文件与设计决定

- 新增 `crates/notebook-core/src/learning/objectives.rs`：`learning_objectives` + `learning_objective_revisions` + `objective_evidence`（UNIQUE(objective_id,attempt_id,question_id)）+ `quiz_attempt_help`；`quiz_attempts.help_tracked` 可加列（旧作答默认 0 → unknown）。这些表在启动 seed 阶段幂等安装（与 `podcast::seed` 同模式），schema 号仍为 v52。
- 路由：`GET/POST /api/notebooks/:id/learning-objectives`、`GET/PATCH /api/notebooks/:id/learning-objectives/:id`（CAS 409、修订历史）、`POST …/evidence`（服务端按 attempt/quiz 修订/题号/帮助记录派生 independent|assisted|unknown，幂等绑定）。
- `POST /api/notebooks/:id/quizzes/:quizId/attempts/:attemptId/help` `{question_id,kind}` 服务端记录提示/答案揭示；新 attempt 写入 help_tracked=1。
- `policy.cjs` 白名单、`package.json` 注册 `tests/learning-objectives.test.mjs`、`docs/contract.md` 同步。

### 改动前的 RED / 失败

- 首次编译：`quizzes/store.rs` 缺 `json!` 导入；`objectives.rs` 的 `db_read` 需返回 Value（列表包成 JSON 数组）。修正后编译通过。
- 无生产逻辑反例：负例表现为断言（unknown/assisted/幂等/跨本/草稿/stale），首次运行即全绿。

### 改动后 GREEN 与全量门禁

- 新测试 4 项：独立证据绑定一次（1→2→0，详情恒 3 条）并跨重启保留；提示后答对为 assisted、未碰题目独立；草稿与跨本拒绝且无标题/答案泄漏、旧作答 unknown；目标修订与测验重修后旧证据 stale、旧 attempt/成绩不变。
- 回归：quizzes/learning/learning-overviews 10/10；integration-final 483/483；desktop 27/27；baseline 11/11；release 18 通过/3 跳过；guards 20/20；rust 428 通过/0 失败/2 忽略；ui 链 76 行 PASS。

### 已验证范围与 Not Run

- 已验：目标版本、证据派生与幂等、跨本/草稿拒绝、过期依据、重启持久。
- Not Run：LearningGoals 桌面 UI 与其 DOM/可访问树检查（现有 ui-quizzes 覆盖测验草稿）；便携副本包含目标/证据（bundle 仍 v22）；来源解绑作为独立过期条件；真实模型质量与教学人工评审。T18 保持 in_progress。

### 数据兼容/回滚

- 新表/列均为可加结构，旧作答默认 unknown 不会追认独立；删除目标级联删除证据；未改 schema 号与 bundle 版本。

### 剩余问题与下一票

- R3-I17 仍 open（T18/T19/T20 未验收）。下一票 R3-T19，先跑 `node --test tests/learning.test.mjs tests/quizzes.test.mjs tests/job-notifications.test.mjs`；T20 依赖 T19。

## 2026-12-14 · T19 可解释复习策略与到期队列

[回执](verification/gates-20261214/t19/gate-20261214-t19.json) · [队列测试](verification/gates-20261214/t19/targeted/review-queue-run4.log) · [纯函数测试](verification/gates-20261214/t19/gate/rust.log)

### 任务与原始问题

- R3-T19：把学习目标证据变成可解释的复习判定；固定时钟下的状态/下一动作表、24 小时边界、重启与重复读取唯一、跳过/延期不算完成、策略变更从原事件重算并保留旧版本与原因。

### 修改文件与设计决定

- 新增 `learning/policy.rs`：纯函数 `evaluate(events, now)`；事件带 kind/at/question_key/attempt_id；判定：阅读/自评→not_assessed；assisted/unknown→not_assessed(1d)；最新错误→needs_practice(1d)；1 次独立→developing(3d)；不同题、不同 attempt、≥24h 的 2 次独立且其后无错误→demonstrated(7d)。due 锚定证据时间而非读取时间，保证重复读取字节一致。
- 新增 `learning/review_queue.rs`：从 `objective_evidence` 重算队列；`review_decisions` 追加式保存 policy_version/state/next_action/due_at/reason；`review_actions` 记录 skip/defer；路由 `GET /api/notebooks/:id/review-queue`、`POST .../:objectiveId/skip|defer`。表在启动 seed 阶段幂等安装（schema 号仍 v52）。
- T18 的 `objective_evidence` 扩展记录答错为 `incorrect`，供策略判断“最新有效错误”。
- `policy.cjs`、`package.json`、`docs/contract.md` 同步。

### 改动前的 RED / 失败（保留日志）

- 首轮队列测试：把重启后的 `due_at` 与“绑定更多证据之前”的读取比较（证据锚点合法移动），且清理时 SQLite 句柄未关导致 EBUSY；修正断言与清理顺序后通过。
- 第二轮暴露旧 core 新鲜度检查（Rust 源改后未重建）；重建后通过。
- 时间解析单测的硬编码 epoch 常量写错，改为 round-trip 校验。

### 改动后 GREEN 与全量门禁

- 纯函数 6 项：序列表逐项 + 23:59:59/24:00:00 边界 + 同题/同 attempt 负例 + 重复确定性。
- 队列 2 项：一次独立→developing 且重启后 due_at 不变、重复读取 items 深度相等；25h 两次独立→demonstrated，更新错误→needs_practice，skip/defer 不完成且 due 被推迟。
- 回归：learning/quizzes/job-notifications 10/10；integration-final 485/485；desktop 27/27；baseline 11/11；release 18 通过/3 跳过；guards 20/20；rust 435 通过/0 失败/2 忽略；ui 链 76 行 PASS。

### 已验证范围与 Not Run

- 已验：策略表与边界、证据锚定 due、决策历史、跳过/延期、重启唯一。
- Not Run：复习队列 UI 面板（仅 API reason/policy_version）；真实 POLICY_VERSION 迁移（机制与追加历史已验证）；阅读/自评事件与目标的关联入队；阈值的人工教学评审。T19 保持 in_progress。

### 数据兼容/回滚

- `review_decisions`/`review_actions` 为可加表；删除目标级联清理；不写历史成绩；未改 schema 号与 bundle 版本。

### 剩余问题与下一票

- R3-I17 仍 open（T18/T19/T20 未验收）。下一票 R3-T20：自动出卡、翻面与到期练习；先跑 `node --test tests/learning.test.mjs tests/learning-overviews.test.mjs`。

## 2026-12-14 · T20 自动出卡、翻面练习与逐卡复习事件

[回执](verification/gates-20261214/t20/gate-20261214-t20.json) · [出卡/事件测试](verification/gates-20261214/t20/targeted/flashcards-run1.log) · [翻面 UI](verification/gates-20261214/t20/targeted/ui-learning-overviews-run2.log)

### 任务与原始问题

- R3-T20：从指定章节自动出卡且模型只收到该范围；无原文不得标有据；翻面前答案不可从视觉/DOM/辅助名称/快捷键读出；揭示后单面且自评与答题分开；改版后旧事件指向旧修订；双击/重试/断网不重复计分；中断续到正确下一张；旧手工三卡流程不变。

### 修改文件与设计决定

- `learning.rs`：`POST /api/notebooks/:id/learning-decks` 兼容 `{cards}` 与 `{generate:{source_id,start_char,end_char},provider_id?}`；生成路径同步调用 provider，只把 Unicode 字符区间的章节切片放入请求（上限 12k 字），严格解析三张卡并要求引文是切片内的连续原文，任一张越界即整单拒绝；落库仍走 `bound_card` 逐字复核。
- 新增 `learning/review_events.rs`：`learning_review_events`（card_revision 绑定、UNIQUE(card_id,request_id)、grade again/review/known），路由 `GET/POST /api/learning-cards/:id/review-events`；POST 按 request_id 幂等，并更新 learner_state。
- `StudySession.tsx`：新增“开始翻面练习”模式；揭示前只渲染问题，`翻面` 按钮 `aria-expanded/aria-controls`，揭示后才挂载 `role=region` 答案区；`还没记住/记住了` 独立自评按钮按 request_id 记录事件并推进下一张；退出练习回到旧编辑器视图。
- `store.rs` 幂等安装新表；`policy.cjs`、`package.json`、`docs/contract.md` 同步。

### 改动前的 RED / 失败（保留日志）

- 首次独立 UI 运行：`gradeCard` 推进卡序但未同步 `draft`，导致“收起学习活动”因 answerDirty 被禁用而超时；修复为同步当前卡答案后通过。
- 首次完整 UI 链：`ui-learning-overviews` 在“加入已有思维导图”下拉脱离 DOM 处超时（重跑 ui-2 76 行 PASS，按一次性抖动保留两份日志）。

### 改动后 GREEN 与全量门禁

- 新测试 2 项：章节标记进出请求、越界引文整单拒绝；复习事件修订绑定、同 request_id 幂等、改版后旧事件仍为 revision 1、重启续到 position 2。
- UI：翻面前答案计数 0、无答案输入框、键盘 Enter 揭示、aria-expanded/aria-controls 正确、揭示后单面一次、评分为独立按钮、下一张重新隐藏。
- 回归：integration-final 487/487；desktop 27/27；baseline 11/11；release 18 通过/3 跳过；guards 20/20；rust 435 通过/0 失败/2 忽略；ui-2 链 76 行 PASS。

### 已验证范围与 Not Run

- 已验：范围生成与逐字校验收据、翻面 a11y/键盘、事件修订绑定与幂等、恢复下一张、旧三卡流程。
- Not Run：真实模型生成质量与人工评审；章节自动出卡的桌面 UI 入口（本切片 API 入口，手工编辑器 UI 未变）；出卡接入 studio 任务/审批/用量（当前为同步 provider 调用）。T20 保持 in_progress。

### 数据兼容/回滚

- `learning_review_events` 为可加表；旧卡片与旧复习状态不变；删除卡片级联清理事件；未改 schema 号与 bundle 版本。

### 剩余问题与下一票

- R3-I17/I16 仍 open。剩余票均被外部条件门控：t15 依赖 T14 人工 gold，T22/T31 依赖 T30 的 Linux 对照，M5 依赖 T22。下一票先做 R3-T23 的本地 fixture 评分核对：`node --test tests/eval/model-baseline.test.mjs`。

## 2026-12-14 · T23 真实模型质量基线的本地核对

[回执](verification/gates-20261214/t23/gate-20261214-t23.json) · [fixture 测试](verification/gates-20261214/t23/model-baseline.log) · [未配置运行](verification/gates-20261214/t23/runner-unconfigured.log)

### 任务与原始问题

- R3-T23：核对真实模型质量评测的本地编排与评分流程；无授权时真实测量标 Not Run 并列出缺条件。

### 实际执行

- `node --test tests/eval/model-baseline.test.mjs` → 7/7 通过、exit 0；测试断言 receipt schema、mode、not_run 原因与 cases 不携带虚构输出。
- `node tests/eval/run-model-baseline.mjs`（无 provider）→ exit 2、stdout “NOT RUN real-model baseline, 0 scored”、receipt mode/status=`not_run`、`not_run=['no authorized provider was supplied']`；runner 退出码映射 `{passed:0, failed:1, not_run:2, partial:3}`（run-model-baseline.mjs:53）。
- 本票未改生产源码，回归沿用同一 revision 的 T20 批次全量门禁（integration 487/487、ui-2 76 PASS、rust 435/0/2）。

### 已验证范围与 Not Run

- 已验：fixture 编排、评分路径、receipt schema 与 mode 语义。
- Not Run：真实质量测量。缺条件清单：授权 provider 与费用上限、合法资料哈希与授权、固定场景动作、冻结问题版本与评分标准、模型/温度/窗口/最大 token、同条件两轮与漂移保存、跨产品对照日期与可比限制、独立盲评、外发范围批准。T23 保持 in_progress。

### 剩余与下一票

- 剩余票均被外部条件门控：T15/T23 依赖 T14 人工 gold，T22/T31 依赖 T30 Linux 对照，M5 依赖 T22。下一票按手册允许范围做 R3-T15 的本地准备（A–E 样本与规则），不提前收口。

## 2026-12-14 · T22 本地发布脚本与许可负例

[回执](verification/gates-20261214/t22/gate-20261214-t22.json) · [发布套件](verification/gates-20261214/t22/release.log)

- `npm run test:release`：21 tests / 18 passed / 3 skipped / 0 failed。跳过：无 `release/win-unpacked`；未设 `ON_INSTALLER` 的两项 identity 用例（原因逐条在日志）。
- 负例通过：删除分发组件通知、通知摘要不符、打包版本与锁文件不符、携带应由用户机器提供的编码器、篡改仓库通知——均被拒绝。
- Not Run：包内 Chromium 运行时报告（无 unpacked 物）、干净安装/升级/回滚/卸载、签名与公证、安装物与 sidecar 摘要。锁文件与发布脚本 sha256 已入回执。
- 本票未改生产源码，回归沿用同一 revision 的 T20 批次门禁。T22 保持 in_progress。

## 2026-12-14 · T31 大型工作区与无障碍（API 规模验证）

[回执](verification/gates-20261214/t31/gate-20261214-t31.json) · [规模测试](verification/gates-20261214/t31/large-workspace-run1.log)

- 新增 `tests/large-workspace.test.mjs`（已注册）：100 本 / 1000 份资料（每本含同名资料、1 本空本）、1 条共享资料、50 本归档后恢复 1 本。
- 断言：归档仍列出并有标记（49）、最近改动的本排第一、工作区只列本本资料（10）、共享资料在两本都出现、作用域内标记命中而他本标记 0 命中。
- 时延（本机单次）：import 5219 ms、list 7 ms、workspace 10 ms、search 5 ms；不作阈值承诺。
- Not Run：大型工作区的 Electron 焦点/窄窗/键盘与阅读返回滚动草稿（小规模由 T30 的 ui-sidebar-accessibility、ui-workspace 覆盖）；多窗口未开放。
- 回归：source-library+library-search 28/28；guards 20/20；未改生产源码，产品回归沿用同一 revision 的 T20 批次门禁。T31 保持 in_progress。

## 2026-12-14 · T24 受限分析（注册操作与重放）

[回执](verification/gates-20261214/t24/gate-20261214-t24.json) · [分析测试](verification/gates-20261214/t24/targeted/analysis-run2.log)

- 新增 `data_tables/analysis.rs`：注册操作 filter/group_by/aggregate/chart（≤8 步），保存 table/revision/steps/result/input_digest；2s deadline 与行/分组/单元格上限；`=1+1` 只作为文本（contains 可匹配，数值聚合跳过并计数）；无任意代码路由，未知 op 与 `/code` 均拒绝。
- 测试：筛选 X → 分组 → mean 1.5 → bar 图；重放 identical=true 且深度相等；原 revision 行不变；跨本 404；首轮因 `-0 vs 0` 断言修正测试后通过。
- 回归：integration-final 489/489；desktop 27/27；baseline 11/11；release 18/3 跳过；guards 20/20；rust 435/0/2；ui 链 76 行 PASS。
- Not Run：可取消的长分析（同步 deadline）、分析 UI、T22 发布验收。T24 保持 in_progress。

## 2026-12-14 · T25 离线交互成果（受约束模板）

[回执](verification/gates-20261214/t25/gate-20261214-t25.json) · [成果测试](verification/gates-20261214/t25/targeted/artifact-run3.log)

- 新增 `interactive.rs`：`chart_table_v1` 把已保存分析渲染成静态 HTML（SVG 条形 + details 数据表），值全部转义；页面 CSP `default-src 'none'`，无 script/fetch/外链；导出 base64 与存储 HTML 字节一致；无发布路由，重开/重启零生成。
- 测试：含 `<script>` 的单元格被转义后展示；未知模板 400；跨本 404；`/publish` 404；重启后 html/data/digest 不变。
- 回归：integration-final 490/490；desktop 27/27；baseline 11/11；release 18/3 跳过；guards 20/20；rust 435/0/2；ui 链 76 行 PASS。
- Not Run：桌面预览 UI 与真实浏览器隔离、授权发布、T22 发布验收。T25 保持 in_progress。

## 2026-12-14 · T26 出站工具（授权、预览、撤销与零调用）

[回执](verification/gates-20261214/t26/gate-20261214-t26.json) · [工具测试](verification/gates-20261214/t26/targeted/outbound-run1.log)

- 新增 `outbound_tools.rs`（与只读 MCP 服务区分）：声明工具 `lookup.read`/`record.write`，按工作区/工具/动作授权；进程内 mock executor，审计行即请求计数。
- 测试全绿：无授权拒绝且 0 执行；read 授权后 ok；write 需 write 授权；write_preview 不执行；撤销后同样调用 403 且执行数不变；参数文本声称有权限仍拒绝（另一本 0 执行）；未知写结果记一次 `unknown_write` 且 `retried:false`；schema/未知工具 400。
- 回归：integration-final 491/491；desktop 27/27；baseline 11/11；release 18/3 跳过；guards 20/20；rust 435/0/2；ui 链 76 行 PASS。
- Not Run：真实出站传输与凭据、真实工具 schema、授权/审计 UI、T22 发布验收。T26 保持 in_progress。

## 2026-12-14 · T27 协作与公开分享（ADR + 本地策略验证）

[回执](verification/gates-20261214/t27/gate-20261214-t27.json) · [策略测试](verification/gates-20261214/t27/targeted/sharing-tests.log) · [ADR-0001](../docs/decisions/ADR-0001-collaboration-and-sharing.md)

- 新增 `docs/decisions/ADR-0001-collaboration-and-sharing.md`：外部 OIDC 身份、owner/editor/viewer、按分享×用户×动作授权、只含显式所选来源的快照、revoke 优先/到期即失效/离线三路冲突；列 5 个被否方案与权限、失败、迁移边界；未决事项交产品决定。
- 新增 `crates/notebook-core/src/sharing.rs`，仅 `#[cfg(test)]` 编译（无路由/表/网络）：越权拒绝、撤权优先、到期边界相等即拒绝、离线冲突、快照公开/私有都只含所选且拒绝空选择/整库/凭据/未知来源，共 6 项单测。
- 首轮编译因测试中移动 `selected` 失败，克隆后通过；保留失败日志在会话记录中但未归档（可复现）。
- 回归：rust 440/0/2；integration 491/491；desktop 27/27；baseline 11/11；release 18/3 跳过；guards 20/20；ui 链 76 行 PASS。
- Not Run：身份提供方接入、部署与真实分享/发布（需产品决定）。T27 保持 in_progress。

## 2026-12-14 · T28 外部同步（ADR + 本地策略验证）

[回执](verification/gates-20261214/t28/gate-20261214-t28.json) · [策略测试](verification/gates-20261214/t28/targeted/sync-tests.log) · [ADR-0002](../docs/decisions/ADR-0002-external-sync.md)

- 新增 `docs/decisions/ADR-0002-external-sync.md`：首期单向导入 + 手动刷新；绑定 {账号, 远端文件, 远端修订, 本地来源, 本地版本}；同修订 Noop、直接子修订导入、分叉冲突不静默覆盖、关闭/撤权/身份碰撞拒绝、重试幂等、资料/聊天/成果分记；列被否方案与失败/迁移边界。
- 新增 `crates/notebook-core/src/sync_policy.rs`，仅 `#[cfg(test)]`（无路由/表/网络）：6 项单测通过。
- 回归：rust 446/0/2；integration 491/491；desktop 27/27；baseline 11/11；release 18/3 跳过；guards 20/20；ui 链 76 行 PASS。
- Not Run：真实 Drive/远端 API 与凭据托管、本地→远端与后台推送（需产品决定）。T28 保持 in_progress。

## 2026-12-14 · T32 移动采集与实时语音（ADR + 本地发送验证）

[回执](verification/gates-20261214/t32/gate-20261214-t32.json) · [配对策略](verification/gates-20261214/t32/targeted/pairing-tests.log) · [发送验证](verification/gates-20261214/t32/targeted/mobile-run2.log) · [ADR-0003](../docs/decisions/ADR-0003-mobile-capture-and-realtime-voice.md)

- ADR-0003：一次配对绑定一个设备与一个笔记本；发送走 source-imports 且以 (device, client_request_id) 去重；离线仅设备侧排队、重连只投一次；错目标/撤销拒绝；录音上传与实时语音分开。
- `pairing_policy.rs`（仅 `#[cfg(test)]`）4/4；`tests/mobile-send.test.mjs`（真实导入入口）验证相同字节去重同一来源、未配对零来源、未知目标不完成、取消无半成品。
- 回归：rust 450/0/2；integration 492/492；desktop 27/27；baseline 11/11；release 18/3 跳过；guards 20/20；ui 链 76 行 PASS。
- Not Run：iOS/Android 实机、网络切换、实时语音通道。T32 保持 in_progress。

## 2026-12-14 · T34 可选科研动画（ADR + 受控场景验证）

[回执](verification/gates-20261214/t34/gate-20261214-t34.json) · [RED](verification/gates-20261214/t34/targeted/animation-red.log) · [GREEN](verification/gates-20261214/t34/targeted/animation-tests.log) · [ADR-0004](../docs/decisions/ADR-0004-optional-science-animation-worker.md)

- ADR-0004：受控场景（注册函数形式+数值系数）、worker 进程隔离、缺 worker 返回 Unavailable 且主产品照常、上限（关键帧 ≤600 / fps ≤60 / 时长 ≤60s）、数学正确性需独立人工复核。
- `animation_policy.rs`（仅 `#[cfg(test)]`）5/5；变异自检：Linear 改为 `a*x-b` 触发 RED（exit 101），回退后 GREEN。
- 回归：rust 455/0/2；integration 492/492；desktop 27/27；baseline 11/11；release 18/3 跳过；guards 20/20；ui 链 76 行 PASS。
- Not Run：真实 worker 与媒体渲染、数学人工复核。T34 保持 in_progress。

## 2026-12-14 · T35 来源驱动漫画（ADR + 本地策略验证）

[回执](verification/gates-20261214/t35/gate-20261214-t35.json) · [RED](verification/gates-20261214/t35/targeted/comic-red.log) · [GREEN](verification/gates-20261214/t35/targeted/comic-tests.log) · [ADR-0005](../docs/decisions/ADR-0005-source-driven-comic.md)

- ADR-0005：事实/对白/分镜/证据页四层分离；事实必须逐字回查来源；局部重绘只变目标格并递增修订；导出必带证据页；可读性/角色一致性人工单列；G68 独立分母；无授权不外发。
- `comic_policy.rs`（仅 `#[cfg(test)]`）5/5；变异自检：逐字校验被替换后 RED（exit 101），回退后 GREEN。
- 回归：rust 460/0/2；integration 492/492；desktop 27/27；baseline 11/11；release 18/3 跳过；guards 20/20；ui 链 76 行 PASS。
- Not Run：真实图像生成与导出产物、可读性与角色一致性人工检查。T35 保持 in_progress。

## 2026-12-14 · T15 跨论文比较（本地判定准备；票保持 in_progress）

[判定回执](verification/gates-20261214/t15-prep/gate-20261214-t15-prep.json) · [回归](verification/gates-20261214/t15-prep/regressions.log) · [UI](verification/gates-20261214/t15-prep/ui-data-tables.log)

- A–E 逐条判定：C 冲突双保留 PASS（ask conflicting_evidence 两立场均留）；D 缺失→未知 PASS（missing 单元 + no_evidence 说明）；F ask 侧 PASS（unlink 后 snapshot_only / open_current=false）。
- A 换算路径、B 条件不可比标记、E 撤授权无 B 独有标记：当前产品不存在（无 `research_reports/comparison.rs`、无来源级授权端点），如实记 NOT MET。
- 回归：ask+data-tables+research-reports 70/70；ui-data-tables exit 0。
- T15 不标完成：比较入口、可失败新断言与人工盲评（T14 gold）未满足。

## 2026-12-14 · final 收尾（全量门禁 + 台账 + 交付报告）

[门禁回执](verification/gates-20261214/final/gate-20261214-final.json) · [交付报告](review/delivery-report-20261214.md)

- 8.2 全量门禁 14 步 exit 0：rust 460/0/2；integration 492/492；desktop 27/27；baseline 11/11；release 18/3（原因记录）；guards 20/20；ui 31 脚本/76 行 PASS（test-output/ui-validation.json）；handoff/selftest 均 0。
- 9.3 台账同步：STATE.json（tickets/runs/checkpoint/next_action/next_command）、development_backlog.json、evaluation_plan.json、WORKLOG.md。
- 9.4 五问交付报告已写入 review/delivery-report-20261214.md，含 Not Run 清单。
- R3-T15 保持 in_progress（A/B/E 与比较入口未实现、T14 gold 未到），不伪装完成。

## 2026-12-14 · T15 步骤 2：比较策略（A/B/C/E/F 语义）本地验证

[GREEN](verification/gates-20261214/t15-prep/comparison-tests.log) · [RED](verification/gates-20261214/t15-prep/comparison-red.log)

- 新增 `comparison_policy.rs`（仅 `#[cfg(test)]`）5/5：换算记录路径+原值、不同条件不直比且双留、同条件冲突双留、缺失→Unknown、撤源只移除其独占标记（source/version 保留）。
- 变异自检：缺失值分支被替换为 unwrap_or(0.0) → RED（exit 101），回退后 GREEN。
- 仍缺：比较入口（`research_reports/comparison.rs` 生产模块 + 路由/UI）、解包导出表核对原文的样本断言、A/B/E 的入口级证据、人工盲评（T14 gold）。T15 保持 in_progress。

## 2026-12-14 · T15 生产比较入口（本地实现闭环；票保持 in_progress）

[回执](verification/gates-20261214/t15/gate-20261214-t15.json) · [入口测试](verification/gates-20261214/t15/targeted/final-comparison-test.log) · [模块单测](verification/gates-20261214/t15/targeted/final-cargo-test-comparison.log) · [负控 RED](verification/gates-20261214/t15/targeted/comparison-red-unit-mismatch.log)

- 新增生产模块 `research_reports/comparison.rs` 与 `POST/GET /api/notebooks/{id}/comparisons`：选源需本本已链接且 ready、解析版本精确匹配（否则整批 404）；A 换算路径+原值回传、B 条件不可比（含单位不一致）、C 冲突双留、D 缺失 Unknown、E 撤源独占移除。
- 负控：禁用单位检查 → node exit 1 / cargo exit 101（RED），恢复后 GREEN；编译 RED 历史保留。
- 当前修订重跑全量 8.2：14 步 exit 0（rust 472/0/2、integration 493/493、desktop 27/27、baseline 11/11、release 18/3、guards 20/20、ui 76 行 PASS）。
- Not Run：比较动作自身 xlsx 解包复验（既有 data-tables 导出/解包套件覆盖）、人工盲评（T14 gold）、来源级授权端点（策略级验证）。

## 2026-12-14 · 收尾修正：goal 验证命令 shim

- 目标验证命令 `python scripts/check-handoff-consistency.py` 由会话工作区根（E:/electron/notebook）执行，真实脚本在 open-notebook-rust/scripts/ 下；已在 E:/electron/notebook/scripts/ 放置转发 shim（chdir 后执行真实脚本、透传参数），从父目录运行 handoff 与 --self-test 均退出 0。仓库内台账与证据不变。

## 2026-12-14 · audit-fix 收尾（审计驳回项修复 + 最终门禁）

- 驳回项修复：T15 入口+独立解包核对；T16–T19 真实 UI 入口与 UI 测试；T18 legacy unknown 与撤资料过期场景；UI 测试全部注册进 test:ui。
- 最终修订全量 8.2：14 步 exit 0（rust 472/0/2、integration 494/494、desktop 27/27、baseline 11/11、release 18/3、guards 20/20、ui 35 脚本/95 行 PASS）；回执 `gates-20261214/final2-audit-fix/`。
- 9.4 交付报告按最终修订重写（消除“比较入口未实现/460/492”陈旧矛盾）；台账同步；两条一致性检查 exit 0。
- 票保持 in_progress（人工/外部条件 Not Run），由用户门禁后标 verified。

## 2026-12-14 · Goal round 1：基线复现 + 单本复制学习进度披露

- 基线：`64af6e2`，35 票 16 verified/19 in_progress，断点 R3-T15；`check-handoff-consistency`（含 --self-test）exit 0，core build exit 0；两套复审诊断 exit 1，**17 项建议契约 5 PASS / 12 FAIL**，与复审逐项一致。证据 `verification/goal-baseline-20261214/`（commands.log、BASELINE.md）。
- 单本复制披露（T21-A/G03）：`portable_copy.rs` 的 manifest 新增 `learning_progress` 遗漏项，从实时库统计目标/目标修订/证据/复习决策/复习操作数量，并写明测验作答随包携带、换机迁移用整库备份；`PortableCopyDialog.tsx` 显示非零数量。判例：tests/portable-copy.test.mjs 12/12（含新断言：1 个目标 0 条证据时披露目标计数=1）、unit 2/2、typecheck exit 0。回执 `verification/goal-baseline-20261214/portable-copy-disclosure/tests.log`。
- 并行：5 个隔离 worktree 正在收口 12 项诊断（T15 comparison、T17 podcast、T20 deck budget、T18/T19 learning、T16 slides）；主树另有只读桌面可达性审计。
- Not Run：T14 人工 gold、真实模型/安装物/其他平台（沿用原边界）。

## 2026-12-14 · Goal round 2：比较桌面入口 + 测验提示落库 + 可达性审计

- 桌面可达性审计（只读，82 行能力矩阵）报告 `verification/goal-baseline-20261214/desktop-reachability.md`：reachable 65 / reachable(main) 2 / backend-only 11 / UI-without-backend 1 / intentional 3。P0 = 结构比较表无任何 React 调用（本轮修复）；P1 = 测验提示未落库（本轮修复）、幻灯片页排序缺失、学习卡历史读取缺失。
- 比较桌面入口（T15 / G26+G30）：新增 `ComparisonStudio.tsx`、`ArtifactLibrary` 的「新建比较」、App 模态接线（`policy.cjs:129-130` 早已放行）；`tests/ui-comparisons.mjs` 真实 Electron 流程：选两篇 → 指标/条件/单位/值 → 显示「可比」→ 点结果回原件 → 返回保留结果。判例：typecheck 0、guards 20/20、build:web 0、UI exit 0。回执 `verification/goal-baseline-20261214/comparison-ui/receipt.log`。
- 测验提示先落库再显示（T18 / G47+G48）：`AttemptQuestions.tsx` 点击「显示提示」先 POST `attempts/{id}/help`（kind=hint），失败不显示且由 QuizStudio 报错；`tests/ui-quizzes.mjs` 新增 SQLite 断言：点击前 `quiz_attempt_help` 为 0，点击后恰 1 条且 question_id 对应首题。判例：typecheck 0、build:web 0、ui-quizzes exit 0。回执 `verification/goal-baseline-20261214/quiz-help/ui-quizzes.log`。
- 仍未收口：5 个修复 worktree 在跑（12 项诊断）；T24/T25/T26 UI、幻灯片排序、卡片历史读取按 P1/P2 排期。

## 2026-12-14 · Goal round 3：卡片评分历史可见 + 评分携带所见修订

- 学习卡历史（T20 / G47+G49，审计 P1）：`StudySession.tsx` 新增「评分历史（N 次）」折叠区，从 `GET /api/learning-cards/{id}/review-events` 读取历次评分（时间/等级/卡片版本），并可「查看该版本」调 `GET .../revisions/{revision}` 展示当时题干/答案/引文；切换卡片自动重取。评分写好 `card_revision: current.revision`（配合 T20 旧窗口拒评契约）。
- 判例：tests/ui-learning-overviews.mjs 新增断言：退出练习→上一张→展开「评分历史（1 次）」→断言“卡片第 1 版”→查看该版本→断言历史答案可见，随后回下一张保持位置为 2。typecheck 0、build:web 0、UI exit 0。回执 `verification/goal-baseline-20261214/card-history/receipt.log`。
- 审计 P1 剩余：幻灯片页排序（等 T16 worktree 落地后做，避免同文件冲突）；T24/T25/T26 UI 按 P2 排期。

## 2026-12-14 · Goal round 4：整库备份→恢复学习进度回环测试

- 新增 `tests/desktop.test.mjs` 判例「workspace backup round-trip keeps learning progress and passes integrity checks」：真实 HTTP 播种（笔记本/资料/三卡卡组/一条 review 事件/学习目标）→ 桌面同款 CLI `--workspace-backup` 打包 → `--workspace-unpack` 到空暂存 → `PRAGMA integrity_check=ok` → 在恢复后的工作区启动 core，经正常路由读回目标、卡组与评分事件。证明“学习进度用整库备份迁移”的声明有可重跑证据（单本复制则显式披露不携带）。
- 判例：npm run test:desktop 28/28（原 27 + 新 1）exit 0。回执 `verification/goal-baseline-20261214/backup-roundtrip/test-desktop.log`。

## 2026-12-14 · Goal round 5：T20 出卡预算 worktree 合入主树

- 从 `.tmp/wt/t20` 抽取并审阅补丁：`learning.rs`（generate 改走 `studio_jobs::submit("learning_deck")`，`store_deck` 单事务写入并 `Ticket::publish`；手工三卡路径保持本地不变）、`studio_jobs.rs`（新增 learning_deck kind）、新增 `tests/learning-deck-budget.test.mjs`；`package.json` 注册与 ui-comparisons 同文件，手写合并。
- 主树复验：`cargo build` 0；`learning-deck-budget + studio-learning-jobs + learning-flashcards` exit 0；`observe.mjs --check` 中 **T20-budget FAIL→PASS**、T20-cap-control 保持 PASS（其余 5 组仍待对应 worktree）。回执 `verification/goal-baseline-20261214/t20-integration/verify.log`，core `9d8583e6`。
- Agent 报告遗留（记入 T20 未收口）：发布时未重新核对源快照版本；deck 的取消/断电 unknown 状态未演练；桌面仍无 generate 入口。补充发现：`learning_deck` 在 `job-status.ts` 无名称、`catalog.ts::taskLink` 无映射，任务中心完成项无法回到卡组；wave-2 应连同 generate 入口和 Electron 判例一起做（engines node>=22.16，不能直接 import .ts，需 Electron 级测试）。

## 2026-12-14 · Goal round 6：T20 桌面生成入口 wave-2 agent（并行）

- 启动 `t20-desktop-generate`（主树，独占 StudySession.tsx / job-status.ts / catalog.ts / 新 tests/ui-flashcard-generation.mjs / package.json 的 test:ui 一行）：任务中心 learning_deck 映射 + 从资料生成入口 + Electron 判例（提交后台任务→轮询→打开卡组→任务中心回跳）。
- 保护规则：该 agent 运行期间不应用其他 worktree 的 Rust 补丁、不重编 core（避免 `assertCoreFresh` 失效）；其余 4 个 worktree 完成时先抽取补丁并审阅，待其结束后统一应用再重编。
- 接口文档同步（本轮完成）：`docs/contract.md` 更新 learning-decks（章节生成计量 job、409、background/幂等、result_ref）与 portable-manifest（learning_progress 遗漏项与实时计数；help/revisions/review-events 行核对无变化，review-events 的 CAS 语义待 T18 worktree 合入时再改）。
- 合入后门禁：baseline 11/11、release 18 通过/3 跳过（安装物条件项）、guards 20/20、test:desktop 28/28；回执 `verification/goal-baseline-20261214/post-merge-gates/baseline-release.log`。

## 2026-12-14 · Goal round 7：T18/T19 worktree 完成（补丁已排队，待 UI agent 释放后应用）

- `t18` agent 完成：objectives.rs/policy.rs/review_queue.rs/review_events.rs + 3 份测试；5 项检查 全绿（T18-identity、T19-stale、T19-read、T19-past-defer、T20-stale-grade），controls 保持；RED 证据完整。补丁 `verification/goal-baseline-20261214/t18-integration/t18.patch`（git apply --check 干净，不含 package.json），报告 `t18-integration/agent-report.md`。
- 审阅要点：唯一一处既有测试重排（regenerate 移到 binding 之前，使 24h 对在同一当前修订上评分；既有断言全保留）+ 新增空目标稳定到期锚点测试；未减弱任何断言。
- Not Run（由主树补跑）：ui-review-queue.mjs、ui-learning-objectives.mjs。
- 继续等待 t15/t17/t16 与 UI agent；保持不应用补丁/不重编 core 的保护规则。

## 2026-12-14 · Goal round 8：T20UI/T18/T16/T15 全部合入；17 项诊断 15/17

- **T20 桌面 UI（wave-2）**：StudySession 增加手工/从资料生成两种模式（后台 job+轮询+可停止），job-status 加 `学习卡组`，catalog 加 `taskLink → study/deckId`；新 `tests/ui-flashcard-generation.mjs`。主树复跑：RED 已被 agent 存档，GREEN 后 `ui-flashcard-generation` 0、`typecheck` 0、`ui-learning-overviews` 0、`gate-coverage` 0。App.tsx 无需改动。
- **T18/T19 合入**：observe 中 T18-identity/T19-stale FAIL→PASS，learning-invariants 6/6（T19-read/past-defer、T20-stale-grade 齐绿）；学习簇 15 + 回归 10 exit 0；`ui-review-queue`/`ui-learning-objectives`/`ui-learning-overviews` 均 exit 0。唯一既有测试重排已审阅（regenerate 先于 binding，断言未减弱）。
- **T15 合入**：T15-conversion/duplicate/missing FAIL→PASS；比较簇 74/74；`ui-comparisons` 在真实 Electron 下 exit 0；两处被新契约取代的断言（注册单位归一后差异→conflict；服务端重算）已连同新测试审阅。
- **T16 合入**：T16-invalid-facts FAIL→PASS（伪引文 400）；幻灯片 13/13；citation/video/artifacts 48/48；`ui-slide-plans` exit 0。
- 主树 diagnostics：observe **15/17 PASS**（仅 T17-unlinked/T17-tail 未满足，t17 worktree 进行中，已 steer 环境 workaround）；invariants 6/6。core `a5ae9ef8`；STATE runs 616；一致性 exit 0。
- 文档同步：`docs/contract.md` 已更新 comparisons（服务端取值/注册单位/去重/最少观测/手工值）、slide-plans（事实校验/base_revision/409 stale）与 review-events（可选 card_revision CAS）。Agent 报告归档 `verification/goal-baseline-20261214/round1-agent-reports.md`。

## 2026-12-14 · Goal round 9：T17 合入 → 17/17 全绿 + §8.2 全量门禁 14 步 exit 0

- T17 补丁合入（scope.rs 冻结选源/实发片段引用校验/版本保护 + 显式选源 UI）；主树 diagnostics：**observe 11/11 exit 0、learning-invariants 6/6 exit 0 → 17/17 建议契约全部 PASS**。播客套件 22/22。
- 全量 `verify-round1.sh`：observe/invariants/minimal-regression/typecheck/guards/buildWeb + 6 份 Electron 套件，全部 exit 0。
- 第一次 §8.2：13/14 步绿，`test:ui` 因 `ui-podcast-voice.mjs` 仍依赖已移除的隐式整本回退失败（期望 chunk 引用得到 briefing）——夹具补「仅所选资料 + 两来源」显式选源后单测 exit 0；按指南换新目录重跑 **14 步全绿**：rust 486/0/2、integration 511/511、ui 37 脚本/97 行 PASS、其余全 0。回执 `gates-20261214/final-round1/20261214-235148/commands.jsonl`。
- `task-contract` 达到完成条件（17/17 + 新增断言入正式套件 + 全量门禁）；下一步：phase1 任务收口、审计 P1 幻灯片排序（wave-3）、按用户门禁维持票 in_progress。

## 2026-12-14 · Goal round 10：wave-3 页排序合入；task-t16/task-desktop 完成；wave-4 启动

- wave-3（页排序）：SliderEditor 增加上/下移按钮（aria-label 明确、首末禁用）调用 `PATCH /api/slides/{id}/pages/order`，失败重读不变更本地；`ui-slide-plans.mjs` 扩展草稿旁白+重排+重开保持顺序。主树复跑 exit 0；typecheck/build:web/ui-slide-outline/ui-explainer-video 均 exit 0。回执 `verification/goal-baseline-20261214/t16-reorder/`。
- 任务树：`task-t16`、`task-desktop` 完成（8/28）；剩余 phase1 仅 `task-t20`。
- wave-4 启动（主树）：T20 取消/断电恢复用例（provider barrier 取消后不得发布、用量/hold 真实；进程中断重启不重放不重复卡组；幂等重试保持），必要时在 learning.rs 最小修复。
- 遗留记录：页排序只改 `outline.pages` 位置，`outline.plan.pages` 保持计划顺序（后端行为，待产品确认是否同步）；409 拒绝路径有防御代码但未自动化。

## 2026-12-14 · Goal round 11：wave-4 完成；phase1 全子项完成；phase2 启动

- wave-4（t20-cancel-recovery）：新增 2 个卡组专属用例（取消后不发布/诚实用量、SIGKILL 中断重启 unknown_remote 不重放），**无需生产修改**；5/5 + jobs/artifacts 18 + observe 0（17/17 保持）。回执 `verification/goal-baseline-20261214/t20-cancel/`。
- 任务树：`task-t20` 完成 → **`task-phase1` 全部子项完成**；开始 `task-phase2`（索引与检索性能，先剖析后优化，基准单跑）。
- phase1 收尾：在最终修订上重跑 §8.2 全量门禁作为阶段回执。

## 2026-12-14 · Goal round 12：phase1 收尾门禁全绿；phase2 剖析/优化启动

- phase1 收尾 §8.2（最终修订）：14 步 exit 0 —— rust 486/0/2、integration **513/513**、ui 97 行 PASS、desktop 28/28、baseline 11/11、release 18/3 跳过。回执 `gates-20261215/final-round1-phase1/20261215-001056/commands.jsonl`。
- 任务树 10/28：phase1 全部完成，开始 `task-phase2`；启动 `perf-profile-optimize`（主树，独占 retrieval*/library_search*/tests/eval/lexical*）：先插桩（查询分词/每文档分词/词频构建/评分/排序/拷贝/SQL 分相计时，行为不变）→ 1万/5万/10万×3 冷启动 before → 实施最高收益安全优化（不改评分公式/并列序）→ after + 质量（Top1/Top5/判定集）→ REPORT。基准期间主 Agent 不跑重命令。

## 2026-12-14 · Goal round 13：检索流式 BM25 合入；perf-prof/bench 完成；背景索引启动

- perf-profile-optimize 完成：流式 BM25（一次遍历统计文档长度/查询词频/df，IDF 预计算；与两遍评分**位元一致**，含冻结分词器与穷举对齐单测）；附带 `Bm25Timings` 分相计时入 receipt。
- 前后（中位）：高频全库 10k/50k/100k = 365.6→207.6 / 1810→1045 / 3576→2083 ms（-42%~-43%）；首次可用 P95 323.9→219.9 / 1610→884 / 3122→1807 ms；100k RSS 150→42 MB；exact 小幅改善；质量 Top1 98/100、Top5 100/100、MRR@5 0.9867、source-recall 1.0 全不变（慢 trial 保留）。回执 `perf-profiling/REPORT.md`。
- 任务树：`task-perf-prof`、`task-perf-bench` 完成（12/28）；启动 `perf-background-index`（增量/断点/重试/取消/状态可视化 + smoke/100k 基准不回退）。

## 2026-12-14 · Goal round 14：后台索引合入；perf-guard 启动

- perf-background-index 完成：`retrieval/lexical_index.rs` 维护取消/续跑门、`background.rs` resume+失败记录+启动恢复、`schema.rs` lexical_meta 增加 phase/reason（就地升级既有 format‑2 缓存）、新 `status.rs`（status/cancel/record_failure/recover）、`library_search/lexical.rs` 续跑与失败记录、`index_rebuild.rs` GET 返回 `{job,lexical}` 且 POST 接受 `{lexical:'cancel'}`；桌面 `LibraryIndex.tsx` 词法阶段面板（原文可读/可检索/就绪/失败原因/维护中+取消）。
- 判例：增量与断点续建为已绿回归；失败重试与取消 **RED→GREEN**；桌面面板 **UI RED→GREEN**；library 20/20、两份 UI exit 0、migrations 2、ask 36/36、retrieval 6/6、诊断 17/17；smoke/100k 基准不回退（首次可用 1750.1/1816.3 vs 1779.7 P50；质量位元一致）。回执 `perf-background/`。
- `docs/contract.md` 同步 `/api/search/index` 新形态（`{job,lexical}`、phase/reason/index_ready、`{lexical:'cancel'}`）。
- 任务树 13/28；启动 `perf-guard`（质量/范围硬门 + 性能包络报告 + `docs/performance-guard.md` + `npm run test:perf`，含故意毒化 RED）。

## 2026-12-14 · Goal round 15：phase2 收尾；phase3 启动（feature-matrix 基线审计）

- perf-guard 完成：`tests/eval/perf-guard.mjs` + `npm run test:perf`（90 pass/3 warn/0 fail，<5 分钟）+ `docs/performance-guard.md`；毒化 RED 分别 19/12 硬失败；真实 judgments.json 未动。
- 主 Agent 修复回归：`job-phase-contract` 的 SQL 抽取改为仅 `UPDATE jobs`（词法缓存的 phase 列不再误入 Job.phase 并集），guards 20/20 恢复。
- phase2 收尾 §8.2（最终修订）：14 步 exit 0 —— rust 490/0/2、integration 518/518、ui 98 行 PASS、desktop 28/28、baseline 11/11、release 18/3 跳过。回执 `gates-20261215/final-round2-phase2/20261215-012645/`。
- 任务树 15/28：phase2 全部完成；开始 `task-phase3`，先跑只读 `feature-matrix-audit`（G01–G67/G68/GX01 逐项证据行 + P0/P1/P2 缺口表）。

## 2026-12-14 · Goal round 16：feature-matrix 审计完成；phase3 W1（三个快缺口）启动

- `feature-matrix-audit` 完成（169 行/69 行）：已闭环 14·部分 15·未实现 8·Not Run 31；**P0 无**。P1 排序：①复习队列建议不可启动 ②计划式幻灯片桌面创建缺失 ③重排只改 outline.pages ④T30 PDF 像素门禁 ⑤digest 无入口/读取路由 ⑥T30/T31 体验门禁 ⑦G13 公式/派生值。未实现 8 项均为 ADR/cfg(test) 扩展（协作/同步/动画/移动/漫画），条件入 P2。报告 `feature-matrix-audit.md`。
- 任务树 16/28：`task-feature-matrix` 完成（按审计证据行核销）；启动 W1 `phase3-quick-gaps`（主树，独占 LearningGoals/SlideEditor/App 少量接线/slides.rs 排序处理 + 对应测试）：复习建议可导航、计划式创建真实 UI、重排同步 plan.pages（integrator 决定）。

## 2026-12-14 · Goal round 17：W1 完成；W2 阅读选段采集启动

- W1（phase3-quick-gaps）完成：①复习队列 `independent_check`→加载目标最新证据并开测、`review_source`→解析引用锤点并开原文；②计划式幻灯片真实创建（模式选择+目标/用途/来源，短缺口显式 creative）；③重排按页身份同步 plan.pages，页 id/哈希/旁白不变（旧未绑定计划用位置回退）。RED 三条存档；主树复查：21/21、guards 20/20、build:web 0、ui-slide-plans/ui-review-queue/observe 全 0。回执 `phase3-quick/`。
- 启动 W2 `phase3-reading-capture`（主树）：PDF/EPUB 选段统一采集（保存笔记/提问/出题），存原句+来源版本+页码/章节/字符区间，跨重启保持；无可靠时间码降级。

## 2026-12-14 · Goal round 18：W2 阅读选段完成；W3 图像/表格引用精度启动

- W2（phase3-reading-capture）完成：新 `SelectionActions.tsx`；EPUB DOM 选区 + PDF.js TextLayer 真选区 + 全文视图；`note_origins::save_selection/selection_snapshot/squash_locate` 服务端核验（错本 400/换版 409/重复与无定位诚实降级 page_only/char_only）；`POST /api/notes` 可带 `selection`（不新增路由）；提问预填入既有资料对话；重启后“回到原文”命中保存位置。判例：54/54 node、typecheck/build/guards 0、新 `ui-reading-selection` PASS，17/17 保持。回执 `phase3-reading/`。
- 任务树：`task-links` 完成（17/28）；`task-research` 以本地固定语料套件（research/research-reports/ask/grounded-refusals + citation-locator 门禁）完成（18/28），真实模型盲评 T23/T15 Not Run。
- 启动 W3 `phase3-figure-citation`（主树）：跨文件同名图消歧、图组/整页回退、表头单位与脚注、图文冲突双列、缺图诚实提示、区域定位端到端。

## 2026-12-14 · Goal round 19：W3 图像/表格引用完成；W4 错题/题库启动

- W3（phase3-figure-citation）完成：新 `anchors/figures.rs`（引用解析/图注键/组与面板/整页回退/表头单位+脚注，511 行+4 单测）；`citation_resolve` 增加 `figure_resolution`/`media_timecode`；PdfViewer 图注区域标签；新 `figure-citation.test.mjs` 6/6（RED 6/6 失败先存）与 ui-doc-blocks 区域断言。判例：22/22、guards 20/20、typecheck/build 0、17/17；残余：组/整页的 UI 打开接线、XLSX 脚注未加。回执 `phase3-figures/`。
- 任务树：`task-reading` 完成（19/28）；启动 W4 `phase3-quiz-loop`（题库/错题本/错因/重试/渐进提示；优先派生投影不新建表，需迁移则报告）。

## 2026-12-14 · Goal round 20：W4 错题回路完成；W5 复习/日志/每日安排启动

- W4（phase3-quiz-loop）完成：新 `quizzes/wrong.rs`（已提交作答的错题派生投影，`(attempt,question)` 幂等）、错因备注存 app_settings（≤500 字、可清）、再练一次不动原答、提示/自评与独立通过分离、分步提示（hint→关键证据→推理）均走既有 help 记录；新 `WrongAnswers.tsx` + 新 `ui-wrong-answers.mjs`；两条 policy 白名单行（agent 标注）。判例：node 15/15、guards 20/20、typecheck/build 0、两份 UI PASS、**integration 531/531**、17/17。回执 `phase3-quiz/`。
- 任务树：`task-quiz` 完成（20/28）；残余：浏览式全题库未做、笔记本删除不回收备注行、旧 bundle 提示未知保守处理。
- 启动 W5 `phase3-review-plan`：进度/薄弱点派生重算、复习理由与到期直达、学习日志（可编辑/幂等）、每日安排（本地日界线）；优先复用既有存储、不新建迁移。

## 2026-12-14 · Goal round 21：W5 复习/日志/计划完成；W6 知识点/先修/路径启动

- W5（phase3-review-plan）完成：新 `learning/projection.rs`/`journal.rs`；`GET learning-progress`（阅读完成与独立通过分开、薄弱点、下一步）；队列行带 basis（evidence/attempt/question）且本地日界线不漂移；按本地日期的每日计划；ICS 稳定 UID；日志存 app_settings（幂等、可编辑、重启保留）；新 `LearningJournal.tsx` + `ui-learning-journal.mjs`。判例：23/23、typecheck/build、3 份 UI、17/17、guards。回执 `phase3-review/`。
- 任务树：`task-review` 完成（21/28）；残余：DST 未建模、日志不入便携副本、ICS 下载事件未触发。
- 启动 W6 `phase3-lessons`：先修关系到目标（同本、拒自环/环/悬空）、稳定 ID、删除级联；基于先修+掌握度的确定性学习路径；继续学习（最近位置+下一步）；先修编辑器与路径视图 E2E；优先 app_settings 不改迁移。

## 2026-12-14 · Goal round 22：W6 知识点/路径完成；W7 Studio 证据复用启动

- W6（phase3-lessons）完成：新 `learning/relations.rs`/`path.rs`；关系 CRUD（同本/拒自环环悬空跨本、删目标事务内剪边、幂等）、`learning-path`（Kahn 先修优先 + needs_practice 优先 + id 稳定序，无模型）、`learning-continue`（现有行派生最近位置+精确目标）、`LearningPath.tsx` 面板与编辑器。判例：27/27、typecheck/build、ui-learning-path 6 PASS、integration 544/544、17/17、guards。回执 `phase3-lessons/`。
- 任务树：`task-lessons` 完成（22/28）；残余：关系文档不入便携副本、损坏文档显式报错。
- 启动 W7 `phase3-studio-reuse`：成果证据依赖与受影响单元投影、用证据继续制作（承载证据/版本）、局部重生成不破坏历史、统一返回；无迁移优先。

## 2026-12-14 · Goal round 23：W7 证据复用完成；W8 学习记忆启动

- W7（phase3-studio-reuse）完成：新 `artifacts/reuse.rs`（依赖/过期投影、`artifacts/continue`、`sections/{id}/regenerate`）；ArtifactEditor 单元状态/继续制作/按证据重做此节/打开原文；投影只标记依赖单元，未动单元内容哈希不变；继续制作保持同一 evidence_id；单单元重生成走 jobs+job_steps+usage_ledger+事务发布，旧修订可读；统一回原文复用 resolve。判例：62/62、typecheck/build、ui-artifact-continue/history、integration 549/549、17/17。回执 `phase3-studio/`。
- 任务树：`task-studio-reuse` 完成（23/28）；残余：重生成同步（无后台 ticket）、全量 UI 链未跑。
- 启动 W8 `phase3-memory`：可检查/编辑/删除的个性化学习记忆（默认关闭、按本隔离、禁用/删除即时生效、来源溯源），请求实发内容为证；无迁移。

## 2026-12-14 · Goal round 24：W8 学习记忆完成；W9 规模/无障碍/快捷键启动

- W8（phase3-memory）完成：新 `memory.rs` + `LearningMemory.tsx`；默认关闭；条目 CRUD+启用/禁用+清空，provenance（user/objective/note）与 stale 标记（源删除不静默）；开启后 chat（及单本 Ask）实发 `[LEARNING_MEMORY]` 块（≤12 条/1600B，仅文本），删除/禁用即时生效、重启保留、跨本隔离；API 级 + 7 PASS E2E。判例：51/51、typecheck/build、guards 20/20、desktop policy 20/20、17/17。回执 `phase3-memory/`。
- 任务树：`task-memory` 完成（24/28）；残余：派生条目仅 API 可建、记忆不入便携副本、资料对话未接入。
- 启动 W9 `phase3-scale-ui`（仅 UI/测试，无 Rust）：PDF 像素门禁、窄窗可访问名/焦点返回、headless 实环境记录、快捷键清单与实测、大规模场景 UI（多窗口未开放则 Not Run）。

## 2026-12-14 · Goal round 25/26：W9、W10a 完成；W10b 启动

- W9（phase3-scale-ui）完成：PDF 渲染标记+像素门禁（normal/zoom/rotate/异原件）、1000/1190/1191/1280 可访问名唯一+Tab/Enter+焦点返回、环境字段实报（visible/headless 分栏）、新 `ui-keyboard.mjs`、大规模 UI 焦点/草稿；多窗口 Not Run（单 BrowserWindow）；`docs/desktop-accessibility.md`。判例全 0。回执 `phase3-scale/`。
- W10a（phase3-ext-analysis）完成：T24 `AnalysisPanel.tsx`（≤8 注册步、显式 revision、digest/步骤可见、重放一致、错版/越权拒绝）、T25 `InteractivePreview.tsx`（sandbox srcDoc+后端 CSP、无脚本/外链、导出字节一致、重启零生成、资料库重开）；两份新 UI 三连绿。判例：5/5、guards 20/20、typecheck/build、17/17。回执 `phase3-ext-analysis/`。
- 任务树 25/28；启动 W10b（最后一组）：T26 出站工具授权/审计 UI、digest 读取+桌面入口、作品删除 UI、协作/同步/移动/动画/漫画 Not Run 清单。

## 2026-12-14 · Goal round 27：三阶段闭环 —— 最终全量门禁 14/14；交付报告完成

- W10b（phase3-ext-tools）完成：T26 工具授权/预览/调用/审计 UI（无授权与撤权 0 执行、文档声称无权、未知工具 4xx）、`GET …/digest` 读取+桌面入口（重开同一记录）、作品删除确认+库刷新；`docs/extensions-status.md` Not Run 清单。判例 21/21、3 份 UI、guards、17/17。
- 最终 §8.2：首次 ui 步因 `ui-library-lexical.mjs:70` 在重载后立即读值（读到“读取中”）而 flake —— 主 Agent 改为对四字段有界 `waitForText` 轮询（断言不变），单测三连绿后在新目录全量重跑：**14 步全部 exit 0**（rust 495/0/2、integration 557/557、ui 48 脚本/131 行 PASS、desktop 28/28、baseline 11/11、release 18/3）。
- 最终交付报告：`review/delivery-report-final-20261214.md`（三阶段成果、指标、证据索引、Not Run、复现与恢复指针）。

## 2026-12-15 · R3 复审本地闭环（PI_REVIEW_20261215）：T14/T15 测量识别、删除清理、副本披露、发布竞态、复习证据、草稿保护、性能实测

### 任务与原始问题

按 `agent-handoff/PI_REVIEW_20261215.md` 在现有未提交工作树上继续 R3：先跑一致性门禁、core 构建与二进制摘要，再按复审复现节依次运行旧两套 + review-20261215-followup 三套检查。基线为旧 17/17 通过、新 17 条断言 6 通过 11 未满足（映射见 `agent-handoff/verification/pi-round-20261215/baseline/BASELINE.md`）。本轮修复复审 P0/P1：T14/T15 完整数字与误差/区间、T22/T18–20 删除清理、T23/T18–20 副本披露、T03/T13/T21 发布竞态、T18/T19/T20 复习证据、T19/T31 日志草稿，并完成 T12/T31 十万片段实测。

### 修改文件与设计决定

- **T14/T15**（`research_reports/measurements.rs`、`comparison.rs`、`ComparisonStudio.tsx`、`App.tsx`、`tests/comparison.test.mjs`、`tests/ui-comparisons.mjs`）：`structure_at` 识别均值±误差、区间、不等号/约等号、指数并返回整段跨度；定位切片截断数字/单位直接 400；`select_candidate` 先选能精确验证声明值的候选；非点结构按整段拒收并指名结构。桌面逐条确认条件、显示服务端定位、携带定位打开原文。
- **T22/T18–20 删除清理**（`memory.rs`、`learning/journal.rs`、`learning/relations.rs`、`quizzes/wrong.rs`、`learning/objectives.rs` 末尾、`api.rs` 删除事务、三个测试）：各模块按本 `purge_notebook`/`count_notebook`/孤行清点；错题备注与再练按所属 attempt/quiz 先枚举再删；帮助行按 attempt 所属本删；全部同事务，无法证明归属的行只报不删。
- **T23/T18–20 副本披露**（`portable_copy.rs`、`PortableCopyDialog.tsx`、两个测试）：清单三分类（content/personal/omitted）+ 逐项 sha256；share 默认剔除个人进度并给 withholds 计数，migration 明确选择后携带；桌面预览摘要变化强制二次确认。
- **T03/T13/T21 发布竞态**（`artifacts/reuse.rs`、`tests/artifact-dependencies.test.mjs`）：派发前与发布事务内用与 `current` 投影相同的谓词复核成员/版本/chunk 哈希；失效返回 409、保留旧修订与已计量用量；复用既有 job 生命周期，单次派发。
- **T18/T19/T20 复习证据**（`learning/objectives.rs`、`review_queue.rs`、`policy.rs`、`projection.rs`、`path.rs`、`LearningGoals.tsx`、三个测试）：提交时间与绑定时间分离；排序 `(提交时刻, 严重度, 题目 id, 作答 id)`，缺失提交时间标未知；依据来源移除/换版时失效行不计入当前、历史保留并转“先核对原文”。集成者另修正两个旧 UI 夹具（`ui-review-queue` 钉 `quiz_attempts.updated_at`、`ui-learning-journal` 时间与今日活动期望）。
- **T19/T31 草稿保护**（`LearningJournal.tsx`、新 `learning-journal/journal-draft.ts`、`tests/ui-learning-journal.mjs`）：计划刷新与日志加载分离，按本+日保存基线/草稿/脏标记，迟到响应与重新生成不覆盖未保存输入。

### 改动前 RED 反例

- 复审三套检查（观察模式）：`continuity` 3/5、`learning-flow` 2/4、`desktop-flow` 1/2，共 6 通过 11 未满足；原始输出存 `baseline/new-*.log`。
- 各票独立 RED、原始值与修复前测试基线存 `pi-round-20261215/{t14-t15,delete-cleanup,portable-copy,republish-race,journal-draft,review-evidence}/`。

### 改动后 GREEN 与全量门禁

- 复审五套复现脚本全部 exit 0：旧 observe 11/11、learning-invariants 6/6；`continuity` 8/8、`learning-flow` 6/6、`desktop-flow` 3/3（`pi-round-20261215/final-checks/`）。
- 分票正式测试：comparison 4/4、artifact-dependencies 11/11、memory/learning-relations/quizzes 全过、portable-copy 13/13、learning 三件套 18/18、Rust learning 14/14、ui-comparisons/ui-portable-copy/ui-learning-journal/ui-review-queue/ui-learning-objectives PASS。
- **§8.2 全量门禁 14/14 exit 0**（`pi-round-20261215/gates-full/20261215-044445/`，逐项计数见同目录 `GATES.md`）：rust 505/0、integration 571/571、guards 20/20、desktop 28/28、baseline 11/11、release 18/0/3 skipped、ui 48 脚本/137 行 PASS；core `b26872413c3e`。
- **T12/T31 性能实测**（`pi-round-20261215/perf/`）：10 万 3 轮导入 50974/51026/51090 ms（慢轮保留）、首用 3.6 s、索引就绪 36.2 s；1/5/10 万分档已存；guard replay 114 pass/13 warn/11 fail exit 1（未放宽阈值）。拆分显示冷查 84% 耗在 `doc_tokenize_us`、全库高频词走 `scope_scan` 读 10 万行；检索质量 98/100/0.9867 三档不变。性能包络约 2× 记录基线，阻塞点已定位，本轮未改检索实现。

### 已验证范围与 Not Run

- 已验证：临时库真实 core HTTP、真实 Electron、复审五套脚本、各票正式契约测试与回归、全量门禁 14 步。
- Not Run：T14 人工标注、T15 人工盲评、真实付费模型与真实外发、安装物/Linux/macOS/实机、真实 PDF 解析耗时、与旧基线二进制的交错对照。
- release_scope 排除：R3-T27 协作、R3-T28 云同步、R3-T32 移动端（不排期、不计缺口）。

### 数据兼容/回滚

- 无新增 SQLite 迁移、无 bundle 版本升级；旧工作区与旧单本包继续可读。删除清理只删可证明归属的行；发布竞态保留旧修订可读；share 剔除不改变迁移包结构；复习证据失效只影响“当前计入”，历史行仍可读。

### 剩余问题与下一票、下一命令

- 已知产品缺口（本轮未做）：比较结果的保存修订/导出、短语级精确定位（现为页级跳转+字符区间展示）；检索性能包络待按“复用文档长度/词频”方向优化后复测；T14/T15 人工评测待授权。
- 下一票：`R3-T16`（`checkpoint.next_ticket`；先读任务卡与依赖图，遵循 §8.1 RED→GREEN）；`R3-T15` 保持 in_progress 待用户门禁标 verified。
- 下一命令：`python scripts/check-handoff-consistency.py`。

## 2026-12-15 · R3-T16 断点闭环（导出资格、页同步、选材门禁；并行 T15/T20；集成 v53）

### 任务与原始问题

- 从 R3-T16 断点继续：desktop-audit-20261215 三份脚本 20 条断言中 10 条未满足（固定修订导出未核实数值、计划/成品页双写、目标用途未参与选材）。
- 并行独立模块：T15 测量边界与比较保存回跳；T20/T23 默认副本重置卡组学习位置、迁移保留原位置。
- 集成：共享路由/类型/迁移/任务注册与回执；迁移号 v53；领域拆分。
- T12/T31 性能基准独占运行（单独回执）。

### 修改文件与设计决定

- 幻灯片：`slides/export_evidence.rs`（普通与固定修订共用 `numbers_admissible`；revision 快照记录每页审阅结论）、`slides/page_sync.rs`（plan_hash/漂移/本地改动判定）、`slides/draft.rs`（复用 `context_plan::studio::Goal`；purpose 角色；placeholder）、`slides.rs`（合并生成、restore 路由、placeholder 审核门禁）、`content_plan.rs`（保留 placeholder）、`SlideEditor.tsx`（核心起草、模板门禁、恢复入口）、`App.tsx`（PDF 短语锚点转发）。
- 比较：T15 模块改 `research_reports/measurements.rs` 与 `comparison.rs`；保存账本拆到 `research_reports/comparison_saved.rs`。
- 迁移：`store/schema_v53.rs` 把比较保存表纳入正式链；`store.rs` 版本范围 2..=53。
- 便携副本：`portable_copy.rs` 默认副本位置重置为 1。
- 测试：`tests/slide-plans.test.mjs`（合并/冲突/恢复）、`tests/slide-draft.test.mjs`（新注册）、`tests/ui-slide-plans.mjs`（删除→恢复）、`tests/ui-slide-export.mjs`（新注册，Electron 导出 + Python 解包）、`tests/comparison.test.mjs`、`tests/ui-comparisons.mjs`、`tests/portable-copy.test.mjs`。
- 集成同步：STATE/docs（README/CHANGELOG/validation/feature-parity/architecture/AGENT_START_HERE）、`scripts/check-handoff-consistency.py` 夹具、`policy.cjs` 路由、`docs/contract.md`、各 schema 断言测试。

### 改动前 RED 反例

- `test-output/pi/r3-t16-baseline/20261215-135135/`：8 份脚本前五 34/34 exit 0；三份 desktop-audit exit 1，10 通过/10 未满足，名称与 `observations.json` 一致；pinned 导出 200 且 XML 含 `98765 ms Data!Z9`。
- 形式化 RED：`tests/slide-plans.test.mjs` 合并测试 RED（删页复活、pinned 200）；`tests/slide-draft.test.mjs` RED（起草路由 404）。

### 改动后 GREEN 与全量门禁

- `slide-roundtrip --check` 8/8 exit 0；`measurement-copy --check` 8/8 exit 0；`desktop-plan --check` 4/4 exit 0。
- `slide-plans+slide-draft+slides+pptx` 16/16；Rust `slides` 24/24；comparison+portable 18/18；`ui-slide-plans`/`ui-comparisons`/`ui-portable-copy`/`ui-slide-export` PASS。
- 集成：handoff + self-test exit 0；guards 20/20；typecheck 0；`cargo test -p open-notebook-core` 全绿；迁移/比较/便携 30/30。
- **T12/T31 性能**（独占，[perf 回执](verification/gates-20261215/perf-candidate-r3/RECEIPT.md)）：原版 `cccccd14…`、候选 `625c3123…`；旧 guard replay exit 1（114 pass/13 warn/11 fail，原样保留）。匹配“快状态”下全库高频词 P50：100k 1990→1256 ms（0.63×）、50k 2152→1392 ms（0.65×）、10k 195→109 ms（0.56×）；导入/首用不回退（24788/1801 → 24998/1746 ms）；`index_ready` 快状态 19585→22328（1.14×）、慢状态 36466→34718/24674（更快）；warm 在噪声内。机制：候选 `sparse` 120–340 ms（`doc_tokenize_us=0`）但索引读取升至 755–2722 ms。质量 98/100/0.9867、marker、穷举一致不变；`cargo test --lib retrieval` 7/7、library-search/library-index 20/20。导入阶段内部（accept/parse/chunk/write/enqueue/commit）未暴露 → Not Run；机器存在约 2× 快慢漂移，安静时段复测未做。
- **§8.2 全量门禁 14/14 exit 0**（[GATES.md](verification/gates-20261215/gates-full/20261215-075218/GATES.md)）：rust 39 二进制 517/0/2 ignored、integration 575/575、guards 20/20、desktop 28/28、baseline 11/11、release 18/0/3 skipped、ui 49 脚本/138 行 PASS；core `625c3123…`。

### 已验证范围与 Not Run

- 已验证：临时库真实 core HTTP、真实 Electron、8 份复审脚本、新增桌面导出解包、各票正式测试、迁移夹具与自测。
- Not Run：真实付费模型、真实安装包、Linux/macOS/实机、人工盲评、Office 视觉渲染；未用保留的生产 v52 库回放升级。
- 范围外：R3-T27/T28/T32。

### 数据兼容/回滚

- 新增 schema v53（仅新增两张比较保存表，`IF NOT EXISTS` 兼容旧 lazy 建表）；旧工作区 v1–v52 可事务升级；未改 bundle v22；旧 JSON 不变。

### 剩余问题与下一票、下一命令

- T15/T16 实现完成、维持 in_progress 待用户门禁标 verified；T14/T15 人工标注与盲评、T22/T23 实机与真实模型仍待授权。
- 下一票：`R3-T17`（依赖 T09/T11/T13 均 verified）；下一命令：`python scripts/check-handoff-consistency.py`。

## 2026-12-15 · Personal Learning Agent R4 评审接入

- 保留原队列、状态、依赖、历史回执和个人桌面版范围。原件 96 份归档，接入前 2,505 份源码与文档及 668 个索引摘要全部对应 23b627f。见 [接入指引](r4/README.md) 与 [收件记录](verification/r4-intake-20261215/intake.json)。
- 本机 118 项既有定向回归通过。7 组临时数据诊断中 4 组严格模式退出 1，3 组仅采集退出 0。新观察包括播客在途解绑、报告证据、记忆回显、答题、图表与迁移等问题。原包 Linux 执行记录另存，本轮不代表跨平台或真人验证。
- 下一步仍是 R3-T17，映射 R4-T01。运行 `python scripts/check-r4-integration.py --ticket R3-T17`，先为三句正常、入队前解绑和首句在途解绑建立正式回归，原有数据与产品实现未变。未执行真实模型、个人数据迁移或安装发布。

## 2026-12-15 · R4-T01 闭环（播客逐句派发与发布复核；R3-T17 → verified；Phase A 并行启动）

### 任务与原始问题

- R3-T17 接入断点，关联 R4-T01。本机复现：首句配音在途时解除资料关联，旧行为仍发第 2、3 句并把节目短暂写为 voiced、发布时间线（[windows-probes](verification/r4-intake-20261215/windows-probes.txt)）。要求：撤销后新增请求与发布均为 0、已发计费保留、未发预留释放、旧成品不变、解绑再重连不恢复许可。

### 修改文件与设计决定

- `podcast/scope.rs`：Entry 增加可空 `link_revision`（复用 v4 `notebook_sources.chat_revision` 成员代次）；check_links/stale/verify_unchanged 增加代次比较；dispatch 冻结当前代次。旧 scope 无该字段时保持原版本检查。
- `podcast.rs`：取槽 claim 后整体复核；每句派发前 `ensure_scope_current`（节目存在 + 成员/版本点查）；发布写事务内先复核再写音频与时间线。
- `jobs/speech.rs`：撤销类失败显示「来源资料已撤销或变化，配音已停止，请重新审阅台词」。
- `PodcastStudio.tsx`：失败提示附「已发 N 句，未发 M 句」。
- `tests/r4-01.test.mjs` 新增并注册 test:integration；未改 schema（仍 v53 / bundle v22）。

### 改动前 RED 反例

- `node .../report-podcast-probes.mjs --enforce` exit 1：`duringDispatch/duringPublish=false`；during.calls=3、callsAfterUnlink=2、dbBeforeDetail=voiced/audio 1/timeline 1；核心 `625c3123…`。原文：[RED-report-podcast.json](verification/r4-01-20261215/RED-report-podcast.json)。

### 改动后 GREEN 与全量门禁

- 同命令：T01 四字段全绿；during.calls=1、callsAfterUnlink=0、failed、timeline 0、账本 1、预留 0；整体 exit 1 仅剩 T03/T07 断言（未降低其他检查）。[GREEN 原文](verification/r4-01-20261215/GREEN-report-podcast.json)。
- 正式回归 27/27（r4-01 5/5：首句在途、末句发布事务、重连代次、入队前重连、旧成品保留，含重启查库）；UI `ui-podcast-lines` PASS；typecheck/build:web exit 0。
- 性能：逐句复核点查 median 0.033 ms / p95 0.040 ms（100 样本）；100 句端到端排队吞吐 Not Run。
- **§8.2 全量门禁 15/15 exit 0**（`test-output/pi/R3-T17/20261215-182903/`）：rust 517/0、guards 20/20、integration 580/580（含 r4-01）、desktop 28/28、baseline 11/11、release 18、ui complete/passed。
- 回执：[r4-01-20261215/RECEIPT.md](verification/r4-01-20261215/RECEIPT.md)。STATE：R3-T17 → verified。

### 已验证范围与 Not Run

- 已验证：临时库真实 core HTTP、真实 Electron 入口、故障注入（首句/末句在途、解绑重连、重启查库）。
- Not Run：真实付费模型、真人听审与延迟/事实密度评分、100 句端到端排队吞吐。

### 数据兼容/回滚

- 无迁移；旧 scope JSON 缺 `link_revision` 时按原版本检查；回滚=还原 5 个文件并重建 core。

### 剩余问题与下一票、下一命令

- 联合脚本 T03/T07 断言仍红（分别由对应票处理）；Phase A 并行启动：R4-T03 / R4-T04 / R4-T05（关联 R3-T02/T06/T16、T11/T13/T29、T18/T19/T20），集成者统一测试注册、迁移与门禁。
- 下一票查询：`python scripts/check-r4-integration.py --ticket R3-T18`。

## 2026-12-15 · R4 Phase A 闭环（T01–T09、T21 十项并行；五份反例全部转绿；§8.2 15/15）

### 任务与原始问题

- R4 接入的五组本机反例全部处理：播客在途解绑、跨正文派生错绑、报告错数获 supported/局限丢失、撤销后历史回流与预算、未答/帮助/判分、图表序列不一致、并发/幂等/输出上限、比较版本被回收/迁移清单漏报、检索成本不可拆。十项均由独立工作线完成并逐项验证。

### 修改文件与设计决定

- **T01**（`podcast/scope.rs`、`podcast.rs`、`jobs/speech.rs`、`PodcastStudio.tsx`）：成员代次 `link_revision`（复用 `chat_revision`）+ 每句派发前复核 + 发布同事务复核；失败显示撤销原因与已发/未发句数。
- **T02**（`source_imports/identity_check.rs`、`source_imports.rs`、`insights.rs`、`SourceImports.tsx`）：派生前身份/正文摘要预检，漂移变体隔离，提交 CAS；同文才复用。
- **T03**（`artifacts/section_parser.rs`、`artifacts/claim_gate.rs`、`artifacts.rs`、`ArtifactEditor.tsx`）：正文与末尾书目分区；逐主张独立报告 `citation_resolved/span_present/fact_supported` 与 `missing_limits`，无法核实保留正文并标待核对。
- **T04**（`personalization/lease.rs`、`personalization/packing.rs`、`memory.rs`、`notebook_chat.rs`、`ask.rs`、`LearningMemory.tsx`）：删除立即截断受影响回放（history floor）；改源标 stale 暂停注入；预算扫描越过超长项并回报选中/排除；删除改两步确认。
- **T05**（`learning/observation.rs`、`learning/objectives.rs`、`LearningGoals.tsx`、`QuizStudio.tsx`）：显式 `AnswerState/HelpState/Grade`，未答 omitted 不计错，提示保留，旧错例可追溯；未答徽标不产生独立证据。
- **T06**（`data_tables/series.rs`、`data_tables/analysis.rs`、`interactive.rs`、`data-tables/series.ts`、`AnalysisPanel.tsx`、`InteractivePreview.tsx`、`types.ts`）：唯一 `filter*→group→aggregate→chart` 管线，一次物化带符号 nullable 序列；缺测断线、负值在轴下、旧结果退表。
- **T07**（`research_reports/runtime.rs`、`job_steps.rs`、`providers.rs`、`research/usage.mjs`）：深研入队 `queued` → 取槽 claim；digest 幂等同键同规范化 recipe 才复用、异参 409；OpenAI 兼容适配器始终发送生效输出上限。
- **T08**（`store.rs`、`portable_copy.rs`）：`reclaim_versions` 增比较引用根 + keyset 游标防饥饿；迁移清单列出携带表并披露 analyses/pages 的实时计数与理由。
- **T09**（`retrieval/stats.rs`、`library_search.rs`、`retrieval.rs`）：`SearchTrace`（rev/scope/mode/rows/bytes/sql_steps/wait/ready/stages/coverage/unaccounted/overcounted）进 explain 回执；并行分支只计行数。
- **T21**（`tests/eval/learning-outcomes.mjs`、`tests/eval/consent-regression.mjs`、`tests/r4-21.test.mjs`）：冻结 26 指标/三来源/14·3·3 族/8 对盲评；门禁执行器拒绝模型代填、未就绪、跨族泄漏与剔除退出者。
- 集成接线（集成者）：`package.json` 注册 r4-01..09/21；`types.ts` 增 `series_v2?`；`tests/research/usage.mjs` 入场契约改 `queued`；`ui-learning-memory` 两步删除；`ui-wrong-answers` 就绪后计数。

### 改动前 RED 反例

- 接入五份脚本：report-podcast 5/7 失败、workspace 8/10 失败、import_identity 错绑、comparison_gc 404、probe.py 多项观察不合格（`verification/r4-intake-20261215/`）。
- 各票正式测试对修前核心均先失败并留存：r4-01 0/5、r4-02 0/1、r4-03 缺局限、r4-04 多项、r4-05 3 条计错、r4-06 7 失败、r4-07 0/4、r4-08 0/3、r4-09 0/4、r4-21 缺失体系。逐票 RED 证据在各 `verification/r4-0X-20261215/`。

### 改动后 GREEN 与全量门禁

- 五份脚本全部 exit 0（`verification/r4-integrated-20261215/`）；`learning_policy_probe.py` 保留观察失败样本（T14/T15，Phase B）。
- 正式回归：r4-01 5/5、r4-02/03/04/05/06/07/08/09 全绿、r4-21 7/7；Rust `retrieval::stats` 4/4；library-search+index 20/20。
- **§8.2 全量 15/15 exit 0**（`test-output/pi/R4-phase-a-final/20261215-200204/`）：rust 532/0、guards 20/20、integration 625/625、desktop 28/28、baseline 11/11、release 18、ui complete/passed；core `3f290156…`。
- 性能（独立时段）：T07 槽位 1/2/4 → 1096/564/394 ms；T08 万版本每启动批 200 条、前台 GET 中位 3–4 ms；T09 插桩开销 −0.03 ms；T01 逐句点查 0.033 ms。
- 回执：`verification/r4-integrated-20261215/RECEIPT.md` 与各票目录。

### 已验证范围与 Not Run

- 已验证：临时库真实 HTTP、真实 Electron、故障注入、重启、导出字节、账本/预留、两套一致性检查。
- Not Run：真实付费模型与费用、人工听审/盲评、8 对真人延迟试验、真实安装包与 macOS/Linux、导入阶段内部计时、100 句端到端吞吐、万点图表基准、Office 视觉渲染。
- 范围外：多人协作、移动端、云同步；R3-T27/T28/T32。

### 数据兼容/回滚

- 无 schema/bundle 变更（v53/v22）；唯一新增持久项为 T08 回收游标（`app_settings`，缺失即从头）。
- 各票回滚=还原对应文件并重建 core；无数据回滚。

### 剩余问题与下一票、下一命令

- 关联 R3 原票保持 `in_progress` 待用户门禁标 verified（本项目惯例），backlog `last_note` 已追加 R4 ID/证据路径。
- 下一阶段 Phase B：R4-T10 起；首个面向用户成果按 r4/README：两篇有分歧文献 + 一条批注 → 可回查报告与分层阅读。
- 下一命令：`python scripts/check-r4-integration.py --ticket R4-T10`。

## 2026-12-15 · R4 Phase B 闭环（T10–T15 + 首个端到端场景；§8.2 15/15；100+ 源规模）

### 任务与原始问题

- 让用户真正读进去、读懂：问题驱动的多文献综合、报告计划与逐主张绑定、分层交互文章、动态图表、自我解释与迁移、下一步接回原文。首批交付：两篇观点差异文献 + 一条个人批注 → 可回查报告，再从 20 扩到 100+ 源。

### 修改文件与设计决定

- **T10 检索**（`library_search.rs`、`library_search/lexical.rs`、`retrieval/lexical_index*`、`retrieval/owner_stats.rs`、`retrieval/topk.rs`、`LibraryIndex.tsx`）：owner 级统计与代次、范围去重 N/df、稳定 TopK 后批量取正文、index_state 降级；hybrid 仍读全域（残余风险）。
- **T11 画像**（`personalization/repo.rs`、`revoke.rs`、`memory.rs`、`workspace_backup.rs`、`Inspector.tsx`）：scope/epoch、幂等信号、依赖闭包与循环、撤销账本、恢复封印；无迁移（app_settings）。
- **T12 报告**（`reports/plan.rs`、`reports/coverage.rs`、`artifacts.rs`、`context_plan/studio.rs`、`studio_evidence.rs`、`research_reports/synthesis.rs`、`reports/Plan.tsx`、`StudioGenerationInputs.tsx`、`ContextCoverage.tsx`）：TaskBrief、逐源分批提证、矛盾先占位、大纲 digest 审核、三档预算、read/unread 对账、批注快照与发布重验。
- **T13 文章**（`articles/spec.rs`、`articles/export.rs`、`artifacts.rs`、`interactive.rs`、`articles/Reader.tsx`、`ArtifactEditor.tsx`、`VersionPassage.tsx`）：ArticleSpec/v1 校验、三档绑定、未知组件静态退化、CSP `default-src 'none'` 离线导出与打印、锚点回跳；报告计划确认接入编辑器。
- **T14 学习测量**（`learning/rubric.rs`、`state_v2.rs`、`policy.rs`、`objectives.rs`、`projection.rs`、`learning/Explain.tsx`、`LearningGoals.tsx`、`StudySession.tsx`）：题族/情境/解释点/可信时间；两次独立且跨族 ≥24h 才升级；错误使相关证据待复核。
- **T15 下一步**（`learning/next_action.rs`、`path.rs`、`projection.rs`、`review_queue.rs`、`learning/Resume.tsx`、`LearningPath.tsx`、`LearningJournal.tsx`）：统一选择器校验先修/可开/到期；排除 passed_not_due/deferred/skipped/prerequisite_unmet 并解释；延期取最近；接回原文。
- 集成者接线：`policy.cjs`（report-plans、article 五路由）、`types.ts`、`package.json` 注册 r4-10..15/scenario、App 挂载由各组件自带入口确认。

### 改动前 RED 反例

- 各票正式测试对修前核心先失败并留存（`verification/r4-10..15-20261215/RED-*`）；T10 反例：广泛命中读全部正文（4000/4001）、加一条笔记后退化为 scope_scan；T14 反例：`learning_policy_probe` 三种假升级；T13 反例：article 路由不存在（404）。

### 改动后 GREEN 与全量门禁

- 六份接入探针全部 exit 0（`verification/r4-integrated-20261215/phase-b-final/`），含 learning_policy 假升级清零。
- 场景套件 `tests/r4-scenario.test.mjs` 4/4：计划解释差异+命名批注；报告保计划/批注入请求/诚实覆盖/合法证据；文章三档一致+证据绑定；**102 源**（含 2 不可解析、1 篇 >50k）诚实覆盖。
- **§8.2 全量门禁 15/15 exit 0**（`test-output/pi/R4-phase-b/20261215-232759/`）：rust 574/0、guards 20/20、integration 661/661、desktop 28/28、baseline 11/11、release 18、ui complete/passed；其后测试增补 `npm run test:integration` 663/663、R4 全套 88/88。
- 性能：T10 4k 语料读取 10 行/24–31ms、10k 分档全过、100k 部分超提案（不默认启用）；T13 长修订 spec 39ms/export 47ms；T15 1000 节点 learning-path 954ms/continue 1063ms。
- 交叉修复：学习概览档位误伤、幂等 digest 行序敏感、报告证据标签 off-by-one（真实模型会误拒）、若干 UI 契约/时序。
- 回执：`verification/r4-integrated-20261215/PHASE-B-RECEIPT.md` 与各票目录。

### 已验证范围与 Not Run

- 已验证：临时库真实 HTTP、真实 Electron（各组件套件）、断网/无脚本导出、重启锚点、100+ 源计划/覆盖、账本与预算。
- Not Run：真实模型与费用、人工盲评、8 对真人延迟试验、安装包与 macOS/Linux、端到端 UI walkthrough 单测、T14 万事件投影 perf、T13 打印浏览器差异、T10 1M/RSS。

### 数据兼容/回滚

- 无 schema/bundle 变更（v53/v22）；T10 的 owner_stats 为可丢弃表；各票回滚=还原对应文件并重建。

### 剩余问题与下一票、下一命令

- 关联 R3 原票保持 in_progress 待用户门禁标 verified；backlog last_note 已追加 T10–T15 证据路径。
- 下一阶段 Phase C：R4-T16（阅读深度与个性化预览）起，依赖 T11/T13/T14 均已具备。
- 下一命令：`python scripts/check-r4-integration.py --ticket R4-T16`。

## 2026-12-15 · R4 Phase C 闭环（T16–T19；§8.2 15/15；个人理解与风格归因）

### 任务与原始问题

- 让助手越来越理解用户：按概念决定阅读深度并可反转、区分用户原作/AI 初稿/修改/纠错/临时要求、按体裁应用风格且可盲评、源变化后指出哪句话要改并保留手改。

### 修改文件与设计决定

- **T16**（`personalization/reader.rs`、`personalization.rs` 路由、`context_plan.rs` 估算、`articles/DepthSwitch.tsx`、`articles/Reader.tsx`、`VersionPassage.tsx`、`SelectionActions.tsx`、`LearningMemory.tsx`）：`reader.v1:<notebook>` 存 app_settings（无迁移）；预览/应用/重置/当前；深↔浅可逆、claims/evidence 字节不变；行为信号只入 ignored。
- **T17**（`personalization/{diff,authorship}.rs`、`artifacts.rs` 归因与意图、`note_revisions.rs`、`writing/Sources.tsx`、`ArtifactEditor.tsx`、`NoteDialog.tsx`）：五种 origin 逐段归因；AI 文本池 + 重叠降级；样本只存指针/哈希/统计；held-out 家族拒绝。
- **T18**（`personalization/style.rs`、`transformations.rs`、`artifacts.rs`、`RuleReview.tsx`、`ArtifactEditor.tsx`）：规则来自明确编辑意图与可信样本；按体裁独立；盲评 A/B 密封标签；claim gate + 保护集阻数字改动/丢限制；决定只记一条编辑信号。
- **T19**（`reports/{impact,merge}.rs`、`artifacts/reuse.rs`、`Changes.tsx`、`ArtifactLibrary.tsx`）：影响集（节/句/锚/未决/手改）；候选 diff 不动当前修订；接受只合并该节并重锚；checkpoint 续跑。
- 集成者：`api.rs` 合并 personalization 路由；`policy.cjs` 新增 15 条路径；`package.json` 注册 r4-16/17/18/19。

### 改动前 RED 反例

- 各票对修前核心先失败：T16 reader 路由 404；T17 归因 undefined、样本路由 404；T18 style 路由 404；T19 依赖投影无影响集、重生成只发布不给出评审 diff（§RED 日志见各票目录）。

### 改动后 GREEN 与全量门禁

- R4 全套 **107/107**；Rust `personalization::` 29、`reports::merge` 3；route-parity 全绿。
- **§8.2 全量 15/15 exit 0**（`test-output/pi/R4-phase-c/<stamp>/`）：rust 599/0、guards 20/20、integration 682/682、desktop 28/28、baseline 11/11、release 18、ui complete/passed。
- 六份探针全部 exit 0；性能：T16 200 次切换 1295 ms、T17 20 部归因 123–158 ms/外发 0。
- 回执：`verification/r4-integrated-20261215/PHASE-C-RECEIPT.md` 与各票目录。

### 已验证范围与 Not Run

- 已验证：临时库真实 HTTP、契约/字节一致性、重启与恢复、真实 Electron 门禁链（ui）、账本与零外联。
- Not Run：真实模型/费用、人工盲评、长期学习效果、安装包与 macOS/Linux、T17 规模缓存、T18 三臂基线、T19 100+5 与 checkpoint 清理。

### 数据兼容/回滚

- 无 schema/bundle 变更；全部 app_settings + 既有修订/证据行。回滚=还原对应文件并重建。

### 剩余问题与下一票、下一命令

- 关联 R3 原票保持 in_progress 待用户门禁标 verified；backlog last_note 已追加 T16–T19 证据路径。
- 下一阶段 Phase D：R4-T20、R4-T22，并回看 R4-T21（真人/长期项如实 Not Run）。
- 下一命令：`python scripts/check-r4-integration.py --ticket R4-T20`。

## 2026-12-16 · R4 Phase D 与全阶段收口（T20、T22；A–D 22 卡；最终 §8.2 15/15）

### 任务与原始问题

- 验证长期使用价值：低打扰建议与本地周回顾、单用户恢复与发布演练；并把 A–D 全阶段按 R3 唯一台账收口。

### 修改文件与设计决定

- **T20**（`personalization/nudge.rs`、`learning/projection.rs` 路由、`Suggestion.tsx`、`LearningJournal.tsx`、`JobNotifications.tsx`）：`nudge.v1:<notebook>`（app_settings，无迁移）；默认关闭；价值-打扰评分与净阈 25、同日 4h 安静、每会话 1/日 2 上限；持久忽略/延后（重启不复活）；本地周回顾零模型调用；计数与实际投递一致。
- **T22**（`workspace_backup.rs`、`store.rs` 窗口常量、`main.cjs`、`install-verification`/`large-workspace`/`restore-privacy`/`ui-recovery`/`r4-22`）：恢复演练 quick_check/schema 窗口/FK/计数/媒体/账本合并与隔离/封印/确定性 manifest；过旧或过新只读零写入；删除私密项不回 provider；可重放 `ON_RESTORE_DRILL_*`。
- 集成者：`policy.cjs` 为建议查询增加有界查询机制（day/tz/session 白名单+格式校验，非法组合拒绝）；注册 r4-20/22、restore-privacy 到 integration、ui-recovery 到 ui。

### 改动前 RED 反例

- T20：`GET /suggestions` 404、无持久忽略、无本地周回顾（`red-r4-20.log`）；T22：健康副本无法恢复（旧 unpack 拒绝 handoff 暂存）、旧/新副本不降级、FK 损坏返回 0、无 manifest（`RED` 日志）。

### 改动后 GREEN 与全量门禁

- R4 全套 **120/120**；T22 聚焦 31 通过/2 跳过；ui-recovery 3 PASS；route-parity 全绿。
- **最终全量门禁 15/15 exit 0**（`test-output/pi/R4-phase-d/20261216-033839/`）：rust 609/0、guards 20/20、integration 695/695、desktop 28/28、baseline 11/11、release 19、ui complete/passed；核心 `2134bafd…`。
- 六份探针全部 exit 0；d-eval：写作成本记录（34 字符草稿/67 字符修改/3 段归因，盲评 Not Run 有因）、恢复 manifest（schema 53/53、FK 0、计数一致、恢复 358 ms）、T21 评估器（真人 8 对 Not Run）。
- 回执：`verification/r4-integrated-20261215/PHASE-D-RECEIPT.md` 与各票目录。

### 已验证范围与 Not Run

- 已验证：临时库真实 HTTP、真实 Electron（含恢复演练入口）、备份/恢复/旧副本只读、媒体逐字节、账本合并、零外联周回顾。
- Not Run：真实模型/费用、人工盲评、真人 8 对延迟试验与跨月效果、安装包/签名与 macOS/Linux、1M 规模/RSS、Office 视觉渲染、桌面端到端 walkthrough 单测。

### 数据兼容/回滚

- 无 schema/bundle 变更（v53/v22）；全部 app_settings + 既有表。回滚=还原对应文件并重建。

### 剩余问题与下一票、下一命令

- R4 Phase A–D 共 22 卡全部实现并集成；关联 R3 原票保持 in_progress 待用户门禁标 verified。
- 外部授权项（真实模型、真人试验、安装包/签名、跨平台）维持 Not Run，授权后另开验收。
- 下一命令：`python scripts/check-r4-integration.py --ticket R4-T22` 复核收口。

## 2026-12-16 · R3-T18 收口（复审 19 条反例全转绿；六脚本 13/32 → 32/32）

### 任务与原始问题

- 按 2026-12-16 集成后复审继续个人学习助手：先建基线再修 P0/P1，覆盖学习判断、报告核实一致性、第二条引文、Electron 参数合同、文风盲评事务边界、三作品偏好闭环、阅读器 UI 与性能重测，并以两篇争议文献的验收主线收口。

### 改动前 RED 反例

- 六份复审脚本按 `PI_REVIEW_20261216.md#run` 运行全部 exit 1，逐字段复现 `observations.json`：**13/32**（`verification/gates-20261216/r3-t18-desktop/baseline/`）。
- 关键反例：错值 98765 在阅读器/导出丢警告；同句 [2] 打开第一篇；`reading-depth`/`article-export`/`style-rules` 三按钮被 policy 拒绝；盲评计量 0、cap 0 仍派发、撤回后仍发送、删本留盲评草稿；同题改写升级/转录件记迁移；三份桌面偏好无体裁、无规则；阅读器焦点留在按钮、暗色卡片 1.2:1、正文重复。

### 改动后 GREEN 与全量门禁

- 六份脚本 **32/32 exit 0**（`after/review-summary.txt`）：report-reading 7/7、style-boundaries 8/8、learning-context 4/4、reader-desktop 4/4、writing-editor 3/3、desktop-audit 6/6。
- 全量门禁 0 失败（`suites/`）：guards 20/20、desktop 29/29、integration **704/704**、ui 141 PASS/0 FAIL、rust workspace **615/0**、baseline 11/11、release 19 + 3 skip；build core/web/typecheck 与 fixtures 新鲜度 exit 0。
- 性能：3 轮交替（1 万/5 万/10 万）9/9 `marker_checks_passed`；`perf-guard --replay` 未改阈值 10k 87p/3w/0f、50k 88p/2w/0f、100k 94p/4w/0f（`perf/`）。
- 新增 7 份正式测试并注册 suite：learning-transfer 3、report-verification 1、style-boundaries 4、preference-loop 1、ui-second-citation、ui-reader-contract、r3-t18-mainline（验收主线真实 Electron 全链路）。

### 修改文件与设计决定

- Rust：`learning/rubric.rs`（情境=引用记录内容）、`learning/policy.rs`（不同情境才可晋级）、`grounded_reply/measurements.rs`（对象绑定+方向否定）、`artifacts/claim_gate.rs`（接入两项检查）、`articles/spec.rs`（`verificationStatus/Reason`）、`articles/export.rs`（导出待核实标记）、`personalization/style.rs`+**新增 `style_jobs.rs`**（盲评 job 记账）、`personalization/authorship.rs`、`usage_ledger/studio.rs`（接受 style_review）、`api.rs`（删本清 author/style）、`artifacts.rs`（preference 保存归档体裁）。
- Electron/UI：`policy.cjs`（三条有界查询路由+值域校验）、`articles/Reader.tsx`（组合键解析、独立视图、去重、语义色）、`articles/DepthSwitch.tsx`+`styles.css`（主题配对变量、主栏/历史 1fr:240px、工具栏换行）、`ArtifactEditor.tsx`（焦点进出）、`types.ts`/`job-status.ts`（blind_review 阶段声明）。
- 决定：核实状态只加投影字段不写回旧修订；情境身份只由蓝图内容派生（FNV-1a），来源 ID 仅追溯；盲评同步接口复用共享账本（真实 job+running step），响应契约不变；外部授权项维持 Not Run。

### 已验证范围与 Not Run

- 已验证：临时工作区 + 回环模拟服务 + 合成样本；真实 Electron 门禁链；确定性回归与字节/事务一致；三轮性能与门槛回放（同机 Debug）。
- Not Run：真实付费模型与账单、人工盲评、真人 8 对延迟与长期学习效果、安装包/签名与 macOS/Linux、真实复杂 PDF 解析性能与百万级/OCR/外部嵌入、Office 视觉与媒体解码全回归。

### 数据兼容/回滚

- 无 schema/bundle 变更（v53/v22）；`ArticleSpec` 只增可选字段；盲评 job 行只为账本记账，停用入口无残留依赖。回滚=按文件级还原本轮回执清单并重建 core/web。

### 回执与下一票

- 回执：`agent-handoff/verification/gates-20261216/r3-t18-desktop/RECEIPT.md`（机读 `gate-20261216-r3-t18.json`，含 30 源码摘要与 60 证据摘要）。
- R3-T18 → verified；I17 仍 open（同属 T19/T20，待全部 verified 再闭合）。
- 下一票 R3-T19；下一命令：`python scripts/check-r4-integration.py --ticket R3-T19`。

## 2026-12-16 · R3-T19 收口（下午复审 14 条反例全转绿；四份脚本 13/27 → 27/27）

### 任务与原始问题

- 承接 2026-12-16 下午复审，以 R3-T19 为下一票，按第 8 节先复现再修复，同时完成三条可独立验证的工作线与设计/可读性改造：主张与证据绑定、写作核实与单次授权、复习情境与日程一致、风格面板与分层讲解/首页/排版。

### 改动前 RED

- 基线（`verification/gates-20261216/r3-t19-desktop/baseline/`）：两项一致性检查 exit 0；断点为当前未提交工作树（worktree `e3314353…`，772 文件，非 HEAD `23b627f`）；core `a12bc98e…`、renderer 8 文件。上午六份脚本 32/32。
- 四份下午脚本逐字段复现：**13/27，14 条未满足** —— claim-context 4/10（latinLabel、contextSwitch、twoMetrics 误拒、negated、englishPaper、sameUnit）、writing-integrity 4/7（bothWrong 双错入库、withdrawLate 晚撤销仍发布、unlink 解绑后仍派发第二次）、study-and-calendar 4/7（去掉句号/多引一句计迁移、跳过不进入 ICS）、style-panel 1/3（复选框 722.67px、说明越出面板、提示重叠 7px）。
- 各线 Rust/Node RED 留档：`claims/red.txt`、`study/red-rust.txt`+`red-node.txt`、`writing/red.txt`。

### 改动后 GREEN

- 四份下午脚本 **27/27 exit 0**（`verify/`）：claim-context 10/10、writing-integrity 7/7、study-and-calendar 7/7、style-panel 3/3；上午六份 **32/32** 保持。
- 正式测试：新增 `tests/ui-style-panel.mjs`（8 步真实 Electron：16px 复选框与相邻标签、0 调用前门控、授权跨体裁/小节/轮次重置、加载/失败/重试、两稿平权与「更喜欢」，窄窗/深色/200%、恢复未决对比、焦点归还、首用入口）与 `tests/ui-reading-layers.mjs`（三层导出文本不同、claims/evidence/限制一致、切层 0 模型调用、旧修订诚实空态、首页顺序、17px/1.8/38 字）；追加 R3-T18(e)/(j)-(m)、review-queue 导出/作用域/DST、desktop 导出 `scope` 策略用例；两个新 UI 脚本已注册进 `package.json` `test:ui`。
- 全量门禁第二次完整运行 **15/15 exit 0**（`gate-logs-pass/`）：rust 39 套 634 通过/0 失败/2 ignored；guards 20/20；integration 714/714；desktop 30/30；baseline 11/11；release 19 通过/3 skipped；ui exit 0（149 PASS）。
- 第一次完整运行 13/15（`gate-logs-attempt1-failed/`，保留失败历史）：integration 1 = `tests/r4-12.test.mjs` R4-T12(a) 未按契约 `clipped` 分支（报告提示新增分层格式说明 +792 字节后，quick 档同一夹具把第 3 块以 `clipped:true` 有界摘录送出，预算 within_budget）；ui 1 = `ui-style-panel` 两处测试读取竞态（勾选后立即读 `isEnabled`、深色对比度测在 150ms 颜色过渡中）与焦点依赖双 rAF 的产品脆弱点。已按契约修测试（clipped 分支仍断言 excerpt_hash/计数/来源不全读/真实连续 ≥120 字摘录；`settles()` 有界轮询；reduced-motion 关闭过渡）并把首用入口焦点改为提交后 state effect。
- 性能（`perf/`，独占机器，原始样本 18 份）：当前 core `809586d6…` 与修前基线 `a12bc98e…` 同机同 debug 构建模式交错 3 轮（1 万/5 万/10 万），**18/18 marker_checks_passed**，保留所有慢轮。10 万 current：导入 52.6–54.0s、首次可用 3.26–3.50s、索引就绪 44.0–46.4s、热精确 P50 157.7–172.0ms、高频全库 P50 2054–2180ms、限定高频 P50 347–400ms；与修前基线差异在噪声内。`perf-guard --replay` 6 组 exit 1（历史文档包线；current 10k 79p/6w/5f、50k 77/5/8、100k 78/8/12；baseline 79/6/5、77/7/6、77/10/11，两侧一致），如实记录，不作回退归因。

### 修改文件与设计决定

- Rust：`artifacts/claim_gate.rs`+`grounded_reply/measurements.rs`（对象/条件/轮次/拉丁标签/英文 `value for Object` 绑定、方向谓词绑定指标主语、显著性极性同主体、无锚点多候选返回「已找到相关原文，待确认」，状态仍为 supported/needs_review）；`learning/{rubric,policy,state_v2,next_action,review_queue,objectives,projection}.rs`（`RUBRIC_VERSION=2` 情境=任务条件令牌，引文摘要仅追溯；`review_actions.objective_revision` 幂等加列，skip/defer 按目标版本作用域，旧动作 `override_stale`；导出默认 `scope=due` 排除跳过、`?scope=all` 全量，UID/UTC 稳定）；`personalization/style_review.rs`（两稿分别门控并对齐不可变原稿，`review_scope_digest` 覆盖正文/证据/来源可解析/授权，派发前与发布事务内再校验，`BlindReview.consent`，409 不保存且不回退已发计量）；`articles/spec.rs`+`export.rs`（只读归一化 `sections[].layers`，分层渲染不改事实/限制/证据）；`artifacts.rs`（`ArtifactSection.layers: Option<Value>` 存于既有 `sections_json`；同一次调用文末 ```json 块由 `split_layers_json` 剥离后解析 Markdown）、`artifacts/editing.rs`（改节即清过时 layers）、`reuse.rs`/`authorship.rs`/`reports/merge.rs` 补 `layers: None`。
- Electron/UI：`writing/RuleReview.tsx`+`writing/rule-review.css`（授权可见与单次重置、首用引导、计划/限额/封存、过期响应防护、加载/失败/重试、恢复未决对比、「更喜欢 A/B」、两稿等宽/窄屏 tab）；`styles.css`（全宽仅文本输入）；`ArtifactEditor.tsx`（aria-expanded、焦点归还、首用入口焦点改 state effect、provider/revision 传参）；`articles/{Reader,DepthSwitch}.tsx`+`reading.css`（三层解释块、稳定版式、技术信息后置）；`App.tsx`+`WorkspaceHome.tsx`（继续阅读/待确认/近期成果优先，模板默认收起）；`LearningJournal.tsx`（「导出待复习」+「导出全部日程」）；`electron/policy.cjs`（`QUERY_ROUTES` 增 `/review-queue/export` 的 `scope∈{due,all}`）。
- 决定：不新增迁移号，schema 保持 v53、bundle 保持 v22；`POLICY_VERSION=1`、`STATE_MODEL_VERSION=2` 保持；报告提示新增分层格式说明使 quick 档 8 源夹具把第 3 块以 clipped 摘录送出（预算规则未改，测试按契约分支）；F11 规则改前/改后原句因 `style-rules` 未暴露而只显示真实信号与时间，未编造。

### 已验证范围与 Not Run

- 已验证：临时库 + 回环模拟 provider + 合成样本；真实 Electron（面板、阅读器、学习日志、主路径）；确定性回归与字节/事务一致；同机交错性能 18 轮。
- Not Run：真实付费模型与账单、人工盲评、真人 8 对延迟与 D0/D1/D7/D30 长期效果、安装包/签名与 macOS/Linux、真实复杂 PDF/OCR 性能与百万级、Office 视觉与媒体解码、复习政策阈值的人工教学有效性、规则改前/改后原句字段。

### 数据兼容/回滚

- 无 schema/bundle 迁移；`review_actions.objective_revision` 可空列幂等 ALTER，旧行按修订时间戳回退；旧盲评无 `consent`、旧修订无 `layers` 均可读并显示诚实空态。回滚=按回执 `source_sha256` 清单还原文件并重建 core/web。

### 回执与下一票

- 回执：`agent-handoff/verification/gates-20261216/r3-t19-desktop/RECEIPT.md`（机读 `gate-20261216-r3-t19.json`，含 39 份源码摘要、187 份证据摘要、19 条命令）。
- R3-T19 → verified；I17 仍 open（同属 T18/T19/T20，待 T20 verified 才闭合）。
- 下一票 R3-T20；下一命令：`python scripts/check-r4-integration.py --ticket R3-T20`。

## 2026-12-16 · R3-T19 独立审计返工（F11 真实改前/改后与排除/撤销；F14 版本历史默认收起；H1–H10 复审）

### 审计指出的缺口与修正

- **F11（P1，H6）**：此前规则只显示作品数/信号数/ID，无改前/改后句与「排除这条依据 / 撤销偏好」。现 `IntentRecord` 增加可选 `artifact_id`/`base_revision_id`（小节 PATCH 通过 `record_intent` 写入基修订；`POST /edit-signals` 也接受这两个有界 id），信号仍只存指针与意图，不存正文。`GET style-rules` 每条规则新增 `evidence[]`（≤5 支持 + ≤3 反例：`signal_id,intent,work_id,work_title,at_ms,revision_id,base_revision_id,block_id,section_heading,before,after,source`）；`before/after` 在读时从两次 `artifact_revisions.sections_json` 小节正文做句子级差异（`source:"artifact_revision"`），无修订指针则为 `null` 且 `source:"declared"`（不编造）。`POST /notebooks/{id}/edit-signals/{signal_id}/exclude` 幂等记录 `AuthorDoc.excluded_signals`（未知/跨本 404），`derive_rules` 跳过被排除信号；`effective_state` 要求接受决定仍满足 `support_families ≥ 3` 且不被更新拒绝覆盖，故排除依据自动退出 `active` 与生成计划。撤销偏好走既有 `style-rules/{rule_id}/decision {decision:'reject'}`。策略白名单只新增该精确 POST 路由。
- **F14（P2，H8）**：`ArtifactEditor` 的 `.artifact-history` 改为默认收起的「版本历史（N）」按钮（`.artifact-history-toggle`，`aria-expanded`/`aria-controls`，隐藏列表 `#artifact-version-history`）；主栏 475→667px、历史 48px，展开恢复 240px/475px，200% 缩放无溢出；`tests/ui-artifact-history.mjs` 追加折叠/展开断言，`ui-artifact-continue.mjs`、`r3-t18-mainline.mjs`、`ui-smoke.mjs` 先展开再选版本。
- **H1–H10 复审**：新增 `design-panel/heuristics-after.md`，逐项给出修前/修后分数与可复核证据（18/40 → 36/40，H4/H6/H7/H8 保留余量），F1–F16 全部列出处置；明确标注为实现方同量表复审、非第二次独立评审、无真人访谈。
- **证据口径更正**：`baseline/untracked.txt` 改为 `git status --porcelain -uall` 逐文件清单 80 个（apps 12 / crates 33 / tests 35，与复审一致；原为目录折叠 61 条）；WORKLOG 证据数 186 → 187；回执把 Impeccable CDP 面板检出 1→0（整窗 69→65/60）与 UI 专项人工分析口径的 4 处分开记。

### 新增/修改测试

- `r3-t18-preference-loop.test.mjs` 追加 R3-T18(n)（真实小节编辑产生改前/改后；排除依据 support 3→2 且退出计划；排除幂等；未知信号 404；跨本拒绝；声明信号 null/declared；decision reject → rejected）。
- `tests/ui-style-panel.mjs` 追加第 9 步（依据显示真实改前/改后与出处、排除依据更新状态、撤销偏好、blocked/rejected 中文状态）；仍保持原 8 步。
- `tests/ui-artifact-history.mjs` 追加默认收起/展开断言；`tests/ui-artifact-continue.mjs`、`tests/r3-t18-mainline.mjs`、`tests/ui-smoke.mjs` 适配展开历史；`tests/desktop.test.mjs` 追加 edit-signals exclude 与 review-queue export scope 两条策略用例。

### 返工后验证

- Rust personalization 单测 41 通过；Node `r3-t18-preference-loop`、`r3-t18-style-boundaries`、`r4-17/18/19` 28 项通过；`ui-style-panel` 9 步、`ui-artifact-history`、`ui-artifact-continue`、`ui-reader-contract`、`r3-t18-mainline`、`ui-smoke`（42 PASS；首次运行一次窗口 resize 超时，重跑通过）全部 exit 0。
- 四份下午脚本 27/27（10/10、7/7、7/7、3/3）；上午六份 32/32。
- 最终全量门禁（`gate-logs-pass-rework/`）**15/15 exit 0**：rust 637 通过/0 失败/2 ignored、guards 20/20、integration 715/715、desktop 31/31、baseline 11/11、release 19 通过/3 skipped、ui 150 PASS；core `0bd8c96a…`。
- 性能数据与修前基线交错对照结论不变（18/18 marker_checks_passed；F11/F14 不改检索/索引路径）。

### 回执与下一票

- 回执更新：`agent-handoff/verification/gates-20261216/r3-t19-desktop/RECEIPT.md`、`gate-20261216-r3-t19.json`（46 源码摘要、239 证据摘要、19 命令）。
- 下一票仍为 R3-T20；下一命令：`python scripts/check-r4-integration.py --ticket R3-T20`。
