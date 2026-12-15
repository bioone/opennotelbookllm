# R3-T16 baseline (2026-12-15)

- HEAD: 64af6e2b023bcd13d70b737462607632f3d2f976 (64af6e2)
- Worktree: dirty, 858 untracked files (git ls-files --others --exclude-standard)
- Core binary sha256: b26872413c3ee22dc1c61d372bc6533cf6276fc2434d5d0f47b7f9b3dc15a301
  - matches observations.json core (b26872413c3e...)
- check-handoff-consistency.py: exit 0
- check-handoff-consistency.py --self-test: exit 0 (8 injected conflicts rejected)
- cargo build --locked -p open-notebook-core: exit 0 (up-to-date)
- npm run build:web (tsc --noEmit + vite build): exit 0

## 8 scripts (--check), baseline

| script | exit | assertion summary |
|---|---|---|
| review-64af6e2-20261214/observe.mjs | 0 | 11 PASS |
| review-64af6e2-20261214/learning-invariants.mjs | 0 | tests 6/6 true |
| review-20261215-followup/continuity.mjs | 0 | contracts 8/8 true |
| review-20261215-followup/learning-flow.mjs | 0 | contracts 6/6 true |
| review-20261215-followup/desktop-flow.mjs | 0 | checks 3/3 true |
| desktop-audit-20261215/slide-roundtrip.mjs | 1 | 4 pass (valid_and_idempotent, missing_control, saved_page_control, historical_control); 4 fail (no_unverified_pinned_export, deleted_page_stays_deleted, unrelated_page_edit_survives, unchanged_page_identity_preserved) |
| desktop-audit-20261215/measurement-copy.mjs | 1 | 4 pass (point_control, inequality_control, migration_control, share_rating_control); 4 fail (inequality_forms_agree, no_lost_sign, no_truncated_unit, share_resets_study_cursor) |
| desktop-audit-20261215/desktop-plan.mjs | 1 | 2 pass (review_gate_control, source_control); 2 fail (distinct_purposes, no_unfinished_template_export) |

Total: 10 pass / 10 fail, identical names/values to agent-handoff/verification/desktop-audit-20261215/observations.json.
Key observations: pinned pptx?revision=1 returns 200 with "NUMBER-1 98765 ms Data!Z9" while head export returns 409; after edit+delete+plan-regenerate: 6 pages, MY-EDIT-3 gone, PAGE-5 back, unchanged_kept 0/2; negative/inequality/compound cases reproduce as recorded; share copy restores position=3 although first_rating=new.
