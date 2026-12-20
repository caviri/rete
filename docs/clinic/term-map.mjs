import { catalog, links, datatype, descriptions } from "./vocabulary.mjs";
import { icon } from "./icons.mjs";

const mint = "#6ee4c5",
  sky = "#86c7ff",
  gold = "#ffce8c",
  violet = "#cdb1ff";
const clamp = (n, lo, hi) => Math.max(lo, Math.min(n, hi));
const font = ' "DM Sans", sans-serif';
const label = (id) => catalog.get(id).title;

export function createTermMap(root, select, inspect) {
  root.innerHTML = `<div class="mapTools">
 <div><button data-mode="focus" aria-pressed="true">Connections</button><button data-mode="all" aria-pressed="false">All types</button></div>
 <div><button aria-label="Zoom out" data-zoom="0.8">−</button><button aria-label="Zoom in" data-zoom="1.25">+</button><button aria-label="Fit network" title="Fit network" data-zoom="1">${icon("expand")}</button></div></div>
 <canvas id="termMap" tabindex="0" aria-describedby="mapHint"></canvas>
 <div id="mapReadout" aria-live="polite"></div>
 <div id="mapHint">Select a type or a predicate. Drag to pan, scroll to zoom, or use arrow keys and Enter.</div>`;
  const canvas = root.querySelector("canvas"),
    ctx = canvas.getContext("2d"),
    readout = root.querySelector("#mapReadout");
  let model,
    overview = false,
    zoom = 1,
    dx = 0,
    dy = 0,
    width,
    height,
    hot = -1,
    drag;
  let boxes = [];
  const count = (edge) => model.matches(edge).length;
  function caption() {
    const item = boxes[hot];
    if (item?.link) {
      const { from, key, to } = item.link;
      readout.textContent =
        label(from) + "  →  c:" + key + "  →  " + (to ? label(to) : item.type) + " · " + descriptions[key];
    } else if (item) {
      const entry = catalog.get(item.id);
      readout.textContent = entry.title + " · " + entry.description;
    } else {
      readout.textContent = overview
        ? "Select a record type to explore its incoming and outgoing connections."
        : "Solid links have matching records. Dashed links show other possible relationships.";
    }
  }
  function box(x, y, w, h, r, fill, border) {
    ctx.beginPath();
    ctx.roundRect(x - w / 2, y - h / 2, w, h, r);
    ctx.fillStyle = fill;
    ctx.fill();
    if (border) {
      ctx.strokeStyle = border;
      ctx.lineWidth = 1.2;
      ctx.stroke();
    }
  }
  function text(value, x, y, size, color, weight = 600, mono = false, maxWidth = 1e4) {
    ctx.font = weight + " " + size + "px" + (mono ? " Consolas,monospace" : font);
    ctx.fillStyle = color;
    ctx.textBaseline = "middle";
    ctx.textAlign = "center";
    ctx.fillText(value, x, y, maxWidth);
  }
  function target(data) {
    boxes.push(data);
    return hot === boxes.length - 1;
  }
  function node(id, x, y, w, h, color, center = false) {
    const active = target({ x, y, w, h, id });
    const count = model.count(id);
    if (center || active) box(x, y, w + 8, h + 8, 13, active ? "#76c9fd40" : "#70e3bd25");
    box(
      x,
      y,
      w,
      h,
      9,
      center ? "#123c39" : active ? "#24405a" : "#152637",
      active ? "#ffffff" : center ? mint : color + "8c",
    );
    text(
      label(id),
      x,
      y - (overview ? 0 : 8),
      center ? 15 : overview ? 12 : 13,
      center ? mint : count || active ? "#f1f7ff" : "#b5c6db",
      700,
      false,
      w - 10,
    );
    if (!overview)
      text(
        count.toLocaleString() + (count === 1 ? " record" : " records"),
        x,
        y + 10,
        11,
        color,
        500,
        true,
        w - 8,
      );
  }
  function focus() {
    const current = model.current,
      cx = width / 2,
      cy = height / 2;
    const compact = width < 555;
    const edges = model.connections.length ? model.connections : model.literals;
    const left = edges.filter((e) => e.to === current),
      right = edges.filter((e) => e.to !== current);
    // Distribute heavily one-sided types (such as patients) across both
    // sides. Arrowheads always follow RDF direction.
    for (const [a, b] of [
      [left, right],
      [right, left],
    ])
      while (a.length > b.length + 2) b.push(a.pop());
    const middle = compact ? 110 : clamp(width * 0.176, 104, 146);
    const leaf = compact ? clamp(width * 0.3, 88, 130) : clamp(width * 0.164, 95, 140);
    const rows = compact ? edges.length : Math.max(left.length, right.length);
    const step = compact ? 48 : clamp(390 / Math.max(1, rows), 53, 86);
    const origin = compact ? width / 2 : cx,
      oy = compact ? 42 : cy;
    const branches = [];
    for (const [side, list] of compact
      ? [[1, edges]]
      : [
          [-1, left],
          [1, right],
        ]) {
      list.forEach((e, i) => {
        const incoming = e.to === current;
        const peer = incoming ? e.from : e.to;
        const color = !peer ? violet : incoming ? gold : sky;
        const total = count(e);
        const y = compact ? 106 + i * step : cy + (i - (list.length - 1) / 2) * step;
        const x = compact ? width - leaf / 2 - 12 : cx + side * (width / 2 - leaf / 2 - 12);
        const end = x - side * (leaf / 2 + 2);
        const stem = compact ? 24 : cx + side * (middle / 2 + 16);
        const begin = compact ? stem + 9 : stem + side * 7;
        const mid = (begin + end) / 2,
          span = Math.abs(end - begin);
        const hovered = target({ x: mid, y: y - 8, w: span, h: 28, link: e, type: e.type });
        const bright = hovered;
        ctx.beginPath();
        if (compact) {
          ctx.moveTo(origin - middle / 2, oy);
          ctx.lineTo(stem, oy);
          ctx.lineTo(stem, y);
        } else {
          ctx.moveTo(cx + (side * middle) / 2, cy);
          ctx.bezierCurveTo(stem + side * 10, cy, stem - side * 14, y, begin, y);
        }
        ctx.lineTo(end, y);
        ctx.strokeStyle = color + (bright ? "ff" : total ? "b5" : "62");
        ctx.lineWidth = bright ? 2 : 1.3;
        ctx.setLineDash(total || bright ? [] : [4, 4]);
        ctx.stroke();
        ctx.setLineDash([]);
        const dir = incoming ? -side : side;
        const arrow = incoming ? begin + side * 2 : end;
        ctx.fillStyle = color;
        ctx.beginPath();
        ctx.moveTo(arrow, y);
        ctx.lineTo(arrow - dir * 6, y - 3.8);
        ctx.lineTo(arrow - dir * 6, y + 3.8);
        ctx.fill();
        text("c:" + e.key, mid, y - 10, 12, hovered ? "#fff" : color, hovered ? 700 : 500, true, span - 2);
        if (total || hovered) text(String(total), mid, y + 11, 11, bright ? "#fff" : "#99b2cd", 500, true);
        branches.push({ x, y, peer, color, e });
      });
    }
    for (const { x, y, peer, color, e } of branches) {
      if (peer) node(peer, x, y, leaf, compact ? 41 : 44, color);
      else {
        const hover = target({ x, y, w: leaf, h: 36, link: e, type: e.type });
        box(x, y, leaf, 36, 8, "#221e36", hover ? "#fff" : violet + "88");
        text(e.type, x, y, 12, violet, 600, true);
      }
    }
    node(current, origin, oy, middle, 54, mint, true);
  }
  function all() {
    // Opposing banks leave the middle clear for long links. Short arcs
    // connect peers on the same side without running through their labels.
    const left = [
      "visit",
      "booking",
      "room",
      "sku",
      "client",
      "payment",
      "refund",
      "call",
      "email",
      "task",
      "hr",
      "shift",
      "clinic",
      "audit",
      "lab",
      "payroll",
      "bed",
    ];
    const right = [...catalog.keys()].filter((id) => !left.includes(id));
    const list = [...left, ...right];
    const w = clamp(width * 0.3, 95, 150),
      gap = (height - 10) / Math.max(left.length, right.length);
    const pos = new Map();
    for (const group of [left, right]) {
      const sign = group === left ? 1 : -1;
      group.forEach((id, i) =>
        pos.set(id, {
          x: sign === 1 ? w + 10 : width - w - 10,
          y: (height - gap * (group.length - 1)) / 2 + gap * i,
          sign,
        }),
      );
    }
    const focus = list[hot] ?? model.current;
    const neighbors = new Map();
    for (const active of [false, true])
      for (const edge of links) {
        const { from, to } = edge;
        if ((from === focus || to === focus) !== active) continue;
        const a = pos.get(from),
          b = pos.get(to);
        const color = from === focus ? sky : gold;
        if (active) neighbors.set(from === focus ? to : from, color);
        const span = width - 2 * w - 20;
        const reach = a.sign === b.sign ? Math.min(span * 0.55, 24 + Math.abs(b.y - a.y) * 0.5) : span * 0.5;
        ctx.beginPath();
        ctx.moveTo(a.x, a.y);
        ctx.bezierCurveTo(a.x + a.sign * reach, a.y, b.x + b.sign * reach, b.y, b.x, b.y);
        ctx.strokeStyle = active ? color : count(edge) ? "#446683" : "#2d445b";
        ctx.lineWidth = active ? 1.8 : 1;
        ctx.setLineDash(count(edge) ? [] : [4, 4]);
        ctx.stroke();
        ctx.setLineDash([]);
        if (active) {
          ctx.beginPath();
          ctx.moveTo(b.x, b.y);
          ctx.lineTo(b.x + 7 * b.sign, b.y - 4);
          ctx.lineTo(b.x + 7 * b.sign, b.y + 4);
          ctx.fillStyle = color;
          ctx.fill();
        }
      }
    for (const [id, { x, y, sign }] of pos) {
      node(id, x - (sign * w) / 2, y, w, 27, neighbors.get(id) ?? "#46617d", id === focus);
    }
  }
  function paint() {
    if (!model || !canvas.clientWidth) return;
    const ratio = Math.min(2, devicePixelRatio || 1);
    width = canvas.clientWidth;
    const rows = overview ? 0 : model.connections.length || catalog.get(model.current).fields.length;
    height = overview
      ? Math.ceil(catalog.size / 2) * 35 + 12
      : width < 555
        ? Math.max(205, 85 + rows * 48)
        : Math.max(
            255,
            Math.ceil(rows / 2) > 6 ? Math.ceil(rows / 2) * 55 + 60 : Math.min(392, 72 + Math.ceil(rows / 2) * 66),
          );
    const w = Math.round(width * ratio),
      h = Math.round(height * ratio);
    if (canvas.width !== w || canvas.height !== h) {
      canvas.style.height = height + "px";
      canvas.width = w;
      canvas.height = h;
    }
    ctx.setTransform(ratio, 0, 0, ratio, 0, 0);
    ctx.clearRect(0, 0, width, height);
    ctx.translate(dx, dy);
    ctx.scale(zoom, zoom);
    boxes = [];
    if (overview) all();
    else focus();
    canvas.dataset.zoom = String(zoom);
    canvas.setAttribute(
      "aria-label",
      overview
        ? "All " + catalog.size + " clinic record types"
        : label(model.current) +
            " · " +
            model.connections.length +
            " relationships · " +
            catalog.get(model.current).description,
    );
    caption();
  }
  function fit() {
    zoom = 1;
    dx = dy = 0;
    hot = -1;
    for (const b of root.querySelectorAll("[data-mode]"))
      b.setAttribute("aria-pressed", (b.dataset.mode === "all") === overview);
    paint();
  }
  function scale(factor, x = width / 2, y = height / 2) {
    const next = clamp(zoom * factor, 0.6, 4);
    dx = x - ((x - dx) * next) / zoom;
    dy = y - ((y - dy) * next) / zoom;
    zoom = next;
    paint();
  }
  function hit(e) {
    const x = (e.offsetX - dx) / zoom,
      y = (e.offsetY - dy) / zoom;
    return boxes.findLastIndex((b) => Math.abs(x - b.x) <= b.w / 2 && Math.abs(y - b.y) <= b.h / 2);
  }
  function activate(i) {
    const item = boxes[i];
    if (item?.link) inspect(item.link);
    else if (item?.id) select(item.id);
  }
  canvas.onwheel = (e) => {
    e.preventDefault();
    scale(Math.exp(-e.deltaY * 0.0015), e.offsetX, e.offsetY);
  };
  canvas.onpointerdown = (e) => {
    drag = { x: e.offsetX, y: e.offsetY, dx, dy };
    canvas.setPointerCapture(e.pointerId);
  };
  canvas.onpointermove = (e) => {
    if (drag) {
      dx = drag.dx + e.offsetX - drag.x;
      dy = drag.dy + e.offsetY - drag.y;
      canvas.style.cursor = "grabbing";
      paint();
      return;
    }
    const i = hit(e);
    if (i !== hot) {
      hot = i;
      paint();
    }
    canvas.style.cursor = hot < 0 ? "grab" : "pointer";
  };
  canvas.onpointerup = (e) => {
    const click = drag && Math.hypot(e.offsetX - drag.x, e.offsetY - drag.y) < 5;
    drag = null;
    if (click) activate(hit(e));
  };
  canvas.onpointercancel = () => (drag = null);
  canvas.onpointerleave = canvas.onblur = () => {
    hot = -1;
    paint();
  };
  canvas.onkeydown = (e) => {
    if (e.key === "Enter") {
      e.preventDefault();
      activate(hot);
      return;
    }
    if (e.key === "Home") {
      fit();
      e.preventDefault();
      return;
    }
    if (!e.key.startsWith("Arrow")) return;
    e.preventDefault();
    const step = ["ArrowUp", "ArrowLeft"].includes(e.key) ? -1 : 1;
    hot = hot < 0 ? (step > 0 ? 0 : boxes.length - 1) : (hot + step + boxes.length) % boxes.length;
    paint();
  };
  for (const b of root.querySelectorAll("[data-zoom]"))
    b.onclick = () => (b.dataset.zoom === "1" ? fit() : scale(Number(b.dataset.zoom)));
  for (const b of root.querySelectorAll("[data-mode]"))
    b.onclick = () => {
      overview = b.dataset.mode === "all";
      fit();
    };
  new ResizeObserver(() => {
    if (width !== canvas.clientWidth) fit();
  }).observe(canvas);
  document.fonts.ready.then(paint);
  return (data) => {
    model = data;
    model.literals = catalog
      .get(data.current)
      .fields.filter((f) => !f.targets.length)
      .map((field) => ({ from: data.current, key: field.key, type: datatype(field) }));
    overview = false;
    fit();
  };
}
