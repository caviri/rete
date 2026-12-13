"""Claims of one paper -> N-Triples (offline).

    python -I to_rdf.py <paper folder>... [--tag T] [--base IRI] [--text | --no-text] [--out claims.nt]

Reads   <folder>/{paper,units,context,bib}.json, claims[.T].json (or claims_N.json) and meta[.T].json
Writes  <folder>/claims.nt (one triple per line) and claims.stats.json. Refuses claims that do not validate.

The text of units and the abstract go in only when the licence is open (CC BY, CC BY-SA, CC0); --text forces it on
(your own paper, or a licence you checked), --no-text off. Claims, entities and metadata always go in.

Model (vocabulary https://w3id.org/rete/claims/, prefix pc:; papers under --base, default https://w3id.org/rete/claims/paper/)
  <P> = <base><id>             a schema:ScholarlyArticle; schema:name, schema:author (in order), schema:license, schema:sameAs
                               (arXiv, DOI), schema:abstract (open text only), pc:source
  <P>/author/<slug>            a schema:Person; schema:name; schema:affiliation; schema:sameAs <ORCID>; schema:position
  <P>/section/<id>             a pc:Section; schema:name; pc:sectionNumber; pc:level; schema:position; schema:isPartOf <P>
  <P>/unit/<unit id>           a pc:Unit; pc:unitOf <P>; pc:unitId; pc:unitKind; pc:inSection; schema:position;
                               schema:text (open text only); pc:hasClaim <claim>
  <P>/claim/<unit>/<n>         a pc:Claim, rdf:Statement; rdf:subject/predicate/object; pc:modality; pc:order;
                               pc:predicateLabel; pc:unit (of a literal); prov:wasDerivedFrom <unit>;
                               prov:wasGeneratedBy <P>/extraction. A claim with modality fact is also asserted as s p o.
  <P>/entity/<slug>            a pc:LocalEntity, pc:kind/<Kind>; pc:entityKind; skos:prefLabel; rdfs:label; skos:altLabel;
                               skos:hiddenLabel (surface wording); pc:sameAsName (the name other papers use); pc:inPaper
  pc:rel/<name>                every predicate used (preferred names and rel: ones), with rdfs:label
  <P>/bib/<key>                a pc:ExternalWork (each cited work a claim uses); schema:name, schema:text, pc:year,
                               schema:sameAs <https://doi.org/...> / <https://arxiv.org/abs/...>; pc:citedBy <P>;
                               and <P> cito:cites it
  <P>/extraction               a prov:Activity; pc:model; prov:endedAtTime; pc:specification
"""
import json
import os
import re
import sys
from urllib.parse import quote, urlsplit

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
from common import BASE, LICENCE_URL, OPEN, PREFERRED, VOCAB, load_claims, load_inputs, meta_file, paper_dir, read_json, slug, write_atomic  # noqa: E402
from validate import check  # noqa: E402

RDF = "http://www.w3.org/1999/02/22-rdf-syntax-ns#"
RDFS = "http://www.w3.org/2000/01/rdf-schema#"
XSD = "http://www.w3.org/2001/XMLSchema#"
SKOS = "http://www.w3.org/2004/02/skos/core#"
SDO = "https://schema.org/"
PROV = "http://www.w3.org/ns/prov#"
CITO = "http://purl.org/spar/cito/"
V = VOCAB


def lit(s, dt=None):
    s = str(s).replace("\\", "\\\\").replace('"', '\\"').replace("\n", "\\n").replace("\r", "\\r").replace("\t", "\\t")
    s = re.sub(r"[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]", "", s)
    s = re.sub(r"[\ud800-\udfff]", "", s)
    return f'"{s}"' + (f"^^<{dt}>" if dt else "")


def iri_safe(u):
    """An IRI from a URL found in the data, or None: a real host name, path/query/fragment percent-encoded so a strict
    RFC 3987 parser takes them. "https://arXiv:2504.16054" becomes https://arxiv.org/abs/2504.16054."""
    if not isinstance(u, str):
        return None
    u = u.strip()
    m = re.match(r"^(?:https?://)?arxiv:\s*(\d{4}\.\d{4,5}(?:v\d+)?)/?$", u, re.I)
    if m:
        return "https://arxiv.org/abs/" + m.group(1)
    if not re.match(r"^https?://[^\s]+$", u, re.I):
        return None
    try:
        sp = urlsplit(u)
        host, port = sp.hostname, sp.port
    except ValueError:
        return None
    if not host or sp.username or sp.password or not re.fullmatch(
            r"(?:[a-z0-9_](?:[a-z0-9_-]*[a-z0-9_])?\.)+[a-z][a-z0-9-]*[a-z0-9]\.?|\d{1,3}(?:\.\d{1,3}){3}", host):
        return None
    keep = "/:@!$&'()*+,;=%~-._"
    out = f"{sp.scheme.lower()}://{host}{f':{port}' if port else ''}{quote(sp.path, safe=keep)}"
    if sp.query:
        out += "?" + quote(sp.query, safe=keep + "?")
    if sp.fragment:
        out += "#" + quote(sp.fragment, safe=keep + "?")
    return out


def same_as(ids):
    out = []
    if not isinstance(ids, dict):
        return out
    if ids.get("arxiv"):
        out.append(iri_safe("https://arxiv.org/abs/" + str(ids["arxiv"])))
    if ids.get("doi"):
        out.append(iri_safe("https://doi.org/" + str(ids["doi"])))
    if ids.get("url"):
        out.append(iri_safe(ids["url"]))
    return [x for x in dict.fromkeys(out) if x]


def convert(arg, tag="", base=BASE, text=None, out_name="claims.nt"):
    d = paper_dir(arg)
    paper = read_json(os.path.join(d, "paper.json"))
    units, ctx, bib_list = load_inputs(d)
    bib = {b["key"]: b for b in bib_list}
    ents, cunits, files = load_claims(d, tag)
    if not files:
        raise SystemExit(f"{d}: no claims file")
    errs, _, _ = check(units, ctx, set(bib), ents, cunits)
    if errs:
        raise SystemExit(f"{d}: claims do not validate ({len(errs)} problems); run validate.py first")
    mf = meta_file(d, tag)
    meta = read_json(mf) if os.path.exists(mf) else {}
    pid = ctx["paper"]["id"]
    licence = paper.get("licence")
    open_ = (licence in OPEN) if text is None else text
    P = base + quote(pid, safe="")
    out = []

    def t(s, p, o):
        out.append(f"<{s}> <{p}> {o} .")

    def ti(s, p, o):
        if o:
            t(s, p, f"<{o}>")

    # the paper
    t(P, RDF + "type", f"<{SDO}ScholarlyArticle>")
    t(P, SDO + "name", lit(paper.get("title") or pid))
    t(P, SDO + "identifier", lit(pid))
    for x in same_as(paper.get("ids")):
        ti(P, SDO + "sameAs", x)
    if licence:
        lu = LICENCE_URL.get(licence)
        t(P, SDO + "license", f"<{lu}>" if lu else lit(licence))
    if paper.get("year"):
        t(P, SDO + "datePublished", lit(paper["year"]))
    if paper.get("venue"):
        t(P, V + "venue", lit(paper["venue"]))
    if paper.get("source"):
        t(P, V + "source", lit(paper["source"]))
    if open_ and paper.get("abstract"):
        t(P, SDO + "abstract", lit(paper["abstract"]))
    person = {}
    for i, (a, ca) in enumerate(zip(paper.get("authors") or [], ctx["authors"]), 1):
        A = f"{P}/author/{ca['ref'][7:]}"
        person[ca["ref"]] = A
        t(A, RDF + "type", f"<{SDO}Person>")
        t(A, SDO + "name", lit(a.get("name") or ""))
        t(A, SDO + "position", lit(i, XSD + "integer"))
        if a.get("inst"):
            t(A, SDO + "affiliation", lit(a["inst"]))
        if a.get("orcid"):
            ti(A, SDO + "sameAs", iri_safe("https://orcid.org/" + str(a["orcid"]).rsplit("/", 1)[-1]))
        ti(P, SDO + "author", A)
    sec_iri = {}
    for i, s in enumerate(ctx.get("outline") or [], 1):
        S = f"{P}/section/{quote(str(s['id']), safe='')}"
        sec_iri[s["id"]] = S
        t(S, RDF + "type", f"<{V}Section>")
        t(S, SDO + "name", lit(s.get("title") or ""))
        if s.get("number"):
            t(S, V + "sectionNumber", lit(s["number"]))
        t(S, V + "level", lit(s.get("level") or 1, XSD + "integer"))
        t(S, SDO + "position", lit(i, XSD + "integer"))
        ti(S, SDO + "isPartOf", P)

    ext = P + "/extraction"
    used_bib = set()

    def ref(r):
        k, _, v = r.partition(":")
        if k == "paper":
            return P
        if k == "person":
            return person.get(r) or f"{P}/author/{v}"
        if k == "local":
            return f"{P}/entity/{v}"
        used_bib.add(v)
        return f"{P}/bib/{quote(v, safe='')}"

    by_ref = {}
    for e in ents:
        by_ref.setdefault(e["ref"], []).append(e)
    for r, es in by_ref.items():
        E, e0 = ref(r), es[0]
        t(E, RDF + "type", f"<{V}LocalEntity>")
        ti(E, RDF + "type", V + "kind/" + e0["kind"])
        t(E, V + "entityKind", lit(e0["kind"]))
        ti(E, V + "inPaper", P)
        t(E, SKOS + "prefLabel", lit(e0["label"]))
        t(E, RDFS + "label", lit(e0["label"]))
        for e in es:
            if e.get("label") != e0["label"]:
                t(E, SKOS + "altLabel", lit(e["label"]))
            if e.get("surface"):
                t(E, SKOS + "hiddenLabel", lit(e["surface"]))
            if e.get("sameAsName"):
                t(E, V + "sameAsName", lit(e["sameAsName"]))

    text_of = {u["id"]: u for u in units}
    pos = {u["id"]: i for i, u in enumerate(units, 1)}
    preds, n = {}, 0
    for cu in cunits:
        uid = cu["id"]
        U = f"{P}/unit/{quote(uid, safe='')}"
        un = text_of[uid]
        t(U, RDF + "type", f"<{V}Unit>")
        ti(U, V + "unitOf", P)
        t(U, V + "unitId", lit(uid))
        t(U, V + "unitKind", lit(un["kind"]))
        t(U, SDO + "position", lit(pos[uid], XSD + "integer"))
        ti(U, V + "inSection", sec_iri.get(un["section"]))
        if open_:
            t(U, SDO + "text", lit(un["text"]))
        for j, c in enumerate(cu["claims"]):
            C = f"{P}/claim/{quote(uid, safe='')}/{j}"
            S, Pr = ref(c["s"]), V + "rel/" + re.sub(r"^rel:", "", c["p"])
            ob = c["o"]
            if isinstance(ob, str):
                O = f"<{ref(ob)}>"
            else:
                dt = ob.get("datatype")
                dtiri = V + "LaTeX" if dt == "latex" else (XSD + dt[4:] if dt and dt != "xsd:string" else None)
                O = lit(ob["value"], dtiri)
            mod = c.get("modality") or "fact"
            t(C, RDF + "type", f"<{V}Claim>")
            t(C, RDF + "type", f"<{RDF}Statement>")
            t(C, RDF + "subject", f"<{S}>")
            t(C, RDF + "predicate", f"<{Pr}>")
            t(C, RDF + "object", O)
            t(C, V + "modality", lit(mod))
            t(C, V + "order", lit(j, XSD + "integer"))
            pl = c.get("pLabel") or PREFERRED.get(c["p"]) or c["p"]
            t(C, V + "predicateLabel", lit(pl))
            preds.setdefault(Pr, pl)
            if isinstance(ob, dict) and ob.get("unit"):
                t(C, V + "unit", lit(ob["unit"]))
            t(C, PROV + "wasDerivedFrom", f"<{U}>")
            t(C, PROV + "wasGeneratedBy", f"<{ext}>")
            t(U, V + "hasClaim", f"<{C}>")
            if mod == "fact":
                t(S, Pr, O)
            n += 1
    for Pr, pl in preds.items():
        t(Pr, RDF + "type", f"<{RDF}Property>")
        t(Pr, RDFS + "label", lit(pl))
    for k in sorted(used_bib):
        b = bib[k]
        B = f"{P}/bib/{quote(k, safe='')}"
        t(B, RDF + "type", f"<{V}ExternalWork>")
        t(B, SDO + "name", lit(b.get("title") or str(b.get("text") or k)[:200]))
        if b.get("text"):
            t(B, SDO + "text", lit(b["text"]))
        if b.get("year"):
            y = str(b["year"])
            t(B, V + "year", lit(y, XSD + "gYear") if re.fullmatch(r"\d{4}", y) else lit(y))
        for x in same_as({"doi": b.get("doi"), "arxiv": b.get("arxiv"), "url": b.get("url")}):
            ti(B, SDO + "sameAs", x)
        ti(B, V + "citedBy", P)
        ti(P, CITO + "cites", B)
    t(ext, RDF + "type", f"<{PROV}Activity>")
    t(ext, RDFS + "label", lit(f"Claim extraction for {paper.get('title') or pid}"))
    ti(ext, PROV + "used", P)
    if meta.get("model"):
        t(ext, V + "model", lit(meta["model"]))
    if meta.get("extracted_at"):
        t(ext, PROV + "endedAtTime", lit(meta["extracted_at"], XSD + "dateTime"))
    if meta.get("spec"):
        t(ext, V + "specification", lit(meta["spec"]))
    write_atomic(os.path.join(d, out_name), "\n".join(out) + "\n")
    stats = {"units": len(cunits), "claims": n, "entities": len(by_ref), "triples": len(out), "text": bool(open_), "kinds": {}}
    for es in by_ref.values():
        stats["kinds"][es[0]["kind"]] = stats["kinds"].get(es[0]["kind"], 0) + 1
    write_atomic(os.path.join(d, "claims.stats.json"), json.dumps(stats, indent=1) + "\n")
    print(f"{pid}: {len(cunits)} units, {n} claims, {len(by_ref)} entities, {len(out)} triples"
          f"{'' if open_ else ' (no paper text: ' + ('--no-text' if text is False else 'licence not open') + ')'} -> {out_name}")
    return stats


def opt(argv, name, default=""):
    return argv[argv.index(name) + 1] if name in argv and argv.index(name) + 1 < len(argv) else default


if __name__ == "__main__":
    argv = sys.argv[1:]
    takes = ("--tag", "--base", "--out")
    args = [a for i, a in enumerate(argv) if not a.startswith("--") and (i == 0 or argv[i - 1] not in takes)]
    if not args:
        print(__doc__)
        sys.exit(2)
    base = opt(argv, "--base", BASE)
    if not re.match(r"^https?://\S+[/#]$", base):
        raise SystemExit("--base must be an http(s) IRI ending in / or #")
    txt = True if "--text" in argv else False if "--no-text" in argv else None
    for x in args:
        convert(x, opt(argv, "--tag"), base, txt, opt(argv, "--out", "claims.nt"))
