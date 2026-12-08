// The FZK-Haus browser checks, run locally before a PR (CI runs only check_building_static: its runners have no GPU). Every check of building-checks.mjs,
// the dashboard included, against one static server, a few at a time; the checks that measure frame times, motion or query times (look, steps, swim,
// stairs, extras, year, queries, tools) run afterwards, one at a time, so a neighbour's load does not disturb them. Prints a table and exits 1 on any failure.
//   FZK_GL=gpu (default here) | swiftshader      the browser's GL (_fzk_data.mjs); with gpu the run FAILS if the browser fell back to SwiftShader
//   FZK_SYSTEMS_DIR / FZK_WEATHER_DIR / FZK_LAND_DIR   optional: route a data version that is not published (default: the published files)
//   --only=a,b   --workers=N (default 2: three browsers do not fit the 4 GB container reliably)   --port=8170
// Usage (in the Playwright image, from tests/gate): node run-building.mjs      Wrapper with the docker line: tests/gate/run-building.sh
import { spawn } from "node:child_process";
import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { BUILDING_CHECKS } from "./building-checks.mjs";

const HERE = dirname(fileURLToPath(import.meta.url)), DOCS = join(HERE, "..", "..", "docs"), LOGS = join(HERE, ".cache", "building");   // each check's full output: .cache/building/<check>.log
const arg = (k, d) => { const a = process.argv.find((x) => x.startsWith("--" + k + "=")); return a ? a.slice(k.length + 3) : d; };
const GL = process.env.FZK_GL || "gpu"; process.env.FZK_GL = GL;
const ONLY = arg("only", "").split(",").filter(Boolean), PORT = +arg("port", "8170"), WORKERS = +arg("workers", "2");
// alone: frame times, motion, and the queries' time bound (relative to a calibration query, but a neighbour's load slows the long queries more than the short one)
const ALONE = new Set(["check_building_wind", "check_building_wind_solver", "check_building_look", "check_building_steps", "check_building_swim", "check_building_stairs", "check_building_extras", "check_building_year", "check_building_queries", "check_building_tools"]);
const list = BUILDING_CHECKS.filter(([n]) => !ONLY.length || ONLY.some((o) => n === o || n === "check_building_" + o));
if (!list.length) { console.error("no check matches --only=" + ONLY.join(",")); process.exit(2); }

const lastJson = (s) => { const i = s.lastIndexOf("\n{"), j = s.startsWith("{") && i < 0 ? 0 : i + 1; try { return JSON.parse(s.slice(j)); } catch { return null; } };
function runOne([name, , timeout]) {
  return new Promise((resolve) => {
    const t0 = Date.now(), child = spawn(process.execPath, [join(HERE, "checks", name + ".mjs")], { env: { ...process.env, PGPORT: String(PORT) }, stdio: ["ignore", "pipe", "pipe"] });
    let out = "", err = "";
    child.stdout.on("data", (d) => { out += d; }); child.stderr.on("data", (d) => { err += d; });
    const timer = setTimeout(() => { child.kill("SIGKILL"); }, timeout);
    child.on("close", (code) => {
      try { mkdirSync(LOGS, { recursive: true }); writeFileSync(join(LOGS, name + ".log"), out + (err ? "\n--- stderr\n" + err : "")); } catch { /* no log */ }   // the whole output of each check
      clearTimeout(timer); const secs = (Date.now() - t0) / 1000, j = lastJson(out.trim()), renderer = (/\[fzk\] WebGL renderer \(FZK_GL=\w+\): (.*)/.exec(err) || [])[1] || "";
      let ok = code === 0 && !!j && j.verdict === "PASS", why = j && j.fails ? j.fails : [code === null || secs * 1000 >= timeout ? `timed out after ${Math.round(timeout / 1000)} s` : (err || out).trim().split("\n").slice(-3).join(" | ")];
      if (GL === "gpu" && /swiftshader/i.test(renderer)) { ok = false; why = ["FZK_GL=gpu was asked but the browser runs on SwiftShader: " + renderer, ...why]; }
      resolve({ name, secs, ok, renderer, why: ok ? [] : why });
    });
  });
}

const server = spawn(process.execPath, [join(HERE, "serve.mjs"), DOCS, String(PORT)], { stdio: "ignore" });
await new Promise((r) => setTimeout(r, 800));
const results = [], queue = list.filter(([n]) => !ALONE.has(n)).sort((a, b) => b[2] - a[2]);   // the long ones first
const t0 = Date.now();
const line = (r) => console.log(`${r.ok ? "PASS" : "FAIL"} ${r.name} ${r.secs.toFixed(1)}s${r.ok ? "" : " :: " + r.why.slice(0, 3).join(" || ").slice(0, 400)}`);
await Promise.all(Array.from({ length: Math.min(WORKERS, queue.length) }, async () => { for (let c = queue.shift(); c; c = queue.shift()) { const r = await runOne(c); results.push(r); line(r); } }));
for (const c of list.filter(([n]) => ALONE.has(n))) { const r = await runOne(c); results.push(r); line(r); }
server.kill();

const renderers = [...new Set(results.map((r) => r.renderer).filter(Boolean))], failed = results.filter((r) => !r.ok);
console.log("\n| check | seconds | verdict | failing assertions |\n|---|---|---|---|");
for (const [n] of list) { const r = results.find((x) => x.name === n); console.log(`| ${n} | ${r.secs.toFixed(1)} | ${r.ok ? "PASS" : "**FAIL**"} | ${r.ok ? "" : r.why.slice(0, 2).join("; ").replace(/\|/g, "/").slice(0, 300)} |`); }
console.log(`\n${results.length - failed.length}/${results.length} passed in ${Math.round((Date.now() - t0) / 1000)} s, FZK_GL=${GL}, ${WORKERS} at a time (then ${list.filter(([n]) => ALONE.has(n)).length} alone); WebGL renderer: ${renderers.join(" / ") || "not reported"}`);
if (GL === "gpu" && renderers.some((r) => /swiftshader/i.test(r))) console.log("FAILED LOUDLY: the GPU was asked (FZK_GL=gpu) but the browser ran on SwiftShader. Start the container with the GPU (run-building.sh) or set FZK_GL=swiftshader.");
process.exit(failed.length ? 1 : 0);
