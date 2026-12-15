#!/usr/bin/env bash
# PI_AGENT_GUIDE §8.2 Windows full gate — bash (git-bash) port of the manual's
# PowerShell template. Serial, stops at the first failing step, writes one log
# per step plus a commands.jsonl receipt in the same shape the earlier gates use.
#
# Usage:  bash gate-8.2.sh <TICKET> [optional-run-dir]
# Example: bash gate-8.2.sh R3-T15
#
# Notes:
# - Run from a clean terminal; this script unsets ON_* overrides like the manual does.
# - Finite steps and exit codes; a missing log or exit code is treated as unverified.
# - `test:ui` is run with ELECTRON_RUN_AS_NODE removed (see AGENT_START_HERE.md).
set -uo pipefail

TICKET=${1:?usage: gate-8.2.sh <ticket> [run-dir]}
SCRIPT_DIR=$(cd "$(dirname "$0")" && pwd)
ROOT=$(cd "$SCRIPT_DIR/../../.." && pwd)
cd "$ROOT" || exit 2

[ -f agent-handoff/STATE.json ] && [ -f Cargo.lock ] || { echo "请先进入 open-notebook-rust 仓库根目录（当前 $ROOT）"; exit 2; }
command -v python >/dev/null || { echo "python missing"; exit 2; }
command -v cargo >/dev/null || { echo "cargo missing"; exit 2; }
command -v node >/dev/null || { echo "node missing"; exit 2; }

STAMP=$(date +%Y%m%d-%H%M%S)
RUN=${2:-agent-handoff/verification/gates-$(date +%Y%m%d)/$TICKET/$STAMP}
mkdir -p "$RUN"
HEAD=$(git rev-parse HEAD)
BIN="target/debug/open-notebook-core.exe"
sha() { if [ -f "$1" ]; then sha256sum "$1" | cut -d' ' -f1; else echo ""; fi; }

# Same environment hygiene as the manual: no leaked overrides, no private token dirs.
unset ON_CORE_BIN CARGO_TARGET_DIR ON_INSTALLER ON_INSTALLER_SHA256 \
      ON_TEST_V50_BIN ON_TEST_V51_BIN ON_EVAL_PROVIDER_BASE_URL ON_EVAL_CHAT_MODEL \
      ON_EVAL_API_KEY ON_EVAL_ALLOW_REMOTE 2>/dev/null || true

git status --short --branch > "$RUN/status-before.txt" 2>&1 || true

run_step() {
  local name=$1; shift
  local log="$RUN/$name.log"
  local start end code core logsha
  start=$(date -u +%Y-%m-%dT%H:%M:%SZ)
  echo "== $name: $* =="
  "$@" > "$log" 2>&1
  code=$?
  end=$(date -u +%Y-%m-%dT%H:%M:%SZ)
  core=$(sha "$BIN"); logsha=$(sha "$log")
  python - "$TICKET" "$name" "$ROOT" "$HEAD" "$start" "$end" "$code" "$core" "$log" "$logsha" "$@" \
    >> "$RUN/commands.jsonl" <<'PY'
import json, sys
(ticket, step, cwd, head, started, ended, code, core, log, logsha) = sys.argv[1:11]
argv = sys.argv[11:]
print(json.dumps({
    "ticket": ticket, "step": step, "argv": argv, "cwd": cwd, "head": head,
    "started_utc": started, "ended_utc": ended, "exit_code": int(code),
    "core_after_sha256": core or None, "log": log, "log_sha256": logsha,
}, ensure_ascii=False), flush=True)
PY
  echo "   exit=$code  log=$log"
  if [ "$code" -ne 0 ]; then
    echo "FAILED step '$name' (exit $code) — 保留日志并修复后用新运行目录重跑完整流程"
    exit "$code"
  fi
}

run_step handoff    python scripts/check-handoff-consistency.py
run_step selftest   python scripts/check-handoff-consistency.py --self-test
run_step buildCore  cargo build --locked -p open-notebook-core
run_step rust       cargo test --locked --workspace --no-fail-fast
run_step rebuild    cargo build --locked -p open-notebook-core
run_step fresh      node --input-type=module -e "import './tests/fixtures.mjs'"
run_step typecheck  npm run typecheck
run_step buildWeb   npm run build:web
run_step guards     npm run test:guards
run_step integration npm run test:integration
run_step desktop    npm run test:desktop
run_step baseline   npm run test:baseline
run_step release    npm run test:release
run_step ui         env -u ELECTRON_RUN_AS_NODE npm run test:ui

echo
echo "命令执行完毕，待核对断言、跳过项及覆盖范围。日志目录 $RUN"
