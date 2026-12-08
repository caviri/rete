#!/usr/bin/env python3
"""Run the W3C RDF 1.2 syntax and evaluation tests, and the SPARQL 1.2 syntax
tests, against the `rete` CLI and score them.

The sibling of sparql_conformance.py (which scores query *evaluation*; run it on
`sparql/sparql12` for the SPARQL 1.2 evaluation tests). The suite is
w3c/rdf-tests, the revision in tests/w3c-rdf-tests.rev, directories `rdf/rdf12`
and `sparql/sparql12`.

  RDF 1.2 (N-Triples, N-Quads, Turtle, TriG, RDF/XML)
    positive syntax   `rete build --strict` accepts the file
    negative syntax   `rete build --strict` rejects it
    eval              the graph `rete` reads from the file equals the expected one.
                      Both are written back with `rete export --format nq` and
                      compared as multisets of lines with blank node labels erased,
                      so this is APPROXIMATE for graphs with several blank nodes
                      (it can over-pass, never under-pass).
  SPARQL 1.2 syntax
    positive / negative query and update syntax: a *syntax* verdict is "the engine
    said `parse error`", so an accepted query that then fails to evaluate is still
    accepted.

Usage: rdf12_conformance.py --rete <bin> --suite <rdf-tests checkout> [--list]
"""
import argparse
import re
import shutil
import subprocess
import sys
import tempfile
from collections import Counter
from pathlib import Path

import rdflib

MF = rdflib.Namespace("http://www.w3.org/2001/sw/DataAccess/tests/test-manifest#")
RDFT = rdflib.Namespace("http://www.w3.org/ns/rdftest#")
RDF_TYPE = rdflib.RDF.type

POSITIVE = {"TestNTriplesPositiveSyntax", "TestNTriplesPositiveC14N", "TestNTriplesPositiveC",
            "TestNQuadsPositiveSyntax", "TestNQuadsPositiveC14N", "TestNQuadsPositiveC",
            "TestTurtlePositiveSyntax", "TestTrigPositiveSyntax", "TestTriGPositiveSyntax"}
NEGATIVE = {"TestNTriplesNegativeSyntax", "TestNQuadsNegativeSyntax", "TestTurtleNegativeSyntax",
            "TestTrigNegativeSyntax", "TestTriGNegativeSyntax", "TestXMLNegativeSyntax",
            "TestTurtleNegativeEval", "TestTrigNegativeEval"}
EVAL = {"TestTurtleEval", "TestTrigEval", "TestXMLEval"}


def run(rete, *args, timeout=60):
    p = subprocess.run([rete, *map(str, args)], capture_output=True, text=True, timeout=timeout)
    return p.returncode, p.stdout, p.stderr


def graph_lines(rete, path: Path, tmp: Path):
    """The graph in `path` as sorted N-Quads lines, blank node labels erased."""
    out = tmp / "g.rete"
    rc, _, err = run(rete, "build", path, "-o", out, "--strict")
    if rc != 0:
        raise RuntimeError(err.strip().splitlines()[-1] if err.strip() else "build failed")
    rc, text, err = run(rete, "export", out, "--format", "nq", "--no-prefixes")
    if rc != 0:
        raise RuntimeError(err.strip())
    return sorted(re.sub(r"_:[A-Za-z0-9_.-]+", "_:b", ln) for ln in text.splitlines() if ln.strip())


def local(iri, base: Path) -> Path:
    return base / str(iri).rsplit("/", 1)[-1]


def rdf_tests(rete, suite: Path, listing, tally):
    for manifest in sorted((suite / "rdf" / "rdf12").rglob("manifest.ttl")):
        g = rdflib.Graph()
        try:
            g.parse(str(manifest), format="turtle")
        except Exception:
            continue
        base = manifest.parent
        cat = str(base.relative_to(suite / "rdf" / "rdf12"))
        for t in g.subjects(RDF_TYPE, None):
            kinds = {str(k).rsplit("#", 1)[-1] for k in g.objects(t, RDF_TYPE)} & (POSITIVE | NEGATIVE | EVAL)
            if not kinds:
                continue
            kind = next(iter(kinds))
            name = str(g.value(t, MF.name) or t)
            action = g.value(t, MF.action)
            if action is None:
                continue
            path = local(action, base)
            try:
                with tempfile.TemporaryDirectory() as td:
                    td = Path(td)
                    if kind in POSITIVE:
                        rc, _, err = run(rete, "build", path, "-o", td / "x.rete", "--strict")
                        ok, why = rc == 0, err.strip()[-120:]
                    elif kind in NEGATIVE:
                        rc, _, err = run(rete, "build", path, "-o", td / "x.rete", "--strict")
                        ok, why = rc != 0, "accepted"
                    else:
                        want = graph_lines(rete, local(g.value(t, MF.result), base), td)
                        got = graph_lines(rete, path, td)
                        ok, why = got == want, f"{len(got)} lines, expected {len(want)}"
                status = "pass" if ok else "FAIL"
            except Exception as e:  # build/export failure on an eval test
                status, why = "FAIL", str(e)[:120]
            tally.setdefault(cat, Counter())[status] += 1
            if listing and status != "pass":
                print(f"  {status} [{cat}] {name} -- {why}")


def sparql_syntax_tests(rete, suite: Path, listing, tally):
    empty = Path(tempfile.mkdtemp()) / "empty.rete"
    nq = empty.with_suffix(".nq")
    nq.write_text("<http://e/s> <http://e/p> <http://e/o> .\n")
    run(rete, "build", nq, "-o", empty)
    for manifest in sorted((suite / "sparql" / "sparql12").rglob("manifest.ttl")):
        g = rdflib.Graph()
        try:
            g.parse(str(manifest), format="turtle")
        except Exception:
            continue
        base = manifest.parent
        cat = "sparql12/" + str(base.relative_to(suite / "sparql" / "sparql12"))
        for t in g.subjects(RDF_TYPE, None):
            kinds = {str(k).rsplit("#", 1)[-1] for k in g.objects(t, RDF_TYPE)}
            kind = next((k for k in kinds if k.endswith("SyntaxTest") or k.endswith("UpdateSyntaxTest")
                         or "SyntaxTest" in k), None)
            if kind is None:
                continue
            positive, update = kind.startswith("Positive"), "Update" in kind
            name = str(g.value(t, MF.name) or t)
            action = g.value(t, MF.action)
            if action is None:
                continue
            text = local(action, base).read_text(encoding="utf-8")
            with tempfile.TemporaryDirectory() as td:
                if update:
                    copy = Path(td) / "u.rete"
                    shutil.copy(empty, copy)
                    rc, out, err = run(rete, "local", "update", copy, text)
                else:
                    rc, out, err = run(rete, "sparql", empty, text)
            rejected = "parse" in (err + out).lower() and rc != 0
            ok = (not rejected) if positive else rejected
            status = "pass" if ok else "FAIL"
            tally.setdefault(cat, Counter())[status] += 1
            if listing and not ok:
                print(f"  FAIL [{cat}] {name} -- {(err.strip().splitlines() or [''])[-1][:110]}")


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--rete", required=True)
    ap.add_argument("--suite", required=True, help="a w3c/rdf-tests checkout")
    ap.add_argument("--list", action="store_true")
    args = ap.parse_args()
    suite = Path(args.suite)
    tally = {}
    rdf_tests(args.rete, suite, args.list, tally)
    sparql_syntax_tests(args.rete, suite, args.list, tally)
    total = Counter()
    print(f"{'category':44} pass  FAIL")
    for cat in sorted(tally):
        c = tally[cat]
        total.update(c)
        print(f"{cat:44} {c['pass']:>4} {c['FAIL']:>5}")
    n = sum(total.values())
    print(f"\nTOTAL {n} tests: {total['pass']} pass, {total['FAIL']} fail")
    return 0


if __name__ == "__main__":
    sys.exit(main())
