// The Acoustics and Gases sections of the Services panel (docs/building/acoustics-ui.js, air-ui.js): each opens (from the section, the palette command, the Simulate menu), the numbers it shows
// equal the models' own values for three rooms, a cause changed in the page (the television on, a person and a window in a room, a door) changes the rows, a click on a row selects the room, the
// tint by level and the colour by CO2 work and use the data's thresholds, the reset of the air resets, they update while open and do nothing while closed, the phone width, Spanish and German, no page errors.
//   FZK_SYSTEMS_DIR=D:/.../data/cad/_next/systems node check_building_sidebar_topics.mjs
import { launchBrowser } from "./_browser.mjs";
import { routeFzkData, FZK_ARGS, SYSTEMS_NAME, readSystemsJson } from "./_fzk_data.mjs";

const PORT = process.env.PGPORT || "8090";
const fails = [], notes = {};
const check = (ok, what) => { if (!ok) fails.push(what); };
const data = await readSystemsJson();
if (!data.acoustics || !data.air) { console.log(JSON.stringify({ verdict: "SKIP", note: "this data has no air or acoustics section (before 2026-12-04)" })); process.exit(0); }
const AC = data.acoustics, byLabel = (l) => AC.rooms.find((r) => r.label === l);
const WOHNEN = byLabel("Wohnen").guid, BAD = byLabel("Bad").guid, FLUR = byLabel("Flur").guid, SCHLAF = byLabel("Schlafzimmer").guid;
const DOOR = "sep-innentuer-2", doorEl = AC.separations.find((s) => s.id === DOOR).element;
const win = data.air.openings.find((o) => o.room === SCHLAF && /Fenster/.test(o.label)) || data.air.openings.find((o) => o.room === SCHLAF);

const browser = await launchBrowser({ args: FZK_ARGS });
async function openPage(o = {}) {
  const ctx = await browser.newContext({ viewport: o.viewport || { width: 1200, height: 800 }, locale: o.lang || "en" });
  const page = await ctx.newPage(); const errs = [];
  page.on("pageerror", (e) => { errs.push(String(e).slice(0, 200)); console.error("[pageerror] " + String(e).slice(0, 300)); });
  page.on("console", (m) => { if (m.type() === "error" && !/Failed to load resource|Raycaster\.camera/.test(m.text())) { errs.push("console: " + m.text().slice(0, 200)); console.error("[console] " + m.text().slice(0, 300)); } });
  await routeFzkData(page);
  await page.goto(`http://localhost:${PORT}/building.html?quality=low${o.lang && o.lang !== "en" ? "&lang=" + o.lang : ""}`, { waitUntil: "load" });
  await page.waitForFunction(() => window.reteBuilding && window.reteBuilding.ready, null, { timeout: 120000 });
  await page.evaluate(() => { window.reteBuilding.scenery.set({ animate: false }); window.reteBuilding.sun.set({ date: "2026-01-15", time: 12 }); });
  return { page, errs, ev: (f, a) => Promise.race([page.evaluate(f, a), new Promise((_, rj) => setTimeout(() => rj(new Error("page call took more than 60 s: " + String(f).slice(0, 120))), 60000))]) };
}
const step = (m) => console.error("[step] " + m);
const wait = (ev, ms) => ev((m) => new Promise((q) => setTimeout(q, m)), ms);
const en = await openPage();
const { errs, ev } = en;

// every door closed, every source off, the air at the outdoor value
const QUIET = ([doors, win]) => {
  const A = window.reteBuilding;
  for (const d of doors) A.setState(d, "closed");
  for (const [n, s] of [["hrv-unit", "off"], ["hp-outdoor", "off"], ["pool-pump", "off"], ["tv-set", "standby"], ["cooker-hood", "off"], [win, "closed"]]) { try { A.setState(n, s); } catch (e) { /* not there */ } }
  for (const s of A.acoustics.sources()) A.acoustics.setMode(s.id, null);
  for (const r of A.air.rooms()) A.air.setOccupancy(r.guid, 0);
  A.air.reset();
};
const doorGuids = AC.separations.filter((s) => s.kind === "door").map((d) => d.element);
await ev(QUIET, [doorGuids, win.guid]);

step(' 1.');
// ---- 1. the sections exist, closed they do nothing, a command and the menu open them ----
const ex = await ev(() => { const A = window.reteBuilding; return { ac: !!document.getElementById("acousticsSec"), gas: !!document.getElementById("gasesSec"), acOpen: document.getElementById("acousticsSec").open, gasOpen: document.getElementById("gasesSec").open, acUi: !!A.acousticsUi, airUi: !!A.airUi, inServices: !!document.querySelector("#pane-services #acousticsSec") && !!document.querySelector("#pane-services #gasesSec") }; });
notes.exist = ex;
check(ex.ac && ex.gas && !ex.acOpen && !ex.gasOpen && ex.acUi && ex.airUi && ex.inServices, "both sections are in the Services panel, closed at the start: " + JSON.stringify(ex));
const closedBody = await ev(async () => { const A = window.reteBuilding; A.setState("tv-set", "on"); await new Promise((q) => setTimeout(q, 500)); A.setState("tv-set", "standby"); return [document.getElementById("acousticsBody").innerHTML.length, document.getElementById("gasesBody").innerHTML.length]; });
check(closedBody[0] === 0 && closedBody[1] === 0, "closed, the sections draw nothing even when the models change: " + JSON.stringify(closedBody));
const viaCmd = await ev(async () => {
  const C = await import("/building/commands.js"); const o = {};
  o.cmds = [!!C.getCommand("sim.acoustics"), !!C.getCommand("sim.gases")];
  C.runCommand("sim.acoustics"); await new Promise((q) => setTimeout(q, 600)); o.ac = document.getElementById("acousticsSec").open && document.getElementById("acousticsBody").innerHTML.length > 100;
  C.runCommand("sim.gases"); await new Promise((q) => setTimeout(q, 600)); o.gas = document.getElementById("gasesSec").open && document.getElementById("gasesBody").innerHTML.length > 100;
  o.side = window.reteBuilding.shell.state().side;
  return o;
});
notes.viaCmd = viaCmd;
check(viaCmd.cmds.every(Boolean) && viaCmd.ac && viaCmd.gas && viaCmd.side === "services", "the palette commands sim.acoustics and sim.gases open the sections in the Services panel: " + JSON.stringify(viaCmd));

step(' 2.');
// ---- 2. Acoustics: the rows equal the model ----
const rowsOf = (id) => ev((sid) => [...document.querySelectorAll("#" + sid + " [data-g]")].map((el) => ({ g: el.dataset.g, text: el.innerText })), id);
const num = (s, re) => { const m = re.exec(s); return m ? parseFloat(m[1].replace(",", ".")) : null; };
async function acousticsCompare(label) {
  const api = await ev(() => window.reteBuilding.acoustics.rooms()), rows = await rowsOf("acousticsBody");
  for (const g of [WOHNEN, BAD, FLUR]) {
    const a = api.find((r) => r.id === g), row = rows.find((r) => r.g === g);
    const t5 = row && num(row.text, /([\d.,]+)\s*s\b/), db = row && num(row.text, /([\d.,]+)\s*dB\(A\)/);
    check(row && Math.abs(t5 - a.t500) <= 0.006, label + ": " + a.name + " shows T500 " + t5 + " and the model says " + a.t500);
    if (a.levelDbA == null) check(row && db === null, label + ": " + a.name + " shows no level and the model has none: " + (row && row.text));
    else check(row && db !== null && Math.abs(db - a.levelDbA) <= 0.51, label + ": " + a.name + " shows " + db + " dB(A) and the model says " + a.levelDbA);
  }
  return { api, rows };
}
await ev(() => { document.getElementById("acousticsSec").open = true; });
await wait(ev, 500);
const quietCmp = await acousticsCompare("quiet");
check(quietCmp.rows.length === 7, "the Acoustics section has a row for each of the 7 rooms: " + quietCmp.rows.length);
const txt0 = await ev(() => document.getElementById("acousticsBody").innerText);
check(/imulated/.test(txt0) && /Nothing is making noise now/.test(txt0) && /Every interior door is closed/.test(txt0), "quiet: labelled simulated, nothing makes noise, every door closed: " + txt0.slice(0, 200));
const before = quietCmp.rows.find((r) => r.g === WOHNEN).text;

// the television: the living room gets its level and the note names the source
await ev(() => window.reteBuilding.setState("tv-set", "on")); await wait(ev, 700);
const tvCmp = await acousticsCompare("television on");
const tvRow = tvCmp.rows.find((r) => r.g === WOHNEN).text, tvApi = tvCmp.api.find((r) => r.id === WOHNEN);
check(tvApi.levelDbA > 40 && tvRow !== before, "television on: the living room row changed and the level is above 40 dB(A): " + tvRow + " / " + tvApi.levelDbA);
const nowTxt = await ev(() => document.getElementById("acouNow").innerText), srcName = await ev(() => window.reteBuilding.acoustics.sources().find((s) => s.id === "sound-tv-set").name);
check(srcName && nowTxt.includes(srcName), "television on: the note 'making noise now' names the television (" + srcName + "): " + nowTxt);
// the neighbour next door gets a level too, and the open door changes a reverberation time and shows its effect
await ev((d) => window.reteBuilding.setState(d, "open"), doorEl); await wait(ev, 700);
const doorCmp = await acousticsCompare("door open");
const doorTxt = await ev(() => document.getElementById("acousticsBody").innerText);
const badClosed = quietCmp.api.find((r) => r.id === BAD).t500, badOpen = doorCmp.api.find((r) => r.id === BAD).t500;
check(Math.abs(badClosed - badOpen) > 0.02 && /Open doors add/.test(doorTxt) && /Open doors between rooms/.test(doorTxt), "a door opened: a reverberation time changed (" + badClosed + " to " + badOpen + ") and the text says so: " + doorTxt.slice(0, 300));
await ev((d) => window.reteBuilding.setState(d, "closed"), doorEl);

// the tint by level
const tint = await ev(async ([w, f]) => {
  const ui = window.reteBuilding.acousticsUi, cb = document.getElementById("acouTint"); cb.click(); await new Promise((q) => setTimeout(q, 500));
  const o = { on: ui.tint(), loud: ui.colourAt(w), quiet: ui.colourAt(f), legend: !!document.getElementById("acouLegend"), xray: window.reteBuilding.svc.isXray() };
  document.getElementById("acouTint").click(); await new Promise((q) => setTimeout(q, 400)); o.off = ui.tint(); return o;
}, [WOHNEN, BAD]);
notes.tint = tint;
check(tint.on && tint.legend && tint.loud && tint.quiet && tint.loud !== tint.quiet && tint.off === false, "the tint by level: on with a legend, the living room (television) and the bathroom differ, off again: " + JSON.stringify(tint));
// a click on a row selects the room
const sel = await ev(async (g) => { document.querySelector('#acousticsBody [data-g="' + g + '"]').click(); await new Promise((q) => setTimeout(q, 300)); const s = window.reteBuilding.selectedInfo(); return s && s.id; }, BAD);
check(sel === BAD, "a click on the bathroom row of Acoustics selects the bathroom: " + sel);
await ev(() => { window.reteBuilding.setState("tv-set", "standby"); });

step(' 3.');
// ---- 3. Gases: the rows equal the model ----
const lv = (await ev(() => window.reteBuilding.statevars.variable("room-co2").levels.map((l) => ({ id: l.id, min: l.min, max: l.max, color: l.color }))));
async function gasCompare(label) {
  const st = await ev(() => window.reteBuilding.air.state()), rows = await rowsOf("gasesBody");
  for (const g of [WOHNEN, BAD, SCHLAF]) {
    const a = st.rooms[g], row = rows.find((r) => r.g === g), ppm = row && num(row.text, /([\d.,]+)\s*ppm/), ach = row && num(row.text, /ppm.*?([\d.,]+)\s+air changes/s);
    check(row && Math.abs(ppm - a.co2Ppm) <= 0.51, label + ": " + a.name + " shows " + ppm + " ppm and the model says " + a.co2Ppm);
    check(row && Math.abs(ach - a.airChangePerHour) <= 0.006, label + ": " + a.name + " shows " + ach + " air changes and the model says " + a.airChangePerHour);
  }
  return { st, rows };
}
await ev(() => { document.getElementById("gasesSec").open = true; }); await wait(ev, 500);
const g0 = await gasCompare("start");
check(g0.rows.length === 7, "the Gases section has a row for each of the 7 rooms: " + g0.rows.length);
const gtxt = await ev(() => document.getElementById("gasesBody").innerText);
check(/imulated/.test(gtxt) && /No CO₂ source is active/.test(gtxt) && /Wind|No weather source/.test(gtxt) && /Propane/.test(gtxt), "Gases: labelled simulated, no source, the wind line, the propane service: " + gtxt.slice(0, 300));
// the legend uses the data's thresholds
const leg = await ev(() => document.getElementById("gasLegend").innerText);
check(lv.length === 3 && lv.every((l) => leg.replace(/[,.\s]/g, "").includes(String(l.min).replace(/\D/g, "")) || l === lv[0]) && /800/.test(leg) && /1.?400/.test(leg), "the legend names the thresholds of room-co2 (800 and 1400 ppm): " + JSON.stringify([leg, lv.map((l) => [l.min, l.max])]));
// people and a window in the bedroom, then an hour
await ev(async ([g, w]) => { const A = window.reteBuilding; A.air.setOccupancy(g, 3); A.air.step(3600); await new Promise((q) => setTimeout(q, 100)); }, [SCHLAF, win.guid]); await wait(ev, 700);
const g1 = await gasCompare("three persons for an hour");
check(g1.st.rooms[SCHLAF].co2Ppm > g0.st.rooms[SCHLAF].co2Ppm + 100, "three persons for an hour raise the bedroom's CO2: " + g0.st.rooms[SCHLAF].co2Ppm + " to " + g1.st.rooms[SCHLAF].co2Ppm);
const g1txt = await ev(() => document.getElementById("gasActive").innerText);
check(/3/.test(g1txt) && /persons|personas/.test(g1txt), "the active sources name the 3 persons: " + g1txt);
await ev(async ([w]) => { window.reteBuilding.setState(w, "open"); window.reteBuilding.air.step(120); await new Promise((q) => setTimeout(q, 100)); }, [win.guid]); await wait(ev, 700);
const g2 = await gasCompare("window open");
const openTxt = await ev(() => document.getElementById("gasesBody").innerText);
check(g2.st.rooms[SCHLAF].airChangePerHour > g1.st.rooms[SCHLAF].airChangePerHour + 0.3 && /Open to the outside/.test(openTxt), "a window opened: the bedroom's air changes rose (" + g1.st.rooms[SCHLAF].airChangePerHour + " to " + g2.st.rooms[SCHLAF].airChangePerHour + ") and the text lists it: " + openTxt.slice(-300));
// the hob in the kitchen
const hob = await ev(async () => { const A = window.reteBuilding; let lit = null; try { A.gas.setBurner(1, "high"); } catch (e) { lit = String(e.message); } await new Promise((q) => setTimeout(q, 500)); const s = A.gas.state(); return { lit: s.lit, kw: s.powerKw, text: document.querySelector("#gasesBody [data-lit]") && document.querySelector("#gasesBody [data-lit]").innerText, err: lit }; });
notes.hob = hob;
if (hob.lit && hob.lit.length) check(hob.text && !/none|ninguno|keine/i.test(hob.text), "a burner lit: the propane block lists it: " + JSON.stringify(hob));
else notes.hobSkipped = "no burner lit in this page state: " + JSON.stringify(hob);
await ev(() => { try { window.reteBuilding.gas.setBurner(1, "off"); } catch (e) { /* none */ } });
// colour by CO2 and the click on a row
const col = await ev(async () => { const A = window.reteBuilding; document.getElementById("gasColour").click(); await new Promise((q) => setTimeout(q, 500)); const o = { on: A.statevars.colouring(), checked: document.getElementById("gasColour").checked }; document.getElementById("gasColour").click(); await new Promise((q) => setTimeout(q, 400)); o.off = A.statevars.colouring(); return o; });
check(col.on === "room-co2" && col.off === null, "the switch colours the rooms by room-co2 and back: " + JSON.stringify(col));
const sel2 = await ev(async (g) => { document.querySelector('#gasesBody [data-g="' + g + '"]').click(); await new Promise((q) => setTimeout(q, 300)); const s = window.reteBuilding.selectedInfo(); return s && s.id; }, SCHLAF);
check(sel2 === SCHLAF, "a click on a Gases row selects the room: " + sel2);
// the reset
const rs = await ev(async () => { document.getElementById("gasReset").click(); await new Promise((q) => setTimeout(q, 700)); const A = window.reteBuilding, st = A.air.state(); return { max: Math.max(...Object.values(st.rooms).map((r) => r.co2Ppm)), shown: [...document.querySelectorAll("#gasesBody [data-ppm]")].map((e) => parseFloat(e.innerText)) }; });
check(rs.max < 500 && rs.shown.every((v) => v < 500), "the reset button puts every room back to the outdoor value: " + JSON.stringify(rs));
// closed again: no redraw
const idle = await ev(async () => {
  const A = window.reteBuilding, s = document.getElementById("gasesSec"), b = document.getElementById("gasesBody"), g = Object.keys(A.air.state().rooms)[0];
  s.open = false; await new Promise((q) => setTimeout(q, 300)); b.innerHTML = "<i>x</i>"; A.air.setOccupancy(g, 1); A.air.step(60); await new Promise((q) => setTimeout(q, 500));
  const kept = b.innerHTML === "<i>x</i>"; A.air.setOccupancy(g, 0); return kept;
});
check(idle, "closed, the Gases section is not redrawn when the model changes");
check(errs.length === 0, "no page errors (en): " + JSON.stringify(errs.slice(0, 5)));
await en.page.context().close();

step(' 4.');
// ---- 4. the phone width ----
const P = await openPage({ viewport: { width: 390, height: 780 } });
await P.ev(QUIET, [doorGuids, win.guid]);
const ph = await P.ev(async () => {
  const C = await import("/building/commands.js"); C.runCommand("sim.gases"); await new Promise((q) => setTimeout(q, 800));
  const g = document.getElementById("gasesSec"), b = document.getElementById("gasesBody"), r = b.getBoundingClientRect(), o = { gasOpen: g.open, w: Math.round(r.width), vw: innerWidth, over: b.scrollWidth - b.clientWidth, rows: b.querySelectorAll("[data-g]").length };
  C.runCommand("sim.acoustics"); await new Promise((q) => setTimeout(q, 800));
  const a = document.getElementById("acousticsBody"); o.acOpen = document.getElementById("acousticsSec").open; o.acOver = a.scrollWidth - a.clientWidth; o.acRows = a.querySelectorAll("[data-g]").length; return o;
});
notes.phone = ph;
check(ph.gasOpen && ph.acOpen && ph.rows === 7 && ph.acRows === 7 && ph.w <= ph.vw && ph.over <= 1 && ph.acOver <= 1, "390 px wide: both sections open from their commands with 7 rows and nothing wider than the screen: " + JSON.stringify(ph));
check(P.errs.length === 0, "no page errors (phone): " + JSON.stringify(P.errs.slice(0, 5)));
await P.page.context().close();

step(' 5.');
// ---- 5. Spanish and German ----
for (const lang of ["es", "de"]) {
  const L = await openPage({ lang });
  await L.ev(QUIET, [doorGuids, win.guid]);
  const r = await L.ev(async ([wo, sc]) => {
    const A = window.reteBuilding, I = await import("/building/i18n.js"), C = await import("/building/commands.js");
    A.setState("tv-set", "on"); A.air.setOccupancy(sc, 2); A.air.step(1800);
    C.runCommand("sim.acoustics"); C.runCommand("sim.gases"); await new Promise((q) => setTimeout(q, 900));
    document.getElementById("acouTint").click(); await new Promise((q) => setTimeout(q, 300));
    const a = document.getElementById("acousticsSec"), g = document.getElementById("gasesSec");
    return { lang: I.lang, missing: [...I.missing], a: a.innerText, g: g.innerText, as: a.querySelector("summary").textContent, gs: g.querySelector("summary").textContent, cmds: [C.getCommand("sim.acoustics").title, C.getCommand("sim.gases").title].map((x) => I.t(x)) };
  }, [WOHNEN, SCHLAF]);
  notes[lang] = { missing: r.missing, summaries: [r.as, r.gs], cmds: r.cmds };
  const w = lang === "es" ? { ac: /Acústica/, gs: /Gases/, a: /Simulado/, g: /Simulado/, noise: /Hacen ruido ahora/, ppm: /Colorear las estancias por CO₂/, src: /Fuentes de CO₂ ahora/, prop: /Servicio de propano/ }
    : { ac: /Akustik/, gs: /Gase/, a: /Simuliert/, g: /Simuliert/, noise: /Machen jetzt Lärm/, ppm: /Räume nach CO₂ einfärben/, src: /CO₂-Quellen jetzt/, prop: /Propanversorgung/ };
  check(r.lang === lang && w.ac.test(r.as) && w.gs.test(r.gs) && w.a.test(r.a) && w.g.test(r.g) && w.noise.test(r.a) && w.ppm.test(r.g) && w.src.test(r.g) && w.prop.test(r.g), lang + ": both sections are in the language: " + JSON.stringify([r.as, r.gs, r.a.slice(0, 160), r.g.slice(0, 160)]));
  check(r.missing.length === 0 && r.cmds[0] !== "Acoustics…" && r.cmds[1] !== "Gases and CO₂…", lang + ": nothing asks for an untranslated text and the commands are translated: " + JSON.stringify([r.missing.slice(0, 8), r.cmds]));
  check(L.errs.length === 0, "no page errors (" + lang + "): " + JSON.stringify(L.errs.slice(0, 5)));
  await L.page.context().close();
}

console.log(JSON.stringify({ verdict: fails.length ? "FAIL" : "PASS", notes, fails }, null, 2));
await browser.close(); process.exit(fails.length ? 1 : 0);
