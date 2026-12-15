#!/usr/bin/env bash
set -u
cd /e/electron/notebook/open-notebook-rust
E=agent-handoff/verification/pi-round-20261215/portable-copy
cp "$E/portable-copy-red.rs" crates/notebook-core/src/portable_copy.rs
build() {
  for i in 1 2 3 4 5; do
    if cargo build --locked -p open-notebook-core > "$E/red-build.log" 2>&1; then return 0; fi
    sleep 15
  done
  return 1
}
if build; then
  node agent-handoff/verification/review-20261215-followup/learning-flow.mjs > "$E/red-learning-flow.log" 2>&1
  echo $? > "$E/red-learning-flow.exit"
else
  echo "RED BUILD FAILED" > "$E/red-learning-flow.log"
  echo 99 > "$E/red-learning-flow.exit"
fi
cp "$E/portable_copy.fixed.rs" crates/notebook-core/src/portable_copy.rs
build && echo "restored and rebuilt" >> "$E/red-build.log" || echo "RESTORE BUILD FAILED" >> "$E/red-build.log"
