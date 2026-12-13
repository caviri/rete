---
name: claims-at-scale
description: Extract the claims of many scientific papers (tens to tens of thousands) with a model behind an API — any OpenAI-compatible endpoint (vLLM, Ollama, OpenRouter, OpenAI, a university service) or the Codex CLI on a ChatGPT plan — with strict validation, repair rounds, resumable runs, throughput benchmarks and scoring against hand-checked gold papers. Use when someone wants a claims graph of a whole conference, a corpus or a reading list, wants to choose or compare models for claim extraction, or asks how fast or how expensive a bulk extraction would be.
---

# Claims of many papers

The same contract as the `document2claims` skill (`../document2claims/reference/spec.md`), run by a model instead of by
you. Scripts are in `../document2claims/scripts/`. What a large run taught us (14,201 NeurIPS 2026 papers, six
models, four routes) is in `reference/findings.md`: read it before choosing a model or a concurrency.

## 1. Prepare every paper

Same as `document2claims` steps 1 and 2: `from_arxiv.py` / `from_markdown.py`, then `prep.py` on each folder. `prep.py`
prints the input tokens per paper; a typical 9-page paper is 8k–15k tokens of units, and the extraction costs about
20–30 times that in total (input re-sent per chunk, the answer, repairs). Say the size and the cost before a big run.

## 2. Make a gold set first

Pick three papers of different kinds (a method paper with result tables, a theory paper, a benchmark or dataset
paper). Extract them yourself with the `document2claims` skill, check them by hand, and keep them as `claims.json`
(+ `meta.json` with `"gold": true`). Every model and setting is then scored on them:

```sh
python -I extract_api.py papers/g1 papers/g2 papers/g3 --model M --tag m1 --papers 3
python -I evaluate.py papers/g1 papers/g2 papers/g3
```

`--tag` writes `claims.<tag>.json` and never touches the gold. `evaluate.py` prints entity recall and precision,
result recall and a quality score (their mean) per tag. Differences under 0.03 on three papers are noise.

## 3. Choose the route

| Route | Use it when | Limit |
|---|---|---|
| `--backend openai` (default) | you have an OpenAI-compatible endpoint: `CLAIMS_API_BASE`, `CLAIMS_API_KEY`, `CLAIMS_MODEL` in the environment or `--env-file` | the endpoint's concurrency and rate limits |
| `--backend codex` | a ChatGPT plan with Codex CLI installed and logged in | the plan's weekly quota, shared with the user's own Codex use |
| you, via subagents | a few papers, best quality | your own session |

Measure throughput before a long run (it stops at the first 429):

```sh
python -I extract_api.py papers/g1 --model M --bench
```

## 4. Run

```sh
python -I extract_api.py papers/* --model M --papers 16 --max-out 6000
```

- `--papers N` is the number of papers in flight, which is the number of requests in flight. On a shared endpoint
  keep the total of everything you run under its limit (findings: about 35–40 on one key).
- `--max-out` sets the chunk size. 6000 suits most API models. Use 16000 for the Codex route: each request carries
  ~18k tokens of the CLI's own prompt, so fewer, bigger requests cost a third of the input for the same quality.
- Resumable: a paper whose claims already validate is skipped, so the same command continues a run. Stop cleanly by
  creating a file `STOP` in the current folder (running papers finish).
- Each paper gets `claims.json`, `meta.json` (model, endpoint host only, time) and `usage.json` (tokens, seconds per
  request). What the repair rounds could not fix is dropped; the file before that is `claims.raw.json`.
- Then `to_rdf.py` on each folder. For one combined `.rete`, concatenate first (thousands of paths overflow a
  command line): `cat papers/*/claims.nt | gzip > all.nt.gz`, then `rete build all.nt.gz -o all.rete --text-index --label-index`.

## The Codex route, safely

`--backend codex` runs `codex exec --ephemeral --ignore-user-config --skip-git-repo-check -s read-only` in an empty
temporary folder, with `approval_policy="never"` and the prompt on stdin. That never waits for approval and gives the
model nothing to change. **Never use `--yolo` / `--dangerously-bypass-approvals-and-sandbox`**: the model only has to
answer JSON, and those flags would let it run any command on the machine. `--ignore-user-config` keeps the user's own
settings (full-access sandbox, notify hooks, plugins) out of the batch.

Before and during a run, read the remaining quota (no quota spent) with `codex app-server` and the JSON-RPC call
`account/rateLimits/read`, and leave the user a floor (we kept 50% of the week, later 30% when the reset was near).
A usage-limit answer stops the run; never spend reset credits or buy more without the user saying so.

## Rules

- Credentials stay in the environment or an env file: never printed, never written (`meta.json` keeps the host).
- The paper's text goes to the model provider: check that the user is fine with that for unpublished or private
  papers, and prefer a local model (vLLM, Ollama) for those.
- Respect sources: arXiv asks for 15 s between requests to /html and forbids bulk crawls of /e-print; for thousands of
  papers use their bulk data options.
- Report per run: papers done, valid, failed, tokens in/out, papers per hour, and the model of each paper.
