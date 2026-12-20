import { openLocal } from "./index.js";

let graph;
self.onmessage = async ({ data: [op, arg, opts] }) => {
  try {
    let result;
    if (op === "open") {
      graph = await openLocal(arg, opts);
      result = graph.contentHash();
    } else {
      result = await graph[op](arg, opts);
    }
    const transfer = result instanceof Uint8Array ? [result.buffer] : [];
    self.postMessage({ result }, transfer);
  } catch (e) {
    self.postMessage({ error: { ...e, message: e.message ?? String(e), name: e.name ?? "Error" } });
  }
};
