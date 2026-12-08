// Client of the FEA worker, with a main-thread fallback. Pure ESM, browser or node.
//
//   createFeaClient(workerUrl, {mainThread: false}) -> {solve(kind, model, options), terminate(), mode}
//     solve(kind, model, {onProgress(fraction, stage), prepare:{module, fn}, method, ...}) -> Promise<results> with .cancel()
//       kind 'structure' (fem.js model) or 'heat' (heat2d.js input). The promise rejects with an Error; err.cancelled is true after cancel(),
//       err.mechanism, err.node, err.dof as in fem.js. The model is copied (structured clone) into the worker, the results are transferred.
//     mode: 'worker' or 'main'. Without Worker (or if the worker fails to start, or with {mainThread: true}) the same jobs run on the main
//       thread, asynchronously (the loops yield every ~20 ms, so the page stays alive and cancel works), only slower to respond.
//     options.prepare: an optional pure hook {module, fn}: fn(model) -> model is run before solving, inside the worker (or the fallback),
//       resolved relative to docs/building/fea/jobs.js (e.g. './mesh.js'); this lets meshing run off the main thread.
//   preprocess(model, prepare) -> Promise<model>: the same hook applied by hand (used by the fallback and tests).
export async function preprocess(model, prepare) {
  if (!prepare) return model;
  const mod = await import(prepare.module);
  return mod[prepare.fn](model);
}

export function createFeaClient(workerUrl, opts = {}) {
  let worker = null, nextId = 1;
  const pending = new Map();   // id -> {resolve, reject, onProgress, msg, cancelled}
  const client = { mode: 'main' };

  const fail = (id, err) => { const p = pending.get(id); if (p) { pending.delete(id); p.reject(err); } };
  const onMessage = (ev) => {
    const m = ev.data, p = m && pending.get(m.id);
    if (!p) return;
    if (m.type === 'progress') { if (p.onProgress) p.onProgress(m.fraction, m.stage); }
    else if (m.type === 'done') { pending.delete(m.id); p.resolve(m.results); }
    else if (m.type === 'error') { pending.delete(m.id); const e = new Error(m.message); e.cancelled = !!m.cancelled; if (m.mechanism) { e.mechanism = true; e.node = m.node; e.dof = m.dof; } p.reject(e); }
  };
  const runMain = async (id, p) => {
    const { runJob } = await import('./jobs.js');
    try {
      const results = await runJob(p.msg, { onProgress: p.onProgress, shouldCancel: () => p.cancelled });
      if (pending.has(id)) { pending.delete(id); p.resolve(results); }
    } catch (e) { if (pending.has(id)) { pending.delete(id); p.reject(e); } }
  };
  const toMain = () => {
    if (worker) { try { worker.terminate(); } catch (e) { /* ignore */ } worker = null; }
    client.mode = 'main';
    for (const [id, p] of pending) runMain(id, p);   // rerun what the dead worker held
  };

  if (!opts.mainThread && workerUrl && typeof Worker !== 'undefined') {
    try {
      worker = new Worker(workerUrl, { type: 'module' });
      worker.onmessage = onMessage;
      worker.onerror = (ev) => { if (ev && ev.preventDefault) ev.preventDefault(); toMain(); };
      client.mode = 'worker';
    } catch (e) { worker = null; client.mode = 'main'; }
  }

  client.solve = (kind, model, options = {}) => {
    const id = nextId++, o = Object.assign({}, options), onProgress = o.onProgress; delete o.onProgress;
    const msg = { type: 'solve', id, kind, model, options: o };
    let p;
    const promise = new Promise((resolve, reject) => {
      p = { resolve, reject, onProgress, msg, cancelled: false };
      pending.set(id, p);
      if (worker) { try { worker.postMessage(msg); } catch (e) { toMain(); } } else runMain(id, p);
    });
    promise.cancel = () => {
      if (!pending.has(id)) return;
      p.cancelled = true;
      if (worker) worker.postMessage({ type: 'cancel', id });   // the worker answers with an error {cancelled: true}
    };
    return promise;
  };
  client.terminate = () => {
    if (worker) { worker.terminate(); worker = null; }
    for (const id of Array.from(pending.keys())) { const e = new Error('terminated'); e.cancelled = true; fail(id, e); }
  };
  return client;
}
