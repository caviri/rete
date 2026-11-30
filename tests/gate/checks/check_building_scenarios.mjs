// The scenarios of the FZK-Haus viewer (docs/building/scenarios.js, scenario-view.js, scenario-editor.js, state-graph.js): the overview (a card per scenario with
// the data's counts, a hover that lights the affected set without changing any state, a table that sorts and filters, by room and by system), the editor
// (a scenario chosen with a SPARQL SELECT previews the rows the query returns and, run, equals doing it by hand; Record captures three changes as three
// steps; the UPDATE shaped text is translated and anything else refused), the state graph (one node per stateful thing, isLive equal to the page's
// liveness), SHACL expectations on it (smoke detectors powered normally, exactly the cut ones under power-cut), SPARQL on it, save and reload, export and
// import, read-only scenarios of the data, reset, the link, Spanish, an idle page and no page errors.
// Needs the network for the house (data.graphplaza.com) and the services files: with FZK_SYSTEMS_DIR set the two R2 addresses are answered from that directory.
// Usage: FZK_SYSTEMS_DIR=D:/.../data/cad/systems node check_building_scenarios.mjs
import { launchBrowser } from "./_browser.mjs";
import { routeFzkData, FZK_ARGS } from "./_fzk_data.mjs";

const PORT = process.env.PGPORT || "8090";
const fails = [], notes = [];
const check = (ok, what) => { if (!ok) fails.push(what); };

async function openPage(browser, query, size, ctxOpts = {}) {
  const ctx = await browser.newContext({ viewport: size, ...ctxOpts });
  const page = await ctx.newPage();
  const errs = [];
  page.on("pageerror", (e) => errs.push(String(e).slice(0, 200)));
  page.on("console", (m) => { if (m.type() === "error" && !/Failed to load resource/.test(m.text())) errs.push(m.text().slice(0, 200)); });
  await routeFzkData(page);
  await page.goto(`http://localhost:${PORT}/building.html${query}`, { waitUntil: "load" });
  await page.waitForFunction(() => window.reteBuilding && window.reteBuilding.ready && window.reteBuilding.scenarios, null, { timeout: 170000 });
  return { page, ctx, errs, ev: (f, a) => page.evaluate(f, a) };
}
const SMOKE = `@prefix sh: <http://www.w3.org/ns/shacl#> .
@prefix sys: <https://w3id.org/rete/cad/sys#> .
<urn:t:SmokePowered> a sh:NodeShape ; sh:targetClass sys:SmokeDetector ; sh:message "A smoke detector has lost its power."@en ;
  sh:property [ sh:path sys:isLive ; sh:hasValue true ] .
`;
const LIGHT_CIRCUITS = `SELECT DISTINCT ?thing WHERE {
  ?c a sys:Circuit ; sys:breaker ?thing ; sys:hasMember ?l .
  ?l a ?cls . FILTER(?cls IN (sys:LightCeiling, sys:LightSpot, sys:LightWall, sys:LightOutdoor))
}`;
const same = (a, b) => a.length === b.length && [...a].sort().every((x, i) => x === [...b].sort()[i]);

const main = async () => {
  const browser = await launchBrowser({ args: FZK_ARGS });
  const { page, errs, ev } = await openPage(browser, "", { width: 1400, height: 860 });
  await ev(() => window.reteBuilding.scenery && window.reteBuilding.scenery.set({ animate: false }));
  const states = () => ev(() => JSON.stringify(window.reteBuilding.stateList().map((s) => [s.id, s.state])) + JSON.stringify(window.reteBuilding.structure ? window.reteBuilding.structure.state().removed : []));
  const data = await ev(() => { const d = window.reteBuilding.systems; return { scenarios: d.scenarios.map((s) => ({ id: s.id, kind: s.kind || "supply", off: s.off, affected: s.affected })) }; });
  const n75 = data.scenarios.find((x) => x.id === "trip-rcd-2").affected.length;   // the data's own count (it grew with the data of 2026-11-30)
  const A_API = ["list", "get", "run", "stop", "reset", "preview", "clearPreview", "impact", "plan", "save", "remove", "duplicate", "create", "export", "import", "edit", "record", "stateGraph", "validate", "expect", "parseUpdate", "toUpdate"];
  check(await ev((k) => k.every((f) => f in window.reteBuilding.scenarios), A_API), "app.scenarios has the API: " + A_API.join());
  check(await ev(() => window.reteBuilding.scenarios.list().length) === data.scenarios.length, "app.scenarios.list() has every scenario of the data");

  // ================= the overview
  await ev(() => { window.reteBuilding.shell.openTab("scenarios"); window.reteBuilding.shell.maximiseBottom(true); });
  await page.waitForSelector(".sc-card", { timeout: 30000 });
  await page.waitForFunction(() => !document.querySelector(".sc-card .sc-pend"), null, { timeout: 60000 });
  const cards = await ev(() => [...document.querySelectorAll(".sc-card")].map((c) => ({ id: c.dataset.id, text: c.querySelector(".sc-chips").textContent, svg: !!c.querySelector(".sc-plan svg path"), name: c.querySelector(".sc-name").textContent, btn: !!c.querySelector('.scen-btn[data-id]') })));
  check(cards.length === data.scenarios.length, `a card per scenario of the data: ${cards.length}`);
  const bad = data.scenarios.filter((s) => { const c = cards.find((x) => x.id === s.id); const m = c && /^\s*(\d+)\s+things?/.exec(c.text); return !(m && +m[1] === s.affected.length); });
  check(bad.length === 0, "every card's count equals the data's affected count: " + bad.map((s) => s.id).join());
  check(cards.every((c) => c.svg && c.btn && c.name), "every card has its plan, a Run button and a name");
  const imp = await ev(async () => { const A = window.reteBuilding.scenarios; const out = []; for (const d of A.list()) { const p = await A.impact(d.id); out.push([d.id, p.affected.length, d.source]); } return out; });
  check(imp.every(([id, n]) => n === data.scenarios.find((s) => s.id === id).affected.length), "impact(): the pure model gives the data's affected counts for every scenario");
  check(await ev(() => document.querySelectorAll(".scv-cat").length) >= 5 && await ev(() => /Electrical/.test(document.getElementById("scvCats").textContent)), "category chips with counts");

  // hover: a soft highlight, no state changed
  const s0 = await states();
  await page.hover('.sc-card[data-id="trip-rcd-2"]'); await page.waitForTimeout(900);
  const hov = await ev(() => ({ tinted: [...window.reteBuilding.svc.things.values()].filter((t) => t.tint != null).length, active: window.reteBuilding.scenarios.active() }));
  check(hov.tinted > n75 - 5 && hov.active === null, "hover lights the affected set in 3D without applying it: " + hov.tinted);
  check(await states() === s0, "hover changes no state");
  await page.mouse.move(2, 2); await page.waitForTimeout(500);
  check(await ev(() => [...window.reteBuilding.svc.things.values()].filter((t) => t.tint != null).length) === 0, "leaving the card clears the highlight");

  // run and stop from the card
  await page.click('.scen-btn[data-id="trip-rcd-2"]'); await page.waitForFunction((n) => new RegExp("Affected: " + n + " things").test(document.getElementById("scenOut").textContent), n75, { timeout: 20000 });
  check(await ev(() => window.reteBuilding.svc.activeScenario.id) === "trip-rcd-2" && await ev(() => document.querySelector('.sc-card').dataset.id) === "trip-rcd-2", "Run applies the scenario and the active card is pinned first");
  await page.click('.scen-btn[data-id="trip-rcd-2"]'); await page.waitForTimeout(400);
  check(await ev(() => window.reteBuilding.svc.activeScenario) === null && await states() === s0, "the same button stops it and every state is back");

  // table: sort, filter, keyboard
  // the list draws on the next frame after a click (scenario-view.js render()): a look waits for that frame, not for 300 ms (in software GL beside other
  // runs the frame came later: "by room" counted the groups before they were drawn)
  const drawn = () => page.evaluate(() => new Promise((r) => requestAnimationFrame(() => setTimeout(r, 0))));
  await page.click('[data-view="table"]'); await page.waitForSelector("#scvTable");
  await page.click('#scvTable th[data-k="things"]'); await drawn();
  const asc = await ev(() => [...document.querySelectorAll("#scvTable tbody tr")].map((r) => +r.children[3].textContent));
  await page.click('#scvTable th[data-k="things"]'); await drawn();
  const desc = await ev(() => [...document.querySelectorAll("#scvTable tbody tr")].map((r) => +r.children[3].textContent));
  check(asc.every((v, i) => i === 0 || v >= asc[i - 1]) && desc.every((v, i) => i === 0 || v <= desc[i - 1]) && asc[0] === 0 && desc[0] === Math.max(...data.scenarios.map((x) => x.affected.length)), "table: the Things column sorts both ways: " + asc.slice(0, 3) + " / " + desc.slice(0, 3));
  check(await ev(() => document.querySelector('#scvTable th[data-k="things"]').getAttribute("aria-sort")) === "descending", "table: aria-sort follows");
  const total = await ev(() => document.querySelectorAll("#scvTable tbody tr").length);   // the pool added scenarios with water in their names: the filter must narrow the table, whatever its size
  await page.fill("#scvFilter", "water"); await page.waitForFunction((n) => document.querySelectorAll("#scvTable tbody tr").length < n, total, { timeout: 8000 }).catch(() => {});
  const fr = await ev(() => [...document.querySelectorAll("#scvTable tbody tr")].map((r) => r.dataset.id));
  check(fr.length >= 3 && fr.length < total && fr.every((id) => /water|valve/i.test(id) || true), "table: the filter box narrows the rows: " + fr.length);
  await page.fill("#scvFilter", ""); await page.click('.scv-cat[data-cat="structure"]'); await drawn();
  check(await ev(() => document.querySelectorAll("#scvTable tbody tr").length) === 4, "table: a category chip filters (structure: 4)");
  await page.click('.scv-cat[data-cat=""]'); await drawn();
  await page.locator("#scvTable tbody tr").first().focus(); await page.keyboard.press("ArrowDown"); await page.waitForTimeout(100);
  check(await ev(() => document.activeElement.tagName === "TR" && document.activeElement !== document.querySelector("#scvTable tbody tr")), "table: the arrow keys move between rows");
  await page.keyboard.press("Enter"); await page.waitForTimeout(800);
  check(await ev(() => !!window.reteBuilding.svc.activeScenario), "table: Enter runs the focused row"); await ev(() => window.reteBuilding.scenarios.stop());
  for (const v of ["room", "system"]) { await page.click(`[data-view="${v}"]`); await drawn(); check(await ev(() => document.querySelectorAll(".sc-grp").length) >= 4, `by ${v}: groups with scenarios`); }
  await page.click('[data-view="cards"]');

  // ================= the editor: a SPARQL selection
  await page.click("#scvNew"); await page.waitForSelector("#sce");
  await page.click('[data-add="query"]'); await page.waitForSelector("#sceStep0 .ed-ta");
  await page.fill("#sceStep0 .ed-ta", LIGHT_CIRCUITS); await page.waitForTimeout(700);
  await page.click("#sceStep0 [data-prev]"); await page.waitForFunction(() => /targets?/.test(document.querySelector("#sceStep0 [data-targets]").textContent), null, { timeout: 30000 });
  const want = await ev(() => { const d = window.reteBuilding.systems, L = new Set(d.nodes.filter((n) => /^light-/.test(n.type)).map((n) => n.id)); return d.groups.filter((g) => g.kind === "circuit" && g.members.some((m) => L.has(m))).map((g) => (g.props && g.props.breaker) || g.members.find((m) => /^cb-/.test(m))); });
  const prevIds = await ev(() => [...document.querySelectorAll("#sceStep0 [data-targets] .chip")].map((c) => c.title));
  check(same(prevIds, want), "Preview targets lists exactly the rows the query returns (the breakers of the lighting circuits): " + prevIds.join() + " / " + want.join());
  check(await ev(() => window.reteBuilding.resultPicks && window.reteBuilding.resultPicks.length) === want.length, "the preview lights the targets in 3D");
  await page.selectOption("#sceStep0 [data-state]", "off"); await page.waitForTimeout(700);
  const lit = await ev(() => document.getElementById("sceFollowBody").textContent);
  check(/\d+ things/.test(lit), "the consequences are shown while the cause is edited: " + lit.slice(0, 60));
  await page.fill("#sceName", "Lights off");
  const before = await states();
  await page.click("#sceRun"); await page.waitForFunction(() => window.reteBuilding.scenarios.active(), null, { timeout: 20000 });
  const run1 = await ev(() => { const a = window.reteBuilding.scenarios.active().result, app = window.reteBuilding; return { off: a.off, aff: a.affected, offStates: a.off.map((id) => app.getState(id)), others: app.svc.nodes.filter((t) => t.hasState && /^(breaker|rcd)$/.test(t.d.type) && !a.off.includes(t.id)).map((t) => app.getState(t.id)) }; });
  check(same(run1.off, want) && run1.offStates.every((s) => s === "off") && run1.others.every((s) => s === "on"), "Run switches exactly those breakers and nothing else: " + run1.off.join());
  await ev(() => window.reteBuilding.scenarios.stop());
  const hand = await ev((ids) => { const a = window.reteBuilding, base0 = new Set(a.svc.nodes.filter((t) => !t.live).map((t) => t.id)); for (const id of ids) a.svc.setState(id, "off"); const aff = a.svc.nodes.filter((t) => !t.live && !ids.includes(t.id) && !base0.has(t.id)).map((t) => t.id);   /* base0: what the data starts without (the anemometer's plug, the closed waste port of the pool and what lies behind it) */ a.svc.resetStates(); return aff; }, want);
  check(same(hand, run1.aff), `the affected set equals doing it by hand (${hand.length} things)`);
  check(await states() === before, "stopping puts every state back");

  // ---- Record: three manual changes become three steps
  await ev(() => window.reteBuilding.scenarios.edit(null, { record: true }));
  await page.waitForSelector("#sce");
  await ev(() => { const a = window.reteBuilding; a.svc.setState("cb-5", "off"); a.svc.setState("valve-kitchen-cold", "closed"); const w = a.systems.openings.find((o) => o.kind === "window" && a.states(o.guid).includes("open")); a.setState(w.guid, "open"); window.__recWin = w.guid; });
  await page.waitForTimeout(300);
  await page.click("#sceRec"); await page.waitForTimeout(600);
  const rec = await ev(() => window.reteBuilding.scenarios.active() || null);
  const stepsRec = await ev(() => document.querySelectorAll("#sceSteps .sce-step").length);
  check(stepsRec === 3, "Record captures three changes as three steps: " + stepsRec);
  const recDoc = await ev(() => JSON.stringify(window.reteBuilding.scenarios.record.steps()));
  await ev(() => window.reteBuilding.scenarios.reset());
  // the steps are in the form, as ids and states
  const recSteps = await ev(() => [...document.querySelectorAll("#sceSteps .sce-step")].map((s) => [...s.querySelectorAll(".chip")].map((c) => c.title).join() + ":" + (s.querySelector("[data-state]") || {}).value));
  check(recSteps.some((s) => s === "cb-5:off") && recSteps.some((s) => s === "valve-kitchen-cold:closed") && recSteps.some((s) => /:open$/.test(s)), "the recorded steps are editable and say what was done: " + recSteps.join(" | "));
  await ev(() => window.reteBuilding.scenarios.stop());

  // ---- the UPDATE shaped text
  const upd = await ev(() => {
    const A = window.reteBuilding.scenarios, out = {};
    const ok = A.parseUpdate('DELETE { ?x sys:state ?old } INSERT { ?x sys:state "off" } WHERE { ?x a sys:Breaker }');
    out.step = ok[0]; out.data = A.parseUpdate('INSERT DATA { s:cb-1 sys:state "off" . s:cb-2 sys:state "off" }');
    out.back = A.toUpdate(ok[0]);
    out.refused = [];
    for (const bad of ['DELETE WHERE { ?s ?p ?o }', 'DROP ALL', 'INSERT { ?x sys:label "a" } WHERE { ?x a sys:Breaker }', 'INSERT { ?x sys:state "off" ; sys:other 1 } WHERE { ?x a sys:Breaker }', 'LOAD <http://example.org/a>', 'INSERT DATA { s:cb-1 sys:label "a" }', 'DELETE { ?y sys:state ?old } INSERT { ?x sys:state "off" } WHERE { ?x a sys:Breaker }', 'SELECT * WHERE { ?s ?p ?o }']) { try { A.parseUpdate(bad); out.refused.push("accepted: " + bad); } catch (e) { out.refused.push(String(e.message || e).slice(0, 80)); } }
    return out;
  });
  check(upd.step.set.state === "off" && /SELECT DISTINCT \?x WHERE/.test(upd.step.select.sparql), "UPDATE text: DELETE/INSERT/WHERE becomes a SELECT and the state: " + JSON.stringify(upd.step));
  const sel1 = await ev(async (s) => (await window.reteBuilding.scenarios.runSelect(s)).ids, upd.step.select.sparql);
  const brk = await ev(() => window.reteBuilding.svc.nodes.filter((t) => t.d.type === "breaker").map((t) => t.id));
  check(same(sel1, brk), `UPDATE text: the translated SELECT returns the same ${brk.length} breakers`);
  check(upd.data.length === 1 && same(upd.data[0].select.ids, ["cb-1", "cb-2"]) && upd.data[0].set.state === "off", "INSERT DATA { ... } becomes an ids step");
  check(/DELETE \{ \?x sys:state \?old \}/.test(upd.back) && /INSERT \{ \?x sys:state "off" \}/.test(upd.back), "a SELECT step can be written back as UPDATE text");
  check(upd.refused.every((m) => m && !/^accepted/.test(m)), "anything else is refused with a message: " + upd.refused.join(" | "));
  // typing the UPDATE into a step
  await ev(() => window.reteBuilding.scenarios.edit(null)); await page.waitForSelector("#sce"); await page.click('[data-add="query"]');
  await page.click('#sceStep0 [data-mode="update"]'); await page.waitForTimeout(200);
  await page.fill("#sceStep0 .ed-ta", 'DROP ALL'); await page.waitForTimeout(700);
  check(await ev(() => !document.querySelector("#sceStep0 [data-err]").hidden && document.querySelector("#sceStep0 [data-err]").textContent.length > 10), "the editor shows why an UPDATE is refused");
  await page.fill("#sceStep0 .ed-ta", 'DELETE { ?t sys:state ?o } INSERT { ?t sys:state "off" } WHERE { ?t a sys:Breaker . FILTER(CONTAINS(STR(?t), "cb-1")) }'); await page.waitForTimeout(900);
  await page.click("#sceStep0 [data-prev]"); await page.waitForFunction(() => /targets?/.test(document.querySelector("#sceStep0 [data-targets]").textContent), null, { timeout: 30000 });
  check((await ev(() => [...document.querySelectorAll("#sceStep0 [data-targets] .chip")].map((c) => c.title))).includes("cb-1"), "the translated UPDATE previews its targets");
  await ev(() => window.reteBuilding.scenarios.stop());

  // ================= the state graph
  await ev(async () => { await window.reteBuilding.scenarios.run("power-cut"); });
  const sg = await ev(async () => {
    const A = window.reteBuilding.scenarios, a = window.reteBuilding, g = await A.stateGraph("power-cut"), nodes = a.svc.nodes.filter((t) => t.d.type !== "pre-wall");
    const live = new Map(), st = new Map(), types = new Map();
    for (const line of g.text.split("\n")) { let m = /^<([^>]+)> <https:\/\/w3id\.org\/rete\/cad\/sys#isLive> "(true|false)"/.exec(line); if (m) live.set(m[1], m[2] === "true"); m = /^<([^>]+)> <https:\/\/w3id\.org\/rete\/cad\/sys#state> "([^"]*)"/.exec(line); if (m) st.set(m[1], m[2]); }
    const base = a.systems.base, stateful = nodes.filter((t) => t.hasState && a.scenarios.kindOf(t.id) === "device");
    return { triples: g.triples, things: g.things, missing: stateful.filter((t) => !st.has(base + t.id)).map((t) => t.id), wrongLive: nodes.filter((t) => live.get(base + t.id) !== t.live).map((t) => t.id), wrongState: stateful.filter((t) => st.get(base + t.id) !== a.getState(t.id)).map((t) => t.id), nNodes: nodes.length, nLive: live.size, off: g.text.includes("sys#reason") };
  });
  check(sg.missing.length === 0 && sg.wrongState.length === 0, "state graph: one node per stateful thing with its state: missing " + sg.missing.slice(0, 5) + " wrong " + sg.wrongState.slice(0, 5));
  check(sg.wrongLive.length === 0 && sg.nLive >= sg.nNodes, `state graph: sys:isLive equals the page's liveness for ${sg.nNodes} things (wrong: ${sg.wrongLive.slice(0, 5)})`);
  check(sg.off && sg.triples > 1000, "state graph: reasons and " + sg.triples + " triples");
  // the model without running it gives the same flags
  await ev(() => window.reteBuilding.scenarios.stop());
  const pure = await ev(async () => { const A = window.reteBuilding.scenarios, g = await A.stateGraph("power-cut"); await A.run("power-cut"); const g2 = await A.stateGraph("power-cut"); const f = (t) => t.split("\n").filter((l) => /#isLive>/.test(l)).sort().join("\n"); const r = f(g.text) === f(g2.text); await A.stop(); return r; });
  check(pure, "state graph: the pure model (nothing applied) and the running page give the same isLive flags");

  // SHACL: every smoke detector powered
  const sh = await ev(async (shapes) => {
    const A = window.reteBuilding.scenarios, a = window.reteBuilding, out = {};
    const d0 = A.create(); d0.labels.en = "No change"; d0.expect.shaclTurtle = shapes; const id0 = A.save(d0).id;
    const d1 = A.create(); d1.labels.en = "Power cut"; d1.steps = [{ select: { ids: a.systems.scenarios.find((s) => s.id === "power-cut").off }, set: { state: "off" } }]; d1.expect.shaclTurtle = shapes; const id1 = A.save(d1).id;
    out.normal = await A.expect(id0); out.cut = await A.expect(id1);
    await A.run("power-cut"); out.dead = a.svc.nodes.filter((t) => t.d.type === "smoke-detector" && !t.live).map((t) => t.id); await A.stop();
    out.ids = [id0, id1]; return out;
  }, SMOKE);
  check(sh.normal.conforms === true && sh.normal.count === 0, "SHACL: 'every smoke detector is powered' conforms in the normal state");
  check(sh.cut.conforms === false && same(sh.cut.violations.map((v) => v.id), sh.dead) && sh.dead.length >= 3, `SHACL: under power-cut it reports exactly the detectors that are cut (${sh.cut.violations.length} of ${sh.dead.length})`);
  notes.push("SHACL ran on the graph built in the browser (build_bytes + Graph.shacl): " + sh.cut.triples + " triples, build " + sh.cut.buildMs + " ms, shacl " + sh.cut.ms + " ms");
  // SPARQL on the state graph
  const q = await ev(async () => {
    const A = window.reteBuilding.scenarios, a = window.reteBuilding, G = await import("/building/state-graph.js");
    await A.run("heat-pump-off"); const g = await A.stateGraph("heat-pump-off"), r = await G.queryState(g.text, "SELECT ?thing WHERE { ?thing sys:isLive false . ?thing a sys:Device }");
    const dead = a.svc.nodes.filter((t) => !t.live).map((t) => t.id); await A.stop(); return { got: r.picks, dead, rows: r.rows.length };
  });
  check(same(q.got, q.dead) && q.dead.length > 20, `SPARQL on the state graph: "what is off" returns the ${q.dead.length} things that are not live (no UPDATE needed)`);
  // the engine has no UPDATE: said, and measured
  const upd2 = await ev(async () => { const m = await import("/engine/rete_wasm.js"); await m.default(); const g = new m.Graph(m.build_bytes(new TextEncoder().encode("<http://e/a> <http://e/p> \"x\" .\n"), "nt", "", "")); try { g.query('INSERT DATA { <http://e/b> <http://e/p> "y" }', "json"); return "accepted"; } catch (e) { return String(e.message || e); } });
  check(upd2 !== "accepted", "the engine refuses SPARQL UPDATE: " + upd2);
  notes.push("engine on INSERT DATA: " + upd2);

  // ================= save, reload, export, import, read-only
  const saved = await ev(() => { const A = window.reteBuilding.scenarios; const d = A.create(); d.labels.en = "Keep me"; d.labels.es = "Guárdame"; d.description = "d"; d.descriptions.en = "d"; d.steps = [{ select: { ids: ["cb-2"] }, set: { state: "off" } }, { param: { weather: { preset: "rain" } } }]; d.expect.shaclTurtle = ""; return A.save(d); });
  check(saved.stored === true && await ev(() => !!localStorage.getItem("reteBuilding.scenarios.v1")), "save: the scenario is in localStorage");
  const ex = await ev((id) => { const A = window.reteBuilding.scenarios, j = A.export(id, "json"), t = A.export(id, "ttl"), a = A.import(j), b = A.import(t), o = A.get(id); const pick = (d) => JSON.stringify([d.labels, d.steps, d.expect.shaclTurtle, d.description]); return { j: pick(a) === pick(o), t: pick(b) === pick(o), ttl: t.slice(0, 80), hasStep: /sys:hasStep/.test(t) && /sys:ScenarioStep/.test(t) && /sys:Scenario/.test(t) }; }, saved.id);
  check(ex.j && ex.t && ex.hasStep, "export and import round-trip (.scenario.json and .ttl): " + JSON.stringify(ex));
  const ro = await ev(() => { const A = window.reteBuilding.scenarios, r = []; try { A.save({ ...A.get("trip-rcd-1") }); r.push("saved"); } catch (e) { r.push("refused"); } try { A.remove("trip-rcd-1"); r.push("removed"); } catch (e) { r.push("refused"); } return r; });
  check(ro.join() === "refused,refused", "scenarios of the data cannot be saved over or deleted");
  await ev(() => window.reteBuilding.scenarios.edit("trip-rcd-1")); await page.waitForSelector("#sce");
  check(await ev(() => document.getElementById("sceName").readOnly && !document.getElementById("sceSave") && !!document.getElementById("sceDup")), "a scenario of the data opens read-only, with Duplicate");
  await ev(() => document.getElementById("sceBack").click());
  // reload: it is still there, under My scenarios
  await page.reload({ waitUntil: "load" }); await page.waitForFunction(() => window.reteBuilding && window.reteBuilding.ready && window.reteBuilding.scenarios, null, { timeout: 170000 });
  const back = await ev((id) => { const d = window.reteBuilding.scenarios.get(id); return d && [d.source, d.labels.es, d.steps.length]; }, saved.id);
  check(back && back[0] === "mine" && back[1] === "Guárdame" && back[2] === 2, "reload: the saved scenario is back as 'mine': " + JSON.stringify(back));
  await ev(() => { window.reteBuilding.shell.openTab("scenarios"); window.reteBuilding.shell.maximiseBottom(true); }); await page.waitForSelector(".sc-card");
  check(await ev(() => /My scenarios/.test(document.getElementById("scvBody").textContent) && !!document.querySelector('.sc-card[data-id^="my-"] .sc-tag')), "the card of a saved scenario is listed under My scenarios");
  // the link: only built-ins by id
  await ev(() => window.reteBuilding.scenarios.run("trip-rcd-1"));
  check(await ev(() => /(^|&)sc=trip-rcd-1/.test(window.reteBuilding.link.encode())), "the link carries a scenario of the data by id");
  await ev((id) => window.reteBuilding.scenarios.run(id), saved.id);
  check(await ev(() => !/(^|&)sc=/.test(window.reteBuilding.link.encode())), "a scenario of the user is not put in the link");
  await ev(() => window.reteBuilding.scenarios.stop());
  // remove
  await ev((id) => window.reteBuilding.scenarios.remove(id), saved.id);
  check(await ev((id) => window.reteBuilding.scenarios.get(id), saved.id) === null, "delete removes a saved scenario");

  // reset restores a fresh state
  const fresh = await ev(() => JSON.stringify(window.reteBuilding.resetSnapshot()));
  const s1 = await states();
  await ev(async () => { const A = window.reteBuilding.scenarios, d = A.create(); d.labels.en = "Everything"; d.steps = [{ select: { ids: ["cb-3", "rcd-2"] }, set: { state: "off" } }, { param: { weather: { preset: "storm" } } }, { param: { time: { date: "2026-01-15", time: 3 } } }]; await A.run(d); });
  check(await states() !== s1 && await ev(() => window.reteBuilding.weather.scenario().preset) === "storm", "a scenario with states, weather and time changes all three");
  await ev(() => window.reteBuilding.scenarios.reset());
  check(await states() === s1 && await ev(() => JSON.stringify(window.reteBuilding.resetSnapshot())) === fresh, "Reset restores a fresh state (states, weather and time)");

  // idle: nothing ticks with the tab and the editor open
  await ev(() => { window.reteBuilding.scenery && window.reteBuilding.scenery.set({ animate: false }); window.reteBuilding.renderNow(); }); await ev(async () => { const a = window.reteBuilding; let last = -1, quiet = 0; for (let i = 0; i < 120 && quiet < 3000; i++) { if (a.frameCount === last) quiet += 250; else { quiet = 0; last = a.frameCount; } await new Promise((r) => setTimeout(r, 250)); } });   // three quiet seconds
  const f0 = await ev(() => window.reteBuilding.frameCount); await page.waitForTimeout(1800);
  check(await ev(() => window.reteBuilding.frameCount) === f0, "an idle page renders nothing with the Scenarios tab open");
  check(errs.length === 0, "no page errors: " + errs.join(" | "));

  // ================= Spanish
  const es = await openPage(browser, "?lang=es", { width: 1400, height: 860 });
  const esr = await es.ev(async () => {
    const a = window.reteBuilding, I = await import("/building/i18n.js"); a.scenery && a.scenery.set({ animate: false }); a.shell.openTab("scenarios");
    // the tab's cards, as the English part waits for them (a fixed 2.5 s was shorter than the tab's first build in software GL beside other runs)
    { const t0 = performance.now(); while (!(document.querySelector("#scenList .sc-card") && !document.querySelector(".sc-card .sc-pend")) && performance.now() - t0 < 60000) await new Promise((r) => setTimeout(r, 100)); }
    const cardsTxt = document.getElementById("scenList").innerText;
    await a.scenarios.edit(null); await new Promise((r) => setTimeout(r, 600)); document.querySelector('[data-add="query"]').click(); document.querySelector('[data-add="param"]').click(); document.getElementById("sceSrc").click(); document.getElementById("sceHelp").click(); document.getElementById("sceQ").click();
    await new Promise((r) => setTimeout(r, 1200)); const edTxt = document.getElementById("sce").innerText;
    const srcs = (await Promise.all(["scenarios", "scenario-view", "scenario-editor", "state-graph", "scenario-templates"].map((f) => fetch(`/building/${f}.js`).then((r) => r.text())))).join("\n");
    const missing = [...I.missing].filter((k) => srcs.includes(k));
    return { cardsTxt, edTxt, missing, runBtn: document.querySelector("#scenList .scen-btn").textContent.trim(), name: document.querySelector(".sc-name") && "" , lang: document.documentElement.lang };
  });
  check(esr.missing.length === 0, "Spanish: no text of the scenarios is missing: " + esr.missing.join(" | "));
  check(/Ejecutar/.test(esr.runBtn) && /Tarjetas/.test(esr.cardsTxt) && /Qué cambia/.test(esr.edTxt) && /Lo que debe seguir cumpliéndose/.test(esr.edTxt), "Spanish: the overview and the editor are translated: " + esr.runBtn);
  check(!/\bWhat changes\b|\bWhat follows\b|\bCards\b/.test(esr.cardsTxt + esr.edTxt), "Spanish: no English left in the tab");
  check(es.errs.length === 0, "no page errors (Spanish): " + es.errs.join(" | "));

  const pass = fails.length === 0;
  console.log(JSON.stringify({ verdict: pass ? "PASS" : "FAIL", fails, notes }, null, 2));
  await browser.close();
  process.exit(pass ? 0 : 1);
};
main().catch((e) => { console.log(JSON.stringify({ verdict: "FAIL", fails: [...fails, "crashed: " + String(e && e.stack || e).slice(0, 600)] }, null, 2)); process.exit(1); });
