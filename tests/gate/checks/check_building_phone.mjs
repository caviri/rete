// The FZK-Haus page on a phone (docs/building/scene.js quality and framing, small-screen.js, batch.js proxies, the still level of scenery.js).
// A phone here is Chromium's emulation of one: 412 x 915 CSS px at 2.625 device pixels, touch, a mobile user agent.
// What is checked: it starts at quality low, automatically, drawing at 1 or 1.5 device pixels; the note that a desktop shows more is there, in
// Spanish too, closes, and stays closed after a reload; with nobody touching it the page draws no frame at low (the flag, the vane, the weather
// station and the flow pulses stand still) and draws again at medium; the house fits the width of the portrait screen; the page does not scroll
// sideways; a tap position still picks an element although the pick proxies are on a layer no camera draws, and they hold no GPU geometry; a
// one-finger drag turns the camera. On a desktop: no note, not a phone. Without WebGL the page says so in words. No page errors.
import { launchBrowser } from "./_browser.mjs";
import { routeFzkData, FZK_ARGS } from "./_fzk_data.mjs";
import shellPack from "../../../docs/building/i18n/shell.js";

const PORT = process.env.PGPORT || "8090";
const fails = [], M = {};
const check = (ok, what) => { if (!ok) fails.push(what); };
const NOTE = "This page works on a phone, but it is made for a bigger screen. On a desktop you get the panels side by side, the keyboard and sharper 3D.";
const NOGL = "This browser or device could not start 3D drawing (WebGL). Try another browser, or open the page on a desktop computer.";
const PHONE = { viewport: { width: 412, height: 915 }, deviceScaleFactor: 2.625, isMobile: true, hasTouch: true,
  userAgent: "Mozilla/5.0 (Linux; Android 14; Pixel 8) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Mobile Safari/537.36" };

const main = async () => {
  const browser = await launchBrowser({ args: FZK_ARGS });
  async function open(opts, query = "", { ready = true, init = null } = {}) {
    const ctx = await browser.newContext(opts), page = await ctx.newPage(), errs = [];
    page.on("pageerror", (e) => errs.push(String(e).slice(0, 300)));
    page.on("console", (m) => { if (m.type() === "error" && !/Failed to load resource|404|WebGL/.test(m.text())) errs.push("console: " + m.text().slice(0, 300)); });
    if (init) await page.addInitScript(init);
    await routeFzkData(page);
    const go = async () => { await page.goto(`http://localhost:${PORT}/building.html${query}`, { waitUntil: "load" }); if (ready) await page.waitForFunction(() => window.reteBuilding && window.reteBuilding.ready, null, { timeout: 240000 }); };
    await go();
    return { ctx, page, errs, go, ev: (f, a) => page.evaluate(f, a) };
  }
  const frames = (ev, ms) => ev(async (t) => { const A = window.reteBuilding, f = A.frameCount; await new Promise((r) => setTimeout(r, t)); return A.frameCount - f; }, ms);

  // ---------- the phone ----------
  const p = await open(PHONE);
  await p.page.waitForTimeout(3000);
  const st = await p.ev(() => { const A = window.reteBuilding, R = A.renderer, n = document.getElementById("phoneNote");
    return { phone: A.isPhone(), quality: A.getQuality(), auto: A.getQualityAuto(), pr: R.getPixelRatio(), cores: navigator.hardwareConcurrency, shadows: R.shadowMap.enabled, note: n ? n.querySelector("p").textContent : null,
      still: A.scenery.get().still, geoms: R.info.memory.geometries, scrollW: document.documentElement.scrollWidth, innerW: innerWidth, small: A.smallScreen && A.smallScreen.phone }; });
  M.phone = st;
  check(st.phone === true && st.small === true, "the emulated phone is a phone for the page: " + JSON.stringify(st));
  check(st.quality === "low" && st.auto === true && st.shadows === false && st.still === true, "a phone starts at low, automatically, without shadows, still: " + JSON.stringify(st));
  check(st.pr === (st.cores >= 6 ? 1.5 : 1), `low draws at 1.5 device pixels on a dense screen with 6 cores or more, else at 1: ${st.pr} with ${st.cores} cores`);
  check(st.note === NOTE, "the note is shown: " + st.note);
  check(st.scrollW <= st.innerW, `the page does not scroll sideways: ${st.scrollW} > ${st.innerW}`);
  check(st.geoms < 1200, "the pick proxies hold no GPU geometry (2,154 geometries before, about 600 now): " + st.geoms);
  // idle: nothing draws
  M.idleFrames = await frames(p.ev, 3000);
  check(M.idleFrames === 0, "an idle phone page draws no frame in 3 s at low: " + M.idleFrames);
  // medium moves again, low stops again
  await p.ev(() => window.reteBuilding.setQuality("medium")); await p.page.waitForTimeout(600);
  M.mediumFrames = await frames(p.ev, 2000);
  await p.ev(() => window.reteBuilding.setQuality("low")); await p.page.waitForTimeout(1500);
  M.lowAgainFrames = await frames(p.ev, 2500);
  check(M.mediumFrames > 5, "at medium the scenery moves again: " + M.mediumFrames + " frames in 2 s");
  check(M.lowAgainFrames === 0, "back at low the page is still again: " + M.lowAgainFrames);
  // the house fits the width
  const fit = await p.ev(() => { const A = window.reteBuilding; A.frameAll(true); A.renderNow(); const b = A.houseBox, r = A.renderer.domElement.getBoundingClientRect(); let lo = 1e9, hi = -1e9, T = A.camera.position.constructor;
    for (const x of [b.min.x, b.max.x]) for (const y of [b.min.y, b.max.y]) for (const z of [b.min.z, b.max.z]) { const v = new T(x, y, z).project(A.camera), px = (v.x + 1) / 2 * r.width; lo = Math.min(lo, px); hi = Math.max(hi, px); }
    return { lo: Math.round(lo), hi: Math.round(hi), w: Math.round(r.width), aspect: +A.camera.aspect.toFixed(3) }; });
  M.fit = fit;
  check(fit.aspect < 1 && fit.lo >= 0 && fit.hi <= fit.w && fit.hi - fit.lo > fit.w * 0.5, "the house fits the width of the portrait view and fills more than half of it: " + JSON.stringify(fit));
  // picking through the proxy layer
  const pick = await p.ev(() => { const A = window.reteBuilding, r = A.renderer.domElement.getBoundingClientRect(); const h = A.pickAt(r.left + r.width / 2, r.top + r.height / 2); return h ? { id: h.id } : null; });
  M.pick = pick;
  check(pick && typeof pick.id === "string" && pick.id.length > 0, "the middle of the view picks an element of the house: " + JSON.stringify(pick));
  // a one-finger drag turns the camera
  await p.ev(() => { const n = document.getElementById("phoneNote"); if (n) n.querySelector("button").click(); });
  const cam0 = await p.ev(() => window.reteBuilding.camera.position.toArray());
  const cdp = await p.ctx.newCDPSession(p.page), touch = (type, x, y) => cdp.send("Input.dispatchTouchEvent", { type, touchPoints: type === "touchEnd" ? [] : [{ x, y, id: 1 }] });
  await touch("touchStart", 200, 450); for (let i = 1; i <= 12; i++) { await touch("touchMove", 200 + i * 8, 450); await p.page.waitForTimeout(20); } await touch("touchEnd"); await p.page.waitForTimeout(500);
  const cam1 = await p.ev(() => window.reteBuilding.camera.position.toArray());
  M.dragMoved = +Math.hypot(cam1[0] - cam0[0], cam1[1] - cam0[1], cam1[2] - cam0[2]).toFixed(2);
  check(M.dragMoved > 0.5, "a one-finger drag turns the camera: it moved " + M.dragMoved + " m");
  // closed stays closed
  const closed = await p.ev(() => ({ gone: !document.getElementById("phoneNote"), key: localStorage.getItem("fzk.phoneNote") }));
  await p.go(); await p.page.waitForTimeout(1500);
  const again = await p.ev(() => !!document.getElementById("phoneNote"));
  check(closed.gone && closed.key === "1" && again === false, "Close removes the note and it does not come back after a reload: " + JSON.stringify({ closed, again }));
  check(p.errs.length === 0, "no page errors on the phone: " + p.errs.join(" | "));
  await p.ctx.close();

  // ---------- Spanish ----------
  const es = await open({ ...PHONE, locale: "es" }, "?lang=es");
  await es.page.waitForTimeout(1500);
  const esNote = await es.ev(() => { const n = document.getElementById("phoneNote"); return n ? [n.querySelector("p").textContent, n.querySelector("button").textContent] : null; });
  check(esNote && esNote[0] === shellPack.es[NOTE] && esNote[0] !== NOTE && esNote[1] === shellPack.es.Close, "the note in Spanish: " + JSON.stringify(esNote));
  check(typeof shellPack.de[NOTE] === "string" && shellPack.de[NOTE] !== NOTE && typeof shellPack.de[NOGL] === "string", "the German pack has the note and the WebGL message");
  check(es.errs.length === 0, "no page errors in Spanish: " + es.errs.join(" | "));
  await es.ctx.close();

  // ---------- a desktop ----------
  const d = await open({ viewport: { width: 1300, height: 850 } });
  await d.page.waitForTimeout(1500);
  const ds = await d.ev(() => { const A = window.reteBuilding; return { phone: A.isPhone(), note: !!document.getElementById("phoneNote"), quality: A.getQuality(), aspect: +A.camera.aspect.toFixed(2) }; });
  M.desktop = ds;
  check(ds.phone === false && ds.note === false && ds.quality !== "low", "a desktop is not a phone and gets no note: " + JSON.stringify(ds));
  check(d.errs.length === 0, "no page errors on the desktop: " + d.errs.join(" | "));
  await d.ctx.close();

  // ---------- no WebGL ----------
  const g = await open(PHONE, "", { ready: false, init: () => { const f = HTMLCanvasElement.prototype.getContext; HTMLCanvasElement.prototype.getContext = function (type, ...a) { return /webgl/i.test(String(type)) ? null : f.call(this, type, ...a); }; } });
  await g.page.waitForFunction((t) => (document.getElementById("lmsg") || {}).textContent === t, NOGL, { timeout: 60000 }).catch(() => {});
  M.noWebgl = await g.ev(() => (document.getElementById("lmsg") || {}).textContent);
  check(M.noWebgl === NOGL, "without WebGL the page says so in words: " + M.noWebgl);
  await g.ctx.close();

  await browser.close();
  const pass = fails.length === 0;
  console.log(JSON.stringify({ verdict: pass ? "PASS" : "FAIL", measured: M, fails }, null, 2));
  process.exit(pass ? 0 : 1);
};
main().catch((e) => { console.log(JSON.stringify({ verdict: "FAIL", error: String((e && e.stack) || e).slice(0, 800), fails }, null, 2)); process.exit(1); });
