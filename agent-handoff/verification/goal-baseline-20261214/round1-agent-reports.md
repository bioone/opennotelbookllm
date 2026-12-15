# Round-1 agent reports — T15 / T16 / T20-desktop UI (2026-12-14)

Full evidence lives in each worktree's `test-output/` and the integration dirs under this folder.

## T15 comparison agent (task 8b8b3b3d, 139 tool uses, 31% context)

**Status: complete.** Files: `research_reports/comparison.rs` (server-side resolution, claim verification, dedupe), `research_reports.rs` (+`mod measurements`), NEW `research_reports/measurements.rs` (188 lines, registered rules + scanner + 5 unit tests), `tests/comparison.test.mjs` (two superseded assertions updated to the server-recompute contract; xlsx export/unpack assertions untouched; new failing-first contract test).

Checks: `T15-conversion` `['comparable']` FAIL → HTTP 400 PASS; `T15-duplicate` → `not_comparable` PASS; `T15-missing` → `not_comparable` PASS; `T15-version-control` stays 404.

Commands (all exit 0 unless noted): worktree build (SHA `183adc6d…`), `observe --check` (T15×4 PASS, others still failing under other owners), `tests/comparison.test.mjs` 3/3, `data-tables+research-reports+ask+spreadsheet` 71/71, `cargo test` 382 passed / 0 failed / 2 ignored.

Residual: registered units normalize regardless of reported unit (unit mismatch now only for unregistered units — intended, new test); page-less range locator on multi-page sources → 400 (unit-tested only); desktop consumer not updated (additive fields).

## T16 slides agent (task 765e21e1, 214 tool uses, 37% context)

**Status: complete.** Files: NEW `slides/plan_check.rs` (pinned-parse page+quote validation, whitespace-insensitive, first occurrence, `quote_occurrence`/`quote_repeats`, numbers must name a real sheet, 4 unit tests), `slides.rs` (creation/edit 400 on bad evidence; review requires `base_revision` — missing 400, stale 409, repeat idempotent; generate/export/pinned-export 409 on unverifiable evidence; unlinked/changed sources stale approval; invalid stored plans read `stale`; pages carry `creative`), `citation_resolve.rs` (shared `squash()`), `SlideEditor.tsx` (review sends `{base_revision}`), `tests/slide-plans.test.mjs` (+191, 3 contract tests), UI/PPTX fixtures adapted with assertions kept.

Checks: `T16-invalid-facts` FAIL → PASS; scenario now `{blocked_at_creation:400}`.

Commands: worktree build exit 0 (needed the env workaround), RED `slide-plans` 4 pass/3 fail captured, `slide-plans+slides+pptx` 13/13, `citation-locator+video+short-videos` 51/51, `artifacts+artifact-export` 10/10, lib tests 16/16, `ui-slide-plans`/`ui-slide-outline`/`ui-artifact-history` all PASS.

Residual: literal `cargo build` needs the host env workaround (not code); `ui-explainer-video` not run; no Office/visual PPTX inspection; review now requires `base_revision` (pre-existing invalid plans read `stale`).

## T20 desktop UI agent (task 99cbc256, 77 tool uses, 14% context)

**Status: DONE.** Files: `StudySession.tsx` (创建方式 radio: manual unchanged / 从资料生成; source-length fetch; background POST with `client_request_id`; 800 ms bounded job poll with progress/error; opens `result_ref.id` deck; 停止等待 cancels local poll), `job-status.ts` (`learning_deck → 学习卡组`), `catalog.ts` (`taskLink` → `{type:'study', deckId}`), `package.json` (one test:ui append), NEW `tests/ui-flashcard-generation.mjs`.

RED: generation radio absent (timeout); after only StudySession work, generation completed but task center had no 打开卡组 (RED 2). GREEN after the mapping: generation through the UI, selected-range prompt asserted, task center reopens the same deck without a second dispatch.

Commands: RED1/RED2 exit 1, GREEN 0, `typecheck` 0, `ui-learning-overviews` 0, `gate-coverage` 0. Evidence: `t20-desktop/` (8 logs + SUMMARY.md + patch). App.tsx did not need changes; failure UI/停止等待 implemented but not asserted.
