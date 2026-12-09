// Query limits in the browser build: a query that passes one stops with a
// BudgetExceededError naming the option to raise, never with part of its answer,
// and the graph answers the next query. The wasm engine cannot unwind, so this
// is the cooperative path of rete_core::guard running for real.
import assert from "node:assert/strict";
import test from "node:test";

import { BudgetExceededError, build, open } from "../dist/index.js";
import { serveBytes } from "./range-server.mjs";

const NT = Array.from({ length: 300 }, (_, i) => {
  const s = `<http://example.org/s${String(i).padStart(3, "0")}>`;
  return [
    `${s} <http://example.org/type> <http://example.org/T${i % 4}> .`,
    `${s} <http://example.org/name> "name ${i}" .`,
    `${s} <http://example.org/knows> <http://example.org/s${String((i * 7 + 1) % 300).padStart(3, "0")}> .`,
  ].join("\n");
}).join("\n");

const NAMES = "SELECT ?s ?n WHERE { ?s <http://example.org/name> ?n }";
const SORTED = `${NAMES} ORDER BY ?n`;

const budget = (e, option, limit) =>
  e instanceof BudgetExceededError &&
  e.name === "BudgetExceededError" &&
  e.budget === option &&
  e.limit === limit &&
  e.reached >= limit &&
  e.message.startsWith("query budget exceeded: ");

test("each limit stops the query with an error that names the option", async () => {
  const g = await open(await build(NT));
  const want = g.query(SORTED).length;
  assert.equal(want, 300);

  assert.throws(() => g.query(SORTED, { limits: { maxRowsHeld: 100 } }), (e) => budget(e, "maxRowsHeld", 100));
  assert.throws(() => g.query(NAMES, { limits: { maxResultRows: 10 } }), (e) => budget(e, "maxResultRows", 10));
  // 0 ms: out of time at the first check, whatever the clock.
  assert.throws(() => g.query(SORTED, { limits: { timeoutMs: 0 } }), (e) => budget(e, "timeoutMs", 0));

  // The message is the engine's own, as the CLI prints it.
  assert.throws(
    () => g.query(NAMES, { limits: { maxResultRows: 10 } }),
    /query budget exceeded: result rows 300 > limit 10$/,
  );
  // And the graph is as before: no limit left armed, the same answer.
  assert.equal(g.query(SORTED).length, want);
  assert.equal(g.query(SORTED, { limits: { maxRowsHeld: 1_000_000, timeoutMs: 600_000 } }).length, want);
});

test("a limited query answers exactly as without limits when it stays inside them", async () => {
  const g = await open(await build(NT));
  const roomy = { maxRowsHeld: 1e6, maxFetchBytes: 1e9, timeoutMs: 60_000, maxResultRows: 1e6 };
  for (const q of [
    SORTED,
    "SELECT DISTINCT ?t WHERE { ?s <http://example.org/type> ?t }",
    "SELECT ?t (COUNT(?s) AS ?n) WHERE { ?s <http://example.org/type> ?t } GROUP BY ?t",
    "SELECT ?a ?b WHERE { ?a <http://example.org/knows> ?b . ?b <http://example.org/name> ?n }",
  ]) {
    const flat = (rows) => JSON.stringify(rows.map((r) => Object.fromEntries(Object.entries(r).map(([k, t]) => [k, t.n3]))));
    assert.equal(flat(g.query(q, { limits: roomy })), flat(g.query(q)), q);
  }
});

test("the streamed rows path counts the rows it holds", async () => {
  const g = await open(await build(NT));
  let calls = 0;
  assert.throws(
    () => g.queryRows(NAMES, { limits: { maxRowsHeld: 50 }, onRows: () => (calls += 1) }),
    (e) => budget(e, "maxRowsHeld", 50),
  );
  // Without a limit it streams, and the handle is the whole result.
  const h = g.queryRows(NAMES, { onRows: () => (calls += 1) });
  assert.equal(h.length, 300);
  assert.ok(calls > 0);
  h.free();
  assert.throws(() => g.queryRows(NAMES, { limits: { maxResultRows: 5 } }), (e) => budget(e, "maxResultRows", 5));
});

test("the graph-as-integers calls take the same limits", async () => {
  const g = await open(await build(NT));
  assert.throws(() => g.edges({ limits: { maxResultRows: 10 } }), (e) => budget(e, "maxResultRows", 10));
  assert.throws(() => g.csr({ limits: { maxResultRows: 10 } }), (e) => budget(e, "maxResultRows", 10));
  assert.throws(
    () => g.queryEdges("SELECT ?s ?o WHERE { ?s <http://example.org/knows> ?o }", { limits: { maxResultRows: 10 } }),
    (e) => budget(e, "maxResultRows", 10),
  );
  assert.throws(() => g.nodeTerms([0, 1, 2, 3], { limits: { maxResultRows: 2 } }), (e) => budget(e, "maxResultRows", 2));
  assert.equal(g.edges({ limits: { maxResultRows: 1000 } }).length, 600);
});

test("a bad limits option is refused before the query runs", async () => {
  const g = await open(await build(NT));
  for (const limits of [{ maxRows: 1 }, { timeoutMs: -1 }, { maxFetchBytes: "big" }, [1]]) {
    assert.throws(() => g.query(NAMES, { limits }), TypeError, JSON.stringify(limits));
  }
  // Empty and null limits are no limit.
  assert.equal(g.query(NAMES, { limits: {} }).length, 300);
  assert.equal(g.query(NAMES, { limits: { maxRowsHeld: null } }).length, 300);
});

test("a fetch limit stops a query over a remote file and nothing more is fetched", async () => {
  // Past 8 MiB: a smaller file is fetched whole when it is opened, before any query.
  const big = Array.from(
    { length: 160_000 },
    (_, i) => `<http://example.org/n${i}> <http://example.org/v> "value ${i} ${"x".repeat(40)}" .`,
  ).join("\n");
  const data = await build(big);
  assert.ok(data.length > 9 << 20, `the fixture is ${data.length} bytes`);
  const server = await serveBytes(data);
  try {
    const g = await open(server.url);
    const q = "SELECT ?s ?v WHERE { ?s <http://example.org/v> ?v }";
    const before = g.stats().bytes;
    assert.throws(() => g.query(q, { limits: { maxFetchBytes: 100_000 } }), (e) => budget(e, "maxFetchBytes", 100_000));
    const pulled = g.stats().bytes - before;
    // One batch can overshoot; the file is 9 MiB and a full scan reads most of it.
    assert.ok(pulled < 4 << 20, `a stopped query pulled ${pulled} bytes after a limit of 100000`);
    // The next query, with no limit, reads what it needs and answers.
    assert.equal(g.query(q).length, 160_000);
  } finally {
    await server.close();
  }
});
