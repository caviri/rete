import { QueryEngineBase } from '@comunica/actor-init-query';
import type { ActorInitQueryBase } from '@comunica/actor-init-query';

// The engine compiled from config/config-default.json at build time.
// eslint-disable-next-line ts/no-require-imports
const engineDefault: () => ActorInitQueryBase = require('../engine-default.js');

/**
 * Comunica SPARQL with .rete files as sources: `@comunica/query-sparql`'s
 * default engine plus the rete query-source-identify actor.
 */
export class QueryEngine extends QueryEngineBase {
  public constructor(engine: ActorInitQueryBase = engineDefault()) {
    super(engine);
  }
}
