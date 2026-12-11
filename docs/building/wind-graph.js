// The wind run as linked data: one part of the analysis graph (analysis-graph.js `registerPart('wind', ...)`), N-Triples text built when the store is asked for. The pattern is README "Analysis panes":
// the run is a prov:Activity and an an:Run (ax:wind-run-N) that prov:used its equations (eqn:wind-*, fea/equations-wind.ttl) and its inputs; a result is a sosa:Observation and an an:Result about a building
// element (the house's own IRI), a facade or a roof plane (ax:wind-surface-*, which lists the elements it is made of), with a QUDT unit, prov:wasGeneratedBy the run and an:byEquation. The parameters of the
// run are QUDT quantity values on the run, with the `an:wind...` properties (declared in fea/equations-wind.ttl). Not one triple per cell: summaries, per surface, per window; the full field is
// the page's export. Everything is SIMULATED (an:simulated true).
import { NS, I, lit, num, int, bool, iso, labels } from './analysis-graph.js';
import { app } from './app.js';

export const WIND = NS.an;   // the wind terms are in the analysis namespace: an:windSpeedAt10m, an:WindRun ... (fea/equations-wind.ttl)
const pn = n => (n.startsWith('wind') ? n : 'wind' + n[0].toUpperCase() + n.slice(1));
const AX = NS.ax, W = p => I(WIND + pn(p)), O = n => I(WIND + 'Wind' + n), A = p => I(NS.an + p), P = p => I(NS.prov + p), Q = p => I(NS.qudt + p), U = u => I(NS.unit + u), K = k => I(NS.quantitykind + k), SOSA = p => I(NS.sosa + p), RDF = I(NS.rdf + 'type'), LABEL = I(NS.rdfs + 'label');
const EQN = p => I(NS.eqn + p), HOUSE = g => I(NS.house + g);
// name, property, unit, quantity kind (the `an:wind...` properties of the run and what they carry)
export const PARAMS = [
  ['windSpeedAt10m', 'M-PER-SEC', 'Speed'], ['windDirectionFrom', 'DEG', 'Angle'], ['roughnessLength', 'M', 'Length'], ['referenceHeight', 'M', 'Length'], ['cellSize', 'M', 'Length'],
  ['domainLength', 'M', 'Length'], ['domainWidth', 'M', 'Length'], ['domainHeight', 'M', 'Length'], ['timeStep', 'SEC', 'Time'], ['houseHeight', 'M', 'Length'],
  ['windSpeedAtHouseHeight', 'M-PER-SEC', 'Speed'], ['referenceDynamicPressure', 'PA', 'Pressure'], ['averagingWindow', 'SEC', 'Time'], ['simulatedTime', 'SEC', 'Time'],
  ['relaxationTime', 'UNITLESS', 'DimensionlessRatio'], ['smagorinskyConstant', 'UNITLESS', 'DimensionlessRatio'], ['effectiveReynoldsNumber', 'UNITLESS', 'ReynoldsNumber'], ['airDensity', 'KiloGM-PER-M3', 'MassDensity'],
];
const COUNTS = [['gridCountX', 'nx'], ['gridCountY', 'ny'], ['gridCountZ', 'nz'], ['cellCount', 'cells'], ['stepsRun', 'steps'], ['spinUpSteps', 'spin'], ['averagingSteps', 'avg']];
const hash = s => { let h = 2166136261; for (let i = 0; i < s.length; i++) { h ^= s.charCodeAt(i); h = Math.imul(h, 16777619); } return (h >>> 0).toString(16).padStart(8, '0'); };

export function windTriples(api) {
  const st = api.state(); if (!st.run || st.status === 'off') return '';
  const sm = api.summary(), run = sm.progress, m = sm.method, r = st.run, id = r.id, RUN = AX + 'wind-run-' + id, R = I(RUN), out = [];
  const T = (s, p, o) => out.push(`${s} ${p} ${o} .`);
  const qv = (node, value, unit, kind) => { T(node, RDF, Q('QuantityValue')); T(node, Q('numericValue'), num(value, 8)); T(node, Q('unit'), U(unit)); T(node, Q('hasQuantityKind'), K(kind)); };
  const status = st.status === 'unstable' || st.status === 'error' ? 'failed' : 'unverified';
  // the run
  T(R, RDF, P('Activity')); T(R, RDF, A('Run')); T(R, RDF, I(WIND + 'WindRun'));
  out.push(...labels(R, LABEL, { en: `Wind simulation ${id}: ${r.speed.toFixed(1)} m/s from ${Math.round(r.fromDeg)} degrees`, es: `Simulación de viento ${id}: ${r.speed.toFixed(1)} m/s desde ${Math.round(r.fromDeg)} grados`, de: `Windsimulation ${id}: ${r.speed.toFixed(1)} m/s aus ${Math.round(r.fromDeg)} Grad` }));
  T(R, P('startedAtTime'), iso(r.started)); T(R, P('endedAtTime'), iso(app.wind && st.status === 'done' ? (api.finishedAt || Date.now()) : Date.now()));
  T(R, A('solver'), lit('wind-solver.js: lattice Boltzmann D3Q19, BGK collision, Smagorinsky subgrid model (page version 1)')); T(R, A('inputHash'), lit(hash(JSON.stringify([r.speed, r.fromDeg, r.z0, r.quality, m && m.grid]))));
  T(R, A('status'), lit(status)); T(R, A('simulated'), bool(true)); T(R, P('wasAssociatedWith'), I(AX + 'page'));
  T(R, W('windSource'), lit(r.source)); T(R, W('resolution'), lit(r.quality)); T(R, W('state'), lit(st.status)); T(R, W('averaged'), bool(!!run.averaged));
  T(R, W('solverChecks'), lit('tests/gate/checks/check_building_wind_solver.mjs: mass conservation, Poiseuille convergence, lid-driven cavity against Ghia et al., wall-mounted cube'));
  T(R, W('limits'), lit('A coarse, illustrative large-eddy-style run at an effective Reynolds number far below real wind: the pattern of the flow and relative pressures, not a wind-engineering assessment.'));
  // what it used: the equations, the model, the inputs
  for (const e of ['lbm', 'forcing', 'drag', 'equilibrium', 'projection', 'density', 'velocity', 'pressure', 'viscosity', 'smagorinsky', 'bounce-back', 'inflow-profile', 'dynamic-pressure', 'cp', 'speed-up', 'lattice-scaling', 'reynolds']) T(R, P('used'), EQN('wind-' + e));
  T(R, P('used'), I(AX + 'wind-model')); T(I(AX + 'wind-model'), RDF, I(WIND + 'WindModel'));
  out.push(...labels(I(AX + 'wind-model'), LABEL, { en: 'Wind model of the FZK-Haus plot (lattice Boltzmann)', es: 'Modelo de viento de la parcela de la FZK-Haus (lattice Boltzmann)', de: 'Windmodell des FZK-Haus-Grundstücks (Lattice-Boltzmann)' }));
  const inW = I(AX + 'wind-input-windspeed-' + id), inD = I(AX + 'wind-input-winddirection-' + id);
  for (const [n, node, label] of [['speed', inW, 'wind speed at 10 m'], ['direction', inD, 'wind direction']]) { T(R, P('used'), node); T(node, RDF, P('Entity')); T(node, LABEL, lit(label)); void n; }
  if (r.source === 'weather') {   // the weather graph's own property and, for a data source, the day's observation the session graph also cites
    const WX = NS.house + 'wx/', ck = r.stateAtStart || {};
    T(inW, SOSA('observedProperty'), I(WX + 'prop-wind-speed')); T(inD, SOSA('observedProperty'), I(WX + 'prop-wind-direction'));
    for (const node of [inW, inD]) T(node, W('weatherClock'), lit(JSON.stringify(ck)));
    if (ck.source && ck.date && !r.simulatedWeather) T(inW, P('wasDerivedFrom'), I(WX + 'obs-' + ck.source + '-day-wind-' + ck.date));
  }
  else { const w = (() => { try { return app.weather && app.weather.active && app.weather.active() ? app.weather.now() : null; } catch { return null; } })();
    for (const [node, val, def, unit] of [[inW, r.speed, w ? w.wind : null, 'M-PER-SEC'], [inD, r.fromDeg, w ? w.windDir : null, 'DEG']]) { const ov = I(node.slice(1, -1).replace('-input-', '-override-')); T(R, P('used'), ov); T(ov, RDF, A('Override')); T(ov, A('ofInput'), node); if (def != null) T(ov, A('defaultValue'), num(def, 6)); T(ov, A('value'), num(val, 6)); T(ov, Q('unit'), U(unit)); } }
  // the parameters, with units
  const pv = { windSpeedAt10m: r.speed, windDirectionFrom: r.fromDeg, roughnessLength: r.z0, referenceHeight: sm.conditions.referenceHeightM, airDensity: api.constants.rhoAir };
  if (m) { Object.assign(pv, { cellSize: m.cellSizeM, domainLength: m.domainM[0], domainWidth: m.domainM[1], domainHeight: m.domainM[2], timeStep: m.timeStepS, relaxationTime: m.tau0, smagorinskyConstant: m.smagorinskyCs, simulatedTime: run.simulatedSeconds, averagingWindow: run.averagingWindowSeconds }); if (sm.reference) Object.assign(pv, { houseHeight: sm.reference.heightM, windSpeedAtHouseHeight: sm.reference.speedMs, referenceDynamicPressure: sm.reference.dynamicPressurePa }); if (m.effectiveReynolds) pv.effectiveReynoldsNumber = m.effectiveReynolds.house; }
  for (const [name, unit, kind] of PARAMS) if (pv[name] != null && Number.isFinite(+pv[name])) { const node = I(RUN + '-' + name); T(R, W(name), node); qv(node, pv[name], unit, kind); }
  if (m) { const cv = { nx: m.grid[0], ny: m.grid[1], nz: m.grid[2], cells: m.cells, steps: run.steps, spin: run.spinSteps, avg: run.averagingSteps }; for (const [prop, k] of COUNTS) T(R, W(prop), int(cv[k])); }
  // the obstacles it voxelised, as links to the elements and items they come from
  const sc = api.scene && (() => { try { return api.scene(); } catch { return null; } })();
  if (m && sc) {
    const seen = new Set();
    const ev = api.evaluation && api.evaluation();
    if (ev) for (const e of ev.elements) if (!seen.has(e.id)) { seen.add(e.id); T(R, W('voxelises'), HOUSE(e.id)); }
    for (const o of [...sc.ob.ellipsoids, ...sc.ob.obbs]) if (o.id) T(R, W('voxelises'), I(NS.house + 'land/' + (/^(fence|rock|stone):/.test(o.id) ? 'garden-' + o.id.replace(':', '-') : o.id)));
  }
  // the results
  const res = api.results();
  if (res && res.available) {
    const RESULT = (node, foi, prop, value, unit, kind, eq) => { T(node, RDF, SOSA('Observation')); T(node, RDF, A('Result')); T(node, SOSA('hasFeatureOfInterest'), foi); T(node, SOSA('observedProperty'), O(prop)); T(node, SOSA('hasSimpleResult'), num(value, 6)); T(node, Q('unit'), U(unit)); T(node, Q('hasQuantityKind'), K(kind)); T(node, P('wasGeneratedBy'), R); T(node, A('byEquation'), EQN(eq)); T(node, A('simulated'), bool(true)); T(node, SOSA('resultTime'), iso(Date.now())); };
    const surf = (g, label, kindClass) => { const node = I(AX + 'wind-surface-' + String(g.key).replace(/[^A-Za-z0-9]/g, '-')); T(node, RDF, O(kindClass)); out.push(...labels(node, LABEL, label)); T(node, W('bearingFrom'), num(g.bearingDeg ?? 0, 4)); return node; };
    const ev = api.evaluation(), sf = api.surface();
    const items = [];
    for (const g of res.facades) items.push([g, 'Facade', { en: `Facade facing ${g.bearingDeg} degrees`, es: `Fachada orientada a ${g.bearingDeg} grados`, de: `Fassade nach ${g.bearingDeg} Grad` }]);
    for (const g of res.roofPlanes) items.push([g, 'RoofPlane', { en: `Roof plane facing ${g.bearingDeg} degrees`, es: `Faldón orientado a ${g.bearingDeg} grados`, de: `Dachfläche nach ${g.bearingDeg} Grad` }]);
    for (const [g, cls, lab] of items) {
      const node = surf(g, lab, cls), key = String(g.key).replace(/[^A-Za-z0-9]/g, '-');
      if (sf && ev) { const gi = sf.groups.findIndex(x => x.key === g.key), els = new Set(); sf.grp.forEach((x, i) => { if (x === gi) els.add(sf.el[i]); }); for (const e of els) T(node, W('consistsOf'), HOUSE(sf.elements[e].id)); }
      RESULT(I(RUN + '-cp-' + key), node, 'MeanPressureCoefficient', g.meanCp, 'UNITLESS', 'DimensionlessRatio', 'wind-cp');
      RESULT(I(RUN + '-p-' + key), node, 'MeanWindPressure', g.meanPressurePa, 'PA', 'Pressure', 'wind-cp');
    }
    for (const g of [...res.windows, ...res.doors]) {
      const key = g.id.replace(/[^A-Za-z0-9]/g, '-');
      RESULT(I(RUN + '-cp-' + key), HOUSE(g.id), 'MeanPressureCoefficient', g.meanCp, 'UNITLESS', 'DimensionlessRatio', 'wind-cp');
      RESULT(I(RUN + '-p-' + key), HOUSE(g.id), 'MeanWindPressure', g.meanPressurePa, 'PA', 'Pressure', 'wind-cp');
    }
    const ref = I(AX + 'wind-reference'); T(ref, RDF, O('ReferenceState')); out.push(...labels(ref, LABEL, { en: 'Wind at the height of the house', es: 'Viento a la altura de la casa', de: 'Wind in Hausdachhöhe' }));
    RESULT(I(RUN + '-qref'), ref, 'ReferenceDynamicPressure', res.reference.dynamicPressurePa, 'PA', 'Pressure', 'dynamic-pressure');
    const ped = res.pedestrian;
    if (ped) {
      const zone = I(AX + 'wind-pedestrian-zone'); T(zone, RDF, O('PedestrianZone')); out.push(...labels(zone, LABEL, { en: 'The garden at 1.5 m above the ground', es: 'El jardín a 1,5 m sobre el suelo', de: 'Der Garten in 1,5 m Höhe' }));
      RESULT(I(RUN + '-pedmax'), zone, 'MaximumPedestrianSpeed', ped.maxSpeedMs, 'M-PER-SEC', 'Speed', 'speed-up');
      RESULT(I(RUN + '-pedratio'), zone, 'MaximumSpeedUpRatio', ped.maxSpeedUpRatio, 'UNITLESS', 'DimensionlessRatio', 'speed-up');
      T(I(RUN + '-pedmax'), W('atX'), num(ped.maxAt[0], 5)); T(I(RUN + '-pedmax'), W('atY'), num(ped.maxAt[1], 5));
    }
  }
  return out.join('\n') + '\n';
}
