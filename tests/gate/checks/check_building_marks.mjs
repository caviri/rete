// The marks over things with a problem and the option "only in sight" (docs/building/marks.js, the Display panel, set_display marksight=on|off).
// RCD 1 is tripped (the things the data says lose power, 146 in the 2026-12-04 data, each with a red X). Looked at from inside the living room toward the rest of the house:
// with the option off (the default) the X's of the other rooms show through the walls; with it on only the ones in sight are left (fewer red
// pixels, but not none); x-ray on shows them all again whatever the option says, and x-ray off hides them again; the switch is in the Display
// panel, in Spanish too, the tool reports the value, and Display's defaults put it back to off. No page errors.
import { launchBrowser } from "./_browser.mjs";
import { routeFzkData, readSystemsJson, FZK_ARGS } from "./_fzk_data.mjs";
import shellPack from "../../../docs/building/i18n/shell.js";

const PORT = process.env.PGPORT || "8090";
const fails = [], M = {};
const check = (ok, what) => { if (!ok) fails.push(what); };
const LABEL = "Problem marks only in sight";

const main = async () => {
  const tripped = (await readSystemsJson()).scenarios.find((x) => x.id === "trip-rcd-1").affected.length;   // the data's own count (140 until 2026-12-03; the kit of 2026-12-04 adds six things)
  const browser = await launchBrowser({ args: FZK_ARGS });
  async function open(query) {
    const ctx = await browser.newContext({ viewport: { width: 1300, height: 820 } }), page = await ctx.newPage(), errs = [];
    page.on("pageerror", (e) => errs.push(String(e).slice(0, 300)));
    page.on("console", (m) => { if (m.type() === "error" && !/Failed to load resource|404/.test(m.text())) errs.push("console: " + m.text().slice(0, 300)); });
    await routeFzkData(page);
    await page.goto(`http://localhost:${PORT}/building.html${query}`, { waitUntil: "load" });
    await page.waitForFunction(() => window.reteBuilding && window.reteBuilding.ready, null, { timeout: 240000 });
    await page.waitForTimeout(1500);
    const T = (n, a) => page.evaluate(([n, a]) => window.reteBuildingTools.call(n, a).then((r) => r, (e) => ({ __error: String(e.message) })), [n, a || {}]);
    return { ctx, page, errs, T, ev: (f, a) => page.evaluate(f, a) };
  }
  const p = await open("?quality=medium");
  const { T, ev } = p;
  await T("set_sun", { date: "2026-06-21", time: "11:00" });
  const sc = await T("apply_scenario", { id: "trip-rcd-1" });
  check(sc.affectedCount === tripped, `RCD 1 tripped: ${tripped} things affected (the data's count): ` + JSON.stringify(sc).slice(0, 200));
  await ev(() => { const A = window.reteBuilding; A.camera.position.set(9.5, 2.0, 1.65); A.controls.target.set(5, 6, 1.3); A.controls.update(); A.renderNow(); });
  // pixels of the red of the X's ring (#ff6b5b) in the 3D canvas
  const red = () => ev(() => { const A = window.reteBuilding; A.renderNow(); const cv = A.renderer.domElement, c = document.createElement("canvas"); c.width = cv.width; c.height = cv.height; const g = c.getContext("2d"); g.drawImage(cv, 0, 0);
    const d = g.getImageData(0, 0, c.width, c.height).data; let n = 0; for (let i = 0; i < d.length; i += 4) if (d[i] > 225 && d[i + 1] > 80 && d[i + 1] < 135 && d[i + 2] > 65 && d[i + 2] < 120) n++; return n; });
  const st = () => ev(() => window.reteBuilding.marks.get());
  M.start = await st();
  check(M.start.sightOnly === false && M.start.effective === false, "the option starts off: " + JSON.stringify(M.start));
  M.off = await red();
  const on = await T("set_display", { setting: "marksight=on" }); M.on = await red(); M.onState = await st();
  check(on.now === true && M.onState.sightOnly === true && M.onState.effective === true, "set_display marksight=on switches it on: " + JSON.stringify([on, M.onState]));
  check(M.off > 2000 && M.on > 200 && M.on < M.off * 0.8, `with the option on fewer marks show, and not none: ${M.on} red pixels against ${M.off}`);
  // x-ray: all of them, whatever the option says
  await T("set_xray", { on: true }); M.xrayOn = await red(); M.xrayState = await st();
  await T("set_display", { setting: "marksight=off" }); M.xrayOff = await red(); await T("set_display", { setting: "marksight=on" });
  check(M.xrayState.sightOnly === true && M.xrayState.effective === false && Math.abs(M.xrayOn - M.xrayOff) <= Math.max(20, M.xrayOff * 0.01), `with x-ray the marks show as with the option off: ${M.xrayOn} against ${M.xrayOff}`);
  await T("set_xray", { on: false }); M.onAgain = await red();
  check(Math.abs(M.onAgain - M.on) <= Math.max(20, M.on * 0.02), `x-ray off: in sight only again: ${M.onAgain} against ${M.on}`);
  // the panel and its defaults
  await T("open_panel", { panel: "side", id: "display" });
  const ui = await ev(() => { const i = document.querySelector('#displayBody input[data-d="marksight"]'); return i ? { label: i.parentElement.textContent.trim(), checked: i.checked } : null; });
  check(ui && ui.label.startsWith(LABEL) && ui.checked === true, "the Display panel has the switch, checked: " + JSON.stringify(ui));
  await T("set_display", { setting: "marksight=off" }); M.offAgain = await red();
  check(Math.abs(M.offAgain - M.off) <= Math.max(20, M.off * 0.02), `off again shows what it showed: ${M.offAgain} against ${M.off}`);
  check(p.errs.length === 0, "no page errors: " + p.errs.join(" | "));
  await p.ctx.close();

  const es = await open("?lang=es");
  await es.T("open_panel", { panel: "side", id: "display" });
  const esUi = await es.ev(() => { const i = document.querySelector('#displayBody input[data-d="marksight"]'); return i ? i.parentElement.textContent.trim() : null; });
  check(esUi && shellPack.es[LABEL] !== LABEL && esUi.startsWith(shellPack.es[LABEL]) && typeof shellPack.de[LABEL] === "string" && shellPack.de[LABEL] !== LABEL, "the switch in Spanish, and German has it: " + esUi);
  check(es.errs.length === 0, "no page errors in Spanish: " + es.errs.join(" | "));
  await es.ctx.close();

  await browser.close();
  const pass = fails.length === 0;
  console.log(JSON.stringify({ verdict: pass ? "PASS" : "FAIL", measured: M, fails }, null, 2));
  process.exit(pass ? 0 : 1);
};
main().catch((e) => { console.log(JSON.stringify({ verdict: "FAIL", error: String((e && e.stack) || e).slice(0, 800), fails }, null, 2)); process.exit(1); });
