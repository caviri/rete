import { weeklyFiles } from "./weekly.mjs";
import { downloadCSV } from "./timings.mjs";
import { build, open, openLocal } from "./index.js";
import { seed, line, events, dayStarts, days, updateOf } from "./data.mjs";
import { rebuild, stores } from "./graph.mjs";

const policies = [
  ["event", "Each event"],
  ["day", "Day-end"],
  ["week", "Week-end"],
  ["files", "Weekly files"],
];
const $ = (id) => document.getElementById(id);
const now = () => performance.now();
const seconds = (ms) => (ms / 1000).toFixed(3) + " s";
export function atBoundary(policy, event, next) {
  if (!next || policy === "event") return true;
  if (policy === "day") return event.day !== next.day;
  return Math.floor(event.day / 7) !== Math.floor(next.day / 7);
}
export async function commit(graph, base, update, consolidate) {
  const t = now();
  await graph.update(update);
  const written = now();
  const bytes = consolidate ? await rebuild(base, { changes: await graph.changes() }) : null;
  return { bytes, save: written - t, build: bytes ? now() - written : null };
}

// One distinct base hash isolates the trial from the user's saved graph.
// Always validate the last partial interval, even when the run ends early.
export async function comparePolicies(storage, count, progress = () => {}, signal) {
  const marker = ["<urn:benchmark>", "<urn:workload>", '"consolidation"', null];
  const copy = await build(seed + line(marker) + "\n", "nt");
  const workload = events.slice(0, count);
  const updates = workload.map(updateOf);

  const results = [];
  let expected;
  for (const [policy, label] of policies) {
    signal?.throwIfAborted();
    const graph = await openLocal(copy, { storage });
    try {
      await graph.resetChanges();
      await commit(graph, copy, updates[0], true);
      await graph.resetChanges();
      let save = 0,
        build = 0,
        builds = 0,
        last,
        files = [],
        notify = 0;
      const start = now();
      for (let i = 0; i < count; i++) {
        signal?.throwIfAborted();
        const consolidate = atBoundary(policy, workload[i], workload[i + 1]);
        const split = policy === "files";
        const sample = await commit(graph, copy, updates[i], consolidate && !split);
        if (split && consolidate) {
          const started = now();
          files = await weeklyFiles({ cursor: i + 1, changes: await graph.changes() }, files, [marker]);
          sample.bytes = files.map((f) => f.bytes);
          sample.build = now() - started;
        }
        save += sample.save;
        if (sample.bytes) {
          build += sample.build;
          builds++;
          last = split ? sample.bytes : [sample.bytes];
        }
        if (now() - notify > 180 || i === count - 1) {
          progress(label, i + 1, results);
          notify = now();
        }
      }
      const elapsed = now() - start;
      const facts = [];
      for (const bytes of last)
        for await (const quad of (await open(bytes)).dump({ raw: true })) facts.push(line(quad));
      facts.sort();
      if (expected && (expected.length !== facts.length || expected.some((fact, i) => fact !== facts[i])))
        throw new Error("Final snapshots differ across consolidation schedules.");
      expected = facts;
      results.push({
        policy,
        label,
        save,
        build,
        builds,
        total: save + build,
        elapsed,
        size: last.reduce((n, bytes) => n + bytes.length, 0),
        files: last.length,
        triples: facts.length,
      });
    } finally {
      try {
        await graph.resetChanges();
      } finally {
        await graph.close();
      }
    }
  }
  return results;
}
function render(results) {
  if (!results.length) {
    $("exportTrials").hidden = true;
    $("policies").replaceChildren();
    return;
  }
  const peak = Math.max(...results.map((r) => r.total), 0.001);
  $("policies").innerHTML =
    results
      .map(
        (r) =>
          `<div class="costBar"><b>${r.label}</b><div><i style="width:${(100 * r.save) / peak}%"></i><i style="width:${(100 * r.build) / peak}%"></i></div><strong>${seconds(r.total)}</strong></div>`,
      )
      .join("") +
    '<div class="measureScroll"><table><thead><tr><th>Schedule</th><th>Builds</th><th>Save</th><th>Rebuild</th><th>Total</th><th>Elapsed</th><th>Files</th></tr></thead><tbody>' +
    results
      .map(
        (r) =>
          `<tr><td>${r.label}</td><td>${r.builds}</td><td>${seconds(r.save)}</td><td>${seconds(r.build)}</td><td>${seconds(r.total)}</td><td>${seconds(r.elapsed)}</td><td>${r.files}</td></tr>`,
      )
      .join("") +
    "</tbody></table></div>";
}
export function createComparison(task, stop) {
  let controller;
  $("cancelCompare").onclick = () => controller?.abort();
  return function selectStore(store) {
    const scope = $("trialScope");
    scope.replaceChildren();
    for (const [label, n] of [
      ["First day", 1],
      ["First week", 7],
      ...(days.length > 14 ? [["First two weeks", 14]] : []),
      ["Full run", days.length],
    ]) {
      if (scope.querySelector('[value="' + n + '"]')) continue;
      scope.add(new Option(label + " · " + n + "d", n));
    }
    scope.value = "7";
    function clear() {
      render([]);
      const n = Math.min(days.length, Number(scope.value));
      $("trialStatus").textContent =
        stores[store] + " · " + dayStarts[n] + " events × 4 schedules · " + n + " days";
    }
    clear();
    scope.onchange = clear;
    $("compare").onclick = () => {
      stop();
      task(async () => {
        const count = dayStarts[Math.min(days.length, Number(scope.value))];
        controller = new AbortController();
        $("cancelCompare").hidden = false;
        scope.disabled = true;
        render([]);
        const status = $("trialStatus");
        status.textContent = "Warming up " + stores[store] + "…";
        let completed = 0;
        try {
          const results = await comparePolicies(
            store,
            count,
            (label, i, partial) => {
              status.textContent = stores[store] + " · " + label + " · " + i + " / " + count;
              if (partial.length !== completed) {
                render(partial);
                completed = partial.length;
              }
            },
            controller.signal,
          );
          render(results);
          $("exportTrials").hidden = false;
          $("exportTrials").onclick = () => {
            const header =
              "storage,events,schedule,builds,save_ms,rebuild_verify_ms,total_ms,elapsed_ms,final_snapshot_bytes,final_triples,files";
            const data = results.map((r) =>
              [
                store,
                count,
                r.policy,
                r.builds,
                ...[r.save, r.build, r.total, r.elapsed].map((v) => v.toFixed(3)),
                r.size,
                r.triples,
                r.files,
              ].join(","),
            );
            downloadCSV([header, ...data].join("\r\n"), store + "-schedules");
          };
          const best = results.reduce((a, b) => (a.total <= b.total ? a : b));
          status.textContent =
            stores[store] +
            " · " +
            count +
            " events per schedule · Same final graph verified · " +
            best.label +
            " had the lowest total.";
        } catch (e) {
          if (e.name === "AbortError") status.textContent = "Stopped. Only finished trials are shown.";
          else {
            status.textContent = "Comparison failed.";
            throw e;
          }
        } finally {
          controller = null;
          scope.disabled = false;
          $("cancelCompare").hidden = true;
        }
      });
    };
  };
}
