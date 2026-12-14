// Sealed literals in the browser engine (`rete build --seal-predicate`): the
// committed engine's builders take a plan (keys per slot, predicates, base64
// slot); a Graph opens with no key, one key and all keys; a constant is found
// through the blind index; FILTER and ORDER BY over a sealed column see the
// original values; the sealed file answers like the plain one. Every assertion
// is collected (_expect.mjs).
import fs from "node:fs";
import vm from "node:vm";
import { webcrypto } from "node:crypto";
import { TextDecoder, TextEncoder } from "node:util";
import { expect } from "./_expect.mjs";

const root = process.env.RETE_ROOT || "/work";
const gluePath = process.env.RETE_WASM_GLUE || `${root}/web/pkg-nomodules/rete_wasm.js`;
const wasmPath = process.env.RETE_WASM_BINARY || `${root}/web/pkg-nomodules/rete_wasm_bg.wasm`;

const t = expect("check_wasm_sealed_literals");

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
const XSD_INT = "http://www.w3.org/2001/XMLSchema#integer";
const SEALED = "https://w3id.org/rete/ns#sealed";
const K0 = "000102030405060708090a0b0c0d0e0f101112131415161718191a1b1c1d1e1f";
const K1 = "1f1e1d1c1b1a191817161514131211100f0e0d0c0b0a09080706050403020100";
const K2 = "202122232425262728292a2b2c2d2e2f303132333435363738393a3b3c3d3e3f";

let NT = "";
for (let i = 0; i < 24; i++) {
  NT += `<http://ex/s${i}> <http://ex/name> "Name ${i}" .\n` +
    `<http://ex/s${i}> <http://ex/email> "user${i % 10}@example.org" .\n` +
    `<http://ex/s${i}> <http://ex/age> "${20 + (i % 6)}"^^<${XSD_INT}> .\n` +
    `<http://ex/s${i}> <http://ex/flag> "yes" .\n`;
  NT += i % 3 === 0 ? `<http://ex/s${i}> <http://ex/diagnosis> "yes" .\n`
    : `<http://ex/s${i}> <http://ex/diagnosis> "diag ${i % 4}"@en .\n`;
}
NT += `<http://ex/s0> <http://ex/photo> "${Buffer.from("PNG-ish bytes, small").toString("base64")}"^^<${B64}> .\n`;

const PLAN = JSON.stringify({
  keys: { 0: K0, 1: K1, 2: K2 },
  predicates: { "http://ex/email": 1, "http://ex/age": 2, "http://ex/diagnosis": 2 },
  base64: 0,
});

const QUERIES = {
  all: "SELECT ?s ?e WHERE { ?s <http://ex/email> ?e } ORDER BY ?e ?s",
  constant: 'SELECT ?s WHERE { ?s <http://ex/email> "user3@example.org" } ORDER BY ?s',
  filter: 'SELECT ?s WHERE { ?s <http://ex/email> ?e FILTER(STRSTARTS(?e, "user1")) } ORDER BY ?s',
  numeric: "SELECT ?s ?a WHERE { ?s <http://ex/age> ?a FILTER(?a >= 24) } ORDER BY DESC(?a) ?s",
  sum: "SELECT (SUM(?a) AS ?t) (MAX(?a) AS ?m) WHERE { ?s <http://ex/age> ?a }",
  group: "SELECT ?e (COUNT(?s) AS ?n) WHERE { ?s <http://ex/email> ?e } GROUP BY ?e ORDER BY ?e",
  collision: 'SELECT ?s WHERE { ?s <http://ex/diagnosis> "yes" } ORDER BY ?s',
  clear: 'SELECT ?s WHERE { ?s <http://ex/flag> "yes" } ORDER BY ?s',
  photo: "SELECT ?d WHERE { ?s <http://ex/photo> ?d }",
};

function run(api, bytes, q, keys) {
  const g = keys === undefined ? new api.Graph(bytes) : new api.Graph(bytes, keys);
  try {
    return JSON.stringify(JSON.parse(g.query(q, "json")).rows || []);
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
  const sealed = api.build_with_card_syntax(NT, "nt", "", "", undefined, PLAN);
  const viaBytes = api.build_bytes(new TextEncoder().encode(NT), "nt", "", "", undefined, PLAN);
  const plain = api.build_with_card_syntax(NT, "nt", "", "");
  t.ok("the file holds no address", !Buffer.from(sealed).includes(Buffer.from("example.org")));
  t.ok("bytes input seals too", Buffer.from(viaBytes).length > 0);
  t.ok("the file is bigger than the plain one by its items", sealed.length > plain.length);

  // with every key the sealed file answers like the plain one
  for (const [name, q] of Object.entries(QUERIES)) {
    t.equal(`all keys: ${name}`, run(api, sealed, q, [K0, K1, K2]), run(api, plain, q));
  }
  t.equal("a constant found through the blind index", JSON.parse(run(api, sealed, QUERIES.constant, [K1])).length, 3);
  t.equal("a sealed value is not the clear one of another predicate",
    JSON.parse(run(api, sealed, QUERIES.collision, [K2])).length, 8);
  t.equal("the clear one answers without a key", run(api, sealed, QUERIES.clear), run(api, plain, QUERIES.clear));

  // one key opens its slot only
  t.equal("slot 1 alone: emails", run(api, sealed, QUERIES.all, [K1]), run(api, plain, QUERIES.all));
  const ages = JSON.parse(run(api, sealed, "SELECT ?a WHERE { ?s <http://ex/age> ?a }", [K1]));
  t.ok("slot 1 alone: ages stay sealed", ages.length === 24 && ages.every((r) => r.a.includes(SEALED)));
  t.equal("slot 1 alone: a numeric FILTER on sealed ages finds nothing", JSON.parse(run(api, sealed, QUERIES.numeric, [K1])).length, 0);

  // no key: sealed terms, counts and open predicates work
  const bare = JSON.parse(run(api, sealed, QUERIES.all));
  t.ok("no key: sealed terms", bare.length === 24 && bare.every((r) => r.e.includes(SEALED) && !r.e.includes("user")));
  t.equal("no key: counts", run(api, sealed, "SELECT (COUNT(*) AS ?n) WHERE { ?s <http://ex/email> ?e }"),
    run(api, plain, "SELECT (COUNT(*) AS ?n) WHERE { ?s <http://ex/email> ?e }"));
  t.equal("no key: a constant finds nothing", JSON.parse(run(api, sealed, QUERIES.constant)).length, 0);
  t.equal("no key: a function on a sealed term is a type error",
    JSON.parse(run(api, sealed, QUERIES.filter)).length, 0);

  // keys belong to the handle; a wrong key is refused by id
  const a = new api.Graph(sealed, [K1]);
  const b = new api.Graph(sealed);
  try {
    t.equal("one handle with the key", JSON.parse(a.query(QUERIES.constant, "json")).rows.length, 3);
    t.equal("another handle without it", JSON.parse(b.query(QUERIES.constant, "json")).rows.length, 0);
  } finally {
    a.free(); b.free();
  }
  t.match("a wrong key is refused at open", raised(() => new api.Graph(sealed, ["ee".repeat(32)])), /matches no slot/);

  // build errors name what is wrong
  t.match("an IRI object of a sealed predicate is refused by name",
    raised(() => api.build_with_card_syntax(NT + "<http://ex/x> <http://ex/email> <mailto:x@example.org> .\n", "nt", "", "", undefined, PLAN)),
    /only literals can be sealed/);
  t.match("a slot without a key is refused",
    raised(() => api.build_with_card_syntax(NT, "nt", "", "", undefined, JSON.stringify({ keys: { 1: K1 }, predicates: { "http://ex/email": 2 } }))),
    /slot 2 has no/);
  t.match("a plan that is not JSON is refused",
    raised(() => api.build_with_card_syntax(NT, "nt", "", "", undefined, "{nope")), /not JSON/);
  summary = { sealed: sealed.length, plain: plain.length };
} catch (error) {
  t.threw("sealed literals in the browser engine", error);
}
t.finish(summary);
