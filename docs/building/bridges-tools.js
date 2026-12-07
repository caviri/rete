// WebMCP tools of the thermal bridge analysis: list_bridges, run_bridge, bridge_results. Small on purpose: this module is loaded at boot and loads the analysis (bridges-run.js,
// bridges-model.js, the FEA worker) only when a tool is called. Registered once, at boot (initBridgesBoot, called by shell-init.js) or when the pane opens. Answers are JSON of a few KB,
// in English, errors say what to do. Everything is SIMULATED: 2D steady conduction, for illustration, not a building physics design check.
import { app } from './app.js';

const IDS = ['wall-plain', 'slab-edge', 'window', 'cellar'];
const round = (o, d = 4) => { if (typeof o === 'number') return Number.isFinite(o) ? +o.toFixed(d) : o; if (Array.isArray(o)) return o.map(x => round(x, d)); if (o && typeof o === 'object') return Object.fromEntries(Object.entries(o).map(([k, v]) => [k, round(v, d)])); return o; };
const load = async () => { if (!app.systems) throw new Error('The services data is not loaded yet.'); const B = await import('./bridges-run.js'); await B.ready(); return B; };
const obj = (properties, required) => ({ type: 'object', properties: properties || {}, required: required || [], additionalProperties: false });

export function bridgesTools() {
  const ro = { readOnlyHint: true };
  return [
    { name: 'list_bridges', annotations: ro,
      description: 'The thermal bridge sections of the house (2D steady heat conduction cut from the model, SIMULATED, for illustration, not a building physics design check): id, what each is, where it is cut (plane in house metres), the building elements it idealises (IRIs), the temperatures it takes and their current values, and which sections have a result. Use run_bridge to compute one.',
      inputSchema: obj(),
      execute: async () => { const B = await load(), p = B.params(); return round({ simulated: true, inputs: p, sections: B.sections().map(s => ({ id: s.id, title: B.TITLES[s.id], temperatures: s.temps, plane: { origin: s.plane.origin, axisU: s.plane.axisU, axisV: s.plane.axisV, uRangeM: s.plane.u, vRangeM: s.plane.v }, idealises: s.idealises, assumptions: s.assumptions, hasResult: !!B.last(s.id) })) }); } },
    { name: 'run_bridge',
      description: 'Run one thermal bridge section in the FEA worker and return its results: the U-value of the plain wall from its heat flow (equal to the page\'s U-value), the coupling coefficient L2D, the linear thermal transmittance psi (W/(m K)), the minimum inner surface temperature and where, the temperature factor fRsi (an INDICATOR, not a mould or condensation assessment), the heat flow and the flux conservation error. SIMULATED. Inputs default to the page\'s values: indoor 20 C, outdoor the weather or the design temperature; cellar air and ground temperature are assumptions. Results are cached per input hash and written to the analysis graph (store "analysis").',
      inputSchema: obj({ section: { type: 'string', enum: IDS }, indoor: { type: 'number', description: 'Indoor air temperature in C.' }, outdoor: { type: 'number', description: 'Outdoor air temperature in C.' }, cellar: { type: 'number', description: 'Assumed cellar air temperature in C (slab-edge, cellar).' }, ground: { type: 'number', description: 'Assumed ground temperature in C (slab-edge, cellar).' }, refinement: { type: 'integer', minimum: 1, maximum: 4 }, show: { type: 'boolean', description: 'Also show the coloured plane in the 3D view.' } }, ['section']),
      execute: async a => {
        const B = await load(); if (!IDS.includes(a.section)) throw new Error('Unknown section. Sections: ' + IDS.join(', ') + '.');
        const p = {}; if (a.indoor != null) p.Ti = a.indoor; if (a.outdoor != null) p.Te = a.outdoor; if (a.cellar != null) p.Tc = a.cellar; if (a.ground != null) p.Tg = a.ground; if (a.refinement != null) p.level = a.refinement;
        if (Object.keys(p).length) B.setParams(p);
        const r = await B.run(a.section);
        if (a.show) { const V = await import('./bridges-view.js'); V.show(r); }
        return round({ ...B.summary(r), cached: r.cached });
      } },
    { name: 'bridge_results', annotations: ro,
      description: 'The results of the thermal bridge runs of this session, newest last: section, input hash, status (verified when the flux conservation error is below 1e-9 and the plain wall equals the page\'s U-value), inputs, psi, minimum inner surface temperature, fRsi, with the run and result nodes in the analysis graph (store "analysis"; the ready queries "Junctions by psi" and "Minimum inner surface temperature and fRsi by junction" read them). Optionally one section only.',
      inputSchema: obj({ section: { type: 'string', enum: IDS } }),
      execute: async a => { const B = await load(), runs = B.runs().filter(r => !(a && a.section) || r.section === a.section); if (!runs.length) return { simulated: true, runs: [], message: 'No thermal bridge has been run yet. Call run_bridge.' };
        return round({ simulated: true, runs: runs.map(r => ({ run: 'https://w3id.org/rete/cad/fzk-haus/an/tb-run-' + r.n, section: r.section, hash: r.hash, status: r.status, refinement: r.level, inputs: r.params, psiWPerMK: r.r.psi, L2DWPerMK: r.r.L2D, uPlainWallWPerM2K: r.r.uPlain, minInnerSurfaceC: r.r.tsi && r.r.tsi.T, fRsiIndicator: r.r.fRsi, conservationError: r.r.cons, overrides: r.overrides.map(o => ({ material: o.material, lambda: o.value, default: o.default })) })) }); } },
  ];
}

let registered = false;
export function registerBridgesTools() {
  if (registered) return; registered = true;
  import('./webmcp.js').then(W => W.addTools(bridgesTools())).catch(e => { registered = false; console.warn('[building] the thermal bridge tools did not register', e && e.message); });
}
// at boot: once WebMCP is up (shell-init.js)
export function initBridgesBoot() {
  let done = false;
  const go = () => { if (done) return; done = true; document.removeEventListener('rete:webmcp', go); registerBridgesTools(); };
  if (window.reteBuildingTools) go(); else document.addEventListener('rete:webmcp', go);
}
