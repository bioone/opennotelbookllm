# Pi 回执：T18/T19 复习证据顺序与原文有效性（2026-12-15）

工作目录：`E:\electron\notebook\open-notebook-rust`。范围仅限本任务授权文件；未改迁移、lib.rs、api.rs、quizzes 模块、STATE/WORKLOG 或他人文件。

## 1. 改动文件

| 文件 | 改动 |
|---|---|
| `crates/notebook-core/src/learning/objectives.rs` | 有效性 SQL（引用来源在架且版本未变）、提交时间与关联时间分离、`EvidenceDetail.submitted_at/at_ms`、`latest_invalidated_basis`、共享 `assess`、Rust 单元测试 3 个 |
| `crates/notebook-core/src/learning/review_queue.rs` | 决策改读共享 `assess`；`evidence_count`/`last_evidence_at` 只算当前有效行；新增 `basis_stale`；basis 指向失效行 |
| `crates/notebook-core/src/learning/policy.rs` | 排序改为（提交时刻, 结果严重度, 题目 id, 作答 id）；`severity()`；新单元测试（同刻对错、23:59:59.999/24:00:00.000） |
| `crates/notebook-core/src/learning/projection.rs` | `order_details` 与策略同序；`objective_projection` 走 `assess`；失效依据产生 `source_check` 弱点与 `review_source` 下一步 |
| `crates/notebook-core/src/learning/path.rs` | 失效依据时解释文案改为「原文依据已移除或更新，先核对原文」 |
| `apps/desktop/src/LearningGoals.tsx` | 证据按提交时刻+严重度排序、优先使用队列给出的 basis 行、展示 `提交于`、`basis_stale` 时动作标签「先核对原文」 |
| `tests/learning-objectives.test.mjs` | 新增 2 个生产 API 用例（正/逆序/重放/晚一天绑定；unlink/relink/换版本 + goal/path/journal 一致） |
| `tests/review-queue.test.mjs` | 新增提交时刻 24h 边界与同刻对错用例；原 24h 用例改 pin `quiz_attempts.updated_at` |
| `tests/learning.test.mjs` | 投影用例收紧为只绑定同刻唯一错误题，避免依赖关联时间排序 |

未加 SQLite 迁移。`quiz_attempts.updated_at` 经核对即提交/判分时刻：唯一写点是 `quizzes/store.rs::write_attempt`，且仅接受 `status='answering'`；提交后不再变化，错因备注与“再练一次”不触碰它（`wrong.rs` 无 `UPDATE quiz_attempts`）。因此直接用作提交时刻。

## 2. 排序模型

- `EVIDENCE_SELECT`/`effective_evidence_details` 由 `LEFT JOIN quiz_attempts a` 取 `a.updated_at` 作为提交时刻。
- `at_ms = parse(submitted_at)`；缺失/空/不可解析 → `submitted_at=null`、`at_ms=0`、JSON `submitted_at=null`，**绝不**用 `created_at` 顶替。
- 全序：`(at_ms, severity(kind), question_id, attempt_id)`。`severity`：independent=2 < assisted=3 < unknown=4 < incorrect=5。策略、详情投影、队列 basis 共用 `projection::order_details`。
- `objective_evidence.created_at` 保留为绑定/审计时间（详情 `created_at`、桌面「记录于」；日记活动按绑定日计数）。

## 3. 有效性规则与 SQL（`objectives.rs`）

```
BASIS_VALID_SQL =
  EXISTS(quiz_revisions r, json_each(r.questions_json) q
         WHERE r.quiz_id=e.quiz_id AND r.revision=e.quiz_revision
           AND json_extract(q.value,'$.id')=e.question_id)
  AND NOT EXISTS(quiz_revisions r, json_each(...) q, json_each(json_extract(q.value,'$.citations')) c
         WHERE 同上
           AND ( json_extract(c.value,'$.source_id') IS NULL
                 OR NOT EXISTS(notebook_sources ns
                        WHERE ns.notebook_id=e.notebook_id
                          AND ns.source_id=json_extract(c.value,'$.source_id'))
                 OR ( json_extract(c.value,'$.version_id') IS NOT NULL
                      AND json_extract(c.value,'$.version_id') IS NOT (
                          SELECT s.version_id FROM sources s
                          WHERE s.id=json_extract(c.value,'$.source_id'))) ))
current_evidence_sql() = CURRENT_REVISION_SQL AND (BASIS_VALID_SQL)
```

`CURRENT_REVISION_SQL` 仍核验 `objective_revision`/`quiz_revision`。列表计数、`effective_evidence_details`、详情 `stale`（`map_evidence` 的 `basis_current`）、`latest_invalidated_basis` 全部复用该片段。被判失效的行仍在详情里按提交时间列出（历史可读），但不计入计数、不参与策略。

当“当前有效事件=0 且存在仅因来源失效的行”时，`assess` 返回 `state=not_assessed`、`next_action=review_source`、`due_at=提交时刻+1天`、原因「当前依据的原文已移除或更新，先核对原文」，并让 `basis_*` 指向该失效行（`basis_stale=true`）。真正无证据仍是 `independent_check`。

## 4. 平局决策

同一份作答的所有题共享提交时刻，先比严重度再比稳定 id：错误 > unknown > assisted > independent，正确题永远压不过同刻错误题，question_id 不决定结论；相同输入集合与时刻的结果可逐字节比较（`Decision` Eq）。

## 5. 契约前后对照（learning-flow.mjs）

| 契约/字段 | RED（修复前，red-learning-flow.log） | GREEN（green-learning-flow-check.log，exit 0） |
|---|---|---|
| `initial[0]` | needs_practice / uses_latest=true / 2 | needs_practice / true / 2 |
| `initial[1]` | developing / uses_latest=**false** / 2 | needs_practice / **true** / 2 |
| `same_history_same_decision` | **false** | **true** |
| `afterUnlink` counts | 2 / 2 | 0 / 0（state not_assessed, next_action review_source） |
| `stale_flags` | [false,false] | [true,true] |
| `no_current_credit_for_removed_basis` | **false** | **true** |

其余 4 条契约（chronological_control、export_round_trip_control、note_disclosed_if_exported、no_orphan_wrong_answer_note）本期全程 true，由其他负责方维护。旧 `learning-invariants.mjs --check` 仍 6/6 exit 0。

## 6. RED/GREEN 证据

- RED：`red-learning-flow.log`（上述 false 值）；`red-tests-before-fix.log`（修改前 15/15 通过基线）；`red-tests-new-assertions.log`（新断言对新核 4 败：提交时间顺序、失效依据、原 24h 用例、新 24h 边界）。
- RED（Rust）：修复前 `cargo test --locked -p open-notebook-core --lib learning::` = 10 passed / 4 failed（`one_submission_with_a_correct_and_a_wrong_question_never_lets_the_id_decide`、`evidence_keeps_current_credit_...`、`a_missing_submission_time_is_unknown_...`、`ordering_uses_the_submission_time_...`），退出 101。该次输出未另存文件（仅终端），修复后同命令 14/14 exit 0 → `green-cargo-test-learning.log`。
- GREEN：`green-learning-flow-check.log` exit 0；`green-tests.log` 18/18 exit 0；`green-cargo-test-learning.log` 14/14；`green-typecheck.log` exit 0；`green-build-web.log` exit 0；`green-build-core.log` exit 0。
- `commands.jsonl` 按 {cmd,exit,log} 记录全部命令。

## 7. 验证范围 / 未跑 / 风险

已验证：学习队列与投影、目标详情、学习路径、日记骨架在同一失效依据下均指向 `review_source`（新用例断言）；换版本用“插入新 `source_versions` 行并改写 `sources.version_id`”复现 web refresh 的落库效果；重放/晚绑定字节一致；23:59:59.999 与 24:00:00.000 边界。

未跑（按分工留给集成者）：全量 workspace、`test:integration`、`test:ui` 套件、性能基准、真实用户库。

跨责任人冲突（未改其文件，需其更新）：

- `tests/ui-review-queue.mjs`：fixture 仍 pin `objective_evidence.created_at`（约 L100、L183/185）。T0 旧 30 天，但新策略读 `quiz_attempts.updated_at`(≈现在) → L142 `data-due` 期望 true 实得 false，24h 段同样失效。修法：改为 pin `quiz_attempts.updated_at`（两条 seeded 作答），断言不动。本机运行 exit 1 → `green-ui-review-queue.log`。
- `tests/ui-learning-objectives.mjs`：L314 断言移除来源后 legacy 行 `stale === false`，与本次统一规则（引用来源失效即 `stale=true`）直接冲突；其客户端 `data-basis-missing` 提示仍按原样通过（失败发生在该断言处）。修法：改为期望 `stale=true` 或按 basis 缺失行判断。本机运行 exit 1 → `green-ui-learning-objectives.log`。

残余风险：有效性 SQL 对每题解析 `questions_json`（有 `EXISTS` 短路，行数小）；引用 `version_id` 为空但来源原地改文本的旧数据无法判定（当前文本类只新增来源、web refresh 必写 `version_id`）；`POLICY_VERSION` 保持 1，历史 `review_decisions` 为追加历史、读取始终按事件重算，不改版本号以免破坏既有契约。
