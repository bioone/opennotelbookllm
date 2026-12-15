#!/usr/bin/env bash
# Round-1 final verification after all agent patches are applied and the core is rebuilt.
# Runs the two independent-review diagnostics plus the review's minimal regression set
# and the ticket-level suites. Does NOT run the full 8.2 gate (use gate-8.2.sh for that).
#
# Usage: bash verify-round1.sh
set -uo pipefail

ROOT=/e/electron/notebook/open-notebook-rust
cd "$ROOT" || exit 2
L=agent-handoff/verification/goal-baseline-20261214/round1-final-verify
mkdir -p "$L"

step() {
  local name=$1; shift
  local log="$L/$name.log"
  echo "== $name =="
  "$@" > "$log" 2>&1
  local code=$?
  echo "   exit=$code  ($log)"
  echo "$name exit=$code" >> "$L/summary.txt"
  return 0
}

: > "$L/summary.txt"
date -u +"run started %Y-%m-%dT%H:%M:%SZ" >> "$L/summary.txt"
git rev-parse HEAD >> "$L/summary.txt"

# 1. The two independent-review diagnostics: both must exit 0 now.
step observe        bash -c 'node agent-handoff/verification/review-64af6e2-20261214/observe.mjs --check'
step learning-invariants bash -c 'node agent-handoff/verification/review-64af6e2-20261214/learning-invariants.mjs --check'

# 2. The review's minimal regression set (tests/studio-jobs.mjs is the review's name for
#    the studio learning jobs suite; run whichever exists).
REGRESSION=(tests/comparison.test.mjs tests/slide-plans.test.mjs tests/pptx-structure.test.mjs
  tests/podcast-segments.test.mjs tests/learning-objectives.test.mjs tests/review-queue.test.mjs
  tests/learning-flashcards.test.mjs tests/learning-deck-budget.test.mjs tests/portable-copy.test.mjs
  tests/ask-budget.test.mjs tests/library-index.test.mjs tests/library-search.test.mjs)
[ -f tests/studio-jobs.mjs ] && REGRESSION+=(tests/studio-jobs.mjs)
[ -f tests/studio-learning-jobs.mjs ] && REGRESSION+=(tests/studio-learning-jobs.mjs)
step minimal-regression bash -c "node --test --test-concurrency=2 ${REGRESSION[*]}"

# 3. Static gates and the ticket-level Electron suites.
step typecheck bash -c 'npm run typecheck'
step guards    bash -c 'npm run test:guards'
step build-web bash -c 'npm run build:web'
for ui in ui-comparisons ui-quizzes ui-learning-overviews ui-slide-plans ui-podcast-lines ui-portable-copy; do
  step "ui-$ui" bash -c "node tests/$ui.mjs"
done

echo
echo "Summary:"
cat "$L/summary.txt"
echo
echo "Any non-zero exit in summary.txt means the corresponding evidence must be read before proceeding."
