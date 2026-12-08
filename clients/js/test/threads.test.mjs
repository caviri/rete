// init({ threads }): the multi-threaded engine is browser-only, so on Node the
// request must fall back to the default engine, say why, and leave every call working.
import assert from "node:assert/strict";
import test from "node:test";

import { build, engineInfo, init, open } from "../dist/index.js";

test("threads on Node fall back to the single-threaded engine and say why", async () => {
  assert.equal(engineInfo().engine, "default");
  await init({ threads: true });
  const info = engineInfo();
  assert.equal(info.engine, "default");
  assert.equal(info.threads, 1);
  assert.match(info.reason, /Node/);
  const g = await open(await build('<http://e/a> <http://e/p> "x" .'));
  assert.equal(g.query("SELECT (COUNT(*) AS ?n) WHERE { ?s ?p ?o }")[0].n.value, "1");
});
