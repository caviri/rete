# What a large run taught us

Claims of the NeurIPS 2026 papers, December 2026: 14,201 papers with LaTeX or OCR text, extracted with this spec and
these scripts, through four routes at once. Numbers are what we measured; your endpoint and models will differ, so
benchmark and score on your own gold set first.

## Quality: the good models are level

Three hand-made gold papers (a systems paper with big tables, a theory paper, a benchmark paper). Quality is the mean
of entity recall, entity precision and result recall (loose: same value).

| Model | Route | Quality | Entity recall | Entity precision | Results |
|---|---|---|---|---|---|
| DeepSeek-V4.1-Flash | OpenAI-compatible endpoint | 0.50 | 0.50 | 0.40 | 0.61 |
| Gemini 4 Carbon, big requests | Antigravity CLI | 0.50 | 0.46 | 0.45 | 0.58 |
| Gemini 4 Hydrogen | Antigravity CLI | 0.49 | 0.43 | 0.53 | 0.51 |
| GPT-6.2-Sol, low effort, big requests | Codex CLI | 0.49 | 0.44 | 0.39 | 0.62 |
| Kimi-K3.1-Pro | OpenAI-compatible endpoint | 0.46 | 0.49 | 0.30 | 0.59 |
| Qwen4-35B-A3B | OpenAI-compatible endpoint | 0.43 | 0.47 | 0.28 | 0.55 |
| Qwen3.8-Flash-Next | OpenAI-compatible endpoint | 0.43 | 0.44 | 0.32 | 0.53 |
| GPT-6-Luna | Codex CLI | 0.37 | 0.42 | 0.30 | 0.39 |
| GLM-5.3 | OpenAI-compatible endpoint | 0.26 | 0.28 | 0.35 | 0.15 |

- Several models tie at about 0.50. Between them, choose by throughput and quota, not by quality.
- A recall around 0.5 against a careful hand extraction is normal: the models capture the main entities and results,
  and miss detail. Strict validation keeps what they write correct: no ungrounded numbers reached the output.
- A small fast model (Qwen4-35B-A3B) is a step lower but still useful for coverage; its papers can be redone later.
- A model that needs many repair rounds (GPT-6-Luna) is slow and worse: drop it early.

## Request size

`--max-out 16000` (chunks of at least 48k tokens) against 6000: the same quality, 13 requests instead of 33 for the
three gold papers, about a third of the input tokens. It matters most when every request carries a CLI's own prompt
(~18k tokens for Codex and Antigravity).

## Throughput

Measured with all workers running together:

| Worker | In flight | Papers/h | Tokens per paper, in / out | Limit |
|---|---|---|---|---|
| DeepSeek-V4.1-Flash, shared university endpoint | 24 | 77 | 244k / 73k | the endpoint key |
| Qwen4-35B-A3B, same endpoint | 12 | 69 | 270k / 75k | the endpoint key |
| GPT-6.2-Sol via Codex, `--max-out 16000` | 8 per process | 32 | 137k / 41k | the weekly plan quota |

- **One key, all models.** The endpoint announced `max_parallel_requests: 5`, per proxy instance. In practice about
  35–40 requests fit in flight on the key, across all models, before 429s (Retry-After 60). A second model on the
  same key takes slots from the first unless there is headroom.
- **Per-stream speed decides where spare slots go.** Under load DeepSeek streamed 45–70 tokens/s per request and
  Qwen4 120–200. At 16 concurrent requests DeepSeek gave about 1,175 tokens/s in total, Qwen4 about 1,400 next to
  the main run, Kimi only about 140.
- **Turn thinking off.** Reasoning models think by default and can spend the whole `max_tokens` on it. The scripts send
  `chat_template_kwargs: {enable_thinking: false}`; `--thinking` turns it back on.
- **Per paper**, an API run costs about 0.25–0.27 M tokens in and 0.07 M out. Most of it is input: every request
  carries the spec and the paper's context, and a repair round sends the chunk again.

## Subscriptions as workers

CLI subscriptions (Codex on a ChatGPT plan, Antigravity on a Google plan) work as extra workers. Their cap is the
plan's quota, not speed:

| Route | Weekly quota per paper |
|---|---|
| Gemini via Antigravity | 0.3–1 % (noisy: the user's own use shares it) |
| Claude Sonnet via Antigravity, small requests | about 3.5 % |
| GPT-6.2-Sol via Codex, big requests | about 0.1–0.15 % |

So a plan gives hundreds of papers a week, not thousands. Keep a floor for the user (we stopped at 50% left), read
the quota without spending it, and stop on a usage-limit answer.

## Running it for days

- Several workers can share one queue: each marks a paper it holds (a marker file in the paper's folder) and the
  others skip marked papers; markers older than a few hours count as dead. The main run lists the papers it holds at
  the start of each pass so the others skip exactly those.
- A worker must remember which papers are finished: re-validating every finished paper on each pick took 4 minutes to
  fill 10 lanes, against 20 seconds with a remembered set.
- Containers and processes stop with the machine: a Docker Desktop restart and a WSL shutdown each stopped the run.
  Resumable runs (skip what validates) made every restart safe.
