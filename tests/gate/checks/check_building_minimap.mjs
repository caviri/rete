// The minimap of the FZK-Haus viewer (docs/building/minimap.js): a small plan in the bottom left corner of the 3D view that shows where you are.
// It sits inside the 3D pane without covering the legend, clock, compass or status bar at 1400, 820 and 390 px; in first person its marker is at the
// walker's position and turns with the heading; the room's name is the walker's room in the page language (English and Spanish); a click in another room
// teleports the walker there, in orbit it moves the orbit target; the storey follows the walker; heading up turns the map; collapse and the Display
// switch hide it; the four-view layout hides it; an idle page renders nothing; nothing is missing in Spanish and no page errors.
// Needs the network for the house (data.graphplaza.com) and the services files: with FZK_SYSTEMS_DIR set the two R2 addresses are answered from that
// directory, as check_building_systems.mjs does.
// Usage: FZK_SYSTEMS_DIR=D:/.../data/cad/systems node check_building_minimap.mjs
import { launchBrowser } from "./_browser.mjs";
import { routeFzkData, FZK_ARGS, SYSTEMS_NAME } from "./_fzk_data.mjs";
import { readFile } from "node:fs/promises";

const PORT = process.env.PGPORT || "8090";
const DIR = process.env.FZK_SYSTEMS_DIR || "";
const NAME = SYSTEMS_NAME;
const fails = [];
const check = (ok, what) => { if (!ok) fails.push(what); };

const ARGS = FZK_ARGS;
async function openPage(browser, query, size) {
  const ctx = await browser.newContext({ viewport: size });
  const page = await ctx.newPage();
  const errs = [];
  page.on("pageerror", (e) => errs.push(String(e).slice(0, 200)));
  page.on("console", (m) => { if (m.type() === "error" && !/Failed to load resource/.test(m.text())) errs.push(m.text().slice(0, 200)); });
  await routeFzkData(page);
  await page.goto(`http://localhost:${PORT}/building.html${query}`, { waitUntil: "load" });
  await page.waitForFunction(() => window.reteBuilding && window.reteBuilding.ready && window.reteBuilding.minimap, null, { timeout: 170000 });
  return { page, errs, ev: (f, a) => page.evaluate(f, a) };
}
// a frame was drawn after now (the walker's moves ask for one)
const nextFrame = (page, n0) => page.waitForFunction((n) => window.reteBuilding.frameCount > n, n0, { timeout: 10000 });
const rectsOverlap = (a, b) => a && b && a[0] < b[2] && b[0] < a[2] && a[1] < b[3] && b[1] < a[3];

const main = async () => {
  const browser = await launchBrowser({ args: ARGS });
  const { page, errs, ev } = await openPage(browser, "", { width: 1400, height: 820 });
  const rects = () => ev(() => {
    const g = (id) => { const e = document.getElementById(id); if (!e) return null; const cs = getComputedStyle(e); if (cs.display === "none" || cs.visibility === "hidden") return null; const b = e.getBoundingClientRect(); return b.width ? [b.left, b.top, b.right, b.bottom] : null; };
    return { mm: g("minimap"), legend: g("legend"), clock: g("clock"), compass: g("compass"), status: g("statusbar"), stage: g("stage") };
  });
  const inside = (a, s) => a && s && a[0] >= s[0] - 0.5 && a[1] >= s[1] - 0.5 && a[2] <= s[2] + 0.5 && a[3] <= s[3] + 0.5;
  const clear = (r) => ["legend", "clock", "compass", "status"].filter((k) => rectsOverlap(r.mm, r[k]));

  // ---- placement at three widths
  await ev(() => window.reteBuilding.scenery && window.reteBuilding.scenery.set({ animate: false }));
  await page.waitForTimeout(600);
  const api = await ev(() => { const m = window.reteBuilding.minimap; return { keys: ["show", "visible", "collapse", "setHeadingUp", "setStorey", "toPoint", "info"].filter((k) => typeof m[k] !== "function"), info: m.info(), dpr: devicePixelRatio }; });
  check(api.keys.length === 0, "app.minimap has the API: missing " + api.keys.join());
  let r = await rects();
  check(r.mm && inside(r.mm, r.stage) && r.mm[0] - r.stage[0] < 30 && r.stage[3] - r.mm[3] < 30, "1400: the minimap sits in the bottom left of the 3D view: " + JSON.stringify([r.mm, r.stage]));
  check(r.legend && clear(r).length === 0 && r.legend[3] <= r.mm[1] + 0.5, "1400: the legend sits above the minimap and nothing overlaps: " + JSON.stringify(clear(r)) + JSON.stringify([r.legend, r.mm]));
  const w820 = []; const w390 = [];
  await page.setViewportSize({ width: 820, height: 700 }); await page.waitForFunction(() => window.reteBuilding.minimap.canvas.clientWidth === 140, null, { timeout: 15000 }).catch(() => {}); await page.waitForTimeout(300);
  r = await rects(); w820.push(clear(r).join()); check(r.mm && inside(r.mm, r.stage) && clear(r).length === 0, "820: inside the view, no overlap: " + JSON.stringify(r) );
  const sz820 = r.mm ? r.mm[2] - r.mm[0] : 0;
  check(sz820 > 100 && sz820 < 170, "820: the minimap is the narrow size (" + sz820 + " px)");
  await page.setViewportSize({ width: 390, height: 780 }); await page.waitForTimeout(700);
  for (const c of [false, true]) {
    await ev((v) => window.reteBuilding.minimap.collapse(v), c); await page.waitForTimeout(300);
    r = await rects(); w390.push(clear(r).join());
    check(r.mm && inside(r.mm, r.stage) && clear(r).length === 0, `390 (${c ? "collapsed" : "open"}): inside the view, no overlap: ` + JSON.stringify(r));
  }
  await page.setViewportSize({ width: 1400, height: 820 }); await page.waitForTimeout(700);
  await ev(() => window.reteBuilding.minimap.collapse(false));

  // ---- first person: the marker is at the walker, moves with it, the cone turns with the yaw, the room is the walker's room
  const fp = await ev(async () => {
    const a = window.reteBuilding; await a.walk.enter({ x: 2.0, y: 2.0, yaw: -0.8, storey: 0 }); return a.frameCount;
  });
  await page.waitForTimeout(2500); await ev(() => window.reteBuilding.walk.freeMouse());   // a captured pointer cannot reach the map: X or Esc frees it
  const probe = () => ev(() => {
    const a = window.reteBuilding, m = a.minimap, w = a.walk.info(), i = m.info(), p = m.toPoint(w.x, w.y), c = m.canvas, d = c.width / c.clientWidth;
    const px = c.getContext("2d").getImageData(Math.round(p.x * d), Math.round(p.y * d), 1, 1).data;
    return { w, i, p, px: [...px], d, shown: w.roomId ? a.i18n.dl("rooms", w.roomId, w.room) : null };   // the walker's room by its model name, the minimap's by the name in the page language
  });
  let s = await probe();
  check(s.i.mode === "walk" && s.i.marker && Math.hypot(s.i.marker.x - s.p.x, s.i.marker.y - s.p.y) < 0.6, "first person: the marker is at toPoint(walker): " + JSON.stringify([s.i.marker, s.p]));
  check(s.px[3] > 200 && s.px[2] > 150 && s.px[0] < 140, "first person: the canvas has the marker's colour at the walker: " + s.px.join());
  check(s.i.room && s.i.room === s.shown && s.i.roomId === s.w.roomId, "first person: the room is the walker's room: " + s.i.room + " / " + s.shown + " (model name " + s.w.room + ")");
  const before = s;
  await ev(() => { const a = window.reteBuilding, w = a.walk.info(); a.walk.teleport(w.x + 1.2, w.y + 0.4, { yaw: w.yaw + 1.1 }); });
  await nextFrame(page, fp); await page.waitForTimeout(500);
  s = await probe();
  check(Math.hypot(s.i.marker.x - before.i.marker.x, s.i.marker.y - before.i.marker.y) > 3 && Math.hypot(s.i.marker.x - s.p.x, s.i.marker.y - s.p.y) < 0.6, "first person: the marker moves when the walker steps: " + JSON.stringify([before.i.marker, s.i.marker]));
  check(Math.abs(((s.i.coneDeg - before.i.coneDeg + 540) % 360) - 180) > 40 && s.i.compass !== before.i.compass || Math.abs(s.i.headingDeg - before.i.headingDeg) > 30, "the cone and the heading turn with the yaw: " + before.i.coneDeg + " -> " + s.i.coneDeg + " (" + before.i.compass + " -> " + s.i.compass + ")");
  const txt = await ev(() => new Promise((res) => setTimeout(() => res(document.querySelector("#minimap [aria-live]").textContent), 1300)));
  check(/facing/.test(txt) && s.i.room && txt.includes(s.i.room), "the text alternative names the room and the heading: " + txt);

  // ---- heading up: the map rotates with the heading, the cone points up
  const hu = await ev(async () => {
    const a = window.reteBuilding, m = a.minimap; a.walk.teleport(2, 2, { yaw: -0.2 }); await new Promise((r) => setTimeout(r, 400)); m.redraw(); const north = m.info();
    m.setHeadingUp(true); await new Promise((r) => setTimeout(r, 300)); const up = m.info(); m.setHeadingUp(false); const back = m.info(); return { north, up, back };
  });
  const hd = hu.up.headingDeg > 180 ? 360 - hu.up.headingDeg : hu.up.headingDeg;
  check(hu.north.mapRotationDeg === 0 && Math.abs(Math.abs(hu.up.mapRotationDeg) - hd) < 1.5 && hd > 5 && Math.abs(hu.up.coneDeg) < 1 || Math.abs(hu.up.coneDeg - 360) < 1, "heading up: the map turns by the heading and the cone points up: " + JSON.stringify([hu.north.mapRotationDeg, hu.up.mapRotationDeg, hu.up.headingDeg, hu.up.coneDeg]));
  check(hu.back.mapRotationDeg === 0 && hu.back.headingUp === false, "north up again: the map is not rotated");

  // ---- a click in another room teleports the walker there (a point away from the room names)
  const target = await ev(() => {
    const a = window.reteBuilding, m = a.minimap, cur = m.info().roomId, labels = m.labels();
    for (const r of a.systems.rooms.filter((q) => q.storey === 0 && q.guid !== cur)) {
      const xs = r.polygon.map((p) => p[0]), ys = r.polygon.map((p) => p[1]);
      for (let k = 0; k < 60; k++) {
        const x = Math.min(...xs) + (Math.max(...xs) - Math.min(...xs)) * (0.2 + 0.6 * ((k * 0.618) % 1)), y = Math.min(...ys) + (Math.max(...ys) - Math.min(...ys)) * (0.2 + 0.6 * ((k * 0.377) % 1));
        const q = m.toPoint(x, y);
        if (q.x > 6 && q.x < 174 && q.y > 6 && q.y < 130 && !labels.some((l) => q.x > l.x - 3 && q.x < l.x + l.w + 3 && q.y > l.y - 3 && q.y < l.y + l.h + 3)) return { guid: r.guid, label: r.label, x, y, q, canvas: (() => { const b = m.canvas.getBoundingClientRect(); return { x: b.left, y: b.top }; })() };
      }
    }
    return null;
  });
  check(!!target, "found a point in another room to click");
  const yawBefore = await ev(() => window.reteBuilding.walk.info().yaw);
  if (target) {
    const n0 = await ev(() => window.reteBuilding.frameCount);
    await page.mouse.click(target.canvas.x + target.q.x, target.canvas.y + target.q.y);
    await nextFrame(page, n0); await page.waitForTimeout(500);
    const after = await ev(() => { const w = window.reteBuilding.walk.info(); return { roomId: w.roomId, room: w.room, yaw: w.yaw, i: window.reteBuilding.minimap.info() }; });
    check(after.roomId === target.guid, "clicking in " + target.label + " teleports the walker into it: now in " + after.room);
    check(Math.abs(after.yaw - yawBefore) < 1e-6, "the heading is kept by the teleport");
    check(after.i.roomId === target.guid, "the minimap names the new room");
  }

  // ---- the storey follows the walker
  const up = await ev(async () => {
    const a = window.reteBuilding, until = async (f) => { for (let k = 0; k < 100 && !f(); k++) await new Promise((r) => setTimeout(r, 100)); };   // up to 10 s: a slow runner draws late
    a.walk.teleport(5.9, 5, { storey: 1 }); a.requestRender(); await until(() => a.minimap.info().storey === 1); const i = a.minimap.info();
    a.walk.teleport(2, 2, { storey: 0 }); a.requestRender(); await until(() => a.minimap.info().storey === 0);
    return [i.storey, i.room, a.minimap.info().storey];
  });
  check(up[0] === 1 && up[2] === 0 && up[1], "the storey follows the walker (up, then down): " + JSON.stringify(up));

  // ---- orbit: the camera's ground position, a click moves the orbit target
  await ev(async () => { await window.reteBuilding.walk.leave(); });
  await page.waitForTimeout(1800);
  const ob = await ev(() => { const a = window.reteBuilding, i = a.minimap.info(), c = a.camera.position; return { mode: i.mode, x: i.x, y: i.y, cam: [c.x, c.y], edge: i.edge, txt: i.text }; });
  check(ob.mode === "orbit" && Math.abs(ob.x - ob.cam[0]) < 0.02 && Math.abs(ob.y - ob.cam[1]) < 0.02, "orbit: the marker is the camera's ground position: " + JSON.stringify(ob));
  await ev(() => window.reteBuilding.minimap.setZoom("plot")); await page.waitForTimeout(200);
  const oc = await ev(() => { const a = window.reteBuilding, m = a.minimap, p = m.toPoint(14, 3), b = m.canvas.getBoundingClientRect(), T = a.controls.target; return { px: b.left + p.x, py: b.top + p.y, t0: [T.x, T.y], cam0: a.camera.position.toArray() }; });
  const n1 = await ev(() => window.reteBuilding.frameCount);
  await page.mouse.click(oc.px, oc.py); await nextFrame(page, n1); await page.waitForTimeout(2300);
  const oa = await ev(() => { const a = window.reteBuilding, T = a.controls.target, c = a.camera.position; return { t: [T.x, T.y], cam: c.toArray() }; });
  check(Math.hypot(oa.t[0] - 14, oa.t[1] - 3) < 0.5, "orbit: a click moves the orbit target there: " + JSON.stringify(oa.t) + " wanted [14, 3]");
  const d0 = Math.hypot(oc.cam0[0] - oc.t0[0], oc.cam0[1] - oc.t0[1]), d1 = Math.hypot(oa.cam[0] - oa.t[0], oa.cam[1] - oa.t[1]);
  check(Math.abs(d0 - d1) < 0.3, "orbit: the viewing direction and distance are kept: " + d0.toFixed(2) + " -> " + d1.toFixed(2));
  await ev(() => window.reteBuilding.minimap.setZoom("house"));
  // a click on a room's name selects the room
  const nm = await ev(() => { const a = window.reteBuilding, m = a.minimap; m.setStorey(0); m.redraw(); const l = m.labels()[0], b = m.canvas.getBoundingClientRect(); return l ? { guid: l.guid, x: b.left + l.x + l.w / 2, y: b.top + l.y + l.h / 2 } : null; });
  if (nm) { await ev(() => { window.__sel = null; window.reteBuilding.on("select", (e) => { window.__sel = e; }); }); await page.mouse.click(nm.x, nm.y); await page.waitForTimeout(300); check(await ev(() => window.__sel && window.__sel.kind === "room"), "a click on a room name selects the room"); await ev(() => window.reteBuilding.clearSelection()); }
  else fails.push("no room name was drawn in the house zoom");

  // ---- fly: outside the house the marker is at the edge with a distance
  const fl = await ev(async () => { const a = window.reteBuilding; await a.loadFly(); a.fly.enter({ position: [-6, -4, 2], yaw: -0.5, pitch: 0 }); await new Promise((r) => setTimeout(r, 1200)); const i = a.minimap.info(); a.fly.leave(); return i; });
  check(fl.mode === "fly" && fl.edge === true && fl.room === null && /outside/.test(fl.text), "fly outside: the marker is drawn at the edge, no room: " + JSON.stringify([fl.mode, fl.edge, fl.text]));
  await page.waitForTimeout(1000);

  // ---- collapse, the Display switch, the four views
  const cl = await ev(async () => {
    const a = window.reteBuilding, m = a.minimap, root = m.root, o = {};
    m.collapse(true); await new Promise((r) => setTimeout(r, 100)); o.col = m.info().collapsed && root.classList.contains("col") && m.canvas.getBoundingClientRect().width === 0 && root.getBoundingClientRect().width < 60;
    m.collapse(false); o.open = !m.info().collapsed && m.canvas.getBoundingClientRect().width > 100;
    m.show(false); o.off = m.visible() === false && getComputedStyle(root).display === "none" && !document.body.classList.contains("mm-on");
    m.show(true); o.on = m.visible() === true && getComputedStyle(root).display !== "none";
    return o;
  });
  check(cl.col && cl.open, "collapse leaves a small button, opening restores the map: " + JSON.stringify(cl));
  check(cl.off && cl.on, "show(false) hides it and show(true) brings it back: " + JSON.stringify(cl));
  await ev(() => window.reteBuilding.shell.openSide("display")); await page.waitForTimeout(400);
  const box = await page.$('#displayBody input[data-d="minimap"]');
  check(!!box, "the Display panel has a Minimap switch");
  if (box) {
    const c0 = await box.isChecked(); await box.click(); await page.waitForTimeout(300);
    const hidden = await ev(() => !window.reteBuilding.minimap.visible());
    await box.click(); await page.waitForTimeout(300);
    const shown = await ev(() => window.reteBuilding.minimap.visible());
    check(c0 && hidden && shown, "the Display switch hides and shows the minimap: " + JSON.stringify([c0, hidden, shown]));
  }
  const quad = await ev(async () => {
    const a = window.reteBuilding; a.viewport.setLayout("quad"); await new Promise((r) => setTimeout(r, 300)); const m = a.minimap, hid = !m.visible() && getComputedStyle(m.root).display === "none";
    a.viewport.setLayout("single"); await new Promise((r) => setTimeout(r, 300)); return [hid, m.visible() && getComputedStyle(m.root).display !== "none"];
  });
  check(quad[0] && quad[1], "hidden in the four-view layout, back in the single view: " + JSON.stringify(quad));

  // ---- idle: nothing renders with the minimap on screen, and the map's own changes ask for no frame
  await ev(() => window.reteBuilding.scenery.set({ animate: false }));
  // still first: the frame counter has not moved for a second (what is still drawing from the steps before must end)
  await ev(async () => { const a = window.reteBuilding; let last = a.frameCount, quiet = 0; for (let k = 0; k < 150 && quiet < 10; k++) { await new Promise((r) => setTimeout(r, 100)); if (a.frameCount === last) quiet++; else { quiet = 0; last = a.frameCount; } } });
  const f0 = await ev(() => window.reteBuilding.frameCount);
  await ev(() => { const m = window.reteBuilding.minimap; m.setHeadingUp(true); m.setHeadingUp(false); m.setZoom("plot"); m.setZoom("house"); m.setStorey(1); m.setStorey(0); m.redraw(); });
  await page.waitForTimeout(1500);
  check(await ev(() => window.reteBuilding.frameCount) === f0 && await ev(() => window.reteBuilding.minimap.visible()), "an idle page renders nothing with the minimap visible, and the map's own changes ask for no frame");
  check(errs.length === 0, "no page errors: " + errs.join(" | "));

  // ---- Spanish: the room, the storey and the compass word in the page language; nothing of the minimap is missing
  const es = await openPage(browser, "?lang=es", { width: 1400, height: 820 });
  const esr = await es.ev(async () => {
    const a = window.reteBuilding, I = await import("/building/i18n.js"), src = await (await fetch("/building/minimap.js")).text();
    await a.walk.enter({ x: 2.0, y: 2.0, yaw: -0.8, storey: 0 }); await new Promise((r) => setTimeout(r, 2500));
    const w = a.walk.info(), i = a.minimap.info(), want = a.systems.i18n.rooms[w.roomId].es;
    return { room: i.room, want, de: w.room, compass: i.compass, text: document.querySelector("#minimap [aria-live]").textContent, missing: [...I.missing].filter((k) => src.includes(k)), title: a.minimap.root.getAttribute("aria-label") };
  });
  check(esr.room === esr.want && esr.room !== esr.de, "Spanish: the room is named in the page language: " + esr.room + " / " + esr.want);
  check(!["north", "north-east", "east", "south-east", "south", "south-west", "west", "north-west"].includes(esr.compass), "Spanish: the compass word is translated: " + esr.compass);
  check(esr.missing.length === 0 && esr.title === "Minimapa", "Spanish: no text of the minimap is missing: " + esr.missing.join("|") + " / " + esr.title);
  check(/Estás/.test(esr.text), "Spanish: the text alternative is in Spanish: " + esr.text);
  check(es.errs.length === 0, "no page errors (Spanish): " + es.errs.join(" | "));

  const pass = fails.length === 0;
  console.log(JSON.stringify({ verdict: pass ? "PASS" : "FAIL", fails, overlaps: { w820, w390 }, spanish: { room: esr.room, compass: esr.compass } }, null, 2));
  await browser.close();
  process.exit(pass ? 0 : 1);
};
main().catch((e) => { console.log(JSON.stringify({ verdict: "FAIL", fails: [...fails, "crashed: " + String(e && e.stack || e).slice(0, 400)] }, null, 2)); process.exit(1); });
