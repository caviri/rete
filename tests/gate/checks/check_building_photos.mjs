// Pictures of the FZK-Haus view and the drawing editor (docs/building/photos-boot.js, photos.js, annotate.js).
// A picture taken in orbit is a PNG the size of the 3D pane's pixels, not blank (sky and the house are in it) and equal to the canvas, so none of the page's HTML is in it;
// the renderer's size, pixel ratio, clear colour, layout and held item are as before and the idle page renders nothing after a capture; 2x doubles the size, 1:1 is square;
// the metadata has the simulation time, the room, what is at the centre and the pose; "Go back to this view" restores the camera (1 cm, 0.5 degrees) and the date and time;
// the gallery lists the picture, keeps it across a reload (IndexedDB), renames, deletes with undo; the editor draws an arrow, a rectangle, text and a freehand stroke with the pointer
// (four objects, undo and redo, move, resize), keeps the page's own shortcuts out while it is open, exports the picture at full size with the drawing only where it is, and the
// drawing survives save and reload; "Draw on the view" opens the editor on a fresh capture; in first person the camera instrument takes a picture on use and the held item is not in
// it unless asked for; four views as one image; Spanish and German; the camera button does not overlap anything at 1400, 820 and 390 px; nothing is loaded or stored before first use.
// Needs the network for the house (data.graphplaza.com); FZK_SYSTEMS_DIR answers the services file as the other building checks do.
// Usage: FZK_SYSTEMS_DIR=D:/.../data/cad/systems PGPORT=8090 node check_building_photos.mjs
import { launchBrowser } from "./_browser.mjs";
import { routeFzkData, FZK_ARGS } from "./_fzk_data.mjs";
import { readFile, readdir } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";

const PORT = process.env.PGPORT || "8090";
const fails = [], notes = {};
const check = (ok, what) => { if (!ok) fails.push(what); if (process.env.PH_TRACE) console.error((ok ? "ok   " : "FAIL ") + what.slice(0, 160)); };

async function openPage(browser, query, size) {
  const ctx = await browser.newContext({ viewport: size });
  const page = await ctx.newPage();
  const errs = [], reqs = [];
  page.on("pageerror", (e) => errs.push(String(e).slice(0, 220)));
  page.on("console", (m) => { if (m.type() === "error" && !/Failed to load resource/.test(m.text())) errs.push(m.text().slice(0, 220)); });
  page.on("request", (r) => reqs.push(r.url()));
  await routeFzkData(page);
  await page.goto(`http://localhost:${PORT}/building.html${query}`, { waitUntil: "load" });
  await page.waitForFunction(() => window.reteBuilding && window.reteBuilding.ready && window.reteBuilding.photos, null, { timeout: 170000 });
  return { ctx, page, errs, reqs, ev: (f, a) => page.evaluate(f, a) };
}
// image helpers inside the page: decode a blob, read the canvas, compare
const HELPERS = () => {
  window.__ph = {
    async px(blob) { const b = await createImageBitmap(blob); const c = new OffscreenCanvas(b.width, b.height); const g = c.getContext("2d"); g.drawImage(b, 0, 0); return { w: b.width, h: b.height, d: g.getImageData(0, 0, b.width, b.height).data }; },
    canvasPx() { const cv = window.reteBuilding.renderer.domElement, c = new OffscreenCanvas(cv.width, cv.height), g = c.getContext("2d"); g.drawImage(cv, 0, 0); return { w: cv.width, h: cv.height, d: g.getImageData(0, 0, cv.width, cv.height).data }; },
    stats(p) {
      let n = 0, s = 0, s2 = 0, sky = 0, roof = 0; const { d, w, h } = p;
      for (let y = 0; y < h; y += 3) for (let x = 0; x < w; x += 3) { const i = (y * w + x) * 4, r = d[i], g = d[i + 1], b = d[i + 2], l = 0.3 * r + 0.59 * g + 0.11 * b; n++; s += l; s2 += l * l; if (b > r + 25 && b > g + 5) sky++; if (r > g + 45 && r > b + 55) roof++; }
      const m = s / n; return { variance: s2 / n - m * m, sky: sky / n, roof: roof / n };
    },
    // mean absolute difference (0..255) over a rectangle (fractions) of two equally sized pixel sets
    diff(a, b, r = [0, 0, 1, 1]) {
      if (a.w !== b.w || a.h !== b.h) return 999;
      let n = 0, s = 0; const x0 = Math.floor(r[0] * a.w), y0 = Math.floor(r[1] * a.h), x1 = Math.floor(r[2] * a.w), y1 = Math.floor(r[3] * a.h);
      for (let y = y0; y < y1; y += 2) for (let x = x0; x < x1; x += 2) { const i = (y * a.w + x) * 4; s += Math.abs(a.d[i] - b.d[i]) + Math.abs(a.d[i + 1] - b.d[i + 1]) + Math.abs(a.d[i + 2] - b.d[i + 2]); n += 3; }
      return s / Math.max(1, n);
    },
    rend() { const a = window.reteBuilding, R = a.renderer, s = R.getSize({ set(x, y) { this.x = x; this.y = y; return this; } }), c = R.getClearColor(new a.scene.fog.color.constructor()); return { pr: R.getPixelRatio(), w: s.x, h: s.y, cw: R.domElement.width, ch: R.domElement.height, clear: [c.r, c.g, c.b, R.getClearAlpha()], layout: a.viewport.getLayout(), held: a.tools && a.tools.state ? a.tools.state().enabled : null }; },
  };
};
const rectsOverlap = (a, b) => a && b && a[0] < b[2] - 0.5 && b[0] < a[2] - 0.5 && a[1] < b[3] - 0.5 && b[1] < a[3] - 0.5;
const near = (a, b, e) => a.length === b.length && a.every((v, i) => Math.abs(v - b[i]) <= e);

const main = async () => {
  const t0 = Date.now();
  const browser = await launchBrowser({ args: FZK_ARGS });
  const A = await openPage(browser, "", { width: 1400, height: 820 });
  const { page, ev } = A;
  await ev(HELPERS);
  await ev(() => window.reteBuilding.scenery && window.reteBuilding.scenery.set && window.reteBuilding.scenery.set({ animate: false }));

  // ---- nothing is loaded or stored before first use
  check(!A.reqs.some((u) => /\/building\/(photos|annotate)\.js/.test(u)), "photos.js and annotate.js are not requested at load");
  const dbs0 = await ev(async () => (indexedDB.databases ? (await indexedDB.databases()).map((d) => d.name) : []));
  check(!dbs0.includes("reteBuilding.photos"), "IndexedDB is not opened before first use: " + dbs0.join());
  const ui0 = await ev(() => { const a = window.reteBuilding, b = document.getElementById("photoBtn"); const keys = (a.commands.list() || []).filter((c) => /^photo\./.test(c.id)).map((c) => c.id + ":" + c.keys); return { stub: a.photos.stub, btn: !!b, keys, term: !!(a.terminal && a.terminal.helpEntries("photo").find((x) => x.name === "photo")) }; });
  check(ui0.stub === true && ui0.btn, "the camera button exists at once and app.photos is a stand-in: " + JSON.stringify(ui0));
  check(ui0.keys.includes("photo.take:P") && ui0.keys.includes("photo.draw:Shift+P") && ui0.keys.some((k) => k.startsWith("photo.gallery")), "the commands are registered: " + ui0.keys.join());
  check(ui0.term, "the terminal knows photo");

  // ---- the camera button does not overlap anything (1400, 820, 390)
  const overlap = async () => ev(() => {
    const g = (id) => { const e = document.querySelector(id); if (!e) return null; const cs = getComputedStyle(e); if (cs.display === "none" || cs.visibility === "hidden") return null; const b = e.getBoundingClientRect(); return b.width ? [b.left, b.top, b.right, b.bottom] : null; };
    return { btn: g("#photoBtn"), others: Object.fromEntries(["#clock", "#compass", "#minimap", "#legend", "#hud", "#sectionPop"].map((s) => [s, g(s)])), stage: g("#stage") };
  });
  const inStage = (r) => r.btn[0] >= r.stage[0] && r.btn[2] <= r.stage[2] && r.btn[1] >= r.stage[1] && r.btn[3] <= r.stage[3];
  for (const [w, h] of [[1400, 820], [820, 700], [390, 780]]) {
    await page.setViewportSize({ width: w, height: h }); await page.waitForTimeout(600);
    const r = await overlap(); const bad = Object.entries(r.others).filter(([, v]) => rectsOverlap(r.btn, v)).map(([k]) => k);
    check(r.btn && inStage(r) && bad.length === 0, `${w}: the camera button is inside the view and overlaps nothing: ${JSON.stringify(r.btn)} ${bad.join()}`);
  }
  await page.setViewportSize({ width: 1400, height: 820 }); await page.waitForTimeout(600);

  // ---- a picture in orbit: a camera at the garden gate looking at the house, with sky
  await ev(() => {
    const a = window.reteBuilding; a.sun.set({ date: "2025-06-21", time: 15 });
    a.camera.position.set(-14, -13, 3.6); a.controls.target.set(6, 5, 3.4); a.camera.lookAt(a.controls.target); a.controls.update(); a.renderNow();
  });
  await page.waitForTimeout(400);
  const r0 = await ev(() => window.__ph.rend());
  const take1 = await ev(async () => {
    const a = window.reteBuilding, p = await a.photos.take({ name: "Gate" }), g = await a.photos.get(p.id), px = await window.__ph.px(g.blob), cv = window.__ph.canvasPx();
    return { id: p.id, meta: p.meta, w: p.width, h: p.height, type: g.blob.type, px: { w: px.w, h: px.h }, st: window.__ph.stats(px), same: window.__ph.diff(px, cv), cam: a.camera.position.toArray(), t: a.sun.get() };
  });
  const r1 = await ev(() => window.__ph.rend());
  check(take1.type === "image/png" && take1.w === r0.cw && take1.h === r0.ch, `the PNG has the 3D pane's pixels: ${take1.w}x${take1.h} vs the canvas ${r0.cw}x${r0.ch}`);
  check(take1.st.variance > 400 && take1.st.sky > 0.008 && take1.st.roof > 0.003, "the picture is not blank: sky and the red roof are in it: " + JSON.stringify(take1.st));
  check(take1.same < 1.5, "the picture is the canvas as drawn (none of the page's HTML in it): mean difference " + take1.same.toFixed(2));
  check(JSON.stringify(r0) === JSON.stringify(r1), "the renderer's size, pixel ratio, clear colour, layout and held item are as before: " + JSON.stringify(r0) + " / " + JSON.stringify(r1));
  const f0 = await ev(() => window.reteBuilding.frameCount); await page.waitForTimeout(1200);
  check((await ev(() => window.reteBuilding.frameCount)) === f0, "the idle page renders nothing after a capture");
  const m = take1.meta;
  check(m.sim && m.sim.date === "2025-06-21" && Math.abs(m.sim.time - 15) < 0.01 && /^15:00/.test(m.sim.timeStr), "the metadata has the simulation's date and time: " + JSON.stringify(m.sim));
  check(m.real && !Number.isNaN(Date.parse(m.real)) && m.pose && m.pose.mode === "orbit" && near(m.pose.position, take1.cam.map((v) => +v.toFixed(4)), 0.001) && m.pose.target && m.pose.fov === 45, "the metadata has the real time and the pose: " + JSON.stringify(m.pose));
  check("roomName" in m && m.target && m.target.id && m.target.name && m.weather && m.weather.source && m.data && m.data.systems, "the metadata has what is at the centre, the weather and the data files: " + JSON.stringify({ t: m.target, w: m.weather && m.weather.source, d: m.data }));
  notes.looksAt = m.target && m.target.name;

  // ---- sizes and framing
  const sz = await ev(async () => {
    const a = window.reteBuilding, r2 = await a.photos.take({ size: 2, name: "Two" }), sq = await a.photos.take({ ratio: "1:1", name: "Square" }), w = await a.photos.take({ ratio: "16:9", name: "Wide" }), c = await a.photos.take({ ratio: "4:3", caption: true, name: "Four" });
    return { two: [r2.width, r2.height], sq: [sq.width, sq.height], wide: [w.width, w.height], four: [c.width, c.height], rend: window.__ph.rend() };
  });
  check(sz.two[0] === 2 * r0.cw && sz.two[1] === 2 * r0.ch, `2x doubles both sizes: ${sz.two} vs ${r0.cw}x${r0.ch}`);
  check(sz.sq[0] === sz.sq[1] && sz.sq[0] === Math.min(r0.cw, r0.ch), "1:1 is square (a crop, not a stretch): " + sz.sq);
  check(Math.abs(sz.wide[0] / sz.wide[1] - 16 / 9) < 0.01 && sz.wide[0] === r0.cw, "16:9 keeps the width and crops the height: " + sz.wide);
  check(Math.abs(sz.four[0] / sz.four[1] - 4 / 3) < 0.01, "4:3 crops to 4:3: " + sz.four);
  check(JSON.stringify(sz.rend) === JSON.stringify(r0), "after 2x and the crops the renderer is as it was: " + JSON.stringify(sz.rend));

  // ---- going back to a view and the date and time
  const back = await ev(async () => {
    const a = window.reteBuilding, l = await a.photos.list(), gate = l.find((x) => x.name === "Gate");
    a.sun.set({ date: "2025-12-24", time: 8 }); a.camera.position.set(25, 20, 9); a.controls.target.set(2, 2, 1); a.camera.lookAt(a.controls.target); a.controls.update(); a.renderNow();
    await a.photos.restoreView(gate.id);
    const p = gate.meta.pose, c = a.camera, qs = new c.quaternion.constructor(...p.quaternion), t = a.sun.get();
    return { d: c.position.distanceTo(new c.position.constructor(...p.position)), ang: 2 * Math.acos(Math.min(1, Math.abs(c.quaternion.dot(qs)))) * 180 / Math.PI, date: t.date, time: t.time, fov: c.fov };
  });
  check(back.d < 0.01 && back.ang < 0.5, `"Go back to this view" restores the camera within 1 cm and 0.5 degrees: ${back.d.toFixed(4)} m, ${back.ang.toFixed(3)} deg`);
  check(back.date === "2025-06-21" && Math.abs(back.time - 15) < 0.01, "and the date and time: " + back.date + " " + back.time);

  // ---- the gallery: lists, renames, deletes with undo; the pictures survive a reload
  await ev(() => window.reteBuilding.photos.gallery(true));
  await page.waitForSelector("#photoGallery .ph-item", { timeout: 10000 });
  const gal = await ev(() => ({ n: document.querySelectorAll("#photoGallery .ph-item").length, names: [...document.querySelectorAll("#photoGallery .ph-n")].map((e) => e.textContent), note: document.querySelector("#photoGallery .ph-note").textContent, head: document.querySelector("#photoGallery .ph-h b").textContent }));
  check(gal.n === 5 && gal.names[gal.names.length - 1] === "Gate" && /Nothing is uploaded/.test(gal.note), "the gallery lists the five pictures, newest first, and says nothing is uploaded: " + JSON.stringify(gal));
  await page.waitForFunction(() => [...document.querySelectorAll("#photoGallery .ph-item img")].every((i) => i.src.startsWith("blob:")), null, { timeout: 8000 }).catch(() => {});
  await page.click("#photoGallery .ph-item:last-child .ph-n"); await page.keyboard.press("Control+a"); await page.keyboard.type("Garden gate"); await page.keyboard.press("Enter");
  await page.waitForFunction(() => [...document.querySelectorAll("#photoGallery .ph-n")].some((e) => e.textContent === "Garden gate"), null, { timeout: 5000 }).catch(() => {});
  check((await ev(async () => (await window.reteBuilding.photos.list()).some((x) => x.name === "Garden gate"))), "rename in the gallery keeps the new name");
  await page.click("#photoGallery .ph-item:first-child [data-a=one-del]");
  await page.waitForFunction(() => document.querySelectorAll("#photoGallery .ph-item").length === 4 && !document.querySelector("#photoGallery .ph-undo").hidden, null, { timeout: 5000 }).catch(() => {});
  const del = await ev(async () => ({ n: document.querySelectorAll("#photoGallery .ph-item").length, count: (await window.reteBuilding.photos.stats()).count }));
  check(del.n === 4 && del.count === 4, "delete removes the picture: " + JSON.stringify(del));
  await page.click("#photoGallery [data-a=undo]");
  await page.waitForFunction(() => document.querySelectorAll("#photoGallery .ph-item").length === 5, null, { timeout: 5000 }).catch(() => {});
  const und = await ev(async () => { const l = await window.reteBuilding.photos.list(), g = await window.reteBuilding.photos.get(l[0].id); return { n: l.length, blob: g.blob && g.blob.size > 1000 }; });
  check(und.n === 5 && und.blob, "undo brings the picture back with its image: " + JSON.stringify(und));
  const ids0 = await ev(async () => (await window.reteBuilding.photos.list()).map((x) => x.id).join());

  // ---- the editor: four objects drawn with the pointer
  const gateId = await ev(async () => (await window.reteBuilding.photos.list()).find((x) => x.name === "Garden gate").id);
  await ev(async (id) => { await window.reteBuilding.photos.open(id); }, gateId);
  await page.waitForFunction(() => { const e = window.reteBuilding.photos.editor; return e && e.canvas.width > 10 && e.zoom() > 0; }, null, { timeout: 8000 });
  const drag = async (tool, a, b, steps = 8) => {
    await ev((tl) => window.reteBuilding.photos.editor.tool(tl), tool);
    const [ax, ay, bx, by] = await ev(([p, q]) => { const e = window.reteBuilding.photos.editor, [W, H] = e.size(), s = e.toClient(p[0] * W, p[1] * H), u = e.toClient(q[0] * W, q[1] * H); return [...s, ...u]; }, [a, b]);
    await page.mouse.move(ax, ay); await page.mouse.down(); await page.mouse.move((ax + bx) / 2, (ay + by) / 2 + 6, { steps }); await page.mouse.move(bx, by, { steps }); await page.mouse.up();
  };
  const photosBefore = await ev(async () => (await window.reteBuilding.photos.list()).length);
  await drag("arrow", [0.15, 0.25], [0.4, 0.45]);
  await drag("rect", [0.55, 0.3], [0.75, 0.5]);
  await ev(() => window.reteBuilding.photos.editor.tool("text"));
  const tp = await ev(() => { const e = window.reteBuilding.photos.editor, [W, H] = e.size(); return e.toClient(W * 0.1, H * 0.1); });
  await page.mouse.click(tp[0], tp[1]); await page.waitForSelector(".an-ta", { timeout: 3000 });
  await page.keyboard.type("Front door"); await page.keyboard.press("Control+Enter");
  await drag("pen", [0.2, 0.7], [0.6, 0.72], 14);
  const mdl = await ev(() => { const e = window.reteBuilding.photos.editor; return { objs: e.objects(), size: e.size() }; });
  const [W, H] = mdl.size, byT = Object.fromEntries(mdl.objs.map((o) => [o.t, o]));
  check(mdl.objs.length === 4 && ["arrow", "rect", "text", "pen"].every((k) => byT[k]), "four objects: an arrow, a rectangle, text and a freehand stroke: " + mdl.objs.map((o) => o.t).join());
  check(byT.arrow && Math.hypot(byT.arrow.p[0][0] - 0.15 * W, byT.arrow.p[0][1] - 0.25 * H) < 4 && Math.hypot(byT.arrow.p[1][0] - 0.4 * W, byT.arrow.p[1][1] - 0.45 * H) < 4, "the arrow runs from where the pointer went down to where it came up: " + JSON.stringify(byT.arrow && byT.arrow.p));
  check(byT.rect && Math.abs(byT.rect.cx - 0.65 * W) < 4 && Math.abs(byT.rect.cy - 0.4 * H) < 4 && Math.abs(byT.rect.w - 0.2 * W) < 5 && Math.abs(byT.rect.h - 0.2 * H) < 5, "the rectangle has the dragged geometry: " + JSON.stringify(byT.rect));
  check(byT.text && byT.text.text === "Front door" && byT.text.w > 40, "the text is typed in place: " + (byT.text && byT.text.text));
  check(byT.pen && byT.pen.p.length >= 3 && byT.pen.p.length < 60 && byT.pen.p[0][0] < byT.pen.p[byT.pen.p.length - 1][0], "the stroke has points, thinned: " + (byT.pen && byT.pen.p.length));
  check((await ev(async () => (await window.reteBuilding.photos.list()).length)) === photosBefore, "typing and drawing took no picture (the page's keys stay out of the editor)");

  // undo and redo with the keyboard
  await page.keyboard.press("Control+z"); const u1 = await ev(() => window.reteBuilding.photos.editor.objects().length);
  await page.keyboard.press("Control+Shift+z"); const u2 = await ev(() => window.reteBuilding.photos.editor.objects().length);
  await page.keyboard.press("Control+z"); await page.keyboard.press("Control+y"); const u3 = await ev(() => window.reteBuilding.photos.editor.objects().length);
  check(u1 === 3 && u2 === 4 && u3 === 4, `undo and redo: ${u1} ${u2} ${u3}`);
  // a page shortcut is not for the editor: X (x-ray) and the walker's keys do nothing
  const xr0 = await ev(() => !!(window.reteBuilding.svc && window.reteBuilding.svc.isXray && window.reteBuilding.svc.isXray()));
  await page.keyboard.press("x"); await page.keyboard.press("p"); await page.keyboard.press("a");
  const xr1 = await ev(() => ({ x: !!(window.reteBuilding.svc && window.reteBuilding.svc.isXray && window.reteBuilding.svc.isXray()), tool: window.reteBuilding.photos.editor.tool() }));
  check(xr0 === xr1.x && xr1.tool === "arrow", "page shortcuts stay out of the open editor (P chose the pen, A the arrow; X-ray untouched): " + JSON.stringify(xr1));

  // move and resize with the select tool
  await ev(() => window.reteBuilding.photos.editor.tool("select"));
  const rect0 = mdl.objs.find((o) => o.t === "rect");
  const pt = await ev((id) => { const e = window.reteBuilding.photos.editor; return e.toClient(e.frame(id).cx - e.frame(id).w / 2, e.frame(id).cy - e.frame(id).h / 2 + 30); }, rect0.id);   // on the left edge
  await page.mouse.move(pt[0], pt[1]); await page.mouse.down(); await page.mouse.move(pt[0] + 40, pt[1] + 25, { steps: 6 }); await page.mouse.up();
  const mv = await ev((id) => window.reteBuilding.photos.editor.frame(id), rect0.id);
  const zoom = await ev(() => window.reteBuilding.photos.editor.zoom());
  check(Math.abs(mv.cx - rect0.cx - 40 / zoom) < 3 && Math.abs(mv.cy - rect0.cy - 25 / zoom) < 3, `dragging a drawing moves it: ${(mv.cx - rect0.cx).toFixed(1)}, ${(mv.cy - rect0.cy).toFixed(1)} for ${(40 / zoom).toFixed(1)}, ${(25 / zoom).toFixed(1)}`);
  const hs = await ev((id) => window.reteBuilding.photos.editor.handles(id), rect0.id), se = hs.find((h) => h.kind === "size" && h.hx === 1 && h.hy === 1);
  await page.mouse.move(se.clientX, se.clientY); await page.mouse.down(); await page.mouse.move(se.clientX + 60, se.clientY + 30, { steps: 6 }); await page.mouse.up();
  const rs = await ev((id) => window.reteBuilding.photos.editor.frame(id), rect0.id);
  check(Math.abs(rs.w - (rect0.w + 60 / zoom)) < 4 && Math.abs(rs.h - (rect0.h + 30 / zoom)) < 4, `the corner handle resizes it: ${rs.w.toFixed(1)} x ${rs.h.toFixed(1)} for ${(rect0.w + 60 / zoom).toFixed(1)} x ${(rect0.h + 30 / zoom).toFixed(1)}`);
  const hist = await ev(() => window.reteBuilding.photos.editor.history());
  check(hist.labels.includes("move") && hist.labels.includes("resize"), "move and resize are steps of the history: " + hist.labels.join());

  // the flat picture: the original pixels, with the drawing only where it is
  const fl = await ev(async (id) => {
    const a = window.reteBuilding, e = a.photos.editor, g = await a.photos.get(id), orig = await window.__ph.px(g.blob), flat = await window.__ph.px(await e.exportBlob({ caption: false })), objs = e.objects();
    const boxes = objs.map((o) => { const f = e.frame(o.id); const pad = 40 + (o.s.w || 4) * 2; return [f.cx - f.w / 2 - pad, f.cy - f.h / 2 - pad, f.cx + f.w / 2 + pad, f.cy + f.h / 2 + pad]; });
    let outside = 0, outsideSame = 0; const arrow = objs.find((o) => o.t === "arrow"), mid = [(arrow.p[0][0] + arrow.p[1][0]) / 2, (arrow.p[0][1] + arrow.p[1][1]) / 2];
    for (let y = 0; y < orig.h; y += 5) for (let x = 0; x < orig.w; x += 5) { if (boxes.some((b) => x > b[0] && x < b[2] && y > b[1] && y < b[3])) continue; const i = (y * orig.w + x) * 4; outside++; if (orig.d[i] === flat.d[i] && orig.d[i + 1] === flat.d[i + 1] && orig.d[i + 2] === flat.d[i + 2]) outsideSame++; }
    let onArrow = 0; for (let k = -3; k <= 3; k++) { const x = Math.round(mid[0] + k), y = Math.round(mid[1] + k * 0.5), i = (y * orig.w + x) * 4; onArrow = Math.max(onArrow, Math.abs(orig.d[i] - flat.d[i]) + Math.abs(orig.d[i + 1] - flat.d[i + 1]) + Math.abs(orig.d[i + 2] - flat.d[i + 2])); }
    return { dims: [orig.w, orig.h, flat.w, flat.h], outside, outsideSame, onArrow };
  }, gateId);
  check(fl.dims[0] === fl.dims[2] && fl.dims[1] === fl.dims[3], "the export is at the picture's full resolution: " + fl.dims);
  check(fl.outside > 1000 && fl.outsideSame === fl.outside, `the export equals the original everywhere outside the drawing: ${fl.outsideSame} of ${fl.outside}`);
  check(fl.onArrow > 90, "and differs along the arrow: " + fl.onArrow);
  const cap = await ev(async () => { const e = window.reteBuilding.photos.editor, c = await window.__ph.px(await e.exportBlob({ caption: true })), o = await window.__ph.px(await e.exportBlob({ caption: false })); return { grow: c.h - o.h, text: await window.reteBuilding.photos.caption(window.reteBuilding.photos.editor.root && (await window.reteBuilding.photos.list()).find((x) => x.name === "Garden gate").id) }; });
  check(cap.grow > 20 && /^FZK-Haus · .*21 Jun 2025 15:00/.test(cap.text), "the caption strip adds a band under the picture: " + JSON.stringify(cap));

  // save, close, reload: the drawing is vector data again
  const objsBefore = await ev(() => window.reteBuilding.photos.editor.objects());
  await ev(async () => { await window.reteBuilding.photos.editor.save(); await window.reteBuilding.photos.editor.close(); });
  await page.waitForFunction(() => !window.reteBuilding.photos.editing, null, { timeout: 5000 });
  await page.reload({ waitUntil: "load" });
  await page.waitForFunction(() => window.reteBuilding && window.reteBuilding.ready && window.reteBuilding.photos, null, { timeout: 170000 });
  await ev(HELPERS);
  const ids1 = await ev(async () => (await window.reteBuilding.photos.list()).map((x) => x.id).join());
  check(ids0 === ids1 && ids1.split(",").length === 5, "the pictures survive a reload (IndexedDB)");
  const keep = await ev(async () => { const l = await window.reteBuilding.photos.list(), g = await window.reteBuilding.photos.get(l.find((x) => x.name === "Garden gate").id); return { ok: g.blob.size > 1000, thumb: !!g.thumb }; });
  check(keep.ok && keep.thumb, "and so do the image and the thumbnail");
  const objsAfter = await ev(async (id) => { const e = await window.reteBuilding.photos.open(id); return e.objects(); }, gateId);
  check(JSON.stringify(objsBefore) === JSON.stringify(objsAfter) && objsAfter.length === 4, "the drawing round-trips through save and reload: " + objsAfter.length + " objects");
  const th = await ev(async (id) => { const g = await window.reteBuilding.photos.get(id), a = await window.__ph.px(g.thumb); return a.w > 100; }, gateId);
  check(th, "the thumbnail was saved with the drawing");
  await drag("measure", [0.3, 0.78], [0.6, 0.78]);
  const ms = await ev(() => window.reteBuilding.photos.editor.objects().find((o) => o.t === "measure"));
  check(ms && /^[0-9.,]+ m$/.test(ms.v || ""), "a dimension line is pre-filled with the real distance (the picture's camera against the model): " + (ms && ms.v));
  await page.keyboard.press("Control+z");
  await page.keyboard.press("Escape"); await page.keyboard.press("Escape"); await page.keyboard.press("Escape");
  await page.waitForFunction(() => !window.reteBuilding.photos.editing, null, { timeout: 5000 }).catch(() => {});
  check(!(await ev(() => window.reteBuilding.photos.editing)), "Esc (deselect, the tool, then the editor) closes the editor");

  // ---- draw on the view
  const dv = await ev(async () => { const a = window.reteBuilding, n0 = (await a.photos.list()).length, r = await a.photos.draw(), l = await a.photos.list(); return { n0, n1: l.length, src: r.source, open: a.photos.editing, size: a.photos.editor.size(), cv: [a.renderer.domElement.width, a.renderer.domElement.height] }; });
  check(dv.n1 === dv.n0 + 1 && dv.src === "draw" && dv.open && dv.size[0] === dv.cv[0] && dv.size[1] === dv.cv[1], "\"Draw on the view\" freezes a fresh capture and opens the editor on it: " + JSON.stringify(dv));
  await ev(() => window.reteBuilding.photos.editor.close());

  // ---- compare
  const cmp = await ev(async () => { const a = window.reteBuilding, l = await a.photos.list(); await a.photos.compare(l[0].id, l[1].id); const c = document.querySelector(".ph-cmp"); return { open: !!c, imgs: c ? c.querySelectorAll("img").length : 0, pos: c && c.dataset.pos }; });
  check(cmp.open && cmp.imgs === 2 && cmp.pos === "50", "compare shows two pictures with a divider in the middle: " + JSON.stringify(cmp));
  const box = await ev(() => { const r = document.querySelector(".ph-cs").getBoundingClientRect(); return [r.left, r.top, r.width, r.height]; });
  await page.mouse.click(box[0] + box[2] * 0.25, box[1] + box[3] / 2);
  check((await ev(() => +document.querySelector(".ph-cmp").dataset.pos)) < 30, "a click on the picture moves the divider");
  await page.keyboard.press("Escape"); check(!(await ev(() => !!document.querySelector(".ph-cmp"))), "Esc closes the comparison");
  // retake pairs with the original and keeps the current time
  const rt = await ev(async () => { const a = window.reteBuilding, l = await a.photos.list(), g = l.find((x) => x.name === "Garden gate"); a.sun.set({ date: "2025-07-01", time: 9 }); const n = await a.photos.retake(g.id); const g2 = (await a.photos.list()).find((x) => x.id === g.id); return { sim: n.meta.sim, pair: g2.pair === n.id, open: !!document.querySelector(".ph-cmp"), cam: [a.camera.position.toArray(), g.meta.pose.position] }; });
  check(rt.sim.date === "2025-07-01" && Math.abs(rt.sim.time - 9) < 0.01 && rt.pair && rt.open && near(rt.cam[0], rt.cam[1], 0.01), "retake restores the view, keeps the current time, pairs the pictures and opens the comparison: " + JSON.stringify(rt.sim));
  await page.keyboard.press("Escape");

  // ---- first person: the camera instrument
  const fp = await ev(async () => {
    const a = window.reteBuilding; await a.walk.enter({ x: 2.0, y: 2.0, yaw: -0.8, storey: 0 }); await new Promise((r) => setTimeout(r, 1800));
    const ids = a.tools.list().map((t) => t.id), has = ids.includes("camera"); if (!has) return { has, ids };
    a.tools.page(2); a.tools.select("camera"); await new Promise((r) => setTimeout(r, 700));
    return { has, page: a.tools.list().find((t) => t.id === "camera").page, sel: a.tools.selected(), n0: (await a.photos.list()).length, held: a.tools.held(), enabled: a.tools.state().enabled };
  });
  check(fp.has && fp.sel === "camera" && fp.page === 2, "the camera is an instrument on the second page of the hotbar: " + JSON.stringify(fp));
  const sh = await ev(async () => {
    const a = window.reteBuilding, n0 = (await a.photos.list()).length, res = a.tools.use(), t0 = performance.now();
    while ((await a.photos.list()).length === n0 && performance.now() - t0 < 8000) await new Promise((r) => setTimeout(r, 100));
    const l = await a.photos.list(), p = l[0], g = await a.photos.get(p.id), px = await window.__ph.px(g.blob), cv = window.__ph.canvasPx();
    return { res: res && res.partial, n: l.length - n0, mode: p.meta.pose.mode, size: [px.w, px.h], cvs: [cv.w, cv.h], left: window.__ph.diff(px, cv, [0, 0, 0.5, 1]), held: window.__ph.diff(px, cv, [0.62, 0.55, 1, 1]), enabled: a.tools.state().enabled, room: p.meta.roomName, bar: a.tools.bounds() };
  });
  check(sh.res === true && sh.n === 1 && sh.mode === "walk", "a click with the camera instrument takes a picture in first person: " + JSON.stringify({ res: sh.res, n: sh.n, mode: sh.mode }));
  check(sh.size[0] === sh.cvs[0] && sh.size[1] === sh.cvs[1] && sh.left < 1.5, `it is the whole view and nothing of the page is in it (left half equals the canvas, ${sh.left.toFixed(2)})`);
  check(sh.held > 2.5 && sh.enabled === true, `the held instrument is in the canvas but not in the picture (lower right differs by ${sh.held.toFixed(1)}) and the hotbar is back on`);
  check(!!sh.room, "the room the walker stands in is in the metadata: " + sh.room);
  // the instrument comes back up after the picture (its raise animation): the comparison waits until the view stands still (on the GPU the frames run on between
  // the picture and the read of the canvas; measured: 3.5 with the instrument still rising)
  const withHeld = await ev(async () => {
    const a = window.reteBuilding, H = window.__ph, R = [0.62, 0.55, 1, 1], sl = (ms) => new Promise((r) => setTimeout(r, ms));
    const still = async () => { for (let i = 0; i < 40; i++) { const c1 = H.canvasPx(); await sl(150); const c2 = H.canvasPx(); if (H.diff(c1, c2, R) < 0.2) return; } };
    await still(); const p = await a.photos.take({ instrument: true }), g = await a.photos.get(p.id), px = await H.px(g.blob); await still(); return H.diff(px, H.canvasPx(), R);
  });
  check(withHeld < 1.5, "with \"include the held instrument\" it is in the picture: " + withHeld.toFixed(2));
  const zm = await ev(async () => { const a = window.reteBuilding; a.tools.zoom(true); const t0 = performance.now(); while (a.tools.zoomed() < 0.99 && performance.now() - t0 < 4000) await new Promise((r) => setTimeout(r, 60)); const p = await a.photos.take({}); a.tools.zoom(false); return p.meta.pose.fov; });
  check(zm < 35, "the picture is taken at the zoom of the right button: fov " + zm);
  const prev = await ev(() => { const a = window.reteBuilding, m = a.tools.state(); void m; return !!a.tools.defOf("camera") && typeof a.tools.defOf("camera").screen === "function"; });
  check(prev, "the instrument has a screen");
  await ev(async () => { await window.reteBuilding.walk.leave(); });
  await page.waitForTimeout(500);

  // ---- four views as one image
  const q = await ev(async () => {
    const a = window.reteBuilding; a.viewport.setLayout("quad"); await new Promise((r) => setTimeout(r, 900)); a.renderNow();
    const before = window.__ph.rend(), all = await a.photos.take({ quad: "all", name: "All" }), pl = await a.photos.take({ quad: "pane", pane: "plan", name: "Plan" }), p3 = a.viewport.pane("plan");
    const g = await a.photos.get(all.id), px = await window.__ph.px(g.blob), cv = window.__ph.canvasPx();
    const quad = [[0, 0, 0.5, 0.5], [0.5, 0, 1, 0.5], [0, 0.5, 0.5, 1], [0.5, 0.5, 1, 1]].map((r) => { const sub = { w: px.w, h: px.h, d: px.d }; let n = 0, s = 0, s2 = 0; for (let y = Math.floor(r[1] * px.h); y < r[3] * px.h; y += 4) for (let x = Math.floor(r[0] * px.w); x < r[2] * px.w; x += 4) { const i = (y * sub.w + x) * 4, l = sub.d[i] * 0.3 + sub.d[i + 1] * 0.59 + sub.d[i + 2] * 0.11; n++; s += l; s2 += l * l; } return s2 / n - (s / n) ** 2; });
    const out = { all: [all.width, all.height], plan: [pl.width, pl.height], planRect: [p3.rect.w * before.pr, p3.rect.h * before.pr], cv: [cv.w, cv.h], quad, same: window.__ph.diff(px, cv), pane: all.meta.region, after: window.__ph.rend(), before };
    a.viewport.setLayout("single"); return out;
  });
  check(q.all[0] === q.cv[0] && q.all[1] === q.cv[1] && q.pane === "all" && q.quad.every((v) => v > 50), "four views as one image: the whole canvas, every quarter has content: " + JSON.stringify({ all: q.all, cv: q.cv, quad: q.quad.map(Math.round) }));
  check(Math.abs(q.plan[0] - q.planRect[0]) <= 1 && Math.abs(q.plan[1] - q.planRect[1]) <= 1, "one pane of the four views is the pane's own pixels: " + q.plan + " vs " + q.planRect);
  check(JSON.stringify(q.before) === JSON.stringify(q.after), "four views: the renderer and the layout are as before");

  // ---- the API surface and the stats
  const api = await ev(async () => { const a = window.reteBuilding.photos; const miss = ["take", "list", "get", "remove", "open", "gallery", "restoreView", "retake", "export", "annotate", "stats"].filter((k) => typeof a[k] !== "function"); const s = await a.stats(); const ex = await a.export((await a.list())[0].id, { annotated: true, caption: true }); return { miss, s, ex: ex.size, term: (await window.reteBuilding.terminal.run("photos")).ok, shapes: await (async () => { const id = (await a.list())[0].id; const n = await a.addShapes(id, [{ type: "arrow", from: [10, 10], to: [200, 120] }, { type: "text", x: 30, y: 200, text: "x" }]); return n; })() }; });
  check(api.miss.length === 0 && api.s.count >= 8 && api.s.bytes > 0 && api.s.maxCount === 200 && api.ex > 1000 && api.term && api.shapes === 2, "the API: " + JSON.stringify(api));
  const ev1 = await ev(async () => { const a = window.reteBuilding, log = []; const off = a.on("photo", (e) => log.push(e.kind)); const p = await a.photos.take({ silent: true }); await a.photos.remove(p.id); off(); return log; });
  check(ev1.includes("taken") && ev1.includes("removed"), "the photo events fire: " + ev1.join());
  check(A.errs.length === 0, "no page errors: " + A.errs.join(" | "));

  // ---- the editor at 390 px, in the light theme
  await page.setViewportSize({ width: 390, height: 780 });
  const nar = await ev(async () => { const a = window.reteBuilding, l = await a.photos.list(); await a.photos.open(l[0].id); await new Promise((r) => setTimeout(r, 500)); const e = a.photos.editor, tb = e.root.querySelector(".ann-tools").getBoundingClientRect(), st = e.root.querySelector(".ann-stage").getBoundingClientRect(), bar = e.root.querySelector(".ann-tools"); return { toolsBelow: tb.top >= st.bottom - 1, scroll: bar.scrollWidth > bar.clientWidth, w: Math.round(tb.width), page: document.documentElement.scrollWidth <= innerWidth }; });
  check(nar.toolsBelow && nar.scroll && nar.page, "390 px: the tools are a bar under the picture, scrollable, and the page does not scroll sideways: " + JSON.stringify(nar));
  await ev(() => window.reteBuilding.photos.editor.close());
  await page.setViewportSize({ width: 1400, height: 820 });

  // ---- Spanish and German (the first page is closed: two WebGL pages at once are heavy)
  await A.ctx.close();
  for (const lg of ["es"]) {
    const L = await openPage(browser, "?lang=" + lg, { width: 1400, height: 820 });
    await L.ev(HELPERS);
    const r = await L.ev(async () => {
      const a = window.reteBuilding, I = await import("/building/i18n.js"), srcs = await Promise.all(["photos.js", "annotate.js", "photos-boot.js"].map(async (f) => (await fetch("/building/" + f)).text()));
      await a.photos.take({ name: "x" }); await a.photos.gallery(true); await new Promise((r) => setTimeout(r, 300));
      const gal = document.querySelector("#photoGallery .ph-h b").textContent, take = document.querySelector("#photoGallery [data-a=take]").textContent.trim();
      const l = await a.photos.list(); const e = await a.photos.open(l[0].id); await new Promise((r) => setTimeout(r, 300));
      e.tool("rect"); const tools = [...e.root.querySelectorAll("[data-tool]")].map((b) => b.getAttribute("aria-label")), bar = e.root.querySelector(".ann-style").textContent;
      const menuBtn = document.querySelector("#photoBtn .pb-main").title; await e.close();
      const cap = await a.photos.caption(l[0].id);
      return { gal, take, tools, bar, menuBtn, cap, missing: [...I.missing].filter((k) => srcs.some((s) => s.includes(k))) };
    });
    const want = { es: { gal: /^Fotos/, take: /Hacer una foto/, tool: "Flecha", bar: /Grosor/ }, de: { gal: /^Fotos/, take: /Foto machen/, tool: "Pfeil", bar: /Breite/ } }[lg];
    check(want.gal.test(r.gal) && want.take.test(r.take) && r.tools.includes(want.tool) && want.bar.test(r.bar) && /\(P\)/.test(r.menuBtn), `${lg}: the gallery, the editor and the button are in the page language: ` + JSON.stringify({ g: r.gal, t: r.take, tool: r.tools[1], b: r.bar.slice(0, 40), m: r.menuBtn }));
    check(r.missing.length === 0, `${lg}: no text of the pictures is missing a translation: ` + r.missing.join(" | "));
    check(/^FZK-Haus · /.test(r.cap) && /ene|feb|mar|abr|may|jun|jul|ago|sep|oct|nov|dic/i.test(r.cap) && /exterior/.test(r.cap), `${lg}: the caption is in the page language: ` + r.cap);
    check(L.errs.length === 0, `no page errors (${lg}): ` + L.errs.join(" | "));
    await L.ctx.close();
  }

  // German without a second page load: every text the three files ask for has a German text in the packs, with the same placeholders (check_building_i18n.mjs does the same for the whole page)
  {
    const DIR = join(dirname(fileURLToPath(import.meta.url)), "../../../docs/building"), dict = { es: {}, de: {} };
    for (const p of (await readdir(join(DIR, "i18n"))).filter((x) => x.endsWith(".js"))) { const m = (await import("data:text/javascript;charset=utf-8," + encodeURIComponent(await readFile(join(DIR, "i18n", p), "utf8")))).default; for (const l of ["es", "de"]) Object.assign(dict[l], m[l] || {}); }
    const used = new Set(["Deleted 1 picture", "Deleted {n} pictures"]);
    for (const f of ["photos.js", "annotate.js", "photos-boot.js"]) for (const m of (await readFile(join(DIR, f), "utf8")).matchAll(/(?<![\w.$])t\(\s*'((?:[^'\\\n]|\\.)*)'/g)) used.add(m[1].replace(/\\'/g, "'"));
    for (const m of (await readFile(join(DIR, "annotate.js"), "utf8")).matchAll(/\['(?:select|arrow|line|pen|hl|rect|ellipse|poly|text|callout|measure|blur|crop|eraser|eyedrop)', '.', '([^']*)'\]/g)) used.add(m[1]);
    const ph = (x) => (String(x).match(/\{\w+\}/g) || []).sort().join();
    for (const l of ["es", "de"]) {
      const miss = [...used].filter((k) => dict[l][k] == null), bad = [...used].filter((k) => dict[l][k] != null && ph(k) !== ph(dict[l][k]));
      check(miss.length === 0 && bad.length === 0 && used.size > 100, `${l}: every text of photos-boot.js, photos.js and annotate.js (${used.size}) has a translation with the same placeholders: ${miss.slice(0, 4).join(" | ")} ${bad.slice(0, 4).join(" | ")}`);
    }
    check(dict.de["Take a picture"] === "Foto machen" && dict.de.Arrow === "Pfeil", "German: the pack has the texts of the button and the tools");
  }

  notes.seconds = Math.round((Date.now() - t0) / 1000);
  const pass = fails.length === 0;
  console.log(JSON.stringify({ verdict: pass ? "PASS" : "FAIL", fails, notes }, null, 2));
  await browser.close();
  process.exit(pass ? 0 : 1);
};
main().catch((e) => { console.log(JSON.stringify({ verdict: "FAIL", fails: [...fails, "crashed: " + String(e && e.stack || e).slice(0, 500)] }, null, 2)); process.exit(1); });
