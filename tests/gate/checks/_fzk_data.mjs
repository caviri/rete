// Routing of the two FZK-Haus data sets that are not uploaded yet (services and weather), shared by the nine check_building*.mjs checks.
//   FZK_SYSTEMS_DIR  folder holding fzk-haus-systems-2026-11-29.json|.rete   (answers the two services URLs)
//   FZK_WEATHER_DIR  folder holding fzk-haus-weather-2026-11-29.json|.rete   (answers the two weather URLs)
// A variable that is not set leaves the live R2 address alone, so the same check works after the upload.
// routeFzkData(page | context, { systems: false }) answers the services URLs with a 404, { weather: false } the weather ones:
// the page then runs as the plain house viewer.
import { readFile } from "node:fs/promises";

export const SYSTEMS_NAME = "fzk-haus-systems-2026-11-29";
export const WEATHER_NAME = "fzk-haus-weather-2026-11-29";
export const SYSTEMS_DIR = process.env.FZK_SYSTEMS_DIR || "";
export const WEATHER_DIR = process.env.FZK_WEATHER_DIR || "";
export const FZK_ARGS = ["--no-sandbox", "--use-gl=angle", "--use-angle=swiftshader", "--enable-unsafe-swiftshader", "--ignore-gpu-blocklist"];

const CORS = { "access-control-allow-origin": "*" };
const TYPES = { json: "application/json", rete: "application/octet-stream" };

async function one(target, name, dir, on) {
  for (const ext of ["json", "rete"]) {
    const glob = `**/cad/${name}.${ext}`;
    if (on === false) {
      await target.route(glob, (r) => r.fulfill({ status: 404, body: "not found", headers: CORS }));
    } else if (dir) {
      await target.route(glob, async (r) => r.fulfill({ status: 200, contentType: TYPES[ext], headers: CORS, body: await readFile(`${dir}/${name}.${ext}`) }));
    }
  }
}

export async function routeFzkData(target, { systems = true, weather = true } = {}) {
  await one(target, SYSTEMS_NAME, SYSTEMS_DIR, systems);
  await one(target, WEATHER_NAME, WEATHER_DIR, weather);
  return target;
}

// the weather JSON as the checks should read it (local folder, else null)
export async function readWeatherJson() {
  return WEATHER_DIR ? JSON.parse(await readFile(`${WEATHER_DIR}/${WEATHER_NAME}.json`, "utf8")) : null;
}
