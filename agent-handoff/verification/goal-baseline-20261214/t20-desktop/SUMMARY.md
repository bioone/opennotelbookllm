# T20 desktop evidence — generation entry + reopenable deck job

Scope (only these files were written):
- `apps/desktop/src/StudySession.tsx` — creation-view mode switch (手工三张卡 / 从资料生成), source length read, optional char range, background job + poll + open + local cancel.
- `apps/desktop/src/job-status.ts` — `learning_deck: '学习卡组'`.
- `apps/desktop/src/artifact-library/catalog.ts` — `taskLink` maps a completed `learning_deck` job to `{ type: 'study', deckId }` with label `打开卡组`.
- `tests/ui-flashcard-generation.mjs` — new Electron scenario (new file).
- `package.json` — `test:ui` gains `&& node tests/ui-flashcard-generation.mjs` (one line).

## RED / GREEN evidence (raw logs in this directory)

| # | Log | Command | Exit | Result |
|---|-----|---------|------|--------|
| 1 | `01-red-no-generation-ui.log` | `npm run build:web && node tests/ui-flashcard-generation.mjs` | 1 | RED: `从资料生成` radio did not exist; dialog showed only the manual three-card form and `保存三张卡`. |
| 2 | `02-red-no-task-link.log` | `npm run build:web && node tests/ui-flashcard-generation.mjs` | 1 | RED (after StudySession work): generation completed through the UI, selected-range assertions passed, task center detail showed the job but no `打开卡组` button (job named 资料处理). |
| 3 | `03-green.log` | `npm run build:web && node tests/ui-flashcard-generation.mjs` | 0 | GREEN: `PASS flashcard generation: background deck job, selected-range prompt, task-center reopen`. |
| 4 | `04-typecheck.log` | `npm run typecheck` | 0 | `tsc --noEmit` clean. |
| 5 | `05-regression-ui-learning-overviews.log` | `node tests/ui-learning-overviews.mjs` | 0 | Existing manual-deck / grading / overview flow still passes. |
| 6 | `06-gate-coverage.log` | `node --test tests/gate-coverage.test.mjs` | 0 | 3/3 pass; the new UI scenario is reachable from a script. |

## What the GREEN scenario proves

- Studio pane → `button[aria-label="新建一组"]` → 学习卡片 dialog → 从资料生成.
- `GET /api/sources/{id}` drives the Unicode length (`Array.from(content).length`) and optional range inputs.
- Submit sends `{title, background:true, client_request_id, generate:{source_id,start_char,end_char}}`; the mock provider saw exactly one 学习卡编辑 prompt containing only the selected slice (`KEEP-7412` × 3, no `DROP-9033`) and the chosen range numbers.
- Polling reaches `completed`; `job.result.result_ref.id` opens the deck in the same StudySession (three mock cards, 第 1/3 → 3/3).
- Task center row click → `打开卡组` reopens the same deck (position preserved) with no second model dispatch.

No App.tsx change was required: `{ type: 'study', deckId }` already renders StudySession, and TaskCenter already forwards `{notebookId, target}`.

## Not exercised here

- Failure path UI (job `failed` → `job.error` alert, synchronous 409 via `errorMessage`) and the `停止等待` local-poll cancel are implemented but not asserted by this scenario.
- The full `test:ui` chain was not run (out of scope); only the new scenario, the learning-overviews regression, typecheck and gate coverage were run.
