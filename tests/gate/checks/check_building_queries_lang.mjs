// The ready SPARQL examples of the FZK-Haus viewer in Spanish and in German (the English side, the highlights, the panel, the console and the stores are check_building_queries.mjs):
// every example runs in both languages, its labels come out in the language of the page (and the query asks for them), it returns at least its stated rows, the two languages
// return the same number of rows for every example (a language tag must not change what is found), the Queries panel's chips and titles are translated, no key is missing in German,
// no page errors. The pages run each example once (its rows and labels: _fzk_queries.mjs RUN_ALL lite).
// Needs the network or FZK_SYSTEMS_DIR / FZK_WEATHER_DIR / FZK_LAND_DIR (see _fzk_data.mjs). Usage: PGPORT=8090 node check_building_queries_lang.mjs
import { launchBrowser } from "./_browser.mjs";
import { FZK_ARGS } from "./_fzk_data.mjs";
import { open, RUN_ALL } from "./_fzk_queries.mjs";

const PORT = process.env.PGPORT || "8090";
const fails = [], notes = {};
const check = (ok, what) => { if (!ok) fails.push(what); };

const main = async () => {
  const browser = await launchBrowser({ args: FZK_ARGS });
  const esOpening = open(browser, "es", PORT), deOpening = open(browser, "de", PORT);   // both load at once; the examples run one page after the other
  const es = await esOpening;
  const ees = (await es.page.evaluate(RUN_ALL, { lang: "es", lite: true })).recs;
  const e1 = ees.filter((r) => r.err); check(e1.length === 0, "Spanish: every example runs: " + e1.slice(0, 4).map((r) => r.id + ": " + r.err).join(" | "));
  const e2 = ees.filter((r) => !r.err && !(r.allowEmpty && r.rows === 0) && (r.nLabelBad > 0 || !r.queryLang)); check(e2.length === 0, "Spanish: labels come out in Spanish (and the query asks for them): " + e2.slice(0, 5).map((r) => r.id + " " + JSON.stringify(r.badLabels)).join(" | "));
  const e3 = ees.filter((r) => !r.err && !r.allowEmpty && r.rows < r.minRows); check(e3.length === 0, "Spanish: every example returns at least the rows it states: " + e3.slice(0, 4).map((r) => r.id + " " + r.rows).join(" | "));
  const ui = await es.page.evaluate(async () => {
    const A = window.reteBuilding, X = await import("/building/examples.js"), sl = (ms) => new Promise((r) => setTimeout(r, ms)), I = await import("/building/i18n.js");
    A.shell.openSide("query"); await sl(200);
    return { chips: [...document.querySelectorAll(".qx-chip")].map((b) => b.childNodes[0].textContent), first: document.querySelector(".qx-row .qbtn").childNodes[0].textContent, missing: [...I.missing].filter((k) => A.examples.some((e) => e.id && (k === X.CATEGORIES.find((c) => c.id === e.category).title))), miss: [...I.missing].slice(0, 6) };
  });
  check(ui.chips[0] === "Todo" && ui.chips.includes("Estructura") && ui.first === "Estancias de cada planta" && ui.missing.length === 0, "Spanish: the chips, the titles and the categories are translated: " + JSON.stringify({ chips: ui.chips.slice(0, 4), first: ui.first }));
  check(ui.miss.length === 0, "Spanish: no missing key after the examples and the panel: " + JSON.stringify(ui.miss));
  check(es.errs.length === 0, "Spanish: no page errors: " + es.errs.join(" | "));
  await es.ctx.close();

  const de = await deOpening;
  const dde = (await de.page.evaluate(RUN_ALL, { lang: "de", lite: true })).recs;
  const d1 = dde.filter((r) => r.err); check(d1.length === 0, "German: every example runs: " + d1.slice(0, 4).map((r) => r.id + ": " + r.err).join(" | "));
  const d2 = dde.filter((r) => !r.err && !(r.allowEmpty && r.rows === 0) && (r.nLabelBad > 0 || !r.queryLang)); check(d2.length === 0, "German: labels come out in German (and the query asks for them): " + d2.slice(0, 5).map((r) => r.id + " " + JSON.stringify(r.badLabels)).join(" | "));
  const d3 = dde.filter((r) => !r.err && !r.allowEmpty && r.rows < r.minRows); check(d3.length === 0, "German: every example returns at least the rows it states: " + d3.slice(0, 4).map((r) => r.id + " " + r.rows).join(" | "));
  const byEs = Object.fromEntries(ees.map((r) => [r.id, r]));
  const diff = dde.filter((r) => !r.err && byEs[r.id] && !byEs[r.id].err && r.rows !== byEs[r.id].rows);
  check(diff.length === 0 && dde.length === ees.length, "Spanish and German: every example has the same number of rows in both languages: " + diff.slice(0, 5).map((r) => r.id + " " + byEs[r.id].rows + "/" + r.rows).join(" | "));
  const uiDe = await de.page.evaluate(async () => { const A = window.reteBuilding, I = await import("/building/i18n.js"); A.shell.openSide("query"); await new Promise((r) => setTimeout(r, 300)); return { chips: [...document.querySelectorAll(".qx-chip")].map((b) => b.childNodes[0].textContent), missing: [...I.missing] }; });
  check(uiDe.chips[0] === "Alle" && uiDe.missing.length === 0, "German: the chips, the titles and the categories are translated, no missing key: " + JSON.stringify([uiDe.chips.slice(0, 4), uiDe.missing.slice(0, 6)]));
  check(de.errs.length === 0, "German: no page errors: " + de.errs.join(" | "));
  notes.examples = ees.length; notes.slowestEs = [...ees].sort((a, b) => (b.ms || 0) - (a.ms || 0)).slice(0, 3).map((r) => r.id + " " + r.ms + " ms");

  const pass = fails.length === 0;
  console.log(JSON.stringify({ verdict: pass ? "PASS" : "FAIL", ...notes, fails }, null, 2));
  await browser.close();
  process.exit(pass ? 0 : 1);
};
main().catch((e) => { console.log(JSON.stringify({ verdict: "FAIL", fails: [...fails, "exception: " + String(e && e.stack || e).slice(0, 600)] }, null, 2)); process.exit(1); });
