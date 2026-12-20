import assert from "node:assert/strict";
import { modes, options, iso, closure } from "../../docs/clinic/season.mjs";

const classic = await import("../../docs/clinic/data.mjs?classic");
globalThis.location = { search: "?months=2&mode=normal&seed=42" };
const data = await import("../../docs/clinic/data.mjs");
const { capacity } = await import("../../docs/clinic/limits.mjs");
const { config, events, days, visits, dayStarts, seedQuads, iri, line, choose, restoreChoices, plan } = data;
const { changesBetween, snapshotAt } = await import("../../docs/clinic/history.mjs");
const { catalog, family, local, datatype, descriptions } = await import("../../docs/clinic/vocabulary.mjs");
const { indexFacts } = await import("../../docs/clinic/ontology.mjs");
function checkTerm([s, p, o]) {
  const id = family(s),
    key = local(p);
  const field = catalog.get(id)?.fields.find((f) => f.key === key);
  assert.ok(field && descriptions[key], "Missing ontology term " + s + " " + p);
  assert.equal(datatype(field), o.startsWith("<") ? "IRI" : o.includes("^^") ? "integer" : "string", key);
  if (field.targets.length)
    assert.ok(field.targets.includes(family(o)), "Missing relation " + [s, p, o].join(" "));
}
classic.seedQuads.forEach(checkTerm);
for (const event of classic.events) event.added.forEach(checkTerm);
const { occupants } = await import("../../docs/clinic/pixels.mjs");

const { activityClock, shade } = await import("../../docs/clinic/recency.mjs");
const activity = activityClock();
assert.equal(activity(1).record(iri("audit0")).age, 0);
assert.notEqual(activity(65).record(iri("audit0")).color, shade(0));
assert.equal(activity(0).record(iri("audit0")).age, null);
assert.equal(closure(54), "Swiss National Day");
assert.equal(closure(55), "Sunday");
assert.equal(options("?months=0"), null);
assert.equal(days.length, 61);
const { atBoundary } = await import("../../docs/clinic/policies.mjs");
const { series } = await import("../../docs/clinic/timings.mjs");
for (const [policy, n] of [
  ["event", events.length],
  ["day", 61],
  ["week", 9],
]) {
  const builds = events.filter((event, i) => atBoundary(policy, event, events[i + 1]));
  assert.equal(builds.length, n);
  assert.equal(builds.at(-1), events.at(-1));
}
const trace = [
  { start: 1, end: 1, triples: 9, bytes: 1024, save: 1, build: 12 },
  { start: 2, end: 2, triples: 12, bytes: null, save: 2, build: null },
  { start: 3, end: 12, triples: 40, bytes: null, save: 99, build: null },
];
assert.equal(series(trace, "save", "triples").points.length, 2);
assert.equal(series(trace, "save", "triples").groups[0].y, 1.5);
assert.equal(series(trace, "build", "bytes").groups[0].x, 1);
assert.equal(series(trace, "build", "bytes").points.length, 1);
assert.equal(iso(60), "2026-08-07");
const prefix = events.slice(0, 2).flatMap((e) => e.added.map(line));
const original = events.length;
choose(0, 2);
assert.equal(events[2].title, "Postpone");
assert.deepEqual(
  events.slice(0, 2).flatMap((e) => e.added.map(line)),
  prefix,
);
assert.equal(events.filter((e) => e.day === 0 && e.kind === "DELAY").length, 2);
assert.notEqual(events.length, original);
const stored = changesBetween(0, dayStarts[3]);
restoreChoices([]);
assert.equal(events.length, original);
restoreChoices(stored.added);
assert.equal(events[2].title, "Postpone");
assert.deepEqual(changesBetween(0, dayStarts[3]), stored);

for (const mode of Object.keys(modes)) {
  config.mode = mode;
  plan();
  seedQuads.forEach(checkTerm);
  const facts = new Set(seedQuads.map(line));
  let last = "",
    beds = 0;
  const statuses = new Map();
  let cash = data.simulation.opening,
    outstanding = 0;
  const ledger = new Map([
    [iri("billedCHF"), 1],
    [iri("paidCHF"), -1],
    [iri("writtenOffCHF"), -1],
  ]);
  const limits = new Map([
    [iri("stock"), Infinity],
    [iri("remaining"), Infinity],
    [iri("workMinutes"), capacity.vetMinutes],
  ]);
  const birthdays = new Set(),
    barcodes = new Set(),
    supplies = new Map(),
    pharmacy = new Map();
  for (const [s, p, o] of seedQuads) if (p === iri("item")) supplies.set(s, o);
  for (const [i, event] of events.entries()) {
    const stamp = iso(event.day) + " " + event.at;
    assert.ok(stamp >= last, [mode, last, stamp, event.title].join(" "));
    last = stamp;
    if (closure(event.day)) {
      assert.ok(!["BOOK", "BUY", "CREATE", "UPDATE", "TRAIN"].includes(event.kind));
      if (event.kind === "EXAM") assert.equal(event.visit.reason, "Emergency");
    }
    if (event.kind === "REBOOK" || event.kind === "CANCEL") {
      assert.ok(event.deleted.some((q) => q[1] === iri("time") && q[2] === '"14:00"'));
      const arrived = events.find((e) => e.kind === "UPDATE" && e.booking === event.booking);
      if (event.kind === "CANCEL") assert.equal(arrived, undefined);
      else if (arrived?.day === event.day)
        assert.equal(arrived.visit.time, JSON.parse(event.added.find((q) => q[1] === iri("time"))[2]));
      else assert.ok(events.some((e) => e.day === event.day && e.booking === event.booking && e.kind === "DELAY"));
    }
    assert.ok(event.cause == null || (event.cause >= 0 && event.cause < i));
    assert.ok(event.icu <= capacity.icu && event.waiting <= capacity.queue);
    const active = [...event.inCare].filter(([, room]) => room !== "Night ward").map(([visit]) => visit);
    for (const key of ["doctor", "room", "nurse"])
      assert.equal(new Set(active.map((v) => v[key])).size, active.length);
    if (event.kind === "BIRTHDAY") {
      const key = event.patient + "-" + stamp.slice(0, 4);
      assert.ok(!birthdays.has(key));
      birthdays.add(key);
    }
    cash += event.amount;
    assert.equal(event.cash, cash);
    const patients = occupants(event);
    beds = Math.max(beds, patients.length);
    assert.equal(new Set(patients.map((v) => v.bed)).size, patients.length);
    assert.ok(patients.every((v) => v.bed >= 1 && v.bed <= 4));
    for (const q of event.deleted) assert.ok(facts.delete(line(q)), mode + " missing " + line(q));
    for (const q of event.added) {
      checkTerm(q);
      assert.ok(!facts.has(line(q)), mode + " duplicate " + line(q));
      assert.doesNotMatch(q[0], /\s/);
      facts.add(line(q));
      if (ledger.has(q[1])) outstanding += ledger.get(q[1]) * parseInt(q[2].slice(1), 10);
      if (limits.has(q[1])) {
        const value = parseInt(q[2].slice(1), 10);
        assert.ok(value >= 0 && value <= limits.get(q[1]));
      }
      if (q[1] === iri("status")) statuses.set(q[0], JSON.parse(q[2]));
    }
    const value = (key) => event.added.find((q) => q[1] === iri(key))?.[2];
    const number = (key) => parseInt(value(key)?.slice(1), 10);
    if (event.kind === "SAMPLE") {
      assert.ok(!barcodes.has(value("barcode")));
      barcodes.add(value("barcode"));
      assert.equal(value("sample"), iri("sample" + event.visit.i));
    }
    if (event.kind === "ACCESSION" || event.kind === "RESULT") {
      const before = events[event.cause];
      assert.equal(before.kind, event.kind === "RESULT" ? "ACCESSION" : "SAMPLE");
      assert.equal(before.visit, event.visit);
      assert.ok(event.at > before.at);
    }
    if (value("purchaseKind")) {
      assert.equal(number("unitPriceCHF") * number("quantity"), number("costCHF"));
      pharmacy.set(i, number("quantity"));
    }
    if (event.kind === "BUY") {
      supplies.set(value("lot"), value("item"));
      if (pharmacy.has(event.cause)) {
        assert.equal(number("receivedUnits"), pharmacy.get(event.cause));
        assert.equal(number("remaining"), number("receivedUnits"));
        assert.equal(
          event.amount,
          -parseInt(events[event.cause].added.find((q) => q[1] === iri("costCHF"))[2].slice(1), 10),
        );
      }
    }
    if (value("medicineLot")) assert.equal(supplies.get(value("medicineLot")), value("medicine"));
    assert.equal(event.balance, outstanding);
    if (event.kind === "NIGHT") {
      assert.equal([...statuses.values()].filter((s) => s === "Recovery").length, patients.length);
      assert.equal(dayStarts[event.day + 1], i + 1);
    }
  }
  const replay = snapshotAt(events.length, { hash: "test" });
  assert.equal(replay.statuses.size, visits.length);
  const index = indexFacts(replay.changes);
  assert.equal(index.count("visit"), visits.length);
  assert.equal(index.count("sample"), barcodes.size);
  assert.equal(index.matches({ from: "sample", key: "sampleState", value: "Analyzed" }).length, barcodes.size);
  assert.equal(index.matches({ from: "lab", key: "sample", to: "sample" }).length, barcodes.size);
  if (mode === "normal") assert.ok(barcodes.size > 0 && pharmacy.size > 0);
  assert.equal(index.count("audit"), events.length);
  assert.equal(index.matches({ from: "visit", key: "patient", to: "pet" }).length, visits.length);
  assert.equal(
    index.matches({ from: "visit", key: "status", value: "Complete" }).length,
    [...statuses.values()].filter((status) => status === "Complete").length,
  );
  const result = new Set(seedQuads.map(line));
  for (const q of replay.changes.deleted) assert.ok(result.delete(line(q)));
  for (const q of replay.changes.added) result.add(line(q));
  assert.deepEqual(result, facts);
  if (mode === "nights") assert.equal(beds, 4);
  if (mode === "crisis") assert.ok(days.length < 61);
  console.log(mode, days.length, "days,", events.length, "events,", facts.size, "facts,", beds, "peak beds");
}
config.months = 12;
config.mode = "normal";
plan();
assert.equal(days.length, 365);
assert.equal(iso(days.length - 1), "2027-06-07");
