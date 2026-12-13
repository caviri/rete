"""Merge claims_1.json, claims_2.json ... of a paper into claims.json (offline).

    python -I merge.py <paper folder>

The part files move to <folder>/parts/. An entity declared in two parts is kept once (the first declaration).
"""
import os
import shutil
import sys

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
from common import load_claims, paper_dir, write_json  # noqa: E402

if len(sys.argv) < 2:
    print(__doc__)
    sys.exit(2)
d = paper_dir(sys.argv[1])
ents, units, files = load_claims(d)
if not files:
    raise SystemExit(f"{d}: no claims_N.json to merge")
if len(files) == 1 and os.path.basename(files[0]) == "claims.json":
    raise SystemExit("already a single claims.json")
seen, out = set(), []
for e in ents:
    if isinstance(e, dict) and e.get("ref") not in seen:
        seen.add(e.get("ref"))
        out.append(e)
os.makedirs(os.path.join(d, "parts"), exist_ok=True)
for f in files:
    shutil.move(f, os.path.join(d, "parts", os.path.basename(f)))
write_json(os.path.join(d, "claims.json"), {"entities": out, "units": units})
print(f"{os.path.basename(d)}: {len(units)} units, {len(out)} entities -> claims.json")
