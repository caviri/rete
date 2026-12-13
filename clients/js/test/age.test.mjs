// Whole-file encryption from JavaScript: open({ identity, passphrase }) reads a
// `.rete.age` (an age v1 file around a `.rete`), in memory, over HTTP ranges
// and from a file:// URL, with the same answers as the plain file; without the
// key it throws and says why. The fixtures are made by the real `age` and live
// with the Rust tests; the identity is a TEST key.
import assert from "node:assert/strict";
import { readFileSync, writeFileSync, mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";

import { open } from "../dist/index.js";
import { serveBytes } from "./range-server.mjs";

const here = dirname(fileURLToPath(import.meta.url));
const FIX = join(here, "../../../crates/rete-core/tests/fixtures/age");
const plain = new Uint8Array(readFileSync(join(FIX, "age-test.plain.bin")));
const x25519 = new Uint8Array(readFileSync(join(FIX, "age-test.x25519.rete.age")));
const scrypt = new Uint8Array(readFileSync(join(FIX, "age-test.scrypt.rete.age")));
const identityFile = readFileSync(join(FIX, "test-identity.txt"), "utf8");
const identity = identityFile.split("\n").find((l) => l.startsWith("AGE-SECRET-KEY-1"));
const PASSPHRASE = "rete-test-passphrase";

const QUERIES = [
  "SELECT (COUNT(*) AS ?n) WHERE { ?s ?p ?o }",
  "SELECT ?o WHERE { <http://example.org/item/17> <http://example.org/size> ?o }",
  'SELECT ?s WHERE { ?s <http://www.w3.org/2000/01/rdf-schema#label> ?l . FILTER(CONTAINS(?l, "river")) } ORDER BY ?s LIMIT 20',
];
const answers = (g) => QUERIES.map((q) => JSON.stringify(g.query(q)));

const want = answers(await open(plain));

test("bytes: an identity opens an age file, and the answers equal the plain file's", async () => {
  assert.deepEqual(answers(await open(x25519, { identity })), want);
  // the text of an identity file, and an array, work too
  assert.deepEqual(answers(await open(x25519, { identity: identityFile })), want);
  assert.deepEqual(answers(await open(x25519, { identity: [identity] })), want);
  assert.deepEqual(answers(await open(scrypt, { passphrase: PASSPHRASE })), want);
});

test("without the key it throws, naming the reason", async () => {
  await assert.rejects(open(x25519), /age-encrypted.*identity/);
  await assert.rejects(open(scrypt, { identity }), /passphrase/);
  await assert.rejects(open(scrypt, { passphrase: "wrong" }), /no identity or passphrase given opens/);
  await assert.rejects(open(x25519, { identity: 42 }), TypeError);
  // a plain file ignores both
  assert.deepEqual(answers(await open(plain, { identity })), want);
});

test("a damaged or truncated file throws by name", async () => {
  const at = Buffer.from(x25519).indexOf("\n--- ") + 5 + 10;
  const bad = Uint8Array.from(x25519);
  bad[at] = bad[at] === 0x41 ? 0x42 : 0x41;
  await assert.rejects(open(bad, { identity }), /MAC/);
  const flipped = Uint8Array.from(x25519);
  flipped[flipped.length - 5] ^= 1;
  await assert.rejects(open(flipped, { identity }), /chunk/);
  await assert.rejects(open(x25519.subarray(0, x25519.length - 100), { identity }));
  const armored = new TextEncoder().encode(
    "-----BEGIN AGE ENCRYPTED FILE-----\nYWdl\n-----END AGE ENCRYPTED FILE-----\n",
  );
  await assert.rejects(open(armored), /armored/);
});

test("remote: ranges over HTTP answer like the plain file", async () => {
  const srv = await serveBytes(x25519);
  try {
    await assert.rejects(open(srv.url), /age-encrypted.*identity/);
    const g = await open(srv.url, { identity });
    assert.deepEqual(answers(g), want);
    const s = await srv.stats();
    assert.ok(s.requests >= 1);
    // the same file with the passphrase only
  } finally {
    await srv.close();
  }
  const srv2 = await serveBytes(scrypt);
  try {
    assert.deepEqual(answers(await open(srv2.url, { passphrase: PASSPHRASE })), want);
  } finally {
    await srv2.close();
  }
});

test("remote: a file cut short fails at open, by name", async () => {
  const srv = await serveBytes(x25519.subarray(0, x25519.length - 100));
  try {
    await assert.rejects(open(srv.url, { identity }), /truncated|chunk/);
  } finally {
    await srv.close();
  }
});

test("file:// in Node reads an age file lazily", async () => {
  const dir = mkdtempSync(join(tmpdir(), "rete-age-"));
  const path = join(dir, "g.rete.age");
  writeFileSync(path, x25519);
  const g = await open(pathToFileURL(path).href, { identity });
  assert.deepEqual(answers(g), want);
  await assert.rejects(open(pathToFileURL(path).href), /age-encrypted/);
});

test("identities belong to one graph: two graphs, two keys, side by side", async () => {
  const a = await open(x25519, { identity });
  const b = await open(scrypt, { passphrase: PASSPHRASE });
  assert.deepEqual(answers(a), answers(b));
  // a graph opened later without a key does not inherit the earlier ones
  await assert.rejects(open(x25519), /age-encrypted/);
});
