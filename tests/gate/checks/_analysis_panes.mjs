// The analysis panes, driven for the two text audits (check_building_i18n_audit.mjs, check_building_names.mjs): every pane is opened with a result in it, the way a person
// sees it, and the caller's `step(name, fn, ms)` collects the text of the page after each one.
//   Structure   a solved run (default parameters), the folded sections open, the 3D layer shown so that its result legend is on the page
//   Bridges     the slab edge and the cellar section, each solved (the temperature field, the results, the plain parts, the materials)
//   Wind        a finished run at low resolution, the results, the tables and the formulas
//   Equations   the list and one equation open (its symbol table and "used by")
//   Materials   the card of a material with an analysis class, one value changed (the chip, "What you changed"), then reset
//   Vision      every vision mode on in turn (Thermal with the Cellar layer and Explode, Noise, Air, Wind and Structure with the results the panes made), then back to Normal: the HUD, the legend with
//               its "not modelled" row, the disabled chips with their hints (before the results exist) and the notes of each mode
// `installAnalysisDriver` runs in the page (page.evaluate(installAnalysisDriver)) and defines window.__driveAnalysis(step); it only uses what the page offers, no network.
// The panes are put back as they were (3D layers hidden, the wind reset, the changed value reset) so that the surfaces after it are not changed by it.
export function installAnalysisDriver() {
  window.__driveAnalysis = async (step) => {
    const A = window.reteBuilding, S = A.shell, sleep = (ms) => new Promise((r) => setTimeout(r, ms));
    const until = async (fn, ms, what) => { const t0 = Date.now(); for (;;) { let v = false; try { v = fn(); } catch { /* not there yet */ } if (v) return v; if (Date.now() - t0 > ms) throw new Error("timeout waiting for " + what); await sleep(400); } };
    const unfold = (root) => document.querySelectorAll(root + " details").forEach((d) => { d.open = true; });
    const CONC = "mat-concrete-rc-c25-30";
    const brDone = () => { const r = document.getElementById("brRun"), m = document.getElementById("brMsg"); return r && m && !r.disabled && m.textContent && !m.textContent.includes("…"); };
    const out = { ok: [] };

    const vision = async (mode) => { await A.vision.setMode(mode); await sleep(900); };
    const visionOff = async () => { try { await A.vision.setMode("normal"); A.vision.setStorey("all"); A.vision.setExplode(0); } catch { /* not on */ } await sleep(500); };
    // the vision modes that have a model from the start; Wind and Structure are still disabled with their hints (their results come below)
    await step("vision:thermal", () => vision("thermal"), 400);
    await step("vision:thermal-cellar", async () => { A.vision.setStorey("cellar"); A.vision.setExplode(0.55); await sleep(900); }, 400);
    await step("vision:noise", async () => { A.vision.setStorey("all"); A.vision.setExplode(0); await vision("noise"); }, 400);
    await step("vision:air", () => vision("air"), 400);
    await step("vision:off", visionOff, 300);

    await step("analysis:structure", async () => {
      S.openSide("structure");
      await until(() => document.getElementById("feaRun"), 60000, "the structure pane");
      document.getElementById("feaRun").click();
      await until(() => { const r = document.getElementById("feaResults"); return r && !r.hidden; }, 285000, "a solved structural run");
      unfold("#feaSec"); out.ok.push("structure run");
    }, 500);
    await step("analysis:structure-legend", async () => {
      const b = document.getElementById("feaShow");
      if (b) { b.click(); await until(() => A.feaView && A.feaView.visible && A.feaView.visible(), 60000, "the structure layer"); await sleep(600); unfold("#feaSec"); }
      const q = document.getElementById("feaQuant");
      if (q) for (const o of [...q.options].slice(0, 4)) { q.value = o.value; q.dispatchEvent(new Event("change", { bubbles: true })); await sleep(250); }
    }, 500);
    await step("analysis:structure-legend-hide", async () => { const b = document.getElementById("feaShow"); if (b && A.feaView && A.feaView.visible && A.feaView.visible()) b.click(); await sleep(300); }, 100);

    for (const sec of ["slab-edge", "cellar"]) {
      await step("analysis:bridges-" + sec, async () => {
        S.openSide("bridges");
        await until(() => document.querySelector("#brList button[data-id=" + sec + "]"), 60000, "the bridges pane");
        document.querySelector("#brList button[data-id=" + sec + "]").click(); await sleep(300);
        document.getElementById("brRun").click();
        await until(brDone, 120000, "a solved thermal bridge section");
        unfold("#bridgeSec");
      }, 500);
    }
    await step("analysis:bridges-3d", async () => {
      const b = document.getElementById("brView"); if (b) { b.click(); await sleep(500); unfold("#bridgeSec"); b.click(); await sleep(200); }
    }, 200);

    await step("analysis:wind", async () => {
      S.openSide("wind");
      await until(() => document.getElementById("wnRun"), 60000, "the wind pane");
      const res = document.getElementById("wnRes"); if (res) { res.value = "low"; res.dispatchEvent(new Event("change", { bubbles: true })); }
      document.getElementById("wnRun").click();
      await until(() => ["done", "calm", "error", "unstable"].includes(A.wind.state().status), 285000, "a finished wind run");
      await sleep(500); unfold("#windSec");
    }, 500);
    await step("analysis:wind-tables", async () => {
      unfold("#windSec");
      for (const id of ["wnSkin", "wnLines", "wnTracers", "wnArrows"]) { const c = document.getElementById(id); if (c && c.type === "checkbox" && !c.checked) { c.click(); await sleep(150); } }
      const p = document.getElementById("wnPlane"); if (p && p.options) for (const o of [...p.options].slice(0, 4)) { p.value = o.value; p.dispatchEvent(new Event("change", { bubbles: true })); await sleep(200); }
      await sleep(400);
    }, 400);
    // the two modes that paint a result: the wind run and the structural run of the steps above are still there
    await step("vision:wind", () => vision("wind"), 400);
    await step("vision:structure", () => vision("structure"), 400);
    await step("vision:structure-cellar", async () => { A.vision.setStorey("cellar"); A.vision.setExplode(0.55); await sleep(900); }, 400);
    await step("vision:off-again", visionOff, 300);
    await step("analysis:wind-reset", async () => { try { A.wind.reset(); } catch { /* nothing to reset */ } await sleep(300); }, 100);

    await step("analysis:equations", async () => {
      S.openSide("equations");
      await until(() => document.querySelectorAll("#eqList .eq-item").length > 0 && !document.getElementById("eqLoading"), 120000, "the equations list");
    }, 400);
    await step("analysis:equation-open", async () => {
      const items = [...document.querySelectorAll("#eqList .eq-item")], it = items.find((i) => /wall-u-value/.test(i.dataset.id)) || items[0];
      it.querySelector("summary").click(); it.open = true;
      await sleep(1500); unfold("#eqSec");
    }, 600);

    await step("analysis:materials", async () => {
      S.openSide("materials");
      await until(() => A.materialsUi && A.materialsUi.open, 60000, "the materials panel");
      await A.materialsUi.open(CONC);
      await until(() => document.querySelector('.fm[data-mat="' + CONC + '"] [data-fm-prop="E"]'), 60000, "the analysis properties block");
      unfold("#side");
    }, 500);
    await step("analysis:materials-changed", async () => {
      const inp = document.querySelector('.fm[data-mat="' + CONC + '"] input[data-fm-in="E"]');
      if (inp) { inp.value = String(Math.round((+inp.value || 30000) * 1.1)); inp.dispatchEvent(new Event("change", { bubbles: true })); inp.blur(); }
      await sleep(900); unfold("#side");
    }, 500);
    await step("analysis:materials-reset", async () => { const b = document.querySelector("[data-fm-reset-all]"); if (b) b.click(); await sleep(400); }, 100);
    return out;
  };
}
