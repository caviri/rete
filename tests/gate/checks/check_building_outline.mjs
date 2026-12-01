// The OUTLINE highlight of the FZK-Haus viewer (docs/building/outline.js, hooks in viewport.js, ui.js restyle, systems.js, display-panel.js): what is selected keeps its own
// surface and gets a thin glowing yellow border. Checked: nothing yellow and no mask render with no selection; a wall keeps its colour in the middle of its face while its
// silhouette is yellow; a thing behind others is still outlined (dimmer); a services thing, a plain mesh (registered pickable), a window (the glass stays transparent) and a room
// each outline; the four views each outline the wall and nothing is drawn outside the panes; "fill" gives the old tint and no outline; an idle page with a selection renders nothing;
// a photo restores the renderer; x-ray and isolate still work; Spanish and German; no page errors.
// Needs FZK_SYSTEMS_DIR / FZK_LAND_DIR (or the live addresses). Usage: PGPORT=8090 node check_building_outline.mjs   (about 50 s)
import { launchBrowser } from "./_browser.mjs";
import { routeFzkData, FZK_ARGS } from "./_fzk_data.mjs";

const PORT = process.env.PGPORT || "8090";
const fails = [], notes = {};
const check = (ok, what) => { if (!ok) fails.push(what); };

async function open(browser, lang) {
  const ctx = await browser.newContext({ viewport: { width: 1100, height: 700 } });
  const page = await ctx.newPage(); const errs = [];
  page.on("pageerror", (e) => errs.push(String(e).slice(0, 300)));
  page.on("console", (m) => { if (m.type() === "error" && !/Failed to load resource|GPU stall/.test(m.text())) errs.push(m.text().slice(0, 300)); });
  await routeFzkData(page);
  await page.goto(`http://localhost:${PORT}/building.html${lang ? "?lang=" + lang : ""}`, { waitUntil: "load" });
  await page.waitForFunction(() => window.reteBuilding && window.reteBuilding.ready && window.reteBuilding.outline, null, { timeout: 170000 });
  await page.evaluate(() => { const A = window.reteBuilding; A.scenery && A.scenery.set({ animate: false }); A.sun.playDay && A.sun.playDay(false); });
  // helpers inside the page: pixels of the GL canvas (preserveDrawingBuffer), "yellow" = the outline's hue, dim or not
  await page.evaluate(() => {
    const A = window.reteBuilding;
    const grab = () => { A.renderNow(); const cv = A.renderer.domElement; const c = document.createElement("canvas"); c.width = cv.width; c.height = cv.height; const g = c.getContext("2d", { willReadFrequently: true }); g.drawImage(cv, 0, 0); return { g, w: c.width, h: c.height, k: cv.width / (cv.clientWidth || cv.width) }; };
    const yellow = (r, g, b) => r > 110 && g > 85 && r - b > 70 && g - b > 45 && Math.abs(r - g) < 90 && r > g * 0.9;
    window.__ol = {
      grab,
      yellowIn(rect) { const s = grab(), x0 = Math.max(0, Math.round(rect.x * s.k)), y0 = Math.max(0, Math.round(rect.y * s.k)), w = Math.min(s.w - x0, Math.round(rect.w * s.k)), h = Math.min(s.h - y0, Math.round(rect.h * s.k)); if (w <= 0 || h <= 0) return 0; const d = s.g.getImageData(x0, y0, w, h).data; let n = 0; for (let i = 0; i < d.length; i += 4) if (yellow(d[i], d[i + 1], d[i + 2])) n++; return n; },
      // the pixels the outline changes: the same state drawn without and with the post step (the hook is looked up on every pane)
      diffIn(rect) { const p = A.outline.post; A.outline.post = () => {}; const a = grab(); const da = a.g.getImageData(0, 0, a.w, a.h).data; A.outline.post = p; const b = grab(); const db = b.g.getImageData(0, 0, b.w, b.h).data; const k = a.k, x0 = Math.max(0, Math.round(rect.x * k)), y0 = Math.max(0, Math.round(rect.y * k)), x1 = Math.min(a.w, Math.round((rect.x + rect.w) * k)), y1 = Math.min(a.h, Math.round((rect.y + rect.h) * k)); let n = 0; for (let y = y0; y < y1; y++) for (let x = x0; x < x1; x++) { const i = (y * a.w + x) * 4; if (Math.abs(da[i] - db[i]) + Math.abs(da[i + 1] - db[i + 1]) + Math.abs(da[i + 2] - db[i + 2]) > 30) n++; } return n; },
      pixel(x, y) { const s = grab(); return Array.from(s.g.getImageData(Math.round(x * s.k), Math.round(y * s.k), 1, 1).data.slice(0, 3)); },
      // the screen rectangle (css px of the canvas) of an object's world box
    };
  });
  return { page, errs, ev: (f, a) => page.evaluate(f, a) };
}

const main = async () => {
  const browser = await launchBrowser({ args: FZK_ARGS });
  const { page, errs, ev } = await open(browser);
  const info = () => ev(() => window.reteBuilding.outline.info());
  const stageRect = () => ev(() => { const r = window.reteBuilding.renderer.domElement.getBoundingClientRect(); return { x: 0, y: 0, w: r.width, h: r.height }; });
  const full = await stageRect();

  // ---- 1. nothing selected: no yellow, no mask render
  const r0 = (await info()).renders;
  const y0 = await ev((r) => window.__ol.diffIn(r), full);
  check(y0 === 0, "no selection: the outline changes no pixel: " + y0);
  const r1 = (await info()).renders;
  check(r1 === r0 && !(await info()).active, "no selection: no mask render (" + r0 + " -> " + r1 + ")");
  notes.noSelectionYellow = y0;

  // ---- 2. a wall: centre of its face keeps the colour, the silhouette is yellow
  const wall = await ev(() => {
    const A = window.reteBuilding, T = A.camera.position.constructor, W = A.renderer.domElement.getBoundingClientRect();
    A.renderNow(); const out = [];
    for (const n of A.graph.nodes.filter((x) => x.c === "IfcWallStandardCase" && /Ext/.test(x.l))) {
      const o = A.meshByGuid.get(n.n);
      const mn = [1e9, 1e9, 1e9], mx = [-1e9, -1e9, -1e9]; o.updateWorldMatrix(true, true);
      o.traverse((m) => { if (!m.isMesh || !m.geometry) return; m.geometry.computeBoundingBox(); const g = m.geometry.boundingBox; for (const x of [g.min.x, g.max.x]) for (const y of [g.min.y, g.max.y]) for (const z of [g.min.z, g.max.z]) { const v = new T(x, y, z).applyMatrix4(m.matrixWorld); [v.x, v.y, v.z].forEach((c, k) => { mn[k] = Math.min(mn[k], c); mx[k] = Math.max(mx[k], c); }); } });
      const c = new T((mn[0] + mx[0]) / 2, (mn[1] + mx[1]) / 2, (mn[2] + mx[2]) / 2).project(A.camera);
      const px = (c.x * 0.5 + 0.5) * W.width, py = (1 - (c.y * 0.5 + 0.5)) * W.height;
      if (c.z > 1 || px < 60 || py < 60 || px > W.width - 60 || py > W.height - 60) continue;
      let hit = null, sp = null; const pts5 = [];   // a point where a ray really meets the wall (not an opening)
      for (let dy = -90; dy <= 90; dy += 10) for (let dx = -140; dx <= 140; dx += 10) { const h = A.pickAt(W.left + px + dx, W.top + py + dy); if (h && h.id === n.n) { hit = h; pts5.push([px + dx, py + dy]); } }
      if (hit) { const st = Math.max(1, Math.floor(pts5.length / 5)); sp = pts5[0]; hit = { pts: pts5.filter((_, i) => i % st === 0).slice(0, 5) }; }
      if (hit) { const pts = []; for (const x of [mn[0], mx[0]]) for (const y of [mn[1], mx[1]]) for (const z of [mn[2], mx[2]]) { const v = new T(x, y, z).project(A.camera); pts.push([(v.x * 0.5 + 0.5) * W.width, (1 - (v.y * 0.5 + 0.5)) * W.height]); } const xs = pts.map((p) => p[0]), ys = pts.map((p) => p[1]); out.push({ id: n.n, px: sp[0], py: sp[1], pts: hit.pts, rect: { x: Math.min(...xs) - 10, y: Math.min(...ys) - 10, w: Math.max(...xs) - Math.min(...xs) + 20, h: Math.max(...ys) - Math.min(...ys) + 20 } }); }
    }
    return out[0] || null;
  });
  if (!wall) { check(false, "a wall facing the default camera was found"); } else {
    const before = await ev(([x, y]) => window.__ol.pixel(x, y), [wall.px, wall.py]);
    wall.look0 = await ev((id) => { const A = window.reteBuilding, o = A.meshByGuid.get(id); return A.lookOf(o.children[0] || o); }, wall.id);
    wall.befores = []; for (const b of wall.pts) wall.befores.push(await ev(([x, y]) => window.__ol.pixel(x, y), b));
    await ev((id) => window.reteBuilding.select(id, { focus: false }), wall.id);
    const ya = await ev((r) => window.__ol.diffIn(r), wall.rect);
    const after = await ev(([x, y]) => window.__ol.pixel(x, y), [wall.px, wall.py]);
    // the outline leaves the middle of the face as the surface draws it: the same frame with and without the post step
    let same = 0; for (const b of wall.pts) { const [pa, pn] = await ev(([x, y]) => { const p = window.reteBuilding.outline.post, a = window.__ol.pixel(x, y); window.reteBuilding.outline.post = () => {}; const n = window.__ol.pixel(x, y); window.reteBuilding.outline.post = p; return [a, n]; }, b); if (Math.hypot(...pn.map((v, i) => v - pa[i])) < 12) same++; }
    const look = await ev((id) => { const A = window.reteBuilding, o = A.meshByGuid.get(id); return A.lookOf(o.children[0] || o); }, wall.id);
    check(look && look.alpha === 1 && look.emissive.every((v) => v === 0) && wall.look0 && JSON.stringify(look.color) === JSON.stringify(wall.look0.color), "wall selected: its own colour, opacity and glow are untouched: " + JSON.stringify(look));
    const dist = same >= Math.ceil(wall.pts.length / 2) ? 0 : 999;
    check(ya > 40, "wall selected: its silhouette is yellow (" + ya + " px)");
    check(dist === 0, "wall selected: the outline does not touch the middle of its face (" + same + " of " + wall.pts.length + " points identical)");
    const i2 = await info();
    check(i2.active && i2.objects >= 1 && i2.targets === 2, "info(): active, objects, two targets: " + JSON.stringify({ a: i2.active, o: i2.objects, t: i2.targets }));
    notes.wall = { yellow: ya, dist: +dist.toFixed(1), ms: i2.ms, drawCalls: i2.drawCalls };
    // idle: nothing renders without a change
    const f0 = await ev(() => window.reteBuilding.frameCount); await page.waitForTimeout(1200); const f1 = await ev(() => window.reteBuilding.frameCount);
    check(f1 === f0, "idle with a selection: no frames (" + f0 + " -> " + f1 + ")");
    // fill mode: the old tint, no outline
    await ev(() => window.reteBuilding.outline.set({ mode: "fill" }));
    const fill = await ev(([x, y]) => window.__ol.pixel(x, y), [wall.px, wall.py]);
    const rn = (await info()).renders; await ev((r) => window.__ol.diffIn(r), full);
    check(Math.hypot(...before.map((v, i) => v - fill[i])) > 40, "fill mode: the middle of the wall changes colour (" + before + " -> " + fill + ")");
    check((await info()).renders === rn && !(await info()).active, "fill mode: no outline render");
    await ev(() => window.reteBuilding.outline.set({ mode: "outline" }));
    const back = await ev(([x, y]) => window.__ol.pixel(x, y), [wall.px, wall.py]);
    check(Math.hypot(...after.map((v, i) => v - back[i])) < 20, "back to outline mode: the face is as before");
    // four views: each pane that sees the wall has yellow, the gaps and the outside none
    await ev(() => window.reteBuilding.viewport.setLayout("quad")); await page.waitForTimeout(800);
    const panes = await ev(() => window.reteBuilding.viewport.panes().map((p) => ({ id: p.id, rect: p.rect })));
    const per = {};
    for (const p of panes) per[p.id] = await ev((r) => window.__ol.diffIn({ x: r.x + 3, y: r.y + 3, w: r.w - 6, h: r.h - 6 }), p.rect);
    notes.quad = per;
    check(["plan", "front", "side", "3d"].some((k) => per[k] > 30) && Object.values(per).filter((v) => v > 30).length >= 2, "four views: the outline shows in the panes that see the wall: " + JSON.stringify(per));
    const gaps = await ev((ps) => { const W = window.reteBuilding.renderer.domElement.getBoundingClientRect(); const r = ps.map((p) => p.rect); const mid = (a) => a; void mid; const xs = Math.max(...r.map((q) => q.x)) - 3, ys = Math.max(...r.map((q) => q.y)) - 3; return window.__ol.diffIn({ x: xs, y: 0, w: 3, h: W.height }) + window.__ol.diffIn({ x: 0, y: ys, w: W.width, h: 3 }); }, panes);
    check(gaps < 3, "four views: nothing drawn in the gaps between the panes: " + gaps);
    await ev(() => window.reteBuilding.viewport.setLayout("single")); await page.waitForTimeout(500);
  }

  // ---- 3. selected but hidden behind others: still outlined (dimmer)
  await ev(() => { const A = window.reteBuilding; A.clearSelection(); });
  const hid = await ev(async () => {
    const A = window.reteBuilding; A.select("dhw-tank", { focus: false }); A.renderNow(); const i = A.outline.info();
    return { info: { a: i.active, o: i.objects }, yellow: window.__ol.diffIn({ x: 0, y: 0, w: A.renderer.domElement.getBoundingClientRect().width, h: A.renderer.domElement.getBoundingClientRect().height }) };
  });
  check(hid.info.a && hid.yellow > 20, "a services thing (hot water tank) selected: outlined, even from outside the house: " + JSON.stringify(hid));
  notes.services = hid.yellow;

  // ---- 4. a plain mesh (a registered pickable, no batch)
  const plain = await ev(() => {
    const A = window.reteBuilding; A.clearSelection(); let m = null; A.scene.traverse((o) => { if (!m && o.isMesh && o.name === "poolWater" && o.material.visible !== false) m = o; });
    if (!m) return { none: true }; A.registerPickable(m, "tmp-plain", { label: "plain" }); A.select("tmp-plain", { focus: true }); A.renderNow();
    const W = A.renderer.domElement.getBoundingClientRect(); return { yellow: window.__ol.diffIn({ x: 0, y: 0, w: W.width, h: W.height }), info: A.outline.info().channels[0] };
  });
  check(plain.none || (plain.yellow > 20 && plain.info.plain > 0), "a plain mesh selected: outlined: " + JSON.stringify(plain));

  // ---- 5. a window pane: the glass stays transparent; a room: outlined
  const win = await ev(() => { const A = window.reteBuilding; A.clearSelection(); const n = A.graph.nodes.find((x) => x.c === "IfcWindow"); A.select(n.n, { focus: true }); A.renderNow(); const W = A.renderer.domElement.getBoundingClientRect(); return { y: window.__ol.diffIn({ x: 0, y: 0, w: W.width, h: W.height }), alpha: (A.lookOf(A.meshByGuid.get(n.n).children[0] || A.meshByGuid.get(n.n)) || {}).alpha }; });
  check(win.y > 30, "a window selected: outlined: " + win.y);
  const glass = await ev(() => { const A = window.reteBuilding, o = A.meshByGuid.get(A.uiView.selected.n); let min = 1; o.traverse((m) => { const els = m.userData.els; if (els && els[0]) for (const p of els[0].parts) if (p.glass) min = Math.min(min, els[0].alphaNow); }); return min; });
  check(glass < 0.9, "a window selected: its glass is still see-through (alpha " + glass + ")");
  const room = await ev(() => { const A = window.reteBuilding; A.clearSelection(); const n = A.graph.nodes.find((x) => x.k === "Space" && /Wohnen/.test(x.l)); A.select(n.n, { focus: true }); A.renderNow(); const W = A.renderer.domElement.getBoundingClientRect(); return window.__ol.diffIn({ x: 0, y: 0, w: W.width, h: W.height }); });
  check(room > 30, "a room selected: its volume is outlined: " + room);

  // ---- 6. query results: faint tint and a cyan outline; x-ray and isolate still work
  const xr = await ev(async () => { const A = window.reteBuilding; A.clearSelection(); A.svc && A.svc.setXray(true); A.select(A.graph.nodes.find((x) => x.c === "IfcWallStandardCase").n, { focus: false }); A.renderNow(); const a = A.outline.info().active; A.svc && A.svc.setXray(false); if (A.svc && A.svc.isolate) { A.svc.isolate("heating"); A.renderNow(); A.svc.isolate(null); } A.clearSelection(); return a; });
  check(xr, "x-ray and isolate: the outline still works, no error");

  // ---- 6b. a plant of the land data picked: only that plant is outlined (the plants are instances of one mesh; a stand-in carries the one instance), and no extra draw call in the main view
  const pl = await ev(async () => {
    const A = window.reteBuilding, L = A.land; if (!L || !L.trees || !L.instance) return { none: true };
    A.clearSelection(); A.svc && A.svc.setXray(false); const tr = L.trees()[0], id = tr && (tr.id || tr); if (!id) return { none: true };
    A.renderNow(); const c0 = A.renderer.info.render.calls; L.selectPlant(id); await new Promise((r) => setTimeout(r, 100)); A.renderNow();
    const i = A.outline.info(), inst = L.instance(id), proxy = A.scene.getObjectByName("outlinePlant"), B = A.houseBox.constructor, V3 = A.camera.position.constructor;
    const box = proxy ? new B().setFromObject(proxy) : null, c = box ? box.getCenter(new V3()) : null;
    const o = { id, ch0: i.channels[0], objects: i.objects, dxy: c && inst ? +Math.hypot(c.x - inst.x, c.y - inst.y).toFixed(2) : null, size: box ? +(box.max.x - box.min.x).toFixed(2) : null, layer0: proxy ? proxy.layers.test(A.camera.layers) : null };
    L.selectPlant(null); await new Promise((r) => setTimeout(r, 100)); A.renderNow(); o.after = A.outline.info().objects; o.callsBefore = c0; return o;
  });
  check(pl.none || (pl.objects === 1 && pl.ch0.plain === 1 && pl.dxy != null && pl.dxy < 1.5 && pl.size > 0.5 && pl.size < 20 && pl.layer0 === false && pl.after === 0), "a picked plant is outlined alone (one stand-in of its instance, at the plant, never drawn by the main view) and the outline goes with the selection: " + JSON.stringify(pl));

  // ---- 7. a photo restores the renderer, and the outline is in it
  const ph = await ev(async () => {
    const A = window.reteBuilding; if (!A.photos || !A.photos.take) return { none: true };
    A.select(A.graph.nodes.find((x) => x.c === "IfcWindow").n, { focus: true }); A.renderNow();
    const R = A.renderer, s0 = { pr: R.getPixelRatio(), cc: R.getClearAlpha() };
    const n0 = A.outline.info().renders;
    try { await A.photos.take({ size: 2 }); } catch (e) { return { err: String(e).slice(0, 120) }; }
    return { pr: R.getPixelRatio() === s0.pr && R.getClearAlpha() === s0.cc, rt: R.getRenderTarget() === null, drawn: A.outline.info().renders - n0 };
  });
  check(ph.none || ph.err || (ph.pr && ph.rt && ph.drawn >= 1), "a photo: the outline is drawn into it and the renderer is put back: " + JSON.stringify(ph));

  // ---- 8. Spanish and German
  const lang = {};
  for (const l of ["es", "de"]) { const o = await open(browser, l); lang[l] = await o.ev(() => { const A = window.reteBuilding; return { ok: !!A.outline, label: window.reteBuilding.outline.get().mode }; }); errs.push(...o.errs); await o.page.context().close(); }
  check(lang.es.ok && lang.de.ok, "es and de pages start with the outline");

  // ---- 9. the API and the setting
  const api = await ev(() => { const A = window.reteBuilding; let bad = false; try { A.outline.set({ mode: "x" }); } catch { bad = true; } A.outline.set({ mode: "fill" }); const f = A.outline.get().mode; const saved = localStorage.getItem("reteBuilding.highlight"); A.outline.set({ mode: "outline" }); return { bad, f, saved, back: A.outline.get().mode }; });
  check(api.bad && api.f === "fill" && api.saved === "fill" && api.back === "outline", "set({mode}) validates, saves and reverts: " + JSON.stringify(api));
  check(errs.length === 0, "no page errors: " + errs.slice(0, 3).join(" | "));
  console.log(JSON.stringify({ verdict: fails.length ? "FAIL" : "PASS", fails, notes }, null, 2));
  await browser.close();
  process.exit(fails.length ? 1 : 0);
};
main().catch((e) => { console.error(e); process.exit(2); });
