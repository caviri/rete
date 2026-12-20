import { createStory, storyGroups } from "./story.mjs";
import { simulation, config, version } from "./data.mjs";
import { iri, line, ns, seedQuads, events, visits } from "./data.mjs";

const groups = [
  { id: "client", title: "Clients", color: "#f39ac7", parts: ["Booked", "Walk-in", "Urgent"] },
  { id: "patient", title: "Patients", color: "#54dfba", parts: ["Dogs", "Cats", "Rabbits"] },
  {
    id: "visit",
    title: config ? "Schedule" : "Visits",
    color: "#65adff",
    parts: ["Routine", "Dental", "Surgery", "Urgent", ...(config ? ["Bookings"] : [])],
  },
  { id: "billing", title: "Billing", color: "#c19dff", parts: ["Invoices", "Payments", "Refunds", "Declines"] },
  { id: "value", title: "Values", color: "#a5b8d1", parts: ["Names", "Numbers", "Time", "Text"] },
  {
    id: "clinic",
    title: "Operations",
    color: "#67d3ed",
    parts: ["Team", "Stock", "Shifts", "Calls", "Emails", "Cases", "HR", "Tasks"],
  },
];
const latestColor = "#ffc36b";
const short = (token) => (token.startsWith("<") ? token.slice(ns.length + 1, -1) : token.split('"')[1]);
const clamp = (x, min, max) => Math.max(min, Math.min(max, x));
const named = ["name", "vetName", "roomName", "clientName", "product", "staffName"];
function category(token, predicate) {
  const id = short(token);
  if (!token.startsWith("<")) {
    if (named.includes(predicate)) return "Names";
    if (/^\d+:\d+$/.test(id) || predicate === "day") return "Time";
    return /^\d+(\.\d+)?$/.test(id) ? "Numbers" : "Text";
  }
  if (/^(client|pet|visit)\d+$/.test(id)) {
    const index = Number(id.match(/\d+$/)[0]);
    const v = config && !id.startsWith("visit") ? simulation.pets[index] : visits[index];
    if (id.startsWith("pet")) return v.species + "s";
    if (v.reason === "Emergency") return "Urgent";
    if (id.startsWith("client")) return v.walkIn ? "Walk-in" : "Booked";
    if (v.surgery) return "Surgery";
    return v.room === "Dental suite" ? "Dental" : "Routine";
  }
  if (/^(lot|supplier)/.test(id)) return "Stock";
  if (/^(claim|payroll)/.test(id)) return "Invoices";
  if (/^(lab|sample|bed)/.test(id)) return "Cases";
  if (id.startsWith("thread")) return "Calls";
  if (id.startsWith("booking")) return "Bookings";
  if (/^(audit|decision|calendar)/.test(id)) return "Tasks";
  if (/^(task)?hr/.test(id)) return "HR";
  if (/^(work|task)/.test(id)) return "Tasks";
  const prefix = id.match(/^[a-z]+/i)[0];
  return (
    {
      invoice: "Invoices",
      payment: "Payments",
      refund: "Refunds",
      attempt: "Declines",
      order: "Stock",
      sku: "Stock",
      call: "Calls",
      email: "Emails",
      shift: "Shifts",
      round: "Shifts",
      case: "Cases",
      incident: "Cases",
      recovery: "Cases",
    }[prefix] ?? "Team"
  );
}

// Reserve positions once using the fixture vocabulary. A new event exposes
// only its live terms and leaves all existing subgroups and nodes in place.
function layout(story) {
  const sections = (story ? storyGroups : groups).map((g) => ({
    ...g,
    parts: g.parts.map((title) => ({ title, slots: [], count: 0 })),
  }));
  const positions = new Map();
  function reserve(token, predicate) {
    if (positions.has(token)) return;
    const title = story ? story.meta.get(token).part : category(token, predicate);
    const group = sections.find(
      (g) =>
        g.parts.some((p) => p.title === title) &&
        (title !== "Urgent" || g.id === (short(token).startsWith("client") ? "client" : "visit")),
    );
    const part = group.parts.find((p) => p.title === title);
    const position = { part, group, kind: group.id };
    positions.set(token, position);
    part.slots.push(position);
  }
  function scan(records) {
    for (const [s, p, o] of records) {
      reserve(s);
      reserve(o, short(p));
    }
  }
  if (story) scan(story.facts.values());
  else {
    scan(seedQuads);
    for (const event of events) scan(event.added);
  }
  for (const group of sections)
    for (const part of group.parts) {
      const n = part.slots.length;
      part.slots.forEach((pos, i) => {
        const angle = i * 2.399963,
          radius = Math.sqrt(story || config ? ((i + 1) * 0.754877666) % 1 : (i + 0.5) / n);
        pos.x = Math.cos(angle) * radius;
        pos.y = Math.sin(angle) * radius;
      });
    }
  return { sections, positions };
}

export function createNetwork(inspect, isStory = false) {
  const projection = isStory ? createStory() : null;
  let story,
    terms = new Map();
  let sections, positions, revision;
  const el = (id) => document.getElementById(isStory ? "sim-" + id : id);
  const canvas = el("network"),
    ctx = canvas.getContext("2d"),
    tip = el("tip");
  let nodes = [],
    edges = [],
    zoom = 1,
    panX = 0,
    panY = 0,
    drag,
    active;
  let width, height;
  function update(changes, event, activity, byAge, cursor) {
    story = projection?.(cursor);
    let facts, latest;
    if (story) {
      ({ facts, latest } = story);
      ({ sections, positions } = layout(story));
    } else {
      facts = new Map(seedQuads.map((q) => [line(q), q]));
      for (const q of changes.deleted) facts.delete(line(q));
      for (const q of changes.added) facts.set(line(q), q);
      if (revision !== version) {
        ({ sections, positions } = layout());
        revision = version;
      }
      latest = new Set(event?.added.map(line));
    }
    for (const g of sections) {
      g.count = 0;
      for (const part of g.parts) part.count = 0;
    }
    terms = new Map();
    function term(token) {
      if (!terms.has(token)) {
        const pos = positions.get(token);
        pos.group.count++;
        pos.part.count++;
        terms.set(token, { token, ...pos, label: story ? story.meta.get(token).name : short(token), links: [] });
      }
      return terms.get(token);
    }
    edges = Array.from(facts, ([key, q]) => {
      const a = term(q[0]),
        b = term(q[2]);
      const hot = latest.has(key) && q[1] !== iri("sequence");
      if (hot) a.hot = b.hot = true;
      if (named.includes(short(q[1]))) a.label = b.label;
      a.links.push(q);
      b.links.push(q);
      return { a, b, hot, predicate: short(q[1]) };
    });
    nodes = [...terms.values()];
    for (const n of nodes) {
      n.activity = story ? activity.stamp(story.meta.get(n.token).event) : activity.record(n.token);
      n.color = byAge ? n.activity.color : n.hot ? latestColor : n.group.color;
    }
    if (config) nodes.sort((a, b) => (b.activity.age ?? Infinity) - (a.activity.age ?? Infinity));
    canvas.setAttribute(
      "aria-label",
      (story ? "Simulation graph. " : "Clinic graph. ") +
        sections.map((g) => g.title + " " + g.count).join(", ") +
        ". " +
        sections
          .map((g) => g.title + " by group, " + g.parts.map((p) => p.title + " " + p.count).join(", "))
          .join(". ") +
        ". Scroll to zoom. Use arrow keys to select a node and Enter to inspect it.",
    );
    active = terms.get(active?.token);
    tip.hidden = true;
    el("netCount").textContent =
      (story ? "Simulation · " : "IT · ") +
      nodes.length +
      " nodes  /  " +
      edges.length +
      (story ? " links" : " triples");
    draw();
  }
  function draw() {
    if (!width || !height || !nodes.length) return;
    ctx.clearRect(0, 0, width, height);
    const size = clamp(width / 710, 0.65, 1.25) * Math.sqrt(zoom);
    const near = new Set(active?.links.flatMap((q) => [q[0], q[2]]));
    const small = width < 565,
      cols = small ? 2 : 3;
    const cw = (width - 14) / cols,
      ch = (height - 78) / (6 / cols);
    if (cw < 90 || ch < 65) return;
    const captions = [];
    for (const [i, g] of sections.entries()) {
      const x = width / 2 + panX + ((i % cols) - (cols - 1) / 2) * cw * zoom;
      const y = height / 2 + panY + ((Math.floor(i / cols) - (6 / cols - 1) / 2) * ch + 4) * zoom;
      const w = (cw - 8) * zoom,
        h = (ch - 8) * zoom;
      ctx.beginPath();
      ctx.roundRect(x - w / 2, y - h / 2, w, h, 10);
      ctx.fillStyle = g.color + "08";
      ctx.fill();
      ctx.strokeStyle = g.color + "44";
      ctx.lineWidth = 1;
      ctx.stroke();
      captions.push({ x, y: y - h / 2 + 15, color: g.color, label: g.title + " " + g.count, main: true });
      const columns = Math.ceil(g.parts.length / 2);
      // Scale the entire coordinate system, including the section insets.
      // Otherwise nodes drift away from the mouse during a wheel gesture.
      const pw = (w - 5 * zoom) / columns,
        ph = (h - 22 * zoom) / 2;
      for (const [j, part] of g.parts.entries()) {
        const cx = x + (g.parts.length === 3 && j === 2 ? 0 : ((j % columns) - (columns - 1) / 2) * pw);
        const top = y - h / 2 + 20 * zoom + Math.floor(j / columns) * ph;
        const cy = top + ph * 0.5 + 4 * zoom;
        const rx = pw * 0.42,
          ry = Math.max(3 * zoom, ph * 0.5 - 11 * zoom);
        ctx.beginPath();
        ctx.ellipse(cx, cy, rx + 2, ry + 2, 0, 0, Math.PI * 2);
        ctx.fillStyle = g.color + "10";
        ctx.fill();
        ctx.strokeStyle = g.color + "42";
        ctx.setLineDash([2, 3]);
        ctx.stroke();
        ctx.setLineDash([]);
        captions.push({
          x: cx,
          y: top + 9,
          color: part.count ? "#c6d6e7" : "#72859e",
          label: part.title + (pw > 66 ? " " + part.count : ""),
          max: pw - 3,
        });
        part.cx = cx;
        part.cy = cy;
        part.rx = rx;
        part.ry = ry;
      }
    }
    for (const n of nodes) {
      const { cx, cy, rx, ry, count } = n.part;
      n.px = cx + n.x * rx;
      n.py = cy + n.y * ry;
      const area = (rx * ry) / count;
      n.r = Math.min(n.kind === "value" ? 2.1 * size : 4.2 * size, Math.sqrt(area) * 0.48);
      n.r = Math.max(n.kind === "value" || n.part.title === "Tasks" ? 1 : 1.9, n.r);
    }
    for (const hi of [false, true]) {
      ctx.beginPath();
      for (const { a, b, hot } of edges) {
        if ((active ? a === active || b === active : hot) !== hi) continue;
        ctx.moveTo(a.px, a.py);
        ctx.lineTo(b.px, b.py);
      }
      ctx.lineWidth = hi ? 1.8 : 0.85;
      ctx.strokeStyle = hi ? latestColor : active ? "#30435648" : edges.length > 8000 ? "#6588a812" : "#6588a826";
      ctx.stroke();
    }
    for (const n of nodes) {
      const hit = active ? near.has(n.token) : n.hot;
      ctx.globalAlpha = active && !hit ? 0.28 : 1;
      const color = n.color;
      if (hit || n.kind === "patient") {
        ctx.beginPath();
        ctx.arc(n.px, n.py, n.r + 2.5, 0, Math.PI * 2);
        ctx.fillStyle = color + "32";
        ctx.fill();
      }
      ctx.beginPath();
      ctx.arc(n.px, n.py, n.r, 0, Math.PI * 2);
      ctx.fillStyle = color;
      ctx.fill();
      ctx.strokeStyle = active && hit ? "#fef6cd" : "#101924";
      if (n.kind !== "value" || (active && hit)) {
        ctx.lineWidth = active && hit ? 1.2 : 0.8;
        ctx.stroke();
      }
    }
    ctx.globalAlpha = 1;
    const occupied = [];

    ctx.textAlign = "center";
    for (const { x, y, label, color, main, max } of captions) {
      ctx.font = (main ? "700 12px" : max < 65 ? "500 10px" : "500 11px") + " 'DM Sans',sans-serif";
      if (y < 14 || y > height - 27) continue;
      const w = Math.min(max ?? Infinity, ctx.measureText(label).width);
      ctx.fillStyle = "#0d1723ee";
      ctx.fillRect(x - w / 2 - 2, y - 10, w + 4, 12);
      ctx.fillStyle = color;
      ctx.fillText(label, x, y, w);
      occupied.push({ x: x - w / 2, y, end: x + w / 2 });
    }
    // Labels run parallel to the directed triple. Keep text upright even for
    // right-to-left links, with an arrow pointing towards the object.
    const focus = edges.filter((e) => (active ? e.a === active || e.b === active : e.hot));
    const candidates = focus.length ? focus : edges;
    const placed = new Set();
    let drawn = 0;
    ctx.font = "600 11px ui-monospace,monospace";
    for (const edge of candidates) {
      const { a, b, predicate } = edge;
      if (!focus.length && placed.has(predicate)) continue;
      const dx = b.px - a.px,
        dy = b.py - a.py,
        distance = Math.hypot(dx, dy);
      const label = dx < 0 ? "← " + predicate : predicate + " →";
      const w = ctx.measureText(label).width + 6;
      if (distance < w + 12) continue;
      const halfX = (Math.abs(dx / distance) * w) / 2 + 4;
      const halfY = (Math.abs(dy / distance) * w) / 2 + 6;
      for (const along of [0.5, 0.35, 0.65, 0.22, 0.78]) {
        if (Math.min(along, 1 - along) * distance < w / 2 + 5) continue;
        const x = a.px + along * dx,
          y = a.py + along * dy;
        if (x - halfX < 3 || x + halfX > width - 3 || y - halfY < 38 || y + halfY > height - 27) continue;
        if (occupied.some((r) => Math.abs(y - r.y) < halfY + (r.h ?? 7) && x - halfX < r.end && x + halfX > r.x))
          continue;
        ctx.save();
        ctx.translate(x, y);
        ctx.rotate(Math.atan2(dy, dx) + (dx < 0 ? Math.PI : 0));
        ctx.fillStyle = "#0c1520f2";
        ctx.fillRect(-w / 2, -7, w, 14);
        ctx.fillStyle = focus.length ? latestColor : "#94b6d7";
        ctx.fillText(label, 0, 4);
        ctx.restore();
        occupied.push({ x: x - halfX, y, end: x + halfX, h: halfY });
        drawn++;
        placed.add(predicate);
        break;
      }
      if (drawn >= (focus.length ? 14 : Math.floor(3 * zoom))) break;
    }
    canvas.dataset.predicates = [...placed].join(" ");
    ctx.textAlign = "left";
    ctx.font = "12px ui-monospace, Consolas, monospace";
    ctx.lineWidth = 3;
    ctx.strokeStyle = "#0d1723";
    const labels = nodes
      .filter((n) => (active ? near.has(n.token) : n.hot || zoom >= 2))
      .sort((a, b) => Number(!!b.hot) - Number(!!a.hot));
    for (const n of labels) {
      if (n === active) continue;
      const x = n.px + n.r + 4,
        y = n.py + 4,
        w = ctx.measureText(n.label).width;
      if (x < 2 || x + w > width - 8 || y < 36 || y > height - 32 || (x + w > width - 54 && y < 125)) continue;
      if (occupied.some((r) => Math.abs(y - r.y) < (r.h ?? 7) + 12 && x < r.end + 12 && x + w > r.x - 12))
        continue;
      if (!active && !n.hot && nodes.length > 3500) continue;
      if (!active && !n.hot && nodes.some((o) => Math.abs(n.py - o.py) < 7 && o.px >= x && o.px <= x + w))
        continue;
      occupied.push({ x, y, end: x + w });
      ctx.strokeText(n.label, x, y);
      ctx.fillStyle = n.hot ? latestColor : "#e2ecf6";
      ctx.fillText(n.label, x, y);
    }
    if (active) {
      tip.textContent =
        active.part.title +
        " · " +
        active.label +
        " · " +
        active.links.length +
        (story ? " link" : " triple") +
        (active.links.length === 1 ? " · " : "s · ") +
        active.activity.title;
      tip.hidden = false;
      tip.style.left = clamp(active.px + 10, 4, width - tip.offsetWidth - 4) + "px";
      tip.style.top = clamp(active.py - tip.offsetHeight - 8, 4, height - tip.offsetHeight - 4) + "px";
    } else tip.hidden = true;
  }
  new ResizeObserver(([entry]) => {
    ({ width, height } = entry.contentRect);
    const ratio = devicePixelRatio || 1;
    canvas.width = width * ratio;
    canvas.height = height * ratio;
    ctx.setTransform(ratio, 0, 0, ratio, 0, 0);
    draw();
  }).observe(canvas);
  function scale(factor, x = width / 2, y = height / 2) {
    const next = clamp(zoom * factor, 1, 14);
    const ratio = next / zoom;
    panX = panX * ratio + (x - width / 2) * (1 - ratio);
    panY = panY * ratio + (y - height / 2) * (1 - ratio);
    zoom = next;
    if (zoom === 1) panX = panY = 0;
    canvas.dataset.zoom = zoom.toFixed(3);
    draw();
  }
  canvas.addEventListener(
    "wheel",
    (e) => {
      if (e.ctrlKey || e.metaKey || !e.deltaY || (zoom === 1 && e.deltaY > 0)) return;
      e.preventDefault();
      const pixels = e.deltaY * (e.deltaMode === 1 ? 16 : e.deltaMode === 2 ? height : 1);
      scale(Math.exp(-clamp(pixels, -250, 250) * 0.0025), e.offsetX, e.offsetY);
    },
    { passive: false },
  );
  el("zoomIn").onclick = () => scale(1.4);
  el("zoomOut").onclick = () => scale(1 / 1.4);
  el("fit").onclick = () => scale(0);
  function nearest(e) {
    let found,
      distance = 13;
    for (const n of nodes) {
      const d = Math.hypot(e.offsetX - n.px, e.offsetY - n.py);
      if (d < distance) {
        found = n;
        distance = d;
      }
    }
    return found;
  }
  function openNode(n) {
    if (!n) return;
    const subtitle =
      n.links.length +
      (story ? " connection" : " connected triple") +
      (n.links.length === 1 ? " · " : "s · ") +
      n.activity.title;
    const detail = story?.meta.get(n.token).detail;
    inspect(n.label, [detail, subtitle].filter(Boolean).join(" · "), null, {
      node: n,
      story: !!story,
      lookup: (token) => terms.get(token),
      open: (token) => openNode(terms.get(token)),
    });
  }
  canvas.onpointerdown = (e) => {
    drag = { x: e.offsetX, y: e.offsetY, panX, panY };
    canvas.setPointerCapture(e.pointerId);
  };
  canvas.onpointermove = (e) => {
    if (drag) {
      panX = drag.panX + e.offsetX - drag.x;
      panY = drag.panY + e.offsetY - drag.y;
      active = null;
    } else {
      const next = nearest(e);
      if (next === active) return;
      active = next;
      canvas.style.cursor = active ? "pointer" : "grab";
    }
    draw();
  };
  canvas.onpointerup = (e) => {
    if (drag && Math.hypot(e.offsetX - drag.x, e.offsetY - drag.y) < 5) openNode(nearest(e));
    drag = null;
  };
  canvas.onpointercancel = () => {
    drag = null;
  };
  canvas.onpointerleave = canvas.onblur = () => {
    active = null;
    draw();
  };
  canvas.onkeydown = (e) => {
    if (e.key === "Enter") {
      e.preventDefault();
      return openNode(active);
    }
    if (!e.key.startsWith("Arrow") || !nodes.length) return;
    e.preventDefault();
    const step = ["ArrowLeft", "ArrowUp"].includes(e.key) ? -1 : 1;
    active = nodes[(nodes.indexOf(active) + step + nodes.length) % nodes.length];
    draw();
  };
  return { update, has: (token) => terms.has(token), inspect: (token) => openNode(terms.get(token)) };
}
