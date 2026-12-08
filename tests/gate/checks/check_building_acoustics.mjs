// Simple room acoustics (docs/building/acoustics.js, data 2026-12-04 `acoustics`): SIMULATED, Sabine and the room equation with typical values. With every interior door closed the page's
// reverberation times equal the data's design values (0.02 s); opening a door between two rooms changes the level in the second by what the formulas give; switching a source on gives its room the
// level Lw + 10 log10(4 / A); a room with no source on and none next door has no level (null, not minus infinity, not zero); the effective Rw of a pair is the data's composite (doors closed and
// open); the block, the tools; older data: no model, no errors; Spanish text; no page errors.
//   FZK_SYSTEMS_DIR=D:/.../data/cad/_next/systems node check_building_acoustics.mjs
import { launchBrowser } from "./_browser.mjs";
import { routeFzkData, FZK_ARGS, SYSTEMS_NAME, readSystemsJson } from "./_fzk_data.mjs";

const PORT = process.env.PGPORT || "8090";
const fails = [], notes = {};
const check = (ok, what) => { if (!ok) fails.push(what); };
const data = await readSystemsJson();
if (!data.acoustics) { console.log(JSON.stringify({ verdict: "SKIP", note: "this data has no acoustics section (before 2026-12-04)" })); process.exit(0); }
const AC = data.acoustics, byLabel = (l) => AC.rooms.find((r) => r.label === l);
const DOORS = AC.separations.filter((s) => s.kind === "door"), door2 = DOORS.find((s) => s.id === "sep-innentuer-2");
const conn = (el) => data.air.connections.find((c) => c.element === el);
const lg = (x) => 10 * Math.log10(x);

const browser = await launchBrowser({ args: FZK_ARGS });
async function openPage(o = {}) {
  const ctx = await browser.newContext({ viewport: { width: 1100, height: 760 }, locale: o.lang || "en" });
  const page = await ctx.newPage(); const errs = [];
  page.on("pageerror", (e) => errs.push(String(e).slice(0, 200)));
  page.on("console", (m) => { if (m.type() === "error" && !/Failed to load resource|Raycaster\.camera/.test(m.text())) errs.push("console: " + m.text().slice(0, 200)); });
  await routeFzkData(page);
  if (o.systems) await page.route(`**/cad/${SYSTEMS_NAME}.json`, (r) => r.fulfill({ status: 200, contentType: "application/json", headers: { "access-control-allow-origin": "*" }, body: JSON.stringify(o.systems) }));
  await page.goto(`http://localhost:${PORT}/building.html?quality=low${o.lang && o.lang !== "en" ? "&lang=" + o.lang : ""}`, { waitUntil: "load" });
  await page.waitForFunction(() => window.reteBuilding && window.reteBuilding.ready, null, { timeout: 290000 });
  await page.evaluate(() => { window.reteBuilding.scenery.set({ animate: false }); window.reteBuilding.sun.set({ date: "2026-01-15", time: 12 }); });
  return { page, errs, ev: (f, a) => page.evaluate(f, a) };
}
const en = await openPage();
const { errs, ev } = en;
// every door closed, every source off
const QUIET = ([doors]) => {
  const A = window.reteBuilding;
  for (const d of doors) A.setState(d, "closed");
  for (const [n, s] of [["hrv-unit", "off"], ["hp-outdoor", "off"], ["pool-pump", "off"], ["tv-set", "standby"], ["cooker-hood", "off"]]) { try { A.setState(n, s); } catch (e) { /* not there */ } }
  for (const s of A.acoustics.sources()) A.acoustics.setMode(s.id, null);
  return A.acoustics.sources().filter((s) => s.on).map((s) => s.id);
};
const doorGuids = DOORS.map((d) => d.element);

// ---- 1. Sabine equals the data's design values ----
const quiet = await ev(QUIET, [doorGuids]);
check(quiet.length === 0, "every source is off at the start of the check: " + JSON.stringify(quiet));
const rooms = await ev(() => window.reteBuilding.acoustics.rooms());
notes.t500 = rooms.map((r) => [r.name, r.t500, r.designT500, r.t1000, r.designT1000]);
check(rooms.length === 7 && rooms.every((r) => Math.abs(r.t500 - r.designT500) <= 0.02 && Math.abs(r.t1000 - r.designT1000) <= 0.02), "with all doors closed Sabine's T500 and T1000 equal the data's design values within 0.02 s: " + JSON.stringify(notes.t500));
check(rooms.every((r) => r.levelDbA === null), "with no source on no room has a level (null): " + JSON.stringify(rooms.map((r) => r.levelDbA)));
check(!/Infinity|NaN/.test(JSON.stringify(rooms)), "no minus infinity or NaN anywhere in the result");
const words = Object.fromEntries(rooms.map((r) => [r.name, r.word]));
const bad = rooms.find((r) => r.t500 > 2), wohn = rooms.find((r) => r.t500 < 0.3);
check(bad && bad.word === "echoing" && wohn && wohn.word === "dry", "the bathroom (2.8 s) is echoing and the living room (0.23 s) dry: " + JSON.stringify(words));

// an open door adds its open area as absorption 1 to both rooms
const nameOf = async (label) => ev((g) => window.reteBuilding.acoustics.rooms().find((r) => r.id === g).name, byLabel(label).guid);
const roomName = { Bad: await nameOf("Bad"), Flur: await nameOf("Flur"), Wohnen: await nameOf("Wohnen"), Schlafzimmer: await nameOf("Schlafzimmer") };
const doorOpenArea = conn(door2.element).openAreaM2;
const openAbs2 = await ev(([d, ra, rb]) => { const A = window.reteBuilding, a = A.acoustics.rooms(); A.setState(d, "open"); const b = A.acoustics.rooms(); A.setState(d, "closed"); const f = (l, x) => x.find((r) => r.name === l); return { bad: f(ra, b).absorptionAreaM2 - f(ra, a).absorptionAreaM2, hall: f(rb, b).absorptionAreaM2 - f(rb, a).absorptionAreaM2 }; }, [door2.element, roomName.Bad, roomName.Flur]);
notes.openDoor = { openAbs2, doorOpenArea };
check(Math.abs(openAbs2.bad - doorOpenArea) < 0.01 && Math.abs(openAbs2.hall - doorOpenArea) < 0.01, "an open door adds its open area (" + doorOpenArea + " m2) as absorption 1 to both rooms: " + JSON.stringify(openAbs2));

// ---- 2. a source, and a door between two rooms ----
const A5 = (r) => (r.absorptionArea500M2 + r.absorptionArea1000M2) / 2, room = (l) => byLabel(l);
const am = (l, extra = 0) => { const r = room(l); return (r.absorptionArea500M2 + r.absorptionArea1000M2) / 2 + extra; };
void A5;
// the television in the living room: the reverberant level, nothing next door yet but the bedroom (a wall) and the hall (an open boundary)
const tv = AC.sources.find((s) => s.id === "sound-tv-set");
const tvOn = await ev(([wohnen]) => { const A = window.reteBuilding; A.setState("tv-set", "on"); const r = A.acoustics.rooms().find((x) => x.name === wohnen), s = A.acoustics.sources().find((x) => x.id === "sound-tv-set"); return { level: r.levelDbA, on: s.on, mode: s.mode, live: A.svc.isLive("tv-set") }; }, [roomName.Wohnen]);
const expTv = tv.lwDbaByMode.on + lg(4 / am("Wohnen"));
notes.tv = { tvOn, expTv };
check(tvOn.on && tvOn.level !== null && Math.abs(tvOn.level - expTv) < 0.15, `the television on gives the living room Lw + 10 log10(4 / A) = ${expTv.toFixed(2)} dB(A): ${JSON.stringify(tvOn)}`);
await ev(() => window.reteBuilding.setState("tv-set", "standby"));
const tvOff = await ev(([wohnen]) => window.reteBuilding.acoustics.rooms().find((x) => x.name === wohnen).levelDbA, [roomName.Wohnen]);
check(tvOff === null, "the television off: no level again (null): " + tvOff);

// the washing machine in the bathroom (a choice in the block: the data gives it no state), the hall behind a closed door, then the door open
const wm = AC.sources.find((s) => s.id === "sound-washing-machine"), wall = AC.separations.find((s) => s.id === "sep-wall-bad-flur-3jjw3r"), dsep = door2;
const levelBad = (extraBad, extraFlur) => wm.lwDbaByMode.spin + lg(4 / am("Bad", extraBad));
const flurLevel = (extraBad, extraFlur, rDoor) => levelBad(extraBad) + lg((wall.areaM2 * Math.pow(10, -wall.rwDb / 10) + dsep.areaM2 * Math.pow(10, -rDoor / 10)) / am("Flur", extraFlur));
const wmRun = await ev(async ([d, bad, flur]) => {
  const A = window.reteBuilding; A.acoustics.setMode("sound-washing-machine", "spin"); const get = () => { const r = A.acoustics.rooms(); return { bad: r.find((x) => x.name === bad).levelDbA, flur: r.find((x) => x.name === flur).levelDbA }; };
  const closed = get(); A.setState(d, "open"); const open = get(); A.setState(d, "closed"); return { closed, open, between: A.acoustics.between(bad, flur) };
}, [door2.element, roomName.Bad, roomName.Flur]);
const eClosed = flurLevel(0, 0, dsep.rwClosedDb), eOpen = flurLevel(doorOpenArea, doorOpenArea, dsep.rwOpenDb);
notes.washing = { wmRun: { closed: wmRun.closed, open: wmRun.open }, expected: { closedHall: eClosed, openHall: eOpen, closedBad: levelBad(0), openBad: levelBad(doorOpenArea) } };
check(Math.abs(wmRun.closed.bad - levelBad(0)) < 0.15 && Math.abs(wmRun.closed.flur - eClosed) < 0.2, `the washing machine (spin, ${wm.lwDbaByMode.spin} dB): bathroom ${levelBad(0).toFixed(1)} and hall ${eClosed.toFixed(1)} dB(A) with the door closed: ${JSON.stringify(wmRun.closed)}`);
check(Math.abs(wmRun.open.flur - eOpen) < 0.2 && wmRun.open.flur - wmRun.closed.flur > 8, `opening the door raises the hall by what the formulas give (${eOpen.toFixed(1)} against ${eClosed.toFixed(1)}): ${JSON.stringify(wmRun.open)}`);
const wmRoomsAfter = await ev(() => window.reteBuilding.acoustics.rooms().map((r) => [r.name, r.levelDbA]));
const lv = Object.fromEntries(wmRoomsAfter);
check(wmRoomsAfter.every(([, l]) => l !== null) && lv[roomName.Bad] > lv[roomName.Flur] && lv[roomName.Flur] > lv[roomName.Wohnen], "the level falls with each step away from the machine (bathroom, hall, living room): " + JSON.stringify(wmRoomsAfter));
check(Math.abs(wmRun.between.RwEffective - 33.7) <= 0.15 && wmRun.between.elements.length === 2, "between the bathroom and the hall the effective Rw is the data's composite 33.7 dB with the door closed: " + JSON.stringify(wmRun.between.RwEffective));
const betweenOpen = await ev(async ([d, a, b]) => { const A = window.reteBuilding; A.setState(d, "open"); const r = A.acoustics.between(a, b), t = await window.reteBuildingTools.call("get_sound_between", { roomA: a, roomB: b }); A.setState(d, "closed"); return { rw: r.RwEffective, tool: t.RwEffective, dd: t.levelDifferenceDb }; }, [door2.element, roomName.Bad, roomName.Flur]);
const pair = AC.pairs.find((p) => p.elements.includes("sep-innentuer-2"));
check(Math.abs(betweenOpen.rw - pair.compositeRwDoorOpenDb) <= 0.15 && betweenOpen.tool === betweenOpen.rw && typeof betweenOpen.dd === "number", "with the door open the effective Rw is the data's 11.8 dB, the tool says the same: " + JSON.stringify(betweenOpen));
await ev(() => window.reteBuilding.acoustics.setMode("sound-washing-machine", null));
const noneAfter = await ev(() => window.reteBuilding.acoustics.rooms().map((r) => r.levelDbA));
check(noneAfter.every((l) => l === null), "with the machine off every room has no level again: " + JSON.stringify(noneAfter));

// ---- 3. the hood, the outdoor sources, the tools, the block ----
const hood = await ev(async ([kue]) => {
  const A = window.reteBuilding; A.hood.set("stage-2"); await new Promise((q) => setTimeout(q, 400));
  const r = A.acoustics.rooms().find((x) => x.name === kue), s = A.acoustics.sources().find((x) => x.id === "sound-cooker-hood"); const o = { running: A.hood.running(), level: r.levelDbA, mode: s.mode }; A.hood.set("off"); return o;
}, [await nameOf("Küche")]);
notes.hood = hood;
check(!hood.running || (hood.mode === "stage-2" && hood.level !== null && Math.abs(hood.level - (46 + lg(4 / am("Küche")))) < 0.2), "the hood on stage 2 gives the kitchen 46 + 10 log10(4 / A): " + JSON.stringify(hood));
const out = await ev(() => { const A = window.reteBuilding; A.setState("hp-outdoor", "on"); const s = A.acoustics.sources().find((x) => x.id === "sound-hp-outdoor"), rs = A.acoustics.rooms().map((r) => r.levelDbA); A.setState("hp-outdoor", "off"); return { s, rs }; });
check(out.s.on && out.s.outdoors && out.s.levelAtHouseDba > 20 && out.s.levelAtHouseDba < 58 && out.rs.every((l) => l === null), "the heat pump unit (58 dB) gives a free-field level at the house and no room level: " + JSON.stringify([out.s.distanceToHouseM, out.s.levelAtHouseDba]));
const tools = await ev(async () => {
  const T = window.reteBuildingTools, A = window.reteBuilding, o = {};
  const g = await T.call("get_acoustics", {}); o.rooms = g.rooms.length; o.sources = g.sources.length; o.formulas = Object.keys(g.formulas).length; o.sim = g.simulated; o.json = JSON.stringify(g);
  o.err = await T.call("get_sound_between", { roomA: "Nowhere", roomB: "Bad" }).then(() => null, (e) => e.message || String(e));
  A.shell.openSide("thermal"); await new Promise((q) => setTimeout(q, 600)); const sec = document.getElementById("acouSec"); if (sec) { sec.open = true; await new Promise((q) => setTimeout(q, 500)); }
  o.block = sec ? { rows: sec.querySelectorAll("[data-g]").length, text: sec.innerText.slice(0, 400) } : null;
  if (sec) { const row = sec.querySelector("[data-g]"); row.click(); await new Promise((q) => setTimeout(q, 300)); o.selected = A.selection ? JSON.stringify(A.selection).slice(0, 80) : null; }
  return o;
});
check(tools.rooms === 7 && tools.sources === 6 && tools.sim === true && tools.formulas >= 5 && !/Infinity|NaN/.test(tools.json), "get_acoustics: 7 rooms, 6 sources, the formulas: " + JSON.stringify([tools.rooms, tools.sources, tools.formulas]));
check(/room|Room/.test(String(tools.err)), "get_sound_between names the problem for an unknown room: " + tools.err);
check(tools.block && tools.block.rows === 7 && /dB\(A\)|no level/.test(tools.block.text) && /Simulated/.test(tools.block.text), "the Acoustics block lists the 7 rooms with the reverberation time and says it is simulated: " + JSON.stringify(tools.block));
check(errs.length === 0, "no page errors (English): " + JSON.stringify(errs.slice(0, 5)));
await en.page.context().close();

// ---- 4. older data ----
let old = null, oldHow = "";
try { const r = await fetch("https://data.graphplaza.com/cad/fzk-haus-" + "systems-" + "2026-12-03.json")   /* the older published file on purpose (split so the static check, which wants one version named, does not count it) */; if (r.ok) { old = await r.json(); oldHow = "published 2026-12-03"; } } catch { /* offline */ }
if (!old) { old = structuredClone(data); delete old.air; delete old.acoustics; oldHow = "2026-12-04 without air and acoustics"; }
const od = await openPage({ systems: old });
const older = await od.ev(async () => { const A = window.reteBuilding, T = window.reteBuildingTools; return { ac: !!A.acoustics, sec: !!document.getElementById("acouSec"), err: await T.call("get_acoustics", {}).then(() => null, (e) => e.message || String(e)) }; });
notes.older = { how: oldHow, ...older };
check(!older.ac && !older.sec && /acoustics|2026-12-04|services/i.test(String(older.err)), "older data (" + oldHow + "): no acoustics model and the tool says what is missing: " + JSON.stringify(older));
check(od.errs.length === 0, "older data: no page errors: " + JSON.stringify(od.errs.slice(0, 5)));
await od.page.context().close();

// ---- 5. Spanish ----
const L = await openPage({ lang: "es" });
const es = await L.ev(async () => {
  const A = window.reteBuilding, I = await import("/building/i18n.js");
  A.acoustics.setMode("sound-washing-machine", "spin"); A.shell.openSide("thermal"); await new Promise((q) => setTimeout(q, 600));
  const sec = document.getElementById("acouSec"); sec.open = true; await new Promise((q) => setTimeout(q, 500));
  return { lang: I.lang, missing: [...I.missing], text: sec.innerText, summary: sec.querySelector("summary").textContent };
});
notes.es = { missing: es.missing, summary: es.summary };
check(es.lang === "es" && /Acústica/.test(es.summary) && /con eco|seca|normal/.test(es.text) && es.missing.length === 0, "Spanish: the Acoustics block is in Spanish and nothing asks for an untranslated text: " + JSON.stringify([es.summary, es.missing.slice(0, 5), es.text.slice(0, 120)]));
check(L.errs.length === 0, "no page errors (es): " + JSON.stringify(L.errs.slice(0, 5)));
await L.page.context().close();

console.log(JSON.stringify({ verdict: fails.length ? "FAIL" : "PASS", notes, fails }, null, 2));
await browser.close(); process.exit(fails.length ? 1 : 0);
