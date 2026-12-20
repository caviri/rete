import { crew, coworker, brushes, drawInterior, painter, roomName } from "./pixels.mjs";

// World coordinates stay in whole sprite pixels. Each 96px room occupies a
// permanent address, even when a different animal arrives or a shift changes.
const floors = [
  ["Surgery A", "Night ward", "Handover", "Surgery B"],
  ["Exam 1", "Dental suite", "Exam 2", "Client care"],
  ["Deliveries", "Reception", "Billing", "Emergency"],
];
const rooms = new Map(
  floors.flatMap((row, y) => row.map((name, x) => [name, { x: 36 + x * 104, y: 92 + y * 104 }])),
);
const ink = "#342c41",
  cream = "#fff2ce",
  gold = "#ffca52",
  mint = "#45ceae";
function layer(size) {
  const canvas = document.createElement("canvas");
  canvas.width = canvas.height = size;
  return canvas;
}

// Pixel lettering keeps the rooftop sign sharp at every zoom level.
const letters = {
  C: [15, 16, 16, 16, 16, 16, 15],
  L: [16, 16, 16, 16, 16, 16, 31],
  O: [14, 17, 17, 17, 17, 17, 14],
  V: [17, 17, 17, 17, 17, 10, 4],
  E: [31, 16, 16, 30, 16, 16, 31],
  R: [30, 17, 17, 30, 20, 18, 17],
  T: [31, 4, 4, 4, 4, 4, 4],
};
function outside(b, night) {
  const { rect, box, star, stamp } = b;
  rect(0, 0, 480, 480, night ? "#24284f" : "#8bd8ef");
  for (let i = 0; i < 16; i++) {
    const x = i * 31,
      y = 6 + ((i * 19) % 48);
    if (night) star(x, y, cream);
    else if (i % 3 === 0) {
      rect(x, y + 6, 58, 7, "#fff9e7");
      rect(x + 13, y, 26, 6, "#fff9e7");
    }
    const top = 142 + ((i * 97) % 110);
    rect(x, top, 29, 420 - top, night ? "#383666" : "#6cb0c6");
    for (let j = 0; j < 8; j++) rect(x + 6, top + 8 + j * 22, 10, 11, night ? "#fbd581" : "#acdae4");
  }
  // Masonry, gutter, red roof tiles, chimney and a very patient rooftop cat.
  box(24, 80, 432, 332, "#924d53");
  box(27, 83, 426, 326, "#e18a64");
  box(375, 22, 27, 40, "#ad5b51");
  box(371, 19, 35, 8, "#e38a5d");
  for (let i = 0; i < 5; i++) {
    const x = 45 - 6 * i,
      y = 48 + i * 6;
    box(x, y, 480 - 2 * x, 10, i % 2 ? "#bf534b" : "#d86b4d");
    for (let j = x + 9; j < 472 - x; j += 18) rect(j, y + 1, 3, 7, "#9d4845");
  }
  box(16, 77, 448, 9, "#734156");
  box(114, 13, 252, 59, "#257c70");
  box(118, 17, 244, 51, "#1b625d", mint);
  for (const [i, char] of [..."CLOVER VET"].entries()) {
    letters[char]?.forEach((row, y) => {
      for (let j = 0; j < 5; j++) if (row & (16 >> j)) rect(122 + i * 24 + j * 4, 29 + y * 4, 4, 4, cream);
    });
  }
  box(57, 20, 47, 48, cream);
  rect(74, 26, 13, 36, "#ed5f5b");
  rect(63, 38, 35, 12, "#ed5f5b");
  stamp(411, 40, [
    "x....x",
    "xx..xx",
    "xxxxxx",
    "xwxxwx",
    "xxxxxx",
    ".xxxx.",
    "..xx..",
    ".xxxx.",
    ".xxxx.xx",
    "xxxxxxx",
  ]);
  // Street, pavement, shrubs and an animal ambulance.
  rect(0, 410, 480, 70, "#b4a2a1");
  rect(0, 427, 480, 53, "#4d536b");
  rect(0, 424, 480, 4, ink);
  for (let i = 0; i < 10; i++) rect(i * 54, 465, 31, 5, cream);
  for (const x of [0, 53, 171, 427]) {
    box(x, 402, 44, 19, "#306f61");
    box(x + 8, 392, 26, 16, "#55ab6e");
    rect(x + 11, 395, 10, 4, "#a3df63");
  }
  box(303, 389, 95, 57, cream);
  box(273, 409, 42, 37, cream);
  box(281, 414, 27, 15, "#78bed7");
  rect(278, 433, 117, 5, "#f05d61");
  rect(349, 397, 8, 29, "#f05d61");
  rect(339, 408, 28, 8, "#f05d61");
  box(312, 383, 16, 8, "#f95a59");
  for (const x of [297, 379]) {
    box(x - 10, 438, 21, 18, ink);
    box(x - 5, 441, 11, 11, "#c8d4dc");
  }
  if (night) rect(0, 0, 480, 480, "#20225545");
}

function building(night) {
  const world = layer(480),
    tile = layer(96);
  const ctx = world.getContext("2d"),
    b = brushes(world);
  outside(b, night);
  for (const [name, { x, y }] of rooms) {
    drawInterior(tile, name, night);
    b.box(x - 3, y - 3, 102, 102, "#633d4e");
    ctx.drawImage(tile, x, y);
    b.rect(x, y, 96, 96, night ? "#15154177" : "#2e2d4938");
  }
  return world;
}

export function camera(canvas) {
  const ctx = canvas.getContext("2d"),
    tile = layer(96),
    paint = painter(tile);
  const worlds = new Map();
  const stage = layer(480),
    board = stage.getContext("2d"),
    b = brushes(stage);
  ctx.imageSmoothingEnabled = false;

  // A single crop moves from the exact outgoing frame to the entire block
  // and then closes in on the destination. No room is stretched independently.
  function view(event, wide, tick) {
    if (wide === 0) {
      ctx.drawImage(tile, 0, 0, 480, 480);
      canvas.dataset.view = "room";
      return;
    }
    const { x, y } = rooms.get(roomName(event));
    const night = event.at >= "19:00";
    if (!worlds.has(night)) worlds.set(night, building(night));
    board.drawImage(worlds.get(night), 0, 0);
    const team = crew(event);
    canvas.dataset.crew = team.size;
    for (const [where, worker] of team) {
      if (where === roomName(event)) continue;
      const pos = rooms.get(where);
      board.save();
      board.translate(pos.x, pos.y);
      coworker(b, where, worker, Math.floor(tick), event);
      board.restore();
    }
    b.rect(x - 5, y - 5, 106, 106, ink);
    b.rect(x - 4, y - 4, 104, 104, gold);
    board.drawImage(tile, x, y);
    if (wide > 0.7) {
      const tip = y - 3 - Math.round(3 * Math.sin(tick * 0.65));
      for (let i = 0; i < 13; i++) {
        b.rect(x + 34 + i, tip - 13 + i, 28 - 2 * i, 2, ink);
        if (i > 1 && i < 11) b.rect(x + 38 + i, tip - 13 + i, 20 - 2 * i, 2, gold);
      }
    }
    const size = 96 + 384 * wide;
    ctx.drawImage(stage, x * (1 - wide), y * (1 - wide), size, size, 0, 0, 480, 480);
    canvas.dataset.view = wide === 1 ? "building" : "travel";
  }
  return { paint, view };
}
