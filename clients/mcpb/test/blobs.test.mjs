// The blob section through the extension (`rete build --blobs[=MIN]`): build_rete
// and load_rdf store big base64 files once, raw, when asked; fn:blobRef gives
// the byte range; a part appended to a chat graph keeps the setting; nothing
// changes unless asked.
import assert from "node:assert/strict";
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";

const here = dirname(fileURLToPath(import.meta.url));
const SERVER = join(here, "..", "build", "server", "index.mjs");
const B64 = "http://www.w3.org/2001/XMLSchema#base64Binary";
const FN = "https://w3id.org/rete/fn#";

/** Incompressible bytes behind a magic number, as a real file would be. */
function payload(magic, n, seed) {
  const b = new Uint8Array(n);
  b.set(magic);
  let x = seed;
  for (let i = magic.length; i < n; i++) {
    x ^= x << 13; x ^= x >>> 17; x ^= x << 5;
    b[i] = x & 0xff;
  }
  return Buffer.from(b).toString("base64");
}

const PNG = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a];
const BIG = payload(PNG, 30_000, 7);
const SMALL = payload(PNG, 300, 9);
const line = (s, b64) => `<https://ex/${s}> <https://ex/data> "${b64}"^^<${B64}> .\n`;
const NT = line("a", BIG) + line("s", SMALL);
const REFS =
  `SELECT ?s ?d (<${FN}blobRef>(?d) AS ?r) WHERE { ?s <https://ex/data> ?d } ORDER BY ?s`;

async function connect(t, dir) {
  const client = new Client({ name: "blobs", version: "0" });
  await client.connect(
    new StdioClientTransport({ command: process.execPath, args: dir ? [SERVER, dir] : [SERVER] }),
  );
  t.after(() => client.close());
  return (name, args) => client.callTool({ name, arguments: args });
}

const ok = (result) => {
  assert.ok(!result.isError, `tool errored: ${result.content?.[0]?.text}`);
  return JSON.parse(result.content[0].text);
};

test("build_rete stores files in the blob section when asked", async (t) => {
  const call = await connect(t, await mkdtemp(join(tmpdir(), "rete-mcpb-blobs-")));
  const plain = ok(await call("build_rete", { rdf: NT, output_path: "plain", format: "nt" }));
  const stored = ok(await call("build_rete", { rdf: NT, output_path: "stored", format: "nt", blobs: true }));
  const low = ok(await call("build_rete", { rdf: NT, output_path: "low", format: "nt", blobs: 100 }));

  const [p, s, l] = await Promise.all([plain, stored, low].map(async (b) =>
    ok(await call("sparql_query", { dataset: b.dataset, query: REFS })).rows));
  // The same literals come back from all three.
  for (const r of [p, s, l]) assert.deepEqual(r.map((x) => x.d), [BIG, SMALL]);
  // Only a stored file has a byte range: the 30 KB one at the default 16 KiB,
  // both at 100 bytes, none without the option.
  assert.deepEqual(p.map((x) => x.r ?? null), [null, null]);
  assert.match(s[0].r, /^off=\d+&len=30000&type=image\/png$/);
  assert.equal(s[1].r ?? null, null);
  assert.match(l[1].r, /^off=\d+&len=300&type=image\/png$/);

  const bad = await call("build_rete", { rdf: NT, output_path: "bad", format: "nt", blobs: 0 });
  assert.ok(bad.isError, "blobs: 0 is refused");
});

test("load_rdf keeps the blobs setting for the parts appended after it", async (t) => {
  const call = await connect(t);
  ok(await call("load_rdf", { name: "media.nt", rdf: line("a", BIG), blobs: 100 }));
  ok(await call("load_rdf", { name: "media.nt", rdf: line("s", SMALL), append: true }));
  const { rows } = ok(await call("sparql_query", { dataset: "chat:media", query: REFS }));
  assert.deepEqual(rows.map((x) => x.d), [BIG, SMALL]);
  assert.match(rows[0].r, /^off=\d+&len=30000&/);
  assert.match(rows[1].r, /^off=\d+&len=300&/, "the appended part is stored too");

  // A fresh load without the option writes no section.
  ok(await call("load_rdf", { name: "media.nt", rdf: NT }));
  const again = ok(await call("sparql_query", { dataset: "chat:media", query: REFS })).rows;
  assert.deepEqual(again.map((x) => x.r ?? null), [null, null]);
});
