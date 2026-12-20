import { config, version, simulation } from "./data.mjs";
import { dateLabel } from "./season.mjs";
import { days, events, visits, staff, dayStarts, iri } from "./data.mjs";
import { petIcon, eventIcon } from "./pixels.mjs";
import { icon } from "./icons.mjs";

const columns = [
  ["visits", "Visits", "calendar", ""],
  ["operations", "Operations", "pulse", "Check-ins, exams and treatments"],
  ["contact", "Inbox", "mail", "Calls and emails"],
  ["accounts", "Payments", "wallet", "Invoices and payments"],
  ["others", "Others", "layers", "Shifts, deliveries and incidents"],
];
export function stream(e) {
  if (e.category) return e.category;
  if (["CALL", "EMAIL"].includes(e.kind)) return "contact";
  if (["PAY", "INVOICE", "DECLINE", "OVERDUE"].includes(e.kind)) return "accounts";
  if (["SHIFT", "NIGHT", "BUY", "OUTAGE", "REPAIR", "DELAY", "CLAIM", "RESOLVE"].includes(e.kind)) return "others";
  return "operations";
}
const groups = new WeakMap();
function dayGroup(list, day, oldestFirst) {
  const sections = groups.get(list);
  let block = sections.get(day);
  if (!block) {
    block = list.ownerDocument.createElement("section");
    block.dataset.day = day;
    block.dataset.weekday = day % 7;
    sections.set(day, block);
    block.innerHTML =
      "<h4>" +
      (config ? "W" + (1 + Math.floor(day / 7)) + " · " : "") +
      days[day].slice(0, 3) +
      " · " +
      dateLabel(day) +
      "</h4>";
    if (oldestFirst) list.append(block);
    else list.prepend(block);
  }
  return block;
}
function addEvent(list, e, index) {
  const block = dayGroup(list, e.day, false);
  const amount = e.amount ? (e.amount > 0 ? "+" : "") + e.amount : e.kind;
  block.firstChild.insertAdjacentHTML(
    "afterend",
    `<button class="entry" data-index="${index}">
    <span class="stamp"><time>${e.at}</time><b class="${e.amount < 0 ? "expense" : ""}">${amount}</b></span>
    <strong><img width="18" height="18" alt="" src="${eventIcon(e)}">${e.title}</strong>
    <small>${e.detail}</small></button>`,
  );
}
function renderVisits(list, week, changed) {
  const delays = config ? [] : events.slice(0, week.cursor).filter((e) => e.kind === "DELAY");
  for (const v of changed) {
    const status = week.statuses.get(v.id);
    if (!status) continue;
    const block = dayGroup(list, v.day, !config);
    let row = block.querySelector('[data-visit="' + v.i + '"]');
    if (!row) {
      row = list.ownerDocument.createElement("button");
      row.className = "entry";
      row.dataset.visit = v.i;
      row.innerHTML = `<span class="stamp"><time></time></span>
        <strong><img width="20" height="18" alt="" src="${petIcon(v)}">${v.name}</strong>
        <small>${v.owner}</small><small>${v.reason} · ${v.vet} · ${v.room}</small>
        <span class="pill"></span>`;

      const next = [...block.querySelectorAll("button")].find((el) => Number(el.dataset.visit) > v.i);
      block.insertBefore(row, next ?? null);
    }
    const delay = delays.find((e) => e.visit === v);
    row.querySelector("time").textContent = delay
      ? JSON.parse(delay.added.find((q) => q[1] === iri("time"))[2]) + " · Delayed"
      : v.time;
    const pill = row.querySelector(".pill");
    pill.textContent = pill.dataset.state = status;
  }
}

export function createStreams(get) {
  const board = get("streams");
  board.innerHTML = columns
    .map(
      ([id, name, symbol, hint]) => `<section class="lane">
    <h3>${icon(symbol)}${name}<span id="${id}Count"></span></h3>
    <div id="${id}" class="entries" role="region" tabindex="0" aria-label="${name} across the run" data-empty="${hint}"></div>
  </section>`,
    )
    .join("");
  let lastVersion,
    previous = 0,
    lastDay;
  const counts = new Map();
  return (week, selected, jump) => {
    const end = week.cursor;
    const page = Math.floor(selected / 7);
    const rewind = end < previous || lastVersion !== version;
    lastVersion = version;
    if (rewind) {
      previous = 0;
      for (const [id] of columns) {
        const list = get(id);
        list.replaceChildren();
        groups.set(list, new Map());
        counts.set(id, 0);
      }
    }
    const additions = events.slice(previous, end);
    // Calendar runs reveal visits as patients arrive. Revisit only the
    // affected rows, including discharges from a previous week.
    const affected = config ? new Set(additions.map((e) => e.visit).filter(Boolean)) : visits;
    for (const [id] of columns) {
      const list = get(id);
      const top = list.scrollTop;
      const height = top > 2 ? list.scrollHeight : 0;
      if (id === "visits") {
        renderVisits(list, week, affected);
        counts.set(id, week.statuses.size);
      } else {
        for (let i = previous; i < end; i++) {
          if (stream(events[i]) !== id) continue;
          addEvent(list, events[i], i);
          counts.set(id, counts.get(id) + 1);
        }
      }
      get(id + "Count").textContent = counts.get(id);
      if (jump || rewind || (!config && id === "visits" && selected !== lastDay)) {
        const block = groups.get(list).get(selected);
        list.scrollTop = block?.offsetTop ?? 0;
      } else if (config || id !== "visits") {
        list.scrollTop = top > 2 ? top + list.scrollHeight - height : 0;
      }
    }
    lastDay = selected;
    previous = end;
    const history = events.slice(0, end);
    const shift = history.slice(dayStarts[selected], dayStarts[selected + 1]).findLast((e) => e.kind === "SHIFT");
    get("duty").textContent = shift?.title ?? "Day shift · " + staff[selected % 4];
    if (simulation?.hospital) {
      const current = history.at(-1);
      const admitted = current?.wardState?.length ?? 0;
      const load = get("pressure");
      load.hidden = false;
      const today = history.slice(dayStarts[current?.day ?? 0]);
      const waits = today
        .filter((e) => e.visit && ["URGENT", "CREATE", "UPDATE"].includes(e.kind))
        .map((e) => e.visit.wait);
      const avg = waits.length ? Math.round(waits.reduce((a, b) => a + b, 0) / waits.length) + "m" : "—";
      load.innerHTML = [
        ["Waiting", current?.waiting ?? 0],
        ["In care", (current?.inCare.size ?? 0) - admitted],
        ["Mean wait", avg],
        ["Beds", admitted + "/4"],
        ["ICU", current?.icu ?? 0],
      ]
        .map(([name, value]) => `<span>${name}<b>${value}</b></span>`)
        .join("");
    }
    const cash = history.reduce((sum, e) => sum + e.amount, 0);
    const balances = new Map();
    for (const e of history)
      for (const [invoice, key, value] of e.added) {
        if (key === iri("balanceCHF")) balances.set(invoice, Number(value.split('"')[1]));
      }
    const due = [...balances.values()].reduce((a, b) => a + b, 0);
    get("balance").textContent = "Due · CHF " + due;
    get("balance").classList.toggle("owed", due > 0);
    get("cash").textContent =
      (config ? "Cash · CHF " : "Week net · CHF ") + (cash + (simulation?.opening ?? 0)).toLocaleString("de-CH");
    get("complete").textContent =
      (config ? "Week " + (page + 1) + " · Run total  " : "") +
      [...week.statuses.values()].filter((s) => s === "Complete").length +
      " / " +
      week.statuses.size +
      " complete";
  };
}
