import { build, open, openLocal } from "./index.js";
import { ns, iri, line, seed, statusQuery, events, restoreChoices, updateOf } from "./data.mjs";

export const stores = { "sqlite-opfs": "SQLite", indexeddb: "IndexedDB" };
export const labels = ["Scheduled", "Checked in", "In consult", "Treated", "Recovery", "Complete"];

export async function readWeek(graph) {
  const start = performance.now();
  const rows = await graph.query(statusQuery);
  const readTime = performance.now() - start;
  const statuses = new Map(rows.map((row) => [row.visit.value.slice(ns.length), row.status.value]));
  const changes = await graph.changes();
  restoreChoices(changes.added);
  const sequence = changes.added.find((q) => q[1] === iri("sequence"));
  const cursor = sequence ? Number(JSON.parse(sequence[2])) : 0;
  if (
    !Number.isInteger(cursor) ||
    rows.some((row) => !labels.includes(row.status.value)) ||
    rows.length !== statuses.size ||
    cursor < 0 ||
    cursor > events.length
  ) {
    throw new Error("Unexpected visit data. Reset this store to start a new week.");
  }
  return { statuses, cursor, readTime, changes, hash: graph.contentHash() };
}

export async function verifiedBuild(lines) {
  const bytes = await build([...lines].join("\n") + "\n", "nq");
  const graph = await open(bytes);
  const remaining = new Set(lines);
  for await (const quad of graph.dump({ raw: true })) {
    if (!remaining.delete(line(quad))) throw new Error("Unexpected fact in generated file");
  }
  if (remaining.size) throw new Error("Missing facts in generated file");
  return bytes;
}

export async function rebuild(base, { changes }) {
  const original = await open(base);
  const lines = new Set();
  for await (const quad of original.dump({ raw: true })) lines.add(line(quad));
  for (const q of changes.deleted) {
    if (!lines.delete(line(q))) throw new Error("Deletion does not match this base");
  }
  for (const q of changes.added) lines.add(line(q));
  return verifiedBuild(lines);
}

export async function delta({ changes, hash }) {
  // The clinic only writes to the default graph. Reserve two named graphs
  // for tombstones and provenance so a plain SELECT sees additions only.
  const lines = new Set(changes.added.map(line));
  for (const [s, p, o] of changes.deleted) lines.add(line([s, p, o, iri("removed")]));
  lines.add(line([iri("delta"), iri("baseHash"), JSON.stringify(hash), iri("meta")]));
  return verifiedBuild(lines);
}

export function median(times) {
  const sorted = [...times].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2;
}
export async function benchmark(progress) {
  // A distinct content hash prevents any benchmark reset touching the live week.
  const copy = await build(seed + '<urn:benchmark> <urn:copy> "Monday" .\n', "nt");
  const results = {};
  for (const [storage, label] of Object.entries(stores)) {
    let g;
    try {
      g = await openLocal(copy, { storage });
      await g.resetChanges();
      await g.update(updateOf(events[0]));
      await g.query(statusQuery);
      await rebuild(copy, { changes: await g.changes() });
      await g.resetChanges();
      const writes = [],
        reads = [],
        builds = [],
        combined = [];
      for (const [i, event] of events.slice(0, 15).entries()) {
        progress(label + " · Visit event " + (i + 1) + " of 15");
        const start = performance.now();
        await g.update(updateOf(event));
        const written = performance.now();
        const rows = await g.query(statusQuery);
        const end = performance.now();
        const expected = event.added.find((q) => q[1] === iri("status"));
        if (expected && !rows.some((r) => r.visit.n3 === expected[0] && r.status.n3 === expected[2])) {
          throw new Error("Visit update was not persisted");
        }
        writes.push(written - start);
        reads.push(end - written);
        const buildStart = performance.now();
        await rebuild(copy, { changes: await g.changes() });
        const elapsed = performance.now() - buildStart;
        builds.push(elapsed);
        combined.push(written - start + elapsed);
      }
      results[storage] = {
        write: median(writes),
        read: median(reads),
        build: median(builds),
        combined: median(combined),
      };
    } catch (error) {
      results[storage] = { error: error.message };
    } finally {
      if (g) {
        try {
          await g.resetChanges();
        } finally {
          await g.close();
        }
      }
    }
  }
  return results;
}
