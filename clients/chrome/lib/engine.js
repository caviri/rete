// Promise client for the engine worker. The transport is either
//   - a Worker (extension pages: standalone viewer), or
//   - a MessagePort that engine.html (a hidden extension iframe, one per HF page)
//     bridges to its Worker. Both speak {id, op, ...} / {id, ok, result|error}.
// Messages with a negative id are not replies: 0 ready, -2 a notice (a host's rate limit), -3 live progress of the
// running op ({op, bytes, requests, ms}: what it read so far), -4 the worker failed (iframe transport), -5 the first
// rows of a running SELECT, then its row count ({op, vars, rows, total}), as they come.
// The worker runs one op at a time and a sync read cannot be interrupted, so restart() ends the worker (every
// pending call fails with code "cancelled") and starts a fresh one, which opens the last file again.
// A second, light worker (the "light lane") answers the small ops that need no result handle (schema, meta, examples,
// search, peekCard) while the main worker is on a query that has run for 0.4 s or more, so they do not wait behind it.
// It is opened lazily, on the file the main worker has open (peekCard needs no file), with a smaller engine cache, and
// lives until another file is opened. On a host page the engine frame owns it: messages with lane "light" go to it.
// Exposes window.RetelensEngine.
(function () {
  const OPENS = new Set(["open", "openLocal", "openBytes"]);
  const LIGHT_OPS = new Set(["schema", "meta", "examples", "search", "peekCard"]);
  const NO_FILE = new Set(["peekCard"]); // light ops that need no open file
  const HEAVY = new Set(["run", "search", "page", "readRange", "tiles"]); // what the main worker may be stuck on
  const LIGHT_AFTER = 400; // ms the main worker must have been on a call before a light op goes round it
  class Engine {
    constructor(transport) {
      this.seq = 1;
      this.pending = new Map();
      this.listeners = new Set();
      this.isReady = false;
      this.ready = new Promise((res) => (this._ready = res));
      this.lastOpen = null;
      this.restarts = 0;
      this.light = null; // {worker|null, openP, for}: the light lane
      this.attach(transport || Engine.newWorker());
    }
    attach(transport) {
      this.t = transport;
      this.t.onmessage = (ev) => this.onMsg(ev.data, false);
      this.t.onerror = (e) => this.failAll(Object.assign(new Error("engine worker failed: " + (e.message || "load error")), { code: "worker" }));
      if (this.t.start) this.t.start(); // MessagePort
    }
    // a message from the main worker, or (light) from the light worker; over a port the engine frame tags the light
    // lane's non-reply messages with lane "light"
    onMsg(m, light) {
      if (!m) return;
      light = light || m.lane === "light";
      if (m.id === 0) { if (light) return; this.isReady = true; return this._ready(); }
      // the light lane's reads and notices are not the running query's: the live line stays that call's
      if (m.id === -3) { const p = this.pending.get(m.progress.op); return p && !light && p.lane !== "light" ? this.emit({ ...m.progress, call: p.op }) : undefined; } // a call ended by a restart says nothing more
      // the first rows of the running SELECT, then its count (the light lane runs no query)
      if (m.id === -5) { const p = this.pending.get(m.rows.op); return p && !light && p.lane !== "light" ? this.emit({ rows: m.rows, op: m.rows.op, call: p.op }) : undefined; }
      if (m.id === -2) return light ? undefined : this.emit({ notice: m.notice || "" });
      if (m.id === -4) {
        const err = Object.assign(new Error("engine worker failed: " + ((m.error && m.error.message) || "load error")), { code: "worker" });
        return light ? this.dropLight(err) : this.failAll(err);
      }
      const p = this.pending.get(m.id);
      if (!p) return;
      this.pending.delete(m.id);
      if (m.ok) p.resolve(m.result);
      else p.reject(Object.assign(new Error(m.error.message), m.error));
      if (!this.hasMain()) this.emit({ idle: true });
    }
    hasMain() { for (const p of this.pending.values()) if (p.lane !== "light") return true; return false; }
    failAll(err) {
      for (const p of this.pending.values()) p.reject(err);
      this.pending.clear();
      if (this.light && this.light.worker) this.light.worker.terminate();
      this.light = null;
      this.emit({ idle: true });
    }

    // ---- the light lane
    // Close the light worker and fail the calls on it (code "cancelled" unless err is given), except those in `keep`.
    dropLight(err, keep) {
      const l = this.light; this.light = null;
      if (l && l.worker) l.worker.terminate();
      else if (l) this.t.postMessage({ retelens: "light-close" });
      const e = err || Object.assign(new Error("Stopped."), { code: "cancelled" });
      for (const [id, p] of [...this.pending]) if (p.lane === "light" && !(keep && keep.has(id))) { this.pending.delete(id); p.reject(e); }
    }
    // the light worker, with the open file opened on it (once); resolves when that has settled
    lightReady(needFile) {
      if (!this.light) {
        const l = this.light = { worker: null, openP: null, for: this.lastOpen };
        if (this.t.terminate) { // a Worker transport: the light worker is ours
          l.worker = Engine.newLightWorker();
          l.worker.onmessage = (ev) => this.onMsg(ev.data, true);
          l.worker.onerror = (e) => { if (this.light === l) this.dropLight(Object.assign(new Error("engine worker failed: " + (e.message || "load error")), { code: "worker" })); };
        }
      }
      const l = this.light;
      if (!needFile) return Promise.resolve();
      if (!l.openP) l.openP = new Promise((resolve, reject) => {
        const id = this.seq++, o = this.lastOpen;
        const msg = { id, op: o.op, ...o.args };
        this.pending.set(id, { resolve, reject, msg, op: o.op, at: performance.now(), lane: "light", internal: true });
        this.lightPost(msg);
      });
      return l.openP;
    }
    lightPost(msg) { if (this.light.worker) this.light.worker.postMessage(msg); else this.t.postMessage({ ...msg, lane: "light" }); }
    // A light op called while the main worker is on a heavy call: once that call has run for LIGHT_AFTER ms, the op goes
    // to the light worker; if the main worker has become free (or is on something small) it queues there as before.
    defer(p) {
      const go = () => {
        if (this.pending.get(p.msg.id) !== p || p.lane !== "light") return; // settled, or a restart sent it to the main worker
        const b = this.busy();
        if (b && HEAVY.has(b.op) && b.ms < LIGHT_AFTER) { setTimeout(go, LIGHT_AFTER - b.ms + 5); return; }
        if (!b || !HEAVY.has(b.op) || (!NO_FILE.has(p.op) && !this.lastOpen)) { p.lane = "main"; this.t.postMessage(p.msg); return; }
        this.lightReady(!NO_FILE.has(p.op)).then(() => { if (this.pending.get(p.msg.id) === p && p.lane === "light") this.lightPost(p.msg); }, (e) => {
          if (this.pending.get(p.msg.id) !== p || p.lane !== "light") return;
          if (e && e.code === "cancelled") return;
          p.lane = "main"; this.t.postMessage(p.msg); // the light open failed: let the main worker answer (and say why)
        });
      };
      go();
    }
    // live progress and notices: fn({op, call, bytes, requests, ms} | {rows, op, call} | {notice} | {idle}); returns unsubscribe
    onProgress(fn) { this.listeners.add(fn); return () => this.listeners.delete(fn); }
    emit(p) { for (const fn of this.listeners) { try { fn(p); } catch (_) {} } }
    // re-send everything still waiting (used after the transport was replaced)
    resend() {
      this.light = null; // the frame (and its light worker) is new
      for (const [id, p] of [...this.pending]) { if (p.internal) { this.pending.delete(id); continue; } p.lane = "main"; this.t.postMessage(p.msg); }
    }
    call(op, args = {}) {
      if (OPENS.has(op)) {
        const same = this.light && this.light.for && this.light.for.op === op && this.light.for.args === args; // restart() opening the same file again
        this.lastOpen = { op, args };
        if (this.light && !same) this.dropLight(); // another file: the light worker's is stale
      }
      return new Promise((resolve, reject) => {
        const id = this.seq++;
        const msg = { id, op, ...args };
        const p = { resolve, reject, msg, op, at: performance.now(), lane: "main" };
        this.pending.set(id, p);
        const b = LIGHT_OPS.has(op) ? this.busy() : null;
        if (b && HEAVY.has(b.op)) { p.lane = "light"; this.defer(p); }
        else this.t.postMessage(msg);
      });
    }
    // the call the main worker is on (the oldest one waiting there): {id, op, ms} or null
    busy() {
      let first = null, fid = 0;
      for (const [id, p] of this.pending) if (p.lane !== "light" && (!first || id < fid)) { first = p; fid = id; }
      return first ? { id: fid, op: first.op, ms: performance.now() - first.at } : null;
    }
    // the id the next call will get: calls from an action on are those with an id at least this
    mark() { return this.seq; }
    // End the worker now and start a fresh one. Pending calls fail with code "cancelled", except those with an id of
    // at least opts.keepFrom, which are sent again to the new worker. The last file is opened again first
    // (opts.reopen === false: the caller opens another one), so they and any later call run on it; the promise
    // settles when that open has.
    restart(opts) {
      const o = opts || {};
      const err = Object.assign(new Error("Stopped."), { code: "cancelled" });
      // the same file again (Stop): the light worker and its calls are still good and carry on; another file: they end
      const stay = o.reopen === false ? () => false : (p) => p.lane === "light";
      const mine = [...this.pending].filter(([, p]) => !stay(p));
      const kept = o.keepFrom != null ? mine.filter(([id]) => id >= o.keepFrom).sort((a, b) => a[0] - b[0]) : [];
      const waiting = mine.filter(([id]) => !(o.keepFrom != null && id >= o.keepFrom)).map(([, p]) => p);
      if (o.reopen === false) this.dropLight(null, new Set(kept.map(([id]) => id))); // rejects its calls but the kept ones
      for (const [id] of mine) this.pending.delete(id);
      for (const [, p] of kept) p.lane = "main";
      this.isReady = false;
      this.ready = new Promise((res) => (this._ready = res));
      this.restarts++;
      if (this.t.terminate) { this.t.terminate(); this.attach(Engine.newWorker()); }
      else this.t.postMessage({ retelens: "restart" }); // the engine frame swaps its worker; the port stays
      for (const p of waiting) { try { p.reject(err); } catch (_) {} }
      this.emit({ idle: true, restarted: true });
      const again = o.reopen === false ? null : this.lastOpen;
      const reopened = again ? this.call(again.op, again.args).then(() => true, (e) => { if (e.code !== "cancelled") console.debug("[retelens] reopening after a restart failed", e); return false; }) : Promise.resolve();
      for (const [id, p] of kept) { p.at = performance.now(); this.pending.set(id, p); this.t.postMessage(p.msg); } // after the reopen: the worker runs them in order
      return reopened;
    }
    open(url) { return this.call("open", { url }); }
    openLocal(file, opts) { return this.call("openLocal", { file, lazy: !!(opts && opts.lazy) }); }
    openBytes(bytes) { return this.call("openBytes", { bytes }); }
    buildJsonld(text) { return this.call("buildJsonld", { text }); }
    tiles() { return this.call("tiles"); }
    readRange(offset, length) { return this.call("readRange", { offset, length }); }
    meta() { return this.call("meta"); }
    peekCard(url) { return this.call("peekCard", { url }); }
    examples() { return this.call("examples"); }
    schema() { return this.call("schema"); }
    run(query) { return this.call("run", { query }); }
    page(handle, offset, limit) { return this.call("page", { handle, offset, limit }); }
    free(handle) { return this.call("free", { handle }); }
    stats() { return this.call("stats"); }
    search(text, limit) { return this.call("search", { text, limit }); }
  }
  Engine.newWorker = () => new Worker(chrome.runtime.getURL("rete-worker.js"));
  Engine.newLightWorker = () => new Worker(chrome.runtime.getURL("rete-worker.js"), { name: "retelens-light" });
  Engine.cancelled = (e) => !!e && e.code === "cancelled";

  // Content scripts: create the hidden engine iframe and hand it one MessagePort.
  Engine.viaIframe = function () {
    const url = chrome.runtime.getURL("engine.html");
    const origin = new URL(url).origin;
    const spawn = () => {
      const f = document.createElement("iframe");
      f.src = url;
      f.setAttribute("data-retelens-engine", "1");
      f.setAttribute("aria-hidden", "true");
      f.tabIndex = -1;
      f.style.cssText = "position:fixed;width:0;height:0;border:0;opacity:0;pointer-events:none;left:-10px;top:-10px";
      const loaded = new Promise((res) => f.addEventListener("load", res, { once: true }));
      document.body.append(f);
      const ch = new MessageChannel();
      loaded.then(() => f.contentWindow.postMessage({ retelens: "port" }, origin, [ch.port2]));
      return { f, port: ch.port1 };
    };
    const first = spawn();
    const eng = new Engine(first.port);
    eng.frame = first.f;
    // watchdog: if the worker never says it is ready, start over once with a fresh frame
    setTimeout(() => {
      if (eng.isReady || eng.restarts) return;
      console.debug("[retelens] engine not ready after 6 s, restarting the engine frame");
      first.f.remove();
      const again = spawn();
      eng.frame = again.f;
      eng.attach(again.port);
      eng.resend();
    }, 6000);
    return eng;
  };

  window.RetelensEngine = Engine;
})();
