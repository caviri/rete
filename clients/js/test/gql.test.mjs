// GQL read queries: translated to SPARQL in the engine, run like query().
import assert from "node:assert/strict";
import test from "node:test";

import { build, open } from "../dist/index.js";
import { serveBytes } from "./range-server.mjs";

const TTL = `
@prefix ex: <http://example.org/> .
ex:alice a ex:Person ; ex:name "Alice" ; ex:age 34 ; ex:knows ex:bob .
ex:bob a ex:Person ; ex:name "Bob" .
`;

const Q = "MATCH (p:Person)-[:knows]->(f) RETURN p.name AS who, f.name AS friend";

test("gql() on bytes and over HTTP range", async () => {
  const bytes = await build(TTL, "ttl");
  const { url, close } = await serveBytes(bytes);
  try {
    for (const g of [await open(bytes), await open(url)]) {
      const rows = g.gql(Q);
      assert.equal(rows.length, 1);
      assert.equal(rows[0].who.value, "Alice");
      assert.equal(rows[0].friend.value, "Bob");
      assert.match(g.gqlToSparql(Q), /\?p <http:\/\/example\.org\/knows> \?f \./);
      assert.equal(g.gqlRows(Q).length, 1);
    }
  } finally {
    await close();
  }
});

test("a missing property is absent, an unknown name throws", async () => {
  const g = await open(await build(TTL, "ttl"));
  const rows = g.gql("MATCH (p:Person) RETURN p.name, p.age ORDER BY p.name");
  assert.deepEqual(
    rows.map((r) => [r.p_name.value, r.p_age?.value ?? null]),
    [
      ["Alice", "34"],
      ["Bob", null],
    ],
  );
  assert.throws(() => g.gql("MATCH (a)-[:hates]->(b) RETURN b"), /no edge label named `hates`/);
});
