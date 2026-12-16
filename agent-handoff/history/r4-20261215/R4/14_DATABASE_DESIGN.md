# 14　不破坏旧资料的 SQLite 增量方案

## 本轮实际看到了什么

在**新建的临时工作区**启动 Core，另开只读连接，从 `sqlite_schema` 和 `schema_meta` 提取 [实际表结构](evidence/schema_v53.json)。应用 schema 版本 53，目录计数 98 张表（97 张非 sqlite_ 开头）、181 个索引（含自动索引）、21 个触发器。**单本 JSON 上限 v22 与数据库版本独立**。`store.rs:13–50` 启用 WAL、外键和 FULL 同步，再进迁移事务。`store/schema_v51.rs … schema_v53.rs` 是近期拆分方向。连接参数必须逐连接核实，不能只在一个连接上设置。

现有来源库用 notebook_sources 表达归属，source_versions 保留时间点，chunks 只是当前检索单元。笔记用 note_revisions，作品用 artifact_revisions 与 artifact_evidence。learning_objectives、objective_evidence、quiz_attempts、quiz_attempt_help 提供题级证据，app_settings 还存按本 JSON。优先沿用旧身份，不再造论文、笔记、任务和题库主表。`verification/observe_db.mjs` 可复算新库结构。

## 建议合同和最小存量

[SQL 草案](contracts/pla_proposal.sql)只有增量表和索引，无 schema_meta 写入，不能直接投产。 [profile.json](examples/profile.json) 是一位假设研究者在本 b1 的 UI 视图，[memory.json](examples/memory.json) 是其中一条规则。读取必须重新校验授权，不能把整份视图作为 prompt。[用户投影](user_profile_schema.json) 和 [单条记忆](memory_schema.json) 使用 JSON Schema 2020-12。

|表|主键、用途和约束|落地批次|
|---|---|---|
|pla_scope|本 ID 唯一，local 仅本人显式全局声明。读、写、远端权限分开，epoch 单调|T11|
|pla_signal|scope + event_key 幂等，actor 和功能分类，最小化特征与保留期，禁止存逐键轨迹|T11、17|
|pla_memory|逻辑槽位唯一活跃版本；修改使旧记录 superseded，新行指向旧行，手工激活也需批准时刻|T11|
|pla_basis|同一本内一条规则可依赖多个来源，组合外键阻止跨本误绑|T11|
|pla_dep|对象版本指向父对象版本，反向索引用于清理和差异分析；引用的是不可重用 UUID|T11、19|
|pla_revoked|不可逆动作的最小标记，禁含原文、明文槽名、可猜哈希；与旧备份合并|T11|
|pla_attempt_observation|题族、情境、帮助、回答、评判分离，目标修订与尝试幂等；时间未知可空|T14|
|pla_claim、pla_anchor|本版正文块、主张归属与多证据关系，来源版本加保留约束|T12|
|pla_article|每个成果版本单一布局，生成器版本和输入戳固定，回退可复读|T13|
|pla_nudge|本、规则、对象、版本四元去重。未获授权不创建|T20|

**方向**为笔记本持有作用域，作用域持有信号和记忆，basis 连接同域二者。作品修订持有文章和主张，主张有多个锚点。`pla_dep` 中 `object → parent` 表示依赖，查失效时从 parent 向 object 走。对跨本授权，只在来源本留可撤销依赖，消费本保存带授权代次的引用；普通复制不复制隐私值。边上不存显示标题。去重集合包含类型、ID、修订三者。GC 根必须覆盖 `comparison_saved` 等旧对象，不能只加新表外键。

### 提案的限制，实施时逐一补齐

- 11 张表是按能力逐批启用的上界。早期修复不等新增架构。任务预算、来源派生摘要、持久统计等归现有领域迁移，未完整包含在本 SQL 中。SQL 内的 `json_valid` 只验证语法。具体值域、权限与跨表时点要靠 Rust 领域校验。
- `pla_anchor.version_id RESTRICT` 是保守的保留边界。用户彻底删除时先列出影响，清理或脱敏依赖并撤销索引，再删锚、版本和文件，不能让外键永久阻止删除或让 cascade 静默损坏历史。旧比较需要独立 GC 根，见 12 的复现。
- 多态边和字符串 attempt_id 不能由普通外键完全校验。写前检查同本题目、提交状态、目标修订和题族。跨域 supersedes、循环、无证据 active、时序倒置、已撤销 UUID、缺父对象或来源不匹配都应拒绝。删除信号之前先使失去依据的 active 失效。直接级联删除孤立边不会自动修复其派生值。
- `pla_article.spec_json` 是布局投影，若同时复制 claims 或 evidence，发布时按 canonical serialization 与权威行核对摘要，冲突拒绝。历史固定版不静默重算。`ProfileView` 的 memory 仅为授权范围内当前记录，excluded 仅带理由与本地 ID；模型接收的是更小的已编译结果。
- 时间业务统一 UTC 毫秒，展示按本地日历。旧 ISO 无可靠时区或解析失败时标未知，不写 0。不同作用域同时使用须冻结 epoch 向量。epoch 以工作区世代限定，防止恢复快照后重复旧数字。

## 事务和恢复

**用户更正。** IMMEDIATE 短事务，校验 scope 与 expected_epoch，读出逻辑槽，旧活跃项改 superseded，写新值与信号、附来源，校验有依据，再将 epoch 递增，标依赖缓存失效。冲突返回 409、原文不覆盖。用户关闭后仍可手工删。写作样本的派生特征要与原文删除同一事务失效。

**报告修订。** 计算发生在事务外。提交时复核 artifact.current_revision、材料与个人化授权、产物指纹，写修订与块、主张、锚点、依赖和任务结果，最后交换当前指针。取消或换版则旧版保持不变。文件先落临时区并校验哈希，崩溃重启清理未引用文件。删除或恢复严禁仅复制运行中的主 .sqlite3 文件。

**从 v53 升级。** 集成前读代码常量和现行迁移，若仍为 v53 则下一可分配号是 54。不要多个分支预占同一编号。先用受支持备份路径生成可验证副本，核对可用空间和大文件；在独立目录演练恢复。逐批建表、索引、启动范围、门禁、文档同时更新。只迁移能证明的归属。旧 memory.v1 的派生记录缺修订则 stale，显式手输保留原值和开关供用户审阅，新跨本、外发和行为学习权限保持关闭。旧 supported 不转 checked，旧阅读记录不推断掌握。对比新旧读取结果，迁移成功后切到单写；删除同时清除旧 JSON 与缓存，防止回流。

**兼容性。** 保留原生 v1–v22 的原有读取能力，不在 v22 内偷放新私有字段。内容副本默认剥离个人数据并报告省略，完整迁移另行预览。若需要无损携带扩展，明确升级 bundle，与旧端协商或拒绝。备份含旧隐私时标明时间点、控制访问，恢复到隔离位置，合并更新的删除账本后方可启用。无法合并时默认暂停。应用降级使用升级前的独立库，并重新应用撤销；不能直接降版本数。跨版本新写的未同步工作须先单独导出或保留目录。

**已跑和待跑。** `verification/test_ddl.py` 在 Python SQLite 中重建新库的 97 份建表语句后叠加 11 张提案表，验证未批准激活、重复槽位、跨本绑定和未答计错四个反例，另验删本隔离、墓碑保留、foreign_key_check。未重放原索引、触发器、真实旧数据、生产迁移或恢复，不能把本项当作兼容性证明。正式矩阵要含旧库空/满、破损 JSON、低磁盘、升级中断、重复打开、v22 双模式、副本恢复、GC 与正在派发的旧任务。
