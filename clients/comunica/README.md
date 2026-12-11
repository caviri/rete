# rete-graph-comunica

Query `.rete` files with [Comunica](https://comunica.dev). The package adds a
query-source-identify actor for `.rete` files to Comunica 5, and ships an
engine built with it.

Comunica plans the query. Every part of it that touches only one `.rete` file
goes to rete's own engine as SPARQL, and rete reads just the byte ranges it
needs, over HTTP or from disk. Comunica joins what different files, SPARQL
endpoints or anything else it speaks send back.

```sh
npm install rete-graph-comunica
```

It is not on npm yet. Until its first publish, build it from this folder
([below](#build-and-test-from-the-repository)).

`rete-graph` comes with it, as a peer dependency. It needs Node 22.19 or later,
as Comunica 5's HTTP client does.

## Query

```js
import { QueryEngine } from "rete-graph-comunica";

const engine = new QueryEngine();
const bindings = await engine.queryBindings(`
  PREFIX ror: <https://w3id.org/rete/ror#>
  PREFIX rdfs: <http://www.w3.org/2000/01/rdf-schema#>
  SELECT ?org ?name ?city WHERE {
    ?org ror:countryCode "CH" ; rdfs:label ?name ; ror:locationName ?city .
  } LIMIT 10`, {
  sources: ["https://data.graphplaza.com/ror/ror-v1.54.rete"],
});
console.log(await bindings.toArray());
```

Or from the command line, with Comunica's usual options:

```sh
npx -p rete-graph-comunica comunica-sparql-rete \
  https://data.graphplaza.com/ror/ror-v1.54.rete \
  "SELECT * WHERE { ?s ?p ?o } LIMIT 5"
```

The actor takes these sources:

- a URL or a path ending in `.rete`;
- `{ type: "rete", value: url }`, for a URL without the suffix (Zenodo,
  Hugging Face, presigned links);
- `{ type: "rete", value: graph }`, a `Graph` you opened with `rete-graph`,
  for example from bytes.

Anything else goes to Comunica's other actors, so `.rete` files mix with SPARQL
endpoints, RDF files and the rest in one `sources` list.

## Options

Pass these by name in the query context:

| Key | What it does |
|---|---|
| `rete-graph-comunica:limits` | rete-graph `QueryLimits` for every query rete runs (`timeoutMs`, `maxFetchBytes`, `maxRowsHeld`, `maxResultRows`). Past one, the query fails with rete's `BudgetExceededError`. |
| `rete-graph-comunica:onQuery` | A function called after each query rete runs, with `{ kind, sparql, ms, rows, bytes, requests }`. |
| `rete-graph-comunica:mode` | `"pattern"` sends single triple patterns and lets Comunica do every join. It is much slower, and only useful for comparison. |

## In your own Comunica config

The actor ships as a Components.js module, like Comunica's own actors. Add it
to the identify bus before the hypermedia actor, which would otherwise
download the whole file:

```json
{
  "@context": [
    "https://linkedsoftwaredependencies.org/bundles/npm/@comunica/config-query-sparql/^5.0.0/components/context.jsonld"
  ],
  "import": [
    "ccqs:config/config-default-v5-4-1.json",
    "https://linkedsoftwaredependencies.org/bundles/npm/rete-graph-comunica/^0.0.0/config/query-source-identify/actors/rete.json"
  ]
}
```

That is `config/config-default.json`, the config this package's engine is
compiled from.

## Limits

- rete-graph reads remote files with synchronous requests (a worker thread does
  the fetch). While rete answers a subquery, Comunica's event loop waits. In a
  browser, use it in a Web Worker, or open the file from bytes.
- The planner's estimates come from the file's dataset card, read as VoID. A
  file without a card is queried to get exact counts.
- Joins across files are Comunica's, by bind joins that send VALUES blocks to
  rete. That works, but costs more than rete's own `SERVICE` federation; see
  [the measurements](https://caviri.github.io/rete/docs/comunica.html).

## Build and test from the repository

The tests run against the `rete-graph` built from the same checkout. Run them in
Docker, as the rest of the repository does.

```sh
cd clients/js
bash build-wasm.sh && npm ci && npm run build && npm pack
cd ../comunica
npm ci
npm run install:rete-graph   # unpacks ../js/rete-graph-<version>.tgz
npm run build                # tsc, Components.js files, engine-default.js
npm test
```
