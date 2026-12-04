// What each query cost, per file, remembered across visits, and a guess for a query nobody has run yet.
//   - the store: one list in chrome.storage.local ("retelens.costs", at most MAX entries, least recently used out). An
//     entry is keyed by the file (its URL and the content hash from meta(), so a new version starts over) and a hash of
//     the query text: {ms, bytes, requests, rows, stopped, at}. Where there is no chrome.storage (a plain page) it
//     lives in memory only.
//   - guess(sparql): a rough cost in milliseconds from the text alone (a LIMIT and nothing else is cheap; an aggregate or
//     an ORDER BY over everything is heavy).
//   - pick(examples, entryOf): the index of the query to start with. A query that ran to its end within QUICK ms last
//     time starts again (what it read is saved, so it is quicker still, and the page shows what it showed); otherwise
//     the cheapest by what was measured, else by the guess. Among queries that cost about the same the earlier one wins.
//   - label(entry): "1.7 s · 10 MB", or "stopped after 8 s · 8.3 MB".
// Exposes window.RetelensCosts.
(function () {
  const KEY = "retelens.costs";
  const MAX = 300;
  const QUICK = 5000; // ms: a run this short that ended is a good start for the next visit

  const norm = (q) => String(q).replace(/\s+/g, " ").trim();
  // two FNV-1a hashes with different seeds: 64 bits as hex, enough to tell a few hundred queries apart
  function hash(text) {
    let a = 0x811c9dc5, b = 0x01000193 ^ 0x9e3779b9;
    for (let i = 0; i < text.length; i++) {
      const c = text.charCodeAt(i);
      a = Math.imul(a ^ c, 0x01000193) >>> 0;
      b = Math.imul(b ^ c, 0x85ebca6b) >>> 0;
    }
    return a.toString(16).padStart(8, "0") + b.toString(16).padStart(8, "0");
  }
  // file identity: where it is read from plus what it contains; null for a file that has no URL (a local one)
  function fileId(file, meta) {
    const src = file && file.src;
    if (!src || !/^https?:\/\//i.test(src)) return null;
    return src.split("?")[0] + "|" + ((meta && meta.contentHash) || "");
  }
  const keyOf = (fid, query) => fid + "#" + hash(norm(query));

  function area() {
    try { if (window.chrome && chrome.storage && chrome.storage.local) return chrome.storage.local; } catch (_) {}
    return null;
  }

  class Store {
    constructor() { this.map = new Map(); this.chain = Promise.resolve(); this.ready = this.merge(); }
    // the stored list into this.map; entries already here that are newer win
    async merge() {
      const a = area();
      if (!a) return;
      try {
        const stored = (await a.get(KEY))[KEY];
        if (!Array.isArray(stored)) return;
        for (const [k, v] of stored) if (typeof k === "string" && v && typeof v.ms === "number" && !(this.map.get(k) && this.map.get(k).at >= v.at)) this.map.set(k, v);
        this.trim();
      } catch (_) {}
    }
    trim() { while (this.map.size > MAX) this.map.delete(this.map.keys().next().value); }
    get(fid, query) { return fid ? this.map.get(keyOf(fid, query)) || null : null; }
    // remember a run: {ms, bytes, requests, rows, stopped}
    note(fid, query, e) {
      if (!fid || !query) return Promise.resolve();
      const k = keyOf(fid, query);
      this.map.delete(k); // newest last
      this.map.set(k, { ms: Math.round(e.ms), bytes: Math.round(e.bytes || 0), requests: e.requests || 0, rows: e.rows == null ? null : e.rows, stopped: !!e.stopped, at: Date.now() });
      this.trim();
      this.chain = this.chain.then(async () => {
        const a = area();
        if (!a) return;
        try { await this.merge(); await a.set({ [KEY]: [...this.map] }); } catch (_) {}
      });
      return this.chain;
    }
  }
  let shared = null;
  const store = () => shared || (shared = new Store());

  // ---- a guess from the text: milliseconds, only good for putting queries in order
  const strip = (q) => String(q).replace(/<[^<>\s]*>/g, "<>").replace(/#[^\n]*/g, " ").replace(/"(?:\\.|[^"\\\n])*"|'(?:\\.|[^'\\\n])*'/g, '""');
  function guess(sparql) {
    const s = strip(sparql);
    const form = ((s.match(/\b(SELECT|ASK|CONSTRUCT|DESCRIBE)\b/i) || [])[1] || "SELECT").toUpperCase();
    const lim = /\bLIMIT\s+(\d+)/i.exec(s);
    const agg = /\b(COUNT|SUM|AVG|MIN|MAX|SAMPLE|GROUP_CONCAT)\s*\(/i.test(s) || /\bGROUP\s+BY\b/i.test(s);
    const order = /\bORDER\s+BY\b/i.test(s);
    const scan = /\b(REGEX|CONTAINS|STRSTARTS|STRENDS|LCASE|UCASE|NOT\s+EXISTS|MINUS)\b/i.test(s);
    const joins = (s.match(/\b(OPTIONAL|UNION)\b/gi) || []).length;
    if (agg) return 20000 + joins * 2000;
    if (order) return (lim ? 15000 : 25000) + joins * 2000;
    if (lim) return 500 + (scan ? 1500 : 0) + joins * 300;
    if (form === "ASK") return 3000;
    if (form === "CONSTRUCT" || form === "DESCRIBE") return 30000;
    return 6000 + (scan ? 6000 : 0) + joins * 1000;
  }
  // what to expect from a query: what it cost when it was last run, else the guess; a stopped one counts as heavy
  function score(sparql, entry) {
    if (entry) return entry.stopped ? 10000 + entry.ms * 4 : entry.ms;
    return guess(sparql);
  }
  function pick(examples, entryOf) {
    if (!examples.length) return 0;
    const en = examples.map((e) => entryOf(e));
    // a measured time and a guess from the text are not on one scale: a quick run that ended is not traded for a guess
    const quick = en.map((x) => (x && !x.stopped && x.ms <= QUICK ? x.ms : Infinity));
    const qmin = Math.min(...quick);
    if (qmin < Infinity) return quick.findIndex((x) => x <= qmin * 1.5 + 200);
    const sc = examples.map((e, i) => score(e.sparql, en[i]));
    const min = Math.min(...sc);
    const i = sc.findIndex((x) => x <= min * 1.5 + 200);
    return i < 0 ? 0 : i;
  }

  function secs(ms) {
    if (ms < 1000) return Math.round(ms) + " ms";
    const s = ms / 1000;
    return s < 10 ? s.toFixed(1).replace(/\.0$/, "") + " s" : s < 120 ? Math.round(s) + " s" : (s / 60).toFixed(1) + " min";
  }
  function size(n) {
    const u = ["B", "kB", "MB", "GB"];
    let i = 0;
    while (n >= 1000 && i < u.length - 1) { n /= 1000; i++; }
    return (i ? (n < 10 ? n.toFixed(1) : Math.round(n)) : n) + " " + u[i];
  }
  function label(e) {
    if (!e) return "";
    const parts = [e.stopped ? "stopped after " + secs(e.ms) : secs(e.ms)];
    if (e.bytes != null) parts.push(size(e.bytes));
    return parts.join(" · ");
  }
  function title(e) {
    if (!e) return "";
    const rows = e.rows != null ? `, ${e.rows.toLocaleString("en-US")} rows` : "";
    return (e.stopped ? "Stopped after " : "Last run: ") + secs(e.ms) + ", " + size(e.bytes || 0) + " in " + e.requests + (e.requests === 1 ? " request" : " requests") + rows;
  }

  window.RetelensCosts = { store, fileId, hash, guess, pick, label, title, norm, KEY, MAX, QUICK };
})();
