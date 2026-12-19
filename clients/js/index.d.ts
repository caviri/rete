// Type declarations for rete-graph — query .rete graph files with SPARQL.

export type TermKind = "iri" | "literal" | "bnode" | "triple";

export class Term {
  kind: TermKind;
  value: string;
  datatype: string | null;
  lang: string | null;
  constructor(kind: TermKind, value: string, datatype?: string | null, lang?: string | null);
  /** Parse an N-Triples-style term token as emitted by the engine. */
  static parse(token: string): Term;
  /** number/boolean/BigInt for common XSD datatypes, else the string value. */
  toJS(): string | number | boolean | bigint;
  /** The term back in N-Triples surface form. */
  readonly n3: string;
}

export type Row = Record<string, Term>;
export type Triple = [Term, Term, Term];

/** `[subject, predicate, object, graph]`; `graph` is null in the default graph. */
export type Quad = [Term, Term, Term, Term | null];
/** The same, as the engine's raw N-Triples term tokens (`dump({raw: true})`). */
export type RawQuad = [string, string, string, string | null];

/**
 * Budgets for one query. A query that passes one stops with a
 * {@link BudgetExceededError}, never with part of its answer. Every key is
 * optional (`null` or absent = no limit); `0` is a limit.
 */
export interface QueryLimits {
  /** Most rows one intermediate relation may hold: a join's build side, a sort, a DISTINCT set, the groups of an aggregate. */
  maxRowsHeld?: number | null;
  /** Most bytes the query may fetch from the file over HTTP (or from a local file read lazily). */
  maxFetchBytes?: number | null;
  /** Most milliseconds the query may run. */
  timeoutMs?: number | null;
  /** Most rows in the final result. */
  maxResultRows?: number | null;
}

/**
 * A query stopped because it ran past one of its {@link QueryLimits}. `message`
 * is the engine's own (the one `rete sparql` prints); `budget` names the option
 * to raise, `limit` is what it was set to and `reached` the amount when the
 * engine noticed (it checks per batch, so it can overshoot a little;
 * milliseconds for `timeoutMs`).
 */
export class BudgetExceededError extends Error {
  name: "BudgetExceededError";
  budget: keyof QueryLimits;
  limit: number;
  reached: number;
  constructor(message: string, detail?: { budget?: keyof QueryLimits; limit?: number; reached?: number });
}

export interface QueryOptions {
  /** Budgets; the query stops with a {@link BudgetExceededError} past one. */
  limits?: QueryLimits;
  /** OWL 2 QL entailment by query rewriting. */
  reason?: boolean;
  /**
   * Union default graph: a pattern outside `GRAPH` matches the default graph
   * and every named graph, a triple stored in several graphs counting once.
   * Not standard SPARQL, so off by default; a `FROM` in the query still wins.
   * Not available together with `partition`.
   */
  unionDefault?: boolean;
  /**
   * Run one chunk of a split query (see `Graph.partitionPlan`): only the
   * solutions whose `var` is one of `keys` (term tokens as the plan's keys
   * query returned them), without the query's top-level OFFSET/LIMIT.
   */
  partition?: { var: string; keys: string[] };
}

/** How to run a query as chunks split by one variable — `Graph.partitionPlan`. */
export interface PartitionPlan {
  /** The variable split on, without its `?`. */
  var: string;
  form: "select" | "construct";
  /** `SELECT DISTINCT ?var …`: a superset of the values the variable takes. */
  keys_query: string;
  /**
   * Where the keys query lists them from: the query's own `VALUES` list on the
   * variable (no read), the cheapest constant pattern on it (one scan), or —
   * when neither exists — the whole WHERE clause (as costly as the query).
   */
  keys_from: "values" | "pattern" | "where";
  /** The query's OFFSET/LIMIT, which the chunks drop: apply them once to the merged rows. */
  offset: number;
  limit: number | null;
  /** Two chunks can yield the same row: deduplicate the merged rows. */
  dedupe: boolean;
}

/**
 * A diagnostic from the last query: a class of SPARQL type errors that FILTER
 * silently treated as false (or BIND left unbound), or a hint for an empty result.
 */
export interface QueryWarning {
  /** `"type-error"`: an error was raised and absorbed. `"hint"`: a suggestion only. */
  severity: "type-error" | "hint";
  /**
   * The SPARQL function, e.g. `"CONTAINS"`, or an operator's spelling:
   * `+ - * /`, `= != < <= > >=`, `IN`.
   */
  function: string;
  /** 1-based argument position (for an operator: 1 left, 2 right). */
  argument: number;
  /**
   * `iri`, `blank-node`, `quoted-triple`, `numeric`, `typed-literal`,
   * `string`, `language-tagged`, `invalid-number`, `language-mismatch`,
   * `unbound`, `invalid-regex`, `not-a-datetime`, `division-by-zero`, or
   * `case-sensitive` (the hint).
   */
  argKind: string;
  /** Evaluations that raised it (LIMIT / ASK stop early: not a data count). */
  count: number;
  /** The first offending value, truncated to 80 characters. */
  sample: string | null;
  /** What to change, e.g. "wrap it in STR() to match the IRI's text". */
  hint: string;
  /** The whole warning as one sentence. */
  message: string;
}

export interface DumpOptions {
  /**
   * Omit for the default graph followed by every named graph; `null` for the
   * default graph only; an IRI for that named graph only.
   */
  graph?: string | null;
  /**
   * Restrict the dump to a triple pattern. These **prune index tiles** rather
   * than filtering rows: the engine routes the scan to the permutation that
   * sorts on the bound components and drops every tile whose synopsis proves it
   * cannot match, without fetching it. Dumping one predicate of a large remote
   * graph therefore costs the slice, not the graph.
   *
   * A clean IRI (`"http://ex/p"`), an N-Triples token (`'"x"@en'`, `"_:b"`), or
   * a `Term`. A term the file's dictionary does not contain yields nothing.
   *
   * Order follows the permutation the scan routes to, so a filtered dump is the
   * same *set* as the unfiltered one filtered but not the same order: a bound
   * predicate streams predicate-then-object-then-subject. Sort if you need one.
   */
  subject?: string | Term | null;
  predicate?: string | Term | null;
  object?: string | Term | null;
  /** Quads pulled per wasm call (default 10 000). Bounds memory, not results. */
  batch?: number;
}

/**
 * How a quoted triple is spelled — `rete build/export --quoted-triple-syntax`.
 * `"rdf12"`: the RDF 1.2 triple term `<<( s p o )>>` (and, when reading
 * Turtle/TriG, `<< … >>` is a reifier). `"rdf-star"`: `<<s p o>>`, a quoted
 * triple — rete's stored token.
 */
export type QuotedTripleSyntax = "rdf12" | "rdf-star";

export interface NQuadsOptions extends DumpOptions {
  /** Default `"rdf12"`, like `rete export`. */
  quotedTripleSyntax?: QuotedTripleSyntax;
}

/** `signals.quoted_triples` of a card, measured from the file header on read. */
export interface QuotedTriplesSignal {
  present: boolean;
  export_surfaces?: QuotedTripleSyntax[];
  export_default?: QuotedTripleSyntax;
}

/** A sink for {@link Graph.writeNQuads}: Node stream, web stream, or callback. */
export type NQuadsSink =
  | { write(chunk: string): unknown; once?(event: string, cb: () => void): unknown }
  | { getWriter(): { ready: Promise<void>; write(chunk: string): unknown; releaseLock(): void } }
  | ((chunk: string) => unknown);

/**
 * A SELECT answered to dictionary ids, from {@link Graph.queryRows}. The rows
 * are decoded a window at a time.
 */
export class ResultRows implements Disposable {
  /** The projected variables (`SELECT *`: those some row binds, by name). */
  readonly vars: string[];
  /** The exact number of rows. */
  readonly length: number;
  /**
   * Rows `offset .. offset + limit` (cut at the end), in the order `query()`
   * returns them. One call reads the dictionary chunks of these rows only.
   */
  page(offset?: number, limit?: number): Record<string, Term>[];
  /** Every row: decodes them all, like `Graph.query`. */
  all(): Record<string, Term>[];
  /** Diagnostics of the query, as `Graph.lastWarnings` (set by the first `page`). */
  lastWarnings(): QueryWarning[];
  /** Release the engine's copy of the rows. */
  free(): void;
  [Symbol.dispose](): void;
}

export class Graph {
  readonly source: string;
  /** SELECT → Row[]; ASK → boolean; CONSTRUCT/DESCRIBE → Triple[]. */
  query(query: string, opts?: QueryOptions): Row[] | boolean | Triple[];
  /** The engine's raw JSON result envelope. */
  queryRaw(query: string, opts?: QueryOptions): unknown;
  /**
   * Warnings from the most recent `query()` / `queryRaw()` on this graph; empty
   * when there is nothing to report. Results are never changed by them.
   */
  lastWarnings(): QueryWarning[];
  /**
   * Run a SELECT to a result handle: the rows stay ids, `rows.length` is exact,
   * and `rows.page(offset, limit)` decodes one window on demand. A page of a
   * big result costs its own dictionary chunks instead of the whole result's.
   * Throws for ASK, CONSTRUCT and DESCRIBE.
   */
  queryRows(
    query: string,
    opts?: {
      reason?: boolean;
      unionDefault?: boolean;
      /** Budgets, as in {@link QueryOptions}; rows held by the streamed path count too. */
      limits?: QueryLimits;
      /**
       * Sees the rows while the query runs: the first `rows` decoded as they
       * surface, then the growing `total` alone (`rows: []`). Never called by a
       * query with an aggregate or ORDER BY. Must not call back into the graph.
       */
      onRows?: (batch: { vars: string[]; rows: Record<string, Term>[]; total: number }) => void;
      /** How many rows `onRows` gets decoded (default 100). */
      rows?: number;
      /** At most how often `onRows` is called, in ms (default 250). */
      every?: number;
    },
  ): ResultRows;
  // --- the graph as integers ---

  /** How many nodes the file numbers: its own node ids are `0..nodeCount`. */
  readonly nodeCount: number;
  /**
   * The edges (triples whose object is a node) as integer arrays, no term
   * decoded. Arrays are copies out of wasm memory: valid after memory growth,
   * transferable to a Worker.
   */
  edges(opts?: EdgeOptions & { withPredicate?: boolean }): EdgeSet;
  /** The same edges in chunks of at least `chunkEdges`; iterate for `{src, dst, pred}`. */
  edgeChunks(chunkEdges?: number, opts?: EdgeOptions & { withPredicate?: boolean }): EdgeChunks;
  /** The graph as a CSR, from the sorted index without a comparison sort when it comes in order. */
  csr(opts?: EdgeOptions & { direction?: "out" | "in"; simple?: boolean }): Csr;
  /** The columns of a SELECT as node-id arrays. */
  queryEdges(
    query: string,
    opts?: {
      vars?: string | string[];
      nulls?: "error" | "keep" | "drop";
      ids?: "dense" | "dictionary";
      reason?: boolean;
      unionDefault?: boolean;
      limits?: QueryLimits;
    },
  ): QueryEdges;
  /** Terms of node ids (`null` if unknown); with `nodes`, the ids are dense. */
  nodeTerms(ids: ArrayLike<number>, opts?: { nodes?: Uint32Array; limits?: QueryLimits }): (string | null)[];
  /** Predicate tokens of 1-based predicate ids. */
  predicateTerms(ids: ArrayLike<number>): (string | null)[];

  /**
   * Plan running `query` as chunks split by the values of `variable`, or throw
   * saying why that would change the answer (ORDER BY, an aggregate not
   * grouped by it, a variable some row leaves unbound, ASK, DESCRIBE). Run
   * `plan.keys_query`, then each chunk of keys with `queryRaw(query,
   * {partition: {var, keys}})`; concatenate in key order, deduplicate if
   * `plan.dedupe`, then apply `plan.offset` / `plan.limit`.
   */
  partitionPlan(query: string, variable: string): PartitionPlan;
  /**
   * The SPARQL a GQL (ISO/IEC 39075) read query translates to. Bare names
   * resolve against this file (a label to a class, an edge label or property
   * to a predicate, by local name); an IRI in backticks is used as written.
   */
  gqlToSparql(query: string): string;
  /** Run a GQL read query (`MATCH … RETURN …`): `gqlToSparql`, then `query`. */
  gql(query: string, opts?: QueryOptions): Row[];
  /** `gql` to a result handle, like `queryRows`. */
  gqlRows(query: string, opts?: { reason?: boolean; unionDefault?: boolean }): ResultRows;
  prefixSearch(prefix: string, limit?: number): { label: string; subject: string }[];
  textSearch(
    words: string | string[],
    opts?: { contains?: string | null; limit?: number },
  ): string[];
  schema(): {
    classes: [iri: string, count: number][];
    relations: [s: string, p: string, o: string, count: number][];
  };
  info(): { quads: number; terms: number; pyramidLevels: number; namedGraphs: number };
  /**
   * The embedded Dataset Card, or null when the file carries none. Its
   * `signals.quoted_triples` ({@link QuotedTriplesSignal}) is measured from the
   * header on read, so files built before the signal existed carry it too.
   */
  card(): Record<string, unknown> | null;
  /** Example SPARQL queries from the card; `sparql` plus optional rich fields. */
  examples(): { sparql: string; title?: string; question?: string }[];
  /** Validate SHACL Core shapes (Turtle); lazy over remote graphs. */
  shacl(
    shapesTurtle: string,
    opts?: { graph?: string | null; format?: "json" | "text" },
  ): unknown;
  /** The dataset's quad count (the streaming dump is {@link Graph.dump}). */
  readonly quads: number;
  /**
   * Every quad, streamed lazily and in memory that does not grow with the
   * graph: `for await (const [s, p, o, g] of graph.dump())`.
   */
  dump(opts?: DumpOptions & { raw?: false }): AsyncGenerator<Quad>;
  dump(opts: DumpOptions & { raw: true }): AsyncGenerator<RawQuad>;
  /** The graph as N-Quads text, in whole-line chunks — constant memory. */
  nquads(opts?: NQuadsOptions): AsyncGenerator<string>;
  /** Stream the graph as N-Quads into a sink; returns the length written. */
  writeNQuads(sink: NQuadsSink, opts?: NQuadsOptions): Promise<number>;
  /** The whole graph as ONE N-Quads string (materializes it — see nquads). */
  toNQuads(opts?: NQuadsOptions): Promise<string>;
  graphNames(): string[];
  /** Remote graphs only: cumulative fetch counters; null for bytes graphs. */
  stats(): { fileLength: number; bytes: number; requests: number } | null;
  /** Remote graphs only: blake3-16 hex content hash; null for bytes graphs. */
  contentHash(): string | null;
}

/** What happened to one source of a {@link federate} call. */
export interface SourceReport {
  /** The graph's `source` (a URL), or `<bytes N>` for the Nth source given as bytes. */
  name: string;
  /** Skipped because its predicates are disjoint from the query's. */
  pruned: boolean;
  /** New rows (or triples; 1 for an ASK it answered true) this source added to the merge. */
  contributed: number;
  /** Set when routing could not read the source's predicates; it was queried unpruned. */
  routingError: string | null;
}

export interface FederateOptions {
  /** Skip sources whose predicates cannot match the query's. Default true. */
  route?: boolean;
  /**
   * No triple is stored in two sources, so COUNT and SUM may be added across
   * them and a SELECT's rows are a plain bag union. Default false.
   */
  disjoint?: boolean;
  /** Union default graph in every source, as in {@link QueryOptions}. */
  unionDefault?: boolean;
  /** `"rdf12"` (default) or `"rdf-star"`, as for `rete export`. */
  quotedTripleSyntax?: QuotedTripleSyntax;
  /**
   * Budgets for the federation as a whole: one deadline, one fetch budget spent
   * source by source, rows held per source and in the merge, result rows of the
   * merge. A spent budget throws a {@link BudgetExceededError}.
   */
  limits?: QueryLimits;
}

/** The outcome of {@link federate}. */
export interface Federation {
  /** The merged result, shaped like {@link Graph.query}'s. */
  result: Row[] | boolean | Triple[];
  /** One report per source, in order. */
  sources: SourceReport[];
  /** FILTER type errors any source raised, as in {@link Graph.lastWarnings}. */
  warnings: Record<string, unknown>[];
}

/**
 * Run one SPARQL query over several graphs and merge the answers (a union; no
 * joins across sources). Each source is an open {@link Graph} or anything
 * {@link open} takes. ORDER BY, OFFSET, LIMIT, COUNT, SUM, MIN and MAX merge
 * across two or more sources (COUNT and SUM need `disjoint: true`); AVG,
 * GROUP_CONCAT, HAVING and ORDER BY on an expression throw, naming why. A
 * failing source throws; nothing partial is returned.
 */
export function federate(
  sources: (Graph | Uint8Array | ArrayBuffer | string)[],
  query: string,
  opts?: FederateOptions,
): Promise<Federation>;

/**
 * Open a `.rete` graph: bytes, an http(s) URL read lazily over HTTP Range, or
 * (Node only) a `file://` URL read lazily off disk — same byte-range path, so
 * a huge local file is queryable without loading it. Lazy opens use
 * synchronous XHR: Node and browser web workers only (browser main threads
 * forbid sync binary XHR — open bytes there).
 */
export function open(
  source: Uint8Array | ArrayBuffer | string,
  opts?: {
    headers?: Record<string, string>;
    /** Seal keys of this graph (64 hex characters or 32 bytes each). */
    keys?: (string | Uint8Array)[];
    /**
     * Age identity (an `AGE-SECRET-KEY-1...` string, or the text of an identity
     * file) or several, to open an age-encrypted `.rete.age`. Used for this graph alone.
     */
    identity?: string | string[];
    /** The passphrase of a `.rete.age` encrypted to one. Used for this graph alone. */
    passphrase?: string;
  },
): Promise<Graph>;

/** The raw wasm engine — escape hatch for exports this wrapper doesn't wrap. */
export const wasm: Record<string, (...args: never[]) => unknown>;

/**
 * Build a complete `.rete` file image from RDF text. `quotedTripleSyntax`
 * (default `"rdf12"`, like `rete build`) decides what Turtle/TriG `<< … >>`
 * means; with it left out, text that uses `<< s p o >>` and has no `VERSION`
 * directive is read as RDF 1.2 and a warning goes to `console.warn`.
 * N-Triples and N-Quads ignore it. Jelly (`"jelly"`) is binary: pass
 * the file's bytes. Bytes are also accepted for the text formats (UTF-8).
 *
 * `blobs` is `rete build --blobs[=MIN]`: `true` stores every
 * `xsd:base64Binary` object of at least 16 KiB (decoded) once, raw, in the
 * file's blob section; a number sets that threshold in bytes (a whole number,
 * at least 1). Left out or `false`: no blob section. Queries return the same
 * base64 literal either way.
 */
export function build(
  text: string | Uint8Array | ArrayBuffer,
  format?: "nt" | "nq" | "ttl" | "trig" | "jelly" | "jsonld" | "yamlld",
  opts?: {
    quotedTripleSyntax?: QuotedTripleSyntax;
    blobs?: boolean | number;
    /** 64 hex characters or 32 bytes: seal every base64Binary object under this key. */
    sealKey?: string | Uint8Array;
    /** Several keys, by slot number: `{ 0: k0, 1: k1 }`. Not with `sealKey`. */
    sealKeys?: Record<number | string, string | Uint8Array>;
    /** Seal the literal objects of these predicates (IRI to slot), each under that slot's key. */
    sealPredicates?: Record<string, number>;
    /** The slot of the base64 values no predicate covers; `null` leaves them in clear. */
    sealBase64?: number | null;
  },
): Promise<Uint8Array>;

/** Options for the opt-in multi-threaded engine (browser Web Worker, cross-origin isolated). */
export interface InitOptions {
  /** `true` / `"auto"` (up to 4 workers, never more than the cores) or a number of workers. */
  threads?: boolean | "auto" | number;
  /** URL of `rete_wasm_threads.js`; default the file next to this module. */
  threadsEngine?: string | URL;
  /** URL of `rete_wasm_threads_bg.wasm`; default next to `threadsEngine`. */
  threadsWasm?: string | URL;
}

/**
 * Initialize the wasm engine explicitly (open()/build() do it lazily). With
 * `{ threads }` the multi-threaded engine is used where it can run and the
 * single-threaded one otherwise; see {@link engineInfo} for which and why.
 */
export function init(
  source?: BufferSource | WebAssembly.Module | URL | string | InitOptions | null,
  options?: InitOptions | null,
): Promise<void>;

/** Which engine runs after `init()`, and why not the threaded one when it does not. */
export function engineInfo(): { engine: "default" | "threads"; threads: number; reason: string };
/** Which edges, and how the nodes are numbered. */
export interface EdgeOptions {
  /** Budgets, as in {@link QueryOptions}: edges buffered, edges returned, bytes fetched, time. */
  limits?: QueryLimits;
  /** One predicate IRI or several; default all. */
  predicate?: string | string[];
  /** One named graph IRI or several (merged); default the default graph. */
  graph?: string | string[];
  /** The default graph merged with every named graph. */
  unionDefault?: boolean;
  /** `"dense"` (default): nodes `0..n` with a `nodes` map; `"dictionary"`: the file's ids. */
  ids?: "dense" | "dictionary";
}
export interface FetchCount {
  bytes: number;
  requests: number;
}
export interface EdgeSet {
  src: Uint32Array;
  dst: Uint32Array;
  pred?: Uint32Array;
  /** Dense: `nodes[i]` is the file's node id of dense id `i`. */
  nodes?: Uint32Array;
  length: number;
  nodeCount: number;
  ids: "dense" | "dictionary";
  missingPredicates: string[];
  sortedBySource: boolean;
  fetched: FetchCount;
}
export interface EdgeChunks extends Iterable<{ src: Uint32Array; dst: Uint32Array; pred?: Uint32Array }> {
  nodes?: Uint32Array;
  nodeCount: number;
  ids: "dense" | "dictionary";
  missingPredicates: string[];
  free(): void;
}
export interface Csr {
  indptr: Uint32Array;
  indices: Uint32Array;
  nodes?: Uint32Array;
  nodeCount: number;
  rowsInIndexOrder: boolean;
  direction: "out" | "in";
  ids: "dense" | "dictionary";
  missingPredicates: string[];
  fetched: FetchCount;
  transpose(): Csr;
}
export interface QueryEdges {
  vars: string[];
  columns: Uint32Array[];
  nodes?: Uint32Array;
  nodeCount: number;
  queryRows: number;
  nulls: number;
  ids: "dense" | "dictionary";
  fetched: FetchCount;
}
/** The id a null cell holds under `nulls: "keep"`. */
export const NO_NODE: number;

/** Initialize the wasm engine explicitly (open()/build() do it lazily). */
export function init(source?: BufferSource | WebAssembly.Module | URL | string | null): Promise<void>;

/**
 * The engine's wasm linear memory in bytes — a high-water mark, since wasm
 * memory grows but never shrinks. Sample it around a dump to verify that
 * streaming really does not grow with the graph.
 */
export function heapBytes(): number;

/**
 * RDF/JS Source over an open Graph — plugs `.rete` files into Comunica,
 * LDflex, GraphQL-LD, and anything speaking the RDF/JS Source interface:
 * `sources: [new ReteSource(graph)]`. Each match() is one pattern lookup
 * against the file's indexes; Comunica performs the joins. For heavy
 * multi-join queries over big REMOTE files prefer full pushdown via a
 * SPARQL endpoint (`rete serve`, or the gateway's `/sparql/<key-or-url>`).
 */
export class ReteSource {
  constructor(graph: Graph);
  readonly graph: Graph;
  /** RDF/JS Stream of quads matching the pattern (null/Variable = free). */
  match(subject?: unknown, predicate?: unknown, object?: unknown, graph?: unknown): unknown;
  /** Number of matching quads (helps query planners order joins). */
  countQuads(subject?: unknown, predicate?: unknown, object?: unknown, graph?: unknown): number;
}

/** The 32-byte header of a sealed item, parsed. */
export function sealedHeader(bytes: Uint8Array): { slot: number; size: number; salt: Uint8Array };

/** The key of one item: HKDF-SHA256 of the seal key, for the item at `rel`. */
export function sealedItemKey(
  key: string | Uint8Array,
  header: { slot: number; salt: Uint8Array },
  rel: number | bigint,
): Promise<Uint8Array>;

/**
 * Open a whole sealed item with WebCrypto, no engine. `bytes` is the stored item
 * (the `off` and `len` of `fn:blobRef`), `rel` its `rel`. Give `key` (the seal key)
 * or `itemKey` (the key of this one item). Throws, naming the segment, on a wrong
 * key, a moved item or a changed byte.
 */
export function openSealed(
  bytes: Uint8Array | ArrayBuffer,
  keys: { key: string | Uint8Array; itemKey?: undefined } | { itemKey: string | Uint8Array; key?: undefined },
  rel: number | bigint,
): Promise<Uint8Array>;

/** The numbers in an `fn:blobRef` answer of a sealed value. */
export function parseSealedRef(ref: string): { off: number; len: number; type: string; slot: number; rel: number };

/** What to fetch for the plaintext range `[p0, p1)` of a sealed value. */
export function sealedSegmentRange(
  ref: string | { off: number; len: number },
  p0: number,
  p1: number,
): {
  header: [number, number];
  start: number;
  end: number;
  first: number;
  skip: number;
  take: number;
  size: number;
};

/** Decrypt the whole segments fetched for `sealedSegmentRange`; `first` is its `first`. */
export function openSealedSegments(
  header: Uint8Array,
  keys: { key: string | Uint8Array; itemKey?: undefined } | { itemKey: string | Uint8Array; key?: undefined },
  rel: number | bigint,
  first: number,
  segments: Uint8Array,
): Promise<Uint8Array>;

/** Browser-only persistent edit store. Each backend has its own edits. */
export interface LocalOptions {
  /** Defaults to SQLite in OPFS. IndexedDB needs no SQLite runtime for queries and updates. */
  storage?: "sqlite-opfs" | "indexeddb";
  /** Same-origin URL for dist/local-worker.js when a bundler moves index.js. */
  workerUrl?: string | URL;
}

export interface UpdateReceipt {
  inserted: number;
  deleted: number;
}

export class LocalGraph {
  private constructor();
  /** Hex content hash of the immutable base, shared by identical copies. */
  contentHash(): string;
  query(text: string, options?: QueryOptions): Promise<Row[] | boolean | Triple[]>;
  queryRaw(text: string, options?: QueryOptions): Promise<unknown>;
  update(text: string): Promise<UpdateReceipt>;
  /** Current differences from the base, as RDF tokens. */
  changes(): Promise<{ added: RawQuad[]; deleted: RawQuad[] }>;
  /** Delete all edits for this base and backend. */
  resetChanges(): Promise<void>;
  exportSidecar(): Promise<Uint8Array>;
  /** Replace edits with a trusted, checkpointed layout-2 SQLite sidecar. */
  importSidecar(bytes: Uint8Array): Promise<void>;
  /** Finish pending calls and release resources. Keeps persistent edits. */
  close(): Promise<void>;
}

export function openLocal(
  source: Uint8Array | ArrayBuffer | string,
  options?: LocalOptions,
): Promise<LocalGraph>;
