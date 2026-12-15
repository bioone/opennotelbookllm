# T17 podcast agent report (worktree .tmp/wt/t17) — 2026-12-14

Retrieved from agent task 55b1912f-64f4-435 (229 tool uses, 44% context, ~50 min).

## Status: DONE — T17-unlinked and T17-tail PASS; full podcast regression green

**Files changed** (nothing committed)
- NEW `crates/notebook-core/src/podcast/scope.rs` — explicit scope freeze (`briefing|sources|notebook`, tolerant legacy decode), dispatch slicing with sent-slice recording, citation check against actually-sent text, `stale`/`verify_unchanged`.
- `crates/notebook-core/src/podcast.rs` — dispatch-time link re-check in `admit`; evidence_excerpt validated against sent slices; versions captured before the call and verified at publish; whole-notebook fallbacks removed.
- `crates/notebook-core/src/podcast/outline.rs` — `scope::freeze` at creation; exposes `scope_mode`.
- `apps/desktop/src/PodcastStudio.tsx` (+40), `apps/desktop/src/App.tsx` (+1) — explicit picker (仅简报 / 仅所选资料 / 本笔记本全部资料), sends `scope` (+`source_ids`).
- `tests/podcast-segments.test.mjs` (+255, 7 contract tests); `tests/podcast-voice.test.mjs` setup now passes explicit `source_ids` (was relying on the removed fallback; assertions unchanged).
- Integrator follow-up: `tests/ui-podcast-voice.mjs` also needed the explicit scope selection (only failure in the first full gate) — now selects 仅所选资料 + both 地标来源 checkboxes; passes.

**Checks before → after** (observe `--check`)

| Check | Before | After |
|---|---|---|
| T17-unlinked | 1 call, marker sent, 2 lines | 0 calls, marker not sent, 0 lines, job 409, stale true |
| T17-tail | 1 call, 2 lines, needs_review | 1 call, marker not sent, 0 lines, `needs_correction` |
| podcast_omitted | notebook marker sent | briefing-only, no notebook marker |

**RED** (baseline binary): all 7 new tests failed (unlink/delete missing rejection; tail saved 2 fabricated lines; omitted scope sent `NOTEBOOK-ONLY-MARKER-5566`; notebook scope froze `[]`; version-change race completed instead of failed). GREEN: 7/7.

**Commands (worktree; TEMP/TMP redirected for the enterprise temp policy)**

| Command | Exit |
|---|---|
| build (cold 2m29s; final no-op) | 0 / 0 |
| observe `--check` | 1 (other groups failing under other owners) — T17-unlinked/T17-tail PASS |
| `podcast-segments + podcast` | 0 — 16 pass |
| `podcast-playback + podcast-voice` | 0 — 4 pass |
| `podcast-recording` | 0 — 2 pass |
| typecheck / build:web / guards | 0 / 0 / 0 (20 pass) |
| `ui-podcast-lines` | 0 — 6 scenario PASS lines |

**Residual / Not Run**
- No automated Electron test for the UI *create-flow* picker itself (typechecked + built; API contract covered).
- Old episodes with empty/legacy scope regenerate briefing-only until the user re-selects (intended; schema stays v52).
- Build on this host requires the TEMP/TMP redirect (enterprise policy), not a code issue.
