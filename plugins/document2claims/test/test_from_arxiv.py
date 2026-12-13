"""Tests for skills/document2claims/scripts/from_arxiv.py on a synthetic LaTeXML page.

    python -I -m unittest discover -s test -p 'test_from_arxiv.py' -v     (from plugins/document2claims)
"""
import json
import os
import re
import subprocess
import sys
import tempfile
import unittest

try:
    import lxml  # noqa: F401
except ImportError:
    raise unittest.SkipTest("lxml is not installed (pip install lxml)")

HERE = os.path.dirname(os.path.abspath(__file__))
SCRIPT = os.path.join(HERE, "..", "skills", "document2claims", "scripts", "from_arxiv.py")
FIXTURE = os.path.join(HERE, "fixtures", "arxiv-mini.html")


def run(*args):
    return subprocess.run([sys.executable, "-I", SCRIPT, *args], capture_output=True, text=True, encoding="utf8")


class FromArxiv(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.tmp = tempfile.TemporaryDirectory()
        r = run(FIXTURE, "--out", cls.tmp.name, "--id", "mini")
        cls.result = r
        assert r.returncode == 0, r.stderr
        with open(os.path.join(cls.tmp.name, "mini", "paper.json"), encoding="utf8") as f:
            cls.paper = json.load(f)
        cls.secs = {s["id"]: s for s in cls.paper["sections"]}

    @classmethod
    def tearDownClass(cls):
        cls.tmp.cleanup()

    def blocks(self, kind):
        return [b[kind] for s in self.paper["sections"] for b in s["blocks"] if kind in b]

    def test_summary_line(self):
        out = self.result.stdout.strip()
        self.assertEqual(len(out.splitlines()), 1)
        self.assertRegex(out, r"^mini: 8 sections, \d+ paragraphs, 2 equations, 1 tables, 1 figures, \d+ citations, 2 bib entries$")

    def test_metadata(self):
        p = self.paper
        self.assertEqual(p["id"], "mini")
        self.assertEqual(p["title"], "Mini Transformers for $n$-Tiny Graphs")
        self.assertEqual(p["source"], "arxiv-html")
        self.assertEqual(p["ids"], {"arxiv": "2401.01234v2", "url": "https://arxiv.org/abs/2401.01234v2",
                                    "doi": "10.48550/arXiv.2401.01234"})
        self.assertEqual(p["year"], 2024)

    def test_authors(self):
        self.assertEqual(self.paper["authors"], [
            {"name": "Ada Lovelace", "inst": "Analytical Engines Ltd"},
            {"name": "Charles Babbage", "inst": "Difference University"},
        ])

    def test_abstract(self):
        self.assertEqual(self.paper["abstract"], "We study $f(x)$ on small graphs, extending [[cites:bib.bib1]].")

    def test_sections(self):
        got = [(s["id"], s["number"], s["level"], s["title"]) for s in self.paper["sections"]]
        self.assertEqual(got, [
            ("S1", "1", 1, "Introduction"),
            ("S2", "2", 1, "Method"),
            ("S2.1", "2.1", 2, "Training"),
            ("S3", "3", 1, "Results"),
            ("S4", "4", 1, "Conclusion"),
            ("x1", "", 1, "Acknowledgements"),
            ("SA", "A", 1, "Extra details"),
            ("SA.1", "A.1", 2, "Hyperparameters"),
        ])
        self.assertEqual(len({s for s in self.secs}), 8)

    def test_paragraph_inline(self):
        p = self.secs["S1"]["blocks"][0]["p"]
        self.assertIn("[[cites:bib.bib1]][[cites:bib.bib2]]", p)
        self.assertIn("$\\mathcal{L}=\\sum_{i}\\ell_{i}$", p)
        self.assertIn("`train()`", p)
        self.assertIn(" (footnote: See the code <https://example.org/code>.)", p)
        self.assertNotIn("<", p.replace("<https://example.org/code>", ""))

    def test_list(self):
        lists = self.blocks("list")
        self.assertEqual(lists, [["a model with $O(n)$ cost;", "a benchmark."]])

    def test_equations(self):
        eqs = [b for s in self.paper["sections"] for b in s["blocks"] if "eq" in b]
        self.assertEqual(eqs, [{"eq": "s=\\frac{a}{b}", "n": "(1)"}, {"eq": "t=s^{2}"}])

    def test_theorem(self):
        thm = self.blocks("thm")
        self.assertEqual(len(thm), 1, "the proof is not a format kind and is dropped")
        self.assertEqual(thm[0]["kind"], "theorem")
        self.assertEqual(thm[0]["label"], "Theorem 1")
        self.assertEqual(thm[0]["text"], "Every $G$ has a score [[cites:bib.bib2]].")

    def test_table(self):
        self.assertEqual(self.blocks("table"), [{
            "n": "1", "caption": "Accuracy on the benchmark.",
            "rows": [["Method", "Acc"], ["Baseline", "80.1"], ["Ours", "91.2"]]}])

    def test_figure(self):
        self.assertEqual(self.blocks("fig"), [{"n": "1", "caption": "Training loss of $f$ over time."}])
        self.assertEqual([next(iter(b)) for b in self.secs["S2.1"]["blocks"]], ["p", "fig"])

    def test_bib(self):
        bib = {b["key"]: b for b in self.paper["bib"]}
        self.assertEqual(list(bib), ["bib.bib1", "bib.bib2"])
        self.assertEqual(bib["bib.bib1"]["doi"], "10.1000/xyz123")
        self.assertEqual(bib["bib.bib1"]["title"], "Graphs for everyone")
        self.assertEqual(bib["bib.bib1"]["year"], "2020")
        self.assertEqual(bib["bib.bib2"]["arxiv"], "2101.00001")
        self.assertEqual(bib["bib.bib2"]["label"], "Jones et al., 2021")

    def test_every_citation_resolves(self):
        text = json.dumps(self.paper)
        keys = set(re.findall(r"\[\[cites:([^\]]+)\]\]", text))
        self.assertEqual(keys, {"bib.bib1", "bib.bib2"})
        self.assertLessEqual(keys, {b["key"] for b in self.paper["bib"]})

    def test_licence_from_page(self):
        self.assertEqual(self.paper["licence"], "CC BY 4.0")

    def test_licence_override_and_none(self):
        with tempfile.TemporaryDirectory() as d:
            r = run(FIXTURE, "--out", d, "--id", "x", "--licence", "CC0 1.0")
            self.assertEqual(r.returncode, 0, r.stderr)
            with open(os.path.join(d, "x", "paper.json"), encoding="utf8") as f:
                self.assertEqual(json.load(f)["licence"], "CC0 1.0")
            with open(FIXTURE, encoding="utf8") as f:
                src = f.read()
            src = re.sub(r'<a id="license-tr".*?</a>', "", src)
            page = os.path.join(d, "nolic.html")
            with open(page, "w", encoding="utf8", newline="\n") as f:
                f.write(src)
            self.assertEqual(run(page, "--out", d).returncode, 0)
            with open(os.path.join(d, "nolic", "paper.json"), encoding="utf8") as f:
                self.assertIsNone(json.load(f)["licence"])

    def test_arxiv_licence_text(self):
        with tempfile.TemporaryDirectory() as d:
            with open(FIXTURE, encoding="utf8") as f:
                src = f.read()
            src = src.replace("http://creativecommons.org/licenses/by/4.0/", "https://info.arxiv.org/help/license/index.html")
            src = src.replace("License: CC BY 4.0", "License: arXiv.org perpetual non-exclusive license")
            page = os.path.join(d, "p.html")
            with open(page, "w", encoding="utf8", newline="\n") as f:
                f.write(src)
            self.assertEqual(run(page, "--out", d).returncode, 0)
            with open(os.path.join(d, "p", "paper.json"), encoding="utf8") as f:
                self.assertEqual(json.load(f)["licence"], "arXiv non-exclusive")

    def test_bad_input(self):
        r = run("not-an-id")
        self.assertNotEqual(r.returncode, 0)
        self.assertIn("not an arXiv id", r.stderr)


if __name__ == "__main__":
    unittest.main()
