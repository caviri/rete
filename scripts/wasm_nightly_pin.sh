# shellcheck shell=bash
# Sourced (never executed) by scripts/build_wasm.sh, build_playground_async.sh
# and build_wasm_threads.sh. The ONE place the pinned nightly of the two engine
# variants that need `-Z build-std` is named:
#
#   - the Asyncify engine (web/pkg-nomodules-async)
#   - the threaded engine (web/pkg-threads)
#
# Both build std from source for a target-feature set the precompiled std does
# not have, which only a nightly with the `rust-src` component can do. The date
# is fixed so a release never depends on the day it was built on, and the
# toolchain is baked into the dev image (ARG ASYNCIFY_NIGHTLY in
# .devcontainer/Dockerfile — the same date; the scripts stop, naming the image
# rebuild, when it is missing) so nothing is installed or downloaded at build
# time. Moving it is two edits: this default and that ARG.
#
# ASYNCIFY_TOOLCHAIN is the old name of the same variable and is still honoured.
RETE_WASM_NIGHTLY="${RETE_WASM_NIGHTLY:-${ASYNCIFY_TOOLCHAIN:-nightly-2026-07-01}}"
ASYNCIFY_TOOLCHAIN="$RETE_WASM_NIGHTLY"
export RETE_WASM_NIGHTLY ASYNCIFY_TOOLCHAIN

# Stop, naming the fix, unless the pinned nightly is installed with rust-src and
# the wasm target. Call it from a script that needs the nightly.
rete_require_wasm_nightly() {
  rustup run "$RETE_WASM_NIGHTLY" rustc --version >/dev/null 2>&1 || {
    echo "$RETE_WASM_NIGHTLY is required (rebuild the devcontainer image: docker compose build dev)" >&2
    return 1
  }
  rustup target list --toolchain "$RETE_WASM_NIGHTLY" --installed | grep -qx wasm32-unknown-unknown || {
    echo "wasm32-unknown-unknown is missing for $RETE_WASM_NIGHTLY" >&2
    return 1
  }
  rustup component list --toolchain "$RETE_WASM_NIGHTLY" --installed | grep -q '^rust-src' || {
    echo "rust-src is missing for $RETE_WASM_NIGHTLY (-Z build-std needs it)" >&2
    return 1
  }
}

# The ceiling of the threaded engine's shared memory, in bytes (default 2 GiB):
# a shared WebAssembly memory has to declare its maximum, the browser reserves
# address space for it, and it is part of the build's bytes. See
# scripts/build_wasm_threads.sh.
RETE_WASM_THREADS_MAX_MEMORY="${RETE_WASM_THREADS_MAX_MEMORY:-2147483648}"
export RETE_WASM_THREADS_MAX_MEMORY
