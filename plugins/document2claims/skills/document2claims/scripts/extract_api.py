"""Extract the claims of prepared papers with a model behind an API (offline from the paper's side).

    python -I extract_api.py <paper folder>... [--backend openai|codex] [--model M] [--papers N] [--env-file .env]
        [--max-out 6000] [--chunk-tokens 24000] [--max-tokens N] [--repairs 2] [--format json_object|json_schema|none]
        [--timeout 1800] [--tag T] [--no-strict] [--thinking] [--effort low] [--limit-units N] [--redo] [--bench]

Backends
  openai  any OpenAI-compatible chat API (OpenAI, vLLM, Ollama, OpenRouter, a university service ...). Environment, or
          the --env-file: CLAIMS_API_BASE (base URL ending in /v1; POST <it>/chat/completions), CLAIMS_API_KEY
          (Bearer; may be empty for a local server), CLAIMS_MODEL (or --model). Neither base nor key is ever printed
          or written; meta.json keeps only the host.
  codex   the Codex CLI on this machine, on the user's ChatGPT plan: `codex exec --ephemeral --ignore-user-config
          --skip-git-repo-check -s read-only` in an empty folder, prompt on stdin, approval_policy never. Never
          --yolo / --dangerously-bypass-approvals-and-sandbox: the model only answers JSON and needs no tools. Codex
          adds ~18k tokens of its own prompt to each request, so use big requests (--max-out 16000).

For each paper: units.json + context.json (run prep.py first) go to the model with reference/spec.md as the system
prompt, in chunks sized so the answer fits --max-out tokens (about 3.5 tokens out per token of units in). The entities
declared so far go with every chunk so slugs stay consistent. Each answer is checked with validate.check (strict rules
by default) and the problems go back to the model for up to --repairs rounds; a chunk that still has many problems is
split in two. What is still wrong is then dropped (validate.strip_bad_results; the file before that is
claims[.T].raw.json). Writes claims[.T].json, meta[.T].json (model as the server reports it, endpoint host only) and
usage[.T].json (tokens and seconds per request). Papers run in parallel (--papers), chunks of one paper in order.

Resumable: a paper whose claims[.T].json already validates is skipped (--redo to extract again). Stop cleanly by
creating a file named STOP in the current folder: running papers finish, no new one starts.
--bench: aggregate tokens/s at 1, 4, 8 and 16 concurrent requests on the first paper's first chunk, then exit.
Exit code 1 when a paper does not validate (its file is still written, so validate.py shows what is left).
"""
import argparse
import datetime
import json
import os
import re
import shutil
import subprocess
import sys
import tempfile
import threading
import time
import urllib.error
import urllib.request
from concurrent.futures import ThreadPoolExecutor
from urllib.parse import urlparse

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
from common import SCHEMA, SPEC, load_claims, load_inputs, paper_dir, read_json, write_json  # noqa: E402
from validate import check, strip_bad_results  # noqa: E402

LOCK = threading.Lock()
PREAMBLE = ("You are used here as a plain text-to-JSON model inside a batch pipeline. Do not call any tool, do not read, "
            "write or search files, do not browse: everything you need is in this message. Follow the instructions "
            "section exactly and answer with the JSON object only (no prose, no code fence).\n\n")


def log(*a):
    with LOCK:
        print(time.strftime("%H:%M:%S"), *a, flush=True)


def load_env(path):
    env = dict(os.environ)
    if path and os.path.exists(path):
        for line in open(path, encoding="utf-8"):
            line = line.strip()
            if line and not line.startswith("#") and "=" in line:
                k, _, v = line.partition("=")
                v = v.strip()
                if len(v) >= 2 and v[0] == v[-1] and v[0] in "\"'":
                    v = v[1:-1]
                env.setdefault(k.strip().removeprefix("export ").strip(), v)
    return env


class RateLimited(Exception):
    pass


class QuotaExhausted(Exception):
    pass


class OpenAIApi:
    def __init__(self, base, key, model, fmt, timeout, thinking=False):
        self.url = base.rstrip("/") + "/chat/completions"
        self.host = urlparse(base).netloc or base
        self.key, self.model, self.fmt, self.timeout, self.thinking = key, model, fmt, timeout, thinking

    def post(self, messages, max_tokens, schema, retry=True):
        """(content, served model, tokens_in, tokens_out). Retries 429 (Retry-After), 5xx and network errors."""
        for attempt in range(8):
            body = {"model": self.model, "messages": messages, "temperature": 0, "max_tokens": max_tokens}
            if not self.thinking:  # reasoning models think by default and can spend all of max_tokens on it
                body["chat_template_kwargs"] = {"enable_thinking": False, "thinking": False}
            if self.fmt == "json_object":
                body["response_format"] = {"type": "json_object"}
            elif self.fmt == "json_schema":
                body["response_format"] = {"type": "json_schema", "json_schema": {"name": "claims", "schema": schema, "strict": False}}
            headers = {"Content-Type": "application/json"}
            if self.key:
                headers["Authorization"] = "Bearer " + self.key
            req = urllib.request.Request(self.url, json.dumps(body).encode(), headers)
            try:
                with urllib.request.urlopen(req, timeout=self.timeout) as r:
                    o = json.loads(r.read())
                msg = o["choices"][0]["message"]
                u = o.get("usage") or {}
                return (msg.get("content") or ""), o.get("model") or self.model, u.get("prompt_tokens"), u.get("completion_tokens")
            except urllib.error.HTTPError as e:
                detail = e.read()[:300].decode("utf-8", "replace")
                if e.code in (400, 422) and attempt < 4 and (self.fmt != "none" and "response_format" in detail or "chat_template_kwargs" in detail):
                    if "chat_template_kwargs" in detail:
                        self.thinking = True  # the server does not take the switch: send nothing
                    else:
                        self.fmt = {"json_schema": "json_object", "json_object": "none"}[self.fmt]
                        log(f"server refused response_format; falling back to {self.fmt}")
                    continue
                if e.code == 429 and not retry:
                    raise RateLimited(e.headers.get("Retry-After"))
                if e.code == 429 or e.code >= 500:
                    wait = float(e.headers.get("Retry-After") or 0) or min(2 ** attempt * 3, 90)
                    log(f"HTTP {e.code}; waiting {wait:.0f}s")
                    time.sleep(wait)
                    continue
                raise SystemExit(f"HTTP {e.code} from {self.host}: {detail}")
            except (urllib.error.URLError, TimeoutError, ConnectionError) as e:
                wait = min(2 ** attempt * 3, 90)
                log(f"network error ({type(e).__name__}); retry in {wait}s")
                time.sleep(wait)
        raise SystemExit(f"{self.host}: gave up after repeated errors")


def flatten(messages):
    """A chat as one prompt, for CLIs that take a single message."""
    sys_ = "\n\n".join(m["content"] for m in messages if m["role"] == "system")
    s = PREAMBLE + "# Instructions\n\n" + sys_ + "\n\n# Conversation so far\n"
    for m in messages:
        if m["role"] != "system":
            s += f"\n## {'Your earlier answer' if m['role'] == 'assistant' else 'Request'}\n\n{m['content']}\n"
    return s + "\n# Answer the last request now: the JSON object only.\n"


CODEX_LIMIT_WORDS = ("usage limit", "rate limit reached", "you've hit your", "quota")


def codex_bin():
    return os.environ.get("CODEX_BIN") or shutil.which("codex") or shutil.which("codex.exe") or "codex"


class CodexApi:
    """One headless Codex turn per request, read-only sandbox, empty folder, the user's config left out."""

    def __init__(self, model, effort="low", timeout=1800):
        self.model, self.effort, self.timeout, self.host, self.fmt = model, effort, timeout, "codex (Codex CLI)", "none"
        self.work = tempfile.mkdtemp(prefix="document2claims-codex-")  # empty: nothing for the agent to look at

    def post(self, messages, max_tokens, schema, retry=True):
        prompt, last = flatten(messages), ""
        for attempt in range(5):
            fd, out = tempfile.mkstemp(prefix="last-", suffix=".txt", dir=self.work)
            os.close(fd)
            try:
                p = subprocess.run([codex_bin(), "exec", "--ephemeral", "--ignore-user-config", "--skip-git-repo-check",
                                    "-s", "read-only", "-C", self.work, "-m", self.model,
                                    "-c", f'model_reasoning_effort="{self.effort}"', "-c", 'approval_policy="never"',
                                    "--json", "-o", out, "-"],
                                   input=prompt, capture_output=True, text=True, encoding="utf-8", errors="replace",
                                   cwd=self.work, timeout=self.timeout)
            except subprocess.TimeoutExpired:
                last = "timeout"
                os.remove(out)
                continue
            usage, text, errs = None, "", []
            for ln in p.stdout.splitlines():
                try:
                    o = json.loads(ln)
                except ValueError:
                    continue
                t = o.get("type")
                if t == "turn.completed":
                    usage = o.get("usage") or {}
                elif t == "item.completed" and (o.get("item") or {}).get("type") == "agent_message":
                    text = o["item"].get("text") or text
                elif t in ("error", "turn.failed"):
                    errs.append(json.dumps(o)[:300])
            try:
                with open(out, encoding="utf-8") as fh:
                    text = fh.read() or text
            except OSError:
                pass
            os.remove(out)
            err = " ".join(errs) + " " + p.stderr[-400:]
            if usage is None and any(w in err.lower() for w in CODEX_LIMIT_WORDS):
                raise QuotaExhausted("codex usage limit: " + err.strip()[:200])
            if usage is not None and text.strip():
                tout = (usage.get("output_tokens") or 0) + (usage.get("reasoning_output_tokens") or 0)
                return text, self.model, usage.get("input_tokens") or 0, tout
            last = (err.strip() or f"exit {p.returncode}")[:200]
            time.sleep(min(2 ** attempt * 5, 120))
        raise SystemExit(f"codex: gave up after repeated errors ({last})")


def parse_json(text):
    t = text.strip()
    m = re.match(r"^```(?:json)?\s*(.*?)\s*```$", t, re.S)
    if m:
        t = m.group(1)
    if not t.startswith("{") and "{" in t:  # leading chatter
        t = t[t.index("{"): t.rindex("}") + 1]
    return json.loads(t)


def est(s):
    return len(s) // 4


def chunk_units(units, budget_chars):
    chunks, cur, n = [], [], 0
    for u in units:
        c = len(json.dumps(u, ensure_ascii=False)) * (3 if u.get("kind") == "table" else 1)  # a table answers with many Results
        if cur and n + c > budget_chars:
            chunks.append(cur)
            cur, n = [], 0
        cur.append(u)
        n += c
    if cur:
        chunks.append(cur)
    return chunks


def ent_lines(ents):
    return "\n".join(f"{e.get('ref')} | {e.get('label')} | {e.get('kind')}" + (f" | {e['sameAsName']}" if e.get("sameAsName") else "")
                     for e in ents if isinstance(e, dict) and isinstance(e.get("ref"), str))


def already_done(d, tag):
    units, ctx, bib = load_inputs(d)
    ents, cunits, files = load_claims(d, tag)
    if not files:
        return False
    errs, _, _ = check(units, ctx, {b["key"] for b in bib}, ents, cunits)
    return not errs


def run_paper(d, api, a, spec, schema):
    t0 = time.time()
    pid = os.path.basename(d)
    units, ctx, bib = load_inputs(d)
    if a.limit_units:
        units = units[:a.limit_units]
    bib_keys = {b["key"] for b in bib}
    ctx_s = json.dumps(ctx, ensure_ascii=False, separators=(",", ":"))
    fixed = est(spec) + est(ctx_s) + 600
    budget_chars = max(4000, (a.chunk_tokens - fixed - 1500) * 4)
    budget_chars = min(budget_chars, max(3000, int(a.max_out * 1.1)))  # the answer is ~3.5x its units: keep it under --max-out
    chunks = chunk_units(units, budget_chars)
    log(f"{pid}: {len(units)} units in {len(chunks)} chunks")
    ents, out_units, usage, served, bad = [], [], [], [api.model], []

    def solve(ch, label, depth=0):
        ids = [u["id"] for u in ch]
        user = ("context.json:\n" + ctx_s + "\n\nEntities declared so far (ref | label | kind | sameAsName); reuse these slugs, declare only NEW entities:\n"
                + (ent_lines(ents) or "(none yet)")
                + "\n\nunits.json (this chunk, in order):\n" + json.dumps({"paper": ctx["paper"]["id"], "units": ch}, ensure_ascii=False, separators=(",", ":"))
                + f"\n\nReturn ONE JSON object {{\"entities\": [...new entities only...], \"units\": [...]}} with exactly these {len(ids)} unit ids in this order: "
                + ", ".join(ids) + ". Output the JSON object only.")
        msgs = [{"role": "system", "content": spec}, {"role": "user", "content": user}]
        res, problems = None, []
        for rnd in range(a.repairs + 1):
            ts = time.time()
            content, served_, tin, tout = api.post(msgs, a.max_tokens, schema)
            served[0] = served_
            sec = time.time() - ts
            problems, res = [], None
            try:
                res = parse_json(content)
                new = res.get("entities", []) if isinstance(res, dict) else []
                cu = res.get("units", []) if isinstance(res, dict) else []
                allents = ents + [e for e in new if isinstance(e, dict)]
                problems, _, _ = check(ch, ctx, bib_keys, allents, cu, strict=a.strict,
                                       new_refs={e.get("ref") for e in new if isinstance(e, dict)} - {e.get("ref") for e in ents})
            except Exception as e:  # noqa: BLE001
                if tout is not None and tout >= a.max_tokens * 0.98:
                    problems = ["your answer was cut at the token limit, so the JSON is incomplete: answer again with fewer claims per unit "
                                "(for tables only the proposed method's rows and the strongest baselines) and no repetition"]
                else:
                    problems = [f"your answer is not valid JSON ({type(e).__name__}: {str(e)[:120]})"]
            usage.append({"chunk": label, "round": rnd, "tokens_in": tin if tin is not None else est(json.dumps(msgs)),
                          "tokens_out": tout if tout is not None else est(content), "seconds": round(sec, 1), "problems": len(problems)})
            log(f"{pid} chunk {label} round {rnd}: {sec:.0f}s, in {tin} out {tout}, {len(problems)} problems")
            if not problems:
                break
            msgs = msgs + [{"role": "assistant", "content": content},
                           {"role": "user", "content": "The answer has these problems:\n" + "\n".join(problems[:40])
                            + "\n\nReturn the complete corrected JSON object for this chunk (same shape, JSON only)."}]
        structural = any(x.startswith(("unit ids differ", "your answer")) for x in problems)
        if problems and len(ch) > 1 and depth < 3 and (structural or len(problems) > 10):
            mid = len(ch) // 2  # too many units for one answer: two smaller requests
            log(f"{pid} chunk {label}: {len(problems)} problems left; splitting {len(ch)} units in two")
            solve(ch[:mid], label + "a", depth + 1)
            solve(ch[mid:], label + "b", depth + 1)
            return
        if isinstance(res, dict):
            seen = {e["ref"] for e in ents}
            for e in res.get("entities", []) or []:
                if isinstance(e, dict) and isinstance(e.get("ref"), str) and e["ref"] not in seen:
                    ents.append(e)
                    seen.add(e["ref"])
            out_units.extend(u for u in res.get("units", []) or [] if isinstance(u, dict))
        bad.extend(problems)

    for ci, ch in enumerate(chunks, 1):
        solve(ch, f"{ci}/{len(chunks)}")
    sfx = f".{a.tag}" if a.tag else ""
    n_bad = n_unused = 0
    if a.strict:  # what the repair rounds did not fix is dropped: no incomplete Result, no ungrounded number
        write_json(os.path.join(d, f"claims{sfx}.raw.json"), {"entities": ents, "units": out_units})
        ents, out_units, n_bad, n_unused = strip_bad_results(units, ents, out_units, ctx["paper"]["ref"], bib_keys,
                                                             {x["ref"] for x in ctx["authors"]})
    write_json(os.path.join(d, f"claims{sfx}.json"), {"entities": ents, "units": out_units})
    errs, _, ncl = check(units, ctx, bib_keys, ents, out_units)
    wall = time.time() - t0
    now = datetime.datetime.now(datetime.timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ")
    write_json(os.path.join(d, f"meta{sfx}.json"), {"model": served[0], "requested_model": api.model, "endpoint": api.host,
                                                    "extracted_at": now, "spec": "document2claims spec v1", "method": "extract_api.py"})
    tin, tout = sum(u["tokens_in"] for u in usage), sum(u["tokens_out"] for u in usage)
    write_json(os.path.join(d, f"usage{sfx}.json"), {
        "paper": pid, "model": served[0], "endpoint": api.host, "units": len(units), "chunks": len(chunks),
        "tokens_in": tin, "tokens_out": tout, "requests": len(usage), "wall_seconds": round(wall, 1), "valid": not errs,
        "problems_left": errs[:20], "strict": a.strict, "results_dropped": n_bad, "entities_dropped": n_unused,
        "latency": usage}, indent=1)
    log(f"{pid}: {'OK' if not errs else str(len(errs)) + ' problems left'}; dropped {n_bad} results {n_unused} entities; "
        f"{len(out_units)} units, {ncl} claims, {len(ents)} entities, {tin} in / {tout} out tokens, {wall:.0f}s")
    return not errs


def bench(d, api, a, spec, schema):
    """Aggregate throughput: N concurrent requests on the paper's first chunks, answers capped at 400 tokens."""
    units, ctx, _ = load_inputs(d)
    ctx_s = json.dumps(ctx, ensure_ascii=False, separators=(",", ":"))
    chunks = chunk_units(units, max(3000, int(a.max_out * 1.1)))
    rows = []
    for w in (1, 4, 8, 16):
        def one(i):
            ch = chunks[i % len(chunks)]
            user = ("context.json:\n" + ctx_s + "\n\nunits.json (this chunk, in order):\n"
                    + json.dumps({"paper": ctx["paper"]["id"], "units": ch}, ensure_ascii=False, separators=(",", ":"))
                    + "\n\nReturn the JSON object for these units.")
            ts = time.time()
            try:
                content, _, tin, tout = api.post([{"role": "system", "content": spec}, {"role": "user", "content": user}], 400, schema, retry=False)
                return ("ok", time.time() - ts, tin or 0, tout if tout is not None else est(content))
            except RateLimited:
                return ("429", time.time() - ts, 0, 0)
        t0 = time.time()
        with ThreadPoolExecutor(max_workers=w) as ex:
            rs = list(ex.map(one, range(w)))
        wall = time.time() - t0
        ok = [r for r in rs if r[0] == "ok"]
        tout = sum(r[3] for r in ok)
        mean_lat = sum(r[1] for r in ok) / max(1, len(ok))
        row = {"requests": w, "ok": len(ok), "rate_limited": len(rs) - len(ok), "wall_s": round(wall, 1), "tokens_out": tout,
               "agg_tok_per_s": round(tout / wall, 1) if wall else 0,
               "per_stream_tok_per_s": round(tout / max(1, len(ok)) / mean_lat, 1) if ok and mean_lat else 0,
               "mean_latency_s": round(mean_lat, 1)}
        rows.append(row)
        log("bench", json.dumps(row))
        if row["rate_limited"]:
            log(f"429 at {w} concurrent requests: stopping")
            break
    write_json(os.path.join(d, f"bench.{re.sub(r'[^A-Za-z0-9]+', '-', api.model)}.json"), {"model": api.model, "endpoint": api.host, "rows": rows}, indent=1)


def main():
    ap = argparse.ArgumentParser(description=__doc__.split("\n")[0])
    ap.add_argument("papers", nargs="+", help="prepared paper folders")
    ap.add_argument("--backend", default="openai", choices=["openai", "codex"])
    ap.add_argument("--model", default="")
    ap.add_argument("--papers", dest="workers", type=int, default=4, help="papers in parallel = requests in flight")
    ap.add_argument("--env-file", default=".env")
    ap.add_argument("--max-out", type=int, default=6000, help="expected answer tokens per chunk; sets the chunk size")
    ap.add_argument("--chunk-tokens", type=int, default=0, help="prompt budget (spec + context + entities + units); default max(24000, 3 x --max-out)")
    ap.add_argument("--max-tokens", type=int, default=0, help="max_tokens per request; default 1.5 x --max-out")
    ap.add_argument("--repairs", type=int, default=2)
    ap.add_argument("--strict", action=argparse.BooleanOptionalAction, default=True,
                    help="strict rules in the repair rounds, then drop what is still wrong (--no-strict: keep it, plain check only)")
    ap.add_argument("--format", default="json_object", choices=["json_object", "json_schema", "none"])
    ap.add_argument("--timeout", type=int, default=1800, help="per request, seconds")
    ap.add_argument("--thinking", action="store_true", help="let reasoning models think (off by default)")
    ap.add_argument("--effort", default="low", help="codex: model_reasoning_effort")
    ap.add_argument("--tag", default="", help="write claims.<tag>.json, meta.<tag>.json, usage.<tag>.json (keeps a reference extraction safe)")
    ap.add_argument("--limit-units", type=int, default=0, help="only the first N units (tests)")
    ap.add_argument("--redo", action="store_true", help="extract again even when the claims file already validates")
    ap.add_argument("--bench", action="store_true")
    a = ap.parse_args()
    a.chunk_tokens = a.chunk_tokens or max(24000, 3 * a.max_out)
    a.max_tokens = a.max_tokens or int(1.5 * a.max_out)
    dirs = [paper_dir(x) for x in a.papers]
    env = load_env(a.env_file)
    model = a.model or env.get("CLAIMS_MODEL", "")
    if not model:
        raise SystemExit("no model: pass --model or set CLAIMS_MODEL")
    if a.backend == "openai":
        if not env.get("CLAIMS_API_BASE"):
            raise SystemExit(f"missing CLAIMS_API_BASE: set it in the environment or in {a.env_file}")
        api = OpenAIApi(env["CLAIMS_API_BASE"], env.get("CLAIMS_API_KEY", ""), model, a.format, a.timeout, a.thinking)
    else:
        api = CodexApi(model, a.effort, a.timeout)
    spec = open(SPEC, encoding="utf-8").read() + "\n\n## Answer format\nAnswer with the JSON object only: no prose, no code fence.\n"
    schema = read_json(SCHEMA)
    log(f"model {model} via {api.host}, {a.workers} papers in parallel, {len(dirs)} papers, max-out {a.max_out}")
    if a.bench:
        return bench(dirs[0], api, a, spec, schema)
    todo = [d for d in dirs if a.redo or a.bench or not already_done(d, a.tag)]
    if len(todo) < len(dirs):
        log(f"{len(dirs) - len(todo)} papers already have valid claims{f'.{a.tag}' if a.tag else ''}.json: skipped (--redo to extract again)")
    state = {"stop": ""}

    def work(d):
        if state["stop"] or os.path.exists("STOP"):
            return None
        try:
            return run_paper(d, api, a, spec, schema)
        except QuotaExhausted as e:
            state["stop"] = str(e)
            log(f"stopping: {e}")
            return None

    with ThreadPoolExecutor(max_workers=max(1, a.workers)) as ex:
        ok = list(ex.map(work, todo))
    done = [x for x in ok if x is not None]
    log(f"done: {sum(done)} valid, {len(done) - sum(done)} not valid, {len(ok) - len(done)} not started")
    sys.exit(0 if all(done) and len(done) == len(ok) else 1)


if __name__ == "__main__":
    main()
