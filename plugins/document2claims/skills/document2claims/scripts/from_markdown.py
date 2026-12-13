"""Markdown -> paper.json (offline, stdlib only). The route for PDFs and anything that is not arXiv HTML: write (or
convert) the paper to Markdown in the shape below, then run this.

    python -I from_markdown.py paper.md [--out papers] [--id ID]

Writes <out>/<id>/paper.json (id from the front matter, else --id, else the file name).

Front matter (optional, between --- lines, one `key: value` per line):
    id, title, licence, year, venue, doi, arxiv, url, source (default "markdown")
    authors: one per following line as "- Name | Institution | ORCID" (institution and ORCID optional),
             or on one line separated by ";"
Body:
    # Title                      first level-1 heading, when the front matter has no title
    ## Abstract                  a heading named Abstract: its paragraphs are the abstract
    ## 3.1 Method                headings; a leading number (3, 3.1, A, B.2) is the section number; the level is the
                                 number of # (minus one when the title is a level-1 heading)
    paragraphs                   separated by blank lines; $math$ kept as is
    $$ ... $$ (3) or \\tag{3}    a display equation, numbered when it carries (n) or \\tag{n}
    - item / 1. item             a list
    Table 2: caption + a pipe table (caption line just before or after the table)
    Figure 3: caption            a figure caption (also ![caption](file))
    **Theorem 1.** text          theorem-like: Theorem, Lemma, Proposition, Corollary, Definition, Assumption,
                                 Remark, Example, Claim, Conjecture, Algorithm (bold optional)
    citations                    [@key], [@a; @b], [[cites:key]], or numbers [3], [3, 5-7] when the references are numbered
    ## References                [key] text, or "1. text" / "[1] text"; DOIs, arXiv ids, years and URLs are read from it
"""
import os
import re
import sys

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
from common import PAPER_ID, slug, write_json  # noqa: E402

HEAD = re.compile(r"^(#{1,6})\s+(.*?)\s*#*\s*$")
NUMBERED = re.compile(r"^((?:\d+|[A-Z])(?:\.\d+)*)\.?\s+(.+)$")
THM = re.compile(r"^\s*(?:\*\*|__)?\s*(Theorem|Lemma|Proposition|Corollary|Definition|Assumption|Remark|Example|Claim|"
                 r"Conjecture|Algorithm)(\s+[A-Z]?\d+(?:\.\d+)*)?(\s*\([^)]*\))?\s*[.:]?\s*(?:\*\*|__)?[.:]?\s*(.*)$", re.S)
CAPTION = re.compile(r"^\s*(?:\*\*|__)?\s*(Table|Figure|Fig\.)\s+([A-Z]?\d+[a-z]?)\s*[.:]\s*(?:\*\*|__)?\s*(.*)$", re.S | re.I)
LIST_ITEM = re.compile(r"^\s*(?:[-*+]|\d+[.)])\s+")
REF_LINE = re.compile(r"^\s*(?:\[([^\]]+)\]|(\d+)[.)])\s+(.*)$")
DOI = re.compile(r"\b(10\.\d{4,9}/[^\s\"<>]+[^\s\"<>.,;)\]])")
ARXIV = re.compile(r"(?:arXiv:\s*|arxiv\.org/abs/)(\d{4}\.\d{4,5}(?:v\d+)?)", re.I)
URL = re.compile(r"https?://[^\s<>\"]+[^\s<>\".,;)\]]")
YEAR = re.compile(r"\b(19[5-9]\d|20[0-4]\d)[a-z]?\b")


def front_matter(lines):
    meta, i = {}, 0
    if lines and lines[0].strip() == "---":
        authors = None
        for i in range(1, len(lines)):
            ln = lines[i].rstrip()
            if ln.strip() == "---":
                i += 1
                break
            if authors is not None and ln.lstrip().startswith("- "):
                authors.append(ln.lstrip()[2:])
                continue
            k, _, v = ln.partition(":")
            k, v = k.strip().lower(), v.strip().strip('"').strip("'")
            if k == "authors":
                authors = [x for x in (s.strip() for s in v.split(";")) if x]
                meta["authors"] = authors
            elif k:
                authors = None
                meta[k] = v
        else:
            i = len(lines)
    return meta, lines[i:]


def parse_author(s):
    parts = [p.strip() for p in s.split("|")]
    a = {"name": parts[0]}
    if len(parts) > 1 and parts[1]:
        a["inst"] = parts[1]
    if len(parts) > 2 and parts[2]:
        a["orcid"] = parts[2]
    return a


def cites(text, numbered):
    """Citation markers -> [[cites:key]]."""
    def at(m):
        keys = [k.strip().lstrip("@") for k in re.split(r"[;,]", m.group(1)) if k.strip()]
        return "".join(f"[[cites:{k}]]" for k in keys)
    text = re.sub(r"\[((?:\s*@[\w:.\-/]+\s*[;,]?)+)\]", at, text)
    if numbered:
        def num(m):
            keys = []
            for part in m.group(1).split(","):
                part = part.strip()
                r = re.fullmatch(r"(\d+)\s*[-\u2013]\s*(\d+)", part)
                if r and int(r.group(2)) - int(r.group(1)) < 50:
                    keys += [str(k) for k in range(int(r.group(1)), int(r.group(2)) + 1)]
                elif part.isdigit():
                    keys.append(part)
            return "".join(f"[[cites:{k}]]" for k in keys if k in numbered) or m.group(0)
        text = re.sub(r"(?<![\w$\]])\[(\d+(?:\s*[-\u2013,]\s*\d+)*)\](?![(\w])", num, text)
    return text


def bib_entry(key, label, text):
    e = {"key": key, "label": label, "text": text.strip()}
    if (m := DOI.search(text)):
        e["doi"] = m.group(1)
    if (m := ARXIV.search(text)):
        e["arxiv"] = m.group(1)
    years = YEAR.findall(text)
    if years:
        e["year"] = years[-1]
    if (m := URL.search(text)) and "doi.org" not in m.group(0):
        e["url"] = m.group(0)
    m = re.search(r"[\"\u201c](.+?)[\"\u201d]|\*(.+?)\*", text)
    if m:
        e["title"] = (m.group(1) or m.group(2)).strip().rstrip(".,")
    return e


def split_blocks(lines):
    """Raw blocks: ('head', level, text) | ('eq', text) | ('table', rows) | ('code',) | ('text', lines)."""
    out, buf, i = [], [], 0

    def flush():
        if buf:
            out.append(("text", buf[:]))
            buf.clear()
    while i < len(lines):
        ln = lines[i].rstrip("\n")
        s = ln.strip()
        if s.startswith("```") or s.startswith("~~~"):
            flush()
            fence = s[:3]
            i += 1
            while i < len(lines) and not lines[i].strip().startswith(fence):
                i += 1
            i += 1
            continue
        m = HEAD.match(ln)
        if m:
            flush()
            out.append(("head", len(m.group(1)), m.group(2).strip()))
            i += 1
            continue
        if s.startswith("$$"):
            flush()
            body = s[2:]
            if body.rstrip().endswith("$$") or "$$" in body:
                eq, _, tail = body.partition("$$")
            else:
                parts = [body]
                i += 1
                while i < len(lines) and "$$" not in lines[i]:
                    parts.append(lines[i].rstrip("\n"))
                    i += 1
                last = lines[i] if i < len(lines) else ""
                pre, _, tail = last.partition("$$")
                parts.append(pre)
                eq = "\n".join(parts)
            out.append(("eq", eq.strip(), tail.strip()))
            i += 1
            continue
        if s.startswith("|") and i + 1 < len(lines) and re.match(r"^\s*\|?\s*:?-{2,}", lines[i + 1]):
            flush()
            rows = []
            while i < len(lines) and lines[i].strip().startswith("|"):
                if not re.match(r"^\s*\|?\s*:?-{2,}", lines[i]):
                    rows.append([c.strip() for c in lines[i].strip().strip("|").split("|")])
                i += 1
            out.append(("table", rows))
            continue
        if not s:
            flush()
        else:
            buf.append(ln)
        i += 1
    flush()
    return out


def convert(path, out_dir="papers", pid=None):
    lines = open(path, encoding="utf-8").read().replace("\r\n", "\n").split("\n")
    meta, lines = front_matter(lines)
    raw = split_blocks(lines)
    title = meta.get("title")
    if not title:
        for k, b in enumerate(raw):
            if b[0] == "head" and b[1] == 1:
                title = b[2]
                raw.pop(k)
                break
    shift = 1 if raw and not any(b[0] == "head" and b[1] == 1 for b in raw) else 0
    # the references first, so numbered citations can be recognised
    bib, numbered, in_refs = [], set(), False
    body = []
    for b in raw:
        if b[0] == "head":
            in_refs = bool(re.match(r"^(?:\d+\.?\s+)?(references|bibliography|works cited)\b", b[2], re.I))
            if not in_refs:
                body.append(b)
            continue
        if in_refs:
            if b[0] == "text":
                cur = None
                for ln in b[1]:
                    m = REF_LINE.match(ln)
                    if m:
                        key = (m.group(1) or m.group(2)).strip()
                        cur = {"key": key, "label": key, "text": m.group(3)}
                        bib.append(cur)
                    elif cur is not None:
                        cur["text"] += " " + ln.strip()
            continue
        body.append(b)
    bib = [bib_entry(e["key"], e["label"], e["text"]) for e in bib]
    numbered = {e["key"] for e in bib if e["key"].isdigit()}

    sections, abstract, cur, in_abs, pending_cap = [], [], None, False, None
    counter = 0

    def new_section(level, text):
        nonlocal counter
        counter += 1
        m = NUMBERED.match(text)
        number, ttl = (m.group(1), m.group(2)) if m else ("", text)
        return {"id": f"S{number}" if number else f"x{counter}", "number": number, "title": ttl.strip(), "level": max(1, level - shift), "blocks": []}

    def add(block):
        nonlocal cur
        if in_abs:
            if "p" in block:
                abstract.append(block["p"])
            return
        if cur is None:
            cur = {"id": "S0", "number": "", "title": "", "level": 1, "blocks": []}
            sections.append(cur)
        cur["blocks"].append(block)

    for b in body:
        if b[0] == "head":
            in_abs = b[2].strip().lower().rstrip(".:") == "abstract"
            if not in_abs:
                cur = new_section(b[1], b[2])
                sections.append(cur)
            continue
        if b[0] == "eq":
            eq, tail = b[1], b[2]
            n = ""
            m = re.search(r"\\tag\{([^}]*)\}", eq)
            if m:
                n, eq = m.group(1), (eq[:m.start()] + eq[m.end():]).strip()
            elif (m := re.match(r"^\(?\s*([A-Z]?\d+[a-z]?)\s*\)?\s*$", tail)):
                n = m.group(1)
            add({"eq": eq, "n": f"({n})" if n else ""})
            continue
        if b[0] == "table":
            rows = [[cites(c, numbered) for c in r] for r in b[1]]
            tb = {"table": {"n": "", "caption": "", "rows": rows}}
            if pending_cap and pending_cap[0] == "table":
                tb["table"]["n"], tb["table"]["caption"] = pending_cap[1], pending_cap[2]
                cur["blocks"].remove(pending_cap[3]) if cur and pending_cap[3] in cur["blocks"] else None
            add(tb)
            pending_cap = ("after-table", tb)
            continue
        text_lines = b[1]
        if all(LIST_ITEM.match(x) or x.startswith((" ", "\t")) for x in text_lines) and LIST_ITEM.match(text_lines[0]):
            items, item = [], None
            for x in text_lines:
                if LIST_ITEM.match(x):
                    if item is not None:
                        items.append(item)
                    item = LIST_ITEM.sub("", x, count=1).strip()
                else:
                    item += " " + x.strip()
            items.append(item)
            add({"list": [cites(x, numbered) for x in items]})
            pending_cap = None
            continue
        text = cites(" ".join(x.strip() for x in text_lines), numbered)
        img = re.fullmatch(r"!\[([^\]]*)\]\([^)]*\)\s*(.*)", text)
        if img:
            add({"fig": {"n": "", "caption": (img.group(1) + " " + img.group(2)).strip()}})
            pending_cap = None
            continue
        m = CAPTION.match(text)
        if m:
            kind, n, cap = m.group(1).lower(), m.group(2), m.group(3).strip()
            if kind == "table":
                if pending_cap and pending_cap[0] == "after-table" and not pending_cap[1]["table"]["caption"]:
                    pending_cap[1]["table"].update({"n": n, "caption": cap})
                    pending_cap = None
                else:
                    blk = {"table": {"n": n, "caption": cap, "rows": []}}
                    add(blk)
                    pending_cap = ("table", n, cap, blk)
            else:
                add({"fig": {"n": n, "caption": cap}})
                pending_cap = None
            continue
        pending_cap = None
        m = THM.match(text)
        if m and (m.group(2) or text.lstrip().startswith(("**", "__"))):
            kind = m.group(1).lower()
            label = (m.group(1) + (m.group(2) or "") + (m.group(3) or "")).strip()
            add({"thm": {"kind": kind, "label": label, "text": m.group(4).strip()}})
            continue
        add({"p": text})

    ids = {k: meta[k] for k in ("arxiv", "doi", "url") if meta.get(k)}
    authors = [parse_author(a) for a in meta.get("authors") or []]
    pid = pid or meta.get("id") or slug(os.path.splitext(os.path.basename(path))[0], 60)
    if not PAPER_ID.match(pid):
        raise SystemExit(f"id {pid!r}: use letters, digits, dot, underscore or hyphen")
    year = meta.get("year")
    paper = {"id": pid, "title": title or pid, "abstract": cites(" ".join(abstract), numbered), "authors": authors,
             "licence": meta.get("licence") or meta.get("license"), "source": meta.get("source") or "markdown", "ids": ids,
             "year": int(year) if year and str(year).isdigit() else year, "venue": meta.get("venue"),
             "sections": sections, "bib": bib}
    d = os.path.join(out_dir, pid)
    write_json(os.path.join(d, "paper.json"), paper, indent=1)
    nb = lambda k: sum(1 for s in sections for b in s["blocks"] if k in b)  # noqa: E731
    marks = sum(len(re.findall(r"\[\[cites:", str(s))) for s in sections)
    print(f"{pid}: {len(sections)} sections, {nb('p')} paragraphs, {nb('eq')} equations, {nb('list')} lists, {nb('table')} tables, "
          f"{nb('fig')} figures, {nb('thm')} theorems, {marks} citations, {len(bib)} references -> {d}/paper.json")
    return d


if __name__ == "__main__":
    argv = sys.argv[1:]
    args = [a for i, a in enumerate(argv) if not a.startswith("--") and (i == 0 or argv[i - 1] not in ("--out", "--id"))]
    if not args:
        print(__doc__)
        sys.exit(2)
    out = argv[argv.index("--out") + 1] if "--out" in argv else "papers"
    one = argv[argv.index("--id") + 1] if "--id" in argv else None
    for a in args:
        convert(a, out, one if len(args) == 1 else None)
