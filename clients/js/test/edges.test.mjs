// The graph as integers: edges, edgeChunks, csr, queryEdges, nodeTerms — each
// checked against the string path, on a file with named graphs, blank nodes,
// literal objects and a quoted triple, in memory and over a Range server.
import assert from "node:assert/strict";
import test from "node:test";

import { NO_NODE, build, open } from "../dist/index.js";
import { serveBytes } from "./range-server.mjs";

const NQ = `\
<http://ex/a> <http://ex/knows> <http://ex/b> .
<http://ex/b> <http://ex/knows> <http://ex/c> .
<http://ex/a> <http://ex/likes> <http://ex/c> .
<http://ex/a> <http://ex/likes> <http://ex/b> .
<http://ex/a> <http://ex/name> "Alice" .
<http://ex/a> <http://ex/age> "30"^^<http://www.w3.org/2001/XMLSchema#integer> .
_:x <http://ex/knows> _:y .
_:y <http://ex/knows> <http://ex/a> .
<< <http://ex/a> <http://ex/knows> <http://ex/b> >> <http://ex/source> <http://ex/wiki> .
<http://ex/a> <http://ex/knows> <http://ex/z> <http://ex/g1> .
<http://ex/z> <http://ex/name> "Zed" <http://ex/g1> .
<http://ex/z> <http://ex/knows> <http://ex/a> <http://ex/g2> .
`;

const ALL = "SELECT ?s ?o WHERE { ?s ?p ?o FILTER(!isLiteral(?o)) }";
const sortPairs = (p) => p.sort((x, y) => (x[0] + "\0" + x[1]).localeCompare(y[0] + "\0" + y[1]));
const stringPairs = (g, q, opts) => sortPairs(g.query(q, opts).map((r) => [r.s.n3, r.o.n3]));
const decoded = (g, src, dst, nodes) => {
  const s = g.nodeTerms(src, { nodes });
  const d = g.nodeTerms(dst, { nodes });
  return sortPairs([...s].map((t, i) => [t, d[i]]));
};

async function graph() {
  return open(await build(NQ, "nq"));
}

test("default graph edges equal the string projection, dense and dictionary", async () => {
  const g = await graph();
  const want = stringPairs(g, ALL);
  assert.ok(want.length >= 6);
  const dense = g.edges();
  assert.ok(dense.src instanceof Uint32Array && dense.dst instanceof Uint32Array);
  assert.equal(dense.length, want.length);
  assert.deepEqual(decoded(g, dense.src, dense.dst, dense.nodes), want);
  assert.equal(dense.nodeCount, dense.nodes.length);
  const dic = g.edges({ ids: "dictionary" });
  assert.equal(dic.nodes, undefined);
  assert.deepEqual(decoded(g, dic.src, dic.dst), want);
  assert.equal(dic.nodeCount, g.nodeCount);
  assert.ok(dense.nodeCount < g.nodeCount);
  for (let i = 0; i < dic.length; i++) assert.equal(dense.nodes[dense.src[i]], dic.src[i]);
  assert.ok(dense.nodes.every((v, i, a) => i === 0 || a[i - 1] < v));
});

test("arrays survive wasm memory growth", async () => {
  const g = await graph();
  const e = g.edges();
  const before = [...e.src];
  // A burst of work that makes the module grow its memory.
  const big = await build(
    Array.from({ length: 20000 }, (_, i) => `<http://z/${i}> <http://z/p> <http://z/${(i + 1) % 20000}> .`).join("\n"),
  );
  const g2 = await open(big);
  g2.edges();
  assert.deepEqual([...e.src], before);
});

test("graph selectors, predicates and the predicate column", async () => {
  const g = await graph();
  const u = g.edges({ unionDefault: true });
  assert.deepEqual(decoded(g, u.src, u.dst, u.nodes), stringPairs(g, ALL, { unionDefault: true }));
  const one = g.edges({ graph: "<http://ex/g1>" });
  assert.deepEqual(decoded(g, one.src, one.dst, one.nodes), [
    ["<http://ex/a>", "<http://ex/z>"],
  ]);
  assert.equal(g.edges({ graph: ["http://ex/g1", "http://ex/g2"] }).length, 2);
  assert.equal(g.edges({ graph: "http://ex/none" }).length, 0);
  assert.throws(() => g.edges({ graph: "http://ex/g1", unionDefault: true }), /two ways/);

  const p = g.edges({ predicate: ["http://ex/knows", "http://ex/likes", "http://ex/missing"], withPredicate: true });
  assert.deepEqual(p.missingPredicates, ["http://ex/missing"]);
  assert.equal(p.pred.length, p.length);
  const names = g.predicateTerms(p.pred);
  assert.equal(names.filter((n) => n === "<http://ex/likes>").length, 2);
  assert.throws(() => g.edges({ ids: "sparse" }), /dense/);
});

test("chunks are the whole, and the dense map is known up front", async () => {
  const g = await graph();
  const whole = g.edges({ unionDefault: true, withPredicate: true });
  const key = (s, d, p) => [...s].map((v, i) => `${v},${d[i]},${p[i]}`).sort();
  for (const size of [1, 3, 1000]) {
    const chunks = g.edgeChunks(size, { unionDefault: true, withPredicate: true });
    assert.deepEqual([...chunks.nodes], [...whole.nodes]);
    assert.equal(chunks.nodeCount, whole.nodeCount);
    const got = [];
    for (const c of chunks) {
      assert.ok(c.src.length > 0 && c.src.length === c.dst.length);
      got.push(...key(c.src, c.dst, c.pred));
    }
    assert.deepEqual(got.sort(), key(whole.src, whole.dst, whole.pred), `chunk ${size}`);
  }
  const early = g.edgeChunks(1, {});
  early.free();
  early.free(); // twice is fine
});

test("a CSR has the rows of the edges, both directions", async () => {
  const g = await graph();
  const e = g.edges({ unionDefault: true });
  const adj = new Map();
  for (let i = 0; i < e.length; i++) adj.set(e.src[i], [...(adj.get(e.src[i]) ?? []), e.dst[i]]);
  const out = g.csr({ unionDefault: true });
  assert.equal(out.indptr.length, out.nodeCount + 1);
  assert.equal(out.indptr[out.nodeCount], out.indices.length);
  assert.equal(out.direction, "out");
  assert.ok(out.rowsInIndexOrder);
  for (let r = 0; r < out.nodeCount; r++) {
    const row = [...out.indices.subarray(out.indptr[r], out.indptr[r + 1])].sort((a, b) => a - b);
    assert.deepEqual(row, [...(adj.get(r) ?? [])].sort((a, b) => a - b), `row ${r}`);
  }
  const inn = g.csr({ unionDefault: true, direction: "in" });
  const back = out.transpose();
  assert.equal(back.direction, "in");
  assert.deepEqual([...back.indptr], [...inn.indptr]);
  const simple = g.csr({ simple: true });
  for (let r = 0; r < simple.nodeCount; r++) {
    const row = [...simple.indices.subarray(simple.indptr[r], simple.indptr[r + 1])];
    assert.deepEqual(row, [...new Set(row)].sort((a, b) => a - b));
  }
  assert.throws(() => g.csr({ direction: "up" }), /direction/);
});

test("queryEdges: columns, nulls and what is not a node", async () => {
  const g = await graph();
  const q = "SELECT ?s ?o WHERE { ?s <http://ex/knows> ?o }";
  const r = g.queryEdges(q);
  assert.deepEqual(r.vars, ["s", "o"]);
  assert.deepEqual(decoded(g, r.columns[0], r.columns[1], r.nodes), stringPairs(g, q));
  assert.equal(r.nulls, 0);
  assert.throws(
    () => g.queryEdges("SELECT ?s ?o WHERE { ?s <http://ex/name> ?o }"),
    /\?o is a literal/,
  );
  const kept = g.queryEdges("SELECT ?s ?o WHERE { ?s <http://ex/name> ?o }", { nulls: "keep", ids: "dictionary" });
  assert.ok([...kept.columns[1]].every((v) => v === NO_NODE));
  const dropped = g.queryEdges("SELECT ?s ?o WHERE { ?s <http://ex/name> ?o }", { nulls: "drop" });
  assert.equal(dropped.columns[0].length, 0);
  assert.equal(dropped.queryRows, 1);
  const pick = g.queryEdges("SELECT ?s ?o WHERE { ?s <http://ex/knows> ?o }", { vars: ["?o"] });
  assert.deepEqual(pick.vars, ["o"]);
  assert.throws(() => g.queryEdges(q, { vars: ["nope"] }), /does not project/);
});

test("node terms: unknown ids are null", async () => {
  const g = await graph();
  assert.deepEqual(g.nodeTerms([g.nodeCount, 0xffffffff]), [null, null]);
  assert.deepEqual(g.nodeTerms([]), []);
});

test("over a Range server: same arrays, and the traffic is counted", async () => {
  const lines = [];
  for (let i = 0; i < 40000; i++) {
    lines.push(`<http://ex/n${i}> <http://ex/next> <http://ex/n${(i + 1) % 40000}> .`);
    lines.push(`<http://ex/n${i}> <http://ex/skip> <http://ex/n${(i * 7 + 3) % 40000}> .`);
    lines.push(`<http://ex/n${i}> <http://ex/label> "node ${i}" .`);
  }
  const image = await build(lines.join("\n") + "\n");
  const local = await open(image);
  const server = await serveBytes(image);
  try {
    const remote = await open(server.url);
    const want = local.edges({ predicate: "http://ex/skip" });
    const got = remote.edges({ predicate: "http://ex/skip" });
    assert.deepEqual([...got.src], [...want.src]);
    assert.deepEqual([...got.dst], [...want.dst]);
    assert.ok(got.fetched.bytes > 0 && got.fetched.bytes < image.length, JSON.stringify(got.fetched));
    assert.ok(got.fetched.requests >= 1);
    assert.deepEqual(want.fetched, { bytes: 0, requests: 0 });
    const top = got.nodes.subarray(0, 3);
    assert.deepEqual(remote.nodeTerms(top), local.nodeTerms(want.nodes.subarray(0, 3)));
    const c = remote.csr({ predicate: "http://ex/skip" });
    assert.ok(c.rowsInIndexOrder && c.fetched.requests >= 0);
  } finally {
    await server.close?.();
  }
});
