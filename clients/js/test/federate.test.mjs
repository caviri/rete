// federate(): one query over several graphs, merged. The sources here are the
// three ways a graph is held: bytes in memory, a local file (lazy, Node), and
// an HTTP Range server (lazy), all in one call.
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import test from "node:test";

import { BudgetExceededError, build, federate, open } from "../dist/index.js";
import { serveBytes } from "./range-server.mjs";

const EX = "http://ex.org/";
const A = `<${EX}a1> <${EX}name> "Ann" .\n<${EX}shared> <${EX}name> "Both" .\n`;
const B = `<${EX}b1> <${EX}name> "Bea" .\n<${EX}shared> <${EX}name> "Both" .\n<${EX}b1> <${EX}age> "7" .\n`;
const C = `<${EX}c1> <${EX}other> "x" .\n`;
const Q = `SELECT ?n WHERE { ?s <${EX}name> ?n }`;

const names = (rows) => rows.map((r) => r.n.value).sort();

async function fixtures() {
  const [a, b, c] = await Promise.all([A, B, C].map((t) => build(t, "nt")));
  const dir = mkdtempSync(join(tmpdir(), "fedjs-"));
  const file = join(dir, "b.rete");
  writeFileSync(file, b);
  const server = await serveBytes(c);
  return {
    a,
    b,
    c,
    fileUrl: pathToFileURL(file).href,
    httpUrl: server.url,
    close: async () => {
      await server.close();
      rmSync(dir, { recursive: true, force: true });
    },
  };
}

test("a union over bytes, a local file and an HTTP source", async () => {
  const f = await fixtures();
  try {
    const got = await federate([f.a, f.fileUrl, f.httpUrl], Q);
    // "Both" is held by two sources and counts once; the HTTP source has no `name`.
    assert.deepEqual(names(got.result), ["Ann", "Bea", "Both"]);
    assert.deepEqual(got.sources.map((s) => s.name), ["<bytes 0>", f.fileUrl, f.httpUrl]);
    assert.deepEqual(got.sources.map((s) => s.contributed), [2, 1, 0]);
    assert.deepEqual(got.warnings, []);
    // Open graphs are taken as they are, and stay usable.
    const g = await open(f.a);
    const again = await federate([g, await open(f.b)], Q);
    assert.deepEqual(names(again.result), ["Ann", "Bea", "Both"]);
    assert.equal(g.query(Q).length, 2);
  } finally {
    await f.close();
  }
});

test("routing prunes a source whose predicates cannot match", async () => {
  const f = await fixtures();
  try {
    const got = await federate([f.a, f.b, f.httpUrl], Q);
    assert.deepEqual(got.sources.map((s) => s.pruned), [false, false, true]);
    assert.equal(got.sources[2].contributed, 0);
    const off = await federate([f.a, f.b, f.httpUrl], Q, { route: false });
    assert.ok(off.sources.every((s) => !s.pruned));
    assert.deepEqual(names(off.result), names(got.result));
  } finally {
    await f.close();
  }
});

test("ASK is true when any source says so", async () => {
  const f = await fixtures();
  try {
    const ask = `ASK { ?s <${EX}age> "7" }`;
    assert.equal((await federate([f.a, f.b, f.c], ask)).result, true);
    assert.equal((await federate([f.a, f.c], ask)).result, false);
  } finally {
    await f.close();
  }
});

test("ORDER BY and LIMIT apply to the merged rows", async () => {
  const f = await fixtures();
  try {
    const got = await federate([f.b, f.a], `${Q} ORDER BY ?n LIMIT 2`);
    assert.deepEqual(got.result.map((r) => r.n.value), ["Ann", "Bea"]);
    const desc = await federate([f.a, f.fileUrl], `${Q} ORDER BY DESC(?n) LIMIT 1 OFFSET 1`);
    assert.deepEqual(desc.result.map((r) => r.n.value), ["Bea"]);
  } finally {
    await f.close();
  }
});

test("COUNT needs disjoint, and a bag union adds", async () => {
  const f = await fixtures();
  try {
    const q = `SELECT (COUNT(*) AS ?c) WHERE { ?s <${EX}name> ?n }`;
    await assert.rejects(federate([f.a, f.b], q), /disjoint/);
    const got = await federate([f.a, f.b], q, { disjoint: true });
    assert.deepEqual(got.result.map((r) => r.c.value), ["4"]);
  } finally {
    await f.close();
  }
});

test("an aggregate that cannot merge is refused, naming why", async () => {
  const f = await fixtures();
  try {
    const q = `SELECT (AVG(?a) AS ?m) WHERE { ?s <${EX}age> ?a }`;
    // Routing would prune `a`, leaving one source, which answers on its own.
    await assert.rejects(federate([f.a, f.b], q, { route: false }), /AVG/);
    assert.ok((await federate([f.a, f.b], q)).result.length >= 0);
    await assert.rejects(federate([f.a, f.b], "SELEKT nothing"));
  } finally {
    await f.close();
  }
});

test("CONSTRUCT triples are unioned", async () => {
  const f = await fixtures();
  try {
    const got = await federate(
      [f.a, f.b],
      `CONSTRUCT { ?s <${EX}label> ?n } WHERE { ?s <${EX}name> ?n }`,
    );
    assert.equal(got.result.length, 3);
    assert.ok(got.result.every((t) => t.length === 3 && t[1].value === `${EX}label`));
  } finally {
    await f.close();
  }
});

test("limits bound the federation and throw BudgetExceededError", async () => {
  const f = await fixtures();
  try {
    await assert.rejects(
      federate([f.a, f.b], Q, { disjoint: true, limits: { maxResultRows: 1 } }),
      (e) => e instanceof BudgetExceededError && e.budget === "maxResultRows" && e.limit === 1,
    );
    await assert.rejects(
      federate([f.a, f.fileUrl], Q, { limits: { timeoutMs: 0 } }),
      (e) => e instanceof BudgetExceededError && e.budget === "timeoutMs",
    );
    await assert.rejects(federate([f.a], Q, { limits: { maxRows: 1 } }), /unknown limit/);
    // Room to spare: the same answer as without limits.
    const roomy = await federate([f.a, f.b], Q, { limits: { maxResultRows: 100, timeoutMs: 60_000 } });
    assert.deepEqual(names(roomy.result), ["Ann", "Bea", "Both"]);
  } finally {
    await f.close();
  }
});

test("sources must be a non-empty array", async () => {
  await assert.rejects(federate([], Q), TypeError);
  await assert.rejects(federate("x", Q), TypeError);
});
