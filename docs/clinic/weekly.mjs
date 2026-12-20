import { events, seedQuads, line } from "./data.mjs";
import { verifiedBuild } from "./graph.mjs";
import { dateLabel } from "./season.mjs";

const weekOf = (event) => Math.floor((event?.day ?? 0) / 7);

// Assign subjects once, including those that later lose their first property.
// Partition the effective graph, never the raw log of inserts.
export async function weeklyFiles({ cursor, changes }, previous = [], extra = []) {
  const owners = new Map(seedQuads.map(([s]) => [s, 0]));
  const last = weekOf(events[cursor - 1]);
  for (let i = 0; i < cursor; i++) {
    const event = events[i];
    for (const [s] of event.added) if (!owners.has(s)) owners.set(s, weekOf(event));
  }
  const parts = Array.from({ length: last + 1 }, () => new Set());
  for (const q of seedQuads) parts[0].add(line(q));
  for (const q of extra) parts[0].add(line(q));
  for (const q of changes.deleted)
    if (!parts[0].delete(line(q))) throw new Error("Weekly deletion does not match the base.");
  for (const q of changes.added) parts[owners.get(q[0]) ?? 0].add(line(q));
  const files = [];
  for (const [index, lines] of parts.entries()) {
    const data = new TextEncoder().encode([...lines].sort().join("\n"));
    const digest = new Uint8Array(await crypto.subtle.digest("SHA-256", data)).join(".");
    const existing = previous[index];
    files.push(
      existing?.digest === digest
        ? existing
        : {
            digest,
            bytes: await verifiedBuild(lines),
            count: lines.size,
          },
    );
  }
  return files;
}

async function archive(key, value) {
  const db = await new Promise((resolve, reject) => {
    const request = indexedDB.open("clover-weekly-files", 1);
    request.onupgradeneeded = () => request.result.createObjectStore("runs");
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error);
  });
  try {
    return await new Promise((resolve, reject) => {
      const tx = db.transaction("runs", value === undefined ? "readonly" : "readwrite");
      const store = tx.objectStore("runs");
      const request =
        value === undefined ? store.get(key) : value === null ? store.delete(key) : store.put(value, key);
      tx.oncomplete = () => resolve(request.result);
      tx.onabort = () => reject(tx.error);
    });
  } finally {
    db.close();
  }
}

export function createWeekly(blobURL) {
  const $ = (id) => document.getElementById(id);
  const list = $("weekFiles"),
    status = $("weekStatus"),
    toggle = $("keepWeeks");
  let key, saved, view;
  function draw(week, historical) {
    const current = view?.week === week ? view.files : null;
    list.replaceChildren();
    if (!current) {
      status.textContent = historical
        ? "Build a temporary set for this point in history."
        : saved
          ? "Saved through event " + saved.cursor + " · Refresh to include the latest changes."
          : "Build files for all elapsed weeks, including the current partial week.";
      return;
    }
    const day = events[week.cursor - 1]?.day ?? 0;
    status.textContent =
      (historical ? "History preview" : current === saved?.files ? "Saved in IndexedDB" : "In memory") +
      " · " +
      current.length +
      " " +
      (current.length === 1 ? "file" : "files") +
      " · " +
      current.reduce((n, f) => n + f.count, 0).toLocaleString() +
      " triples · Event " +
      week.cursor;
    current.forEach(({ count, bytes }, i) => {
      const button = document.createElement("button");
      const name = "clover-week-" + String(i + 1).padStart(2, "0") + ".rete";
      const range = dateLabel(i * 7) + " – " + dateLabel(Math.min(day, i * 7 + 6));
      button.innerHTML =
        "<b>" +
        name +
        "</b><span>" +
        range +
        "</span><small>" +
        count.toLocaleString() +
        " triples · " +
        (bytes.length / 1024).toFixed(1) +
        " KB ↓</small>";
      button.onclick = () => {
        const a = document.createElement("a");
        a.download = name;
        a.href = blobURL(bytes);
        a.click();
        setTimeout(() => URL.revokeObjectURL(a.href), 30000);
      };
      list.append(button);
    });
  }
  async function prepare(week, historical, save = false) {
    const files = view?.week === week ? view.files : await weeklyFiles(week, saved?.files);
    if (save && !historical) {
      const next = { files, cursor: week.cursor };
      try {
        await archive(key, next);
        saved = next;
        $("weeklyWarning").textContent = "";
      } catch (error) {
        toggle.checked = false;
        $("weeklyWarning").textContent =
          "Files are available for download but the weekly archive could not be saved. " + error.message;
      }
    }
    view = { week, files };
    draw(week, historical);
    return files.map((f) => f.bytes);
  }
  async function use(storage, week) {
    key = storage + ":" + week.hash;
    view = saved = null;
    $("weeklyWarning").textContent = "";
    try {
      toggle.checked = localStorage.getItem("clover:weekly:" + key) === "yes";
      saved = await archive(key);
      if (saved?.cursor === week.cursor) {
        const files = await weeklyFiles(week, saved.files);
        if (files.length === saved.files.length && files.every((f, i) => f === saved.files[i]))
          view = { week, files: saved.files };
      }
    } catch (error) {
      toggle.checked = false;
      $("weeklyWarning").textContent = "Weekly storage unavailable · " + error.message;
    }
  }
  toggle.onchange = () => localStorage.setItem("clover:weekly:" + key, toggle.checked ? "yes" : "no");
  async function reset() {
    view = null;
    try {
      await archive(key, null);
      $("weeklyWarning").textContent = "";
    } catch (error) {
      $("weeklyWarning").textContent = "Could not clear the weekly archive. " + error.message;
    }
    saved = null;
  }
  return { use, draw, prepare, reset };
}
