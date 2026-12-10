#!/usr/bin/env bash
# Build the THREADED browser engine: the same rete-wasm with the `threads`
# feature (rayon on a pool of Web Workers over one shared WebAssembly memory,
# wasm-bindgen-rayon). A SEPARATE artifact next to the default engine, never a
# replacement for it: the default page stays single-threaded and `file://`-able,
# and the playground / the JS client pick this one at runtime only on a
# cross-origin-isolated page (docs/parallel-browser.md).
#
# Output:
#   web/pkg-threads/                     the wasm-pack package, stamped (rete-build.json)
#   docs/rete_wasm_threads.js            the glue, a plain ES module
#   docs/rete_wasm_threads_bg.wasm       the engine
#   docs/rete_wasm_threads_worker.js     the pool worker
# (the last three are the tracked artifacts: scripts/stage_threads_artifacts.mjs)
#
# Run it through scripts/build_wasm.sh, which calls it with the others, or alone:
#   docker compose run --rm -e RETE_SOURCE_REVISION=$(git rev-parse HEAD) wasm-threads
#
# What it needs and why (the dev image has all of it; nothing is downloaded):
#   * the pinned nightly with rust-src (scripts/wasm_nightly_pin.sh). The precompiled
#     wasm32 std has no atomics, and a std without them cannot be linked into a
#     shared memory: `-Z build-std` recompiles it for `+atomics`.
#   * RUSTFLAGS: `+atomics,+bulk-memory,+mutable-globals` and the linker
#     arguments that make the memory SHARED, IMPORTED and BOUNDED, and export the
#     symbols wasm-bindgen's thread transform patches (`__heap_base`, the TLS
#     set). Without `--shared-memory --import-memory` the module comes out with a
#     private memory and the pool's workers cannot attach to it — this is what the
#     first scaffold of this script got wrong (it produced a module that looked
#     right and failed at the first worker with a DataCloneError).
#   * the wasm-bindgen CLI pinned to Cargo.lock, as for every other engine.
#
# No wasm-opt: the image's Binaryen (v108) cannot even parse a module built with
# a current nightly's std (`--no-opt`, as the Asyncify build's first stage).
#
# RETE_WASM_THREADS_MAX_MEMORY (bytes, default 2 GiB) is the ceiling of the shared
# memory. A shared memory must declare one, and the browser reserves address space
# for it, so it is lower than the 4 GiB a default engine can grow to. It is part
# of the output: change it and the bytes change.
set -euo pipefail
cd "$(dirname "$0")/.."

source scripts/wasm_nightly_pin.sh
command -v wasm-pack >/dev/null || { echo "wasm-pack is required (use the devcontainer image)" >&2; exit 1; }
command -v node >/dev/null || { echo "node is required (use the devcontainer image)" >&2; exit 1; }
rete_require_wasm_nightly

source scripts/wasm_target_dir.sh
source scripts/wasm_bindgen_pin.sh
export CARGO_TARGET_DIR="$RETE_WASM_THREADS_TARGET_DIR"

RUSTFLAGS="-C target-feature=+atomics,+bulk-memory,+mutable-globals"
for arg in \
  --shared-memory \
  --import-memory \
  "--max-memory=$RETE_WASM_THREADS_MAX_MEMORY" \
  --export=__heap_base \
  --export=__data_end \
  --export=__wasm_init_tls \
  --export=__tls_size \
  --export=__tls_align \
  --export=__tls_base; do
  RUSTFLAGS="$RUSTFLAGS -C link-arg=$arg"
done
export RUSTFLAGS

echo ">> threaded engine: $RETE_WASM_NIGHTLY, target dir $RETE_WASM_THREADS_TARGET_DIR, max memory $RETE_WASM_THREADS_MAX_MEMORY"
rm -rf web/pkg-threads
rustup run "$RETE_WASM_NIGHTLY" wasm-pack build crates/rete-wasm \
  --mode "$RETE_WASM_PACK_MODE" --target web --out-dir ../../web/pkg-threads \
  --no-opt -- --features threads -Z build-std=panic_abort,std

# Record the engine source this package came from (it is gitignored, so nothing
# else can say): the gate's G0 compares it with the checkout.
node scripts/engine_stamp.mjs stamp web/pkg-threads
# The tracked, host-servable copy (and the check that the memory really is shared).
node scripts/stage_threads_artifacts.mjs
