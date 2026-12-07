// Path views for the inspector and the trace card: a vertical stepper (a rail with one node per step), a branching tree and a
// breadcrumb, plus the icons of the kinds of things (door, socket, breaker, pipe, beam, foundation, PV module ...).
//
//   pathStepper(steps, opts) -> HTMLElement
//     step: { id, name, type?, icon?, state?: {text, tone}, role?: 'self' | 'source' | 'end' | 'cut', dim?, reason?, link?, note? }
//       tone: 'ok' | 'bad' | 'warn' | 'off' | 'muted' (the chip's colour);   dim: after a cut (dashed rail, muted text)
//       link: the connector to the NEXT step, drawn on the rail: { text, id?, selected? } (a cable or pipe run: not a row of its own)
//     opts: { title, sub, dirs: [{id, label, on}], onDir(id), current (id), onSelect(id), onHover(id | null), max (collapse beyond), aria }
//   pathTree(root, opts) -> HTMLElement   root: { id, name, type?, icon?, state?, count?, children?: [root] }; first level open
//   crumbs(items, opts) -> HTMLElement    items: [{ id?, label, icon?, title? }]; opts: { aria, onSelect(id) }
//   kindIcon(key, cls) -> '<svg…>';  iconKeyOf(type) -> key;  injectPathCss()
// A row is a button: a click selects (opts.onSelect), the up and down arrows move along the path, Enter selects, hover and focus
// call opts.onHover. The list has an aria-label, the selected step carries aria-current="step".
import { esc } from './shared.js';
import { t } from './i18n.js';
import { icon } from './icons.js';

// ---------- icons: 24 x 24, stroke only, the same look as icons.js ----------
const P = {
  generic: '<rect x="5" y="5" width="14" height="14" rx="3"/>',
  door: '<path d="M6 21V4a1 1 0 0 1 1-1h10a1 1 0 0 1 1 1v17"/><path d="M4 21h16"/><path d="M14.5 12.5h.01"/>',
  window: '<rect x="5" y="3" width="14" height="18" rx="1"/><path d="M12 3v18M5 12h14"/>',
  wall: '<rect x="3" y="5" width="18" height="14" rx="1"/><path d="M3 9.7h18M3 14.3h18M9 5v4.7M15 9.7v4.6M9 14.3V19"/>',
  room: '<path d="M4 4h16v16H4z"/><path d="M4 14h6M14 14h6"/>',
  roof: '<path d="M2 13L12 5l10 8"/><path d="M5 11v9M19 11v9"/>',
  stair: '<path d="M4 20h5v-4h5v-4h6V8"/><path d="M4 20h16"/>',
  slab: '<path d="M3 9h18v5H3z"/><path d="M3 18h18" stroke-dasharray="2 2"/>',
  socket: '<rect x="4" y="4" width="16" height="16" rx="3"/><path d="M9.5 9.5v2M14.5 9.5v2M9 15.5h6"/>',
  switch: '<rect x="4" y="4" width="16" height="16" rx="3"/><rect x="10.5" y="8" width="3" height="8" rx="1"/>',
  light: '<path d="M9 18h6M10 21h4"/><path d="M12 3a6 6 0 0 0-3.5 10.9c.6.5 1 1.2 1 2.1h5c0-.9.4-1.6 1-2.1A6 6 0 0 0 12 3z"/>',
  breaker: '<rect x="7" y="3" width="10" height="18" rx="2"/><path d="M12 7v4M10 15h4"/>',
  panel: '<rect x="4" y="3" width="16" height="18" rx="2"/><path d="M8 7h3M13 7h3M8 12h3M13 12h3M8 17h3M13 17h3"/>',
  meter: '<circle cx="12" cy="12" r="9"/><path d="M12 12l4-4M7.5 16.5h9"/>',
  pole: '<path d="M12 3v18M6 7h12M8 11h8M9 21h6"/>',
  ground: '<path d="M12 3v8M5 11h14M8 15h8M10.5 19h3"/>',
  valve: '<path d="M4 8l8 4-8 4V8zM20 8l-8 4 8 4V8z"/><path d="M12 12V5M9 5h6"/>',
  drop: '<path d="M12 3s6 7 6 11a6 6 0 0 1-12 0c0-4 6-11 6-11z"/>',
  tap: '<path d="M4 9h9a4 4 0 0 1 4 4v1"/><path d="M8 9V6M6 6h4"/><path d="M17 17.5v.5"/>',
  pipe: '<path d="M3 9h18v6H3z"/><path d="M7 9v6M17 9v6"/>',
  duct: '<path d="M3 8h18v8H3z"/><path d="M9 8l-2 8M15 8l-2 8"/>',
  cable: '<path d="M3 17c4 0 4-10 9-10s5 10 9 10"/>',
  beam: '<path d="M5 5h14M5 19h14M12 5v14"/>',
  post: '<rect x="9" y="3" width="6" height="15"/><path d="M6 21h12"/>',
  foundation: '<rect x="8" y="3" width="8" height="9"/><rect x="3" y="12" width="18" height="5"/><path d="M2 20.5h20" stroke-dasharray="2 2"/>',
  pv: '<path d="M5 6h14l2 12H3L5 6z"/><path d="M4 12h16M10 6l-1 12M15 6l1 12"/>',
  battery: '<rect x="3" y="7" width="16" height="10" rx="2"/><path d="M21 10v4M7 12h5"/>',
  inverter: '<rect x="3" y="5" width="18" height="14" rx="2"/><path d="M6 12c1.5-3 3-3 4.5 0s3 3 4.5 0"/>',
  fan: '<circle cx="12" cy="12" r="2.5"/><path d="M12 9.5c0-4 4-5 5-2M14.5 12c4 0 5 4 2 5M12 14.5c0 4-4 5-5 2M9.5 12c-4 0-5-4-2-5"/>',
  heatpump: '<rect x="3" y="4" width="18" height="16" rx="2"/><circle cx="12" cy="12" r="3.5"/><path d="M12 8.5v7M8.5 12h7"/>',
  radiator: '<rect x="3" y="6" width="18" height="12" rx="1.5"/><path d="M8 6v12M12 6v12M16 6v12"/>',
  tank: '<rect x="6" y="3" width="12" height="18" rx="5"/><path d="M6 9h12"/>',
  wifi: '<path d="M4 9.5a11 11 0 0 1 16 0M7 13a6.5 6.5 0 0 1 10 0M10 16.5a2.2 2.2 0 0 1 4 0"/><path d="M12 19.5h.01"/>',
  sensor: '<circle cx="12" cy="12" r="8"/><circle cx="12" cy="12" r="3"/>',
  sink: '<path d="M4 11h16v3a5 5 0 0 1-5 5H9a5 5 0 0 1-5-5v-3z"/><path d="M12 11V5h3"/>',
  drain: '<circle cx="12" cy="12" r="8"/><path d="M8 9h8M8 12h8M8 15h8"/>',
  wc: '<path d="M7 3h10v6H7z"/><path d="M6 9h12l-1 4a5 5 0 0 1-5 5 5 5 0 0 1-5-5L6 9z"/>',
  shower: '<path d="M4 8a8 8 0 0 1 16 0z"/><path d="M8 12v2M12 12v2M16 12v2M10 17v2M14 17v2"/>',
  appliance: '<rect x="4" y="3" width="16" height="18" rx="2"/><circle cx="12" cy="13.5" r="4"/><path d="M7 6.5h.01M10 6.5h.01"/>',
  ac: '<rect x="3" y="5" width="18" height="7" rx="2"/><path d="M7 16c0 2 2 2 2 4M12 16c0 2 2 2 2 4M17 16c0 2 2 2 2 4"/>',
  junction: '<circle cx="12" cy="12" r="3"/><path d="M12 3v6M12 15v6M3 12h6M15 12h6"/>',
  net: '<rect x="3" y="14" width="18" height="6" rx="2"/><path d="M7 17h.01M10 17h.01M12 14V8M8 8h8"/>',
  site: '<path d="M12 21s-7-6.2-7-11a7 7 0 0 1 14 0c0 4.8-7 11-7 11z"/><circle cx="12" cy="10" r="2.5"/>',
  building: '<path d="M5 21V4h9v17M14 9h5v12M3 21h18"/><path d="M8 8h3M8 12h3M8 16h3"/>',
  focus: '<circle cx="12" cy="12" r="3"/><path d="M12 3v4M12 17v4M3 12h4M17 12h4"/>',
  power: '<path d="M12 3v9"/><path d="M6.3 6.3a8 8 0 1 0 11.4 0"/>',
  chart: '<path d="M3 20V4M3 20h18"/><path d="M7 15l4-5 3 3 5-7"/>',
  route: '<circle cx="6" cy="18" r="2"/><circle cx="18" cy="6" r="2"/><path d="M8 18h5a3 3 0 0 0 0-6h-2a3 3 0 0 1 0-6h5"/>',
  up: '<path d="M12 20V5M6 11l6-6 6 6"/>', down: '<path d="M12 4v15M6 13l6 6 6-6"/>',
  more: '<path d="M5 12h.01M12 12h.01M19 12h.01"/>',
};
export const ICON_PATHS = P;
const svg = (p, cls = '') => `<svg class="ico ${cls}" viewBox="0 0 24 24" aria-hidden="true" focusable="false">${p}</svg>`;
export function kindIcon(key, cls = '') { return P[key] ? svg(P[key], cls) : (icon(key, cls) || svg(P.generic, cls)); }
// a node type, a structural role, an IFC class or a run kind of the data -> an icon key
const KEY = {
  'IfcDoor': 'door', 'IfcWindow': 'window', 'IfcWall': 'wall', 'IfcWallStandardCase': 'wall', 'IfcSlab': 'slab', 'IfcRoof': 'roof', 'IfcStair': 'stair', 'IfcStairFlight': 'stair', 'IfcSpace': 'room', 'IfcBeam': 'beam', 'IfcMember': 'beam', 'IfcColumn': 'post', 'IfcFooting': 'foundation',
  room: 'room', door: 'door', window: 'window', wall: 'wall',
  socket: 'socket', 'socket-appliance': 'socket', 'data-outlet': 'socket', switch: 'switch', 'light-ceiling': 'light', 'light-spot': 'light', 'light-wall': 'light', 'light-outdoor': 'light', breaker: 'breaker', rcd: 'breaker', 'feed-in-breaker': 'breaker', 'service-fuse': 'breaker',
  panel: 'panel', 'meter-cabinet': 'panel', meter: 'meter', 'utility-meter': 'meter', 'water-meter': 'meter', 'grid-connection': 'pole', 'street-supply': 'pole', 'service-pole': 'pole', 'telephone-pole': 'pole', junction: 'junction', 'bonding-bar': 'ground', 'earth-electrode': 'ground', ground: 'ground',
  valve: 'valve', 'reservoir-tank': 'tank', 'pressure-vessel': 'tank', 'float-valve': 'valve', 'booster-pump': 'fan', 'pressure-switch': 'sensor', 'outdoor-tap': 'tap', 'water-entry': 'drop', 'water-main': 'drop', 'meter-pit': 'drop', sink: 'sink', basin: 'sink', wc: 'wc', shower: 'shower', dishwasher: 'appliance', 'washing-machine': 'appliance', drain: 'drain', stack: 'pipe', 'vent-stack': 'pipe', 'sewer-connection': 'drain', manifold: 'pipe', 'floor-loop': 'pipe', pipe: 'pipe',
  cable: 'cable', duct: 'duct', 'hrv-unit': 'fan', 'air-intake': 'fan', 'air-exhaust': 'fan', 'cooker-hood': 'fan', 'vent-supply': 'duct', 'vent-extract': 'duct', 'ac-indoor': 'ac', 'ac-outdoor': 'heatpump', 'heat-pump-outdoor': 'heatpump', 'heat-pump-indoor': 'heatpump', 'buffer-tank': 'tank', 'water-heater': 'tank', 'towel-radiator': 'radiator',
  router: 'wifi', 'access-point': 'wifi', 'net-switch': 'net', 'fibre-entry': 'net', 'street-telecom': 'net', 'network-termination': 'net', thermostat: 'sensor', 'smoke-detector': 'sensor', doorbell: 'sensor',
  'pv-module': 'pv', 'dc-isolator': 'switch', 'co-detector': 'sensor', 'check-valve': 'valve', 'pressure-relief-valve': 'valve', 'backflow-valve': 'valve', 'pressure-reducer': 'valve', 'water-filter': 'valve', 'fill-connection': 'valve', tundish: 'pipe', 'expansion-vessel': 'tank', 'tank-port': 'pipe', 'immersion-heater': 'tank', 'temperature-sensor': 'sensor', 'wood-stove': 'appliance', 'combustion-air-intake': 'fan', 'flue-damper': 'valve', 'chimney-tee': 'duct', chimney: 'duct', 'chimney-flashing': 'duct', 'chimney-cap': 'duct', 'hearth-plate': 'slab', 'roof-trimmer': 'beam', 'rafter-stub': 'beam', 'window-solar-panel': 'pv', 'window-battery': 'battery', 'window-control': 'net', 'window-motor': 'fan', 'rain-sensor': 'sensor', 'window-blind': 'duct', 'radio-switch': 'switch', 'weather-mast': 'pole', 'data-logger': 'net', 'sensor-connection': 'junction', 'pull-box': 'junction', 'air-temperature-sensor': 'sensor', 'humidity-sensor': 'sensor', barometer: 'sensor', 'cup-anemometer': 'sensor', 'wind-vane': 'sensor', 'rain-gauge': 'sensor', pyranometer: 'sensor', 'tv-mast': 'pole', 'tv-dish': 'wifi', 'tv-lnb': 'wifi', 'tv-antenna': 'wifi', 'tv-multiswitch': 'net', 'tv-outlet': 'socket', 'tv-set': 'appliance', 'battery-storage': 'battery', battery: 'battery', 'hybrid-inverter': 'inverter', 'pre-wall': 'wall',
  // structure
  'load-bearing-wall': 'wall', 'non-bearing-wall': 'wall', slab: 'slab', 'slab-layer': 'slab', 'roof-covering': 'roof', rafter: 'beam', 'eaves-purlin': 'beam', 'ridge-purlin': 'beam', beam: 'beam', 'ring-beam': 'beam', lintel: 'beam', 'wall-head': 'beam', trimmer: 'beam', 'collar-tie': 'beam', bracing: 'beam', post: 'post', stair: 'stair', 'strip-foundation': 'foundation', 'pad-foundation': 'foundation', 'perimeter-insulation': 'slab',
};
export const iconKeyOf = (...ks) => { for (const k of ks) if (k && KEY[k]) return KEY[k]; return 'generic'; };

// ---------- the css ----------
let cssDone = false;
export function injectPathCss() {
  if (cssDone || document.getElementById('pathviewStyle')) { cssDone = true; return; } cssDone = true;
  const st = document.createElement('style'); st.id = 'pathviewStyle';
  st.textContent = `
:root{--ok-w:rgba(76,195,138,.18);--warn-w:rgba(232,176,74,.2);--bad-w:rgba(255,123,114,.18)}
:root[data-theme="light"]{--ok-w:rgba(23,121,75,.12);--warn-w:rgba(138,90,0,.13);--bad-w:rgba(179,38,30,.11)}
.pv{--pv-rail:20px;--pv-dot:11px;margin:0;padding:0;font-size:var(--fs-sm);min-width:0}
.pv-head{display:flex;align-items:flex-start;gap:var(--sp-2);justify-content:space-between;margin:0 0 var(--sp-2);flex-wrap:wrap}
.pv-ht{min-width:0;flex:1 1 140px}.pv-title{font-weight:600;font-size:var(--fs-sm);color:var(--ink);line-height:1.35}.pv-sub{font-size:var(--fs-xs);color:var(--dim);line-height:1.4;margin-top:1px}
.pv-dirs{display:inline-flex;border:1px solid var(--line);border-radius:var(--r2);overflow:hidden;flex:none}
.pv-dir{display:inline-flex;align-items:center;gap:4px;padding:0 8px;min-height:24px;background:transparent;border:0;color:var(--ink2);font-size:var(--fs-xs);cursor:pointer}
.pv-dir+.pv-dir{border-left:1px solid var(--line)}.pv-dir:hover{background:var(--s3);color:var(--ink)}
.pv-dir[aria-pressed="true"]{background:var(--accent-weak);color:var(--ink);box-shadow:inset 0 -2px 0 var(--accent)}.pv-dir .ico{width:12px;height:12px}
.pv-list{list-style:none;margin:0;padding:0}
.pv-step,.pv-link,.pv-more{display:grid;grid-template-columns:var(--pv-rail) minmax(0,1fr);position:relative}
.pv-rail{position:relative}
.pv-rail::before{content:"";position:absolute;left:calc(var(--pv-rail)/2 - 1px);top:0;bottom:0;border-left:2px solid var(--line2)}
.pv-step:first-child .pv-rail::before{top:15px}.pv-step:last-child .pv-rail::before{bottom:calc(100% - 15px)}
.pv-dot{position:absolute;left:calc(var(--pv-rail)/2 - var(--pv-dot)/2 + 0px);top:calc(15px - var(--pv-dot)/2);width:var(--pv-dot);height:var(--pv-dot);border-radius:50%;box-sizing:border-box;background:var(--s1);border:2px solid var(--line2)}
.pv-row{display:flex;align-items:center;gap:var(--sp-2);width:100%;min-width:0;min-height:30px;padding:3px var(--sp-2);margin:0;background:transparent;border:0;border-radius:var(--r2);color:var(--ink);font:inherit;text-align:left;cursor:pointer}
.pv-row.dimmed .pv-name,.pv-row.dimmed .pv-type{color:var(--dim)}.pv-row:hover{background:var(--s3)}.pv-row:focus-visible{outline:2px solid var(--accent);outline-offset:-2px}
.pv-ico{display:inline-flex;color:var(--ink2);flex:none}.pv-ico .ico{width:16px;height:16px}
.pv-main{display:flex;flex-direction:column;min-width:0;flex:1;line-height:1.3}
.pv-name{overflow:hidden;text-overflow:ellipsis;white-space:nowrap;color:var(--ink)}.pv-type{font-size:var(--fs-xs);color:var(--dim);overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.pv-chip,.cs{display:inline-flex;align-items:center;gap:4px;padding:0 7px;border-radius:99px;font-size:var(--fs-xs);line-height:17px;white-space:nowrap;flex:none;background:var(--s3);color:var(--ink)}
.pv-chip.ok,.cs.ok{background:var(--ok-w);color:var(--ok)}
.pv-chip.bad,.cs.bad{background:var(--bad-w);color:var(--bad)}
.pv-chip.warn,.cs.warn{background:var(--warn-w);color:var(--warn)}
.pv-chip.off,.cs.off{background:var(--s3);color:var(--ink2)}.pv-chip.muted,.cs.muted{background:transparent;color:var(--dim);box-shadow:inset 0 0 0 1px var(--line)}
.pv-cnt{font-size:var(--fs-xs);color:var(--dim);font-variant-numeric:tabular-nums;flex:none}
.pv-why{grid-column:2;margin:0 var(--sp-2) 4px;padding:2px 0 2px 8px;border-left:2px solid var(--warn);color:var(--warn);font-size:var(--fs-xs);line-height:1.4}
.pv-note{grid-column:2;margin:0 var(--sp-2) 2px;font-size:var(--fs-xs);color:var(--dim)}
.pv-link .pv-lt{display:block;min-height:18px;padding:1px var(--sp-2);font-size:var(--fs-xs);line-height:16px;color:var(--dim);font-variant-numeric:tabular-nums;text-align:left;background:none;border:0;border-radius:var(--r1);font-family:inherit;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.pv-link button.pv-lt{cursor:pointer}.pv-link button.pv-lt:hover{background:var(--s3);color:var(--ink)}.pv-link button.pv-lt:focus-visible{outline:2px solid var(--accent);outline-offset:-2px}
.pv-link.pv-sel .pv-lt{color:var(--accent);font-weight:600}
.pv-step.pv-self .pv-row{background:var(--accent-weak);box-shadow:inset 3px 0 0 var(--accent)}.pv-step.pv-self .pv-name{font-weight:600}
.pv-step.pv-self .pv-dot{background:var(--accent);border-color:var(--accent);box-shadow:0 0 0 3px var(--accent-weak)}
.pv-step.pv-source .pv-dot,.pv-step.pv-end .pv-dot{border-radius:3px;--pv-dot:13px;background:var(--ink2);border-color:var(--ink2)}
.pv-step.pv-source .pv-type::before,.pv-step.pv-end .pv-type::before{content:"\\25A0  ";font-size:8px;vertical-align:1px}
.pv-step.pv-cut .pv-dot{background:var(--warn);border-color:var(--warn);box-shadow:0 0 0 3px var(--warn-w)}
.pv-step.pv-cut .pv-row{box-shadow:inset 3px 0 0 var(--warn)}
.pv-step.pv-dim .pv-name,.pv-step.pv-dim .pv-type,.pv-step.pv-dim .pv-ico{color:var(--dim)}.pv-step.pv-dim .pv-ico{opacity:.7}
.pv-step.pv-dim .pv-dot{border-style:dashed;background:var(--s1);border-color:var(--line2)}
.pv-step.pv-dim .pv-rail::before,.pv-link.pv-dim .pv-rail::before{border-left-style:dashed}
.pv-step.pv-dim.pv-self .pv-dot{border-style:solid;background:var(--accent);border-color:var(--accent)}
.pv-more .pv-rail::before{border-left-style:dotted}
.pv-morebtn{margin:2px var(--sp-2);padding:0 8px;min-height:22px;background:none;border:1px dashed var(--line2);border-radius:99px;color:var(--ink2);font-size:var(--fs-xs);cursor:pointer;justify-self:start}
.pv-morebtn:hover{background:var(--s3);color:var(--ink)}.pv-morebtn:focus-visible{outline:2px solid var(--accent);outline-offset:1px}
@media (pointer:coarse){.pv-row{min-height:40px}.pv-dir{min-height:34px}.pv-morebtn{min-height:32px}.pv-link .pv-lt{min-height:26px;line-height:24px}.pt-tg{height:34px;width:30px}.crumbs .cb{min-height:30px}}
.pv-empty{font-size:var(--fs-xs);color:var(--dim);margin:0}
/* the tree */
.pt,.pt ul{list-style:none;margin:0;padding:0}.pt ul{margin-left:9px;padding-left:9px;border-left:1px solid var(--line2)}
.pt-row{display:flex;align-items:center;gap:6px;min-height:28px;min-width:0}
.pt-tg{flex:none;width:20px;height:24px;display:inline-flex;align-items:center;justify-content:center;background:none;border:0;border-radius:var(--r1);color:var(--ink2);cursor:pointer;padding:0}
.pt-tg:hover{background:var(--s3);color:var(--ink)}.pt-tg:focus-visible{outline:2px solid var(--accent);outline-offset:-2px}.pt-tg .ico{width:12px;height:12px;transition:transform .12s}.pt-tg[aria-expanded="true"] .ico{transform:rotate(90deg)}
.pt-sp{flex:none;width:20px}
.pt-row .pv-row{flex:1;min-width:0}
.pt-more{margin:2px 0 2px 29px}
/* the breadcrumb */
.crumbs{margin:0}.crumbs ol{list-style:none;margin:0;padding:0;display:flex;align-items:center;min-width:0;font-size:var(--fs-xs);color:var(--dim)}
.crumbs li{display:flex;align-items:center;min-width:0;flex:0 1 auto}.crumbs li:nth-child(-n+2){flex-shrink:4}.crumbs li:last-child{flex-shrink:.3}
.crumbs li+li::before{content:"\\203A";padding:0 4px;color:var(--dim);flex:none}
.crumbs .cb{display:inline-flex;align-items:center;gap:4px;min-width:2ch;max-width:100%;padding:1px 3px;margin:0;background:none;border:0;border-radius:var(--r1);color:var(--ink2);font:inherit;cursor:pointer}
.crumbs .cb:hover{background:var(--s3);color:var(--ink);text-decoration:none}.crumbs .cb:focus-visible{outline:2px solid var(--accent);outline-offset:0}
.crumbs span.cb{cursor:default}.crumbs span.cb:hover{background:none;color:var(--ink2)}
.crumbs .cb>span{overflow:hidden;text-overflow:ellipsis;white-space:nowrap}.crumbs .cb .ico{width:12px;height:12px}
.crumbs li:last-child .cb{color:var(--ink);font-weight:600}
`;
  document.head.appendChild(st);
}

// ---------- the stepper ----------
const hasRole = (s, r) => (s.role || '').split(' ').includes(r);
const toneChip = s => (s && s.text ? `<span class="pv-chip ${esc(s.tone || 'muted')}">${esc(s.text)}</span>` : '');
function rovingKeys(root, sel) {
  root.addEventListener('keydown', e => {
    if (!['ArrowDown', 'ArrowUp', 'Home', 'End'].includes(e.key)) return;
    const l = [...root.querySelectorAll(sel)].filter(b => b.offsetParent !== null), i = l.indexOf(document.activeElement); if (i < 0) return;
    e.preventDefault(); const j = e.key === 'Home' ? 0 : e.key === 'End' ? l.length - 1 : Math.max(0, Math.min(l.length - 1, i + (e.key === 'ArrowDown' ? 1 : -1)));
    l.forEach(b => { b.tabIndex = -1; }); l[j].tabIndex = 0; l[j].focus();
  });
}
function wireRows(root, opts) {
  root.addEventListener('click', e => { const b = e.target.closest('[data-pid]'); if (b && root.contains(b) && opts.onSelect) opts.onSelect(b.dataset.pid); });
  if (opts.onHover) {
    const over = e => { const b = e.target.closest('[data-pid]'); opts.onHover(b && root.contains(b) ? b.dataset.pid : null); };
    root.addEventListener('mouseover', over); root.addEventListener('mouseleave', () => opts.onHover(null));
    root.addEventListener('focusin', over); root.addEventListener('focusout', () => opts.onHover(null));
  }
  rovingKeys(root, '.pv-row[data-pid],button.pv-lt[data-pid]');
}
function headOf(opts) {
  if (!opts.title && !opts.dirs) return '';
  return `<div class="pv-head"><div class="pv-ht">${opts.title ? `<div class="pv-title">${esc(opts.title)}</div>` : ''}${opts.sub ? `<div class="pv-sub">${esc(opts.sub)}</div>` : ''}</div>${opts.dirs && opts.dirs.length > 1 ? `<div class="pv-dirs" role="group" aria-label="${esc(t('Direction'))}">${opts.dirs.map(d => `<button type="button" class="pv-dir" data-dir="${esc(d.id)}" aria-pressed="${!!d.on}">${kindIcon(d.icon || 'generic')}${esc(d.label)}</button>`).join('')}</div>` : ''}</div>`;
}
export function pathStepper(steps, opts = {}) {
  injectPathCss();
  const root = document.createElement('div'); root.className = 'pv';
  const max = opts.max || 7; let expanded = false;
  const draw = () => {
    const n = steps.length, keep = new Set();
    if (expanded || n <= max) steps.forEach((_, i) => keep.add(i));
    else { [0, 1, n - 1, n - 2].forEach(i => keep.add(i)); steps.forEach((s, i) => { if (hasRole(s, 'self') || hasRole(s, 'cut')) { keep.add(i); keep.add(i - 1); keep.add(i + 1); } }); }
    const cur = opts.current != null ? opts.current : (steps.find(s => hasRole(s, 'self')) || {}).id;
    let html = '', i = 0, first = true;
    const li = [];
    while (i < n) {
      if (!keep.has(i)) { let j = i; while (j < n && !keep.has(j)) j++; li.push(`<li class="pv-more"><span class="pv-rail"></span><button type="button" class="pv-morebtn" data-more="1" aria-expanded="false">${esc(t('… {n} more', { n: j - i }))}</button></li>`); i = j; continue; }
      const s = steps[i], cls = ['pv-step', ...(s.role || '').split(' ').filter(Boolean).map(r => 'pv-' + r), s.dim ? 'pv-dim' : ''].filter(Boolean).join(' ');
      const label = [s.name, s.type, s.state && s.state.text].filter(Boolean).join(', ');
      li.push(`<li class="${cls}"${s.id === cur ? ' aria-current="step"' : ''}><span class="pv-rail"><i class="pv-dot"></i></span><button type="button" class="pv-row" data-pid="${esc(s.id)}" tabindex="${s.id === cur || (cur == null && first) ? 0 : -1}" aria-label="${esc(label)}" title="${esc(s.name)}"><span class="pv-ico">${kindIcon(s.icon || 'generic')}</span><span class="pv-main"><span class="pv-name">${esc(s.name)}</span>${s.type ? `<span class="pv-type">${esc(s.type)}</span>` : ''}</span>${toneChip(s.state)}</button>${s.reason ? `<div class="pv-why" role="note">${esc(s.reason)}</div>` : ''}${s.note ? `<div class="pv-note">${esc(s.note)}</div>` : ''}</li>`);
      first = false;
      if (s.link && keep.has(i + 1) && i + 1 < n) { const l = s.link, dimL = s.dim || hasRole(s, 'cut'); li.push(`<li class="pv-link${l.selected ? ' pv-sel' : ''}${dimL ? ' pv-dim' : ''}"><span class="pv-rail"></span>${l.id ? `<button type="button" class="pv-lt" data-pid="${esc(l.id)}" tabindex="-1" title="${esc(l.title || l.text)}"${l.selected ? ' aria-current="true"' : ''}>${esc(l.text)}</button>` : `<span class="pv-lt">${esc(l.text)}</span>`}</li>`); }
      i++;
    }
    html = li.join('');
    root.innerHTML = headOf(opts) + (steps.length ? `<ol class="pv-list" aria-label="${esc(opts.aria || opts.title || t('Path'))}">${html}</ol>` : `<p class="pv-empty">${esc(opts.empty || t('Nothing on the way.'))}</p>`);
  };
  draw();
  root.addEventListener('click', e => {
    const m = e.target.closest('[data-more]'); if (m) { expanded = true; draw(); const b = root.querySelector('.pv-more ~ .pv-step .pv-row, .pv-row[tabindex="0"]'); if (b) b.focus(); return; }
    const d = e.target.closest('[data-dir]'); if (d && opts.onDir) opts.onDir(d.dataset.dir);
  });
  wireRows(root, opts);
  return root;
}

// ---------- the tree ----------
export function pathTree(rootNode, opts = {}) {
  injectPathCss();
  const root = document.createElement('div'); root.className = 'pv pv-tree';
  const cap = opts.cap || 10, open = new Set(opts.open || []), first = opts.hideRoot ? '0.0' : '0';
  const nodeHtml = (n, depth, key) => {
    const kids = n.children || [], has = kids.length > 0, isOpen = open.has(key);
    const row = `<div class="pt-row">${has ? `<button type="button" class="pt-tg" data-tg="${esc(key)}" aria-expanded="${isOpen}" aria-label="${esc(t('Expand {name}', { name: n.name }))}">${icon('chevronRight')}</button>` : '<span class="pt-sp"></span>'}<button type="button" class="pv-row${n.dim ? ' dimmed' : ''}" data-pid="${esc(n.id)}" tabindex="${key === first ? 0 : -1}" title="${esc(n.name)}" aria-label="${esc([n.name, n.type, n.state && n.state.text].filter(Boolean).join(', '))}"><span class="pv-ico">${kindIcon(n.icon || 'generic')}</span><span class="pv-main"><span class="pv-name">${esc(n.name)}</span>${n.type ? `<span class="pv-type">${esc(n.type)}</span>` : ''}</span>${toneChip(n.state)}${n.count ? `<span class="pv-cnt" title="${esc(t('{n} in all', { n: n.count }))}">${n.count}</span>` : ''}</button></div>`;
    if (!has) return `<li role="treeitem">${row}</li>`;
    const shown = kids.slice(0, opts.all && opts.all.has(key) ? kids.length : cap);
    return `<li role="treeitem" aria-expanded="${isOpen}">${row}<ul role="group"${isOpen ? '' : ' hidden'}>${shown.map((k, i) => nodeHtml(k, depth + 1, key + '.' + i)).join('')}${kids.length > shown.length ? `<li class="pt-more"><button type="button" class="pv-morebtn" data-all="${esc(key)}">${esc(t('+ {n} more', { n: kids.length - shown.length }))}</button></li>` : ''}</ul></li>`;
  };
  opts.all = new Set();
  const draw = () => { root.innerHTML = headOf(opts) + `<ul class="pt" role="tree" aria-label="${esc(opts.aria || opts.title || t('Branches'))}">${opts.hideRoot ? (rootNode.children || []).map((k, i) => nodeHtml(k, 0, '0.' + i)).join('') : nodeHtml(rootNode, 0, '0')}</ul>`; };
  if (!opts.hideRoot) open.add('0'); draw();
  root.addEventListener('click', e => {
    const tg = e.target.closest('[data-tg]'); if (tg) { const k = tg.dataset.tg; open.has(k) ? open.delete(k) : open.add(k); const f = tg.dataset.tg; draw(); const b = root.querySelector(`[data-tg="${CSS.escape(f)}"]`); if (b) b.focus(); return; }
    const a = e.target.closest('[data-all]'); if (a) { opts.all.add(a.dataset.all); draw(); return; }
    const d = e.target.closest('[data-dir]'); if (d && opts.onDir) opts.onDir(d.dataset.dir);
  });
  root.addEventListener('keydown', e => {
    const tg = e.target.closest && e.target.closest('.pv-row'); if (!tg) return; const li = tg.closest('li'), b = li && li.querySelector(':scope > .pt-row .pt-tg');
    if (e.key === 'ArrowRight' && b && b.getAttribute('aria-expanded') === 'false') { e.preventDefault(); b.click(); }
    else if (e.key === 'ArrowLeft' && b && b.getAttribute('aria-expanded') === 'true') { e.preventDefault(); b.click(); }
  });
  wireRows(root, opts);
  return root;
}

// ---------- the breadcrumb ----------
export function crumbs(items, opts = {}) {
  injectPathCss();
  const nav = document.createElement('nav'); nav.className = 'crumbs'; nav.setAttribute('aria-label', opts.aria || t('Location'));
  nav.innerHTML = `<ol>${items.map((c, i) => {
    const inner = `${c.icon ? kindIcon(c.icon) : ''}<span>${esc(c.label)}</span>`, last = i === items.length - 1;
    return `<li>${c.id ? `<button type="button" class="cb" data-pid="${esc(c.id)}" title="${esc(c.title || c.label)}"${last ? ' aria-current="location"' : ''}>${inner}</button>` : `<span class="cb" title="${esc(c.title || c.label)}"${last ? ' aria-current="location"' : ''}>${inner}</span>`}</li>`;
  }).join('')}</ol>`;
  nav.addEventListener('click', e => { const b = e.target.closest('[data-pid]'); if (b && opts.onSelect) opts.onSelect(b.dataset.pid); });
  return nav;
}
