// Shared by check_building_queries.mjs (English: every example with its highlight, the panel, the console, the stores) and check_building_queries_lang.mjs (Spanish and German).
import { routeFzkData } from "./_fzk_data.mjs";

export const open = async (browser, lang, PORT) => {
  const ctx = await browser.newContext({ viewport: { width: 1300, height: 850 } });
  const page = await ctx.newPage(); const errs = [], bad = [];
  page.on("pageerror", (e) => errs.push(String(e).slice(0, 200)));
  page.on("response", (r) => { if (r.status() >= 400) bad.push(r.status() + " " + r.url().slice(0, 100)); });
  await routeFzkData(page);
  await page.goto(`http://localhost:${PORT}/building.html${lang ? "?lang=" + lang : ""}`, { waitUntil: "load" });
  await page.waitForFunction(() => window.reteBuilding && window.reteBuilding.ready, null, { timeout: 290000 });
  return { ctx, page, errs, bad };
};

// run every example in the page; for the ones that need a selection, select its sample first. Returns one record per example.
// arg: the language, or { lang, lite }: lite runs each example once (its rows and labels), without the second raw run the highlight comparison needs
export const RUN_ALL = async (arg) => {
  const lang = typeof arg === "string" ? arg : arg.lang, lite = !!(arg && arg.lite);
  const A = window.reteBuilding, Q = await import("/building/queries.js"), X = await import("/building/examples.js"), { cleanTerm } = Q;
  const out = [], base = X.IRI_BASE;
  const select = (s) => { if (!s) return; if (s.kind === "svc") A.select(s.iri.slice(A.systems.base.length)); else A.select(A.nodeByGuid.get(s.iri.slice(base.length))); };
  // every label of the data in the language of the page (for the rooms, the things, the systems, the weather sources)
  // every store an example runs on is loaded first (the first query on a store used to carry the store's download and build: 7 s for the weather file), and timed apart
  const stores = {}; for (const s of [...new Set(A.examples.map((e) => e.store))]) { const t0 = performance.now(); try { await Q.getEngine(null, s); } catch (e) { /* the example reports it */ } stores[s] = Math.round(performance.now() - t0); }
  const lj = await Q.runSparql(`SELECT DISTINCT ?l WHERE { ?s <http://www.w3.org/2000/01/rdf-schema#label> ?l . FILTER(LANG(?l) = "${lang}") }`, null, { store: "all", quiet: true });
  const labels = new Set(lj.rows.map((r) => cleanTerm(r.l)));
  // the calibration: a full scan of the merged store (about 150,000 triples), the best of three; every example's time is bounded by a multiple of it (the machine's own speed)
  const cal = []; for (let k = 0; k < 3; k++) { const t0 = performance.now(); await Q.runSparql("SELECT (COUNT(*) AS ?n) WHERE { ?s ?p ?o }", null, { store: "all", quiet: true }); cal.push(performance.now() - t0); }
  const calib = { ms: Math.round(Math.min(...cal) * 10) / 10, stores };
  const iriThing = (term) => {   // an independent reading of "a thing the page knows": a house guid, or a services id of the page
    if (!term || term[0] !== "<") return null; const iri = term.slice(1, -1);
    if (A.systems.base && iri.startsWith(A.systems.base)) { const id = iri.slice(A.systems.base.length); return (A.svc && A.svc.has(id)) || (A.basement && A.basement.has(id)) ? "s:" + id : null; }   // a thing of the services layer, or a room or the door of the designed cellar
    if (iri.startsWith(base)) { const g = iri.slice(base.length); return A.nodeByGuid.has(g) ? "h:" + g : null; }
    return null;
  };
  for (const e of A.examples) {
    const rec = { id: e.id, category: e.category, needs: e.needs, store: e.store };
    try {
      A.clearSelection();
      if (e.needs) { select(X.sampleSelection(e.sample)); }
      rec.ready = e.ready; rec.hasQuery = /SELECT/.test(e.text) && /PREFIX/.test(e.text);
      // the store first, timed apart: a store built from the session graph is built again when the page changed since (the examples before select and change things)
      { const s0 = performance.now(); try { await Q.getEngine(null, e.store); } catch (err) { /* the run reports it */ } rec.storeMs = Math.round(performance.now() - s0); }
      // the page draws the selection first, as it does before a person's click: this loop never yields a frame between the examples of the house store
      // (their engine answers without leaving the task), so every frame they asked for (new selections, their highlight shaders: 11 programs, 2.7 s
      // on the GPU) ran inside the first query that waits for a task (weather.hottest-day: 2.1 s, of which the engine 8 ms)
      // (only where the time is bounded: the English check; the lite runs of es and de note it only, and a drawn frame per example costs them minutes in software GL)
      if (!lite) await new Promise((r) => requestAnimationFrame(() => setTimeout(r, 0)));
      const t0 = performance.now();
      const r = await Q.runEntry(e, null, { quiet: true });
      rec.ms = Math.round(performance.now() - t0); rec.qms = r.ms;   // the click to the rows, and the engine's own time in it
      if (r.needsSelection) { rec.err = "needs a selection although a sample was selected"; out.push(rec); continue; }
      rec.rows = r.rows.length; rec.idx = r.idxs.length; rec.picks = r.picks.length;
      // the things of the highlight columns that exist in the page, distinct: from the raw answer
      if (!lite) { const j = await Q.runSparql(e.text, null, { store: e.store, quiet: true });
        const want = new Set(); for (const row of j.rows) for (const c of e.highlight) { const k = iriThing(row[c]); if (k) want.add(k); }
        rec.wantThings = want.size; }
      rec.minRows = e.min; rec.allowEmpty = !!e.allowEmpty; rec.highlight = e.highlight.length;
      rec.cols = r.cols.map((c) => c.k); rec.hiddenShown = e.hide.filter((h) => r.cols.some((c) => c.k === h));
      // labels in the page language
      const bad = []; for (const c of e.labelCols) for (const row of r.rows) { const v = row[c]; if (v != null && v !== "" && !labels.has(v)) bad.push(c + "=" + String(v).slice(0, 40)); }
      rec.badLabels = bad.slice(0, 3); rec.nLabelBad = bad.length;
      rec.queryLang = e.labelCols.length === 0 || e.query.includes(`"${lang}"`);
      rec.clickable = r.rows.filter((row) => row.__ref).length;
    } catch (err) { rec.err = String(err && err.message || err).slice(0, 200); }
    out.push(rec);
  }
  A.clearSelection();
  return { recs: out, calibration: calib };
};
