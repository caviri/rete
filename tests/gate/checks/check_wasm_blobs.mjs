// The blob section in the browser engine (`rete build --blobs[=MIN]`): the
// committed engine's build_with_card_syntax and build_bytes take `blobs`, a
// stored file comes back as the same literal, fn:blobRef gives its byte range
// in the built image, the record keeps MIN, and the default (argument left
// out) is byte-identical to `false`. Every assertion is collected (_expect.mjs).
import fs from "node:fs";
import vm from "node:vm";
import { webcrypto } from "node:crypto";
import { TextDecoder, TextEncoder } from "node:util";
import { expect } from "./_expect.mjs";

const root = process.env.RETE_ROOT || "/work";
const gluePath = process.env.RETE_WASM_GLUE || `${root}/web/pkg-nomodules/rete_wasm.js`;
const wasmPath = process.env.RETE_WASM_BINARY || `${root}/web/pkg-nomodules/rete_wasm_bg.wasm`;

const t = expect("check_wasm_blobs");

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
const b64 = (b) => Buffer.from(b).toString("base64");
const NT = `<http://ex/a> <http://ex/data> "${b64(JPEG)}"^^<${B64}> .\n` +
  `<http://ex/a> <http://ex/title> "a picture" .\n`;
const REFS = `SELECT ?d (<${FN}blobRef>(?d) AS ?r) WHERE { <http://ex/a> <http://ex/data> ?d }`;

function row(api, bytes) {
  const g = new api.Graph(bytes);
  try {
    const res = JSON.parse(g.query(REFS, "json"));
    const r = (res.rows || [])[0] || {};
    const lex = (v) => (typeof v === "string" ? v.slice(1, v.lastIndexOf('"')) : undefined);
    return { d: lex(r.d), r: lex(r.r) };
  } finally {
    g.free();
  }
}

const params = (api, bytes) => JSON.parse(JSON.parse(api.card_and_build(bytes)).build).params;

let summary = {};
try {
  const api = engine();
  const stored = api.build_with_card_syntax(NT, "nt", "", "", true);
  const viaBytes = api.build_bytes(new TextEncoder().encode(NT), "nt", "", "", 1024);
  const plain = api.build_with_card_syntax(NT, "nt", "", "");

  for (const [name, bytes] of [["stored", stored], ["bytes", viaBytes], ["plain", plain]]) {
    t.equal(`${name}: the literal comes back`, row(api, bytes).d, b64(JPEG));
  }
  const ref = row(api, stored).r || "";
  t.match("stored: blobRef is a byte range", ref, /^off=\d+&len=40000&type=image\/jpeg$/);
  const [off, len] = (ref.match(/^off=(\d+)&len=(\d+)/) || []).slice(1).map(Number);
  t.ok("stored: the range holds the file",
    off > 0 && Buffer.compare(Buffer.from(stored.slice(off, off + len)), Buffer.from(JPEG)) === 0);
  t.match("bytes input: stored too", row(api, viaBytes).r || "", /^off=\d+&len=40000&/);
  t.equal("plain: no byte range", row(api, plain).r, undefined);
  t.equal("record keeps MIN (true)", params(api, stored).blobs, 16384);
  t.equal("record keeps MIN (1024)", params(api, viaBytes).blobs, 1024);
  t.equal("record: no blobs key when off", params(api, plain).blobs, undefined);

  // Left out and `false` are the same build: the content (the record carries a
  // clock) is byte-identical once the records are compared apart.
  const off_ = api.build_with_card_syntax(NT, "nt", "", "", false);
  t.equal("false is the default", api.info(off_), api.info(plain));

  for (const bad of [0, -1, 1.5, "16k"]) {
    let msg = "";
    try { api.build_with_card_syntax(NT, "nt", "", "", bad); } catch (e) { msg = String(e && e.message || e); }
    t.match(`blobs ${JSON.stringify(bad)} is refused by name`, msg, /blobs/);
  }
  summary = { stored: stored.length, plain: plain.length, ref };
} catch (error) {
  t.threw("blob section in the browser engine", error);
}
t.finish(summary);
