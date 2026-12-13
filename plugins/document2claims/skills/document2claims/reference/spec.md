# Paper to claims: extraction spec (v1)

You turn one research paper into a graph of claims, **one unit at a time**. A unit is a paragraph-sized piece of the paper (a paragraph, a numbered display equation, a list, a table, a figure caption, a theorem or an algorithm). The graph must hold enough meaning that someone could later rebuild what each unit says from its claims alone, without the text. It must stay faithful to the text: **only what the unit says, nothing from your memory**, even when you know the paper, the method or the field.

## Input

You get two JSON documents.

`context.json`:
```json
{"paper": {"ref": "paper:2401.01234", "id": "2401.01234", "title": "...", "licence": "CC BY 4.0", "source": "arxiv-html", "venue": "...", "year": 2024},
 "authors": [{"ref": "person:ada-lovelace", "name": "Ada Lovelace", "inst": "..."}],
 "outline": [{"id": "S3.1", "number": "3.1", "title": "...", "level": 2, "units": 8}],
 "skipped": [{"section": "A", "title": "Greedy Bit-Width Allocation", "reason": "appendix or back matter"}],
 "bib": [{"k": "bib.bib43", "t": "Wang: Burstgpt: ... (2025)", "doi": "...", "arxiv": "..."}]}
```
`bib` lists the works the units cite, with the key used in the text. `skipped` sections are out of scope (appendices, references, acknowledgments): ignore them.

`units.json`:
```json
{"paper": "2401.01234", "units": [
  {"id": "A", "kind": "abstract", "section": "abstract", "text": "..."},
  {"id": "S3.1.p2", "kind": "paragraph", "section": "S3.1", "text": "We assign each token a tag $s \\in \\mathcal{S}$ ... as in [[cites:bib.bib26]] ..."}]}
```
Unit ids: `A` (abstract), `S3.p2` (paragraph), `S3.E1` (numbered display equation), `S3.L1` (list), `S3.Th1` (theorem, lemma, proposition, definition), `S3.Alg1` (algorithm), `T2` (table 2), `F3` (figure 3 caption). Math is `$...$` (inline) or `$$...$$` (display), LaTeX source. A citation is a marker `[[cites:<key>]]`; `<key>` is a `bib` key. Tables are rows of cells joined by ` | `. In PDF-sourced papers the math is plain text and may be garbled: use it as best you can, do not invent symbols.

## Output

One JSON object (UTF-8, no comments, no trailing text):

```json
{
  "entities": [
    {"ref": "local:triaxialkv", "label": "TriAxialKV", "kind": "Method", "sameAsName": null, "surface": "our method"},
    {"ref": "local:bfcl", "label": "BFCL", "kind": "Benchmark", "sameAsName": "Berkeley Function Calling Leaderboard"}
  ],
  "units": [
    {"id": "A", "claims": [
      {"s": "paper:2401.01234", "p": "proposes", "o": "local:triaxialkv"},
      {"s": "local:triaxialkv", "p": "addresses", "o": "local:kv-cache-quantization"},
      {"s": "local:res-qwen3-4bit-bfcl", "p": "hasValue", "o": {"value": "0.8", "datatype": "xsd:decimal", "unit": "percentage points"}, "modality": "fact"}
    ]}
  ]
}
```

`units` has **exactly one object per input unit, same ids, same order**. Do not add, merge or drop units. Each has at least one claim; most have 2 to 8.

`entities` declares every `local:` entity you use (once; later units reuse the slug). You may split the output into several files for long papers (see the task prompt); each file has the same shape, declares the entities it introduces, and may reuse entities declared in earlier files.

### Entity references (`s`, and `o` when it is a thing)

| ref | use |
|---|---|
| `paper:<id>` | the paper itself (only its own id, from `context.paper.ref`). "We", "this paper", "our approach as a whole" |
| `person:<id>` | one of its authors, only from `context.authors` |
| `cites:<key>` | anything the text attributes to a cited work, or the cited work itself ("Adam [[cites:k]]"). The key must be in `bib`. It resolves later to the cited work (its DOI or arXiv id when the bibliography gives one) |
| `local:<slug>` | everything else. Slug: lowercase letters, digits and hyphens, e.g. `local:kv-cache-quantization` |

`paper:`, `person:` and `cites:` need no declaration. Every `local:` ref must be declared in `entities` with:

- `label`: a short human name as the paper writes it.
- `kind`: **required**, exactly one of `Method`, `Model`, `Dataset`, `Benchmark`, `Metric`, `Task`, `Concept`, `Theorem`, `Result`, `Hyperparameter`, `Hardware`, `Software`, `Organization`, `Other`.
  - Method: an algorithm, technique, loss, training recipe, architecture component, proposed or existing. Model: a trained or named model or model family (GPT-4o, Qwen3-8B, ResNet-50). Dataset: a data collection. Benchmark: a named evaluation suite or leaderboard (use Dataset for the training or evaluation data of a suite when the paper treats them apart). Metric: a measure (accuracy, F1, perplexity, speedup). Task: a problem or task being solved. Concept: a definition, notion, property, assumption, phenomenon. Theorem: a theorem, lemma, proposition, corollary, definition, algorithm statement. Result: one measured or proved outcome node (see below). Hyperparameter: a named setting and its value role. Hardware: GPU, cluster, chip. Software: library, framework, tool, API. Organization: lab, company, institution. Other: when nothing fits.
- `sameAsName` (optional, else null or omit): the canonical public name of a **well-known external thing**, spelled the way the community writes it ("ImageNet-1k", "MMLU", "Adam", "GPT-4o", "NVIDIA H100", "PyTorch"). A later step links entities across papers with it. Only fill it when the text itself makes the identity clear (it names the thing); never for something the paper introduces, and never from memory about what a vague phrase "probably" is.
- `surface` (optional): the wording the text uses when it differs from the label ("our method").

Resolve pronouns and phrases like "the proposed method", "it", "this setting" to the real referent using the earlier units and the title. Keep two mentions apart when you are unsure they are the same thing. Reuse one slug for one thing across the whole paper.

### Predicates (`p`)

Use one of these when it fits (bare name, no prefix):

| group | predicates |
|---|---|
| contribution | `proposes`, `contributes`, `addresses` (problem or task), `motivatedBy`, `cites` |
| method | `uses`, `describedIn` (a named method, model, dataset, benchmark or tool whose text carries a citation: link the `local:` entity to the `cites:` work that introduces it), `extends`, `builds` (builds on), `implements`, `appliedTo`, `partOf`, `isA`, `definedAs`, `requires`, `enables`, `causes`, `improves`, `reduces` |
| theory | `assumes`, `proves`, `hasStatement`, `implies` |
| evaluation | `evaluatedOn`, `trainedOn`, `measuredBy`, `outperforms`, `underperforms`, `comparedTo`, `hasValue`, `hasMethod`, `onDataset`, `onModel`, `byMetric`, `inSetting`, `ablates`, `findsThat` |
| other | `limitedBy`, `futureWork`, `runsOn`, `releasedAt`, `hasProperty`, `hasHyperparameter` |

Otherwise use `rel:<lowerCamelCase>` (e.g. `rel:decouples`, `rel:isRobustTo`) **and always a `pLabel`** in plain English ("decouples"). Reuse the same `rel:` name for the same relation. Do not fold hedges or negation into the predicate; use `modality`.

### Literals (`o` as an object)

`{"value": "...", "datatype": "xsd:string|xsd:integer|xsd:decimal|xsd:gYear|xsd:date|xsd:boolean|latex", "unit": "..."}`. `datatype` defaults to `xsd:string`; `unit` is optional ("percent", "ms", "GB", "x"). Numbers go in as digits (`"0.8"`, `"1200"`), `xsd:decimal` or `xsd:integer`; write a percentage as the number the paper prints with unit `percent`. Keep **LaTeX in `latex` literals** (`"datatype": "latex"`), for example the statement of a theorem: `{"s": "local:thm-1", "p": "hasStatement", "o": {"value": "\\|x_t - x^*\\| \\le \\epsilon", "datatype": "latex"}}`. Put numbers, bounds, counts, sizes, short definitions and quoted phrases in literals rather than dropping them.

### Modality (optional, default `fact`)

| value | use |
|---|---|
| `fact` | the paper states it as true, measured or proved, in its own voice (including its results and its theorems) |
| `claim` | attributed to someone (what a cited work asserts, argues or reports; "it has been argued") or asserted by the authors without support in the paper. A neutral description of what a cited method does, in the paper's own voice, is `fact` |
| `possibility` | may, could, can potentially, is expected to |
| `negated` | the text says it does not hold, failed, is not |
| `question` | an open question posed |
| `hypothesis` | the authors propose it as an explanation or working assumption to be tested |
| `conjecture` | stated as unproved, believed true |

A hedged sentence must not be flattened into a fact. For a negated claim, write the positive claim and set `"modality": "negated"`.

## What to capture

For every unit, capture every distinct proposition it carries:

1. **Problem and task**: what is being solved, for whom, why it is hard (`addresses`, `limitedBy`, `motivatedBy`).
2. **Contributions**: what the paper proposes, introduces, releases, proves (`paper:` as subject; one claim per listed contribution).
3. **Method components and how they connect**: parts (`partOf`), inputs and outputs, steps, what uses what, what extends or replaces a cited method (`extends` with a `cites:` object).
4. **Assumptions** (`assumes`, kind Concept), and **theorem, lemma, proposition, definition statements**: a Theorem entity with `hasStatement` (LaTeX literal), `assumes` for hypotheses, `implies` for consequences, `paper:` `proves` it.
5. **Datasets, benchmarks, metrics, models, baselines, hardware, software** (`evaluatedOn`, `trainedOn`, `measuredBy`, `runsOn`, `uses`), each as an entity of its kind.
6. **Quantitative results**: one n-ary **Result** node per reported number or comparison (see below).
7. **Comparisons** ("A outperforms B on C": `outperforms` with the setting in a `Result` node when a number is attached), **ablations** (`ablates`, with the effect in a Result), **findings** (`findsThat` with a literal sentence, or a structured claim when you can).
8. **Limitations and future work** (`limitedBy`, `futureWork`; modality `possibility` for hedged ones).
9. **Compute and hardware, code and data availability** (`runsOn`, `releasedAt` with the URL as a literal).
10. A definition in the text: `definedAs` (literal, LaTeX if mathematical).

**Results.** Every reported measurement becomes a `Result` entity (`local:res-<short-slug>`) with these claims, as far as the text gives them:

```
local:res-x  hasMethod  local:triaxialkv            (the method or model that was measured)
local:res-x  onDataset  local:bfcl                  (dataset or benchmark)
local:res-x  onModel    local:qwen3-8b                (the model the method was run on, when the method is not itself a model)
local:res-x  byMetric   local:accuracy              (metric entity)
local:res-x  hasValue   {"value": "62.4", "datatype": "xsd:decimal", "unit": "percent"}
local:res-x  comparedTo local:kivi                  (baseline, when the result is a comparison; repeat per baseline)
local:res-x  inSetting  {"value": "4-bit KV cache, Qwen3-8B, batch size 32"}   (anything that qualifies: precision, model size, split, seed, hardware)
```
**Result template (required).** Every `Result` has all of: `hasValue` (a number copied as printed, with a `unit`: "percent", "ms", "tokens/s", "x", or "score" when the metric has none), `byMetric` (a Metric entity; `measuredBy` is accepted as a synonym), `onDataset` (the Dataset, Benchmark or Task it was measured on; `evaluatedOn` is accepted), and `hasMethod` or `onModel` (the method or model measured). Add `comparedTo` for a baseline and `inSetting` for qualifiers. A Result missing one of these is wrong: either fill it from the text or do not create the Result (write the finding as `findsThat` instead). A `hasValue` number must appear in the unit's own text (0.5, 0.50 and 50% count as the same number; thousands separators do not matter); never compute, round or convert numbers.

A table unit gets one Result per cell you can read unambiguously, **at least the proposed method's row and the strongest baselines**, but **at most about 12 Result nodes per table unit** (pick the rows and columns the paper's text discusses, plus the best and the baseline) (a unit's answer should stay under roughly 100 claims): for larger tables capture the headline rows and say which ones in a `findsThat` claim. Every table still needs at least one claim. A result stated only qualitatively ("is faster") is a claim with `outperforms` or `improves`, no Result node. Never compute or round numbers yourself; copy them as printed.

**Table and figure units.** A figure or table caption yields claims about what it shows (`findsThat`, the compared methods, the dataset). The numbers of a table belong to that table's unit, even if the text discusses them elsewhere; the discussing paragraph gets its own claims about the interpretation, and may repeat a number as a literal.

## Coverage rules

1. **Every unit gets at least one claim.** A unit that only introduces notation still gets a claim (`definedAs`, `isA`, `hasProperty`).
2. Keep claims atomic: one relation per claim. For an n-ary fact create a `Result` (or `Other`) node and hang the participants off it.
3. Cited names become links. Whenever the text names something and cites it ("KIVI [[cites:k]]", "OSWorld [[cites:k]]"), declare the `local:` entity and add `describedIn` to the `cites:` ref. This is what joins the paper to the works it cites, and through them to other papers' graphs.
4. Capture who did what correctly: what the paper does itself has `paper:` or its `local:` method as subject; what the text attributes to a cited work has the `cites:` ref as subject (or object) and often `modality: claim`.
5. Do not add facts that are not in the unit, even true ones. If the unit says "state-of-the-art", you may say `outperforms` only when the text names what it beats; otherwise `findsThat` with the phrase.
6. Do not copy long passages into literals. A literal is a number, a short phrase (at most about 25 words), a URL, a formula or a theorem statement.
7. Do not cover the skipped sections (appendices and back matter): the units you are given are everything.

## Entity discipline

Declare an entity only when a claim of your answer uses it, and declare it once; reuse the slug afterwards (check the list of entities declared so far before inventing a new slug). Never declare generic words or filler ("the model", "performance", "results", "experiments", "the paper", "approach") as entities; a named method, model, dataset, metric, theorem or a specific concept the paper defines is an entity. One thing, one slug: "BF16", "the BF16 baseline" and "SGLang BF16" are one entity when they are one thing. Prefer fewer, correct entities over many near-duplicates.

## Examples

Three small examples of the format and the level of detail (the first two quote "TriAxialKV: Toward Extreme Low-Precision KV-Cache Quantization for Agentic Inference Tasks", Shen et al., NeurIPS 2026, CC BY 4.0; yours comes from your unit). `<P>` stands for the paper ref of your context.

**A prose paragraph** (unit `S3.p2`). Text: "This structure enables a sensitivity-aware allocation that assigns a bit-width to each tag combination, which we call a triaxial tag, subject to an average bit-width budget. As shown in Figure 3, our system has two stages. First, an offline calibration stage measures the attention-output distortion of quantizing each triaxial tag to INT2 and INT4, and solves for a bit-width allocation under the budget. Second, at serving time, the system tags each prefill token and looks up the bit-width of its triaxial tag. We maintain separate paged INT2 and INT4 memory pools, and implement a fused Triton decode kernel that runs Flash-Decoding [[cites:bib.bib13]] with on-the-fly dequantization of both bit-widths." Answer:
```json
{"entities": [
  {"ref": "local:triaxialkv", "label": "TriAxialKV", "kind": "Method", "surface": "our method"},
  {"ref": "local:int2-int4-allocation", "label": "INT2/INT4 bit-width allocation under a memory budget", "kind": "Method"},
  {"ref": "local:per-tag-calibration", "label": "per-tag sensitivity calibration", "kind": "Method"},
  {"ref": "local:mixed-precision-pool", "label": "mixed-precision INT2/INT4 memory pool", "kind": "Method"},
  {"ref": "local:triton-decode-kernel", "label": "fused Triton decode kernel", "kind": "Software", "sameAsName": "Triton"}],
 "units": [{"id": "S3.p2", "claims": [
  {"s": "local:triaxialkv", "p": "uses", "o": "local:int2-int4-allocation"},
  {"s": "local:int2-int4-allocation", "p": "definedAs", "o": {"value": "assigns a bit-width to each triaxial tag subject to an average bit-width budget"}},
  {"s": "local:per-tag-calibration", "p": "partOf", "o": "local:triaxialkv"},
  {"s": "local:per-tag-calibration", "p": "hasProperty", "o": {"value": "offline stage measuring attention-output distortion of quantizing each triaxial tag to INT2 and INT4, then solving for a bit-width allocation under the budget"}},
  {"s": "local:triaxialkv", "p": "hasProperty", "o": {"value": "at serving time the system tags each prefill token and looks up the bit-width of its triaxial tag"}},
  {"s": "local:mixed-precision-pool", "p": "hasProperty", "o": {"value": "separate paged INT2 and INT4 memory pools"}},
  {"s": "local:triton-decode-kernel", "p": "uses", "o": "cites:bib.bib13"},
  {"s": "local:triton-decode-kernel", "p": "hasProperty", "o": {"value": "fused kernel running Flash-Decoding with on-the-fly dequantization of both bit-widths"}}]}]}
```

**A results table** (unit `T4`, trimmed to three rows). Text: "Table 4: End-to-end serving comparison on Qwen3-VL-32B-Thinking, measured on a single NVIDIA B200 GPU by replaying OSWorld trajectories.\nMethod | Prefill | Decode | Bits/ elem. | Capacity vs. BF16 | Throughput (tokens/s) | Speedup\nSGLang BF16 | FlashInfer | SGLang Triton | 16.0 | 1.00$\times$ | 7,787 | 1.00$\times$\nKIVI | SGLang Triton | SGLang Triton | 3.0 | 1.00$\times$ | 5,772 | 0.74$\times$\nTriAxialKV Mixed | FlashInfer | Ours Triton | 3.3 | 4.51$\times$ | 10,274 | 1.32$\times$". Answer (every Result has method, dataset, metric, value with unit; the baseline row is compared against; the other columns go into `inSetting`, not into more Results):
```json
{"entities": [
  {"ref": "local:bf16-baseline", "label": "SGLang BF16", "kind": "Method", "sameAsName": "SGLang"},
  {"ref": "local:kivi", "label": "KIVI", "kind": "Method", "sameAsName": "KIVI"},
  {"ref": "local:triaxialkv-mixed", "label": "TriAxialKV Mixed", "kind": "Method"},
  {"ref": "local:osworld-trajectories", "label": "OSWorld trajectories replay", "kind": "Dataset"},
  {"ref": "local:tokens-per-second", "label": "tokens per second", "kind": "Metric"},
  {"ref": "local:res-t4-tp-b", "label": "throughput of SGLang BF16, B200", "kind": "Result"},
  {"ref": "local:res-t4-tp-kivi", "label": "throughput of KIVI, B200", "kind": "Result"},
  {"ref": "local:res-t4-tp-mixed", "label": "throughput of TriAxialKV Mixed, B200", "kind": "Result"}],
 "units": [{"id": "T4", "claims": [
  {"s": "<P>", "p": "findsThat", "o": {"value": "Table 4: end-to-end serving comparison on Qwen3-VL-32B-Thinking on one NVIDIA B200 replaying OSWorld trajectories"}},
  {"s": "local:res-t4-tp-b", "p": "hasMethod", "o": "local:bf16-baseline"},
  {"s": "local:res-t4-tp-b", "p": "onDataset", "o": "local:osworld-trajectories"},
  {"s": "local:res-t4-tp-b", "p": "byMetric", "o": "local:tokens-per-second"},
  {"s": "local:res-t4-tp-b", "p": "hasValue", "o": {"value": "7787", "datatype": "xsd:integer", "unit": "tokens/s"}},
  {"s": "local:res-t4-tp-b", "p": "inSetting", "o": {"value": "FlashInfer prefill, SGLang Triton decode, 16.0 bits per element, B200, Qwen3-VL-32B-Thinking"}},
  {"s": "local:res-t4-tp-kivi", "p": "hasMethod", "o": "local:kivi"},
  {"s": "local:res-t4-tp-kivi", "p": "onDataset", "o": "local:osworld-trajectories"},
  {"s": "local:res-t4-tp-kivi", "p": "byMetric", "o": "local:tokens-per-second"},
  {"s": "local:res-t4-tp-kivi", "p": "hasValue", "o": {"value": "5772", "datatype": "xsd:integer", "unit": "tokens/s"}},
  {"s": "local:res-t4-tp-kivi", "p": "comparedTo", "o": "local:bf16-baseline"},
  {"s": "local:res-t4-tp-kivi", "p": "inSetting", "o": {"value": "SGLang Triton, 3.0 bits per element, capacity 1.00x, speedup 0.74x"}},
  {"s": "local:res-t4-tp-mixed", "p": "hasMethod", "o": "local:triaxialkv-mixed"},
  {"s": "local:res-t4-tp-mixed", "p": "onDataset", "o": "local:osworld-trajectories"},
  {"s": "local:res-t4-tp-mixed", "p": "byMetric", "o": "local:tokens-per-second"},
  {"s": "local:res-t4-tp-mixed", "p": "hasValue", "o": {"value": "10274", "datatype": "xsd:integer", "unit": "tokens/s"}},
  {"s": "local:res-t4-tp-mixed", "p": "comparedTo", "o": "local:bf16-baseline"},
  {"s": "local:res-t4-tp-mixed", "p": "inSetting", "o": {"value": "FlashInfer prefill, Ours Triton decode, 3.3 bits per element, capacity 4.51x, speedup 1.32x"}}]}]}
```

**A theorem** (unit `S2.Th1`, illustrative). Text: "Theorem 1. Let $f$ be $L$-smooth and $\mu$-strongly convex. Gradient descent with step size $\eta = 1/L$ satisfies $\|x_t - x^*\|^2 \le (1-\mu/L)^t \|x_0 - x^*\|^2$." Answer:
```json
{"entities": [
  {"ref": "local:thm-gd-linear-rate", "label": "Theorem 1 (linear rate of gradient descent)", "kind": "Theorem"},
  {"ref": "local:l-smooth-strongly-convex", "label": "L-smooth and mu-strongly convex objective", "kind": "Concept"},
  {"ref": "local:gradient-descent", "label": "gradient descent with step size 1/L", "kind": "Method"}],
 "units": [{"id": "S2.Th1", "claims": [
  {"s": "<P>", "p": "proves", "o": "local:thm-gd-linear-rate"},
  {"s": "local:thm-gd-linear-rate", "p": "assumes", "o": "local:l-smooth-strongly-convex"},
  {"s": "local:thm-gd-linear-rate", "p": "appliedTo", "o": "local:gradient-descent"},
  {"s": "local:thm-gd-linear-rate", "p": "hasStatement", "o": {"value": "\\|x_t - x^*\\|^2 \\le (1-\\mu/L)^t \\|x_0 - x^*\\|^2", "datatype": "latex"}}]}]}
```

## Checks you can run

The file must pass `validate.py <paper folder>` (the task prompt gives the command): schema, ids and order of units, declared entities, entity kinds, known `cites:` keys, predicates with `pLabel`, literal datatypes. Fix what it reports and run it again until it prints `OK`. `--strict` adds the result rules: every Result complete, every `hasValue` number printed in its unit, no unused entity.

## Provenance

When the file is valid, write `meta.json` next to it: `{"model": "<the model that extracted>", "extracted_at": "<ISO 8601 UTC>", "spec": "document2claims spec v1"}`. The graph records it on the extraction activity.
