#!/usr/bin/env bash
# Build the playground's JPEG XL decoder (web/jxl-rgba: jxl-oxide to raw sRGB
# RGBA) into docs/vendor/rete-jxl-rgba-<version>/: the wasm-bindgen glue, the
# wasm, SOURCE.txt (what was built, with which tools, the files' SHA-256) and
# THIRD-PARTY-LICENSES.txt (every crate compiled into the wasm, with its
# licence texts). In the dev image, from the repository root:
#   docker compose run --rm dev bash scripts/build_jxl_rgba.sh
# Then put the two SHA-256 it prints into JXL_OXIDE in web/playground-src/app.js
# and rebuild the playground (build_playground.py checks that they agree).
set -euo pipefail
cd "$(dirname "$0")/.."

CRATE=web/jxl-rgba
VERSION="$(awk -F'"' '/^version = / { print $2; exit }' "$CRATE/Cargo.toml")"
OUT="docs/vendor/rete-jxl-rgba-$VERSION"
TARGET_DIR="${CARGO_TARGET_DIR:-target}/jxl-rgba"
# jxl-oxide has wasm SIMD paths; its own npm build enables them the same way.
# Every browser that needs this decoder (Chrome, Firefox) runs wasm SIMD.
FLAGS="-C target-feature=+simd128"

LOCKED="$(awk '/^name = "wasm-bindgen"$/ { getline; gsub(/"/, "", $3); print $3; exit }' "$CRATE/Cargo.lock")"
FOUND="$(wasm-bindgen --version 2>/dev/null | awk '{ print $2 }' || true)"
if [[ "$FOUND" != "$LOCKED" ]]; then
  echo "wasm-bindgen CLI ${FOUND:-absent}, $CRATE/Cargo.lock needs $LOCKED (use the dev image)" >&2
  exit 1
fi

RUSTFLAGS="$FLAGS" cargo build --locked --release --target wasm32-unknown-unknown \
  --manifest-path "$CRATE/Cargo.toml" --target-dir "$TARGET_DIR"
rm -rf "$OUT"
wasm-bindgen --target web --no-typescript --out-dir "$OUT" \
  "$TARGET_DIR/wasm32-unknown-unknown/release/rete_jxl_rgba.wasm"

cargo metadata --locked --format-version 1 --filter-platform wasm32-unknown-unknown \
  --manifest-path "$CRATE/Cargo.toml" > "$TARGET_DIR/metadata.json"
python3 - "$TARGET_DIR/metadata.json" "$OUT/THIRD-PARTY-LICENSES.txt" <<'PY'
# The crates the wasm is built from: the root's normal dependencies, followed
# through the resolved graph. Build- and dev-dependencies, and proc-macros with
# what only they use, run at compile time and leave no code in it.
import json, pathlib, sys
meta = json.load(open(sys.argv[1], encoding="utf-8"))
pkgs = {p["id"]: p for p in meta["packages"]}
nodes = {n["id"]: n for n in meta["resolve"]["nodes"]}
root = meta["resolve"]["root"]
def proc_macro(i):
    return any("proc-macro" in t["kind"] for t in pkgs[i]["targets"])
seen, todo = set(), [root]
while todo:
    n = nodes[todo.pop()]
    for d in n["deps"]:
        if any(k["kind"] is None for k in d["dep_kinds"]) and d["pkg"] not in seen and not proc_macro(d["pkg"]):
            seen.add(d["pkg"])
            todo.append(d["pkg"])
out = ["Crates compiled into rete_jxl_rgba_bg.wasm, with their licences.", ""]
for p in sorted((pkgs[i] for i in seen), key=lambda p: p["name"]):
    out.append(f"{p['name']} {p['version']}  ({p['license']})  {p.get('repository') or ''}".rstrip())
def licence_files(p):
    d = pathlib.Path(p["manifest_path"]).parent
    return sorted(f for f in d.iterdir() if f.is_file() and f.name.upper().startswith(("LICENSE", "LICENCE", "COPYING", "NOTICE")))
for p in sorted((pkgs[i] for i in seen), key=lambda p: p["name"]):
    files, note = licence_files(p), ""
    if not files:
        # alloc-stdlib ships none; its sibling from the same repository, under
        # the same licence, does. Anything else stops the build.
        twin = next((q for q in (pkgs[i] for i in seen) if q is not p and q.get("repository")
                     and q.get("repository") == p.get("repository") and q["license"] == p["license"]
                     and licence_files(q)), None)
        if twin is None:
            sys.exit(f"{p['name']} {p['version']} ships no licence file: add its text by hand")
        files, note = licence_files(twin), f" (the crate ships none; this is {twin['name']}'s, same repository and licence)"
    for f in files:
        out += ["", "=" * 78, f"{p['name']} {p['version']}: {f.name}{note}", "=" * 78, "",
                f.read_text(encoding="utf-8", errors="replace").rstrip()]
pathlib.Path(sys.argv[2]).write_text("\n".join(out) + "\n", encoding="utf-8", newline="\n")
print(f">> {len(seen)} crates in THIRD-PARTY-LICENSES.txt")
PY

JS_SHA="$(sha256sum "$OUT/rete_jxl_rgba.js" | cut -d' ' -f1)"
WASM_SHA="$(sha256sum "$OUT/rete_jxl_rgba_bg.wasm" | cut -d' ' -f1)"
cat > "$OUT/SOURCE.txt" <<EOF
rete-jxl-rgba $VERSION: the playground's JPEG XL decoder, built by
scripts/build_jxl_rgba.sh from $CRATE (Apache-2.0, like rete) and the crates in
$CRATE/Cargo.lock, chief among them jxl-oxide 0.12.6 by Wonwoo Choi
(https://github.com/tirr-c/jxl-oxide, MIT OR Apache-2.0) with its moxcms colour
management. THIRD-PARTY-LICENSES.txt lists every crate compiled in, with its
licence texts.

rustc        $(rustc --version)
wasm-bindgen $FOUND
RUSTFLAGS    $FLAGS

sha256  rete_jxl_rgba.js       $JS_SHA
sha256  rete_jxl_rgba_bg.wasm  $WASM_SHA
EOF
ls -l "$OUT"
echo "JXL_OXIDE in web/playground-src/app.js:"
echo "  dir: \"vendor/rete-jxl-rgba-$VERSION/\""
echo "  js: \"$JS_SHA\""
echo "  wasm: \"$WASM_SHA\""
