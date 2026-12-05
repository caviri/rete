#!/usr/bin/env python3
"""Build the self-contained Lombardi drawing experiment → docs/lombardi.html.

The page redraws Mark Lombardi's network drawings as vectors, reading every
node, arc and card live out of `lombardi.rete` over HTTP range. Like the yasgui
IDE it ships as ONE file:

  - the wasm-bindgen *no-modules* rete glue (global ``wasm_bindgen``), inlined
    and reused as the first half of the worker source,
  - the rete ``.wasm`` engine, base64-embedded,
  - the engine worker, shared VERBATIM with yasgui (web/yasgui-src/worker.js) —
    RemoteGraph reads over synchronous XHR, which only a worker may do,
  - the page's own app.js.

Rebuild the wasm first if the engine changed:
  wasm-pack build crates/rete-wasm --target no-modules --out-dir ../../web/pkg-nomodules

A change to the page alone (app.js, the template, the traced positions) does not
need an engine build: `--engine-from docs/lombardi.html` lifts the glue and the
wasm out of the page as it stands and rebuilds everything else around them.
"""
import argparse
import base64
import datetime
import json
import pathlib
import re
import subprocess
import sys

ROOT = pathlib.Path(__file__).resolve().parent.parent
WEB = ROOT / "web"
NOMOD = WEB / "pkg-nomodules"
GLUE_JS = NOMOD / "rete_wasm.js"
WASM = NOMOD / "rete_wasm_bg.wasm"
WORKER_JS = WEB / "yasgui-src" / "worker.js"      # shared, not forked
APP_JS = WEB / "lombardi-src" / "app.js"
POSITIONS = WEB / "lombardi-src" / "positions"   # <networkId>.json, traced off the photographs
ARRANGED = WEB / "lombardi-src" / "arranged"     # <networkId>.json, generated, NOT his placement
TEMPLATE = WEB / "lombardi.template.html"
DEFAULT_OUT = ROOT / "docs" / "lombardi.html"

RETE_URL = "https://data.graphplaza.com/lombardi/lombardi-2026-07-20.rete"


def die(msg: str) -> None:
    print(f"build_lombardi_page: error: {msg}", file=sys.stderr)
    sys.exit(1)


def b64(path: pathlib.Path) -> str:
    return base64.b64encode(path.read_bytes()).decode("ascii")


def sheets_json(folder: pathlib.Path) -> str:
    """Every sheet in `folder` as {networkId: {w, h, c, p: {actorId: [x, y]}, l: {actorId:
    [line, ...]}}}, compact (c is the colour of the paper in the photograph, l the
    lines he wrote each name on)."""
    out = {}
    for f in sorted(folder.glob("*.json")):
        d = json.loads(f.read_text(encoding="utf-8"))
        if d["networkId"] != f.stem:
            die(f"{f}: networkId {d['networkId']!r} does not match the file name")
        w, h = d["image"]["width"], d["image"]["height"]
        p = {}
        for n in d["nodes"]:
            if n["id"] in p:
                die(f"{f}: node {n['id']} placed twice")
            if not (0 <= n["x"] <= w and 0 <= n["y"] <= h):
                die(f"{f}: node {n['id']} is off the sheet")
            p[n["id"]] = [n["x"], n["y"]]
        out[f.stem] = {"w": w, "h": h, "p": p}
        # the lines each name was written on; a single figure (a year) needs none
        lines = {}
        for n in d["nodes"]:
            ls = n.get("lines")
            if not ls or n.get("type", "").startswith("Year"):
                continue
            if not (isinstance(ls, list) and all(isinstance(x, str) and x for x in ls)):
                die(f"{f}: node {n['id']} has malformed lines")
            if "".join("".join(ls).split()) != "".join(n["name"].split()):
                die(f"{f}: node {n['id']} lines do not spell its name")
            lines[n["id"]] = ls
        if lines:
            out[f.stem]["l"] = lines
        # what each node is on THIS sheet: the digitization types a node per
        # drawing, and the graph keeps one type per actor
        inst = [n["id"] for n in d["nodes"] if n.get("type") in ("Institution", "MergedInstitution")]
        pers = [n["id"] for n in d["nodes"] if n.get("type") == "Person"]
        if inst or pers:
            out[f.stem]["i"], out[f.stem]["n"] = inst, pers
        for r in d.get("arcs", []):
            if r["s"] not in p or r["o"] not in p:
                die(f"{f}: arc {r['s']}>{r['o']} refers to a node that is not on the sheet")
        # the curve fitted to each drawn arc, by "source>target", in file order:
        # a number is the bow of a circular arc, a pair the control point of a Bezier
        arcs = {}
        for r in d.get("arcs", []):
            arcs.setdefault(f"{r['s']}>{r['o']}", []).append(r["b"] if "b" in r else r["c"])
        if arcs:
            out[f.stem]["a"] = arcs
        paper = d.get("paper", "")
        if paper:
            if not re.fullmatch(r"#[0-9a-f]{6}", paper):
                die(f"{f}: paper {paper!r} is not a #rrggbb colour")
            out[f.stem]["c"] = paper
    return json.dumps(out, separators=(",", ":"), ensure_ascii=True)


def arranged_json() -> str:
    """The generated arrangements, same form. A sheet is traced or arranged, never both."""
    both = sorted(f.stem for f in ARRANGED.glob("*.json") if (POSITIONS / f.name).exists())
    if both:
        die(f"sheets with both a traced and an arranged file: {', '.join(both)}")
    return sheets_json(ARRANGED)


def main() -> None:
    ap = argparse.ArgumentParser()
    ap.add_argument("--out", default=str(DEFAULT_OUT))
    ap.add_argument("--rete-url", default=RETE_URL)
    ap.add_argument("--engine-from", metavar="PAGE",
                    help="reuse the glue and wasm embedded in an already built page "
                         "instead of web/pkg-nomodules")
    args = ap.parse_args()

    for p in (TEMPLATE, APP_JS, WORKER_JS):
        if not p.exists():
            die(f"missing required input: {p}")

    if args.engine_from:
        built = pathlib.Path(args.engine_from).read_text(encoding="utf-8")
        glue = re.search(r'<script id="reteGlue">\n(.*?)\n</script>', built, re.S)
        wasm = re.search(r'const RETE_WASM_B64 = "([A-Za-z0-9+/=]+)";', built)
        if not glue or not wasm:
            die(f"no embedded engine found in {args.engine_from}")
        glue_js, wasm_b64 = glue.group(1).rstrip(), wasm.group(1)
        wasm_bytes = len(base64.b64decode(wasm_b64))
    else:
        for p in (GLUE_JS, WASM):
            if not p.exists():
                die(f"missing required input: {p}")
        glue_js, wasm_b64 = GLUE_JS.read_text(encoding="utf-8").rstrip(), b64(WASM)
        wasm_bytes = WASM.stat().st_size

    chunks = {
        "__GLUE_JS__": glue_js,
        "__WORKER_JS__": WORKER_JS.read_text(encoding="utf-8").rstrip(),
    }
    # Inlined scripts must not close their own <script> tag.
    for name, text in chunks.items():
        if "</script" in text:
            die(f"{name} contains a literal </script> — cannot inline")

    try:
        sha = subprocess.run(["git", "rev-parse", "--short=12", "HEAD"],
                             cwd=ROOT, capture_output=True, text=True, check=True).stdout.strip()
    except Exception:
        sha = "unknown"

    html = TEMPLATE.read_text(encoding="utf-8")
    for ph, text in chunks.items():
        html = html.replace(ph, text)
    html = (
        html
        .replace("__WASM_B64__", wasm_b64)
        .replace("__RETE_URL__", args.rete_url)
        .replace("__BUILD_STAMP__", f"Built {datetime.date.today().isoformat()} from {sha}.")
        .replace("__TRACED_JSON__", sheets_json(POSITIONS))
        .replace("__ARRANGED_JSON__", arranged_json())
        # app.js last: it must not contain the other placeholders
        .replace("__APP_JS__", APP_JS.read_text(encoding="utf-8").rstrip())
    )

    for ph in ("__GLUE_JS__", "__WORKER_JS__", "__WASM_B64__", "__RETE_URL__",
               "__BUILD_STAMP__", "__TRACED_JSON__", "__ARRANGED_JSON__", "__APP_JS__"):
        if ph in html:
            die(f"unreplaced template placeholder: {ph}")

    out = pathlib.Path(args.out)
    out.parent.mkdir(parents=True, exist_ok=True)
    out.write_text(html, encoding="utf-8", newline="\n")
    print(f"build_lombardi_page: wrote {out}")
    print(f"  rete wasm: {wasm_bytes:>9,} bytes")
    print(f"  traced:    {len(list(POSITIONS.glob('*.json'))):>9,} sheets")
    print(f"  arranged:  {len(list(ARRANGED.glob('*.json'))):>9,} sheets")
    print(f"  output:    {out.stat().st_size:>9,} bytes")


if __name__ == "__main__":
    main()
