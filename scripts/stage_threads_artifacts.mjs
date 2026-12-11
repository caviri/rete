#!/usr/bin/env node
// Stage the threaded engine's tracked artifacts from web/pkg-threads.
//
//   node scripts/stage_threads_artifacts.mjs [--out docs]
//
// wasm-pack leaves the threaded package in the layout its bundler story
// expects: rete_wasm.js importing ./snippets/wasm-bindgen-rayon-<hash>/src/
// workerHelpers.js, which in turn does `await import('../../..')` — a bare
// directory URL that only a bundler resolves. A plain static host (GitHub
// Pages, `scripts/serve_coi.py`) needs file names, so the three files are
// copied flat, with the engine's own name in them, and the four places that
// name each other are rewritten. The rewrite is exact: every anchor must match
// exactly once, otherwise the wasm-bindgen / wasm-bindgen-rayon release moved
// something and this stops, naming the anchor, rather than shipping a pool that
// cannot start (the "DataCloneError" of the old scaffold was that kind of drift).
//
// Output (beside docs/rete_wasm_async.{js,wasm}):
//   docs/rete_wasm_threads.js        ES module: the wasm-bindgen glue
//   docs/rete_wasm_threads_bg.wasm   the engine
//   docs/rete_wasm_threads_worker.js the pool worker (wasm-bindgen-rayon)
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { copyFileAtomic, writeFileAtomic } from "./atomic_write.mjs";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const args = process.argv.slice(2);
const outDir = path.resolve(ROOT, args.includes("--out") ? args[args.indexOf("--out") + 1] : "docs");
const pkg = path.join(ROOT, "web/pkg-threads");

const GLUE = "rete_wasm_threads.js";
const WASM = "rete_wasm_threads_bg.wasm";
const WORKER = "rete_wasm_threads_worker.js";

function once(text, from, to, what) {
  const hits = text.split(from).length - 1;
  if (hits !== 1) {
    throw new Error(`${what}: expected exactly one \`${from}\`, found ${hits}; ` +
      "wasm-bindgen or wasm-bindgen-rayon changed its output, update scripts/stage_threads_artifacts.mjs");
  }
  return text.replace(from, () => to);
}


// The memory the engine imports must be SHARED (limits flag 0x02) and bounded
// (0x01): without that the pool workers would each get a private copy. The
// first scaffold of this build produced a wasm with its own, unshared memory
// and every worker start failed with a DataCloneError; this is the check that
// would have said so at build time.
function importedMemory(bytes) {
  let p = 8;
  const u = () => { let r = 0, s = 0, x; do { x = bytes[p++]; r += (x & 127) * 2 ** s; s += 7; } while (x & 128); return r; };
  const str = () => { const n = u(); const t = bytes.toString("utf8", p, p + n); p += n; return t; };
  while (p < bytes.length) {
    const id = bytes[p++];
    const end = u() + p;
    if (id === 2) {
      for (let n = u(); n > 0; n--) {
        const mod = str(), name = str(), kind = bytes[p++];
        if (kind === 2) {
          const flags = bytes[p++];
          const min = u();
          const max = flags & 1 ? u() : null;
          return { mod, name, shared: !!(flags & 2), min, max };
        }
        if (kind === 0) u();
        else if (kind === 1) { p++; const f = bytes[p++]; u(); if (f & 1) u(); }
        else if (kind === 3) p += 2;
        else u();
      }
    }
    p = end;
  }
  return null;
}

const wasmBytes = fs.readFileSync(path.join(pkg, "rete_wasm_bg.wasm"));
const mem = importedMemory(wasmBytes);
if (!mem || !mem.shared || mem.max === null) {
  throw new Error(`web/pkg-threads/rete_wasm_bg.wasm does not import a shared, bounded memory (${JSON.stringify(mem)}): ` +
    "the link arguments of scripts/build_wasm_threads.sh did not take effect");
}
console.log(`>> shared memory import ${mem.mod}.${mem.name}: min ${mem.min} pages, max ${mem.max} pages (${(mem.max * 65536 / 2 ** 30).toFixed(1)} GiB)`);
const snippets = path.join(pkg, "snippets");
const dirs = fs.existsSync(snippets) ? fs.readdirSync(snippets).filter((d) => d.startsWith("wasm-bindgen-rayon-")) : [];
if (dirs.length !== 1) throw new Error(`${snippets}: expected one wasm-bindgen-rayon snippet directory, found ${dirs.length}`);
const helper = path.join(snippets, dirs[0], "src/workerHelpers.js");

let glue = fs.readFileSync(path.join(pkg, "rete_wasm.js"), "utf8");
glue = once(
  glue,
  `from './snippets/${dirs[0]}/src/workerHelpers.js'`,
  `from './${WORKER}'`,
  "glue import of the worker helpers",
);
glue = once(glue, "new URL('rete_wasm_bg.wasm', import.meta.url)", `new URL('${WASM}', import.meta.url)`, "default wasm URL");

let worker = fs.readFileSync(helper, "utf8");
worker = once(worker, "await import('../../..')", `await import('./${GLUE}')`, "the worker's import of the glue");
worker = once(worker, "new URL('./workerHelpers.js', import.meta.url)", `new URL('./${WORKER}', import.meta.url)`, "the pool's worker URL");

fs.mkdirSync(outDir, { recursive: true });
// Each file is written beside its destination and renamed over it, with a short
// retry: replacing the wasm in place failed now and then with EPERM on a Windows
// bind mount and left the file deleted (see scripts/atomic_write.mjs).
writeFileAtomic(path.join(outDir, GLUE), glue);
writeFileAtomic(path.join(outDir, WORKER), worker);
copyFileAtomic(path.join(pkg, "rete_wasm_bg.wasm"), path.join(outDir, WASM));
console.log(`>> staged ${GLUE}, ${WORKER}, ${WASM} in ${path.relative(ROOT, outDir) || "."}`);
