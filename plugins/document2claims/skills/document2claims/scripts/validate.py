"""Validate the claims of one paper against its units, context and the spec (offline).

    python -I validate.py <paper folder> [--file claims_2.json] [--tag T] [--strict] [--fix]

Reads <folder>/{units,context,bib}.json and claims.json (or claims_1.json, claims_2.json ... merged; --tag T reads
claims.T.json). Prints OK plus counts, or the list of problems; exit code 0 when valid. Warnings never fail.
--strict: incomplete Results, ungrounded hasValue numbers, unused entities and more than 16 Results in a unit are
errors instead of warnings (extract_api.py uses these rules in its repair rounds).
--fix: no model call. Mechanical slips are fixed (slugs, datatypes, number formats, predicate spelling, free text where a
ref belongs), then what cannot be fixed is dropped: Results that break the template or carry a number the unit does
not print, claims with unknown refs, unused entities. The claims before the fix are kept as claims[.T].raw.json.
"""
import os
import re
import sys
from decimal import Decimal, InvalidOperation

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
from common import DTYPES, KINDS, MODALITY, PREFERRED, load_claims, load_inputs, meta_file, paper_dir, write_json  # noqa: E402

LOCAL = re.compile(r"^local:[a-z0-9][a-z0-9-]*$")
PERSON = re.compile(r"^person:[A-Za-z0-9._%~-]+$")
CITE = re.compile(r"^cites:[A-Za-z0-9._:-]+$")
PRED = re.compile(r"^rel:[a-z][A-Za-z0-9]*$")

NUM = re.compile(r"\d{1,3}(?:,\d{3})+(?:\.\d+)?|\d+(?:\.\d+)?(?:[eE][-+]?\d+)?|\.\d+")
WORDS = {"zero": 0, "one": 1, "two": 2, "three": 3, "four": 4, "five": 5, "six": 6, "seven": 7, "eight": 8, "nine": 9, "ten": 10,
         "eleven": 11, "twelve": 12, "thirteen": 13, "fourteen": 14, "fifteen": 15, "sixteen": 16, "twenty": 20, "half": 0.5,
         "single": 1, "once": 1, "twice": 2, "hundred": 100, "thousand": 1000, "million": 1000000, "billion": 1000000000}


def _canon(x):
    try:
        d = Decimal(str(x).replace(",", ""))
        if not d.is_finite() or abs(d.adjusted()) > 60:  # 1e999999 would overflow, or print a million digits
            return None
        return format(abs(d).normalize(), "f")
    except ArithmeticError:  # InvalidOperation, Overflow
        return None


def text_numbers(text):
    """Canonical forms of every number the text prints (0.50 and 0.5 alike, 7,787 and 7787 alike), plus number words."""
    out = set()
    for m in NUM.finditer(text or ""):
        c = _canon(m.group(0))
        if c:
            out.add(c)
    for w in re.findall(r"[a-z]+", (text or "").lower()):
        if w in WORDS:
            out.add(_canon(WORDS[w]))
    return out


def grounded(value, nums):
    """A numeric value is grounded when the text prints it, or its percent/fraction twin (50% vs 0.5)."""
    c = _canon(value)
    if c is None or c in nums:
        return True
    d = Decimal(c)
    return _canon(d * 100) in nums or _canon(d / 100) in nums


def result_template_gaps(preds):
    """What a Result lacks of the template: hasValue, byMetric, onDataset, and hasMethod or onModel."""
    P = {str(p)[4:] if str(p).startswith("rel:") else p for p in preds}
    gaps = []
    if "hasValue" not in P:
        gaps.append("hasValue")
    if not P & {"byMetric", "measuredBy"}:
        gaps.append("byMetric")
    if not P & {"onDataset", "evaluatedOn"}:
        gaps.append("onDataset")
    if not P & {"hasMethod", "onModel"}:
        gaps.append("hasMethod or onModel")
    return gaps


def check(units, context, bib_keys, ents, cunits, warn=None, strict=False, new_refs=None):
    """strict (API runs): an incomplete Result, an ungrounded hasValue number, a unit with more than 16 Results and an
    unused entity (among new_refs, or all when None) are errors; otherwise they are warnings (the last two, nothing)."""
    errs, warns = [], warn if warn is not None else []
    text = {u["id"]: u.get("text", "") for u in units}
    problems = errs if strict else warns
    pref = context["paper"]["ref"]
    authors = {a["ref"] for a in context["authors"]}
    want = [u["id"] for u in units]
    got = [u.get("id") for u in cunits]
    if want != got:
        miss, extra = [i for i in want if i not in got], [i for i in got if i not in want]
        dup = sorted({i for i in got if got.count(i) > 1})
        errs.append(f"unit ids differ: missing={miss[:20]}{'...' if len(miss) > 20 else ''} extra={extra[:20]} duplicated={dup}"
                    + (" (same set, wrong order)" if not miss and not extra and not dup else ""))
    declared, kinds = {}, {}
    for e in ents:
        r = e.get("ref", "")
        if not LOCAL.match(r):
            errs.append(f"entity ref {r!r} must be local:<slug> (lowercase letters, digits, hyphens)")
            continue
        if not str(e.get("label") or "").strip():
            errs.append(f"entity {r} has no label")
        k = e.get("kind")
        if k not in KINDS:
            errs.append(f"entity {r} kind {k!r} not in {KINDS}")
        if r in kinds and kinds[r] != k:
            errs.append(f"entity {r} declared twice with different kinds ({kinds[r]}, {k})")
        kinds[r] = k
        declared[r] = e
        sn = e.get("sameAsName")
        if sn is not None and not isinstance(sn, str):
            errs.append(f"entity {r} sameAsName must be a string or null")
    used, results, nclaims = set(), {}, 0
    nums_cache = {}
    ungrounded, per_unit = [], {}

    def ref_ok(r, uid, where):
        if not isinstance(r, str):
            errs.append(f"[{uid}] {where} must be a ref string: {r!r}")
        elif r.startswith("local:"):
            used.add(r)
            if not LOCAL.match(r):
                errs.append(f"[{uid}] bad local ref {r!r}")
            elif r not in declared:
                errs.append(f"[{uid}] {where} {r} is not declared in entities")
        elif r.startswith("paper:"):
            if r != pref:
                errs.append(f"[{uid}] {where} {r}: only the paper itself ({pref}) can be a paper: ref; use cites:<key> for other works")
        elif r.startswith("person:"):
            if r not in authors:
                errs.append(f"[{uid}] {where} {r} is not an author in context.json")
        elif r.startswith("cites:"):
            if not CITE.match(r) or r[6:] not in bib_keys:
                errs.append(f"[{uid}] {where} {r}: unknown bib key")
        else:
            errs.append(f"[{uid}] {where} {r!r} must start with paper:, person:, cites: or local:")

    for u in cunits:
        uid = u.get("id")
        cl = u.get("claims")
        if not isinstance(cl, list) or not cl:
            errs.append(f"[{uid}] no claims")
            continue
        for c in cl:
            nclaims += 1
            if not isinstance(c, dict) or not all(k in c for k in ("s", "p", "o")):
                errs.append(f"[{uid}] claim needs s, p and o: {c}")
                continue
            ref_ok(c["s"], uid, "subject")
            p = c["p"]
            if p not in PREFERRED and not PRED.match(str(p)):
                errs.append(f"[{uid}] predicate {p!r}: use a preferred name ({', '.join(sorted(PREFERRED)[:6])}...) or rel:camelCase")
            elif str(p).startswith("rel:") and not str(c.get("pLabel") or "").strip():
                errs.append(f"[{uid}] predicate {p} needs a pLabel")
            ob = c["o"]
            if isinstance(ob, str):
                ref_ok(ob, uid, "object")
                if ob == c["s"]:
                    errs.append(f"[{uid}] subject and object are the same: {ob}")
            elif isinstance(ob, dict):
                v = ob.get("value")
                if v is None or str(v) == "":
                    errs.append(f"[{uid}] literal without value: {ob}")
                    continue
                dt = ob.get("datatype")
                if dt is not None and dt not in DTYPES:
                    errs.append(f"[{uid}] datatype {dt!r} not in {DTYPES}")
                v = str(v)
                if dt == "xsd:integer" and not re.fullmatch(r"-?\d+", v):
                    errs.append(f"[{uid}] xsd:integer must be digits: {v}")
                if dt == "xsd:decimal" and not re.fullmatch(r"-?\d+(\.\d+)?", v):
                    errs.append(f"[{uid}] xsd:decimal must be a plain number (digits, optional point): {v}")
                if dt == "xsd:gYear" and not re.fullmatch(r"-?\d{4}", v):
                    errs.append(f"[{uid}] xsd:gYear must be YYYY: {v}")
                if dt == "xsd:date" and not re.fullmatch(r"\d{4}-\d{2}-\d{2}", v):
                    errs.append(f"[{uid}] xsd:date must be YYYY-MM-DD: {v}")
                if dt == "xsd:boolean" and v not in ("true", "false"):
                    errs.append(f"[{uid}] xsd:boolean must be true or false: {v}")
                if ob.get("unit") is not None and not isinstance(ob["unit"], str):
                    errs.append(f"[{uid}] unit must be a string")
                if len(v) > 600 and dt != "latex":
                    warns.append(f"[{uid}] a very long literal ({len(v)} chars): keep literals short")
            else:
                errs.append(f"[{uid}] object must be a ref string or a literal object: {ob!r}")
            if (c.get("modality") or "fact") not in MODALITY:
                errs.append(f"[{uid}] modality {c.get('modality')!r} not in {MODALITY}")
            if declared.get(c["s"], {}).get("kind") == "Result":
                results.setdefault(c["s"], set()).add(p)
                per_unit.setdefault(uid, set()).add(c["s"])
                ob_ = c["o"]
                if p == "hasValue" and isinstance(ob_, dict) and uid in text:
                    v_ = str(ob_.get("value", "")).strip()
                    if re.fullmatch(r"-?\d+(\.\d+)?", v_):
                        if uid not in nums_cache:
                            nums_cache[uid] = text_numbers(text[uid])
                        if not grounded(v_, nums_cache[uid]):
                            errs_g = f"[{uid}] {c['s']} hasValue {v_} does not appear in the unit's text: copy numbers as printed, never compute or round"
                            ungrounded.append(errs_g)
                        elif ob_.get("unit") in (None, "") and strict:
                            warns.append(f"[{uid}] {c['s']} hasValue {v_} has no unit (use percent, ms, x, tokens/s ... or score)")
    for r, e in declared.items():
        if new_refs is not None and r not in new_refs:
            continue  # declared in an earlier chunk: its claims live there
        if r not in used:
            problems.append(f"entity {r} is declared but never used: remove it, or use it in a claim") if strict else \
                warns.append(f"entity {r} is declared but never used")
        if e.get("kind") == "Result":
            gaps = result_template_gaps(results.get(r, ()))
            if gaps:
                problems.append(f"Result {r} lacks {', '.join(gaps)}: every Result needs hasValue (with unit), byMetric, onDataset and hasMethod or onModel; "
                                "fill them from the unit's text or drop the Result")
    for g in ungrounded:
        problems.append(g)
    for uid, rs in per_unit.items():
        if len(rs) > 16:
            problems.append(f"[{uid}] {len(rs)} Result nodes: keep at most about 12 per unit (the rows the text discusses, the best and the baseline)")
    return errs, warns, nclaims


def _slug(r):
    return "local:" + (re.sub(r"[^a-z0-9]+", "-", r[6:].lower()).strip("-") or "x")


REF_PREFIXES = ("paper:", "person:", "cites:", "local:")
DT_OK = {"xsd:integer": r"-?\d+", "xsd:decimal": r"-?\d+(\.\d+)?", "xsd:gYear": r"-?\d{4}", "xsd:date": r"\d{4}-\d{2}-\d{2}",
         "xsd:boolean": r"true|false"}
_SCALE = {"thousand": 3, "million": 6, "billion": 9, "trillion": 12}


def plain_number(s):
    """A number as a paper prints it -> digits with an optional point and sign, or None when it is not one number:
    78,000 / 10{,}000 / 10\\,000 / 1,410.5 / +0.0782 / 4.3e-5 / \u22122 / N=100 / $512$ / 2^20 / 175 million."""
    s = str(s).strip().strip("$").strip()
    s = re.sub(r"^[A-Za-z][A-Za-z0-9_]*\s*=\s*", "", s)
    for a, b in (("{,}", ","), ("\\,", ""), ("\\!", ""), ("\u2009", ""), ("\u202f", ""), ("\u2212", "-")):
        s = s.replace(a, b)
    m = re.fullmatch(r"([+-]?)(\d+)\s*\^\s*\{?(\d+)\}?", s)
    if m:
        b, e = int(m.group(2)), int(m.group(3))
        return None if e > 64 or b > 10 ** 6 else ("-" if m.group(1) == "-" else "") + str(b ** e)
    scale = 0
    m = re.fullmatch(r"(.+?)\s*(thousand|million|billion|trillion)", s, re.I)
    if m:
        s, scale = m.group(1), _SCALE[m.group(2).lower()]
    if re.fullmatch(r"[+-]?\d{1,3}(?:,\d{3})+(?:\.\d+)?", s):
        s = s.replace(",", "")
    if not re.fullmatch(r"[+-]?(?:\d+(?:\.\d*)?|\.\d+)(?:[eE][+-]?\d+)?", s):
        return None
    try:
        d = Decimal(s).scaleb(scale)
        if not d.is_finite() or abs(d.adjusted()) > 30:
            return None
        return format(d, "f")
    except ArithmeticError:
        return None


def fix_literal(o):
    """A typed literal whose value breaks its datatype, meaning kept: a number as printed made plain (with a point it turns
    xsd:decimal); "262144 training steps" -> 262144 with unit "training steps" and "45.2%" -> 45.2 percent, when the literal
    has no other unit; "True" -> "true"; anything else keeps its text as a plain literal (the datatype goes)."""
    dt, v = o.get("datatype"), str(o.get("value", "")).strip()
    pat = DT_OK.get(dt)
    if pat is None or re.fullmatch(pat, v):
        return o
    if dt == "xsd:boolean" and v.lower() in ("true", "false"):
        return {**o, "value": v.lower()}
    if dt in ("xsd:integer", "xsd:decimal"):
        n, unit = plain_number(v), None
        if n is None:
            m = re.fullmatch(r"(.*?\d\.?)\s*(%|percent)", v) or re.fullmatch(r"(.*?\d)\s+([A-Za-z][A-Za-z -]*)", v)
            if m:
                n, unit = plain_number(m.group(1)), ("percent" if m.group(2) in ("%", "percent") else m.group(2).strip())
        have = str(o.get("unit") or "").strip()
        if n is not None and (unit is None or not have or have == unit):
            o2 = {**o, "value": n, "datatype": "xsd:decimal" if "." in n else dt}
            if unit:
                o2["unit"] = unit
            return o2
    return {k: x for k, x in o.items() if k != "datatype"}


def normalize(ents, cunits, pref=None):
    """Mechanical slips the model makes and its repair rounds sometimes keep, fixed without a model call, meaning kept:
    a local ref that is not a slug ("local:syguS", "local:fant om") -> its slug (a suffix when the slug is another
    entity of a different kind); a datatype spelt "xsd.decimal" / "XSD:Integer" / "decimal" -> the listed one; a predicate
    that is a preferred name in other case or spelling ("HasMethod", "has_method") -> that name, else a bare camelCase
    one ("comparesTo") -> rel:comparesTo with a pLabel from its words, and a rel: one without a pLabel gets one; the paper's
    own ref in other case ("paper:EKATBIU7G8") -> the ref; free text where a ref belongs (an object "admits the lifted
    convex reformulation") -> a plain literal of that text; a typed literal that breaks its datatype -> fix_literal().
    Returns (ents, cunits), new lists."""
    dmap = {d.lower(): d for d in DTYPES}
    dmap.update({d.split(":", 1)[1].lower(): d for d in DTYPES if ":" in d})
    pmap = {x.lower(): x for x in PREFERRED}
    kind_of = {e.get("ref"): e.get("kind") for e in ents if isinstance(e, dict) and LOCAL.match(str(e.get("ref", "")))}
    remap = {}
    for e in ents:
        r = e.get("ref") if isinstance(e, dict) else None
        if isinstance(r, str) and r.startswith("local:") and not LOCAL.match(r) and r not in remap:
            new, i = _slug(r), 2
            while new in kind_of and kind_of[new] != e.get("kind"):
                new, i = f"{_slug(r)}-{i}", i + 1
            remap[r] = new
            kind_of.setdefault(new, e.get("kind"))
    fix = lambda x: remap.get(x, x) if isinstance(x, str) else x  # noqa: E731
    ents = [{**e, "ref": fix(e.get("ref"))} if isinstance(e, dict) else e for e in ents]

    def pred(c):
        p = c.get("p")
        if isinstance(p, str) and PRED.match(p) and not str(c.get("pLabel") or "").strip():
            return {**c, "pLabel": re.sub(r"(?<=[a-z0-9])(?=[A-Z])", " ", p[4:]).lower()}
        if not isinstance(p, str) or p in PREFERRED or PRED.match(p):
            return c
        words = re.findall(r"[A-Za-z0-9]+", re.sub(r"^rel:", "", p.strip()))
        if not words:
            return c
        camel = words[0][0].lower() + words[0][1:] + "".join(w[0].upper() + w[1:] for w in words[1:])
        if camel.lower() in pmap:
            return {**c, "p": pmap[camel.lower()]}
        if not PRED.match("rel:" + camel):
            return c
        label = str(c.get("pLabel") or "").strip() or re.sub(r"(?<=[a-z0-9])(?=[A-Z])", " ", camel).lower()
        return {**c, "p": "rel:" + camel, "pLabel": label}

    def ref(x):
        x = fix(x)
        if pref and isinstance(x, str) and x != pref and x.lower() == pref.lower():
            return pref
        return x

    def claim(c):
        if not isinstance(c, dict):
            return c
        c = pred({**c, "s": ref(c.get("s")), "o": ref(c.get("o"))})
        o = c.get("o")
        if isinstance(o, str) and o.strip() and not o.lower().startswith(REF_PREFIXES):
            o = {"value": o.strip()}
            c = {**c, "o": o}
        if isinstance(o, dict) and isinstance(o.get("datatype"), str) and o["datatype"] not in DTYPES:
            k = re.sub(r"^xsd\W*", "", o["datatype"].strip().lower())
            d = dmap.get(k) or dmap.get(o["datatype"].strip().lower())
            if d:
                o = {**o, "datatype": d}
        if isinstance(o, dict):
            c = {**c, "o": fix_literal(o)}
        return c
    cunits = [{**u, "claims": [claim(c) for c in u.get("claims") or []]} if isinstance(u, dict) else u for u in cunits]
    return ents, cunits


def strip_bad_results(units, ents, cunits, pref=None, bib=None, authors=None):
    """After the repair rounds: drop every Result that still breaks the template or has an ungrounded number (all claims about it,
    claims that point at it, its declaration), then claims that use an undeclared local: entity, then entities no claim uses. Returns (ents, cunits, n_results_dropped, n_entities_dropped).
    A unit left without claims gets none added here (check reports it).
    Also: claims whose subject and object are the same entity are dropped, and the unit list is put in the source order,
    one entry per unit: a unit the model skipped gets an empty entry (then the fallback below), a repeated unit's claims
    are merged, a unit id the source does not have is dropped. First, normalize() fixes refs, datatypes, literals and
    predicates; then a claim whose subject or object is a ref no fix can save is dropped: another paper: ref, a cites: key
    not in bib, a person: not in authors (each checked only when given), a subject that is not a ref."""
    text = {u["id"]: u.get("text", "") for u in units}
    ents, cunits = normalize(ents, cunits, pref)

    def bad_ref(r):
        if not isinstance(r, str):
            return True
        if r.startswith("local:"):
            return False  # an undeclared one is dropped below
        if r.startswith("paper:"):
            return bool(pref) and r != pref
        if r.startswith("person:"):
            return authors is not None and r not in authors
        if r.startswith("cites:"):
            return bib is not None and (not CITE.match(r) or r[6:] not in bib)
        return True
    ok_refs = lambda c: isinstance(c, dict) and not bad_ref(c.get("s")) and not (isinstance(c.get("o"), str) and bad_ref(c["o"]))  # noqa: E731
    have = {}
    for u in cunits:
        if isinstance(u, dict) and u.get("id") in text:
            cl = [c for c in u.get("claims", []) or [] if ok_refs(c) and not (isinstance(c.get("o"), str) and c.get("o") == c.get("s"))]
            if u["id"] in have:
                have[u["id"]]["claims"].extend(cl)
            else:
                have[u["id"]] = {**u, "claims": cl}
    cunits = [have.get(u["id"], {"id": u["id"], "claims": []}) for u in units]
    kind = {e.get("ref"): e.get("kind") for e in ents}
    preds, bad = {}, set()
    for u in cunits:
        nums = text_numbers(text.get(u.get("id"), ""))
        for c in u.get("claims", []):
            s, p, o = c.get("s"), c.get("p"), c.get("o")
            if kind.get(s) != "Result":
                continue
            preds.setdefault(s, set()).add(p)
            if p == "hasValue" and isinstance(o, dict):
                v = str(o.get("value", "")).strip()
                if re.fullmatch(r"-?\d+(\.\d+)?", v) and not grounded(v, nums):
                    bad.add(s)
    for r, k in kind.items():
        if k == "Result" and (r in bad or result_template_gaps(preds.get(r, ()))):
            bad.add(r)
    declared = set(kind)
    undeclared = lambda r: isinstance(r, str) and r.startswith("local:") and r not in declared  # noqa: E731
    out = [{**u, "claims": [c for c in u.get("claims", []) if isinstance(c, dict) and c.get("s") not in bad and not (isinstance(c.get("o"), str) and c["o"] in bad)
                            and not undeclared(c.get("s")) and not undeclared(c.get("o"))]} for u in cunits]
    if pref:  # a unit that lost all its claims keeps one: the paper finds what its first words say
        for u in out:
            if not u["claims"]:
                words = " ".join(re.sub(r"\[\[cites:[^\]]*\]\]", "", text.get(u.get("id"), "")).split()[:25])
                u["claims"] = [{"s": pref, "p": "findsThat", "o": {"value": words or u.get("id", "")}, "modality": "claim"}]
    used = {x for u in out for c in u["claims"] for x in (c.get("s"), c.get("o")) if isinstance(x, str)}
    keep = [e for e in ents if e.get("ref") in used]
    return keep, out, len(bad), len(ents) - len(keep) - len(bad)


def opt(argv, name):
    return argv[argv.index(name) + 1] if name in argv and argv.index(name) + 1 < len(argv) else ""


def main(argv):
    args = [a for i, a in enumerate(argv) if not a.startswith("--") and (i == 0 or argv[i - 1] not in ("--file", "--tag"))]
    if not args:
        print(__doc__)
        return 2
    d = paper_dir(args[0])
    units, context, bib = load_inputs(d)
    bib_keys = {b["key"] for b in bib}
    tag = opt(argv, "--tag")
    try:
        f = opt(argv, "--file")
        ents, cunits, files = load_claims(d, tag, os.path.join(d, f) if f else None)
    except Exception as e:  # noqa: BLE001
        print("ERROR: cannot read the claims JSON:", e)
        return 1
    if not files:
        print(f"ERROR: no claims.json (or claims_N.json) in {d}")
        return 1
    if "--fix" in argv:
        raw = os.path.join(d, f"claims.{tag}.raw.json" if tag else "claims.raw.json")
        write_json(raw, {"entities": ents, "units": cunits})
        ents, cunits, n_res, n_ent = strip_bad_results(units, ents, cunits, context["paper"]["ref"], bib_keys,
                                                       {a["ref"] for a in context["authors"]})
        out = os.path.join(d, f"claims.{tag}.json" if tag else "claims.json")
        write_json(out, {"entities": ents, "units": cunits})
        for x in files:
            if os.path.abspath(x) != os.path.abspath(out) and os.path.basename(x).startswith("claims_"):
                os.remove(x)
        files = [out]
        print(f"fixed: dropped {n_res} Results and {n_ent} unused entities; before: {os.path.basename(raw)}")
    errs, warns, n = check(units, context, bib_keys, ents, cunits, strict="--strict" in argv)
    if not os.path.exists(meta_file(d, tag)):
        warns.append(f"{os.path.basename(meta_file(d, tag))} missing: write it once the file is OK")
    if errs:
        print(f"{len(errs)} problems:")
        print("\n".join(errs[:150]))
        if len(errs) > 150:
            print(f"... and {len(errs) - 150} more")
        return 1
    for w in warns[:25]:
        print("warning:", w)
    print(f"OK: {len(cunits)} units, {n} claims, {len(ents)} entities ({', '.join(os.path.basename(f) for f in files)})")
    return 0


if __name__ == "__main__":
    sys.exit(main(sys.argv[1:]))
