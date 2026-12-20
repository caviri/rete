// Each sprite is drawn on a 96-pixel grid. Feet are the origin of a character
// so that walking, jumping, and switching rooms all use the same ground plane.
import { staff } from "./data.mjs";

const ink = "#342c41",
  milk = "#fff8dc",
  snow = "#fffdf4",
  rose = "#f55469",
  teal = "#168781";
const palette = {
  x: ink,
  w: snow,
  c: milk,
  r: rose,
  g: teal,
  y: "#ffc448",
  s: "#c3dbe3",
  b: "#5399c9",
  l: "#88dccb",
  p: "#ffa98b",
};
const fur = [
  ["#ffbc57", "#c67535", "#ffda8c"],
  ["#a6b4cb", "#677690", "#d4deea"],
  ["#fff5e3", "#d39c82", "#ffffff"],
  ["#cf8047", "#84413a", "#f7b663"],
  ["#73657c", "#47384f", "#a08ba2"],
  ["#e4a44c", "#aa6337", "#ffdc94"],
];
const people = [
  ["#ffca97", "#ce805c", "#4c3446", "#885641"],
  ["#d48959", "#aa6045", "#3f2e36", "#62403e"],
  ["#ffcf99", "#e68c67", "#343045", "#575370"],
  ["#ffe0af", "#e29976", "#c86432", "#ffac56"],
  ["#ad6642", "#88463e", "#382938", "#563346"],
  ["#ffb88b", "#dc7f63", "#9f5742", "#e08355"],
  ["#ffbc93", "#ae674c", "#744335", "#b26b38"],
  ["#c78158", "#974444", "#292235", "#634259"],
  ["#f6a977", "#ad6642", "#462445", "#c86478"],
  ["#804939", "#502734", "#241930", "#453040"],
  ["#ffdbac", "#db9559", "#a07a38", "#eed268"],
  ["#e0a77c", "#9e6149", "#3d2743", "#655077"],
];
const head = [
  ".....xxxxxxxx.....",
  "...xxaaaaaaaaxx...",
  "..xaaaahhhaaaaax..",
  ".xaahhhaaaahhaaax.",
  ".xaaaaaaaaaaaaaax.",
  "xaaaaxaaaaxaaaaaax",
  "xaaaxfxxaaaxxxaaax",
  "xaaxfffxxxxfffxxax",
  "xaaffffffffffffaax",
  "xxfxffxxffffxxfxfx",
  "xfpxffxxffffxxfxfx",
  "xfpfppffffffffppfx",
  ".xxffffffffffffxx.",
  "...xefffxxffffx...",
  "....xxefffffxx....",
  "......xxxxxx......",
];
const body = [
  "....xxxeeexxx....",
  "...xwwcfxfcwwx...",
  "..xwwgwwfwwgwcx..",
  "..xwwgwwgwwgwcx..",
  ".xwwwxgwgwgxwccx.",
  ".xwwwxwgggwxwccx.",
  ".xsswxwwgwwxwssx.",
  ".xffffxwgwwxfffx.",
  "..xexwwsgwswxex..",
  "...xxxxxxxxxxx...",
];
const dog = [
  ".....xxxxxxxx.....",
  "...xxhhhhhhaaxx...",
  ".xxaaahhhhhhaaaxx.",
  "xdddaaaaaaaaaadddx",
  "xdddaaaaaaaaaadddx",
  "xddaxxxaaaaaaxxxdx",
  "xddaxxwaaaaawxxadx",
  "xddaxxxacccaaxxadx",
  ".xxaaaccxxxccaaxx.",
  "...xaacccxcccax...",
  "....xxccrrccxx....",
  "......xxxxxx......",
];
const cat = [
  ".xx............xx.",
  ".xax..........xax.",
  ".xpaxx.xxxx.xxapx.",
  ".xppahxddxdxappx.",
  ".xaahhaadaadahhax.",
  ".xaaaaaaaaaaaaaax.",
  "xadaaxxaaaaaxxadax",
  "xdaaxxxaaaaaxxxadx",
  "xaawaxxccccaxxawax",
  "xaaaacccppcccaaaax",
  ".xwaacccxxccaaawx.",
  "..xxaaccccccaaxx..",
  "....xxxxxxxxxx....",
];
const bunny = [
  "....xx......xx....",
  "...xhhx....xhhx...",
  "...xppx....xppx...",
  "...xppx....xppx...",
  "...xppx....xppx...",
  "...xppxxxxxxppx...",
  "...xahhhhhhhhax...",
  "..xahhhhhhhhhhhx..",
  ".xahhhhhhhhhhhhhx.",
  ".xahhxxhhhhxxhhhx.",
  ".xahhxxhhhhxxhhhx.",
  ".xapphhhphhhpphhx.",
  "..xahhhxhxhhhhax..",
  "...xxaaaaaaaaxx...",
  ".....xxxxxxxx.....",
];
const torso = [
  "...xrrrrrrrrrrx...",
  "...xaarryyrraax...",
  "..xaaaaccccaaaax..",
  "..xaaaaccccaaaax..",
  "..xaaaxccccxaaax..",
  "..xdadaxccxadadx..",
  "..xdddaxccxadddx..",
  "...xwwaxxxxawwx...",
  "...xxxxxxxxxxxx...",
];
const sprites = {
  phone: [
    ".xxx.....",
    "xgggx....",
    "xgggx....",
    ".xgx.....",
    ".xggx....",
    "..xggxxx.",
    "...xxgggx",
    "....xgggx",
    ".....xxx.",
  ],
  mail: [
    "xxxxxxxxxxx",
    "xgwwwwwwwgx",
    "xwgwwwwwgwx",
    "xwwgwwwgwwx",
    "xwwwgggwwwx",
    "xwwwwwwwwwx",
    "xwwwwwwwwwx",
    "xxxxxxxxxxx",
  ],
  heart: [".xx...xx.", "xrrx.xrrx", "xrprxrrrx", "xrrrrrrrx", ".xrrrrrx.", "..xrrrx..", "...xrx...", "....x...."],
  plus: ["..ggg..", "..ggg..", "ggggggg", "ggggggg", "ggggggg", "..ggg..", "..ggg.."],
  alert: ["..rrr..", "..rrr..", "..rrr..", "..rrr..", "...r...", ".......", "..rrr..", "..rrr.."],
  coin: ["..xxxx..", ".xyyycx.", "xycyycyx", "xyyccyyx", "xyyccyyx", "xyyyyyyx", ".xyppyx.", "..xxxx.."],
  done: ["......gg", ".....gg.", "....gg..", "g..gg...", "gggg....", ".gg....."],
  paper: ["xxxxxxx", "xwwwwwx", "xwgggwx", "xwwwwwx", "xwbbwwx", "xwwwwwx", "xwgggwx", "xwwwwwx", "xxxxxxx"],
  paw: ["..xx.xx..", ".xggxggx.", "..xx.xx..", "xx.....xx", "xgx.g.xgx", ".x.ggg.x.", "..ggggg..", "..gg.gg.."],
  crate: [
    "xxxxxxxxxxxx",
    "xyyyyccyyyyx",
    "xppppccppppx",
    "xxxxxxxxxxxx",
    "xdpppccppppx",
    "xdpppppppppx",
    "xdppwwwwpppx",
    "xdppwggwpppx",
    "xdppwwwwpppx",
    "xddppppppddx",
    "xxxxxxxxxxxx",
  ],
  moon: ["..yyy..", ".yyy...", "yyy....", "yyy....", "yyyy..y", ".yyyyy.", "..yyy.."],
  vial: [
    "..xxxx..",
    "..xssx..",
    "..xwwx..",
    ".xwwwwx.",
    "xwwwwwwx",
    "xgggwggx",
    "xggwwwgx",
    "xgggwggx",
    "xggggggx",
    ".xxxxxx.",
  ],
  bandage: [
    "......xx.",
    ".....xppx",
    "....xpppx",
    "...xwwpx.",
    "..xwwwx..",
    ".xpwwx...",
    "xpppx....",
    "xppx.....",
    ".xx......",
  ],
  scale: [".xxxxxxx.", "xwwwwwwwx", "xwgggggwx", "xwggxggwx", "xwwwwwwwx", "xsssssssx", ".xxxxxxx."],
};
const plant = [
  "....xx....xx...",
  "...xhhx..xhax..",
  "...xahhxxhhax..",
  ".xxxaahxhhaaxx.",
  "xhhaxxaxaxhhhhx",
  "xaahhaaxaaxxax.",
  ".xxaaaaxahhx...",
  "...xxxaxaaax...",
  "......xx.xx....",
  "...xxxxxxxxx...",
  "...xpppppppx...",
  "...xdddddddx...",
  "....xppppdx....",
  "....xppppdx....",
  ".....xxxxx.....",
];
const plantColors = { h: "#a3df63", a: "#47985b", d: "#be5842", p: "#ff8950" };

export function brushes(canvas) {
  const ctx = canvas.getContext("2d");
  function rect(x, y, w, h, color) {
    ctx.fillStyle = color;
    ctx.fillRect(Math.round(x), Math.round(y), w, h);
  }
  function stamp(x, y, rows, colors = {}) {
    const lookup = { ...palette, ...colors };
    rows.forEach((row, j) => {
      for (let i = 0; i < row.length; i++) if (row[i] !== ".") rect(x + i, y + j, 1, 1, lookup[row[i]]);
    });
  }
  function box(x, y, w, h, color, border = ink) {
    rect(x, y, w, h, border);
    rect(x + 1, y + 1, w - 2, h - 2, color);
  }
  function spot(x, y, w) {
    rect(x - w, y - 1, w * 2, 3, "#492e452e");
    rect(x - w + 3, y - 2, w * 2 - 6, 5, "#492e452e");
  }
  function star(x, y, color = milk) {
    rect(x - 2, y, 5, 1, color);
    rect(x, y - 2, 1, 5, color);
  }
  return { rect, stamp, box, spot, star };
}
function coat(visit) {
  const [a, d, h] = fur[visit.species === "Rabbit" ? 2 : (visit.pet ?? visit.i) % fur.length];
  return { a, d, h };
}
const face = (v) => (v.species === "Dog" ? dog : v.species === "Cat" ? cat : bunny);
// A year of records only uses a handful of distinct pixel icons. Share the
// static bitmaps instead of keeping a drawing context for every row.
const icons = new Map();
function iconURL(key, width, draw) {
  if (!icons.has(key)) {
    const canvas = document.createElement("canvas");
    canvas.width = width;
    canvas.height = 18;
    draw(brushes(canvas));
    icons.set(key, canvas.toDataURL());
  }
  return icons.get(key);
}
export function petIcon(v) {
  const rows = face(v);
  return iconURL(v.species + ((v.pet ?? v.i) % fur.length), 20, (b) =>
    b.stamp(1, Math.floor((18 - rows.length) / 2), rows, coat(v)),
  );
}
export function eventIcon(event) {
  const key = badge(event) ?? "paper";
  const rows = sprites[key];
  return iconURL(key, 18, (b) =>
    b.stamp(Math.floor((18 - rows[0].length) / 2), Math.floor((18 - rows.length) / 2), rows, { d: "#b66940" }),
  );
}

function human(b, x, y, index, tick, role = "vet", moving = false, wave = false) {
  const { rect, box, stamp, spot } = b;
  const [f, e, a, h] = people[index % people.length];
  const colors = { f, e, a, h };
  const scrubs = role === "surgery";
  const customer = role === "client";
  const jacket = ["#ef835f", "#b48cda", "#e5a64d", "#70a2ec"][index % 4];
  const step = moving ? Math.floor(tick / 2) % 2 : -1;
  spot(x, y, 10);
  for (let i = 0; i < 2; i++) {
    const leg = x - 6 + i * 7,
      foot = y - (step === i ? 2 : 0);
    box(leg, foot - 7, 6, 7, "#4a5474");
    rect(leg + 1, foot - 2, 4, 1, "#997661");
  }
  y -= step === 1 || (!moving && tick % 12 < 4) ? 1 : 0;
  stamp(x - 8, y - 15, body, {
    ...colors,
    ...(customer ? { g: jacket, w: jacket, s: "#c76858" } : scrubs ? { w: "#43bdb3", s: teal } : {}),
  });
  if (index % 3 === 0) box(x - 6, y - 32, 10, 7, a);
  stamp(x - 9, y - 29, head, colors);
  if ((tick + index) % 32 === 6) {
    for (const off of [-3, 3]) rect(x + off, y - 20, 2, 1, f);
  }
  if (scrubs) {
    box(x - 8, y - 29, 16, 6, teal);
    rect(x - 7, y - 28, 14, 2, "#80e1cd");
    box(x - 5, y - 17, 11, 4, snow);
  } else if (!customer) {
    rect(x + 3, y - 11, 4, 3, snow);
    rect(x + 4, y - 11, 2, 2, "#4595ad");
  }
  if (wave) {
    const armX = x + 8 + (tick % 6 < 3 ? 1 : 0);
    box(x + 6, y - 12, 6, 5, customer ? jacket : snow);
    box(armX, y - 16, 5, 6, f);
  }
}
function pet(b, x, y, v, tick, moving = false, resting = false) {
  const { stamp, rect, spot } = b;
  const colors = coat(v),
    rows = face(v);
  const up = tick % 6 < 3 ? 1 : 0;
  spot(x, y, 10);
  if (v.species !== "Rabbit") {
    const ty = y - 5 - up * 2;
    rect(x + 5, y - 5, 6, 3, ink);
    rect(x + 9, ty - 3, 4, 6, ink);
    rect(x + 7, y - 4, 4, 1, colors.d);
    rect(x + 10, ty - 2, 2, 5, colors.a);
  }
  if (!resting) stamp(x - 9, y - 9, torso, colors);
  if (moving) rect(x + (up ? -5 : 2), y - 1, 4, 2, ink);
  const top = y - rows.length - (resting ? 0 : 8) - (moving ? up * 2 : Math.floor(tick / 7) % 2);
  stamp(x - 9, top, rows, colors);
  if (resting || tick % 29 === 13) {
    const eyeY = top + rows.length - 6;
    for (const delta of [-5, 2]) {
      rect(x + delta, eyeY - 1, 3, 3, colors.a);
      rect(x + delta, eyeY + 1, 3, 1, ink);
    }
  }
}
function bubble(b, x, y, key) {
  const { rect, box, stamp } = b;
  const rows = sprites[key];
  box(x - 9, y - 15, 19, 15, snow);
  rect(x - 10, y - 13, 21, 11, ink);
  rect(x - 9, y - 13, 19, 11, snow);
  rect(x - 2, y, 5, 1, ink);
  rect(x - 1, y - 1, 3, 3, ink);
  rect(x, y, 1, 1, snow);
  stamp(x - Math.floor(rows[0].length / 2), y - 8 - Math.floor(rows.length / 2), rows, { d: "#b66940" });
}
function badge(e) {
  if (e.symbol) return e.symbol;
  const types = {
    CALL: "phone",
    EMAIL: "mail",
    OUTAGE: "alert",
    REPAIR: "plus",
    ROUND: "heart",
    WARD: "moon",
    READY: "heart",
    OVERDUE: "alert",
    DECLINE: "alert",
    DELAY: "paper",
    OPEN: "paw",
    CREATE: "plus",
    UPDATE: "heart",
    URGENT: "alert",
    EXAM: "scale",
    SURGERY: "heart",
    INVOICE: "paper",
    BUY: "crate",
    PAY: "coin",
    CLAIM: "alert",
    RESOLVE: e.amount ? "coin" : "done",
    SHIFT: e.at >= "19:00" ? "moon" : "plus",
    NIGHT: "moon",
  };
  if (e.kind === "CARE") return [1, 3, 4].includes(e.visit.sku) ? "vial" : e.visit.sku === 6 ? "bandage" : "heart";
  return types[e.kind];
}

// Front-facing rooms share a window and a consistent floor line.
export function roomName(event) {
  if (event.place) return event.place;
  switch (event.kind) {
    case "OUTAGE":
    case "REPAIR":
    case "DELAY":
    case "OPEN":
    case "CREATE":
    case "UPDATE":
      return "Reception";
    case "URGENT":
      return "Emergency";
    case "EXAM":
    case "SURGERY":
    case "CARE":
      return event.visit.room;
    case "OVERDUE":
    case "DECLINE":
    case "PAY":
    case "INVOICE":
      return "Billing";
    case "BUY":
      return "Deliveries";
    case "SHIFT":
      return "Handover";
    case "ROUND":
    case "WARD":
    case "READY":
    case "NIGHT":
      return "Night ward";
    default:
      return "Client care";
  }
}

const interiors = {
  "Surgery A": ["#afe0db", "plus"],
  "Surgery B": ["#b7ccef", "plus"],
  "Exam 1": ["#afe0db", "paw"],
  "Exam 2": ["#cfd4ff", "paw"],
  "Dental suite": ["#ffd0c3", "vial"],
  Emergency: ["#ffc1ac", "plus"],
  "Night ward": ["#b9c9ef", "moon"],
  Handover: ["#cbe2af", "paper"],
  Deliveries: ["#f0c5a6", "crate"],
  Billing: ["#ffe394", "coin"],
  "Client care": ["#e6c7e9", "heart"],
  Reception: ["#ffe1ac", "paw"],
};
function room(b, night, clinical, tick, location) {
  const { rect, box, stamp, star } = b;
  const [paint, sign] = interiors[location];
  const wall = night ? "#72739f" : paint;
  rect(0, 0, 96, 50, wall);
  for (let x = 0; x < 96; x += 8) rect(x, 0, 1, 39, "#5236630b");
  rect(0, 0, 96, 3, night ? "#414263" : "#ad6b52");
  rect(0, 3, 96, 1, night ? "#aea4ce" : milk);
  rect(0, 37, 96, 12, night ? "#485980" : "#62b9ab");
  for (let x = 0; x < 96; x += 6) rect(x, 37, 1, 12, "#2a51634d");
  rect(0, 36, 96, 2, night ? "#424766" : "#447977");
  rect(0, 47, 96, 3, night ? "#39405e" : "#44656b");
  const plank = night ? ["#53597d", "#5b6084"] : clinical ? ["#c5e9e8", "#aed5d8"] : ["#edb678", "#f7c889"];
  for (let j = 0; j < 6; j++) {
    const y = 50 + j * 8,
      w = clinical ? 15 : 26;
    for (let i = -1; i < 7; i++) {
      const x = i * w - (clinical ? 5 : (j % 2) * 12);
      rect(x, y, w, 8, plank[(i + j + 7) % 2]);
      rect(x, y, w, 1, "#61425632");
      rect(x, y, 1, 8, "#61425630");
      if (!clinical) rect(x + 4, y + 3, 7 + (j % 3), 1, "#77475819");
    }
  }
  rect(0, 50, 96, 3, "#56375320");
  // Double window, distant hills and a moving cloud or a starry sky.
  box(6, 8, 31, 24, "#b67251", "#684654");
  const sky = night ? "#263661" : "#7dd5ef";
  rect(8, 10, 27, 20, sky);
  if (night) {
    stamp(11, 12, sprites.moon);
    star(26, 18, tick % 8 < 4 ? milk : "#98adcd");
    rect(32, 12, 1, 1, milk);
  } else {
    const x = 9 + (Math.floor(tick / 9) % 9);
    rect(x, 16, 13, 2, snow);
    rect(x + 3, 14, 7, 2, snow);
    rect(27, 12, 5, 5, "#ffdf73");
  }
  for (let i = 0; i < 27; i++) {
    const rise = Math.floor(5 + Math.sin(i * 0.32) * 2);
    rect(8 + i, 30 - rise, 1, rise, night ? "#41517c" : "#65b699");
    rect(8 + i, 28 + (i % 3 === 0 ? 0 : -1), 1, 3, night ? "#323757" : "#9bd976");
  }
  rect(20, 10, 2, 20, milk);
  rect(8, 20, 27, 2, milk);
  box(4, 30, 35, 4, "#d49460", "#704955");
  rect(5, 31, 33, 1, milk);
  // framed clinic sign and bottles
  box(44, 10, 19, 19, "#d08e62", "#835660");
  rect(46, 12, 15, 15, milk);
  stamp(53 - Math.floor(sprites[sign][0].length / 2), 15, sprites[sign], {
    d: "#ae5c38",
    g: location === "Emergency" ? rose : teal,
  });
  box(71, 9, 20, 34, night ? "#69678a" : "#d2925d", "#664654");
  for (let y = 12; y <= 32; y += 10) {
    rect(73, y, 16, 8, night ? "#414461" : "#a46147");
    for (let j = 0; j < 3; j++) {
      const x = 74 + j * 5,
        h = ((y + j) % 3) + 4;
      rect(x + 1, y + 7 - h, 2, 1, milk);
      rect(x, y + 8 - h, 4, h, [teal, "#e69557", "#8dc6dc"][j]);
      rect(x + 1, y + 10 - h, 2, 2, milk);
    }
    rect(72, y + 8, 18, 1, night ? "#8482a0" : "#ffdb8b");
  }
  stamp(0, 45, plant, plantColors);
  stamp(81, 77, plant, plantColors);
  if (night) rect(0, 0, 96, 96, "#22275e24");
}
function counter(b, tick) {
  const { rect, box, stamp } = b;
  rect(36, 67, 57, 4, "#4f364730");
  box(36, 49, 56, 19, "#ae6248");
  for (let x = 38; x < 90; x += 7) {
    rect(x, 52, 6, 14, "#db8858");
    rect(x, 53, 1, 11, "#f3ac6a");
  }
  box(34, 46, 60, 8, "#f3b969");
  rect(35, 47, 58, 2, "#ffe3a3");
  rect(35, 51, 58, 2, "#c7794e");
  box(60, 51, 14, 14, teal);
  stamp(63, 54, sprites.plus, { g: snow });
  box(39, 36, 15, 10, "#49617b");
  rect(41, 38, 11, 6, "#21394f");
  rect(43, 39, 6, 1, "#6adfc4");
  rect(43, 41, 3 + (tick % 5), 1, "#6adfc4");
  rect(45, 45, 3, 3, ink);
  rect(42, 48, 9, 1, ink);
  stamp(79, 34, plant, plantColors);
}
function monitor(b, tick) {
  const { rect, box } = b;
  box(6, 35, 22, 16, "#b0cedb");
  rect(8, 37, 18, 11, "#293449");
  for (let i = 0; i < 18; i++) {
    const k = (i + tick) % 18;
    const dy = [0, 0, 0, 0, 0, -2, 2, -5, 3, -1, 0, 0, 0, 0, 0, 0, 0, 0][k];
    rect(8 + i, 42 + Math.min(0, dy), 1, Math.abs(dy) + 1, "#5de6b5");
  }
  rect(16, 51, 2, 8, ink);
  rect(9, 59, 16, 2, ink);
}
function lamp({ box, rect }) {
  box(50, 0, 4, 15, "#a3bdcf");
  box(42, 13, 20, 7, "#95becc");
  box(39, 18, 26, 6, milk);
  rect(41, 20, 22, 2, "#ffda70");
  for (let i = 0; i < 25; i++) rect(41 - (i >> 2), 24 + i, 22 + 2 * (i >> 2), 1, "#fff7ac66");
}
function table({ box, rect }, surgery) {
  // A padded table, legs and casters.
  for (const x of [26, 59]) {
    box(x, 63, 5, 18, "#91b3c1");
    box(x - 1, 79, 7, 4, "#576280");
  }
  box(20, 58, 50, 11, "#76abc0");
  box(18, 56, 54, 8, snow);
  rect(20, 58, 50, 4, surgery ? "#5cbdaf" : "#95d8d4");
}
function careRoom(b, e, tick, p, vet) {
  const { rect, box, stamp, star } = b;
  const { visit: v, kind } = e;
  const surgery = kind === "SURGERY",
    exam = kind === "EXAM";
  const bounce = Math.round(Math.sin(p * Math.PI * 2) * 2);
  monitor(b, tick);
  if (surgery) lamp(b);
  human(b, 72, 63, vet, tick, surgery ? "surgery" : "vet");
  table(b, surgery);
  if (exam) {
    box(30, 52, 28, 6, "#dbdfed");
    box(37, 62, 14, 6, ink);
    rect(39, 64, Math.round(3 + p * 7), 2, "#88f6b6");
  }
  pet(b, 44, exam ? 53 : 57, v, tick, false, surgery);
  if (surgery) {
    box(30, 53, 29, 7, "#24a5a0");
    rect(32, 54, 23, 2, "#7de1c3");
    star(37 + Math.round(15 * p), 52 + bounce, snow);
  }
  // The clinician reaches toward the patient.
  const x = 67 - Math.round(12 * Math.sin(Math.PI * p));
  const y = 51 + Math.min(0, bounce);
  box(x, y, 72 - x, 5, surgery ? teal : snow);
  box(x - 2, y - 1, 5, 5, surgery ? "#97e4e0" : "#ffca97");
  if (exam) {
    rect(x - 4, y, 4, 2, ink);
    box(x - 6, y - 2, 5, 5, "#87aabb");
  } else if (!surgery) {
    const tool = badge(e);
    if (tool !== "heart") stamp(x - 6, y - 6, sprites[tool]);
    else star(x - 4, y, "#fff389");
  }
  bubble(b, surgery ? 77 : 43, 31 + bounce, p > 0.75 ? "heart" : badge(e));
  if (p > 0.65) {
    star(27, 46 + bounce, snow);
    star(58, 36 - bounce, "#ffdc62");
  }
}
function reception(b, e, tick, p, vet) {
  const { rect, box, stamp, star } = b;
  const { visit: v, kind } = e;
  const incoming = ["UPDATE", "CREATE", "OPEN", "URGENT"].includes(kind);
  const money = kind === "INVOICE" || kind === "PAY";
  const offset = incoming && kind !== "OPEN" ? Math.round(34 * (1 - Math.min(1, p * 1.8))) : 0;
  const bob = tick % 8 < 4 ? 1 : 0;
  box(14, 67, 59, 21, "#58afa0", "#387573");
  box(17, 69, 53, 17, "#7fd5bb", "#d5f2bd");
  human(b, 65, 57, vet, tick, "vet", false, !money && p > 0.36);
  counter(b, tick);
  if (e.offline) offline(b, tick);
  if (kind === "URGENT") {
    box(17, 30, 9, 6, rose);
    rect(20, 31, 2, 3, "#ffdea0");
    if (tick % 8 < 4) star(21, 26, "#ffce7b");
  }
  if (kind === "BUY") {
    human(b, 19 + Math.round(18 * p), 78, 3, tick, "client", p < 0.8);
    for (let i = 0; i < 3; i++) stamp(53 + i * 10, 73 - (i % 2) * 7, sprites.crate, { d: "#ae5c38" });
    stamp(22 + Math.round(27 * p), 60 + Math.round(6 * p), sprites.crate, { d: "#ae5c38" });
    bubble(b, 27 + Math.round(13 * p), 43, p > 0.72 ? "done" : "crate");
    return;
  }
  if (!v) return;
  human(b, 24 - offset, 70, v.i + 2, tick, "client", offset > 0, kind === "CLAIM");
  pet(b, 44 - offset, 80, v, tick, offset > 0);
  if (e.offline || kind === "CREATE" || kind === "INVOICE") {
    stamp(51, 50 - Math.round(p * 8), sprites.paper);
  }
  if (kind === "PAY" || e.amount) {
    for (let i = 0; i < 3; i++) {
      const u = Math.min(1, Math.max(0, p * 1.5 - i * 0.18));
      const dir = e.amount < 0 ? 1 - u : u;
      if (u > 0 && u < 1) stamp(29 + dir * 32, 57 - 16 * dir - 12 * Math.sin(Math.PI * u), sprites.coin);
    }
  }
  const mark = p > 0.72 && kind !== "OPEN" && kind !== "CLAIM" ? (incoming ? "heart" : "done") : badge(e);
  bubble(b, kind === "CLAIM" ? 24 : 66, (kind === "CLAIM" ? 37 : 25) - bob, mark);
  if (kind === "CLAIM") {
    for (let j = 0; j < 3; j++) rect(36 + 3 * j, 44, 2, 2, tick % 6 > j ? ink : milk);
  }
  if (kind === "RESOLVE" || kind === "OPEN" || p > 0.72) {
    star(55, 58 + bob, milk);
    star(34, 76 - bob, milk);
  }
}
export function occupants(event) {
  return [...(event?.inCare ?? [])].filter(([, room]) => room === "Night ward").map(([v]) => v);
}
function beds(b, event, tick, worker) {
  const patients = occupants(event);
  for (let i = 0; i < 4; i++) {
    const x = 5 + 47 * (i % 2),
      y = 44 + 30 * Math.floor(i / 2);
    b.box(x, y - 16, 38, 26, "#447384");
    b.box(x + 2, y - 14, 34, 21, "#2d395e");
    b.box(x + 2, y + 1, 34, 6, "#b09dd9");
    const v = patients.find((v, j) => (v.bed ?? j + 1) === i + 1);
    if (v) pet(b, x + 18, y + 2, v, tick + 3 * i, false, true);
    b.rect(x + 28, y - 14, 5, 2, v ? "#5df8b6" : "#8994a4");
  }
  if (worker !== undefined) {
    const x = 46 + Math.round(Math.sin(tick / 6) * 5);
    human(b, x, 91, worker, tick, "vet", true);
    b.stamp(x + 4, 77, sprites.paper);
  }
}
export function paintWard(canvas, event, tick) {
  const b = brushes(canvas);
  room(b, event?.at >= "19:00", false, tick, "Night ward");
  beds(b, event, tick, event?.at >= "19:00" ? 11 : event?.rota?.blocked === "ABSENCE" ? 13 : 9);
}
function ward(b, e, tick, p, vet) {
  if (e.kind === "SHIFT") {
    const x = 19 + Math.round(15 * p);
    human(b, 96 - x, 70, staff.indexOf(e.detail.split("from ")[1]), tick, "vet", p < 0.8);
    human(b, x, 70, vet, tick, "vet", p < 0.8, true);
    b.stamp(56 - Math.round(p * 18), 55 - (tick % 6 < 3 ? 1 : 0), sprites.paper);
    bubble(b, x, 36, badge(e));
    return;
  }
  beds(b, e, tick, vet);
  if (e.kind === "READY") {
    if (e.rota) pet(b, 16 + Math.round(78 * p), 92, e.visit, tick, true);
    else bubble(b, 25, 23, "heart");
  }
}

// Furnished backgrounds for the other rooms in the cutaway. Only the
// current room shows the actual event, so no simulated transactions are invented.
export function drawInterior(canvas, location, night) {
  const b = brushes(canvas);
  const surgery = location.startsWith("Surgery");
  const clinical =
    surgery || location.startsWith("Exam") || location === "Dental suite" || location === "Emergency";
  room(b, night, clinical, 0, location);
  if (clinical) {
    monitor(b, 0);
    if (surgery) lamp(b);
    table(b, surgery);
    if (location === "Dental suite") b.stamp(30, 48, sprites.vial);
    if (location === "Exam 2") b.stamp(46, 48, sprites.scale);
    if (location === "Emergency") b.stamp(34, 46, sprites.bandage);
  } else if (location === "Night ward") {
    beds(b, {}, 0);
  } else if (location === "Handover") {
    b.box(29, 49, 45, 22, "#a65f49");
    b.box(24, 44, 55, 9, "#ffb467");
    b.stamp(42, 36, sprites.paper);
    b.stamp(59, 36, sprites.vial);
  } else {
    counter(b, 0);
    if (location === "Deliveries") {
      for (let i = 0; i < 6; i++)
        b.stamp(16 + (i % 3) * 13, 59 + Math.floor(i / 3) * 12, sprites.crate, { d: "#ae5c38" });
    } else if (location === "Reception") {
      pet(b, 21, 74, { species: "Dog", i: 0 }, 0);
    } else if (location === "Client care") {
      b.box(9, 55, 20, 17, "#cd7490");
      b.box(8, 63, 23, 9, "#f4a2af");
    }
  }
}

// Indexes 0–5 are vets and 6–11 are support staff. Keep each worker in
// one room. Reassign a vet to the actual patient's room during a consult.
export function crew(event) {
  const night = event.at >= "19:00",
    duty = night ? 4 + (event.day % 2) : event.day % 4;
  const training = !event.rota && event.day === 2 && event.at >= "09:00" && event.at < "11:45";
  const assignments = new Map(
    night
      ? [
          ["Emergency", duty],
          ["Night ward", 11],
          ["Reception", 16],
          ["Billing", 17],
        ]
      : [
          ["Exam 1", duty],
          ["Exam 2", (duty + 1) % 4],
          ["Dental suite", (duty + 2) % 4],
          ["Surgery A", (duty + 3) % 4],
          ["Reception", training ? 13 : 6],
          ["Billing", [1, 2].includes(event.day) ? 12 : 7],
          ["Client care", 8],
          ["Night ward", event.day === 6 ? 13 : 9],
          ["Deliveries", 10],
        ],
  );
  if (event.rota && !night) {
    const { lead, second, spare, off, sick, blocked } = event.rota;
    for (const room of ["Exam 1", "Exam 2", "Dental suite", "Surgery A"]) assignments.delete(room);
    const available =
      event.rota.dayTeam ?? [...new Set([lead, second, spare, off])].filter((id) => id !== sick && id !== off);
    const places = ["Exam 1", "Exam 2", "Dental suite", "Surgery A"].filter(
      (room) => !(blocked === "LEAK" && room === "Exam 1") && !(blocked === "POWER" && room === "Surgery A"),
    );
    available.forEach((id, i) => assignments.set(places[i], id));
    assignments.set("Billing", 7);
    assignments.set("Night ward", 9);
    if (blocked === "ABSENCE") assignments.set("Night ward", 13);
    if (event.rota.closed) {
      assignments.clear();
      for (const [room, id] of [
        ["Emergency", lead],
        ["Night ward", 9],
        ["Reception", 6],
        ["Billing", 7],
      ])
        assignments.set(room, id);
    }
  }
  function move(id, where) {
    const origin = [...assignments].find(([, who]) => who === id)?.[0];
    if (origin === where) return;
    if (origin) {
      if (assignments.has(where)) assignments.set(origin, assignments.get(where));
      else assignments.delete(origin);
    }
    assignments.set(where, id);
  }
  for (const [patient, where] of event.inCare ?? []) {
    if (where !== "Night ward") move(staff.indexOf(patient.vet), where);
  }
  if (event.rota && event.kind === "TRAIN") assignments.set("Reception", 13);
  if (event.kind === "SHIFT") move(event.rota ? event.worker : duty, "Handover");
  if (event.kind === "NIGHT" || event.kind === "ROUND") move(event.worker ?? duty, "Night ward");
  if (event.kind === "OUTAGE" || event.kind === "REPAIR") move(10, "Reception");
  if (night && event.kind === "CALL") move(duty, "Client care");
  if (training) assignments.set("Handover", 6);
  if (event.place) move(event.worker, event.place);
  return assignments;
}

export function coworker(b, location, id, tick, event) {
  const t = tick + id * 7;
  const patient = [...(event.inCare ?? [])].find(([, where]) => where === location)?.[0];
  const dx = Math.round(6 * Math.sin(t * 0.15));
  if (location === "Night ward") {
    beds(b, event, t, id);
  } else if (location === "Deliveries") {
    human(b, 64 + dx, 84, id, t, "client", true);
    b.stamp(55 + dx, 64, sprites.crate, { d: "#ae5c38" });
  } else if (["Billing", "Reception", "Client care"].includes(location)) {
    human(b, 63, 59, id, t, "vet", false, t % 12 < 5);
    counter(b, t);
    if (location === "Reception" && event.offline) offline(b, t);
    if (location === "Client care") b.stamp(52, 28, sprites.phone);
  } else {
    human(b, 74 + dx, 71, id, t, location.startsWith("Surgery") ? "surgery" : "vet", true, t % 10 < 4);
    if (patient) pet(b, 44, 56, patient, t);
    else b.stamp(60 + dx, 52, sprites.vial);
  }
}
function offline(b, tick) {
  b.rect(41, 38, 11, 6, "#5f3049");
  for (let j = 0; j < 5; j++) {
    b.rect(44 + j, 38 + j, 1, 1, rose);
    b.rect(48 - j, 38 + j, 1, 1, rose);
  }
  b.star(44, 31 - (tick % 5), "#ffcb49");
}
function desk(b, e, tick, p, worker) {
  const wave = Math.round(Math.sin(p * Math.PI * 4) * 2);
  human(b, 65, 57, worker, tick, "vet", false, true);
  counter(b, tick);
  if (e.kind === "CALL") {
    b.stamp(52, 33 + wave, sprites.phone);
    for (let j = 0; j < 3; j++) b.rect(32 + 5 * j, 61 - wave, 3, 4 + j * 2, teal);
  } else if (e.kind === "EMAIL") {
    b.stamp(35 - Math.round(p * 29), 40 - Math.round(p * 34), sprites.mail);
  } else if (e.kind === "OUTAGE" || e.kind === "REPAIR") {
    human(b, 21 + Math.round(7 * p), 69, 6, tick, "vet");
    if (e.offline || p < 0.6) offline(b, tick);
    b.stamp(26, 51 + wave, sprites.paper);
  } else {
    b.stamp(35, 52 + wave, sprites.paper);
    b.stamp(20, 65, sprites.coin);
  }
  bubble(b, 65, 25, p > 0.8 && !["OUTAGE", "OVERDUE"].includes(e.kind) ? "done" : badge(e));
}

export function painter(canvas) {
  const b = brushes(canvas);
  return (event, tick, p) => {
    const night = event.at >= "19:00";
    const clinical = ["SURGERY", "CARE", "EXAM"].includes(event.kind);
    const where = roomName(event);
    const worker = crew(event).get(where) ?? 0;
    room(b, night, clinical, tick, where);
    if (event.wardState && event.place === "Night ward") {
      ward(b, event, tick, p, worker);
      bubble(b, 65, 24, event.symbol);
    } else if (event.place) {
      const step = Math.round(p * 14);
      const bob = Math.round(Math.sin(p * Math.PI * 4) * 2);
      const hr = event.place === "Handover";
      b.box(14, 63, 69, 9, "#b77954");
      b.box(12, 61, 73, 6, "#ffcb87");
      human(b, 61 + Math.round(bob / 2), 60, worker, tick, "vet", false, true);
      if (
        event.visit &&
        ["CALM", "FOUND", "ESCAPE", "SCAN", "SAMPLE", "ACCESSION", "RESULT", "CHECKOUT", "CHIP"].includes(
          event.kind,
        )
      )
        pet(b, 16 + step, 81, event.visit, tick, true);
      else if (hr && event.kind === "TRAIN") human(b, 21, 78, 6, tick, "vet");
      else if (hr && event.kind === "COVER") human(b, 21, 78, 12, tick, "vet");
      else b.stamp(22, 52, sprites.paper);
      b.stamp(30 + step, 50 + bob, sprites[badge(event)], { d: "#ab6741" });
      bubble(b, 62, 26, p > 0.82 && event.symbol !== "alert" ? "done" : event.symbol);
    } else if (clinical) careRoom(b, event, tick, p, worker);
    else if (where === "Night ward" || where === "Handover") ward(b, event, tick, p, worker);
    else if (["EMAIL", "CALL", "OUTAGE", "REPAIR", "DELAY", "OVERDUE"].includes(event.kind))
      desk(b, event, tick, p, worker);
    else reception(b, event, tick, p, worker);
  };
}
