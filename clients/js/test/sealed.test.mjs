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
    const want = it.plaintext.hex !== undefined ? hex(it.plaintext.hex) : null;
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
