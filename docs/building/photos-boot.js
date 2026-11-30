// The camera, before it is used: the part of the pictures feature that is there from the start and is small.
// It makes the camera button, the shortcuts, the commands, the terminal words, the stand-in for app.photos and the handheld CAMERA
// instrument. Nothing here reads IndexedDB or imports photos.js: the first use does (app.photos.load()). See photos.js for the rest.
//   P         take a picture of the 3D view (also in first person)          Shift+P   freeze the view and draw on it
//   button    the camera at the right edge of the 3D view: click takes a picture, the arrow opens the menu (photos, options)
//   first person: the Camera on the second page of the hotbar; left click takes a picture, the right button held zooms first
import * as THREE from 'three';
import { app } from './app.js';
import { t } from './i18n.js';
import { defineCommands } from './commands.js';

const OPTS_KEY = 'reteBuilding.photos.opts.v1';
const optsNow = () => { try { return JSON.parse(localStorage.getItem(OPTS_KEY) || '{}'); } catch { return {}; } };
let loadP = null;
const load = () => loadP || (loadP = import('./photos.js').then(m => { m.initPhotos(); return app.photos; }).catch(e => { loadP = null; throw e; }));

const SVG = d => `<svg viewBox="0 0 24 24" width="18" height="18" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">${d}</svg>`;
export const CAMERA_ICON = '<path d="M4 8h3l1.5-2.5h7L17 8h3a1 1 0 0 1 1 1v9a1 1 0 0 1-1 1H4a1 1 0 0 1-1-1V9a1 1 0 0 1 1-1z"/><circle cx="12" cy="13" r="3.6"/>';
const CSS = `
#photoBtn{position:absolute;right:14px;bottom:150px;z-index:8;display:flex;border:1px solid var(--line);border-radius:12px;background:var(--overlay);backdrop-filter:blur(6px);overflow:hidden}
#photoBtn button{width:36px;height:34px;display:grid;place-items:center;border:0;border-radius:0;background:transparent;color:var(--ink);cursor:pointer;padding:0}
#photoBtn button:hover{background:var(--accent-weak)} #photoBtn button:focus-visible{outline:2px solid var(--accent);outline-offset:-2px}
#photoBtn .pb-more{width:22px;border-left:1px solid var(--line);font-size:10px;color:var(--ink2)}
#photoBtn.busy .pb-main{opacity:.55}
@media (max-width:640px){#photoBtn{bottom:136px}}
`;

export function initPhotosBoot() {
  if (app.photos) return app.photos;
  const lazy = name => (...a) => load().then(p => p[name](...a));
  // the stand-in: reading it is free, using it loads photos.js and the real methods take its place
  app.photos = { stub: true, editing: false, modal: null, load, ...Object.fromEntries(['take', 'draw', 'list', 'get', 'remove', 'removeAll', 'open', 'gallery', 'menu', 'restoreView', 'retake', 'export', 'annotate', 'addShapes', 'compare', 'stats', 'importImage', 'exportAll', 'options', 'caption'].map(n => [n, lazy(n)])) };

  // the keys of a modal piece (the editor, the compare view) come first, before the walker's and the page's: this listener is registered before theirs
  addEventListener('keydown', e => { const m = app.photos && app.photos.modal; if (m) m(e); }, true);

  const st = document.createElement('style'); st.textContent = CSS; document.head.appendChild(st);
  const stage = document.getElementById('stage');
  if (stage && !document.getElementById('photoBtn')) {
    const box = document.createElement('div'); box.id = 'photoBtn'; box.setAttribute('role', 'group'); box.setAttribute('aria-label', t('Camera'));
    box.innerHTML = `<button type="button" class="pb-main" title="${t('Take a picture')} (P)" aria-label="${t('Take a picture')}">${SVG(CAMERA_ICON)}</button><button type="button" class="pb-more" title="${t('Photos and options')}" aria-label="${t('Photos and options')}" aria-haspopup="menu" aria-expanded="false">▾</button>`;
    stage.appendChild(box);
    const main = box.querySelector('.pb-main'), more = box.querySelector('.pb-more');
    main.addEventListener('click', e => { e.stopPropagation(); app.photos.take({ source: 'button' }).catch(err => app.notify && app.notify(String(err.message || err))); });
    more.addEventListener('click', e => { e.stopPropagation(); app.photos.menu(more); });
    for (const b of [main, more]) b.addEventListener('pointerdown', e => e.stopPropagation());
    app.photos.button = box;
  }

  defineCommands([
    { id: 'photo.take', title: 'Take a picture', group: 'Tools', keys: 'P', inWalk: true, run: () => app.photos.take({ source: 'command' }) },
    { id: 'photo.draw', title: 'Draw on the view', group: 'Tools', keys: 'Shift+P', inWalk: true, run: () => app.photos.draw() },
    { id: 'photo.gallery', title: 'Photos', group: 'Tools', run: () => app.photos.gallery(true) },
    { id: 'photo.deleteAll', title: 'Delete all photos', group: 'Tools', run: () => app.photos.removeAll() },
  ]);

  // the terminal: photo [name] takes one; photo open|export|view|retake|delete <n>; photo draw; photos lists
  const reg = () => {
    if (!app.terminal || !app.terminal.register) return false;
    const P = async () => load();
    app.terminal.register({ name: 'photo', group: 'Tools', summary: t('Take a picture of the view, or open, export or delete one'), usage: 'photo [name] | photo draw | photo open|export|view|retake|delete <n>',
      async run(args, io) {
        const p = await P(), w = args._ || [], v = (w[0] || '').toLowerCase();
        const pick = async () => { const l = await p.list(); const n = +w[1]; const r = Number.isInteger(n) ? l[n - 1] : l.find(x => x.id === w[1]); if (!r) { io.error(t('No picture "{n}".', { n: w[1] ?? '' }), t('photos lists them.')); return null; } return r; };
        if (v === 'draw') { await p.draw(); io.ok(t('The editor is open on the frozen view.')); return; }
        if (['open', 'export', 'view', 'retake', 'delete'].includes(v)) {
          const r = await pick(); if (!r) return;
          if (v === 'open') { await p.open(r.id); io.ok(r.name); }
          else if (v === 'export') { const b = await p.export(r.id, { annotated: true, caption: !!args.flags.caption, download: true }); io.ok(r.name + ' · ' + Math.round(b.size / 1024) + ' KB'); }
          else if (v === 'view') { await p.restoreView(r.id); io.ok(t('Back at the view of "{name}".', { name: r.name })); }
          else if (v === 'retake') { const n = await p.retake(r.id); io.ok(n.name); }
          else { await p.remove(r.id); io.ok(t('Deleted "{name}".', { name: r.name })); }
          return;
        }
        const r = await p.take({ name: args.raw || w.join(' ') || undefined, source: 'terminal' });
        io.ok(t('Picture taken: {name} ({w}×{h})', { name: r.name, w: r.width, h: r.height })); io.data = { id: r.id, name: r.name, width: r.width, height: r.height };
      } });
    app.terminal.register({ name: 'photos', group: 'Tools', summary: t('List the pictures'), usage: 'photos',
      async run(args, io) {
        const p = await P(), l = await p.list(), s = await p.stats();
        if (!l.length) { io.dim(t('No pictures yet. photo takes one.')); return; }
        io.table(['#', t('Name'), t('Taken'), t('Room'), t('Size')], l.map((r, i) => ({ n: i + 1, name: r.name, at: new Date(r.taken).toLocaleString(app.i18n.locale), room: (r.meta && r.meta.roomName) || '', size: r.width + '×' + r.height })), { keys: ['n', 'name', 'at', 'room', 'size'], onRow: r => p.open(l[r.n - 1].id) });
        io.dim(t('{n} pictures, {mb} MB in this browser.', { n: s.count, mb: (s.bytes / 1048576).toFixed(1) }));
      } });
    return true;
  };
  if (!reg()) app.on('ready', reg);

  // the hand-held instrument is registered when the hotbar exists (first person has been entered once)
  const tryTool = () => {
    if (app.photos.toolRegistered || !app.tools || typeof app.tools.register !== 'function') return;
    try { app.tools.register(cameraTool()); app.photos.toolRegistered = true; } catch (e) { console.warn('[building] the camera instrument did not register', e); }
  };
  tryTool(); app.on('mode', tryTool); app.on('tool', tryTool);
  return app.photos;
}

// ---------- the handheld camera: a body, a lens and a rear screen that shows what the picture will be ----------
function cameraTool() {
  const pv = { canvas: null, g: null, tex: null, W: 384, H: 288, t: 0, hold: null };
  const reduced = () => { try { return matchMedia('(prefers-reduced-motion: reduce)').matches; } catch { return false; } };
  const build = () => {
    const g = new THREE.Group(), mat = (c, r = 0.5, m = 0.2) => new THREE.MeshStandardMaterial({ color: c, roughness: r, metalness: m });
    const box = (w, h, l, x, y, z, c) => { const m = new THREE.Mesh(new THREE.BoxGeometry(w, h, l), mat(c)); m.position.set(x, y, z); g.add(m); return m; };
    const cyl = (r, len, x, y, z, c, r2 = r) => { const m = new THREE.Mesh(new THREE.CylinderGeometry(r2, r, len, 20), mat(c, 0.35, 0.5)); m.rotation.x = Math.PI / 2; m.position.set(x, y, z); g.add(m); return m; };
    box(0.115, 0.04, 0.075, 0, 0, 0, '#2a2f36'); box(0.117, 0.008, 0.077, 0, 0.017, 0, '#7c8696');
    box(0.03, 0.012, 0.02, -0.03, 0.026, -0.02, '#2a2f36');                        // viewfinder hump
    cyl(0.011, 0.01, 0.04, 0.026, -0.02, '#d33');                                  // shutter button (a short barrel)
    box(0.025, 0.03, 0.03, 0.045, -0.005, 0.01, '#20242a');                        // grip
    cyl(0.024, 0.036, 0, 0, -0.056, '#1a1d22', 0.026); cyl(0.019, 0.01, 0, 0, -0.077, '#5b6a7e');
    const glass = new THREE.Mesh(new THREE.CircleGeometry(0.015, 20), new THREE.MeshBasicMaterial({ color: 0x24406a, toneMapped: false })); glass.position.set(0, 0, -0.0826); glass.rotation.y = Math.PI; g.add(glass);
    pv.canvas = document.createElement('canvas'); pv.canvas.width = pv.W; pv.canvas.height = pv.H; pv.g = pv.canvas.getContext('2d');
    pv.tex = new THREE.CanvasTexture(pv.canvas); pv.tex.colorSpace = THREE.SRGBColorSpace; pv.tex.anisotropy = 4;
    pv.g.fillStyle = '#07121a'; pv.g.fillRect(0, 0, pv.W, pv.H);
    box(0.066, 0.003, 0.05, -0.012, 0.0215, 0.012, '#14181d');
    const scr = new THREE.Mesh(new THREE.PlaneGeometry(0.06, 0.045), new THREE.MeshBasicMaterial({ map: pv.tex, toneMapped: false }));
    scr.rotation.x = -Math.PI / 2; scr.position.set(-0.012, 0.0234, 0.012); g.add(scr);
    return { group: g, screen: null, glow: null, kind: 'camera', lens: [0, 0, -0.084], scale: 1.05, tilt: 0.95, raise: { c: [-0.012, 0.0234, 0.012], w: 0.06, h: 0.045 } };
  };
  const ratioOf = (o, w, h) => { const r = { '4:3': 4 / 3, '16:9': 16 / 9, '1:1': 1 }[o.ratio]; return r || w / h; };
  const paint = (raised = 0) => {
    const now = performance.now(); if (!pv.g) return;
    if (pv.hold && now > pv.hold.until) pv.hold = null;
    if (!pv.hold && !raised && now - pv.t < 110) return; pv.t = now;   // raised to the face: every frame, it is the viewfinder
    const g = pv.g, W = pv.W, H = pv.H, cv = app.renderer.domElement, o = optsNow();
    g.fillStyle = '#05080c'; g.fillRect(0, 0, W, H);
    const cw = cv.width, ch = cv.height; if (!cw || !ch) return;
    const ra = ratioOf(o, cw, ch); let sw = cw, sh = cw / ra; if (sh > ch) { sh = ch; sw = ch * ra; }
    const sx = (cw - sw) / 2, sy = (ch - sh) / 2;
    let dw = W, dh = W / ra; if (dh > H) { dh = H; dw = H * ra; } const dx = (W - dw) / 2, dy = (H - dh) / 2;
    try { g.drawImage(cv, sx, sy, sw, sh, dx, dy, dw, dh); } catch { /* the canvas is not ready */ }
    g.strokeStyle = 'rgba(255,255,255,.35)'; g.lineWidth = 1; g.beginPath();
    for (const f of [1 / 3, 2 / 3]) { g.moveTo(dx + dw * f, dy); g.lineTo(dx + dw * f, dy + dh); g.moveTo(dx, dy + dh * f); g.lineTo(dx + dw, dy + dh * f); } g.stroke();
    g.strokeStyle = '#fff'; g.lineWidth = 2; const c = 12; g.beginPath();   // corner brackets
    for (const [x, y, sx2, sy2] of [[dx + 4, dy + 4, 1, 1], [dx + dw - 4, dy + 4, -1, 1], [dx + 4, dy + dh - 4, 1, -1], [dx + dw - 4, dy + dh - 4, -1, -1]]) { g.moveTo(x, y + sy2 * c); g.lineTo(x, y); g.lineTo(x + sx2 * c, y); } g.stroke();
    // the viewfinder: a centre mark and the zoom the lens has now (the field of view against the walking 70 degrees)
    { const mx = W / 2, my = H / 2; g.strokeStyle = 'rgba(255,255,255,.85)'; g.lineWidth = 1.5; g.beginPath(); g.moveTo(mx - 10, my); g.lineTo(mx - 3, my); g.moveTo(mx + 3, my); g.lineTo(mx + 10, my); g.moveTo(mx, my - 10); g.lineTo(mx, my - 3); g.moveTo(mx, my + 3); g.lineTo(mx, my + 10); g.stroke(); g.strokeRect(mx - 22, my - 16, 44, 32); }
    const zk = Math.tan(35 * Math.PI / 180) / Math.tan(app.camera.fov * Math.PI / 360); g.font = '700 13px system-ui,sans-serif'; g.textBaseline = 'bottom'; g.fillStyle = '#fff'; g.fillText(zk.toFixed(1) + '×', dx + 10, dy + dh - 8); g.textBaseline = 'top';
    g.font = '700 13px system-ui,sans-serif'; g.textBaseline = 'top'; g.fillStyle = '#fff';
    g.fillText((o.ratio && o.ratio !== 'asis' ? o.ratio : '') + (o.size === 2 ? ' 2×' : ''), dx + 10, dy + 9);
    g.fillStyle = '#ff4b3e'; g.beginPath(); g.arc(W - 14, 14, 4, 0, 7); g.fill();
    if (pv.hold) { g.fillStyle = `rgba(255,255,255,${Math.max(0, (pv.hold.until - now) / 500) * 0.6})`; g.fillRect(0, 0, W, H); g.fillStyle = '#5dff8f'; g.font = '800 22px system-ui,sans-serif'; g.textAlign = 'center'; g.fillText('✓', W / 2, H / 2 - 12); g.textAlign = 'left'; }
    pv.tex.needsUpdate = true;
  };
  return {
    id: 'camera', page: 2, raise: true, viewfinder: () => pv.canvas, grab: (cv, k) => paint(k), labels: { en: 'Camera', es: 'Cámara', de: 'Kamera' }, icon: CAMERA_ICON, model: build, noSample: true,
    desc: () => t('Takes a picture of what you see: click. The right button held zooms first. The date, the room and the view are saved with it (Photos panel, P)'),
    sample: () => ({ ok: true, big: '', value: null, lines: [], status: '', tag: '' }),
    screen: () => null,   // the screen is painted by grab, right after the main view is drawn and before the held body is
    use: () => {
      pv.hold = { until: performance.now() + 500 }; pv.t = 0;
      app.photos.take({ source: 'camera' }).catch(err => app.notify && app.notify(String(err.message || err)));
      if (!reduced()) { /* the flash is drawn by photos.js */ }
      return { partial: true, note: t('Picture taken') };
    },
  };
}
