// The marks over things with a problem: the red X of a device without supply and the amber pause of one that rests (systems.js), the "!" over
// what lost its support (structure.js). They are sprites drawn over everything, so a mark shows through walls: you see every problem of the
// house at once. The option here, "only in sight", draws a mark only where the thing itself can be seen: one behind a wall, a floor or the roof
// is hidden by it, as the thing is.
//
// How: the materials test depth while the option is on. A mark sits at its thing, which is on or in a wall, so the sprite's depth is pulled
// PULL metres toward the camera (the picture does not move): a socket on the near face of a wall keeps its mark, one on the far face does not.
// With x-ray on the walls are see-through and every mark shows, whatever the option says.
//   app.marks = { get() -> { sightOnly, effective }, set({ sightOnly }) }      event 'marks'      Display panel: "Problem marks only in sight"
import { app } from './app.js';

const PULL = '0.12';
const mats = new Set();
let sightOnly = false;
const xray = () => !!(app.svc && app.svc.isXray && app.svc.isXray());
const effective = () => sightOnly && !xray();

// a sprite material of a mark: registers it and patches its depth
export function markMaterial(m) {
  m.onBeforeCompile = s => {
    s.vertexShader = s.vertexShader.replace('gl_Position = projectionMatrix * mvPosition;',
      `gl_Position = projectionMatrix * mvPosition;
	{ float pull = min(${PULL}, -mvPosition.z * 0.5); vec4 nearer = projectionMatrix * (mvPosition + vec4(0.0, 0.0, pull, 0.0)); gl_Position.z = nearer.z / nearer.w * gl_Position.w; }`);
  };
  m.customProgramCacheKey = () => 'mark-pull-' + PULL;
  m.depthTest = effective(); mats.add(m);
  return m;
}
function apply() { const d = effective(); for (const m of mats) m.depthTest = d; if (app.requestRender) app.requestRender(); }
const get = () => ({ sightOnly, effective: effective() });
function set(o = {}) {
  if (o.sightOnly != null) sightOnly = !!o.sightOnly;
  apply(); app.emit('marks', get());
  return get();
}
app.marks = { get, set };
app.on('xray', apply);
