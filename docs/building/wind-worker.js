// The Web Worker of the wind run: the solver on typed arrays away from the page's thread (wind-runner.js has the code). A module worker: new Worker(url, { type: 'module' }).
import { Runner } from './wind-runner.js';

const runner = new Runner((msg, transfer) => self.postMessage(msg, transfer || []));
self.onmessage = e => runner.handle(e.data);
