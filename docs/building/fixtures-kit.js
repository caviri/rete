// The homemade CO2 monitor kit of the 2026-12-04 data (system `kit`): a side table, a breadboard, an Arduino Uno-class board, an NDIR sensor module, three
// 5 mm LEDs with their resistors, a USB power supply, and 30 pins. A designed, homemade example on the living room's side table; it is not part of the house's controls.
//
// Placement: every node of the system is drawn from its own `box` ([x0, y0, z0, x1, y1, z1], world axes, metres: the data says "draw from box"), so the node's group sits
// at the CENTRE of its box with no rotation (systems.js `place()` uses kitCentre()) and the builders below work in world coordinates minus that centre. The boxes of the
// table and of the board are met within a millimetre (check_building_kit.mjs measures it).
// Draw calls: everything goes through the services BatchSet like any fixture; the materials are plain (no texture, no environment map), the breadboard's holes are
// merged geometry and not a texture, and the 30 pins are one tiny post each (a part of their own, so each stays pickable and highlights alone).
// The three LEDs are `k.part('led', ...)` with their own emissive material: kit.js lights the one the living room's CO2 asks for.
import * as THREE from 'three';
import { mergeGeometries } from 'three/addons/utils/BufferGeometryUtils.js';

export const KIT_TYPES = new Set(['side-table', 'breadboard', 'microcontroller-board', 'co2-sensor-module', 'resistor', 'led', 'usb-power-supply', 'co2-monitor-kit', 'kit-pin']);
export const LED_TINT = { green: ['#2f8f4e', '#3dff72'], amber: ['#b98310', '#ffb61f'], red: ['#a32424', '#ff2d1c'] };   // [colour of the unlit plastic, colour of the light]

// the box of a kit node: the data's, or (older data) its point and size
export function kitBoxOf(n) {
  if (n.box && n.box.length === 6) return n.box;
  const p = n.p, s = n.size || [0.01, 0.01, 0.01];
  return [p[0] - s[0] / 2, p[1] - s[1] / 2, p[2] - s[2] / 2, p[0] + s[0] / 2, p[1] + s[1] / 2, p[2] + s[2] / 2];
}
export const kitCentre = n => { const b = kitBoxOf(n); return [(b[0] + b[3]) / 2, (b[1] + b[4]) / 2, (b[2] + b[5]) / 2]; };

let PALREF = null;
// the material name of a wire in its own colour (the data's `colourHex`), made once
export function kitWireName(hex) { const name = 'kitw' + hex; if (PALREF && !PALREF[name]) PALREF[name] = [hex, 0.55, 0]; return name; }
// the radius a kit run is drawn with: a jumper wire is 1 mm in the data and drawn 2.2 mm across so that it reads; the USB cable 5 mm
export const kitRunRadius = run => (run.props && run.props.wire === 'jumper' ? 0.0011 : Math.max(run.d / 2 * 1.25, 0.0012));

export function installKit({ BUILD, PAL, mat, lampMat, app }) {
  PALREF = PAL;
  Object.assign(PAL, {
    kitpaint: ['#d9cfb8', 0.75, 0], kitwood: ['#b99a6b', 0.7, 0], kitteal: ['#0a7c92', 0.45, 0.1], kitgold: ['#d6a82a', 0.4, 0.25], kitbrown: ['#7a4a22', 0.6, 0],
    kitwhite: ['#f1f1ec', 0.55, 0], kittan: ['#d9c08b', 0.7, 0], kitsilver: ['#c9ced3', 0.35, 0.3], kitblack: ['#1b1d21', 0.6, 0.05],
  });
  // a frame: boxes and cylinders given in the world's coordinates, placed relative to the centre of the node's box
  const frame = (k, n) => {
    const c = kitCentre(n);
    return {
      box: (m, x0, y0, z0, x1, y1, z1) => k.box(m, x1 - x0, y1 - y0, z1 - z0, (x0 + x1) / 2 - c[0], (y0 + y1) / 2 - c[1], (z0 + z1) / 2 - c[2]),
      cyl: (m, r, len, axis, x, y, z, seg = 10) => k.cyl(m, r, len, axis, x - c[0], y - c[1], z - c[2], r, seg),
      at: (x, y, z) => [x - c[0], y - c[1], z - c[2]],
    };
  };
  const hit = (k, n, pad = 0.004) => { const b = kitBoxOf(n); k.hitSpec = { size: [Math.max(pad, b[3] - b[0]), Math.max(pad, b[4] - b[1]), Math.max(pad, b[5] - b[2])], at: [0, 0, 0] }; };

  BUILD['side-table'] = (k, n) => {
    const b = kitBoxOf(n), f = frame(k, n), [x0, y0, , x1, y1, z1] = b, top = 0.03, leg = 0.04, ap = 0.012;
    f.box('kitpaint', x0, y0, z1 - top, x1, y1, z1);                                   // the top (the body)
    for (const [lx, ly] of [[x0, y0], [x1 - leg, y0], [x0, y1 - leg], [x1 - leg, y1 - leg]]) f.box('kitwood', lx, ly, 0, lx + leg, ly + leg, z1 - top);   // four legs
    f.box('kitwood', x0 + leg, y0 + 0.004, z1 - top - 0.07, x1 - leg, y0 + 0.004 + ap, z1 - top); f.box('kitwood', x0 + leg, y1 - 0.004 - ap, z1 - top - 0.07, x1 - leg, y1 - 0.004, z1 - top);   // two aprons
    f.box('kitwood', x0 + 0.004, y0 + leg, z1 - top - 0.07, x0 + 0.004 + ap, y1 - leg, z1 - top); f.box('kitwood', x1 - 0.004 - ap, y0 + leg, z1 - top - 0.07, x1 - 0.004, y1 - leg, z1 - top);
    hit(k, n, 0.02);
  };

  BUILD.breadboard = (k, n) => {
    const b = kitBoxOf(n), f = frame(k, n), [x0, y0, z0, x1, y1, z1] = b, kb = (app && app.systems && app.systems.kit && app.systems.kit.breadboard) || null, g = kb && kb.grid;
    f.box('kitwhite', x0, y0, z0, x1, y1, z1);                                                  // the body
    const t = z1 + 0.0004, h = 0.0006;
    f.box('kitblack', x0 + 0.002, (y0 + y1) / 2 - 0.0016, z1, x1 - 0.002, (y0 + y1) / 2 + 0.0016, t);   // the centre channel
    // the holes: a dark square per tie point, merged into the body's pass (a row of 30 columns, five rows a to e and five rows f to j, and the GND rail along the north edge)
    const cols = g ? g.columns : 30, cx0 = g ? g.columnX0M : x0 + 0.0038, pitch = g ? g.pitchM : 0.00254, rows = g ? Object.values(g.rows) : [], rail = g ? g.gndRailY : y1 - 0.004;
    const s = 0.0009;
    for (let i = 0; i < cols; i++) { const x = cx0 + i * pitch; for (const y of rows) f.box('kitblack', x - s / 2, y - s / 2, z1, x + s / 2, y + s / 2, z1 + h); if (i % 2 === 0 || i < 5) f.box('kitblack', x - s / 2, rail - s / 2, z1, x + s / 2, rail + s / 2, z1 + h); }
    f.box('blue', x0 + 0.002, rail + 0.0022, z1, x1 - 0.002, rail + 0.0028, z1 + h);   // the blue line of the GND rail
    hit(k, n);
  };

  BUILD['microcontroller-board'] = (k, n) => {
    const b = kitBoxOf(n), f = frame(k, n), [x0, y0, z0, , y1, z1] = b, pcb = z0 + 0.0015, top = pcb + 0.0016;
    f.box('kitteal', x0, y0, pcb, x0 + 0.066, y1, top);                                          // the board (the body); the USB jack reaches the box's east end
    for (const [fx, fy] of [[x0 + 0.002, y0 + 0.002], [x0 + 0.064, y0 + 0.002], [x0 + 0.002, y1 - 0.005], [x0 + 0.064, y1 - 0.005]]) f.box('kitblack', fx, fy, z0, fx + 0.003, fy + 0.003, pcb);   // four feet
    f.box('kitsilver', x0 + 0.0555, 0.519, top, x0 + 0.072, 0.531, z1);                          // the USB-B jack (east end)
    f.box('kitblack', x0, 0.5175, top, x0 + 0.0165, 0.5365, top + 0.0105);                       // the DC jack (west end)
    f.box('kitblack', x0 + 0.0175, 0.5215, top, x0 + 0.0525, 0.5285, top + 0.004);               // the ATmega chip
    f.box('kitsilver', x0 + 0.056, 0.537, top, x0 + 0.067, 0.542, top + 0.0035);                 // the crystal
    f.cyl('red', 0.0025, 0.004, 'z', x0 + 0.005, y1 - 0.0075, top + 0.002);                      // the reset button
    f.box('kitblack', x0 + 0.0165, 0.4995, top, x0 + 0.0455, 0.5025, top + 0.0085);              // the header of the digital pins (south edge)
    f.box('kitblack', x0 + 0.0245, 0.5475, top, x0 + 0.0325, 0.5505, top + 0.0085);              // the power header (north edge)
    hit(k, n);
  };

  BUILD['co2-sensor-module'] = (k, n) => {
    const b = kitBoxOf(n), f = frame(k, n), [x0, y0, z0, x1, y1, z1] = b;
    f.box('kitgold', x0, y0, z0, x1, y1, z1);                                                    // the gold-coloured module
    f.box('kitblack', x0 + 0.004, y0 + 0.011, z1, x1 - 0.004, y1 - 0.005, z1 + 0.0004);          // the window of the gas chamber
    f.cyl('kitsilver', 0.0035, 0.0006, 'z', (x0 + x1) / 2, y0 + 0.0075, z1 + 0.0003);            // the sensing element
    hit(k, n);
  };

  BUILD.resistor = (k, n) => {
    const b = kitBoxOf(n), f = frame(k, n), [x0, y0, z0, x1, y1, z1] = b, cx = (x0 + x1) / 2, cy = (y0 + y1) / 2, zc = z1 - 0.0016, r = 0.0016;
    f.cyl('kittan', r, 0.0063, 'x', cx, cy, zc, 10);                                             // the body: a 220 ohm 1/4 W resistor, red red brown gold
    for (const [dx, m] of [[-0.0021, 'red'], [-0.0008, 'red'], [0.0005, 'kitbrown'], [0.0023, 'kitgold']]) f.cyl(m, r + 0.0001, 0.0006, 'x', cx + dx, cy, zc, 10);
    for (const sx of [-1, 1]) { f.cyl('kitsilver', 0.00025, zc - z0, 'z', cx + sx * 0.0035, cy, (zc + z0) / 2, 5); f.cyl('kitsilver', 0.00025, 0.0006, 'x', cx + sx * 0.0033, cy, zc, 5); }   // the two legs, down to the breadboard
    hit(k, n);
  };

  BUILD.led = (k, n) => {
    const b = kitBoxOf(n), f = frame(k, n), [x0, y0, z0, x1, y1, z1] = b, cx = (x0 + x1) / 2, cy = (y0 + y1) / 2, col = (n.props && n.props.lightColour) || 'green', tint = LED_TINT[col] || LED_TINT.green;
    const base = z1 - 0.0085, rr = 0.0025;
    f.cyl('kitblack', 0.003, 0.001, 'z', cx, cy, base + 0.0005, 14);                             // the flange (the body)
    for (const sx of [-1, 1]) f.cyl('kitsilver', 0.00025, base - z0, 'z', cx + sx * 0.0015, cy, (base + z0) / 2, 5);   // the legs: anode (west) and cathode, bent down to the breadboard
    const pair = lampMat(tint[1]); pair.live.color.set(tint[0]);
    const cyl = new THREE.CylinderGeometry(rr, rr, 0.0045, 14); cyl.rotateX(Math.PI / 2); cyl.translate(0, 0, 0.00225);
    const dome = new THREE.SphereGeometry(rr, 14, 8, 0, Math.PI * 2, 0, Math.PI / 2); dome.rotateX(Math.PI / 2); dome.translate(0, 0, 0.0045);
    const lens = mergeGeometries([cyl.toNonIndexed(), dome.toNonIndexed()].map(g => { g.deleteAttribute('uv'); return g; }), false);
    const [px, py, pz] = f.at(cx, cy, base + 0.001); k.part('led', pair, lens, px, py, pz);
    hit(k, n);
  };

  BUILD['usb-power-supply'] = (k, n) => {
    const b = kitBoxOf(n), f = frame(k, n), [x0, y0, z0, x1, y1, z1] = b, cx = (x0 + x1) / 2, cz = (z0 + z1) / 2;
    f.box('kitwhite', x0, y0, z0, x1, y1, z1);                                                   // the plug-in body
    for (const sx of [-1, 1]) f.box('kitsilver', cx + sx * 0.0115 - 0.003, y0 - 0.014, cz - 0.0008, cx + sx * 0.0115 + 0.003, y0, cz + 0.0008);   // the two blades towards the wall
    f.box('kitsilver', cx - 0.006, y1, cz - 0.0023, cx + 0.006, y1 + 0.0015, cz + 0.0023);       // the USB-A port
    f.box('kitblack', cx - 0.0045, y1 + 0.0004, cz - 0.0007, cx + 0.0045, y1 + 0.0016, cz + 0.0007);
    hit(k, n);
  };

  BUILD['co2-monitor-kit'] = (k, n) => {   // the whole kit has no body of its own: a hairline outline of its footprint on the table top (it marks where the kit stands), and an invisible flat footprint under the parts that takes the click on the table between them
    const b = kitBoxOf(n), top = (app && app.systems && app.systems.kit && app.systems.kit.table && app.systems.kit.table.topZ) || b[2] + 0.001, w = 0.0012, h = 0.0004;
    const c = kitCentre(n), strip = (x0, y0, x1, y1) => new THREE.BoxGeometry(x1 - x0, y1 - y0, h).translate((x0 + x1) / 2 - c[0], (y0 + y1) / 2 - c[1], top + h / 2 - c[2]);
    k.put(mat('kitwhite', k.sys), mergeGeometries([strip(b[0], b[1], b[3], b[1] + w), strip(b[0], b[4] - w, b[3], b[4]), strip(b[0], b[1] + w, b[0] + w, b[4] - w), strip(b[3] - w, b[1] + w, b[3], b[4] - w)], false));   // one piece: the four strips
    k.hitSpec = { size: [b[3] - b[0], b[4] - b[1], 0.002], at: [0, 0, b[2] + 0.0015 - (b[2] + b[5]) / 2] };
  };

  BUILD['kit-pin'] = (k, n) => {   // one post of metal, 1.2 mm across and as high as the pin's box: the pin stays a part of its own (pick, highlight, listed in the kit's card)
    const b = kitBoxOf(n), f = frame(k, n);
    f.box('kitgold', (b[0] + b[3]) / 2 - 0.0006, (b[1] + b[4]) / 2 - 0.0006, b[2], (b[0] + b[3]) / 2 + 0.0006, (b[1] + b[4]) / 2 + 0.0006, b[5]);
    k.hitSpec = { size: [0.006, 0.006, 0.006], at: [0, 0, 0] };
  };
}
