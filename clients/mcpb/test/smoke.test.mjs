// Drive the built server exactly as Claude Desktop does: spawn it, speak MCP
// over stdio, call every tool. Covers the two paths that matter — a LOCAL
// .rete read lazily off disk, and a PUBLISHED one read over HTTP Range.
import assert from "node:assert/strict";
import { mkdtemp, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { build } from "rete-graph";

const here = dirname(fileURLToPath(import.meta.url));
const SERVER = join(here, "..", "build", "server", "index.mjs");
const TURTLE = `@prefix rdfs: <http://www.w3.org/2000/01/rdf-schema#> .
@prefix ex: <https://example.org/> .
ex:ada a ex:Person ; rdfs:label "Ada Lovelace" ; ex:knows ex:charles .
ex:charles a ex:Person ; rdfs:label "Charles Babbage" .
`;

/** A granted folder holding one real .rete file. */
async function fixture() {
  const dir = await mkdtemp(join(tmpdir(), "rete-mcpb-"));
  await writeFile(join(dir, "people.rete"), await build(TURTLE, "ttl"));
  return dir;
}

/**
 * A client wired to a freshly spawned server. Closing is registered on the
 * test context, so a failing assertion still reaps the child process (an
 * orphan would keep the whole test file alive until it times out).
 */
async function connect(t, dir) {
  const client = new Client({ name: "smoke", version: "0" });
  await client.connect(
    new StdioClientTransport({ command: process.execPath, args: [SERVER, dir] }),
  );
  t.after(() => client.close());
  return client;
}

const payload = (result) => {
  assert.ok(!result.isError, `tool errored: ${result.content?.[0]?.text}`);
  return JSON.parse(result.content[0].text);
};

test("serves the declared tools", async (t) => {
  const client = await connect(t, await fixture());
  const { tools } = await client.listTools();
  const names = tools.map((t) => t.name).sort();
  assert.deepEqual(names, [
    "about",
    "build_rete",
    "cancel_query",
    "dataset_card",
    "dataset_schema",
    "describe_entity",
    "example_queries",
    "find_entities",
    "gql_query",
    "graph_view",
    "graph_view_edit",
    "graph_view_expand",
    "graph_view_labels",
    "graph_view_search",
    "graph_view_state",
    "graph_view_sync",
    "graph_view_update",
    "graph_view_upload",
    "list_datasets",
    "load_rdf",
    "query_result",
    "query_status",
    "sparql_query",
    "start_query",
    "validate_shacl",
  ]);
});

test("says which version it is, who made it, and what it bundles", async (t) => {
  const client = await connect(t, await fixture());
  const about = payload(await client.callTool({ name: "about", arguments: {} }));
  const manifest = JSON.parse(await readFile(join(here, "..", "build", "manifest.json"), "utf8"));
  assert.equal(about.version, manifest.version);
  assert.match(about.build.date, /^\d{4}-\d{2}-\d{2}$/);
  assert.equal(about.author.name, "Carlos Vivar Rios");
  assert.equal(about.cite.doi, "10.5281/zenodo.21546287");
  assert.equal(about.links.repository, "https://github.com/caviri/rete");
  const cytoscape = about.credits.find((c) => c.name === "cytoscape");
  assert.equal(cytoscape.license, "MIT");
  assert.match(cytoscape.version, /^\d+\.\d+\.\d+$/);
  assert.ok(about.credits.some((c) => c.name === "@dagrejs/dagre"));
  // The agent reads the version without a call, too.
  assert.match(client.getInstructions(), new RegExp(`This is rete-graphs ${manifest.version.replaceAll(".", "\\.")}`));
});

test("queries a local graph lazily, by file name", async (t) => {
  const dir = await fixture();
  const client = await connect(t, dir);

  const listed = payload(await client.callTool({ name: "list_datasets", arguments: {} }));
  assert.equal(listed.local.length, 1);
  assert.equal(listed.local[0].key, "people");
  assert.ok(listed.published.length > 0, "the catalogue snapshot should be bundled");

  const rows = payload(
    await client.callTool({
      name: "sparql_query",
      arguments: {
        dataset: "people",
        query:
          'SELECT ?l WHERE { ?s <http://www.w3.org/2000/01/rdf-schema#label> ?l } ORDER BY ?l',
      },
    }),
  );
  assert.equal(rows.count, 2);
  assert.equal(rows.rows[0].l, "Ada Lovelace");
  assert.equal(rows.stats.where, "local file (lazy byte-range reads)");
  assert.ok(rows.stats.bytesRead > 0);

  const found = payload(
    await client.callTool({ name: "find_entities", arguments: { dataset: "people", text: "Ada" } }),
  );
  assert.equal(found.hits[0].subject, "https://example.org/ada");

  const described = payload(
    await client.callTool({
      name: "describe_entity",
      arguments: { dataset: "people", iri: "https://example.org/charles" },
    }),
  );
  assert.ok(described.incoming.some((s) => s.p === "https://example.org/knows"));

});

test("gql_query resolves names in the graph and shows its SPARQL", async (t) => {
  const client = await connect(t, await fixture());
  const answer = payload(
    await client.callTool({
      name: "gql_query",
      arguments: {
        dataset: "people",
        query: "MATCH (p:Person)-[:KNOWS]->(f:Person) RETURN p.`rdfs:label` AS who, f.`rdfs:label` AS friend",
      },
    }),
  );
  assert.equal(answer.language, "GQL");
  assert.match(answer.sparql, /<https:\/\/example\.org\/knows>/);
  assert.equal(answer.count, 1);
  assert.deepEqual(answer.rows[0], { who: "Ada Lovelace", friend: "Charles Babbage" });

  const bad = await client.callTool({
    name: "gql_query",
    arguments: { dataset: "people", query: "MATCH (a)-[:hates]->(b) RETURN b" },
  });
  assert.ok(bad.isError);
  assert.match(bad.content[0].text, /no edge label named `hates`/);
});

test("a FILTER type error reaches the agent as a warning, not just 0 rows", async (t) => {
  const client = await connect(t, await fixture());
  const ask = (query) =>
    client.callTool({ name: "sparql_query", arguments: { dataset: "people", query } });
  const RDFS = "PREFIX rdfs: <http://www.w3.org/2000/01/rdf-schema#> ";

  // CONTAINS on an IRI: still 0 rows (spec-correct), plus the reason.
  const bad = await ask(`${RDFS}SELECT ?s WHERE { ?s rdfs:label ?l FILTER(CONTAINS(?s, "ada")) }`);
  const body = payload(bad);
  assert.equal(body.count, 0);
  assert.equal(body.warnings.length, 1);
  assert.equal(body.warnings[0].function, "CONTAINS");
  assert.equal(body.warnings[0].argKind, "iri");
  assert.equal(body.warnings[0].argument, 1);
  // ...and in plain words, in the tool text the model reads.
  const line = bad.content[1]?.text ?? "";
  assert.match(line, /^0 rows\. 1 FILTER type error/);
  assert.match(line, /CONTAINS received an IRI as argument 1/);
  assert.match(line, /STR\(\)/);

  // The fix the warning names returns the row, with no warning.
  const good = await ask(`${RDFS}SELECT ?s WHERE { ?s rdfs:label ?l FILTER(CONTAINS(STR(?s), "ada")) }`);
  assert.equal(payload(good).count, 1);
  assert.equal(payload(good).warnings, undefined);
  assert.equal(good.content.length, 1);

  // A case miss gets a marked hint, not an error.
  const cased = await ask(`${RDFS}SELECT ?s WHERE { ?s rdfs:label ?l FILTER(CONTAINS(?l, "ada")) }`);
  assert.equal(payload(cased).warnings[0].severity, "hint");
  assert.match(cased.content[1].text, /^0 rows\. Hint: .*case-sensitive/);

  // A comparison with no defined operator (a string against a number) is a
  // type error about the PAIR of operands, said as such.
  const cmp = await ask(`${RDFS}SELECT ?s WHERE { ?s rdfs:label ?l FILTER(?l > 3) }`);
  assert.equal(payload(cmp).count, 0);
  assert.equal(payload(cmp).warnings[0].argKind, "incomparable");
  assert.equal(payload(cmp).warnings[0].argument, 0);
  assert.match(cmp.content[1].text, /> compared two values SPARQL cannot compare \(2 rows, e\.g\. /);
  assert.match(cmp.content[1].text, /xsd:integer\(\?x\)/);

  // ASK goes through the same channel.
  const asked = await ask(`${RDFS}ASK { ?s rdfs:label ?l FILTER(STRSTARTS(?s, "https")) }`);
  assert.equal(payload(asked).boolean, false);
  assert.match(asked.content[1].text, /^ASK = false\. 1 FILTER type error: STRSTARTS/);
});

test("refuses a path outside the granted folders", async (t) => {
  const client = await connect(t, await fixture());
  const result = await client.callTool({
    name: "sparql_query",
    arguments: { dataset: "/etc/passwd", query: "ASK { ?s ?p ?o }" },
  });
  assert.ok(result.isError);
  assert.match(result.content[0].text, /outside the directories/);
});

test("builds a graph offline and queries it straight away", async (t) => {
  const dir = await fixture();
  const client = await connect(t, dir);

  const built = payload(
    await client.callTool({
      name: "build_rete",
      arguments: { rdf: TURTLE, output_path: "fresh", format: "ttl" },
    }),
  );
  assert.equal(built.dataset, "fresh");
  assert.equal(built.info.quads, 5);

  const asked = payload(
    await client.callTool({
      name: "sparql_query",
      arguments: { dataset: "fresh", query: "ASK { ?s a <https://example.org/Person> }" },
    }),
  );
  assert.equal(asked.boolean, true);
});

test("validates SHACL shapes", async (t) => {
  const client = await connect(t, await fixture());
  const report = payload(
    await client.callTool({
      name: "validate_shacl",
      arguments: {
        dataset: "people",
        shapes: `@prefix sh: <http://www.w3.org/ns/shacl#> .
@prefix ex: <https://example.org/> .
@prefix rdfs: <http://www.w3.org/2000/01/rdf-schema#> .
[] a sh:NodeShape ; sh:targetClass ex:Person ;
   sh:property [ sh:path rdfs:label ; sh:minCount 1 ] .`,
      },
    }),
  );
  assert.equal(report.report.conforms, true);
});

test("reads a published graph over HTTP Range", { concurrency: 1 }, async (t) => {
  const client = await connect(t, await fixture());

  const card = payload(
    await client.callTool({ name: "dataset_card", arguments: { dataset: "boe" } }),
  );
  assert.match(card.card.title, /BOE/);
  // The card tier is index-free: a couple of small reads, not the whole file.
  assert.ok(card.stats.fractionRead < 0.5, `read too much for a card: ${card.stats.fractionRead}`);
  assert.equal(card.stats.requests, 2);
  assert.equal(card.capabilities.schema, true);
  assert.equal(card.capabilities.name_search, true);

  const schema = payload(
    await client.callTool({ name: "dataset_schema", arguments: { dataset: "boe" } }),
  );
  assert.ok(schema.classes.length > 0);

  const examples = payload(
    await client.callTool({ name: "example_queries", arguments: { dataset: "boe" } }),
  );
  assert.ok(examples.queries.length > 0, "boe ships example queries");

});

test("says what each graph supports, and answers honestly where an index is missing", { concurrency: 1 }, async (t) => {
  const client = await connect(t, await fixture());
  const call = async (name, args) => payload(await client.callTool({ name, arguments: args }));

  // crossref: 66 GB, built for size — no schema pyramid, so no name index.
  // Saying so costs the header and the card, not the 100 MB open.
  const card = await call("dataset_card", { dataset: "crossref" });
  assert.equal(card.capabilities.schema, false);
  assert.equal(card.capabilities.name_search, false);
  assert.match(card.supports, /schema \(dataset_schema\): no/);
  assert.ok(card.stats.bytesRead < 1_000_000, `a card read ${card.stats.bytesRead} bytes`);
  assert.equal(card.stats.requests, 2);

  const schema = await call("dataset_schema", { dataset: "crossref" });
  assert.equal(schema.from, "card");
  assert.match(schema.note, /no schema pyramid/);
  assert.ok(schema.stats.bytesRead < 1_000_000);

  const found = await call("find_entities", { dataset: "crossref", text: "Nature" });
  assert.deepEqual(found.hits, []);
  assert.deepEqual(found.searched, []);
  assert.match(found.note, /no name index and no full-text index, so nothing was searched/);
  assert.match(found.note, /SPARQL/);

  // A file built with --text-index says so — in the catalogue too.
  const plaza = await call("dataset_card", { dataset: "imaging-plaza" });
  assert.equal(plaza.capabilities.full_text_search, true);
  const listed = await call("list_datasets", { query: "imaging-plaza" });
  assert.equal(listed.published.find((d) => d.key === "imaging-plaza").full_text_search, true);
});

test("a local graph's card says what it supports", async (t) => {
  const client = await connect(t, await fixture());
  const card = payload(await client.callTool({ name: "dataset_card", arguments: { dataset: "people" } }));
  assert.equal(card.capabilities.schema, true);
  assert.equal(card.capabilities.name_search, true);
  assert.equal(card.capabilities.full_text_search, false);
  assert.equal(card.stats.where, "local file (lazy byte-range reads)");
  // Found by name, with the search that ran named.
  const found = payload(await client.callTool({ name: "find_entities", arguments: { dataset: "people", text: "Ada" } }));
  assert.equal(found.hits[0].subject, "https://example.org/ada");
  assert.deepEqual(found.searched, ["label-prefix"]);
  const none = payload(await client.callTool({ name: "find_entities", arguments: { dataset: "people", text: "Zelda" } }));
  assert.match(none.note, /nothing matched in the label-prefix search \(the file has no full-text index\)/);
});

test("says something useful about a sharded dataset", async (t) => {
  const client = await connect(t, await fixture());
  const result = await client.callTool({
    name: "dataset_card",
    arguments: { dataset: "wikidata-xxl" },
  });
  assert.ok(result.isError);
  // Not "unknown dataset": it exists, it just isn't one file.
  assert.match(result.content[0].text, /published as 6 shards/);
  assert.match(result.content[0].text, /https:\/\/.*\.rete/);
});

test("suggests near matches for an unknown name", async (t) => {
  const client = await connect(t, await fixture());
  const result = await client.callTool({
    name: "dataset_schema",
    arguments: { dataset: "peopl" },
  });
  assert.ok(result.isError);
  assert.match(result.content[0].text, /Did you mean: people/);
});

// --- RDF 1.2 ----------------------------------------------------------------

const TTL12 = `@prefix ex: <https://example.org/> .
ex:ada ex:says <<( ex:charles ex:knows ex:ada )>> .
ex:ada ex:knows ex:charles {| ex:since "1833" |} .
`;

test("builds RDF 1.2 Turtle and TriG when asked, and says how by default", async (t) => {
  const client = await connect(t, await fixture());

  // The default reader is RDF 1.2, exactly as `rete build`; RDF 1.2 input
  // through the rdf-star opt-out is refused naming the way back.
  const refused = await client.callTool({
    name: "build_rete",
    arguments: { rdf: TTL12, output_path: "star", format: "ttl", quoted_triple_syntax: "rdf-star" },
  });
  assert.ok(refused.isError);
  assert.match(refused.content[0].text, /rdf12/);

  const built = payload(
    await client.callTool({
      name: "build_rete",
      arguments: { rdf: TTL12, output_path: "rdf12", format: "ttl" },
    }),
  );
  // A triple term; the annotated triple + its reifier + the annotation.
  assert.equal(built.info.quads, 4);

  const trig = payload(
    await client.callTool({
      name: "build_rete",
      arguments: {
        rdf: `@prefix ex: <https://example.org/> .\nex:g { ${TTL12.split("\n").slice(1).join("\n")} }\n`,
        output_path: "rdf12-trig",
        format: "trig",
      },
    }),
  );
  assert.equal(trig.info.quads, 4);
  assert.equal(trig.info.namedGraphs, 1);
});

test("the dataset card says whether a graph holds quoted triples", async (t) => {
  const { wasm } = await import("rete-graph");
  const dir = await fixture();
  const nt = "<https://ex/c> <https://ex/states> << <https://ex/a> <https://ex/p> <https://ex/b> >> .\n";
  await writeFile(join(dir, "quoted.rete"), wasm.build_with_card(nt, "nt", '{"title":"Quoted"}'));
  const client = await connect(t, dir);
  const { card } = payload(
    await client.callTool({ name: "dataset_card", arguments: { dataset: "quoted" } }),
  );
  assert.deepEqual(card.signals.quoted_triples, {
    present: true,
    export_surfaces: ["rdf12", "rdf-star"],
    export_default: "rdf12",
  });
});

test("blank nodes of two builds stay distinct", async (t) => {
  const client = await connect(t, await fixture());
  const labels = [];
  for (const [name, syntax] of [["b1", "rdf12"], ["b2", "rdf-star"]]) {
    payload(
      await client.callTool({
        name: "build_rete",
        arguments: { rdf: '[] <https://ex/p> "x" .', output_path: name, quoted_triple_syntax: syntax },
      }),
    );
    const rows = payload(
      await client.callTool({
        name: "sparql_query",
        arguments: { dataset: name, query: 'SELECT ?s WHERE { ?s <https://ex/p> "x" }' },
      }),
    );
    labels.push(...rows.rows.map((r) => r.s));
  }
  assert.equal(labels.length, 2, String(labels));
  assert.ok(labels.every((l) => /^_:\S+$/.test(l)), String(labels));
  assert.notEqual(labels[0], labels[1], `blank nodes collided: ${labels}`);
});

test("rebuilding a file under the same name serves the new bytes", async (t) => {
  const client = await connect(t, await fixture());
  const count = async () =>
    payload(
      await client.callTool({
        name: "sparql_query",
        arguments: { dataset: "again", query: "SELECT ?s WHERE { ?s ?p ?o }" },
      }),
    ).count;
  const rebuild = async (rdf) =>
    payload(await client.callTool({ name: "build_rete", arguments: { rdf, output_path: "again", format: "nt" } }));

  await rebuild("<https://ex/a> <https://ex/p> <https://ex/b> .");
  assert.equal(await count(), 1);
  await rebuild("<https://ex/a> <https://ex/p> <https://ex/b> .\n<https://ex/c> <https://ex/p> <https://ex/d> .");
  assert.equal(await count(), 2, "a stale graph answered for the rebuilt file");
});
