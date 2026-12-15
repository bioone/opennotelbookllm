# phase3-quiz — the wrong-answer loop (R3-phase3 `task-quiz`, slice 1)

Scope: after a graded quiz attempt, collect each incorrect question once, show
the error cause with its graded explanation and evidence, let the user record a
short 错因 note, offer a clearly-labeled 再练一次, and keep 原答 / 复答 / 提示 /
自评 distinct. Real Electron UI, real SQLite restart.

## Files changed

- `crates/notebook-core/src/quizzes/wrong.rs` (new) — read-time projection of
  `quiz_attempts.result_json` keyed by `(attempt_id, question_id)`; notes and
  re-practice scopes in the existing generic `app_settings(key,value)` store
  (no migration, same host video recovery already uses); resolution derived
  only from a later independent pass.
- `crates/notebook-core/src/quizzes/store.rs` — `load_attempt` carries the
  practice scope; `start_attempt` accepts and validates collected keys; the help
  route accepts `hint|evidence|reasoning|answer` and returns the revealed
  payload only after the row is stored.
- `crates/notebook-core/src/quizzes/routes.rs` — `GET …/wrong-answers`,
  `PUT …/wrong-answers/{attempt}/questions/{question}/note`, optional body on
  `POST …/attempts` (a bodyless POST still starts an ordinary attempt).
- `crates/notebook-core/src/quizzes/backup.rs` — optional `help_tracked`,
  `help_steps`, `wrong_notes` and `practice` fields on a portable attempt. Notes
  and help rows are re-keyed to the restored attempt and the practice scope is
  remapped to the restored source attempt; a legacy bundle without the flag
  keeps imported attempts `unknown` for independent-pass purposes.
- `crates/notebook-core/src/quizzes.rs` — module registration.
- `apps/desktop/electron/policy.cjs` — two allowlist rules for the two new
  renderer routes. Needed so the Electron E2E can reach them; the route-parity
  guard now enforces the decision. Outside the original file ownership list —
  called out below.
- `apps/desktop/src/quizzes/WrongAnswers.tsx` + `wrong-answers.css` (new) — the
  book: rows, quiz/source filters, citation return, note editor, 再练一次.
- `apps/desktop/src/quizzes/AttemptQuestions.tsx` — bounded progressive steps
  (`显示提示` → `查看关键证据` → `查看解题思路`), each server-recorded first;
  focus marker on a re-practice question.
- `apps/desktop/src/quizzes/QuizOverview.tsx`, `QuizStudio.tsx`,
  `quizzes/attempt-questions.css`, `quizzes/studio.css`,
  `apps/desktop/src/types.ts` — book entry points, practice banner, request
  typing.
- `tests/quizzes.test.mjs` — 3 new deterministic tests; `tests/ui-wrong-answers.mjs`
  (new) + `package.json` (`test:ui` registration).

Derived vs stored: the collection, original/retry answers, help steps,
explanation, citations and resolution are all derived from committed rows.
Only the note and the practice scope are mutable, and both live in
`app_settings` under `quiz.error_note.v1:` / `quiz.practice.v1:` keys. A bundle
carries the note, the re-practice scope and the recorded help so the loop (and
the 原答 / 复答 / 提示 separation) survives an export and restore.

## Required behavior, before → after

| # | Before | After |
|---|---|---|
| 1 | no wrong-answer surface (404) | `(attempt_id, question_id)` projection; drafts and correct answers never collected; repeat GET and replaying the same submission keep one entry per key |
| 2 | no book | `GET …/wrong-answers` returns prompt, 原答, 正确答案, explanation, citation snapshots, attempt/revision identity, graded_at; UI filters by quiz/source; 回原文 uses the existing citation resolve path |
| 3 | no 错因 | `PUT …/note` persists/edits/clears a ≤500-char note; original answers untouched; an empty note is null, never a fabricated cause |
| 4 | no retry | `POST …/attempts {re_practice:{attempt_id,question_ids}}` starts one labeled attempt, source untouched, new wrong answer adds its own key; two windows get the same attempt and one collection; regenerated revision → 409 |
| 5 | n/a | 原答/复答/提示/自评 are separate fields; a `known` review event or 熟练 PATCH leaves the book byte-identical; a hinted pass stays unresolved; only an unhinted correct pass resolves |
| 6 | one hint | fixed hint → key evidence → worked reasoning sequence, each recorded through the existing help route (`hint`, new documented `evidence`/`reasoning`); content returned only after recording, no second answer key |
| 7 | no E2E | `tests/ui-wrong-answers.mjs` drives the real modal, restart and dedupe |

## RED (before implementation; old core + old dist)

| log | command | exit | failure |
|---|---|---|---|
| `red-node-wrong-answers.log` | `node --test --test-name-pattern phase3-quiz tests/quizzes.test.mjs` | 1 | both tests fail with `404 not_found` / `接口不存在或已删除` on `GET /api/notebooks/{id}/wrong-answers` |
| `red-ui-wrong-answers.log` | `node tests/ui-wrong-answers.mjs` | 1 | `locator.click: Timeout 12000ms` waiting for the `查看关键证据` step button (progressive steps absent) |

## VERIFY (all exit 0)

| log | command | result |
|---|---|---|
| `verify-cargo-build.log` | `CARGO_BUILD_JOBS=5 cargo build --locked -p open-notebook-core` | 0 |
| `verify-cargo-test.log` | `CARGO_BUILD_JOBS=5 cargo test --locked -p open-notebook-core` | 0 || `verify-node-required.log` | `node --test tests/quizzes.test.mjs tests/learning-objectives.test.mjs tests/review-queue.test.mjs` | 0 (15/15) |
| `verify-typecheck.log` | `npm run typecheck` | 0 |
| `verify-build-web.log` | `npm run build:web` | 0 |
| `verify-ui-wrong-answers.log` | `node tests/ui-wrong-answers.mjs` | 0 |
| `verify-ui-quizzes.log` | `node tests/ui-quizzes.mjs` | 0 |
| `verify-observe.log` | `node agent-handoff/verification/review-64af6e2-20261214/observe.mjs --check` | 0 (11/11) |
| `verify-learning-invariants.log` | `node agent-handoff/verification/review-64af6e2-20261214/learning-invariants.mjs --check` | 0 (6/6) |
| `green-portable-copy.log` | `node --test tests/portable-copy.test.mjs` | 0 (12/12) |
| `verify-guards.log` | `npm run test:guards` | 0 (20/20) |
| `verify-integration.log` | `npm run test:integration` | 0 (531/531) |

Extra quiz-adjacent UI regressions (not in the required list): `ui-review-queue.mjs`
and `ui-learning-objectives.mjs` both print PASS.

## Not run / residual risks

- Not run: the full `npm run test:ui` chain and the §8.2 14/14 gate. The two
  quiz UI scripts, the route-parity guard, guards and the whole integration
  suite were run instead.
- `policy.cjs` is outside the original ownership list; the two allowlist lines
  are the only way the renderer can reach the new routes, and the guard test
  fails if the core and the allowlist disagree.
- Notes, help rows and practice scopes live in `app_settings` and
  `quiz_attempt_help`; deleting a notebook cascades its attempts but not the
  `app_settings` rows (tiny, bounded, read by attempt key only). Notes, help
  history and practice scopes are carried through bundle export/import (tested),
  with new attempt ids.
- A legacy bundle has no `help_tracked` flag, so its imported attempts keep the
  existing conservative `unknown` semantics for independent-pass resolution;
  collected entries, notes and retries still restore.
- Entries are capped at 2,000 (newest kept, `truncated` flag) and 复答 lists at
  20; housekeeping only, no current sample reaches it.
- A question the user never answered in a submitted attempt is still graded
  incorrect by the existing grader and is collected with `未作答`; only a
  question of an unsubmitted attempt is never collected.
- Re-practice of a collected key from an older revision returns 409 after the
  quiz is regenerated rather than drilling the current revision under the same
  question id.
