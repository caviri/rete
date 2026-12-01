// Depth precision of the FZK-Haus viewer (scene.js updateClip, fixtures.js / systems.js polygon offsets, zfight.js): a detail a few millimetres in front of a body
// (the dark fan front of the outdoor units, a socket's face, a louvre, a plate) must stay in front however far the camera is. Near the camera the depth buffer
// tells the faces apart; far away, or with the small near plane of first person and flight, both get the same depth and the polygon offset decides.
// Asserted: the near plane of each mode at 5, 30, 100 and 250 m and the depth step it gives at that distance; app.findNearCoplanar finds no unhandled pair of a
// device's own faces (front detail and body); the outdoor units and the sampled fixtures show their front detail in the image from 5, 30, 100 and 250 m in orbit,
// first person and flight (a distance is skipped where the detail projects to less than 2 px), in the front and side drawings of the four views, and without
// flicker over a slow orbit at 100 m (three nearby camera positions); no other cause hides a detail with distance (no culling, no alpha test, no dither on fixtures).
// Reads the published data, or the FZK_*_DIR folders (_fzk_data.mjs). Usage: PGPORT=8090 node check_building_depth.mjs
import { launchBrowser } from "./_browser.mjs";
import { routeFzkData, FZK_ARGS } from "./_fzk_data.mjs";

const PORT = process.env.PGPORT || "8090";
const fails = [], notes = {};
const check = (ok, what) => { if (!ok) fails.push(what); };

const main = async () => {
  const browser = await launchBrowser({ args: FZK_ARGS });
  const ctx = await browser.newContext({ viewport: { width: 1300, height: 850 } });
  const page = await ctx.newPage(); const errs = [];
  page.on("pageerror", (e) => errs.push(String(e).slice(0, 200)));
  page.on("console", (m) => { if (m.type() === "error" && !/Failed to load resource/.test(m.text())) errs.push(m.text().slice(0, 200)); });
  await routeFzkData(page);
  await page.goto(`http://localhost:${PORT}/building.html`, { waitUntil: "load" });
  await page.waitForFunction(() => window.reteBuilding && window.reteBuilding.ready, null, { timeout: 290000 });
  const ev = (f, a) => page.evaluate(f, a);
  await ev(() => { const A = window.reteBuilding; A.scenery.set({ animate: false }); A.sun.set({ date: "2026-06-21", time: 11 }); A.weather && A.weather.setScenario && A.weather.setScenario({ rain: 0, cloud: 0 }); });

  // ---- 1. the near-coplanar pairs: a device's front detail against its own body is handled by the polygon offset (the front one has the lower offset)
  const nc = await ev(async () => { const r = await window.reteBuilding.findNearCoplanar(15), f = (g) => `${g.pair} ${g.things.join("/")} (${g.gapMm} mm, off ${g.off.join("/")}, ${g.area} m2 at ${g.at.join(",")})`; return { pairs: r.pairs, groups: r.groups, handled: r.handled.length, unhandled: r.unhandled.map(f), own: r.unhandled.filter((g) => g.own).map(f) }; });
  notes.nearCoplanar = { pairs: nc.pairs, groups: nc.groups, handled: nc.handled, unhandled: nc.unhandled.length, sample: nc.unhandled.slice(0, 16) };
  const own = nc.own;
  check(own.length === 0, "no device has an unhandled pair of its own faces a few mm apart (front detail and body): " + JSON.stringify(own.slice(0, 8)));

  // ---- 2. the near plane of each mode and the depth step it gives (24-bit depth): small enough at the distances the modes are used
  const clip = await ev(() => {
    const A = window.reteBuilding, gl = A.renderer.getContext(), bits = gl.getParameter(gl.DEPTH_BITS) || 24, c = A.houseBox.getCenter(A.camera.position.clone()), out = { bits, rows: [] }, m0 = A.mode;
    for (const mode of ["orbit", "walk", "fly"]) for (const D of [5, 30, 100, 250]) { A.mode = mode; A.camera.position.set(c.x, c.y - 6 - D, 1.7 + (mode === "fly" ? Math.min(40, D / 4) : 0)); A.camera.updateMatrixWorld(true); A.renderNow(); out.rows.push({ mode, D, near: +A.camera.near.toFixed(3), far: A.camera.far, stepMm: +(1000 * D * D / (A.camera.near * 2 ** bits)).toFixed(2) }); }
    A.mode = m0; A.renderNow(); return out;
  });
  notes.clip = clip;
  check(clip.rows.filter((r) => r.D <= 100).every((r) => r.stepMm <= 7), "the depth step at the house is at most 7 mm out to 100 m in every mode (the outdoor units' front is 7 mm proud): " + JSON.stringify(clip.rows.filter((r) => r.stepMm > 7)));

  // ---- 3. the front detail in the image, by distance and mode, and its flicker at 100 m
  const px = await ev(async () => {
    const THREE = await import("three"), A = window.reteBuilding, m0 = A.mode, out = [];
    // what stands between the camera and the unit far away (trees, the fence, the terrain, the far landscape) is hidden for the samples: the question is the
    // unit's own faces, and a straight line 250 m out crosses the garden and the hills (the house group with the services, the lights and the sky stay)
    const hiddenForSamples = A.scene.children.filter((o) => o !== A.house && o.visible && !o.isLight && !/sky/i.test(o.name || "")); hiddenForSamples.forEach((o) => { o.visible = false; });
    const lum = (c) => 0.2126 * c[0] + 0.7152 * c[1] + 0.0722 * c[2];
    // a 3 x 3 average where the detail is at least 6 px across, else its centre pixel (a 3 x 3 window over a 3 px detail reads the body round it)
    const read = (wp, cam, off, small) => { const v = wp.clone().project(cam), cv = A.renderer.domElement, r = cv.getBoundingClientRect(), pr = cv.width / r.width, rx = off ? off.x : 0, ry = off ? off.y : 0, rw = off ? off.w : r.width, rh = off ? off.h : r.height; const x = Math.round((rx + (v.x + 1) / 2 * rw) * pr), y = Math.round((ry + (1 - v.y) / 2 * rh) * pr), w = small ? 1 : 3; const k = document.createElement("canvas"); k.width = cv.width; k.height = cv.height; const g = k.getContext("2d"); g.drawImage(cv, 0, 0); const d = g.getImageData(x - (w >> 1), y - (w >> 1), w, w).data; const s = [0, 0, 0]; for (let i = 0; i < d.length; i += 4) { s[0] += d[i]; s[1] += d[i + 1]; s[2] += d[i + 2]; } return Math.round(lum(s.map((q) => q / (w * w)))); };
    const things = [...["ac-outdoor", "heat-pump-outdoor", "gas-cabinet"].map((ty) => A.svc.nodes.find((t) => t.d.type === ty)), A.svc.nodes.find((t) => /^socket/.test(t.d.type || "") && t.obj && t.obj.position.x > 11.9)].filter((t) => t && t.obj);
    for (const t of things) {
      const obj = t.obj; obj.updateMatrixWorld(true); const inv = obj.matrixWorld.clone().invert(), box = new THREE.Box3(), bb = new THREE.Box3();
      obj.traverse((m) => { if (m.isMesh && m.geometry) { m.geometry.computeBoundingBox(); bb.copy(m.geometry.boundingBox).applyMatrix4(new THREE.Matrix4().multiplyMatrices(inv, m.matrixWorld)); box.union(bb); } });
      const c = box.getCenter(new THREE.Vector3()), size = box.getSize(new THREE.Vector3()), n = new THREE.Vector3(1, 0, 0).transformDirection(obj.matrixWorld).normalize();
      const front = obj.localToWorld(new THREE.Vector3(box.max.x, c.y, c.z)), body = obj.localToWorld(new THREE.Vector3(box.max.x, c.y + size.y * 0.46, c.z + size.z * 0.3)), side = new THREE.Vector3(-n.y, n.x, 0);
      const rec = { id: t.id, type: t.d.type, rows: [] };
      const look = (D, j = 0) => { const cam = front.clone().addScaledVector(n, D).addScaledVector(side, j); cam.z = Math.max(cam.z, front.z + 0.15); A.camera.position.copy(cam); A.controls.target.copy(front); A.camera.lookAt(front); A.camera.updateMatrixWorld(true); A.renderNow(); };
      A.mode = "orbit"; look(5); rec.ref = { front: read(front, A.camera), body: read(body, A.camera) };
      if (Math.abs(rec.ref.front - rec.ref.body) < 15) { rec.skipped = "no distinct front detail at 5 m"; out.push(rec); continue; }
      const isFront = (v) => Math.abs(v - rec.ref.front) < Math.abs(v - rec.ref.body);
      for (const mode of ["orbit", "walk", "fly"]) for (const D of [5, 30, 100, 250]) {
        A.mode = mode; const ppm = A.renderer.domElement.height / (2 * D * Math.tan(A.camera.fov * Math.PI / 360)), detailPx = ppm * Math.min(size.y, size.z) * 0.5;
        if (detailPx < 2) { rec.rows.push({ mode, D, skipped: +detailPx.toFixed(1) }); continue; }
        const vals = []; for (const j of D === 100 ? [0, 0.35, -0.35] : [0]) { look(D, j); vals.push(read(front, A.camera, null, detailPx < 6)); }
        rec.rows.push({ mode, D, near: +A.camera.near.toFixed(2), vals, ok: vals.every(isFront) });
      }
      out.push(rec);
    }
    A.mode = m0; A.renderNow();
    // the drawings: the front and side panes of the four views (orthographic, linear depth)
    A.viewport.setLayout("quad"); A.renderNow(); await new Promise((r) => setTimeout(r, 300)); A.renderNow();
    const quad = [];
    for (const t of things) {
      const rec = out.find((r) => r.id === t.id); if (!rec || rec.skipped) continue;
      const obj = t.obj, n = new THREE.Vector3(1, 0, 0).transformDirection(obj.matrixWorld), pane = Math.abs(n.y) > Math.abs(n.x) ? "front" : "side", P = A.viewport.pane(pane);
      if (!P || (pane === "front" && n.y > 0) || (pane === "side" && n.x < 0)) { quad.push({ id: t.id, pane, skipped: "faces away from that drawing" }); continue; }
      const box = new THREE.Box3().setFromObject(obj), c = box.getCenter(new THREE.Vector3());
      // the drawing's own projection (viewport.js: the horizontal axis is x in the front drawing and y in the side one, flipped by the pane's axes; up is z)
      const ppm = P.view.pixelsPerMetre, cc = P.view.centre, flip = P.axes && P.axes.flip ? -1 : 1, hx = pane === "front" ? c.x : c.y;
      const sx = P.rect.w / 2 + (hx - cc[0]) * ppm * flip, sy = P.rect.h / 2 - (c.z - cc[1]) * ppm;
      const v = (() => { const cv = A.renderer.domElement, r = cv.getBoundingClientRect(), pr = cv.width / r.width, k = document.createElement("canvas"); k.width = cv.width; k.height = cv.height; const g = k.getContext("2d"); g.drawImage(cv, 0, 0); const d = g.getImageData(Math.round((P.rect.x + sx) * pr) - 1, Math.round((P.rect.y + sy) * pr) - 1, 3, 3).data; const s = [0, 0, 0]; for (let i = 0; i < d.length; i += 4) { s[0] += d[i]; s[1] += d[i + 1]; s[2] += d[i + 2]; } return Math.round(lum(s.map((q) => q / 9))); })();
      quad.push({ id: t.id, pane, v, ppm: +ppm.toFixed(1), ok: Math.abs(v - rec.ref.front) < Math.abs(v - rec.ref.body) });
    }
    A.viewport.setLayout("single"); hiddenForSamples.forEach((o) => { o.visible = true; }); A.renderNow();
    return { units: out, quad, hidden: hiddenForSamples.map((o) => o.name || o.type) };
  });
  notes.pixels = px;
  const bad = px.units.flatMap((u) => u.rows.filter((r) => r.ok === false).map((r) => `${u.type} ${r.mode} ${r.D} m: ${r.vals.join("/")} (front ${u.ref.front}, body ${u.ref.body})`));
  check(px.units.length >= 3 && px.units.filter((u) => !u.skipped).length >= 2, "the outdoor units and the sampled fixtures are there with a distinct front: " + JSON.stringify(px.units.map((u) => [u.type, u.ref, u.skipped || ""])));
  check(bad.length === 0, "the front detail stays in front from 5 to 250 m in orbit, first person and flight, and does not flicker at 100 m: " + JSON.stringify(bad.slice(0, 8)));
  check(px.quad.filter((q) => q.ok === false).length === 0, "the front detail shows in the front and side drawings of the four views: " + JSON.stringify(px.quad));

  // ---- 4. no other cause: the batches are not culled by stale bounds, fixtures have no alpha test and no dither
  const other = await ev(() => { const A = window.reteBuilding, out = { culled: 0, alphaTest: 0, dither: 0 }; A.scene.traverse((o) => { if (!o.isMesh || !o.userData.batch) return; if (o.frustumCulled) out.culled++; const m = o.material; if (m && m.alphaTest > 0) out.alphaTest++; if (m && m.userData && m.userData.shader && m.userData.shader.uniforms && m.userData.shader.uniforms.uDither) out.dither++; }); return out; });
  notes.other = other;
  check(other.culled === 0 && other.alphaTest === 0 && other.dither === 0, "the merged meshes are not frustum-culled by their bounds, have no alpha test and no dither: " + JSON.stringify(other));
  check(errs.length === 0, "no page errors: " + errs.slice(0, 3).join(" | "));

  await browser.close();
  console.log(JSON.stringify({ verdict: fails.length ? "FAIL" : "PASS", fails, notes }, null, 2));
  process.exit(fails.length ? 1 : 0);
};
main().catch((e) => { console.log(JSON.stringify({ verdict: "FAIL", fails: [...fails, "crashed: " + String(e && e.stack || e).slice(0, 600)], notes }, null, 2)); process.exit(1); });
