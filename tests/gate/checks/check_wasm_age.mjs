// Whole-file encryption in the browser engine: a `.rete.age` (an age v1 file
// around a .rete, built by tests/gate/fixtures.sh with a TEST identity) is
// opened with the identity in memory and over HTTP ranges, and answers like the
// plain file. Without the identity, or with the wrong one, the open throws and
// says why. A damaged copy and a work factor above the browser's limit are
// refused by name. The remote opens run the engine's own synchronous-XHR range
// reader (Node's bridge, as the npm package uses it) against a range server in
// a worker thread. Every assertion is collected (_expect.mjs).
import fs from "node:fs";
import vm from "node:vm";
import { webcrypto } from "node:crypto";
import { TextDecoder, TextEncoder } from "node:util";
import { pathToFileURL } from "node:url";
import { expect } from "./_expect.mjs";

const root = process.env.RETE_ROOT || "/work";
const gluePath = process.env.RETE_WASM_GLUE || `${root}/web/pkg-nomodules/rete_wasm.js`;
const wasmPath = process.env.RETE_WASM_BINARY || `${root}/web/pkg-nomodules/rete_wasm_bg.wasm`;
const cache = `${root}/tests/gate/.cache`;

const t = expect("check_wasm_age");

const { install } = await import(pathToFileURL(`${root}/clients/js/src/node-sync-xhr.js`).href);
const { serveBytes } = await import(pathToFileURL(`${root}/clients/js/test/range-server.mjs`).href);
install();

function engine() {
  const context = vm.createContext({
    console, TextDecoder, TextEncoder, URL, WebAssembly, Uint8Array, crypto: webcrypto,
    XMLHttpRequest: globalThis.XMLHttpRequest,
    reteReadMany: globalThis.reteReadMany,
  });
  vm.runInContext(fs.readFileSync(gluePath, "utf8"), context, { filename: gluePath });
  context.wasmBytes = fs.readFileSync(wasmPath);
  vm.runInContext("wasm_bindgen.initSync({ module: wasmBytes })", context);
  return vm.runInContext("wasm_bindgen", context);
}

const Q = "SELECT ?s ?p ?o WHERE { ?s ?p ?o } ORDER BY ?s ?p ?o";
const COUNT = "SELECT (COUNT(*) AS ?n) WHERE { ?s ?p ?o }";

function raised(fn) {
  try { fn(); } catch (e) { return String((e && e.message) || e); }
  return "";
}
const answer = (g, q = Q) => JSON.stringify(JSON.parse(g.query(q, "json")).rows);

let summary = {};
const servers = [];
try {
  const api = engine();
  const plainBytes = new Uint8Array(fs.readFileSync(`${cache}/worldcup2026.rete`));
  const ageBytes = new Uint8Array(fs.readFileSync(`${cache}/worldcup2026.rete.age`));
  const identityText = fs.readFileSync(`${root}/tests/gate/fixtures/age-test-identity.txt`, "utf8");
  const identity = identityText.split("\n").find((l) => l.startsWith("AGE-SECRET-KEY-1"));
  const other = "AGE-SECRET-KEY-1GQ9778VQXMMJVE8SK7J6VT8UJ4HRQUWGSY9SH89UU3GAA4S4MS8QSGQM7X"; // not the fixture's

  t.equal("the fixture is an age file", Buffer.from(ageBytes.subarray(0, 22)).toString("latin1"), "age-encryption.org/v1\n");

  const plain = new api.Graph(plainBytes);
  const want = answer(plain);
  const wantCount = answer(plain, COUNT);
  plain.free();
  t.ok("the plain file has rows", JSON.parse(want).length === 7);

  // In memory.
  const mem = new api.Graph(ageBytes, undefined, [identity], undefined);
  t.equal("bytes: same rows as the plain file", answer(mem), want);
  mem.free();
  const memText = new api.Graph(ageBytes, undefined, [identityText], undefined);
  t.equal("bytes: the text of an identity file works", answer(memText, COUNT), wantCount);
  memText.free();
  t.match("bytes: no identity", raised(() => new api.Graph(ageBytes)), /age-encrypted.*identity/);
  t.match("bytes: a wrong identity", raised(() => new api.Graph(ageBytes, undefined, [other], undefined)),
    /no identity or passphrase given opens|not an age identity/);

  // Over ranges.
  const srv = await serveBytes(Buffer.from(ageBytes));
  servers.push(srv);
  const remote = new api.RemoteGraph(srv.url, undefined, [identity], undefined);
  t.equal("remote: same rows as the plain file", answer(remote), want);
  t.equal("remote: the count", answer(remote, COUNT), wantCount);
  remote.free();
  t.match("remote: no identity", raised(() => new api.RemoteGraph(srv.url)), /age-encrypted.*identity/);
  t.match("remote: a wrong identity", raised(() => new api.RemoteGraph(srv.url, undefined, [other], undefined)),
    /no identity or passphrase given opens|not an age identity/);
  // Identities belong to one handle: a later open without them still fails.
  t.match("remote: the next open does not inherit them", raised(() => new api.RemoteGraph(srv.url)), /age-encrypted.*identity/);

  // A damaged copy: a bit flipped in the last chunk (and in the header MAC).
  const lastBad = Uint8Array.from(ageBytes);
  lastBad[lastBad.length - 5] ^= 1;
  const badSrv = await serveBytes(Buffer.from(lastBad));
  servers.push(badSrv);
  t.match("bytes: a damaged chunk is named", raised(() => new api.Graph(lastBad, undefined, [identity], undefined)), /chunk 0/);
  t.match("remote: a damaged chunk is named", raised(() => { const g = new api.RemoteGraph(badSrv.url, undefined, [identity], undefined); try { g.query(Q, "json"); } finally { g.free(); } }), /chunk 0|age payload/);
  const macBad = Uint8Array.from(ageBytes);
  const macAt = Buffer.from(ageBytes).indexOf("\n--- ") + 5 + 10;
  macBad[macAt] = macBad[macAt] === 0x41 ? 0x42 : 0x41;
  t.match("bytes: a damaged MAC", raised(() => new api.Graph(macBad, undefined, [identity], undefined)), /MAC/);
  const cut = ageBytes.subarray(0, ageBytes.length - 20);
  t.ok("bytes: a cut file raises", raised(() => new api.Graph(cut, undefined, [identity], undefined)) !== "");

  // The browser engine opens scrypt work factors up to 2^20.
  const salt = "A".repeat(22), body = "A".repeat(43);
  const hostile = new Uint8Array(Buffer.concat([
    Buffer.from(`age-encryption.org/v1\n-> scrypt ${salt} 21\n${body}\n--- ${body}\n`),
    Buffer.alloc(16 + 64),
  ]));
  t.match("a work factor over 2^20 is refused, naming both limits",
    raised(() => new api.Graph(hostile, undefined, undefined, "x")), /2\^21.*limit 2\^20.*CLI opens up to 2\^22/);
  t.match("an armored file is refused with the reason",
    raised(() => new api.Graph(new TextEncoder().encode("-----BEGIN AGE ENCRYPTED FILE-----\nYWdl\n-----END AGE ENCRYPTED FILE-----\n"))), /armored/);

  summary = { age: ageBytes.length, plain: plainBytes.length };
} catch (error) {
  t.threw("whole-file encryption in the browser engine", error);
} finally {
  await Promise.all(servers.map((s) => s.close().catch(() => {})));
}
t.finish(summary);
