#!/usr/bin/env python
"""arXiv HTML (LaTeXML) -> paper.json  (format: reference/paper-format.md)

Usage:
    python -I from_arxiv.py <arxiv id | path/to/page.html> [more ids] [--out DIR] [--licence "CC BY 4.0"] [--id ID]

An id is fetched from https://arxiv.org/html/<id> (one request, 15 s between several ids) and kept as
<out>/<id>/source.html, so a later run on that file needs no network. A path is read as is.
Writes <out>/<id>/paper.json (default out: papers/). Needs Python 3.10+ and lxml.
"""
import argparse
import json
import os
import re
import sys
import time
import urllib.error
import urllib.request

try:
    from lxml import html as lhtml
except ImportError:
    sys.exit("pip install lxml")

USER_AGENT = "document2claims/0.1"
ARXIV_ID = re.compile(r"^(?:\d{4}\.\d{4,5}|[a-z\-]+(?:\.[A-Z]{2})?/\d{7})(?:v\d+)?$")
WS = re.compile(r"\s+")
HEAD = re.compile(r"^h[1-6]$")
SKIP_TAGS = {"script", "style", "nav", "head", "svg", "canvas", "button", "noscript"}
THM_KINDS = {"theorem", "lemma", "proposition", "corollary", "definition", "assumption", "remark", "example",
             "claim", "conjecture", "algorithm"}


# ---------------------------------------------------------------- small helpers

def cls(el):
    return (el.get("class") or "").split()


def has(el, c):
    return c in cls(el)


def tag(el):
    t = el.tag
    return t if isinstance(t, str) else None


def norm_ws(s):
    return WS.sub(" ", s or "").strip()


def text_of(el):
    """plain text, math as its alttext, without note marks"""
    out = []

    def rec(e):
        if tag(e) is None:
            return
        if tag(e) == "math":
            out.append(e.get("alttext") or "")
            return
        if tag(e) in SKIP_TAGS or has(e, "ltx_note_mark"):
            return
        if e.text:
            out.append(e.text)
        for c in e:
            rec(c)
            if c.tail:
                out.append(c.tail)
        if tag(e) in ("p", "div", "br", "li", "td", "th"):
            out.append(" ")

    rec(el)
    return norm_ws("".join(out))


def move_tail(el):
    """give el's tail to its previous sibling (or its parent) and remove el"""
    par, prev = el.getparent(), el.getprevious()
    if el.tail:
        if prev is not None:
            prev.tail = (prev.tail or "") + el.tail
        else:
            par.text = (par.text or "") + el.tail
    par.remove(el)


# ---------------------------------------------------------------- inline (internal item lists)

def add_text(out, s):
    if not s:
        return
    s = WS.sub(" ", s)
    if out and isinstance(out[-1], str):
        out[-1] += s
    else:
        out.append(s)


def push(out, item):
    if isinstance(item, str):
        add_text(out, item)
    else:
        out.append(item)


def trim(run):
    """merge strings, strip whitespace at both ends, drop empty"""
    items = []
    for it in run:
        if isinstance(it, str) and items and isinstance(items[-1], str):
            items[-1] += it
        else:
            items.append(it)
    if items and isinstance(items[0], str):
        items[0] = items[0].lstrip()
        if not items[0]:
            items.pop(0)
    if items and isinstance(items[-1], str):
        items[-1] = items[-1].rstrip()
        if not items[-1]:
            items.pop()
    return [WS.sub(" ", i) if isinstance(i, str) else i for i in items]


def inline_of(el, with_self_text=True):
    out = []
    if with_self_text:
        add_text(out, el.text)
    for ch in el:
        handle_inline(ch, out)
        add_text(out, ch.tail)
    return trim(out)


def clean_tex(t):
    if "\\scalebox" in t:
        t = re.sub(r"\\scalebox\{[^{}]*\}", "", t).replace("$", "")
    return t.strip()


def math_tex(m):
    a = m.get("alttext")
    if a:
        return clean_tex(a)
    for ann in m.iter("annotation"):
        if "tex" in (ann.get("encoding") or ""):
            return (ann.text or "").strip()
    return ""


def bibkeys(el):
    keys = []
    for a in el.iter("a"):
        h = a.get("href") or ""
        if h.startswith("#bib") and h[1:] not in keys:
            keys.append(h[1:])
    return keys


def handle_inline(ch, out):
    t = tag(ch)
    if t is None or t in SKIP_TAGS:
        return
    c = cls(ch)
    if t == "math":
        tex = math_tex(ch)
        if tex:
            out.append({"m": tex})
        return
    if t == "cite" or "ltx_cite" in c:
        keys = bibkeys(ch)
        txt = text_of(ch)
        if keys:
            out.append({"c": keys, "t": txt})
        else:
            add_text(out, txt)
        return
    if t == "a":
        h = ch.get("href") or ""
        if h.startswith("#bib"):
            out.append({"c": [h[1:]], "t": text_of(ch)})
        elif h.startswith("#"):
            out.append({"r": h[1:], "t": text_of(ch)})
        elif h.startswith("http"):
            out.append({"a": h, "t": inline_of(ch) or [h]})
        else:
            for x in inline_of(ch):
                push(out, x)
        return
    if "ltx_note" in c and ("ltx_role_footnote" in c or ch.find(".//*[@class]") is not None):
        content = next((e for e in ch.iter() if tag(e) and has(e, "ltx_note_content")), None)
        if content is not None:
            tmp = []
            add_text(tmp, content.text)
            for x in content:
                if has(x, "ltx_note_type") or has(x, "ltx_note_mark") or has(x, "ltx_tag_note"):
                    add_text(tmp, x.tail)
                    continue
                handle_inline(x, tmp)
                add_text(tmp, x.tail)
            out.append({"fn": trim(tmp)})
        return
    if has(ch, "ltx_note_mark") or t == "img":
        return
    if t == "br":
        add_text(out, " ")
        return
    if t in ("em", "i") or (t == "span" and ("ltx_font_italic" in c or "ltx_emph" in c)):
        inner = inline_of(ch)
        if inner:
            out.append({"e": inner})
        return
    if t in ("strong", "b") or (t == "span" and "ltx_font_bold" in c):
        inner = inline_of(ch)
        if inner:
            out.append({"b": inner})
        return
    if t in ("code", "tt") or "ltx_font_typewriter" in c:
        txt = text_of(ch)
        if txt:
            out.append({"code": txt})
        return
    if t in ("sup", "sub"):
        txt = text_of(ch)
        if txt:
            add_text(out, txt)
        return
    # default: flatten
    if t in ("p", "div", "li", "td", "th", "tr", "table", "figure", "figcaption"):
        add_text(out, " ")
    add_text(out, ch.text)
    for x in ch:
        handle_inline(x, out)
        add_text(out, x.tail)
    if t in ("p", "div", "li", "td", "th"):
        add_text(out, " ")


# ---------------------------------------------------------------- inline items -> text

def inl(items):
    """inline item list -> the plain string of paper-format.md ($math$, [[cites:key]], footnotes, `code`, links)"""
    if isinstance(items, str):
        return items
    out = []
    for it in items or []:
        if isinstance(it, str):
            out.append(it)
        elif "m" in it:
            out.append("$" + it["m"] + "$")
        elif "c" in it:
            out.append("".join(f"[[cites:{k}]]" for k in it["c"]))
        elif "fn" in it:
            out.append(" (footnote: " + inl(it["fn"]) + ")")
        elif "code" in it:
            out.append("`" + it["code"] + "`")
        elif "a" in it:
            out.append(inl(it.get("t")) + f" <{it['a']}>")
        elif "t" in it:
            out.append(it["t"] if isinstance(it["t"], str) else inl(it["t"]))
        elif "e" in it:
            out.append(inl(it["e"]))
        elif "b" in it:
            out.append(inl(it["b"]))
    return re.sub(r"[ \t]+", " ", "".join(out)).strip()


# ---------------------------------------------------------------- blocks (internal)

BLOCK_TAGS = {"div", "p", "ul", "ol", "dl", "table", "figure", "blockquote", "pre", "section", "article",
              "h1", "h2", "h3", "h4", "h5", "h6", "nav", "aside", "details", "header", "footer"}


def contains_block(el):
    for d in el.iterdescendants():
        t = tag(d)
        if t in ("table", "figure", "ul", "ol", "dl", "pre", "blockquote") or (t == "div" and not has(d, "ltx_inline-block")) \
                or "ltx_tabular" in cls(d):
            return True
    return False


def blocks(el):
    out = []
    run = []
    add_text(run, el.text)

    def flush():
        nonlocal run
        r = trim(run)
        if r:
            out.append({"p": r})
        run = []

    for ch in el:
        t = tag(ch)
        if t is None:
            add_text(run, ch.tail)
            continue
        if t in SKIP_TAGS or has(ch, "ltx_pagination") or has(ch, "ltx_role_newpage"):
            add_text(run, ch.tail)
            continue
        is_block = t in BLOCK_TAGS or has(ch, "ltx_tabular") or (t == "span" and contains_block(ch))
        if not is_block:
            handle_inline(ch, run)
            add_text(run, ch.tail)
            continue
        flush()
        out.extend(block_of(ch))
        add_text(run, ch.tail)
    flush()
    return out


def eq_cell_tex(td):
    return re.sub(r"^\\displaystyle\s*", "", _eq_cell_tex(td)).strip()


def _eq_cell_tex(td):
    parts = []
    for ch in td:
        if tag(ch) == "math":
            parts.append(math_tex(ch))
        elif tag(ch) is not None:
            maths = list(ch.iter("math"))
            if maths:
                parts.extend(math_tex(m) for m in maths)
            else:
                tx = text_of(ch)
                if tx:
                    parts.append("\\text{" + tx.replace("\\", "").replace("{", "").replace("}", "") + "}")
    return " ".join(p for p in parts if p)


def eq_blocks(tbl):
    rows = []
    for tr in tbl.iter("tr"):
        if "ltx_eqn_row" not in cls(tr) and "ltx_equation" not in cls(tr):
            continue
        cells = []
        for td in tr:
            if tag(td) != "td":
                continue
            c = cls(td)
            if "ltx_eqn_center_padleft" in c or "ltx_eqn_center_padright" in c or "ltx_eqn_eqno" in c:
                continue
            tx = eq_cell_tex(td)
            if tx:
                cells.append(tx)
        tex = " ".join(cells).strip()
        n = None
        for sp in tr.iter("span"):
            if "ltx_tag_equation" in cls(sp):
                n = norm_ws(text_of(sp)) or None
                break
        if tex:
            rows.append({"eq": tex, "n": n})
    if not rows:
        return []
    return [{"eqs": rows}] if len(rows) > 1 else rows


def list_block(el):
    items = []
    for li in el:
        if tag(li) != "li":
            continue
        for sp in [x for x in li if tag(x) == "span" and has(x, "ltx_tag")]:
            move_tail(sp)
        items.append(blocks(li) or [{"p": inline_of(li)}])
    return {"list": {"items": items}}


def dl_block(el):
    items = []
    cur = None
    for ch in el:
        if tag(ch) == "dt":
            cur = [{"p": [{"b": inline_of(ch)}]}]
            items.append(cur)
        elif tag(ch) == "dd":
            if cur is None:
                cur = []
                items.append(cur)
            cur.extend(blocks(ch))
    return {"list": {"items": items}}


def caption_of(fig):
    cap = None
    for ch in fig:
        if tag(ch) == "figcaption":
            cap = ch
    if cap is None:
        return None, []
    tagsp = next((sp for sp in cap.iter("span") if "ltx_tag" in cls(sp)), None)
    label = norm_ws(text_of(tagsp)) if tagsp is not None else ""
    if tagsp is not None:
        move_tail(tagsp)
    return label, inline_of(cap)


def table_rows(tbl):
    rows = []
    if tag(tbl) == "table":
        trs = tbl.xpath("./thead/tr|./tbody/tr|./tfoot/tr|./tr")
    else:  # span/div based tabular (inside a paragraph)
        trs = [x for x in tbl.iter() if tag(x) and "ltx_tr" in cls(x)
               and next((a for a in x.iterancestors() if "ltx_tabular" in cls(a)), None) is tbl]
    for tr in trs:
        row = []
        for td in tr:
            c = cls(td)
            if tag(td) not in ("td", "th") and "ltx_td" not in c and "ltx_th" not in c:
                continue
            row.append(inline_of(td))
        if row:
            rows.append(row)
    return rows


def tabulars(el):
    """outermost tabulars below el (table elements or span/div based ones)"""
    res = []
    for t in el.iter():
        if tag(t) and "ltx_tabular" in cls(t) and t is not el:
            p, nested = t.getparent(), False
            while p is not None and p is not el:
                if "ltx_tabular" in cls(p):
                    nested = True
                    break
                p = p.getparent()
            if not nested:
                res.append(t)
    return res


def fig_number(label):
    m = re.search(r"([A-Z]?\.?\d+(?:\.\d+)*)", label or "")
    return m.group(1) if m else (label or "").rstrip(": .")


def figure_block(fig):
    c = cls(fig)
    label, capi = caption_of(fig)
    low = (label or "").lower()
    if "ltx_table" in c or low.startswith("table") or (tabulars(fig) and not low.startswith("fig")):
        res = []
        for i, t in enumerate(tabulars(fig)):
            res.append({"table": {"n": fig_number(label) if i == 0 else None, "caption": capi if i == 0 else [],
                                  "rows": table_rows(t)}})
        return res or [{"table": {"n": fig_number(label), "caption": capi, "rows": []}}]
    if low.startswith("algorithm") or "ltx_float_algorithm" in c or fig.xpath(".//*[contains(@class,'ltx_listing')]"):
        inner = []
        for ch in fig:
            if tag(ch) == "figcaption":
                continue
            inner.extend(block_of(ch) if tag(ch) in BLOCK_TAGS else blocks(ch))
        return [{"thm": {"kind": "algorithm", "label": (label or "Algorithm").rstrip(": ."),
                         "blocks": ([{"p": capi}] if capi else []) + inner}}]
    return [{"fig": {"n": fig_number(label), "caption": capi}}]


def heading_of(el):
    for ch in el:
        if HEAD.match(tag(ch) or ""):
            return ch
    return None


def theorem_block(el, proof=False):
    h = heading_of(el)
    label = norm_ws(text_of(h)).rstrip(".") if h is not None else ""
    kind = "proof" if proof else "theorem"
    for k in cls(el):
        if k.startswith("ltx_theorem_"):
            kind = k[len("ltx_theorem_"):]
    if h is not None and h.getparent() is el:
        prev = h.getprevious()  # keep any run-in text after the heading
        if prev is not None:
            prev.tail = (prev.tail or "") + (h.tail or "")
        else:
            el.text = (el.text or "") + (h.tail or "")
        el.remove(h)
    if proof and not label:
        label = "Proof"
    return {"thm": {"kind": kind, "label": label, "blocks": blocks(el)}}


def block_of(ch):
    t = tag(ch)
    c = cls(ch)
    if HEAD.match(t or ""):
        return []
    if t == "section":
        if "ltx_paragraph" in c or "ltx_subparagraph" in c:
            h = heading_of(ch)
            title = inline_of(h) if h is not None else []
            if h is not None:
                ch.remove(h)
            bl = blocks(ch)
            tr = [{"b": title}, " "] if title else []
            if tr and bl and "p" in bl[0]:
                bl[0]["p"] = tr + bl[0]["p"]
            elif tr:
                bl.insert(0, {"p": [{"b": title}]})
            return bl
        return []  # real sections are handled by the section walker
    if t == "table":
        if "ltx_equation" in c or "ltx_equationgroup" in c or "ltx_eqn_table" in c:
            return eq_blocks(ch)
        return [{"table": {"n": None, "caption": [], "rows": table_rows(ch)}}]
    if "ltx_tabular" in c:
        return [{"table": {"n": None, "caption": [], "rows": table_rows(ch)}}]
    if t == "figure":
        return figure_block(ch)
    if t in ("ul", "ol"):
        return [list_block(ch)]
    if t == "dl":
        return [dl_block(ch)]
    if t == "pre":
        return [{"code": ch.text_content().strip("\n")}]
    if t == "blockquote" or "ltx_quote" in c:
        return [{"quote": blocks(ch)}]
    if t == "div":
        if "ltx_theorem" in c:
            return [theorem_block(ch)]
        if "ltx_proof" in c:
            return [theorem_block(ch, proof=True)]
        if "ltx_listing" in c or "ltx_lstlisting" in c:
            lines = ch.xpath(".//*[contains(@class,'ltx_listingline')]")
            if lines:
                txt = "\n".join("".join(x.itertext()).rstrip() for x in lines)
            else:
                txt = ch.text_content()
            return [{"code": txt.strip("\n")}]
        if "ltx_abstract" in c or "ltx_authors" in c or "ltx_titlepage" in c or "ltx_dates" in c:
            return []
        return blocks(ch)
    if t in ("p", "span", "article", "aside", "details", "header", "footer"):
        return blocks(ch)
    return []


# ---------------------------------------------------------------- blocks -> paper.json blocks

def eq_n(n):
    n = (n or "").strip()
    return n if not n or n.startswith("(") else f"({n})"


def item_texts(item_blocks):
    """one list item (a list of blocks) -> its text, then the texts of nested list items"""
    parts, nested = [], []
    for x in item_blocks:
        if "p" in x:
            parts.append(inl(x["p"]))
        elif "eq" in x:
            parts.append(f"$${x['eq']}$$")
        elif "eqs" in x:
            parts.extend(f"$${r['eq']}$$" for r in x["eqs"])
        elif "list" in x:
            for it in x["list"]["items"]:
                nested.extend(item_texts(it))
    text = " ".join(p for p in parts if p).strip()
    return ([text] if text else []) + nested


def thm_text(blks):
    parts = []
    for x in blks:
        if "p" in x:
            parts.append(inl(x["p"]))
        elif "eq" in x:
            parts.append(f"$${x['eq']}$$")
        elif "eqs" in x:
            parts.extend(f"$${r['eq']}$$" for r in x["eqs"])
        elif "code" in x:
            parts.append(x["code"].strip()[:1500])
        elif "list" in x:
            parts.extend("- " + t for it in x["list"]["items"] for t in item_texts(it))
        elif "quote" in x:
            parts.append(thm_text(x["quote"]))
    return "\n".join(p for p in parts if p)


def render_blocks(blks, out):
    for b in blks:
        k = next(iter(b))
        v = b[k]
        if k == "p":
            t = inl(v)
            if t:
                out.append({"p": t})
        elif k in ("eq", "eqs"):
            for r in ([b] if k == "eq" else v):
                e = {"eq": r["eq"]}
                if r.get("n"):
                    e["n"] = eq_n(r["n"])
                out.append(e)
        elif k == "list":
            items = [t for it in v["items"] for t in item_texts(it)]
            if items:
                out.append({"list": items})
        elif k == "table":
            rows = [[inl(c).replace("\n", " ") for c in r] for r in v.get("rows") or []]
            cap = inl(v.get("caption"))
            if cap or rows:
                out.append({"table": {"n": v.get("n") or "", "caption": cap, "rows": rows}})
        elif k == "fig":
            cap = inl(v.get("caption"))
            if cap:
                out.append({"fig": {"n": v.get("n") or "", "caption": cap}})
        elif k == "thm":
            kind = v.get("kind") or "theorem"
            if kind == "proof":
                continue  # not a format kind; proofs are not claims
            if kind not in THM_KINDS:
                kind = "theorem"
            text = thm_text(v["blocks"])
            if text:
                out.append({"thm": {"kind": kind, "label": v.get("label") or kind.capitalize(), "text": text}})
        elif k == "quote":
            render_blocks(v, out)
        # code blocks outside theorems are dropped


# ---------------------------------------------------------------- sections

def tag_text(h):
    for sp in h.iter("span"):
        if "ltx_tag" in cls(sp):
            return norm_ws(text_of(sp))
    return ""


def title_text(h):
    h = lhtml.fromstring(lhtml.tostring(h))
    for sp in list(h.iter("span")):
        if "ltx_tag" in cls(sp):
            move_tail(sp)
    return inl(inline_of(h))


def sec_number(tg):
    s = tg.strip().rstrip(".:").strip()
    return re.sub(r"^(Appendix|Section|Sec\.)\s*", "", s, flags=re.I)


LEVEL = {"ltx_section": 1, "ltx_appendix": 1, "ltx_chapter": 1, "ltx_part": 1, "ltx_subsection": 2, "ltx_subsubsection": 3,
         "ltx_acknowledgements": 1}


def walk_sections(art):
    out = []
    for sec in list(art.iter("section")):
        c = cls(sec)
        if "ltx_bibliography" in c or "ltx_glossary" in c or "ltx_index" in c:
            continue
        if "ltx_paragraph" in c or "ltx_subparagraph" in c:
            continue
        lvl = next((LEVEL[k] for k in c if k in LEVEL), None)
        if lvl is None:
            continue
        h = heading_of(sec)
        title = title_text(h) if h is not None else ""
        number = sec_number(tag_text(h)) if h is not None else ""
        # block_of() skips the heading and nested real sections (they get their own entry, in document order)
        out.append({"number": number, "level": lvl, "title": title, "blocks": blocks(sec)})
    return out


def unique_ids(secs):
    """S<number> or x<n>, unique"""
    seen, k = set(), 0
    for s in secs:
        if s["number"]:
            base = "S" + s["number"]
        else:
            k += 1
            base = f"x{k}"
        sid, i = base, 2
        while sid in seen:
            sid, i = f"{base}-{i}", i + 1
        seen.add(sid)
        s["id"] = sid


# ---------------------------------------------------------------- bibliography

DOI = re.compile(r"10\.\d{4,9}/[^\s\"<>]+")
ARX_URL = re.compile(r"arxiv\.org/(?:abs|pdf|html)/((?:\d{4}\.\d{4,5})|(?:[a-z\-]+(?:\.[A-Z]{2})?/\d{7}))", re.I)
ARX_TXT = re.compile(r"arXiv[:\s]+((?:\d{4}\.\d{4,5})|(?:[a-z\-]+/\d{7}))", re.I)


def bib_item(li):
    key = li.get("id") or ""
    tg = next((sp for sp in li.iter("span") if "ltx_tag_bibitem" in cls(sp) or "ltx_role_refnum" in cls(sp)), None)
    label = norm_ws(text_of(tg)).strip("[]").strip() if tg is not None else ""
    m = re.match(r"^(.*?)\s*[(\[](\d{4}[a-z]?)[)\]]$", label)
    if m:
        label = f"{m.group(1)}, {m.group(2)}"
    if not label:
        mm = re.search(r"(\d+)$", key)
        label = mm.group(1) if mm else key
    bblocks = [b for b in li.iter("span") if "ltx_bibblock" in cls(b)]
    texts = [text_of(b) for b in bblocks]
    full = norm_ws(" ".join(t for t in texts if not t.startswith("Cited by"))) if texts else norm_ws(text_of(li))
    full = re.sub(r"\s*External Links:.*$", "", full)
    full = re.sub(r"\s*Cited by:.*$", "", full).strip()
    if tg is not None and not texts:
        full = norm_ws(full.replace(text_of(tg), "", 1))
    title = None
    if len(bblocks) >= 3:
        title = texts[1].rstrip(" .") or None
    elif len(bblocks) == 2:
        ems = list(bblocks[0].iter("em")) + list(bblocks[1].iter("em"))
        if ems:
            title = norm_ws(text_of(ems[0])).rstrip(" .") or None
        else:
            title = texts[1].split(". ")[0].rstrip(" .") or None
    if title and len(title) > 400:
        title = title[:400]
    doi = arx = url = None
    for a in li.iter("a"):
        h = (a.get("href") or "").strip()
        if not h.startswith("http"):
            continue
        mm = ARX_URL.search(h)
        if mm and not arx:
            arx = mm.group(1)
            continue
        mm = DOI.search(h)
        if mm and not doi and "doi.org" in h:
            doi = mm.group(0).rstrip(".,;)")
            continue
        if url is None:
            url = h
    if not arx:
        mm = ARX_TXT.search(full)
        if mm:
            arx = mm.group(1)
    if not doi:
        mm = DOI.search(full)
        if mm:
            doi = mm.group(0).rstrip(".,;)")
    ym = re.findall(r"(?<!\d)((?:19|20)\d\d)[a-z]?(?!\d)", full)
    year = ym[-1] if ym else None
    lm = re.search(r"((?:19|20)\d\d)[a-z]?$", label)
    if lm and not (ym and lm.group(1) in ym):
        year = lm.group(1)
    return {"key": key, "label": label, "text": full, "title": title, "year": year, "doi": doi, "arxiv": arx, "url": url}


# ---------------------------------------------------------------- metadata

def author_lines(el):
    """the text of a personname split at <br>; footnote marks and notes dropped"""
    lines, cur = [], []

    def rec(e):
        if tag(e) is None or tag(e) in SKIP_TAGS or tag(e) == "sup" or has(e, "ltx_note") or has(e, "ltx_note_mark"):
            return
        if tag(e) == "br" or has(e, "ltx_break"):
            lines.append("".join(cur))
            cur.clear()
            return
        if e.text:
            cur.append(e.text)
        for c in e:
            rec(c)
            if c.tail:
                cur.append(c.tail)

    rec(el)
    lines.append("".join(cur))
    return [x for x in (norm_ws(l).strip("*†‡§¶ ,") for l in lines) if x]


def parse_authors(art):
    authors = []
    for cr in art.xpath(".//*[contains(@class,'ltx_authors')]//*[contains(@class,'ltx_creator') and contains(@class,'ltx_role_author')]"):
        pn = cr.xpath(".//*[contains(@class,'ltx_personname')]")
        if not pn:
            continue
        lines = author_lines(pn[0])
        if not lines:
            continue
        affs = [re.sub(r"^Affiliation:\s*", "", norm_ws(text_of(a))) for a in cr.xpath(".//*[contains(@class,'ltx_role_affiliation')]")]
        affs = [a for a in affs if a]
        if not affs:
            affs = [l for l in lines[1:] if "@" not in l]
        a = {"name": lines[0]}
        if affs:
            a["inst"] = ", ".join(affs)
        for link in cr.iter("a"):
            m = re.search(r"orcid\.org/(\d{4}-\d{4}-\d{4}-\d{3}[\dX])", link.get("href") or "")
            if m:
                a["orcid"] = m.group(1)
        if not authors or authors[-1]["name"] != a["name"]:
            authors.append(a)
    return authors


def parse_abstract(art):
    ab = art.xpath(".//div[contains(@class,'ltx_abstract')]")
    if not ab:
        return ""
    a = lhtml.fromstring(lhtml.tostring(ab[0]))
    for ch in list(a):
        if HEAD.match(tag(ch) or ""):
            a.remove(ch)
    paras = [inl(b["p"]) for b in blocks(a) if "p" in b]
    text = "\n\n".join(p for p in paras if p)
    return re.sub(r"^\s*Abstract\s*[:.—-]*\s*", "", text)


def parse_title(art):
    h = next(iter(art.xpath(".//h1[contains(@class,'ltx_title_document')]")), None)
    if h is None:
        h = next(iter(art.xpath(".//h1")), None)
    return title_text(h) if h is not None else ""


CC = re.compile(r"creativecommons\.org/licenses/([a-z\-]+)/(\d\.\d)", re.I)


def licence_name(text):
    """printed licence text ("License: CC BY 4.0", "arXiv.org perpetual non-exclusive license") -> short name"""
    t = norm_ws(re.sub(r"^\s*License:?\s*", "", text or "", flags=re.I))
    if re.search(r"non-?exclusive", t, re.I):
        return "arXiv non-exclusive"
    m = re.match(r"(CC[ -](?:BY|0|Zero)[A-Za-z\- ]*?\s*\d\.\d)\b", t, re.I)
    if m:
        return re.sub(r"CC Zero", "CC0", m.group(1), flags=re.I)
    return None


def detect_licence(root, art):
    """licence of the page: arXiv's licence link ("License: ...") or any CC link outside the article body"""
    for a in root.iter("a"):
        if a.get("id") == "license-tr":
            name = licence_name(text_of(a))
            if name:
                return name
    for a in root.iter("a"):
        if art is not None and art in a.iterancestors():
            continue
        h = a.get("href") or ""
        m = CC.search(h)
        if m:
            return f"CC {m.group(1).upper()} {m.group(2)}"
        if "creativecommons.org/publicdomain/zero" in h:
            return "CC0 1.0"
        if "arxiv.org/licenses/nonexclusive-distrib" in h:
            return "arXiv non-exclusive"
    return None


# ---------------------------------------------------------------- document

SVG_TAG = re.compile(r"<(/?)svg\b[^>]*>", re.I)
CODE_TAG = re.compile(r"<code\b|</code>|<section\b|</section>", re.I)


def strip_svg(s):
    """libxml2's HTML parser derails on inline <svg> (LaTeXML pictures), so cut them out first"""
    out, pos, depth, start = [], 0, 0, 0
    for m in SVG_TAG.finditer(s):
        if m.group(1) == "":
            if depth == 0:
                out.append(s[pos:m.start()])
                start = m.start()
            depth += 1
        elif depth > 0:
            depth -= 1
            if depth == 0:
                # LaTeXML sometimes leaves the closing </code> of a verbatim inside the picture
                cut = s[start:m.end()]
                extra = cut.count("</code>") - cut.count("<code")
                if extra > 0:
                    out.append("</code>" * extra)
                pos = m.end()
    out.append(s[pos:] if depth == 0 else "")
    return fix_code(" ".join(out) if len(out) > 1 else out[0])


def fix_code(s):
    """a <code> must not swallow sections: close it before the next section boundary"""
    out, pos, open_ = [], 0, 0
    for m in CODE_TAG.finditer(s):
        t = m.group(0).lower()
        if t == "<code":
            open_ += 1
        elif t == "</code>":
            if open_ > 0:
                open_ -= 1
            else:
                out.append(s[pos:m.start()])
                pos = m.end()  # stray close tag
        elif open_ > 0:
            out.append(s[pos:m.start()] + "</code>" * open_)
            pos = m.start()
            open_ = 0
    out.append(s[pos:])
    return "".join(out)


def arxiv_id_in(src, hint=None):
    """arXiv id (with version when the page says so) from <base href>, canonical link, or a hint"""
    for pat in (r"id=[\"']watermark-tr[\"'][^>]*>\s*arXiv:([^\s\[<]+)",
                r"<base[^>]+href=[\"'][^\"']*/html/([^\"'/]+(?:/\d{7}(?:v\d+)?)?)/?[\"']",
                r"<link[^>]+canonical[^>]+arxiv\.org/(?:abs|html)/([^\"'?#]+)"):
        m = re.search(pat, src, re.I)
        if m and ARXIV_ID.match(m.group(1).strip("/")):
            return m.group(1).strip("/")
    if hint and ARXIV_ID.match(hint):
        return hint
    return None


def year_of(aid):
    m = re.match(r"(\d{2})\d{2}\.\d{4,5}", aid)
    if m:
        return 2000 + int(m.group(1))
    m = re.search(r"/(\d{2})\d{5}", aid)
    if m:
        yy = int(m.group(1))
        return 1900 + yy if yy >= 91 else 2000 + yy
    return None


def convert(src, pid, aid=None, licence=None):
    """HTML text -> (paper dict, stats)"""
    root = lhtml.document_fromstring(strip_svg(src))
    arts = root.xpath("//article[contains(@class,'ltx_document')]") or root.xpath("//article") or [root]
    art = arts[0]
    sections = []
    pre = lhtml.fromstring(lhtml.tostring(art))  # content before the first section
    for ch in list(pre):
        if tag(ch) in ("section", "nav") or HEAD.match(tag(ch) or "") or has(ch, "ltx_abstract") or has(ch, "ltx_authors") \
                or has(ch, "ltx_titlepage"):
            pre.remove(ch)
    pb = blocks(pre)
    if sum(len(i) for b in pb if "p" in b for i in b["p"] if isinstance(i, str)) > 200:
        sections.append({"number": "", "level": 1, "title": "", "blocks": pb})
    sections += walk_sections(art)
    unique_ids(sections)
    for s in sections:
        out = []
        render_blocks(s["blocks"], out)
        s["blocks"] = out
    bib = [bib_item(li) for li in art.xpath(".//li[contains(@class,'ltx_bibitem')]")]
    paper = {"id": pid, "title": parse_title(art), "abstract": parse_abstract(art), "authors": parse_authors(art),
             "licence": licence or detect_licence(root, art), "source": "arxiv-html"}
    if aid:
        base = re.sub(r"v\d+$", "", aid)
        paper["ids"] = {"arxiv": aid, "url": "https://arxiv.org/abs/" + aid, "doi": "10.48550/arXiv." + base}
        paper["year"] = year_of(aid)
        paper["venue"] = "arXiv"
    paper["sections"] = sections
    paper["bib"] = bib
    return paper


def stats_of(paper):
    kinds = {"p": 0, "eq": 0, "table": 0, "fig": 0}
    text = [paper["abstract"]]
    for s in paper["sections"]:
        for b in s["blocks"]:
            k = next(iter(b))
            if k in kinds:
                kinds[k] += 1
            v = b[k]
            if k == "p":
                text.append(v)
            elif k == "list":
                text.extend(v)
            elif k == "thm":
                text.append(v["text"])
            elif k == "table":
                text.append(v["caption"])
                text.extend(c for r in v["rows"] for c in r)
            elif k == "fig":
                text.append(v["caption"])
    marks = re.findall(r"\[\[cites:([^\]]+)\]\]", "\n".join(text))
    keys = {b["key"] for b in paper["bib"]}
    return kinds, len(marks), sorted({m for m in marks if m not in keys})


# ---------------------------------------------------------------- fetch + cli

def fetch(aid):
    """GET https://arxiv.org/html/<aid>: (bytes, final url)"""
    req = urllib.request.Request("https://arxiv.org/html/" + aid, headers={"User-Agent": USER_AGENT})
    try:
        with urllib.request.urlopen(req, timeout=60) as r:
            return r.read(), r.geturl()
    except urllib.error.HTTPError as e:
        if e.code == 404:
            sys.exit(f"{aid}: no HTML version on arXiv: use the PDF route")
        sys.exit(f"{aid}: arXiv answered HTTP {e.code}")
    except (urllib.error.URLError, OSError) as e:
        sys.exit(f"{aid}: cannot reach arXiv: {e}")


def run_one(arg, out_dir, licence, pid):
    aid = None
    if os.path.isfile(arg):
        with open(arg, "rb") as f:
            data = f.read()
        stem = os.path.splitext(os.path.basename(arg))[0]
        if stem == "source":
            stem = os.path.basename(os.path.dirname(os.path.abspath(arg)))
        src = data.decode("utf8", errors="replace")
        aid = arxiv_id_in(src, stem.replace("_", "/", 1) if re.match(r"^[a-z\-]+_\d{7}", stem) else stem)
        pid = pid or stem
        folder = pid
        data_to_save = None
    else:
        m = re.search(r"arxiv\.org/(?:abs|html|pdf)/(.+?)(?:\.pdf)?/?$", arg)
        want = m.group(1) if m else arg
        if not ARXIV_ID.match(want):
            sys.exit(f"{arg}: not an arXiv id and not a file")
        data, final = fetch(want)
        src = data.decode("utf8", errors="replace")
        aid = arxiv_id_in(src, None)
        fm = re.search(r"/html/(.+?)/?$", final)
        if fm and ARXIV_ID.match(fm.group(1)):
            aid = fm.group(1)
        aid = aid or want
        pid = pid or want.replace("/", "_")
        folder = pid
        data_to_save = data
    if not re.match(r"^[A-Za-z0-9._-]+$", pid):
        sys.exit(f"bad paper id {pid!r}: use letters, digits, . _ -")
    paper = convert(src, pid, aid, licence)
    d = os.path.join(out_dir, folder)
    os.makedirs(d, exist_ok=True)
    if data_to_save is not None:
        with open(os.path.join(d, "source.html"), "wb") as f:
            f.write(data_to_save)
    with open(os.path.join(d, "paper.json"), "w", encoding="utf8", newline="\n") as f:
        json.dump(paper, f, ensure_ascii=False, indent=1)
        f.write("\n")
    kinds, ncites, missing = stats_of(paper)
    print(f"{pid}: {len(paper['sections'])} sections, {kinds['p']} paragraphs, {kinds['eq']} equations, "
          f"{kinds['table']} tables, {kinds['fig']} figures, {ncites} citations, {len(paper['bib'])} bib entries")
    if missing:
        print(f"warning: {len(missing)} cited keys without a bib entry: {', '.join(missing[:8])}", file=sys.stderr)


def main():
    ap = argparse.ArgumentParser(description="arXiv HTML (LaTeXML) -> paper.json")
    ap.add_argument("inputs", nargs="+", help="arXiv id(s) or path(s) to saved HTML pages")
    ap.add_argument("--out", default="papers", help="output directory (default papers/)")
    ap.add_argument("--licence", help='licence to record, e.g. "CC BY 4.0" (default: read from the page)')
    ap.add_argument("--id", help="paper id and folder name (default: the arXiv id, / replaced by _)")
    a = ap.parse_args()
    if a.id and len(a.inputs) > 1:
        sys.exit("--id works with a single input")
    for i, arg in enumerate(a.inputs):
        if i and not os.path.isfile(arg):
            time.sleep(15)  # arXiv's robots.txt asks for 15 s between requests
        run_one(arg, a.out, a.licence, a.id)


if __name__ == "__main__":
    main()
