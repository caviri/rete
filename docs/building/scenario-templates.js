// Starting points for the scenario editor: six scenarios built from what the data has (their ids come from the data, not from this file) and a few
// requirements written as core SHACL shapes. The shapes run on the STATE GRAPH of a scenario (state-graph.js), not on the graph files.
import { app } from './app.js';
import { IRI_BASE } from './queries.js';

export const SHAPE_HEADER = `@prefix sh: <http://www.w3.org/ns/shacl#> .
@prefix xsd: <http://www.w3.org/2001/XMLSchema#> .
@prefix rdfs: <http://www.w3.org/2000/01/rdf-schema#> .
@prefix bot: <https://w3id.org/bot#> .
@prefix sys: <https://w3id.org/rete/cad/sys#> .
@prefix s: <https://w3id.org/rete/cad/fzk-haus/sys/> .
@prefix my: <urn:rete:building:shape:> .
`;
const msg = (en, es, de) => `sh:message ${JSON.stringify(en)}@en, ${JSON.stringify(es)}@es, ${JSON.stringify(de)}@de`;
const nodes = () => app.systems.nodes;
const fridge = () => (nodes().find(n => n.type === 'socket-appliance' && /fridge/i.test(n.label)) || {}).id;
const sink = () => (nodes().find(n => n.type === 'sink' && n.room && /K[uü]che/i.test((app.systems.rooms.find(r => r.guid === n.room) || {}).label || '')) || nodes().find(n => n.type === 'sink') || {}).id;
const room = label => (app.systems.rooms.find(r => r.label === label) || {}).guid;
const off = id => (app.systems.scenarios.find(s => s.id === id) || { off: [] }).off.slice();
// one shape: a target, one property constraint and its message in three languages (the message sits on the property shape: that is where the engine reads it)
const shape = (name, target, path, constraint, en, es, de) => `my:${name} a sh:NodeShape ;\n  ${target} ;\n  sh:property [ sh:path ${path} ; ${constraint} ;\n    ${msg(en, es, de)} ] .\n`;
// one requirement = { id, labels (en, es, de), shape (Turtle without the prefixes) }
export function requirements() {
  const out = [
    { id: 'smoke', labels: { en: 'Every smoke detector is still powered', es: 'Todos los detectores de humo siguen con suministro', de: 'Jeder Rauchmelder wird weiter versorgt' },
      shape: shape('SmokeDetectorsPowered', 'sh:targetClass sys:SmokeDetector', 'sys:isLive', 'sh:hasValue true', 'A smoke detector has lost its power.', 'Un detector de humo se ha quedado sin suministro.', 'Ein Rauchmelder hat keine Versorgung mehr.') },
    { id: 'light', labels: { en: 'No room is left without light', es: 'Ninguna habitación se queda sin luz', de: 'Kein Raum bleibt ohne Licht' },
      shape: shape('RoomsKeepLight', 'sh:targetClass bot:Space', 'sys:liveLightCount', 'sh:minInclusive 1', 'This room has lights but none has power.', 'Esta habitación tiene luminarias pero ninguna tiene suministro.', 'Dieser Raum hat Leuchten, aber keine wird versorgt.') },
    { id: 'nothing-else', labels: { en: 'Nothing else loses its supply', es: 'Nada más pierde el suministro', de: 'Nichts sonst verliert die Versorgung' },
      shape: shape('NothingElseCut', 'sh:targetClass sys:Device', 'sys:affected', 'sh:hasValue false', 'This thing lost its supply because of the scenario.', 'Esto ha perdido el suministro por el escenario.', 'Dies hat wegen des Szenarios die Versorgung verloren.') },
  ];
  const f = fridge(); if (f) out.push({ id: 'fridge', labels: { en: 'The fridge-freezer stays on', es: 'El frigorífico-congelador sigue encendido', de: 'Der Kühl-Gefrierschrank bleibt an' },
    shape: shape('FridgeStaysOn', `sh:targetNode s:${f}`, 'sys:isLive', 'sh:hasValue true', 'The fridge-freezer has no power.', 'El frigorífico-congelador no tiene suministro.', 'Der Kühl-Gefrierschrank hat keinen Strom.') });
  const k = sink(); if (k) out.push({ id: 'water', labels: { en: 'The kitchen sink still has water', es: 'El fregadero de la cocina sigue con agua', de: 'Das Spülbecken der Küche hat weiter Wasser' },
    shape: shape('KitchenSinkHasWater', `sh:targetNode s:${k}`, 'sys:isLive', 'sh:hasValue true', 'The sink has no water.', 'El fregadero no tiene agua.', 'Das Spülbecken hat kein Wasser.') });
  const w = room('Wohnen'); if (w) out.push({ id: 'temp', labels: { en: 'The living room stays above 16 °C (the model day; needs the scenario running)', es: 'El salón se mantiene por encima de 16 °C (día del modelo; requiere el escenario en marcha)', de: 'Das Wohnzimmer bleibt über 16 °C (Modelltag; das Szenario muss laufen)' },
    shape: shape('LivingRoomAbove16', `sh:targetNode <${IRI_BASE}${w}>`, 'sys:minAirTemperatureC', 'sh:minCount 1 ; sh:minInclusive 16', 'The living room falls below 16 °C.', 'El salón baja de 16 °C.', 'Das Wohnzimmer fällt unter 16 °C.') });
  return out;
}
export const addRequirement = (text, req) => { const body = (text || '').trim(); return (body ? body + '\n\n' : SHAPE_HEADER + '\n') + req.shape; };

const steps = {
  windows: `SELECT ?thing WHERE {\n  ?thing cad:ifcClass "IfcWindow" ; rdfs:label ?l .\n  FILTER(LANG(?l) = "en" && CONTAINS(?l, "ground floor"))\n}`,
};
export function templates() {
  const f = fridge(), req = id => requirements().find(r => r.id === id), shapes = ids => ids.map(req).filter(Boolean).reduce((t, r) => addRequirement(t, r), '');
  const T = (id, labels, descriptions, category, icon, stepsList, ids) => ({ id, labels, descriptions, description: descriptions.en, category, icon, tags: ['template'], steps: stepsList, expect: { shaclTurtle: shapes(ids), labels: {} } });
  const out = [
    T('trip-a-breaker', { en: 'Trip a breaker', es: 'Saltar un interruptor automático', de: 'Leitungsschutzschalter auslösen' }, { en: 'The kitchen breaker trips. What loses power, and do the smoke detectors and the fridge keep it?', es: 'Salta el interruptor automático de la cocina. ¿Qué se queda sin suministro y lo conservan los detectores de humo y el frigorífico?', de: 'Der Leitungsschutzschalter der Küche löst aus. Was verliert die Versorgung, und behalten Rauchmelder und Kühlschrank sie?' }, 'electrical', 'bolt',
      [{ select: { ids: off('trip-breaker-kitchen') }, set: { state: 'off' } }], ['smoke', 'fridge']),
    T('close-a-valve', { en: 'Close a valve', es: 'Cerrar una válvula', de: 'Ein Ventil schließen' }, { en: 'The valve of the bathroom is closed. Does the kitchen still have water?', es: 'Se cierra la válvula del baño. ¿Sigue la cocina con agua?', de: 'Das Ventil des Bades wird geschlossen. Hat die Küche weiter Wasser?' }, 'water', 'cloud',
      [{ select: { ids: off('water-bath-closed') }, set: { state: 'closed' } }], ['water']),
    T('windows-open-in-rain', { en: 'Leave windows open while it rains', es: 'Dejar las ventanas abiertas con lluvia', de: 'Fenster bei Regen offen lassen' }, { en: 'Every window of the ground floor is open and it rains. Run it and check the living room.', es: 'Todas las ventanas de la planta baja están abiertas y llueve. Ejecútalo y comprueba el salón.', de: 'Alle Fenster im Erdgeschoss sind offen und es regnet. Ausführen und das Wohnzimmer prüfen.' }, 'weather', 'sun',
      [{ select: { sparql: steps.windows }, set: { state: 'open' } }, { param: { weather: { preset: 'rain' } } }], ['temp']),
    T('cold-night-heat-pump-off', { en: 'Cold night, heat pump off', es: 'Noche fría, bomba de calor apagada', de: 'Kalte Nacht, Wärmepumpe aus' }, { en: 'A cold snap at 3 in the morning with the heat pump off. Does the living room hold 16 °C?', es: 'Una ola de frío a las 3 de la madrugada con la bomba de calor apagada. ¿Aguanta el salón los 16 °C?', de: 'Kälteeinbruch um 3 Uhr nachts bei ausgeschalteter Wärmepumpe. Hält das Wohnzimmer 16 °C?' }, 'mixed', 'thermal',
      [{ select: { ids: off('heat-pump-off') }, set: { state: 'off' } }, { param: { weather: { preset: 'coldsnap' } } }, { param: { time: { date: '2026-01-15', time: 3 } } }], ['temp']),
    T('storm-with-power-cut', { en: 'Storm with a power cut', es: 'Tormenta con corte de luz', de: 'Sturm mit Stromausfall' }, { en: 'A storm and the street supply is cut. Do the smoke detectors keep their power?', es: 'Una tormenta y se corta el suministro de la calle. ¿Conservan los detectores de humo el suministro?', de: 'Ein Sturm, und die Versorgung der Straße fällt aus. Behalten die Rauchmelder die Versorgung?' }, 'mixed', 'cloud',
      [{ select: { ids: off('street-power-cut') }, set: { state: 'off' } }, { param: { weather: { preset: 'storm' } } }], ['smoke']),
  ];
  if (f) out.push(T('holiday-mode', { en: 'Holiday mode (everything off but the fridge)', es: 'Modo vacaciones (todo apagado salvo el frigorífico)', de: 'Urlaubsmodus (alles aus außer dem Kühlschrank)' }, { en: 'Every breaker that does not feed the fridge-freezer is switched off. The fridge must stay on.', es: 'Se apaga todo interruptor automático que no alimenta el frigorífico-congelador. El frigorífico debe seguir encendido.', de: 'Jeder Leitungsschutzschalter, der den Kühl-Gefrierschrank nicht versorgt, wird ausgeschaltet. Der Kühlschrank muss an bleiben.' }, 'electrical', 'plug',
      [{ select: { sparql: `SELECT ?thing WHERE {\n  ?thing a sys:Breaker .\n  FILTER NOT EXISTS { ?thing brick:feeds+ s:${f} }\n}` }, set: { state: 'off' } }], ['fridge']));
  return out.filter(x => x.steps.every(s => !s.select || !s.select.ids || s.select.ids.length));
}
