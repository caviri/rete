// The part of rete-graph this package uses, typed here instead of imported.
//
// rete-graph is an ES module and this package is CommonJS (Comunica's engine
// files are), so the module is loaded with a dynamic import() when the first
// .rete source is identified. Typing it locally keeps the compiled
// declarations free of ESM-only import syntax, which the Components.js
// generator does not parse.

/** A term as rete-graph returns it. */
export interface ReteTerm {
  kind: 'iri' | 'literal' | 'bnode' | 'triple';
  value: string;
  datatype: string | null;
  /** The language tag, with `--ltr` or `--rtl` when the literal has a direction. */
  lang: string | null;
}

/** Budgets for one query (rete-graph `QueryLimits`). */
export interface ReteQueryLimits {
  maxRowsHeld?: number | null;
  maxFetchBytes?: number | null;
  timeoutMs?: number | null;
  maxResultRows?: number | null;
}

/** A SELECT answered to dictionary ids (rete-graph `ResultRows`). */
export interface ReteResultRows {
  readonly vars: string[];
  readonly length: number;
  page: (offset?: number, limit?: number) => Record<string, ReteTerm>[];
  free: () => void;
}

/** An open .rete file (rete-graph `Graph`). */
export interface ReteGraph {
  readonly source: string;
  query: (query: string, opts?: { limits?: ReteQueryLimits; unionDefault?: boolean }) => unknown;
  queryRows: (query: string, opts?: { limits?: ReteQueryLimits; unionDefault?: boolean }) => ReteResultRows;
  card: () => Record<string, unknown> | null;
  stats: () => { fileLength: number; bytes: number; requests: number } | null;
}

/** The rete-graph module. */
export interface ReteModule {
  open: (source: string | Uint8Array | ArrayBuffer, opts?: { headers?: Record<string, string> }) => Promise<ReteGraph>;
  Term: { parse: (token: string) => ReteTerm };
}

let loaded: Promise<ReteModule> | undefined;

/** rete-graph, loaded once. */
export function loadRete(): Promise<ReteModule> {
  // A variable specifier keeps TypeScript from resolving (and, under some
  // settings, rewriting) the import: it must stay a real import().
  const specifier = 'rete-graph';
  loaded ??= <Promise<ReteModule>> import(specifier);
  return loaded;
}

/** Whether `value` is an open rete-graph Graph rather than a location. */
export function isReteGraph(value: unknown): value is ReteGraph {
  return typeof value === 'object' && value !== null &&
    typeof (<ReteGraph> value).queryRows === 'function' &&
    typeof (<ReteGraph> value).card === 'function';
}
