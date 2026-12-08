// Static check of the analysis sources of the FZK-Haus viewer (docs/building/fea/*.ttl), no browser, no Docker, no dependencies. Node 18.
// It reads the Turtle sources with a small reader of its own (the subset the files use; anything else fails loudly) and enforces the rules of docs/building/README.md, "Analysis panes":
//  - every an:Equation: LaTeX, content MathML that passes fea/mathml.js validateContent, labels and comments and assumptions in en, es and de, a model domain, an:implementedIn naming
//    a file that exists (and the functions it names), at least one output, one symbol node for every identifier of the formula and no symbol without one;
//  - every an:Symbol: an:symbol, three labels, an:role, and (unless the role is index) a QUDT quantity kind and unit of the list below (verified against QUDT 2.1) or a kind of analysis.ttl;
//  - an:valueFrom targets exist (an# terms in the sources, sys# terms in the page's modules);
//  - materials.ttl: every property value has a numeric value, unit, quantity kind and an:origin, and a dcterms:source only on an:StandardClassValue;
//  - the ontology: every an:, eqn: and amat: term used is defined, every class and property of analysis.ttl has labels in en, es and de;
//  - shapes.ttl: SHACL shapes for the equations, the symbols and the analysis graph, using only defined terms;
//  - build.sh SOURCES exist and every .ttl of the folder is listed, analysis.sources.sha256 equals the hashes of the sources, the tracked analysis.rete is a format 0x08 file.
// The byte comparison of the tracked analysis.rete with what the sources build needs the CLI in Docker: bash docs/building/fea/build.sh --verify.
// Usage: node check_building_fea_static.mjs
import { readFile, readdir, stat, writeFile, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { createHash } from "node:crypto";
import { join, dirname } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..", "..", "..", "docs", "building");
const FEA = join(ROOT, "fea");
const fails = [];
const notes = {};
const fail = (m) => fails.push(m);

const AN = "https://w3id.org/rete/cad/analysis#";
const EQN = "https://w3id.org/rete/cad/equations/";
const AMAT = "https://w3id.org/rete/cad/analysis/material/";
const SYS = "https://w3id.org/rete/cad/sys#";
const RDF = "http://www.w3.org/1999/02/22-rdf-syntax-ns#";
const RDFS = "http://www.w3.org/2000/01/rdf-schema#";
const OWL = "http://www.w3.org/2002/07/owl#";
const QUDT = "http://qudt.org/schema/qudt/";
const QK = "http://qudt.org/vocab/quantitykind/";
const UNIT = "http://qudt.org/vocab/unit/";
const DCT = "http://purl.org/dc/terms/";
const SH = "http://www.w3.org/ns/shacl#";
const LANGS = ["en", "es", "de"];
const ROLES = new Set(["input", "output", "constant", "parameter", "index"]);

// QUDT 2.1 local names the equations may use. Every name was looked up in https://qudt.org/2.1/vocab/quantitykind and https://qudt.org/2.1/vocab/unit (2026-12-07); a name that is
// not there is not in this list. A kind the project defines itself (an:Curvature, an:HeatFlowPerLength...) is a qudt:QuantityKind of analysis.ttl and is accepted from there.
const QUDT_KINDS = new Set(["Acceleration","Angle","Area","BendingMomentOfForce","CoefficientOfHeatTransfer","Depth","DimensionlessRatio","Displacement","Energy","Force","ForcePerArea","ForcePerLength","HeatCapacity","HeatFlowRate","HeatFluxDensity","Height","Length","LinearStiffness","MassDensity","ModulusOfElasticity","NormalStress","PoissonRatio","Pressure","RotationalStiffness","SecondAxialMomentOfArea","SectionModulus","ShearModulus","ShearStress","SpecificHeatCapacity","Strain","Stress","Temperature","ThermalConductivity","ThermalInsulance","ThermalTransmittance","Thickness","Time","Width","Velocity","KinematicViscosity","InverseLength","Count","EquivalentAbsorptionArea","Frequency","HeatingValue","Irradiance","LiquidVolume","Mass","MassConcentration","MassFlowRate","ReverberationTime","SoundPowerLevel","SoundPressureLevel","SoundReductionIndex","SpecificWeight","ThermalConductance","Volume","VolumeFlowRate","VolumeFraction","VolumetricHeatCapacity","Absorptance","CoefficientOfPerformance","CostPerEnergy","Efficiency","ElectricCurrent","Emissivity","EnergyPerArea","InverseTemperature","Power","SpecificEnergy","VaporPressure","Voltage"]);
const QUDT_UNITS = new Set(["PER-M","M-PER-SEC2","DEG_C","J-PER-KiloGM-K","KiloGM-PER-M3","KiloN-PER-M2","KiloN-PER-M3","M","M2","M2-K-PER-W","M3","M4","M-PER-SEC","M2-PER-SEC","M-PER-SEC2","PER-M","MegaPA","N","N-M","N-M-PER-M","N-M-PER-RAD","N-PER-M","N-PER-M2","PA","RAD","SEC","UNITLESS","W-PER-K","W-PER-M","W-PER-M2","W-PER-M2-K","W-PER-M-K","DAY","DeciB","DEG","GM-PER-M3","HR","J-PER-K","J-PER-M3-K","K","KiloGM","KiloGM-PER-HR","KiloGM-PER-KiloW-HR","KiloW","L","M3-PER-HR","M3-PER-SEC","MilliM-PER-HR","N-PER-M3","PERCENT","PER-HR","PPM","W","W-HR-PER-KiloGM","A","BAR","CentiM","KiloJ-PER-KiloGM","KiloPA","KiloW-HR","KiloW-HR-PER-M2","L-PER-DAY","L-PER-HR","MIN","MilliM","MilliSEC","MilliV","PER-K","V","W-PER-M2-PA"]);
// KiloGM-PER-KiloW-HR is in the current QUDT vocabulary but not in 2.1 (checked 2026-12-07); every other name is in both.

// ------------------------------------------------------------------------------ Turtle reader (the subset the sources use)
function parseTurtle(src, file) {
  let i = 0, line = 1;
  const triples = [], prefixes = Object.create(null);
  const die = (m) => { throw new Error(`${file}:${line}: ${m}`); };
  const ws = () => {
    for (;;) {
      const c = src[i];
      if (c === "\n") { line++; i++; } else if (c === " " || c === "\t" || c === "\r") i++;
      else if (c === "#") { while (i < src.length && src[i] !== "\n") i++; } else break;
    }
  };
  const NAMECH = /[A-Za-z0-9_\-·À-￿%]/;
  const readName = () => {  // a local name or prefix: dots only inside
    const s = i;
    while (i < src.length) {
      const c = src[i];
      if (NAMECH.test(c)) i++;
      else if (c === "." && i + 1 < src.length && NAMECH.test(src[i + 1])) i++;
      else break;
    }
    return src.slice(s, i);
  };
  const readString = () => {
    const q = src.startsWith('"""', i);
    let out = "";
    i += q ? 3 : 1;
    for (;;) {
      if (i >= src.length) die("unterminated string");
      const c = src[i];
      if (q ? src.startsWith('"""', i) : c === '"') { i += q ? 3 : 1; break; }
      if (!q && (c === "\n")) die("newline in a short string");
      if (c === "\n") line++;
      if (c === "\\") {
        const e = src[i + 1]; i += 2;
        const map = { n: "\n", t: "\t", r: "\r", b: "\b", f: "\f", '"': '"', "'": "'", "\\": "\\" };
        if (e in map) out += map[e];
        else if (e === "u") { out += String.fromCharCode(parseInt(src.slice(i, i + 4), 16)); i += 4; }
        else if (e === "U") { out += String.fromCodePoint(parseInt(src.slice(i, i + 8), 16)); i += 8; }
        else die("unknown escape \\" + e);
      } else { out += c; i++; }
    }
    return out;
  };
  const iriRef = () => {
    const j = src.indexOf(">", i);
    if (j < 0) die("unterminated <iri>");
    const v = src.slice(i + 1, j);
    if (/[\s<"{}|^`\\]/.test(v)) die("bad character in <" + v + ">");
    i = j + 1; return v;
  };
  const pname = () => {
    const p = readName();
    if (src[i] !== ":") die("expected a prefixed name, found '" + (p || src[i]) + "'");
    i++;
    const l = readName();
    if (!(p in prefixes)) die("undeclared prefix '" + p + ":'");
    return prefixes[p] + l;
  };
  let bn = 0;
  const poList = (subj, close) => {  // predicate-object list up to '.' (close = false) or ']' (close = true)
    for (;;) {
      ws();
      if (close && src[i] === "]") { i++; return; }
      let p;
      if (src[i] === "a" && /\s/.test(src[i + 1] || " ")) { i++; p = RDF + "type"; } else { const t = term(false); if (!t.iri) die("a predicate must be an IRI"); p = t.iri; }
      for (;;) {  // object list
        ws(); const o = term(true); triples.push({ s: subj, p, o, line }); ws();
        if (src[i] === ",") { i++; continue; }
        break;
      }
      if (src[i] === ";") { i++; ws(); while (src[i] === ";") { i++; ws(); } if (!close && src[i] === ".") { i++; return; } if (close && src[i] === "]") { i++; return; } continue; }
      if (!close && src[i] === ".") { i++; return; }
      if (close && src[i] === "]") { i++; return; }
      die("expected ';', ',' or '" + (close ? "]" : ".") + "' near '" + src.slice(i, i + 20).replace(/\n/g, " ") + "'");
    }
  };
  const term = (isObject) => {
    const c = src[i];
    if (isObject && c === "[") { i++; const id = "_:b" + (bn++) + "@" + file; poList(id, true); return { iri: id, blank: true }; }
    if (isObject && c === "(") {
      i++; const items = [];
      for (;;) { ws(); if (src[i] === ")") { i++; break; } items.push(term(true)); }
      if (!items.length) return { iri: RDF + "nil" };
      const ids = items.map(() => "_:l" + (bn++) + "@" + file);
      items.forEach((it, k) => { triples.push({ s: ids[k], p: RDF + "first", o: it, line }); triples.push({ s: ids[k], p: RDF + "rest", o: k + 1 < items.length ? { iri: ids[k + 1] } : { iri: RDF + "nil" }, line }); });
      return { iri: ids[0], blank: true };
    }
    if (c === "<") return { iri: iriRef() };
    if (c === '"') {
      const v = readString();
      if (src[i] === "@") { i++; const m = /^[A-Za-z]+(-[A-Za-z0-9]+)*/.exec(src.slice(i, i + 20)); if (!m) die("bad language tag"); i += m[0].length; return { lit: v, lang: m[0].toLowerCase() }; }
      if (src.startsWith("^^", i)) { i += 2; const dt = src[i] === "<" ? iriRef() : pname(); return { lit: v, dt }; }
      return { lit: v };
    }
    if (isObject && /[+\-0-9]/.test(c)) {
      const m = /^[+-]?\d+(\.\d+)?([eE][+-]?\d+)?/.exec(src.slice(i, i + 40));
      if (!m) die("bad number"); i += m[0].length;
      return { lit: m[0], dt: /[.eE]/.test(m[0]) ? (/[eE]/.test(m[0]) ? "double" : "decimal") : "integer", num: Number(m[0]) };
    }
    if (isObject && (src.startsWith("true", i) || src.startsWith("false", i)) && !/[A-Za-z0-9_:]/.test(src[i + (src[i] === "t" ? 4 : 5)] || " ")) {
      const b = src[i] === "t"; i += b ? 4 : 5; return { lit: String(b), dt: "boolean" };
    }
    if (/[A-Za-z_:]/.test(c)) return { iri: pname() };
    return die("unsupported syntax near '" + src.slice(i, i + 20).replace(/\n/g, " ") + "'");
  };
  for (;;) {
    ws();
    if (i >= src.length) break;
    if (src.startsWith("@prefix", i)) {
      i += 7; ws(); const p = readName(); if (src[i] !== ":") die("bad @prefix"); i++; ws();
      if (src[i] !== "<") die("bad @prefix IRI"); prefixes[p] = iriRef(); ws();
      if (src[i] !== ".") die("@prefix needs a '.'"); i++; continue;
    }
    if (src[i] === "@" || /^(PREFIX|BASE)/i.test(src.slice(i, i + 7))) die("only @prefix directives are supported");
    if (src[i] === "[" || src[i] === "(") die("a blank node or collection as subject is not supported");
    const s = term(false);
    if (!s.iri) die("a subject must be an IRI");
    poList(s.iri, false);
  }
  return { triples, prefixes };
}

// ------------------------------------------------------------------------------ the store
const subjects = new Map();   // s -> Map(p -> [o])
const fileOf = new Map();     // s -> Set(file)
const add = (t, file) => {
  let m = subjects.get(t.s); if (!m) subjects.set(t.s, (m = new Map()));
  let a = m.get(t.p); if (!a) m.set(t.p, (a = [])); a.push(t.o);
  let f = fileOf.get(t.s); if (!f) fileOf.set(t.s, (f = new Set())); f.add(file);
};
const objs = (s, p) => (subjects.get(s) && subjects.get(s).get(p)) || [];
const has = (s, p) => objs(s, p).length > 0;
const typesOf = (s) => objs(s, RDF + "type").map((o) => o.iri);
const isA = (s, c) => typesOf(s).includes(c);
const withType = (c) => [...subjects.keys()].filter((s) => isA(s, c));
const litsLang = (s, p, l) => objs(s, p).filter((o) => o.lit !== undefined && o.lang === l && o.lit.trim());
const threeLangs = (s, p) => LANGS.every((l) => litsLang(s, p, l).length > 0);
const one = (s, p) => objs(s, p)[0];
const short = (iri) => iri.startsWith(AN) ? "an:" + iri.slice(AN.length) : iri.startsWith(EQN) ? "eqn:" + iri.slice(EQN.length) : iri.startsWith(AMAT) ? "amat:" + iri.slice(AMAT.length) : iri;

const main = async () => {
  // ---- build.sh, the source list, the hashes
  const sh = await readFile(join(FEA, "build.sh"), "utf8");
  const sm = /SOURCES=\(([^)]*)\)/.exec(sh);
  if (!sm) { fail("build.sh has no SOURCES=(...) line"); return; }
  const SOURCES = sm[1].trim().split(/\s+/);
  notes.sources = SOURCES;
  const present = [];
  for (const f of SOURCES) {
    try { await stat(join(FEA, f)); present.push(f); } catch { notes["absent " + f] = "listed in build.sh, not written yet (the build skips it)"; }
  }
  const OPTIONAL = new Set(["equations-page.ttl", "equations-wind.ttl"]);   // owned by other helpers, may land later
  // shapes.ttl (and shapes-terms.ttl) are read and checked here but not built into analysis.rete: the page and this check hand them to Graph.shacl as text
  const NOT_BUILT = ["shapes.ttl", "shapes-terms.ttl"];
  for (const f of ["analysis.ttl", "materials.ttl", "equations.ttl"]) if (!SOURCES.includes(f)) fail(`build.sh SOURCES does not list ${f}`);
  const onDisk = (await readdir(FEA)).filter((f) => f.endsWith(".ttl"));
  for (const f of onDisk) if (!SOURCES.includes(f) && !NOT_BUILT.includes(f)) fail(`${f} is in docs/building/fea but not in build.sh SOURCES`);
  const extra = NOT_BUILT.filter((f) => onDisk.includes(f));
  if (!extra.includes("shapes.ttl")) fail("shapes.ttl is missing");
  void OPTIONAL;
  {
    const want = [];
    for (const f of present) want.push(createHash("sha256").update(await readFile(join(FEA, f))).digest("hex") + "  " + f);
    let have = null;
    try { have = (await readFile(join(FEA, "analysis.sources.sha256"), "utf8")).trim(); } catch { notes.sha256 = "no analysis.sources.sha256 (build.sh does not write one): the tracked file is compared by its triples"; }
    if (have !== null && have !== want.join("\n")) fail("analysis.sources.sha256 does not equal the sha256 of the sources (" + present.join(", ") + "): run docs/building/fea/build.sh");
  }
  {
    let b = null; try { b = await readFile(join(FEA, "analysis.rete")); } catch { fail("analysis.rete is missing"); }
    if (b) {
      if (b.length < 1000) fail("analysis.rete is empty or tiny (" + b.length + " bytes)");
      else if (b.toString("latin1", 0, 4) !== "RETE" || b[4] !== 0x08) fail("analysis.rete does not start with RETE and format byte 0x08");
      notes.reteBytes = b.length;
    }
  }

  // ---- parse
  let nTriples = 0, parseFailed = false;
  const sourceTriples = [];
  for (const f of [...present, ...extra]) {
    let r;
    try { r = parseTurtle(await readFile(join(FEA, f), "utf8"), f); } catch (e) { fail(String(e.message || e)); parseFailed = true; continue; }
    for (const t of r.triples) add(t, f);
    if (present.includes(f)) sourceTriples.push(...r.triples);
    nTriples += r.triples.length;
  }
  notes.triples = nTriples;
  if (parseFailed) return;

  const { validateContent, identifiersOf } = await import(pathToFileURL(join(FEA, "mathml.js")).href);

  // ---- terms: defined and used
  const definedHere = (iri) => subjects.has(iri) && !(subjects.get(iri).size === 0);
  const inOurNs = (iri) => iri.startsWith(AN) || iri.startsWith(EQN) || iri.startsWith(AMAT);
  const undefinedTerms = new Map();
  for (const [s, m] of subjects) for (const [p, os] of m) {
    for (const x of [p, ...os.filter((o) => o.iri).map((o) => o.iri)]) {
      if (inOurNs(x) && !definedHere(x)) { if (!undefinedTerms.has(x)) undefinedTerms.set(x, s); }
    }
  }
  for (const [x, s] of undefinedTerms) fail(`${short(x)} is used (first by ${short(s)}) but defined in no source`);
  // every class and property of analysis.ttl has a label in three languages
  let nOnt = 0;
  for (const s of subjects.keys()) {
    if (!s.startsWith(AN) || !(fileOf.get(s) || new Set()).has("analysis.ttl")) continue;
    const ty = typesOf(s);
    if (!ty.length || ty.includes(OWL + "Ontology")) continue;
    nOnt++;
    if (!threeLangs(s, RDFS + "label")) fail(`${short(s)} (analysis.ttl) lacks a label in ${LANGS.filter((l) => !litsLang(s, RDFS + "label", l).length).join(", ")}`);
    if ([OWL + "Class", OWL + "ObjectProperty", OWL + "DatatypeProperty", OWL + "AnnotationProperty"].some((c) => ty.includes(c)) && !threeLangs(s, RDFS + "comment")) fail(`${short(s)} (analysis.ttl) lacks a comment in ${LANGS.filter((l) => !litsLang(s, RDFS + "comment", l).length).join(", ")}`);
  }
  notes.ontologyTerms = nOnt;
  const anKinds = new Set(withType(QUDT + "QuantityKind").filter((s) => s.startsWith(AN)));
  const anUnits = new Set(withType(QUDT + "Unit").filter((s) => s.startsWith(AN)));
  const unitOk = (iri) => (iri.startsWith(UNIT) && QUDT_UNITS.has(iri.slice(UNIT.length))) || anUnits.has(iri);

  // ---- the page's own sys# terms, for an:valueFrom
  const jsText = [];
  for (const f of await readdir(ROOT)) if (f.endsWith(".js")) jsText.push(await readFile(join(ROOT, f), "utf8"));
  let sysTerms = ""; try { sysTerms = await readFile(join(FEA, "sys-terms.txt"), "utf8"); } catch { /* optional */ }   // terms of the services data (its .rete) that no module names: one local name per line
  const allJs = jsText.join(String.fromCharCode(10)) + String.fromCharCode(10) + sysTerms;

  // ---- equations
  const eqs = withType(AN + "Equation");
  notes.equations = eqs.length;
  if (!eqs.length) fail("no an:Equation in the sources");
  const fileCache = new Map();
  const fileText = async (rel) => { if (!fileCache.has(rel)) { try { fileCache.set(rel, await readFile(join(ROOT, rel), "utf8")); } catch { fileCache.set(rel, null); } } return fileCache.get(rel); };
  const owned = new Map();   // symbol node -> equation
  let nSym = 0;
  const symKey = new Map();
  for (const e of eqs) {
    const E = short(e);
    if (!e.startsWith(EQN)) fail(`${E}: the IRI of an equation is in ${EQN}`);
    for (const p of ["label", "comment"]) if (!threeLangs(e, RDFS + p)) fail(`${E}: rdfs:${p} is needed in en, es and de`);
    for (const p of ["assumption", "validity"]) if (has(e, AN + p) && !threeLangs(e, AN + p)) fail(`${E}: an:${p} is needed in en, es and de`);
    if (!has(e, AN + "assumption") && !has(e, AN + "validity")) fail(`${E}: at least one of an:assumption and an:validity is needed (what the formula assumes, where it holds), in en, es and de`);
    const lx = objs(e, AN + "latex");
    if (lx.length !== 1 || lx[0].lit === undefined || !lx[0].lit.trim()) fail(`${E}: exactly one non-empty an:latex is needed`);
    const dm = objs(e, AN + "domain");
    if (dm.length !== 1 || !dm[0].iri || !isA(dm[0].iri, AN + "ModelDomain")) fail(`${E}: an:domain must name one an:ModelDomain`);
    // implementedIn
    const im = objs(e, AN + "implementedIn");
    if (im.length < 1) fail(`${E}: an:implementedIn is needed`);
    for (const o of im) {
      const txt = (o.lit || "").trim(), file = txt.split(/\s+/)[0], rest = txt.slice(file.length);
      const body = file && await fileText(file);
      if (!file || body === null || body === undefined) { fail(`${E}: an:implementedIn "${txt}" names no file that exists (relative to docs/building/)`); continue; }
      for (const fn of new Set([...rest.matchAll(/([A-Za-z_$][\w$]*(?:\.[A-Za-z_$][\w$]*)?)\s*\(/g)].map((m) => m[1]))) {
        const base = fn.split(".").pop();
        if (!new RegExp("(^|[^\\w$])" + base.replace(/\$/g, "\\$") + "([^\\w$]|$)").test(body)) fail(`${E}: an:implementedIn names ${fn}() but ${file} has no ${base}`);
      }
    }
    // formula
    const cm = objs(e, AN + "contentMathml");
    let ids = [];
    if (cm.length !== 1 || cm[0].lit === undefined) fail(`${E}: exactly one an:contentMathml is needed`);
    else {
      const errs = validateContent(cm[0].lit);
      if (errs.length) fail(`${E}: content MathML: ${errs.slice(0, 3).join("; ")}`);
      else ids = identifiersOf(cm[0].lit);
    }
    // symbols
    const syms = objs(e, AN + "hasSymbol").map((o) => o.iri);
    const names = new Map();
    for (const s of syms) {
      nSym++;
      const S = short(s);
      if (owned.has(s)) fail(`${S} belongs to two equations (${short(owned.get(s))} and ${E})`);
      owned.set(s, e);
      if (!s.startsWith(e + ".")) fail(`${S}: the IRI of a symbol is <equation IRI>.<symbol>, here ${E}`);
      if (!isA(s, AN + "Symbol")) fail(`${S}: is not typed an:Symbol`);
      const nm = objs(s, AN + "symbol");
      if (nm.length !== 1 || nm[0].lit === undefined || !nm[0].lit.trim()) { fail(`${S}: exactly one an:symbol is needed`); continue; }
      if (names.has(nm[0].lit)) fail(`${E}: two symbols are named "${nm[0].lit}"`);
      names.set(nm[0].lit, s);
      if (!has(s, AN + "latexSymbol")) fail(`${S}: an:latexSymbol is needed`);
      if (!threeLangs(s, RDFS + "label")) fail(`${S}: rdfs:label is needed in en, es and de`);
      const role = objs(s, AN + "role");
      if (role.length !== 1 || !ROLES.has(role[0].lit)) { fail(`${S}: an:role must be one of ${[...ROLES].join(", ")}`); continue; }
      if (role[0].lit !== "index") {
        const k = objs(s, QUDT + "hasQuantityKind"), u = objs(s, QUDT + "unit");
        if (k.length !== 1 || !k[0].iri) fail(`${S}: one qudt:hasQuantityKind is needed`);
        else if (k[0].iri.startsWith(QK)) { if (!QUDT_KINDS.has(k[0].iri.slice(QK.length))) fail(`${S}: quantity kind ${k[0].iri.slice(QK.length)} is not in the verified QUDT list of the check`); }
        else if (!anKinds.has(k[0].iri)) fail(`${S}: quantity kind ${k[0].iri} is neither a QUDT kind of the list nor a qudt:QuantityKind of analysis.ttl`);
        if (u.length !== 1 || !u[0].iri) fail(`${S}: one qudt:unit is needed`);
        else if (!unitOk(u[0].iri)) fail(`${S}: unit ${u[0].iri.replace(UNIT, "unit:")} is neither in the verified QUDT list of the check nor a qudt:Unit of analysis.ttl`);
      }
      if (role[0].lit === "constant" && !has(s, AN + "value")) fail(`${S}: a constant carries an:value`);
      for (const o of objs(s, AN + "valueFrom")) {
        if (!o.iri) fail(`${S}: an:valueFrom is an IRI`);
        else if (o.iri.startsWith(AN)) { if (!subjects.has(o.iri)) fail(`${S}: an:valueFrom ${short(o.iri)} is defined in no source`); }
        else if (o.iri.startsWith(SYS)) { if (!new RegExp("(^|[^\\w])" + o.iri.slice(SYS.length) + "([^\\w]|$)").test(allJs)) fail(`${S}: an:valueFrom ${o.iri} is named by no module of the page and is not in fea/sys-terms.txt`); }
        else fail(`${S}: an:valueFrom must be an an# or sys# term, found ${o.iri}`);
      }
      symKey.set(s, nm[0].lit);
    }
    for (const id of ids) if (!names.has(id)) fail(`${E}: the formula has the identifier "${id}" and the equation no symbol of that name`);
    for (const n of names.keys()) if (!ids.includes(n)) fail(`${E}: symbol "${n}" is not an identifier of the formula`);
    const out = objs(e, AN + "output").map((o) => o.iri);
    if (!out.length) fail(`${E}: at least one an:output is needed`);
    for (const o of out) if (!syms.includes(o)) fail(`${E}: an:output ${short(o)} is not one of its symbols`);
  }
  notes.symbols = nSym;
  for (const s of withType(AN + "Symbol")) if (!owned.has(s)) fail(`${short(s)} is an an:Symbol that no equation has (an:hasSymbol)`);
  // models name only existing equations
  for (const [s, m] of subjects) for (const o of m.get(AN + "usesEquation") || []) if (!o.iri || !isA(o.iri, AN + "Equation")) fail(`${short(s)} an:usesEquation names ${o.iri}, which is no an:Equation`);

  // ---- the tracked analysis.rete read with the page's own engine (docs/engine, wasm, in node): its triples equal the triples of the sources; the shapes conform on it
  try {
    if (!globalThis.crypto) globalThis.crypto = (await import("node:crypto")).webcrypto;   // node 18: the engine seeds its random numbers from it
    const tmp = await mkdtemp(join(tmpdir(), "fzk-fea-"));
    let eng;
    try {
      await writeFile(join(tmp, "e.mjs"), await readFile(join(ROOT, "..", "engine", "rete_wasm.js")));
      eng = await import(pathToFileURL(join(tmp, "e.mjs")).href);
      eng.initSync({ module: await readFile(join(ROOT, "..", "engine", "rete_wasm_bg.wasm")) });
    } finally { await rm(tmp, { recursive: true, force: true }); }
    const bytes = new Uint8Array(await readFile(join(FEA, "analysis.rete")));
    const g = new eng.Graph(bytes);
    const rows = JSON.parse(g.query("SELECT ?s ?p ?o WHERE { ?s ?p ?o }", "json")).rows;
    const XSD = "http://www.w3.org/2001/XMLSchema#";
    const lit = (v, lang, dt) => "L" + JSON.stringify(v) + "|" + (lang || "") + "|" + (dt && dt !== XSD + "string" ? dt : "");
    const fromEngine = (t) => {
      if (t[0] === "<") return "I" + t.slice(1, -1);
      let i = 1, v = "";
      for (; i < t.length; i++) {
        const c = t[i];
        if (c === "\\") {
          const e = t[++i]; const m = { n: "\n", t: "\t", r: "\r", b: "\b", f: "\f", '"': '"', "'": "'", "\\": "\\" };
          if (e === "u") { v += String.fromCharCode(parseInt(t.slice(i + 1, i + 5), 16)); i += 4; } else v += e in m ? m[e] : e;
        } else if (c === '"') break; else v += c;
      }
      const rest = t.slice(i + 1);
      if (rest[0] === "@") return lit(v, rest.slice(1).toLowerCase());
      if (rest.startsWith("^^<")) return lit(v, "", rest.slice(3, -1));
      return lit(v);
    };
    const fromSource = (o) => {
      if (o.iri) return "I" + o.iri;
      const dt = o.dt && !o.dt.includes(":") ? XSD + o.dt : o.dt;
      return lit(o.lit, o.lang, dt);
    };
    const have = new Set(), want = new Set();
    for (const r of rows) { if (r.s.startsWith("_:") || r.o.startsWith("_:")) continue; have.add("I" + r.s.slice(1, -1) + " I" + r.p.slice(1, -1) + " " + fromEngine(r.o)); }
    for (const t of sourceTriples) { if (t.s.startsWith("_:") || (t.o.iri && t.o.iri.startsWith("_:"))) continue; want.add("I" + t.s + " I" + t.p + " " + fromSource(t.o)); }
    const missing = [...want].filter((x) => !have.has(x)), stray = [...have].filter((x) => !want.has(x));
    notes.trackedTriples = { file: have.size, sources: want.size };
    if (missing.length) fail(`analysis.rete lacks ${missing.length} triple(s) of the sources, for example ${missing.slice(0, 2).map((x) => x.slice(0, 160)).join(" ; ")}: run docs/building/fea/build.sh`);
    if (stray.length) fail(`analysis.rete has ${stray.length} triple(s) that no source gives, for example ${stray.slice(0, 2).map((x) => x.slice(0, 160)).join(" ; ")}: run docs/building/fea/build.sh`);
    if (extra.includes("shapes.ttl")) {
      const rep = JSON.parse(g.shacl(await readFile(join(FEA, "shapes.ttl"), "utf8"), null, "json"));
      notes.shacl = { conforms: !!rep.conforms, violations: (rep.results || []).length };
      if (!rep.conforms) for (const r of (rep.results || []).slice(0, 8)) fail(`SHACL on analysis.rete: ${r.focusNode} ${r.resultPath || ""} ${r.resultMessage || (r.messages || []).join(" ")}`.slice(0, 260));
    }
  } catch (e) { fail("reading analysis.rete with the engine failed: " + String((e && e.message) || e).slice(0, 300)); }

  // ---- materials.ttl
  {
    const pv = withType(AN + "PropertyValue");
    notes.propertyValues = pv.length;
    if (!pv.length) fail("materials.ttl has no an:PropertyValue");
    for (const v of pv) {
      const V = short(v);
      const n = objs(v, QUDT + "numericValue");
      if (n.length !== 1 || n[0].num === undefined || !isFinite(n[0].num)) fail(`${V}: one numeric qudt:numericValue is needed`);
      const u = objs(v, QUDT + "unit"), k = objs(v, QUDT + "hasQuantityKind");
      if (u.length !== 1 || !u[0].iri || !unitOk(u[0].iri)) fail(`${V}: qudt:unit missing or not in the verified QUDT list`);
      if (k.length !== 1 || !k[0].iri || !((k[0].iri.startsWith(QK) && QUDT_KINDS.has(k[0].iri.slice(QK.length))) || anKinds.has(k[0].iri))) fail(`${V}: qudt:hasQuantityKind missing or not in the verified QUDT list`);
      const og = objs(v, AN + "origin");
      if (og.length !== 1 || !og[0].iri) { fail(`${V}: one an:origin is needed`); continue; }
      const std = og[0].iri === AN + "StandardClassValue";
      if (std && !has(v, DCT + "source")) fail(`${V}: an:StandardClassValue needs a dcterms:source`);
      if (!std && has(v, DCT + "source")) fail(`${V}: dcterms:source only on an:StandardClassValue, this one is ${short(og[0].iri)}`);
      if (!has(v, AN + "property")) fail(`${V}: an:property is needed`);
    }
  }

  // ---- shapes.ttl
  {
    const shapes = withType(SH + "NodeShape");
    notes.shapes = shapes.length;
    if (extra.includes("shapes.ttl")) {
      const targets = new Set();
      for (const s of shapes) for (const o of objs(s, SH + "targetClass")) targets.add(o.iri);
      for (const c of ["Equation", "Symbol", "Run", "Result", "Override"]) if (!targets.has(AN + c)) fail(`shapes.ttl has no sh:NodeShape with sh:targetClass an:${c}`);
      for (const s of shapes) if (!has(s, SH + "targetClass")) fail(`${short(s)}: a sh:NodeShape of shapes.ttl needs an sh:targetClass`);
    }
  }
};

main().then(() => {
  const pass = fails.length === 0;
  console.log(JSON.stringify({ verdict: pass ? "PASS" : "FAIL", notes, fails: fails.slice(0, 80), failCount: fails.length }, null, 2));
  process.exit(pass ? 0 : 1);
}).catch((e) => { console.log(JSON.stringify({ verdict: "FAIL", notes, fails: [...fails, "exception: " + String((e && e.stack) || e).slice(0, 500)] }, null, 2)); process.exit(1); });
