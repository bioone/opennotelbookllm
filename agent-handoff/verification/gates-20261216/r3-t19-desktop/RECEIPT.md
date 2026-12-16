# R3-T19 回执 · 2026-12-16 下午复审收口（含独立审计返工：F11 / F14 / H1–H10 复审）

回执：`gate-20261216-r3-t19.json`（机读，含 46 份源码/契约摘要、239 份证据摘要、19 条命令记录）
断点：HEAD `23b627f` + 未提交工作树（基线 worktree `e3314353…`，772 文件）；core `0bd8c96addde2506…`；schema v53 / bundle v22
环境：Windows-11-10.0.26300 AMD64，node v26.13.1，Python 3.14.10，rustc/cargo 1.100.1，Electron 45.6.1；仅回环模拟 provider，无真实模型、无外网

## 1. 用户现在可以完成的新动作

- 报告里的数值/方向/显著性会和它所引用的那句原文按同一对象、同一条件、同一指标、同一轮次核对；中英混写（设备 A/B、Model A/B）不再互相借数；只答对的那个指标不再被另一个指标的反向词误拦；候选不唯一时显示「已找到相关原文，待确认」而不是硬判支持。
- 复习情境由任务条件决定：同一事实只改标点、多引一句或换引用边界只记巩固，不再算迁移或晋级；真正新增条件（甲站→丙站、干燥→真空）仍可跨日晋级。
- 今日计划、复习队列与 ICS 导出对「本轮跳过」给出一致答案：默认「导出待复习」排除本轮已跳过项，另有「导出全部日程」；UID 稳定、重复导出字节一致、重启与时区/DST 不重复。跳过与延期只作用于记录时的目标版本，改写目标后开启新一轮（旧动作标 `override_stale`）。
- 文风盲评：两稿分别对齐不可变原稿与引用证据，两稿同时写错/丢限定不再能进入评价；单次授权按体裁/小节/轮次重置并显示发送范围、规则数、示范数、模型连接与预计 2 次调用；材料解绑后第二次派发为 0；示范在第二稿在途撤回或正文被编辑时返回 409、不保存评审但保留已发计量。
- 风格面板每条规则可展开「依据与改动」：显示**真实改前句 / 改后句**（来自该作品两次真实修订的句子级差异，读时计算，信号本身仍只存指针与意图）与出处（作品、小节、时间）；只有声明没有文本的依据如实标注「声明的偏好，未附改前/改后句」，不编造；可**排除这条依据**（支持数下降、规则退回待确认/证据收集中并退出本次生成计划）或**撤销偏好**（已启用规则退回已拒绝）；规则状态——已启用/待确认/证据收集中/被反例阻止/已拒绝——都有中文原因。
- 编辑器**版本历史默认收起**为「版本历史（N）」按钮（`aria-expanded`，键盘可操作）；折叠时主栏由 475px 增至 667px，历史条 48px；展开恢复 240px/475px，版本切换只读行为不变；200% 缩放无溢出。
- 阅读页：同一份报告有真正的速读/精读/深读三层解释（结论+条件+出处；条件对照+因果+可回原句；机制+反例+改一假设+自解问题），切层不重复调用模型；事实、限定、证据版本在层间完全一致，旧修订没有分层时诚实留空。工作区优先显示继续阅读/待确认结论/近期成果，九种模板默认收起。

## 2. 改动前 RED（`baseline/`）

| 脚本 | 修前 | 未满足断言 |
|---|---:|---|
| claim-context | 4/10 | latinLabel、contextSwitch、twoMetrics、negated、englishPaper、sameUnit |
| writing-integrity | 4/7 | both_drafts_must_match_original、late_withdrawal_not_published、unlink_prevents_next_call |
| study-and-calendar | 4/7 | punctuation_not_transfer、extended_quote_not_transfer、calendar_uses_same_skip |
| style-panel | 1/3 | visible_permission_label、informative_copy_without_overlap |

合计 13/27，14 条未满足，与 `PI_REVIEW_20261216_PM.md` 第 2 节逐项一致。上午六份脚本修前 32/32。各线另有 Rust/Node RED 记录：`claims/red.txt`、`study/red-rust.txt`、`study/red-node.txt`、`writing/red.txt`、`f11/red.txt`、`f14/`（F14 修前 `ui-artifact-history` exit 1）。
基线未跟踪文件：`baseline/untracked.txt` 现为逐文件清单 80 个（apps 12、crates 33、tests 35，`git status --porcelain -uall`，与复审口径一致；本回复审新增的 5 个文件不在基线清单内）。

## 3. 改动后 GREEN（`verify/`、`perf/`、`claims/`、`study/`、`writing/`、`design-panel/`、`design-read/`、`f11/`、`f14/`）

- 四份下午脚本：**27/27**（claim-context 10/10、writing-integrity 7/7、study-and-calendar 7/7、style-panel 3/3）。
- 六份上午脚本：**32/32**（report-reading 7/7、style-boundaries 8/8、learning-context 4/4、reader-desktop 4/4、writing-editor 3/3、desktop-audit 6/6）。
- 新增正式测试（全部注册进套件）：`tests/ui-style-panel.mjs`（**9 步**：原 8 步 + 第 9 步真实改前/改后与排除/撤销/已拒绝状态）、`tests/ui-reading-layers.mjs`、`r3-t18-report-verification.test.mjs` R3-T18(e)、`r3-t18-learning-transfer.test.mjs` 与 `review-queue.test.mjs` 新用例、`r3-t18-style-boundaries.test.mjs` R3-T18(j)-(m)、`r3-t18-preference-loop.test.mjs` R3-T18(n)（F11 证据/排除/撤销）、`tests/desktop.test.mjs` 2 条策略用例（导出 scope、edit-signals exclude）、`tests/ui-artifact-history.mjs` 追加版本历史默认收起/展开断言。
- Rust 单测：grounded_reply 18、claim_gate 9、learning 44、personalization **41**，全部通过。
- Impeccable（本机 CLI，真实 Electron CDP，`design-panel/impeccable-before-after.json`）：风格面板 CDP 检出的面板内问题 **1→0**（修前仅 1 条 `tiny-text` 11px；整窗 69 条多为背景元素，修后 65/60 条仍属面板外）；源码扫描 0→0。UI 专项评审自身在面板目标范围列出的 4 处（3 处 11px + 1 处 4.11:1 对比度）均已消除；该 4 条为人工分析口径，与 Impeccable 检测数分开记。阅读器 77→61、工作区 71→63（背景为主），阅读器小控件 8→0、低对比 0→0、无溢出。
- **H1–H10 同量表复审 18/40 → 36/40**，逐项证据与 F1–F16 处置见 `design-panel/heuristics-after.md`（H4/H6/H7/H8 各留 1 分余量；明确标注这是实现方按同一量表的复审，不是第二次独立双 Agent 评审，也无真人访谈）。

## 4. 关键设计决定

- **主张绑定**：对象/条件/轮次/拉丁标签/英文 `value for Object` 都成为绑定锚点；方向谓词绑定到自己的指标主语；显著性（显著/不显著）按同一比较主体核对；只有显式锚点才参与绑定，省略主语且多候选时降级为「已找到相关原文，待确认」。状态字符串保持 supported/needs_review，不改下游投影契约。
- **情境身份**（`rubric::RUBRIC_VERSION = 2`）：`context` 改为任务条件令牌（条件、实体、轮次、时点、数值+单位）的稳定键，取自题干、选项、说明/要点与提示；引文摘要仅留在 `context_contents/context_sources` 追溯。抽取不到条件即未知，永不升级。`POLICY_VERSION` 保持 1、`STATE_MODEL_VERSION` 保持 2。
- **跳过/延期作用域**：`review_actions.objective_revision`（可空列，`install()` 按 pragma 幂等 ALTER）记录动作所属目标版本；目标改版后旧 skip/defer 以 `override_stale: true` 表面化且不再抑制。同一版本内最后动作生效，新证据解除 skip，但不缩短显式延期。
- **日历导出**：`GET …/review-queue/export` 默认 `scope=due`（到期且本轮未跳过），`?scope=all` 为到期全量（含跳过）；响应加 `scope`；`policy.cjs` 的 `QUERY_ROUTES` 增加有界 `scope ∈ {due, all}`；桌面 LearningJournal 改为「导出待复习 (.ics)」+「导出全部日程 (.ics)」。
- **写作授权**：`rigor()` 分别以原稿+证据门控两稿并对照原稿的保护集合；`review_scope_digest()` 覆盖规则/示范、作品头修订、小节正文、当前可解析证据（来源/笔记/chunk 哈希）与授权状态；两臂之间与发布事务内各再校验一次；`BlindReview.consent`（`serde(default)`）记录本次授权范围；拒绝时 409、关闭计量 job 的步骤但不回退已发调用。
- **F11 真实改动证据**：`IntentRecord` 增加可选 `artifact_id`/`base_revision_id`（`record_intent` 写入小节基修订，`POST /edit-signals` 也接受这两个有界 id）；信号仍不存正文。`GET style-rules` 的每条规则新增 `evidence[]`（≤5 条支持 + ≤3 条反例，字段 `signal_id, intent, work_id, work_title, at_ms, revision_id, base_revision_id, block_id, section_heading, before, after, source`）：`before/after` 由读时读取两次 `artifact_revisions.sections_json` 的小节正文做句子级差异得出（`source:"artifact_revision"`，无修订指针则为 `null` 且 `source:"declared"`）。`POST /edit-signals/{signal_id}/exclude` 把 id 记入 `AuthorDoc.excluded_signals`，`derive_rules` 跳过被排除信号；`effective_state` 要求接受决定仍满足 `support_families ≥ 3` 且不被更新的拒绝覆盖，故排除依据后规则自动退出 `active`（计划不再应用）。撤销偏好复用 `style-rules/{rule_id}/decision {decision:'reject'}`。策略白名单只新增该精确 POST 路由。
- **F14 版本历史**：`ArtifactEditor` 的 `<aside class="artifact-history">` 改为「收起按钮 `.artifact-history-toggle`（`aria-expanded`/`aria-controls`，名称 `版本历史（N）`）+ 隐藏列表 `<ul id="artifact-version-history" hidden>`」；`styles.css` 折叠网格 `minmax(0,1fr) auto`（历史 48px）、展开恢复 240px；原生按钮键盘可操作、焦点留在按钮、处于模态 Tab 顺序内。
- **分层讲解**：在同一次报告模型调用里，文末追加一个 ```json 代码块携带各节 `layers{brief,core,deep}`，`parse_generated` 剥离该块后再解析 Markdown（块不会泄漏进正文或主张核对），存入既有 `artifact_revisions.sections_json` 的可选字段，无迁移、无额外调用；`spec.rs` 只读归一化/截断并暴露 `sections[].layers`/`selectedLayer`，不改变 claims/evidence/digest/levels；小节被编辑即清空该节过时 `layers`，旧修订报 `layersSource:"missing"`。
- **焦点确定化**：从风格面板首用入口进入小节编辑的焦点改由提交后的 effect 触发（原先双 `requestAnimationFrame` 在负载下会被节流）。

## 5. 门禁与已知调整

**第一次完整门禁**（`gate-logs-attempt1-failed/`）：13/15 exit 0；`integration` 1、`ui` 1。
- `integration` 失败 1 项：`tests/r4-12.test.mjs` R4-T12(a) 断言「sent chunk 必须全文出现在请求里」。原因：报告提示新增分层格式说明后固定开销 +792 字节，quick 档（6k 输入上限）在同一夹具下把第 3 块以带 `clipped:true` 的有界摘录送出（预算仍 within_budget，margin 129）而非整块丢弃。修正测试按契约已有的 `clipped` 分支：非 clipped 仍要求全文；clipped 必须带 `excerpt_hash`、计数进 `clipped_chunks`、来源不得 `fully_read`，且请求中必须出现该块真实连续的 ≥120 字摘录。未放宽发送集合正确性，未改产品预算规则。
- `ui` 失败：`tests/ui-style-panel.mjs` 两处竞态（勾选后立即读 `isEnabled`；深色主题在 150ms 颜色过渡中途测对比度）与一处产品脆弱点（焦点依赖双 rAF）。已加 `settles()` 有界轮询、测量前启用 reduced-motion 关闭过渡、焦点改 state effect；连续 3 次独立运行均 8 步通过。

**第二次完整门禁**（`gate-logs-pass-run2/`）：15/15 exit 0（rust 634 通过/0 失败/2 ignored、guards 20/20、integration 714/714、desktop 30/30、baseline 11/11、release 19 通过/3 skipped、ui 149 PASS）。

**第三次完整门禁（独立审计返工 F11/F14 之后，`gate-logs-pass-rework/`）**：**15/15 exit 0**：

| 步骤 | 退出码 | 结果 |
|---|---:|---|
| handoff / selftest / r4selftest | 0 / 0 / 0 | PASS 交接台账一致；注入冲突可拒；R4 映射自测 |
| buildCore / rust | 0 / 0 | 39 个测试二进制：**637 通过、0 失败、2 ignored**（真实公网检索端点；重型本地规模基准 `--ignored`） |
| rebuild / fresh | 0 / 0 | core 重建成功；fixtures 新鲜度通过 |
| typecheck / buildWeb | 0 / 0 | tsc 无错；renderer 构建成功（仅存量 chunk 警告） |
| guards | 0 | 20/20（含 gate-coverage、route-parity、core-freshness） |
| integration | 0 | **715/715**，0 skipped |
| desktop | 0 | **31/31** |
| baseline | 0 | 11/11 |
| release | 0 | 22 项：19 通过、0 失败、3 skipped（本机无 release/win-unpacked，Not Run） |
| ui | 0 | 全链 exit 0：**150 PASS**，含 ui-style-panel 9 步、ui-smoke 42 步、ui-artifact-history、ui-artifact-continue、ui-reader-contract、ui-reading-layers、r3-t18-mainline |

## 6. 性能复测（`perf/`，独占机器，18 轮原始样本全存 `perf/receipts/`）

同一机器、同一 debug 构建模式，交错 3 轮对照：修前基线 `a12bc98e…`（保存在 `test-output/perf-r3t19/baseline-core-a12bc98e.exe`）与当前 core（F11/F14 之前快照 `809586d6…`；F11/F14 只改个人化与编辑器前端，不改检索/索引路径）。全部 18 轮 `marker_checks_passed`、exit 0，保留每轮原始样本与慢轮，不删峰。

| 规模 | 版本 | 导入 ms（3 轮） | 首次可用 ms | 索引就绪 ms | 冷查询 ms | 热精确 P50 ms | 高频全库 P50 ms | 限定高频 P50 ms |
|---|---|---|---|---|---:|---:|---:|---:|---:|
| 1 万 | current | 3057 / 3152 / 3221 | 364 / 380 / 377 | 3188 / 3040 / 3076 | 356 / 373 / 368 | 9.6 / 8.8 / 9.8 | 194 / 221 / 185 | 42 / 38 / 36 |
| 1 万 | baseline | 3130 / 3034 / 3113 | 372 / 372 / 373 | 3058 / 3043 / 3046 | 364 / 364 / 364 | 9.5 / 9.2 / 10.1 | 201 / 226 / 208 | 31 / 39 / 37 |
| 5 万 | current | 22164 / 22669 / 22435 | 1782 / 1680 / 1721 | 22441 / 21950 / 22058 | 1767 / 1664 / 1704 | 89.5 / 94.8 / 90.5 | 1110 / 1068 / 1082 | 166 / 193 / 184 |
| 5 万 | baseline | 22399 / 22714 / 22639 | 1694 / 1689 / 1749 | 22162 / 21931 / 22023 | 1678 / 1674 / 1733 | 90.4 / 86.4 / 91.7 | 1108 / 1098 / 1136 | 178 / 183 / 189 |
| 10 万 | current | 53079 / 53970 / 52573 | 3502 / 3261 / 3494 | 45739 / 44027 / 46405 | 3478 / 3231 / 3468 | 168.5 / 172.0 / 157.7 | 2104 / 2180 / 2054 | 347 / 400 / 366 |
| 10 万 | baseline | 53598 / 52852 / 53409 | 3410 / 3381 / 3307 | 45840 / 44192 / 44779 | 3381 / 3355 / 3280 | 178.6 / 174.3 / 186.7 | 2170 / 2158 / 2240 | 391 / 370 / 382 |

结论：本轮改动在 1 万/5 万/10 万的导入、首次可用、索引就绪与热/高频查询上与修前基线差异均在噪声范围（百毫秒级冷查询与秒级高频查询未变慢，也无证据宣称变快）。`perf-guard --replay` 对 6 份回执均退出 1（历史文档包线，current 10k 79 过/6 警/5 超、50k 77/5/8、100k 78/8/12；修前基线 79/6/5、77/7/6、77/10/11，两侧一致），按复审结论不作回退归因，原样存 `perf/guard-*.txt`。与下午复审单轮（导入 53.3s、首次可用 3.28s、索引 46.8s、热精确 168.5ms、高频全库 2140ms、限定 376ms）同量级。

## 7. 未跑（Not Run）

真实付费模型与账单；人工盲评、真人 8 对延迟试验、D0/D1/D7/D30 长期学习效果；安装包/签名与 macOS/Linux；真实复杂 PDF/OCR 性能与百万级/外部嵌入；Office 视觉与全部媒体解码；复习政策阈值的人工教学有效性；独立双 Agent 评审复评 H1–H10（本回执 36/40 为实现方同量表复审，非第二次独立评审）；「归因细节」默认折叠与全站主题令牌（不在本轮范围；F11 改前/改后与 F14 版本历史收起已实现）。

## 8. 数据兼容与回滚

无 schema/bundle 版本变更（v53/v22）。`review_actions.objective_revision` 为幂等 `ALTER TABLE` 增加的可空列，旧行按当前修订时间戳回退；旧 `review_actions`、无 `consent` 的旧盲评、无 `layers` 的旧修订、无 `excluded_signals`/`base_revision_id` 的旧作者文档均可读并回退到诚实空态（`before/after: null, source:"declared"`）。回滚=按 `gate-20261216-r3-t19.json` 的 `source_sha256` 清单逐文件还原并重建 core/web。

## 9. 下一票与下一命令

R3-T19 → verified；下一票 **R3-T20**（自动出卡、翻面练习与到期复习入口，仍 in_progress）。下一条命令：`python scripts/check-r4-integration.py --ticket R3-T20`（或 `python scripts/check-handoff-consistency.py` 复核台账）。
