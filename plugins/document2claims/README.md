# document2claims

A Claude Code plugin that turns scientific papers into graphs of their claims. Each paragraph, numbered equation,
list, table, figure caption and theorem of a paper gets atomic claims with typed entities:

- what the paper proposes and addresses;
- the methods, models, datasets, benchmarks and metrics it uses;
- its theorems and assumptions;
- every reported number as a structured result (method, dataset, metric, value, unit, baseline);
- hedges, negations and attributions;
- its links to the works it cites.

A strict validator keeps the output faithful: a result whose number the paragraph does not print is rejected. The
graph is exported as N-Triples, or as one `.rete` file you can query over HTTP.

It does not need rete. The scripts are Python 3.10+ and use only the standard library; the arXiv reader also needs
`lxml`.

## Install

```
/plugin marketplace add caviri/rete
/plugin install document2claims@rete
```

## Skills

| Skill | Use it when |
|---|---|
| `document2claims` | "extract the claims of this paper", "make a claim graph of 2401.01234", "pull the results out of this PDF": Claude does the extraction, then validates and exports it |
| `claims-at-scale` | "do the whole conference", "which model should extract claims", "how long and how much": runs a model over many papers, through any OpenAI-compatible API or the Codex CLI, and scores models against hand-checked gold papers |

## Try it

The example is an invented four-section paper with a hand-checked extraction:

```sh
S=skills/document2claims/scripts
python -I $S/from_markdown.py example/routelite.md --out papers
python -I $S/prep.py papers/routelite-demo
cp example/gold/routelite-demo/*.json papers/routelite-demo/
python -I $S/validate.py papers/routelite-demo --strict
python -I $S/to_rdf.py papers/routelite-demo
```

These commands give 12 units, 83 claims, 30 entities and 1,399 triples. The SPARQL in
`skills/document2claims/reference/queries.md` answers with the results table: two methods, two benchmarks, accuracy and
router time.

For an arXiv paper, `python -I $S/from_arxiv.py 1706.03762 --out papers` replaces the first line.

## Layout

```
.claude-plugin/plugin.json
skills/document2claims/        SKILL.md
  reference/                spec.md (the extraction contract), paper-format.md, queries.md
  scripts/                  from_arxiv, from_markdown, prep, validate, merge, to_rdf, extract_api, evaluate, compare
skills/claims-at-scale/     SKILL.md, reference/findings.md (models, throughput, quotas from a 14k-paper run)
example/                    routelite.md (invented paper) + gold/ (its reference claims)
test/                       python -I -m unittest discover -s test
```

## How it was made

The spec, validator and runner come from the claims extraction of all NeurIPS 2026 papers, which used six models
through four routes. The results of that run are in `skills/claims-at-scale/reference/findings.md`.
