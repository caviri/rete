#!/usr/bin/env bash
# The threads tier's data, built from a tracked generator and a tracked source:
#   tests/gate/.cache/threads/ev.rete     200,000 events, 20,000 people (1.06 M triples)
#   tests/gate/.cache/threads/tiny.rete   tests/gate/fixtures/worldcup2026.nt (7 triples)
#   tests/gate/.cache/threads/evfat.rete  500,000 events, 20,000 people: past the 8 MiB a lazy open fetches whole,
#                                         so a query on it really reads over HTTP Range (the limit tests of check_engine.mjs)
#   with --big: ev1m.rete                 1,000,000 events, 50,000 people (5.15 M triples), for bench_threads.mjs
# Needs the rete CLI: RETE_CLI, else target/release/rete, else it is built with cargo.
# Runs where cargo is (the dev image); run.sh starts that container.
set -euo pipefail
ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/../../.." && pwd)"
OUT="$ROOT/tests/gate/.cache/threads"
mkdir -p "$OUT"
BIG=0
for a in "$@"; do [ "$a" = "--big" ] && BIG=1; done

CLI="${RETE_CLI:-}"
if [ -z "$CLI" ]; then
  cargo build --release -q -p rete-cli --manifest-path "$ROOT/Cargo.toml"
  CLI="${CARGO_TARGET_DIR:-$ROOT/target}/release/rete"
fi

build() { # build <events> <people> <out.rete>
  local nt="$OUT/events-$1.nt"
  node "$ROOT/tests/gate/threads/gen_events.mjs" "$nt" "$1" "$2"
  "$CLI" build "$nt" -o "$3" --no-pyramid --memory-budget-mb 1500 >/dev/null
  rm -f "$nt"
}
[ -f "$OUT/ev.rete" ] || build 200000 20000 "$OUT/ev.rete"
[ -f "$OUT/evfat.rete" ] || build 500000 20000 "$OUT/evfat.rete"
[ -f "$OUT/tiny.rete" ] || "$CLI" build "$ROOT/tests/gate/fixtures/worldcup2026.nt" -o "$OUT/tiny.rete" >/dev/null
if [ "$BIG" = 1 ] && [ ! -f "$OUT/ev1m.rete" ]; then build 1000000 50000 "$OUT/ev1m.rete"; fi
ls -la "$OUT"
