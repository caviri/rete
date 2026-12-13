"""Shared helpers of the document2claims scripts: the vocabulary of the spec, paper folders, JSON files."""
import glob
import json
import os
import re
import unicodedata

HERE = os.path.dirname(os.path.abspath(__file__))
SPEC = os.path.join(HERE, "..", "reference", "spec.md")
SCHEMA = os.path.join(HERE, "schema.json")

# vocabulary of the RDF output (classes, properties, predicates under rel/, entity kinds under kind/)
VOCAB = "https://w3id.org/rete/claims/"
# default namespace of the papers themselves (--base changes it)
BASE = "https://w3id.org/rete/claims/paper/"

# licences under which the text of a paper may be republished (unit text and abstract go into the RDF)
OPEN = {"CC BY 4.0", "CC BY-SA 4.0", "CC0 1.0", "CC BY 3.0", "CC BY-SA 3.0", "CC BY 2.0", "CC0", "Public Domain"}
LICENCE_URL = {
    "CC BY 4.0": "https://creativecommons.org/licenses/by/4.0/",
    "CC BY-SA 4.0": "https://creativecommons.org/licenses/by-sa/4.0/",
    "CC BY-NC 4.0": "https://creativecommons.org/licenses/by-nc/4.0/",
    "CC BY-NC-SA 4.0": "https://creativecommons.org/licenses/by-nc-sa/4.0/",
    "CC BY-ND 4.0": "https://creativecommons.org/licenses/by-nd/4.0/",
    "CC BY-NC-ND 4.0": "https://creativecommons.org/licenses/by-nc-nd/4.0/",
    "CC0 1.0": "https://creativecommons.org/publicdomain/zero/1.0/",
    "arXiv non-exclusive": "http://arxiv.org/licenses/nonexclusive-distrib/1.0/",
}

KINDS = ["Method", "Model", "Dataset", "Benchmark", "Metric", "Task", "Concept", "Theorem", "Result",
         "Hyperparameter", "Hardware", "Software", "Organization", "Other"]

# preferred predicate -> plain-English label
PREFERRED = {
    "proposes": "proposes", "contributes": "contributes", "addresses": "addresses", "motivatedBy": "motivated by",
    "uses": "uses", "describedIn": "described in", "extends": "extends", "builds": "builds on", "implements": "implements",
    "appliedTo": "applied to", "partOf": "part of", "isA": "is a", "definedAs": "defined as", "requires": "requires",
    "enables": "enables", "causes": "causes", "improves": "improves", "reduces": "reduces",
    "assumes": "assumes", "proves": "proves", "hasStatement": "has statement", "implies": "implies",
    "evaluatedOn": "evaluated on", "trainedOn": "trained on", "measuredBy": "measured by",
    "outperforms": "outperforms", "underperforms": "underperforms", "comparedTo": "compared to",
    "hasValue": "has value", "hasMethod": "has method", "onDataset": "on dataset", "onModel": "on model", "byMetric": "by metric",
    "inSetting": "in setting", "ablates": "ablates", "findsThat": "finds that",
    "limitedBy": "limited by", "futureWork": "future work", "runsOn": "runs on", "releasedAt": "released at",
    "hasProperty": "has property", "hasHyperparameter": "has hyperparameter", "cites": "cites",
}
MODALITY = ["fact", "claim", "possibility", "negated", "question", "hypothesis", "conjecture"]
DTYPES = ["xsd:string", "xsd:integer", "xsd:decimal", "xsd:gYear", "xsd:date", "xsd:boolean", "latex"]
PAPER_ID = re.compile(r"^[A-Za-z0-9._-]+$")


def slug(s, n=80):
    s = unicodedata.normalize("NFKD", str(s or "")).encode("ascii", "ignore").decode().lower()
    return re.sub(r"[^a-z0-9]+", "-", s).strip("-")[:n] or "x"


def read_json(path):
    with open(path, encoding="utf-8") as fh:
        return json.load(fh)


def write_atomic(path, text):
    os.makedirs(os.path.dirname(os.path.abspath(path)), exist_ok=True)
    with open(path + ".part", "w", encoding="utf-8", newline="") as fh:
        fh.write(text)
    os.replace(path + ".part", path)


def write_json(path, obj, indent=None):
    write_atomic(path, json.dumps(obj, ensure_ascii=False, indent=indent) + "\n")


def paper_dir(arg):
    """A paper folder (holding paper.json, units.json ...) from a folder path or a paper.json path."""
    d = os.path.dirname(arg) if os.path.basename(arg) == "paper.json" else arg
    if not os.path.isdir(d):
        raise SystemExit(f"{arg}: not a paper folder (make one with from_arxiv.py or from_markdown.py, then prep.py)")
    return os.path.abspath(d)


def claims_files(d, tag=""):
    """The claims of a folder: claims[.tag].json, else claims_1.json, claims_2.json ... in numeric order."""
    one = os.path.join(d, f"claims.{tag}.json" if tag else "claims.json")
    if os.path.exists(one):
        return [one]
    if tag:
        return []
    return sorted(glob.glob(os.path.join(d, "claims_*.json")), key=lambda f: int(re.findall(r"(\d+)", os.path.basename(f))[-1]))


def load_claims(d, tag="", path=None):
    """(entities, units, files) of a folder's claims, chunk files merged in order. path: one given file instead."""
    files = [path] if path else claims_files(d, tag)
    ents, units = [], []
    for f in files:
        o = read_json(f)
        if isinstance(o, list):  # tolerate a bare list of units
            o = {"entities": [], "units": o}
        ents += o.get("entities", [])
        units += o.get("units", [])
    return ents, units, files


def load_inputs(d):
    """units, context and the full bibliography of a prepared folder."""
    try:
        units = read_json(os.path.join(d, "units.json"))["units"]
        ctx = read_json(os.path.join(d, "context.json"))
        bib = read_json(os.path.join(d, "bib.json"))
    except (OSError, ValueError, KeyError) as e:
        raise SystemExit(f"{d}: run prep.py first ({e})")
    return units, ctx, bib


def meta_file(d, tag=""):
    return os.path.join(d, f"meta.{tag}.json" if tag else "meta.json")
