// Sealed values in the browser engine (`rete build --seal-key`): the committed
// engine's builders take a seal key, a Graph opens with and without it, keys
// belong to the handle, isSealed and blobRef (with the seal parameters) answer,
// the page helper opens the blobRef range with WebCrypto to the original bytes,
// and a wrong key or a damaged item raises, naming what failed. Every assertion
// is collected (_expect.mjs).
import fs from "node:fs";
import vm from "node:vm";
import { webcrypto } from "node:crypto";
import { TextDecoder, TextEncoder } from "node:util";
import { pathToFileURL } from "node:url";
import { expect } from "./_expect.mjs";

const root = process.env.RETE_ROOT || "/work";
const gluePath = process.env.RETE_WASM_GLUE || `${root}/web/pkg-nomodules/rete_wasm.js`;
const wasmPath = process.env.RETE_WASM_BINARY || `${root}/web/pkg-nomodules/rete_wasm_bg.wasm`;

const t = expect("check_wasm_sealed");

function engine() {
  const context = vm.createContext({
    console, TextDecoder, TextEncoder, URL, WebAssembly, Uint8Array, crypto: webcrypto,
  });
  vm.runInContext(fs.readFileSync(gluePath, "utf8"), context, { filename: gluePath });
  context.wasmBytes = fs.readFileSync(wasmPath);
  vm.runInContext("wasm_bindgen.initSync({ module: wasmBytes })", context);
  return vm.runInContext("wasm_bindgen", context);
}

const B64 = "http://www.w3.org/2001/XMLSchema#base64Binary";
const FN = "https://w3id.org/rete/fn#";
const SEALED = "https://w3id.org/rete/ns#sealed";
// A fixed test key: the fixture is the same bytes on every run.
const KEY = "000102030405060708090a0b0c0d0e0f101112131415161718191a1b1c1d1e1f";
const OTHER = "1f1e1d1c1b1a191817161514131211100f0e0d0c0b0a09080706050403020100";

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

const JPEG = payload([0xff, 0xd8, 0xff, 0xe0], 140_000, 3); // three segments
const SMALL = payload([0x89, 0x50, 0x4e, 0x47], 300, 5);
const b64 = (b) => Buffer.from(b).toString("base64");
const NT = `<http://ex/a> <http://ex/data> "${b64(JPEG)}"^^<${B64}> .\n` +
  `<http://ex/b> <http://ex/data> "${b64(SMALL)}"^^<${B64}> .\n` +
  `<http://ex/a> <http://ex/title> "a picture" .\n`;
const Q = `SELECT ?s ?d (<${FN}isSealed>(?d) AS ?x) (<${FN}blobRef>(?d) AS ?r) ` +
  `WHERE { ?s <http://ex/data> ?d } ORDER BY ?s`;

// A cell is an N-Triples token: "lex"^^<dt>.
const lex = (v) => (typeof v === "string" ? v.slice(1, v.lastIndexOf('"')) : undefined);
const dt = (v) => (typeof v === "string" && v.includes('"^^<') ? v.slice(v.lastIndexOf('"^^<') + 4, -1) : undefined);

function rows(api, bytes, keys) {
  const g = keys === undefined ? new api.Graph(bytes) : new api.Graph(bytes, keys);
  try {
    return JSON.parse(g.query(Q, "json")).rows || [];
  } finally {
    g.free();
  }
}

function raised(fn) {
  try { fn(); } catch (e) { return String((e && e.message) || e); }
  return "";
}

let summary = {};
try {
  const api = engine();
  const sealed = api.build_with_card_syntax(NT, "nt", "", "", undefined, KEY);
  const viaBytes = api.build_bytes(new TextEncoder().encode(NT), "nt", "", "", undefined, KEY);
  const plain = api.build_with_card_syntax(NT, "nt", "", "");
  t.ok("the file does not hold the plaintext",
    !Buffer.from(sealed).includes(Buffer.from(SMALL.subarray(0, 64))));
  t.equal("bytes input seals too", Buffer.from(viaBytes).length > 0, true);

  // with the key: the literals of the input; without: sealed terms
  const want = rows(api, plain).map((r) => lex(r.d));
  t.equal("plain build: the literals", want[0], b64(JPEG));
  t.equal("with the key: the literals", rows(api, sealed, [KEY]).map((r) => lex(r.d)).join(), want.join());
  const bare = rows(api, sealed);
  t.equal("without the key: sealed terms", bare.map((r) => dt(r.d)).join(), `${SEALED},${SEALED}`);
  t.equal("isSealed, with and without the key",
    [rows(api, sealed, [KEY])[0].x, bare[0].x].map(lex).join(), "true,true");
  t.equal("isSealed on a plain file", lex(rows(api, plain)[0].x), "false");

  // blobRef carries the seal parameters, and the range holds the item
  const ref = lex(bare[0].r) || "";
  t.match("blobRef carries the seal parameters", ref, /^off=\d+&len=\d+&type=image\/jpeg&seal=rsl1&slot=0&rel=\d+$/);
  const num = (k) => Number((ref.match(new RegExp(`${k}=(\\d+)`)) || [])[1]);
  const [off, len, rel] = [num("off"), num("len"), num("rel")];
  t.equal("the stored length is the item's", len, 32 + 140_000 + 16 * 3);

  // the page helper (WebCrypto, no engine) opens that range to the original bytes
  const { openSealed, sealedItemKey, sealedHeader, sealedSegmentRange, openSealedSegments } =
    await import(pathToFileURL(`${root}/clients/js/src/sealed.js`).href);
  const item = sealed.slice(off, off + len);
  const opened = await openSealed(item, { key: KEY }, rel);
  t.ok("the helper opens the blobRef range to the original", Buffer.compare(Buffer.from(opened), Buffer.from(JPEG)) === 0);
  const ik = await sealedItemKey(KEY, sealedHeader(item), rel);
  const viaItemKey = await openSealed(item, { itemKey: ik }, rel);
  t.ok("the item key alone opens it", Buffer.compare(Buffer.from(viaItemKey), Buffer.from(JPEG)) === 0);
  let msg = "";
  try { await openSealed(item, { key: OTHER }, rel); } catch (e) { msg = String(e.message); }
  t.match("the helper: a wrong key raises", msg, /failed to open/);
  const range = sealedSegmentRange(ref, 65_000, 70_000);
  const part = await openSealedSegments(sealed.slice(...range.header), { key: KEY }, rel, range.first, sealed.slice(range.start, range.end));
  t.ok("a range maps to whole segments and opens",
    Buffer.compare(Buffer.from(part.subarray(range.skip, range.skip + range.take)), Buffer.from(JPEG.subarray(65_000, 70_000))) === 0);

  // keys belong to the handle
  const a = new api.Graph(sealed, [KEY]);
  const b = new api.Graph(sealed);
  try {
    t.equal("one handle with the key", lex(JSON.parse(a.query(Q, "json")).rows[0].d), b64(JPEG));
    t.equal("another handle without it", dt(JSON.parse(b.query(Q, "json")).rows[0].d), SEALED);
  } finally {
    a.free(); b.free();
  }

  // a wrong key raises at open, by id; a damaged item raises from the query
  t.match("a wrong key is refused at open", raised(() => new api.Graph(sealed, [OTHER])), /matches no slot/);
  t.match("a key that is not hex is refused", raised(() => new api.Graph(sealed, ["nope"])), /64 hex/);
  const bad = sealed.slice();
  bad[off + 100] ^= 1;
  const gb = new api.Graph(bad, [KEY]);
  try {
    t.match("a damaged item raises, naming it", raised(() => gb.query(Q, "json")), /sealed item at slot 0 offset \d+/);
  } finally {
    gb.free();
  }

  // a value that cannot be sealed stops the build
  const nc = `<http://ex/x> <http://ex/data> "QR=="^^<${B64}> .\n`;
  t.match("a value that cannot be sealed raises", raised(() => api.build_with_card_syntax(nc, "nt", "", "", undefined, KEY)), /cannot be sealed/);
  t.match("a bad key is refused by name", raised(() => api.build_with_card_syntax(NT, "nt", "", "", undefined, "zz")), /64 hex/);
  summary = { sealed: sealed.length, plain: plain.length, ref };
} catch (error) {
  t.threw("sealed values in the browser engine", error);
}
t.finish(summary);
