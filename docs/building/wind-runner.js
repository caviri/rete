// The wind run as a message handler: the same code runs in a Web Worker (wind-worker.js, the baseline everywhere) and, when workers are not there, in the page's own thread in
// slices of about 60 ms (wind.js). Pure: no DOM. SIMULATED (see wind-model.js).
// Messages in:  { cmd: 'init', opts }   build the grid, voxelise, allocate (opts as createRun takes them; the scene arrays are the page's)
//               { cmd: 'run', until: 'end' | 'forever' }   step on (a run that has reached its averaging window's end stops by itself with 'end')
//               { cmd: 'pause' }  { cmd: 'snapshot' }  { cmd: 'dispose' }
// Messages out: { type: 'ready', ... }  { type: 'progress', ... }  { type: 'snapshot', rho, ux, uy, uz, mean, steps, avgCount }  { type: 'done' }  { type: 'error', message }
import { createRun } from './wind-model.js';

export class Runner {
  constructor(post) { this.post = post; this.run = null; this.running = false; this.token = 0; this.chunk = 8; this.msPerStep = 0; this.lastSnap = 0; this.until = 'end'; this.snapMs = 1200; }
  handle(m) {
    try {
      if (m.cmd === 'init') this.init(m.opts);
      else if (m.cmd === 'run') this.start(m.until || 'end');
      else if (m.cmd === 'pause') this.stop();
      else if (m.cmd === 'snapshot') this.snap(true);
      else if (m.cmd === 'dispose') { this.stop(); this.run = null; }
    } catch (e) { this.stop(); this.post({ type: 'error', message: String((e && e.message) || e) }); }
  }
  init(opts) {
    this.stop(); this.run = null;
    const t0 = Date.now();
    const run = createRun(opts); this.run = run; this.chunk = 4; this.msPerStep = 0;
    this.post({ type: 'ready', G: run.G, stats: run.voxel, solid: run.solid, spinSteps: run.spinSteps, avgSteps: run.avgSteps, memoryBytes: run.memoryBytes, voxelMs: Date.now() - t0, stepsPerT: run.units.stepsPerT, tau0: run.tau0, cs: run.cs, profile: run.profile, cells: run.G.nx * run.G.ny * run.G.nz }, []);
  }
  start(until) {
    if (!this.run || this.run.calm) return;
    this.until = until; if (this.running) return;
    this.running = true; const tk = ++this.token; this.lastSnap = Date.now(); this.loop(tk);
  }
  stop() { if (this.running) { this.running = false; this.token++; if (this.run) this.snap(true); this.post({ type: 'progress', ...this.info(), paused: true }); } }
  info() { const r = this.run, p = r.progress(); return { steps: p.steps, phase: p.phase, avgSteps: p.avgSteps, msPerStep: +this.msPerStep.toFixed(3), fraction: p.fraction, health: r.health() }; }
  snap(force) {
    const r = this.run; if (!r) return; const mean = r.averaged() > 0, f = r.fields(mean);
    this.lastSnap = Date.now();
    this.post({ type: 'snapshot', rho: f.rho, ux: f.ux, uy: f.uy, uz: f.uz, mean, steps: r.steps, avgCount: r.averaged(), phase: r.status, forced: !!force }, [f.rho.buffer, f.ux.buffer, f.uy.buffer, f.uz.buffer]);
  }
  async loop(tk) {
    const r = this.run, end = r.spinSteps + r.avgSteps;
    while (this.running && tk === this.token) {
      const t0 = (typeof performance !== 'undefined' ? performance : Date).now();
      let n = this.chunk; if (this.until === 'end' && r.steps < end) n = Math.min(n, end - r.steps);
      r.advance(n);
      const dt = (typeof performance !== 'undefined' ? performance : Date).now() - t0;
      this.msPerStep = this.msPerStep ? 0.7 * this.msPerStep + 0.3 * dt / n : dt / n;
      this.chunk = Math.max(1, Math.min(200, Math.round(60 / Math.max(this.msPerStep, 0.01))));   // about 60 ms of work between two looks at the message queue
      if (r.unstable) { this.running = false; this.post({ type: 'progress', ...this.info() }); this.post({ type: 'error', message: 'unstable', unstable: true }); return; }
      this.post({ type: 'progress', ...this.info() });
      const finished = this.until === 'end' && r.steps >= end;
      if (finished || Date.now() - this.lastSnap > this.snapMs) this.snap(finished);
      if (finished) { this.running = false; this.post({ type: 'done', steps: r.steps }); return; }
      await new Promise(res => setTimeout(res, 0));
    }
  }
}
