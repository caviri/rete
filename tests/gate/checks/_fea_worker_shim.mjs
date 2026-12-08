// Test helper of check_building_fea_kernel.mjs: runs docs/building/fea/worker.js inside a node worker_thread by giving it the `self` of a
// browser worker. workerData.worker = the file URL of worker.js.
import { parentPort, workerData } from 'node:worker_threads';
globalThis.self = { postMessage: (m, t) => parentPort.postMessage(m, t), onmessage: null };
parentPort.on('message', (d) => globalThis.self.onmessage({ data: d }));
await import(workerData.worker);
parentPort.postMessage({ type: 'ready' });
