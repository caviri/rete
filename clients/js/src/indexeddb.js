// One database per origin. Array keys keep RDF tokens (including named
// graphs) distinct, and let reset delete exactly one base's edits.
export async function withIndexedDB({ hash }, action) {
  const db = await new Promise((resolve, reject) => {
    const req = indexedDB.open("rete-graph-edits", 1);
    req.onupgradeneeded = () => req.result.createObjectStore("quads");
    req.onerror = () => reject(req.error);
    req.onsuccess = () => resolve(req.result);
  });
  const range = IDBKeyRange.bound([hash], [hash, []]);
  function run(mode, work) {
    return new Promise((resolve, reject) => {
      const tx = db.transaction("quads", mode);
      let result;
      tx.oncomplete = () => resolve(result?.result);
      tx.onabort = () => reject(tx.error ?? new Error("IndexedDB transaction aborted"));
      try {
        result = work(tx.objectStore("quads"));
      } catch (error) {
        tx.abort();
        reject(error);
      }
    });
  }
  try {
    // Do not keep an IndexedDB transaction open across WASM or network work.
    // The Web Lock spans both transactions, including WHERE evaluation.
    return await action({
      read: () => run("readonly", (store) => store.getAll(range, 2_000_001)),
      commit: ({ clear, patch = [] }) =>
        run("readwrite", (store) => {
          if (clear) store.delete(range);
          for (const row of patch) {
            const [[s, p, o, g], value] = row;
            const key = [hash, s, p, o, g ?? ""];
            if (value === null) store.delete(key);
            else store.put(row, key);
          }
        }),
    });
  } finally {
    db.close();
  }
}
