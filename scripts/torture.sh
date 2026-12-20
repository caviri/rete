#!/usr/bin/env bash
# SQLite/TH3/SQLLogicTest-inspired exhaustive torture test runner.
#
# CI's `torture` job runs the same harness in standard mode (with --locked and
# the release CLI as RETE_BIN); this script is for running it yourself, in any
# mode. Runs directly with local `cargo` when available, or
# falls back to the prebuilt `kato-blob-dev:latest` container when `cargo` is
# absent (or when `RETE_TORTURE_DOCKER=1` is set).
#
# Examples:
#   bash scripts/torture.sh --mode fast
#   bash scripts/torture.sh --mode standard --suite playground --suite operations
#   bash scripts/torture.sh --mode soak --seed 1337 --json

set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"

use_docker="${RETE_TORTURE_DOCKER:-0}"
if [ "$use_docker" != "1" ] && ! command -v cargo >/dev/null 2>&1; then
  use_docker=1
fi

if [ "$use_docker" = "1" ]; then
  if ! command -v docker >/dev/null 2>&1; then
    echo "error: neither cargo nor docker is available on PATH" >&2
    exit 1
  fi
  image="${RETE_TORTURE_IMAGE:-kato-blob-dev:latest}"
  vol="${RETE_TORTURE_VOLUME:-rete-torture-target}"
  registry_vol="${RETE_CARGO_REGISTRY_VOLUME:-rete-cargo-registry}"
  root_host="$(cd "$ROOT" && { pwd -W 2>/dev/null || pwd; })"
  MSYS_NO_PATHCONV=1 MSYS2_ARG_CONV_EXCL='*' docker volume create "$vol" >/dev/null
  MSYS_NO_PATHCONV=1 MSYS2_ARG_CONV_EXCL='*' docker run --rm --user root \
    -v "$root_host:/work" \
    -v "$registry_vol:/usr/local/cargo/registry" \
    -v "$vol:/target" \
    -e CARGO_TARGET_DIR=/target \
    -w /work \
    "$image" \
    cargo run --release --manifest-path /work/tests/torture/Cargo.toml -- "$@"
else
  exec cargo run --release --manifest-path "$ROOT/tests/torture/Cargo.toml" -- "$@"
fi
