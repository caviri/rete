// The hand-made design of the façade decoration (facade.js): colours and sizes in one place. Nothing here is geometry; facade.js derives every position
// from the real openings, walls, roof and fixtures at run time, and these numbers say how the things look.
//
// PALETTE (one coherent set for a small rendered German house with a red-tile roof):
//   render   #ece1c8  the wall (materials.js, for reference only: not drawn here)
//   trim     #f5f2ea  painted render bands (Faschen) around openings, fascia, bargeboards, base band and number plate: a lighter tone than the wall
//   stone    #b9b6ae  window sills (with their drip lip) and the sundial plate, natural stone grey, matt
//   zinc     #7d848a  gutters, downpipes, the barrel's diverter, the canopy sheet (a little metal)
//   steel    #3a3f44  anthracite: tie rods, hinge straps, brackets, the sundial's frame and style
//   larch    #a98458  the clad gables (natural larch, each board a little different) and the canopy's frame, so the entrance belongs to them
//   timber   #5f4b36  dark stained timber: flower boxes, trellis, bench, deck
//   sage     #7f9a86  shutters, chairs, parasol stripes: one muted grey-green that sits between the red tiles and the beige render
//   plants   leaves #3f7a3a / #4f8a3f, geranium red #c8343a, pink #e0658a, white #f2ece8; vine green, autumn #b5281f to #d9772b
export const PALETTE = {
  trim: '#f5f2ea', stone: '#b9b6ae', zinc: '#7d848a', steel: '#3a3f44', larch: '#a98458', timber: '#5f4b36', timberLight: '#c8b08a',
  sage: '#7f9a86', sageDark: '#5d7664', base: '#c9c0ac', terracotta: '#b0603e', cream: '#efe6d2', coir: '#8a6c48', graphite: '#2c3034', gravel: '#a9a69d',
  leaf: ['#3f7a3a', '#4f8a3f', '#3a6e38', '#5a9444'], flower: ['#c8343a', '#e0658a', '#f2ece8', '#c8343a', '#d94a6a'],
  autumnA: '#b5281f', autumnB: '#d9772b', dry: '#6b5a3c', vine: '#62a84a', stem: '#5b4a2e', hose: '#3f9a5a', lamp: '#fff0c8',
};
export const DIM = {
  band: 0.115, bandDoor: 0.095, bandTerrace: 0.08, bandD0: 0.004, bandD1: 0.024,   // the render band around an opening: width, and its distance off the wall (a few mm gap, 2 cm proud)
  sillProj: 0.1, sillT: 0.04, sillOver: 0.035, sillGap: 0.004,                      // the sill: how far it projects, its thickness, how much wider than the band, the gap under the window
  baseH: 0.3, baseD: 0.016,                                                         // the base band (plinth colour): height and thickness
  shutter: { hingeOut: 0.13, d0: 0.04, d1: 0.065, rails: 0.07, stile: 0.05, slat: 0.06, tilt: 0.55, over: 0, below: 0, margin: 0.05 },   // as high as the opening (over, below: 0); d1 - d0: a leaf's thickness
  box: { drop: 0.2, h: 0.17, d0: 0.03, d1: 0.235, lenFromWindow: 0.4 },
  gutter: { r: 0.065, out: 0.16, fascia: 0.245, fasciaT: 0.022, pipeR: 0.04, pipeX: 0.2, pipeOff: 0.075, pipeJog: 0.14 },
  canopy: { width: 1.9, depth: 0.9, zWall: 2.52, tilt: 0.1 },
  cladding: { pitch: 0.125, board: 0.118, d0: 0.004, d1: 0.03, bottom: 2.9, beltH: 0.07 },
  trellis: { maxW: 1.8, maxH: 2.6, spacing: 0.3, off: 0.05, margin: 0.12 },
};
// the number on the plate: invented decoration, the data has no address
export const HOUSE_NUMBER = '12';
// the weather rules for the living things, in one place
export const RULES = {
  frostBelowC: 0,                        // the day's minimum temperature under this: flowers gone and brown, vine bare
  dormantMonths: [11, 0, 1],             // December, January, February without frost: still dormant (0-based months)
  autumnFrom: [8, 22], autumnTo: [10, 12], // vine colour turns from green to autumn red between these dates (month 0-based, day)
  parasolMaxWind: 8, parasolMinTemp: 14, parasolMaxCloud: 0.65, parasolMinSun: 12,
  typicalMinC: [-1, -1, 1, 3, 6, 9, 11, 11, 8, 5, 2, 0],   // Karlsruhe, a typical day's minimum by month, used only when there is no weather source
};
export const VINE = { coverage: 0.7 };
