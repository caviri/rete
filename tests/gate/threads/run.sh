#!/usr/bin/env bash
# The threads tier: the threaded engine against the single-threaded one in Chromium.
# Its own tier, never part of a plain gate.sh run (it needs docs/rete_wasm_threads*,
# which only the nightly build produces):
#   bash tests/gate/threads/run.sh                 the correctness harness (check_engine.mjs)
#   bash tests/gate/threads/run.sh --playground    + the playground's engine choice (check_playground.mjs)
#   bash tests/gate/threads/run.sh --bench         the measurements instead (bench_threads.mjs)
#   bash tests/gate/gate.sh --threads [same flags]
# The browser runs in one 4 GB Playwright container (named $THREADS_NAME-<mode>, default
# rete-threads). RETE_THREADS is the pool size (default 4).
set -euo pipefail
export MSYS_NO_PATHCONV=1 MSYS2_ARG_CONV_EXCL='*'
ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/../../.." && pwd)"
NAME="${THREADS_NAME:-rete-threads}"
MODE=engine
BIG=0
for a in "$@"; do
  case "$a" in
    --playground) MODE=playground ;;
    --bench) MODE=bench; BIG=1 ;;
    *) echo "unknown flag: $a" >&2; exit 2 ;;
  esac
done
for f in rete_wasm_threads.js rete_wasm_threads_bg.wasm rete_wasm_threads_worker.js; do
  [ -f "$ROOT/docs/$f" ] || { echo "docs/$f is missing: build it with docker compose run --rm wasm-threads (scripts/build_wasm_threads.sh)" >&2; exit 2; }
done

# --- the fixtures ---------------------------------------------------------------------
# Built once from tracked generators (fixtures.sh needs cargo, so it runs in the dev
# service, the repo's convention); skipped when they are already in tests/gate/.cache.
OUT="$ROOT/tests/gate/.cache/threads"
have=1
for f in ev.rete evfat.rete tiny.rete; do [ -f "$OUT/$f" ] || have=0; done
[ "$BIG" = 1 ] && [ ! -f "$OUT/ev1m.rete" ] && have=0
if [ "$have" = 0 ]; then
  ARGS=()
  [ "$BIG" = 1 ] && ARGS+=(--big)
  # THREADS_FIXTURES_RUN replaces the launcher where compose is unavailable.
  # shellcheck disable=SC2086
  ${THREADS_FIXTURES_RUN:-docker compose run --rm -T dev} bash tests/gate/threads/fixtures.sh ${ARGS[@]+"${ARGS[@]}"}
fi

# --- the browser --------------------------------------------------------------------
CHECKS="check_engine.mjs"
[ "$MODE" = playground ] && CHECKS="check_engine.mjs check_playground.mjs"
[ "$MODE" = bench ] && CHECKS="bench_threads.mjs"
rc=0
docker run --rm --name "$NAME-$MODE" -m 4g --shm-size=1g   -e RETE_THREADS="${RETE_THREADS:-4}" -e RETE_BENCH_THREADS="${RETE_BENCH_THREADS:-2,4,8}"   -e RETE_BENCH_REPS="${RETE_BENCH_REPS:-5}" -e RETE_BENCH_PATH="${RETE_BENCH_PATH:-lazy}" -e RETE_BENCH_CASES="${RETE_BENCH_CASES:-}" -e RETE_BENCH_LIMITS="${RETE_BENCH_LIMITS:-}" -e RETE_BENCH_BASELINE="${RETE_BENCH_BASELINE:-}" -e RETE_BENCH_LATENCY="${RETE_BENCH_LATENCY:-40}"   -v "$ROOT:/work" -w /work/tests/gate mcr.microsoft.com/playwright:v1.49.0-jammy   bash -c '[ -d node_modules/playwright ] || npm ci --no-audit --no-fund >/dev/null 2>&1; rc=0; for c in $0; do node threads/$c || rc=$?; done; exit $rc' "$CHECKS" || rc=$?
exit "$rc"
