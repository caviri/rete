"""End-to-end tests of the document2claims scripts on the invented example paper (stdlib only, no network).

    python -I -m unittest discover -s test -v        (from plugins/document2claims)
"""
import json
import os
import re
import shutil
import subprocess
import sys
import tempfile
import threading
import unittest
from http.server import BaseHTTPRequestHandler, HTTPServer

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
S = os.path.join(ROOT, "skills", "document2claims", "scripts")
EXAMPLE = os.path.join(ROOT, "example", "routelite.md")
GOLD = os.path.join(ROOT, "example", "gold", "routelite-demo")
NT = re.compile(r'^<[^<>"{}|^`\\\s]+> <[^<>"{}|^`\\\s]+> (?:<[^<>"{}|^`\\\s]+>|"(?:[^"\\]|\\.)*"(?:\^\^<[^<>\s]+>|@[a-z-]+)?) \.$')


def run(*args, cwd=None, ok=True):
    p = subprocess.run([sys.executable, "-I", *args], capture_output=True, text=True, encoding="utf-8", cwd=cwd)
    if ok and p.returncode != 0:
        raise AssertionError(f"{args[0]} failed ({p.returncode}):\n{p.stdout}\n{p.stderr}")
    return p


def read(path):
    with open(path, encoding="utf-8") as fh:
        return json.load(fh)


def text(path):
    with open(path, encoding="utf-8") as fh:
        return fh.read()


def write(path, obj):
    with open(path, "w", encoding="utf-8", newline="") as fh:
        json.dump(obj, fh)


class Pipeline(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.mkdtemp(prefix="document2claims-test-")
        run(os.path.join(S, "from_markdown.py"), EXAMPLE, "--out", self.tmp)
        self.d = os.path.join(self.tmp, "routelite-demo")
        run(os.path.join(S, "prep.py"), self.d)

    def tearDown(self):
        shutil.rmtree(self.tmp, ignore_errors=True)

    def gold(self):
        for f in ("claims.json", "meta.json"):
            shutil.copy(os.path.join(GOLD, f), self.d)

    def test_markdown_to_paper(self):
        p = read(os.path.join(self.d, "paper.json"))
        self.assertEqual(p["title"], "RouteLite: Cheap Token Routing for Mixture-of-Experts Inference")
        self.assertEqual([a["name"] for a in p["authors"]], ["Ada Example", "Ben Sample"])
        self.assertEqual(p["licence"], "CC BY 4.0")
        self.assertEqual([(s["number"], s["title"]) for s in p["sections"]],
                         [("1", "Introduction"), ("2", "Method"), ("3", "Experiments"), ("4", "Conclusion")])
        self.assertIn("[[cites:shazeer2017]]", p["abstract"])
        self.assertEqual({b["key"]: b.get("arxiv") for b in p["bib"]}, {"shazeer2017": "1701.06538", "fedus2022": "2101.03961"})
        blocks = [k for s in p["sections"] for b in s["blocks"] for k in b]
        self.assertEqual(blocks.count("eq"), 1)
        self.assertEqual(blocks.count("thm"), 1)
        table = [b["table"] for s in p["sections"] for b in s["blocks"] if "table" in b]
        self.assertEqual(len(table), 1)
        self.assertEqual(table[0]["n"], "1")
        self.assertEqual(table[0]["rows"][2], ["RouteLite", "70.4", "57.9", "0.17"])

    def test_prep_units(self):
        u = read(os.path.join(self.d, "units.json"))["units"]
        self.assertEqual([x["id"] for x in u], ["A", "S1.p1", "S1.p2", "S2.p1", "S2.E1", "S2.p2", "S2.Th1", "S3.p1", "T1", "F1", "S3.p2", "S4.p1"])
        self.assertTrue(u[4]["text"].endswith("(1)"))
        ctx = read(os.path.join(self.d, "context.json"))
        self.assertEqual(ctx["paper"]["ref"], "paper:routelite-demo")
        self.assertEqual([a["ref"] for a in ctx["authors"]], ["person:ada-example", "person:ben-sample"])
        self.assertEqual([b["k"] for b in ctx["bib"]], ["shazeer2017", "fedus2022"])
        self.assertTrue(ctx["bib"][0]["t"].startswith("Shazeer: Outrageously"))

    def test_gold_validates_strict(self):
        self.gold()
        out = run(os.path.join(S, "validate.py"), self.d, "--strict").stdout
        self.assertIn("OK: 12 units", out)

    def test_validate_reports_problems(self):
        self.gold()
        c = read(os.path.join(self.d, "claims.json"))
        c["units"] = c["units"][:-1]
        c["units"][0]["claims"].append({"s": "cites:nobody2020", "p": "uses", "o": "local:routelite"})
        write(os.path.join(self.d, "claims.json"), c)
        p = run(os.path.join(S, "validate.py"), self.d, ok=False)
        self.assertEqual(p.returncode, 1)
        self.assertIn("unit ids differ", p.stdout)
        self.assertIn("unknown bib key", p.stdout)

    def test_fix_drops_what_cannot_be_saved(self):
        self.gold()
        c = read(os.path.join(self.d, "claims.json"))
        claims = c["units"][0]["claims"]
        for x in claims:
            if x["s"] == "local:res-abstract-mmlu-acc" and x["p"] == "hasValue":
                x["o"]["value"] = "71.9"  # not printed in the abstract: the Result must go
        claims.append({"s": "local:routelite", "p": "HasProperty", "o": {"value": "cheap", "datatype": "XSD:String"}})
        write(os.path.join(self.d, "claims.json"), c)
        self.assertEqual(run(os.path.join(S, "validate.py"), self.d, "--strict", ok=False).returncode, 1)
        out = run(os.path.join(S, "validate.py"), self.d, "--strict", "--fix").stdout
        self.assertIn("dropped 1 Results", out)
        self.assertIn("OK", out)
        fixed = read(os.path.join(self.d, "claims.json"))
        refs = {e["ref"] for e in fixed["entities"]}
        self.assertNotIn("local:res-abstract-mmlu-acc", refs)
        self.assertIn({"s": "local:routelite", "p": "hasProperty", "o": {"value": "cheap", "datatype": "xsd:string"}}, fixed["units"][0]["claims"])
        self.assertTrue(os.path.exists(os.path.join(self.d, "claims.raw.json")))

    def test_merge_parts(self):
        c = read(os.path.join(GOLD, "claims.json"))
        write(os.path.join(self.d, "claims_1.json"), {"entities": c["entities"], "units": c["units"][:6]})
        write(os.path.join(self.d, "claims_2.json"), {"entities": c["entities"][:3], "units": c["units"][6:]})
        run(os.path.join(S, "validate.py"), self.d)
        run(os.path.join(S, "merge.py"), self.d)
        m = read(os.path.join(self.d, "claims.json"))
        self.assertEqual(len(m["units"]), 12)
        self.assertEqual(len(m["entities"]), len(c["entities"]))
        self.assertTrue(os.path.exists(os.path.join(self.d, "parts", "claims_2.json")))

    def test_rdf(self):
        self.gold()
        run(os.path.join(S, "to_rdf.py"), self.d)
        lines = text(os.path.join(self.d, "claims.nt")).splitlines()
        bad = [x for x in lines if not NT.match(x)]
        self.assertEqual(bad, [])
        P = "<https://w3id.org/rete/claims/paper/routelite-demo>"
        V = "https://w3id.org/rete/claims/"
        self.assertIn(f"{P} <http://www.w3.org/1999/02/22-rdf-syntax-ns#type> <https://schema.org/ScholarlyArticle> .", lines)
        self.assertTrue(any(x.startswith(f"{P} <{V}rel/proposes> <https://w3id.org/rete/claims/paper/routelite-demo/entity/routelite>") for x in lines))
        self.assertTrue(any(f"<{V}rel/hasValue> \"0.17\"^^<http://www.w3.org/2001/XMLSchema#decimal>" in x for x in lines))
        self.assertTrue(any("<https://schema.org/sameAs> <https://arxiv.org/abs/1701.06538>" in x for x in lines))
        self.assertTrue(any(x.startswith("<https://w3id.org/rete/claims/paper/routelite-demo/unit/A> <https://schema.org/text>") for x in lines))
        stats = read(os.path.join(self.d, "claims.stats.json"))
        self.assertEqual(stats["claims"], 83)

    def test_rdf_text_follows_licence(self):
        self.gold()
        p = read(os.path.join(self.d, "paper.json"))
        p["licence"] = "CC BY-NC-ND 4.0"
        write(os.path.join(self.d, "paper.json"), p)
        run(os.path.join(S, "to_rdf.py"), self.d)
        nt = text(os.path.join(self.d, "claims.nt"))
        self.assertNotIn("/unit/A> <https://schema.org/text>", nt)
        self.assertNotIn("<https://schema.org/abstract>", nt)
        run(os.path.join(S, "to_rdf.py"), self.d, "--text")
        self.assertIn("/unit/A> <https://schema.org/text>", text(os.path.join(self.d, "claims.nt")))

    def test_rdf_refuses_invalid(self):
        self.gold()
        c = read(os.path.join(self.d, "claims.json"))
        c["units"][0]["claims"] = []
        write(os.path.join(self.d, "claims.json"), c)
        self.assertNotEqual(run(os.path.join(S, "to_rdf.py"), self.d, ok=False).returncode, 0)

    def test_evaluate(self):
        self.gold()
        shutil.copy(os.path.join(self.d, "claims.json"), os.path.join(self.d, "claims.same.json"))
        c = read(os.path.join(self.d, "claims.json"))
        c["entities"] = [e for e in c["entities"] if e["ref"] != "local:gsm8k"]
        c["units"] = [{**u, "claims": [x for x in u["claims"] if "gsm8k" not in json.dumps(x)]} for u in c["units"]]
        write(os.path.join(self.d, "claims.less.json"), c)
        run(os.path.join(S, "evaluate.py"), self.d, "--json", os.path.join(self.tmp, "rows.json"))
        rows = {r["tag"]: r for r in read(os.path.join(self.tmp, "rows.json"))}
        self.assertEqual(set(rows), {"same", "less"})
        self.assertEqual(rows["same"]["quality"], 1.0)
        self.assertLess(rows["less"]["ent_recall"], 1.0)
        self.assertLess(rows["less"]["res_loose"], 1.0)


class Stub(BaseHTTPRequestHandler):
    """An OpenAI-compatible server answering from the gold claims: one 429 first, the first answer forgets a unit
    (a repair round must fix it), one answer comes in a code fence."""
    state = {}

    def log_message(self, *a):
        pass

    def do_POST(self):
        st = Stub.state
        body = json.loads(self.rfile.read(int(self.headers["Content-Length"])))
        st["bodies"].append(body)
        st["auth"].append(self.headers.get("Authorization"))
        st["n"] += 1
        if st["n"] == 1:
            self.send_response(429)
            self.send_header("Retry-After", "1")
            self.end_headers()
            return
        first_user = body["messages"][1]["content"]
        ids = re.search(r"exactly these \d+ unit ids in this order: (.*?)\. Output", first_user, re.S).group(1).split(", ")
        gold = st["gold"]
        by = {u["id"]: u for u in gold["units"]}
        units = [by[i] for i in ids]
        used = {x for u in units for c in u["claims"] for x in (c["s"], c["o"]) if isinstance(x, str)}
        known = set(re.findall(r"^(local:[a-z0-9-]+) \|", first_user.split("units.json (this chunk")[0], re.M))
        ents = [e for e in gold["entities"] if e["ref"] in used and e["ref"] not in known]
        if len(body["messages"]) == 2 and st["answers"] == 0 and len(units) > 1:
            units = units[:-1]
        st["answers"] += 1
        text = json.dumps({"entities": ents, "units": units})
        if st["answers"] == 2:
            text = "```json\n" + text + "\n```"
        out = json.dumps({"model": "stub-model-1", "choices": [{"message": {"content": text}}],
                          "usage": {"prompt_tokens": len(first_user) // 4, "completion_tokens": len(text) // 4}}).encode()
        self.send_response(200)
        self.send_header("Content-Type", "application/json")
        self.send_header("Content-Length", str(len(out)))
        self.end_headers()
        self.wfile.write(out)


class ExtractApi(unittest.TestCase):
    def test_extract_with_stub_server(self):
        tmp = tempfile.mkdtemp(prefix="document2claims-api-")
        try:
            run(os.path.join(S, "from_markdown.py"), EXAMPLE, "--out", tmp)
            d = os.path.join(tmp, "routelite-demo")
            run(os.path.join(S, "prep.py"), d)
            Stub.state = {"n": 0, "answers": 0, "bodies": [], "auth": [], "gold": read(os.path.join(GOLD, "claims.json"))}
            srv = HTTPServer(("127.0.0.1", 0), Stub)
            threading.Thread(target=srv.serve_forever, daemon=True).start()
            env = os.path.join(tmp, "test.env")
            with open(env, "w", encoding="utf-8") as fh:
                fh.write(f"CLAIMS_API_BASE=http://127.0.0.1:{srv.server_port}/v1\nCLAIMS_API_KEY=secret-test-key\nCLAIMS_MODEL=stub\n")
            args = [os.path.join(S, "extract_api.py"), d, "--env-file", env, "--max-out", "900", "--papers", "1"]
            p = run(*args)
            self.assertIn("done: 1 valid", p.stdout)
            meta, use = read(os.path.join(d, "meta.json")), read(os.path.join(d, "usage.json"))
            self.assertEqual(meta["model"], "stub-model-1")
            self.assertTrue(meta["endpoint"].startswith("127.0.0.1"))
            self.assertTrue(use["valid"])
            self.assertGreater(use["chunks"], 1)
            self.assertTrue(any(r["round"] == 1 for r in use["latency"]), "no repair round")
            for f in os.listdir(d):
                with open(os.path.join(d, f), encoding="utf-8", errors="replace") as fh:
                    self.assertNotIn("secret-test-key", fh.read(), f)
            self.assertNotIn("secret-test-key", p.stdout + p.stderr)
            self.assertEqual(set(Stub.state["auth"]), {"Bearer secret-test-key"})
            self.assertTrue(all(b["temperature"] == 0 and b["chat_template_kwargs"]["enable_thinking"] is False for b in Stub.state["bodies"]))
            run(os.path.join(S, "validate.py"), d)
            n = Stub.state["n"]
            p2 = run(*args)  # resumable: valid claims are not extracted again
            self.assertIn("already have valid claims", p2.stdout)
            self.assertEqual(Stub.state["n"], n)
            srv.shutdown()
            srv.server_close()
        finally:
            shutil.rmtree(tmp, ignore_errors=True)


if __name__ == "__main__":
    unittest.main()
