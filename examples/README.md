# Examples

Small RDF graphs the docs use. Each has its `.rete` next to it, so you can open or query one without building it first:

```sh
rete card examples/deps.rete
rete query examples/social.rete --predicate '<http://ex/knows>'
```

| source | built | what | used in |
|---|---|---|---|
| `causal.nt` | `causal.rete` | a cardiometabolic causal model, with a cycle and planted contradictions | [reasoning](../docs/reasoning.md) |
| `clusters.nt` | `clusters.rete` | two friend groups joined by one bridge edge | |
| `dataset.nq` | `dataset.rete` | a default graph and two named graphs | |
| `deps.nt` | `deps.rete` | a software dependency graph down to a vulnerable package | [scenario](../docs/scenario.md) |
| `papers.nt` | `papers.rete` | nine papers in three themes | [topic modeling](../docs/topic-modeling.md) |
| `research.nt` | `research.rete` | an academic graph with a small, coherent ontology | |
| `researchers.nt` | `researchers.rete` | eight researchers, three grouping criteria that disagree | [multi-criteria](../docs/multi-criteria.md) |
| `social.nt`, `social.ttl` | `social.rete`, `social-ttl.rete` | a tiny social graph, in N-Triples and in Turtle | |
| `typed.nt` | `typed.rete` | people and organisations | |

`gen_solar_kg.py` writes a synthetic solar-system graph of any size: `python gen_solar_kg.py --systems 100 -o solar.nt`.

The `.rete` files are rebuilt with each release (`RETE=<rete> scripts/build_examples.sh`), and the CLI smoke test fails if one is not what its source builds.
