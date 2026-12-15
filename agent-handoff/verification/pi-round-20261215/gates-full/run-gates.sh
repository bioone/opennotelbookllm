#!/usr/bin/env bash
# R3 §8.2 full gate — bash port of the PI_AGENT_GUIDE template.
# Usage: bash agent-handoff/verification/pi-round-20261215/gates-full/run-gates.sh [ticket]
# Runs serially, stops on the first non-zero step, and writes one commands.jsonl
# record per step (argv, exit, log path, core sha256, log sha256).
set -u
ROOT="$(cd "$(dirname "$0")"/../../../.. && pwd)"
cd "$ROOT" || exit 2
TICKET="${1:-R3-T15}"
STAMP="$(date -u +%Y%m%d-%H%M%S)"
OUT="$ROOT/agent-handoff/verification/pi-round-20261215/gates-full/$STAMP"
mkdir -p "$OUT" || exit 2
export PYTHONIOENCODING=utf-8
unset ELECTRON_RUN_AS_NODE ON_CORE_BIN CARGO_TARGET_DIR ON_INSTALLER ON_INSTALLER_SHA256
unset ON_TEST_V50_BIN ON_TEST_V51_BIN ON_EVAL_PROVIDER_BASE_URL ON_EVAL_CHAT_MODEL ON_EVAL_API_KEY ON_EVAL_ALLOW_REMOTE 2>/dev/null || true
BINARY="$ROOT/target/debug/open-notebook-core.exe"
HEAD="$(git rev-parse HEAD)"
git status --short --branch > "$OUT/status-before.txt" 2>&1

record() { # name argv... exit
  local name="$1"; shift
  local code="$1"; shift
  local log="$OUT/$name.log"
  local sha="" lsha=""
  [ -f "$BINARY" ] && sha="$(sha256sum "$BINARY" | cut -d' ' -f1)"
  [ -f "$log" ] && lsha="$(sha256sum "$log" | cut -d' ' -f1)"
  python - "$TICKET" "$name" "$code" "$log" "$sha" "$lsha" "$@" <<'PY' >> "$OUT/commands.jsonl"
import json,sys
ticket,name,code,log,sha,lsha=sys.argv[1:7]
argv=sys.argv[7:]
print(json.dumps({"ticket":ticket,"step":name,"argv":argv,"cwd":__import__('os').getcwd(),
  "head":__import__('subprocess').run(['git','rev-parse','HEAD'],capture_output=True,text=True).stdout.strip(),
  "exit_code":int(code),"core_after_sha256":sha,"log":log,"log_sha256":lsha},ensure_ascii=False))
PY
}

run() { # name argv...
  local name="$1"; shift
  echo "== $name: $*"
  "$@" > "$OUT/$name.log" 2>&1
  local code=$?
  record "$name" "$code" "$@"
  if [ "$code" -ne 0 ]; then
    echo "FAIL $name exit=$code log=$OUT/$name.log"
    exit "$code"
  fi
  echo "ok   $name"
}

run handoff python scripts/check-handoff-consistency.py
run selftest python scripts/check-handoff-consistency.py --self-test
run buildCore cargo build --locked -p open-notebook-core
run rust cargo test --locked --workspace --no-fail-fast
run rebuild cargo build --locked -p open-notebook-core
run fresh node --input-type=module -e "import './tests/fixtures.mjs'"
run typecheck npm run typecheck
run buildWeb npm run build:web
run guards npm run test:guards
run integration npm run test:integration
run desktop npm run test:desktop
run baseline npm run test:baseline
run release npm run test:release
# test:ui must not see ELECTRON_RUN_AS_NODE (fixtures.electronEnv also deletes it).
run ui env -u ELECTRON_RUN_AS_NODE npm run test:ui
echo "ALL 14 STEPS PASSED — $OUT"
