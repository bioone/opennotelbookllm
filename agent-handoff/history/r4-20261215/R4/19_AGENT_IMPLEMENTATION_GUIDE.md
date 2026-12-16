# 19　交给 Pi Agent 或 Codex 的操作手册

## 可复制的第一条指令

> 请在当前项目根目录继续个人本地桌面版。评审包解压在仓外，用 REVIEW 指向含 00 和 19 的目录。先读项目 AGENTS.md、AGENT_START_HERE.md、agent-handoff/STATE.json 的 checkpoint、最近 WORKLOG、PI_AGENT_GUIDE 第 8 节和本包 01、18、21，核对实际 HEAD、脏文件和二进制。若仍为这次快照，接续 R3-T17，在原票下先处理 R4-T01。读取 development_backlog.json 指定 ID 和 r3_crosswalk.json 的原验收条件。复现正常发音、入队前撤销、首句在途撤销的不同结果。先把正确行为写成正式失败回归，记录调用次数、发布前数据和退出码，再做最小修改。不得修改其他人的未提交成果、覆盖历史回执或新增第二套活动队列。按本手册的模块所有权合入，检查重启、取消、计量与 UI，逐条记录全量门禁和未测边界。若仓库已更新，按最新断点和仍可复现的问题选择原票，不能重开已修复旧问题。仅使用临时数据与本地模拟服务，真实付费、外发私人材料和发布安装另行确认。不要因为某项平台条件缺失而停止其余本地验证。

这段指令用于后续开发。**本轮交付只做评审、独立实验与方案。** 所有路径相对解压后的项目根或 REVIEW。ZIP 没有 .git 时记录 ZIP SHA、生产文件摘要和构建输出摘要，不生成虚假的 Git 历史。

## 第一次复现

以下为 Bash。Windows 原生门禁与回执脚本直接采用原仓 `agent-handoff/PI_AGENT_GUIDE.md` 第 8.2 节。REVIEW 使用绝对路径。评审包验证脚本所需 Python 不进入生产运行时。

~~~bash
python scripts/check-handoff-consistency.py
python scripts/check-handoff-consistency.py --self-test
cargo build --locked -p open-notebook-core
node --input-type=module -e "import './tests/fixtures.mjs'"
npm run build:web
node "$REVIEW/verification/report-podcast-probes.mjs" --enforce
node --test --test-concurrency=1 tests/podcast-segments.test.mjs tests/podcast.test.mjs
~~~

如依赖尚未安装，按锁文件装依赖并核对 Electron 二进制。第一个诊断**还含报告检查**，只改播客后整份仍可能红，必须查看 proposedChecks。单独把播客条件注册进正式测试，不能只改诊断退出码。`probe.py`、`learning_policy_probe.py` 退出 0 仅表示采集成功。`import_identity_probe.mjs`、`comparison_gc_probe.mjs` 用 `--strict`；`workspace-probes.mjs` 用 `--enforce`。均先看脚本头和 21。复测用当前代码，不借用本包结果文件。

**T01 的先后次序。** 先用固定 barrier 在第一句到达本机 mock 后暂停，解绑并确认成功，放行第一句。读取节目详情前独立查临时库；旧路径一次 GET 会改变呈现。断言解绑后新增远端请求=0，未发布受撤销影响的音轨和时间线，已发生请求的费用仍留账。加正常三句、解绑前 409、同一资料解绑再重新关联、编辑台词、取消、重启、最后一包延迟和重复点击。仅在入口增加一次检查无法通过。

## 并行施工与冲突处理

一个短迭代只选一个纵向主题，表中多个组是文件责任边界，不要求常驻九个 Agent。单人可依次扮演。先签数据契约、样例与错误码，再按本章与 [任务卡](22_TASK_CARDS.md) 分工。任务卡的 existing_files 表示触点，不构成所有权。

|组|任务|独占实现|交给集成者的公共输入|
|---|---|---|---|
|I 集成与持久化|08、22|store.rs、store/schema_*、lib.rs、transfer、workspace_backup、portable_copy，所有共享入口|schema 与 bundle 编号、恢复矩阵、版本根与删除图|
|R 运行时|01、07|podcast、jobs、job_steps、usage_ledger、providers、research_reports/runtime.rs、studio_jobs|VoiceLease、DispatchKey、用量与取消事件|
|E 证据与研究|02、19|source_imports、insights、evidence、research_reports 的快照/发布/比较、reports/impact 与 merge|EvidencePack、RetentionRoot、ImpactSet|
|C 内容|03、12|artifacts.rs、artifacts/claim_gate、grounded_reply、research_reports/synthesis、reports/plan 与 coverage、ArtifactEditor|ClaimCheck、TaskBrief、报告计划和差异确认|
|P 画像与阅读|04、11、16、20|memory、personalization 除 authorship/diff/style、notebook_chat、ask、LearningMemory、建议组件|MemoryLease、ProfileView、ReaderPlan、发送前预览|
|L 学习|05、14、15|quizzes、learning、QuizStudio、LearningGoals、LearningJournal、LearningPath|Observation、LearnState、NextAction|
|V 展示|06、13|data_tables/analysis、interactive、articles、AnalysisPanel、InteractivePreview、前端 articles 阅读器|Series、ArticleSpec、受限离线包|
|S 性能|09、10|retrieval、retrieval_perf、library_search、index_rebuild、lexical-bench|SearchTrace、查询计划、确定性排序与基准|
|W 写作|17、18|personalization/authorship、diff、style、writing 组件、note_revisions 的归因适配|AuthoredSpan、StylePlan、编辑事件|
|Q 独立验证|21 及所有验收|冻结测试资料、原答案、评估脚本、测试夹具与回执审计|反例、盲评、结果与 Not Run 记录|

I 独占 `api.rs`、`apps/desktop/electron/policy.cjs`、主进程与 preload、`App.tsx`、`api.ts`、`types.ts`、`package.json`、路由注册、迁移链、`STATE.json` 和台账。`context_plan.rs` 与 `studio_evidence.rs` 的公共方法由 I 对齐，P/C 给独立函数和测试。`SourceImports` 的计时事件由 S 给出、E 接入；`ArtifactEditor` 的写作与文章组件由 W/V 交给 C；P 的深度控件由 V 接，日志入口由 L 接。任何组不能顺手改另一组共享文件。合并冲突先停止冲突文件，固定 schema、类型、样本与失败语义，I 逐一合入并重跑相交回归，不能整文件覆盖。

**集成顺序。** Q 冻结反例，I 确认路由与迁移分配；E/R/P/L/V/C 各跑基线，优先修错误派发和错误事实。合入时依次接类型和迁移、领域服务、调度与计量、路由和 IPC、React、测试与回执。每一层有小步回退，避免先一次性搬走所有大文件。A 期新增测试先落原票。B/C 期的新增能力若要独立启用 R4，先在唯一权威目录设计 id_alias、原 ID 与状态镜像，修改一致性门禁和冲突自测，使其支持一次显式切换；旧入口只读归档，切换与校验同时提交。未完成切换前始终让 R3 维持唯一活动队列。

## 交付与回退

1. 每项先记命令、时间、平台、输入、源码/二进制 SHA、权限和真实调用范围。真实 UI 需要从可见入口点击并重开，不能用 HTTP 成功代替。对日志诊断只保留合成标记，避免个人资料、令牌和真实正文。
2. 原手册 14 步逐项报告。handoff、自测、构建、Rust 全量、重新构建、fresh、类型、前端构建、guards、integration、desktop、baseline、release、ui。`npm run test:ui` 是短路串行链，失败后需独立补跑其余项，保留最初失败。性能用隔离负载，真实模型和安装物各自签收。
3. 先对账版本、旧原文与手改、缓存、取消后发布、未知计费、离线复开。关功能标志即能停止新流程；涉及授权错误时回退必须保持拒读。数据损坏风险先保全工作区，恢复到独立目录，禁止手工降低 schema_meta。
4. 唯一台账写入票号、修前反例、实现决定、正负回归、总退出码与未跑条件、回滚、下一票和命令。历史 verified 不等于新增路径已验收。缺少验收条件的结果保留 in_progress，不在包内维护第二份进度。

**单票最小反馈模板**　「用户现在能完成的操作」一段，随后放表格，字段为输入版本、入口、预期、实际、证据、未覆盖、回退。最后给一个仍会失败的边界和下一条命令。对照 [验收计划](evaluation_plan.json) 与 [原票映射](r3_crosswalk.json)。
