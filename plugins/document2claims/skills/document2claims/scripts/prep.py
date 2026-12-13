"""Cut a paper into extraction units (offline).

    python -I prep.py <paper folder | paper.json>... [--keep-appendix]

Reads   <folder>/paper.json (see reference/paper-format.md; made by from_arxiv.py or from_markdown.py)
Writes  <folder>/units.json    what the extractor reads: one unit per paragraph, numbered equation, list, table,
                               figure caption, theorem or algorithm, with $math$ and [[cites:key]] markers
        <folder>/context.json  what the extractor reads: the paper, its authors (person: refs), the outline, the
                               skipped sections and the works the units cite
        <folder>/bib.json      the whole bibliography (validate.py and to_rdf.py read it)

References, appendices (lettered sections and everything after an "Appendix" heading), checklists and
acknowledgments are skipped; --keep-appendix keeps lettered sections.
"""
import os
import re
import sys

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
from common import PAPER_ID, paper_dir, read_json, slug, write_json  # noqa: E402

SKIP_TITLE = re.compile(r"^\s*(references?|bibliography|works cited|appendix|appendices|supplementary|supplemental|"
                        r"(\S+ )?paper checklist|checklist)\b", re.I)
ACK_TITLE = re.compile(r"acknowledg|funding|disclosure|author contributions|ethics statement$|competing interests", re.I)
LETTER_NUM = re.compile(r"^[A-Z](\.\d+)*$")
MAX_TABLE_CHARS = 3500
THM_KINDS = {"theorem", "lemma", "proposition", "corollary", "definition", "assumption", "remark", "example", "claim",
             "conjecture", "algorithm"}


def clean(s):
    return re.sub(r"[ \t]+", " ", str(s or "")).strip()


def table_text(rows):
    lines, total = [], 0
    for i, r in enumerate(rows or []):
        line = " | ".join(clean(c).replace("\n", " ") for c in r)
        total += len(line) + 1
        if total > MAX_TABLE_CHARS:
            lines.append(f"[... {len(rows) - i} more rows omitted]")
            break
        lines.append(line)
    return "\n".join(lines)


class Units:
    def __init__(self):
        self.units, self.ids, self.cnt = [], set(), {}

    def uid(self, base):
        u, k = base, 2
        while u in self.ids:
            u, k = f"{base}-{k}", k + 1
        self.ids.add(u)
        return u

    def next(self, sec, letter):
        self.cnt[(sec, letter)] = self.cnt.get((sec, letter), 0) + 1
        return self.cnt[(sec, letter)]

    def add(self, base, kind, text, sec):
        self.units.append({"id": self.uid(base), "kind": kind, "section": sec, "text": text})


def blocks_to_units(U, blocks, sec):
    for b in blocks or []:
        if not isinstance(b, dict) or not b:
            continue
        k = next(iter(b))
        v = b[k]
        if k == "p":
            t = clean(v)
            if t:
                U.add(f"{sec}.p{U.next(sec, 'p')}", "paragraph", t, sec)
        elif k == "eq":
            tex, n = str(v).strip(), str(b.get("n") or "")
            m = re.search(r"\d+[a-z]?", n)
            if m:
                U.add(f"{sec}.E{m.group(0)}", "equation", f"$${tex}$$ " + (n if n.startswith("(") else f"({n})"), sec)
            else:  # unnumbered: glued to the paragraph before it
                prev = U.units[-1] if U.units else None
                if prev and prev["section"] == sec and prev["kind"] in ("paragraph", "list"):
                    prev["text"] += f"\n$${tex}$$"
                else:
                    U.add(f"{sec}.e{U.next(sec, 'e')}", "equation", f"$${tex}$$", sec)
        elif k == "list":
            t = "\n".join("- " + clean(x) for x in v if clean(x))
            if t:
                U.add(f"{sec}.L{U.next(sec, 'L')}", "list", t, sec)
        elif k == "table":
            cap, n, body = clean(v.get("caption")), str(v.get("n") or ""), table_text(v.get("rows"))
            if cap or body:
                base = f"T{n}" if n else f"T{sec}x{U.next(sec, 'T')}"
                U.add(base, "table", (f"Table {n}: " if n else "Table: ") + cap + ("\n" + body if body else ""), sec)
        elif k == "fig":
            cap, n = clean(v.get("caption")), str(v.get("n") or "")
            if cap:
                base = f"F{n}" if n else f"F{sec}x{U.next(sec, 'F')}"
                U.add(base, "figure", (f"Figure {n}: " if n else "Figure: ") + cap, sec)
        elif k == "thm":
            kind = str(v.get("kind") or "theorem").lower()
            kind = kind if kind in THM_KINDS else "theorem"
            t = clean(v.get("label") or kind.capitalize()).rstrip(".") + ". " + str(v.get("text") or "").strip()
            if kind == "algorithm":
                U.add(f"{sec}.Alg{U.next(sec, 'Alg')}", "algorithm", t, sec)
            else:
                U.add(f"{sec}.Th{U.next(sec, 'Th')}", "theorem", t, sec)
        # other block kinds (code, raw) are dropped


def classify(sections, keep_appendix=False):
    """None for the main body, else the reason the section is skipped."""
    out, stop = [], None
    for s in sections:
        t, n = s.get("title") or "", str(s.get("number") or "")
        if stop is None and (SKIP_TITLE.match(t) or (not keep_appendix and n and LETTER_NUM.match(n))):
            stop = "appendix or back matter"
        if stop:
            out.append(stop)
        elif ACK_TITLE.search(t):
            out.append("acknowledgments")
        else:
            out.append(None)
    return out


def person_refs(authors):
    refs, seen = [], set()
    for i, a in enumerate(authors or [], 1):
        base = slug(a.get("name") or f"author-{i}", 40)
        r, k = base, 2
        while r in seen:
            r, k = f"{base}-{k}", k + 1
        seen.add(r)
        refs.append("person:" + r)
    return refs


def bib_label(b):
    text = re.sub(r"\s+", " ", str(b.get("text") or "")).strip()
    if b.get("title"):
        first = re.split(r"[,\"“*(]| et al| and ", text, maxsplit=1)[0].split()  # first author: surname last
        lab = (first[-1].strip(".") + ": " if first else "") + str(b["title"])
    else:
        lab = text
    lab = lab[:100]
    if b.get("year") and str(b["year"]) not in lab:
        lab += f" ({b['year']})"
    return lab


def prep(arg, keep_appendix=False):
    d = paper_dir(arg)
    p = read_json(os.path.join(d, "paper.json"))
    pid = str(p.get("id") or "")
    if not PAPER_ID.match(pid):
        raise SystemExit(f"{d}: paper.json id {pid!r} must be letters, digits, dot, underscore or hyphen")
    secs = p.get("sections") or []
    for i, s in enumerate(secs):
        s.setdefault("id", ("S" + str(s["number"])) if s.get("number") else f"x{i + 1}")
    U = Units()
    U.add("A", "abstract", clean(p.get("abstract")), "abstract")
    outline, skipped = [], []
    for s, why in zip(secs, classify(secs, keep_appendix)):
        sid = str(s["id"])
        if why:
            skipped.append({"section": s.get("number") or s.get("title"), "title": s.get("title"), "reason": why})
            continue
        n0 = len(U.units)
        blocks_to_units(U, s.get("blocks"), sid)
        outline.append({"id": sid, "number": s.get("number") or "", "title": s.get("title") or "", "level": int(s.get("level") or 1),
                        "units": len(U.units) - n0})
    if not U.units[0]["text"]:
        U.units[0]["text"] = "(no abstract)"

    bib_full = [b for b in (p.get("bib") or []) if isinstance(b, dict) and b.get("key")]
    bmap = {b["key"]: b for b in bib_full}
    cited, seen = [], set()
    for u in U.units:
        for k in re.findall(r"\[\[cites:([^\]]+)\]\]", u["text"]):
            if k not in seen:
                seen.add(k)
                cited.append(k)
    missing = [k for k in cited if k not in bmap]
    if missing:  # a marker the bibliography cannot back stays as plain text, so no claim can point at it
        gone = set(missing)
        for u in U.units:
            u["text"] = re.sub(r"\[\[cites:([^\]]+)\]\]", lambda m: f"[{m.group(1)}]" if m.group(1) in gone else m.group(0), u["text"])
        cited = [k for k in cited if k not in gone]
    bib = []
    for k in cited:
        b = bmap.get(k)
        if not b:
            continue
        e = {"k": k, "t": bib_label(b)}
        for f in ("doi", "arxiv"):
            if b.get(f):
                e[f] = b[f]
        bib.append(e)

    authors = p.get("authors") or []
    refs = person_refs(authors)
    ctx = {"paper": {"ref": f"paper:{pid}", "id": pid, "title": p.get("title") or "", "licence": p.get("licence"),
                     "source": p.get("source"), "venue": p.get("venue"), "year": p.get("year")},
           "authors": [{"ref": r, "name": a.get("name"), "inst": a.get("inst")} for r, a in zip(refs, authors)],
           "outline": outline, "skipped": skipped, "bib": bib}
    write_json(os.path.join(d, "units.json"), {"paper": pid, "units": U.units})
    write_json(os.path.join(d, "context.json"), ctx)
    write_json(os.path.join(d, "bib.json"), bib_full)
    chars = sum(len(u["text"]) for u in U.units) + len(str(ctx))
    print(f"{pid}: {len(U.units)} units, {len(bib)} cited works, {len(skipped)} skipped sections, ~{chars // 4} input tokens"
          + (f"; {len(missing)} citation keys not in bib ({', '.join(missing[:5])})" if missing else ""))
    return len(U.units), chars // 4


if __name__ == "__main__":
    args = [x for x in sys.argv[1:] if not x.startswith("--")]
    if not args:
        print(__doc__)
        sys.exit(2)
    for x in args:
        prep(x, "--keep-appendix" in sys.argv)
