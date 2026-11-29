// Force layout for the clustered graph view (no libraries, no DOM, deterministic).
//
// The scene is a list of items (circles) that sit in a tree of groups: every item has a `path`,
// the keys of the expanded clusters it is inside (outermost first, [] at the top level). Each group
// is laid out as a unit: its children (items or sub-groups) repel as circles, a sub-group moves as
// one piece, and its items are pulled to its centre, so an expanded cluster stays a blob.
// Links pull their two items together. A `rank` per item (flow mode) pulls the item to a column.
//
//   const lay = new Layout();
//   lay.set(items, links, ranks?)  items: [{key, r, x?, y?, path, seed?: {x,y,r}}] (x/y kept from the
//                                  previous call by key; new items without x/y start inside `seed`
//                                  or on a spiral), links: [{a, b, w}] indices into items
//   lay.wake(alpha)                heat it up; lay.step() runs one step, returns true while moving
//   lay.group(key) -> {x, y, r}    the circle around an expanded cluster
//
// The same input always gives the same positions: new items are placed from a hash of their key.

export function hash32(s) {
  let h = 2166136261;
  for (let i = 0; i < s.length; i++) { h ^= s.charCodeAt(i); h = Math.imul(h, 16777619); }
  return h >>> 0;
}
export function rng(seed) {
  let a = seed >>> 0;
  return () => { a = (a + 0x6D2B79F5) >>> 0; let t = a; t = Math.imul(t ^ (t >>> 15), t | 1); t ^= t + Math.imul(t ^ (t >>> 7), t | 61); return ((t ^ (t >>> 14)) >>> 0) / 4294967296; };
}

const ALPHA_MIN = 0.02;
const DECAY = 0.965;

export class Layout {
  constructor() {
    this.items = []; this.links = []; this.rank = null; this.alpha = 0;
    this.groups = new Map(); this._root = null; this._pos = new Map();
    this.flowGap = 150; this.aspect = 1;
  }

  set(items, links, ranks) {
    for (const it of this.items) this._pos.set(it.key, it);
    this.items = items; this.links = links || []; this.rank = ranks || null;
    const rootR = Math.max(60, Math.sqrt(items.length) * 30);
    for (const it of items) {
      const old = this._pos.get(it.key);
      if (old && old !== it) { it.x = old.x; it.y = old.y; }
      if (it.x == null || Number.isNaN(it.x)) {
        const rnd = rng(hash32(it.key));
        const s = it.seed;
        if (s) { const a = rnd() * 6.2832, d = Math.sqrt(rnd()) * Math.max(4, s.r * 0.7); it.x = s.x + Math.cos(a) * d; it.y = s.y + Math.sin(a) * d; }
        else { const a = rnd() * 6.2832, d = Math.sqrt(rnd()) * rootR; it.x = Math.cos(a) * d; it.y = Math.sin(a) * d; }
      }
      it.vx = it.vx || 0; it.vy = it.vy || 0;
    }
    this._pos = new Map(items.map((i) => [i.key, i]));
    this.deg = new Float32Array(items.length);
    for (const l of this.links) { this.deg[l.a]++; this.deg[l.b]++; }
    this._build();
  }

  _build() {
    // group tree from the item paths
    const groups = new Map(); const root = { key: '', parent: null, depth: 0, children: [], leaves: [], x: 0, y: 0, r: 0 };
    groups.set('', root);
    const gp = (path, n) => { // group for the first n entries of path
      if (n === 0) return root; const k = path[n - 1];
      let g = groups.get(k);
      if (!g) { g = { key: k, parent: gp(path, n - 1), depth: n, children: [], leaves: [], x: 0, y: 0, r: 0 }; groups.set(k, g); g.parent.children.push(g); }
      return g;
    };
    for (const it of this.items) {
      const g = gp(it.path, it.path.length); g.children.push(it); it.group = g;
      for (let p = g; p; p = p.parent) p.leaves.push(it);
    }
    this.groups = groups; this._root = root;
    this._order = [...groups.values()].sort((a, b) => b.depth - a.depth);
  }

  group(key) {
    const g = this.groups.get(key); if (!g) return null;
    const q = this.rects && this.rects.get(key);
    if (q) return { x: (q.x0 + q.x1) / 2, y: (q.y0 + q.y1) / 2, r: Math.hypot(q.x1 - q.x0, q.y1 - q.y0) / 2, n: g.leaves.length, rect: q };
    return { x: g.x, y: g.y, r: g.r, n: g.leaves.length };
  }
  // static layouts (layered, grid): positions come from arrange(); the force simulation stays off
  setStatic(rects) { this.rects = rects || new Map(); this.alpha = 0; for (const it of this.items) it.vx = it.vy = 0; for (const g of this.groups.values()) { const q = this.rects.get(g.key); if (q) { g.x = (q.x0 + q.x1) / 2; g.y = (q.y0 + q.y1) / 2; g.r = Math.hypot(q.x1 - q.x0, q.y1 - q.y0) / 2; } } }
  clearStatic() { this.rects = null; }

  wake(a) { this.alpha = Math.max(this.alpha, a); }
  get active() { return this.alpha > ALPHA_MIN; }

  _stats() {
    for (const g of this._order) {
      if (!g.leaves.length) continue;
      let sx = 0, sy = 0; for (const l of g.leaves) { sx += l.x; sy += l.y; }
      g.x = sx / g.leaves.length; g.y = sy / g.leaves.length;
      let r = 0; for (const l of g.leaves) { const d = Math.hypot(l.x - g.x, l.y - g.y) + l.r; if (d > r) r = d; }
      g.r = r + (g.key ? 16 : 0);
    }
  }

  step() {
    const items = this.items, n = items.length;
    if (!n) { this.alpha = 0; return false; }
    const a = this.alpha;
    this._stats();
    const fx = new Float32Array(n), fy = new Float32Array(n);
    const idx = new Map(); items.forEach((it, i) => idx.set(it, i));
    // links
    for (const l of this.links) {
      const p = items[l.a], q = items[l.b];
      let dx = q.x - p.x, dy = q.y - p.y; let d = Math.hypot(dx, dy) || 0.01;
      const L = p.r + q.r + 46;
      const same = p.group === q.group;
      const k = (same ? 0.16 : 0.05) / Math.sqrt(Math.min(this.deg[l.a], this.deg[l.b]) || 1);
      const f = (d - L) * k * a; dx /= d; dy /= d;
      fx[l.a] += dx * f; fy[l.a] += dy * f; fx[l.b] -= dx * f; fy[l.b] -= dy * f;
    }
    // repulsion of the children of every group (leaves are circles, sub-groups move as one)
    for (const g of this._order) {
      const ch = g.children, m = ch.length;
      for (let i = 0; i < m; i++) {
        const A = ch[i], Ag = !!A.leaves, ax = A.x, ay = A.y, ar = A.r;
        for (let j = i + 1; j < m; j++) {
          const B = ch[j];
          let dx = B.x - ax, dy = B.y - ay; let d2 = dx * dx + dy * dy;
          const minD = ar + B.r + 10;
          if (d2 > 240000 && d2 > minD * minD * 9) continue;
          let d = Math.sqrt(d2);
          if (d < 0.01) { dx = ((i * 7 + j) % 5) - 2 + 0.5; dy = ((i + j * 3) % 5) - 2 + 0.3; d = Math.hypot(dx, dy); }
          dx /= d; dy /= d;
          let f = 5.5 * Math.sqrt(ar * B.r) / (d + 20) * a;
          if (d < minD) f += (minD - d) * 0.5 * (0.5 + 0.5 * a);
          if (Ag) { for (const l of A.leaves) { const k = idx.get(l); fx[k] -= dx * f; fy[k] -= dy * f; } } else { const k = idx.get(A); fx[k] -= dx * f; fy[k] -= dy * f; }
          if (B.leaves) { for (const l of B.leaves) { const k = idx.get(l); fx[k] += dx * f; fy[k] += dy * f; } } else { const k = idx.get(B); fx[k] += dx * f; fy[k] += dy * f; }
        }
      }
    }
    // cohesion of expanded clusters
    for (const g of this._order) {
      if (!g.key) continue;
      const k = 0.05 * a;
      for (const l of g.leaves) { const i = idx.get(l); fx[i] += (g.x - l.x) * k; fy[i] += (g.y - l.y) * k; }
    }
    // gravity of the top-level entities, flow columns
    const root = this._root;
    for (const c of root.children) {
      const asp = Math.min(2.5, this.aspect || 1), kx = 0.016 * a / asp, ky = 0.016 * a * asp;
      const ls = c.leaves || [c];
      for (const l of ls) { const i = idx.get(l); fx[i] -= c.x * kx; fy[i] -= c.y * ky; }
    }
    if (this.rank) {
      let mx = 0, cnt = 0; for (let i = 0; i < n; i++) if (this.rank[i] != null) { mx += items[i].x - this.rank[i] * this.flowGap; cnt++; }
      const x0 = cnt ? mx / cnt : 0;
      for (let i = 0; i < n; i++) if (this.rank[i] != null) fx[i] += (x0 + this.rank[i] * this.flowGap - items[i].x) * (items[i].noflow ? 0.03 : 0.3) * (0.5 + 0.5 * a);
    }
    for (let i = 0; i < n; i++) {
      const it = items[i];
      if (it.pin) { it.vx = it.vy = 0; continue; }
      it.vx = (it.vx + fx[i]) * 0.62; it.vy = (it.vy + fy[i]) * 0.62;
      const sp = Math.hypot(it.vx, it.vy); if (sp > 40) { it.vx *= 40 / sp; it.vy *= 40 / sp; }
      it.x += it.vx; it.y += it.vy;
    }
    this.alpha *= DECAY;
    if (this.alpha <= ALPHA_MIN) { this.alpha = 0; for (const it of items) it.vx = it.vy = 0; this._relax(30); this._stats(); return false; }
    return true;
  }

  // pull overlapping circles apart (children of each group; a sub-group moves as one piece)
  _relax(iters) {
    for (let t = 0; t < iters; t++) {
      this._stats(); let moved = false;
      for (const g of this._order) {
        const ch = g.children, m = ch.length;
        for (let i = 0; i < m; i++) for (let j = i + 1; j < m; j++) {
          const A = ch[i], B = ch[j]; let dx = B.x - A.x, dy = B.y - A.y; let d = Math.hypot(dx, dy);
          const minD = A.r + B.r + 4; if (d >= minD) continue;
          if (d < 0.01) { dx = 1; dy = 0.3; d = Math.hypot(dx, dy); }
          const push = (minD - d) / 2 * 0.8; dx /= d; dy /= d; moved = true;
          for (const l of A.leaves || [A]) { if (!l.pin) { l.x -= dx * push; l.y -= dy * push; } }
          for (const l of B.leaves || [B]) { if (!l.pin) { l.x += dx * push; l.y += dy * push; } }
        }
      }
      if (!moved) break;
    }
  }

  run(steps) { let i = 0; while (i++ < steps && this.step()); return this.alpha; }

  // bounding box of the items (or of the given keys)
  bounds(keys) {
    let x0 = Infinity, y0 = Infinity, x1 = -Infinity, y1 = -Infinity;
    for (const it of this.items) {
      if (keys && !keys.has(it.key)) continue;
      const hw = (it.w || it.r * 2) / 2, hh = (it.h || it.r * 2) / 2;
      x0 = Math.min(x0, it.x - hw); y0 = Math.min(y0, it.y - hh); x1 = Math.max(x1, it.x + hw); y1 = Math.max(y1, it.y + hh);
    }
    if (!keys && this.rects) for (const q of this.rects.values()) { x0 = Math.min(x0, q.x0); y0 = Math.min(y0, q.y0); x1 = Math.max(x1, q.x1); y1 = Math.max(y1, q.y1); }
    return x0 === Infinity ? null : { x0, y0, x1, y1 };
  }
}

// Longest-path rank of each item along the given links (source left, sink right); cycles are cut.
export function flowRanks(count, links) {
  const out = Array.from({ length: count }, () => []), indeg = new Int32Array(count), inv = Array.from({ length: count }, () => []);
  const has = new Uint8Array(count);
  for (const l of links) { if (l.a === l.b) continue; out[l.a].push(l.b); inv[l.b].push(l.a); has[l.a] = has[l.b] = 1; }
  // DFS to find back edges, then relax on the acyclic remainder
  const state = new Uint8Array(count), back = new Set();
  for (let s = 0; s < count; s++) {
    if (state[s] || !has[s]) continue;
    const stack = [[s, 0]]; state[s] = 1;
    while (stack.length) {
      const top = stack[stack.length - 1], u = top[0];
      if (top[1] < out[u].length) { const v = out[u][top[1]++]; if (state[v] === 1) back.add(u * count + v); else if (!state[v]) { state[v] = 1; stack.push([v, 0]); } }
      else { state[u] = 2; stack.pop(); }
    }
  }
  const rank = new Array(count).fill(null);
  for (let i = 0; i < count; i++) if (has[i]) rank[i] = 0;
  for (const l of links) if (l.a !== l.b && !back.has(l.a * count + l.b)) indeg[l.b]++;
  const q = []; for (let i = 0; i < count; i++) if (has[i] && !indeg[i]) q.push(i);
  while (q.length) {
    const u = q.shift();
    for (const v of out[u]) { if (back.has(u * count + v)) continue; if (rank[v] < rank[u] + 1) rank[v] = rank[u] + 1; if (--indeg[v] === 0) q.push(v); }
  }
  return rank;
}

// ---------- static layouts: layered (a block diagram) and grid ----------
// arrange(items, links, {mode: 'layered' | 'grid', dir: 'right' | 'down', aspect})
//   items  [{w, h, path, key, sort?}]  positioned in place (x, y = centre); w and h are the footprint in world units
//   links  [{a, b}]                    directed, indices into items; they decide the layers and are routed
// Every expanded cluster (a `path` entry) is laid out as a block of its own, children inside, and edges between the
// children of one block are lifted to that block. Layered: longest-path layers (cycles cut, sources pulled next to their
// first target), dummy nodes for edges that span layers, barycentre ordering, then a span coordinate that follows the
// neighbours; things with no link go in a grid under the layers. Grid: tidy rows and columns per block.
// Returns {rects: Map(groupKey -> {x0,y0,x1,y1}), routes: Map('a>b' -> [[x, y], ...]), bounds}. The routes are right-angled
// polylines that run through the gaps between layers (one track per edge in a gap), so they do not cross the boxes of other
// layers; the first and last piece of an edge that enters or leaves a nested block may still cross its siblings.
export function arrange(items, links, o = {}) {
  const right = o.dir !== 'down', grid = o.mode === 'grid', aspect = Math.max(0.5, Math.min(4, o.aspect || 1.4));
  const GAP = grid ? 34 : 16, PAD = 14, HEAD = 20, LGAP = 54, MAX_DUMMY = 4000;
  let nid = 0, dummies = 0;
  const root = { id: nid++, key: '', kids: [], parent: null, isGroup: true };
  const groups = new Map([['', root]]);
  const gOf = (path, n) => {
    if (!n) return root; const k = path[n - 1]; let g = groups.get(k);
    if (!g) { g = { id: nid++, key: k, kids: [], parent: gOf(path, n - 1), isGroup: true }; groups.set(k, g); g.parent.kids.push(g); }
    return g;
  };
  const nodes = items.map((it, i) => { const p = it.path || []; const g = gOf(p, p.length); const n = { id: nid++, item: it, i, parent: g, w: it.w || it.r * 2 || 10, h: it.h || it.r * 2 || 10 }; g.kids.push(n); return n; });
  const chain = (n) => { const c = []; for (let x = n; x && x.parent; x = x.parent) c.push(x); return c.reverse(); };
  for (const l of links) {
    if (l.a === l.b) continue;
    const ca = chain(nodes[l.a]), cb = chain(nodes[l.b]); let d = 0;
    while (d < ca.length && d < cb.length && ca[d] === cb[d]) d++;
    if (d >= ca.length || d >= cb.length) continue;
    const g = d ? ca[d - 1] : root, k = ca[d].id + ',' + cb[d].id; if (!g.edges) g.edges = new Map();
    let e = g.edges.get(k); if (!e) { e = { a: ca[d], b: cb[d], links: [] }; g.edges.set(k, e); }
    e.links.push(l);
  }
  const cmp = (x, y) => (x.isGroup !== y.isGroup ? (x.isGroup ? -1 : 1) : x.isGroup ? y.count - x.count : String(x.item.sort ?? x.item.key) < String(y.item.sort ?? y.item.key) ? -1 : 1);

  // rows and columns; each box is centred in its cell
  function pack(list, asp) {
    const n = list.length; if (!n) return { w: 0, h: 0 };
    let sw = 0, sh = 0; for (const k of list) { sw += k.w; sh += k.h; }
    const cols = Math.max(1, Math.min(n, Math.round(Math.sqrt(n * asp * (sh / n + GAP) / (sw / n + GAP))))), rows = Math.ceil(n / cols);
    const cw = new Array(cols).fill(0), rh = new Array(rows).fill(0);
    list.forEach((k, i) => { const c = i % cols, r = (i / cols) | 0; cw[c] = Math.max(cw[c], k.w); rh[r] = Math.max(rh[r], k.h); });
    const cx = [0], ry = [0]; for (let c = 0; c < cols; c++) cx.push(cx[c] + cw[c] + GAP); for (let r = 0; r < rows; r++) ry.push(ry[r] + rh[r] + GAP);
    const cell = new Map();
    list.forEach((k, i) => { const c = i % cols, r = (i / cols) | 0; k.ox = cx[c] + (cw[c] - k.w) / 2; k.oy = ry[r] + (rh[r] - k.h) / 2; cell.set(k, [c, r]); });
    return { w: cx[cols] - GAP, h: ry[rows] - GAP, cx, ry, cols, rows, cell };
  }
  const tu = (n) => (right ? n.w : n.h), sv = (n) => (right ? n.h : n.w);

  function layers(g) {
    const kids = g.kids, E = g.edges ? [...g.edges.values()] : [];
    const conn = new Set(); for (const e of E) { conn.add(e.a); conn.add(e.b); }
    const C = kids.filter((k) => conn.has(k)).sort(cmp), I = kids.filter((k) => !conn.has(k)).sort(cmp);
    let lw = 0, lh = 0;
    if (C.length) {
      const idx = new Map(C.map((k, i) => [k, i]));
      const rk = flowRanks(C.length, E.map((e) => ({ a: idx.get(e.a), b: idx.get(e.b) })));
      const succMin = new Array(C.length).fill(Infinity), hasPred = new Uint8Array(C.length);
      for (const e of E) { const a = idx.get(e.a), b = idx.get(e.b); if (rk[a] < rk[b]) { succMin[a] = Math.min(succMin[a], rk[b]); hasPred[b] = 1; } }
      for (let i = 0; i < C.length; i++) if (!hasPred[i] && succMin[i] < Infinity) rk[i] = succMin[i] - 1;
      C.forEach((k, i) => { k.rank = rk[i] || 0; k.up = []; k.down = []; k.dummy = false; });
      const R = Math.max(...C.map((k) => k.rank)) + 1, L = Array.from({ length: R }, () => []);
      C.forEach((k) => L[k.rank].push(k));
      const hops = Array.from({ length: R }, () => []);
      for (const e of E) {
        e.back = e.a.rank > e.b.rank; e.same = e.a.rank === e.b.rank;
        const lo = e.back ? e.b : e.a, hi = e.back ? e.a : e.b; e.seq = [lo];
        if (!e.same) {
          const span = hi.rank - lo.rank - 1;
          if (span > 0 && dummies + span <= MAX_DUMMY) for (let r = lo.rank + 1; r < hi.rank; r++) { const d = { id: nid++, dummy: true, rank: r, up: [], down: [], w: right ? 0 : 6, h: right ? 6 : 0 }; dummies++; L[r].push(d); e.seq.push(d); }
          e.seq.push(hi);
          e.hops = [];
          for (let s = 0; s + 1 < e.seq.length; s++) { const p = e.seq[s], q = e.seq[s + 1]; if (q.rank === p.rank + 1) { p.down.push(q); q.up.push(p); } const h = { r: p.rank, e, p, q }; e.hops.push(h); hops[p.rank].push(h); }
        }
      }
      // order inside layers: barycentre sweeps
      const setPos = () => L.forEach((l) => l.forEach((n, i) => { n.pos = i; }));
      const sweep = (l, nb) => { l.forEach((n, i) => { const ns = nb(n); n.bc = ns.length ? ns.reduce((a, x) => a + x.pos, 0) / ns.length : n.pos; n.ix = i; }); l.sort((a, b) => a.bc - b.bc || a.ix - b.ix); };
      setPos();
      for (let it = 0; it < 5; it++) {
        for (let r = 1; r < R; r++) { sweep(L[r], (n) => n.up); setPos(); }
        for (let r = R - 2; r >= 0; r--) { sweep(L[r], (n) => n.down); setPos(); }
      }
      // span coordinate (v): start stacked, then follow the neighbours, resolving overlaps from both sides
      const sep = (a, b) => (sv(a) + sv(b)) / 2 + (a.dummy || b.dummy ? 6 : GAP);
      for (const l of L) { let v = 0; l.forEach((n, i) => { v += i ? sep(l[i - 1], n) : sv(n) / 2; n.v = v; }); const mid = v / 2; l.forEach((n) => { n.v -= mid; }); }
      const settle = (l, nb) => {
        const d = l.map((n) => { const ns = nb(n); return ns.length ? ns.reduce((a, x) => a + x.v, 0) / ns.length : n.v; });
        const f = d.slice(), b = d.slice();
        for (let i = 1; i < l.length; i++) f[i] = Math.max(d[i], f[i - 1] + sep(l[i - 1], l[i]));
        for (let i = l.length - 2; i >= 0; i--) b[i] = Math.min(d[i], b[i + 1] - sep(l[i], l[i + 1]));
        l.forEach((n, i) => { n.v = (f[i] + b[i]) / 2; });
      };
      for (let it = 0; it < 4; it++) { for (let r = 1; r < R; r++) settle(L[r], (n) => n.up); for (let r = R - 2; r >= 0; r--) settle(L[r], (n) => n.down); }
      let vMin = Infinity, vMax = -Infinity; for (const l of L) for (const n of l) { vMin = Math.min(vMin, n.v - sv(n) / 2); vMax = Math.max(vMax, n.v + sv(n) / 2); }
      for (const l of L) for (const n of l) n.v -= vMin;
      // layer positions: a gap wide enough for the tracks of the edges that cross it
      const T = L.map((l) => Math.max(8, ...l.map((n) => (n.dummy ? 0 : tu(n)))));
      const U = []; let u = 0;
      for (let r = 0; r < R; r++) { U.push(u); u += T[r] + (r < R - 1 ? Math.min(160, Math.max(LGAP, 14 + 7 * hops[r].length)) : 0); }
      const W = (r) => U[r + 1] - U[r] - T[r];
      for (let r = 0; r < R - 1; r++) {
        const hs = hops[r].slice().sort((x, y) => (x.p.v + x.q.v) - (y.p.v + y.q.v) || x.e.a.id - y.e.a.id);
        hs.forEach((h, i) => { h.uj = U[r] + T[r] + W(r) * (i + 1) / (hs.length + 1); });
      }
      for (let r = 0; r < R; r++) for (const n of L[r]) { n.u = U[r] + T[r] / 2; if (!n.dummy) { n.cx = right ? n.u : n.v; n.cy = right ? n.v : n.u; n.ox = n.cx - n.w / 2; n.oy = n.cy - n.h / 2; } }
      lw = right ? u : vMax - vMin; lh = right ? vMax - vMin : u;
    }
    g.layered = E.length ? E : null;
    if (I.length) {
      const beside = !g.key && C.length && aspect > 1.3;   // in a wide area the unlinked things go to the right of the layers, else under them
      const b = pack(I, beside ? 0.5 : 1.6);
      if (beside) { const x0 = lw + 48; for (const k of I) k.ox += x0; lw = x0 + b.w; lh = Math.max(lh, b.h); }
      else { const y0 = C.length ? lh + 34 : 0; for (const k of I) k.oy += y0; lw = Math.max(lw, b.w); lh = y0 + b.h; }
    }
    return { w: lw, h: lh };
  }

  function place(g) {
    for (const k of g.kids) if (k.isGroup) place(k);
    g.count = g.kids.reduce((a, k) => a + (k.isGroup ? k.count : 1), 0);
    const r = grid ? pack(g.kids.slice().sort(cmp), g.parent ? 1.5 : aspect) : layers(g);
    if (grid) g.grid = r;
    if (g.key) { g.w = r.w + PAD * 2; g.h = r.h + PAD * 2 + HEAD; } else { g.w = r.w; g.h = r.h; }
  }
  place(root);

  // absolute positions
  const rects = new Map(), order = [];
  (function absolute(g, ax, ay) {
    const ox = g.key ? ax + PAD : ax, oy = g.key ? ay + PAD + HEAD : ay; g.ox0 = ox; g.oy0 = oy; order.push(g);
    if (g.key) rects.set(g.key, { x0: ax, y0: ay, x1: ax + g.w, y1: ay + g.h });
    for (const k of g.kids) {
      const x = ox + k.ox, y = oy + k.oy; k.ax = x; k.ay = y;
      if (k.isGroup) absolute(k, x, y); else { k.item.x = x + k.w / 2; k.item.y = y + k.h / 2; }
    }
  })(root, 0, 0);

  // routes: right-angled polylines through the gaps between layers
  const routes = new Map();
  if (!grid) for (const g of order) {
    if (!g.layered) continue;
    const ou = right ? g.ox0 : g.oy0, ov = right ? g.oy0 : g.ox0;
    const au = (it) => (right ? it.x : it.y), av = (it) => (right ? it.y : it.x), tn = (it) => (right ? it.w : it.h);
    for (const e of g.layered) for (const l of e.links) {
      const A = items[l.a], B = items[l.b]; let p;
      if (e.same) { const x = Math.max(au(A) + tn(A) / 2, au(B) + tn(B) / 2) + 12; p = [[au(A) + tn(A) / 2, av(A)], [x, av(A)], [x, av(B)], [au(B) + tn(B) / 2, av(B)]]; }
      else {
        const lo = e.back ? B : A, hi = e.back ? A : B; p = [[au(lo) + tn(lo) / 2, av(lo)]];
        for (let s = 0; s < e.hops.length; s++) {
          const h = e.hops[s], uj = ou + h.uj, v0 = s === 0 ? av(lo) : ov + h.p.v, v1 = s === e.hops.length - 1 ? av(hi) : ov + h.q.v;
          p.push([uj, v0], [uj, v1]);
        }
        p.push([au(hi) - tn(hi) / 2, av(hi)]);
        if (e.back) p.reverse();
      }
      const xy = p.map(([u, v]) => (right ? [u, v] : [v, u])), out = [];
      for (const q of xy) {
        const m = out.length; if (m && Math.abs(out[m - 1][0] - q[0]) < 0.01 && Math.abs(out[m - 1][1] - q[1]) < 0.01) continue;
        if (m > 1) { const a = out[m - 2], b = out[m - 1]; if ((Math.abs(a[0] - b[0]) < 0.01 && Math.abs(b[0] - q[0]) < 0.01) || (Math.abs(a[1] - b[1]) < 0.01 && Math.abs(b[1] - q[1]) < 0.01)) { out[m - 1] = q; continue; } }
        out.push(q);
      }
      routes.set(l.a + '>' + l.b, out);
    }
  }
  // grid: right-angled routes through the gutters between rows and columns, ports spread along the sides, parallel runs on tracks
  if (grid) {
    const sideOf = (a, b) => (a[1] === b[1] ? (a[0] < b[0] ? 'R' : 'L') : (a[1] < b[1] ? 'B' : 'T'));
    const clean = (p) => { const out = []; for (const q of p) { const m = out.length; if (m && Math.abs(out[m - 1][0] - q[0]) < 0.01 && Math.abs(out[m - 1][1] - q[1]) < 0.01) continue; if (m > 1) { const a = out[m - 2], b = out[m - 1]; if ((Math.abs(a[0] - b[0]) < 0.01 && Math.abs(b[0] - q[0]) < 0.01) || (Math.abs(a[1] - b[1]) < 0.01 && Math.abs(b[1] - q[1]) < 0.01)) { out[m - 1] = q; continue; } } out.push(q); } return out; };
    for (const g of order) {
      const G = g.grid; if (!G || !g.edges) continue;
      const gx = (i) => g.ox0 + G.cx[i] - GAP / 2, gy = (i) => g.oy0 + G.ry[i] - GAP / 2;
      const polys = [];
      for (const e of g.edges.values()) {
        const ca = G.cell.get(e.a), cb = G.cell.get(e.b); if (!ca || !cb) continue;
        for (const l of e.links) {
          const A = items[l.a], B = items[l.b], ax = A.x, ay = A.y, bx = B.x, by = B.y, ahw = A.w / 2, ahh = A.h / 2, bhw = B.w / 2, bhh = B.h / 2;
          const [c1, r1] = ca, [c2, r2] = cb; let p;
          if (r1 === r2) {
            if (Math.abs(c1 - c2) === 1) { const x = gx(Math.max(c1, c2)), sg = c1 < c2 ? 1 : -1; p = [[ax + sg * ahw, ay], [x, ay], [x, by], [bx - sg * bhw, by]]; }
            else { const fwd = c1 < c2, y = fwd ? gy(r1) : gy(r1 + 1), sa = fwd ? -1 : 1; p = [[ax, ay + sa * ahh], [ax, y], [bx, y], [bx, by + sa * bhh]]; }
          } else if (c1 === c2) {
            if (Math.abs(r1 - r2) === 1) { const y = gy(Math.max(r1, r2)), sg = r1 < r2 ? 1 : -1; p = [[ax, ay + sg * ahh], [ax, y], [bx, y], [bx, by - sg * bhh]]; }
            else { const sg = r1 < r2 ? 1 : -1, x = sg > 0 ? gx(c1 + 1) : gx(c1); p = [[ax + sg * ahw, ay], [x, ay], [x, by], [bx + sg * bhw, by]]; }
          } else {
            const down = r2 > r1, sa = down ? 1 : -1, y1 = down ? gy(r1 + 1) : gy(r1);
            if (Math.abs(r2 - r1) === 1) p = [[ax, ay + sa * ahh], [ax, y1], [bx, y1], [bx, by - sa * bhh]];
            else { const x = c1 < c2 ? gx(c2) : gx(c2 + 1), y2 = down ? gy(r2) : gy(r2 + 1); p = [[ax, ay + sa * ahh], [ax, y1], [x, y1], [x, y2], [bx, y2], [bx, by - sa * bhh]]; }
          }
          polys.push({ l, p });
        }
      }
      // ports: edges that meet on one side of a box are spread along it, ordered by where they go
      const ports = new Map();
      for (const q of polys) {
        const n = q.p.length;
        for (const [end, a, b, far, it] of [[0, q.p[0], q.p[1], q.p[n - 1], items[q.l.a]], [1, q.p[n - 1], q.p[n - 2], q.p[0], items[q.l.b]]]) {
          const side = sideOf(a, b), key = (end ? q.l.b : q.l.a) + side; let L = ports.get(key); if (!L) ports.set(key, L = { side, it, list: [] });
          L.list.push({ q, end, far: side === 'T' || side === 'B' ? far[0] : far[1] });
        }
      }
      for (const L of ports.values()) {
        const m = L.list.length; if (m < 2) continue;
        L.list.sort((a, b) => a.far - b.far);
        const ext = L.side === 'T' || L.side === 'B' ? L.it.w : L.it.h, step = Math.min(7, ext * 0.8 / (m - 1));
        L.list.forEach((e, i) => {
          const off = (i - (m - 1) / 2) * step, p = e.q.p, n = p.length, i0 = e.end ? n - 1 : 0, i1 = e.end ? n - 2 : 1, k = L.side === 'T' || L.side === 'B' ? 0 : 1;
          p[i0][k] += off; p[i1][k] += off;
        });
      }
      // tracks: runs that lie in the same gutter and overlap get their own line
      const runs = new Map();
      for (const q of polys) {
        const p = q.p;
        for (let i = 1; i + 2 < p.length; i++) {
          const a = p[i], b = p[i + 1], hz = Math.abs(a[1] - b[1]) < 0.01, k = hz ? 1 : 0, key = (hz ? 'h' : 'v') + Math.round(a[k]);
          let L = runs.get(key); if (!L) runs.set(key, L = []);
          L.push({ a, b, k, lo: Math.min(a[1 - k], b[1 - k]), hi: Math.max(a[1 - k], b[1 - k]), base: a[k] });
        }
      }
      for (const L of runs.values()) {
        if (L.length < 2) continue;
        L.sort((x, y) => x.lo - y.lo || x.hi - y.hi);
        const ends = []; for (const r of L) { let t = ends.findIndex((e) => e < r.lo - 2); if (t < 0) { t = ends.length; ends.push(0); } ends[t] = r.hi; r.t = t; }
        const n = ends.length, step = Math.min(5, (GAP - 10) / n), mid = L[0].base;
        for (const r of L) { const v = mid + (r.t - (n - 1) / 2) * step; r.a[r.k] = v; r.b[r.k] = v; }
      }
      for (const q of polys) routes.set(q.l.a + '>' + q.l.b, clean(q.p));
    }
  }
  let x0 = Infinity, y0 = Infinity, x1 = -Infinity, y1 = -Infinity;
  for (const n of nodes) { x0 = Math.min(x0, n.item.x - n.w / 2); y0 = Math.min(y0, n.item.y - n.h / 2); x1 = Math.max(x1, n.item.x + n.w / 2); y1 = Math.max(y1, n.item.y + n.h / 2); }
  return { rects, routes, bounds: x0 === Infinity ? null : { x0, y0, x1, y1 } };
}
