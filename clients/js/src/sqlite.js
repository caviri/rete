// Lazy companion of the JS client. Only the OPFS backend and explicit
// SQLite interchange need to download this module and sqlite3.wasm.
import init from "@sqlite.org/sqlite-wasm";

let ready, pool;
const sqlite = () => (ready ??= init());
const schema = `
  CREATE TABLE rete_sidecar(layout INTEGER NOT NULL, base_hash BLOB NOT NULL,
    base_size INTEGER NOT NULL, base_source TEXT NOT NULL);
  CREATE TABLE quad_edits(s TEXT, p TEXT, o TEXT, g TEXT, present INTEGER NOT NULL,
    PRIMARY KEY(s,p,o,g)) WITHOUT ROWID;`;

function create(db, { hash, size }) {
  db.exec(schema);
  // Never put signed remote URLs or credentials in portable exports.
  const bytes = Uint8Array.from(hash.match(/../g), (hex) => parseInt(hex, 16));
  db.exec("INSERT INTO rete_sidecar VALUES(2,?,?,?)", { bind: [bytes, size, "rete-graph/browser"] });
}

function read(db, hash) {
  const meta = db.selectArrays("SELECT layout, lower(hex(base_hash)) FROM rete_sidecar LIMIT 2");
  if (meta.length !== 1 || meta[0][0] !== 2 || meta[0][1] !== hash) {
    throw new Error("Sidecar layout or base content hash does not match");
  }
  const rows = db.selectArrays("SELECT s,p,o,g,present FROM quad_edits LIMIT 2000001");
  if (rows.length > 2_000_000) throw new Error("Sidecar exceeds 2000000 edited quads");
  return rows.map(([s, p, o, g, value]) => {
    if (![s, p, o, g].every((t) => typeof t === "string") || ![0, 1].includes(value)) {
      throw new Error("Invalid quad_edits row");
    }
    return [[s, p, o, g || null], value === 1];
  });
}

function write(db, { clear, patch = [] }) {
  if (clear) db.exec("DELETE FROM quad_edits");
  const put = db.prepare("INSERT OR REPLACE INTO quad_edits VALUES(?,?,?,?,?)");
  try {
    const del = db.prepare("DELETE FROM quad_edits WHERE s=? AND p=? AND o=? AND g=?");
    try {
      for (const [[s, p, o, g], value] of patch) {
        const key = [s, p, o, g ?? ""];
        if (value === null) del.bind(key).stepReset();
        else put.bind([...key, Number(value)]).stepReset();
      }
    } finally {
      del.finalize();
    }
  } finally {
    put.finalize();
  }
}

// The caller holds one origin-wide Web Lock for this pool. Release all
// SyncAccessHandles before handing the lock to a different tab/worker.
export async function withDatabase(base, action) {
  if (
    !globalThis.FileSystemFileHandle?.prototype.createSyncAccessHandle ||
    !navigator.storage?.getDirectory
  ) {
    throw new Error(
      'SQLite needs OPFS sync access in a dedicated worker. Use { storage: "indexeddb" } instead.',
    );
  }
  const api = await sqlite();
  pool ??= await api.installOpfsSAHPoolVfs({ name: "rete-edits-v2", directory: ".rete-edits-v2" });
  await pool.unpauseVfs();
  try {
    await pool.reserveMinimumCapacity(pool.getFileCount() + 3);
    const db = new pool.OpfsSAHPoolDb("/" + base.hash + ".sqlite");
    try {
      db.exec("PRAGMA synchronous=FULL");
      if (!db.selectValue("SELECT count(*) FROM sqlite_schema WHERE type='table'")) {
        db.transaction(() => create(db, base));
      }
      return await action({
        read: () => read(db, base.hash),
        commit: (changes) => db.transaction(() => write(db, changes)),
      });
    } finally {
      db.close();
    }
  } finally {
    pool.pauseVfs();
  }
}

export async function encode(base, rows) {
  const api = await sqlite();
  const db = new api.oo1.DB(":memory:");
  try {
    create(db, base);
    db.transaction(() => write(db, { patch: rows }));
    return api.capi.sqlite3_js_db_export(db.pointer);
  } finally {
    db.close();
  }
}

// Inspect a standalone image in a separate read-only database. Never install
// the supplied database, its indexes or triggers into the persistent store.
export async function decode(base, bytes) {
  const { capi, wasm, oo1 } = await sqlite();
  const db = new oo1.DB(":memory:");
  let ptr;
  try {
    // Native SQLite retains WAL mode in the header after checkpointing.
    // sqlite3_deserialize requires rollback format. Only modify a private copy.
    if (bytes[18] === 2 && bytes[19] === 2) {
      bytes = bytes.slice();
      bytes[18] = bytes[19] = 1;
    }
    ptr = wasm.allocFromTypedArray(bytes);
    const rc = capi.sqlite3_deserialize(
      db.pointer,
      "main",
      ptr,
      bytes.length,
      bytes.length,
      capi.SQLITE_DESERIALIZE_READONLY,
    );
    if (rc) throw new Error("Cannot deserialize SQLite sidecar: " + rc);
    db.exec("PRAGMA trusted_schema=OFF; PRAGMA query_only=ON");
    return read(db, base.hash);
  } finally {
    db.close();
    if (ptr) wasm.dealloc(ptr);
  }
}
