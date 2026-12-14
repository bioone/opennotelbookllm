# 增量实现合同：场景修订与学习目标

**状态：设计稿，尚未实施。** 本文基于 R3 已完成的源码审查与探针，不包含新增研究或新增测试结果。保留 Rust 核心、React 页面和 Electron 壳。表名、字段与 API 均为候选合同；由实施 agent 核对当前存储约定后采用。**数据库迁移号在集成时统一分配，不在本文预占。**

本稿优先解决 STUDIO-01/02/03，再为已有 Quiz、卡片、学习概览增加最小学习目标与复习闭环。Studio 的中段覆盖问题 STUDIO-04 单列任务；不在这里重写检索或生成框架。

## 1. 实施边界与交付切片

| 切片 | 交付内容 | 完成后用户可做什么 |
|---|---|---|
| M1 稳定场景身份 | 稳定 scene_id、page_id 映射、旧位置路由兼容、React 草稿按 ID 保存 | 删页、重开后仍查看和重建正确场景 |
| M2 内容修订与审核 | SceneRevision、摘要绑定的审核、来源变化失效、旧成片保留 | 知道页面、旁白和字幕是否在同一依据下核对过 |
| M3 音频预检与冻结 | 所有上传音频预检、冻结输入、TTS 幂等与发布前核验 | 无效混合输入不会先消耗一次语音调用 |
| L1 学习目标与证据 | 目标修订、关联现有作答、提示使用记录、自评与评估分开 | 从章节或测验看到目标、依据和真实练习结果 |
| L2 复习队列 | 确定性策略、到期项、跳过/延后/完成事件 | 继续已有练习并知道为什么需要复习 |

每个切片单独可验收。M1 不等待学习层；M3 可与 M1 并行。L1 不要求先实现完整自适应教师、多 agent 协同或教材编译。长耗时任务复用现有 jobs/events、取消与回执机制；不新增第二套工作流引擎。

## 2. 现有事实与必须复用的对象

- `explainer_scenes` 已保存原场景与页面审计。后端单场重建已经按存储的 page_id 找原页；当前 React 仍按 position 关联。位置只是显示和兼容地址。
- `video.rs` 已有页面/文本预检、页面快照检查及 `StagedNarration` 清理。M3 在其上补调用者音频的前置校验。
- 现有 slides 的 page_id、内容 hash、对象和来源单元格快照保留。不要建立另一套页面身份。
- `quiz_revisions` 与 `quiz_attempts` 是题目版本、原始答案、提交结果与反馈的事实来源。新学习表只引用它们，不复制一套可独立改分的答案库。
- `learner_state` 的 new/review/known 是卡片的人工自评。不得在迁移时改解释为客观掌握程度。
- `learning_overview_progress` 已有当前章节、阅读完成和活动关联；`ChapterActivities` 与 `EmbeddedActivity` 已能加入、创建并打开现有导图、卡片和测验。保留这些路径。

# A. SceneRevision 与音频冻结

## A1. 身份和不可变量

1. `page_id` 是幻灯片页身份；删除其他页、重排、改标题均不改变它。`scene_id` 是视频场景身份；其显示顺序可变。场景操作不可将新的 page position 当成旧 scene position。
2. 一个 SceneRevision 固定一个 page_id，以及当时的页面内容、来源依据、旁白和字幕。提交后的快照不可原地修改。修改生成新修订，旧修订仍可被旧成片引用。
3. 页面删除时旧场景仍是历史资产，状态显示“来源页已删除”。不得把它重新挂到占据该位置的另一页。
4. 内容审核只对明确的 `content_binding_hash` 有效。页面、来源依据、旁白、字幕中任一语义输入改变，都不能继承旧审核为“已核对”。
5. 音频缓存命中只表示字节可复用，不表示新场景内容已经审核。渲染完成也只表示产物生成成功，不等于内容正确。
6. 新成片完全写入、校验并发布前，旧成片继续可读。失败、取消或冲突不得把旧成片覆盖成半成品。

### 对已有数据的最小迁移

- 为现有场景一次性分配稳定 scene_id，建立 `(video_id, 原 position) → scene_id` 唯一映射。迁移重复执行不能生成新 ID。
- 以现存页面绑定和审计生成首个 revision；缺少可核对来源的历史数据标记 `legacy_unknown`，不伪造完整 source stamp。
- 若旧审计没有可证明的 page_id，保留未知绑定并禁止按当前位置补绑；只能通过明确的恢复流程建立新场景。删除页面不能级联删除场景历史，page_id 在历史快照中仍保留。
- 对既有旁白审核标记 unknown，而不是批量标为 approved。历史成片仍可播放，界面说明其审核记录不完整。
- 保留旧位置接口；它只解释为“此视频存储的原场景位置”，绝不解释为“当前 deck 的页位置”。找不到唯一场景则返回冲突，不猜测。

## A2. 候选数据模型

以下是领域字段合同，不要求机械地为每个实体新建同名 SQL 表。可在现有场景表增加头指针，并增设修订/审核表。必须保留同等约束。

| 对象 | 必需字段 | 约束 |
|---|---|---|
| Scene | scene_id、video_id、page_id、current_revision_id、display_order、created_at | scene_id 永久稳定；page_id 不随显示顺序重绑 |
| SceneRevision | id、scene_id、revision_number、parent_revision_id、page_snapshot、evidence_snapshot、narration、subtitle、content_binding_hash、created_at | `(scene_id, revision_number)` 唯一；快照不可修改；head 通过 CAS 更新 |
| PageSnapshot | page_id、page_content_hash、slide_text、渲染所需页面对象、source_stamps | 保存本修订实际用的页面和依据，不在渲染时静默读新 head |
| ContentReview | id、scene_revision_id、content_binding_hash、decision、reviewer_kind、reason、request_id、created_at | append-only；decision 为 approved/rejected；审核不能引用别的 revision/hash；request_id 按作品范围幂等 |
| NarrationAsset | id、audio_input_hash、audio_sha256、storage_ref、mime_type、decoded_duration_ms、byte_length、created_at | 字节不可覆盖；结果绑定实际输入；存储路径不允许客户端指定 |
| SceneAudioBinding | scene_revision_id、asset_id、audio_input_hash、binding_status | revision 与资产的关系；不得根据“文件同名”认定输入相同 |
| RenderReceipt | 现有渲染/任务回执中的 scene_revision_ids、audio asset digests、render settings、输出摘要 | 优先扩展现有回执，不另建任务事实源 |

`page_snapshot` 与 `evidence_snapshot` 可以复用现有序列化形状。重复的派生文字不能各自独立更新；以一个规范的 snapshot 构建摘要和渲染输入。

### 摘要规则

- 使用现有 SHA-256 工具和确定性序列化。数组有明确顺序；对象键稳定；文本以保存后的 UTF-8 字节计算。记录 `hash_schema_version`，不把实现细节变更误当内容变更。
- `content_binding_hash = H(schema_version, page_id, page_content_hash, evidence_snapshot, narration, subtitle)`。来源版本/证据摘要包含在 evidence snapshot 中。更新时间、播放位置、UI 折叠状态不进入摘要。
- `audio_input_hash = H(schema_version, narration_bytes, provider_config_fingerprint, model, voice, synthesis_parameters, output_format)`。provider_config_fingerprint 至少区分连接 ID、服务类型、规范化 endpoint 和相关配置修订，避免两个不同兼容服务因同名 model/voice 共用缓存。所有参与合成的参数必须进入输入摘要；不得持久化 API key 或把秘钥当缓存键。
- `audio_sha256` 是实际返回且验证后的音频字节摘要，与 audio_input_hash 分开。
- 成片回执按有序 scene_revision_ids、音频字节摘要及渲染设置固定其输入。不能只写 video_id 后回读当前 head。

## A3. 审核状态和来源变化

建议响应中分别返回以下状态，不合并成一个含糊的 ready：

| 字段 | 值 | 解释 |
|---|---|---|
| content_review | unknown / needs_review / approved / rejected | 内容是否在当前 binding hash 下有审核 |
| source_state | current / changed / missing / legacy_unknown | 与当前原资料的关系；历史快照仍保留 |
| audio_state | absent / valid / stale / invalid | 音频字节及输入绑定是否可用 |
| render_state | 沿用现有任务/成片状态 | 技术执行状态，不代表内容审核结论 |

“当前版内容已核对”要求：当前 revision 的 hash 有 approved 回执，来源状态 current，音频若使用则为 valid。界面可以单独显示“历史版已核对”，但必须同时显示该历史依据，不把旧批准标到当前页面。

来源或页面变化时：

1. 原 revision、音频和成片保持不变。
2. 当前页 hash 与 revision 中的 hash 不同，计算为 source_state=changed、当前内容 needs_review。
3. 用户选择“采用最新页面”时生成候选新 revision；UI 展示新旧页面依据、旁白和字幕差异。
4. 先检查结构化数值/单位冲突，再提交明确内容审核。旧 narration 恰好相同也不能跳过审核。
5. 通过后可合成或复用输入完全相同的音频。复用只节省合成，不携带旧批准。若旁白本身从 42 改为 99，audio_input_hash 必然改变。

**MVP 的数字边界**：先覆盖现有 metric 页的确定值和单位。原页 42 mM、当前页 99 mM、旁白仍断言当前值 42 mM，应返回具体冲突。优先复用现有 `video/quantities.rs` 的能力，核对其接口后接入；不要用“每个数字必须出现在原文”这种规则处理日期、镜头时长或合法比较叙述。对于历史对比，必须提供对应历史证据或将内容标为需要人工复核。一般语义一致性不在该确定性检查的能力承诺内。

## A4. API 候选与并发合同

路径是候选，实施时与现有路由统一。新接口显式使用 scene_id，避免与现有数字位置路由冲突。

| 操作 | 候选 API | 关键请求/响应 |
|---|---|---|
| 读取 | 现有 `GET /api/videos/{video_id}` 加字段 | scene_id、page.id、display_order、revision、审核与音频状态；保留旧 position |
| 保存候选场景 | `PATCH /api/videos/{video_id}/scenes/by-id/{scene_id}` | base_revision_id、expected_page_hash、narration、subtitle；返回新 revision 或无变化的原 revision |
| 审核 | `POST /api/videos/{video_id}/scenes/by-id/{scene_id}/reviews` | revision_id、content_binding_hash、decision、request_id、可选 reason |
| 首次生成预检 | `POST /api/slides/{deck_id}/video/prepare` | 按 page_id 组织所有输入；返回冻结快照/候选 revision 和 review 摘要；不调用模型 |
| 执行生成/重建 | 兼容现有生成入口，或新增 `POST /api/videos/{video_id}/renders` | request_id、明确 revision IDs、音频计划；复用现有任务回执 |

这是**分切片实施**：M1 可先只补 scene_id 和正确路由；M3 可直接改造现有同步生成入口的内部预检。M2 的 prepare/review/execute 路径和 React 审核 UI 必须一起上线，不把旧 UI 留在无法理解的新必填流程中。

示例：

```json
{
  "base_revision_id": "rev-3",
  "expected_page_hash": "sha256-current-page",
  "narration": "当前浓度为 99 mM。",
  "subtitle": "99 mM"
}
```

- 服务端检查 video、scene、page 属于同一有效作品链；客户端提供 ID 不构成授权依据。
- 修改 head 使用 `base_revision_id` CAS。相同内容为 no-op，不制造无意义 revision。
- `expected_page_hash` 不匹配或编辑期间来源变化，返回 409 和当前 revision/page hash、冲突原因。保留用户草稿；不自动重试写入，不自动调用 TTS。
- 审核时必须重新验证 revision hash 与来源状态。过期审核请求返回 409，不自动改审新 head。
- 首次 prepare 与后续 render 之间若内容或来源变化，冻结输入不能悄悄变成新内容；应冲突退出，允许保留旧版本预览。
- 发布当前版要求审核匹配。若产品保留未审阅草稿预览，响应和 UI 必须明确其状态，不与“已核对成片”共用标签或隐式覆盖出口。
- 旧数字位置入口通过映射调用同一 domain service；不得保留一条可绕过审核/预检的旧分支。

## A5. TTS 输入冻结协议

所有步骤由 Rust domain service 执行；React 只提供选择与确认。不可依赖前端校验保证零外部调用。

### 阶段 1：全量校验，禁止外部调用

- 验证作品身份、页数、page_id 集合、CAS、页面状态、文本长度/控制字符、审核摘要和所有输入字段。
- 遍历**全部**调用者音频：key 语法、受控目录、文件类型/链接、大小、实际解码、时长；任一不合格立即失败。
- 将合格上传音频读入受控不可变快照，或复制到本任务专用暂存区并记录字节 hash。之后不再直接信任原 staging key 所指文件。
- 拍下所有页面/证据、旁白/字幕、语音模型/voice/参数的快照；形成规范化输入和 input_hash。
- 首个场景要合成、末个场景音频缺失时，此阶段也必须失败，speech_calls=0。

### 阶段 2：记录执行身份，再做外部工作

- 复用已有持久任务/活动回执登记 request_id、input_hash 和所用 revision。相同 request_id+input_hash 返回同一回执；相同 request_id 配不同输入返回 409。
- 在第一次远端调用前保存执行身份，之后逐场合成。中间失败保留回执，内部暂存由现有 RAII 守卫清理。
- 远端请求已发送但结果未确认时记录 uncertain，不自动重发。没有服务商幂等支持时，不承诺跨崩溃“绝对只扣一次”；应明确是否曾发出调用。
- 输入字节和配置在执行期间不跟随界面变化。连接更换只影响下一任务；回执不存秘钥。

### 阶段 3：核验与原子发布

- 解码并校验返回音频、字节摘要、时长以及最终片段。合成成功不跳过音频验证。
- 发布前再次核对目标 head、page/source stamp 和审核摘要。来源变更则冲突，不把旧输入产物发布成最新内容。
- 在短数据库事务内提交完成产物引用和新 head；远端调用、音频解码、视频编码不放在 SQLite 写事务里。
- 取消、失败和冲突不能覆盖旧成片；仅清理本任务拥有的暂存，不能删除调用者原文件或其他任务缓存。
- 从旧接口到新接口共用这套预检和发布逻辑，避免“一个入口零调用，另一个入口先付费”。

## A6. React 交互要求

- `linesByPageId` 或等价 ID map 保存草稿；场景信息通过 scene.page.id 找到。禁止用数组下标或当前页 position 作为保存的实体身份。
- 页面顺序与场景原身份分别展示。删除页后仍可从历史视频查看原场景；保留页重建请求使用其 scene_id。
- 界面并列显示页面、旁白/字幕、依据和审核状态。源值变化时展示差异，不能只更新右侧 evidence 后继续显示全场 ready。
- 点击引用再返回、关闭重开、重启后都路由原 video/deck/scene；不通过重新生成作品来恢复入口。
- 调用者上传音频与自动 TTS 混用时，错误落到具体场景。预检失败不出现误导性的“正在生成语音”。

# B. LearningObjective 与现有作答证据

## B1. 数据语义

| 当前/新对象 | 它证明什么 | 它不证明什么 |
|---|---|---|
| learning_overview_progress | 用户访问/标记读完章节、关联活动 | 已掌握章内能力 |
| learner_state | 用户对卡片的人工 new/review/known | 独立检验成绩 |
| quiz_attempts | 某题目修订下的答案、提交结果及反馈 | 未记录的应用外帮助、长期学习收益 |
| objective_self_report | 用户对目标的自评或复习意愿 | 客观评估结论 |
| objective_evidence | 某目标修订关联的可追踪作答证据 | 由模型凭空给出的成绩 |
| objective_assessment | 指定策略对已有证据的可回放结论 | 校准的掌握概率 |
| review_task | 依据哪份证据、何时建议再次练习 | 用户已经完成或已经掌握 |

“独立”只表示符合本应用独立检验流程且未观察到应用内提示使用，**不是监考认证**。不要在界面把它描述成已排除所有外部帮助。

## B2. 最小候选模型

### LearningObjective

建议稳定主表加不可变修订，避免目标改名或改变要求后历史成绩被重新解释。

```text
learning_objectives
  id, notebook_id, current_revision_id, status(active|archived), created_at
learning_objective_revisions
  id, objective_id, revision_number, title, description,
  kind(recall|application|comparison), criteria_json,
  source_refs_json, overview_id?, chapter_id?, created_at
```

- source_refs 保存服务端解析的 source_id、version/stamp 和必要的证据定位；客户端先选 source_ids，不能任意声称某版本已核验。
- criteria 首版是用户可理解的目标与通过条件，不是任意执行脚本。
- overview/chapter 可空；非空时校验同一 notebook、章节实际存在。目标也可独立于概览创建。
- 标题或通过条件修改生成新 revision；历史证据仍绑定原 revision。不得自动将旧证据视为满足新要求。
- 来源变化标记目标证据 freshness=stale/unknown，保留历史结论。若用户确认目标仍适用，建立明确的新修订和证据承接记录，不能静默搬迁。

### ObjectiveEvidence

```text
objective_evidence
  id, objective_id, objective_revision_id,
  attempt_id, quiz_id, quiz_revision, question_id,
  alignment_status(user_confirmed|proposed|unknown),
  independence(independent|assisted|unknown),
  assistance_snapshot_json, submitted_at,
  evidence_status(valid|historical|revoked), created_at
```

- 唯一键至少为 `(objective_revision_id, attempt_id, quiz_revision, question_id)`；相同证据重试不重复增加权重。
- MVP 只接已提交 Quiz 题目。卡片 known 和章节 complete 暂不伪装成答题证据。
- 答案、是否正确和逐题反馈仍从固定 quiz_attempt/quiz_revision 读取。此表不得存一个允许客户端修改的 `score` 作为第二事实源。
- 服务端检查 attempt 已提交、题目属于对应 revision、所有记录属于目标 notebook。未提交、跨本、伪造 question_id 不能进入评估。
- 模型可建议题目对应哪个目标；`proposed` 不自动提高评估状态。用户确认或已确认的目标—题目关联才能作为有效对齐。
- 撤销错误关联应留下 revoke 事件或等价审计，不删除原 attempt。评估据此重新生成，旧回执仍可查看。

### ObjectiveAssessment 与自评

```text
objective_assessments
  id, objective_id, objective_revision_id, policy_version,
  evidence_set_hash, evidence_ids_json,
  status(not_assessed|needs_practice|developing|demonstrated),
  freshness(current|stale|unknown), explanation_json, assessed_at
objective_self_reports
  id, objective_id, objective_revision_id,
  claim(known|uncertain|want_review), note?, request_id, created_at
```

- assessment 是不可变回执；目标当前 assessment 只是头引用或查询派生值。
- `(objective_revision_id, policy_version, evidence_set_hash)` 唯一；相同输入重新计算返回同一结论，不生成重复复习项。
- evidence_set_hash 对规范排序的证据引用、原提交结果摘要、帮助记录、对齐/撤销状态以及当次 source freshness 快照计算，并包含目标修订。不能只对 evidence ID 列表计算，否则撤销或来源变化会错误命中旧评估缓存。
- 自评单独显示，不覆盖 assessment。卡片原 learner_state 的字段和接口不改含义。
- 首版不保存“掌握概率 87%”一类无校准依据的数字。不引入 LLM 自动改分作为评估前提。

## B3. 在现有 Quiz attempt 上记录帮助使用

首版给现有 attempt 增加 `mode` 与有界 `assistance_json` 即可；不新建答题事实表。

```json
{
  "mode": "independent_check",
  "assistance": {
    "tracking_version": 1,
    "hint_question_ids": [],
    "revealed_question_ids": [],
    "untracked": false
  }
}
```

- 新 attempt 的 mode 为 practice 或 independent_check。旧记录 mode=legacy_unknown、untracked=true。
- 点击提示必须先由服务端将该 question_id 记入帮助记录，再返回提示内容。首个版本可只记“是否使用过”，不必记录每一次重复点击。
- 提示/答案展示属于 attempt 状态变化，沿用现有版本 CAS。提交与提示请求并发时按事务顺序处理，不能提交后补写而保持 independent。
- 已提交 attempt 的帮助记录冻结。把 assisted 改回 independent 必须重新开始一次 attempt，不能清空历史帮助。
- 独立检验的读接口不主动带提示或答案解释；现有私有 answer key 隔离继续保留。UI 隐藏不等于服务端未发送。
- 对旧客户端或未跟踪入口产生的作答标 unknown。不能用“没有点击事件”自动推导从未看过提示。
- 应用外帮助无法可靠探测；必要时提供自报使用帮助入口，将该 attempt 标 assisted，不能向用户承诺防作弊。

具体 attempt 路由沿用 `quizzes/routes.rs` 当前合同；在现有创建、读写、提交处理器上增加字段和服务端动作。新增提示读取端点须放在同一 Quiz domain service，避免另一路绕过记录。

## B4. API 候选

| 操作 | 候选 API | 请求重点 |
|---|---|---|
| 列表/创建 | `GET/POST /api/notebooks/{notebook_id}/learning-objectives` | title、description、kind、criteria、source_ids、可选 overview/chapter |
| 详情/修订 | `GET/PATCH /api/notebooks/{notebook_id}/learning-objectives/{objective_id}` | PATCH 带 base_revision_id；响应含当前自评、评估、证据 freshness |
| 关联已提交题目 | `POST .../learning-objectives/{objective_id}/evidence` | objective_revision_id、attempt_id、question_ids、alignment confirmation、request_id；不接受 score |
| 撤销关联 | `POST .../learning-objectives/{objective_id}/evidence/{evidence_id}/revoke` | 原因、request_id；不删除 attempt |
| 人工自评 | `POST .../learning-objectives/{objective_id}/self-reports` | objective_revision_id、claim、可选 note、request_id |
| 读取评估回执 | `GET .../learning-objectives/{objective_id}/assessments` | 当前及历史回执；默认由新证据/撤销触发确定性重算 |
| 读取到期项 | `GET /api/notebooks/{notebook_id}/review-tasks` | status、due_before；服务端限制分页 |
| 操作复习项 | `POST /api/notebooks/{notebook_id}/review-tasks/{task_id}/events` | base_version、request_id、action、可选 evidence refs 或 snooze_until |

省略号均指同一 notebook 路径前缀，不能实现为不校验 notebook 的裸全局写接口。重复 request_id+同输入返回原结果；同 ID 不同输入返回 409。领域冲突沿用项目错误格式，保留稳定错误码与可理解说明。

目标创建只保存用户明确确认的目标。模型生成的路线先是候选；自动生成结束不能直接把用户目标头替换掉。新增目标不会自动改写既有章节 complete 状态。

## B5. 与学习概览、卡片和 Quiz 的兼容

- `learning_overview_progress` 的 current/completed/activities 字段继续原样工作，现有 CAS 和活动替换语义保留。
- 目标关联保存在新目标修订或专门的只读关联查询中，不把目标 ID 塞进现有 completed_chapter_ids。
- 章节 UI 显示“阅读完成”和“目标练习结果”两块；`complete=true` 只改前者。附加新测验不删除原测验或原 attempt。
- 现有活动容器继续打开 QuizStudio、StudySession、MindMapStudio。增加目标上下文作为可选参数，不为“学习模式”复制三套编辑器。
- 学习目标对齐到已有 Quiz 时仍固定题目 revision。Quiz 被重生成后，不把旧 attempt 解释成新题的作答；新题可重新确认关联。
- 老数据库没有新字段时，迁移补 unknown/空关联，不生成假历史事件。所有旧作品应仍可重开、导出和查看原结果。
- 卡片自评保持原样。将来若支持卡片的可评分回答，再新增明确的证据适配器；不能在 L1 把“翻过卡片”当答对。

# C. 确定性评估与复习策略 v1

## C1. 策略输入与版本

Rust 纯函数接收 ObjectiveRevision、按提交时间排序的有效证据、固定 policy_version 与显式 now；返回 assessment 与下一次复习建议。测试不依赖系统实时钟，所有存储时间使用 UTC，界面按用户时区展示。

策略输入必须包含 alignment、independence、题目 revision 和来源 freshness。对同一个 evidence_set_hash，除明确的到期展示外，结论不能因为换模型或重新打开应用而改变。评估说明引用证据 ID；不能只给一句“AI 认为你已经掌握”。

### 首版可实施规则

以下阈值是产品初始规则，**不是已验证的学习科学结论**；政策改动必须换 policy_version。

| 条件 | assessment 状态 | 建议 |
|---|---|---|
| 无已确认、已提交、可用的目标证据 | not_assessed | 推荐一次检验 |
| 最新一次有效目标作答不正确 | needs_practice | 指向错题及原文，1 天后建议复习 |
| 有一次 independent 正确证据，但不足下面的重复检验条件 | developing | 3 天后建议再次检验 |
| 至少两次 independent 正确，来自不同 question key 和不同 attempt，提交间隔至少 24 小时；之后没有更新的有效错误证据 | demonstrated | 7 天后建议复习 |
| 只有 assisted/unknown 正确 | not_assessed，另显示“练习已完成” | 不冒称独立通过；1 天后建议独立检验 |

“question key”至少是 quiz_id + quiz_revision + question_id；同一次 attempt 中反复保存、同题重复提交或重复绑定都不能凑齐两次。不同题但实际上同样的题干仍可能存在，首版不承诺识别全部同义题；前端用“多次检验记录”而非绝对掌握结论。

来源变更不会删除历史分数。当前 assessment 的 freshness 标 stale，阻止将它显示为当前依据下的完整结论；复习项可指向核对来源和重新检验。

上述规则的执行顺序、最新错误判定、历史证据纳入范围必须在一个 Rust policy 函数里定义并测试，不在 React 和 SQL 查询各写一份。

## C2. ReviewTask

```text
review_tasks
  id, notebook_id, objective_id, objective_revision_id,
  basis_assessment_id, policy_version, due_at,
  status(pending|completed|skipped|superseded), version,
  created_at, updated_at
review_task_events
  id, task_id, request_id, action,
  evidence_refs_json?, snooze_until?, created_at
```

- ReviewTask 是学习领域的到期事项，不是另一套后台作业系统。只读 due 查询无需为每张卡启动定时 worker；生成新练习等长操作才使用现有 jobs。
- 同一 objective_revision + basis_assessment + policy_version 只产生一条任务。新 assessment 推导新建议时，旧 pending 可标 superseded，保留事件历史。
- 延后仅更改 due_at 并记事件，不改变评估。跳过不当完成，也不提高评估状态。
- 用户手工点“已复习”可以结束该提醒，但标 self_reported completion，不制造正确作答。只有关联到有效新 attempt 的完成才触发对应证据重算。
- 完成/延后/跳过使用 task.version CAS；重试 request_id 幂等。新旧窗口同时操作应有一方冲突，不双倍创建下一项。
- due_at 基于产生建议的服务端证据时间；重启只读取持久数据，不把所有提醒重新推迟若干天。

# D. 验收矩阵

以下全部是**待实施验收**，不是本轮已通过的测试。可将现有 `probe-studio.mjs`、`probe-studio-coverage.mjs` 中相关负例转换成修复后的门禁；不要把旧缺陷探针 exit 0 当成产品通过。

| ID | 场景 | 必须断言 | 层级 |
|---|---|---|---|
| M-01 | A/B 两页生成后删 A，B 位置变 1 | UI 仍显示 B 的旁白/依据；重建指向 B scene_id；旧 A 明确为历史已删页 | React + HTTP |
| M-02 | 关闭重开与重启 | deck/video/scene/page ID 保持，无副本生成，无额外 TTS | Electron |
| M-03 | 源值 42→99，采用新页但保留旧旁白/字幕 | 内容审核失效，明确冲突；不能标当前版已核对或静默复用旧审核 | Rust + UI |
| M-04 | 正确修改旁白为 99 后重建 | 新 audio_input_hash；仅目标场变化；其他场景修订与字节摘要不变 | HTTP + 媒体验证 |
| M-05 | 中性旁白文本未变而来源更新 | 音频字节可作为候选缓存，但新 binding 必须重新审核 | Rust |
| M-06 | 两窗口同时改场景 | 旧 base_revision_id 返回 409；草稿仍在；零自动 TTS 重试 | HTTP + UI |
| M-07 | 首场自动 TTS、末场缺失/损坏/越界音频 | 各负例 speech_calls=0；返回具体场景原因 | HTTP 环回 |
| M-08 | 预检后原 staging 文件被替换 | 使用冻结字节，或在任何错误使用前失败；不能使用新字节冒充旧 hash | 文件/HTTP |
| M-09 | TTS 后、发布前页面变化 | 发布冲突，旧成片仍可读；不会把旧音频挂到新依据 | HTTP 环回 |
| M-10 | 相同 request_id 重试；远端确认丢失 | 同输入回同回执；不同输入 409；uncertain 不自动重发 | HTTP/故障注入 |
| M-11 | 任务失败/取消 | 只清理本任务文件；原上传和旧成片保留；无半成品 head | 文件/HTTP |
| L-01 | 升级含旧 quiz_attempts 的数据 | 答案/分数/反馈不变，independence=unknown；旧概览/卡片仍可打开 | 迁移集成 |
| L-02 | 同一 attempt/question 反复关联 | 一份证据、一个 assessment、一个复习事项，不增加权重 | Rust + HTTP |
| L-03 | 未提交、跨本、错误题目 revision | 被拒绝，无法影响目标评估 | HTTP |
| L-04 | 提示与提交并发 | 提示先提交则 assisted；已提交后不能改成独立或补写掩盖帮助 | 并发集成 |
| L-05 | 点击章节完成/卡片 known/目标 known | 对应自评或阅读状态变化，assessment 不被覆盖 | HTTP + UI |
| L-06 | 目标要求改版或原资料变更 | 历史结论可读；新目标不静默承接；freshness 明确 | Rust + UI |
| L-07 | 更换 Quiz revision 或替换章节活动 | 原 attempt 和旧活动保留；新题不借用旧题答案评分 | HTTP + UI |
| L-08 | policy 固定输入回放 | 相同证据集产生相同结论及解释；无外部模型调用 | Rust 单元 |
| L-09 | 错误、提示后正确、一次独立正确、跨日两次独立正确 | 分别匹配 v1 规则；重复同题不满足独立多次条件 | Rust 参数化 |
| L-10 | 延后/跳过/手工完成/凭新作答完成 | 四种动作语义不同；手工完成不产生分数 | Rust + UI |
| L-11 | 到期项重启、并发和重复请求 | due_at 不重算漂移；CAS/幂等稳定；无重复下一项 | 集成 |
| L-12 | 引文返回、章节跳转、嵌入活动后返回 | 保留当前章节、草稿与选择；不复制编辑器、不新建原活动副本 | Electron |

## 交付给实施 agent 的完成定义

每个切片提交源码变化、兼容说明、相关验收回执及未覆盖边界。新协议需要 Rust 与 React 同步接入；迁移须验证既有数据库升级、导入/导出与备份兼容，不能只跑空库。

真实 TTS 音质、电影模型视觉效果、通用叙述语义和长期学习收益属于另行评测。本合同只承诺身份、版本、审核依据、输入冻结、作答事实与调度语义可追踪，不以测试绿灯代替内容质量结论。
