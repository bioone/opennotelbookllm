# Commands (final state, 2026-12-15)

CARGO_BUILD_JOBS=5 cargo build --locked -p open-notebook-core                                      # exit 0 (final-build.log)
node --test tests/library-index.test.mjs tests/library-search.test.mjs                             # exit 0, 20/20 (green-core-tests.log)
npm run build:web                                                                                   # exit 0 (build-web.log)
node tests/ui-library-lexical.mjs                                                                   # exit 0 (green-ui-lexical.log)
node tests/migrations/workspace-v51.mjs                                                             # exit 0
node tests/migrations/studio-ledger.mjs                                                             # exit 0
node --test tests/ask.test.mjs tests/ask-budget.test.mjs                                            # exit 0, 36/36 (neighbors-tests.log)
CARGO_BUILD_JOBS=5 cargo test --locked -p open-notebook-core --lib retrieval::                      # exit 0, 6/6
node agent-handoff/verification/review-64af6e2-20261214/observe.mjs --check                         # exit 0, 11/11 (observe-check.log)
node agent-handoff/verification/review-64af6e2-20261214/learning-invariants.mjs --check             # exit 0, 6/6 (learning-invariants.log)
node tests/eval/lexical-bench.mjs --smoke --require-background --out smoke-after.json               # exit 0
node tests/eval/lexical-bench.mjs --size 100000 --cold-runs 1 --require-background --out 100k-after.json   # exit 0
node tests/eval/lexical-bench.mjs --size 100000 --cold-runs 1 --require-background --out 100k-repeat.json  # exit 0
