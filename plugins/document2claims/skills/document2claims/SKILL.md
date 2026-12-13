---
name: document2claims
description: Turn a scientific paper into a graph of its claims, unit by unit, faithful to the text — what it proposes, its methods, datasets, metrics, theorems, every reported result as a structured row, hedges and limitations — validated against a strict spec and exported as RDF (optionally a .rete file). Use when someone wants the claims, contributions, results or a knowledge graph of a paper (arXiv id, PDF, LaTeX, Markdown), wants to compare what papers report, or asks to "extract the claims", "make a claim graph", "pull the results table out of this paper".
---

# Claims of a paper

One paper in, one claims graph out: every paragraph, numbered equation, list, table, figure caption and theorem of
the paper (a **unit**) gets atomic claims with typed entities, so the graph can answer "what does this paper propose,
on which data, with which numbers, and how sure is it" without the text. The contract is
`reference/spec.md`: read it before extracting. You (Claude) are the extractor; for more than a handful of papers, or
to run another model, use the `claims-at-scale` skill.

Scripts are in this skill's `scripts/` folder: Python 3.10+, stdlib only (`from_arxiv.py` also needs `lxml`). Run
them with `python -I`. Every paper lives in one folder, `papers/<id>/`.

## 1. Get the paper into `paper.json`

| You have | Do |
|---|---|
| an arXiv id with an HTML version | `python -I <skill-dir>/scripts/from_arxiv.py 2401.01234 --out papers` (one polite request to arxiv.org/html; `pip install lxml` first) |
| a PDF, LaTeX, a web page, anything else | read it and write it out as Markdown in the shape `from_markdown.py` documents (run it without arguments to see it), then `python -I <skill-dir>/scripts/from_markdown.py paper.md --out papers` |
| your own converter | write `paper.json` directly: `reference/paper-format.md` |

Writing the Markdown: keep the paper's own words, never summarise. Numbered headings (`## 3.1 Method`), math as
`$...$` and `$$...$$ (3)`, citations as `[@key]` with a `## References` list of `[key] full reference` lines (DOIs and
arXiv ids in them are picked up), `Table 2: caption` above a pipe table, `Figure 3: caption`, `**Theorem 1.** ...`.
Appendices can be left out: they are skipped anyway.

**Licence.** Put the paper's licence in the front matter (`licence: CC BY 4.0`) or `--licence`. The claims always go
into the graph; the paper's own text (units, abstract) only when the licence allows it (CC BY, CC BY-SA, CC0).

## 2. Cut it into units

```sh
python -I <skill-dir>/scripts/prep.py papers/<id>
```

It writes `units.json` and `context.json` (what you read next) and `bib.json`, and prints the unit count and an
estimate of input tokens. References, appendices, checklists and acknowledgments are skipped.

## 3. Extract

1. Read `reference/spec.md` once. It is the whole contract: only what a unit says, nothing from memory, every unit
   at least one claim, every reported number a complete `Result`, hedges as modality.
2. Read `papers/<id>/context.json` and `papers/<id>/units.json`. They are the only inputs: do not reread the PDF.
3. Write the claims in order of the units, in files of about 20 to 25 units: `claims_1.json`, `claims_2.json`, ...
   with the Write tool. Each is `{"entities": [...new local entities...], "units": [...]}`. Declare an entity in the
   first file that uses it, then reuse its slug.
4. Check, fix what it reports, check again until it prints `OK`:
   ```sh
   python -I <skill-dir>/scripts/validate.py papers/<id> --strict
   ```
5. Merge and record who extracted it:
   ```sh
   python -I <skill-dir>/scripts/merge.py papers/<id>
   ```
   then write `papers/<id>/meta.json`: `{"model": "<your model name>", "extracted_at": "<ISO 8601 UTC>", "spec": "document2claims spec v1"}`.

`validate.py --fix` repairs mechanical slips without a model (slugs, number formats, datatypes, predicate spelling)
and drops what cannot be saved: Results with a number the unit does not print, claims with unknown refs. Use it on a
model's output, not instead of fixing your own.

Several papers: one subagent per paper, each given this skill's step 3 and its folder; then check each folder with
`validate.py` yourself.

## 4. Export

```sh
python -I <skill-dir>/scripts/to_rdf.py papers/<id>            # -> papers/<id>/claims.nt
```

N-Triples: the paper (schema.org), its authors and sections, units, every claim as a statement node with its
modality and source unit, facts also as plain triples, entities with kinds and labels, cited works with their arXiv
and DOI IRIs, and the extraction's provenance. `--base https://your.site/papers/` sets the papers' IRIs (default
`https://w3id.org/rete/claims/paper/`). The model is in the script's docstring; questions to ask it are in
`reference/queries.md`.

A `.rete` file (one file, queryable over HTTP range requests, no server) with the rete CLI:

```sh
docker run --rm -v "$PWD:/w" -w /w ghcr.io/caviri/rete-cli:0.8.0 build papers/<id>/claims.nt -o papers/<id>/claims.rete --text-index --label-index
docker run --rm -v "$PWD:/w" -w /w ghcr.io/caviri/rete-cli:0.8.0 sparql --query-file results.rq papers/<id>/claims.rete
```

## 5. Report

Per paper: units, claims, entities, Results, the validate status, and your doubts: garbled math, a table you only
partly captured, units where the text was unclear, anything the spec did not cover.

## Rules that matter most

- Faithful: a claim the unit does not make is wrong even when it is true. Numbers are copied as printed, never
  computed, rounded or converted; `validate.py --strict` rejects a `hasValue` the unit does not print.
- Attribution: what a cited work says has the `cites:` ref as subject and usually `modality: claim`.
- Hedges stay hedges (`possibility`, `hypothesis`, `conjecture`); a negation is the positive claim with `negated`.
- Every named thing that carries a citation gets `describedIn` to it: that is how papers link up.
- `sameAsName` only when the text names a well-known thing ("MMLU", "Adam"); never for the paper's own inventions.
