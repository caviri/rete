// Static check of the FZK-Haus page, no browser: every docs/building/**/*.js (and the module scripts in docs/building.html) must parse AS AN ES MODULE.
// `node --check file.js` is not enough: depending on the package type it parses a script and lets a module-only error through, and a syntax error in one module
// stops the page. Each file is copied to a temporary .mjs and checked with `node --check`. Also, still without a browser: every relative import exists and exports
// what is imported; the es and de packs have the same keys and every value keeps the key's placeholders; every file of tests/gate/checks parses; docs/building.html
// names only files that exist; the data addresses are well formed and name one version of each data set, the one the checks route. This is the one FZK-Haus
// check CI runs (the browser checks run locally: tests/gate/run-building.sh). Node 18 safe. Usage: node check_building_static.mjs
import { readdir, readFile, writeFile, mkdtemp, rm } from "node:fs/promises";
import { spawnSync } from "node:child_process";
import { tmpdir } from "node:os";
import { join, dirname, relative } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..", "..", "..", "docs", "building");
const fails = [];

async function walk(dir) {
  const out = [];
  for (const e of await readdir(dir, { withFileTypes: true })) {
    const p = join(dir, e.name);
    if (e.isDirectory()) out.push(...(await walk(p)));
    else if (e.name.endsWith(".js")) out.push(p);
  }
  return out;
}

const main = async () => {
  const files = await walk(ROOT);
  const tmp = await mkdtemp(join(tmpdir(), "fzk-static-"));
  let n = 0;
  try {
    for (const f of files) {
      const copy = join(tmp, "m" + n++ + ".mjs");
      await writeFile(copy, await readFile(f, "utf8"));
      const r = spawnSync(process.execPath, ["--check", copy], { encoding: "utf8" });
      if (r.status !== 0) fails.push(relative(ROOT, f) + ": " + String(r.stderr).split("\n").filter(Boolean).slice(0, 4).join(" | ").slice(0, 400));
    }
  } finally { await rm(tmp, { recursive: true, force: true }); }
  const names = files.map((f) => relative(ROOT, f).replace(/\\/g, "/"));
  // every module the page names exists and the packs are in the list i18n.js loads
  const i18n = await readFile(join(ROOT, "i18n.js"), "utf8"), packs = /const PACKS = \[([^\]]*)\]/.exec(i18n);
  for (const p of packs ? packs[1].match(/'[^']+'/g).map((x) => x.slice(1, -1)) : []) if (!names.includes("i18n/" + p + ".js")) fails.push("i18n.js lists the pack " + p + " but docs/building/i18n/" + p + ".js does not exist");
  // every relative import (static or dynamic, literal specifier) points at a file that exists, and a static named import is exported by its target
  const texts = new Map();
  for (const f of files) texts.set(f, await readFile(f, "utf8"));
  const exportsOf = (src) => {
    const out = new Set();
    for (const m of src.matchAll(/export\s+(?:async\s+)?(?:function\*?|const|let|var|class)\s+([A-Za-z0-9_$]+)/g)) out.add(m[1]);
    for (const m of src.matchAll(/export\s*\{([^}]*)\}/g)) for (const part of m[1].split(",")) { const s = part.trim().split(/\s+as\s+/); const nm = (s[1] || s[0]).trim(); if (nm) out.add(nm); }
    for (const m of src.matchAll(/export\s+(?:const|let|var)\s+([^;\n]*)/g)) for (const q of m[1].matchAll(/(?:^|,)\s*([A-Za-z_$][A-Za-z0-9_$]*)\s*=/g)) out.add(q[1]);   // export const A = 1, B = 2
    if (/export\s+default\b/.test(src)) out.add("default");
    return out;
  };
  const cache = new Map();
  for (const [f, src] of texts) {
    const rel = relative(ROOT, f).replace(/\\/g, "/");
    for (const m of src.matchAll(/import\s*\(\s*['"](\.[^'"]+)['"]\s*\)/g)) {
      const t = join(dirname(f), m[1]); if (relative(ROOT, t).startsWith("..")) continue; if (!texts.has(t)) fails.push(rel + ": import('" + m[1] + "') does not exist");
    }
    for (const m of src.matchAll(/(?:^|\n)\s*import\s+([^'";]*?)\s+from\s+['"](\.[^'"]+)['"]/g)) {
      const t = join(dirname(f), m[2]);
      if (!texts.has(t)) { fails.push(rel + ": import from '" + m[2] + "' does not exist"); continue; }
      let ex = cache.get(t); if (!ex) cache.set(t, (ex = exportsOf(texts.get(t))));
      const clause = m[1].trim(), brace = /\{([^}]*)\}/.exec(clause);
      if (brace) for (const part of brace[1].split(",")) { const nm = part.trim().split(/\s+as\s+/)[0].trim(); if (nm && !ex.has(nm)) fails.push(rel + ": '" + m[2] + "' does not export " + nm); }
      if (/^[A-Za-z0-9_$]+\s*(,|$)/.test(clause) && !ex.has("default")) fails.push(rel + ": '" + m[2] + "' has no default export");
    }
  }
  // the translation packs: Spanish and German have the same keys (merged as i18n.js loads them, later packs over earlier) and every value keeps the key's placeholders
  const notes = {};
  {
    const merged = { es: {}, de: {} }, holders = (s) => (String(s).match(/\{\w+\}/g) || []).sort().join();
    for (const p of packs ? packs[1].match(/'[^']+'/g).map((x) => x.slice(1, -1)) : []) { const m = (await import("data:text/javascript;charset=utf-8," + encodeURIComponent(await readFile(join(ROOT, "i18n", p + ".js"), "utf8")))).default || {};   /* a data: URL is a module on every Node; a bare .js file is CommonJS on Node 18 */ for (const l of ["es", "de"]) Object.assign(merged[l], m[l] || {}); }
    const es = Object.keys(merged.es), de = new Set(Object.keys(merged.de)), onlyEs = es.filter((k) => !de.has(k)), onlyDe = [...de].filter((k) => !(k in merged.es));
    if (onlyEs.length || onlyDe.length) fails.push(`i18n: keys in one language only: es ${JSON.stringify(onlyEs.slice(0, 6))}, de ${JSON.stringify(onlyDe.slice(0, 6))} (${onlyEs.length} + ${onlyDe.length})`);
    const ph = []; for (const k of es) for (const l of ["es", "de"]) if (k in merged[l] && typeof merged[l][k] === "string" && holders(merged[l][k]) !== holders(k)) ph.push(l + ": " + k);
    if (ph.length) fails.push("i18n: placeholders differ from the key's: " + JSON.stringify(ph.slice(0, 6)) + " (" + ph.length + ")");
    notes.i18nKeys = es.length;
  }
  // the translation audit, its static part: every t() key has es and de, no pack disagrees with another, no user-facing literal skips t() (check_building_i18n_audit.mjs --static)
  {
    const r = spawnSync(process.execPath, [join(ROOT, "..", "..", "tests", "gate", "checks", "check_building_i18n_audit.mjs"), "--static"], { encoding: "utf8" });
    let j = null; try { j = JSON.parse(r.stdout); } catch { /* not JSON */ }
    if (r.status !== 0) fails.push("i18n audit (static): " + (j ? j.fails.join(" | ").slice(0, 700) : String(r.stderr || r.stdout).slice(0, 400)));
    else notes.i18nAudit = j && j.notes && j.notes.orphans ? { keys: j.notes.keys } : "ok";
  }
  // every check file parses (as a module)
  {
    const CHECKS = join(ROOT, "..", "..", "tests", "gate", "checks"), list = (await readdir(CHECKS)).filter((f) => /\.mjs$/.test(f));
    for (const f of list) { const r = spawnSync(process.execPath, ["--check", join(CHECKS, f)], { encoding: "utf8" }); if (r.status !== 0) fails.push("tests/gate/checks/" + f + ": " + String(r.stderr).split("\n").filter(Boolean).slice(0, 3).join(" | ").slice(0, 300)); }
    notes.checkFiles = list.length;
  }
  // docs/building.html names only files that exist (scripts, styles, images, links relative to docs/)
  {
    const DOCS = join(ROOT, ".."), html = await readFile(join(DOCS, "building.html"), "utf8"); let refs = 0;
    for (const m of html.matchAll(/\b(?:src|href)\s*=\s*["']([^"'#?]+)[^"']*["']/g)) {
      const u = m[1]; if (/^(?:[a-z]+:|\/\/|data:|mailto:)/i.test(u) || !u.trim()) continue; refs++;
      try { await readFile(join(DOCS, u)); } catch { fails.push("docs/building.html names " + u + ", which does not exist under docs/"); }
    }
    notes.htmlRefs = refs;
  }
  // the data addresses: well formed, one version of each data set across the page (modules, building.html, the dev pages), the same as the checks route
  {
    const pages = [...files.map((f) => [relative(ROOT, f), texts.get(f)])];
    for (const h of (await readdir(ROOT)).filter((f) => /\.html$/.test(f))) pages.push([h, await readFile(join(ROOT, h), "utf8")]);
    pages.push(["../building.html", await readFile(join(ROOT, "..", "building.html"), "utf8")]);
    // and the checks: a check that names a data file itself (rather than taking the name from _fzk_data.mjs) names the same version
    const CK = join(ROOT, "..", "..", "tests", "gate", "checks");
    for (const f of (await readdir(CK)).filter((f) => /^(check_building|_fzk).*\.mjs$/.test(f) && f !== "check_building_static.mjs")) pages.push(["tests/gate/checks/" + f, await readFile(join(CK, f), "utf8")]);
    const seen = { systems: new Set(), weather: new Set(), land: new Set() };
    for (const [name, src] of pages) {
      for (const m of src.matchAll(/https?:\/\/[^'"`\s)]*fzk-haus-(systems|weather|land)-[^'"`\s)]*/g)) if (!/^https:\/\/data\.graphplaza\.com\/cad\/fzk-haus-(systems|weather|land)-\d{4}-\d{2}-\d{2}\.(json|rete|quantities\.json)$/.test(m[0])) fails.push(`${name}: a malformed data address ${m[0]}`);
      for (const m of src.matchAll(/fzk-haus-(systems|weather|land)-(\d{4}-\d{2}-\d{2})/g)) seen[m[1]].add(m[2] + " (" + name + ")");
    }
    const D = await readFile(join(ROOT, "..", "..", "tests", "gate", "checks", "_fzk_data.mjs"), "utf8");
    for (const k of Object.keys(seen)) {
      const dates = new Set([...seen[k]].map((s) => s.slice(0, 10))), want = (new RegExp(`fzk-haus-${k}-(\\d{4}-\\d{2}-\\d{2})`).exec(D) || [])[1];
      if (dates.size > 1) fails.push(`the ${k} data is named in more than one version: ` + JSON.stringify([...seen[k]].slice(0, 6)));
      if (want && dates.size && !dates.has(want)) fails.push(`the ${k} data of the page (${[...dates].join()}) is not the one the checks route (${want})`);
    }
    notes.dataVersions = Object.fromEntries(Object.entries(seen).map(([k, v]) => [k, [...new Set([...v].map((s) => s.slice(0, 10)))]]));
  }
  const pass = fails.length === 0;
  console.log(JSON.stringify({ verdict: pass ? "PASS" : "FAIL", modules: files.length, notes, fails }, null, 2));
  process.exit(pass ? 0 : 1);
};
main().catch((e) => { console.log(JSON.stringify({ verdict: "FAIL", fails: [...fails, "exception: " + String(e && e.stack || e).slice(0, 400)] }, null, 2)); process.exit(1); });
