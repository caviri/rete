// XMLHttpRequest shim for the engine worker. Loaded BEFORE the rete-graph bundle (importScripts).
//
// What the wasm engine does with XHR (read from vendor/rete-graph.min.js 0.7.8): `new XMLHttpRequest()` per read,
// `open("GET", url, false)` (sync, worker only), `setRequestHeader("Range", "bytes=a-b")`, `responseType = "arraybuffer"`,
// `send()`, then `status`, `response` and `getResponseHeader(name)` (Content-Range for the total). No multi-range requests,
// no body. `globalThis.reteReadMany` is a Node-only hook and stays undefined here.
//
// For a file with a chunk policy (configure()), reads of exactly that URL are answered from large aligned chunks:
// RAM LRU first, then one real sync XHR per contiguous run of missing chunks. Everything else passes straight through
// to the real XHR. A 429 is waited out (Retry-After) and retried up to 3 times, for chunked and passed-through reads alike.
(function () {
  const Real = self.XMLHttpRequest;
  if (!Real || self.__reteShim) return;
  const MiB = 1048576;
  const io = { requests: 0, bytes: 0, engineRanges: 0, ramHits: 0, idbChunks: 0, retries: 0, waitedMs: 0, passed: 0, chunkReqs: 0, cacheHits: 0, cacheBytes: 0 };
  const asked = new Set(); // response header names the engine asked for (debug)
  const ranges = new Set(); // distinct Range header shapes (debug)
  const S = (self.__reteShim = { io, asked, ranges, cfg: null, ram: new Map(), ramBytes: 0, pending: [], touched: new Set(), rec: null });

  const notice = (text) => { try { self.postMessage({ id: -2, notice: text }); } catch (_) {} };

  // ---- live progress. `io` is reset per file; `mono` only grows, so an op's own reads are mono minus the value at
  // its start. A sync read blocks the worker, but postMessage still goes out at once: the page sees the bytes arrive
  // while the query runs. At most one message every 120 ms (and one per read when reads are slower than that).
  const mono = (S.mono = { bytes: 0, requests: 0 });
  let opBase = { bytes: 0, requests: 0 }, opId = 0, opT0 = 0, lastPost = 0;
  S.opStart = function (id) { opBase = { ...mono }; opId = id; opT0 = Date.now(); lastPost = 0; };
  S.count = function (bytes, requests) { mono.bytes += bytes || 0; mono.requests += requests || 0; progress(); };
  // before the op's reply: its exact total, whatever the throttle held back
  S.opEnd = function () { if (opId && mono.requests !== opBase.requests) { lastPost = 0; progress(); } opId = 0; };
  function progress() {
    const now = Date.now();
    if (!opId || now - lastPost < 120) return;
    lastPost = now;
    try { self.postMessage({ id: -3, progress: { op: opId, bytes: mono.bytes - opBase.bytes, requests: mono.requests - opBase.requests, ms: now - opT0 } }); } catch (_) {}
  }

  // ---- waiting (Atomics.wait on a SharedArrayBuffer when the worker has one, else a bounded busy loop)
  let atomicsOk = null;
  function sleep(ms) {
    ms = Math.min(Math.max(ms, 0), 90000);
    const end = Date.now() + ms;
    if (atomicsOk === null) { try { atomicsOk = typeof SharedArrayBuffer === "function" && !!new Int32Array(new SharedArrayBuffer(4)); } catch (_) { atomicsOk = false; } }
    S.waitMode = atomicsOk ? "atomics" : "busy";
    if (atomicsOk) { const ia = new Int32Array(new SharedArrayBuffer(4)); while (Date.now() < end) Atomics.wait(ia, 0, 0, Math.min(500, end - Date.now())); }
    else { while (Date.now() < end) { /* bounded busy wait */ } }
    io.waitedMs += ms;
  }
  function retryAfterMs(x) {
    const v = x.getResponseHeader("retry-after");
    let s = v == null ? NaN : Number(v);
    if (!Number.isFinite(s) && v) { const t = Date.parse(v); s = Number.isFinite(t) ? (t - Date.now()) / 1000 : NaN; }
    return (Number.isFinite(s) && s > 0 ? s : 5) * 1000;
  }
  // Wait out a 429, telling the status line each second. true = retry.
  function backoff(x, attempt, host) {
    if (attempt >= 3) return false;
    const ms = retryAfterMs(x);
    io.retries++;
    for (let left = Math.ceil(ms / 1000); left > 0; left--) { notice(`${host} rate limit, retrying in ${left} s`); sleep(Math.min(1000, ms)); }
    notice("");
    return true;
  }
  const hostOf = (u) => { try { return new URL(u).host; } catch (_) { return "server"; } };

  // ---- one real ranged read (sync), with 429 backoff
  function fetchRange(url, a, b) {
    for (let attempt = 0; ; attempt++) {
      const x = new Real();
      x.open("GET", url, false);
      x.setRequestHeader("Range", `bytes=${a}-${b}`);
      x.responseType = "arraybuffer";
      x.send();
      io.requests++; io.chunkReqs++;
      if (x.status === 429 && backoff(x, attempt, hostOf(url))) { S.count(0, 1); continue; }
      const body = x.status === 206 || x.status === 200 ? x.response : null;
      if (body) io.bytes += body.byteLength;
      S.count(body ? body.byteLength : 0, 1);
      return { status: x.status, body, x };
    }
  }

  // ---- RAM chunks (LRU by insertion order of a Map)
  const key = (i) => S.cfg.fid + "#" + i;
  function ramGet(i) { const k = key(i), v = S.ram.get(k); if (v) { S.ram.delete(k); S.ram.set(k, v); } return v; }
  function ramPut(i, data) {
    const k = key(i);
    if (S.ram.has(k)) { S.ramBytes -= S.ram.get(k).byteLength; S.ram.delete(k); }
    S.ram.set(k, data); S.ramBytes += data.byteLength;
    while (S.ramBytes > S.cfg.ram && S.ram.size > 1) { const [ok, ov] = S.ram.entries().next().value; S.ram.delete(ok); S.ramBytes -= ov.byteLength; }
  }

  // chunks i0..i1 present in RAM (fetching the missing contiguous runs, one XHR each); returns false on failure
  function ensure(i0, i1) {
    const c = S.cfg, C = c.chunk;
    let i = i0;
    while (i <= i1) {
      if (ramGet(i)) { io.ramHits++; i++; continue; }
      let j = i; while (j + 1 <= i1 && !S.ram.has(key(j + 1))) j++;
      const a = i * C, b = Math.min((j + 1) * C, c.total) - 1;
      const r = fetchRange(c.url, a, b);
      if (r.status === 200) c.on = false; // the server ignores Range: stop chunking
      if (!r.body || r.status !== 206 || r.body.byteLength !== b - a + 1) { S.lastFail = { status: r.status, a, b, got: r.body && r.body.byteLength }; return false; }
      const buf = new Uint8Array(r.body);
      for (let k = i; k <= j; k++) {
        const part = buf.slice((k - i) * C, Math.min((k - i + 1) * C, buf.length));
        ramPut(k, part);
        S.pending.push({ idx: k, data: part.buffer.slice(0) });
      }
      i = j + 1;
    }
    return true;
  }

  // ---- recorded ranges (pass-through mode: chunking off). Every range the engine read is kept exactly as read, in RAM
  // (sorted, never overlapping: a new read keeps only the bytes not held yet) and in IndexedDB (key = start offset).
  // A later read fully inside held bytes, possibly across touching ranges, is answered from them: not a request.
  const R = () => S.rec.list;
  const lastLE = (pos) => { const l = R(); let lo = 0, hi = l.length - 1, r = -1; while (lo <= hi) { const m = (lo + hi) >> 1; if (l[m].s <= pos) { r = m; lo = m + 1; } else hi = m - 1; } return r; };
  function recCover(a, e) { // entries covering [a, e) with no gap, or null
    const l = R(); let i = lastLE(a), pos = a; const out = [];
    while (pos < e) { const x = l[i]; if (!x || x.s > pos || x.e <= pos) return null; out.push(x); pos = x.e; i++; }
    return out;
  }
  function recEvict() {
    const r = S.rec;
    while (r.bytes > r.cap && r.list.length > 1) {
      let k = 0; for (let i = 1; i < r.list.length; i++) if (r.list[i].t < r.list[k].t) k = i;
      r.bytes -= r.list[k].d.length; r.list.splice(k, 1);
    }
  }
  // keep data (a Uint8Array we own) read at offset s; fresh = also to be written to IndexedDB
  function recAdd(s, data, fresh) {
    const r = S.rec, end = s + data.length, l = r.list, gaps = [];
    let pos = s, i = lastLE(pos);
    if (i >= 0 && l[i].e > pos) pos = l[i].e;
    let j = i + 1;
    while (pos < end) {
      const nx = l[j];
      if (!nx || nx.s >= end) { gaps.push([pos, end]); pos = end; }
      else { if (nx.s > pos) gaps.push([pos, nx.s]); pos = Math.max(pos, nx.e); j++; }
    }
    for (const [a, b] of gaps) {
      const d = a === s && b === end ? data : data.slice(a - s, b - s);
      const x = { s: a, e: b, d, t: ++r.clock };
      l.splice(lastLE(a) + 1, 0, x); r.bytes += d.length;
      if (fresh) S.pending.push({ idx: a, data: d.buffer.slice(d.byteOffset, d.byteOffset + d.length) });
    }
    recEvict();
  }
  function parseRange(hdr, total) { // -> {a, b} | null (a shape we do not handle)
    const m = /^bytes=(\d*)-(\d*)$/.exec(hdr || "");
    if (!m || (m[1] === "" && m[2] === "")) return null;
    if (m[1] === "") return { a: Math.max(0, total - parseInt(m[2], 10)), b: total - 1 };
    return { a: parseInt(m[1], 10), b: m[2] === "" ? total - 1 : Math.min(parseInt(m[2], 10), total - 1) };
  }

  class ReteXHR {
    constructor() { this.real = new Real(); this.mode = "pass"; this._h = {}; this._rt = ""; this._r = null; this._open = null; this._over = null; }
    set responseType(v) { this._rt = v; }
    get responseType() { return this._rt; }
    open(method, url, async, ...rest) {
      const c = S.cfg;
      this.mode = c && c.on && method === "GET" && async === false && url === c.url ? "chunk" : S.rec && method === "GET" && async === false && url === S.rec.url ? "rec" : "pass";
      this._open = [method, url, async, ...rest]; this._h = {}; this._r = null; this._ro = false;
      if (this.mode === "pass") { this.real.open(method, url, async, ...rest); this._ro = true; }
    }
    setRequestHeader(k, v) { this._h[String(k).toLowerCase()] = v; if (this.mode === "pass") this.real.setRequestHeader(k, v); }
    overrideMimeType(t) { if (this.mode === "pass") this.real.overrideMimeType(t); }
    send(body) {
      let recSpan = null;
      if (this.mode === "rec") { if (this._rec()) return; recSpan = this._span; this.mode = "pass"; }
      if (this.mode === "chunk") { if (this._chunk()) return; this.mode = "pass"; }
      if (!this._ro) { this.real.open(...this._open); this._ro = true; for (const [k, v] of Object.entries(this._h)) this.real.setRequestHeader(k, v); }
      io.passed++;
      const host = hostOf(this._open[1]);
      for (let attempt = 0; ; attempt++) {
        if (this._rt) this.real.responseType = this._rt;
        this.real.send(body);
        io.requests++;
        if (this.real.status === 429 && backoff(this.real, attempt, host)) { S.count(0, 1); this.real.open(...this._open); for (const [k, v] of Object.entries(this._h)) this.real.setRequestHeader(k, v); continue; }
        break;
      }
      let got = 0;
      try { if (this.real.status < 300 && this._rt === "arraybuffer" && this.real.response) { got = this.real.response.byteLength; io.bytes += got; } } catch (_) {}
      S.count(got, 1);
      if (recSpan && this.real.status === 206 && got === recSpan.b - recSpan.a + 1) recAdd(recSpan.a, new Uint8Array(this.real.response.slice(0)), true);
    }
    // answer a Range read from recorded ranges; false = go to the network (and remember the span to record)
    _rec() {
      const c = S.rec, rg = parseRange(this._h.range, c.total);
      this._span = null;
      if (!rg || rg.a >= c.total || rg.b < rg.a || rg.b - rg.a + 1 > 128 * MiB) return false;
      const { a, b } = rg, cov = recCover(a, b + 1);
      if (!cov) { this._span = rg; return false; }
      const out = new Uint8Array(b - a + 1);
      for (const x of cov) { x.t = ++c.clock; S.touched.add(x.s); const from = Math.max(a, x.s), to = Math.min(b + 1, x.e); out.set(x.d.subarray(from - x.s, to - x.s), from - a); }
      io.cacheHits++; io.cacheBytes += out.length;
      this._r = { status: 206, body: out.buffer, headers: { "content-range": `bytes ${a}-${b}/${c.total}`, "content-length": String(out.length), "accept-ranges": "bytes", "content-type": "application/octet-stream", ...(c.etag ? { etag: c.etag } : {}) } };
      return true;
    }
    // answer a Range read from chunks; false = let it pass through (not a shape we handle)
    _chunk() {
      const c = S.cfg, hdr = this._h.range || "";
      ranges.add(hdr.replace(/\d+/g, "N"));
      const m = /^bytes=(\d*)-(\d*)$/.exec(hdr);
      if (!m || (m[1] === "" && m[2] === "")) return false;
      let a, b;
      if (m[1] === "") { a = Math.max(0, c.total - parseInt(m[2], 10)); b = c.total - 1; }
      else { a = parseInt(m[1], 10); b = m[2] === "" ? c.total - 1 : Math.min(parseInt(m[2], 10), c.total - 1); }
      if (a >= c.total) { this._r = { status: 416, body: new ArrayBuffer(0), headers: { "content-range": `bytes */${c.total}` } }; return true; }
      if (b - a + 1 > 128 * MiB) return false; // absurd span: let it pass through uncached
      io.engineRanges++;
      const i0 = Math.floor(a / c.chunk), i1 = Math.floor(b / c.chunk);
      if (!ensure(i0, i1)) return false;
      const out = new Uint8Array(b - a + 1);
      for (let i = i0; i <= i1; i++) {
        const ch = ramGet(i); if (!ch) return false; // evicted between ensure and use (tiny RAM cap): pass through
        S.touched.add(i);
        const base = i * c.chunk, from = Math.max(a, base), to = Math.min(b, base + ch.length - 1);
        out.set(ch.subarray(from - base, to - base + 1), from - a);
      }
      this._r = { status: 206, body: out.buffer, headers: { "content-range": `bytes ${a}-${b}/${c.total}`, "content-length": String(out.length), "accept-ranges": "bytes", "content-type": "application/octet-stream", ...(c.etag ? { etag: c.etag } : {}) } };
      return true;
    }
    get status() { return this._r ? this._r.status : this.real.status; }
    get statusText() { return this._r ? "" : this.real.statusText; }
    get readyState() { return this._r ? 4 : this.real.readyState; }
    get response() { return this._r ? (this._rt === "arraybuffer" ? this._r.body : "") : this.real.response; }
    get responseText() { return this._r ? "" : this.real.responseText; }
    getResponseHeader(k) { asked.add(String(k).toLowerCase()); return this._r ? (this._r.headers[String(k).toLowerCase()] ?? null) : this.real.getResponseHeader(k); }
    getAllResponseHeaders() { return this._r ? Object.entries(this._r.headers).map(([k, v]) => `${k}: ${v}`).join("\r\n") : this.real.getAllResponseHeaders(); }
    abort() { if (!this._r) this.real.abort(); }
  }
  self.XMLHttpRequest = ReteXHR;

  // ---- control surface for rete-worker.js
  // cfg: {url, total, etag, head(Uint8Array), chunk(bytes), ram(bytes)}; chunk 0 / no cfg = shim off for this file
  S.configure = async function (cfg) {
    S.cfg = null; S.rec = null;
    if (!cfg || !cfg.chunk || !cfg.total) return false;
    const fid = cfg.url.split(/[?#]/)[0] + "|" + cfg.total + "|" + (cfg.etag || "") + "|" + cfg.chunk;
    S.cfg = { ...cfg, fid, on: true };
    S.ram.clear(); S.ramBytes = 0; S.pending = []; S.touched = new Set();
    Object.assign(io, { requests: 1, bytes: cfg.head ? cfg.head.length : 0, engineRanges: 0, ramHits: 0, idbChunks: 0, retries: 0, waitedMs: 0, passed: 0, chunkReqs: 0, cacheHits: 0, cacheBytes: 0 }); // the probe counts as one request
    if (self.ReteCache) {
      try {
        const rows = await ReteCache.load(fid, Math.min(cfg.ram, 128 * MiB));
        // validate against the first response: chunk 0, when cached, must start with the bytes the probe just returned
        const first = rows.find((r) => r.idx === 0);
        const n = cfg.head ? Math.min(cfg.head.length, 65536) : 0;
        let ok = true;
        if (first && n) { const a = new Uint8Array(first.data, 0, Math.min(n, first.data.byteLength)); for (let i = 0; i < a.length; i++) if (a[i] !== cfg.head[i]) { ok = false; break; } }
        if (!ok) { await ReteCache.purge(fid); S.cacheNote = "stale cache entries dropped"; }
        else for (const r of rows.reverse()) { ramPut(r.idx, new Uint8Array(r.data)); io.idbChunks++; } // oldest first, so the LRU order survives
      } catch (e) { S.cacheNote = "cache unavailable: " + e; }
    }
    return true;
  };
  // persist what this op read (called after the reply is posted)
  S.flush = async function () {
    const c = S.cfg || S.rec;
    if (!c || !self.ReteCache) return;
    const entries = S.pending.splice(0), touched = [...S.touched]; S.touched.clear();
    try { await ReteCache.save(c.fid, entries, touched.filter((i) => !entries.some((e) => e.idx === i))); } catch (e) { S.cacheNote = "cache write failed: " + e; }
  };
  // lazy file, chunking off (Auto): reads pass through but are still counted, so the status line can show real requests
  S.off = function (headLen) {
    S.cfg = null; S.rec = null; S.lazy = true;
    Object.assign(io, { requests: 1, bytes: headLen || 0, engineRanges: 0, ramHits: 0, idbChunks: 0, retries: 0, waitedMs: 0, passed: 0, chunkReqs: 0, cacheHits: 0, cacheBytes: 0 });
  };
  // lazy file, chunking off, reads recorded: cfg {url (what the engine reads), stable (the URL the user asked for, no
  // signed query), total, etag, head, ram}. The identity is stable URL + total + ETag, never the signed CDN URL.
  S.record = async function (cfg) {
    if (S.rec) await S.flush(); // a reopen (expired link): keep what the last one read
    S.off(cfg.head ? cfg.head.length : 0);
    if (!cfg.total || !self.ReteCache) return false;
    const fid = "range|" + cfg.stable.split(/[?#]/)[0] + "|" + cfg.total + "|" + (cfg.etag || "");
    S.rec = { url: cfg.url, total: cfg.total, etag: cfg.etag, fid, list: [], bytes: 0, cap: cfg.ram, clock: 0 };
    S.pending = []; S.touched = new Set();
    try {
      const rows = await ReteCache.load(fid, Math.min(cfg.ram, 128 * MiB));
      // a stored range that covers the start must agree with the probe's first bytes, else the file changed
      let ok = true;
      const n = cfg.head ? Math.min(cfg.head.length, 65536) : 0;
      for (const r of rows) if (r.idx === 0 && n) { const a = new Uint8Array(r.data, 0, Math.min(n, r.data.byteLength)); for (let i = 0; i < a.length; i++) if (a[i] !== cfg.head[i]) { ok = false; break; } }
      if (!ok) { await ReteCache.purge(fid); S.cacheNote = "stale cache entries dropped"; }
      else for (const r of rows.reverse()) { recAdd(r.idx, new Uint8Array(r.data), false); io.idbChunks++; }
    } catch (e) { S.cacheNote = "cache unavailable: " + e; }
    if (cfg.head && cfg.head.length) recAdd(0, new Uint8Array(cfg.head), true); // what the probe read is held too
    return true;
  };
  // whole-file (small) and local files: no remote reads to count
  S.disable = function () { S.cfg = null; S.rec = null; S.lazy = false; };
  S.summary = () => (S.cfg && S.cfg.on ? { ...io, chunk: S.cfg.chunk } : S.lazy ? { ...io, chunk: 0 } : null);
})();
