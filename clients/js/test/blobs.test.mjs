// The blob section from JavaScript (`rete build --blobs[=MIN]`): build() stores
// big xsd:base64Binary objects once, raw, when asked; queries return the same
// literal; fn:blobRef gives the byte range; the record keeps the threshold.
import assert from "node:assert/strict";
import test from "node:test";

import { build, open, wasm } from "../dist/index.js";

const B64 = "http://www.w3.org/2001/XMLSchema#base64Binary";
const FN = "https://w3id.org/rete/fn#";

function payload(magic, n, seed) {
  const b = new Uint8Array(n);
  b.set(magic);
  let x = seed;
  for (let i = magic.length; i < n; i++) {
    x ^= x << 13; x ^= x >>> 17; x ^= x << 5;
    b[i] = x & 0xff;
  }
  return b;
}

const JPEG = payload([0xff, 0xd8, 0xff, 0xe0], 40_000, 3);
const SMALL = payload([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a], 300, 5);
const b64 = (b) => Buffer.from(b).toString("base64");
const NT =
  `<http://ex/a> <http://ex/data> "${b64(JPEG)}"^^<${B64}> .\n` +
  `<http://ex/b> <http://ex/data> "${b64(JPEG)}"^^<${B64}> .\n` +
  `<http://ex/s> <http://ex/data> "${b64(SMALL)}"^^<${B64}> .\n`;
const REFS =
  `SELECT ?s ?d (<${FN}blobRef>(?d) AS ?r) WHERE { ?s <http://ex/data> ?d } ORDER BY ?s`;

async function refs(bytes) {
  const g = await open(bytes);
  return g.query(REFS);
}

/** A literal cell's lexical form (cells are Terms). */
const lex = (t) => t?.value;

/** The build record's params. */
function params(bytes) {
  return JSON.parse(JSON.parse(wasm.card_and_build(bytes)).build).params;
}

test("build() stores files in the blob section only when asked", async () => {
  const plain = await build(NT, "nt");
  const stored = await build(NT, "nt", { blobs: true });
  const low = await build(NT, "nt", { blobs: 100 });
  // The picture once, raw, not twice as base64.
  assert.ok(stored.length < JPEG.length + 20_000, `stored file is ${stored.length} bytes`);

  for (const bytes of [plain, stored, low]) {
    const rows = await refs(bytes);
    assert.deepEqual(rows.map((r) => lex(r.d)), [b64(JPEG), b64(JPEG), b64(SMALL)]);
  }
  const p = await refs(plain);
  assert.ok(p.every((r) => r.r == null), "no byte range without the option");
  const s = await refs(stored);
  assert.match(lex(s[0].r), /^off=\d+&len=40000&type=image\/jpeg$/);
  assert.equal(lex(s[0].r), lex(s[1].r), "the same file is stored once");
  assert.ok(s[2].r == null, "the 300-byte file stays inline at 16 KiB");
  const l = await refs(low);
  assert.match(lex(l[2].r), /^off=\d+&len=300&type=image\/png$/);

  // The bytes at that range are the file.
  const [, off, len] = lex(s[0].r).match(/^off=(\d+)&len=(\d+)/).map(Number);
  assert.deepEqual(stored.slice(off, off + len), JPEG);

  assert.equal(params(stored).blobs, 16384);
  assert.equal(params(low).blobs, 100);
  assert.equal(params(plain).blobs, undefined);
  assert.equal(params(await build(NT, "nt", { blobs: false })).blobs, undefined);
});

test("build() takes blobs for bytes input too", async () => {
  const stored = await build(new TextEncoder().encode(NT), "nt", { blobs: 100 });
  assert.match(lex((await refs(stored))[2].r), /^off=\d+&len=300&/);
});

test("a bad threshold is refused by name", async () => {
  for (const bad of [0, -1, 1.5, "16k", Number.NaN]) {
    await assert.rejects(build(NT, "nt", { blobs: bad }), /blobs/, `blobs: ${String(bad)}`);
  }
});
