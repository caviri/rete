// The hand-made layout of the far landscape (landscape.js draws it). Not a map: a painted diorama of the Upper Rhine plain near Karlsruhe, low
// resolution on purpose. Everything is in the COMPASS frame of the site: metres from the middle of the house, E = east, N = true north;
// landscape.js puts that frame into the model with the site's north (app.sun.site.northAzimuthDeg, the same turn the sun uses).
// Bearings are degrees clockwise from true north. Edit a number here to move a thing; nothing else depends on it.
//
//   Rhine        a wide band 1.8 to 2.8 km WEST of the house (bearing 270), a gentle curve, flowing north
//   stream       a small stream across the plain 0.8 km NORTH
//   Karlsruhe    a town of low houses, a church tower, two office blocks, a chimney and a water tower, 3.2 km to the SOUTH-SOUTH-WEST (193 degrees; the real centre is about 10 km away)
//   campus       a wooded research-campus-like cluster (low boxes among trees, no name) 2.4 km to the NORTH-EAST (45 degrees)
//   villages     SW (bearing 212), E (96) and N (347)
//   Kraichgau    low rolling hills E / NE, 11 km, with a row of wind turbines on the crest
//   Black Forest the dark foothills (8.5 km) and the high range (21 km) to the SE and S (100 to 215 degrees), a second, bluer range at 33 km
//                with a transmitter mast on the summit at 158 degrees
//   Vosges       a faint pale line far to the W beyond the Rhine (Palatinate Forest and Vosges, 40 km)
//   Odenwald     a very faint low line far to the N (42 km)
//   plain        patchwork of fields, blocks of woods, hedgerows, farms, a country road, a second road, a railway and a power line

export const RIVER = { e0: -2300, width: 320, a1: 520, k1: 1 / 7000, p1: 0.9, a2: 150, k2: 1 / 2100, p2: 2.1 };
export const riverE = n => RIVER.e0 + RIVER.a1 * Math.sin(n * RIVER.k1 + RIVER.p1) + RIVER.a2 * Math.sin(n * RIVER.k2 + RIVER.p2);
export const riverSlope = n => RIVER.a1 * RIVER.k1 * Math.cos(n * RIVER.k1 + RIVER.p1) + RIVER.a2 * RIVER.k2 * Math.cos(n * RIVER.k2 + RIVER.p2);

export const STREAM = { n0: 780, width: 11, a1: 110, k1: 1 / 430, p1: 0.3, a2: 40, k2: 1 / 140, p2: 1.1 };
export const streamN = e => STREAM.n0 + STREAM.a1 * Math.sin(e * STREAM.k1 + STREAM.p1) + STREAM.a2 * Math.sin(e * STREAM.k2 + STREAM.p2);
export const streamSlope = e => STREAM.a1 * STREAM.k1 * Math.cos(e * STREAM.k1 + STREAM.p1) + STREAM.a2 * STREAM.k2 * Math.cos(e * STREAM.k2 + STREAM.p2);

// ridge lines: bearing range, distance of the crest, height of the crest (before the diorama's exaggeration `ex`), colour of the forest or field on them
export const RIDGES = [
  { id: 'kraichgau', name: 'Kraichgau', b0: 18, b1: 128, r: 11000, h: 200, ex: 1.7, col: '#5f7d49', foot: '#7d9a58', seed: 3, tier: 0 },
  { id: 'foothills', name: 'Black Forest foothills', b0: 92, b1: 220, r: 8500, h: 240, ex: 1.7, col: '#2c4a30', foot: '#48663a', seed: 7, tier: 0 },
  { id: 'blackforest', name: 'Black Forest', b0: 98, b1: 212, r: 21000, h: 720, ex: 1.5, col: '#1a3123', foot: '#344d34', seed: 11, tier: 0 },
  { id: 'blackforestBack', name: 'Black Forest', b0: 124, b1: 202, r: 33000, h: 1020, ex: 1.5, col: '#2c4640', foot: '#3a5545', seed: 17, tier: 0, bump: { b: 158, w: 6, k: 0.32 } },
  { id: 'vosges', name: 'Vosges', b0: 236, b1: 314, r: 40000, h: 600, ex: 1.6, col: '#4d6376', foot: '#5d7480', seed: 23, tier: 0 },
  { id: 'odenwald', name: 'Odenwald', b0: -14, b1: 34, r: 42000, h: 440, ex: 1.6, col: '#52684f', foot: '#667c5a', seed: 29, tier: 0 },
];

// settlements: centre (E, N), radius, kind
export const SETTLEMENTS = [
  { id: 'karlsruhe', name: 'Karlsruhe', e: -720, n: -3118, r: 720, kind: 'town', spacing: 68 },   // bearing 193, 3.2 km drawn (the real centre is about 10 km SSW)
  { id: 'villageSW', name: 'Village', e: -840, n: -1340, r: 230, kind: 'village', spacing: 66 },
  { id: 'villageE', name: 'Village', e: 2300, n: -250, r: 270, kind: 'village', spacing: 66 },
  { id: 'villageN', name: 'Village', e: -340, n: 1560, r: 210, kind: 'village', spacing: 66 },
  { id: 'campus', name: '', e: 1700, n: 1750, r: 380, kind: 'campus', spacing: 84 },   // low boxes among trees, NE, no name
];

// country roads and the railway: polylines (E, N)
export const ROADS = [
  { id: 'road1', width: 7, pts: [[-4300, -1060], [-2900, -1030], [-1800, -1010], [-1200, -780], [-420, -540], [600, -480], [1900, -330], [3500, -70], [6200, 310]] },
  { id: 'road2', width: 6.5, pts: [[-380, -3400], [-470, -2200], [-420, -1100], [-390, -540], [-360, 600], [-340, 1560], [-120, 2400], [900, 3300], [2400, 3900]] },
  { id: 'road3', width: 6, pts: [[2300, -3600], [2320, -1400], [2300, -250], [2250, 900], [1750, 1650]] },
];
export const RAIL = { id: 'rail', width: 5, pts: [[-1150, -9000], [-1100, -4000], [-1050, -1500], [-1020, 0], [-1060, 2200], [-1200, 5000], [-1400, 9000]] };

// the overhead power line: from p0 to p1, `count` pylons
export const PYLONS = { p0: [-2600, -3200], p1: [1800, 3400], count: 22 };

// the far wind turbines on the Kraichgau crest, bearings
export const TURBINES = { ridge: 'kraichgau', bearings: [60, 64, 68, 72, 76, 80, 84], hub: 85, rotor: 44 };
// the transmitter mast on the Black Forest summit
export const MAST = { ridge: 'blackforestBack', bearing: 158, height: 170 };

// the named places the labels and info() list; `at` says where each one is taken from
export const PLACES = [
  { id: 'rhine', name: 'Rhine', at: 'river' },
  { id: 'blackforest', name: 'Black Forest', at: 'crest:blackforest' },
  { id: 'karlsruhe', name: 'Karlsruhe', at: 'settlement:karlsruhe' },
  { id: 'town', name: 'Karlsruhe', at: 'settlement:karlsruhe' },   // the same place under the id other modules look for
  { id: 'kraichgau', name: 'Kraichgau', at: 'crest:kraichgau' },
  { id: 'vosges', name: 'Vosges', at: 'crest:vosges' },
  { id: 'odenwald', name: 'Odenwald', at: 'crest:odenwald' },
  { id: 'transmitter', name: 'Transmitter', at: 'mast' },
  { id: 'turbines', name: 'Wind turbines', at: 'turbines' },
  { id: 'bridge', name: 'Bridge', at: 'bridge' },
];

// the colours (hex, sRGB), in one place so the whole palette is easy to tune
export const COL = {
  conifer: ['#10241a', '#21402c'], broad: ['#2b4a25', '#527f38'],
  wall: ['#d9cfbd', '#cfc3ae', '#c8b9a2', '#dcd6c8', '#bfb8aa', '#d6c4a0'],
  roof: ['#9a4a35', '#8a3f30', '#a85a3c', '#6c5148', '#7a4a3a', '#5e5a58'],
  block: ['#aeb2b6', '#9ca3a8', '#bdb7aa'],
  road: '#857f6e', rail: '#4d4a47', ballast: '#6f6b62',
};
