import { events } from "./data.mjs";
import { iso } from "./season.mjs";
import { median, stores } from "./graph.mjs";

const $ = (id) => document.getElementById(id);
const ms = (n) => (n == null ? "—" : n.toFixed(2));
const kb = (n) => (n == null ? "—" : (n / 1024).toFixed(1));
const pageSize = 50;

// Measurements live outside the clinic and are never part of a measured
// transaction, exported RDF, or the isolated 15-operation benchmark.
function openLog() {
  return new Promise((resolve, reject) => {
    const r = indexedDB.open("clover-vet-timings", 1);
    r.onupgradeneeded = () => r.result.createObjectStore("commits", { keyPath: ["run", "end"] });
    r.onsuccess = () => resolve(r.result);
    r.onerror = () => reject(r.error);
  });
}

export function series(rows, key, axis) {
  const points = rows
    .filter((r) => r.start === r.end && r[key] != null && r[axis] != null)
    .map((r) => ({ x: axis === "bytes" ? r.bytes / 1024 : r.triples, y: r[key], event: r.end }))
    .sort((a, b) => a.x - b.x);
  if (!points.length) return { points, groups: [] };
  const low = points[0].x,
    high = points.at(-1).x;
  const bins = Math.min(10, Math.max(1, Math.floor(points.length / 4)));
  const buckets = Array.from({ length: bins }, () => []);
  for (const point of points) {
    const index = Math.min(bins - 1, Math.floor(((point.x - low) / (high - low || 1)) * bins));
    buckets[index].push(point);
  }
  const groups = buckets
    .filter((b) => b.length)
    .map((b) => ({ x: median(b.map((p) => p.x)), y: median(b.map((p) => p.y)), n: b.length }));
  return { points, groups, low, high };
}
function chart(key, label, rows, axis) {
  const { points, groups, low, high } = series(rows, key, axis);
  if (!points.length)
    return (
      '<p class="waiting">' +
      (key === "save" && axis === "triples"
        ? "Play or step to log individual saves."
        : "Enable Rebuild after each event, then play to record verified snapshots.") +
      "</p>"
    );
  const unit = axis === "bytes" ? "KiB" : "triples";
  const fmt = (x) => x.toLocaleString("en-US", { maximumFractionDigits: axis === "bytes" ? 1 : 0 });
  const ymax = Math.max(0.1, ...points.map((p) => p.y));
  const x = (n) => (high === low ? 273 : 52 + (442 * (n - low)) / (high - low));
  const y = (n) => 128 - (109 * n) / ymax;
  const ticks = high > low ? [low, (low + high) / 2, high] : [low];
  const grid = [0, 0.5, 1]
    .map(
      (t) =>
        '<path d="M52 ' +
        y(t * ymax) +
        'h442"/><text x="44" y="' +
        (4 + y(t * ymax)) +
        '" text-anchor="end">' +
        (t * ymax).toFixed(ymax < 10 ? 2 : 1) +
        "</text>",
    )
    .join("");
  const sizes = ticks
    .map(
      (v, i) =>
        '<text x="' +
        x(v) +
        '" y="147" text-anchor="' +
        (ticks.length === 1 || i === 1 ? "middle" : i === 0 ? "start" : "end") +
        '">' +
        fmt(v) +
        "</text>",
    )
    .join("");
  const dots = points.map((p) => "M" + x(p.x).toFixed(1) + " " + y(p.y).toFixed(1) + "h.1").join("");
  const line = groups.map((p) => x(p.x) + "," + y(p.y)).join(" ");
  const markers = groups
    .map(
      (p) =>
        '<circle cx="' +
        x(p.x) +
        '" cy="' +
        y(p.y) +
        '" r="4"><title>' +
        fmt(p.x) +
        " " +
        unit +
        " · median " +
        ms(p.y) +
        " ms · " +
        p.n +
        " samples</title></circle>",
    )
    .join("");
  const trend =
    groups.length >= 2
      ? ms(groups[0].y) + " → " + ms(groups.at(-1).y) + " ms"
      : "Median " + ms(groups[0].y) + " ms";
  return `<figure class="cost ${key}"><figcaption><strong>${label} · ms</strong><span>${trend}</span></figcaption>
 <svg viewBox="0 0 510 155" role="img" aria-label="${label}, ${points.length} observations from ${fmt(low)} to ${fmt(high)} ${unit}. ${trend}"><g>${grid}${sizes}</g><path class="dots" d="${dots}"/><polyline points="${line}"/>${markers}</svg></figure>`;
}

export function createTimings() {
  let storage,
    run,
    db,
    volatile = false,
    rows = [],
    cursor = 0,
    page = 0,
    refresh;
  const visible = () => rows.filter((r) => r.end <= cursor);
  const range = () => IDBKeyRange.bound([run, 0], [run, Number.MAX_SAFE_INTEGER]);
  function fault() {
    volatile = true;
    db?.close();
    db = null;
  }
  async function use(store, week) {
    storage = store;
    run = store + "/" + week.hash;
    page = 0;
    rows = [];
    cursor = week.cursor;
    try {
      db ??= await openLog();
      const history = await new Promise((resolve, reject) => {
        const request = db.transaction("commits").objectStore("commits").getAll(range());
        request.onsuccess = () => resolve(request.result);
        request.onerror = () => reject(request.error);
      });
      rows = history.filter((r) => r.end <= cursor);
      volatile = false;
    } catch {
      fault();
    }
  }
  function write(row) {
    if (!db) return;
    try {
      const tx = db.transaction("commits", "readwrite");
      const store = tx.objectStore("commits");
      tx.onabort = fault;
      if (row) store.put(row);
      else store.delete(range());
    } catch {
      fault();
    }
  }
  function reset() {
    rows = [];
    cursor = 0;
    page = 0;
    write(null);
  }
  function add(start, end, triples, save, build, bytes) {
    const event = events[end - 1];
    const row = {
      run,
      start,
      end,
      triples,
      save,
      build,
      bytes,
      total: build == null ? null : save + build,
      date: iso(event.day),
      time: event.at,
      kind: start === end ? event.kind : "BATCH",
    };
    while (rows.length && rows.at(-1).end >= start) rows.pop();
    rows.push(row);
    write(row);
    cursor = end;
    if (!$("benchmarks").hidden && !refresh) refresh = setTimeout(() => draw(), 400);
  }

  function drawLog() {
    const list = visible();
    page = Math.min(page, Math.max(0, Math.ceil(list.length / pageSize) - 1));
    const end = list.length - page * pageSize;
    const start = Math.max(0, end - pageSize);
    $("newer").disabled = page === 0;
    $("older").disabled = start === 0;
    $("tracePage").textContent = list.length ? start + 1 + "–" + end + " of " + list.length : "No commits";
    $("traceRows").innerHTML = list
      .slice(start, end)
      .reverse()
      .map(
        (r) =>
          `<tr title="${r.date} · ${r.time}"><td>${r.start === r.end ? r.end : r.start + "–" + r.end}</td><td>${r.kind}</td><td>${r.triples}</td><td>${kb(r.bytes)}</td><td>${ms(r.save)}</td><td>${ms(r.build)}</td><td>${ms(r.total)}</td></tr>`,
      )
      .join("");
  }
  function draw(at = cursor) {
    cursor = at;
    clearTimeout(refresh);
    refresh = undefined;
    if ($("benchmarks").hidden) return;
    const list = visible(),
      single = list.filter((r) => r.start === r.end),
      full = single.filter((r) => r.build != null);
    const axis = $("sizeAxis").value;
    $("csv").disabled = !list.length;
    $("traceCount").textContent =
      stores[storage] +
      " · " +
      single.length +
      " single " +
      (single.length === 1 ? "save" : "saves") +
      " · " +
      full.length +
      (full.length === 1 ? " rebuild" : " rebuilds");
    $("traceSummary").innerHTML = [
      ["Latest graph", list.at(-1)?.triples.toLocaleString() ?? "—"],
      ["Latest file", full.length ? kb(full.at(-1).bytes) + " KiB" : "—"],
      ["Median save + build", full.length ? ms(median(full.map((r) => r.total))) + " ms" : "—"],
    ]
      .map(([name, value]) => "<div>" + name + "<strong>" + value + "</strong></div>")
      .join("");
    $("trends").innerHTML = chart("save", "Save", list, axis) + chart("build", "Rebuild & verify", list, axis);
    const batches = list.length - single.length;
    $("traceNote").textContent =
      "Dots show individual commits. Lines connect medians by size. The arrow compares the smallest and largest size groups. " +
      (axis === "bytes" ? "File size includes verified snapshots only. " : "") +
      (batches ? batches + " batch saves appear only in the log and CSV. " : "") +
      (volatile
        ? "Timing storage unavailable. This log lasts until you switch stores or reload."
        : "Saved locally with this run. Reset clears its log.");
    if ($("rawTiming").open) drawLog();
  }
  $("newer").onclick = () => {
    page--;
    drawLog();
  };
  $("older").onclick = () => {
    page++;
    drawLog();
  };
  $("rawTiming").ontoggle = drawLog;
  $("sizeAxis").onchange = () => draw();
  $("csv").onclick = () => {
    const header =
      "storage,base_hash,from_event,to_event,date,time,kind,triples,snapshot_bytes,save_ms,rebuild_verify_ms,combined_ms";
    const csv = [
      header,
      ...visible().map((r) =>
        [
          storage,
          run.slice(storage.length + 1),
          r.start,
          r.end,
          r.date,
          r.time,
          r.kind,
          r.triples,
          r.bytes,
          ...[r.save, r.build, r.total].map((x) => x?.toFixed(3)),
        ].join(","),
      ),
    ].join("\r\n");
    downloadCSV(csv, storage + "-timings");
  };
  return { use, reset, add, draw, sample: (n) => rows.find((r) => r.start === n && r.end === n) };
}
export function downloadCSV(csv, name) {
  const a = document.createElement("a");
  a.href = URL.createObjectURL(new Blob([csv], { type: "text/csv;charset=utf-8" }));
  a.download = "clover-" + name + ".csv";
  a.click();
  setTimeout(() => URL.revokeObjectURL(a.href), 30000);
}
