# journal-draft：刷新今日安排不再覆盖未保存日志（T19/T31，desktop-flow `refresh_preserves_draft`）

2026-12-15 · 工作目录 `E:\electron\notebook\open-notebook-rust`
范围：只改 `apps/desktop/src/LearningJournal.tsx`、新增 `apps/desktop/src/learning-journal/journal-draft.ts`、扩展 `tests/ui-learning-journal.mjs`；证据全部在本目录。

## 1. 缺陷与 RED

复审 §6：日志加载与计划/进度/列表在同一个 `reload()` 里请求，响应后无条件 `setDraft(dayEntry.body)`；刷新按钮复用整页加载，于是未保存的编辑被服务端初始文本覆盖。先保存再刷新因为服务端已存编辑而“看起来正常”。

RED（修复前，`red-desktop-flow.log`，观察模式）：

```json
{"refresh_returned_initial_text":true,"checks":{"saved_control":true,"refresh_preserves_draft":false,"uncertainty_not_compared":false}}
```

## 2. 设计：草稿保护状态模型（journal-draft.ts）

每个 `notebookId + 本地日期` 一个面板状态；纯函数实现，组件只通过这些折叠更新编辑框：

```ts
type JournalDraftState = {
  key: string                 // journalKey(notebookId, day)
  baseline: JournalBaseline | null
  draft: string               // 文本框当前内容
  dirty: boolean              // draft !== baseline.savedBody（无基线时非空即 dirty）
  notice: string              // 草稿保护提示
}
type JournalBaseline = {
  revision: string            // saved/preview + updated_at + body FNV-1a 摘要
  savedBody: string           // 服务端已知的已保存正文
  userEdited: boolean
  exists: boolean
}
```

- `loadJournalEntry(state, entry, source)`：服务端响应折叠入口。`dirty` 时保留 `draft`，只前移 `baseline`，并按来源（initial/refresh/regenerate）写入“未保存修改已保留”提示；否则采用服务端正文。
- `editJournalDraft(state, body)`：本地输入，重算 dirty 并清除提示。
- `markJournalSaved(state, entry)`：PUT 成功后编辑框与基线一致，dirty=false。
- 保存失败不改动状态：`draft`/`dirty` 原样保留，错误由组件 `error-box` 展示。
- `journalRevision` 用 `exists + updated_at + body 摘要` 标记版本；`journalKey` 用 `notebookId\0day` 隔离本/日。

组件侧（LearningJournal.tsx）：

- **拆分加载**：`loadPlanData`（plan+progress）与 `loadJournalData`（当日日志+最近列表）各自独立，刷新按钮只触发 `reload('refresh')`；编辑框只经折叠函数更新。
- **迟到响应**：每个请求带 `token = ++requestSeq` 与请求时的 key；响应到达时 `isCurrent(token, key)` 三重校验（组件存活、仍是最新请求、key 未变），旧本/旧日/旧请求一律丢弃。
- **切本/跨日**：`journal.key !== journalKey(notebookId, day)` 时渲染期重置为空状态（同帧，不会闪旧草稿）；卸载时 `alive=false`，在途响应不再落地。关闭窗口丢弃未保存草稿，但服务端正文从未被覆盖。

## 3. 验证范围（本目录日志）

| 命令 | 结果 |
|---|---|
| `node agent-handoff/verification/review-20261215-followup/desktop-flow.mjs`（RED） | JSON `refresh_preserves_draft:false`（red-desktop-flow.log） |
| `npm run typecheck` | exit 0（typecheck.log） |
| `npm run build:web` | exit 0（build-web.log） |
| `cargo build --locked -p open-notebook-core` | exit 0（build-core.log；两次重试因其他 agent 正在改 `learning/journal.rs`、`learning/relations.rs` 编译失败，按规则等待 20–60s 后重试，未改他人文件） |
| `node …/desktop-flow.mjs --check`（GREEN） | JSON：`refresh_preserves_draft:true`、`saved_control:true`、`uncertainty_not_compared:true`，exit 0（green-desktop-flow.log） |
| `node tests/ui-learning-journal.mjs` | exit 0，12 项 PASS（ui-learning-journal.log） |

正式测试新增断言（保留原有全部断言）：

1. 未保存草稿 + 刷新今日安排 → 文本保持、`data-journal-dirty=true`、出现“未保存的修改，编辑框内容已保留”。
2. 显式保存后再刷新 → 仍显示已保存文本（`saved_control` 对照）。
3. 关闭概览、切到第二本、再切回 → 另一本看不到草稿；回来后显示已保存正文（关闭窗口中途编辑不泄漏）。
4. 时钟前移一天重开面板 → 新日期显示当天骨架而非今天草稿；恢复时钟后回到已保存正文（跨日不泄漏）。
5. 有脏草稿时重新生成 → 草稿保留 + 提示（重新生成/计划刷新都不覆盖）。
6. 8001 字保存失败 → `error-box` 显示服务端错误，文本与 dirty 均保留。

## 4. Not Run / 风险

- 未跑完整 `test:ui` / `test:integration`（由集成者统一跑）。
- `uncertainty_not_compared` 本轮恰好通过，但根因（`research_reports` 测量判定）由另一位 agent 拥有；本票不依赖也不改动它。
- 日期切换测试通过页内替换 `Date` 模拟跨日，仅短时生效后恢复；真实跨零点行为依赖组件被重新挂载（与现状一致，`day` 仍是每个面板实例捕获一次）。
- 关闭窗口仍无“确认放弃草稿”交互：本组件无法拦截 Modal 关闭（不拥有 App/Modal），当前保证是服务端不被覆盖且草稿不泄漏；如需确认框需跨模块改造。
- 文件摘要（source-sha256.txt）：LearningJournal.tsx `d1f338b7…`，journal-draft.ts `660ac861…`，ui-learning-journal.mjs `a4c862b7…`。
