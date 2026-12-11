// The engine end to end: Comunica over .rete files served with HTTP range
// requests, read from disk, or opened in memory.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, test } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";

import { init, open, wasm } from "rete-graph";

import { serveBytes } from "../../js/test/range-server.mjs";

import comunica from "../lib/index.js";

const { QueryEngine, KeysRete } = comunica;

const RDF = "http://www.w3.org/1999/02/22-rdf-syntax-ns#";
const RDFS = "http://www.w3.org/2000/01/rdf-schema#";

// People, one named graph, and literals with a datatype, a language and a direction.
const PEOPLE = [
  `<urn:x:alice> <${RDF}type> <urn:x:Person> .`,
  `<urn:x:alice> <${RDFS}label> "Alice" .`,
  '<urn:x:alice> <urn:x:age> "42"^^<http://www.w3.org/2001/XMLSchema#integer> .',
  `<urn:x:bob> <${RDF}type> <urn:x:Person> .`,
  `<urn:x:bob> <${RDFS}label> "Bob"@en .`,
  "<urn:x:bob> <urn:x:age> \"35\"^^<http://www.w3.org/2001/XMLSchema#integer> .",
  "<urn:x:bob> <urn:x:knows> <urn:x:alice> .",
  `<urn:x:carol> <${RDF}type> <urn:x:Person> .`,
  `<urn:x:carol> <${RDFS}label> "Carol"@ar--rtl .`,
  "<urn:x:carol> <urn:x:knows> <urn:x:bob> .",
  "<urn:x:carol> <urn:x:says> <<( <urn:x:bob> <urn:x:knows> <urn:x:alice> )>> .",
  "<urn:x:alice> <urn:x:reviewed> <urn:x:paper1> <urn:x:graph:reviews> .",
].join("\n");

// Papers, in a second file, pointing at people in the first.
const PAPERS = [
  "<urn:x:paper1> <urn:x:title> \"One\" .",
  "<urn:x:paper1> <urn:x:author> <urn:x:alice> .",
  "<urn:x:paper2> <urn:x:title> \"Two\" .",
  "<urn:x:paper2> <urn:x:author> <urn:x:bob> .",
  "<urn:x:paper3> <urn:x:title> \"Three\" .",
  "<urn:x:paper3> <urn:x:author> <urn:x:dave> .",
].join("\n");

const PREFIXES = `PREFIX rdf: <${RDF}> PREFIX rdfs: <${RDFS}> PREFIX x: <urn:x:>`;

let people;
let papers;
let peopleBytes;
let dir;

// With a derived card (predicates and classes), as `rete build --card` writes:
// Comunica's planner reads it as VoID to decide which file can answer what.
async function build(text, format) {
  await init();
  return wasm.build_with_derived_card(text, format, "");
}

before(async () => {
  peopleBytes = await build(PEOPLE, "nq");
  people = await serveBytes(peopleBytes);
  papers = await serveBytes(await build(PAPERS, "nt"));
  papers.url = papers.url.replace("graph.rete", "papers.rete");
  dir = mkdtempSync(join(tmpdir(), "rete-comunica-"));
  writeFileSync(join(dir, "people.rete"), peopleBytes);
});

after(async () => {
  await people?.close();
  await papers?.close();
  rmSync(dir, { recursive: true, force: true });
});

/** Runs a SELECT and returns its rows as { variable: "Type:value" } objects, sorted. */
async function select(engine, query, context) {
  const bindings = await (await engine.queryBindings(`${PREFIXES} ${query}`, context)).toArray();
  return sortRows(bindings.map((b) => Object.fromEntries([...b].map(([v, t]) => [v.value, `${t.termType}:${t.value}`]))));
}

function sortRows(rows) {
  return rows.map((r) => JSON.stringify(Object.fromEntries(Object.entries(r).sort()))).sort();
}

const KIND = { iri: "NamedNode", literal: "Literal", bnode: "BlankNode", triple: "Quad" };

/** The same query run by rete alone, in the same shape. */
async function reteAlone(bytes, query) {
  const graph = await open(bytes);
  return sortRows(graph.query(`${PREFIXES} ${query}`).map((row) =>
    Object.fromEntries(Object.entries(row).map(([v, t]) => [v, `${KIND[t.kind]}:${t.value}`]))));
}

/** A context that records every query rete runs. */
function recording(sources, extra = {}) {
  const log = [];
  return { log, context: { sources, [KeysRete.onQuery.name]: (entry) => log.push(entry), ...extra } };
}

test("a .rete URL: the whole query runs inside rete, as one query", async () => {
  const { log, context } = recording([people.url]);
  const rows = await select(new QueryEngine(), `SELECT ?who ?label WHERE {
    ?who a x:Person ; rdfs:label ?label ; x:knows ?someone .
  }`, context);
  assert.deepEqual(rows, sortRows([
    { who: "NamedNode:urn:x:bob", label: "Literal:Bob" },
    { who: "NamedNode:urn:x:carol", label: "Literal:Carol" },
  ]));
  const selects = log.filter((entry) => entry.kind === "select");
  assert.equal(selects.length, 1, JSON.stringify(log, null, 1));
  assert.ok((await people.stats()).requests > 0, "the file is read over HTTP");
});

test("answers match rete alone", async () => {
  const queries = [
    "SELECT ?s ?p ?o WHERE { ?s ?p ?o FILTER(?p != x:says) }",
    "SELECT ?who ?age WHERE { ?who a x:Person OPTIONAL { ?who x:age ?age } }",
    "SELECT ?who WHERE { ?who x:age ?age FILTER(?age > 40) }",
    "SELECT ?who (COUNT(?k) AS ?n) WHERE { ?who x:knows ?k } GROUP BY ?who",
    "SELECT ?label WHERE { ?who rdfs:label ?label } ORDER BY ?label LIMIT 2",
    "SELECT ?x WHERE { { ?x x:knows x:alice } UNION { ?x x:age 42 } }",
    "SELECT ?who WHERE { ?who a x:Person MINUS { ?who x:knows ?k } }",
    "SELECT DISTINCT ?type WHERE { ?s a ?type }",
  ];
  const engine = new QueryEngine();
  for (const query of queries) {
    assert.deepEqual(await select(engine, query, { sources: [people.url] }), await reteAlone(peopleBytes, query), query);
  }
});

test("terms keep their datatype, language, direction and triple terms", async () => {
  const bindings = await (await new QueryEngine().queryBindings(`${PREFIXES}
    SELECT ?age ?en ?ar ?said WHERE {
      x:alice x:age ?age . x:bob rdfs:label ?en . x:carol rdfs:label ?ar ; x:says ?said .
    }`, { sources: [people.url] })).toArray();
  assert.equal(bindings.length, 1);
  const row = bindings[0];
  assert.equal(row.get("age").datatype.value, "http://www.w3.org/2001/XMLSchema#integer");
  assert.equal(row.get("en").language, "en");
  assert.equal(row.get("ar").language, "ar");
  assert.equal(row.get("ar").direction, "rtl");
  const said = row.get("said");
  assert.equal(said.termType, "Quad");
  assert.deepEqual([said.subject.value, said.predicate.value, said.object.value], ["urn:x:bob", "urn:x:knows", "urn:x:alice"]);
});

test("named graphs", async () => {
  const engine = new QueryEngine();
  assert.deepEqual(
    await select(engine, "SELECT ?paper WHERE { GRAPH <urn:x:graph:reviews> { x:alice x:reviewed ?paper } }", { sources: [people.url] }),
    sortRows([{ paper: "NamedNode:urn:x:paper1" }]),
  );
  assert.deepEqual(await select(engine, "SELECT ?paper WHERE { x:alice x:reviewed ?paper }", { sources: [people.url] }), []);
  assert.deepEqual(
    await select(engine, "SELECT ?paper WHERE { x:alice x:reviewed ?paper }", { sources: [people.url], unionDefaultGraph: true }),
    sortRows([{ paper: "NamedNode:urn:x:paper1" }]),
  );
});

test("two files: Comunica joins what each file answers", async () => {
  const { log, context } = recording([people.url, papers.url]);
  const rows = await select(new QueryEngine(), `SELECT ?title ?label WHERE {
    ?paper x:title ?title ; x:author ?author .
    ?author rdfs:label ?label .
  }`, context);
  assert.deepEqual(rows, sortRows([
    { title: "Literal:One", label: "Literal:Alice" },
    { title: "Literal:Two", label: "Literal:Bob" },
  ]));
  // The card tells Comunica that only papers.rete has titles and authors, so
  // it sends both patterns there as one query, and joins people.rete to it.
  assert.ok(
    log.some((entry) => entry.sparql.includes("<urn:x:title>") && entry.sparql.includes("<urn:x:author>")),
    JSON.stringify(log, null, 1),
  );
  assert.ok(!log.some((entry) => entry.sparql.includes("<urn:x:title>") && entry.rows === 0), JSON.stringify(log, null, 1));
});

test("ASK and CONSTRUCT", async () => {
  const engine = new QueryEngine();
  assert.equal(await engine.queryBoolean(`${PREFIXES} ASK { x:bob x:knows x:alice }`, { sources: [people.url] }), true);
  assert.equal(await engine.queryBoolean(`${PREFIXES} ASK { x:alice x:knows x:bob }`, { sources: [people.url] }), false);
  const quads = await (await engine.queryQuads(
    `${PREFIXES} CONSTRUCT { ?b x:knownBy ?a } WHERE { ?a x:knows ?b }`,
    { sources: [people.url] },
  )).toArray();
  assert.deepEqual(quads.map((q) => `${q.subject.value} ${q.object.value}`).sort(), ["urn:x:alice urn:x:bob", "urn:x:bob urn:x:carol"]);
});

test("a path, a file URL, an open Graph, and a URL without the suffix", async () => {
  const query = "SELECT ?who WHERE { ?who x:knows x:alice }";
  const expected = sortRows([{ who: "NamedNode:urn:x:bob" }]);
  const engine = new QueryEngine();
  const path = join(dir, "people.rete");
  assert.deepEqual(await select(engine, query, { sources: [path] }), expected, "path");
  assert.deepEqual(await select(engine, query, { sources: [pathToFileURL(path).href] }), expected, "file URL");
  assert.deepEqual(await select(engine, query, { sources: [{ type: "rete", value: await open(peopleBytes) }] }), expected, "Graph");
  const bare = people.url.replace(/\.rete$/u, "");
  assert.deepEqual(await select(engine, query, { sources: [{ type: "rete", value: bare }] }), expected, "typed URL");
});

test("limits stop a query with rete's error", async () => {
  await assert.rejects(
    select(new QueryEngine(), "SELECT ?s ?p ?o WHERE { ?s ?p ?o }", {
      sources: [people.url],
      [KeysRete.limits.name]: { maxResultRows: 2 },
    }),
    /maxResultRows|budget/iu,
  );
});

test("pattern mode gives the same rows with many more rete queries", async () => {
  const query = "SELECT ?who ?label WHERE { ?who a x:Person ; rdfs:label ?label ; x:knows ?someone }";
  const pushdown = recording([people.url]);
  const pattern = recording([people.url], { [KeysRete.mode.name]: "pattern" });
  const engine = new QueryEngine();
  assert.deepEqual(await select(engine, query, pattern.context), await select(engine, query, pushdown.context));
  assert.ok(pattern.log.length > pushdown.log.length, `${pattern.log.length} vs ${pushdown.log.length}`);
});

test("the comunica-sparql-rete command", () => {
  const bin = fileURLToPath(new URL("../bin/query.js", import.meta.url));
  const out = execFileSync(process.execPath, [bin, join(dir, "people.rete"), `${PREFIXES} SELECT ?label WHERE { x:alice rdfs:label ?label }`], { encoding: "utf8" });
  assert.match(out, /Alice/u);
});
