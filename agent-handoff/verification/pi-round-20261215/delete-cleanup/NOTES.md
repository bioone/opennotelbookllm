# delete-cleanup — R3-T22/T18–20 notebook deletion ownership (2026-12-15)

Scope: delete a notebook and remove every learning row it provably owns in the
same transaction, keep the historical delete preview shape, and report (never
delete) rows whose owner cannot be proven. Working tree shared with other agents.

## Result

| Contract (script) | Before | After |
|---|---|---|
| `no_orphaned_learning_settings` (continuity --check) | false — after deleting A the read-only DB still held `memory.v1:<A>`, `learning.journal.v1:<A>:2026-12-14`, `learning.relations.v1:<A>` and both texts | true — after delete keys `[]`, both texts absent, A API 404, sibling intact |
| `delete_control` (continuity --check) | true | true |
| `no_orphan_wrong_answer_note` (learning-flow --check) | false — `deleted_book_wrong_note_rows=1` | true — `deleted_book_wrong_note_rows=0` |

`node …/continuity.mjs --check` exit 0 (all 8 contracts true).
`node …/learning-flow.mjs --check` exit 1 only for
`same_history_same_decision` and `no_current_credit_for_removed_basis` (T18–20
agent's contracts, not this task); `no_orphan_wrong_answer_note=true`.

## Files changed

Owned:
- `crates/notebook-core/src/memory.rs` — `count_notebook`, `purge_notebook`,
  `count_orphans`, `known_notebooks`; `#[cfg(test)] mod tests` with the two
  rollback tests.
- `crates/notebook-core/src/learning/journal.rs` — `KEY_PREFIX` const,
  `count_notebook`, `purge_notebook`, `count_orphans`.
- `crates/notebook-core/src/learning/relations.rs` — `count_notebook` (edges),
  `purge_notebook`, `count_orphans`.
- `crates/notebook-core/src/quizzes/wrong.rs` — `WrongCounts`, `WrongOrphans`,
  `count_notebook`, `purge_notebook`, `orphan_inventory`.
- `crates/notebook-core/src/api.rs` — only the delete handler and the delete
  preview: `delete_notebook_rows` (transaction body), new `delete_notebook`,
  `DeletePreviewQuery`, extended `notebook_delete_preview`.
- `tests/memory.test.mjs`, `tests/learning-relations.test.mjs`,
  `tests/quizzes.test.mjs` — one A/B deletion test each; existing assertions
  untouched.

Isolated addition required by the spec:
- `crates/notebook-core/src/learning/objectives.rs` — **only at the end of the
  file**: `purge_help_for_notebook`, `count_help_for_notebook`,
  `count_orphan_help`. Another agent edits other parts of this file.

Unavoidable wiring outside the owned list (disclosed):
- `crates/notebook-core/src/learning.rs` — 3 additive `pub(crate) use` lines.
- `crates/notebook-core/src/quizzes.rs` — 1 additive `pub(crate) use` line.
  Rust privacy hides `learning::journal|relations|objectives` and
  `quizzes::wrong` from `api.rs` (private submodules of private parent
  modules), so `api.rs` cannot name the module entry points without a re-export
  in the aggregator. No other content in those two files changed. The
  alternative (raw key SQL in `api.rs`) would violate the review's "do not
  scatter key formats in api.rs/store.rs" rule.

No migration, no schema change, no new table or column.

## Key-ownership design (purge counts it, no text matching)

Each module owns its key format and resolves ownership first:

- memory `memory.v1:<notebook_id>` — exact key; purge deletes that row.
- journal `learning.journal.v1:<notebook_id>:<day>` — prefix
  `<key(notebook_id,"")>*`; purge deletes those rows.
- relations `learning.relations.v1:<notebook_id>` — exact key; purge deletes
  the document row (corrupt documents are removed by key, because the key
  proves ownership).
- wrong-answer notes `quiz.error_note.v1:<attempt_id>:<question_id>` — the
  owned attempt ids are enumerated (`quiz_attempts` join `quizzes` where
  `quizzes.notebook_id`), keys are parsed and only keys whose attempt id is in
  that set are deleted, one exact key at a time.
- re-practice scopes `quiz.practice.v1:<quiz_id>:<attempt_id>` — the owned quiz
  ids are enumerated first; only keys whose quiz id is in that set are deleted.
- help rows `quiz_attempt_help(attempt_id, question_id, kind, created_at)` —
  `DELETE … WHERE attempt_id IN (SELECT a.id FROM quiz_attempts a JOIN quizzes
  q ON q.id=a.quiz_id WHERE q.notebook_id=?)`.
A key that cannot be resolved to an owned attempt/quiz is never deleted.

All purges run inside the same `db.transaction()` as
`DELETE FROM notebooks`, so a failure rolls the whole deletion back and the
notebook stays readable.

## Evidence

- `red-continuity.log`, `red-learning-flow.log` — pre-fix observations, exit 0
  (no `--check`), showing the surviving rows/note.
- `green-continuity.log` — `--check` exit 0, ownership `before.keys` (3 rows,
  texts present) → `after.keys=[]`.
- `green-learning-flow.log` — `--check` exit 1 (other agents' two contracts),
  `no_orphan_wrong_answer_note=true`, `deleted_book_wrong_note_rows=0`.
- `formal-memory.log` 6/6, `formal-learning-relations.log` 7/7,
  `formal-quizzes.log` 8/8 — all exit 0.
- `consumer-delete-preview.log` — existing `tests/core-integration.test.mjs`
  exact-shape deepEqual on the 4-field preview still passes (1/1).
- `green-rust-rollback.log` — `cargo test --locked -p open-notebook-core --lib
  memory::tests` 2/2 exit 0.
- `build-core.log` exit=0, `core-bin.sha256`, `git-status-owned.txt`,
  `commands.jsonl`.

### Before/after row counts (from the formal A/B tests)

- memory.test: preview `memory_entries=2`, `journal_rows=1`; after delete A all
  `app_settings` rows containing A's id = 0; sibling rows byte-identical.
- learning-relations.test: preview `relations_edges=1`; after delete A's
  relation document row = 0, sibling document byte-identical; a seeded orphan
  document `learning.relations.v1:<missing>` survives and stays reported.
- quizzes.test: preview `quizzes=1`, `attempts=2`, `wrong_answer_notes=1`,
  `practice_scopes=1`, `help_rows=1`; DELETE response reports the same purge
  counts; after delete A keys with A's attempt/quiz ids = 0, A help rows = 0;
  sibling note/practice/help rows byte-identical; seeded orphan
  note/practice/help rows survive and stay reported.

### Interrupted-transaction evidence (Rust)

`memory::tests::an_interrupted_notebook_deletion_rolls_back_every_owned_row`
seeds one notebook with one row of every kind and installs a `BEFORE DELETE ON
notebooks` trigger that aborts after all purges have run. `delete_notebook_rows`
inside a transaction returns an error, the transaction is dropped, and A is
still readable with memory/journal/relations/note/practice/help rows present;
after dropping the trigger the same call commits and removes exactly A's rows,
leaving B intact.

## Delete preview extension

`GET /api/notebooks/{id}/delete-preview` keeps its exact four historical fields.
`GET …/delete-preview?include=learning` (or `include=all`) additionally returns
`learning_cleanup` with `memory_entries`, `journal_rows`, `relations_edges`,
`quizzes`, `attempts`, `wrong_answer_notes`, `practice_scopes`, `help_rows`,
and a separate `orphan_candidates` object (`wrong_answer_notes`,
`practice_scopes`, `help_rows`, `notebook_documents`).

The opt-in exists because `tests/core-integration.test.mjs` asserts the four
fields with `deepEqual`: an unconditional new top-level field would break an
existing consumer. The subtest was re-run and still passes.

`orphan_candidates` is a global read-only inventory of the database: rows whose
attempt/quiz/notebook no longer exists cannot be attributed to a live notebook,
so they are counted by kind and never deleted, including by this deletion.
`notebook_documents` sums the memory/journal/relations documents whose embedded
notebook id is gone (pre-fix leftovers).

## Verified scope

- `cargo build --locked -p open-notebook-core` (exit 0, 2 pre-existing warnings).
- `continuity.mjs` RED/GREEN and `learning-flow.mjs` RED/GREEN as above.
- `tests/memory.test.mjs`, `tests/learning-relations.test.mjs`,
  `tests/quizzes.test.mjs` full runs.
- Targeted `core-integration.test.mjs` delete-preview subtest.
- Two targeted Rust unit tests (only `memory::tests`, not a workspace gate).

## Not run / residual risks

- Full `cargo test` workspace, `test:integration`, `test:ui` full gates: the
  integrator runs them.
- Other agents' contracts in `learning-flow.mjs` remain false; their modules
  were not touched. `portable_copy.rs` was being edited concurrently by the T23
  agent during this work, so two `learning-flow` attempts failed to start on a
  stale binary before the final successful run.
- `count_notebook` for memory/relations is lenient: a damaged document reports
  0 entries/edges, but the purge still removes it by key; the DELETE response
  is the authoritative purge count. This keeps a damaged document from blocking
  the deletion of its notebook.
- Orphan rows created by deletions before this fix are not automatically
  cleaned: only a live notebook's deletion removes owned rows; the inventory
  reports the remainder. Migrating/backing up/rolling back those leftovers is
  out of scope and not attempted on real user data.
- The preview opt-in is documented here; the desktop dialog still reads the
  four historical fields and was not modified (not owned here).
