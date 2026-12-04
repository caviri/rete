// Deterministic synthetic graph for the threads tier: N events and P people.
//   node gen_events.mjs out.nt [events=200000] [people=20000]
// 5 triples an event (type, category, integer value, a person, a label) and 3 a
// person (name, two `knows` edges, which make a graph the property paths can walk),
// so 200,000 events are 1,060,000 triples. The same arguments always write the
// same bytes: a fixture built from it is the same file everywhere.
import fs from "node:fs";

const [out, N = "200000", P = "20000"] = process.argv.slice(2);
if (!out) { console.error("usage: node gen_events.mjs out.nt [events] [people]"); process.exit(2); }
const events = +N, people = +P;
const X = "http://ex/", XSD = "http://www.w3.org/2001/XMLSchema#";
const fd = fs.openSync(out, "w");
let buf = [];
const flush = () => { fs.writeSync(fd, buf.join("")); buf = []; };
for (let j = 0; j < people; j++) {
  buf.push(`<${X}p/${j}> <${X}name> "Person ${j}" .\n`);
  buf.push(`<${X}p/${j}> <${X}knows> <${X}p/${(j + 1) % people}> .\n`);
  buf.push(`<${X}p/${j}> <${X}knows> <${X}p/${(j * 3 + 1) % people}> .\n`);
}
for (let i = 0; i < events; i++) {
  const e = `<${X}e/${i}>`;
  buf.push(`${e} <http://www.w3.org/1999/02/22-rdf-syntax-ns#type> <${X}Event> .\n`);
  buf.push(`${e} <${X}cat> <${X}c/${i % 97}> .\n`);
  buf.push(`${e} <${X}val> "${(i * 7919) % 100003}"^^<${XSD}integer> .\n`);
  buf.push(`${e} <${X}who> <${X}p/${(i * 31) % people}> .\n`);
  buf.push(`${e} <${X}label> "event ${i}" .\n`);
  if (buf.length > 20000) flush();
}
flush();
fs.closeSync(fd);
