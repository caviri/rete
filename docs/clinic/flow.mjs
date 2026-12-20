import { events, iri, config } from "./data.mjs";
import { crew, roomName, occupants } from "./pixels.mjs";
import { dateLabel } from "./season.mjs";

import { staffName as label } from "./recency.mjs";
const safe = (value) => String(value).replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;");
const trim = (s, n = 17) => safe(s.length > n ? s.slice(0, n - 1) + "…" : s);

// A local projection of the committed event stream. The database inspector
// separately maps the RDF terms, including resources outside this scene.
export function createFlow(inspect) {
  const root = document.getElementById("roomsPlot");

  return (cursor, activity, byAge) => {
    const last = events[cursor - 1];
    const current = last ?? {
      kind: "OPEN",
      day: 0,
      at: config ? "07:00" : "07:45",
      title: "Clinic ready",
      detail: "Opening roster",
    };
    const team = crew(current),
      patients = occupants(current);
    const rows = [];
    const add = (actor, where, action, subject, event, relation = "handles", link = "for") => {
      rows.push({ actor, where, action, subject, event, relation, link });
    };
    const room = roomName(current);
    const status = current.added?.find((q) => q[1] === iri("status"))?.[2]?.split('"')[1];
    const impact = current.amount
      ? "CHF " + (current.amount > 0 ? "+" : "") + current.amount
      : (status ??
        current.visit?.name ??
        (current.decision
          ? "Assigned"
          : current.kind === "SHIFT"
            ? "On duty"
            : current.kind === "OPEN"
              ? "Ready"
              : current.kind === "NIGHT"
                ? patients.length + " overnight"
                : current.detail));
    add(
      current.actor ?? label(team.get(room)),
      room,
      current.title,
      impact,
      current,
      "performs",
      current.amount ? "posts" : status ? "sets" : current.visit ? "for" : "results in",
    );
    for (const [v, where] of current.inCare ?? []) {
      if (v === current.visit && room === where) continue;
      add(
        label(team.get(where)),
        where,
        where === "Night ward" ? "Bed " + (v.bed ?? 1) : v.reason,
        v.name,
        events.slice(0, cursor).findLast((e) => e.visit === v && ["WARD", "EXAM"].includes(e.kind)),
        "monitors",
        "holds",
      );
    }
    for (const [where, id] of team) {
      if (rows.length >= 5) break;
      if (rows.some((r) => r.where === where || r.actor === label(id))) continue;
      add(
        label(id),
        where,
        "On duty",
        where === "Night ward" ? patients.length + " admitted" : "Available",
        null,
        "covers",
        "status",
      );
    }
    const nodes = new Map(),
      links = [];
    const colors = ["#67d9fd", "#bca3ff", "#ffbd70", "#61e6bb"];
    const xs = [65, 250, 441, 635],
      w = [112, 116, 142, 114];
    const ys = rows.map((_, i) => 48 + (i * 202) / Math.max(1, rows.length - 1));
    for (const [i, r] of rows.entries()) {
      let previous;
      for (const [j, value] of [r.actor, r.where, r.action, r.subject].entries()) {
        const key = j + ":" + value + (j > 1 ? ":" + i : "");
        if (!nodes.has(key)) nodes.set(key, { j, value, x: xs[j], y: ys[i], width: w[j], i });
        const n = nodes.get(key);
        if (previous) links.push([previous, n, ["", "works in", r.relation, r.link][j], i === 0]);
        previous = n;
      }
    }
    const edge = ([a, b, verb, hot]) => {
      const x = a.x + a.width / 2,
        y = a.y,
        x2 = b.x - b.width / 2 - 3,
        y2 = b.y;
      const rotation = (Math.atan2(y2 - y, x2 - x) * 180) / Math.PI;
      return `<g class="${hot ? "hot" : ""}"><path d="M ${x} ${y} L ${x2} ${y2}" marker-end="url(#arrow)"/><text transform="translate(${(x + x2) / 2},${(y + y2) / 2}) rotate(${rotation})" y="-5">${verb}</text></g>`;
    };
    const box = ({ j, x, y, width, value, i }) => {
      const stamp = activity.scene(j, value, cursor ? rows[i].event : null);
      return `<g transform="translate(${x},${y})" style="--hue:${byAge ? stamp.color : colors[j]}" class="node ${i === 0 ? "hot" : ""}" ${rows[i].event && cursor ? 'data-row="' + i + '" role="button" tabindex="0"' : ""}><title>${safe(value)} · ${stamp.title}</title><rect x="${-width / 2}" y="-16" width="${width}" height="32" rx="7"/><text y="4">${trim(value, j === 2 ? 21 : 16)}</text></g>`;
    };
    const trail = [];
    for (let i = cursor - 1; i >= 0 && trail.length < 4; i--) {
      const e = events[i];
      if (e === last || (last.visit ? e.visit === last.visit : e.day === last.day)) trail.unshift(e);
    }
    root.innerHTML = `<div class="flowHeader"><strong>SIMULATION</strong><span>${dateLabel(current.day)} · ${current.at}</span><span>${team.size} staffed rooms · ${patients.length}/4 beds</span></div>
   <svg class="flow" viewBox="0 0 700 282" role="group" aria-label="Staff, rooms, activity and outcomes"><defs><marker id="arrow" markerWidth="5" markerHeight="5" refX="4" refY="2.5" orient="auto"><path d="M0,0 L5,2.5 L0,5Z" fill="#85aabb"/></marker></defs>
   ${["STAFF", "ROOM", "ACTIVITY", "OUTCOME"].map((v, i) => '<text class="flowCol" x="' + xs[i] + '" y="14" fill="' + colors[i] + '">' + v + "</text>").join("")}
   ${links.map(edge).join("")}${[...nodes.values()].map(box).join("")}</svg>
   <div class="trail">${trail.map((e, i) => '<button data-trail="' + i + '" title="' + safe(e.detail).replaceAll('"', "&quot;") + '">' + e.at + " " + e.kind + "</button>").join(" → ") || "Press Play or Step to trace the first event"}</div>`;
    root.onclick = (e) => {
      const t = e.target.closest("[data-trail],[data-row]");
      if (t) inspect(t.dataset.row != null ? rows[t.dataset.row].event : trail[t.dataset.trail]);
    };
    root.onkeydown = (e) => {
      if (e.target.closest("[data-row]") && ["Enter", " "].includes(e.key)) {
        e.preventDefault();
        root.onclick(e);
      }
    };
  };
}
