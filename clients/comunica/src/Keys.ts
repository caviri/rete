import { ActionContextKey } from '@comunica/core';
import type { ReteQueryLimits } from './rete';

/** What one query rete ran cost, as passed to {@link KeysRete.onQuery}. */
export interface IReteQueryLog {
  /** `select`, `bound` (a SELECT with VALUES from a bind join), `construct` or `ask`. */
  kind: 'select' | 'bound' | 'construct' | 'ask';
  /** The SPARQL text rete ran. */
  sparql: string;
  /** Milliseconds rete took to answer it (rows are decoded later, page by page). */
  ms: number;
  /** Result rows (triples for `construct`, 1 for `ask`). */
  rows: number;
  /** Bytes and HTTP requests the query read; 0 for a file opened from bytes. */
  bytes: number;
  requests: number;
}

/** How much of a query goes to rete. */
export type ReteMode = 'pushdown' | 'pattern';

/**
 * Context entries this package reads. Pass them by name in a query context,
 * for example `{ sources, 'rete-graph-comunica:limits': { timeoutMs: 10000 } }`.
 */
export const KeysRete = {
  /**
   * Budgets for every query rete runs (rete-graph `QueryLimits`). A query
   * that passes one fails with rete-graph's BudgetExceededError.
   */
  limits: new ActionContextKey<ReteQueryLimits>('rete-graph-comunica:limits'),
  /**
   * `pushdown` (the default): every subquery on one file runs in rete.
   * `pattern`: rete answers single triple patterns and Comunica does the joins,
   * like an RDF/JS source. Read per query; only useful to compare the two.
   */
  mode: new ActionContextKey<ReteMode>('rete-graph-comunica:mode'),
  /** Called after every query rete runs. */
  onQuery: new ActionContextKey<(entry: IReteQueryLog) => void>('rete-graph-comunica:onQuery'),
};
