#!/usr/bin/env bash
# Build the ASYNCIFY variant of rete-wasm: every remote range read goes through one
# async import (env.rete_fetch_ranges = a Promise.all of fetch), and Binaryen's
# Asyncify pass makes the synchronous engine SUSPEND/RESUME around it — concurrent
# reads with NO SharedArrayBuffer / cross-origin isolation (works on a static CDN).
#
# Output: web/pkg-nomodules-async/ — a SEPARATE artifact; the default web/pkg-nomodules
# (built by build_playground.py) is untouched. Load it only behind the Settings toggle.
#
# Hard-won toolchain facts (see dev/asyncify-wbg-probe + the async-asyncify-reads memo):
#   * Asyncify CANNOT instrument functions with reference types (externref). The
#     default wasm-bindgen ABI (Rust 1.82+) uses externref for JsValue, so the asyncify
#     pass dies with "Asyncify does not yet support non-number types, like references".
#   * Fix: disable the `reference-types` target feature. But the PRECOMPILED wasm std
#     still carries it, so you must recompile std too → nightly + `-Z build-std`.
#   * Keep `multivalue` ON (don't add `,-multivalue`): the multi-value String-return ABI
#     is what lets the worker call the wasm-bindgen glue wrapper repeatedly in the
#     suspend/rewind loop safely (the unwind pass reads+frees a harmless [0,0]).
#   * The async import must be declared `#[link(wasm_import_module = "env")] extern "C"`
#     in lib.rs (feature = "asyncify") so rust-lld emits it as an import, not a symbol.
#
# Run in the rete-asyncify image (FROM rete-dev + nodejs + binaryen):
#   docker run --rm --user root -v D:/pro/rete:/work -w /work rete-asyncify:latest \
#     bash scripts/build_playground_async.sh
set -euo pipefail
cd "$(dirname "$0")/.."

# Pinned in scripts/wasm_nightly_pin.sh (and baked into .devcontainer/Dockerfile).
# Generation must never install or float a toolchain at runtime: that would make
# a release depend on the build date.
source scripts/wasm_nightly_pin.sh
command -v node >/dev/null || { echo "node is required (use the devcontainer image)" >&2; exit 1; }
command -v wasm-opt >/dev/null || { echo "wasm-opt is required (use the devcontainer image)" >&2; exit 1; }
rustup run "$ASYNCIFY_TOOLCHAIN" rustc --version >/dev/null 2>&1 || {
  echo "$ASYNCIFY_TOOLCHAIN is required (rebuild the devcontainer image)" >&2
  exit 1
}
rustup target list --toolchain "$ASYNCIFY_TOOLCHAIN" --installed \
  | grep -qx wasm32-unknown-unknown || {
    echo "wasm32-unknown-unknown is missing for $ASYNCIFY_TOOLCHAIN" >&2
    exit 1
  }

# A target dir of its own — never one a host build has used (see
# scripts/wasm_target_dir.sh), and a different one from the plain builds', since
# this is a different configuration entirely: nightly, RUSTFLAGS, -Z build-std.
# One purpose per dir is what keeps that file's contamination check meaningful.
# Byte-neutral, measured: this build alone in an empty dir reproduces CI's
# uploaded rete_wasm_bg.wasm exactly (10,408,069 B, 2c20d2ca…), so it does not
# depend on the plain builds having run in the same dir first, the way CI's
# single-dir layout would otherwise let it.
source scripts/wasm_target_dir.sh   # cwd is the repository root (the cd above)
export CARGO_TARGET_DIR="$RETE_WASM_ASYNC_TARGET_DIR"

# The wasm-bindgen CLI pinned to Cargo.lock; no download (see the file). A no-op
# when build_wasm.sh already decided and exported RETE_WASM_PACK_MODE.
source scripts/wasm_bindgen_pin.sh

export RUSTFLAGS="-Ctarget-feature=-reference-types"   # NOT -multivalue (see above)
rustup run "$ASYNCIFY_TOOLCHAIN" wasm-pack build crates/rete-wasm \
  --mode "$RETE_WASM_PACK_MODE" --target no-modules --out-dir ../../web/pkg-nomodules-async \
  --no-opt -- --features asyncify -Z build-std=panic_abort,std

RAW=web/pkg-nomodules-async/rete_wasm_bg.wasm
node -e "const m=new WebAssembly.Module(require('fs').readFileSync('$RAW'));if(WebAssembly.Module.imports(m).some(i=>/externref/.test(i.name)))throw new Error('externref still present — asyncify will fail');console.log('externref gone, env.rete_fetch_ranges import present')"

# -O1 is part of the Asyncify pass, not a separate clean-up: at -O0 the pass
# leaves every instrumented function with its spill locals unmerged, and a wasm
# frame is as large as its locals. The query parser recurses about a dozen
# functions for each nested call, so `IF(…, IF(…, …))` twenty deep ended the
# browser's stack ("Maximum call stack size exceeded") where the plain build
# takes 280. With -O1 the two builds reach the same depth and the file is 7.5 MB
# instead of 17.4 MB. Optimizing in a second wasm-opt run is not the same: it
# reaches 79. tests/gate/checks/check_nested_calls.mjs holds the depth.
wasm-opt --asyncify --pass-arg=asyncify-imports@env.rete_fetch_ranges,env.rete_file_len -O1 "$RAW" -o "$RAW.async"
mv "$RAW.async" "$RAW"
echo ">> asyncified: $(stat -c%s "$RAW") bytes; asyncify control fns: $(node -e "const m=new WebAssembly.Module(require('fs').readFileSync('$RAW'));console.log(WebAssembly.Module.exports(m).filter(e=>/asyncify/.test(e.name)).map(e=>e.name).join(', '))")"
# Record the engine source this package came from (it is gitignored, so nothing
# else can say): the gate's G0 compares it with the checkout.
node scripts/engine_stamp.mjs stamp web/pkg-nomodules-async
