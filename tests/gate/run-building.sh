#!/usr/bin/env bash
# The FZK-Haus browser checks, all of them, locally before a PR (CI does not run them: its runners have no GPU). Paste the table it prints in the PR.
#   bash tests/gate/run-building.sh                  on the GPU (default; this machine: WSL2, an NVIDIA card through D3D12)
#   bash tests/gate/run-building.sh --swiftshader    software WebGL, for a machine without a GPU (slower: about an hour)
#   bash tests/gate/run-building.sh --only=facade,depth --workers=2      extra arguments go to run-building.mjs
# One container, 4 GB. The page reads the published data; to try an unpublished version mount its folder and set FZK_SYSTEMS_DIR (or WEATHER, LAND), e.g.
#   FZK_EXTRA='-v /path/to/systems:/systems:ro -e FZK_SYSTEMS_DIR=/systems' bash tests/gate/run-building.sh
# FZK_NAME names the container (default fzk-building-<pid>).
set -euo pipefail
ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
GL=(--gpus all -e GALLIUM_DRIVER=d3d12 -e MESA_D3D12_DEFAULT_ADAPTER_NAME=NVIDIA -e LD_LIBRARY_PATH=/usr/lib/wsl/lib -v /usr/lib/wsl:/usr/lib/wsl:ro -e FZK_GL=gpu)
ARGS=()
for a in "$@"; do if [ "$a" = "--swiftshader" ]; then GL=(-e FZK_GL=swiftshader); else ARGS+=("$a"); fi; done
# shellcheck disable=SC2086
MSYS_NO_PATHCONV=1 docker run --rm --name "${FZK_NAME:-fzk-building-$$}" --memory 4g "${GL[@]}" ${FZK_EXTRA:-} \
  -v "$ROOT:/work" -w /work/tests/gate mcr.microsoft.com/playwright:v1.49.0-jammy \
  bash -c '[ -d node_modules/playwright ] || npm ci --no-audit --no-fund >/dev/null; node run-building.mjs "$@"' run-building ${ARGS[@]+"${ARGS[@]}"}
