// The terminal and the search box of the FZK-Haus viewer (docs/building/terminal.js, menus.js "spotlight", the tab strip in dashboard.js):
// the bottom tab that holds the SPARQL editor is named SPARQL (app.console is unchanged) and a Terminal tab follows it; a command of every family
// does what the UI path does (the terminal calls the same commands, tools and app APIs); errors are reported, not thrown; completion offers ids and
// names in the page language; history, Ctrl+L, Ctrl+C, a pasted block of lines, a script and a chain with && ; "/" opens the search box from orbit,
// first person and with a tab focused, but not from a text field; "> xray on" runs a terminal command from the box; Spanish help with English
// command words; nothing ticks when idle; the tab strip with its two more tabs at 1400, 820 and 390 px; the Tools menu downloads the graph files and
// the status bar items carry icons with their text unchanged. Needs the house (data.graphplaza.com) and the 2026-11-29 services file (FZK_SYSTEMS_DIR).
// Usage: FZK_SYSTEMS_DIR=D:/.../data/cad/systems PGPORT=8116 node check_building_terminal.mjs
import { launchBrowser } from "./_browser.mjs";
import { routeFzkData, FZK_ARGS } from "./_fzk_data.mjs";
import { stat } from "node:fs/promises";

const PORT = process.env.PGPORT || "8090";
const fails = [];
const check = (ok, what) => { if (!ok) fails.push(what); };
const info = {};
const ARGS = FZK_ARGS;

async function open(browser, { lang = "en", w = 1400, h = 860 } = {}) {
  const ctx = await browser.newContext({ viewport: { width: w, height: h }, acceptDownloads: true });
  const page = await ctx.newPage();
  const errs = [];
  page.on("pageerror", (e) => errs.push(String(e).slice(0, 200)));
  page.on("console", (m) => { if (m.type() === "error" && !/Failed to load resource/.test(m.text())) errs.push("console " + m.text().slice(0, 200)); });
  await routeFzkData(page);
  await page.goto(`http://localhost:${PORT}/building.html?lang=${lang}`, { waitUntil: "load" });
  await page.waitForFunction(() => window.reteBuilding && window.reteBuilding.ready, null, { timeout: 290000 });
  await page.waitForTimeout(400);
  const ev = (f, a) => page.evaluate(f, a);
  const run = (line) => page.evaluate((l) => window.reteBuilding.terminal.run(l).then((r) => ({ ok: r.ok, output: r.output, data: r.data })), line);
  const A = (expr) => ev(`(() => { const app = window.reteBuilding; return eval(${JSON.stringify(expr)}); })()`);
  return { ctx, page, errs, ev, run, A };
}

const main = async () => {
  const browser = await launchBrowser({ args: ARGS });
  const p = await open(browser);
  const { page, ev, run, A } = p;
  const hasSvc = await ev(() => !!window.reteBuilding.svc);
  check(hasSvc, "the services layer loaded (the 2026-11-29 systems files were served)");
  if (!hasSvc) { console.log(JSON.stringify({ verdict: "FAIL", fails }, null, 2)); await browser.close(); process.exit(1); }

  // ---------- the tabs ----------
  const tabs = await ev(() => [...document.querySelectorAll("#btTabs .tab")].map((b) => ({ id: b.dataset.tab, text: b.textContent.trim() })));
  check(tabs[0].id === "console" && tabs[0].text === "SPARQL" && tabs[1].id === "terminal" && tabs[1].text === "Terminal", `the first tab is SPARQL (id console) and the Terminal tab follows: ${JSON.stringify(tabs.slice(0, 3))}`);
  check(await A("typeof app.console.run === 'function' && typeof app.console.getText === 'function' && !!document.getElementById('tp-console') && app.shell.TABS[0][0] === 'console'"), "app.console and its panel are unchanged");
  check(await A("app.commands.list().some(c => c.id === 'tab.console' && c.title === 'Open SPARQL') && app.commands.list().some(c => c.id === 'tab.terminal') && app.commands.list().some(c => c.id === 'terminal.focus' && c.keys === 'Mod+`')"), "the commands tab.console (Open SPARQL), tab.terminal and terminal.focus (Ctrl+`) are in the table");
  await A("app.shell.openTab('console')");
  check(await ev(() => document.getElementById("conRun") && document.activeElement && document.activeElement.id === "edTa"), "opening the SPARQL tab still focuses the editor");
  await A("app.shell.openTab('terminal')"); await page.waitForTimeout(300);
  check(await ev(() => document.activeElement && document.activeElement.id === "tmIn" && /^fzk:orbit ›$/.test(document.getElementById("tmPs").textContent.trim())), "opening the Terminal tab focuses its input, the prompt says fzk:orbit ›");

  // ---------- a command of every family, against the UI path ----------
  let r = await run("help");
  check(r.ok && /select/.test(r.output) && /sparql/.test(r.output), "help lists the commands");
  r = await run("commands palette");
  check(r.ok && /palette/.test(r.output), "commands <filter> lists the command table");
  r = await run("tools get_sun");
  check(r.ok && /get_sun/.test(r.output), "tools <filter> lists the WebMCP tools");
  // things
  r = await run("select Küche");
  check(r.ok && (await A("app.selectedInfo() && app.selectedInfo().kind === 'room' && app.selectedInfo().label === 'Küche'")), "select Küche selects the room (the same selection a click makes)");
  r = await run("unselect"); check(r.ok && (await A("app.selectedInfo() == null")), "unselect clears the selection");
  r = await run("select Fenster");
  check(!r.ok && /matches \d+ things/.test(r.output) && /Window \d, ground floor/.test(r.output), "an ambiguous name prints a numbered list (names in the page language) and does not select");
  r = await run("select 2"); check(r.ok && (await A("/Fenster/.test(app.selectedInfo().label)")), "select 2 picks the second of the list");
  r = await run("info"); check(r.ok && /class: IfcWindow/.test(r.output), "info prints the facts of the selection");
  r = await run("goto Wohnen"); check(r.ok && (await A("app.selectedInfo() && app.selectedInfo().label === 'Wohnen'")), "goto <room> frames and selects the room in orbit");
  r = await run("ls rooms"); check(r.ok && Array.isArray(r.data) && r.data.length === 7, "ls rooms lists the 7 rooms");
  r = await run("ls doors"); check(r.ok && r.data.length === 5, "ls doors lists the 5 doors");
  r = await run("ls devices in Küche of electrical"); check(r.ok && r.data.length >= 8 && r.data.every((x) => x.sy === "electrical"), `ls devices in <room> of <system> filters (${r.data && r.data.length} rows)`);
  r = await run("ls systems"); check(r.ok && r.data.length >= 10, "ls systems"); r = await run("ls scenarios"); check(r.ok && r.data.some((x) => x.id === "power-cut"), "ls scenarios");
  for (const w of ["variables", "layers", "tabs", "panels"]) { r = await run("ls " + w); check(r.ok && r.output.length > 20, "ls " + w); }
  r = await run("find hob"); check(r.ok && /sock-hob/.test(r.output), "find <text> searches rooms, elements and devices");
  // states
  await A("app.setState(app.stateList().find(s => s.label === 'Haustuer').id, 'closed')");
  r = await run("open Haustuer");
  check(r.ok && (await A("app.getState(app.stateList().find(s => s.label === 'Haustuer').id)")) === "open", "open Haustuer opens the door (app.getState says so)");
  r = await run("close Haustuer"); check(r.ok && (await A("app.getState(app.stateList().find(s => s.label === 'Haustuer').id)")) === "closed", "close Haustuer closes it");
  r = await run("set EG-Fenster-1 tilted"); check(r.ok && (await A("app.getState(app.stateList().find(s => s.label === 'EG-Fenster-1').id)")) === "tilted", "set <window> tilted");
  r = await run("set Haustuer tilted"); check(!r.ok && /not allowed/.test(r.output) && /Allowed: closed, open/.test(r.output), "a state the door cannot take is refused, with the allowed ones");
  r = await run("toggle Haustuer"); check(r.ok && (await A("app.getState(app.stateList().find(s => s.label === 'Haustuer').id)")) === "open", "toggle flips the door");
  await run("close Haustuer"); await run("set EG-Fenster-1 closed");
  const lamp = await A("(app.stateList().find(s => s.kind === 'light-ceiling' || /^light/.test(s.kind)) || {}).id");
  if (lamp) { r = await run("on " + lamp); check(r.ok && (await A(`app.getState(${JSON.stringify(lamp)})`)) === "on", "on <device> switches it on"); r = await run("off " + lamp); check(r.ok && (await A(`app.getState(${JSON.stringify(lamp)})`)) === "off", "off <device> switches it off"); }
  r = await run("tap tap-outdoor on"); check(r.ok && (await A("app.svc.tapList().find(x => x.id === 'tap-outdoor').open")), "tap <fixture> on opens it"); await run("tap tap-outdoor off");
  // look
  r = await run("layer heating off"); check(r.ok && (await A("app.svc.layerState().find(l => l.id === 'heating').visible")) === false, "layer heating off hides the layer (as the Layers menu does)");
  await run("layer heating on");
  r = await run("xray on"); check(r.ok && (await A("app.svc.isXray()")) === true, "xray on"); await run("xray off");
  r = await run("isolate electrical"); check(r.ok && (await A("app.svc.isolated")) === "electrical", "isolate <system>"); await run("isolate off"); check((await A("app.svc.isolated")) == null, "isolate off");
  r = await run("quality low"); check(r.ok && (await A("app.getQuality()")) === "low", "quality low"); await run("quality high");
  r = await run("view quad"); check(r.ok && (await A("app.viewport.getLayout()")) === "quad", "view quad"); await run("view single"); check((await A("app.viewport.getLayout()")) === "single", "view single");
  r = await run("section z 1.2"); check(r.ok && (await A("app.section.get().z.enabled && Math.abs(app.section.get().z.position - 1.2) < 1e-6")), "section z 1.2"); await run("section z off"); check(!(await A("app.section.get().z.enabled")), "section z off");
  r = await run("date 2026-06-21"); check(r.ok && (await A("app.sun.get().date")) === "2026-06-21", "date 2026-06-21");
  r = await run("time 14:30"); check(r.ok && (await A("app.sun.get().timeStr")) === "14:30", "time 14:30 sets the sun (the sun API says so)");
  r = await run("day 100"); check(r.ok && (await A("app.sun.get().date")) === "2026-04-10", "day 100 is 10 April");
  r = await run("play"); check(r.ok && (await A("app.sun.isPlaying()")) === true, "play"); r = await run("stop"); check(r.ok && (await A("app.sun.isPlaying()")) === false, "stop");
  r = await run("tab results"); check(r.ok && (await A("app.shell.state().bottom")) === "results", "tab results"); r = await run("panel sun"); check(r.ok && (await A("app.shell.state().side")) === "sun", "panel sun");
  r = await run("tab terminal"); r = await run("dock right"); check(r.ok && (await A("app.shell.state().dock")) === "right", "dock right"); await run("dock bottom");
  // tools and commands
  const direct = await ev(() => window.reteBuildingTools.call("get_state"));
  r = await run("tool get_state"); check(r.ok && JSON.stringify(r.data) === JSON.stringify(direct), "tool get_state prints the JSON the tool returns (equal to calling the tool)");
  r = await run(":get_sun"); check(r.ok && r.data && r.data.date === "2026-04-10", ":name is a shorthand for tool name");
  r = await run("tool set_sun time=09:15"); check(r.ok && (await A("app.sun.get().timeStr")) === "09:15", "tool <name> key=value");
  r = await run('tool set_sun {"time": "10:45"}'); check(r.ok && (await A("app.sun.get().timeStr")) === "10:45", "tool <name> with a JSON argument");
  const schema = await ev(() => window.reteBuildingTools.list().find((x) => x.name === "set_sun").inputSchema);
  r = await run("tool set_sun --schema"); check(r.ok && JSON.stringify(r.data) === JSON.stringify(schema), "tool <name> --schema prints the input schema");
  r = await run("view.minimap"); check(typeof r.ok === "boolean" && /./.test(r.output), "a bare command id runs the command");
  r = await run("run theme.toggle"); check(r.ok && (await A("document.documentElement.dataset.theme")) === "light", "run <id> runs a command of the table (the theme)"); await run("run theme.toggle");
  // simulate
  r = await run("weather 2025"); check(r.ok && (await A("app.weather.source()")) === "y2025", "weather 2025"); r = await run("weather now"); check(r.ok && /source: y2025/.test(r.output), "weather now");
  r = await run("weather preset rain"); check(r.ok && (await A("app.weather.simulated()")) === true, "weather preset rain"); await run("weather preset data"); await run("weather tmy");
  r = await run("energy now"); check(r.ok && /pvW/.test(r.output), "energy now"); r = await run("energy set battery=2 trees=off"); check(r.ok && (await A("app.energy.params().batteryScale")) === 2 && (await A("app.energy.params().treesShade")) === false, "energy set battery=2 trees=off maps to the parameters"); await run("tool set_energy_params {\"reset\": true}");
  r = await run("thermal run"); check(r.ok && r.data && r.data.rooms.length === 7, "thermal run (7 rooms)"); check((await A("app.shell.state().bottom")) === "terminal", "the thermal run leaves the terminal open");
  const notLive0 = await A("app.svc.nodes.filter(x => !x.live).length");
  r = await run("scenario power-cut"); const notLive1 = await A("app.svc.nodes.filter(x => !x.live).length");
  check(r.ok && notLive1 > notLive0 + 50, `scenario power-cut switches things off (${notLive0} -> ${notLive1} not live)`);
  r = await run("reset states"); check(r.ok && (await A("app.svc.nodes.filter(x => !x.live).length")) === notLive0, "reset states puts them back");
  r = await run("trace sock-hob"); check(r.ok && /->/.test(r.output), "trace <device> prints the supply path");
  r = await run("undo"); check(typeof r.ok === "boolean", "undo answers");
  // queries
  const triples = await A("app.graphInfo && app.graphInfo.triples");
  r = await run("sparql SELECT (COUNT(*) AS ?n) WHERE { ?s ?p ?o }");
  check(r.ok && r.data && +r.data[0].n === triples && triples > 1000, `sparql prints the triple count (${r.data && r.data[0].n} = ${triples})`);
  check((await A("document.getElementById('stGraph').textContent.replace(/[^0-9]/g, '')")) === String(triples), "the status bar shows the same triple count");
  r = await run("sparql --graph weather ASK { ?s ?p ?o }"); check(r.ok && /ASK → true/.test(r.output) && (await A("app.queryStore")) !== "weather", "sparql --graph weather asks the weather file and puts the graph back");
  r = await run("sparql SELECT broken {"); check(!r.ok && /✗/.test(r.output), "a broken query is an error line, not an exception");
  r = await run("examples"); check(r.ok && r.data.length > 20, "examples lists the ready queries"); const ex = r.data[0].id;
  r = await run("example " + ex); check(r.ok && /SELECT|ASK/.test(r.output), "example <id> shows the query and runs it");
  r = await run("shacl"); check(r.ok, "shacl lists the examples");
  r = await run("lang"); check(r.ok && /language: en/.test(r.output), "lang shows the language");
  r = await run("link"); check(r.ok && /#v=1/.test(r.output), "link prints the shareable link");
  r = await run("about"); check(r.ok, "about"); r = await run("version"); check(r.ok, "version");
  r = await run("echo one two"); check(r.ok && r.output === "one two", "echo");
  r = await run("sleep 30"); check(r.ok, "sleep");

  // ---------- errors are reported, not thrown ----------
  r = await run("frobnicate"); check(!r.ok && /Unknown command "frobnicate"/.test(r.output), "an unknown command is reported");
  r = await run("selct Kitchen"); check(!r.ok && /Did you mean: .*select/.test(r.output), "a typo suggests the nearest command");
  r = await run("tool get_state {bad"); check(!r.ok && /not valid JSON/.test(r.output), "bad JSON is reported");
  r = await run("tool nope"); check(!r.ok && /No tool "nope"/.test(r.output), "an unknown tool is reported");
  r = await run("time 25:99x"); check(!r.ok, "a bad time is refused"); r = await run("layer nothing on"); check(!r.ok && /No system/.test(r.output), "an unknown system is refused");
  r = await run("open Haustuer extra words nobody"); check(typeof r.ok === "boolean", "extra words do not throw");

  // ---------- chains, scripts, comments ----------
  await run("time 14:30");
  r = await run("open Nope && time 10:00"); check(!r.ok && (await A("app.sun.get().timeStr")) === "14:30", "a chain stops at a failing &&: the time is unchanged");
  r = await run("open Nope ; time 10:00"); check((await A("app.sun.get().timeStr")) === "10:00", "; goes on after a failure");
  r = await run("echo a && echo b # a comment"); check(r.ok && r.output === "a\nb", "&& continues after success and # starts a comment");
  r = await run("echo one\ndate 2026-03-20\ntime 09:00\necho four\nquality medium");
  check(r.ok && r.output.indexOf("one") < r.output.indexOf("2026-03-20") && r.output.indexOf("2026-03-20") < r.output.indexOf("four") && /5 lines ran/.test(r.output) && (await A("app.sun.get().date + ' ' + app.sun.get().timeStr")) === "2026-03-20 09:00" && (await A("app.getQuality()")) === "medium", "a script of five lines runs in order");
  await run("quality high");
  r = await run("script hot-afternoon"); check(r.ok && (await A("app.sun.get().date")) === "2025-07-02" && (await A("app.getState(app.stateList().find(s => s.label === 'Terrassentuer').id)")) === "open", "the ready script hot-afternoon runs (2 July 2025, the patio door open)");
  r = await run("script power-cut-night"); check(r.ok, "power-cut-night runs"); r = await run("script tour-services"); check(r.ok, "tour-services runs"); await run("reset all");
  r = await run("help scripts"); check(r.ok && /hot-afternoon/.test(r.output) && /power-cut-night/.test(r.output) && /tour-services/.test(r.output), "help scripts shows the three ready scripts");
  r = await run("help select"); check(r.ok && /^select <name\|id\|number>/.test(r.output), "help <command> shows the usage");
  const reg = await ev(() => { const t = window.reteBuilding.terminal; t.register({ name: "hello", summary: "Say hello", usage: "hello <who>", run: async (a, io) => { io.text("hi " + a._.join(" ")); return true; } }); return t.run("hello world").then((x) => x.output); });
  check(reg === "hi world", "app.terminal.register adds a command");
  check(await ev(() => window.reteBuilding.terminal.complete("hel").some((c) => c.v === "hello")), "a registered command is completed");

  // ---------- completion, history, keys, paste ----------
  const comp = await ev(() => { const t = window.reteBuilding.terminal; const v = (l) => t.complete(l).map((c) => c.v); return { sel: v("select Kue"), layer: v("layer h"), sc: v("scenario pow"), tool: v(":get_s"), cmd: v("xr"), op: v("open Haus"), mode: v("mode w"), id: v("run view.z") }; });
  check(comp.sel.includes("Küche") && comp.layer.includes("heating") && comp.sc.includes("power-cut") && comp.tool.includes(":get_sun") && comp.cmd.includes("xray") && comp.op.includes("Haustuer") && comp.mode.includes("walk") && comp.id.includes("view.zen"), "completion offers names, system ids, scenario ids, tools, commands and command ids: " + JSON.stringify(comp).slice(0, 300));
  await A("app.shell.openTab('terminal')"); await page.waitForTimeout(250);
  await page.click("#tmIn"); await page.keyboard.type("echo first"); await page.keyboard.press("Enter"); await page.waitForTimeout(150);
  await page.keyboard.type("echo second"); await page.keyboard.press("Enter"); await page.waitForTimeout(150);
  await page.keyboard.press("ArrowUp"); const up1 = await ev(() => document.getElementById("tmIn").value); await page.keyboard.press("ArrowUp"); const up2 = await ev(() => document.getElementById("tmIn").value); await page.keyboard.press("ArrowDown"); const dn = await ev(() => document.getElementById("tmIn").value);
  check(up1 === "echo second" && up2 === "echo first" && dn === "echo second" && (await ev(() => window.reteBuilding.terminal.history().slice(-2).join("|"))) === "echo first|echo second", `history: Up, Up, Down (${up1} / ${up2} / ${dn})`);
  await page.keyboard.press("Control+a"); await page.keyboard.press("Backspace");
  await page.keyboard.type("xra"); await page.keyboard.press("Tab"); check((await ev(() => document.getElementById("tmIn").value)).trim() === "xray", "Tab completes a command word");
  await page.keyboard.type("o"); await page.keyboard.press("Tab"); await page.waitForTimeout(150);
  check(await ev(() => !document.getElementById("tmSug").hidden && document.querySelectorAll("#tmSug .tm-s").length >= 2), "Tab with several candidates shows the suggestion list");
  await page.keyboard.press("Escape"); check(await ev(() => document.getElementById("tmSug").hidden && document.activeElement.id === "tmIn"), "Escape closes the list first");
  await page.keyboard.press("Control+a"); await page.keyboard.press("Backspace");
  await page.keyboard.type("sleep 5000"); await page.keyboard.press("Enter"); await page.waitForTimeout(300);
  check(await ev(() => document.querySelector(".tm").classList.contains("busy")), "a running command marks the terminal busy");
  await page.keyboard.press("Control+c"); await page.waitForTimeout(400);
  check(await ev(() => !document.querySelector(".tm").classList.contains("busy") && /Cancelled/.test(document.getElementById("tmOut").textContent) && /\^C/.test(document.getElementById("tmOut").textContent)), "Ctrl+C cancels the running command");
  await page.keyboard.press("Control+l"); check(await ev(() => document.getElementById("tmOut").children.length === 0), "Ctrl+L clears the screen");
  await page.keyboard.press("Escape"); check(await ev(() => document.activeElement.id !== "tmIn"), "Escape (empty list) leaves the input");
  await A("app.shell.openTab('terminal')"); await page.waitForTimeout(250);
  // a pasted block of lines asks once
  await ev(() => { const i = document.getElementById("tmIn"); i.focus(); const dt = new DataTransfer(); dt.setData("text", "echo p1\necho p2\necho p3\n"); i.dispatchEvent(new ClipboardEvent("paste", { clipboardData: dt, bubbles: true, cancelable: true })); });
  check(await ev(() => /Run 3 lines\?/.test(document.getElementById("tmOut").textContent)), "a pasted block of lines asks \"Run 3 lines?\"");
  await page.click(".tm-confirm .primary"); await page.waitForTimeout(600);
  check(await ev(() => /p1[\s\S]*p2[\s\S]*p3/.test(document.getElementById("tmOut").textContent) && /3 lines ran/.test(document.getElementById("tmOut").textContent)), "Run runs the pasted lines in order");
  // output rows are clickable
  await run("ls rooms"); await page.click('#tmOut tr.click >> text=Kitchen'); /* the table shows the name in the page language */ check(await A("app.selectedInfo() && app.selectedInfo().label === 'Küche'"), "a row of a result table selects the thing in 3D");
  r = await run("tool get_state"); check(await ev(() => !!document.querySelector("#tmOut details.tm-det") || !!document.querySelector("#tmOut pre.tm-json")), "JSON output is drawn (collapsible when long)");
  const logged = await ev(() => window.reteBuilding.logs.query({ source: "terminal", limit: 500 }).length); check(logged > 60, `every command is in the log with the source terminal (${logged})`);
  // the prompt follows the camera and the room
  await run("mode walk"); await run("goto Küche"); await page.waitForTimeout(300);
  check(await ev(() => /^fzk:first-person\/Kitchen ›$/.test(document.getElementById("tmPs").textContent.trim())), "the prompt reads fzk:first-person/Kitchen › in first person: " + (await ev(() => document.getElementById("tmPs").textContent)));

  // ---------- the search box ("spotlight") ----------
  const spot = async (key) => { await page.keyboard.press(key); await page.waitForTimeout(250); return ev(() => !!document.getElementById("palette")); };
  await page.keyboard.press("Escape"); await ev(() => document.activeElement && document.activeElement.blur());
  check(await spot("/"), "\"/\" opens the search box in first person (pointer released)");
  const box = await ev(() => { const b = document.querySelector("#palette .box").getBoundingClientRect(); return { top: Math.round(b.top), h: innerHeight, hint: document.getElementById("palHint").textContent, groups: [...document.querySelectorAll("#palList .pg")].map((g) => g.textContent), icons: document.querySelectorAll("#palList .pico svg").length, keys: document.querySelectorAll("#palList .tag.key").length, focus: document.activeElement.tagName }; });
  check(box.top > box.h * 0.2 && box.top < box.h * 0.45 && /› for the terminal/.test(box.hint) && box.icons >= 8 && box.keys >= 3 && box.focus === "INPUT", "the box sits about a third from the top, has the hint line, icons and the keys at the right: " + JSON.stringify(box));
  await page.keyboard.press("Escape"); check(await ev(() => !document.getElementById("palette")), "Escape closes the box");
  await run("mode orbit"); await page.waitForTimeout(300); await ev(() => document.activeElement && document.activeElement.blur());
  check(await spot("/"), "\"/\" opens the search box from orbit");
  await page.keyboard.type("kuch"); await page.waitForTimeout(250);
  const g1 = await ev(() => ({ groups: [...document.querySelectorAll("#palList .pg")].map((g) => g.textContent), opts: [...document.querySelectorAll("#palList [role=option]")].map((o) => o.textContent) }));
  check(g1.opts.some((o) => /Kitchen/.test(o) && /Room/.test(o)) && g1.groups.includes("Rooms"), "fuzzy search finds the room under Rooms: " + JSON.stringify(g1).slice(0, 240));
  await page.keyboard.press("Enter"); await page.waitForTimeout(300);
  check(await A("app.selectedInfo() && app.selectedInfo().label === 'Küche'"), "Enter selects it");
  await page.keyboard.press("/"); await page.waitForTimeout(250);
  check(await ev(() => document.querySelector("#palList .pg").textContent === "Recent" && /Kitchen/.test(document.querySelector("#palList [role=option]").textContent)), "with the input empty the recent choice comes first");
  await page.keyboard.press("Escape");
  await page.keyboard.press("/"); await page.waitForTimeout(200); await page.keyboard.type("xray"); await page.waitForTimeout(200); check(await ev(() => [...document.querySelectorAll("#palList [role=option]")].some((o) => /x-ray/i.test(o.textContent))), "an English id or word finds the command (x-ray)"); await page.keyboard.press("Escape");
  await page.keyboard.press("/"); await page.waitForTimeout(200); await page.keyboard.type("set_sun"); await page.waitForTimeout(200); check(await ev(() => [...document.querySelectorAll("#palList .pg")].some((g) => g.textContent === "Tools") && [...document.querySelectorAll("#palList [role=option]")].some((o) => /set_sun/.test(o.textContent))), "WebMCP tools are found under Tools"); await page.keyboard.press("Escape");
  await page.keyboard.press("/"); await page.waitForTimeout(200); await page.keyboard.type("> xray on"); await page.waitForTimeout(250);
  check(await ev(() => /X-ray/.test(document.getElementById("palHint").textContent)), "a line that starts with > shows what the command does");
  await page.keyboard.press("Enter"); await page.waitForTimeout(700);
  check((await A("app.svc.isXray()")) === true && (await ev(() => /xray on/.test(document.getElementById("stMsg").textContent) && /open in terminal/.test(document.getElementById("stMsg").textContent))), "> xray on turns x-ray on and the status bar shows the result with \"open in terminal\"");
  await page.click("#stMsg .lnk"); await page.waitForTimeout(300); check((await A("app.shell.state().bottom")) === "terminal", "\"open in terminal\" opens the terminal"); await run("xray off");
  await ev(() => document.activeElement && document.activeElement.blur());
  await page.keyboard.press("/"); await page.keyboard.type("? sele"); await page.waitForTimeout(250); check(await ev(() => [...document.querySelectorAll("#palList [role=option]")].some((o) => /select/.test(o.textContent))), "a line that starts with ? searches the help"); await page.keyboard.press("Escape");
  await page.keyboard.press("/"); await page.keyboard.type("= 1+1"); await page.waitForTimeout(250); check(await ev(() => document.querySelectorAll("#palList [role=option]").length === 0 && /Nothing is calculated/.test(document.getElementById("palHint").textContent)), "= evaluates nothing"); await page.keyboard.press("Escape");
  await page.focus("#tab-logs"); check(await spot("/"), "\"/\" opens the box with a tab button focused"); await page.keyboard.press("Escape");
  await A("app.shell.openTab('console')"); await page.locator("#edTa").click(); const before = await ev(() => document.getElementById("edTa").value.length); await page.keyboard.press("/");
  check(!(await ev(() => !!document.getElementById("palette"))) && (await ev(() => document.getElementById("edTa").value.length)) === before + 1, "\"/\" in the SPARQL editor types a slash and does not open the box");
  await page.keyboard.press("Control+z");
  await A("app.shell.openTab('terminal')"); await page.waitForTimeout(250); await page.click("#tmIn"); await page.keyboard.press("/");
  check(!(await ev(() => !!document.getElementById("palette"))) && (await ev(() => document.getElementById("tmIn").value)) === "/", "\"/\" in the terminal types a slash"); await page.keyboard.press("Backspace");
  await page.keyboard.press("Control+k"); await page.waitForTimeout(200); check(await ev(() => !!document.getElementById("palette")), "Ctrl+K still opens it from a field"); await page.keyboard.press("Escape");
  check(await ev(() => document.activeElement.id === "tmIn"), "Escape hands the focus back to where it was");

  // ---------- the Tools menu: graph files; the status bar icons ----------
  for (const [label, name] of [["house", "fzk-haus"], ["current", ".rete"]]) {
    await page.click('[data-menu="tools"]'); await page.waitForTimeout(150);
    const item = page.getByRole("menuitem", { name: label === "house" ? /Download the house graph/ : /Download the current graph/ });
    const [dl] = await Promise.all([page.waitForEvent("download", { timeout: 60000 }), item.click()]);
    const path = await dl.path(); const size = (await stat(path)).size;
    check(dl.suggestedFilename().endsWith(".rete") && dl.suggestedFilename().includes(name) && size > (label === "house" ? 50 : 100) * 1024, `Tools > Graph files > ${label}: a .rete of ${Math.round(size / 1024)} kB (${dl.suggestedFilename()})`);
    info["download_" + label] = { name: dl.suggestedFilename(), kB: Math.round(size / 1024) };
    await page.waitForTimeout(200);
  }
  const sb = await ev(() => [...document.querySelectorAll("#statusbar .st")].filter((e) => e.querySelector("svg")).map((e) => ({ id: e.id, own: e.textContent.trim(), t: (e.querySelector(".st-t") || {}).textContent })));
  check(sb.length >= 5 && ["stSel", "stMode", "stSun", "stQual", "stGraph", "stMcp"].every((id) => sb.some((x) => x.id === id)) && sb.every((x) => x.own.length > 1 && (x.t == null || x.own === x.t.trim())), "the status bar items show icons with their text unchanged: " + JSON.stringify(sb.map((x) => x.id)));
  check(await ev(() => /\d{1,2}:\d{2}/.test(document.getElementById("stSun").textContent) && /triples/.test(document.getElementById("stGraph").textContent) && /WebMCP/.test(document.getElementById("stMcp").textContent)), "the sun, graph and WebMCP items keep their wording");

  // ---------- idle: nothing ticks ----------
  await A("app.shell.openTab('terminal'); app.scenery && app.scenery.set({ animate: false }); app.svc.setFlowAnimation(false); app.sun.playDay(false)"); await page.waitForTimeout(800);
  let idleFrames = -1; for (let k = 0; k < 3 && idleFrames !== 0; k++) { const f0 = await A("app.frameCount"); await page.waitForTimeout(1200); idleFrames = (await A("app.frameCount")) - f0; }   // the first window may still hold the page settling after the last command
  check(idleFrames === 0, `the idle page with the Terminal tab open renders nothing (${idleFrames} frames in 1.2 s)`);

  // ---------- the tab strip ----------
  await A("app.shell.setDock('bottom'); app.shell.openTab('terminal')");
  const strip = async (tag) => ev(() => {
    const c = document.getElementById("btTabs"), cr = c.getBoundingClientRect(), tabsEls = [...c.querySelectorAll(".tab")];
    const vis = (b) => { const r = b.getBoundingClientRect(); return r.left >= cr.left - 1 && r.right <= cr.right + 1; };
    return { sw: c.scrollWidth, cw: c.clientWidth, pageW: document.documentElement.scrollWidth, innerW: innerWidth, next: !document.querySelector(".tabs-nav.next").hidden, prev: !document.querySelector(".tabs-nav.prev").hidden, allVisible: tabsEls.every(vis), h: Math.round(tabsEls[0].getBoundingClientRect().height) };
  });
  let s = await strip(); info.strip1400 = s;
  check(s.allVisible && s.sw <= s.cw && !s.next && s.pageW <= s.innerW, "1400 px: all ten tabs fit, no scroll buttons: " + JSON.stringify(s));
  await A("app.shell.setDock('right')"); await page.waitForTimeout(300); await ev(() => { document.getElementById("btTabs").scrollLeft = 0; }); await page.waitForTimeout(500); s = await strip(); info.stripDock = s;
  check(s.sw > s.cw && s.next && !s.prev && s.pageW <= s.innerW, "right dock: the strip scrolls and shows a button for more tabs: " + JSON.stringify(s));
  await page.click(".tabs-nav.next"); await page.waitForFunction(() => !document.querySelector(".tabs-nav.prev").hidden, null, { timeout: 8000 }).catch(() => {}); s = await strip(); check(s.prev, "scrolling shows the button for the earlier tabs");
  await A("app.shell.openTab('console')"); await page.waitForTimeout(1500);
  check(await ev(() => { const b = document.getElementById("tab-console").getBoundingClientRect(), c = document.getElementById("btTabs").getBoundingClientRect(); return b.left >= c.left - 1 && b.right <= c.right + 1; }), "opening a tab by command scrolls the strip to it");
  await A("app.shell.setDock('bottom')");
  for (const [w, h] of [[820, 700], [390, 780]]) {
    await page.setViewportSize({ width: w, height: h }); await page.waitForTimeout(500); await A("app.shell.openTab('terminal')"); await page.waitForTimeout(400);
    s = await strip(); info["strip" + w] = s;
    check(s.pageW <= s.innerW, `${w} px: no horizontal scroll of the page: ` + JSON.stringify(s));
    check((s.sw <= s.cw + 1 && !s.next) || (s.sw > s.cw && s.next), `${w} px: either every tab fits or a button shows more: ` + JSON.stringify(s));
    if (s.sw > s.cw) {
      // each press scrolls the strip smoothly and the button hides when the end comes into view: the next look waits for the scroll to end (a fixed
      // 450 ms was shorter than the scroll in software GL beside other runs: the button was seen, then hid before the press, and the press waited 30 s)
      const scrollEnd = async (s0) => {
        await page.waitForFunction((s0) => document.getElementById("btTabs").scrollLeft !== s0, s0, { polling: 50, timeout: 15000 });   // it started
        await page.waitForFunction(() => { const v = document.getElementById("btTabs").scrollLeft; if (window.__tsl === v) window.__tslN++; else { window.__tsl = v; window.__tslN = 0; } return window.__tslN >= 3; }, null, { polling: 100, timeout: 15000 });   // and stands still
      };
      for (let k = 0; k < 8 && (await ev(() => !document.querySelector(".tabs-nav.next").hidden)); k++) { const s0 = await ev(() => document.getElementById("btTabs").scrollLeft); await page.click(".tabs-nav.next"); await scrollEnd(s0); }
      check(await ev(() => { const b = document.getElementById("tab-logs").getBoundingClientRect(), c = document.getElementById("btTabs").getBoundingClientRect(); return b.right <= c.right + 1 && b.left >= c.left - 1; }), `${w} px: the last tab (Logs) can be reached with the buttons`);
      await page.click("#tab-logs"); await page.waitForTimeout(300); check((await A("app.shell.state().bottom")) === "logs", `${w} px: a tab can be clicked after scrolling`);
    }
    check(s.h >= (w < 640 ? 40 : 28), `${w} px: tabs are big enough to touch (${s.h} px)`);
    if (w === 390) { await A("app.shell.openTab('terminal')"); await page.waitForTimeout(300); await run("select Küche"); await page.waitForTimeout(300); check((await A("app.shell.state().bottom")) === "terminal", "390 px: selecting from the terminal does not close it (the inspector stays closed)"); await page.click("#tmIn"); check(await ev(() => { const i = document.getElementById("tmIn").getBoundingClientRect(); return i.bottom <= innerHeight && i.width > 150; }), "390 px: the input is on screen"); }
  }
  check(p.errs.length === 0, "no page errors in English: " + p.errs.slice(0, 3).join(" | "));
  await p.ctx.close();

  // ---------- Spanish: help translated, command words unchanged ----------
  const es = await open(browser, { lang: "es" });
  const miss0 = await es.ev(() => [...window.reteBuilding.i18n.missing]);
  const estabs = await es.ev(() => [...document.querySelectorAll("#btTabs .tab")].slice(0, 2).map((b) => b.textContent.trim()));
  check(estabs[0] === "SPARQL" && estabs[1] === "Terminal", "Spanish: the tab is SPARQL, then Terminal: " + estabs.join("/"));
  await es.A("app.shell.openTab('terminal')");
  let e = await es.run("help select"); check(e.ok && /^select <name\|id\|number>\nSelecciona/.test(e.output), "Spanish: the usage keeps its English words, the help text is Spanish: " + e.output.slice(0, 120));
  e = await es.run("select Cocina"); check(e.ok && (await es.A("app.selectedInfo().label")) === "Küche", "Spanish: select Cocina (the name in the page language)");
  e = await es.run("select Küche"); check(e.ok, "Spanish: the English id also works");
  e = await es.run("abrir Haustuer"); check(!e.ok && /Comando desconocido/.test(e.output), "Spanish: command words are not translated (abrir is unknown)");
  e = await es.run("open Puerta de entrada"); check(e.ok && /Puerta de entrada → open/.test(e.output), "Spanish: open <name in Spanish>, the state word stays English");
  const ecomp = await es.ev(() => window.reteBuilding.terminal.complete("select Coc").map((c) => c.v)); check(ecomp.includes("Cocina"), "Spanish: completion offers the Spanish name: " + ecomp.slice(0, 5).join(","));
  for (const c of ["help", "help scripts", "commands", "tools", "ls rooms", "ls doors", "ls devices", "ls systems", "ls scenarios", "ls variables", "ls layers", "ls tabs", "ls panels", "find sock", "info", "weather", "weather now", "energy now", "energy day", "energy year", "thermal run", "scenario power-cut", "scenario off", "shacl", "examples", "about", "version", "lang", "date", "time", "reset states", "undo", "sparql SELECT (COUNT(*) AS ?n) WHERE { ?s ?p ?o }", "foo", "open", "set Haustuer zz", "tool", "tool get_state {x", "dock", "tap tap-outdoor on", "tap tap-outdoor off", "loadpath Haustuer", "export states", "sleep 20", "history"]) await es.run(c);
  await es.A("app.shell.openTab('terminal')"); await es.page.keyboard.press("Control+k"); await es.page.keyboard.type("> help x"); await es.page.keyboard.press("Escape"); await es.page.keyboard.press("Control+k"); await es.page.keyboard.type("= 1"); await es.page.keyboard.press("Escape");
  await es.page.keyboard.press("Control+k"); await es.page.keyboard.type("? "); await es.page.keyboard.press("Escape"); await es.page.keyboard.press("Control+k"); await es.page.keyboard.type("coc"); await es.page.waitForTimeout(200);
  const eg = await es.ev(() => [...document.querySelectorAll("#palList .pg")].map((g) => g.textContent)); check(eg.includes("Estancias"), "Spanish: the groups of the search box are translated: " + eg.join(","));
  await es.page.keyboard.press("Escape");
  const miss1 = (await es.ev(() => [...window.reteBuilding.i18n.missing])).filter((k) => !miss0.includes(k));
  check(miss1.length === 0, "Spanish: no missing translations after using the terminal and the box: " + miss1.slice(0, 10).join(" | "));
  await run_es_prompt(es);
  check(es.errs.length === 0, "no page errors in Spanish: " + es.errs.slice(0, 3).join(" | "));
  await es.ctx.close();

  console.log(JSON.stringify({ verdict: fails.length ? "FAIL" : "PASS", fails, info }, null, 2));
  await browser.close();
  process.exit(fails.length ? 1 : 0);
};
async function run_es_prompt(es) {
  await es.run("mode walk"); await es.run("goto Cocina"); await es.page.waitForTimeout(300);
  const ps = await es.ev(() => document.getElementById("tmPs").textContent.trim());
  check(ps === "fzk:first-person/Cocina ›", "Spanish: the prompt names the room in the page language: " + ps);
}
main().catch((e) => { console.error(e); process.exit(2); });
