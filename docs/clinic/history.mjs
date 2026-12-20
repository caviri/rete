import { config, events, seedQuads, ns, iri, line, simulation } from "./data.mjs";
import { dateLabel, modes, iso } from "./season.mjs";
// Cancel transient facts before writing a fast-forward or displaying a diff.
export function changesBetween(a, b) {
  const added = new Map(),
    deleted = new Map();
  for (let i = a; i < b; i++) {
    const e = events[i];
    for (const q of e.deleted) if (!added.delete(line(q))) deleted.set(line(q), q);
    for (const q of e.added) if (!deleted.delete(line(q))) added.set(line(q), q);
  }
  return { added: [...added.values()], deleted: [...deleted.values()] };
}
export function snapshotAt(cursor, live) {
  const changes = changesBetween(0, cursor),
    statuses = new Map();
  for (const group of [seedQuads, changes.added])
    for (const [s, p, o] of group)
      if (p === iri("status")) statuses.set(s.slice(ns.length + 1, -1), JSON.parse(o));
  return { hash: live.hash, changes, cursor, statuses, readTime: null };
}
const $ = (id) => document.getElementById(id);
export function setup() {
  for (const btn of document.querySelectorAll("[data-close]")) btn.onclick = () => btn.closest("dialog").close();
  for (const [key, value] of Object.entries(modes)) $("mode").add(new Option(value, key));
  if (config) {
    for (const id of ["period", "nextDay", "finish", "automatic", "team"]) $(id).hidden = false;
    $("settings").textContent =
      (config.legacy ? "Legacy · " : config.hospital2 ? "Hospital v2 · " : "Hospital · ") +
      config.months +
      " mo · " +
      modes[config.mode] +
      " · #" +
      config.seed +
      " ▾";
  } else $("settings").textContent = "Classic week · Open hospital ▾";
  $("duration").onchange = () => {
    const months = Number($("duration").value);
    $("engine").disabled = $("mode").disabled = $("seed").disabled = !months;
    $("range").textContent = months
      ? "8 Jun 2026 – " +
        new Date(Date.UTC(2026, 5 + months, 7)).toLocaleDateString("en-GB", {
          timeZone: "UTC",
          day: "numeric",
          month: "short",
          year: "numeric",
        })
      : "8 – 14 Jun 2026 · Fixed workload";
  };
  $("settings").onclick = () => {
    $("duration").value = config?.months ?? 2;
    $("engine").value = config?.legacy ? "legacy" : config?.hospital2 ? "hospital2" : "hospital";
    $("mode").value = config?.mode ?? "normal";
    $("seed").value = config?.seed ?? 42;
    $("duration").onchange();
    $("setup").showModal();
  };
  $("parameters").onsubmit = (e) => {
    e.preventDefault();
    const months = $("duration").value;
    location.search =
      months === "0"
        ? ""
        : new URLSearchParams({ months, engine: $("engine").value, mode: $("mode").value, seed: $("seed").value });
  };
}
export function showChoice(event, submit) {
  const { title, info, options, recommended } = event.decision;
  $("choices").innerHTML = "<h3>" + dateLabel(event.day) + " · " + title + "</h3><p>" + info + "</p>";
  options.forEach(({ label, detail }, index) => {
    const b = document.createElement("button");
    b.innerHTML =
      "<strong>" + label + (index === recommended ? " · Suggested" : "") + "</strong><span>" + detail + "</span>";
    b.onclick = () => {
      $("decision").close();
      submit(index);
    };
    $("choices").append(b);
  });
  $("decision").showModal();
}
export function showHistory(cursor, max, inspect) {
  $("historyRange").textContent = max
    ? max.toLocaleString() + (max === 1 ? " saved event" : " saved events")
    : "Step or play to record events";
  const [a, b, first, last] = ["from", "to", "numberA", "numberB"].map($);
  function draw() {
    const start = +a.value,
      end = +b.value;
    first.value = start;
    last.value = end;
    const { added, deleted } = changesBetween(start, end);
    const ev = events[end - 1];
    $("diffInfo").textContent =
      (ev
        ? iso(ev.day) + " · " + ev.at + " · " + ev.title + " · " + (ev.actor ?? ev.visit?.vet ?? ev.kind)
        : "Opening graph") +
      " · +" +
      added.length +
      " / −" +
      deleted.length;
    const rows = [
      ...added.slice(-24).map((q) => "+ " + line(q)),
      ...deleted.slice(-24).map((q) => "− " + line(q)),
    ];
    const diff = $("diffText");
    diff.textContent = ev ? (ev.reason ?? ev.detail) + "\n\n" : "";
    if (!rows.length) diff.append("No changes");
    for (const row of rows) {
      const code = document.createElement("span");
      code.className = row.startsWith("+") ? "insert" : "remove";
      code.textContent = row.replaceAll("urn:clover:", "c:") + "\n";
      diff.append(code);
    }
    if (added.length > 24 || deleted.length > 24) diff.append("Showing the last 24 per group.");
  }
  for (const el of [a, b, first, last]) {
    el.min = 0;
    el.max = max;
    el.step = 1;
    el.oninput = () => {
      if (el.value === "") return;
      const start = el === a || el === first;
      (start ? a : b).value = Math.round(el.valueAsNumber);
      if (+a.value > +b.value) (start ? b : a).value = start ? a.value : b.value;
      draw();
    };
  }
  a.value = Math.max(0, cursor - 1);
  b.value = cursor;
  draw();
  $("inspectPast").onclick = () => inspect(+b.value);
}
function hospitalSummary(cursor) {
  const history = events.slice(0, cursor);
  const intake = history.filter((e) => ["CREATE", "UPDATE", "URGENT"].includes(e.kind));
  const count = (kind) => history.filter((e) => e.kind === kind).length;
  const totals = new Map();
  for (const e of history)
    for (const [, p, o] of e.added) {
      if (!p.endsWith("CHF>") || !o.includes("^^")) continue;
      totals.set(p, (totals.get(p) ?? 0) + Number(o.split('"')[1]));
    }
  const amount = (key) => totals.get(iri(key)) ?? 0;
  const cash = history.reduce((n, e) => n + e.amount, 0);
  const cards = [
    ["Encounters", intake.length],
    [
      "Avg. wait",
      intake.length ? Math.round(intake.reduce((n, e) => n + e.visit.wait, 0) / intake.length) + " min" : "—",
    ],
    ["No-shows", count("NOSHOW")],
    ["Ward admissions", count("WARD")],
    ["Complications", count("COMPLICATION")],
    ["Transfers", count("REFER")],
    ["Births", count("BIRTH")],
    ["Deaths", count("LOSS")],
  ];
  return (
    '<div class="activityTotals">' +
    cards.map(([name, n]) => "<div>" + name + "<strong>" + n + "</strong></div>").join("") +
    "</div><p>Run totals in CHF · Billed " +
    amount("billedCHF").toLocaleString() +
    " · Received " +
    amount("paidCHF").toLocaleString() +
    " · Written off " +
    amount("writtenOffCHF").toLocaleString() +
    " · Net cash flow " +
    cash.toLocaleString() +
    "</p>"
  );
}
export function showTeam(cursor) {
  const event = events[cursor - 1];
  const cash = event?.cash ?? simulation.opening;
  const fmt = (x) => x.toLocaleString("de-CH");
  const rota = event?.rota ?? {};
  const roster = event?.team ?? events[0].team;
  $("dashboard").innerHTML =
    "<p>" +
    dateLabel(event?.day ?? 0) +
    " · CHF " +
    fmt(cash) +
    " cash · CHF " +
    fmt(event?.balance ?? 0) +
    " unpaid · Reputation " +
    (event?.reputation ?? 80) +
    "/100</p>" +
    (simulation.hospital ? hospitalSummary(cursor) : "") +
    "<section><b>Vet / shifts</b><b>Duty</b><b>Energy</b><b>Morale</b>" +
    roster
      .map(
        (p, i) =>
          "<span>" +
          p.name +
          " · " +
          p.shifts +
          "<small>" +
          p.skill +
          (p.style ? " · " + p.style + " · " + p.minutes + "/" + p.contract + " min" : "") +
          "</small></span><span>" +
          (i === rota.sick
            ? "Sick"
            : i === rota.lead
              ? "Lead"
              : i === rota.second
                ? "Day"
                : rota.dayTeam?.includes(i)
                  ? "Cover"
                  : i === rota.night
                    ? "Night"
                    : "Rest") +
          "</span>" +
          [p.energy, p.morale]
            .map(
              (v) =>
                "<span>" +
                v +
                '<meter min="0" max="100" low="38" high="70" optimum="85" value="' +
                v +
                '"></meter></span>',
            )
            .join(""),
      )
      .join("") +
    "</section><p>Duty rotates with energy and morale. Payroll, purchases, rent and unpaid bills carry over between days.</p>";
  $("people").showModal();
}
