import { createPanes } from "./panes.mjs";
import { setupTour } from "./tour.mjs";
import { home, createRuleBrowser } from "./developer.mjs";
import { shapes, createValidator } from "./limits.mjs";
import { createInspector } from "./inspect.mjs";
import { createWeekly } from "./weekly.mjs";
import { createTimings } from "./timings.mjs";
import { commit, createComparison } from "./policies.mjs";
import { activityClock, scale } from "./recency.mjs";
import { setup, showChoice, showTeam, showHistory, snapshotAt, changesBetween } from "./history.mjs";
import { dateLabel, closure } from "./season.mjs";
import { createFlow } from "./flow.mjs";
import { createWard } from "./inpatients.mjs";
import { createOntology } from "./ontology.mjs";
import { openLocal, open, build } from "./index.js";
import {
  days,
  events,
  visits,
  patients,
  bookings,
  resources,
  seedQuads,
  dayStarts,
  staff,
  line,
  seed,
  config,
  simulation,
  version,
  choose,
  updateOf,
} from "./data.mjs";
import { readWeek, stores, rebuild, delta, benchmark, median } from "./graph.mjs";
import { connectEndpoint } from "./endpoint.mjs";
import { createNetwork } from "./network.mjs";
import { stream, createStreams } from "./streams.mjs";
import { createScenes } from "./scenes.mjs";
import { icon } from "./icons.mjs";

const $ = (id) => document.getElementById(id);
const inside = (id) => $("clinic").contentDocument.getElementById(id);
const all = (selector) => document.querySelectorAll(selector);
const text = (id, value) => {
  $(id).textContent = value;
};
const ms = (value) => value.toFixed(2) + " ms";
const size = (bytes) => (bytes.length / 1024).toFixed(1) + " KB";
const total = seedQuads.length;
const dayOf = (cursor) => events[cursor - 1]?.day ?? 0;
const initial = [
  { title: "clover.rete opened", detail: "Local graph", at: "07:45", kind: "OPEN" },
  {
    title: "Day shift · " + staff[0],
    detail: "Staff, rooms and stock",
    at: "07:30",
    kind: "SHIFT",
    added: resources,
  },
  { title: "25 appointments loaded", detail: "Monday to Sunday", at: "07:15", kind: "SEED", added: bookings },
  { title: "28 patient files loaded", detail: "Patients and clients", at: "07:00", kind: "SEED", added: patients },
];
setup();
const weekly = createWeekly(blobURL);
const trace = createTimings(),
  selectBenchmark = createComparison(task, pause);
$("about").onclick = () => {
  pause();
  $("description").showModal();
};
if (new URLSearchParams(location.search).get("measure") === "1") $("autoBuild").checked = true;
let live, stopJump;
$("stopJump").onclick = () => {
  stopJump = true;
  $("stopJump").disabled = true;
};
if (config) initial[0].at = "07:00";
if (config)
  initial.splice(1, 3, {
    title: "35 patient files loaded",
    at: "07:00",
    kind: "SEED",
    detail: "Patient profiles, staff and opening accounts",
    added: seedQuads,
  });
const simulationPlot = $("databasePlot").cloneNode(true);
simulationPlot.id = "simulationPlot";
simulationPlot.hidden = true;
for (const child of simulationPlot.querySelectorAll("[id]")) child.id = "sim-" + child.id;
$("databasePlot").after(simulationPlot);
const showDetail = createInspector(pause, inspect, trace.sample, () => {
  if ($("databasePlot").hidden)
    network.update(
      week.changes,
      events[week.cursor - 1],
      activityAt(week.cursor),
      $("byAge").getAttribute("aria-pressed") === "true",
    );
  return network;
});
const network = createNetwork(showDetail);
const storyNetwork = createNetwork(showDetail, true);
const flow = createFlow(inspect);
const activityAt = activityClock();
$("ageKey").style.setProperty("--scale", scale);
$("byAge").onclick = () => {
  const enabled = $("byAge").getAttribute("aria-pressed") !== "true";
  $("byAge").setAttribute("aria-pressed", enabled);
  if (week) drawGraphs();
};
function drawGraphs() {
  const enabled = $("byAge").getAttribute("aria-pressed") === "true";
  $("ageKey").hidden = $("unseen").hidden = !enabled;
  $("typeKey").hidden = enabled;
  const activity = activityAt(week.cursor);
  const current = events[week.cursor - 1];
  if (!$("databasePlot").hidden) network.update(week.changes, current, activity, enabled);
  if (!simulationPlot.hidden) storyNetwork.update(week.changes, current, activity, enabled, week.cursor);
  if (!$("roomsPlot").hidden) flow(week.cursor, activity, enabled);
}
if (config) {
  $("daily").hidden = false;
  $("speed").value = "8";
}
const daily = () => $("speed").value === "day";
function playNext() {
  return advance(daily() ? (cursor) => dayStarts[(events[cursor]?.day ?? days.length - 1) + 1] : undefined);
}
for (const b of all("[data-graph]"))
  b.onclick = () => {
    for (const x of all("[data-graph]")) x.setAttribute("aria-pressed", x === b);
    $("databasePlot").hidden = !["database", "both"].includes(b.dataset.graph);
    simulationPlot.hidden = !["simulation", "both"].includes(b.dataset.graph);
    $("roomsPlot").hidden = b.dataset.graph !== "rooms";
    $("plots").dataset.mode = b.dataset.graph;
    if (week) drawGraphs();
  };
const view = new URLSearchParams(location.search).get("graph");

const ontology = createOntology($("ontology"), showDetail, (id) => openPage("shacl", id));
const ruleBrowser = createRuleBrowser((id) => openPage("ontology", id));
$("homeStep").onclick = () => advance();

let base,
  graph,
  storage,
  week,
  selected = 0,
  lastWrite;
if (["both", "rooms", "simulation"].includes(view)) document.querySelector('[data-graph="' + view + '"]').click();
let lastOpen, lastRebuild;
let samples = [];
function resetSamples() {
  samples = [];
  lastRebuild = null;
}
$("autoBuild").onchange = () => {
  resetSamples();
  if (week) timing();
};
let playing = false,
  timer,
  busy = false,
  snapshotURL;
const finished = () => week?.cursor === events.length;
const validateWindow = createValidator();
let validatedFrom = 0,
  validatedEnd = 0,
  validatedVersion;
async function guard(start, limit) {
  if (validatedVersion === version && start >= validatedFrom && limit <= validatedEnd) return;
  const end = Math.min(events.length, Math.max(limit, start + 64));
  await validateWindow({ build, open }, events, start, end, seedQuads);
  validatedFrom = start;
  validatedEnd = end;
  validatedVersion = version;
}
$("checkShapes").onclick = () =>
  task(async () => {
    pause();
    $("checkShapes").disabled = true;
    delete $("shapeReport").dataset.valid;
    text("shapeReport", "Rebuilding the selected snapshot…");
    try {
      const snapshot = await open(await rebuild(base, week));
      const started = performance.now();
      const report = snapshot.shacl(shapes);
      text(
        "shapeReport",
        (report.conforms
          ? "Conforms · " + snapshot.quads.toLocaleString() + " triples"
          : report.results.length + " violation(s) · " + JSON.stringify(report.results[0])) +
          " · SHACL " +
          ms(performance.now() - started),
      );
      $("shapeReport").dataset.valid = String(report.conforms);
    } catch (error) {
      text("shapeReport", error.message);
      $("shapeReport").dataset.valid = "false";
    } finally {
      $("checkShapes").disabled = false;
    }
  });
const activePage = () =>
  ["#files", "#benchmarks", "#ontology", "#home", "#shacl", "#history"].includes(location.hash)
    ? location.hash.slice(1)
    : "week";
for (const el of all("[data-icon]")) el.insertAdjacentHTML("afterbegin", icon(el.dataset.icon));

function controls() {
  const done = finished();
  $("play").innerHTML =
    icon(playing ? "pause" : done ? "reset" : "play") +
    (playing ? "Pause" : done ? "Replay" : week?.cursor ? "Resume" : config ? "Play run" : "Play week");
  $("play").disabled = !graph || (busy && !playing);
  $("step").disabled = !graph || busy || playing || done;
  $("autoBuild").disabled = busy;
  $("tourStart").disabled = busy || !graph;
  for (const day of $("days").children) day.disabled = busy && !playing;
  $("reset").disabled = !graph || busy || !week?.cursor;
  for (const b of all("[data-store]")) {
    b.disabled = busy || !!live;
    b.setAttribute("aria-pressed", b.dataset.store === storage);
  }
  for (const id of ["bench", "delta", "run", "rebuild", "compare", "buildWeeks", "queryWeeks"])
    $(id).disabled = busy || !graph;
  $("checkShapes").disabled = $("inspectPast").disabled = busy || !graph;
  $("homeStep").disabled = $("step").disabled || !!live;
  $("keepWeeks").disabled = busy || !!live || !graph;
  $("historical").hidden = !live;
  if (live) text("historicalAt", "Viewing event " + week.cursor + " of " + live.cursor + " · Read only");
  for (const id of ["team", "period", "live", "settings", "finish", "nextDay"]) $(id).disabled = busy || !graph;
  if (live || done) $("nextDay").disabled = $("finish").disabled = true;
  if (live) for (const id of ["play", "step", "reset"]) $(id).disabled = true;
  text(
    "state",
    live
      ? "History"
      : done && simulation?.failure
        ? "Insolvent"
        : playing
          ? "Live"
          : done
            ? "Complete"
            : week?.cursor
              ? "Paused"
              : graph
                ? "Ready"
                : "Opening",
  );
  $("state").classList.toggle("active", playing || (!!graph && !week?.cursor) || done);
}

function pause() {
  playing = false;
  clearTimeout(timer);
  controls();
}

function report(error) {
  pause();
  text("error", error.message || String(error));
  $("error").hidden = false;
  panes.show("dev");
  $("error").scrollIntoView({ block: "nearest" });
}

// A second tab can replay the same file. Always read its latest cursor before
// applying an event and serialize the read/update pair across clinic tabs.
async function task(action) {
  if (busy) return;
  busy = true;
  $("error").hidden = true;
  controls();
  try {
    if (!isSecureContext || !navigator.locks)
      throw new Error("Open Clover Vet over HTTPS or localhost in a browser with Web Locks.");
    await navigator.locks.request("clover-vet:week", action);
  } catch (error) {
    report(error);
  } finally {
    $("stopJump").hidden = true;
    busy = false;
    controls();
  }
}

let page = -1,
  revision;
function drawDays() {
  const start = Math.floor(selected / 7) * 7;
  if (page === start && revision === version) return;
  if (revision !== version) {
    $("period").replaceChildren();
    for (let i = 0; i < days.length; i += 7)
      $("period").add(
        new Option(
          "W" + (i / 7 + 1) + " · " + dateLabel(i) + " – " + dateLabel(Math.min(i + 6, days.length - 1)),
          i,
        ),
      );
  }
  $("period").value = start;
  page = start;
  revision = version;
  $("days").replaceChildren();
  let peak = 1;
  days.slice(start, start + 7).forEach((day, j) => {
    const i = start + j;
    const binsForDay = Array.from({ length: 12 }, () => []);
    for (let index = dayStarts[i]; index < dayStarts[i + 1]; index++) {
      const e = events[index],
        bin = binsForDay[Math.floor(Number(e.at.slice(0, 2)) / 2)];
      bin.push({ e, index });
      peak = Math.max(peak, bin.length);
    }

    const button = document.createElement("button");
    button.dataset.day = i;
    button.dataset.weekday = i % 7;
    if (config && closure(i)) {
      button.title = closure(i) + " · Emergency and ward only";
      button.classList.add("closed");
      if (closure(i) !== "Sunday") button.classList.add("holiday");
    }
    const bins = binsForDay.map((indexes, hour) => {
      const start = hour * 2;
      indexes.sort((a, b) => stream(a.e).localeCompare(stream(b.e)));
      const label = day + " " + start + ":00–" + (start + 2) + ":00 · " + indexes.length + " events";
      return `<span class="bin" title="${label}">${indexes.map(({ e, index }) => `<i class="${stream(e)}" data-seq="${index}"></i>`).join("")}</span>`;
    });
    button.innerHTML = `<span class="bins">${bins.join("")}</span><small>${day.slice(0, 3)} <em></em></small>`;
    $("days").append(button);
  });

  $("days").style.setProperty("--peak", peak);
}
function timeline(jump = false, reviewIndex) {
  const { cursor } = week;
  const now = dayOf(cursor);
  drawDays();
  text("runDate", config ? dateLabel(now) : "");
  text("time", events[cursor - 1]?.at ?? (config ? "07:00" : "07:45"));
  days.slice(page, page + 7).forEach((day, j) => {
    const i = j + page;
    const length = dayStarts[i + 1] - dayStarts[i];
    const n = Math.min(length, Math.max(0, cursor - dayStarts[i]));
    const button = $("days").children[j];
    button.classList.toggle("selected", i === selected);
    button.setAttribute("aria-pressed", i === selected);
    button.setAttribute(
      "aria-label",
      day + (button.title ? " · " + button.title : "") + ", " + n + " of " + length + " events",
    );
    button.querySelector("em").textContent = n + "/" + length;
    for (const slot of button.querySelectorAll("[data-seq]"))
      slot.classList.toggle("happened", Number(slot.dataset.seq) < cursor);
  });
  inside("jump").innerHTML =
    selected === now
      ? ""
      : selected > now && !live
        ? '<button id="skip">Advance to ' +
          days[selected] +
          " at " +
          events[dayStarts[selected]].at +
          " " +
          icon("step") +
          "</button>"
        : '<button id="back">Back to ' + days[now] + " " + icon("right") + "</button>";
  if (inside("skip")) {
    const destination = selected;
    inside("skip").onclick = () => advance(() => (dayStarts[destination] ?? events.length) + 1);
  }
  if (inside("back"))
    inside("back").onclick = () => {
      selected = now;
      timeline(true);
    };
  inside("date").textContent =
    days[selected] +
    ", " +
    (config
      ? dateLabel(selected) +
        (closure(selected) ? " · " + (closure(selected) === "Sunday" ? "On call" : closure(selected)) : "")
      : "June " + (8 + selected));
  renderStreams(week, selected, jump);
  ward(events[cursor - 1]);
  const travel = scenes.update(
    selected,
    cursor,
    playing ? (daily() ? 32 : Number($("speed").value)) : 1,
    reviewIndex,
  );

  return travel;
}
function inspect(item) {
  if (item)
    showDetail(
      item.title,
      [...new Set([item.reason, item.detail].filter(Boolean))].join(" · "),
      (item.deleted ? updateOf(item) : null) ??
        item.added?.map(line).join("\n") ??
        "Base · " + total + " triples\nContent hash · " + week.hash + "\n" + size(base),
      { event: item },
    );
}
let feedCursor = 0,
  feedVersion;
function activity() {
  const feed = $("feed");
  if (feedVersion !== version || week.cursor < feedCursor) {
    feed.replaceChildren();
    feedVersion = version;
    feedCursor = 0;
  }
  const top = feed.scrollTop;
  const height = top > 2 ? feed.scrollHeight : 0;
  const items = events.slice(feedCursor, week.cursor).reverse();
  const rows = items.map((item, i) => [item, week.cursor - i - 1]);
  if (!feed.children.length) rows.push(...initial.map((item, i) => [item, -1 - i]));
  text("logCount", week.cursor + " / " + events.length);
  if (!rows.length) return;
  for (const row of feed.querySelectorAll(":scope > :nth-child(-n+3)")) {
    row.classList.remove("recent");
    row.removeAttribute("data-item");
    row.removeAttribute("aria-current");
    row.querySelector(".latest-tag")?.remove();
  }
  feed.insertAdjacentHTML(
    "afterbegin",
    rows
      .map(([item, index]) => {
        const date = config ? dateLabel(item.day ?? 0) : days[item.day ?? 0].slice(0, 3);
        return `<button class="event" data-event="${index}" title="${item.detail}">
    <time>${date} ${item.at}</time><b data-kind="${item.kind}">${item.kind}</b>
    <span class="message">${item.title}</span>
    <span class="counts">${item.added ? '<span class="add">+' + item.added.length + "</span>" : ""}
    ${item.deleted?.length ? '<span class="del">−' + item.deleted.length + "</span>" : ""}</span></button>`;
      })
      .join(""),
  );
  feed.firstElementChild.setAttribute("aria-current", "true");
  feed.firstElementChild
    .querySelector(".counts")
    .insertAdjacentHTML("beforebegin", '<span class="latest-tag">Latest</span>');
  for (let i = 0; i < Math.min(3, week.cursor); i++) {
    feed.children[i].classList.add("recent");
    feed.children[i].dataset.item = i;
  }
  feed.scrollTop = top > 2 ? top + feed.scrollHeight - height : 0;
  feedCursor = week.cursor;
  feed.onclick = (e) => {
    const index = Number(e.target.closest("button")?.dataset.event);
    inspect(index < 0 ? initial[-index - 1] : events[index]);
  };
}

function clearFiles() {
  if (snapshotURL) URL.revokeObjectURL(snapshotURL);
  snapshotURL = null;
  $("save").hidden = true;
  $("rebuild").hidden = false;
  text("fileStatus", "");
  clearResults();
}

function timing() {
  text("backend", stores[storage] + (storage === "sqlite-opfs" ? " · OPFS" : ""));
  $("durations").innerHTML = [
    ["Open", lastOpen],
    ["Write", lastWrite],
    ["Query", week.readTime],
    ["Rebuild", lastRebuild],
    ...(samples.length ? [["Median (" + samples.length + ")", median(samples)]] : []),
  ]
    .map(([name, value]) => "<div>" + name + "<strong>" + (value == null ? "—" : ms(value)) + "</strong></div>")
    .join("");
}
function render() {
  const {
    cursor,
    changes: { added, deleted },
  } = week;
  selected = dayOf(cursor);
  const travel = timeline();
  activity();
  drawGraphs();
  renderPage();
  const current = total + added.length - deleted.length;
  const stats = [
    ["Events", cursor + " / " + events.length],
    ["Base", total],
    ["Added", "+" + added.length],
    ["Removed", "−" + deleted.length],
    ["Triples", current],
    [
      "Patients",
      config
        ? 35 + added.filter((q) => q[1] === "<urn:clover:name>").length
        : visits.filter((v) => !v.walkIn || week.statuses.has(v.id)).length,
    ],
  ];
  timing();
  trace.draw(cursor);
  weekly.draw(week, live);
  $("metrics").innerHTML = stats
    .map(([key, value]) => "<div>" + key + "<strong>" + value + "</strong></div>")
    .join("");
  text(
    "persistence",
    live
      ? "Read-only history · Saved run at event " + live.cursor
      : "Saved locally in " +
          stores[storage] +
          (config
            ? ". Full event history · Select a row to inspect its update."
            : ". Each storage option keeps its own week. Select any activity to inspect its triples."),
  );
  clearFiles();
  text(
    "fileSummary",
    stores[storage] +
      " · " +
      dateLabel(selected) +
      " " +
      $("time").textContent +
      " · " +
      cursor +
      " of " +
      events.length +
      " events. Files are built and checked in your browser.",
  );
  text("original", total + " triples in clover.rete before the first check-in.");
  text("diff", added.length + " additions and " + deleted.length + " deletions since opening the base.");
  text("snapshot", "Remove deleted facts and add new ones to build a graph with " + current + " triples.");
  controls();
  return travel;
}

function loading(message) {
  if ($("startup").open) text("startupStatus", message);
}

async function switchStore(next) {
  pause();
  await task(async () => {
    if (!base && config) {
      loading("Building the patient graph…");
      base = await build(seed, "nt");
      const link = document.querySelector('a[href="clover.rete"]');
      link.href = blobURL(base);
      link.download = "clover.rete";
    }
    if (!base) {
      loading("Loading patient records…");
      const response = await fetch("./clover.rete");
      if (!response.ok) throw new Error("Could not open the clinic base file.");
      base = new Uint8Array(await response.arrayBuffer());
    }
    const start = performance.now();
    let candidate;
    loading("Opening " + stores[next] + "…");
    $("notice").hidden = true;
    try {
      candidate = await openLocal(base, { storage: next });
    } catch (error) {
      if (graph) throw new Error("Couldn’t switch to " + stores[next] + ". Try reloading the page. " + error.message);
      if (next !== "sqlite-opfs") throw error;
      next = "indexeddb";
      loading("Opening IndexedDB…");
      candidate = await openLocal(base, { storage: next });
      text("notice", "Saving in IndexedDB. To retry SQLite, reload the page and select SQLite. Your SQLite save is unchanged.");
      $("notice").title = error.message;
      $("notice").hidden = false;
    }
    lastOpen = performance.now() - start;
    let saved;
    try {
      loading("Restoring clinic activity…");
      saved = await readWeek(candidate);
    } catch (error) {
      await candidate.close();
      throw error;
    }
    await graph?.close();
    graph = candidate;
    storage = next;
    week = saved;
    await trace.use(storage, week);
    await weekly.use(storage, week);
    selectBenchmark(storage);
    resetSamples();
    lastWrite = null;
    try {
      localStorage.setItem("clover-store", next);
    } catch {}
    render();
  });
}

$("period").onchange = () => {
  pause();
  selected = Number($("period").value);
  timeline(true);
};
$("team").onclick = () => {
  pause();
  showTeam(week.cursor);
};
$("settings").addEventListener("click", pause);
function renderPage(id) {
  if (!week) return;
  if (activePage() === "home") home(week, stores[storage]);
  if (activePage() === "ontology") ontology(week.changes, id);
  if (activePage() === "shacl") ruleBrowser(week, id);
  if (activePage() !== "history") return;
  showHistory(week.cursor, (live ?? week).cursor, (cursor) => {
    live ??= week;
    week = snapshotAt(cursor, live);
    openPage("week");
    render();
  });
}
$("live").onclick = async () => {
  await task(async () => {
    week = await readWeek(graph);
    live = null;
    await weekly.use(storage, week);
    render();
  });
};
$("finish").onclick = () => {
  pause();
  advance(() => events.length);
};
$("nextDay").onclick = () => {
  pause();
  advance((cursor) => dayStarts[dayOf(cursor) + 1] + 1);
};
async function advance(target, answer) {
  if (live || busy) return;
  let travel = 0,
    pending;
  await task(async () => {
    week = await readWeek(graph);
    const { cursor } = week;
    if (answer) {
      if (cursor !== answer.cursor || week.hash !== answer.hash) {
        pause();
        render();
        return;
      }
      choose(events[cursor].day, answer.index);
    }
    let end = Math.min(events.length, target ? target(cursor) : cursor + 1);
    if (config && !$("autopilot").checked) {
      for (let i = cursor + (answer ? 1 : 0); i < end; i++)
        if (events[i].decision) {
          end = i;
          pending = { cursor: i, playing, hash: week.hash };
          pause();
          break;
        }
    }
    const auto = $("autoBuild").checked;
    let bytes;
    stopJump = false;
    $("stopJump").hidden = end - cursor <= (auto ? 1 : 400);
    $("stopJump").disabled = false;
    const refreshEvery = Math.max(400, Math.ceil((end - cursor) / 6));
    let shown = cursor;
    let triples = total + week.changes.added.length - week.changes.deleted.length;
    for (let i = cursor; i < end; ) {
      const boundary = dayStarts[Math.min(days.length, (Math.floor(events[i].day / 7) + 1) * 7)];
      const limit = Math.min(end, i + (auto ? 1 : 400), $("keepWeeks").checked ? boundary : end);
      if (simulation?.hospital) await guard(i, limit);
      const change = limit === i + 1 ? events[i] : changesBetween(i, limit);
      const result = await commit(graph, base, updateOf(change), auto);
      lastWrite = result.save;
      triples += change.added.length - change.deleted.length;
      trace.add(i + 1, limit, triples, result.save, result.build, result.bytes?.byteLength);
      if (auto) {
        bytes = result.bytes;
        lastRebuild = result.build;
        samples.push(lastRebuild);
      }
      i = limit;
      if ($("keepWeeks").checked && i === boundary) {
        week = await readWeek(graph);
        await weekly.prepare(week, false, true);
      }
      if (stopJump) {
        end = i;
        pending = null;
        pause();
        break;
      }
      if (config && i < end && i - shown >= refreshEvery) {
        week = await readWeek(graph);
        render();
        shown = i;
      }
      if (end > cursor + 1) text("state", i + " / " + end);
    }
    if (week.cursor !== end) week = await readWeek(graph);
    if (week.cursor !== Math.max(end, cursor)) throw new Error("Unexpected saved event count");
    if (finished()) pause();
    travel = render();
    if (bytes) offerSnapshot(bytes, lastRebuild);
  });
  if (pending && $("error").hidden) {
    showChoice(events[pending.cursor], (index) => {
      playing = pending.playing;
      advance(target, { ...pending, index });
    });
  } else if (playing) timer = setTimeout(playNext, daily() ? 800 : (1500 + travel) / Number($("speed").value));
}

async function reset() {
  pause();
  await task(async () => {
    await graph.resetChanges();
    trace.reset();
    await weekly.reset();
    week = await readWeek(graph);
    resetSamples();
    lastWrite = null;
    render();
  });
}

$("play").onclick = async () => {
  if (playing) return pause();
  if (!["week", "ontology", "benchmarks", "home", "shacl"].includes(activePage())) {
    history.replaceState(null, "", "#week");
    navigate(undefined, panes.current);
  }
  if (finished()) await reset();
  if (busy || finished()) return;
  chooseTool(false);
  playing = true;
  await playNext();
};
$("step").onclick = () => advance();
$("reset").onclick = reset;
$("days").onclick = (e) => {
  if (busy) return;
  const day = e.target.closest("button")?.dataset.day;
  if (day == null) return;
  pause();
  selected = Number(day);
  timeline(true);
};
loading("Opening the appointment book…");
if (!inside("streams")) {
  const frame = $("clinic");
  if (frame.contentDocument?.readyState !== "complete" || frame.contentWindow.location.href === "about:blank")
    await new Promise((resolve) => frame.addEventListener("load", resolve, { once: true }));
  if (!inside("streams")) throw new Error("The appointment book could not load. Please try again.");
}
const panes = createPanes($("clinic"));
const renderStreams = createStreams(inside);
const ward = createWard(inside, pause, showDetail);
const scenes = createScenes(inside, pause, inspect, $("showBuilding"));
$("showBuilding").onclick = () => {
  if (panes.compact) {
    panes.show("clinic");
    scenes.setBuilding(true);
    inside("building").focus({ preventScroll: true });
  } else scenes.setBuilding();
  $("clinic").contentWindow.scrollTo(0, 0);
};

inside("streams").onclick = (e) => {
  const row = e.target.closest("button");
  if (!row || busy) return;
  if (row.dataset.index !== undefined) {
    pause();
    const index = Number(row.dataset.index);
    selected = events[index].day;
    timeline(false, index);
    inside("stage").scrollIntoView({ block: "nearest" });
    return;
  }
  const v = visits[row.dataset.visit];
  if (!v) return;
  const history = events
    .slice(0, week.cursor)
    .filter((item) => (config ? (item.patient ?? item.visit?.pet) === v.pet : item.visit === v));
  showDetail(
    v.name + " · " + v.breed,
    v.owner +
      (config ? " · " + v.temperament + " · " + v.age + " months" : "") +
      " · " +
      v.reason +
      " · " +
      v.vet +
      " · " +
      v.room +
      " · " +
      dateLabel(v.day) +
      " " +
      v.time,
    [
      v.walkIn ? "Walk-in" : v.reason === "Emergency" ? "Night emergency" : "Scheduled",
      ...history.map(
        (item) => dateLabel(item.day) + " " + item.at + "  " + item.title + "\n       " + item.detail,
      ),
    ].join("\n"),
  );
};
for (const button of all("[data-store]")) button.onclick = () => switchStore(button.dataset.store);

function clearResults() {
  text("rows", "");
  text("queryInfo", "");
}
function blobURL(bytes) {
  return URL.createObjectURL(new Blob([bytes], { type: "application/octet-stream" }));
}
$("delta").onclick = () =>
  task(async () => {
    const bytes = await delta(week);
    const a = document.createElement("a");
    a.href = blobURL(bytes);
    a.download = "clover-delta.rete";
    a.click();
    setTimeout(() => URL.revokeObjectURL(a.href), 30000);
    text("fileStatus", "Verified clover-delta.rete · " + size(bytes) + " · Includes the base content hash.");
  });
$("rebuild").onclick = () =>
  task(async () => {
    const start = performance.now();
    const bytes = await rebuild(base, week);
    offerSnapshot(bytes, performance.now() - start);
  });
function offerSnapshot(bytes, duration) {
  snapshotURL = blobURL(bytes);
  $("save").href = snapshotURL;
  $("save").hidden = false;
  $("rebuild").hidden = true;
  text("fileStatus", "Rebuilt and verified clover-current.rete · " + size(bytes) + " · " + ms(duration));
}

if (simulation?.hospital)
  for (const [key, label] of [
    ["chain", "Event causes"],
    ["triage", "Queues and workload"],
    ["labs", "Lab results"],
    ...(config.hospital2
      ? []
      : [
          ["samples", "Lab sample timeline"],
          ["purchases", "Medicine purchases"],
          ["dispensed", "Medicine lots used"],
        ]),
    ["bills", "Invoice breakdown"],
    ["inventory", "Expiry and stock"],
    ["claims", "Insurance claims"],
  ])
    $("preset").add(new Option(label + " · snapshot", key));
if (config)
  for (const [key, label] of [
    ["audit", "Event provenance"],
    ["decisions", "Management decisions"],
    ["beds", "Hospital stays"],
    ["bookings", "Booking calls and changes"],
    ["calendar", "Sundays and holidays"],
  ])
    $("preset").add(new Option(label + " · snapshot", key));
$("buildWeeks").onclick = () => task(() => weekly.prepare(week, live, true));
$("queryWeeks").onclick = () => {
  $("preset").value = "weeklyVisits";
  $("preset").onchange();
  $("queryPanel").scrollIntoView({ block: "nearest" });
  $("run").click();
};
const presets = {
  chain: [
    "PREFIX c: <urn:clover:> SELECT ?day ?time ?cause ?effect WHERE { ?e c:day ?day ; c:at ?time ; c:summary ?effect ; c:causedBy ?prior . ?prior c:summary ?cause } ORDER BY DESC(?day) DESC(?time) LIMIT 100",
    "Decisions, delays and downstream events, newest first.",
  ],
  triage: [
    "PREFIX c: <urn:clover:> SELECT ?day ?time ?pet ?triage ?wait ?duration ?vet WHERE { ?v c:day ?day ; c:time ?time ; c:patient ?p ; c:triage ?triage ; c:waitMinutes ?wait ; c:durationMinutes ?duration ; c:vet ?d . ?d c:vetName ?vet . ?p c:name ?pet } ORDER BY DESC(?wait) LIMIT 100",
    "Longest waits, including triage and treatment time in minutes.",
  ],
  samples: [
    "PREFIX c: <urn:clover:> SELECT ?day ?id ?pet ?specimen ?nurse ?collected ?received ?analyzed ?state ?finding WHERE { ?s c:barcode ?id ; c:specimen ?specimen ; c:patient ?p ; c:collectedBy ?n ; c:day ?day ; c:collectedAt ?collected ; c:sampleState ?state . ?p c:name ?pet . ?n c:staffName ?nurse . ?lab c:sample ?s . OPTIONAL { ?s c:receivedAt ?received } OPTIONAL { ?s c:analyzedAt ?analyzed . ?lab c:finding ?finding } } ORDER BY DESC(?day) DESC(?collected) LIMIT 100",
    "Follow a barcode from collection to receipt and analysis. Pending samples have no finding yet.",
  ],
  purchases: [
    'PREFIX c: <urn:clover:> SELECT ?day ?vendor ?product ?units ?price ?total ?state ?lot ?expiry ?remaining WHERE { ?o c:purchaseKind "Medicine" ; c:day ?day ; c:supplier ?s ; c:item ?i ; c:quantity ?units ; c:unitPriceCHF ?price ; c:costCHF ?total ; c:orderState ?state . ?i c:product ?product . ?s c:vendor ?vendor . OPTIONAL { ?o c:lot ?lot . ?lot c:expires ?expiry ; c:remaining ?remaining } } ORDER BY DESC(?day)',
    "Pharmacy orders in CHF. A lot appears when the delivery reaches the clinic.",
  ],
  dispensed: [
    "PREFIX c: <urn:clover:> SELECT ?day ?pet ?medicine ?lot ?expiry ?order WHERE { ?v c:medicineLot ?lot ; c:day ?day ; c:patient ?p ; c:medicine ?sku . ?p c:name ?pet . ?lot c:item ?sku ; c:expires ?expiry . ?sku c:product ?medicine . OPTIONAL { ?order c:lot ?lot ; c:orderState ?state } } ORDER BY DESC(?day) LIMIT 100",
    "Trace a medicine to its batch and purchase. Opening stock has no purchase order.",
  ],
  labs: [
    "PREFIX c: <urn:clover:> SELECT ?patient ?test ?finding ?diagnosis WHERE { ?l c:patient ?p ; c:test ?test ; c:finding ?finding ; c:visit ?v . ?p c:name ?patient . ?v c:diagnosis ?diagnosis } LIMIT 100",
    "Reported lab findings linked to visits.",
  ],
  bills: [
    "PREFIX c: <urn:clover:> SELECT ?invoice ?consult ?lab ?ward ?supplies ?tax ?total ?due WHERE { ?invoice c:consultCHF ?consult ; c:labCHF ?lab ; c:wardCHF ?ward ; c:suppliesCHF ?supplies ; c:taxCHF ?tax ; c:billedCHF ?total ; c:balanceCHF ?due } ORDER BY DESC(?due) LIMIT 100",
    "Itemized charges in CHF. The tax rate is fictional.",
  ],
  inventory: [
    "PREFIX c: <urn:clover:> SELECT ?lot ?name ?expiry ?units WHERE { ?lot c:item ?sku ; c:expires ?expiry ; c:remaining ?units . ?sku c:product ?name } ORDER BY ?expiry",
    "Stock batches and remaining units.",
  ],
  claims: [
    "PREFIX c: <urn:clover:> SELECT ?invoice ?state ?claim ?due WHERE { ?c c:invoice ?invoice ; c:claimState ?state ; c:claimCHF ?claim . ?invoice c:balanceCHF ?due } ORDER BY DESC(?due)",
    "Insurance decisions and current balances in CHF.",
  ],
  weeklyVisits: [
    "PREFIX c: <urn:clover:>\nSELECT ?visit ?day ?time ?status WHERE {\n  ?visit c:day ?day ; c:time ?time ; c:status ?status\n} ORDER BY ?day ?time",
    "Federate current visits across weekly files, including this partial week. Use the snapshot for joins across files.",
  ],
  weeklyCount: [
    "PREFIX c: <urn:clover:>\nSELECT (COUNT(?visit) AS ?visits) WHERE {\n  ?visit c:status ?status\n}",
    "Count all visits across disjoint weekly files. Each visit has one current status.",
  ],
  weeklyInvoices: [
    "PREFIX c: <urn:clover:>\nSELECT ?invoice ?billed ?balance WHERE {\n  ?invoice c:billedCHF ?billed ; c:balanceCHF ?balance\n} ORDER BY ?invoice",
    "Each invoice appears in its original week with the latest balance in CHF. Use a snapshot for joins across weeks.",
  ],
  audit: [
    "PREFIX c: <urn:clover:> SELECT ?day ?at ?actor ?action ?why WHERE { ?a c:actor ?actor ; c:day ?day ; c:at ?at ; c:summary ?action ; c:reason ?why } ORDER BY DESC(?day) DESC(?at) LIMIT 100",
    "The most recent 100 actions with their authors and causes.",
  ],
  decisions: [
    "PREFIX c: <urn:clover:> SELECT ?day ?incident ?action ?cost ?status WHERE { ?d c:day ?day ; c:issue ?incident ; c:action ?action ; c:costCHF ?cost ; c:caseState ?status } ORDER BY ?day",
    "Management decisions and incident outcomes.",
  ],
  bookings: [
    "PREFIX c: <urn:clover:> SELECT ?day ?at ?pet ?call ?current WHERE { ?callId c:booking ?booking ; c:at ?at ; c:day ?day ; c:subject ?call ; c:patient ?p . ?p c:name ?pet . ?booking c:bookingState ?current } ORDER BY ?day ?at",
    "Each call remains in the history. The final column is the latest booking state, including cancellations.",
  ],
  calendar: [
    "PREFIX c: <urn:clover:> SELECT ?day ?reason ?service ?next WHERE { ?d c:day ?day ; c:observance ?reason ; c:service ?service ; c:nextOpen ?next } ORDER BY ?day",
    "Reduced service and the next day for routine bookings.",
  ],
  beds: [
    "PREFIX c: <urn:clover:> SELECT ?pet ?bed ?state ?arrival WHERE { ?a c:patient ?p ; c:bed ?bed ; c:condition ?state ; c:admitted ?arrival . ?p c:name ?pet } ORDER BY DESC(?arrival)",
    "All admissions with the current status of each stay.",
  ],
  names: [
    "SELECT ?name WHERE {\n  ?patient <urn:clover:name> ?name\n} ORDER BY ?name",
    config
      ? "Federate the base and delta to find returning patients and new arrivals."
      : "Federate the base and delta to find every patient. Play until the first walk-in at 12:05 on Monday to see a name from the delta.",
  ],
  removed: [
    "SELECT ?subject ?property ?oldValue WHERE {\n  GRAPH <urn:clover:removed> { ?subject ?property ?oldValue }\n}",
    "Inspect facts removed from the original schedule. These are recorded in a separate named graph in the delta.",
  ],
  personnel: [
    "PREFIX c: <urn:clover:>\nSELECT ?day ?at ?employee ?action ?outcome ?current WHERE {\n ?a c:employee ?s ; c:summary ?action ; c:day ?day ; c:at ?at ; c:outcome ?outcome ; c:work ?file .\n ?file c:workState ?current . ?s c:staffName ?employee\n}",
    "Training, leave, cover and a contested dismissal. Each activity keeps the state at that time and links to the current case.",
  ],
  messages: [
    "PREFIX c: <urn:clover:>\nSELECT ?day ?at ?channel ?direction ?pet ?subject WHERE {\n ?m c:channel ?channel ; c:direction ?direction ; c:subject ?subject ; c:day ?day ; c:at ?at ; c:patient ?p .\n ?p c:name ?pet\n}",
    "Calls and emails with the owner, linked to the pet record.",
  ],
  due: [
    "PREFIX c: <urn:clover:>\nSELECT ?owner ?bill ?due WHERE {\n ?i c:client ?c ; c:billedCHF ?bill ; c:balanceCHF ?due .\n ?c c:clientName ?owner . FILTER (?due > 0)\n}",
    "Unpaid and partially settled bills. The amount due excludes money already received.",
  ],
  issues: [
    "PREFIX c: <urn:clover:>\nSELECT ?device ?opened ?state ?staff WHERE {\n ?i c:equipment ?device ; c:opened ?opened ; c:incidentState ?state ; c:assignedTo ?s .\n ?s c:staffName ?staff\n}",
    "Equipment failures, current status and responsible staff.",
  ],
  ledger: [
    "PREFIX c: <urn:clover:>\nSELECT ?owner ?bill ?due WHERE {\n  ?i c:client ?c ; c:billedCHF ?bill ; c:balanceCHF ?due .\n  ?c c:clientName ?owner\n}",
    "Invoices and open balances in CHF from the rebuilt graph.",
  ],
  pharmacy: [
    "PREFIX c: <urn:clover:>\nSELECT ?product ?stock WHERE {\n  ?item c:product ?product ; c:stock ?stock\n} ORDER BY ?stock",
    "Units on hand after deliveries and treatments.",
  ],
  cases: [
    "PREFIX c: <urn:clover:>\nSELECT ?client ?issue ?state WHERE {\n  ?case c:client ?c ; c:issue ?issue ; c:caseState ?state .\n  ?c c:clientName ?client\n}",
    "Client complaints and their current status.",
  ],
  theatre: [
    'PREFIX c: <urn:clover:>\nSELECT ?room ?vet ?procedure WHERE {\n  ?v c:room ?r ; c:procedure ?procedure ; c:vet ?d .\n  ?r c:roomName ?room . ?d c:vetName ?vet .\n  FILTER (?room IN ("Surgery A", "Surgery B"))\n}',
    "Procedures recorded in the two operating rooms.",
  ],
  current: [
    "SELECT ?day ?time ?name ?status WHERE {\n  ?visit <urn:clover:patient> ?pet ; <urn:clover:status> ?status ;\n         <urn:clover:day> ?day ; <urn:clover:time> ?time .\n  ?pet <urn:clover:name> ?name\n} ORDER BY ?day ?time",
    "Build a fresh snapshot for this query. Federation alone would also return old statuses from the base.",
  ],
};
$("preset").onchange = () => {
  clearResults();
  const [query, explanation] = presets[$("preset").value];
  const split = $("preset").value.startsWith("weekly");
  $("endpoint").hidden = !split && !["names", "removed"].includes($("preset").value);
  showEndpoint();
  $("sparql").value = query;
  text("explain", explanation);
};
$("preset").onchange();
$("sparql").oninput = clearResults;
$("sparql").onkeydown = (e) => {
  if ((e.ctrlKey || e.metaKey) && e.key === "Enter") {
    e.preventDefault();
    $("run").click();
  }
};

function showRows(rows) {
  if (!Array.isArray(rows) || rows.some(Array.isArray)) throw new Error("Use a SELECT query to display rows.");
  if (!rows.length) return text("rows", "No matches at this point in the run.");
  const table = document.createElement("table");
  const columns = [...new Set(rows.flatMap(Object.keys))];
  const heading = table.createTHead().insertRow();
  for (const key of columns) {
    const th = document.createElement("th");
    th.textContent = key;
    heading.append(th);
  }
  const body = table.createTBody();
  for (const row of rows) {
    const tr = body.insertRow();
    for (const key of columns) tr.insertCell().textContent = row[key]?.value ?? "";
  }
  $("rows").replaceChildren(table);
}

$("run").onclick = () =>
  task(async () => {
    clearResults();
    const query = $("sparql").value;
    const split = $("preset").value.startsWith("weekly");
    if (!split && !["names", "removed"].includes($("preset").value)) {
      const start = performance.now();
      const snapshot = await open(await rebuild(base, week));
      const rows = snapshot.query(query);
      if (typeof rows === "boolean") text("queryInfo", String(rows) + " · Rebuilt snapshot");
      else {
        showRows(rows);
        text("queryInfo", rows.length + " rows · Rebuilt snapshot · " + ms(performance.now() - start));
      }
    } else {
      const start = performance.now();
      const { body, counts } = await queryFiles(query, split);
      if (body.results) {
        showRows(body.results.bindings);
        text(
          "queryInfo",
          body.results.bindings.length +
            (body.results.bindings.length === 1 ? " row · " : " rows · ") +
            (split
              ? counts.map((n, i) => "W" + (i + 1) + " " + n).join(" · ")
              : "Base " + counts[0] + " · Delta " + counts[1]) +
            " · " +
            ms(performance.now() - start),
        );
      } else text("queryInfo", String(body.boolean) + " · " + ms(performance.now() - start));
    }
  });

$("bench").onclick = () =>
  task(async () => {
    text("results", "");
    text("benchStatus", "Preparing isolated graphs…");
    const results = await benchmark((msg) => text("benchStatus", msg));
    const usable = Object.keys(results).filter((key) => !results[key].error);
    text("benchStatus", usable.length + " of 2 stores measured · Median of 15 operations per metric");
    for (const [key, title] of [
      ["write", "Update and commit"],
      ["read", "Schedule query"],
      ["build", "Rebuild and verify"],
      ["combined", "Commit + rebuild"],
    ]) {
      if (!usable.length) break;
      const max = Math.max(...usable.flatMap((k) => Object.values(results[k])), 0.01);
      $("results").insertAdjacentHTML(
        "beforeend",
        "<h3>" +
          title +
          "</h3>" +
          usable
            .map(
              (k) =>
                '<div class="bar"><span>' +
                stores[k] +
                '</span><b class="' +
                (k === "indexeddb" ? "idb" : "") +
                '" style="width:' +
                (results[k][key] / max) * 100 +
                '%"></b><span>' +
                ms(results[k][key]) +
                "</span></div>",
            )
            .join(""),
      );
    }
    for (const [key, result] of Object.entries(results)) {
      if (!result.error) continue;
      const p = document.createElement("p");
      p.textContent = stores[key] + " unavailable · " + result.error;
      $("results").append(p);
    }
  });

function showEndpoint(online = !$("api").hidden) {
  const suffix = $("preset").value.startsWith("weekly") ? "?source=weekly" : "";
  text(
    "endpoint",
    online
      ? "GET / POST  ·  ./sparql" + suffix + "  ·  Browser only"
      : "In-page federation · Service worker offline",
  );
  $("api").hidden = !online;
}
const queryFiles = connectEndpoint(() => ({ base, week, weekly: () => weekly.prepare(week, live) }), showEndpoint);

function chooseTool(sparql) {
  if (sparql) pause();
  $("logTab").setAttribute("aria-pressed", !sparql);
  $("queryTab").setAttribute("aria-pressed", sparql);
  $("feed").hidden = sparql;
  $("console").hidden = !sparql;
}
$("logTab").onclick = () => chooseTool(false);
$("queryTab").onclick = () => chooseTool(true);

const motion = matchMedia("(prefers-reduced-motion: reduce)");
const ticker = $("message");
const copy = ticker.firstElementChild.cloneNode(true);
copy.setAttribute("aria-hidden", "true");
ticker.append(copy);
function setMotion(paused) {
  document.querySelector(".banner").classList.toggle("still", paused);
  ticker.style.animationPlayState = paused ? "paused" : "running";
  $("motion").innerHTML = icon(paused ? "play" : "pause");
  $("motion").setAttribute("aria-label", (paused ? "Resume" : "Pause") + " marquee");
}
setMotion(motion.matches);
$("motion").onclick = () => setMotion(ticker.style.animationPlayState !== "paused");
motion.onchange = () => setMotion(motion.matches);

function expand(value) {
  $("workspace").classList.toggle("expanded", value);
  $("expand").setAttribute("aria-pressed", value);
  $("expand").title = value ? "Show developer tools" : "Expand clinic";
  $("expand").setAttribute("aria-label", $("expand").title);
  $("expand").innerHTML = icon(value ? "collapse" : "expand");
}
$("expand").onclick = () => expand(!$("workspace").classList.contains("expanded"));
window.addEventListener("keydown", (e) => {
  if (e.key === "Escape" && !$("tour").open) expand(false);
});

function openPage(page, id) {
  history.pushState(null, "", "#" + page);
  navigate(id);
}
function showSection(page) {
  for (const a of all("nav a")) {
    const id = a.hash.slice(1);
    $(id).hidden = page !== id;
    if ($(id).hidden) a.removeAttribute("aria-current");
    else a.setAttribute("aria-current", "page");
  }
}

function navigate(type, pane = "dev") {
  if (!["benchmarks", "week", "home", "shacl"].includes(activePage())) pause();
  showSection(activePage());
  renderPage(type);
  if (week && activePage() === "benchmarks") trace.draw(week.cursor);
  (activePage() === "files" ? $("fileQueries") : $("console")).append($("queryPanel"));
  document.querySelector(".rail").scrollTop = 0;
  panes.show(pane);
}
$("timingLink").onclick = (event) => {
  event.preventDefault();
  if (location.hash !== "#benchmarks") history.pushState(null, "", "#benchmarks");
  navigate();
  $("growth").scrollIntoView({ block: "start" });
};
window.addEventListener("hashchange", () => navigate());
document.addEventListener("visibilitychange", () => {
  if (document.hidden && !config) pause();
});
navigate(undefined, activePage() === "week" ? "clinic" : "dev");
let preferred = "sqlite-opfs";
try {
  if (localStorage.getItem("clover-store") === "indexeddb") preferred = "indexeddb";
} catch {}
await switchStore(preferred);
if ($("error").hidden) $("startup").close();
const params = new URLSearchParams(location.search);
setupTour({
  panes,
  pause,
  expand,
  activePage,
  showSection,
  firstEvent: events[0],
  welcome:
    graph && !week.cursor && !params.has("play") && !params.has("measure") &&
    ["", "#home", "#week"].includes(location.hash),
});
if (config && graph && !finished() && params.get("play") === "day") {
  $("speed").value = "day";
  $("play").click();
}
