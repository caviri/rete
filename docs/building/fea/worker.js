// Module Worker entry of the FEA kernel: new Worker('.../fea/worker.js', {type: 'module'}).
//
// Messages to the worker
//   {type:'solve', id, kind:'structure'|'heat', model, options}    options.prepare = {module, fn} runs fn(model) first (see jobs.js)
//   {type:'cancel', id}
// Messages from the worker
//   {type:'progress', id, fraction, stage}                         at most every 40 ms
//   {type:'done', id, results}                                     typed arrays are transferred, not copied
//   {type:'error', id, message, cancelled, mechanism, node, dof}   cancelled = true after a cancel message
// Several jobs may run at once; they interleave at the yield points of jobs.js. Cancel is seen within about 20 ms plus the longest
// uninterrupted step (see jobs.js); a polled flag in a Set, no SharedArrayBuffer.
import { runJob, collectTransfers } from './jobs.js';

const running = new Set(), cancelled = new Set();

self.onmessage = async (ev) => {
  const m = ev.data;
  if (!m) return;
  if (m.type === 'cancel') { if (running.has(m.id)) cancelled.add(m.id); return; }
  if (m.type !== 'solve') return;
  const id = m.id; let last = 0;
  running.add(id);
  try {
    const results = await runJob(m, {
      onProgress: (fraction, stage) => { const t = Date.now(); if (t - last >= 40 || fraction >= 1) { last = t; self.postMessage({ type: 'progress', id, fraction, stage }); } },
      shouldCancel: () => cancelled.has(id),
    });
    self.postMessage({ type: 'done', id, results }, collectTransfers(results));
  } catch (e) {
    self.postMessage({ type: 'error', id, message: String(e && e.message || e), cancelled: !!(e && e.cancelled), mechanism: !!(e && e.mechanism), node: e && e.node, dof: e && e.dof });
  } finally { running.delete(id); cancelled.delete(id); }
};
