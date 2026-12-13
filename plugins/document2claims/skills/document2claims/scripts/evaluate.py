"""Score model extractions against reference (gold) extractions of the same papers (offline).

    python -I evaluate.py <paper folder>... [--tags a,b,c] [--json rows.json]

A gold paper is a folder with claims.json (the reference, e.g. written and checked by hand) next to its units.json.
Every claims.<tag>.json beside it is scored (all tags, or the --tags given): entity recall and precision against the
gold (matched by sameAsName or label), result recall (loose: same value; strict: value and the method/dataset/metric
wording), whether the file validates, ungrounded numbers, claims, tokens and wall seconds from usage.<tag>.json.

quality = mean(entity recall, entity precision, result recall loose). Use three or more gold papers of different kinds
(a method paper with tables, a theory paper, a benchmark paper): one paper says little.
"""
import glob
import json
import os
import re
import sys

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
import compare  # noqa: E402
from common import load_inputs, paper_dir, read_json  # noqa: E402
from validate import check, grounded, text_numbers  # noqa: E402


def ungrounded(units, o):
    text = {u["id"]: u.get("text", "") for u in units}
    ents = {e["ref"]: e.get("kind") for e in o.get("entities", [])}
    n = 0
    for u in o.get("units", []):
        nums = text_numbers(text.get(u.get("id"), ""))
        for c in u.get("claims", []):
            v = c.get("o")
            if c.get("p") == "hasValue" and ents.get(c.get("s")) == "Result" and isinstance(v, dict):
                x = str(v.get("value", "")).strip()
                if re.fullmatch(r"-?\d+(\.\d+)?", x) and not grounded(x, nums):
                    n += 1
    return n


def score(d, tag):
    units, ctx, bib = load_inputs(d)
    bk = {b["key"] for b in bib}
    gold = compare.load(os.path.join(d, "claims.json"))
    out = compare.load(os.path.join(d, f"claims.{tag}.json"))
    raw_f = os.path.join(d, f"claims.{tag}.raw.json")
    raw = compare.load(raw_f) if os.path.exists(raw_f) else out
    try:
        us = read_json(os.path.join(d, f"usage.{tag}.json"))
    except (OSError, ValueError):
        us = {}
    errs, _, _ = check(units, ctx, bk, out["entities"], out["units"])
    EA = [e for e in gold["entities"] if e.get("kind") != "Result"]
    EB = [e for e in out["entities"] if e.get("kind") != "Result"]
    idx = {}
    for j, e in enumerate(EB):
        for k in compare.ent_keys(e):
            idx.setdefault(k, set()).add(j)
    ma, mb = set(), set()
    for i, e in enumerate(EA):
        for k in compare.ent_keys(e):
            if k in idx:
                ma.add(i)
                mb |= idx[k]
    ra, rb = compare.results(gold), compare.results(out)
    full, vonly, _ = compare.match_rows(ra, rb)
    er, ep, rl = len(ma) / max(1, len(EA)), len(mb) / max(1, len(EB)), (full + vonly) / max(1, len(ra))
    return {"paper": os.path.basename(d), "tag": tag, "model": us.get("model"), "valid": not errs,
            "ent_recall": round(er, 2), "ent_precision": round(ep, 2), "res_loose": round(rl, 2),
            "res_strict": round(full / max(1, len(ra)), 2), "quality": round((er + ep + rl) / 3, 2),
            "entities": len(EB), "gold_entities": len(EA), "results": len(rb), "gold_results": len(ra),
            "ungrounded_raw": ungrounded(units, raw), "ungrounded_final": ungrounded(units, out),
            "claims": sum(len(u.get("claims", [])) for u in out["units"]),
            "tokens_in": us.get("tokens_in"), "tokens_out": us.get("tokens_out"), "requests": us.get("requests"),
            "wall_s": us.get("wall_seconds")}


def main(argv):
    takes = ("--tags", "--json")
    dirs = [paper_dir(a) for i, a in enumerate(argv) if not a.startswith("--") and (i == 0 or argv[i - 1] not in takes)]
    if not dirs:
        print(__doc__)
        return 2
    want = set(argv[argv.index("--tags") + 1].split(",")) if "--tags" in argv else None
    rows = []
    for d in dirs:
        if not os.path.exists(os.path.join(d, "claims.json")):
            print(f"skip {d}: no gold claims.json")
            continue
        for f in sorted(glob.glob(os.path.join(d, "claims.*.json"))):
            tag = os.path.basename(f)[7:-5]
            if tag.endswith(".raw") or tag in ("raw", "stats") or (want and tag not in want):
                continue
            try:
                o = read_json(f)
            except (OSError, ValueError):
                continue
            if not isinstance(o, dict) or not isinstance(o.get("units"), list):
                continue
            rows.append(score(d, tag))
    if "--json" in argv:
        with open(argv[argv.index("--json") + 1], "w", encoding="utf-8", newline="") as fh:
            json.dump(rows, fh, indent=1)
    print("| paper | tag | valid | entity recall | entity precision | results (loose / strict) | ungrounded | claims | tokens in / out | wall s |")
    print("|---|---|---|---|---|---|---|---|---|---|")
    for r in rows:
        print(f"| {r['paper']} | {r['tag']} | {'yes' if r['valid'] else 'no'} | {r['ent_recall']} | {r['ent_precision']} | "
              f"{r['res_loose']} / {r['res_strict']} | {r['ungrounded_final']} | {r['claims']} | {r['tokens_in']} / {r['tokens_out']} | {r['wall_s']} |")
    by = {}
    for r in rows:
        by.setdefault(r["tag"], []).append(r)
    print("\n| tag | papers | quality | entity recall | entity precision | results | wall s |")
    print("|---|---|---|---|---|---|---|")
    mean = lambda rs, k: sum(x[k] for x in rs) / len(rs)  # noqa: E731
    for tag, rs in sorted(by.items(), key=lambda kv: -mean(kv[1], "quality")):
        print(f"| {tag} | {len(rs)} | {mean(rs, 'quality'):.2f} | {mean(rs, 'ent_recall'):.2f} | {mean(rs, 'ent_precision'):.2f} | "
              f"{mean(rs, 'res_loose'):.2f} | {sum(x['wall_s'] or 0 for x in rs):.0f} |")
    return 0


if __name__ == "__main__":
    sys.exit(main(sys.argv[1:]))
