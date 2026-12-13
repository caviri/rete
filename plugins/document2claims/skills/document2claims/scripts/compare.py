"""Compare two extractions of the same paper (offline).

    python -I compare.py A.json B.json [--json out.json]

A and B are claims files ({"entities": [...], "units": [...]}); A is taken as the reference. Reports
  - units: claims per unit in each, units missing or empty in one of them
  - entities: overlap by sameAsName (else label), per kind; what only one side has
  - results: the Result nodes as rows (method, dataset, metric, value); rows of B matched to A on value and on
    method/dataset/metric wording (token overlap), rows only in one side
  - predicates: counts of the most used predicates
The numbers (recall and precision of B against A) are cheap proxies, not a quality score: read the diff too.
"""
import json
import os
import re
import sys

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
from common import PREFERRED  # noqa: E402


def norm(s):
    return re.sub(r"[^a-z0-9]+", " ", str(s or "").lower()).strip()


def toks(s):
    return set(norm(s).split())


def num(v):
    m = re.search(r"-?\d+(?:\.\d+)?", str(v).replace(",", ""))
    return float(m.group(0)) if m else None


def load(f):
    o = json.load(open(f, encoding="utf-8"))
    if isinstance(o, list):
        o = {"entities": [], "units": o}
    return o


def results(o):
    ents = {e["ref"]: e for e in o.get("entities", [])}
    res = {r: {"method": [], "dataset": [], "metric": [], "value": [], "unit": None, "setting": []}
           for r, e in ents.items() if e.get("kind") == "Result"}
    lab = lambda r: ents[r]["label"] if r in ents else r  # noqa: E731
    for u in o.get("units", []):
        for c in u.get("claims", []):
            s, p, ob = c.get("s"), c.get("p"), c.get("o")
            if s not in res:
                continue
            if p == "hasMethod" and isinstance(ob, str):
                res[s]["method"].append(lab(ob))
            elif p == "onDataset" and isinstance(ob, str):
                res[s]["dataset"].append(lab(ob))
            elif p == "byMetric" and isinstance(ob, str):
                res[s]["metric"].append(lab(ob))
            elif p == "hasValue" and isinstance(ob, dict):
                res[s]["value"].append(ob.get("value"))
                res[s]["unit"] = ob.get("unit")
            elif p == "inSetting":
                res[s]["setting"].append(ob["value"] if isinstance(ob, dict) else lab(ob))
    rows = []
    for r, x in res.items():
        for v in x["value"] or [None]:
            rows.append({"ref": r, "method": " / ".join(x["method"]), "dataset": " / ".join(x["dataset"]),
                         "metric": " / ".join(x["metric"]), "value": v, "num": num(v) if v is not None else None,
                         "unit": x["unit"]})
    return rows


def field_ok(a, b):
    ta, tb = toks(a), toks(b)
    if not ta or not tb:
        return True  # nothing to compare
    return len(ta & tb) / min(len(ta), len(tb)) >= 0.5


def match_rows(A, B):
    used, full, value_only = set(), 0, 0
    for a in A:
        hit = None
        for i, b in enumerate(B):
            if i in used or a["num"] is None or b["num"] is None or abs(a["num"] - b["num"]) > 1e-9:
                continue
            if field_ok(a["method"], b["method"]) and field_ok(a["dataset"], b["dataset"]) and field_ok(a["metric"], b["metric"]):
                hit = i
                full += 1
                break
        if hit is None:
            for i, b in enumerate(B):
                if i not in used and a["num"] is not None and b["num"] is not None and abs(a["num"] - b["num"]) < 1e-9:
                    hit = i
                    value_only += 1
                    break
        if hit is not None:
            used.add(hit)
    return full, value_only, used


def ent_keys(e):
    return {k for k in (norm(e.get("sameAsName")), norm(e.get("label"))) if k}


def pred(p):
    return p[4:] if p.startswith("rel:") and p[4:] in PREFERRED else p


def main(argv):
    if len(argv) < 2:
        print(__doc__)
        return 2
    A, B = load(argv[0]), load(argv[1])
    rep = {}
    ua = {u["id"]: len(u.get("claims", [])) for u in A["units"]}
    ub = {u["id"]: len(u.get("claims", [])) for u in B["units"]}
    ids = list(ua) + [i for i in ub if i not in ua]
    rep["units"] = {"A": len(ua), "B": len(ub), "claimsA": sum(ua.values()), "claimsB": sum(ub.values()),
                    "meanPerUnitA": round(sum(ua.values()) / max(1, len(ua)), 2), "meanPerUnitB": round(sum(ub.values()) / max(1, len(ub)), 2),
                    "missingInB": [i for i in ids if i in ua and ub.get(i, 0) == 0],
                    "missingInA": [i for i in ids if i in ub and ua.get(i, 0) == 0],
                    "perUnit": {i: [ua.get(i, 0), ub.get(i, 0)] for i in ids if abs(ua.get(i, 0) - ub.get(i, 0)) >= 3}}
    EA = [e for e in A["entities"] if e.get("kind") != "Result"]
    EB = [e for e in B["entities"] if e.get("kind") != "Result"]
    idx = {}
    for j, e in enumerate(EB):
        for k in ent_keys(e):
            idx.setdefault(k, set()).add(j)
    ma, mb = set(), set()
    for i, e in enumerate(EA):
        for k in ent_keys(e):
            if k in idx:
                ma.add(i)
                mb |= idx[k]
    both = ma
    kinds = {}
    for i, e in enumerate(EA):
        d = kinds.setdefault(e["kind"], {"A": 0, "B": 0, "both": 0})
        d["A"] += 1
        d["both"] += i in ma
    for j, e in enumerate(EB):
        kinds.setdefault(e["kind"], {"A": 0, "B": 0, "both": 0})["B"] += 1
    ka = {i: e for i, e in enumerate(EA)}
    kb = {j: e for j, e in enumerate(EB)}
    named = lambda D: {norm(e["sameAsName"]) for e in D.values() if e.get("sameAsName")}  # noqa: E731
    rep["entities"] = {"A": len(ka), "B": len(kb), "both": len(ma), "recallOfA": round(len(both) / max(1, len(ka)), 2),
                       "precisionOfB": round(len(mb) / max(1, len(kb)), 2), "byKind": kinds,
                       "sameAsNameA": len(named(ka)), "sameAsNameB": len(named(kb)), "sameAsNameBoth": len(named(ka) & named(kb)),
                       "onlyA": sorted(e["label"] for i, e in ka.items() if i not in ma)[:25], "onlyB": sorted(e["label"] for j, e in kb.items() if j not in mb)[:25]}
    ra, rb = results(A), results(B)
    full, vonly, used = match_rows(ra, rb)
    rep["results"] = {"rowsA": len(ra), "rowsB": len(rb), "matchedFull": full, "matchedValueOnly": vonly,
                      "recallOfA": round((full + vonly) / max(1, len(ra)), 2), "fullRecallOfA": round(full / max(1, len(ra)), 2),
                      "precisionOfB": round((full + vonly) / max(1, len(rb)), 2),
                      "onlyB": [f"{r['method']} | {r['dataset']} | {r['metric']} | {r['value']}" for i, r in enumerate(rb) if i not in used][:15]}
    pa, pb = {}, {}
    for D, P in ((A, pa), (B, pb)):
        for u in D["units"]:
            for c in u.get("claims", []):
                P[pred(c["p"])] = P.get(pred(c["p"]), 0) + 1
    rep["predicates"] = {p: [pa.get(p, 0), pb.get(p, 0)] for p in sorted(set(pa) | set(pb), key=lambda p: -(pa.get(p, 0) + pb.get(p, 0)))[:20]}
    if "--json" in argv:
        json.dump(rep, open(argv[argv.index("--json") + 1], "w", encoding="utf-8"), indent=1, ensure_ascii=False)
    u, e, r = rep["units"], rep["entities"], rep["results"]
    print(f"units: A {u['A']} (claims {u['claimsA']}, {u['meanPerUnitA']}/unit)  B {u['B']} (claims {u['claimsB']}, {u['meanPerUnitB']}/unit)")
    print(f"  empty/missing in B: {u['missingInB']}  in A: {u['missingInA']}")
    print(f"  units differing by >=3 claims: {len(u['perUnit'])}")
    print(f"entities (non-Result): A {e['A']}  B {e['B']}  both {e['both']}  recall of A {e['recallOfA']}  precision of B {e['precisionOfB']}")
    print(f"  sameAsName: A {e['sameAsNameA']}  B {e['sameAsNameB']}  both {e['sameAsNameBoth']}")
    for k, d in sorted(e["byKind"].items()):
        print(f"  {k:13s} A {d['A']:3d}  B {d['B']:3d}  both {d['both']:3d}")
    print(f"  only A: {e['onlyA'][:12]}")
    print(f"  only B: {e['onlyB'][:12]}")
    print(f"results: A {r['rowsA']} rows, B {r['rowsB']} rows; matched on value+fields {r['matchedFull']}, on value only {r['matchedValueOnly']}; "
          f"recall of A {r['recallOfA']} (strict {r['fullRecallOfA']}), precision of B {r['precisionOfB']}")
    for x in r["onlyB"][:8]:
        print("  B only:", x)
    print("predicates (A, B):", rep["predicates"])
    return 0


if __name__ == "__main__":
    sys.exit(main(sys.argv[1:]))
