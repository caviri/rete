import { withIndexedDB } from "./indexeddb.js";

// All tabs must agree on the lock name. SAH pools own their entire directory
// while active. IndexedDB can operate independently on each base.
export async function localSession(graph, handle, size, storage) {
  const hash = handle.content_hash();
  if (!/^[a-f0-9]{32}$/i.test(hash) || /^0+$/.test(hash)) {
    throw new Error("Local edits require a base with a content hash");
  }
  const base = { hash, size };
  const indexed = storage === "indexeddb";
  const lock = indexed ? "rete-graph:idb:" + hash : "rete-graph:opfs";
  const access = indexed ? withIndexedDB : (await import("./sqlite.mjs")).withDatabase;
  const run = (action) => navigator.locks.request(lock, () => access(base, action));

  async function execute(op, arg, opts) {
    if (op === "close") return handle.free();
    if (op === "resetChanges") return run((store) => store.commit({ clear: true }));
    if (op === "importSidecar") {
      const rows = await (await import("./sqlite.mjs")).decode(base, arg);
      // Fail before replacing existing edits if WASM cannot open this view.
      handle.set_delta(JSON.stringify(rows));
      return run((store) => store.commit({ clear: true, patch: rows }));
    }
    if (op === "update") {
      return run(async (store) => {
        const rows = await store.read();
        const [inserted, deleted, patch] = JSON.parse(handle.plan_update(JSON.stringify(rows), arg));
        if (patch.length) await store.commit({ patch });
        return { inserted, deleted };
      });
    }
    // Pin a consistent read, then let other writers proceed during the query.
    const rows = await run((store) => store.read());
    if (op === "changes") {
      const added = [],
        deleted = [];
      for (const [quad, present] of rows) (present ? added : deleted).push(quad);
      return { added, deleted };
    }
    if (op === "exportSidecar") return (await import("./sqlite.mjs")).encode(base, rows);
    handle.set_delta(JSON.stringify(rows));
    return graph.queryRaw(arg, opts);
  }

  // Check storage availability on open. Never silently switch backends.
  await run(() => {});
  return { hash, execute };
}

// Distinguish startup failures from errors the editor reports through postMessage.
export class WorkerLoadError extends Error {}

// On a page run both engines in a dedicated worker. In a worker callers
// already own the event loop, so no second worker or extra byte copy is needed.
export function workerSession(url, source, options) {
  let worker;
  try {
    worker = new Worker(url, { type: "module" });
  } catch (cause) {
    throw new WorkerLoadError("Cannot load Rete editing worker", { cause });
  }
  let pending, failure;
  function fail(error) {
    failure = error;
    worker.terminate();
    pending?.reject(error);
    pending = null;
  }
  worker.onerror = (event) => fail(new WorkerLoadError(event.message || "Cannot load Rete editing worker"));
  worker.onmessageerror = () => fail(new Error("Invalid Rete worker response"));
  worker.onmessage = ({ data }) => {
    if (!pending) return;
    if (data.error) pending.reject(Object.assign(new Error(data.error.message), data.error));
    else pending.resolve(data.result);
    pending = null;
  };
  // LocalGraph serializes calls, so there is at most one outstanding request.
  function execute(...args) {
    if (failure) return Promise.reject(failure);
    return new Promise((resolve, reject) => {
      pending = { resolve, reject };
      worker.postMessage(args);
    });
  }
  return execute("open", source, options)
    .then((hash) => ({
      hash,
      execute: (op, ...args) => (op === "close" ? worker.terminate() : execute(op, ...args)),
    }))
    .catch((error) => {
      worker.terminate();
      throw error;
    });
}
