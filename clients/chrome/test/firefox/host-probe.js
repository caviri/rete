// Test-only content script (the harness adds it to a copy of the manifest, for http://127.0.0.1/* only).
// On /hostpage*.html it does what the host adapters do: ask lib/engine.js for the hidden engine.html frame
// (RetelensEngine.viaIframe), then runs a query while the light engine answers Schema and another file's card.
// The answer goes into the page as a data attribute on <html>, which the test reads.
(async () => {
  if (!/^\/hostpage/.test(location.pathname)) return;
  const q = new URLSearchParams(location.search);
  const out = {};
  const done = () => document.documentElement.setAttribute("data-probe", JSON.stringify(out));
  try {
    // the libraries find each other through window (in a Firefox content script globalThis is another object)
    // (every window.Retelens* the libraries use at run time, read the way explorer.js and query.js read them)
    out.globals = ["CardSidebar", "Cells", "Costs", "Editor", "Engine", "Explorer", "Fmt", "Graph", "Hints", "Maps", "Query", "Results", "ResultsUI", "Stats", "Theme", "Views"].map((n) => "Retelens" + n).filter((k) => window[k] !== undefined);
    out.hints = window.RetelensHints ? window.RetelensHints.parse("# view: map\n# column ?a: A\nSELECT * WHERE {?s ?p ?o}").view : null;
    const e = window.RetelensEngine.viaIframe(); // what a content script does: a hidden frame owns the workers
    out.frame = !!e.frame;
    if (q.get("mode") === "open-only") {
      // the frame's page loads and its worker answers: the open (with the first example's file) is the proof
      const t0 = performance.now();
      await e.open(q.get("small"));
      out.openMs = Math.round(performance.now() - t0);
      const m = await e.meta();
      out.quads = m.info && m.info.quads;
      e.frame.remove();
      return done();
    }
    await e.open(q.get("big"));
    const t0 = performance.now();
    let qAt = null;
    const run = e.run('SELECT ?s ?o WHERE { ?s <http://example.org/v> ?o FILTER(CONTAINS(?o, "zzzzzz")) }').then((v) => { qAt = Math.round(performance.now() - t0); return "done"; }, (x) => { qAt = Math.round(performance.now() - t0); return x.code || String(x); });
    await new Promise((r) => setTimeout(r, 700));
    out.busy = e.busy() && e.busy().op;
    out.earlyEnd = qAt;
    let t = performance.now();
    const sc = await e.schema();
    out.schemaMs = Math.round(performance.now() - t);
    out.classes = sc.classes.length;
    t = performance.now();
    const pk = await e.peekCard(q.get("other"));
    out.peekMs = Math.round(performance.now() - t);
    out.quads = pk.info && pk.info.quads;
    out.busyAfter = e.busy() && e.busy().op;
    out.light = !!e.light;
    e.restart({ reopen: false }); // another file is wanted: the query ends, the light engine too
    out.run = await run;
    out.lightAfter = !!e.light;
    e.frame.remove();
  } catch (x) {
    out.error = String((x && x.stack) || x);
  }
  done();
})();
