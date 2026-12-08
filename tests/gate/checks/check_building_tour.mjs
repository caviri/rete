// The guided tour (docs/building/tour.js, command tour.start, About menu, WebMCP start_tour and get_tour, pack i18n/tour.js).
// It does not start by itself. start() shows a card with "Step 1 of N" and a ring round the control of the step; next() through every step changes the
// card's text, the steps that move the camera move it, a step's own state is there (the evening sun, x-ray, RCD 1 tripped, a ready query with its
// answer, rain labelled simulated, first person in the living room, the rings of the last one); back puts the state of the step before; the arrows
// and Esc work; Esc closes and the page is as it was (x-ray, layers, scenario, weather what-if, sun, states, panels, result, mode, camera);
// the card stays out of the middle of the 3D view and at the bottom above the rail on a narrow screen; with reduced motion the camera jumps; in
// Spanish the card is Spanish and the German pack has every key; no page errors.
import { launchBrowser } from "./_browser.mjs";
import { routeFzkData, FZK_ARGS } from "./_fzk_data.mjs";
import tourPack from "../../../docs/building/i18n/tour.js";

const PORT = process.env.PGPORT || "8090";
const fails = [], M = {};
const check = (ok, what) => { if (!ok) fails.push(what); };

const main = async () => {
  const browser = await launchBrowser({ args: FZK_ARGS });
  async function open(query, opts) {
    const ctx = await browser.newContext({ viewport: { width: 1300, height: 820 }, ...(opts || {}) }), page = await ctx.newPage(), errs = [];
    page.on("pageerror", (e) => errs.push(String(e).slice(0, 300)));
    page.on("console", (m) => { if (m.type() === "error" && !/Failed to load resource|404/.test(m.text())) errs.push("console: " + m.text().slice(0, 300)); });
    await routeFzkData(page);
    await page.goto(`http://localhost:${PORT}/building.html${query}`, { waitUntil: "load" });
    await page.waitForFunction(() => window.reteBuilding && window.reteBuilding.ready, null, { timeout: 240000 });
    await page.waitForTimeout(1500);
    const T = (n, a) => page.evaluate(([n, a]) => window.reteBuildingTools.call(n, a).then((r) => r, (e) => ({ __error: String(e.message) })), [n, a || {}]);
    return { ctx, page, errs, T, ev: (f, a) => page.evaluate(f, a) };
  }
  const dist = (a, b) => Math.hypot(a[0] - b[0], a[1] - b[1], a[2] - b[2]);
  // what the tour touches, as plain data
  const page_state = () => {
    const A = window.reteBuilding, svc = A.svc, W = A.weather, g = A.sun.get(), sh = A.shell.state();
    return {
      xray: svc ? svc.isXray() : null, iso: svc ? svc.isolated : null, layers: svc ? svc.layerState().map((l) => [l.id, l.visible]) : null,
      scenario: svc && svc.activeScenario ? svc.activeScenario.id : null, mode: A.mode, wx: W ? W.scenario().preset : null, wxSimulated: W ? W.simulated() : null,
      sun: { date: g.date, time: g.time, elevation: g.elevation }, states: A.allStates(), side: sh.side, bottom: sh.bottom, inspector: sh.inspector,
      sel: A.selectedInfo() ? A.selectedInfo().id : null, result: !!(A.lastQueryInfo && A.lastQueryInfo()), cam: A.camera.position.toArray(), lights: A.getInteriorLights ? A.getInteriorLights() : null,
    };
  };
  const card = () => document.querySelector("#tourCard") && { n: document.querySelector("#tourCard .tr-n").textContent, title: document.querySelector("#tourCard .tr-t").textContent, text: document.querySelector("#tourCard .tr-x").textContent, rings: document.querySelectorAll("#tourRings i").length, buttons: [...document.querySelectorAll("#tourCard button")].map((b) => b.textContent), rect: (() => { const r = document.querySelector("#tourCard").getBoundingClientRect(); return { l: r.left, t: r.top, r: r.right, b: r.bottom }; })() };

  // ---------------------------------------------------------------- English, wide screen
  const p = await open("?quality=medium");
  const { T, ev, page } = p;
  const before = await ev(page_state);
  M.before = { ...before, states: Object.keys(before.states).length };
  check((await ev(card)) === null && (await ev(() => window.reteBuilding.tour.state().active)) === false, "the tour does not start by itself");
  check(await ev(() => !!document.querySelector("[data-menu=about]")) && (await ev(() => window.reteBuilding.commands.list().some((c) => c.id === "tour.start" && c.title === "Take the tour" && !c.disabled))), "the command tour.start is in the table, titled Take the tour");
  const tools = await ev(() => window.reteBuildingTools.list().map((x) => x.name));
  check(tools.includes("start_tour") && tools.includes("get_tour"), "the WebMCP tools start_tour and get_tour are registered");
  const g0 = await T("get_tour");
  check(g0.active === false && g0.step === -1 && Array.isArray(g0.available) && g0.available.length >= 6, "get_tour before: " + JSON.stringify(g0).slice(0, 200));
  const ids = (g0.available || []).map((s) => s.id), N = ids.length;
  M.ids = ids;

  // start
  await ev(() => window.reteBuilding.tour.start());
  let c = await ev(card);
  check(c && c.n === `Step 1 of ${N}` && c.title && c.text, "start() shows the card with step 1 of N: " + JSON.stringify(c));
  check(c && c.buttons.join("|") === "Close|Back|Next", "the card has Close, Back, Next: " + (c && c.buttons.join("|")));
  const stSt = await ev(() => window.reteBuilding.tour.state());
  check(stSt.active === true && stSt.step === 0 && stSt.steps === N && stSt.id === ids[0], "state() on step 1: " + JSON.stringify(stSt));
  // the card is not in the middle of the 3D view
  const mid = await ev(() => { const r = document.getElementById("stage").getBoundingClientRect(); return { x: r.left + r.width / 2, y: r.top + r.height / 2 }; });
  check(c && !(mid.x >= c.rect.l && mid.x <= c.rect.r && mid.y >= c.rect.t && mid.y <= c.rect.b), "the card does not cover the middle of the 3D view: " + JSON.stringify([mid, c && c.rect]));
  await page.waitForTimeout(2200);
  const texts = new Set([c.text]), titles = new Set([c.title]);
  let camPrev = (await ev(page_state)).cam;
  const MOVES = new Set(["sun", "xray", "scenario", "query", "rain", "inside", "end"]);
  M.steps = {};
  const sawOn = {};
  for (let i = 1; i < N; i++) {
    await ev(() => window.reteBuilding.tour.next());
    await page.waitForTimeout(3300);
    if (ids[i] === "query") await page.waitForFunction(() => window.reteBuilding.lastQueryInfo && window.reteBuilding.lastQueryInfo(), null, { timeout: 30000 }).catch(() => {});
    c = await ev(card); const s = await ev(page_state), id = ids[i];
    check(c && c.n === `Step ${i + 1} of ${N}`, `step ${i + 1}: the card says "${c && c.n}"`);
    check(c && !texts.has(c.text) && !titles.has(c.title), `step ${i + 1} (${id}): a new title and text`);
    if (c) { texts.add(c.text); titles.add(c.title); }
    const moved = dist(s.cam, camPrev);
    if (MOVES.has(id)) check(moved > 0.4, `step ${i + 1} (${id}) moves the camera: ${moved.toFixed(2)} m`);
    camPrev = s.cam;
    M.steps[id] = { n: c && c.n, rings: c && c.rings, moved: +moved.toFixed(2), xray: s.xray, scenario: s.scenario, wx: s.wx, mode: s.mode, side: s.side, bottom: s.bottom, elevation: s.sun.elevation, lights: s.lights, result: s.result };
    if (id === "sun") { check(s.sun.elevation < 6, "the sun step: the sun is near or under the horizon: " + s.sun.elevation); sawOn.sun = true; check(s.side === "sun" && c.rings >= 1, "the sun step opens the Sun panel and rings its button: " + JSON.stringify([s.side, c.rings])); }
    if (id === "xray") { check(s.xray === true && (s.sun.elevation > 6) === (before.sun.elevation > 6),"the x-ray step: x-ray is on, the sun is back where it was: " + JSON.stringify([s.xray, s.sun])); check(c.rings >= 1, "the x-ray step rings the Services button"); }
    if (id === "scenario") { check(s.scenario === "trip-rcd-1", "the scenario step: RCD 1 has tripped: " + s.scenario); check(await ev(() => window.reteBuilding.svc.activeScenario.affected.length > 0), "the scenario affects things"); }
    if (id === "query") { check(s.result === true && s.scenario === null, "the query step: the answer is shown and the scenario is gone: " + JSON.stringify([s.result, s.scenario])); check(s.bottom === "console", "the query step opens the SPARQL tab: " + s.bottom); }
    if (id === "rain") { check(s.wx === "rain" && s.wxSimulated === true && s.result === false, "the rain step: the weather what-if is rain (simulated), the answer is cleared: " + JSON.stringify([s.wx, s.wxSimulated, s.result])); check(/simulated/.test(c.text), "the rain step says it is simulated"); }
    if (id === "inside") check(s.mode === "walk", "the first-person step: the walker is in: " + s.mode);
    if (id === "end") { check(s.mode === "orbit" && s.wx === "data", "the last step: orbit mode, weather back to the data: " + JSON.stringify([s.mode, s.wx])); check(c.rings >= 2, "the last step rings the About menu and the Display button: " + c.rings); check(/designed and simulated/.test(c.text), "the last step says what is designed and simulated"); check(c.buttons[2] === "Finish", "the last step has Finish"); }
  }
  check(texts.size === N, `every step has its own text: ${texts.size} of ${N}`);
  // back
  const xi = ids.indexOf("xray");
  if (xi >= 0) {
    await ev((i) => window.reteBuilding.tour.goTo(i), xi); await page.waitForTimeout(600);
    const sx = await ev(page_state); c = await ev(card);
    check(sx.xray === true && sx.mode === "orbit" && sx.scenario === null && sx.wx === "data" && c.n === `Step ${xi + 1} of ${N}`, "goTo(x-ray step) from the last one: " + JSON.stringify([sx.xray, sx.mode, sx.scenario, sx.wx, c.n]));
    await ev(() => window.reteBuilding.tour.prev()); await page.waitForTimeout(600);
    const sb = await ev(page_state); c = await ev(card);
    check(sb.xray === false && c.n === `Step ${xi} of ${N}`, "Back from the x-ray step: x-ray is off again: " + JSON.stringify([sb.xray, c.n]));
  }
  // the keys
  await page.keyboard.press("ArrowRight"); await page.waitForTimeout(400);
  const k1 = await ev(() => window.reteBuilding.tour.state().step);
  await page.keyboard.press("ArrowLeft"); await page.waitForTimeout(400);
  const k2 = await ev(() => window.reteBuilding.tour.state().step);
  check(k1 === xi, `ArrowRight goes on: step ${k1} (from ${xi - 1})`);
  check(k2 === k1 - 1, `ArrowLeft goes back: ${k1} to ${k2}`);
  await page.keyboard.press("Escape");
  await page.waitForTimeout(3300);
  const after = await ev(page_state);
  check((await ev(card)) === null && (await ev(() => window.reteBuilding.tour.state().active)) === false, "Esc closes the tour (the card is gone)");
  check(after.xray === before.xray && after.iso === before.iso && JSON.stringify(after.layers) === JSON.stringify(before.layers), "after: x-ray, isolate and the layers are as before: " + JSON.stringify([after.xray, after.iso]));
  check(after.scenario === null && after.mode === "orbit" && after.wx === before.wx && after.wxSimulated === before.wxSimulated, "after: no scenario, orbit mode, weather what-if back: " + JSON.stringify([after.scenario, after.mode, after.wx, after.wxSimulated]));
  check(after.sun.date === before.sun.date && Math.abs(after.sun.time - before.sun.time) < 0.01, "after: the sun is where it was: " + JSON.stringify([before.sun, after.sun]));
  const sd = Object.keys(before.states).filter((k) => before.states[k] !== after.states[k]);
  check(sd.length === 0, "after: every state is as before: " + sd.slice(0, 6).join(","));
  check(after.side === before.side && after.bottom === before.bottom && after.inspector === before.inspector && after.sel === before.sel && after.result === before.result, "after: panels, selection and result as before: " + JSON.stringify([before.side, before.bottom, after.side, after.bottom, after.inspector, after.result]));
  const back = dist(after.cam, before.cam);
  M.cameraBack = +back.toFixed(3);
  check(back < 0.3, "after: the camera is back where it started: " + back.toFixed(2) + " m");
  M.after = { ...after, states: Object.keys(after.states).length };

  // the other entries: the command, the About menu, the tools
  await ev(() => window.reteBuilding.commands.run("tour.start")); await page.waitForTimeout(500);
  check((await ev(card)) !== null, "the command tour.start starts the tour");
  await page.keyboard.press("Escape"); await page.waitForTimeout(2500);
  await page.click("[data-menu=about]"); await page.waitForTimeout(300);
  const item = await ev(() => [...document.querySelectorAll("[role=menuitem],[role=menu] *")].some((x) => x.textContent.trim() === "Take the tour"));
  check(item, "the About menu has Take the tour");
  await page.keyboard.press("Escape"); await page.waitForTimeout(300);
  const st1 = await T("start_tour", { step: 1 });
  check(st1.active === true && st1.step === 1, "start_tour { step: 1 }: " + JSON.stringify(st1).slice(0, 160));
  const g1 = await T("get_tour");
  check(g1.active === true && g1.step === 1 && g1.id === ids[1], "get_tour while active: " + JSON.stringify(g1).slice(0, 160));
  await page.waitForTimeout(500);
  await ev(() => window.reteBuilding.tour.stop()); await page.waitForTimeout(2500);
  const after2 = await ev(page_state);
  check(after2.xray === before.xray && after2.sun.date === before.sun.date && Math.abs(after2.sun.time - before.sun.time) < 0.01 && dist(after2.cam, before.cam) < 0.3, "the tool route restores too");
  check(p.errs.length === 0, "no page errors: " + p.errs.join(" | "));
  await p.ctx.close();

  // ---------------------------------------------------------------- reduced motion: the camera jumps
  const rm = await open("?quality=low", { reducedMotion: "reduce" });
  await rm.ev(() => window.reteBuilding.tour.start());
  const c0 = (await rm.ev(page_state)).cam;
  await rm.ev(() => window.reteBuilding.tour.next()); await rm.page.waitForTimeout(500);
  const c1 = (await rm.ev(page_state)).cam;
  M.reducedMoved = +dist(c0, c1).toFixed(2);
  check(dist(c0, c1) > 0.4, "with reduced motion the camera has arrived within half a second: " + dist(c0, c1).toFixed(2) + " m");
  await rm.ev(() => window.reteBuilding.tour.stop());
  check(rm.errs.length === 0, "no page errors with reduced motion: " + rm.errs.join(" | "));
  await rm.ctx.close();

  // ---------------------------------------------------------------- a narrow screen: the card at the bottom, above the rail
  const nr = await open("?quality=low", { viewport: { width: 600, height: 900 } });
  await nr.ev(() => window.reteBuilding.tour.start()); await nr.page.waitForTimeout(500);
  const nc = await nr.ev(() => { const k = document.querySelector("#tourCard").getBoundingClientRect(), r = document.getElementById("rail").getBoundingClientRect(), w = innerWidth; return { cardBottom: k.bottom, railTop: r.top, left: k.left, right: k.right, w, side: window.reteBuilding.shell.state().side }; });
  M.narrow = nc;
  check(nc.cardBottom <= nc.railTop + 1 && nc.left >= 0 && nc.right <= nc.w, "on a narrow screen the card sits above the rail, inside the screen: " + JSON.stringify(nc));
  await nr.ev(() => window.reteBuilding.tour.next()); await nr.page.waitForTimeout(500);
  check((await nr.ev(() => window.reteBuilding.shell.state().side)) === nc.side, "on a narrow screen the tour opens no side panel");
  await nr.ev(() => window.reteBuilding.tour.stop());
  check(nr.errs.length === 0, "no page errors on a narrow screen: " + nr.errs.join(" | "));
  await nr.ctx.close();

  // ---------------------------------------------------------------- Spanish
  const es = await open("?lang=es");
  await es.ev(() => window.reteBuilding.tour.start());
  const ec = await es.ev(card);
  check(ec && /^Paso 1 de \d+$/.test(ec.n) && ec.title === tourPack.es["Around the house"] && ec.buttons.join("|") === "Cerrar|Atrás|Siguiente", "the card in Spanish: " + JSON.stringify(ec && [ec.n, ec.title, ec.buttons]));
  await es.ev(() => window.reteBuilding.tour.stop()); await es.page.waitForTimeout(300);
  const ekeys = Object.keys(tourPack.es), dkeys = Object.keys(tourPack.de);
  check(ekeys.length === dkeys.length && ekeys.every((k) => typeof tourPack.de[k] === "string" && tourPack.de[k] !== k && tourPack.es[k] !== k), "the pack has every key in Spanish and German");
  check(es.errs.length === 0, "no page errors in Spanish: " + es.errs.join(" | "));
  await es.ctx.close();

  await browser.close();
  const pass = fails.length === 0;
  console.log(JSON.stringify({ verdict: pass ? "PASS" : "FAIL", measured: M, fails }, null, 2));
  process.exit(pass ? 0 : 1);
};
main().catch((e) => { console.log(JSON.stringify({ verdict: "FAIL", error: String((e && e.stack) || e).slice(0, 800), fails }, null, 2)); process.exit(1); });
