// The SIMULATED radio signals of the FZK-Haus viewer (docs/building/signals.js, signals-ui.js, phone.js): mobile networks (three invented networks, 4G / 5G / 2G),
// Wi-Fi, broadcast radio (FM, DAB+) and satellite navigation (GPS, Galileo). Nothing here is measured: the check tests the models against their own stated formulas.
// Physics: free-space loss matches 32.45 + 20 log10(f MHz) + 20 log10(d km); a point in the open equals EIRP - resource elements + device gain - path loss - the stated
// clutter within 0.5 dB; indoors is worse than outdoors for every band; the building loss grows with frequency on the same path; behind the low-e glazing the level is lower
// than behind the same window OPEN by the glazing's stated loss; a room in the middle is worse than one facing the base station and moving the base station flips it; the
// multipath floor; Wi-Fi is strongest at an access point, falls with the walls, goes with the router or the power, and says "no internet" with the street line cut;
// GNSS: 48 (24 + 24) nominal satellites, azimuths from true north, 6 to 12 GPS satellites above the mask over a day, DOP of a hand-made geometry, lawn / ground floor /
// upper floor / 10 m above the roof; FM usable everywhere and weaker in the middle, DAB shows its cliff. The phone's screen text agrees with at(); the heat map is one
// draw call, finishes, updates when a window opens and clears on reset; nothing computes before first use; an idle page renders nothing with the overlay shown; every
// screen and panel says "simulated" in en, es and de; no text missing in es and de; the panel fits at 390 px; no page errors.
// Usage (one container, 4 GB): FZK_SYSTEMS_DIR=/systems node checks/check_building_signals.mjs   (the page is served on PGPORT, as the other check_building*.mjs)
import { launchBrowser } from "./_browser.mjs";
import { routeFzkData, FZK_ARGS } from "./_fzk_data.mjs";

const PORT = process.env.PGPORT || "8090";
const fails = [];
const check = (ok, what) => { if (!ok) fails.push(what); };
const ARGS = FZK_ARGS;
const near = (a, b, tol) => typeof a === "number" && Math.abs(a - b) <= tol;

async function openPage(browser, query, size) {
  const ctx = await browser.newContext({ viewport: size });
  const page = await ctx.newPage();
  const errs = [];
  page.on("pageerror", (e) => errs.push(String(e).slice(0, 200)));
  page.on("console", (m) => { if (m.type() === "error" && !/Failed to load resource/.test(m.text())) errs.push(m.text().slice(0, 200)); });
  await routeFzkData(page);
  await page.goto(`http://localhost:${PORT}/building.html${query}`, { waitUntil: "load" });
  await page.waitForFunction(() => window.reteBuilding && window.reteBuilding.ready && window.reteBuilding.signals, null, { timeout: 170000 });
  return { ctx, page, errs, ev: (f, a) => page.evaluate(f, a) };
}

const main = async () => {
  const browser = await launchBrowser({ args: ARGS });
  const { page, errs, ev } = await openPage(browser, "", { width: 1400, height: 820 });

  // ---- nothing computes before the first use; no panel, no overlay in the page
  const idle0 = await ev(() => { const a = window.reteBuilding; return { stats: a.signals.stats(), panel: !!document.getElementById("sigPanel"), plane: !!a.scene.getObjectByName("signalsOverlay"), api: ["at", "map", "params", "setParams", "reset", "satellites", "skyMask", "openPanel", "overlay"].filter((k) => typeof a.signals[k] !== "function"), phone: !!(a.tools && a.tools.list().some((t) => t.id === "phone")) }; });
  check(idle0.api.length === 0, "app.signals has the API: missing " + idle0.api.join());
  check(idle0.stats.at === 0 && idle0.stats.rays === 0 && idle0.stats.maps === 0 && !idle0.panel && !idle0.plane, "nothing computes and nothing is drawn before first use: " + JSON.stringify(idle0));
  await page.waitForTimeout(1500);
  check((await ev(() => window.reteBuilding.signals.stats())).at === 0, "still nothing computed after a while");

  // ---- the numbers of the check come from the page's own site and data
  const G = await ev(() => {
    const a = window.reteBuilding, S = a.signals, rooms = a.systems.rooms, DEG = 180 / Math.PI;
    const ctr = (r) => { const xs = r.polygon.map((q) => q[0]), ys = r.polygon.map((q) => q[1]); return [(Math.min(...xs) + Math.max(...xs)) / 2, (Math.min(...ys) + Math.max(...ys)) / 2]; };
    const rs = rooms.map((r) => ({ label: r.label, guid: r.guid, storey: r.storey, z0: r.z0, c: ctr(r) }));
    return { rooms: rs, north: a.sun.site.northAzimuthDeg, params: S.params(), ops: a.systems.openings.map((o) => ({ guid: o.guid, label: o.label, kind: o.kind, storey: o.storey, box: o.box, rooms: o.rooms, exterior: o.exterior, buildUp: o.buildUp })), DEG };
  });
  const ground = G.rooms.filter((r) => r.storey === 0), upper = G.rooms.filter((r) => r.storey === 1);
  const hall = G.rooms.find((r) => r.label === "Flur") || ground[0], kitchen = G.rooms.find((r) => /K.che/.test(r.label)) || ground[1], gallery = upper[0] || G.rooms[G.rooms.length - 1];
  const pt = (r) => [r.c[0], r.c[1], r.z0 + 1.3];
  const AT = (p, o) => ev(([p, o]) => window.reteBuilding.signals.at(p, Object.assign({ fading: false, noCache: true }, o)), [p, o || null]);

  // ---- free-space loss and the link budget
  const ph = await ev(() => ({ a: window.reteBuilding.signals.fspl(1800, 2), b: window.reteBuilding.signals.fspl(3600, 0.5) }));
  check(near(ph.a, 32.45 + 20 * Math.log10(1800) + 20 * Math.log10(2), 0.01) && near(ph.b, 32.45 + 20 * Math.log10(3600) + 20 * Math.log10(0.5), 0.01), "free-space loss = 32.45 + 20 log10(f MHz) + 20 log10(d km): " + JSON.stringify(ph));
  let lawn = null;
  for (const p of [[-8, 5, 1.3], [-9, 0, 1.3], [-9, 11, 1.3], [20, -4, 1.3], [20, 14, 1.3], [-6, -6, 1.3], [8, -8, 1.3]]) {
    const r = await AT(p, { what: ["mobile"] });
    if (r.mobile.every((n) => n.bands.every((b) => b.terms.building === 0 && b.terms.tree === 0))) { lawn = { p, r }; break; }
  }
  check(!!lawn, "there is a point on the lawn with a free path to all three base stations");
  if (lawn) {
    let worst = 0, fsErr = 0;
    for (const n of lawn.r.mobile) for (const b of n.bands) {
      const t = b.terms, want = t.eirp - t.nre + t.dev - t.fspl - t.clutter - t.tree - t.building - t.rain + t.fade;
      worst = Math.max(worst, Math.abs(b.rsrp - want)); fsErr = Math.max(fsErr, Math.abs(t.fspl - (32.45 + 20 * Math.log10(b.mhz) + 20 * Math.log10(b.distanceKm))));
    }
    check(worst <= 0.5 && fsErr <= 0.01, "outdoors in the open: RSRP = EIRP - 10 log10(RE) + device gain - free-space loss - clutter within 0.5 dB (worst " + worst.toFixed(2) + "), the path loss is the formula (" + fsErr.toFixed(3) + ")");
    // indoors is worse than outdoors for every band (the outdoor reference without trees)
    const inn = await AT(pt(hall), { what: ["mobile"] });
    const bad = [];
    for (const n of inn.mobile) for (const b of n.bands) { const o = lawn.r.mobile.find((x) => x.id === n.id).bands.find((x) => x.id === b.id); if (!(b.rsrp < o.rsrp && b.terms.building > 0)) bad.push(n.id + b.id); }
    check(bad.length === 0, "indoors (hall) is worse than outdoors for every band: " + bad.join());
    const A = inn.mobile.find((n) => n.id === "A").bands, by = (id) => A.find((b) => b.id === id).terms.building;
    check(by("nr3600") > by("lte1800") && by("lte1800") > by("nr700") - 0.01 && by("nr3600") > by("nr700"), "the building loss grows with frequency on the same path: 700 / 800 / 1800 / 3600 MHz = " + [by("nr700"), by("lte800"), by("lte1800"), by("nr3600")].map((v) => v.toFixed(1)).join(" / "));
    check(A.find((b) => b.id === "nr3600").rsrp < A.find((b) => b.id === "nr700").rsrp, "3.6 GHz is worse than 700 MHz indoors");
    check(inn.mobile.every((n) => n.bands.every((b) => ["direct", "detour", "floor"].includes(b.via) && b.terms.building <= G.params.floorCapDb + 0.01)), "the multipath floor: the entry loss never exceeds the stated cap of " + G.params.floorCapDb + " dB");
  }

  // ---- behind a low-e window: closed vs open, and the same data for the glazing
  const win = G.ops.find((o) => o.kind === "window" && o.storey === 0 && o.exterior !== false);
  const geo = await ev((w) => {
    const a = window.reteBuilding, S = a.signals, b = w.box, c = [(b[0][0] + b[1][0]) / 2, (b[0][1] + b[1][1]) / 2, (b[0][2] + b[1][2]) / 2];
    const room = a.systems.rooms.find((r) => r.guid === w.rooms[0]), xs = room.polygon.map((q) => q[0]), ys = room.polygon.map((q) => q[1]), rc = [(Math.min(...xs) + Math.max(...xs)) / 2, (Math.min(...ys) + Math.max(...ys)) / 2];
    let n = [c[0] - rc[0], c[1] - rc[1]]; if (Math.abs(n[0]) > Math.abs(n[1])) n = [Math.sign(n[0]), 0]; else n = [0, Math.sign(n[1])];
    const wd = Math.abs(n[0]) ? b[1][1] - b[0][1] : b[1][0] - b[0][0], tg = [-n[1], n[0]], p = [c[0] - n[0] * 0.5 + tg[0] * wd * 0.25, c[1] - n[1] * 0.5 + tg[1] * wd * 0.25, c[2]], heading = Math.atan2(n[0], n[1]) * 180 / Math.PI;
    return { p, bearing: (((heading - a.sun.site.northAzimuthDeg) % 360) + 360) % 360, glass: S.flatTable()["glass-double-lowe"], anchors: S.assumptions().materials.anchorsMhz };
  }, win);
  const aim = { networks: [{ id: "A", bearing: geo.bearing, distanceM: 1500, heightM: geo.p[2] }], detourDb: 80, floorCapDb: 120, foliageFactor: 0 };
  await ev((o) => window.reteBuilding.signals.setParams(o), aim);
  const closed = await AT(geo.p, { what: ["mobile"], networks: ["A"] });
  await ev((g) => { const a = window.reteBuilding; a.setState(g, "open", { instant: true }); a.settleStates(); }, win.guid);
  const opened = await AT(geo.p, { what: ["mobile"], networks: ["A"] });
  await ev((g) => window.reteBuilding.setState(g, "closed", { instant: true }), win.guid);
  const cb = closed.mobile[0].bands.find((b) => b.id === "nr3600"), ob = opened.mobile[0].bands.find((b) => b.id === "nr3600");
  const cw = cb.crosses.find((c) => c.guid === win.guid);
  // the stated loss of the glass at 3600 MHz: log-frequency interpolation of the table of the panel
  const lf = Math.log10(3600), an = geo.anchors, k = an.findIndex((f, i) => i < an.length - 1 && 3600 <= an[i + 1]), stated = geo.glass[k] + (geo.glass[k + 1] - geo.glass[k]) * (lf - Math.log10(an[k])) / (Math.log10(an[k + 1]) - Math.log10(an[k]));
  check(!!cw && near(cw.db, stated, 4) && near(cb.terms.building - ob.terms.building, stated, 4.5) && ob.rsrp - cb.rsrp > stated - 4.5, "behind the low-e window the 3.6 GHz level is lower than behind the same window open by about the glazing's stated loss (" + stated.toFixed(1) + " dB): window " + (cw && cw.db) + ", closed " + cb.terms.building + " open " + ob.terms.building);
  check(ob.terms.building < 3 && (ob.crosses.some((c) => c.guid === win.guid && c.note === "open") || ob.crosses.every((c) => c.guid !== win.guid)), "an open window removes its element's loss: " + ob.terms.building + " dB left");
  await ev(() => window.reteBuilding.signals.reset());

  // ---- the middle of the house vs the side facing the base station; moving the base station flips it
  const xr = ground.slice().sort((p, q) => p.c[0] - q.c[0]), east = xr[xr.length - 1], west = xr[0], mid = ground.slice().sort((p, q) => Math.abs(p.c[0] - (east.c[0] + west.c[0]) / 2) - Math.abs(q.c[0] - (east.c[0] + west.c[0]) / 2))[0];
  const bEast = (((90 - G.north) % 360) + 360) % 360;
  const rs = async (b) => { await ev((o) => window.reteBuilding.signals.setParams(o), { networks: [{ id: "A", bearing: b, distanceM: 2000, heightM: 35 }], detourDb: 80, floorCapDb: 120, foliageFactor: 0 }); const g = async (r) => (await AT(pt(r), { what: ["mobile"], networks: ["A"] })).mobile[0].bands.find((x) => x.id === "nr3600").rsrp; return { e: await g(east), m: await g(mid), w: await g(west) }; };
  const r1 = await rs(bEast), r2 = await rs((bEast + 180) % 360);
  check(r1.e > r1.m && r1.e > r1.w, "a base station to the east: the east room (" + east.label + ") is better than the middle (" + mid.label + ") and the west room: " + JSON.stringify(r1));
  check(r2.w > r2.e && r2.w > r2.m, "the base station moved to the west flips it: the west room (" + west.label + ") is now better: " + JSON.stringify(r2));
  await ev(() => window.reteBuilding.signals.reset());

  // ---- Wi-Fi: strongest at an access point, falls with the walls, goes with the router and the power, no internet with the street line cut
  const ap = await ev(() => { const a = window.reteBuilding, n = a.systems.nodes.find((x) => x.id === "ap-eg"); return n ? n.p : null; });
  if (ap) {
    const near1 = await AT([ap[0], ap[1], ap[2] - 0.7], { what: ["wifi"] });
    const far1 = await AT(pt(G.rooms.find((r) => r.label === "Schlafzimmer") || ground[ground.length - 1]), { what: ["wifi"] });
    const nb = near1.wifi.aps.find((x) => x.id === "ap-eg").bands.find((b) => b.band === "5"), fb = far1.wifi.aps.find((x) => x.id === "ap-eg").bands.find((b) => b.band === "5");
    check(nb.rssi > fb.rssi + 3 && fb.wallDb > 0 && nb.rssi > -55, "Wi-Fi is strongest next to the access point (" + nb.rssi + " dBm) and falls with distance and walls (" + fb.rssi + " dBm, walls " + fb.wallDb + " dB)");
    check(near1.wifi.serving && near1.wifi.serving.ap === "ap-eg" && near1.wifi.serving.internet === true, "the phone connects to the access point beside it, with internet");
    const sc = {};
    for (const id of ["power-cut", "router-off", "phone-line-cut"]) sc[id] = await ev(async ([id, p]) => { const a = window.reteBuilding; a.svc.applyScenario(id); const w = a.signals.at(p, { what: ["wifi"], noCache: true, fading: false }).wifi; a.svc.resetStates(); return { srv: w.serving, up: w.uplink, powered: w.aps.map((x) => x.powered) }; }, [id, [ap[0], ap[1], ap[2] - 0.7]]);
    check(sc["power-cut"].srv === null && sc["router-off"].srv === null, "Wi-Fi disappears with the power cut and with the router off: " + JSON.stringify([sc["power-cut"].powered, sc["router-off"].powered]));
    check(sc["phone-line-cut"].srv && sc["phone-line-cut"].srv.internet === false && /telephone/.test(sc["phone-line-cut"].srv.why), "with the street line cut the access point stays powered and the phone says no internet: " + JSON.stringify(sc["phone-line-cut"].srv));
    const back = await AT([ap[0], ap[1], ap[2] - 0.7], { what: ["wifi"] });
    check(back.wifi.serving && back.wifi.serving.internet, "the scenario is undone and Wi-Fi is back");
  } else check(false, "the data has the access point ap-eg");

  // ---- satellites: nominal constellations, true north, DOP, lawn / ground / upper floor / above the roof
  const sat = await ev(() => {
    const a = window.reteBuilding, S = a.signals, all = S.satellites({ date: "2026-11-29", time: 12 }), north = a.sun.site.northAzimuthDeg, DEG = 180 / Math.PI;
    let worst = 0; for (const s of all) { const h = ((Math.atan2(s.dir[0], s.dir[1]) * DEG % 360) + 360) % 360, want = (s.az + north) % 360, d = Math.abs(((h - want + 540) % 360) - 180); worst = Math.max(worst, d); }
    const south = all.slice().sort((p, q) => Math.abs(p.az - 180) - Math.abs(q.az - 180))[0], hs = ((Math.atan2(south.dir[0], south.dir[1]) * DEG % 360) + 360) % 360;
    S.setParams({ gnss: { galileo: false } });
    const counts = []; for (let h = 0; h < 24; h += 0.5) counts.push(S.satellites({ date: "2026-11-29", time: h }).filter((s) => s.el >= 5).length);
    const gps = S.satellites({ date: "2026-11-29", time: 12 }).length;
    S.setParams({ gnss: { galileo: true } });
    const both = []; for (let h = 0; h < 24; h += 3) both.push(S.satellites({ date: "2026-11-29", time: h }).filter((s) => s.el >= 5).length);
    const dop = S.dopOf([{ az: 0, el: 90 }, { az: 0, el: 30 }, { az: 120, el: 30 }, { az: 240, el: 30 }]);
    const flat = S.dopOf([{ az: 0, el: 10 }, { az: 90, el: 10 }, { az: 180, el: 10 }]);
    return { n: all.length, systems: [...new Set(all.map((s) => s.system))], elOk: all.every((s) => s.el >= -90 && s.el <= 90 && s.az >= 0 && s.az < 360), worst, south: { az: south.az, h: hs, north }, counts, gps, both, dop, flat };
  });
  check(sat.n === 48 && sat.systems.join() === "GPS,Galileo" && sat.elOk, "satellites() returns 24 GPS + 24 Galileo with elevations in [-90, 90] and azimuths in [0, 360): " + sat.n);
  check(sat.gps === 24, "GPS alone is 24 satellites");
  check(sat.worst < 0.01 && near(((sat.south.h - sat.south.az - sat.south.north) % 360 + 540) % 360 - 180, 0, 0.01), "azimuths use true north: the model heading is the azimuth + " + sat.south.north.toFixed(1) + " degrees (worst error " + sat.worst.toFixed(4) + ")");
  check(Math.min(...sat.counts) >= 6 && Math.max(...sat.counts) <= 12, "6 to 12 GPS satellites above the 5 degree mask over a whole day: " + Math.min(...sat.counts) + " to " + Math.max(...sat.counts));
  check(Math.min(...sat.both) >= 11 && Math.max(...sat.both) <= 24, "GPS + Galileo above the mask: " + sat.both.join(","));
  check(near(sat.dop.hdop, 4 / 3, 0.001) && near(sat.dop.vdop, 4 / Math.sqrt(3), 0.001) && near(sat.dop.pdop, 8 / 3, 0.001) && near(sat.dop.tdop, Math.sqrt(7 / 3), 0.001) && near(sat.dop.gdop, Math.sqrt(2 / 1.125 + 4 / 0.75 + 1.75 / 0.75), 0.001), "DOP of a hand-made 4-satellite geometry (zenith + 3 at 30 degrees): HDOP 4/3, VDOP 4/sqrt(3), PDOP 8/3, TDOP sqrt(7/3): " + JSON.stringify(sat.dop));
  check(sat.flat === null, "three satellites give no DOP");
  const L = await AT([-8, 5, 1.3], { what: ["gnss"] }), K = await AT(pt(kitchen), { what: ["gnss"] }), H = await AT(pt(hall), { what: ["gnss"] }), U = await AT(pt(gallery), { what: ["gnss"] });
  const roofTop = await AT([6.5, 5, 16.5], { what: ["gnss"] });
  check(L.gnss.tracked >= 6 && L.gnss.dop && L.gnss.dop.hdop < 2.5 && L.gnss.fix, "on the lawn at least 6 satellites are tracked and HDOP < 2.5: " + L.gnss.tracked + " / " + (L.gnss.dop && L.gnss.dop.hdop));
  check(H.gnss.tracked < L.gnss.tracked && (!H.gnss.fix || H.gnss.dop.hdop > L.gnss.dop.hdop), "in the middle of the ground floor fewer satellites are tracked and the HDOP is larger or there is no fix: " + H.gnss.tracked + " vs " + L.gnss.tracked);
  check(U.gnss.tracked > H.gnss.tracked && U.gnss.tracked > K.gnss.tracked, "the upper floor under the roof is better than the ground floor: " + U.gnss.tracked + " vs " + H.gnss.tracked + " / " + K.gnss.tracked);
  check(roofTop.gnss.tracked === roofTop.gnss.visible && roofTop.gnss.tracked === L.gnss.visible, "flying 10 m above the roof gives the full open-sky count: " + roofTop.gnss.tracked + " of " + roofTop.gnss.visible);
  const mask = await ev((p) => { const m = window.reteBuilding.signals.skyMask(p); return { open: m.openFraction, n: m.loss.length }; }, pt(hall));
  const maskOut = await ev(() => window.reteBuilding.signals.skyMask([-8, 5, 1.3]).openFraction);
  check(mask.open < maskOut - 0.3 && maskOut > 0.7, "the sky mask from the hall is mostly blocked, from the lawn mostly open: " + mask.open + " / " + maskOut);

  // ---- radio: FM usable in every room and weaker in the middle; DAB shows its cliff
  const fm = [];
  for (const r of G.rooms) { const x = await AT(pt(r), { what: ["radio"] }); fm.push({ r: r.label, q: x.radio.fm.quality, f: x.radio.fm.fieldDbuvm }); }
  const outFm = (await AT([-8, 5, 1.3], { what: ["radio"] })).radio.fm.fieldDbuvm;
  check(fm.every((x) => x.q === "stereo" || x.q === "mono"), "FM is usable in every room: " + fm.map((x) => x.r + " " + x.f + " " + x.q).join(", "));
  check(Math.min(...fm.map((x) => x.f)) < outFm - 2 && fm.find((x) => x.r === hall.label).f < Math.max(...fm.map((x) => x.f)), "FM is weaker indoors, weakest in the middle of the house: out " + outFm + ", hall " + fm.find((x) => x.r === hall.label).f);
  const dq = await ev((p) => { const S = window.reteBuilding.signals, out = []; let erp = 10; for (let i = 0; i < 30; i++) { S.setParams({ radio: { dab: { erpKw: erp } } }); const r = S.at(p, { what: ["radio"], fading: false, noCache: true }).radio.dab; out.push(r.quality + ":" + r.dropoutPct); erp *= 0.7; } S.reset(); return out; }, pt(kitchen));
  const seq = dq.map((s) => s.split(":")[0]);
  check(seq[0] === "fine" && seq.includes("dropouts") && seq[seq.length - 1] === "none" && seq.indexOf("dropouts") < seq.lastIndexOf("fine") + 4 && seq.indexOf("none") > seq.indexOf("dropouts"), "DAB shows the cliff as the power falls: fine, then drop-outs, then none: " + seq.join(" "));

  // ---- the phone: held in first person, its screen text agrees with at()
  await ev(() => { const a = window.reteBuilding; return a.walk.enter({ x: 2.5, y: 2.15, storey: 0, yaw: 1.2 }); });
  await page.waitForFunction(() => window.reteBuilding.tools && window.reteBuilding.tools.list().some((t) => t.id === "phone"), null, { timeout: 30000 }).catch(() => {});
  const hasPhone = await ev(() => !!(window.reteBuilding.tools && window.reteBuilding.tools.list().some((t) => t.id === "phone")));
  check(hasPhone, "the phone is on the hotbar (page 2) once first person has started");
  if (hasPhone) {
    await ev(() => window.reteBuilding.tools.select("phone"));
    const screens = {};
    for (const id of ["home", "field", "wifi", "gps", "radio", "speed"]) { await ev((i) => window.reteBuilding.signals.phone.app(i), id); screens[id] = await ev(() => window.reteBuilding.tools.screenFor("phone")); }
    const rd = await ev(() => { const a = window.reteBuilding, r = a.signals.phone.reading(), p = r.point; return { sim: (({ id, tech, bars, serving }) => ({ id, tech, bars, rsrp: serving && serving.rsrp, mhz: serving && serving.mhz }))(r.sim), at: (({ id, tech, bars }) => ({ id, tech, bars }))(a.signals.at(p, { what: ["mobile", "wifi", "radio", "gnss"] }).sim), gn: { tracked: r.gnss.tracked, visible: r.gnss.visible } }; });
    const home = (screens.home && screens.home.text || []).join(" | ");
    check(rd.sim.tech === rd.at.tech && rd.sim.bars === rd.at.bars, "the phone's reading agrees with at(): " + JSON.stringify(rd));
    check(home.includes(rd.sim.tech === "no service" ? "No service" : rd.sim.tech) && home.includes(rd.sim.bars === 1 ? "1 bar" : rd.sim.bars + " bars"), "the phone's home screen shows the serving technology and the bars of at(): " + home.slice(0, 200));
    check(Object.entries(screens).every(([k, s]) => s && s.text.some((l) => /SIMULATED/.test(l))), "every phone screen says SIMULATED: " + Object.entries(screens).filter(([k, s]) => !s || !s.text.some((l) => /SIMULATED/.test(l))).map(([k]) => k).join());
    check((screens.gps.text.join(" ")).includes(rd.gn.tracked + "/" + rd.gn.visible), "the GPS screen shows the satellites tracked and visible of at(): " + screens.gps.text.join(" | ").slice(0, 160));
    check(/FM/.test(screens.radio.text.join(" ")) && /DAB/.test(screens.radio.text.join(" ")), "the radio screen shows FM and DAB");
    await ev(() => window.reteBuilding.signals.phone.app("home"));
    const used = await ev(() => { const a = window.reteBuilding; a.tools.clearMeasurements(); const rec = a.tools.use(); return { rec: rec && { tool: rec.tool, text: rec.text, tag: rec.tag, room: rec.room }, n: a.tools.measurements().length }; });
    check(used.rec && used.rec.tool === "phone" && /simulated/.test(used.rec.text) && used.rec.tag === "simulated" && used.n === 1, "a click logs a sample to the Measurements list, marked simulated: " + JSON.stringify(used.rec));
    await ev(() => window.reteBuilding.tools.select("hand"));
  }
  await ev(() => window.reteBuilding.walk.leave());

  // ---- the heat map: one draw call, finishes, updates when a window opens, clears on reset, an idle page renders nothing
  const terrace = G.ops.find((o) => /Terrassen/.test(o.label));
  const tb = terrace ? await ev((t) => { const a = window.reteBuilding, b = t.box, c = [(b[0][0] + b[1][0]) / 2, (b[0][1] + b[1][1]) / 2], room = a.systems.rooms.find((r) => r.guid === t.rooms[0]), xs = room.polygon.map((q) => q[0]), ys = room.polygon.map((q) => q[1]), rc = [(Math.min(...xs) + Math.max(...xs)) / 2, (Math.min(...ys) + Math.max(...ys)) / 2]; let n = [c[0] - rc[0], c[1] - rc[1]]; if (Math.abs(n[0]) > Math.abs(n[1])) n = [Math.sign(n[0]), 0]; else n = [0, Math.sign(n[1])]; return (((Math.atan2(n[0], n[1]) * 180 / Math.PI - a.sun.site.northAzimuthDeg) % 360) + 360) % 360; }, terrace) : 0;
  await ev((b) => window.reteBuilding.signals.setParams({ networks: [{ id: "A", bearing: b, distanceM: 1200, heightM: 12 }], foliageFactor: 0 }), tb);
  const m1 = await ev(async () => { const a = window.reteBuilding; await a.signals.overlay("rsrp:A:nr3600", { storey: 0 }); const info = a.signals.overlayInfo(); const g = await a.signals.map("rsrp:A:nr3600", 0); let n = 0, fin = 0; for (let i = 0; i < g.values.length; i++) if (g.kind[i] === 2) { n++; if (Number.isFinite(g.values[i])) fin++; } return { info, n, fin, done: g.done, summary: g.summary, v: Array.from(g.values) }; });
  check(m1.info.on && m1.info.planes === 1 && m1.info.drawCalls === 1 && m1.done && m1.n > 150 && m1.fin === m1.n, "the heat map is one textured plane, finishes, and every indoor cell has a finite value: " + JSON.stringify({ info: m1.info, n: m1.n, fin: m1.fin }));
  check(m1.summary && m1.summary.min < m1.summary.max && m1.summary.simulated === true, "the map summary is labelled simulated with a range: " + JSON.stringify(m1.summary));
  if (terrace) {
    const m2 = await ev(async (guid) => { const a = window.reteBuilding; a.setState(guid, "open", { instant: true }); a.settleStates(); await new Promise((r) => setTimeout(r, 400)); const t0 = performance.now(); while (a.signals.busy() && performance.now() - t0 < 60000) await new Promise((r) => setTimeout(r, 100)); const g = await a.signals.map("rsrp:A:nr3600", 0); a.setState(guid, "closed", { instant: true }); return { v: Array.from(g.values), kind: Array.from(g.kind), done: g.done }; }, terrace.guid);
    let changed = 0, up = 0; for (let i = 0; i < m2.v.length; i++) if (m2.kind[i] === 2 && Number.isFinite(m1.v[i]) && Number.isFinite(m2.v[i])) { if (Math.abs(m2.v[i] - m1.v[i]) > 3) changed++; if (m2.v[i] > m1.v[i] + 3) up++; }
    check(m2.done && changed >= 3 && up >= 3, "opening the terrace door updates the map around it (cells changed by more than 3 dB: " + changed + ", improved: " + up + ")");
  } else check(false, "the data has the terrace door");
  await page.waitForTimeout(500);
  const idle = await ev(async () => { const a = window.reteBuilding; a.scenery && a.scenery.set({ animate: false }); let quiet = 0, t0 = performance.now(); while (quiet < 5 && performance.now() - t0 < 60000) { quiet = a.signals.busy() ? 0 : quiet + 1; await new Promise((r) => setTimeout(r, 150)); } await new Promise((r) => setTimeout(r, 600)); const f0 = a.frameCount; await new Promise((r) => setTimeout(r, 1500)); return { f0, f1: a.frameCount, on: a.signals.overlayInfo().on }; });
  check(idle.on && idle.f1 === idle.f0, "an idle page renders nothing with the overlay shown and animation off: " + idle.f0 + " -> " + idle.f1);
  const sv = await ev(async () => { const a = window.reteBuilding, S = a.signals, t0 = performance.now(); while ((S.busy() || !S.stateVariables().every((v) => { try { return a.statevars.has(v); } catch { return false; } })) && performance.now() - t0 < 40000) await new Promise((r) => setTimeout(r, 200)); const out = {}; for (const v of S.stateVariables()) { out[v] = a.systems.rooms.map((r) => { try { return a.statevars.getValue(v, r.guid); } catch (e) { return String(e); } }); } return { ids: S.stateVariables(), out }; });
  check(sv.ids.length === 3 && sv.ids.every((v) => Array.isArray(sv.out[v])), "three simulated state variables for the rooms are registered at first use: " + sv.ids.join());
  await ev(() => window.reteBuilding.reset("view"));
  const cl = await ev(() => ({ on: window.reteBuilding.signals.overlayInfo().on, plane: !!window.reteBuilding.scene.getObjectByName("signalsOverlay") }));
  check(!cl.on && !cl.plane, "reset clears the overlay: " + JSON.stringify(cl));
  const rst = await ev(() => { const S = window.reteBuilding.signals; S.setParams({ radio: { fm: { erpKw: 5 } } }); window.reteBuilding.reset("simulation"); return S.params().radio.fm.erpKw; });
  check(rst === 50, "reset('simulation') puts the what-ifs back: " + rst);
  check(errs.length === 0, "no page errors: " + errs.join(" | "));

  // ---- Spanish at 390 px and German: every screen and panel says simulated, nothing missing, the panel fits
  const text = { en: "simulated", es: "simulad", de: "simuliert" };
  const langs = {};
  for (const [lang, size] of [["es", { width: 390, height: 780 }], ["de", { width: 1100, height: 800 }]]) {
    const L2 = await openPage(browser, "?lang=" + lang, size);
    const r = await L2.ev(async ([lang]) => {
      const a = window.reteBuilding, I = await import("/building/i18n.js"), out = { tabs: {} };
      const src = (await Promise.all(["signals.js", "signals-ui.js", "phone.js"].map((f) => fetch("/building/" + f).then((x) => x.text())))).join("\n");
      for (const tab of ["here", "map", "assume"]) { a.signals.openPanel(tab); await new Promise((r) => setTimeout(r, 250)); const p = document.getElementById("sigPanel"); out.tabs[tab] = { text: p.innerText, w: p.getBoundingClientRect().toJSON() }; }
      await a.signals.overlay("bars:best", { storey: 0 }); out.legend = document.getElementById("sigLegend") ? document.getElementById("sigLegend").innerText : ""; a.signals.overlay(null);
      await a.walk.enter({ x: 2.5, y: 2.15, storey: 0, yaw: 1.2 }); const t0 = performance.now(); while (!(a.tools && a.tools.list().some((t) => t.id === "phone")) && performance.now() - t0 < 20000) await new Promise((r) => setTimeout(r, 100));
      a.tools.select("phone"); out.screens = {};
      for (const id of a.signals.phone.apps) { a.signals.phone.app(id); out.screens[id] = (a.tools.screenFor("phone") || { text: [] }).text.join(" | "); }
      out.desc = a.tools.list().find((t) => t.id === "phone").description; a.walk.leave();
      out.missing = [...I.missing].filter((k) => src.includes("t('" + k.replace(/'/g, "\\'") + "'")); out.vw = innerWidth; out.sw = document.documentElement.scrollWidth;
      return out;
    }, [lang]);
    langs[lang] = r;
    const re = new RegExp(text[lang], "i");
    check(Object.values(r.tabs).every((t) => re.test(t.text)), lang + ": every tab of the panel says simulated");
    check(re.test(r.legend), lang + ": the legend says simulated: " + r.legend.slice(0, 80));
    check(Object.entries(r.screens).every(([k, s]) => new RegExp(lang === "es" ? "SIMULADO" : "SIMULIERT").test(s)), lang + ": every phone screen says simulated: " + Object.entries(r.screens).filter(([k, s]) => !new RegExp(lang === "es" ? "SIMULADO" : "SIMULIERT").test(s)).map(([k]) => k).join());
    check(re.test(r.desc), lang + ": the instrument's description says simulated");
    check(r.missing.length === 0, lang + ": no text of the signals is missing a translation: " + r.missing.slice(0, 6).join(" | "));
    if (size.width === 390) check(Object.values(r.tabs).every((t) => t.w.left >= -1 && t.w.right <= r.vw + 1) && r.sw <= r.vw + 1, "390 px: the panel fits the viewport (" + Object.values(r.tabs).map((t) => Math.round(t.w.left) + ".." + Math.round(t.w.right)).join(" ") + " of " + r.vw + ", page width " + r.sw + ")");
    check(L2.errs.length === 0, lang + ": no page errors: " + L2.errs.join(" | "));
    await L2.ctx.close();   // one language page at a time beside the English one (three whole pages in one browser of a 4 GB container)
  }
  const en = await ev(async () => { const a = window.reteBuilding; a.signals.openPanel("here"); const p = document.getElementById("sigPanel").innerText; a.signals.closePanel(); return p; });
  check(/SIMULATED/.test(en), "en: the panel says SIMULATED");

  const pass = fails.length === 0;
  console.log(JSON.stringify({ verdict: pass ? "PASS" : "FAIL", fails, es: langs.es && langs.es.screens.home, de: langs.de && langs.de.screens.home }, null, 2));
  await browser.close();
  process.exit(pass ? 0 : 1);
};
main().catch((e) => { console.log(JSON.stringify({ verdict: "FAIL", fails: [...fails, "crashed: " + String((e && e.stack) || e).slice(0, 500)] }, null, 2)); process.exit(1); });
