# phase3-quick — P1 #1–#3 (G47/G49, G56, G57)

Scope: review-queue suggestion executable, plan-mode slide creation on desktop,
reorder syncing `outline.plan.pages`. Files changed:

- `apps/desktop/src/LearningGoals.tsx` (suggestion buttons + target lookup)
- `apps/desktop/src/SlideEditor.tsx` (mode choice + plan creation)
- `apps/desktop/src/App.tsx` (minimal wiring: onOpenQuiz / onOpenSourceEvidence)
- `crates/notebook-core/src/slides.rs` (bind plan page ids at generate; permute plan pages at reorder)
- `tests/ui-review-queue.mjs`, `tests/ui-slide-plans.mjs`, `tests/slide-plans.test.mjs`

## RED (before implementation)

| log | command | exit | failure |
|---|---|---|---|
| `red-node-slide-plans.log` | `node --test tests/slide-plans.test.mjs` | 1 | `plan pages follow the reordered pages by identity`: actual `[null ×5]` vs expected reversed page ids |
| `red-ui-slide-plans.log` | `node tests/ui-slide-plans.mjs` | 1 | `locator.check` timeout waiting for the `计划式` creation radio |
| `red-ui-review-queue.log` | `node tests/ui-review-queue.mjs` | 1 | `locator.click` timeout waiting for button `独立检验 掌握响应时间条件` |

## GREEN (after implementation)

| log | command | exit |
|---|---|---|
| `green-node-slide-plans.log` | `node --test tests/slide-plans.test.mjs` | 0 (7/7) |
| `green-build-web.log` | `npm run build:web` | 0 |
| `green-ui-slide-plans.log` | `node tests/ui-slide-plans.mjs` | 0 |
| `green-ui-review-queue.log` | `node tests/ui-review-queue.mjs` | 0 |

## VERIFY (task command list)

| log | command | exit |
|---|---|---|
| `verify-cargo-build.log` | `CARGO_BUILD_JOBS=5 cargo build --locked -p open-notebook-core` | 0 |
| `verify-node-tests.log` | `node --test tests/slide-plans.test.mjs tests/slides.test.mjs tests/pptx-structure.test.mjs tests/learning-objectives.test.mjs tests/review-queue.test.mjs` | 0 (21/21) |
| `verify-typecheck.log` | `npm run typecheck` | 0 |
| `verify-build-web.log` | `npm run build:web` | 0 |
| `verify-ui-slide-plans.log` | `node tests/ui-slide-plans.mjs` | 0 |
| `verify-ui-review-queue.log` | `node tests/ui-review-queue.mjs` | 0 |
| `verify-ui-learning-objectives.log` | `node tests/ui-learning-objectives.mjs` | 0 |
| `verify-observe.log` | `node agent-handoff/verification/review-64af6e2-20261214/observe.mjs --check` | 0 (11/11) |
| `verify-learning-invariants.log` | `node agent-handoff/verification/review-64af6e2-20261214/learning-invariants.mjs --check` | 0 (6/6) → 11 + 6 = 17/17 diagnostics |
| `extra-ui-slide-outline.log` | `node tests/ui-slide-outline.mjs` (legacy two-page path unchanged) | 0 |
| `extra-cargo-slides-tests.log` | `cargo test -p open-notebook-core --lib slides::` | 0 (16/16) |
