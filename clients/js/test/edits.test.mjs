import assert from "node:assert/strict";
import test from "node:test";
import { build, openLocal, wasm } from "../dist/index.js";

test("WASM plans a whole update without committing it and replaces overlays", async () => {
  const bytes = await build("<urn:a> <urn:p> <urn:b> .");
  const g = new wasm.Graph(bytes);
  const hash = g.content_hash();
  const ask = (query) => JSON.parse(g.query("ASK { " + query + " }", "json")).boolean;
  try {
    const [inserted, deleted, patch] = JSON.parse(
      g.plan_update(
        "[]",
        `
      INSERT DATA { <urn:b> <urn:p> <urn:c> };
      DELETE { ?s <urn:p> ?o } INSERT { ?s <urn:q> ?o }
      WHERE { ?s <urn:p> ?o }
    `,
      ),
    );
    assert.deepEqual([inserted, deleted], [3, 2]);
    assert.equal(ask("?s <urn:q> ?o"), false);
    const edits = JSON.stringify(patch.filter(([, present]) => present !== null));
    g.set_delta(edits);
    assert.equal(ask("<urn:a> <urn:q> ?x . ?x <urn:q> <urn:c>"), true);
    assert.equal(ask("?s <urn:p> ?o"), false);
    assert.equal(g.content_hash(), hash);

    assert.throws(() => g.plan_update(edits, "CLEAR ALL; LOAD <urn:bad>"), /LOAD/);
    g.set_delta(edits);
    const [added, removed, undo] = JSON.parse(
      g.plan_update(
        edits,
        `
      CLEAR ALL; INSERT DATA { <urn:a> <urn:p> <urn:b> }
    `,
      ),
    );
    assert.deepEqual([added, removed], [1, 2]);
    assert.equal(undo.length, 3);
    assert.ok(undo.every(([, value]) => value === null));
    g.set_delta("[]");
    assert.equal(ask("<urn:a> <urn:p> <urn:b>"), true);
    assert.throws(() => g.set_delta("invalid JSON"));
  } finally {
    g.free();
  }
});

test("openLocal rejects unknown stores and does not silently fall back to memory on Node", async () => {
  await assert.rejects(openLocal(new Uint8Array(), { storage: "unknown" }), /storage must be/);
  await assert.rejects(openLocal(new Uint8Array()), /secure browser context/);
});
