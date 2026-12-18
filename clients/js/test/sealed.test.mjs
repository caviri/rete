// Sealed values from JavaScript (`rete build --seal-key`): build() seals, open()
// takes keys per graph, a damaged item throws, and the page helper opens an item
// with WebCrypto against the same known answers the Rust code is checked with.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";

import {
  build,
  open,
  openSealed,
  openSealedSegments,
  parseSealedRef,
  sealedItemKey,
  sealedHeader,
  sealedSegmentRange,
} from "../dist/index.js";

const B64 = "http://www.w3.org/2001/XMLSchema#base64Binary";
const FN = "https://w3id.org/rete/fn#";
const SEALED = "https://w3id.org/rete/ns#sealed";
const KEY = "00112233445566778899aabbccddeeff00112233445566778899aabbccddeeff";
const OTHER = "ffeeddccbbaa99887766554433221100ffeeddccbbaa99887766554433221100";

function payload(n, seed) {
  const b = new Uint8Array(n);
  b.set([0xff, 0xd8, 0xff, 0xe0]);
  let x = seed;
  for (let i = 4; i < n; i++) {
    x ^= x << 13; x ^= x >>> 17; x ^= x << 5;
    b[i] = x & 0xff;
  }
  return b;
}
const BIG = payload(150_000, 7);
const SMALL = payload(300, 9);
const b64 = (b) => Buffer.from(b).toString("base64");
const NT =
  `<http://ex/big> <http://ex/data> "${b64(BIG)}"^^<${B64}> .\n` +
  `<http://ex/small> <http://ex/data> "${b64(SMALL)}"^^<${B64}> .\n` +
  `<http://ex/small> <http://ex/name> "Small" .\n`;
const Q = "SELECT ?s ?d WHERE { ?s <http://ex/data> ?d } ORDER BY ?s";
const lex = (t) => t?.value;

const hex = (h) => Uint8Array.from(Buffer.from(h, "hex"));

test("build({ sealKey }) seals and open({ keys }) reads, per graph", async () => {
  const bytes = await build(NT, "nt", { sealKey: KEY });
  assert.equal(Buffer.from(bytes).includes(Buffer.from(SMALL.subarray(0, 64))), false);
  const plain = await open(await build(NT, "nt"));
  const want = (await plain.query(Q)).map((r) => lex(r.d));

  const withKey = await open(bytes, { keys: [KEY] });
  assert.deepEqual((await withKey.query(Q)).map((r) => lex(r.d)), want);
  const without = await open(bytes);
  const rows = await without.query(Q);
  assert.equal(rows.length, 2);
  for (const r of rows) assert.equal(r.d.datatype, SEALED);

  // two graphs, two keys, one process: the key belongs to the graph
  const other = await build(NT, "nt", { sealKey: OTHER });
  const g2 = await open(other, { keys: [OTHER] });
  assert.deepEqual((await g2.query(Q)).map((r) => lex(r.d)), want);
  assert.deepEqual((await withKey.query(Q)).map((r) => lex(r.d)), want);
  await assert.rejects(open(other, { keys: [KEY] }), /matches no slot/);
  await assert.rejects(open(bytes, { keys: ["nonsense"] }), /64 hex/);
  // the opened keys do not leak to a graph opened without them
  assert.equal((await (await open(bytes)).query(Q))[0].d.datatype, SEALED);
});

test("isSealed, blobSize, blobType and blobRef work with and without the key", async () => {
  const bytes = await build(NT, "nt", { sealKey: KEY });
  const q =
    `SELECT ?s ?x ?n ?t ?r WHERE { ?s <http://ex/data> ?d ` +
    `BIND(<${FN}isSealed>(?d) AS ?x) BIND(<${FN}blobSize>(?d) AS ?n) ` +
    `BIND(<${FN}blobType>(?d) AS ?t) BIND(<${FN}blobRef>(?d) AS ?r) } ORDER BY ?s`;
  for (const g of [await open(bytes), await open(bytes, { keys: [KEY] })]) {
    const rows = await g.query(q);
    assert.equal(lex(rows[0].x), "true");
    assert.equal(lex(rows[0].n), "150000");
    assert.equal(lex(rows[0].t), "image/jpeg");
    assert.match(lex(rows[0].r), /^off=\d+&len=\d+&type=image\/jpeg&seal=rsl1&slot=0&rel=\d+$/);
  }
  const plain = await open(await build(NT, "nt"));
  const rows = await plain.query(
    `SELECT ?x WHERE { <http://ex/small> <http://ex/data> ?d BIND(<${FN}isSealed>(?d) AS ?x) }`,
  );
  assert.equal(lex(rows[0].x), "false");
});

test("a sealed item that does not open throws, naming it", async () => {
  const bytes = await build(NT, "nt", { sealKey: KEY });
  const g = await open(bytes, { keys: [KEY] });
  const q = `SELECT ?r WHERE { <http://ex/big> <http://ex/data> ?d BIND(<${FN}blobRef>(?d) AS ?r) }`;
  const ref = parseSealedRef(lex((await g.query(q))[0].r));
  const bad = bytes.slice();
  bad[ref.off + 100] ^= 0x01;
  const gb = await open(bad, { keys: [KEY] });
  await assert.rejects(async () => gb.query(Q), /sealed item at slot 0 offset \d+/);
  // without the key nothing is opened, so nothing fails
  const gn = await open(bad);
  assert.equal((await gn.query(Q)).length, 2);
});

test("openSealed opens an item with the key or the item key, and refuses a changed byte", async () => {
  const v = JSON.parse(
    readFileSync(new URL("../../../crates/rete-core/tests/data/seal_vectors.json", import.meta.url)),
  );
  const known = v.items.filter((i) => i.stored);
  assert.ok(known.length >= 2);
  for (const it of known) {
    const stored = hex(it.stored);
    const want = it.literal !== undefined ? hex(it.padded_plaintext) : hex(it.plaintext.hex);
    const viaKey = await openSealed(stored, { key: v.key }, it.rel);
    assert.deepEqual(Buffer.from(viaKey), Buffer.from(want), it.name);
    const viaItemKey = await openSealed(stored, { itemKey: it.item_key }, it.rel);
    assert.deepEqual(Buffer.from(viaItemKey), Buffer.from(want), it.name);
    assert.equal(
      Buffer.from(await sealedItemKey(v.key, sealedHeader(stored), it.rel)).toString("hex"),
      it.item_key,
    );
    // a changed byte, a moved item, the wrong key
    for (const at of [0, 8, 20, stored.length - 1]) {
      const bad = stored.slice();
      bad[at] ^= 0x01;
      await assert.rejects(openSealed(bad, { key: v.key }, it.rel), /sealed item/, `${it.name} @${at}`);
    }
    await assert.rejects(openSealed(stored, { key: v.key }, it.rel + 1), /failed to open/);
    await assert.rejects(openSealed(stored, { key: OTHER }, it.rel), /failed to open/);
    await assert.rejects(openSealed(stored.subarray(0, stored.length - 1), { key: v.key }, it.rel), /wrong length/);
  }
  await assert.rejects(openSealed(hex("00".repeat(40)), { key: v.key }, 0), /bad magic/);
  await assert.rejects(openSealed(hex("00".repeat(40)), {}, 0));
});

test("the helper opens the range blobRef gives, over several segments, and ranges map to segments", async () => {
  const bytes = await build(NT, "nt", { sealKey: KEY });
  const g = await open(bytes, { keys: [KEY] });
  const q = `SELECT ?r WHERE { <http://ex/big> <http://ex/data> ?d BIND(<${FN}blobRef>(?d) AS ?r) }`;
  const refText = lex((await g.query(q))[0].r);
  const ref = parseSealedRef(refText);
  assert.equal(ref.len, 32 + 150_000 + 16 * 3);
  const item = bytes.subarray(ref.off, ref.off + ref.len);
  assert.deepEqual(Buffer.from(await openSealed(item, { key: KEY }, ref.rel)), Buffer.from(BIG));

  // a range across the first segment boundary: fetch its segments only
  const [p0, p1] = [65_000, 70_000];
  const r = sealedSegmentRange(refText, p0, p1);
  assert.equal(r.size, 150_000);
  assert.equal(r.first, 0);
  assert.equal(r.end - r.start, 2 * (65_536 + 16));
  const header = bytes.subarray(r.header[0], r.header[1]);
  const plain = await openSealedSegments(header, { key: KEY }, ref.rel, r.first, bytes.subarray(r.start, r.end));
  assert.deepEqual(
    Buffer.from(plain.subarray(r.skip, r.skip + r.take)),
    Buffer.from(BIG.subarray(p0, p1)),
  );
  // the last segment is short, and a range past the end is cut
  const t = sealedSegmentRange(refText, 140_000, 999_999);
  assert.equal(t.take, 10_000);
  assert.equal(t.first, 2);
  const tail = await openSealedSegments(header, { key: KEY }, ref.rel, t.first, bytes.subarray(t.start, t.end));
  assert.deepEqual(Buffer.from(tail.subarray(t.skip, t.skip + t.take)), Buffer.from(BIG.subarray(140_000)));
});

test("a lazy remote open takes keys too, and its failures throw", async () => {
  const { serveBytes } = await import("./range-server.mjs");
  const bytes = await build(NT, "nt", { sealKey: KEY });
  const want = (await (await open(await build(NT, "nt"))).query(Q)).map((r) => lex(r.d));
  const server = await serveBytes(bytes);
  try {
    const keyed = await open(server.url, { keys: [KEY] });
    assert.deepEqual((await keyed.query(Q)).map((r) => lex(r.d)), want);
    const plain = await open(server.url);
    assert.equal((await plain.query(Q))[0].d.datatype, SEALED);
    await assert.rejects(open(server.url, { keys: [OTHER] }), /matches no slot/);
  } finally {
    await server.close();
  }
});

// --- the values of chosen predicates, each under its own key ----------------

const K0 = KEY;
const K1 = OTHER;
const K2 = "11223344556677889900aabbccddeeff11223344556677889900aabbccddeeff";
let PEOPLE = "";
for (let i = 0; i < 8; i++) {
  PEOPLE +=
    `<http://ex/p${i}> <http://ex/email> "user${i % 4}@example.org" .\n` +
    `<http://ex/p${i}> <http://ex/age> "${20 + i}"^^<http://www.w3.org/2001/XMLSchema#integer> .\n` +
    `<http://ex/p${i}> <http://ex/name> "Name ${i}" .\n`;
}
PEOPLE += `<http://ex/p0> <http://ex/photo> "${b64(SMALL)}"^^<${B64}> .\n`;
const PLAN = {
  sealKeys: { 0: K0, 1: K1, 2: K2 },
  sealPredicates: { "http://ex/email": 1, "http://ex/age": 2 },
  sealBase64: 0,
};
const QE = "SELECT ?s ?e WHERE { ?s <http://ex/email> ?e } ORDER BY ?e ?s";
const QA = "SELECT ?s ?a WHERE { ?s <http://ex/age> ?a FILTER(?a > 23) } ORDER BY DESC(?a)";
const QC = 'SELECT ?s WHERE { ?s <http://ex/email> "user2@example.org" } ORDER BY ?s';
const vals = (rows) => rows.map((r) => Object.fromEntries(Object.entries(r).map(([k, v]) => [k, v.value])));

test("a plan seals chosen predicates, each under its own key", async () => {
  const data = await build(PEOPLE, "nt", PLAN);
  assert.equal(Buffer.from(data).includes(Buffer.from("example.org")), false);
  const plain = await open(await build(PEOPLE, "nt"));
  const all = await open(data, { keys: [K0, K1, K2] });
  for (const q of [QE, QA, QC]) assert.deepEqual(vals(await all.query(q)), vals(await plain.query(q)), q);
  assert.equal((await all.query(QC)).length, 2);
  // one key opens its slot only
  const one = await open(data, { keys: [K1] });
  assert.deepEqual(vals(await one.query(QE)), vals(await plain.query(QE)));
  assert.equal((await one.query(QA)).length, 0);
  for (const r of await one.query("SELECT ?a WHERE { ?s <http://ex/age> ?a }")) assert.equal(r.a.datatype, SEALED);
  // no key: sealed terms; counts and the open predicate answer
  const none = await open(data);
  for (const r of await none.query(QE)) assert.equal(r.e.datatype, SEALED);
  assert.equal(lex((await none.query("SELECT (COUNT(*) AS ?n) WHERE { ?s <http://ex/email> ?e }"))[0].n), "8");
  assert.equal((await none.query("SELECT ?n WHERE { ?s <http://ex/name> ?n }")).length, 8);
  await assert.rejects(open(data, { keys: ["ff".repeat(32)] }), /matches no slot/);
});

test("the single-key form still works; bad plans throw", async () => {
  const data = await build(PEOPLE, "nt", { sealKey: K0 });
  const g = await open(data, { keys: [K0] });
  assert.equal((await g.query("SELECT ?d WHERE { ?s <http://ex/photo> ?d }")).length, 1);
  const both = await build(PEOPLE, "nt", { sealKey: K0, sealPredicates: { "http://ex/email": 0 } });
  assert.equal(Buffer.from(both).includes(Buffer.from("example.org")), false);
  const clear = await build(PEOPLE, "nt", { sealKeys: { 1: K1 }, sealPredicates: { "http://ex/email": 1 }, sealBase64: null });
  assert.equal(Buffer.from(clear).includes(Buffer.from("example.org")), false);
  await assert.rejects(build(PEOPLE, "nt", { sealPredicates: { "http://ex/email": 1 } }), /need sealKeys/);
  await assert.rejects(build(PEOPLE, "nt", { sealKey: K0, sealKeys: { 0: K0 } }), /not both/);
  await assert.rejects(build(PEOPLE, "nt", { sealKeys: { 1: K1 }, sealPredicates: { "http://ex/email": 2 } }), /slot 2 has no/);
  await assert.rejects(
    build(PEOPLE + "<http://ex/p0> <http://ex/email> <mailto:x@example.org> .\n", "nt", PLAN),
    /only literals can be sealed/,
  );
});
