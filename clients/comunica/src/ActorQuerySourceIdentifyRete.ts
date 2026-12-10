import type { ActorHttpInvalidateListenable, IActionHttpInvalidate } from '@comunica/bus-http-invalidate';
import type { MediatorMergeBindingsContext } from '@comunica/bus-merge-bindings-context';
import type { MediatorQuerySerialize } from '@comunica/bus-query-serialize';
import type {
  IActionQuerySourceIdentify,
  IActorQuerySourceIdentifyArgs,
  IActorQuerySourceIdentifyOutput,
} from '@comunica/bus-query-source-identify';
import { ActorQuerySourceIdentify } from '@comunica/bus-query-source-identify';
import { KeysInitQuery } from '@comunica/context-entries';
import type { IActorTest, TestResult } from '@comunica/core';
import { ActionContext, failTest, passTestVoid } from '@comunica/core';
import { AlgebraFactory } from '@comunica/utils-algebra';
import { BindingsFactory } from '@comunica/utils-bindings-factory';
import { QuerySourceRete } from './QuerySourceRete';
import type { ReteGraph, ReteModule } from './rete';
import { isReteGraph, loadRete } from './rete';

const URL_SCHEMES = new Set([ 'http:', 'https:', 'file:' ]);

function parseUrl(value: string): URL | undefined {
  try {
    const url = new URL(value);
    return URL_SCHEMES.has(url.protocol) ? url : undefined;
  } catch {
    return undefined;
  }
}

/** Whether a source string names a .rete file: an http(s) or file URL, or a path. */
export function looksLikeRete(value: string): boolean {
  const url = parseUrl(value);
  return (url ? url.pathname : value).toLowerCase().endsWith('.rete');
}

/**
 * A query-source-identify actor for .rete files.
 *
 * It claims `{ type: 'rete', value }`, a URL or path ending in `.rete`, and an
 * open rete-graph `Graph`. It has to run before the hypermedia actor, which
 * would download the whole file and try to parse it as RDF. A file is opened
 * once per engine, lazily: the header and directory first, then only the
 * byte ranges each query touches.
 */
export class ActorQuerySourceIdentifyRete extends ActorQuerySourceIdentify {
  public readonly mediatorMergeBindingsContext: MediatorMergeBindingsContext;
  public readonly mediatorQuerySerialize: MediatorQuerySerialize;
  public readonly httpInvalidator: ActorHttpInvalidateListenable;
  private readonly graphs = new Map<string, Promise<ReteGraph>>();

  public constructor(args: IActorQuerySourceIdentifyReteArgs) {
    super(args);
    this.mediatorMergeBindingsContext = args.mediatorMergeBindingsContext;
    this.mediatorQuerySerialize = args.mediatorQuerySerialize;
    this.httpInvalidator = args.httpInvalidator;
    this.httpInvalidator.addInvalidateListener(({ url }: IActionHttpInvalidate) => {
      if (url) {
        this.graphs.delete(url);
      } else {
        this.graphs.clear();
      }
    });
  }

  public async test(action: IActionQuerySourceIdentify): Promise<TestResult<IActorTest>> {
    const { type, value } = action.querySourceUnidentified;
    if (type !== undefined && type !== 'rete') {
      return failTest(`${this.name} only identifies rete sources`);
    }
    if (isReteGraph(value)) {
      return passTestVoid();
    }
    if (typeof value !== 'string') {
      return failTest(`${this.name} needs a URL, a path or an open rete-graph Graph`);
    }
    if (type !== 'rete' && !looksLikeRete(value)) {
      return failTest(`${this.name}: ${value} does not end in .rete (pass { type: 'rete', value } for such a source)`);
    }
    return passTestVoid();
  }

  public async run(action: IActionQuerySourceIdentify): Promise<IActorQuerySourceIdentifyOutput> {
    const { value, context: sourceContext } = action.querySourceUnidentified;
    const rete = await loadRete();
    const graph = isReteGraph(value) ? value : await this.open(<string> value, rete);
    const dataFactory = action.context.getSafe(KeysInitQuery.dataFactory);
    const source = new QuerySourceRete(graph, {
      dataFactory,
      algebraFactory: new AlgebraFactory(dataFactory),
      bindingsFactory: await BindingsFactory.create(this.mediatorMergeBindingsContext, action.context, dataFactory),
      mediatorQuerySerialize: this.mediatorQuerySerialize,
      parseToken: token => rete.Term.parse(token),
    });
    return {
      querySource: {
        source,
        context: sourceContext ?? new ActionContext(),
      },
    };
  }

  /** The open file for a URL or path, opened once. */
  private open(value: string, rete: ReteModule): Promise<ReteGraph> {
    let graph = this.graphs.get(value);
    if (!graph) {
      graph = (async() => rete.open(parseUrl(value) ? value : (await import('node:url')).pathToFileURL(value).href))();
      this.graphs.set(value, graph);
      // A failed open is not kept: the next query tries again.
      graph.catch(() => {
        if (this.graphs.get(value) === graph) {
          this.graphs.delete(value);
        }
      });
    }
    return graph;
  }
}

export interface IActorQuerySourceIdentifyReteArgs extends IActorQuerySourceIdentifyArgs {
  /**
   * A mediator for creating binding context merge handlers
   */
  mediatorMergeBindingsContext: MediatorMergeBindingsContext;
  /**
   * A mediator that turns query operations back into SPARQL text, for rete to run
   */
  mediatorQuerySerialize: MediatorQuerySerialize;
  /**
   * An actor that listens to HTTP invalidation events: an invalidated URL is opened again
   * @default {<default_invalidator> a <npmd:@comunica/bus-http-invalidate/^5.0.0/components/ActorHttpInvalidateListenable.jsonld#ActorHttpInvalidateListenable>}
   */
  httpInvalidator: ActorHttpInvalidateListenable;
}
