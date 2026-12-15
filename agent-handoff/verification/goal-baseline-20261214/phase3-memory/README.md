# phase-3 task-memory evidence (可检查的个性化)

Scope: one notebook's opt-in learning memory, inspected/edited/deleted from a new
desktop panel, stored in the generic `app_settings(key,value)` store, and
injected into real model requests with a captured provider request as proof.
Reference read-only: `DeepTutor-main/deeptutor/services/memory/ops.py` (batch
add/edit/delete validation; this slice keeps the per-op rules and the
"conflicting op rejects the batch" spirit via single-op routes).

No DB migration: the whole document is one JSON value at
`memory.v1:<notebook_id>`; missing means `enabled=false, entries=[]`.

## Files changed (owned surface only)

| File | Change |
|---|---|
| `crates/notebook-core/src/memory.rs` | NEW: storage, validation, routes, injection block |
| `crates/notebook-core/src/lib.rs` | one `mod memory;` line |
| `crates/notebook-core/src/api.rs` | one `.merge(crate::memory::routes())` line (flagged) |
| `crates/notebook-core/src/notebook_chat.rs` | load the block with the turn inputs; pass it to `prompt_with_memory` (flagged) |
| `crates/notebook-core/src/notebook_chat/settings.rs` | `prompt_with_memory`; `None` renders the pre-memory strings byte-for-byte |
| `crates/notebook-core/src/ask.rs` | synthesis input gets `learning_memory` only when exactly one notebook is scoped (flagged) |
| `apps/desktop/src/LearningMemory.tsx` | NEW panel (off state, keyboard opt-in, add/edit/toggle/delete/clear) |
| `apps/desktop/src/App.tsx` | import + modal type + header button + modal render (minimal) |
| `apps/desktop/src/types.ts` | `LearningMemory`, `LearningMemoryEntry` |
| `apps/desktop/electron/policy.cjs` | 6 allowlist rules (flagged) |
| `package.json` | register `tests/memory.test.mjs` in `test:integration`, `tests/ui-learning-memory.mjs` in `test:ui` (flagged) |
| `tests/memory.test.mjs` | NEW API suite (5 tests) |
| `tests/ui-learning-memory.mjs` | NEW Electron E2E (7 PASS lines) |

## Before -> after per requirement

1. Opt-in default off: GET returns `enabled=false, entries=[]`; UI says
   `学习记忆已关闭…`; only the explicit enable button/PUT flips it; with the flag
   on but no entries the request is unchanged (asserted).
2. Entries + provenance: `{id,text<=500,kind,provenance,source_ref,enabled,stale,
   created_at,updated_at}`; list/add/edit/delete/toggle/clear; `from_note` /
   `from_objective` require a same-notebook source at creation and are marked
   `stale` (excluded from injection) when that source is deleted — the rule is
   stated in the UI and the record is never silently pruned; everything survives
   restart (`app_settings`).
3. Provable request effect: captured mock-provider system message contains
   `[LEARNING_MEMORY] … [/LEARNING_MEMORY]` with the entry text; absent after
   edit-to-other-text, absent after delete, absent after disable, present again
   after re-enable (no restart); entry id never appears in the body; cap is 12
   entries / 1600 bytes and is exposed as `injection.max_entries/max_bytes`;
   another notebook's unique marker never appears (chat + Ask).
4. Inspect/edit semantics: every action is asserted at API level on the next
   request; the E2E does the same through the panel.
5. Isolation: all routes are `/api/notebooks/{notebook_id}/…`, unknown notebook
   and foreign entry/source ids are 404; library-wide or multi-notebook Ask gets
   no block; single-source chat is deliberately not scoped for this slice.
6. Electron E2E: default-off text, keyboard-only opt-in (Tab + Enter), add, ask
   (marker in reply and captured request), edit -> ask, delete -> ask absent,
   real app restart persistence, other notebook's marker excluded.

Off-path preservation: `tests/memory.test.mjs` compares the JSON of the first
off request with a later off request and requires byte equality; Ask omits the
`learning_memory` key entirely when off.

## RED -> GREEN

- RED `red-node-memory.log`: 5 tests / 0 pass / 5 fail — every route returned
  `404 接口不存在或已删除` before the core was built.
- RED `red-ui-learning-memory.log`: E2E failed at seed time with the same 404.
- GREEN `green-node-memory.log`: 5/5 pass → `final-node-group.log` 51/51 (with
  chat-settings, ask, streaming).
- GREEN `final-ui-learning-memory.log`: 7 PASS lines, exit 0 →
  `green-ui-chat-settings.log` still passes.
- Diagnostics: `observe-check.log` 11/11 PASS, exit 0; `learning-invariants-
  check.log` 6/6 true, exit 0 (combined 17/17).

## Commands and exit codes

See `commands.log`. All required VERIFY commands ended with exit 0; extra
regression: `cargo test -p open-notebook-core --lib` 294/294,
`npm run test:guards` 20/20, `desktop.test.mjs` 20/20, `route-parity` allowlist
green.

## Residual risks / Not Run

- Derived entries can be created and are fully covered through the API, but the
  panel itself only creates `user_entered` entries (creating derived ones from
  the objectives/notes panels was out of the owned surface).
- Memory is not carried by notebook copy / workspace backup, consistent with the
  other `app_settings` slices; deleting a notebook leaves its UUID-keyed
  document orphaned (also consistent with journal/relations).
- A 1600-byte block plus a very small window can still fail the existing
  precheck with the existing "shorten the question/settings" message; the cap
  bounds the block but does not auto-shrink below it.
- Source chat (`/api/sources/{id}/chat`) does not use memory.
- The full §8.2 gate (`gate-8.2.sh`), full `test:integration` 549 and full
  `test:ui` were not run for this slice; the required commands plus targeted
  regressions above were.
