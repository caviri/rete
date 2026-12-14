// Keys in the extension's settings: a seal key file opens sealed values, an age
// identity file or a passphrase opens a .rete.age file, for every graph the
// server opens (its own and its query workers'). Driven over stdio as Claude
// Desktop does, with the settings as environment variables (manifest.json
// maps user_config to them). The keys never reach a tool answer or stderr.
// The age fixtures are made by the real `age` and live with the Rust tests;
// the identity is a TEST key.
import assert from "node:assert/strict";
import { mkdtemp, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { build } from "rete-graph";

import { loadSecrets, scrub } from "../src/secrets.mjs";

const here = dirname(fileURLToPath(import.meta.url));
const SERVER = join(here, "..", "build", "server", "index.mjs");
const AGE = join(here, "..", "..", "..", "crates", "rete-core", "tests", "fixtures", "age");
const KEY = "00112233445566778899aabbccddeeff00112233445566778899aabbccddeeff";
const PASSPHRASE = "rete-test-passphrase";
const B64 = "http://www.w3.org/2001/XMLSchema#base64Binary";
const SECRET = Buffer.from("a sealed note: the key is under the mat").toString("base64");
const NT = `<https://ex/a> <https://ex/note> "${SECRET}"^^<${B64}> .\n<https://ex/a> <https://ex/name> "Ann" .\n`;
const NOTE = "SELECT ?n WHERE { <https://ex/a> <https://ex/note> ?n }";
const COUNT = "SELECT (COUNT(*) AS ?n) WHERE { ?s ?p ?o }";

/** A server over `dir`, with `env` as its settings; its stderr is collected. */
async function connect(t, dir, env = {}) {
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: [SERVER, dir],
    env: { ...process.env, ...env },
    stderr: "pipe",
  });
  let stderr = "";
  transport.stderr.on("data", (d) => (stderr += d));
  const client = new Client({ name: "enc", version: "0" });
  await client.connect(transport);
  t.after(() => client.close());
  const call = (name, args) => client.callTool({ name, arguments: args });
  return { call, stderr: () => stderr };
}

const text = (r) => r.content[0].text;
const ok = (r) => {
  assert.ok(!r.isError, `tool errored: ${text(r)}`);
  return JSON.parse(text(r));
};

async function sealedDir() {
  const dir = await mkdtemp(join(tmpdir(), "rete-mcpb-seal-"));
  await writeFile(join(dir, "notes.rete"), await build(NT, "nt", { sealKey: KEY }));
  await writeFile(join(dir, "seal.key"), `# a seal key\n${KEY}\n`);
  return dir;
}

async function ageDir() {
  const dir = await mkdtemp(join(tmpdir(), "rete-mcpb-age-"));
  for (const [from, to] of [
    ["age-test.x25519.rete.age", "keyed.rete.age"],
    ["age-test.scrypt.rete.age", "locked.rete.age"],
  ]) {
    await writeFile(join(dir, to), await readFile(join(AGE, from)));
  }
  return dir;
}

test("a seal key file opens sealed values; without it they stay sealed", async (t) => {
  const dir = await sealedDir();
  const withKey = await connect(t, dir, { RETE_SEAL_KEY_FILE: join(dir, "seal.key") });
  const rows = ok(await withKey.call("sparql_query", { dataset: "notes", query: NOTE }));
  assert.equal(rows.rows[0].n, SECRET);

  const without = await connect(t, dir);
  const sealed = ok(await without.call("sparql_query", { dataset: "notes", query: NOTE }));
  assert.notEqual(sealed.rows[0].n, SECRET);
  assert.ok(!JSON.stringify(sealed).includes(SECRET));
});

test("a background query reads sealed values too", async (t) => {
  const dir = await sealedDir();
  const { call } = await connect(t, dir, { RETE_SEAL_KEY_FILE: join(dir, "seal.key") });
  const started = ok(await call("start_query", { dataset: "notes", query: NOTE }));
  const done = ok(await call("query_status", { job_id: started.job_id ?? started.id, wait_seconds: 30 }));
  assert.ok(JSON.stringify(done).includes(SECRET), JSON.stringify(done));
});

test("an age identity file opens a .rete.age by its name; no key says why", async (t) => {
  const dir = await ageDir();
  const identityFile = join(AGE, "test-identity.txt");
  const { call } = await connect(t, dir, { RETE_AGE_IDENTITY_FILE: identityFile });
  const listed = ok(await call("list_datasets", {}));
  assert.ok(listed.local.some((d) => d.key === "keyed"), JSON.stringify(listed.local));
  const rows = ok(await call("sparql_query", { dataset: "keyed", query: COUNT }));
  assert.equal(rows.rows[0].n, 7800);
  assert.equal(rows.stats.where, "local file (lazy byte-range reads)");
  assert.ok(rows.stats.bytesRead > 0);
  // a passphrase file asks for a passphrase
  const locked = await call("sparql_query", { dataset: "locked", query: COUNT });
  assert.ok(locked.isError);
  assert.match(text(locked), /passphrase/);

  const bare = await connect(t, dir);
  const refused = await bare.call("sparql_query", { dataset: "keyed", query: COUNT });
  assert.ok(refused.isError);
  assert.match(text(refused), /age-encrypted.*identity/);
});

test("a passphrase opens a file encrypted to one, and a wrong one is refused by name", async (t) => {
  const dir = await ageDir();
  const good = await connect(t, dir, { RETE_AGE_PASSPHRASE: PASSPHRASE });
  const rows = ok(await good.call("sparql_query", { dataset: "locked", query: COUNT }));
  assert.equal(rows.rows[0].n, 7800);

  const wrong = await connect(t, dir, { RETE_AGE_PASSPHRASE: "not-the-passphrase" });
  const refused = await wrong.call("sparql_query", { dataset: "locked", query: COUNT });
  assert.ok(refused.isError);
  assert.match(text(refused), /no identity or passphrase given opens/);
  assert.ok(!text(refused).includes("not-the-passphrase"));
});

test("a bad setting is named at start-up, without its content", async (t) => {
  const dir = await sealedDir();
  const bad = join(dir, "bad.key");
  await writeFile(bad, "this is not a key but it is long enough to be mistaken for one\n");
  const server = await connect(t, dir, { RETE_SEAL_KEY_FILE: bad });
  assert.match(server.stderr(), /line 1: a seal key is 64 hex characters/);
  assert.ok(!server.stderr().includes("mistaken"));
  const missing = await connect(t, dir, { RETE_AGE_IDENTITY_FILE: join(dir, "nope.txt") });
  assert.match(missing.stderr(), /nope\.txt cannot be read/);
});

test("keys appear in no tool answer and not on stderr", async (t) => {
  const dir = await sealedDir();
  const identityFile = join(AGE, "test-identity.txt");
  const identity = (await readFile(identityFile, "utf8")).split("\n").find((l) => l.startsWith("AGE-SECRET-KEY-1"));
  const server = await connect(t, dir, {
    RETE_SEAL_KEY_FILE: join(dir, "seal.key"),
    RETE_AGE_IDENTITY_FILE: identityFile,
    RETE_AGE_PASSPHRASE: PASSPHRASE,
  });
  const answers = [];
  answers.push(text(await server.call("about", {})));
  answers.push(text(await server.call("list_datasets", {})));
  answers.push(text(await server.call("sparql_query", { dataset: "notes", query: NOTE })));
  answers.push(text(await server.call("sparql_query", { dataset: "notes", query: "SELECT" })));
  answers.push(text(await server.call("sparql_query", { dataset: "nope", query: NOTE })));
  for (const out of [...answers, server.stderr()]) {
    assert.ok(!out.includes(KEY), "the seal key");
    assert.ok(!out.includes(identity), "the age identity");
    assert.ok(!out.includes(PASSPHRASE), "the passphrase");
  }
  assert.match(server.stderr(), /1 seal key\(s\), 1 age identity file\(s\), passphrase set/);
});

test("scrub removes keys from text, and settings left empty are no settings", async () => {
  const dir = await mkdtemp(join(tmpdir(), "rete-mcpb-scrub-"));
  const file = join(dir, "k");
  await writeFile(file, `${KEY}\n`);
  const got = loadSecrets({ RETE_SEAL_KEY_FILE: file, RETE_AGE_PASSPHRASE: "" });
  assert.deepEqual(got.keys, [KEY]);
  assert.equal(got.passphrase, undefined);
  const none = loadSecrets({
    RETE_SEAL_KEY_FILE: "${user_config.seal_key_file}",
    RETE_AGE_IDENTITY_FILE: "",
  });
  assert.deepEqual([none.keys, none.identity, none.problems], [[], [], []]);
  // scrub() works on this process's settings, which are none here
  assert.equal(scrub(`a key ${KEY}`), `a key ${KEY}`);
  assert.equal(scrub("AGE-SECRET-KEY-1QQQQQQQQQQQQQQQQQQQQQQQQQQQQQQQQQQQQQQQQQQQQQQQQQQQQQQQQQQQ"), "[age identity]");
});
