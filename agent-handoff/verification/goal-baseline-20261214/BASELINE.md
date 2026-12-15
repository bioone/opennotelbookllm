# Goal baseline · Open Notebook Rust · 2026-12-14

Goal: `mxndsskp-63fb4x` · working dir `E:\electron\notebook\open-notebook-rust` · review baseline `64af6e2b023bcd13d70b737462607632f3d2f976` · SQLite schema v52 / bundle v22.

## 1. Git worktree and breakpoint

- HEAD = `64af6e2` (`feat(r3): close the remaining R3 queue — comparison, UI entries, M5 policies and receipts`). Matches the review baseline exactly.
- Uncommitted state at baseline (no product code changed):
  - modified: `AGENT_START_HERE.md`, `agent-handoff/PI_AGENT_GUIDE.md`, `agent-handoff/PI_AGENT_PROMPT.md`
  - untracked: `agent-handoff/PI_REVIEW_64AF6E2.md`, `agent-handoff/PI_DEEPTUTOR_LOCAL_GAPS.md`, `agent-handoff/verification/review-64af6e2-20261214/`, `agent-handoff/verification/goal-baseline-20261214/`
- Ledger: 35 R3 tickets → 16 `verified`, 19 `in_progress`, 0 `planned`. Breakpoint `checkpoint.ticket = R3-T15`, status `in_progress`, receipt `agent-handoff/verification/gates-20261214/t15/gate-20261214-t15.json`, next command `npm run test:ui`.
- The previous round's WORKLOG describes "all local scope closed", but the latest review (64af6e2) reproduced 12 unmet proposed contracts on this same revision. The review wins; baseline below reconfirms it.

## 2. Required documents — reading record

| # | File | How read |
|---|---|---|
| 1 | `AGENTS.md` | full |
| 2 | `AGENT_START_HERE.md` | full |
| 3 | `agent-handoff/PI_AGENT_PROMPT.md` | full |
| 4 | `agent-handoff/PI_REVIEW_64AF6E2.md` | full (35 KB) |
| 5 | `agent-handoff/PI_DEEPTUTOR_LOCAL_GAPS.md` | full (22 KB) |
| 6 | `agent-handoff/PI_AGENT_GUIDE.md` | §1.3–§9 full; section map for §1–§7 |
| 7 | `agent-handoff/STATE.json` | key fields extracted (current_ticket, next_action, checkpoint, tickets 35, runs 596, schema/bundle) — 314 KB, not read verbatim |
| 8 | `agent-handoff/WORKLOG.md` | latest entries (T31…T35, T15 steps, final + audit-fix, shim note) |
| 9 | `agent-handoff/review/development_backlog.json` | T13–T20/T29 acceptance criteria extracted verbatim |
| 10 | `agent-handoff/review/task_dependency_graph.json` | full |
| 11 | `agent-handoff/review/evaluation_plan.json` | R3-E13…R3-E20 entries + cases extracted |
| 12 | `agent-handoff/contracts/` | README full; CORE headings; STUDIO_LEARNING §B/§C full; RUNTIME headings |

## 3. Base verification — commands and exit codes

Log: [`commands.log`](commands.log) (raw output; console encoding is GBK-mojibake for Chinese, values are ASCII).

| # | Command | Exit | Result |
|---|---|---|---|
| 1 | `python scripts/check-handoff-consistency.py` | 0 | PASS — ledger consistent |
| 2 | `python scripts/check-handoff-consistency.py --self-test` | 0 | PASS — 8/8 injected conflicts rejected |
| 3 | `cargo build --locked -p open-notebook-core` | 0 | OK (1 pre-existing dead-code warning: `EvidenceKind::ReadingDone`/`SelfRated` never constructed) |
| 4 | `node agent-handoff/verification/review-64af6e2-20261214/observe.mjs --check` | 1 | 2 PASS / 9 FAIL |
| 5 | `node agent-handoff/verification/review-64af6e2-20261214/learning-invariants.mjs --check` | 1 | 3 PASS / 3 FAIL |

## 4. 17 proposed contracts — reconfirmed baseline (5 pass / 12 unmet)

Identical to `PI_REVIEW_64AF6E2.md` §6 and `PI_DEEPTUTOR_LOCAL_GAPS.md` §1. No fixes have landed since the review.

| Check | Script | Now | Observed (current) | Fix target (ticket) |
|---|---|---|---|---|
| T15-version-control | observe | PASS | wrong version → 404 | keep |
| T15-conversion | observe | FAIL | `['comparable']` for bogus ×1000 conversion | server-side original + unit rule; reject mismatch (T15) |
| T15-duplicate | observe | FAIL | B vs B → `['comparable']` | locator dedupe, independent-support minimum (T15) |
| T15-missing | observe | FAIL | B + null → `['comparable']` | two-sided evidence required (T15) |
| T16-invalid-facts | observe | FAIL | page 999 + absent quote reviewed & exportable | content/locator validation binds seen revision (T16) |
| T17-unlinked | observe | FAIL | 1 call, A marker sent after unlink | dispatch-time scope recheck, 0 calls (T17) |
| T17-tail | observe | FAIL | fabricated citation accepted, 2 lines | validate excerpt against actually sent slice (T17) |
| T20-cap-control | observe | PASS | 0-limit report blocked 409, 0 calls | keep |
| T20-budget | observe | FAIL | `learning-decks` generate: 1 call, 1 deck, count 0 at limit 0 | route through Studio admission/ledger 409 (T20) |
| T18-identity | observe | FAIL | list row `notebook_id == goal_id` | correct column mapping (T18) |
| T19-stale | observe | FAIL | 3/3 stale yet `independent_count=3`, queue `developing` | effective-evidence projection (T18/T19) |
| T19-read-does-not-shift-due-or-append | learning-invariants | FAIL | 3 due dates; decision rows 1,2,3 | stable anchor / idempotent materialization (T19) |
| T19-past-defer-rejected | learning-invariants | FAIL | past `until_ms` accepted | server-time validation 400/422 (T19) |
| T19-future-control | learning-invariants | PASS | future defer accepted, no due change | keep |
| T20-idempotent-control | learning-invariants | PASS | same request_id retry → same event | keep |
| T20-history-control | learning-invariants | PASS | revision 2 keeps event on revision 1 | keep |
| T20-stale-view-cannot-grade-new-revision | learning-invariants | FAIL | revision-1 grading accepted after edit to r2 | CAS → 409, no write (T20) |

Additional review findings on the same revision (not in the 17): workspace/portable-copy drops learning goals on import (§3.6); index/search performance gaps (§4); desktop reachability and other ticket-level items (see `PI_REVIEW_64AF6E2.md`).

## 5. Next steps (task `task-contract`)

Parallel workstreams, each with isolated worktree, disjoint file ownership:
1. comparison — `research_reports/comparison.rs` (T15-conversion/duplicate/missing)
2. podcast — `podcast.rs`, `podcast/*`, `PodcastStudio.tsx` (T17-unlinked/T17-tail)
3. learning decks — `learning.rs` + Studio admission/ledger (T20-budget)
4. learning evidence — `learning/{objectives,review_queue,review_events,policy}.rs` (T18-identity, T19-stale, T19-read, T19-past-defer, T20-stale-grade)
5. slides — `slides/content_plan.rs`, `slides.rs`, `SlideEditor.tsx` (T16-invalid-facts)

Integrator merges patches, rebuilds once, reruns both diagnostics (expect 17/17), then the targeted regression suites before updating `STATE.json`/`WORKLOG.md`.
