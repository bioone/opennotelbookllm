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
