#!/usr/bin/env bash
# Round-1 agent patch extraction.
#
# Each fix agent works in an isolated git worktree under E:/electron/notebook/.tmp/wt/<name>,
# detached at 64af6e2. This script turns each worktree's changes into a patch against HEAD,
# excluding the read-only review assets that were copied in and any scratch files.
#
# Usage:  bash extract-patches.sh          # writes patches under round1-patches/
#         (then inspect; apply with git apply into the main tree)
set -uo pipefail

MAIN="/e/electron/notebook/open-notebook-rust"
WT="/e/electron/notebook/.tmp/wt"
OUT="$MAIN/agent-handoff/verification/goal-baseline-20261214/round1-patches"
mkdir -p "$OUT"

for n in t15 t17 t20 t18 t16; do
  d="$WT/$n"
  [ -d "$d" ] || { echo "$n: missing worktree"; continue; }
  # Include new files in the diff (intent-to-add). Harmless inside the throwaway worktree.
  git -C "$d" add -N . >/dev/null 2>&1 || true
  git -C "$d" diff HEAD -- . \
    ':(exclude)agent-handoff/verification/review-64af6e2-20261214' \
    ':(exclude)agent-handoff/verification/goal-baseline-20261214' \
    ':(exclude)agent-handoff/PI_REVIEW_64AF6E2.md' \
    ':(exclude)agent-handoff/PI_DEEPTUTOR_LOCAL_GAPS.md' \
    ':(exclude)*.log' \
    ':(exclude)*.bat' \
    ':(exclude)*.cmd' \
    > "$OUT/$n.patch"
  files=$(grep -c '^diff --git' "$OUT/$n.patch" || true)
  echo "$n: $files files, $(wc -c < "$OUT/$n.patch") bytes -> $OUT/$n.patch"
done

echo
echo "Dry-run apply check against the main tree (does not modify it):"
for n in t15 t17 t20 t18 t16; do
  [ -s "$OUT/$n.patch" ] || continue
  if git -C "$MAIN" apply --check --whitespace=nowarn "$OUT/$n.patch" 2>"$OUT/$n.applycheck"; then
    echo "$n: applies cleanly"
  else
    echo "$n: CONFLICT — see $OUT/$n.applycheck"
    grep -m3 'error:' "$OUT/$n.applycheck" || true
  fi
done
