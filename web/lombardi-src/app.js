/* Redrawing Mark Lombardi — a reading of lombardi.rete, in ink.
 *
 * Everything on the sheet comes out of the .rete over HTTP range: the list of
 * works, the nodes and arcs of the open drawing, and the card behind each name.
 * Nothing is pre-baked. The engine runs in a worker because RemoteGraph reads
 * through synchronous XHR, which browsers only allow off the main thread.
 *
 * The topology, the arc types and the year markers are Lombardi's. The placement
 * comes from one of two places. For the sheets whose photograph could be read,
 * every name sits where he put it: the positions under lombardi-src/positions/
 * were traced off the MoMA photographs (scripts/lombardi_trace.py) and the
 * photograph lies behind the redrawing. 37 more have an arrangement in his
 * style (lombardi-src/arranged/): generated, not his placement, no photograph.
 * For the rest the placement is a force layout, with two things carrying his hand across: arcs are drawn as CIRCULAR
 * ARCS (never straight lines), and the year markers are pinned along the bottom
 * in date order, the timeline he ruled across the foot of so many sheets.
 */
"use strict";

const $ = (id) => document.getElementById(id);
const PFX = `PREFIX lo: <https://w3id.org/rete/lombardi/>
PREFIX lom: <http://www.lombardinetworks.net/lombardi.owl#>
PREFIX rdfs: <http://www.w3.org/2000/01/rdf-schema#>
PREFIX schema: <https://schema.org/>
PREFIX dcterms: <http://purl.org/dc/terms/>
`;

function b64ToBytes(b64) {
  const bin = atob(b64);
  const u = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) u[i] = bin.charCodeAt(i);
  return u;
}
const esc = (s) => String(s == null ? "" : s).replace(/[&<>"]/g,
  (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" }[c]));
const fmtBytes = (n) => n < 1024 ? `${n} B`
  : n < 1048576 ? `${(n / 1024).toFixed(1)} KB` : `${(n / 1048576).toFixed(2)} MB`;

/* Terms arrive in the engine's lexical "table" form: <iri>, "lit", "lit"@en. */
function plain(term) {
  if (term == null) return null;
  const s = String(term);
  if (s.startsWith("<") && s.endsWith(">")) return s.slice(1, -1);
  const m = s.match(/^"([\s\S]*)"(?:@[\w-]+|\^\^<.+>)?$/);
  // the lexical form keeps its N-Triples escapes: \" is a quote, \\ a backslash
  return m ? m[1].replace(/\\(["\\])/g, "$1") : s;
}
const localName = (iri) => String(iri || "").split(/[#/]/).filter(Boolean).pop();

/* ------------------------------------------------------------------ engine */

const engine = {
  worker: null, seq: 0, pending: new Map(), bytes: 0, ready: null,

  boot() {
    const src = $("reteGlue").textContent + "\n" + $("workerSrc").textContent;
    this.worker = new Worker(URL.createObjectURL(new Blob([src], { type: "text/javascript" })));
    this.worker.onmessage = (e) => {
      const m = e.data || {};
      if (m.type === "progress") { this.bytes = m.bytes; paintTraffic(); return; }
      const p = this.pending.get(m.reqId);
      if (!p) return;
      this.pending.delete(m.reqId);
      m.ok ? p.resolve(m) : p.reject(new Error(m.error || "engine error"));
    };
    this.worker.onerror = (e) => {
      for (const p of this.pending.values()) p.reject(new Error(e.message || "worker crashed"));
      this.pending.clear();
    };
    const w = b64ToBytes(RETE_WASM_B64);
    this.ready = this.call({ type: "init", wasm: w.buffer }, [w.buffer]);
    return this.ready;
  },

  call(msg, transfer) {
    return new Promise((resolve, reject) => {
      msg.reqId = ++this.seq;
      this.pending.set(msg.reqId, { resolve, reject });
      this.worker.postMessage(msg, transfer || []);
    });
  },

  async open() {
    await this.ready;
    return this.call({ type: "open", key: "lombardi", mode: "remote", url: RETE_URL });
  },

  /* Every query on this page goes through here, so each one lands in the log
   * with what it actually cost in bytes off the wire. */
  async ask(label, sparql) {
    await this.ready;
    const r = await this.call({ type: "query", key: "lombardi", sparql: PFX + sparql });
    const env = JSON.parse(r.json);
    const rows = (env.rows || []).map((row) => {
      const o = {};
      for (const k of env.vars || Object.keys(row)) o[k] = plain(row[k]);
      return o;
    });
    logQuery(label, sparql, rows.length, r.ms, r.traffic);
    return rows;
  },
};

/* -------------------------------------------------------------- query log */

/* The queries in the log, coloured: keywords, ?variables, <IRIs>, prefixed
 * names, strings and comments. A tokenizer, not a parser — enough to read by. */
const SPARQL_KW = new Set(("select where optional filter order by group having limit offset distinct "
  + "prefix base union minus bind as values graph service construct ask describe asc desc "
  + "count sum min max avg sample in not exists if a").split(" "));
function hiSparql(src) {
  const re = /(#[^\n]*)|(<[^<>\s]*>)|("(?:[^"\\]|\\.)*"(?:@[\w-]+|\^\^)?)|([?$]\w+)|([A-Za-z_][\w-]*:[\w.\-/]*)|([A-Za-z_]\w*)|(\d+(?:\.\d+)?)|([\s\S])/g;
  let out = "", m;
  while ((m = re.exec(src))) {
    const [t, c, iri, str, v, pn, word, num] = m;
    if (c) out += `<span class="c">${esc(t)}</span>`;
    else if (iri) out += `<span class="i">${esc(t)}</span>`;
    else if (str) out += `<span class="s">${esc(t)}</span>`;
    else if (v) out += `<span class="v">${esc(t)}</span>`;
    else if (pn) out += `<span class="p">${esc(t)}</span>`;
    else if (word) out += SPARQL_KW.has(t.toLowerCase()) ? `<span class="k">${esc(t)}</span>` : esc(t);
    else if (num) out += `<span class="n">${esc(t)}</span>`;
    else out += esc(t);
  }
  return out;
}

function logQuery(label, sparql, rows, ms, traffic) {
  const li = document.createElement("li");
  const body = sparql.trim().split("\n").slice(0, 5).join("\n");
  const cost = traffic && traffic.bytes
    ? ` · ${fmtBytes(traffic.bytes)} in ${traffic.requests} range req`
    : " · served from cache";
  li.innerHTML = `<div class="q">${hiSparql(body)}</div>` +
    `<div class="r">${esc(label)} — ${rows} row${rows === 1 ? "" : "s"} · ${Math.round(ms)} ms${esc(cost)}</div>`;
  const list = $("qlog");
  list.insertBefore(li, list.firstChild);
  while (list.children.length > 14) list.removeChild(list.lastChild);
}

function paintTraffic() {
  $("note-r").textContent =
    `${fmtBytes(engine.bytes)} read of 1.0 MB · only what the queries touched`;
}

/* ---------------------------------------------------------------- queries */

const Q = {
  works: `SELECT ?w ?title ?nodes ?arcs ?from ?to ?dims WHERE {
  ?w a lo:Drawing ; rdfs:label ?title ; lo:nodeCount ?nodes ; lo:edgeCount ?arcs .
  OPTIONAL { ?w lo:narrationStart ?from . ?w lo:narrationEnd ?to }
  OPTIONAL { ?w lo:dimensions ?dims }
} ORDER BY ?title`,

  nodes: (w) => `SELECT ?n ?label ?type ?wc ?year WHERE {
  <${w}> lo:depicts ?n .
  ?n rdfs:label ?label ; a ?type ; lo:workCount ?wc .
  OPTIONAL { ?n lo:year ?year }
}`,

  arcs: (w) => `SELECT ?s ?o ?type ?drawn ?amount WHERE {
  ?e lo:inDrawing <${w}> ; lo:source ?s ; lo:target ?o ; lo:arcType ?t .
  ?t rdfs:label ?type ; lo:drawnAs ?drawn .
  OPTIONAL { ?e lo:amount ?amount }
}`,

  /* The two directions are asked SEPARATELY and on purpose. Written as one
   * `{…} UNION {…}` query the planner stops pushing the bound endpoint into the
   * branches and the same 17 rows take ~50 s instead of ~1 s — locally as well
   * as over HTTP, so it is the plan and not the fetching. Two small queries in
   * parallel are both faster and easier to read. */
  arcsFrom: (n) => `SELECT ?other ?label ?t ?w ?amount WHERE {
  ?e lo:source <${n}> ; lo:target ?other ; lo:arcType ?t ; lo:inDrawing ?w .
  ?other rdfs:label ?label .
  OPTIONAL { ?e lo:amount ?amount }
}`,

  arcsTo: (n) => `SELECT ?other ?label ?t ?w ?amount WHERE {
  ?e lo:target <${n}> ; lo:source ?other ; lo:arcType ?t ; lo:inDrawing ?w .
  ?other rdfs:label ?label .
  OPTIONAL { ?e lo:amount ?amount }
}`,

  /* The notation table, fetched once: arc class → its name and the mark on the
   * paper. 21 rows, so the card never has to join it per click. */
  notation: `SELECT ?t ?label ?drawn WHERE { ?t rdfs:label ?label ; lo:drawnAs ?drawn }`,

  /* The physical sheet, for the 17 drawings MoMA holds. Their collection data is
   * CC0; the IMAGE is not — it stays on moma.org and the graph carries a rights
   * statement next to it. */
  object: (w) => `SELECT ?img ?full ?page ?date ?medium ?dims ?credit ?accession ?rights WHERE {
  <${w}> lo:momaImage ?img ; lo:momaPage ?page ; lo:accession ?accession .
  OPTIONAL { <${w}> lo:momaImageFull ?full }
  OPTIONAL { <${w}> schema:dateCreated ?date }
  OPTIONAL { <${w}> schema:artMedium ?medium }
  OPTIONAL { <${w}> lo:dimensions ?dims }
  OPTIONAL { <${w}> lo:creditLine ?credit }
  OPTIONAL { <${w}> dcterms:rights ?rights }
}`,

  /* Where each name sits on the paper: the placements are GeoSPARQL features
   * in the graph (a POINT in pixels of the sheet's photograph), with the point
   * repeated as plain integers. */
  places: (w) => `SELECT ?n ?x ?y ?pw ?ph WHERE {
  <${w}> lo:sheet ?sheet . ?sheet lo:widthPx ?pw ; lo:heightPx ?ph .
  ?p lo:onSheet <${w}> ; lo:ofActor ?n ; lo:x ?x ; lo:y ?y .
}`,

  /* The whole corpus in three reads, for the thumbnails on the home sheet. */
  allNodes: `SELECT ?w ?n ?label ?type ?wc ?year WHERE {
  ?w lo:depicts ?n .
  ?n rdfs:label ?label ; a ?type ; lo:workCount ?wc .
  OPTIONAL { ?n lo:year ?year }
}`,
  allArcs: `SELECT ?w ?s ?o WHERE {
  ?e lo:inDrawing ?w ; lo:source ?s ; lo:target ?o .
}`,
  allPlaces: `SELECT ?w ?n ?x ?y ?pw ?ph WHERE {
  ?p lo:onSheet ?w ; lo:ofActor ?n ; lo:x ?x ; lo:y ?y .
  ?w lo:sheet ?sheet . ?sheet lo:widthPx ?pw ; lo:heightPx ?ph .
}`,

  alsoIn: (n) => `SELECT ?w ?title WHERE {
  <${n}> lo:appearsIn ?w . ?w rdfs:label ?title
} ORDER BY ?title`,
};

/* ------------------------------------------------------- Lombardi's marks
 * In his notation the LINE STYLE is the meaning, so the renderer keys off the
 * arc class rather than inventing a palette. dash: SVG dasharray. tip: what
 * closes the arc — an arrowhead, the double bar he used for a blocked deal, or
 * nothing at all for a plain association. */
const MARKS = {
  InfluenceControl:         { dash: null,    tip: "arrow",  red: false },
  FinancialTransaction:     { dash: "5 3.5", tip: "arrow",  red: false },
  FinancialConnection:      { dash: "5 3.5", tip: null,     red: false },
  FinancialAssociation:     { dash: "5 3.5", tip: "both",   red: false },
  Association:              { dash: null,    tip: "both",   red: false },
  Connection:               { dash: null,    tip: null,     red: false },
  BlockedFailed:            { dash: null,    tip: "bar",    red: false },
  BlockedFailedTransaction: { dash: "5 3.5", tip: "bar",    red: false },
  SaleTransfer:             { dash: "9 4",   tip: "arrow",  red: false },
  SaleProperty:             { dash: "2 3",   tip: null,     red: false },
  Final:                    { dash: null,    tip: "arrow",  red: true  },
  YearArrow:                { dash: null,    tip: "arrow",  red: false },
  YearLine:                 { dash: null,    tip: null,     red: false },
  SingleNearby:             { dash: "1 4",   tip: null,     red: false },
};
const markOf = (t) => MARKS[t] || { dash: null, tip: "arrow", red: false };

/* ------------------------------------------------------- deterministic RNG
 * Same drawing every visit: a sheet of paper doesn't rearrange itself. */
function rng(seed) {
  let s = 0;
  for (const ch of String(seed)) s = (s * 31 + ch.charCodeAt(0)) >>> 0;
  return () => { s ^= s << 13; s ^= s >>> 17; s ^= s << 5; s >>>= 0; return s / 4294967296; };
}

/* --------------------------------------------------------------- layout
 * Fruchterman-Reingold, with the year markers pinned along the foot of the
 * sheet in date order — Lombardi's timeline. */
let W = 1600, H = 1000;
const PAD = 90;

/* Roughly how much room a name takes once lettered, so the separation pass can
 * treat each node as the BOX its text occupies rather than a point. Names are
 * wide and short, which is why the drawings spread sideways. */
/* His hand. No font is shipped with the page: these are the handwriting faces
 * the common systems carry, and any of them is nearer to a pencilled name than
 * a typeface is. */
const HAND = "'Ink Free', 'Bradley Hand', 'Segoe Print', 'Noteworthy', 'Comic Neue', 'Comic Sans MS', cursive";
const INK = "#35312b", RED = "#a4302a", PAPER0 = "#ece3ce";
let PAPER = PAPER0;   // the colour of the sheet that is open

/* The colour of a drawing's own paper: the median of its photograph where there
 * is one (his sketchbook pages are a cooler cream than the big sheets), else the
 * page's default. */
const paperOf = (w) => (w && (placedOf(localName(w.w)) || {}).c) || PAPER0;

/* Paper, not a flat fill: a tile of drawing-paper tooth (fine fibre lit from one
 * side) with a slow mottling over it, in greys near white so that it can be
 * MULTIPLIED over whatever colour the sheet is. Generated here, no image is
 * shipped; the same tile textures the table, the home sheet and every drawing. */
const PAPER_TILE = "data:image/svg+xml," + encodeURIComponent(
  `<svg xmlns="http://www.w3.org/2000/svg" width="360" height="360">
  <filter id="p" x="0" y="0" width="100%" height="100%" color-interpolation-filters="sRGB">
    <feTurbulence type="fractalNoise" baseFrequency="0.85 0.7" numOctaves="3" seed="4" stitchTiles="stitch" result="tooth"/>
    <feDiffuseLighting in="tooth" surfaceScale="0.5" diffuseConstant="1.04" lighting-color="#fff" result="lit">
      <feDistantLight azimuth="128" elevation="62"/>
    </feDiffuseLighting>
    <feTurbulence type="fractalNoise" baseFrequency="0.011" numOctaves="3" seed="9" stitchTiles="stitch" result="blot"/>
    <feColorMatrix in="blot" type="matrix" values="0 0 0 0 1  0 0 0 0 1  0 0 0 0 1  0.34 0.3 0 0 0.55" result="mottle"/>
    <feBlend in="lit" in2="mottle" mode="multiply"/>
    <feComponentTransfer><feFuncR type="linear" slope="0.3" intercept="0.69"/>
      <feFuncG type="linear" slope="0.3" intercept="0.69"/><feFuncB type="linear" slope="0.3" intercept="0.685"/>
      <feFuncA type="linear" slope="0" intercept="1"/></feComponentTransfer>
  </filter>
  <rect width="360" height="360" fill="#fff" filter="url(#p)"/></svg>`);
document.documentElement.style.setProperty("--paper-tile", `url("${PAPER_TILE}")`);
let LS = 1;      // lettering scale: a photograph's own lettering is larger than the redrawing's

const isRinged = (d) => d.kind === "Institution" || d.kind === "MergedInstitution";
const isNote = (d) => d.kind === "FinalInfo" || d.kind === "Final";

/* Break a name over short lines the way he did: a circled company is stacked
 * into its circle ("Astra / Hold / PLC"), a person is written on two lines. */
function wrapName(label, width, maxLines) {
  const words = String(label).trim().split(/\s+/);
  const lines = [];
  let cur = "";
  for (const w of words) {
    if (!cur) cur = w;
    else if ((cur + " " + w).length <= width) cur += " " + w;
    else { lines.push(cur); cur = w; }
  }
  if (cur) lines.push(cur);
  if (lines.length > maxLines) {
    const rest = lines.splice(maxLines - 1).join(" ");
    lines.push(rest.length > width + 6 ? rest.slice(0, width + 5) + "…" : rest);
  }
  return lines;
}

/* Where he breaks a name, read off the 934 names traced on 14 sheets
 * (scripts/lombardi_trace.py lines; web/lombardi-src/positions/*.json "lines"):
 *  - a company in its circle: a word to a line (271 of 389 with two or more
 *    words); a link word (of, de, y, &) stays at the end of the line before it
 *    ("Bank of / America"); a trailing "- place -" stays whole on the last
 *    line (129 of 136);
 *  - a person of two words: two lines, the last word below (209 of 224);
 *    three words or more: the last word still alone, the rest above; a particle
 *    (de, van, bin, al-) and Jr./Sr. go with the surname;
 *  - what follows the name (dir IAEC, chmn FDIC, US amb, ex-CIA) is a line of
 *    its own;
 *  - a note is wrapped at about 24 characters. */
const LINK_WORDS = new Set(["of", "de", "del", "der", "di", "da", "do", "dos", "la", "le", "el", "du", "des",
  "von", "van", "bin", "ibn", "al", "y", "&", "and", "the", "e", "for"]);
const ROYAL_WORDS = new Set(["Sir", "Lord", "Prince", "King", "Sheik", "Sheikh"]);
const isLinkWord = (w) => LINK_WORDS.has(w.toLowerCase().replace(/\.$/, "")) || /^al-/i.test(w);
// the first word of what follows a person's name: lower-case or a bare acronym
const startsAside = (w) => (/^[a-z]/.test(w) && !isLinkWord(w)) || /^[A-Z]{2,}\/?\d*$/.test(w);

function ringLines(words) {
  const out = [];
  for (const w of words) {
    if (out.length && (isLinkWord(w) && !/^(al|the|la|le|el)$/i.test(w) || /^(Co|Est|Ins)\.?$/.test(w))) out[out.length - 1] += " " + w;
    else out.push(w);
  }
  return out;
}

function personLines(words) {
  let k = words.length;
  for (let i = 2; i < words.length; i++) if (startsAside(words[i])) { k = i; break; }
  const name = words.slice(0, k), aside = words.slice(k);
  const out = [];
  if (name.length < 2) out.push(...name);
  else {
    let last = name.length - 1;
    if (/^(Jr|Sr)\.?$/.test(name[last]) && last > 1) last--;
    while (last > 1 && isLinkWord(name[last - 1])) last--;
    const head = name.slice(0, last);
    if (head.length === 2 && ROYAL_WORDS.has(head[0])) out.push(head[0], head[1]);
    else out.push(head.join(" "));
    out.push(name.slice(last).join(" "));
  }
  if (aside.length) out.push(...wrapName(aside.join(" "), 17, 2));
  return out;
}

/* The lines of a name, by the rule above; at most `maxLines` (the closest two
 * neighbours are joined until it fits). */
function breakName(label, kind, maxLines) {
  let words = String(label).trim().split(/\s+/), tail = [];
  const j = words.length > 3 && words[words.length - 1] === "-" ? words.lastIndexOf("-", words.length - 2) : -1;
  if (j > 0) { tail = [words.slice(j).join(" ")]; words = words.slice(0, j); }
  let lines;
  if (kind === "note") lines = wrapName(words.join(" "), 24, 99);
  else if (kind === "ring") lines = ringLines(words);
  else lines = personLines(words);
  lines = lines.concat(tail);
  while (lines.length > maxLines) {
    let at = 0, best = 1e9;
    for (let i = 0; i + 1 < lines.length; i++) {
      const len = lines[i].length + lines[i + 1].length;
      if (len < best) { best = len; at = i; }
    }
    lines.splice(at, 2, lines[at] + " " + lines[at + 1]);
  }
  return lines;
}

const flatText = (s) => String(s).replace(/\s+/g, "");

/* How a node is lettered, and so how much room it takes: the lines of its name,
 * the size of the hand, and either the radius of the circle drawn round it or
 * the half-width and half-height of the bare lettering. The layout, the rings
 * and the points where arcs stop all read this one description. On a traced
 * sheet a name is lettered with the lines he wrote it on (d.lines). */
function boxOf(d) {
  if (d.year) return { hw: 13, hh: 13, r: 12.5, lines: [], fs: 10.5 };
  const note = isNote(d), ring = isRinged(d);
  const fs = (note ? 9 : (d.wc > 1 ? 11.6 : 10.8)) * LS;
  let lines;
  if (d.lines && d.lines.length && flatText(d.lines.join("")) === flatText(d.label)) lines = d.lines;
  else lines = breakName(d.label, note ? "note" : ring ? "ring" : "person", ring ? 5 : 4);
  const longest = Math.max(...lines.map((l) => l.length), 1);
  const hw = longest * fs * 0.27 + 2, hh = lines.length * fs * 0.56 + 1;
  if (ring) {
    let r = Math.max(13 * LS, Math.hypot(hw, hh) * 0.9 + 2.5);
    // on a photograph his circles are small and all much of a size: a long name
    // is lettered smaller rather than given a bigger circle
    if (LS > 1 && r > 33) {
      const k = Math.max(0.6, 33 / r);
      return { hw: r * k, hh: r * k, r: r * k, lines, fs: fs * k };
    }
    return { hw: r, hh: r, r, lines, fs };
  }
  return { hw: hw + 3, hh: hh + 2, r: 0, lines, fs };
}

/* The width:height ratio of the real sheet, parsed from MoMA's catalogued
 * dimensions ("50 x 120\" (127 x 304.8 cm)"). We can't place the names where
 * Lombardi placed them — those coordinates were never digitized — but we CAN give
 * the sheet the true proportions of the object: the BNL drawing then reads as the
 * 2.4:1 banner it actually is (127 x 305 cm), not a generic rectangle. */
function aspectFromDims(dims) {
  if (!dims) return null;
  const cm = dims.match(/\(([\d.]+)\s*[x×]\s*([\d.]+)\s*cm\)/i)
          || dims.match(/([\d.]+)\s*[x×]\s*([\d.]+)\s*cm/i);
  const any = cm || dims.match(/([\d.]+)\s*[x×]\s*([\d.]+)/);
  if (!any) return null;
  const h = parseFloat(any[1]), w = parseFloat(any[2]);   // MoMA lists height × width
  if (!(h > 0 && w > 0)) return null;
  return Math.max(0.85, Math.min(2.6, w / h));             // clamp the extremes
}

function layout(nodes, edges, seed, ratio) {
  const rand = rng(seed);
  const n = nodes.length;
  // a bigger cast needs a bigger sheet — he worked up to five feet wide
  const r = ratio || (1 / 0.70);                 // default landscape if unknown
  const baseW = Math.max(1500, Math.min(3200, 1040 + n * 7.4));
  // keep the drawable AREA roughly constant across ratios, so a wide sheet gets
  // wider rather than just flatter and more crowded
  W = Math.round(baseW * Math.sqrt(r / (1 / 0.70)));
  H = Math.round(W / r);
  const idx = new Map(nodes.map((d, i) => [d.id, i]));
  const years = nodes.filter((d) => d.year).sort((a, b) => a.year - b.year || a.label.localeCompare(b.label));

  nodes.forEach((d, i) => {
    const a = (i / n) * Math.PI * 2;
    d.x = W / 2 + Math.cos(a) * (W * 0.3) * (0.55 + rand() * 0.75);
    d.y = H / 2 + Math.sin(a) * (H * 0.3) * (0.55 + rand() * 0.75);
    d.pin = false;
  });
  // the timeline: evenly spaced along the bottom, ordered by year
  years.forEach((d, i) => {
    d.x = PAD + ((i + 0.5) / years.length) * (W - 2 * PAD);
    d.y = H - 104;
    d.pin = true;
  });

  const area = (W - 2 * PAD) * (H - 2 * PAD);
  // short enough springs, and enough pull to the middle, that the figure gathers
  // into a round mass with paper around it instead of lining the edges of the sheet
  const k = Math.sqrt(area / Math.max(n, 1)) * 0.5;
  const iters = n > 220 ? 260 : n > 90 ? 420 : 600;
  let temp = W / 9;

  const dispX = new Float64Array(n), dispY = new Float64Array(n);
  for (let it = 0; it < iters; it++) {
    dispX.fill(0); dispY.fill(0);
    for (let i = 0; i < n; i++) {
      for (let j = i + 1; j < n; j++) {
        let dx = nodes[i].x - nodes[j].x, dy = nodes[i].y - nodes[j].y;
        let d2 = dx * dx + dy * dy;
        if (d2 < 0.01) { dx = (rand() - 0.5) * 0.6; dy = (rand() - 0.5) * 0.6; d2 = dx * dx + dy * dy + 0.01; }
        const d = Math.sqrt(d2), f = (k * k) / d;
        const ux = (dx / d) * f, uy = (dy / d) * f;
        dispX[i] += ux; dispY[i] += uy; dispX[j] -= ux; dispY[j] -= uy;
      }
    }
    for (const e of edges) {
      const i = idx.get(e.s), j = idx.get(e.o);
      if (i === undefined || j === undefined || i === j) continue;
      const dx = nodes[i].x - nodes[j].x, dy = nodes[i].y - nodes[j].y;
      const d = Math.hypot(dx, dy) || 0.01, f = (d * d) / k;
      const ux = (dx / d) * f, uy = (dy / d) * f;
      dispX[i] -= ux; dispY[i] -= uy; dispX[j] += ux; dispY[j] += uy;
    }
    for (let i = 0; i < n; i++) {
      const d = nodes[i];
      if (d.pin) continue;
      // a whisper of gravity, so detached fragments don't drift off the sheet
      dispX[i] += (W / 2 - d.x) * 0.07;
      dispY[i] += (H / 2 - d.y) * 0.1;
      const len = Math.hypot(dispX[i], dispY[i]) || 1;
      const step = Math.min(len, temp);
      d.x += (dispX[i] / len) * step;
      d.y += (dispY[i] / len) * step;
      d.x = Math.max(PAD, Math.min(W - PAD, d.x));
      d.y = Math.max(PAD, Math.min(H - PAD * 1.35, d.y));
    }
    temp *= 0.975;
  }

  /* Second pass: pull the LETTERING apart. The force layout only knows points,
   * so long names still sit on top of each other. Treat each node as the box its
   * text occupies and push overlapping boxes apart along the shallower axis.
   * This is what buys the drawing its air — Lombardi's sheets are mostly paper. */
  for (const d of nodes) d.box = boxOf(d);
  for (let it = 0; it < 240; it++) {
    let moved = 0;
    for (let i = 0; i < n; i++) {
      for (let j = i + 1; j < n; j++) {
        const a = nodes[i], b = nodes[j];
        if (a.pin && b.pin) continue;
        const ox = (a.box.hw + b.box.hw + 7) - Math.abs(a.x - b.x);
        const oy = (a.box.hh + b.box.hh + 5) - Math.abs(a.y - b.y);
        if (ox <= 0 || oy <= 0) continue;         // boxes clear of each other
        moved++;
        // shove along whichever axis needs the smaller correction
        if (ox / (a.box.hw + b.box.hw) < oy / (a.box.hh + b.box.hh)) {
          const s = (a.x <= b.x ? -1 : 1) * ox * 0.5;
          if (!a.pin) a.x += s; if (!b.pin) b.x -= s;
        } else {
          const s = (a.y <= b.y ? -1 : 1) * oy * 0.5;
          if (!a.pin) a.y += s; if (!b.pin) b.y -= s;
        }
      }
    }
    if (!moved) break;
  }

  // keep every name whole on the sheet, margins measured from its own box
  for (const d of nodes) {
    if (d.pin) continue;
    d.x = Math.max(d.box.hw + 14, Math.min(W - d.box.hw - 14, d.x));
    d.y = Math.max(d.box.hh + 20, Math.min(H - 168, d.y));
  }
  return nodes;
}

/* ------------------------------------------------- the real arrangement
 * Positions traced off the photograph of the sheet: { w, h, p: { actorId: [x,y] } }
 * in pixels of that photograph. The sheet takes the photograph's own size, so a
 * traced name and the photograph behind it share one coordinate system.
 *
 * They come out of the graph (Q.places). TRACED is the same tracing built into
 * the page, keyed by network id, for a .rete published before the placements
 * were added to it. */
const TRACED = (typeof LOMBARDI_TRACED === "object" && LOMBARDI_TRACED) || {};
/* The generated arrangements, same shape, for sheets that were not traced. They
 * are not his placement: no photograph goes under them. */
const ARRANGED = (typeof LOMBARDI_ARRANGED === "object" && LOMBARDI_ARRANGED) || {};
const placedOf = (id) => TRACED[id] || ARRANGED[id];

function tracedFromRows(rows, iri) {
  if (!rows || !rows.length) return null;
  const tr = { w: +rows[0].pw, h: +rows[0].ph, p: {}, l: (TRACED[localName(iri)] || {}).l };
  if (!(tr.w > 0 && tr.h > 0)) return null;
  for (const r of rows) tr.p[localName(r.n)] = [+r.x, +r.y];
  return tr;
}

function placeTraced(nodes, edges, tr) {
  W = tr.w; H = tr.h;
  const byId = new Map(nodes.map((d) => [d.id, d]));
  const loose = [];
  for (const d of nodes) {
    const p = tr.p[localName(d.id)];
    d.lines = tr.l && tr.l[localName(d.id)];      // the lines he wrote the name on
    d.pin = false; d.box = boxOf(d);
    d.loose = !p;
    if (p) { d.x = p[0]; d.y = p[1]; } else loose.push(d);
  }
  /* A few nodes have no mark of their own on the paper (an unlabelled arrow
   * tip, the far end of a note). They go beside whatever they are joined to,
   * and are drawn as the guesses they are. */
  loose.forEach((d, i) => {
    let sx = 0, sy = 0, k = 0;
    for (const e of edges) {
      const o = e.s === d.id ? byId.get(e.o) : e.o === d.id ? byId.get(e.s) : null;
      if (o && !o.loose) { sx += o.x; sy += o.y; k++; }
    }
    const a = i * 2.4;
    if (k) { d.x = sx / k + Math.cos(a) * 52; d.y = sy / k + Math.sin(a) * 52; }
    else { d.x = W - 70 - (i % 8) * 120; d.y = H - 34 - Math.floor(i / 8) * 26; }
    d.x = Math.max(30, Math.min(W - 30, d.x));
    d.y = Math.max(20, Math.min(H - 20, d.y));
  });
  return loose.length;
}

function arrangeNodes() {
  const id = localName(state.work.w);
  const tr = state.places || placedOf(id);
  LS = tr ? 1.25 : 1;
  PAPER = paperOf(state.work);
  state.traced = !!state.places || !!TRACED[id];
  state.arranged = !!tr && !state.traced;
  state.looseCount = 0;
  if (tr) state.looseCount = placeTraced(state.nodes, state.edges, tr);
  else layout(state.nodes, state.edges, state.work.w, aspectFromDims(state.work.dims));
}

/* ---------------------------------------------------------------- drawing */

/* A circular arc from (x1,y1) to (x2,y2) bulging by `bulge` of the chord.
 * This one function is most of the Lombardi look: he never drew a straight
 * line between two names. */
function arcPath(x1, y1, x2, y2, bulge, sweep) {
  const d = Math.hypot(x2 - x1, y2 - y1) || 1;
  const h = Math.max(bulge * d, 4);
  const r = (d * d / 4 + h * h) / (2 * h);
  return `M${x1.toFixed(1)} ${y1.toFixed(1)} A${r.toFixed(1)} ${r.toFixed(1)} 0 0 ${sweep} ${x2.toFixed(1)} ${y2.toFixed(1)}`;
}

/* He swung his arcs about the middle of the drawing, so that a whole sheet reads
 * as one turning figure. Each arc lies on the circle through its two names
 * whose centre is nearest that middle, and bows away from it; an arc that runs
 * straight across the middle would need a half-circle, so it is held shallow. */
function middleOf(nodes) {
  const ns = nodes.filter((d) => !d.loose && !d.year);
  if (ns.length < 3) return null;
  return { x: ns.reduce((s, d) => s + d.x, 0) / ns.length, y: ns.reduce((s, d) => s + d.y, 0) / ns.length };
}
function turnOf(a, b, mid) {
  const dx = b.x - a.x, dy = b.y - a.y, d = Math.hypot(dx, dy);
  if (!mid || d < 1) return null;
  const mx = (a.x + b.x) / 2, my = (a.y + b.y) / 2;
  const t = (mid.x - mx) * (-dy / d) + (mid.y - my) * (dx / d);
  const h = Math.hypot(t, d / 2) - Math.abs(t);    // how far the arc bows from its chord
  return { bulge: Math.max(0.05, Math.min(0.24, h / d)), sweep: t > 0 ? 1 : 0 };
}

/* An arc between two NAMES: it starts and stops at the edge of each one (the
 * circle, or the space the lettering takes), never under it, so the arrowhead
 * lands on the rim the way his do. */
function arcBetween(a, b, bulge, sweep) {
  const dx = b.x - a.x, dy = b.y - a.y, d = Math.hypot(dx, dy);
  if (d < 1) return arcPath(a.x, a.y, b.x, b.y, bulge, sweep);   // an arc from a name to itself
  const ux = dx / d, uy = dy / d;
  const reach = (n) => {
    const bx = n.box || { hw: 10, hh: 10 };
    return 1 / Math.sqrt((ux / (bx.hw + 2)) ** 2 + (uy / (bx.hh + 2)) ** 2);
  };
  let ra = reach(a), rb = reach(b);
  if (ra + rb > d * 0.8) { const k = (d * 0.8) / (ra + rb); ra *= k; rb *= k; }
  return arcPath(a.x + ux * ra, a.y + uy * ra, b.x - ux * rb, b.y - uy * rb, bulge, sweep);
}

/* The shape of one arc, kept relative to its two names so it survives a name
 * being dragged: { b } is a CIRCULAR arc bowing b of the chord to the normal
 * (-dy, dx), { u, h } a quadratic BEZIER whose control point sits u along and
 * h out from the middle of the chord. shapeOf() turns one into a path that
 * starts and stops at the rims of the names, and says where its middle is and
 * which way it runs there (for the words written along it). */
function specFromFit(a, b, fit) {
  if (typeof fit === "number") return { b: fit };
  const dx = b.x - a.x, dy = b.y - a.y, d2 = dx * dx + dy * dy || 1;
  const cx = fit[0] - (a.x + b.x) / 2, cy = fit[1] - (a.y + b.y) / 2;
  return { u: (cx * dx + cy * dy) / d2, h: (cx * -dy + cy * dx) / d2 };
}

function shapeOf(a, b, spec) {
  const dx = b.x - a.x, dy = b.y - a.y, d = Math.hypot(dx, dy);
  const f = (v) => v.toFixed(1);
  if (d < 1) return { d: `M${f(a.x)} ${f(a.y)}`, mx: a.x, my: a.y, ang: 0 };
  const ux = dx / d, uy = dy / d, nx = -uy, ny = ux;
  const reach = (n, vx, vy) => {
    const bx = n.box || { hw: 10, hh: 10 };
    return 1 / Math.sqrt((vx / (bx.hw + 2)) ** 2 + (vy / (bx.hh + 2)) ** 2);
  };
  let ra = reach(a, ux, uy), rb = reach(b, ux, uy);
  if (ra + rb > d * 0.8) { const k = (d * 0.8) / (ra + rb); ra *= k; rb *= k; }

  if (spec.b !== undefined) {
    const sag = spec.b * d;
    if (Math.abs(spec.b) < 0.004) {
      return { d: `M${f(a.x + ux * ra)} ${f(a.y + uy * ra)}L${f(b.x - ux * rb)} ${f(b.y - uy * rb)}`,
        mx: (a.x + b.x) / 2, my: (a.y + b.y) / 2, ang: Math.atan2(dy, dx) };
    }
    const r = (d * d / 4 + sag * sag) / (2 * Math.abs(sag)), sg = sag > 0 ? 1 : -1;
    const cx = (a.x + b.x) / 2 - nx * sg * (r - Math.abs(sag));
    const cy = (a.y + b.y) / 2 - ny * sg * (r - Math.abs(sag));
    const a0 = Math.atan2(a.y - cy, a.x - cx);
    const tx = (a.x + b.x) / 2 + nx * sag, ty = (a.y + b.y) / 2 + ny * sag;   // the top of the bow
    let d1 = Math.atan2(ty - cy, tx - cx) - a0;
    while (d1 > Math.PI) d1 -= 2 * Math.PI;
    while (d1 < -Math.PI) d1 += 2 * Math.PI;
    const da = 2 * d1, dir = da > 0 ? 1 : -1;
    const s0 = a0 + dir * Math.min(ra / r, Math.abs(da) * 0.4);
    const s1 = a0 + da - dir * Math.min(rb / r, Math.abs(da) * 0.4);
    const big = Math.abs(s1 - s0) > Math.PI ? 1 : 0;
    return {
      d: `M${f(cx + r * Math.cos(s0))} ${f(cy + r * Math.sin(s0))}A${f(r)} ${f(r)} 0 ${big} ${dir > 0 ? 1 : 0} ` +
         `${f(cx + r * Math.cos(s1))} ${f(cy + r * Math.sin(s1))}`,
      mx: tx, my: ty, ang: Math.atan2(dy, dx),
    };
  }

  // a Bezier: cut it back to the rims by its parameter
  const px = (a.x + b.x) / 2 + dx * spec.u + nx * spec.h * d, py = (a.y + b.y) / 2 + dy * spec.u + ny * spec.h * d;
  const len = (Math.hypot(px - a.x, py - a.y) + Math.hypot(b.x - px, b.y - py) + d) / 2 || 1;
  const t0 = Math.min(0.4, ra / len), t1 = 1 - Math.min(0.4, rb / len);
  const B = (t) => [(1 - t) ** 2 * a.x + 2 * (1 - t) * t * px + t * t * b.x,
                    (1 - t) ** 2 * a.y + 2 * (1 - t) * t * py + t * t * b.y];
  const p0 = B(t0), p2 = B(t1);
  const L = (t) => [(1 - t) * a.x + t * px, (1 - t) * a.y + t * py];
  const M = (t) => [(1 - t) * px + t * b.x, (1 - t) * py + t * b.y];
  const l0 = L(t0), m0 = M(t0);
  const p1 = [(1 - t1) * l0[0] + t1 * m0[0], (1 - t1) * l0[1] + t1 * m0[1]];
  const mid = B(0.5);
  return { d: `M${f(p0[0])} ${f(p0[1])}Q${f(p1[0])} ${f(p1[1])} ${f(p2[0])} ${f(p2[1])}`,
    mx: mid[0], my: mid[1], ang: Math.atan2(dy, dx) };
}

const SVG_NS = "http://www.w3.org/2000/svg";
const mk = (name, attrs) => {
  const el = document.createElementNS(SVG_NS, name);
  for (const k in attrs) if (attrs[k] != null) el.setAttribute(k, attrs[k]);
  return el;
};

const DEFS = `
<defs>
  <!-- paper tooth -->
  <filter id="grain" x="0" y="0" width="100%" height="100%">
    <feTurbulence type="fractalNoise" baseFrequency="0.9" numOctaves="4" seed="7" result="n"/>
    <feColorMatrix in="n" type="saturate" values="0"/>
    <feComponentTransfer><feFuncA type="linear" slope="0.055"/></feComponentTransfer>
  </filter>
  <!-- the wobble of a hand holding a pencil: displace every stroke slightly -->
  <filter id="ink" x="-12%" y="-12%" width="124%" height="124%">
    <feTurbulence type="fractalNoise" baseFrequency="0.017" numOctaves="3" seed="3" result="t"/>
    <feDisplacementMap in="SourceGraphic" in2="t" scale="2.4" xChannelSelector="R" yChannelSelector="G"/>
  </filter>
  <filter id="drop" x="-6%" y="-6%" width="112%" height="112%">
    <feDropShadow dx="0" dy="5" stdDeviation="11" flood-color="#4a3c20" flood-opacity="0.24"/>
  </filter>
  <radialGradient id="vig" cx="50%" cy="46%" r="76%">
    <stop offset="60%" stop-color="#000" stop-opacity="0"/>
    <stop offset="100%" stop-color="#5b4a28" stop-opacity="0.13"/>
  </radialGradient>
  <!-- his arrowheads: small, slender and solid black -->
  <marker id="ah" viewBox="0 0 12 10" refX="11" refY="5" markerWidth="9.5" markerHeight="7"
          orient="auto-start-reverse" markerUnits="userSpaceOnUse">
    <path d="M0.8 1.9 L11.6 5 L0.8 8.1 L3 5 Z" fill="#1d1a16" stroke="#1d1a16" stroke-width="0.4" stroke-linejoin="round"/>
  </marker>
  <marker id="ah-r" viewBox="0 0 12 10" refX="11" refY="5" markerWidth="9.5" markerHeight="7"
          orient="auto-start-reverse" markerUnits="userSpaceOnUse">
    <path d="M0.8 1.9 L11.6 5 L0.8 8.1 L3 5 Z" fill="#a4302a" stroke="#a4302a" stroke-width="0.4" stroke-linejoin="round"/>
  </marker>
  <!-- the double bar he closed a blocked or failed deal with -->
  <marker id="bar" viewBox="0 0 10 10" refX="8.6" refY="5" markerWidth="8" markerHeight="8"
          orient="auto-start-reverse" markerUnits="userSpaceOnUse">
    <path d="M5.4 1.2 L5.4 8.8 M8.2 1.2 L8.2 8.8" fill="none" stroke="#35312b" stroke-width="0.9" stroke-linecap="round"/>
  </marker>
  <!-- a second, finer wobble for the rings and the lettering -->
  <filter id="hand" x="-20%" y="-20%" width="140%" height="140%">
    <feTurbulence type="fractalNoise" baseFrequency="0.045" numOctaves="2" seed="11" result="t"/>
    <feDisplacementMap in="SourceGraphic" in2="t" scale="1.6" xChannelSelector="R" yChannelSelector="G"/>
  </filter>
</defs>`;

const state = {
  works: [], work: null, nodes: [], edges: [], byId: new Map(),
  notation: new Map(),   // arc class IRI → {label, drawn}
  sel: null, view: { x: 0, y: 0, w: W, h: H },
  traced: false,         // this sheet's names sit at their traced positions
  arranged: false,       // …or at a generated arrangement in his style (no photograph)
  looseCount: 0,         // …except this many, which have no mark on the paper
  fitW: W,               // view width that shows the whole sheet
  // arrange / trace mode:
  trace: false, original: null, image: null, bgOpacity: 0.7,
  arcEls: [],            // arc <path> elements, for live redraw while dragging
};

/* The photograph lies under the sheet whenever the names were traced off it, or
 * while someone is tracing. */
const photoOn = () => (state.traced || state.trace) && !state.arranged && !!state.image;

function drawSheet(keepView) {
  const svg = $("sheet");
  svg.innerHTML = DEFS;
  svg.setAttribute("preserveAspectRatio", "xMidYMid meet");
  const flat = state.traced || state.trace;
  svg.classList.toggle("photo", flat);
  svg.style.setProperty("--photo", photoOn() ? state.bgOpacity : 0);

  // A sheet of paper lying on a table (the table is the stage's own colour, so
  // it reaches as far as anyone pans).
  svg.appendChild(mk("rect", { x: 0, y: 0, width: W, height: H, fill: PAPER, filter: "url(#drop)" }));
  // the tooth of the paper, multiplied over the sheet's own colour; the
  // photograph, where there is one, lies on top of it and brings its own
  const pat = mk("pattern", { id: "paperpat", patternUnits: "userSpaceOnUse", width: 360, height: 360 });
  const tile = mk("image", { width: 360, height: 360 });
  tile.setAttribute("href", PAPER_TILE);
  pat.appendChild(tile);
  svg.querySelector("defs").appendChild(pat);
  const tooth = mk("rect", { x: 0, y: 0, width: W, height: H, fill: "url(#paperpat)" });
  tooth.style.mixBlendMode = "multiply";
  svg.appendChild(tooth);
  if (!flat) svg.appendChild(mk("rect", { x: 0, y: 0, width: W, height: H, fill: "url(#vig)" }));

  // Everything drawn in pencil sits in one group, tipped a fraction of a degree
  // the way a sheet lies on a table — but flat over a photograph, so the names
  // stay on the names and screen deltas map cleanly to sheet coordinates.
  const sheet = mk("g", flat ? { id: "pencil" }
                             : { id: "pencil", transform: `rotate(-0.28 ${W / 2} ${H / 2})` });
  svg.appendChild(sheet);

  const gArcs = mk("g", { id: "arcs", filter: "url(#ink)", fill: "none", "stroke-linecap": "round" });
  const gNotes = mk("g", { id: "notes" });      // what he wrote along an arc
  const gNodes = mk("g", {});
  sheet.appendChild(gArcs);
  sheet.appendChild(gNotes);
  sheet.appendChild(gNodes);
  refreshBackground();          // the original photograph, behind the names
  if (keepView) stage.apply(); else stage.fit();

  // ---- the timeline rule, if this drawing has year markers (the photograph
  // carries his own when the sheet is traced)
  const years = state.nodes.filter((d) => d.year);
  if (years.length > 1 && !state.traced) {
    const y = Math.max(...years.map((d) => d.y));
    const x1 = Math.min(...years.map((d) => d.x)), x2 = Math.max(...years.map((d) => d.x));
    gArcs.appendChild(mk("path", {
      d: `M${x1 - 34} ${y} L${x2 + 34} ${y}`,
      stroke: "#2f2a22", "stroke-width": 0.7, "stroke-opacity": 0.36,
    }));
  }

  // ---- arcs: thin pencil lines, each stopping at the rim of the name it reaches
  for (const d of state.nodes) d.box = boxOf(d);
  const rand = rng(state.work.w + "|arcs");
  const mid = middleOf(state.nodes);
  const fitted = state.traced || state.arranged ? (placedOf(localName(state.work.w)) || {}).a : null;
  const taken = new Map();       // how many arcs of each source>target are drawn so far
  state.edges.forEach((e, i) => {
    const a = state.byId.get(e.s), b = state.byId.get(e.o);
    if (!a || !b) return;
    const m = markOf(e.type);
    let sweep = rand() < 0.5 ? 0 : 1;
    let bulge = 0.10 + rand() * 0.13;
    const turn = turnOf(a, b, mid);
    if (turn) { sweep = turn.sweep; bulge = turn.bulge; }
    // his own curve, where it was found on the photograph; else the rule above
    const key = localName(e.s) + ">" + localName(e.o);
    const fits = fitted && fitted[key];
    const nth = taken.get(key) || 0;
    taken.set(key, nth + 1);
    const spec = fits && fits[nth] !== undefined ? specFromFit(a, b, fits[nth])
                                                 : { b: sweep ? -bulge : bulge };
    const shape = shapeOf(a, b, spec);
    const p = mk("path", {
      d: shape.d,
      stroke: m.red ? RED : INK,
      // pencil pressure varies; nothing on his sheets is mechanically uniform
      "stroke-width": ((0.62 + rand() * 0.3) * (LS > 1 ? 1.15 : 1)).toFixed(2),
      "stroke-opacity": (m.red ? 0.82 : 0.7 + rand() * 0.18).toFixed(2),
      "stroke-dasharray": m.dash,
    });
    if (m.tip === "arrow") p.setAttribute("marker-end", m.red ? "url(#ah-r)" : "url(#ah)");
    if (m.tip === "both") { p.setAttribute("marker-end", "url(#ah)"); p.setAttribute("marker-start", "url(#ah)"); }
    if (m.tip === "bar") p.setAttribute("marker-end", "url(#bar)");
    p.dataset.s = e.s; p.dataset.o = e.o;
    p.dataset.spec = JSON.stringify(spec);          // for live redraw while dragging
    // the sum or the word he wrote along the line ("$400 mil trade", "counsel")
    if (e.amount) {
      let deg = shape.ang * 180 / Math.PI;
      if (deg > 90) deg -= 180; else if (deg < -90) deg += 180;
      const note = mk("text", { "text-anchor": "middle", "font-size": (8.4 * LS).toFixed(1),
        "font-family": HAND, fill: m.red ? RED : INK, "fill-opacity": 0.86,
        stroke: PAPER, "stroke-width": 2.6, "paint-order": "stroke", "stroke-linejoin": "round",
        transform: `translate(${shape.mx.toFixed(1)},${shape.my.toFixed(1)}) rotate(${deg.toFixed(1)})`, y: -3 });
      note.textContent = e.amount;
      note.dataset.s = e.s; note.dataset.o = e.o;
      gNotes.appendChild(note);
    }
    p.appendChild(mk("title", {})).textContent = `${a.label} → ${b.label} · ${e.type} (${e.drawn})${e.amount ? " · " + e.amount : ""}`;
    gArcs.appendChild(p);
  });
  state.arcEls = [...gArcs.querySelectorAll("path[data-s]")];

  // ---- names, in his hand: a company inside the circle he drew round it, a
  // person as bare lettering, an outcome as a red note
  const nrand = rng(state.work.w + "|rings");
  for (const d of state.nodes) {
    const bx = d.box;
    const g = mk("g", { class: d.loose ? "node loose" : "node",
      transform: `translate(${d.x.toFixed(1)},${d.y.toFixed(1)})` });
    g.style.cursor = "pointer";
    g.dataset.id = d.id;
    // the place itself stays clickable even where the lettering is faded out in
    // favour of his own
    g.appendChild(mk("circle", { class: "hit", r: Math.max(15, bx.r || Math.min(bx.hw, 26)),
      fill: "#000", "fill-opacity": 0 }));

    if (d.year) {
      // a two-digit year in a small circle, as he ringed them
      g.appendChild(mk("circle", { class: "ring", r: 12.5, fill: PAPER, stroke: INK,
        "stroke-width": 0.8, "stroke-opacity": 0.7, filter: "url(#hand)" }));
      const t = mk("text", { "text-anchor": "middle", y: 3.8, "font-size": 11,
        fill: INK, "fill-opacity": 0.88, "font-family": HAND });
      t.textContent = String(d.year).slice(2);
      g.appendChild(t);
    } else {
      const note = isNote(d);
      if (bx.r) {
        // not a compass circle: a little out of round, and never quite the same twice
        const rx = bx.r * (0.97 + nrand() * 0.08), ry = bx.r * (0.95 + nrand() * 0.07);
        g.appendChild(mk("ellipse", { class: "ring", rx: rx.toFixed(1), ry: ry.toFixed(1),
          transform: `rotate(${(nrand() * 50 - 25).toFixed(0)})`,
          fill: PAPER, stroke: INK, "stroke-width": (0.75 + nrand() * 0.25).toFixed(2),
          "stroke-opacity": 0.78, filter: "url(#hand)" }));
      }
      const lh = bx.fs * 1.08;
      const t = mk("text", {
        "text-anchor": "middle", "font-size": bx.fs.toFixed(1), "font-family": HAND,
        "font-style": note ? "italic" : null,
        fill: note ? RED : INK, "fill-opacity": note ? 0.88 : 0.93,
        // the ink stops where the lettering is — he drew around his own words
        stroke: PAPER, "stroke-width": bx.r ? 0 : 3, "paint-order": "stroke",
        "stroke-linejoin": "round",
      });
      bx.lines.forEach((line, i) => {
        const ts = mk("tspan", { x: 0,
          y: (-(bx.lines.length - 1) / 2 * lh + i * lh + bx.fs * 0.34).toFixed(1) });
        ts.textContent = line;
        t.appendChild(ts);
      });
      g.appendChild(t);
    }
    g.appendChild(mk("title", {})).textContent =
      `${d.label} — ${d.kind}${d.wc > 1 ? ` · appears in ${d.wc} drawings` : ""}` +
      (d.loose ? " · no mark of its own on the sheet, placed beside what it joins" : "");
    if (state.trace) {
      makeNodeDraggable(g, d);          // drag names onto the drawing behind them
    } else {
      g.style.cursor = "pointer";
      g.addEventListener("click", (ev) => { ev.stopPropagation(); selectNode(d.id, g); });
      g.addEventListener("mouseenter", () => highlight(d.id));
      g.addEventListener("mouseleave", () => highlight(state.sel));
    }
    gNodes.appendChild(g);
  }

  // ---- the title block, bottom left, the way he titled a sheet in pencil
  // (a traced sheet keeps the title he wrote on it himself)
  const tb = mk("g", { transform: `translate(34, ${H - 34})`, filter: "url(#ink)" });
  tb.setAttribute("class", "titleblock");
  const tl = wrapName(state.work.title, 46, 3);
  const title = mk("text", { "font-size": 19, fill: INK, "fill-opacity": .84, "font-family": HAND });
  tl.forEach((line, i) => {
    const ts = mk("tspan", { x: 0, y: (i - tl.length + 1) * 22 - 16 });
    ts.textContent = line;
    title.appendChild(ts);
  });
  tb.appendChild(title);
  const sub = mk("text", { y: 2, "font-size": 11.5, fill: INK, "fill-opacity": .55, "font-family": HAND });
  sub.textContent = `after Mark Lombardi · ${state.nodes.length} names, ${state.edges.length} arcs` +
    (state.work.from ? ` · ${state.work.from}–${state.work.to}` : "");
  tb.appendChild(sub);
  sheet.appendChild(tb);

  highlight(null);
}

/* Hovering or selecting a name lifts its own arcs out of the weave. */
function highlight(id) {
  const arcs = $("sheet").querySelectorAll("path[data-s]");
  arcs.forEach((p) => {
    if (!id) { p.style.opacity = ""; return; }
    const on = p.dataset.s === id || p.dataset.o === id;
    p.style.opacity = on ? "1" : "0.17";
    if (on) p.style.strokeWidth = "1.45";
    else p.style.strokeWidth = "";
  });
  $("sheet").classList.toggle("focus", !!id);
  $("sheet").querySelectorAll("g.node").forEach((g) => {
    g.style.opacity = !id ? "" : (g.dataset.id === id ? "1" : "0.42");
    g.classList.toggle("sel", !!id && g.dataset.id === id);
  });
}

/* --------------------------------------------------- arrange / trace mode
 * The names can't be placed where Lombardi placed them — those coordinates were
 * never digitized. So this mode hands the job to a person: it drops the original
 * drawing in behind the names and lets you drag each one onto its counterpart,
 * then download the coordinates you traced. That JSON is exactly the (x,y) layer
 * Tolksdorf's data is missing — feed a folder of them back and the redrawing
 * becomes the real drawing. */

function refreshBackground() {
  const sheet = document.getElementById("pencil");
  if (!sheet) return;
  const old = sheet.querySelector("image.bg");
  if (old) old.remove();
  $("sheet").style.setProperty("--photo", photoOn() ? state.bgOpacity : 0);
  if (!photoOn()) return;
  const img = mk("image", { x: 0, y: 0, width: W, height: H,
    preserveAspectRatio: "none", opacity: state.bgOpacity });
  img.setAttribute("class", "bg");
  img.setAttribute("href", state.image);
  img.setAttributeNS("http://www.w3.org/1999/xlink", "xlink:href", state.image);
  sheet.insertBefore(img, sheet.firstChild);      // behind the arcs and names
}

function redrawIncidentArcs(id) {
  for (const p of state.arcEls) {
    if (p.dataset.s === id || p.dataset.o === id) {
      const a = state.byId.get(p.dataset.s), b = state.byId.get(p.dataset.o);
      if (a && b) p.setAttribute("d", shapeOf(a, b, JSON.parse(p.dataset.spec)).d);
    }
  }
}

function makeNodeDraggable(g, d) {
  g.style.cursor = "move";
  let drag = null;
  g.addEventListener("pointerdown", (e) => {
    e.stopPropagation();
    const rect = $("sheet").getBoundingClientRect();
    drag = { px: e.clientX, py: e.clientY, moved: 0,
             sx: state.view.w / rect.width, sy: state.view.h / rect.height };
    g.parentNode.appendChild(g);          // raise the name being moved…
    g.setPointerCapture(e.pointerId);     // …then capture: re-inserting a node drops its capture
  });
  g.addEventListener("pointermove", (e) => {
    if (!drag) return;
    const mvx = e.clientX - drag.px, mvy = e.clientY - drag.py;
    d.x += mvx * drag.sx; d.y += mvy * drag.sy;
    drag.moved += Math.hypot(mvx, mvy);
    drag.px = e.clientX; drag.py = e.clientY;
    g.setAttribute("transform", `translate(${d.x.toFixed(1)},${d.y.toFixed(1)})`);
    redrawIncidentArcs(d.id);
  });
  const end = () => {
    if (!drag) return;
    if (drag.moved < 4) selectNode(d.id, g);   // a tap inspects; a drag moves
    else savePositions();
    drag = null;
  };
  g.addEventListener("pointerup", end);
  g.addEventListener("pointercancel", end);
}

const posKey = () => "lombardi:pos2:" + (state.work ? localName(state.work.w) : "");

function savePositions() {
  try {
    const pos = {};
    for (const d of state.nodes) pos[d.id] = [Math.round(d.x), Math.round(d.y)];
    localStorage.setItem(posKey(), JSON.stringify({ w: W, h: H, pos }));
  } catch (_) { /* private mode / quota — the download still works */ }
}

function loadPositions() {
  try {
    const raw = localStorage.getItem(posKey());
    if (!raw) return false;
    const s = JSON.parse(raw), m = s.pos || s, sw = s.w || W, sh = s.h || H;
    let any = false;
    for (const d of state.nodes) if (m[d.id]) {
      d.x = m[d.id][0] * (W / sw); d.y = m[d.id][1] * (H / sh); any = true;
    }
    return any;
  } catch (_) { return false; }
}

function downloadPositions() {
  if (!state.work) return;
  const data = {
    dataset: "lombardi", work: state.work.w, networkId: localName(state.work.w),
    title: state.work.title,
    sheet: { width: W, height: H, note: "origin top-left; x in [0,width], y in [0,height]" },
    original: state.original ? {
      moma: state.original.page, image: state.image,
      dimensions: state.original.dims, accession: state.original.accession,
    } : null,
    rights: "Node coordinates only. Any MoMA image referenced is © The Estate of "
      + "Mark Lombardi, linked not redistributed, and not covered by CC BY-NC-SA.",
    tracedIn: "docs/lombardi.html",
    nodes: state.nodes.map((d) => Object.assign(
      { id: d.id, name: d.label, type: d.kind, x: Math.round(d.x), y: Math.round(d.y) },
      d.year ? { year: d.year } : {})),
  };
  const a = document.createElement("a");
  a.href = URL.createObjectURL(new Blob([JSON.stringify(data, null, 2)], { type: "application/json" }));
  a.download = `lombardi-${localName(state.work.w)}-positions.json`;
  document.body.appendChild(a); a.click(); a.remove();
  setTimeout(() => URL.revokeObjectURL(a.href), 1000);
  flash(`downloaded ${state.nodes.length} positions`);
}

function importPositions(file) {
  const reader = new FileReader();
  reader.onload = () => {
    try {
      const data = JSON.parse(reader.result);
      const by = new Map((data.nodes || []).map((n) => [n.id, n]));
      let any = false;
      for (const d of state.nodes) {
        const n = by.get(d.id);
        if (n && isFinite(n.x) && isFinite(n.y)) { d.x = +n.x; d.y = +n.y; any = true; }
      }
      if (!any) return flash("no matching names in that file");
      drawSheet(true); savePositions();
      flash(`loaded ${(data.nodes || []).length} positions`);
    } catch (_) { flash("could not read that JSON"); }
  };
  reader.readAsText(file);
}

function updateArrangeAvailability() {
  const has = !!state.image;
  const bar = $("photobar"); if (bar) bar.hidden = !photoOn();
  const nobg = $("nobg"); if (nobg) nobg.hidden = !(state.trace && !has);
}

function baseNote() {
  const n = `${state.nodes.length} names · ${state.edges.length} arcs`;
  if (state.arranged) {
    return `${n} · arranged in his style, not traced · click any name`;
  }
  if (state.traced) {
    return `${n} · placed as on the original sheet` +
      (state.looseCount ? ` · ${state.looseCount} without a mark of their own` : "") +
      " · click any name";
  }
  return `${n}${state.work && state.work.dims ? " · sheet to scale" : ""} · click any name`;
}

function setArrange(on) {
  state.trace = on;
  $("arrange").classList.toggle("on", on);
  $("arrangebar").hidden = !on;
  hideCard();
  drawSheet(true);
  delete $("note-l").dataset.base;
  $("note-l").textContent = on
    ? "arrange · drag each name onto the drawing behind it, then ↓ JSON"
    : baseNote();
  updateArrangeAvailability();
}

function flash(msg) {
  const el = $("note-l"); const prev = el.dataset.base || el.textContent;
  el.dataset.base = prev; el.textContent = msg;
  clearTimeout(flash._t);
  flash._t = setTimeout(() => { el.textContent = el.dataset.base || ""; }, 2600);
}

/* --------------------------------------------------------------- the card */

function hideCard() {
  state.sel = null;
  $("indexcard").classList.add("gone");
  highlight(null);
}

/* Drop the index card near the name that was clicked, then clamp it onto the
 * stage. Called only when a new name is clicked (anchor given) or the card was
 * closed — a click WITHIN the card leaves it where the reader dragged it. */
function positionCard(anchorEl) {
  const card = $("indexcard");
  const stage = $("stage").getBoundingClientRect();
  const cw = card.offsetWidth || 400, ch = card.offsetHeight || 240;
  let cx, cy;
  if (anchorEl && anchorEl.getBoundingClientRect) {
    const r = anchorEl.getBoundingClientRect();
    const nx = r.left + r.width / 2 - stage.left, ny = r.top + r.height / 2 - stage.top;
    cx = nx + 26;
    if (cx + cw > stage.width - 12) cx = nx - cw - 26;   // flip to the other side
    cy = ny - 46;
  } else {
    cx = stage.width - cw - 26; cy = 58;
  }
  card.style.left = Math.max(12, Math.min(stage.width - cw - 12, cx)) + "px";
  card.style.top = Math.max(12, Math.min(Math.max(12, stage.height - ch - 12), cy)) + "px";
}

/* Make the card draggable by its head, and closable. Bound once per open. */
function bindCardChrome() {
  const card = $("indexcard");
  card.querySelector(".ic-x").onclick = () => hideCard();
  const head = card.querySelector(".ic-head");
  let drag = null;
  head.onpointerdown = (e) => {
    if (e.target.closest(".ic-x")) return;
    drag = { x: e.clientX, y: e.clientY,
             l: parseFloat(card.style.left) || 0, t: parseFloat(card.style.top) || 0 };
    card.classList.add("drag"); head.setPointerCapture(e.pointerId);
  };
  head.onpointermove = (e) => {
    if (!drag) return;
    card.style.left = (drag.l + e.clientX - drag.x) + "px";
    card.style.top = (drag.t + e.clientY - drag.y) + "px";
  };
  const stop = () => { drag = null; card.classList.remove("drag"); };
  head.onpointerup = stop; head.onpointercancel = stop;
}

async function selectNode(id, anchorEl) {
  const d = state.byId.get(id);
  if (!d) return;
  const card = $("indexcard");
  const reposition = anchorEl || card.classList.contains("gone");
  state.sel = id;
  highlight(id);

  /* The top edge of the card: the names this one is reached FROM on the left,
   * the names it reaches TO on the right, so the file can be walked a card at
   * a time along the arcs. Read off the open sheet; nothing is asked for it. */
  const uniq = (ids) => [...new Set(ids)].map((i) => state.byId.get(i)).filter(Boolean)
    .sort((x, y) => x.label.localeCompare(y.label));
  const from = uniq(state.edges.filter((e) => e.o === id && e.s !== id).map((e) => e.s));
  const to = uniq(state.edges.filter((e) => e.s === id && e.o !== id).map((e) => e.o));
  const navSide = (list) => list.slice(0, 2).map((n) =>
    `<a data-go="${esc(n.id)}" title="${esc(n.label)}">${esc(n.label)}</a>`).join(", ") +
    (list.length > 2 ? ` <span class="more" title="${esc(list.slice(2).map((n) => n.label).join(", "))}">+${list.length - 2}</span>` : "");
  // his own file was colour-coded: pink cards for companies, green for people
  card.dataset.kind = isRinged(d) ? "company" : d.kind === "Person" ? "person" : "other";
  card.innerHTML =
    `<button class="ic-x" title="Close (Esc)">×</button>` +
    `<div class="ic-nav"><span class="nv">${from.length ? "← " + navSide(from) : ""}</span>` +
    `<span class="nv r">${to.length ? navSide(to) + " →" : ""}</span></div>` +
    `<div class="ic-head"><p class="nm">${esc(d.label)}</p>` +
    `<div class="kind">${esc(d.kind)}${d.year ? " · " + d.year : ""}</div></div>` +
    `<div id="cardbody"><div class="card-empty" style="padding:8px 0">reading the graph…</div></div>`;
  if (reposition) positionCard(anchorEl);
  card.classList.remove("gone");
  bindCardChrome();
  card.querySelectorAll(".ic-nav [data-go]").forEach((el) =>
    el.addEventListener("click", () => selectNode(el.dataset.go)));

  let out, inc, also;
  try {
    [out, inc, also] = await Promise.all([
      engine.ask(`arcs out of · ${d.label}`, Q.arcsFrom(id)),
      engine.ask(`arcs into · ${d.label}`, Q.arcsTo(id)),
      d.wc > 1 ? engine.ask(`also drawn in · ${d.label}`, Q.alsoIn(id)) : Promise.resolve([]),
    ]);
  } catch (err) {
    $("cardbody").innerHTML = `<div class="card-empty">The card would not come out of the
      graph: ${esc(err.message || err)}</div>`;
    return;
  }
  if (state.sel !== id) return;   // a faster click overtook this one

  const here = (r) => r.w === state.work.w;
  const notate = (t) => state.notation.get(t) || { label: localName(t), drawn: "an arc" };

  const relHtml = (list, arrow) => list.length ? `<ul class="rel">` + list.map((r) => {
    const known = state.byId.has(r.other);
    const n = notate(r.t);
    return `<li>` +
      `<span class="dirmark">${arrow}</span> ` +
      `<span class="${known ? "who" : ""}"${known ? ` data-go="${esc(r.other)}"` : ""}>${esc(r.label)}</span>` +
      (r.amount ? ` <span class="amt">${esc(r.amount)}</span>` : "") +
      `<span class="how">${esc(n.label)} — ${esc(n.drawn)}</span></li>`;
  }).join("") + `</ul>` : "";

  const outHere = out.filter(here), incHere = inc.filter(here);
  const elsewhere = [...out.filter((r) => !here(r)), ...inc.filter((r) => !here(r))];

  $("cardbody").innerHTML = `
    <div class="stat">
      <div><b>${outHere.length}</b><i>reaches out</i></div>
      <div><b>${incHere.length}</b><i>reached by</i></div>
      <div><b>${d.wc}</b><i>drawing${d.wc === 1 ? "" : "s"}</i></div>
    </div>
    ${outHere.length ? `<h2 style="margin:15px 0 2px" class="kind">Reaches out to</h2>${relHtml(outHere, "→")}` : ""}
    ${incHere.length ? `<h2 style="margin:15px 0 2px" class="kind">Reached by</h2>${relHtml(incHere, "←")}` : ""}
    ${!outHere.length && !incHere.length
      ? `<div class="card-empty" style="padding:8px 0">Drawn on this sheet with no arc of its own.</div>` : ""}
    ${elsewhere.length ? `<h2 style="margin:16px 0 2px" class="kind">And on other sheets</h2>
      ${relHtml(elsewhere, "·")}` : ""}
    ${also.length > 1 ? `<h2 style="margin:16px 0 2px" class="kind">Also drawn in</h2>
      <ul class="xref">${also.filter((a) => a.w !== state.work.w)
        .map((a) => `<li data-work="${esc(a.w)}">${esc(a.title)}</li>`).join("")}</ul>
      <div class="foot" style="padding:9px 0 0">Lombardi drew this same actor on
      another sheet, and Tolksdorf gave it the same id — which is what makes the
      51 drawings one graph rather than 51.</div>` : ""}`;

  // clicking a name in the card re-reads that node's card, IN PLACE (no anchor)
  $("cardbody").querySelectorAll("[data-go]").forEach((el) =>
    el.addEventListener("click", () => selectNode(el.dataset.go)));
  $("cardbody").querySelectorAll("[data-work]").forEach((el) =>
    el.addEventListener("click", () => openWork(el.dataset.work, d.id)));
}

/* --------------------------------------------------------- the original
 * A photograph of the actual sheet, pinned beside the redrawing — for the 17
 * works MoMA holds. The image is loaded straight from moma.org and never copied
 * here; the caption carries the credit and the rights line from the graph. */
async function paintOriginal(iri) {
  const box = $("original");
  box.hidden = true;
  box.innerHTML = "";
  state.original = null;
  state.image = null;
  updateArrangeAvailability();
  let rows;
  try {
    rows = await engine.ask("the original object", Q.object(iri));
  } catch (err) { return; }
  if (!rows.length || state.work.w !== iri) return;
  const r = rows[0];
  state.original = r;
  state.image = r.full || r.img;       // 2000px for tracing/zoom; 1024 as fallback
  updateArrangeAvailability();
  const cap = [r.date, r.medium, r.dims].filter(Boolean).join(" · ");
  box.innerHTML =
    `<button class="plate-open" title="See the original, larger">` +
    `<img src="${esc(r.img)}" alt="Photograph of the original drawing, courtesy MoMA"></button>` +
    `<div class="cap"><b>The original sheet</b>${cap ? " — " + esc(cap) : ""}` +
    (r.credit ? `<span class="cr">${esc(r.credit)}</span>` : "") +
    `<span class="cr">MoMA ${esc(r.accession)} · artwork © The Estate of Mark Lombardi, ` +
    `image courtesy MoMA — <a href="${esc(r.page)}" target="_blank" rel="noopener">see it there</a></span></div>`;
  // on a traced sheet the photograph is already under the names: keep the credit,
  // drop the thumbnail that would sit on top of it
  box.classList.toggle("slim", state.traced);
  box.hidden = false;
  // click the plate to study the real arrangement full-size
  box.querySelector(".plate-open").addEventListener("click", () => openLightbox(r));
  // if MoMA ever stops serving it, take the plate away rather than leave a blank frame
  box.querySelector("img").addEventListener("error", () => { box.hidden = true; });
  // the photograph is known now: lay it behind the names
  refreshBackground();
}

/* The photograph, full-size — so the actual arrangement of Lombardi's hand is
 * there to read, even though the redrawing beside it can only echo the topology. */
function openLightbox(r) {
  const lb = $("lightbox");
  const cap = [r.date, r.medium, r.dims].filter(Boolean).join(" · ");
  lb.innerHTML =
    `<img src="${esc(r.full || r.img)}" alt="The original drawing by Mark Lombardi, courtesy MoMA">` +
    `<div class="lb-cap">${esc(cap)} · MoMA ${esc(r.accession)} — artwork © The Estate of ` +
    `Mark Lombardi, image courtesy MoMA · ` +
    `<a href="${esc(r.page)}" target="_blank" rel="noopener">see it at MoMA ↗</a></div>`;
  lb.classList.remove("gone");
  lb.onclick = (e) => { if (!e.target.closest("a")) lb.classList.add("gone"); };
}

/* ------------------------------------------------------------ the legend */

function paintLegend() {
  const present = [...new Set(state.edges.map((e) => e.type))];
  const drawn = new Map(state.edges.map((e) => [e.type, e.drawn]));
  $("legend").innerHTML = present.sort().map((t, i) => {
    const m = markOf(t);
    const stroke = m.red ? RED : INK;
    const head = `<marker id="lah${i}" viewBox="0 0 12 10" refX="11" refY="5" markerWidth="7.5" markerHeight="6.5"
      orient="auto-start-reverse" markerUnits="userSpaceOnUse"><path d="M1.5 1.8 L11 5 L1.5 8.2" fill="none"
      stroke="${stroke}" stroke-width="0.95" stroke-linecap="round" stroke-linejoin="round"/></marker>`;
    const bar = `<marker id="lbar${i}" viewBox="0 0 10 10" refX="8.6" refY="5" markerWidth="8" markerHeight="8"
      orient="auto" markerUnits="userSpaceOnUse"><path d="M5.4 1.2 L5.4 8.8 M8.2 1.2 L8.2 8.8" fill="none"
      stroke="${stroke}" stroke-width="0.9" stroke-linecap="round"/></marker>`;
    const tips = (m.tip === "arrow" || m.tip === "both" ? ` marker-end="url(#lah${i})"` : "") +
      (m.tip === "both" ? ` marker-start="url(#lah${i})"` : "") +
      (m.tip === "bar" ? ` marker-end="url(#lbar${i})"` : "");
    return `<li><svg width="52" height="16" viewBox="0 0 52 16"><defs>${head}${bar}</defs>
        <path d="M3 12 Q26 -1 49 9" fill="none" stroke="${stroke}" stroke-width="0.9" stroke-linecap="round"
          ${m.dash ? `stroke-dasharray="${m.dash}"` : ""}${tips}/>
      </svg><span><b>${esc(t)}</b> — ${esc(drawn.get(t) || "")}</span></li>`;
  }).join("");
}

/* ---------------------------------------------------------- open a drawing */

async function openWork(iri, focusNode) {
  const w = state.works.find((x) => x.w === iri);
  if (!w) return;
  state.work = w;
  state.image = null; state.original = null;
  hideCard();
  showHome(false);
  try { history.replaceState(null, "", "#" + localName(iri)); } catch (_) {}
  $("curtain").classList.remove("gone");
  $("curtain-s").textContent = w.title;
  $("bar").firstElementChild.style.width = "22%";
  [...$("works").children].forEach((li) => li.classList.toggle("on", li.dataset.w === iri));

  const [nodes, arcs, places] = await Promise.all([
    engine.ask(`nodes · ${w.title.slice(0, 34)}`, Q.nodes(iri)),
    engine.ask(`arcs · ${w.title.slice(0, 34)}`, Q.arcs(iri)),
    engine.ask(`places on the sheet · ${w.title.slice(0, 24)}`, Q.places(iri)).catch(() => []),
  ]);
  state.places = tracedFromRows(places, iri);
  state.placesFrom = state.places ? "graph" : (TRACED[localName(iri)] ? "page" : null);
  $("bar").firstElementChild.style.width = "68%";

  state.nodes = nodes.map((r) => ({
    id: r.n, label: r.label, kind: localName(r.type),
    wc: parseInt(r.wc, 10) || 1, year: r.year ? parseInt(r.year, 10) : null,
  }));
  state.nodes.sort(byNodeId);
  sheetKinds(iri, state.nodes);
  state.byId = new Map(state.nodes.map((d) => [d.id, d]));
  state.edges = arcs.map((r) => ({ s: r.s, o: r.o, type: r.type, drawn: r.drawn, amount: r.amount }));

  arrangeNodes();           // his own arrangement when it was traced, else a layout
  loadPositions();          // bring back a saved tracing for this work, if any
  drawSheet();
  paintLegend();
  delete $("note-l").dataset.base;
  $("note-l").textContent = state.trace
    ? "arrange · drag each name onto the drawing behind it, then ↓ JSON" : baseNote();
  paintOriginal(iri);
  $("bar").firstElementChild.style.width = "100%";
  setTimeout(() => $("curtain").classList.add("gone"), 130);
  if (focusNode && state.byId.has(focusNode)) {
    const g = document.querySelector(`#sheet g.node[data-id="${CSS.escape(focusNode)}"]`);
    selectNode(focusNode, g);
  }
}

/* --------------------------------------------------------------- the list */

/* The digitization types a node per drawing; the graph keeps one type per actor,
 * so a company can arrive as a Person because it is one on another sheet. A
 * traced sheet knows what each of its nodes is on that sheet. */
function sheetKinds(iri, nodes) {
  const tr = placedOf(localName(iri));
  if (!tr || !tr.i) return;
  const inst = new Set(tr.i), pers = new Set(tr.n || []);
  for (const d of nodes) {
    const id = localName(d.id);
    if (inst.has(id)) d.kind = "Institution";
    else if (pers.has(id)) d.kind = "Person";
  }
}

const byNodeId = (a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0);
const thumbs = new Map();          // work IRI → { svg, ratio }
const tracedWorks = new Set(Object.keys(TRACED));   // network ids with real positions

/* The proportions a drawing's card takes before its thumbnail exists: the
 * photograph's when the sheet is traced, the catalogued sheet's when MoMA
 * records it, a plain landscape otherwise. */
function ratioOf(w) {
  const t = thumbs.get(w.w);
  if (t) return t.ratio;
  const tr = placedOf(localName(w.w));
  if (tr) return tr.w / tr.h;
  return aspectFromDims(w.dims) || 1 / 0.70;
}

const thumbHtml = (w) => (thumbs.get(w.w) || {}).svg || "";
const metaOf = (w) => `${w.nodes} nodes · ${w.arcs} arcs${w.from ? ` · ${w.from}–${w.to}` : ""}`;

function paintWorks(filter) {
  const f = (filter == null ? $("search").value : filter).trim().toLowerCase();
  const list = state.works.filter((w) => !f || w.title.toLowerCase().includes(f));
  const on = (w) => state.work && w.w === state.work.w;
  $("works").innerHTML = list.map((w) =>
    `<li data-w="${esc(w.w)}"${on(w) ? ' class="on"' : ""}>` +
    `<span class="lth" data-thumb="${esc(w.w)}" style="aspect-ratio:${ratioOf(w).toFixed(3)};background-color:${paperOf(w)}">${thumbHtml(w)}</span>` +
    `<span class="lt">${esc(w.title)}<span class="m">${metaOf(w)}</span></span></li>`
  ).join("") || `<li style="color:#8b8271">nothing matches</li>`;
  [...$("works").children].forEach((li) =>
    li.dataset.w && li.addEventListener("click", () => openWork(li.dataset.w)));

  // the home sheet: every drawing as a card, each in its own proportions
  const cardOf = (w) =>
    `<button class="hcard${on(w) ? " on" : ""}" data-w="${esc(w.w)}" title="${esc(w.title)}">` +
    `<span class="th" data-thumb="${esc(w.w)}" style="aspect-ratio:${ratioOf(w).toFixed(3)};background-color:${paperOf(w)}">${thumbHtml(w)}</span>` +
    `<span class="ht">${esc(w.title)}</span>` +
    `<span class="hm">${metaOf(w)}</span></button>`;
  const his = list.filter((w) => tracedWorks.has(localName(w.w)));
  const arr = list.filter((w) => !tracedWorks.has(localName(w.w)) && ARRANGED[localName(w.w)]);
  const rest = list.filter((w) => !tracedWorks.has(localName(w.w)) && !ARRANGED[localName(w.w)]);
  const file = (title, note, ws) => ws.length
    ? `<h3>${title} <span>${ws.length}</span></h3><p class="fnote">${note}</p>` +
      `<div class="cardrow">${ws.map(cardOf).join("")}</div>` : "";
  $("cards").innerHTML =
    file("As he placed them", "Every name where Lombardi wrote it, over the photograph of the sheet.", his) +
    file("Arranged in his style", "His connections and his notation; the names are placed by rules measured on his traced sheets, not where he put them.", arr) +
    file("Redrawn", "His connections and his notation; the arrangement is the browser's.", rest) ||
    `<p class="hempty">nothing matches</p>`;
  $("cards").querySelectorAll(".hcard").forEach((el) =>
    el.addEventListener("click", () => openWork(el.dataset.w)));
  $("homecount").textContent = list.length === state.works.length
    ? `${state.works.length} drawings` : `${list.length} of ${state.works.length} drawings`;
}

function showHome(on) {
  $("home").classList.toggle("gone", !on);
  if (on) {
    hideCard();
    try { history.replaceState(null, "", location.pathname + location.search); } catch (_) {}
  }
}

/* A drawing small: the same arrangement the sheet opens with (his own where it
 * was traced, the same seeded layout otherwise), as hairlines and dots. */
function thumbOf(w, nodes, edges, tr) {
  const save = [W, H, LS];
  let tw, th;
  try {
    if (tr) { LS = 1.25; placeTraced(nodes, edges, tr); }
    else { LS = 1; layout(nodes, edges, w.w, aspectFromDims(w.dims)); }
    tw = W; th = H;
  } finally { [W, H, LS] = save; }
  const at = new Map(nodes.map((d) => [d.id, d]));
  let arcs = "", dots = "";
  const mid = middleOf(nodes);
  const taken = new Map();
  if (tr && !tr.a) tr = Object.assign({}, tr, { a: (placedOf(localName(w.w)) || {}).a });
  edges.forEach((e, i) => {
    const a = at.get(e.s), b = at.get(e.o);
    if (!a || !b) return;
    const key = localName(e.s) + ">" + localName(e.o);
    const fits = tr && tr.a && tr.a[key], nth = taken.get(key) || 0;
    taken.set(key, nth + 1);
    const turn = turnOf(a, b, mid) || { bulge: 0.14, sweep: i % 2 };
    const spec = fits && fits[nth] !== undefined ? specFromFit(a, b, fits[nth])
                                                 : { b: turn.sweep ? -turn.bulge : turn.bulge };
    arcs += shapeOf({ x: a.x, y: a.y }, { x: b.x, y: b.y }, spec).d;
  });
  for (const d of nodes) dots += `M${d.x.toFixed(0)} ${d.y.toFixed(0)}h0`;
  const u = tw / 300;
  const svg = `<svg viewBox="0 0 ${tw} ${th}" preserveAspectRatio="xMidYMid meet" aria-hidden="true">` +
    `<path d="${arcs}" fill="none" stroke="#35312b" stroke-opacity=".5" stroke-width="${(u * 0.55).toFixed(2)}"/>` +
    `<path d="${dots}" fill="none" stroke="#35312b" stroke-opacity=".85" stroke-linecap="round" stroke-width="${(u * 2.6).toFixed(2)}"/></svg>`;
  return { svg, ratio: tw / th };
}

async function buildThumbs() {
  const [ns, as, ps] = await Promise.all([
    engine.ask("every name on every sheet · for the thumbnails", Q.allNodes),
    engine.ask("every arc on every sheet · for the thumbnails", Q.allArcs),
    engine.ask("every placement · for the thumbnails", Q.allPlaces).catch(() => []),
  ]);
  const nodesOf = new Map(), arcsOf = new Map(), placesOf = new Map();
  for (const r of ns) {
    if (!nodesOf.has(r.w)) nodesOf.set(r.w, new Map());
    const m = nodesOf.get(r.w);
    if (!m.has(r.n)) m.set(r.n, { id: r.n, label: r.label, kind: localName(r.type),
      wc: parseInt(r.wc, 10) || 1, year: r.year ? parseInt(r.year, 10) : null });
  }
  for (const r of as) {
    if (!arcsOf.has(r.w)) arcsOf.set(r.w, []);
    arcsOf.get(r.w).push({ s: r.s, o: r.o });
  }
  for (const r of ps) {
    if (!placesOf.has(r.w)) placesOf.set(r.w, []);
    placesOf.get(r.w).push(r);
    tracedWorks.add(localName(r.w));
  }
  // smallest first, so the home sheet fills in quickly
  const order = [...state.works].sort((a, b) => a.nodes - b.nodes);
  for (const w of order) {
    await new Promise((r) => setTimeout(r, 0));
    const nodes = [...(nodesOf.get(w.w) || new Map()).values()].sort(byNodeId);
    if (!nodes.length) continue;
    sheetKinds(w.w, nodes);
    const tr = tracedFromRows(placesOf.get(w.w), w.w) || placedOf(localName(w.w)) || null;
    try { thumbs.set(w.w, thumbOf(w, nodes, arcsOf.get(w.w) || [], tr)); } catch (_) { continue; }
    const t = thumbs.get(w.w);
    document.querySelectorAll("[data-thumb]").forEach((el) => {
      if (el.dataset.thumb !== w.w) return;
      el.innerHTML = t.svg;
      el.style.aspectRatio = t.ratio.toFixed(3);
    });
  }
}

/* ------------------------------------------------------------- pan & zoom
 * The view is a rectangle of the sheet, in sheet units, that always has the
 * stage's own proportions — so one screen pixel is the same number of sheet
 * units in x and in y, and the point under the cursor is simple arithmetic.
 * (It used to keep the SHEET's proportions and let the browser letterbox it,
 * which put every wheel zoom and every drag off by the width of the bars.) */

const stage = {
  svg: null,
  size() {
    const r = this.svg.getBoundingClientRect();
    return { l: r.left, t: r.top, w: Math.max(r.width, 1), h: Math.max(r.height, 1) };
  },
  apply() {
    const v = state.view;
    this.svg.setAttribute("viewBox", `${v.x.toFixed(2)} ${v.y.toFixed(2)} ${v.w.toFixed(2)} ${v.h.toFixed(2)}`);
    const pct = $("zpct");
    if (pct) pct.textContent = Math.round((state.fitW / v.w) * 100) + "%";
  },
  /* the view width that shows the whole sheet with a little table around it */
  fitWidth() {
    const s = this.size(), m = 1.05;
    return Math.max(W * m, H * m * (s.w / s.h));
  },
  fit() {
    const s = this.size();
    const w = this.fitWidth(), h = w * (s.h / s.w);
    state.fitW = w;
    state.view = { x: (W - w) / 2, y: (H - h) / 2, w, h };
    this.apply();
  },
  /* screen point -> sheet point */
  at(clientX, clientY) {
    const s = this.size(), v = state.view;
    return { x: v.x + ((clientX - s.l) / s.w) * v.w, y: v.y + ((clientY - s.t) / s.h) * v.h };
  },
  /* zoom by f (<1 is in) keeping the sheet point (cx,cy) where it is on screen */
  zoom(f, cx, cy) {
    const s = this.size(), v = state.view;
    if (cx == null) { cx = v.x + v.w / 2; cy = v.y + v.h / 2; }
    // in: until one sheet unit is 8 screen pixels; out: a third of the fitted size
    const w = Math.max(s.w / 8, Math.min(state.fitW * 3, v.w * f));
    const h = w * (s.h / s.w);
    v.x = cx - (cx - v.x) * (w / v.w);
    v.y = cy - (cy - v.y) * (h / v.h);
    v.w = w; v.h = h;
    this.keepInReach();
    this.apply();
  },
  pan(dxSheet, dySheet) {
    state.view.x += dxSheet; state.view.y += dySheet;
    this.keepInReach();
    this.apply();
  },
  /* never let the sheet leave the stage altogether */
  keepInReach() {
    const v = state.view, k = 0.15;
    v.x = Math.max(-v.w * (1 - k), Math.min(W - v.w * k, v.x));
    v.y = Math.max(-v.h * (1 - k), Math.min(H - v.h * k, v.y));
  },
  /* the stage changed size: same centre, same scale, new proportions */
  resized() {
    const s = this.size(), v = state.view;
    const wasFit = Math.abs(v.w - state.fitW) < 0.5;
    if (wasFit || !isFinite(v.w)) return this.fit();
    const cx = v.x + v.w / 2, cy = v.y + v.h / 2;
    const scale = v.w / (this._lastW || s.w);
    state.fitW = this.fitWidth();
    v.w = s.w * scale; v.h = s.h * scale;
    v.x = cx - v.w / 2; v.y = cy - v.h / 2;
    this.apply();
  },
};

function wireStage() {
  const svg = stage.svg = $("sheet");
  $("zin").onclick = () => stage.zoom(1 / 1.4);
  $("zout").onclick = () => stage.zoom(1.4);
  $("zfit").onclick = () => stage.fit();

  // wheel and trackpad: a mouse notch is a quarter step, a pinch (ctrl+wheel)
  // follows the fingers
  svg.addEventListener("wheel", (e) => {
    e.preventDefault();
    let dy = e.deltaY;
    if (e.deltaMode === 1) dy *= 32; else if (e.deltaMode === 2) dy *= 400;
    dy = Math.max(-240, Math.min(240, dy));
    const p = stage.at(e.clientX, e.clientY);
    stage.zoom(Math.exp(dy * (e.ctrlKey ? 0.01 : 0.0022)), p.x, p.y);
  }, { passive: false });

  svg.addEventListener("dblclick", (e) => {
    if (state.trace && e.target.closest("g.node")) return;
    const p = stage.at(e.clientX, e.clientY);
    stage.zoom(e.shiftKey ? 2 : 0.5, p.x, p.y);
  });

  /* One finger or the mouse pans; two fingers pinch. The pointer is only
   * captured once it has really moved, so a plain click still reaches a name. */
  const pts = new Map();
  let pan = null, pinch = null;
  const spread = () => {
    const [a, b] = [...pts.values()];
    return { d: Math.hypot(a.x - b.x, a.y - b.y) || 1, cx: (a.x + b.x) / 2, cy: (a.y + b.y) / 2 };
  };
  svg.addEventListener("pointerdown", (e) => {
    if (e.button > 0) return;
    pts.set(e.pointerId, { x: e.clientX, y: e.clientY });
    if (pts.size === 1) {
      pan = { x: e.clientX, y: e.clientY, moved: false };
      pinch = null;
    } else if (pts.size === 2) {
      pan = null; pinch = spread();
      for (const id of pts.keys()) { try { svg.setPointerCapture(id); } catch (_) {} }
    }
  });
  svg.addEventListener("pointermove", (e) => {
    if (!pts.has(e.pointerId)) return;
    pts.set(e.pointerId, { x: e.clientX, y: e.clientY });
    const s = stage.size(), unit = state.view.w / s.w;
    if (pinch && pts.size === 2) {
      const now = spread();
      const p = stage.at(now.cx, now.cy);
      stage.zoom(pinch.d / now.d, p.x, p.y);
      stage.pan(-(now.cx - pinch.cx) * (state.view.w / s.w), -(now.cy - pinch.cy) * (state.view.w / s.w));
      pinch = now;
      state.justPanned = true;
      return;
    }
    if (!pan) return;
    const dx = e.clientX - pan.x, dy = e.clientY - pan.y;
    if (!pan.moved) {
      if (Math.hypot(dx, dy) < 4) return;
      pan.moved = true; state.justPanned = true;
      svg.classList.add("drag");
      try { svg.setPointerCapture(e.pointerId); } catch (_) {}
    }
    stage.pan(-dx * unit, -dy * unit);
    pan.x = e.clientX; pan.y = e.clientY;
  });
  const stop = (e) => {
    pts.delete(e.pointerId);
    if (pts.size < 2) pinch = null;
    if (pts.size === 0) { pan = null; svg.classList.remove("drag"); }
    // the click that ends a drag is not a click on anything
    setTimeout(() => { state.justPanned = false; }, 0);
  };
  svg.addEventListener("pointerup", stop);
  svg.addEventListener("pointercancel", stop);
  svg.addEventListener("click", (e) => {
    if (state.justPanned) { e.stopPropagation(); return; }
    if (!e.target.closest("g.node")) hideCard();
  }, true);

  // keyboard: + − 0 and the arrows, unless someone is typing
  document.addEventListener("keydown", (e) => {
    if (e.target.closest("input, textarea, select") || e.ctrlKey || e.metaKey || e.altKey) return;
    const step = state.view.w * 0.12;
    if (e.key === "+" || e.key === "=") stage.zoom(1 / 1.4);
    else if (e.key === "-" || e.key === "_") stage.zoom(1.4);
    else if (e.key === "0") stage.fit();
    else if (e.key === "ArrowLeft") stage.pan(-step, 0);
    else if (e.key === "ArrowRight") stage.pan(step, 0);
    else if (e.key === "ArrowUp") stage.pan(0, -step);
    else if (e.key === "ArrowDown") stage.pan(0, step);
    else return;
    e.preventDefault();
  });

  if (typeof ResizeObserver === "function") {
    new ResizeObserver(() => {
      if (!state.work) return;
      stage.resized();
      stage._lastW = stage.size().w;
    }).observe($("stage"));
  }
  stage._lastW = stage.size().w;
}

/* ------------------------------------------------------------------- boot */

(async function main() {
  $("stamp").textContent = BUILD_STAMP;
  wireStage();
  $("search").addEventListener("input", (e) => paintWorks(e.target.value));
  document.addEventListener("keydown", (e) => {
    if (e.key !== "Escape") return;
    const lb = $("lightbox");
    if (!lb.classList.contains("gone")) { lb.classList.add("gone"); return; }
    if (!$("indexcard").classList.contains("gone")) hideCard();
  });

  // arrange / trace toolbar
  $("arrange").onclick = () => setArrange(!state.trace);
  $("homebtn").onclick = () => showHome(true);
  $("hometitle").onclick = () => showHome(true);
  $("opacity").value = Math.round(state.bgOpacity * 100);
  $("opacity").oninput = (e) => {
    state.bgOpacity = e.target.value / 100;
    const img = document.querySelector("#pencil image.bg");
    if (img) img.setAttribute("opacity", state.bgOpacity);
    $("sheet").style.setProperty("--photo", photoOn() ? state.bgOpacity : 0);
  };
  $("dljson").onclick = downloadPositions;
  $("resetpos").onclick = () => {
    try { localStorage.removeItem(posKey()); } catch (_) {}
    arrangeNodes();
    drawSheet(); flash(state.traced ? "back to the traced positions" : state.arranged ? "back to the arrangement" : "layout reset");
  };
  $("ldjson").onchange = (e) => { if (e.target.files[0]) importPositions(e.target.files[0]); e.target.value = ""; };

  try {
    await engine.boot();
    $("bar").firstElementChild.style.width = "12%";
    await engine.open();
    for (const r of await engine.ask("the notation table", Q.notation)) {
      state.notation.set(r.t, { label: r.label, drawn: r.drawn });
    }
    state.works = (await engine.ask("the 51 drawings", Q.works))
      .map((r) => ({ w: r.w, title: r.title, nodes: +r.nodes, arcs: +r.arcs, from: r.from, to: r.to, dims: r.dims }));
    paintWorks("");
    buildThumbs().catch(() => {});
    // open on the home sheet, unless the address names a drawing (#1013)
    const want = (location.hash || "").replace(/^#/, "");
    const named = want && state.works.find((w) => localName(w.w) === want);
    if (named) await openWork(named.w);
    else { showHome(true); $("curtain").classList.add("gone"); }
  } catch (err) {
    $("curtain").innerHTML =
      `<div><div class="t">The sheet stayed blank.</div>
       <div class="s">${esc(err.message || err)}</div></div>`;
  }
})();
