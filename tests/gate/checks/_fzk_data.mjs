// Routing of the three FZK-Haus data sets that change with the page (services, weather, land), shared by the check_building*.mjs checks. All three are published
// (services 2026-12-04 is local only until uploaded; 2026-12-03 is published, weather 2026-11-29, land 2026-12-04 is local only too, 2026-11-30 is published); the folders below route a version that is not.
//   FZK_SYSTEMS_DIR  folder holding fzk-haus-systems-2026-12-04.json|.rete   (answers the two services URLs)
//   FZK_WEATHER_DIR  folder holding fzk-haus-weather-2026-11-29.json|.rete   (answers the two weather URLs)
//   FZK_LAND_DIR     folder holding fzk-haus-land-2026-12-04.json|.rete        (answers the two land URLs: terrain, covers, soils, plants, roots, growth, phenology, the garden; local only until uploaded)
// A variable that is not set leaves the live R2 address alone (what CI does).
// routeFzkData(page | context, { systems: false }) answers the services URLs with a 404, { weather: false } the weather ones, { land: false } the land ones:
// the page then runs as the plain house viewer.
import { readFile } from "node:fs/promises";

export const SYSTEMS_NAME = "fzk-haus-systems-2026-12-04";
export const WEATHER_NAME = "fzk-haus-weather-2026-11-29";
export const LAND_NAME = "fzk-haus-land-2026-12-04";
export const SYSTEMS_DIR = process.env.FZK_SYSTEMS_DIR || "";
export const WEATHER_DIR = process.env.FZK_WEATHER_DIR || "";
export const LAND_DIR = process.env.FZK_LAND_DIR || "";
// ONE draw-call budget for the default view (1400 x 860, quality high, everything the page opens with, land on): the measured number plus 10 %.
// Measured 2026-11-30 (final integration): 122 with the 2026-12-02 data (114 before the fixtures' material groups got their polygon offsets by depth, which a
// detail far away needs to stay in front of its body; 125 to 127 before the weathervane's 16 meshes became 5; the per-part table is in docs/building/README.md).
// Every check that bounds draw calls uses this constant; when the page grows on purpose, measure again and change it here and in the README, nowhere else.
export const DRAW_CALL_BUDGET = 134;
// The browser's GL: SwiftShader (software, what CI has) by default; FZK_GL=gpu uses the machine's GPU through ANGLE on EGL (a container started with the GPU passed
// through, see docs/building/README.md "Tests"). Every check takes its launch arguments from here.
export const FZK_GL = process.env.FZK_GL === "gpu" ? "gpu" : "swiftshader";
export const FZK_ARGS = FZK_GL === "gpu"
  ? ["--no-sandbox", "--use-gl=angle", "--use-angle=gl-egl", "--ignore-gpu-blocklist", "--enable-gpu"]
  : ["--no-sandbox", "--use-gl=angle", "--use-angle=swiftshader", "--enable-unsafe-swiftshader", "--ignore-gpu-blocklist"];
// the WebGL renderer of the run, printed once (on stderr: the verdict on stdout stays the last JSON) from the first page that loads
let rendererShown = false;
function showRenderer(page) {
  page.on("load", async () => {
    if (rendererShown) return; rendererShown = true;
    try { const r = await page.evaluate(() => { const c = document.createElement("canvas"), gl = c.getContext("webgl2") || c.getContext("webgl"); if (!gl) return "no WebGL"; const e = gl.getExtension("WEBGL_debug_renderer_info"); return gl.getParameter(e ? e.UNMASKED_RENDERER_WEBGL : gl.RENDERER); }); process.stderr.write(`[fzk] WebGL renderer (FZK_GL=${FZK_GL}): ${r}\n`); } catch { rendererShown = false; }
  });
}

// a shader that does not compile or link: the checks keep the first 200 characters of a console error, three.js puts the program's log after them;
// the whole message goes to stderr (run-building.mjs keeps it in .cache/building/<check>.log)
// and the GL context lost or a crashed page (on stderr, with the time since the check started)
const T0 = Date.now(), at = () => `${((Date.now() - T0) / 1000).toFixed(1)} s`;
function keepShaderErrors(page) {
  page.on("console", (m) => {
    const s = m.text();
    if (m.type() === "error" && /THREE\.WebGL(Program|Shader)/.test(s)) process.stderr.write(`[fzk] shader error in full: ${s.slice(0, 20000)}\n`);
    else if (/context lost|CONTEXT_LOST/i.test(s)) process.stderr.write(`[fzk] ${at()}: ${m.type()}: ${s.slice(0, 500)}\n`);
  });
  page.on("crash", () => process.stderr.write(`[fzk] ${at()}: the page crashed (its renderer process is gone): ${page.url().slice(0, 120)}\n`));
}

const CORS = { "access-control-allow-origin": "*" };
const TYPES = { json: "application/json", rete: "application/octet-stream", "quantities.json": "application/json" };

async function one(target, name, dir, on, exts = ["json", "rete"]) {
  for (const ext of exts) {
    const glob = `**/cad/${name}.${ext}`;
    if (on === false) {
      await target.route(glob, (r) => r.fulfill({ status: 404, body: "not found", headers: CORS }));
    } else if (dir) {
      await target.route(glob, async (r) => r.fulfill({ status: 200, contentType: TYPES[ext], headers: CORS, body: await readFile(`${dir}/${name}.${ext}`) }));
    }
  }
}

export async function routeFzkData(target, { systems = true, weather = true, land = true } = {}) {
  if (!rendererShown) { if (typeof target.evaluate === "function") showRenderer(target); else if (typeof target.on === "function") target.on("page", showRenderer); }
  if (typeof target.evaluate === "function") keepShaderErrors(target); else if (typeof target.on === "function") target.on("page", keepShaderErrors);
  // the bill of quantities lines are a separate file, fetched when the Materials section opens
  await one(target, SYSTEMS_NAME, SYSTEMS_DIR, systems, ["json", "rete", "quantities.json"]);
  await one(target, WEATHER_NAME, WEATHER_DIR, weather);
  await one(target, LAND_NAME, LAND_DIR, land);
  return target;
}

// a data file as the page gets it: the local folder when its variable is set, else the published address
const LIVE = "https://data.graphplaza.com/cad/";
// the published file over the network: three tries a few seconds apart (a connect timeout to the data host failed a whole check once); an HTTP error is not retried
const fetchLive = async (url) => {
  for (let k = 1; ; k++) {
    try { const r = await fetch(url); if (!r.ok) throw Object.assign(new Error(`HTTP ${r.status} for ${url}`), { http: true }); return await r.json(); }
    catch (e) { if (e.http || k >= 3) throw e; process.stderr.write(`[fzk] ${url}: ${String(e.cause && e.cause.code || e.message)}, try ${k + 1} of 3\n`); await new Promise((r) => setTimeout(r, 3000 * k)); }
  }
};
const readData = async (dir, name) => (dir ? JSON.parse(await readFile(`${dir}/${name}`, "utf8")) : await fetchLive(LIVE + name));
export const readLandJson = () => readData(LAND_DIR, `${LAND_NAME}.json`);
export const readWeatherJson = () => readData(WEATHER_DIR, `${WEATHER_NAME}.json`);
export const readSystemsJson = (ext = "json") => readData(SYSTEMS_DIR, `${SYSTEMS_NAME}.${ext}`);
