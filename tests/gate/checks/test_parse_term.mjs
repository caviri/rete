// The playground's N-Triples term reader (parseTerm in
// web/playground-src/app.js), run on its own in a VM context. Every result
// cell goes through it.
//
//   node tests/gate/checks/test_parse_term.mjs
//
// It used one regex for a whole literal, which stepped through it one
// character at a time: on a literal of megabytes (bioexplora's photos, stored
// as base64) it overflowed the stack and the table showed nothing. Each case
// below is also run through that regex, so the reader is shown to give the
// same answers on every literal the regex could read.
import { readFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import vm from "node:vm";
import { expect } from "./_expect.mjs";

const root = process.env.RETE_ROOT
  || path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../..");
const source = await readFile(`${root}/web/playground-src/app.js`, "utf8");
const t = expect("test_parse_term");

// Lift functions out by brace matching: app.js is one big IIFE.
const lift = (name) => {
  const start = source.indexOf(`function ${name}(`);
  t.ok(`${name} found`, start >= 0, `${name} is missing from app.js`);
  if (start < 0) return "";
  let depth = 0;
  for (let i = source.indexOf("{", start); i < source.length; i += 1) {
    if (source[i] === "{") depth += 1;
    if (source[i] === "}" && --depth === 0) return source.slice(start, i + 1);
  }
  t.ok(`${name} closed`, false, `${name} has no closing brace`);
  return "";
};
const context = {};
vm.runInNewContext(`${lift("ntUnescape")}\n${lift("literalBodyOk")}\n${lift("parseTerm")}\nthis.parseTerm = parseTerm; this.ntUnescape = ntUnescape;`, context);
const { parseTerm, ntUnescape } = context;

// The regex parseTerm used before, for the answers it gives on short input.
const before = (v) => {
  const s = String(v == null ? "" : v);
  if (s.startsWith("<") && s.endsWith(">")) return { iri: true, value: s.slice(1, -1) };
  const m = /^"((?:[^"\\]|\\.)*)"(?:\^\^<([^>]+)>|@([\w-]+))?$/s.exec(s);
  if (m) return { iri: false, value: ntUnescape(m[1]), datatype: m[2] || null, lang: m[3] || null };
  return { iri: false, value: s, datatype: null };
};
const plain = (o) => JSON.parse(JSON.stringify(o));

const XSD = "http://www.w3.org/2001/XMLSchema#";
const cases = [
  "<http://example.org/a>",
  '"plain"',
  '""',
  '"chat"@fr',
  '"colour"@en-GB',
  `"42"^^<${XSD}integer>`,
  '"say \\"hi\\""',
  '"tab\\there"',
  '"ends in a backslash \\\\"',
  '"\\u00e9t\\u00E9"@fr',
  '"line one\nline two"',
  '"a "quote" inside"',
  '"escaped close\\"',
  '"open only',
  '"x"^^<bad iri',
  '"x"@',
  '"x"extra',
  'not a term',
  "",
  null,
  "_:b0",
  '"\\\\"',
  '"\\\\\\"',
  `"a^^<b>"^^<${XSD}string>`,
];
for (const c of cases) t.deepEqual(`same answer as before for ${JSON.stringify(c)}`, plain(parseTerm(c)), plain(before(c)));

// 16 MB of base64 (a big 3D scan), typed and untyped: read, not a stack
// overflow. The old regex overflows from about 12 MB in Node and earlier in a
// page; `oldOverflows` says whether it does here.
const ABC = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
const big = ABC.repeat((16 * 1024 * 1024) / ABC.length);
let oldOverflows = false;
try { before(`"${big}"^^<${XSD}base64Binary>`); } catch (e) { oldOverflows = /call stack/i.test(String(e)); }
let typed = null, bare = null, error = "";
try {
  typed = parseTerm(`"${big}"^^<${XSD}base64Binary>`);
  bare = parseTerm(`"data:image/jpeg;base64,${big}"`);
} catch (e) { error = String(e); }
t.equal("a 16 MB typed literal reads without an error", error, "");
t.ok("its value and datatype", !!typed && typed.value.length === big.length && typed.datatype === `${XSD}base64Binary`,
  typed ? `${typed.value.length} chars, ${typed.datatype}` : "nothing");
t.ok("a 16 MB plain literal (a data: URI)", !!bare && bare.value.startsWith("data:image/jpeg;base64,ABCD") && bare.datatype === null,
  bare ? bare.value.slice(0, 40) : "nothing");

t.finish({ cases: cases.length + 2, oldOverflows });
