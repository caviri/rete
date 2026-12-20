import { generateHospital } from "./hospital.mjs";
import { generate, options } from "./season.mjs";
import { addWorkweek } from "./workweek.mjs";
// Synthetic patients. The noon walk-in each day joins the graph at check-in.
export const days = ["Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday", "Sunday"];
const roster = [
  "Milo|Dog|Golden Retriever|28.4|Annual exam",
  "Luna|Cat|British Shorthair|4.3|Vaccination",
  "Bean|Rabbit|Holland Lop|1.9|Nail trim",
  "Charlie|Dog|Beagle|10.8|Dental check",
  "Cleo|Cat|Calico|3.7|Follow-up",
  "Pippa|Dog|Corgi|11.5|Weight check",
  "Otis|Cat|Maine Coon|6.1|Dental check",
  "Sunny|Dog|Labrador|26.2|Ear check",
  "Hazel|Rabbit|Mini Rex|1.8|Wellness exam",
  "Chai|Cat|Siamese|4.1|Microchip",
  "Oreo|Cat|Tuxedo|5.2|Annual exam",
  "Finn|Dog|Border Collie|19.4|Follow-up",
  "Olive|Cat|Ragdoll|4.6|Skin check",
  "Teddy|Dog|Pomeranian|3.3|Vaccination",
  "Pip|Rabbit|Netherland Dwarf|1.1|Nail trim",
  "Archie|Dog|Terrier|7.6|Dental check",
  "Pepper|Rabbit|Lionhead|1.7|Wellness exam",
  "Ruby|Dog|Boxer|25.4|Paw check",
  "Simba|Cat|Bengal|5.4|Vaccination",
  "Daisy|Dog|Dachshund|8.2|Weight check",
  "Ziggy|Cat|Sphynx|3.5|Annual exam",
  "Rosie|Dog|Poodle|12.8|Dental check",
  "Coco|Rabbit|Dutch|2.1|Nail trim",
  "Jasper|Cat|Persian|4.2|Microchip",
  "Frankie|Dog|French Bulldog|11.9|Follow-up",
  "Bella|Dog|Spaniel|13.1|Annual exam",
  "Merlin|Cat|Russian Blue|5.1|Weight check",
  "Winnie|Dog|Shiba Inu|9.3|Ear check",
  "Maple|Rabbit|Holland Lop|1.8|Dental check",
  "Lou|Cat|Tabby|4.7|Vaccination",
  "Nala|Cat|Abyssinian|4.3|Follow-up",
  "Scout|Dog|Australian Shepherd|20.2|Annual exam",
  "Basil|Cat|Tabby|5.6|Microchip",
  "Mochi|Rabbit|Mini Lop|2.3|Wellness exam",
  "Max|Dog|Labrador|31.2|Weight check",
];
export const ns = "urn:clover:";
export const iri = (key) => "<" + ns + key + ">";
// Object properties link records. All money amounts are whole CHF.
const refs = new Set([
  "patient",
  "booking",
  "client",
  "vet",
  "room",
  "visit",
  "medicine",
  "item",
  "invoice",
  "assignedTo",
  "employee",
  "work",
  "onDuty",
  "causedBy",
  "occupant",
  "treating",
  "assisting",
  "activeVisit",
  "lot",
  "parent",
  "thread",
  "assignedNurse",
  "collectedBy",
  "sample",
  "medicineLot",
  "supplier",
  "lead",
]);
const facts = (id, values) =>
  Object.entries(values).map(([key, value]) => [
    iri(id),
    iri(key),
    refs.has(key)
      ? iri(value)
      : typeof value === "number"
        ? '"' + value + '"^^<http://www.w3.org/2001/XMLSchema#integer>'
        : JSON.stringify(value),
    null,
  ]);
export const line = (quad) => quad.filter(Boolean).join(" ") + " .";
const clock = (minutes) =>
  [Math.floor(minutes / 60), minutes % 60].map((n) => String(n).padStart(2, "0")).join(":");
export const staff = ["Dr. Park", "Dr. Rivera", "Dr. Chen", "Dr. Weiss", "Dr. Ali", "Dr. Silva"];
const owners = [
  "Nina Keller",
  "Leo Costa",
  "Amal Baumann",
  "Iris Petit",
  "Theo Lang",
  "Noah Frei",
  "Alina Martin",
  "Maya Roth",
  "Jonas Meier",
  "Elena Rossi",
  "Ada Weber",
  "Felix Braun",
  "Sofia Morel",
  "Tomas Vogel",
  "Kim Nguyen",
  "Omar Fischer",
  "Lois Hofer",
  "Carmen Diaz",
  "Yuna Sato",
  "Mia Novak",
  "Nico Wolf",
  "Sara Perez",
  "Jess Meyer",
  "Rafael Lima",
  "Ida Schmid",
  "Ali Khan",
  "Emma Rios",
  "Ana Cruz",
  "Lukas Koch",
  "Anika Shah",
  "Kai Lee",
  "Ben Taylor",
  "Eva Dubois",
  "Lisa Tanner",
  "Jules Berger",
];
const supplies = [
  "Exam gloves",
  "Vaccine vials",
  "Sterile packs",
  "Analgesic vials",
  "Ear cleaner",
  "Microchips",
  "Dressings",
];
const stock = [23, 8, 6, 5, 5, 4, 8];
const rooms = ["Exam 1", "Exam 2", "Dental suite", "Surgery A", "Surgery B", "Emergency", "Ward"];
// Procedure, charge, inventory item used, room if specialized.
const care = {
  "Annual exam": ["Physical exam", 95, 0],
  Vaccination: ["Booster recorded", 78, 1],
  "Nail trim": ["Nail trim", 32, 0],
  "Dental check": ["Oral exam", 88, 0, 2],
  "Follow-up": ["Recovery check", 55, 0],
  "Weight check": ["Weight review", 38, 0],
  "Ear check": ["Ear care", 74, 4],
  "Wellness exam": ["Wellness exam", 85, 0],
  Microchip: ["Chip registration", 69, 5],
  "Skin check": ["Skin exam", 90, 0],
  "Paw check": ["Bandage change", 65, 6],
  "Dental surgery": ["Tooth extraction", 520, 3, 3],
  "Day surgery": ["Mass removal", 690, 2, 4],
  Emergency: ["Wound repair", 320, 6, 5],
};
const special = {
  6: "Dental surgery",
  11: "Day surgery",
  16: "Dental surgery",
  26: "Day surgery",
  9: "Emergency",
  19: "Emergency",
  34: "Emergency",
};
const vetId = (i) => "vet" + i;
const duty = (day, night = false) => (night ? 4 + (day % 2) : day % 4);
export const patients = [],
  bookings = [],
  events = [];
export const support = [
  ["Alex", "Reception"],
  ["Jo", "Billing"],
  ["Mika", "Client care"],
  ["Sam", "Ward"],
  ["Eli", "IT and supplies"],
  ["Louise", "Night nurse"],
  ["Ren", "Relief cashier"],
  ["Val", "Relief nurse"],
  ["Robin", "Former employee"],
  ["Kim", "HR"],
  ["Eden", "Night reception"],
  ["Ari", "Night billing"],
];
export const resources = [
  ...support.flatMap(([staffName, role], i) => facts("support" + i, { staffName, role })),
  ...staff.flatMap((vetName, i) => facts(vetId(i), { vetName })),
  ...rooms.flatMap((roomName, i) => facts("room" + i, { roomName })),
  ...supplies.flatMap((product, i) => facts("sku" + i, { product, stock: stock[i] })),
  ...facts("clinic", { sequence: "0", onDuty: vetId(0), shift: "Day" }),
];
export const visits = roster.map((row, i) => {
  const [name, species, breed, kg, original] = row.split("|");
  const day = Math.floor(i / 5),
    slot = i % 5,
    walkIn = slot === 2;
  const reason = special[i] || original;
  const [procedure, fee, sku, room = slot % 2] = care[reason];
  const night = reason === "Emergency",
    surgery = reason.includes("surgery");
  const minutes = night ? [0, 1275, 0, 1235, 0, 0, 1310][day] : [480, 570, 725, 840, 990][slot];
  const patient = "pet" + i,
    id = "visit" + i,
    client = "client" + i;
  const vet = night ? duty(day, true) : (day + (slot % 2)) % 4;
  const time = clock(minutes);
  const profile = [
    ...facts(patient, { name, species, breed, client }),
    ...facts(client, { clientName: owners[i] }),
  ];
  const booking = facts(id, { patient, day: days[day], time, reason, vet: vetId(vet) });
  const status = (value) => facts(id, { status: value });
  if (!walkIn) {
    patients.push(...profile);
    if (!night) bookings.push(...booking, ...status("Scheduled"));
  }
  return {
    id,
    i,
    day,
    time,
    minutes,
    walkIn,
    name,
    species,
    breed,
    kg,
    reason,
    procedure,
    fee,
    sku,
    room: rooms[room],
    roomId: "room" + room,
    client,
    owner: owners[i],
    vet: staff[vet],
    surgery,
    profile,
    booking,
    status,
  };
});
function log(day, minutes, kind, title, detail, added, deleted = [], visit, amount = 0) {
  events.push({ day, at: clock(minutes), kind, title, detail, added, deleted, visit, amount });
}
function inventory(sku, delta) {
  const before = stock[sku];
  stock[sku] += delta;
  if (stock[sku] < 0) throw new Error("Out of stock");
  return { added: facts("sku" + sku, { stock: stock[sku] }), deleted: facts("sku" + sku, { stock: before }) };
}
function shift(day, night) {
  const old = night ? duty(day) : duty(day - 1, true),
    next = duty(day, night);
  const shift = night ? "Night" : "Day";
  log(
    day,
    night ? 1140 : 450,
    "SHIFT",
    shift + " shift · " + staff[next],
    "Handover from " + staff[old],
    [
      ...facts("clinic", { shift, onDuty: vetId(next) }),
      ...facts("shift" + day + shift, { lead: vetId(next), day: days[day], period: shift }),
    ],
    facts("clinic", { shift: night ? "Day" : "Night", onDuty: vetId(old) }),
  );
}
const complaints = {
  0: ["Long wait at reception", "Reception called to apologize"],
  2: ["Receipt missing", "Itemized receipt sent"],
  5: ["Disputed exam charge", "CHF 20 refunded in cash"],
};
// Incidents are repeatable across stores and benchmarks. Contact records link to
// the patient even before an emergency visit has been opened at reception.
function contact(day, minutes, kind, visit, subject, direction = "Outbound", invoice) {
  const channel = kind === "CALL" ? "Phone" : "Email";
  const message = kind.toLowerCase() + day + "at" + minutes;
  log(
    day,
    minutes,
    kind,
    visit.name + " · " + subject,
    direction + " · " + visit.owner,
    facts(message, {
      channel,
      direction,
      subject,
      client: visit.client,
      patient: "pet" + visit.i,
      day: days[day],
      at: clock(minutes),
      assignedTo: minutes >= 1140 ? vetId(duty(day, true)) : "support2",
      ...(invoice ? { invoice } : {}),
    }),
    [],
    visit,
  );
}
function disruptions() {
  const milo = visits[0],
    luna = visits[1];
  // The card decline is followed by a real open balance. Only received
  // money enters the cash ledger. The outstanding balance survives Sunday.
  log(
    0,
    522,
    "DECLINE",
    "Milo · Card declined",
    "Nina Keller · CHF 95 pending",
    facts("attempt0", { client: milo.client, visit: milo.id, result: "Declined", attemptCHF: milo.fee }),
    [],
    milo,
  );
  contact(0, 535, "EMAIL", milo, "Invoice sent · due Tuesday", "Outbound", "invoice0");
  log(
    2,
    485,
    "OVERDUE",
    "Milo · Invoice overdue",
    "CHF 95 · Call Nina Keller",
    facts("invoice0", { collection: "Overdue" }),
    facts("invoice0", { collection: "Due Tuesday" }),
    milo,
  );
  contact(2, 500, "CALL", milo, "Agreed to split the bill", "Outbound", "invoice0");
  log(
    3,
    617,
    "PAY",
    "Milo · Part payment",
    "Bank transfer · CHF 50 · CHF 45 still due",
    [
      ...facts("payment0", { invoice: "invoice0", method: "Bank transfer", paidCHF: 50, day: days[3] }),
      ...facts("invoice0", { balanceCHF: 45, collection: "Partial · overdue" }),
    ],
    facts("invoice0", { balanceCHF: 95, collection: "Overdue" }),
    milo,
    50,
  );
  contact(5, 870, "EMAIL", milo, "Reminder · CHF 45 outstanding", "Outbound", "invoice0");

  log(
    0,
    559,
    "OUTAGE",
    "Reception computer failed",
    "Paper check-in until the spare is ready",
    facts("incident0", {
      equipment: "Front desk PC",
      opened: "Monday 09:19",
      incidentState: "Offline",
      assignedTo: "support4",
    }),
  );
  log(
    0,
    582,
    "REPAIR",
    "Spare computer online",
    "Luna’s paper record entered · 23 min offline",
    [
      ...facts("incident0", { incidentState: "Restored", downtimeMinutes: 23, visit: luna.id }),
      ...facts(luna.id, { entryMode: "Synced" }),
    ],
    [...facts("incident0", { incidentState: "Offline" }), ...facts(luna.id, { entryMode: "Paper" })],
    luna,
  );

  // A broken carrier delays a consult and moves every subsequent step.
  const late = visits[23];
  contact(4, 826, "CALL", late, "Carrier broke · 20 min late", "Inbound");
  log(
    4,
    828,
    "DELAY",
    late.name + " · Moved to 14:20",
    "Reception · Exam 2 held for 20 minutes",
    facts(late.id, { time: "14:20", delayMinutes: 20 }),
    facts(late.id, { time: "14:00" }),
    late,
  );
}
disruptions();
for (let day = 0; day < 7; day++) {
  if (day) shift(day, false);
  for (const visit of visits.filter((v) => v.day === day)) {
    const {
      i,
      id,
      name,
      day,
      minutes,
      reason,
      vet,
      walkIn,
      profile,
      booking,
      status,
      procedure,
      sku,
      room,
      roomId,
      fee,
      owner,
      client,
      surgery,
    } = visit;
    const t = minutes + (i === 23 ? 20 : 0);
    const invoice = "invoice" + i;
    const finish = t + (surgery ? 215 : reason === "Emergency" ? 65 : 45);
    const urgent = reason === "Emergency";
    if (urgent) contact(day, t - 18, "CALL", visit, "Emergency on the way", "Inbound");
    if (i % 5 === 0) contact(day, t + 58, "EMAIL", visit, "Visit summary sent");
    if (surgery) {
      log(
        day,
        t + 134,
        "WARD",
        name + " · Waking up",
        "Warm blanket · Resting with the ward nurse",
        facts("recovery" + i, {
          visit: id,
          patient: "pet" + i,
          room: "room6",
          assignedTo: "support3",
          condition: "Resting",
        }),
        [],
        visit,
      );
      log(
        day,
        t + 182,
        "READY",
        name + " · Ready for pickup",
        "Alert and comfortable · Owner notified",
        facts("recovery" + i, { condition: "Alert" }),
        facts("recovery" + i, { condition: "Resting" }),
        visit,
      );
      contact(day, t + 183, "CALL", visit, "Pickup confirmed");
      contact(day + 1, 555, "CALL", visit, "Eating well at home", "Inbound");
    }
    log(
      day,
      t,
      urgent ? "URGENT" : walkIn ? "CREATE" : "UPDATE",
      name + (walkIn ? " registered" : " checked in"),
      owner + " · " + (i === 1 ? "Paper check-in · PC offline" : reason),
      [
        ...(walkIn ? [...profile, ...booking] : urgent ? booking : []),
        ...status("Checked in"),
        ...(i === 1 ? facts(id, { entryMode: "Paper" }) : []),
      ],
      walkIn || urgent ? [] : status("Scheduled"),
      visit,
    );
    log(
      day,
      t + 8,
      "EXAM",
      name + " · " + visit.kg + " kg",
      vet + " · " + room,
      [...status("In consult"), ...facts(id, { weightKg: visit.kg, room: roomId })],
      status("Checked in"),
      visit,
    );
    const stage = surgery ? "Recovery" : "Treated";
    log(
      day,
      t + (surgery ? 90 : 26),
      surgery ? "SURGERY" : "CARE",
      name + " · " + procedure,
      room + " · " + supplies[sku] + " −1",
      [
        ...status(stage),
        ...facts(id, {
          procedure,
          item: "sku" + sku,
          ...([1, 3, 4].includes(sku) ? { medicine: "sku" + sku } : {}),
        }),
      ],
      status("In consult"),
      visit,
    );
    const deferred = [0, 6, 11, 26].includes(i);
    const method = ["Card", "Cash", "TWINT"][i % 3];
    const payment = facts("payment" + i, {
      invoice,
      method: deferred ? "Bank transfer" : method,
      paidCHF: fee,
      day: days[day],
    });
    log(
      day,
      finish,
      deferred ? "INVOICE" : "PAY",
      name + " checked out",
      owner + " · CHF " + fee + " · " + (deferred ? "Due" : method),
      [
        ...status("Complete"),
        ...facts(id, { checkedOut: clock(finish) }),
        ...facts(invoice, {
          visit: id,
          client,
          billedCHF: fee,
          balanceCHF: deferred ? fee : 0,
          ...(i === 0 ? { collection: "Due Tuesday" } : {}),
        }),
        ...(deferred ? [] : payment),
      ],
      status(stage),
      visit,
      deferred ? 0 : fee,
    );
    if (deferred && i !== 0)
      log(
        day,
        1070,
        "PAY",
        "Transfer received · " + name,
        owner + " · CHF " + fee,
        [...payment, ...facts(invoice, { balanceCHF: 0 })],
        facts(invoice, { balanceCHF: fee }),
        visit,
        fee,
      );
  }
  const sku = [0, 3, 1, 6, 5, 2, 4][day];
  const qty = [20, 5, 10, 8, 5, 8, 6][day],
    cost = qty * [2, 18, 22, 6, 15, 12, 9][day];
  const vendor = ["Alpine Vet Supply", "MediPet", "Care Depot"][day % 3];
  log(
    day,
    675,
    "BUY",
    supplies[sku] + " × " + qty,
    vendor + " · CHF " + cost,
    [...facts("order" + day, { vendor, item: "sku" + sku, quantity: qty, costCHF: cost, day: days[day] })],
    [],
    null,
    -cost,
  );
  if (complaints[day]) {
    const [issue, resolution] = complaints[day],
      v = visits[day * 5],
      ticket = "case" + day;
    log(
      day,
      640,
      "CLAIM",
      issue,
      v.owner + " · " + v.name,
      facts(ticket, { client: v.client, visit: v.id, issue, caseState: "Open", assignedTo: vetId(duty(day)) }),
      [],
      v,
    );
    log(
      day,
      930,
      "RESOLVE",
      resolution,
      v.owner + " · Case closed",
      [
        ...facts(ticket, { caseState: "Resolved", resolution }),
        ...(day === 5 ? facts("refund5", { invoice: "invoice25", refundCHF: 20 }) : []),
      ],
      facts(ticket, { caseState: "Open" }),
      v,
      day === 5 ? -20 : 0,
    );
  }
  shift(day, true);
  const nightReport = [
    "Ward handover complete",
    "Emergency consult closed",
    "Overnight equipment check",
    "Emergency room restocked",
    "Controlled stock reconciled",
    "Weekend handover complete",
    "Weekly ledger reconciled",
  ][day];
  log(
    day,
    1410,
    "NIGHT",
    nightReport,
    staff[duty(day, true)] + " · Night shift",
    facts("round" + day, { day: days[day], vet: vetId(duty(day, true)), room: "room6", report: nightReport }),
  );
}
addWorkweek({ days, visits, events, log, facts, contact });
events.sort((a, b) => a.day - b.day || a.at.localeCompare(b.at));
export const block = (rows) => "{\n  " + rows.map(line).join("\n  ") + "\n}";
const inCare = new Map();
events.forEach((e, i) => {
  // Remember patients between actions even while the camera visits other rooms.
  if (e.visit) {
    if (e.kind === "EXAM") inCare.set(e.visit, e.visit.room);
    if (e.kind === "WARD") inCare.set(e.visit, "Night ward");
    if (e.kind === "PAY" || e.kind === "INVOICE") inCare.delete(e.visit);
  }
  e.inCare = new Map(inCare);
  e.offline = e.day === 0 && e.at >= "09:19" && e.at < "09:42";
  const item = e.added.find((q) => q[1] === iri("item"));
  if (item) {
    const sku = Number(item[2].match(/sku(\d+)/)[1]);
    const quantity = e.added.find((q) => q[1] === iri("quantity"));
    const change = inventory(sku, quantity ? Number(quantity[2].split('"')[1]) : -1);
    e.added.push(...change.added);
    e.deleted.push(...change.deleted);
  }
  // One atomic update persists both the clinic operation and the replay position.
  e.deleted.push(...facts("clinic", { sequence: String(i) }));
  e.added.push(...facts("clinic", { sequence: String(i + 1) }));
  e.update = "DELETE DATA " + block(e.deleted) + " ;\nINSERT DATA " + block(e.added);
});
export const dayStarts = days.map((_, day) => events.findIndex((e) => e.day === day)).concat(events.length);
export const seedQuads = [...patients, ...bookings, ...resources];
export let seed = seedQuads.map(line).join("\n") + "\n";
export const statusQuery = "SELECT ?visit ?status WHERE { ?visit <urn:clover:status> ?status }";
export const config = options(globalThis.location?.search);
const templates = visits.slice();
const api = { staff, facts, clock, templates, resources, support, iri, rooms, supplies };
export let simulation = null;
export let version = 0;
let decisions = {};
export function plan(next = {}) {
  if (!config) return;
  const result = (config.legacy ? generate : generateHospital)(config, next, api);
  decisions = next;
  version++;
  simulation = result;
  for (const [target, source] of [
    [visits, result.visits],
    [events, result.events],
    [days, result.days],
    [dayStarts, result.starts],
    [seedQuads, result.base],
  ]) {
    target.length = 0;
    for (const item of source) target.push(item);
  }
  seed = seedQuads.map(line).join("\n") + "\n";
}
export function restoreChoices(added) {
  if (!config) return;
  const stored = {};
  for (const [s, p, o] of added)
    if (p === iri("choice")) stored[Number(s.slice(ns.length + 9, -1))] = Number(o.split('"')[1]);
  // Automatic choices are already in the generated prefix. Only a changed
  // branch requires regenerating the schedule.
  const mismatch = events.some((e) => e.decision && stored[e.day] != null && stored[e.day] !== e.decision.choice);
  if (mismatch || Object.keys(decisions).some((day) => stored[day] === undefined)) plan(stored);
  else decisions = stored;
}
export function choose(day, index) {
  plan({ ...decisions, [day]: index });
}
export const updateOf = (e) => e.update ?? "DELETE DATA " + block(e.deleted) + " ;\nINSERT DATA " + block(e.added);
plan();
