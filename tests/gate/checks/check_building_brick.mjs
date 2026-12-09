// Brick 1.5.0 on the FZK-Haus page (services data 2026-12-09, section `brick`; docs/building/brick.js, brick-ui.js, i18n/brick.js, the category Brick of examples.js, the tool get_brick).
// Everything is asserted against the data file, read here: every thing with a Brick class shows it in the inspector (label, Brick's definition quoted in English, the parent classes, the class IRI,
// the points with the value of their state variable, live), a thing without one says why, a room shows its RealEstateCore class; the Brick section of the Services panel (counts, classes with
// counts, a click selects exactly the things of a class, the colouring by class root with no new draw call, the validation as the data states it, the link); the nine ready queries (their SPARQL
// is the data's, they return the rows the data expects in the page's engine); get_brick; Spanish and German (the page's words translated, Brick's definitions in English and marked as quoted);
// the default view within the draw-call budget; no page errors. Screenshots go to tests/gate/.cache/brick/ (git-ignored).
import { mkdir } from "node:fs/promises";
import { launchBrowser } from "./_browser.mjs";
import { routeFzkData, readSystemsJson, DRAW_CALL_BUDGET, FZK_ARGS } from "./_fzk_data.mjs";

const PORT = process.env.PGPORT || "8090";
const fails = [], M = {};
const check = (ok, what) => { if (!ok) fails.push(what); };
const SHOTS = "../../tests/gate/.cache/brick/";

const main = async () => {
  const data = await readSystemsJson(), B = data.brick;
  check(!!B && B.version === "1.5.0", "the data has the section brick, version 1.5.0");
  if (!B) { console.log(JSON.stringify({ verdict: "FAIL", fails }, null, 2)); process.exit(1); }
  await mkdir(SHOTS, { recursive: true }).catch(() => {});

  // ---- what the data says, counted here (not taken from B.counts alone)
  const nodes = data.nodes, classed = nodes.filter((n) => n.brick), plain = nodes.filter((n) => !n.brick);
  const rooms = [...data.rooms, ...data.basement.rooms], pointsOf = (id) => B.points.filter((p) => p.of === id);
  check(classed.length === B.counts.nodesWithClass && plain.length === B.counts.nodesWithoutClass && B.points.length === B.counts.points && Object.keys(B.classes).length === B.counts.classesUsed,
    "the data's counts equal what is in it: " + JSON.stringify([classed.length, plain.length, B.points.length, Object.keys(B.classes).length]));
  const by = (list, f) => { const m = new Map(); for (const x of list) { const k = f(x); (m.get(k) || m.set(k, []).get(k)).push(x); } return m; };
  const eqClasses = by(classed, (n) => n.brick), ptClasses = by(B.points, (p) => p.class);
  const sysClass = new Map(); for (const s of data.systems) if (s.brick) (sysClass.get(s.brick) || sysClass.set(s.brick, []).get(s.brick)).push(s.id);
  for (const c of B.collections) (sysClass.get(c.class) || sysClass.set(c.class, []).get(c.class)).push(c.id);
  M.data = { classed: classed.length, plain: plain.length, equipmentClasses: eqClasses.size, pointClasses: ptClasses.size, systemClasses: sysClass.size, unmappedTypes: B.unmapped.length };
  const sum = (c) => (eqClasses.get(c) || []).length + (ptClasses.get(c) || []).length + (sysClass.get(c) || []).length;
  check(Object.entries(B.classes).every(([c, v]) => sum(c) === v.count), "every class's count in the data is its things plus its points plus its systems and collections");

  const browser = await launchBrowser({ args: FZK_ARGS });
  async function open(query) {
    const ctx = await browser.newContext({ viewport: { width: 1400, height: 880 } }), page = await ctx.newPage(), errs = [];
    page.on("pageerror", (e) => errs.push(String(e).slice(0, 300)));
    page.on("console", (m) => { if (m.type() === "error" && !/Failed to load resource|404|GPU stall|WebGL|swiftshader/i.test(m.text())) errs.push("console: " + m.text().slice(0, 300)); });
    await routeFzkData(page);
    await page.goto(`http://localhost:${PORT}/building.html${query}`, { waitUntil: "load" });
    await page.waitForFunction(() => window.reteBuilding && window.reteBuilding.ready && window.reteBuilding.brick, null, { timeout: 290000 });
    await page.evaluate(() => { const A = window.reteBuilding; A.scenery.set({ animate: false }); A.sun.set({ date: "2026-07-15", time: 9 }); A.shell.openInspector && A.shell.openInspector(); });
    await page.waitForTimeout(800);
    const T = (n, a) => page.evaluate(([n, a]) => window.reteBuildingTools.call(n, a).then((r) => r, (e) => ({ __error: String(e.message) })), [n, a || {}]);
    return { ctx, page, errs, T, ev: (f, a) => page.evaluate(f, a) };
  }

  const en = await open("?quality=medium&lang=en");
  const { ev, T, page } = en;
  const have = await ev(() => { const A = window.reteBuilding; return { brick: !!A.brick, ui: !!A.brickUi, section: !!document.getElementById("brickSec"), version: A.systems.brick && A.systems.brick.version }; });
  check(have.brick && have.ui && have.section && have.version === "1.5.0", "the page has app.brick, the Brick section and the data's version: " + JSON.stringify(have));

  // ---- the inspector: every thing with a class shows it (label, definition, parents, IRI), every thing without one says why, runs show nothing
  const insp = await ev(async ([ids, none, runs, B]) => {
    const A = window.reteBuilding, sleep = (ms) => new Promise((r) => setTimeout(r, ms)), info = () => document.getElementById("info"), out = { classed: [], none: [], runs: [] };
    for (const id of ids) {
      A.select(id); await sleep(0);
      const box = info().querySelector("[data-brick]"), cls = box && box.querySelector("[data-brick-class]"), def = box && box.querySelector("[data-brick-definition]"), par = box && box.querySelector("[data-brick-parents]"), a = box && box.querySelector("a");
      out.classed.push({ id, cls: cls && cls.dataset.brickClass, label: cls && cls.textContent, quoted: !!(cls && cls.querySelector("[data-quoted]")), def: def && def.textContent, defQuoted: !!(def && def.dataset.quoted === "Brick " + B.version && def.lang === "en"),
        parents: par && par.textContent, href: a && a.href, caption: !!(box && /Quoted from Brick 1\.5\.0, in English\./.test(box.textContent)), generic: box ? (box.querySelector("[data-brick-generic]") || {}).textContent || null : null, sec: box && box.tagName });
    }
    for (const id of none) { A.select(id); await sleep(0); const box = info().querySelector("[data-brick]"), p = box && box.querySelector("[data-brick-none]"); out.none.push({ id, text: p && p.textContent, reasonEn: null, hasClass: !!(box && box.querySelector("[data-brick-class]")) }); }
    for (const id of runs) { A.select(id); await sleep(0); out.runs.push({ id, card: !!info().querySelector("[data-brick]") }); }
    return out;
  }, [classed.map((n) => n.id), plain.map((n) => n.id), data.runs.slice(0, 40).map((r) => r.id), B]);
  const cB = B.classes, bad1 = [], GENERIC = ["Equipment", "Electrical_Equipment", "ICT_Equipment"];
  for (const r of insp.classed) {
    const n = classed.find((x) => x.id === r.id), c = cB[n.brick];
    if (r.cls !== n.brick || r.label !== c.label || !r.quoted || r.def !== c.definition || !r.defQuoted || (r.parents || "") !== c.parents.join(", ") || r.href !== B.namespace + n.brick || !r.caption || (GENERIC.includes(n.brick) ? r.generic !== "A generic Brick class: Brick has no more specific class for this kind of thing." : r.generic !== null)) bad1.push(r.id + ":" + JSON.stringify(r).slice(0, 160));
  }
  check(insp.classed.length === classed.length && bad1.length === 0, `every one of the ${classed.length} things with a Brick class shows its class label, Brick's definition marked as quoted English, the parents and the class IRI: ${insp.classed.length} shown, wrong: ` + bad1.slice(0, 3).join(" | "));
  const um = new Map(B.unmapped.map((u) => [u.type, u])), bad2 = [];
  // the reasons are the data's own English; the page writes the model's German names inside them in English (names.js), so the expectation goes through the page's own modelText
  const reasonEn = await ev((rs) => rs.map((x) => window.reteBuilding.i18n.modelText(x, "en")), B.unmapped.map((u) => u.reason.en));
  const reasonOf = new Map(B.unmapped.map((u, i) => [u.type, reasonEn[i]]));
  for (const r of insp.none) { const n = plain.find((x) => x.id === r.id), want = reasonOf.get(n.type) || reasonOf.get(n.id); if (!want || r.hasClass || r.text !== "No Brick class: " + want) bad2.push(r.id + ":" + r.text); }
  check(insp.none.length === plain.length && bad2.length === 0, `every one of the ${plain.length} things without a class says so in one line with the reason of its type from brick.unmapped: ${insp.none.length} shown, wrong: ` + bad2.slice(0, 3).join(" | "));
  check(insp.runs.every((r) => !r.card), "a cable or pipe shows no Brick card (runs have no class)");
  M.inspector = { classed: insp.classed.length, none: insp.none.length, runs: insp.runs.length };

  // ---- the points of every thing: the ids, class label, unit, simulated, the observing device, and the value of the state variable now
  const pts = await ev(async ([ids, B]) => {
    const A = window.reteBuilding, sleep = (ms) => new Promise((r) => setTimeout(r, ms)), out = [];
    const sel = (id) => { if (A.svc.has(id)) A.select(id); else if (id === "cellar") A.select("cellar"); else A.select(A.nodeByGuid.get(id)); };
    for (const id of ids) {
      sel(id); await sleep(0);
      const box = document.getElementById("info").querySelector("[data-brick]"); if (!box) { out.push({ id, nobox: true }); continue; }
      const list = [...box.querySelectorAll("[data-brick-point]")].map((b) => {
        const pid = b.dataset.brickPoint, p = B.points.find((x) => x.id === pid), now = b.querySelector("[data-brick-now]");
        let v = null, kind = null, st = null; try { v = A.statevars.getValue(p.variable, p.of); kind = A.statevars.variable(p.variable).kind; st = kind === "enumerated" ? A.statevars.names.state(v) : null; } catch (e) { /* none */ }
        return { pid, text: now && now.textContent, meta: b.querySelector(".note").textContent, head: b.querySelector(".kv").firstChild.textContent, v, kind, st, deviceBtn: (b.querySelector("button.lnk") || {}).textContent || null, variable: A.statevars.names.variable(p.variable), device: p.device };
      });
      out.push({ id, list });
    }
    return out;
  }, [[...new Set(B.points.map((p) => p.of))], B]);
  const bad3 = []; let nPts = 0;
  for (const r of pts) {
    const want = pointsOf(r.id).map((p) => p.id);
    if (r.nobox || r.list.map((x) => x.pid).join() !== want.join()) { bad3.push(r.id + " ids"); continue; }
    for (const x of r.list) {
      nPts++; const p = B.points.find((q) => q.id === x.pid), uc = p.unit ? p.unit.slice(p.unit.lastIndexOf("/") + 1) : "no unit";
      const num = x.kind === "numeric" ? parseFloat(String(x.text).replace(/,/g, "")) : null;
      const valueOk = x.kind === "numeric" ? Math.abs(num - Math.round(x.v * 100) / 100) < 0.006 : x.kind === "enumerated" ? x.text === x.st : false;
      const devOk = p.device ? x.deviceBtn && x.meta.includes("seen by") : x.meta.includes(p.virtual ? "no device of the house observes it (virtual)" : "no observing device");
      if (!valueOk || !x.meta.includes(B.classes[p.class].label) || !x.meta.includes(uc) || !x.meta.includes("simulated") || !devOk || x.head !== x.variable) bad3.push(x.pid + ":" + JSON.stringify([x.text, x.v, x.kind]).slice(0, 80));
    }
  }
  check(nPts === B.points.length && bad3.length === 0, `every one of the ${B.points.length} points is on its owner's card with its class, unit, "simulated", the observing device or "virtual", and the value of its state variable: ${nPts} read, wrong: ` + bad3.slice(0, 4).join(" | "));
  const roomCards = await ev(async ([rooms, B]) => {
    const A = window.reteBuilding, sleep = (ms) => new Promise((r) => setTimeout(r, ms)), out = [];
    for (const r of rooms) { if (A.svc.has(r.guid) || r.guid === "cellar") A.select(r.guid); else A.select(A.nodeByGuid.get(r.guid)); await sleep(0); const box = document.getElementById("info").querySelector("[data-brick]"), rec = box && box.querySelector("[data-brick-rec]"), a = box && box.querySelector("a");
      out.push({ guid: r.guid, rec: rec && rec.dataset.brickRec, label: rec && rec.textContent, href: a && a.href, points: box ? box.querySelectorAll("[data-brick-point]").length : -1 }); }
    return out;
  }, [rooms, B]);
  const bad4 = roomCards.filter((r) => { const room = rooms.find((x) => x.guid === r.guid), rc = B.recClasses[room.rec]; return r.rec !== room.rec || r.label !== rc.label || r.href !== B.recNamespace + room.rec || r.points !== pointsOf(r.guid).length; });
  check(roomCards.length === rooms.length && bad4.length === 0, "each of the " + rooms.length + " rooms (the cellar included) shows its RealEstateCore class with its label and IRI and its points: " + JSON.stringify(bad4.slice(0, 2)));
  M.points = { read: nPts, rooms: roomCards.length };

  // ---- the values are live: a setpoint and a breaker change and the open card follows
  const sp = B.points.find((p) => p.variable === "room-setpoint"), br = B.points.find((p) => p.variable === "state-breaker");
  const live = await ev(async ([sp, br]) => {
    const A = window.reteBuilding, sleep = (ms) => new Promise((r) => setTimeout(r, ms)), num = (id) => parseFloat(document.querySelector(`[data-brick-now="${id}"]`).textContent), txt = (id) => document.querySelector(`[data-brick-now="${id}"]`).textContent, out = {};
    A.select(A.nodeByGuid.get(sp.of)); await sleep(50); out.sp0 = num(sp.id); const before = A.statevars.getValue("room-setpoint", sp.of);
    A.statevars.setValue("room-setpoint", sp.of, before + 3); await sleep(80); out.sp1 = num(sp.id); out.spModel = A.statevars.getValue("room-setpoint", sp.of); out.before = before;
    A.statevars.setValue("room-setpoint", sp.of, before); await sleep(80); out.sp2 = num(sp.id);
    A.select(br.of); await sleep(50); out.b0 = txt(br.id); out.bm0 = A.statevars.names.state(A.statevars.getValue(br.variable, br.of));
    A.svc.setState(br.of, "off"); await sleep(120); out.b1 = txt(br.id); out.bm1 = A.statevars.names.state(A.statevars.getValue(br.variable, br.of));
    A.svc.setState(br.of, "on"); await sleep(120); out.b2 = txt(br.id);
    return out;
  }, [sp, br]);
  check(live.sp0 === live.before && live.sp1 === live.before + 3 && live.sp1 === live.spModel && live.sp2 === live.before, "the setpoint point on the open card follows the model (set +3 K and back): " + JSON.stringify([live.sp0, live.sp1, live.spModel, live.sp2]));
  check(live.b0 === live.bm0 && live.b1 === live.bm1 && live.b1 !== live.b0 && live.b2 === live.b0, "the breaker's On Off Status point follows the breaker (off and back on): " + JSON.stringify([live.b0, live.b1, live.b2]));
  await ev(async () => { const A = window.reteBuilding, sl = (ms) => new Promise((r) => setTimeout(r, ms)); A.select("thermo-flur"); await sl(300); document.querySelector("#info [data-brick]").scrollIntoView({ block: "start" }); await sl(200); });
  await page.screenshot({ path: SHOTS + "inspector-thermostat-en.png" });
  await ev(async (id) => { const A = window.reteBuilding, sl = (ms) => new Promise((r) => setTimeout(r, ms)); A.select(id); await sl(300); document.querySelector("#info [data-brick]").scrollIntoView({ block: "start" }); await sl(200); }, classed.find((n) => n.type === "socket").id);
  await page.screenshot({ path: SHOTS + "inspector-socket-en.png" });

  // ---- the Brick section of the Services panel
  await ev(async () => { const A = window.reteBuilding; A.clearSelection && A.clearSelection(); A.shell.openSide("services"); const s = document.getElementById("brickSec"); s.open = true; await new Promise((r) => setTimeout(r, 300)); s.scrollIntoView({ block: "start" }); });
  const sec = await ev(() => {
    const s = document.getElementById("brickSec"), c = (k) => parseInt(s.querySelector(`[data-c="${k}"]`).textContent.replace(/[,.]/g, ""), 10), grp = (g) => [...s.querySelectorAll(`[data-brick-group="${g}"] [data-brick-class]`)].map((b) => ({ name: b.dataset.brickClass, n: parseInt(b.parentElement.querySelector("[data-n]").textContent.replace(/[,.]/g, ""), 10) }));
    const none = [...s.querySelectorAll("[data-brick-type]")].map((b) => ({ type: b.dataset.brickType, n: parseInt(b.parentElement.querySelector("b").textContent.replace(/[,.]/g, ""), 10) }));
    const v = s.querySelector("[data-brick-validation]"), clone = s.cloneNode(true); clone.querySelectorAll("[data-quoted]").forEach((x) => x.remove());
    return { c: { withClass: c("withClass"), without: c("without"), classes: c("classes"), points: c("points"), systems: c("systems"), places: c("places") }, equipment: grp("equipment"), points: grp("points"), systems: grp("systems"), none,
      note: s.querySelector("[data-brick-note]").textContent, validation: v && v.textContent, ownText: clone.textContent, link: [...s.querySelectorAll("a")].map((a) => a.href), summary: s.querySelector("summary").textContent, technical: (() => { const d = s.querySelector("[data-brick-technical]"); return d && { open: d.open, summary: d.querySelector("summary").textContent, text: d.querySelector("[data-brick-technical-text]").textContent }; })(), generic: [...s.querySelectorAll("[data-generic]")].map((x) => x.parentElement.querySelector("[data-brick-class]").dataset.brickClass) };
  });
  check(sec.c.withClass === B.counts.nodesWithClass && sec.c.without === B.counts.nodesWithoutClass && sec.c.classes === B.counts.classesUsed && sec.c.points === B.counts.points && sec.c.systems === B.counts.systemsMapped && sec.c.places === B.places.length,
    "the section's counts are the data's: " + JSON.stringify(sec.c));
  check(sec.note === B.note.en && sec.technical && sec.technical.text === B.technicalNote.en && sec.technical.open === false && sec.technical.summary === "Technical notes", "the section shows the data's short note, and the technical note behind a collapsed Technical notes disclosure: " + JSON.stringify(sec.technical).slice(0, 120));
  const listOk = (rows, map, label) => rows.length === map.size && rows.every((r) => (Array.isArray(map.get(r.name)) ? map.get(r.name).length : -1) === r.n);
  check(listOk(sec.equipment, eqClasses) && listOk(sec.points, ptClasses) && listOk(sec.systems, sysClass), `the class lists are the data's: ${sec.equipment.length} equipment classes, ${sec.points.length} point classes, ${sec.systems.length} system and collection classes, each with its count`);
  const tot = new Map(); for (const g of [sec.equipment, sec.points, sec.systems]) for (const r of g) tot.set(r.name, (tot.get(r.name) || 0) + r.n);
  check(tot.size === Object.keys(B.classes).length && [...tot].every(([c, n]) => B.classes[c] && B.classes[c].count === n), "the counts of the three lists add up, class by class, to the data's counts of the 105 classes");
  check(JSON.stringify([...new Set(sec.generic)].sort()) === JSON.stringify(GENERIC.filter((g) => eqClasses.has(g) || ptClasses.has(g) || sysClass.has(g)).sort()), "the class lists mark exactly the generic classes as generic: " + sec.generic.join());
  check(sec.none.length === B.unmapped.length && sec.none.every((r) => um.get(r.type) && um.get(r.type).count === r.n), "the types without a class are listed with their counts: " + sec.none.length);
  const V = B.validation, all = V.violations.reduce((a, v) => a + v.count, 0), feeds = V.violations.filter((v) => /feeds/.test(v.shape)).reduce((a, v) => a + v.count, 0);
  check(V.conforms === false && sec.validation && sec.validation.includes(String(all)) && sec.validation.includes(String(feeds)) && sec.validation.includes(String(all - feeds)) && sec.validation.includes(V.tool) && /brick:feeds/.test(sec.validation),
    "the shape check is stated with the data's numbers (" + all + " results, " + feeds + " on brick:feeds, " + (all - feeds) + " in Brick's file): " + (sec.validation || "").slice(0, 200));
  check(!/\b(valid|conforms?|conformant|conformance|compliant|compliance)\b/i.test(sec.ownText), "the section never says valid, conforms or compliant in its own words");
  check(sec.link.includes(B.source), "the section links to " + B.source);
  M.section = { equipment: sec.equipment.length, points: sec.points.length, systems: sec.systems.length };
  await page.screenshot({ path: SHOTS + "section-en.png" });

  // ---- a click on a class selects exactly its things
  const clicks = await ev(async () => {
    const A = window.reteBuilding, sleep = (ms) => new Promise((r) => setTimeout(r, ms)), out = { equipment: [], points: [], systems: [], none: [] };
    for (const g of ["equipment", "points", "systems"]) {
      for (const b of document.querySelectorAll(`#brickSec [data-brick-group="${g}"] [data-brick-class]`)) {
        A.clearResult(); b.click(); await sleep(0);
        out[g].push({ name: b.dataset.brickClass, picks: [...A.resultPicks].sort(), rows: A.results.get() ? A.results.get().rows.length : -1, idxs: (A.results.get() || { idxs: [] }).idxs.length });
      }
    }
    for (const b of document.querySelectorAll("#brickSec [data-brick-type]")) { A.clearResult(); b.click(); await sleep(0); out.none.push({ type: b.dataset.brickType, picks: [...A.resultPicks].sort() }); }
    A.clearResult();
    return out;
  });
  const srt = (a) => [...a].sort(); const same = (a, b) => JSON.stringify(srt(a)) === JSON.stringify(srt(b));
  const badC = [];
  for (const r of clicks.equipment) if (!same(r.picks, eqClasses.get(r.name).map((n) => n.id))) badC.push("equipment " + r.name);
  const roomIds = new Set(rooms.map((r) => r.guid));
  for (const r of clicks.points) { const owners = [...new Set(ptClasses.get(r.name).map((p) => p.of))]; if (!same(r.picks, owners.filter((o) => !roomIds.has(o))) || r.rows !== owners.length) badC.push("points " + r.name); }
  for (const r of clicks.systems) { const ids = sysClass.get(r.name); const mem = new Set(); for (const id of ids) { const s = data.systems.find((x) => x.id === id); if (s) classed.filter((n) => n.system === s.id).forEach((n) => mem.add(n.id)); const c = B.collections.find((x) => x.id === id); if (c) c.includes.forEach((i) => mem.add(i)); } if (!same(r.picks, [...mem])) badC.push("systems " + r.name); }
  for (const r of clicks.none) if (!same(r.picks, plain.filter((n) => n.type === r.type || n.id === r.type).map((n) => n.id))) badC.push("none " + r.type);
  check(clicks.equipment.length === eqClasses.size && badC.length === 0, `a click on a class selects exactly the nodes of the data with that class (${clicks.equipment.length} equipment classes, ${clicks.points.length} point classes by their owners, ${clicks.systems.length} systems, ${clicks.none.length} types without a class): wrong ` + badC.slice(0, 4).join(", "));
  await ev(async () => { const A = window.reteBuilding; const b = document.querySelector('#brickSec [data-brick-group="equipment"] [data-brick-class="PV_Panel"]'); b.click(); await new Promise((r) => setTimeout(r, 2500)); });
  await page.screenshot({ path: SHOTS + "class-selected-en.png" });
  await ev(() => window.reteBuilding.clearResult());

  // ---- the colouring by class root: the data's classes in their colours, the others grey, no new draw call
  const col = await ev(async ([roots]) => {
    const A = window.reteBuilding, sleep = (ms) => new Promise((r) => setTimeout(r, ms)), calls = () => { A.renderNow(); return A.renderer.info.render.calls; };
    A.clearResult(); A.clearSelection && A.clearSelection(); A.reset("view"); await sleep(500); const out = { before: calls() };
    const cb = document.getElementById("brickColour"); cb.checked = true; cb.dispatchEvent(new Event("change")); await sleep(500);
    out.on = calls(); out.colouring = A.brick.colouring();
    const hex = (id) => { const t = A.svc.thingFor(id); return t && t.modeHex; };
    out.things = A.svc.nodes.map((t) => [t.id, hex(t.id)]);
    out.legend = [...document.querySelectorAll("#brickLegend [data-brick-legend]")].map((r) => [r.dataset.brickLegend, parseInt(r.lastChild.textContent.replace(/[,.]/g, ""), 10)]);
    out.roots = roots;
    await new Promise((r) => requestAnimationFrame(r)); document.getElementById("brickSec").scrollIntoView({ block: "start" });
    return out;
  }, [null]);
  const rootsMap = await ev(() => Object.fromEntries(window.reteBuilding.brick.roots().map((r) => [r.id, r.color])));
  const hexOf = (id) => parseInt(rootsMap[id].slice(1), 16), hx = new Map(col.things);
  const expectRoot = { Circuit_Breaker: "electrical", Luminaire: "lighting", Isolation_Valve: "valve", Water_Meter: "meter", Smoke_Detector: "safety", Network_Router: "ict", Equipment: "other", Electrical_Equipment: "electrical", ICT_Equipment: "ict", PV_Panel: "pv", Cold_Water_Storage_Tank: "water", Radiant_Panel: "hvac", Thermostat: "hvac", Motor: "other" };
  const badCol = [];
  for (const n of classed) { const want = expectRoot[n.brick]; if (want && hx.get(n.id) !== hexOf(want)) badCol.push(n.id + " " + n.brick); if (hx.get(n.id) == null || hx.get(n.id) === hexOf("none")) badCol.push(n.id + " grey/none"); }
  for (const n of plain) if (hx.get(n.id) !== hexOf("none")) badCol.push(n.id + " not grey");
  check(col.colouring === true && col.things.length === nodes.length && badCol.length === 0, "colour by class: the classed things take the colour of their root (breakers electrical, luminaires lighting, valves, meters, smoke detectors, routers, PV panels, tanks, radiant panels, thermostats, motors) and the 336 others are grey: " + badCol.slice(0, 4).join(", "));
  check(new Set(Object.values(rootsMap)).size === Object.keys(rootsMap).length, "the roots have different colours");
  check(col.legend.reduce((a, r) => a + r[1], 0) === nodes.length && col.legend.some((r) => r[0] === "none" && r[1] === plain.length), `the legend counts add up to the ${nodes.length} things, ${plain.length} of them without a class: ` + JSON.stringify(col.legend));
  check(col.on === col.before && col.on <= DRAW_CALL_BUDGET, `colouring adds no draw call (${col.before} then ${col.on}; budget ${DRAW_CALL_BUDGET})`);
  M.drawCalls = { before: col.before, coloured: col.on };
  await ev(async () => { const A = window.reteBuilding, sl = (ms) => new Promise((r) => setTimeout(r, ms)); A.svc.setXray(true); await sl(500); document.getElementById("brickLegend").scrollIntoView({ block: "start" }); await sl(300); });
  await page.screenshot({ path: SHOTS + "colour-xray-en.png" });
  await ev(() => window.reteBuilding.svc.setXray(false));
  const off = await ev(async () => { const A = window.reteBuilding, sleep = (ms) => new Promise((r) => setTimeout(r, ms)); A.reset("view"); await sleep(300); return { colouring: A.brick.colouring(), set: A.svc.nodes.filter((t) => t.modeHex != null).length, checked: document.getElementById("brickColour") && document.getElementById("brickColour").checked }; });
  check(off.colouring === false && off.set === 0, "Reset view puts the colours back: " + JSON.stringify(off));

  // ---- the ready queries
  const qx = await ev(async () => {
    const A = window.reteBuilding, Q = await import("/building/queries.js"), X = await import("/building/examples.js"), out = { cats: X.CATEGORIES.filter((c) => c.id === "brick"), list: [] };
    for (const e of A.examples.filter((x) => x.category === "brick")) { const r = await Q.runEntry(e, null, { quiet: true }); out.list.push({ id: e.id, title: e.title, text: e.text, rows: r.rows.length, graph: e.graph, store: e.store, min: e.min }); }
    out.all = A.examples.length; out.catTitle = out.cats[0] && out.cats[0].title;
    return out;
  });
  const strip = (s) => s.replace(/PREFIX [a-z0-9]+: <[^>]*>\s*/g, "").replace(/\s+/g, " ").trim(), prefs = (s) => new Map([...s.matchAll(/PREFIX ([a-z0-9]+): <([^>]*)>/g)].map((m) => [m[1], m[2]]));
  const badQ = [];
  check(qx.list.length === 9 && qx.cats.length === 1 && qx.catTitle === "Brick", "the category Brick has nine ready queries");
  B.queries.forEach((q, i) => {
    const e = qx.list[i]; if (!e) { badQ.push("missing " + q.number); return; }
    const pp = prefs(e.text), want = prefs(q.sparql);
    if (strip(e.text) !== strip(q.sparql)) badQ.push(q.number + " sparql differs");
    if (!q.langValue || q.langValue !== "en") badQ.push(q.number + " langValue " + q.langValue);
    const used = new Set([...strip(e.text).replace(/<[^>]*>/g, "").replace(/"[^"]*"/g, '""').matchAll(/(?:^|[^\w<:/#.-])([a-z0-9]+):[A-Za-z_]/g)].map((m) => m[1]));
    if (![...used].every((k) => pp.get(k) && pp.get(k) === want.get(k)) || ![...pp].every(([k, v]) => want.get(k) === v || ["bot", "cad", "geo", "geo3", "geof3", "rdfs"].includes(k))) badQ.push(q.number + " prefixes " + [...used].filter((k) => pp.get(k) !== want.get(k)).join());
    if (e.rows !== q.expectedRows) badQ.push(q.number + " rows " + e.rows + " != " + q.expectedRows);
    if (e.title !== q.title.en) badQ.push(q.number + " title");
    if (e.id !== "brick." + q.id.replace("brick-", "")) badQ.push(q.number + " id " + e.id);
  });
  check(badQ.length === 0, "the nine queries (97 to 105): their SPARQL equals the data's, the page's engine returns the rows the data expects, in the order of the data: " + badQ.join(" | "));
  const raw = await ev(async (qs) => { const Q = await import("/building/queries.js"), out = []; for (const q of qs) { const j = await Q.runSparql(q.sparql, null, { store: "main", quiet: true }); out.push([q.number, j.rows.length]); } return out; }, B.queries.map((q) => ({ number: q.number, sparql: q.sparql })));
  check(raw.every(([n, r]) => r === B.queries.find((q) => q.number === n).expectedRows), "the data's own query text (language value as it is), run in the page's engine, returns the expected rows: " + JSON.stringify(raw));
  M.queries = qx.list.map((e) => [e.id, e.rows]);
  await ev(async () => { const A = window.reteBuilding, sl = (ms) => new Promise((r) => setTimeout(r, ms)); A.shell.openSide("query"); await sl(300); document.querySelector('.qx-chip[data-cat="brick"]').click(); await sl(200); const row = [...document.querySelectorAll(".qx-row")].filter((r) => !r.hidden)[0]; row.querySelector(".qbtn").click(); await sl(1500); });
  await page.screenshot({ path: SHOTS + "queries-en.png" });

  // ---- get_brick
  const gb = await T("get_brick");
  const sumList = (l, k) => l.reduce((a, x) => a + x[k], 0);
  check(!gb.__error && gb.brickVersion === "1.5.0" && gb.simulated === true && gb.counts.nodesWithClass === B.counts.nodesWithClass && gb.counts.points === B.counts.points && gb.counts.classesUsed === B.counts.classesUsed, "get_brick: the summary has the data's counts: " + JSON.stringify(gb).slice(0, 200));
  check(!gb.__error && gb.classes.equipment.length === eqClasses.size && sumList(gb.classes.equipment, "things") === classed.length && gb.classes.equipment.every((c) => c.things === eqClasses.get(c.class).length)
    && gb.classes.points.length === ptClasses.size && sumList(gb.classes.points, "points") === B.points.length && gb.classes.points.every((c) => c.points === ptClasses.get(c.class).length) && gb.classes.systems.length === sysClass.size, "get_brick: the classes with their counts equal the data's");
  check(!gb.__error && gb.withoutClass.length === B.unmapped.length && sumList(gb.withoutClass, "things") === plain.length && gb.validation.conforms === false && gb.validation.violations.length === V.violations.length && JSON.stringify(gb).length < 18000, "get_brick: the types without a class, the validation result as the data states it, under the size of a tool result: " + JSON.stringify(gb).length);
  const sampleIds = ["cb-1", "main-switch", "thermo-flur", "pv-s1-m1", "hp-outdoor", "valve-main"].filter((id) => nodes.some((n) => n.id === id));
  const gbi = [];
  for (const id of sampleIds) {
    const n = nodes.find((x) => x.id === id), g = await T("get_brick", { id }), c = B.classes[n.brick];
    const ok = !g.__error && g.class === n.brick && g.label === c.label && g.definition === c.definition && JSON.stringify(g.parents) === JSON.stringify(c.parents) && g.iri === B.namespace + n.brick && g.points.length === pointsOf(id).length
      && g.points.every((p, i) => p.id === pointsOf(id)[i].id && p.simulated === true && p.class === pointsOf(id)[i].class && (p.valueText != null));
    if (!ok) gbi.push(id + " " + JSON.stringify(g).slice(0, 200));
    if (id === "cb-1") { const live2 = await ev((pid) => { const A = window.reteBuilding; const p = A.systems.brick.points.find((x) => x.id === pid); return A.statevars.getValue(p.variable, p.of); }, g.points[0].id); if (g.points[0].value !== live2) gbi.push("cb-1 value " + g.points[0].value + " vs " + live2); }
  }
  check(sampleIds.length >= 5 && gbi.length === 0, "get_brick for a thing: class, label, definition, parents, IRI and points with their value now equal the data and the page's models: " + gbi.join(" | "));
  const noneThing = plain[0], gn = await T("get_brick", { id: noneThing.id });
  check(!gn.__error && gn.class === null && gn.noClassBecause === (um.get(noneThing.type) || um.get(noneThing.id)).reason.en, "get_brick for a thing without a class gives the reason of its type: " + JSON.stringify(gn).slice(0, 160));
  const room = data.rooms[0], gr = await T("get_brick", { id: room.guid });
  check(!gr.__error && gr.kind === "place" && gr.recClass === room.rec && gr.points.length === pointsOf(room.guid).length, "get_brick for a room: its RealEstateCore class and its points");
  const gc = await T("get_brick", { class: "Isolation_Valve" });
  check(!gc.__error && gc.definition === B.classes.Isolation_Valve.definition && same(gc.things.map((x) => x.id), eqClasses.get("Isolation_Valve").map((n) => n.id)) && gc.countInData === B.classes.Isolation_Valve.count, "get_brick for a class: its things equal the data's");
  const ge = await T("get_brick", { id: "no-such-thing" }), ge2 = await T("get_brick", { class: "Nonexistent_Class" });
  check(ge.__error && ge2.__error, "get_brick says so for an unknown id and an unknown class");
  const meta = await ev(() => { const t = window.reteBuildingTools.list().find((x) => x.name === "get_brick"); return t && { ro: t.readOnly, d: t.description.length }; });
  check(meta && meta.ro === true, "get_brick is a read-only tool: " + JSON.stringify(meta));

  // ---- the default view: draw calls within the budget, no page errors
  const dc = await ev(async () => { const A = window.reteBuilding; A.clearResult(); A.reset("view"); await new Promise((r) => setTimeout(r, 400)); A.renderNow(); return A.renderer.info.render.calls; });
  check(dc <= DRAW_CALL_BUDGET, `the default view draws at most ${DRAW_CALL_BUDGET} calls: ${dc}`);
  M.defaultViewDrawCalls = dc;
  check(en.errs.length === 0, "no page errors: " + en.errs.join(" | "));
  await en.ctx.close();

  // ---- Spanish and German: the page's words translated, Brick's own words English and marked as quoted
  for (const [lang, w] of [["es", { cls: "Clase Brick", cap: "Citado de Brick 1.5.0, en inglés.", col: "Colorear los elementos por clase Brick", none: "Sin clase Brick: ", sel: "Seleccionar los", cat: "Brick" }],
                          ["de", { cls: "Brick-Klasse", cap: "Zitiert aus Brick 1.5.0, auf Englisch.", col: "Dinge nach Brick-Klasse einfärben", none: "Keine Brick-Klasse: ", sel: "Alle", cat: "Brick" }]]) {
    const p = await open("?quality=medium&lang=" + lang);
    const r = await p.ev(async ([B, sample, plainThing]) => {
      const A = window.reteBuilding, sleep = (ms) => new Promise((r) => setTimeout(r, ms)), out = {};
      A.select(sample); await sleep(50); const box = document.getElementById("info").querySelector("[data-brick]"), def = box.querySelector("[data-brick-definition]"), cls = box.querySelector("[data-brick-class]");
      out.defText = def.textContent; out.defLang = def.lang; out.defQuoted = def.dataset.quoted; out.cap = box.textContent; out.label = cls.textContent; out.dts = [...box.querySelectorAll("dt")].map((d) => d.textContent); out.selBtn = (box.querySelector("[data-brick-select]") || {}).textContent;
      out.points = box.textContent;
      A.select(plainThing); await sleep(50); out.none = (document.getElementById("info").querySelector("[data-brick-none]") || {}).textContent;
      A.shell.openSide("services"); const s = document.getElementById("brickSec"); s.open = true; await sleep(300); out.sec = s.textContent; out.note = s.querySelector("[data-brick-note]").textContent;
      out.colour = [...s.querySelectorAll("label.opt")].map((l) => l.textContent);
      out.group = [...s.querySelectorAll("summary .dn")].map((x) => x.textContent);
      out.classBtn = s.querySelector("[data-brick-class]").getAttribute("title");
      out.exTitles = A.examples.filter((e) => e.category === "brick").map((e) => e.title); out.exDesc = A.examples.filter((e) => e.category === "brick").map((e) => e.description);
      out.quotedN = s.querySelectorAll("[data-quoted]").length;
      const gb = await window.reteBuildingTools.call("get_brick", {}); out.gbNote = gb.note;
      const Q = await import("/building/queries.js"); out.qs = [];
      for (const e of A.examples.filter((x) => x.category === "brick")) { const r = await Q.runEntry(e, null, { quiet: true }); out.qs.push({ text: e.text, rows: r.rows.length }); }
      return out;
    }, [B, "cb-1", plain[0].id]);
    const c = B.classes.Circuit_Breaker, u = um.get(plain[0].type) || um.get(plain[0].id), tl = (q) => q.title[lang];
    check(r.defText === c.definition && r.defLang === "en" && r.defQuoted === "Brick 1.5.0" && r.label === c.label, `${lang}: Brick's definition and class label stay English and are marked as quoted`);
    check(r.dts.includes(w.cls) && r.cap.includes(w.cap) && r.selBtn.startsWith(w.sel), `${lang}: the card's labels, the quote caption and the select button are translated: ${r.dts.join()}`);
    check(r.none === w.none + u.reason[lang], `${lang}: the line for a thing without a class has the data's reason in the language: ${r.none}`);
    check(r.note === B.note[lang] && r.colour.some((x) => x === w.col), `${lang}: the section shows the data's note in the language and the colouring switch is translated: ${r.colour.join()}`);
    check(JSON.stringify(r.exTitles) === JSON.stringify(B.queries.map(tl)) && r.exDesc.length === 9 && r.exDesc[0] !== en_desc0(), `${lang}: the nine queries have the data's titles in the language: ${r.exTitles[0]}`);
    { const st = (x) => x.replace(/PREFIX [a-z0-9]+: <[^>]*>\s*/g, "").replace(/\s+/g, " ").trim(), bq = [];
      B.queries.forEach((q, i) => { const want = q.sparql.replace(`VALUES ?lang { "${q.langValue}" }`, `VALUES ?lang { "${lang}" }`); if (!r.qs[i] || st(r.qs[i].text) !== st(want) || r.qs[i].rows !== q.expectedRows || (q.langValue && !r.qs[i].text.includes(`VALUES ?lang { "${lang}" }`) && q.sparql.includes("VALUES"))) bq.push(q.number + ":" + (r.qs[i] ? r.qs[i].rows : "none")); });
      check(r.qs.length === 9 && bq.length === 0, `${lang}: the nine queries are the data's with only the language value replaced by "${lang}", and return the expected rows: ` + bq.join(" | ")); }
    check(r.gbNote === B.note.en, `${lang}: the tool get_brick answers in English as every tool does`);
    check(r.group.every((x) => x !== "Systems and collections" && x !== "Without a Brick class" && x !== "Results by shape"), `${lang}: the group headings are translated: ${r.group.join(" | ")}`);
    if (lang === "es") { await p.ev(async () => { document.getElementById("brickSec").scrollIntoView({ block: "start" }); await new Promise((r) => setTimeout(r, 300)); }); await p.page.screenshot({ path: SHOTS + "section-es.png" }); }
    if (lang === "es") { await p.ev(async () => { const A = window.reteBuilding, sl = (ms) => new Promise((r) => setTimeout(r, ms)); A.shell.openInspector && A.shell.openInspector(); A.select("thermo-flur"); await sl(300); document.querySelector("#info [data-brick]").scrollIntoView({ block: "start" }); await sl(200); }); await p.page.screenshot({ path: SHOTS + "inspector-thermostat-es.png" });
      await p.ev(async () => { const A = window.reteBuilding, sl = (ms) => new Promise((r) => setTimeout(r, ms)); A.shell.openSide("query"); await sl(300); document.querySelector('.qx-chip[data-cat="brick"]').click(); await sl(200); [...document.querySelectorAll(".qx-row")].filter((r) => !r.hidden)[1].querySelector(".qbtn").click(); await sl(1500); }); await p.page.screenshot({ path: SHOTS + "queries-es.png" }); }
    check(p.errs.length === 0, `${lang}: no page errors: ` + p.errs.join(" | "));
    await p.ctx.close();
  }

  await browser.close();
  const pass = fails.length === 0;
  console.log(JSON.stringify({ verdict: pass ? "PASS" : "FAIL", measured: M, fails }, null, 2));
  process.exit(pass ? 0 : 1);
};
function en_desc0() { return "Every class of equipment in the house with the number of things typed with it. Brick's class hierarchy is in the graph, so the subclasses of Equipment are found."; }
main().catch((e) => { console.log(JSON.stringify({ verdict: "FAIL", error: String((e && e.stack) || e).slice(0, 800), fails }, null, 2)); process.exit(1); });
