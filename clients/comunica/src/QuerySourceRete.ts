import { QuerySourceSparql } from '@comunica/actor-query-source-identify-hypermedia-sparql';
import type { MediatorQuerySerialize } from '@comunica/bus-query-serialize';
import { KeysInitQuery, KeysQueryOperation } from '@comunica/context-entries';
import type {
  BindingsStream,
  ComunicaDataFactory,
  FragmentSelectorShape,
  IActionContext,
  IDataset,
  IQueryBindingsOptions,
  IQuerySource,
  MetadataBindings,
  MetadataVariable,
} from '@comunica/types';
import type { AlgebraFactory } from '@comunica/utils-algebra';
import { Algebra, algebraUtils } from '@comunica/utils-algebra';
import type { BindingsFactory } from '@comunica/utils-bindings-factory';
import { MetadataValidationState } from '@comunica/utils-metadata';
import type * as RDF from '@rdfjs/types';
import type { AsyncIterator } from 'asynciterator';
import { BufferedIterator, wrap } from 'asynciterator';
import type { IReteQueryLog, ReteMode } from './Keys';
import { KeysRete } from './Keys';
import type { ReteGraph, ReteQueryLimits, ReteResultRows, ReteTerm } from './rete';
import type { ParseToken } from './terms';
import { toRdfjsTerm } from './terms';
import { cardToVoid, estimate, voidDataset } from './void';

/** A query run to a result handle, with what Comunica needs to describe it. */
interface IPrepared {
  rows: ReteResultRows;
  /** `rows.length`, read once: the handle is freed when the iterator ends. */
  count: number;
  variables: RDF.Variable[];
  undefs: RDF.Variable[];
}

/** Rows decoded per page, at least. */
const PAGE_SIZE = 1000;

function describeVariables(variables: RDF.Variable[], undefs: RDF.Variable[]): MetadataVariable[] {
  return variables.map(variable => ({ variable, canBeUndef: undefs.some(undef => undef.equals(variable)) }));
}

export interface IQuerySourceReteArgs {
  dataFactory: ComunicaDataFactory;
  algebraFactory: AlgebraFactory;
  bindingsFactory: BindingsFactory;
  mediatorQuerySerialize: MediatorQuerySerialize;
  parseToken: ParseToken;
}

/**
 * A query source over one .rete file, evaluated by rete's own engine (wasm)
 * in this process.
 *
 * In `pushdown` mode it takes whole operations, with the same selector shape
 * as Comunica's SPARQL endpoint source: Comunica hands it every subtree that
 * only touches this file, the subtree goes back to SPARQL text and rete plans
 * and runs it over the file's indexes. Bind joins arrive as VALUES. In
 * `pattern` mode it takes single triple patterns and Comunica does the joins.
 *
 * Rows come back through a rete result handle: the query runs to dictionary
 * ids, its length is exact, and rows are decoded a page at a time as
 * Comunica pulls them.
 */
export class QuerySourceRete implements IQuerySource {
  public readonly referenceValue: string;
  private readonly pushdown: FragmentSelectorShape;
  private readonly pattern: FragmentSelectorShape;
  private readonly dataset: IDataset | undefined;

  public constructor(
    public readonly graph: ReteGraph,
    private readonly args: IQuerySourceReteArgs,
  ) {
    this.referenceValue = graph.source;
    this.pushdown = this.pushdownShape();
    this.pattern = this.patternShape();
    const description = cardToVoid(graph.card(), graph.source);
    this.dataset = description ? voidDataset(description, graph.source) : undefined;
  }

  public async getSelectorShape(context: IActionContext): Promise<FragmentSelectorShape> {
    return this.mode(context) === 'pattern' ? this.pattern : this.pushdown;
  }

  public async getFilterFactor(): Promise<number> {
    return 1;
  }

  public toString(): string {
    return `QuerySourceRete(${this.referenceValue})`;
  }

  public queryBindings(
    operationIn: Algebra.Operation,
    context: IActionContext,
    options?: IQueryBindingsOptions,
  ): BindingsStream {
    const iterator = new ResultRowsIterator(async() => {
      const operation = options?.joinBindings ?
        await QuerySourceSparql.addBindingsToOperation(
          this.args.algebraFactory,
          'values',
          operationIn,
          options.joinBindings,
        ) :
        operationIn;
      const variables = algebraUtils.inScopeVariables(operation);
      // The query text is reused when Comunica says the operation is that
      // query (one source took all of it); VALUES change it, so not then.
      const asIs = !options?.joinBindings && this.mode(context) === 'pushdown' ?
        QuerySourceSparql.getQueryStringAsIs(operation, context) :
        undefined;
      const sparql = asIs ?? await this.serialize(this.args.algebraFactory.createProject(operation, variables), context);
      const rows = this.run(sparql, options?.joinBindings ? 'bound' : 'select', context);
      return { rows, count: rows.length, variables, undefs: QuerySourceSparql.getOperationUndefs(operation) };
    }, row => this.toBindings(row));

    // Metadata: an estimate from the card when it gives one, so a planner
    // probing sources does not run every subquery; otherwise the query runs
    // and its exact row count is used. A query that fails (a limit, a parse
    // error) gets an unknown estimate here, and its error when rows are read,
    // as Comunica's SPARQL endpoint source does.
    this.metadata(operationIn, options, () => iterator.prepare())
      .catch(() => ({
        state: new MetadataValidationState(),
        cardinality: { type: 'estimate', value: Number.POSITIVE_INFINITY },
        variables: describeVariables(
          algebraUtils.inScopeVariables(operationIn),
          QuerySourceSparql.getOperationUndefs(operationIn),
        ),
      }))
      .then(metadata => iterator.setProperty('metadata', metadata));
    return <BindingsStream> <unknown> iterator;
  }

  public queryQuads(operation: Algebra.Operation, context: IActionContext): AsyncIterator<RDF.Quad> {
    return wrap<RDF.Quad>((async() => {
      const sparql = QuerySourceSparql.getQueryStringAsIs(operation, context) ??
        await this.serialize(operation, context);
      const started = performance.now();
      const before = this.graph.stats();
      const triples = <ReteTerm[][]> this.graph.query(sparql, this.queryOptions(context));
      this.report(context, { kind: 'construct', sparql, ms: performance.now() - started, rows: triples.length }, before);
      const quads = wrap<RDF.Quad>(triples.map(([ subject, predicate, object ]) => this.args.dataFactory.quad(
        <RDF.Quad_Subject> this.term(subject),
        <RDF.Quad_Predicate> this.term(predicate),
        <RDF.Quad_Object> this.term(object),
      )));
      quads.setProperty('metadata', {
        state: new MetadataValidationState(),
        cardinality: { type: 'exact', value: triples.length },
      });
      return quads;
    })(), { autoStart: false });
  }

  public async queryBoolean(operation: Algebra.Ask, context: IActionContext): Promise<boolean> {
    const sparql = QuerySourceSparql.getQueryStringAsIs(operation, context) ??
      await this.serialize(operation, context);
    const started = performance.now();
    const before = this.graph.stats();
    const answer = this.graph.query(sparql, this.queryOptions(context));
    this.report(context, { kind: 'ask', sparql, ms: performance.now() - started, rows: 1 }, before);
    return answer === true;
  }

  public async queryVoid(): Promise<void> {
    throw new Error(`${this.toString()} is read-only`);
  }

  /** Every subtree on this file, except DISTINCT CONSTRUCT (as QuerySourceSparql). */
  private pushdownShape(): FragmentSelectorShape {
    const wildcard: FragmentSelectorShape = {
      type: 'operation',
      operation: { operationType: 'wildcard' },
      joinBindings: true,
    };
    return {
      type: 'conjunction',
      children: [
        { type: 'disjunction', children: [ wildcard ]},
        {
          type: 'negation',
          child: {
            type: 'operation',
            operation: { operationType: 'type', type: Algebra.Types.DISTINCT },
            children: [{
              type: 'operation',
              operation: { operationType: 'type', type: Algebra.Types.CONSTRUCT },
              children: [ wildcard ],
            }],
          },
        },
      ],
    };
  }

  /** One triple pattern at a time, as an RDF/JS source. */
  private patternShape(): FragmentSelectorShape {
    const variable = (name: string): RDF.Variable => this.args.dataFactory.variable(name);
    return {
      type: 'operation',
      operation: {
        operationType: 'pattern',
        pattern: this.args.algebraFactory.createPattern(variable('s'), variable('p'), variable('o')),
      },
      variablesOptional: [ variable('s'), variable('p'), variable('o') ],
      joinBindings: true,
    };
  }

  private async metadata(
    operation: Algebra.Operation,
    options: IQueryBindingsOptions | undefined,
    prepare: () => Promise<IPrepared>,
  ): Promise<MetadataBindings> {
    const guess = !options?.joinBindings && this.dataset ? await estimate(operation, this.dataset) : undefined;
    if (guess) {
      return {
        state: new MetadataValidationState(),
        cardinality: guess,
        variables: describeVariables(
          algebraUtils.inScopeVariables(operation),
          QuerySourceSparql.getOperationUndefs(operation),
        ),
      };
    }
    const { count, variables, undefs } = await prepare();
    return {
      state: new MetadataValidationState(),
      cardinality: { type: 'exact', value: count },
      variables: describeVariables(variables, undefs),
    };
  }

  private mode(context: IActionContext): ReteMode {
    return context.get(KeysRete.mode) ?? 'pushdown';
  }

  private async serialize(operation: Algebra.Operation, context: IActionContext): Promise<string> {
    const { query } = await this.args.mediatorQuerySerialize.mediate({
      queryFormat: { language: 'sparql', version: '1.2' },
      operation,
      newlines: false,
      indentWidth: 0,
      context,
    });
    return query;
  }

  private queryOptions(context: IActionContext): { limits?: ReteQueryLimits; unionDefault?: boolean } {
    const limits = context.get(KeysRete.limits);
    const unionDefault = context.get(KeysQueryOperation.unionDefaultGraph);
    return {
      ...limits ? { limits } : {},
      ...unionDefault ? { unionDefault } : {},
    };
  }

  /** Runs a SELECT to a result handle. rete is synchronous: the event loop waits meanwhile. */
  private run(sparql: string, kind: 'select' | 'bound', context: IActionContext): ReteResultRows {
    const started = performance.now();
    const before = this.graph.stats();
    const rows = this.graph.queryRows(sparql, this.queryOptions(context));
    this.report(context, { kind, sparql, ms: performance.now() - started, rows: rows.length }, before);
    return rows;
  }

  private report(
    context: IActionContext,
    entry: Omit<IReteQueryLog, 'bytes' | 'requests'>,
    before: { bytes: number; requests: number } | null,
  ): void {
    // Shown by Comunica's physical query plan (explain), as for SPARQL endpoints.
    context.get(KeysInitQuery.physicalQueryPlanNode)?.appendMetadata({ sourceQuery: entry.sparql });
    const onQuery = context.get(KeysRete.onQuery);
    if (onQuery) {
      const after = this.graph.stats();
      onQuery({
        ...entry,
        bytes: before && after ? after.bytes - before.bytes : 0,
        requests: before && after ? after.requests - before.requests : 0,
      });
    }
  }

  private toBindings(row: Record<string, ReteTerm>): RDF.Bindings {
    return this.args.bindingsFactory.bindings(Object.entries(row)
      .map(([ name, term ]): [RDF.Variable, RDF.Term] => [ this.args.dataFactory.variable(name), this.term(term) ]));
  }

  private term(term: ReteTerm): RDF.Term {
    return toRdfjsTerm(this.args.dataFactory, term, this.args.parseToken);
  }
}

/**
 * The rows of one result handle, decoded a page at a time as Comunica pulls
 * them. The query runs on the first read or metadata request, and the
 * handle is freed when the iterator ends, also when it is closed early.
 */
class ResultRowsIterator extends BufferedIterator<RDF.Bindings> {
  private prepared: Promise<IPrepared> | undefined;
  private offset = 0;
  private freed = false;

  public constructor(
    private readonly start: () => Promise<IPrepared>,
    private readonly toBindings: (row: Record<string, ReteTerm>) => RDF.Bindings,
  ) {
    super({ autoStart: false, maxBufferSize: PAGE_SIZE });
  }

  /** The query, run once. */
  public prepare(): Promise<IPrepared> {
    this.prepared ??= this.start();
    return this.prepared;
  }

  public override _read(count: number, done: () => void): void {
    this.prepare().then(({ rows, count: total }) => {
      if (this.offset >= total) {
        this.close();
        return done();
      }
      const page = rows.page(this.offset, Math.max(count, PAGE_SIZE));
      this.offset += page.length;
      for (const row of page) {
        this._push(this.toBindings(row));
      }
      done();
    }, (error: Error) => {
      this.destroy(error);
      done();
    });
  }

  protected override _end(destroy?: boolean): void {
    super._end(destroy);
    this.prepared?.then(({ rows }) => {
      if (!this.freed) {
        this.freed = true;
        rows.free();
      }
    }, () => {
      // The query failed: there is no handle to free.
    });
  }
}
