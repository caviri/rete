// Job runner shared by worker.js (module Worker) and client.js (main-thread fallback). Pure ESM, no DOM.
//
//   runJob({kind:'structure'|'structure-desc'|'heat', model, options}, {onProgress(fraction, stage), shouldCancel()}) -> Promise<results>
//     options.prepare = {module, fn}: before solving, `await (await import(module))[fn](model)` gives the model (so meshing can run in the
//     worker too). `module` is resolved relative to THIS file (docs/building/fea/), so './mesh.js' is the mesh module next to it; an absolute
//     URL works too. options.method etc. go to fem.solveAsync.
//     Cancelling: shouldCancel() is polled by the long loops, which yield to the event loop every ~20 ms (fem.solveAsync, sparse.factorAsync),
//     so a message to a Worker is seen within about that time (plus the longest uninterrupted step: ordering and CSR conversion, tens of ms
//     for 50,000 dofs). The error then has .cancelled = true. No SharedArrayBuffer is used (it needs cross-origin isolation).
//   collectTransfers(results) -> [ArrayBuffer] of every typed array in the results (each buffer once), for postMessage(msg, list).
import { solveAsync } from './fem.js';
import { solveSteadyAsync } from './heat2d.js';

export async function runJob(msg, hooks = {}) {
  const options = Object.assign({}, msg.options || {});
  let model = msg.model;
  if (options.prepare) {
    const { module, fn } = options.prepare;
    const mod = await import(module);
    if (typeof mod[fn] !== 'function') throw new Error('prepare: ' + module + ' has no function ' + fn);
    if (hooks.onProgress) hooks.onProgress(0, 'prepare');
    model = await mod[fn](model);
    delete options.prepare;
    if (hooks.shouldCancel && hooks.shouldCancel()) { const e = new Error('cancelled'); e.cancelled = true; throw e; }
  }
  const opts = Object.assign(options, { onProgress: hooks.onProgress, shouldCancel: hooks.shouldCancel });
  if (msg.kind === 'structure') return solveAsync(model, opts);
  if (msg.kind === 'structure-desc') {   // the description of the house structure (fea-model.js): meshing and solving both here, off the main thread; the mesh, its map and the solved model come back
    const { buildFeModel } = await import('./mesh.js'); if (hooks.onProgress) hooks.onProgress(0, 'mesh');
    const built = buildFeModel(model), results = await solveAsync(built.model, opts);
    return { results, model: built.model, map: built.map, stats: built.stats };
  }
  if (msg.kind === 'heat') return solveSteadyAsync(model, opts);
  throw new Error('unknown job kind ' + msg.kind);
}

export function collectTransfers(obj) {
  const seen = new Set(), out = [];
  const walk = (o) => {
    if (!o || typeof o !== 'object') return;
    if (ArrayBuffer.isView(o)) { const b = o.buffer; if (b instanceof ArrayBuffer && b.byteLength && !seen.has(b)) { seen.add(b); out.push(b); } return; }
    if (seen.has(o)) return; seen.add(o);
    if (Array.isArray(o)) { for (const v of o) walk(v); return; }
    for (const k of Object.keys(o)) walk(o[k]);
  };
  walk(obj);
  return out;
}
