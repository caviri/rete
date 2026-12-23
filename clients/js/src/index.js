// rete-graph: query local and remote `.rete` graph files with SPARQL.
// A thin idiomatic wrapper over the repo's wasm engine (crates/rete-wasm) —
// the same engine behind the CLI, the Python client, and the playground.
// Mirrors the Python client's surface: Term parsing, clean IRIs (never
// `<token>` syntax), and the same open()/build() entry points.
import { localSession, workerSession, WorkerLoadError } from "./local.js";
import initWasm from "../vendor/pkg/rete_wasm.js";
// A namespace import, for the two 0.8 scan exports: a named import of an export
// an older vendored engine lacks would fail the whole module at load.
import * as wasmEngine from "../vendor/pkg/rete_wasm.js";

// The engine the wrapper calls: the bundled single-threaded one, or — after
// `init({ threads })` found a cross-origin-isolated worker and the threaded build —
// the threaded module. One binding, swapped once, before any graph exists.
let engine = wasmEngine;
let engineStatus = { engine: "default", threads: 1, reason: "threads were not requested" };

/**
 * Quads pulled per wasm call by the streaming dump (`dump`, `nquads`).
 *
 * A wasm→JS call costs far more than decoding a triple does, so pulling one
 * quad per call would make the boundary the bottleneck; pulling the whole graph
 * would rebuild the very array these methods exist to avoid. 10 000 amortizes
 * the crossing to nothing while bounding the transient buffer at roughly
 * 10 000 × ~120 B ≈ 1.2 MB — flat no matter how many quads follow.
 */
const DUMP_BATCH = 10_000;

const XSD = "http://www.w3.org/2001/XMLSchema#";
const INT_TYPES = new Set(
  [
    "integer", "long", "int", "short", "byte",
    "nonNegativeInteger", "nonPositiveInteger", "negativeInteger",
    "positiveInteger", "unsignedLong", "unsignedInt", "unsignedShort",
    "unsignedByte",
  ].map((t) => XSD + t),
);
const FLOAT_TYPES = new Set(["decimal", "double", "float"].map((t) => XSD + t));

/** One RDF term from a query solution. */
export class Term {
  /** @param {string} kind @param {string} value */
  constructor(kind, value, datatype = null, lang = null) {
    this.kind = kind; // "iri" | "literal" | "bnode" | "triple"
    this.value = value;
    this.datatype = datatype;
    this.lang = lang;
  }

  /** Parse an N-Triples-style term token as emitted by the engine. */
  static parse(token) {
    if (token.startsWith("<<")) return new Term("triple", token);
    if (token.startsWith("<") && token.endsWith(">"))
      return new Term("iri", token.slice(1, -1));
    if (token.startsWith("_:")) return new Term("bnode", token);
    if (token.startsWith('"')) return parseLiteral(token);
    return new Term("literal", token);
  }

  /** The closest JS value: number/boolean/BigInt for common XSD types. */
  toJS() {
    if (this.kind === "literal" && this.datatype) {
      if (INT_TYPES.has(this.datatype)) {
        const n = Number(this.value);
        return Number.isSafeInteger(n) ? n : BigInt(this.value);
      }
      if (FLOAT_TYPES.has(this.datatype)) return Number(this.value);
      if (this.datatype === XSD + "boolean") return this.value === "true";
    }
    return this.value;
  }

  /** The term back in N-Triples surface form. */
  get n3() {
    if (this.kind === "iri") return `<${this.value}>`;
    if (this.kind === "bnode" || this.kind === "triple") return this.value;
    const body = this.value
      .replaceAll("\\", "\\\\")
      .replaceAll('"', '\\"')
      .replaceAll("\n", "\\n")
      .replaceAll("\r", "\\r");
    if (this.lang) return `"${body}"@${this.lang}`;
    if (this.datatype) return `"${body}"^^<${this.datatype}>`;
    return `"${body}"`;
  }

  toString() {
    return this.value;
  }
}

function unescapeNt(s) {
  if (!s.includes("\\")) return s;
  const simple = { t: "\t", b: "\b", n: "\n", r: "\r", f: "\f", '"': '"', "'": "'", "\\": "\\" };
  let out = "";
  for (let i = 0; i < s.length; ) {
    const c = s[i];
    if (c !== "\\" || i + 1 >= s.length) {
      out += c;
      i += 1;
      continue;
    }
    const e = s[i + 1];
    if (e in simple) {
      out += simple[e];
      i += 2;
    } else if (e === "u" && i + 6 <= s.length) {
      out += String.fromCharCode(parseInt(s.slice(i + 2, i + 6), 16));
      i += 6;
    } else if (e === "U" && i + 10 <= s.length) {
      out += String.fromCodePoint(parseInt(s.slice(i + 2, i + 10), 16));
      i += 10;
    } else {
      out += c;
      i += 1;
    }
  }
  return out;
}

function parseLiteral(token) {
  let i = 1;
  while (i < token.length) {
    if (token[i] === "\\") {
      i += 2;
      continue;
    }
    if (token[i] === '"') break;
    i += 1;
  }
  const lex = unescapeNt(token.slice(1, i));
  const rest = token.slice(i + 1);
  if (rest.startsWith("@")) return new Term("literal", lex, null, rest.slice(1));
  if (rest.startsWith("^^<") && rest.endsWith(">"))
    return new Term("literal", lex, rest.slice(3, -1));
  return new Term("literal", lex);
}

const cleanIri = (token) => Term.parse(token).value;

/**
 * A dump filter value → the N-Triples term token the engine's dictionary stores.
 *
 * Accepts a {@link Term}, an already-canonical token (`<iri>`, `'"x"@en'`,
 * `_:b`), or — this client's normal currency — a clean IRI string, which gets
 * its angle brackets here. `undefined`/`null` mean unbound; the engine spells
 * that `""`, so a caller never needs a separate sentinel.
 */
function term(value, what) {
  if (value === undefined || value === null) return "";
  if (value instanceof Term) return value.n3;
  if (typeof value !== "string")
    throw new TypeError(`the \`${what}\` option takes an IRI string, a Term, null, or undefined`);
  if (value.startsWith("<") || value.startsWith('"') || value.startsWith("_:")) return value;
  return `<${value}>`;
}

// ---------------------------------------------------------------------------
// wasm initialization: lazy, once. The single-file script-tag bundle embeds
// the wasm bytes and hands them over via __setWasmSource; the ESM build loads
// the sibling rete_wasm_bg.wasm (fetch in browsers, readFile in Node).
let embeddedWasm = null;
let ready = null;

/** @internal — used by the script-tag bundle entry. */
export function __setWasmSource(bytes) {
  embeddedWasm = bytes;
}

/**
 * Initialize the WebAssembly engine (open()/build() call this for you).
 *
 * `init(source)` as before; `init(options)` or `init(source, options)` with
 * `{ threads, threadsEngine }` asks for the multi-threaded engine. It is used only
 * where it can work, and otherwise the bundled single-threaded engine runs and
 * `engineInfo().reason` says why: in a browser Worker (the pool blocks, which the
 * main thread may not), on a cross-origin-isolated page, with `SharedArrayBuffer`,
 * and with the threaded module reachable at `threadsEngine` (a URL of
 * `rete_wasm_threads.js`, default the file next to this one). Node is not supported.
 */
export function init(source = null, options = null) {
  if (source && typeof source === "object" && Object.getPrototypeOf(source) === Object.prototype) {
    options = source;
    source = null;
  }
  ready ??= (async () => {
    const node = typeof process !== "undefined" && !!process.versions?.node;
    // The engine draws blank-node labels (and SPARQL RAND/UUID) from
    // `globalThis.crypto.getRandomValues`. Node 19+ has it; Node 18 — still in
    // `engines` — only behind a flag, and without it any Turtle build with a
    // blank node panicked ("could not initialize thread_rng"). Node's own
    // WebCrypto is the same source, so install it where it is missing.
    if (node && typeof globalThis.crypto?.getRandomValues !== "function") {
      const { webcrypto } = await import("node:crypto");
      Object.defineProperty(globalThis, "crypto", { value: webcrypto, configurable: true });
    }
    const wanted = options?.threads;
    if (wanted !== undefined && wanted !== null && wanted !== false) {
      const reason = threadsUnavailable(node);
      if (reason) {
        engineStatus = { engine: "default", threads: 1, reason };
      } else {
        try {
          const url = new URL(options.threadsEngine ?? "./rete_wasm_threads.js", import.meta.url);
          const mod = await import(/* @vite-ignore */ url.href);
          await mod.default({ module_or_path: new URL(options.threadsWasm ?? "./rete_wasm_threads_bg.wasm", url).href });
          const cores = (typeof navigator !== "undefined" && navigator.hardwareConcurrency) || 2;
          const n = wanted === true || wanted === "auto" ? Math.min(cores, THREADS_AUTO_MAX) : Math.max(1, Math.floor(+wanted) || 1);
          if (n > 1) {
            await mod.initThreadPool(n);
            mod.set_query_threads(n);
          }
          engine = mod;
          engineStatus = { engine: "threads", threads: n, reason: n > 1 ? "running on a pool of " + n + " workers" : "a pool of one" };
          return;
        } catch (e) {
          engine = wasmEngine;
          engineStatus = { engine: "default", threads: 1, reason: "the threaded engine did not start (" + (e?.message ?? e) + ")" };
        }
      }
    }
    const src = source ?? embeddedWasm;
    if (src) {
      await initWasm({ module_or_path: src });
    } else if (node) {
      const { readFile } = await import("node:fs/promises");
      const bytes = await readFile(new URL("./rete_wasm_bg.wasm", import.meta.url));
      await initWasm({ module_or_path: bytes });
    } else {
      await initWasm(); // browser: fetch the sibling .wasm
    }
  })();
  return ready;
}

/** The auto thread count never goes above this (docs/parallel-browser.md says why). */
const THREADS_AUTO_MAX = 2;

// Why the threaded engine cannot run here, or "" when it can.
function threadsUnavailable(node) {
  if (node) return "the threaded engine is browser-only (Node is not supported)";
  const inWorker = typeof WorkerGlobalScope !== "undefined" && globalThis instanceof WorkerGlobalScope;
  if (!inWorker) return "the threaded engine needs a Web Worker (the main thread may not block); call init from a worker";
  if (!globalThis.crossOriginIsolated) return "the page is not cross-origin isolated (send COOP same-origin and COEP require-corp or credentialless)";
  if (typeof SharedArrayBuffer === "undefined") return "SharedArrayBuffer is not available";
  return "";
}

/**
 * Which engine runs: `{ engine: "default" | "threads", threads, reason }`.
 * Meaningful after `init()`.
 */
export function engineInfo() {
  return { ...engineStatus };
}

// ---------------------------------------------------------------------------

/** A `.rete` graph opened for querying (bytes, or a URL over HTTP Range). */
/**
 * A SELECT answered to dictionary ids ({@link Graph#queryRows}). Decodes a
 * window of rows at a time; keep it as long as you page, then `free()` it (or
 * let it be collected).
 */
const termRow = (row) => Object.fromEntries(Object.entries(row).map(([k, v]) => [k, Term.parse(v)]));

/** The id a null cell holds under `nulls: "keep"`. */
export const NO_NODE = 0xffffffff;

const asList = (v) => (v == null ? undefined : Array.isArray(v) ? v : [v]);

/**
 * A query stopped because it ran past one of its limits (`limits` option). The
 * message is the engine's own, the one `rete sparql` prints. `budget` is the
 * option to raise (`"maxRowsHeld"`, `"maxFetchBytes"`, `"timeoutMs"` or
 * `"maxResultRows"`), `limit` what it was set to and `reached` the amount when
 * it was noticed (milliseconds for `timeoutMs`), which can overshoot by one batch.
 * No part of the answer is returned.
 */
export class BudgetExceededError extends Error {
  constructor(message, { budget, limit, reached } = {}) {
    super(message);
    this.name = "BudgetExceededError";
    this.budget = budget;
    this.limit = limit;
    this.reached = reached;
  }
}

const LIMIT_KEYS = ["maxRowsHeld", "maxFetchBytes", "timeoutMs", "maxResultRows"];

/** The `limits` option as the JSON the engine reads (`undefined` for none). */
function limitsJson(limits) {
  if (limits == null) return undefined;
  if (typeof limits !== "object" || Array.isArray(limits)) throw new TypeError("limits must be an object");
  const bad = Object.keys(limits).filter((k) => !LIMIT_KEYS.includes(k));
  if (bad.length) throw new TypeError(`unknown limit ${bad.join(", ")}; the limits are ${LIMIT_KEYS.join(", ")}`);
  const set = Object.fromEntries(Object.entries(limits).filter(([, v]) => v != null));
  for (const [k, v] of Object.entries(set)) {
    if (typeof v !== "number" || !(v >= 0)) throw new TypeError(`limit ${k} must be a non-negative number`);
  }
  return Object.keys(set).length ? JSON.stringify(set) : undefined;
}

/** Run `fn`; the engine's budget error becomes a {@link BudgetExceededError}. */
function guarded(fn) {
  try {
    return fn();
  } catch (e) {
    if (e && e.name === "BudgetExceededError" && !(e instanceof BudgetExceededError)) {
      throw new BudgetExceededError(e.message, e);
    }
    throw e;
  }
}

/** The JSON options object the engine reads, from the camelCase ones. */
function edgeOptions({ predicate, graph, unionDefault, withPredicate, ids, direction, simple, vars, nulls, reason, limits }) {
  const lim = limitsJson(limits);
  if (ids !== undefined && ids !== "dense" && ids !== "dictionary") {
    throw new Error(`ids must be "dense" or "dictionary", not ${JSON.stringify(ids)}`);
  }
  return JSON.stringify({
    predicates: asList(predicate),
    graph: asList(graph),
    union: !!unionDefault,
    withPredicate: !!withPredicate,
    ids,
    direction,
    simple: !!simple,
    vars: asList(vars),
    nulls,
    reason: !!reason,
    limits: lim ? JSON.parse(lim) : undefined,
  });
}

function csrObject(h, ids, fetched) {
  return {
    indptr: h.indptr(),
    indices: h.indices(),
    nodes: ids === "dense" ? h.nodes() : undefined,
    nodeCount: h.node_count(),
    rowsInIndexOrder: h.rows_in_index_order(),
    ids,
    ...JSON.parse(h.meta()),
    fetched,
    transpose() {
      return csrObject(h.transpose(), ids, { bytes: 0, requests: 0 });
    },
  };
}

export class ResultRows {
  #h;
  #vars;
  #warnings = [];

  constructor(handle) {
    this.#h = handle;
    this.#vars = JSON.parse(handle.vars());
  }

  /**
   * Diagnostics of the query, as `Graph#lastWarnings()` reports them (the
   * SPARQL type errors a FILTER silently turned into `false`, a hint for an
   * empty result). Filled by the first `page()` call.
   */
  lastWarnings() {
    return this.#warnings.map((w) => ({ ...w }));
  }

  /** The projected variables (for `SELECT *`, those some row binds, by name). */
  get vars() {
    return [...this.#vars];
  }

  /** The exact number of rows. */
  get length() {
    return this.#h.len();
  }

  /**
   * Rows `offset .. offset + limit` (cut at the end) as `{var: Term}`, in the
   * order `query()` returns them; an unbound variable is missing from its row.
   * One call is one batch of dictionary reads for exactly these rows.
   */
  page(offset = 0, limit = 100) {
    const env = JSON.parse(this.#h.page(offset, limit));
    this.#warnings = env.warnings ?? [];
    return env.rows.map(termRow);
  }

  /** Every row (decodes them all, like `query()`). */
  all() {
    return this.page(0, this.length);
  }

  /** Release the engine's copy of the rows. */
  free() {
    this.#h.free();
  }

  [Symbol.dispose]() {
    this.free();
  }
}

function decodeQuery(env) {
  switch (env.kind) {
    case "select":
      return env.rows.map((row) =>
        Object.fromEntries(Object.entries(row).map(([k, v]) => [k, Term.parse(v)])),
      );
    case "ask":
      return env.boolean;
    case "construct":
      return env.triples.map((t) => t.map((tok) => Term.parse(tok)));
    default:
      throw new Error(`unexpected result kind: ${env.kind}`);
  }
}

// Only this module can access the underlying WASM handle.
const EDIT_HANDLE = Symbol("editHandle");
const ADD_TO_FEDERATION = Symbol("addToFederation");

export class Graph {
  #g;
  #remote;
  #warnings = [];

  [EDIT_HANDLE]() { return this.#g; }

  [ADD_TO_FEDERATION](set, name) {
    if (this.#remote) set.add_remote(this.#g, name);
    else set.add_graph(this.#g, name);
  }

  constructor(inner, source, remote) {
    this.#g = inner;
    this.source = source;
    this.#remote = remote;
  }

  /**
   * The engine's raw JSON result envelope. Carries a `warnings` array when the
   * query raised type errors (see {@link Graph#lastWarnings}).
   */
  queryRaw(query, { reason = false, unionDefault = false, partition, limits } = {}) {
    this.#warnings = [];
    if (partition && unionDefault) {
      throw new Error("unionDefault cannot be combined with partition");
    }
    const lim = limitsJson(limits);
    const s = guarded(() =>
      partition
        ? this.#g.query_partition(query, "json", reason, partition.var, partition.keys, lim)
        : lim !== undefined
          ? this.#g.query_opts(query, "json", reason, unionDefault, lim)
          : unionDefault
            ? this.#g.query_opts(query, "json", reason, true)
            : reason
              ? this.#g.query_reasoned(query, "json")
              : this.#g.query(query, "json"),
    );
    const env = JSON.parse(s);
    this.#warnings = env.warnings ?? [];
    return env;
  }

  /**
   * Run a SELECT to a **result handle** ({@link ResultRows}): the rows stay
   * dictionary ids inside the engine, `rows.length` is the exact row count, and
   * `rows.page(offset, limit)` decodes one window on demand, as one batch of
   * dictionary reads. `query()` decodes every term of every row first, so a
   * page of 25 rows of a 650,000-row result costs the whole result on a remote
   * file (181 MB of dictionary on the nanopub dump, 0.2 MB through a handle).
   * `reason` and `unionDefault` are as in `query()`. Throws for ASK, CONSTRUCT
   * and DESCRIBE.
   *
   * `onRows` sees the rows while the query runs: `onRows({vars, rows, total})`
   * gets the first `rows` (default 100) decoded as they surface, `{var: Term}`
   * like `page()`, in batches (every `every` ms at most, default 250, or when
   * the batch doubles), then calls with `rows: []` and the growing `total`
   * (rows surfaced so far). They are the result's first rows, in order. A
   * query with an aggregate or ORDER BY has no row before its end and never
   * calls it. Decoding a row reads its terms, so keep `rows` to what is shown.
   * `onRows` runs inside the query: it must not call back into this graph.
   */
  queryRows(query, { reason = false, unionDefault = false, onRows, rows = 100, every = 250, limits } = {}) {
    this.#warnings = [];
    const lim = limitsJson(limits);
    if (typeof this.#g.query_rows !== "function")
      throw new Error("this engine build has no result handles (query_rows); update the wasm");
    if (onRows && typeof this.#g.query_rows_stream === "function") {
      const cb = (json) => {
        const env = JSON.parse(json);
        onRows({ vars: env.vars ?? [], rows: (env.rows ?? []).map(termRow), total: env.total ?? 0 });
      };
      return new ResultRows(
        guarded(() => this.#g.query_rows_stream(query, reason, unionDefault, cb, Math.max(0, rows | 0), Math.max(0, +every || 0), lim)),
      );
    }
    return new ResultRows(guarded(() => this.#g.query_rows(query, reason, unionDefault, lim)));
  }

  // --- the graph as integers ---------------------------------------------
  //
  // Every array is a fresh Uint32Array, a copy out of wasm memory: it stays
  // valid when the module's memory grows, and can be posted to a Worker
  // (transfer `array.buffer` to move it without a copy).

  /** How many nodes the file numbers: its own node ids are `0..nodeCount`. */
  get nodeCount() {
    return this.#g.node_count();
  }

  #edgeCall(fn) {
    const before = this.#remote ? this.stats() : null;
    const out = guarded(fn);
    const after = this.#remote ? this.stats() : null;
    const fetched = before
      ? { bytes: after.bytes - before.bytes, requests: after.requests - before.requests }
      : { bytes: 0, requests: 0 };
    return [out, fetched];
  }

  /**
   * The edges as integer arrays, with no term decoded: every triple of the
   * graph whose object is a node (IRI, blank node or quoted triple, not a
   * literal). `predicate`: an IRI or an array of them; `graph`: a named graph
   * IRI or an array (merged); `unionDefault`: the default graph merged with
   * every named graph, as in `query()`; `withPredicate`: add `pred`;
   * `ids`: `"dense"` (default; nodes `0..n`, `nodes[i]` is the file id of dense
   * id `i`) or `"dictionary"` (the file's own ids, `0..nodeCount`).
   *
   * Returns `{src, dst, pred, nodes, length, nodeCount, ids, missingPredicates,
   * sortedBySource, fetched}`. `limits` (as in `query()`) stops a read that runs
   * past a budget with a {@link BudgetExceededError}; `edgeChunks` bounds memory
   * instead, one chunk at a time.
   */
  edges({ predicate, graph, unionDefault = false, withPredicate = false, ids = "dense", limits } = {}) {
    const [h, fetched] = this.#edgeCall(() =>
      this.#g.edges(edgeOptions({ predicate, graph, unionDefault, withPredicate, ids, limits })),
    );
    try {
      return {
        src: h.src(),
        dst: h.dst(),
        pred: withPredicate ? h.pred() : undefined,
        nodes: ids === "dense" ? h.nodes() : undefined,
        length: h.len(),
        nodeCount: h.node_count(),
        ids,
        ...JSON.parse(h.meta()),
        fetched,
      };
    } finally {
      h.free();
    }
  }

  /**
   * The same edges in chunks, for a graph that should not be held whole: an
   * iterable of `{src, dst, pred}` (arrays of at least `chunkEdges` edges, the
   * last shorter). `nodes` (dense) and `nodeCount` are known from the start;
   * dense numbering reads the index twice. Call `free()` when done early.
   */
  edgeChunks(chunkEdges = 1 << 20, { predicate, graph, unionDefault = false, withPredicate = false, ids = "dense", limits } = {}) {
    const stream = guarded(() => this.#g.edge_chunks(edgeOptions({ predicate, graph, unionDefault, withPredicate, ids, limits })));
    const self = this;
    let released = false;
    const release = () => {
      if (!released) {
        released = true;
        stream.free();
      }
    };
    return {
      nodes: ids === "dense" ? stream.nodes() : undefined,
      nodeCount: stream.node_count(),
      ids,
      ...JSON.parse(stream.meta()),
      free: release,
      *[Symbol.iterator]() {
        try {
          for (;;) {
            const c = self.#edgeCall(() => stream.next_chunk(chunkEdges))[0];
            if (!c) return;
            try {
              yield { src: c.src(), dst: c.dst(), pred: withPredicate ? c.pred() : undefined };
            } finally {
              c.free();
            }
          }
        } finally {
          release();
        }
      },
    };
  }

  /**
   * The graph as a CSR: `indptr` (`nodeCount + 1` offsets) and `indices`, built
   * from the sorted index without a comparison sort when it gives the rows in
   * order (`rowsInIndexOrder`). `direction`: `"out"` (a row per source) or
   * `"in"`; `simple` sorts each row and drops repeats; `transpose()` gives the
   * other direction from memory. Other options as `edges()`.
   */
  csr({ predicate, graph, unionDefault = false, ids = "dense", direction = "out", simple = false, limits } = {}) {
    const [h, fetched] = this.#edgeCall(() =>
      this.#g.csr(edgeOptions({ predicate, graph, unionDefault, ids, direction, simple, limits })),
    );
    return csrObject(h, ids, fetched);
  }

  /**
   * The columns of a SELECT as node-id arrays, with no term decoded:
   * `{vars, columns, nodes, nodeCount, queryRows, nulls}`; `columns[i]` is the
   * variable `vars[i]`. A cell that is not a stored node (unbound, a literal, a
   * BIND value, a term used only as a predicate) throws naming the row and the
   * variable (`nulls: "error"`, default), is `NO_NODE` (`"keep"`), or drops the
   * row (`"drop"`).
   */
  queryEdges(query, { vars, nulls = "error", ids = "dense", reason = false, unionDefault = false, limits } = {}) {
    const [h, fetched] = this.#edgeCall(() =>
      this.#g.query_edges(query, edgeOptions({ vars, nulls, ids, reason, unionDefault, limits })),
    );
    try {
      const names = JSON.parse(h.vars());
      return {
        vars: names,
        columns: names.map((_, i) => h.column(i)),
        nodes: ids === "dense" ? h.nodes() : undefined,
        nodeCount: h.node_count(),
        queryRows: h.query_rows(),
        nulls: h.nulls(),
        ids,
        fetched,
      };
    } finally {
      h.free();
    }
  }

  /**
   * The terms (N-Triples tokens) of these node ids, in order, `null` for an id
   * the file does not have. Only the dictionary chunks they fall in are read.
   * With `nodes` (the `nodes` array of a dense result) the ids are dense ids.
   */
  nodeTerms(ids, { nodes, limits } = {}) {
    let file = ids instanceof Uint32Array ? ids : Uint32Array.from(ids);
    if (nodes) file = file.map((i) => nodes[i]);
    const lim = limitsJson(limits);
    return JSON.parse(guarded(() => this.#g.node_terms(file, lim)));
  }

  /** The predicate tokens of these predicate ids (1-based, the `pred` column). */
  predicateTerms(ids) {
    return JSON.parse(this.#g.predicate_terms(ids instanceof Uint32Array ? ids : Uint32Array.from(ids)));
  }

  /**
   * Plan running `query` as chunks split by the values of `variable` (`?w`
   * or `w`) — so a long extraction can go in short pieces, each retried or
   * resumed on its own. Throws, saying why, when the chunks' answers together
   * would not be the query's: ORDER BY, an aggregate not grouped by the
   * variable, a variable some row leaves unbound, ASK, DESCRIBE.
   *
   * `{var, form, keys_query, keys_from_where, offset, limit, dedupe}`: run
   * `keys_query` for the values, then each chunk of them with
   * `queryRaw(query, {partition: {var, keys}})`. The chunks' rows in key
   * order, deduplicated when `dedupe`, then sliced by `offset` / `limit`, are
   * the query's rows.
   */
  partitionPlan(query, variable) {
    return JSON.parse(this.#g.partition_plan(query, variable));
  }

  /**
   * Diagnostics from the most recent `query()` / `queryRaw()` on this graph:
   * the SPARQL type errors a FILTER silently turned into `false` (CONTAINS on
   * an IRI, STRSTARTS on a number, a language-tag mismatch, an invalid regex,
   * …), each `{severity, function, argument, argKind, count, sample, hint,
   * message}`, plus an optional case-sensitivity hint (`severity: "hint"`) for
   * an empty result. Empty when there is nothing to report. Results themselves
   * are never changed.
   */
  lastWarnings() {
    return this.#warnings.map((w) => ({ ...w }));
  }

  /**
   * Run a SPARQL query: SELECT → array of `{var: Term}` rows, ASK → boolean,
   * CONSTRUCT/DESCRIBE → array of `[s, p, o]` Term triples.
   * `reason: true` turns on OWL 2 QL entailment by query rewriting.
   */
  query(query, opts = {}) {
    const env = this.queryRaw(query, opts);
    return decodeQuery(env);
  }

  /**
   * The SPARQL a GQL (ISO/IEC 39075) read query translates to. Bare names
   * resolve against this file: a label (`:Person`) to one of its classes, an
   * edge label or a property (`:knows`, `.name`) to one of its predicates, by
   * local name; an IRI in backticks is used as written. Throws on a name the
   * file does not have, or GQL that is not supported.
   */
  gqlToSparql(query) {
    if (typeof this.#g.gql_to_sparql !== "function")
      throw new Error("this engine build has no GQL (gql_to_sparql); update the wasm");
    return this.#g.gql_to_sparql(query);
  }

  /**
   * Run a GQL read query (`MATCH … RETURN …`): {@link Graph#gqlToSparql}, then
   * {@link Graph#query}, so the rows are the same `{column: Term}` objects. A
   * missing property is absent from its row.
   */
  gql(query, opts = {}) {
    return this.query(this.gqlToSparql(query), opts);
  }

  /** {@link Graph#gql} to a result handle, like {@link Graph#queryRows}. */
  gqlRows(query, opts = {}) {
    return this.queryRows(this.gqlToSparql(query), opts);
  }

  /** Label prefix search: `[{label, subject}]` with clean IRIs. */
  prefixSearch(prefix, limit = 20) {
    return JSON.parse(this.#g.prefix_search(prefix, limit)).map(({ label, subject }) => ({
      label,
      subject: cleanIri(subject),
    }));
  }

  /** Full-text search over the file's TEXT_INDEX; returns subject IRIs. */
  textSearch(words, { contains = null, limit = 100 } = {}) {
    const list = typeof words === "string" ? words.split(/\s+/).filter(Boolean) : words;
    return JSON.parse(this.#g.text_search(list, contains ?? undefined, limit)).map((h) =>
      cleanIri(h.subject),
    );
  }

  /** Class/predicate profile: `{classes: [[iri, n]], relations: [[s,p,o,n]]}`. */
  schema() {
    const env = JSON.parse(this.#g.schema());
    return {
      classes: env.classes.map(([c, n]) => [cleanIri(c), n]),
      relations: env.relations.map(([s, p, o, n]) => [cleanIri(s), cleanIri(p), cleanIri(o), n]),
    };
  }

  info() {
    return JSON.parse(this.#g.info?.() ?? "{}");
  }

  /**
   * The embedded Dataset Card — the file's own self-description (title,
   * description, license, provenance, counts, example queries) — or `null`
   * when the file carries none. On a remote graph this is the index-free CARD
   * tier: the metadata section's byte range, nothing else.
   */
  card() {
    const s = this.#g.card();
    if (!s) return null;
    const card = JSON.parse(s);
    // `signals.quoted_triples` is measured from the header at read time, as
    // `rete card` does — never stored — so files built before it existed
    // answer it too.
    if (!card.signals || typeof card.signals !== "object") card.signals = {};
    card.signals.quoted_triples = JSON.parse(this.#g.quoted_triples_signal());
    return card;
  }

  /**
   * The example SPARQL queries the file ships with. Rich entries carry
   * `title`/`question`/`dimension`/`tier` alongside `sparql`; run one with
   * `g.query(g.examples()[0].sparql)`. Empty when the file has no card.
   */
  examples() {
    const card = this.card() ?? {};
    return [
      ...(card.queries ?? []).map((q) => ({ ...q })),
      ...(card.example_queries ?? []).map((sparql) => ({ sparql })),
    ];
  }

  /**
   * Validate SHACL Core shapes (Turtle) against the graph. Returns the
   * report as `"json"` (default) or `"text"`. Over a remote graph the default
   * graph validates lazily — only the shapes' target nodes are fetched.
   */
  shacl(shapesTurtle, { graph = null, format = "json" } = {}) {
    const out = this.#g.shacl(shapesTurtle, graph ?? undefined, format);
    return format === "json" ? JSON.parse(out) : out;
  }

  get quads() {
    return this.info().quads;
  }

  // -------------------------------------------------------------------------
  // Streaming dump. See DUMP_BATCH for why this crosses the wasm boundary in
  // batches rather than one quad — or one whole graph — at a time.

  /**
   * Every quad of the graph, streamed lazily:
   * `for await (const [s, p, o, g] of graph.dump())`.
   *
   * (Named `dump()`, not `quads()`, because `graph.quads` is already this
   * client's quad **count** — the engine calls the streaming scan a dump too.)
   *
   * `g` is the graph Term, or `null` for the default graph. Nothing is ever
   * materialized: the engine decodes one triple per step and the wrapper holds
   * at most `batch` of them, so this runs in memory independent of the graph's
   * size — a billion-quad file streams in the same footprint as a thousand.
   *
   * Options:
   * - `graph`: omit (or `undefined`) for the default graph **followed by every
   *   named graph**; `null` for the default graph only; an IRI string for that
   *   named graph only.
   * - `raw: true` yields the engine's N-Triples term tokens (`"<urn:a>"`,
   *   `'"x"@en'`) instead of `Term` objects — no per-term parsing, for when you
   *   are re-serializing rather than inspecting.
   * - `batch`: quads fetched per wasm call (default 10 000).
   */
  async *dump({ graph, subject, predicate, object, raw = false, batch = DUMP_BATCH } = {}) {
    const cursor = this.#cursor({ graph, subject, predicate, object });
    try {
      for (;;) {
        // A flat [s, p, o, g, s, p, o, g, …] array: one JS array per BATCH,
        // not per quad.
        const flat = cursor.next_batch(batch);
        if (flat.length === 0) return;
        for (let i = 0; i < flat.length; i += 4) {
          const g = flat[i + 3];
          yield raw
            ? [flat[i], flat[i + 1], flat[i + 2], g === "" ? null : g]
            : [
                Term.parse(flat[i]),
                Term.parse(flat[i + 1]),
                Term.parse(flat[i + 2]),
                g === "" ? null : Term.parse(g),
              ];
        }
      }
    } finally {
      // Breaking out of the loop calls this: release the engine-side cursor
      // (and the scan state it pins) instead of waiting for a GC that wasm
      // objects never get.
      cursor.free();
    }
  }

  /**
   * The graph as N-Quads text, in chunks — the constant-memory serialization
   * path. Each chunk is a batch's worth of complete lines (`\n`-terminated), so
   * chunks can be concatenated or written straight through:
   *
   * ```js
   * for await (const chunk of graph.nquads()) out.write(chunk);
   * ```
   *
   * Terms are already canonical N-Triples tokens inside the file, so the engine
   * emits the lines directly: one string per batch crosses the wasm boundary
   * instead of four per quad, and nothing is re-serialized in JavaScript.
   * Takes the same `graph` / `batch` options as {@link dump}.
   *
   * `quotedTripleSyntax` is how a quoted triple is spelled, with the values and
   * default of `rete export --quoted-triple-syntax`: `"rdf12"` (default) writes
   * the RDF 1.2 triple term `<<( s p o )>>`, which current parsers (Oxigraph
   * 0.5, Jena 5) load; `"rdf-star"` writes rete's stored `<<s p o>>`. RDF 1.2
   * has no triple term in subject position, so such a statement makes the
   * stream throw under `"rdf12"` (chunks already yielded stay yielded). A graph
   * with no quoted triples is written byte-for-byte the same either way.
   */
  async *nquads({
    graph,
    subject,
    predicate,
    object,
    batch = DUMP_BATCH,
    quotedTripleSyntax = "rdf12",
  } = {}) {
    const cursor = this.#cursor({ graph, subject, predicate, object });
    try {
      cursor.set_quoted_triple_syntax(quotedTripleSyntax);
      for (;;) {
        const chunk = cursor.next_nquads(batch);
        if (chunk.length === 0) return;
        yield chunk;
      }
    } finally {
      cursor.free();
    }
  }

  /**
   * Write the whole graph as N-Quads into `sink`, and return the byte length
   * written. `sink` may be a Node `Writable`, a WHATWG `WritableStream`, or any
   * function taking a string chunk — so:
   *
   * ```js
   * await graph.writeNQuads(createWriteStream("out.nq"));   // Node
   * const parts = []; await graph.writeNQuads((c) => parts.push(c));
   * ```
   *
   * Memory stays flat: one batch of text is live at a time, and backpressure is
   * honored on both stream kinds.
   */
  async writeNQuads(sink, options = {}) {
    const write = sinkWriter(sink);
    let bytes = 0;
    for await (const chunk of this.nquads(options)) {
      bytes += chunk.length;
      await write(chunk);
    }
    await write(null); // release a WritableStream writer's lock
    return bytes;
  }

  /**
   * The whole graph as ONE N-Quads string — the ready-to-load form for
   * `store.load(text, {format: "application/n-quads"})` (Oxigraph, N3.js, …).
   *
   * Unlike {@link nquads} this necessarily holds the entire serialization in
   * memory, so it is for graphs you are willing to materialize; stream with
   * {@link nquads} / {@link writeNQuads} for anything large.
   */
  async toNQuads(options = {}) {
    const parts = [];
    for await (const chunk of this.nquads(options)) parts.push(chunk);
    return parts.join("");
  }

  /**
   * Open an engine-side cursor for the `graph` / `subject` / `predicate` /
   * `object` options of the dump methods.
   *
   * The three term filters are not a row test the wrapper applies — they go into
   * the engine's scan as a triple pattern, which routes to one permutation and
   * drops every index tile whose synopsis proves it cannot match *before*
   * fetching it. That is what makes a filtered dump of a remote graph cost the
   * slice rather than the graph.
   */
  #cursor({ graph, subject, predicate, object }) {
    // undefined → every graph; null → the default graph (the engine's ""
    // sentinel); a string → that named graph, as a clean IRI or an <iri> token.
    let slot;
    if (graph === undefined) slot = undefined;
    else if (graph === null) slot = "";
    else if (typeof graph === "string") slot = graph;
    else throw new TypeError("the `graph` option takes an IRI string, null, or undefined");
    return this.#g.quads(slot, term(subject, "subject"), term(predicate, "predicate"), term(object, "object"));
  }

  graphNames() {
    return JSON.parse(this.#g.graph_names()).map(cleanIri);
  }

  /** Remote graphs: cumulative physical fetch counters; null for bytes. */
  stats() {
    return this.#remote ? JSON.parse(this.#g.stats()) : null;
  }

  /** Remote graphs: blake3-16 hex content hash; null for bytes. */
  contentHash() {
    return this.#remote ? this.#g.content_hash() : null;
  }
}

/**
 * Adapt the three shapes `writeNQuads` accepts — a plain function, a WHATWG
 * `WritableStream`, a Node `Writable` — to one `await write(chunk)`, honoring
 * backpressure so a dump larger than memory cannot outrun its sink. Call with
 * `null` to finish (releases a WritableStream writer's lock).
 */
function sinkWriter(sink) {
  if (typeof sink === "function") return async (chunk) => (chunk === null ? undefined : sink(chunk));
  if (typeof sink?.getWriter === "function") {
    const writer = sink.getWriter();
    return async (chunk) => {
      if (chunk === null) return writer.releaseLock();
      await writer.ready;
      return writer.write(chunk);
    };
  }
  if (typeof sink?.write === "function") {
    // Node Writable: write() returning false means the buffer is full.
    return async (chunk) => {
      if (chunk === null) return undefined;
      if (sink.write(chunk) === false)
        await new Promise((resolve) => sink.once("drain", resolve));
    };
  }
  throw new TypeError("writeNQuads() takes a Writable, a WritableStream, or a function(chunk)");
}

const isBytes = (s) =>
  s instanceof Uint8Array || s instanceof ArrayBuffer || ArrayBuffer.isView(s);

export {
  openSealed,
  openSealedSegments,
  parseSealedRef,
  sealedHeader,
  sealedItemKey,
  sealedSegmentRange,
} from "./sealed.js";

/** A seal key as the engine takes it: 64 hex characters. Accepts 32 bytes too. */
function keyHex(k) {
  if (typeof k === "string") return k.trim();
  const b = k instanceof Uint8Array ? k : new Uint8Array(k);
  return Array.from(b, (x) => x.toString(16).padStart(2, "0")).join("");
}

/** The seal argument of the engine's builders: a key, or the JSON of a plan. */
function sealSpec({ sealKey, sealKeys, sealPredicates, sealBase64 }) {
  const none = (x) => x === undefined || x === null;
  if (none(sealKeys) && none(sealPredicates) && sealBase64 === undefined) {
    return none(sealKey) ? undefined : keyHex(sealKey);
  }
  if (!none(sealKey) && !none(sealKeys)) {
    throw new TypeError("give sealKey or sealKeys, not both");
  }
  const keys = {};
  if (!none(sealKeys)) {
    for (const [slot, k] of Object.entries(sealKeys)) keys[slot] = keyHex(k);
  } else if (!none(sealKey)) {
    keys["0"] = keyHex(sealKey);
  } else {
    throw new TypeError("sealPredicates and sealBase64 need sealKeys (slot to key)");
  }
  const plan = { keys, predicates: sealPredicates ?? {} };
  if (sealBase64 !== undefined) plan.base64 = sealBase64;
  else if (!none(sealKey) && none(sealKeys)) plan.base64 = 0;
  return JSON.stringify(plan);
}

const keyList = (keys) => (keys === undefined || keys === null ? undefined : keys.map(keyHex));

/** Age identities as the engine takes them: an array of strings, or nothing. */
function identityList(identity) {
  if (identity === undefined || identity === null) return undefined;
  const list = Array.isArray(identity) ? identity : [identity];
  for (const i of list) {
    if (typeof i !== "string") {
      throw new TypeError("identity is an AGE-SECRET-KEY-1... string (or an array of them)");
    }
  }
  return list;
}

/**
 * Open a `.rete` graph: a `Uint8Array`/`ArrayBuffer` file image, an
 * `http(s)://` URL queried lazily over HTTP Range requests, or — in Node — a
 * `file://` URL read lazily off disk the same way (only the byte ranges a
 * query touches, so a multi-gigabyte local file needs no memory). Lazy opens
 * use synchronous XHR: they work in Node (built-in polyfill) and in browser
 * **web workers** — not on a browser main thread (open bytes there instead).
 *
 * `keys` are the seal keys of a sealed file: an array of 64-character hex strings
 * (or 32-byte arrays). They belong to the returned graph alone, so two graphs
 * with different keys work side by side. With the key a sealed value reads back
 * as the original `xsd:base64Binary` literal; without it, as a `rete:sealed`
 * term. A key that fits no slot of the file throws at open, naming its id; a
 * sealed item that does not open makes the query that reads it throw, naming
 * the item.
 *
 * `identity` and `passphrase` open an **age-encrypted** file (`.rete.age`, an
 * age v1 file around a `.rete`). `identity` is an `AGE-SECRET-KEY-1...` string
 * (the text of an identity file works too) or an array of them; `passphrase`
 * is for a file encrypted to a passphrase. They belong to the returned graph
 * alone, and a sealed file inside an age file needs both `identity` and `keys`.
 * A remote age file is read by range like any other: only the 64 KiB chunks a
 * query touches are fetched, and decrypted here. Without an identity the open
 * throws, naming the reason (no identity, a wrong one, a failed MAC, a damaged
 * or truncated chunk, an armored file, an scrypt work factor above this
 * engine's limit of 2^20).
 */
export async function open(source, { headers, keys, identity, passphrase } = {}) {
  await init();
  if (headers) {
    throw new Error("custom headers are not supported by the JS client yet");
  }
  if (typeof source === "string" && /^(https?|file):\/\//.test(source)) {
    const isFile = source.startsWith("file:");
    const node = typeof process !== "undefined" && !!process.versions?.node;
    if (isFile && !node) {
      throw new Error("file:// .rete opens are Node-only; pass bytes in the browser");
    }
    if (typeof XMLHttpRequest === "undefined" || isFile) {
      if (node) {
        const { install } = await import("./node-sync-xhr.js");
        install();
      } else {
        throw new Error(
          "remote .rete opens need synchronous XHR: run inside a web worker " +
            "(browser main threads forbid it) or in Node",
        );
      }
    }
    return new Graph(
      new engine.RemoteGraph(source, keyList(keys), identityList(identity), passphrase),
      source,
      true,
    );
  }
  if (isBytes(source)) {
    const bytes =
      source instanceof Uint8Array
        ? source
        : new Uint8Array(source instanceof ArrayBuffer ? source : source.buffer);
    return new Graph(
      new engine.Graph(bytes, keyList(keys), identityList(identity), passphrase),
      "<bytes>",
      false,
    );
  }
  throw new TypeError("open() takes a Uint8Array/ArrayBuffer or an http(s):// URL");
}

/**
 * Run one SPARQL query over several graphs and merge the answers.
 *
 * `sources` are open {@link Graph}s or anything {@link open} takes (bytes, an
 * `http(s)://` URL, in Node a `file://` URL); the ones given as such are opened
 * here, lazily like `open()`. Every source stays resident for the call. It
 * returns `{result, sources, warnings}`: `result` has the shape `query()`
 * returns (rows, a boolean, or triples), `sources` is one
 * `{name, pruned, contributed, routingError}` per source in order, and
 * `warnings` are the FILTER type errors any source raised.
 *
 * It is a union: no joins across sources. A SELECT is a bag, so a row two
 * sources hold is two rows (counted once under `DISTINCT`); ASK is true when any
 * source says so; CONSTRUCT triples are a set. `route` (default on) skips a
 * source whose predicates, read from its summary, cannot match the query.
 * Over two or more sources ORDER BY, OFFSET and LIMIT apply to the merged rows
 * and COUNT, SUM, MIN and MAX merge; COUNT and SUM only with `disjoint: true`
 * (no triple is stored in two sources). What cannot merge (AVG, GROUP_CONCAT,
 * HAVING, ORDER BY on an expression) throws, naming why. A failing source
 * throws; nothing partial is returned.
 *
 * `limits` bounds the federation as a whole: the time is one deadline, bytes
 * fetched one budget spent source by source. A spent budget throws a
 * {@link BudgetExceededError}.
 *
 * A lazy source needs a web worker in the browser, like `open()`.
 */
export async function federate(
  sources,
  query,
  { route = true, disjoint = false, unionDefault = false, quotedTripleSyntax = "", limits } = {},
) {
  if (!Array.isArray(sources)) throw new TypeError("federate() takes an array of sources");
  if (sources.length === 0) throw new TypeError("federate() needs at least one source");
  await init();
  if (typeof engine.FederationSet !== "function") {
    throw new Error("this engine build has no federation (FederationSet); update the wasm");
  }
  const lim = limitsJson(limits);
  const graphs = [];
  for (const s of sources) graphs.push(s instanceof Graph ? s : await open(s));
  const set = new engine.FederationSet();
  try {
    graphs.forEach((g, i) => g[ADD_TO_FEDERATION](set, g.source === "<bytes>" ? `<bytes ${i}>` : g.source));
    const env = JSON.parse(guarded(() => set.run(query, route, disjoint, unionDefault, quotedTripleSyntax, lim)));
    let result;
    switch (env.kind) {
      case "select":
        result = env.rows.map(termRow);
        break;
      case "ask":
        result = env.boolean;
        break;
      case "construct":
        result = env.triples.map((t) => t.map((tok) => Term.parse(tok)));
        break;
      default:
        throw new Error(`unexpected result kind: ${env.kind}`);
    }
    return { result, sources: env.federation.sources, warnings: env.warnings ?? [] };
  } finally {
    set.free();
  }
}

/**
 * Build a complete `.rete` file image from RDF text (`"nt"`, `"nq"`, `"ttl"`,
 * `"trig"`) — ready for open(), saving, or uploading. In-wasm builds are
 * uncompressed; use the `rete build` CLI for big datasets.
 *
 * Jelly (`format: "jelly"`) is binary, so it takes the file's bytes (a
 * `Uint8Array` or `ArrayBuffer`) instead of text. Bytes are accepted for the
 * text formats too, as UTF-8.
 *
 * `quotedTripleSyntax` decides what Turtle/TriG `<< s p o >>` means, with the
 * values and default of `rete build --quoted-triple-syntax`: `"rdf12"`
 * (default) reads RDF 1.2 (`<<( s p o )>>` triple terms, `<< … >>` reifiers,
 * `{| … |}` annotations); `"rdf-star"` reads a quoted triple, as releases
 * before 0.8 did by default. When it is not given and the text uses
 * `<< s p o >>` with no `VERSION` directive, a warning goes to `console.warn`,
 * because the same bytes are a different graph under RDF-star.
 * N-Triples and N-Quads ignore it.
 *
 * `blobs` is `rete build --blobs[=MIN]`: `true` stores every
 * `xsd:base64Binary` object of at least 16 KiB (decoded) once, raw, in the
 * file's blob section; a number sets that threshold in bytes (a whole number,
 * at least 1). Left out or `false`: no blob section. Queries return the same
 * base64 literal either way.
 *
 * `sealKey` is `rete build --seal-key`: 64 hex characters (or 32 bytes). Every
 * canonical `xsd:base64Binary` object, whatever its size, is then encrypted into
 * the blob section and the graph keeps a `rete:sealed` reference; open the file
 * with `{ keys: [sealKey] }` to read the values. Implies the blob section. A value
 * that cannot be sealed (not canonical base64, or inside a quoted triple) throws.
 *
 * To seal the literal values of chosen predicates, each under its own key, give
 * `sealKeys` (slot number to key), `sealPredicates` (predicate IRI to slot) and
 * `sealBase64` (the slot of the base64 values no predicate covers, or `null` to
 * leave them in clear):
 * `{ sealKeys: { 0: k0, 1: k1 }, sealPredicates: { "http://schema.org/email": 1 }, sealBase64: 0 }`.
 * Open the file with `{ keys: [k0, k1] }`; a slot whose key is missing reads as
 * `rete:sealed` terms. A predicate with an IRI or blank node as an object throws.
 */
export async function build(
  text,
  format = "nt",
  { quotedTripleSyntax, blobs, sealKey, sealKeys, sealPredicates, sealBase64 } = {},
) {
  const seal = sealSpec({ sealKey, sealKeys, sealPredicates, sealBase64 });
  await init();
  if (quotedTripleSyntax === undefined) {
    // The two scan exports arrived with 0.8; an older engine simply stays quiet.
    if (typeof text === "string" && (format === "ttl" || format === "trig")
        && typeof engine.reifier_notice === "function" && engine.reifier_notice(text)) {
      console.warn(`rete: ${engine.reifier_notice_text()}: pass { quotedTripleSyntax: "rdf-star" }.`);
    }
    quotedTripleSyntax = "rdf12";
  }
  if (typeof text !== "string") {
    if (!isBytes(text)) {
      throw new TypeError("build() takes a string, or bytes (a Uint8Array/ArrayBuffer) for Jelly");
    }
    const bytes = text instanceof Uint8Array ? text : new Uint8Array(text instanceof ArrayBuffer ? text : text.buffer);
    return engine.build_bytes(bytes, format, "", quotedTripleSyntax, blobs, seal);
  }
  // An empty card is byte-identical to the plain build.
  return engine.build_with_card_syntax(text, format, "", quotedTripleSyntax, blobs, seal);
}

/**
 * The engine's wasm linear memory in bytes — its high-water mark, since wasm
 * memory grows but never shrinks. Sample it around a `quads()` / `nquads()`
 * drain to *verify* the streaming claim rather than trust it: the growth stays
 * flat however many quads go by. Requires `init()` (any `open()` does it).
 */
export function heapBytes() {
  return engine.heap_bytes();
}

// RDF/JS Source for Comunica / LDflex / GraphQL-LD pipelines.
export { ReteSource } from "./comunica.js";

/**
 * The raw wasm engine — an escape hatch to the exports this wrapper does not
 * surface (`header_ranges`, `schema_url`, `reach`, `why_triples`, …). Same
 * instance the wrapper uses; strings in, JSON strings out.
 */
export * as wasm from "../vendor/pkg/rete_wasm.js";

/** A browser graph with persistent, origin-local changes. */
export class LocalGraph {
  #session;
  #tail = Promise.resolve();
  #closed = false;

  constructor(session) {
    this.#session = session;
  }

  contentHash() { return this.#session.hash; }

  #call(op, ...args) {
    if (this.#closed) return Promise.reject(new Error("LocalGraph is closed"));
    const result = this.#tail.then(() => this.#session.execute(op, ...args));
    this.#tail = result.catch(() => {});
    return result;
  }

  async queryRaw(text, opts) {
    try {
      return await this.#call("queryRaw", text, opts);
    } catch (error) {
      if (error.name === "BudgetExceededError") throw new BudgetExceededError(error.message, error);
      throw error;
    }
  }

  async query(text, opts) { return decodeQuery(await this.queryRaw(text, opts)); }
  update(text) { return this.#call("update", text); }
  changes() { return this.#call("changes"); }
  resetChanges() { return this.#call("resetChanges"); }
  exportSidecar() { return this.#call("exportSidecar"); }

  /** Replace all local edits with a trusted, standalone layout-2 sidecar. */
  importSidecar(bytes) {
    if (!(bytes instanceof Uint8Array)) return Promise.reject(new TypeError("Expected SQLite bytes"));
    return this.#call("importSidecar", bytes);
  }

  close() {
    if (this.#closed) return this.#tail;
    const done = this.#call("close");
    this.#closed = true;
    return done;
  }
}

const scriptURL = globalThis.document?.currentScript?.src;

/** Open a persistent local view. Remote files are still read by range. */
export async function openLocal(source, { storage = "sqlite-opfs", workerUrl } = {}) {
  if (storage !== "sqlite-opfs" && storage !== "indexeddb") {
    throw new TypeError('storage must be "sqlite-opfs" or "indexeddb"');
  }
  if (!globalThis.navigator?.locks || !globalThis.isSecureContext) {
    throw new Error("openLocal requires a secure browser context with Web Locks");
  }
  if (typeof document !== "undefined") {
    const url = workerUrl ?? new URL("./local-worker.js", scriptURL || import.meta.url);
    try {
      return new LocalGraph(await workerSession(url, source, { storage }));
    } catch (error) {
      // Only byte-backed IndexedDB can run on the page. OPFS and remote
      // range reads require a worker. Never retry an editor/storage error.
      if (!(error instanceof WorkerLoadError) || workerUrl != null || storage !== "indexeddb" || !isBytes(source)) {
        throw error;
      }
    }
  }
  const graph = await open(source);
  const handle = graph[EDIT_HANDLE]();
  try {
    const size = graph.stats()?.fileLength ?? source.byteLength;
    return new LocalGraph(await localSession(graph, handle, size, storage));
  } catch (error) {
    handle.free();
    throw error;
  }
}
