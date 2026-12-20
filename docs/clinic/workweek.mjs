// All times are local to this fictional clinic. Cases have a current state
// and a separate, dated activity record for every change of that state.
export function addWorkweek({ days, visits, events, log, facts, contact }) {
  const previous = new Map();
  function record(day, time, id, kind, title, detail, state, worker, place, options = {}) {
    const [h, m] = time.split(":").map(Number);
    const visit = visits[options.pet];
    id = (options.facts?.employee ? "hr" : "work") + id;
    const activity = "task" + id + "at" + day + "t" + time.replace(":", "");
    const changes = { workState: state };
    const task = {
      topic: kind,
      summary: title,
      work: id,
      day: days[day],
      at: time,
      area: place,
      assignedTo: "support" + worker,
      outcome: state,
      ...options.facts,
    };
    if (visit) Object.assign(task, { patient: "pet" + visit.i, client: visit.client });
    const added = [...facts(id, changes), ...facts(activity, task)];
    const removed = previous.has(id) ? facts(id, previous.get(id)) : [];
    previous.set(id, changes);
    log(day, h * 60 + m, kind, title, detail, added, removed, visit, options.amount ?? 0);
    Object.assign(events.at(-1), {
      place,
      worker: worker + 6,
      symbol: options.symbol ?? "paper",
      category: options.category ?? "others",
    });
  }
  const hr = (day, time, id, kind, title, detail, state, worker, symbol = "paper") =>
    record(day, time, id, kind, title, detail, state, 9, "Handover", {
      facts: { employee: "support" + worker },
      symbol,
    });
  hr(0, "10:06", "course", "TRAIN", "Alex · Workshop booked", "Wednesday · Handling anxious pets", "Booked", 0);
  hr(
    1,
    "07:33",
    "absence",
    "SICK",
    "Jo called in sick",
    "Billing needs two days of cover",
    "On leave",
    1,
    "phone",
  );
  hr(
    1,
    "07:41",
    "absence",
    "COVER",
    "Ren takes billing",
    "Tuesday and Wednesday · 08:00–18:00",
    "Covered",
    6,
    "done",
  );
  hr(
    2,
    "09:00",
    "course",
    "TRAIN",
    "Workshop in progress",
    "Alex practises low-stress check-in · Val covers reception",
    "In training",
    0,
    "paw",
  );
  hr(
    2,
    "11:45",
    "course",
    "CERT",
    "Alex passed the workshop",
    "New handling certificate on file",
    "Certified",
    0,
    "done",
  );
  hr(
    3,
    "07:38",
    "absence",
    "RETURN",
    "Jo returns to work",
    "Ren hands back the billing queue",
    "Closed",
    1,
    "done",
  );
  hr(3, "15:15", "rota", "ROTA", "Weekend shift swap", "Sam requests Sunday off", "Pending", 3);
  hr(4, "10:42", "rota", "SWAP", "Sunday cover agreed", "Val takes Sam’s ward shift", "Approved", 7, "done");
  hr(
    4,
    "16:10",
    "rota",
    "PAYROLL",
    "Timesheets approved",
    "Weekend cover included in next payroll",
    "Recorded",
    7,
    "coin",
  );

  // This is a disputed claim. No finding or legal conclusion is assumed.
  hr(
    0,
    "14:12",
    "dispute",
    "GRIEV",
    "Former employee disputes dismissal",
    "Robin alleges unfair dismissal · HR opens a confidential file",
    "Filed",
    8,
    "mail",
  );
  hr(
    1,
    "10:14",
    "dispute",
    "REVIEW",
    "HR requests shift records",
    "Robin’s timesheets and meeting notes requested",
    "Under review",
    8,
  );
  hr(
    2,
    "15:08",
    "dispute",
    "RECORDS",
    "Records received",
    "HR adds the rota and meeting notes",
    "Evidence received",
    8,
  );
  hr(
    3,
    "09:17",
    "dispute",
    "HEARING",
    "Mediation requested",
    "Both sides invited to a private meeting",
    "Invited",
    8,
    "mail",
  );
  hr(
    4,
    "14:15",
    "dispute",
    "MEDIATION",
    "Mediation scheduled",
    "Next Monday · Claim remains unresolved",
    "Mediation pending",
    8,
    "done",
  );

  const care = { category: "operations", symbol: "vial" };
  for (let d = 0; d < 7; d++) {
    const v = visits[d * 5];
    const temperature = [4, 5, 4, 9, 5, 3, 4][d];
    record(
      d,
      "08:16",
      "fridge" + d,
      "TEMP",
      "Cold storage · " + temperature + " °C",
      d === 3 ? "Sensor warning · Batch held" : "Morning log · Eli",
      d === 3 ? "Hold" : "Logged",
      4,
      "Deliveries",
      { facts: { temperatureC: temperature }, symbol: d === 3 ? "alert" : "vial" },
    );
    record(
      d,
      "08:37",
      "comfort" + d,
      "CALM",
      v.name + " settled",
      "Quiet corner · " + v.owner,
      "Calm",
      d === 6 ? 7 : 3,
      v.room,
      { ...care, pet: v.i, symbol: "heart" },
    );
    record(
      d,
      "10:50",
      "sanitation" + d,
      "CLEAN",
      "Exam 1 reset",
      "Fresh linen · Surfaces cleaned",
      "Done",
      4,
      "Exam 1",
      { symbol: "done" },
    );
    record(
      d,
      "08:32",
      "labs" + d,
      "SAMPLE",
      v.name + " · Sample collected",
      "Label checked · Courier pickup",
      "In transit",
      d === 6 ? 7 : 3,
      v.room,
      { ...care, pet: v.i },
    );
    record(
      d,
      "14:55",
      "labs" + d,
      "RESULT",
      v.name + " · Lab report ready",
      "Report attached for " + v.vet,
      "Reviewed",
      2,
      "Client care",
      { ...care, pet: v.i, symbol: "paper" },
    );
    contact(d, 905, "EMAIL", v, "Lab report available");
    if (d < 6) contact(d, 957, "EMAIL", visits[(d + 1) * 5], "Tomorrow’s appointment confirmed");
    record(
      d,
      "17:48",
      "clean" + d,
      "LAUNDRY",
      "Fresh bedding delivered",
      "Laundry service · CHF 24",
      "Paid",
      4,
      "Deliveries",
      { category: "accounts", amount: -24, facts: { costCHF: 24 }, symbol: "crate" },
    );
    record(
      d,
      "18:12",
      "closing" + d,
      "TILL",
      "Card batch reconciled",
      "Cash drawer sealed · Receipts archived",
      "Matched",
      d === 1 || d === 2 ? 6 : 1,
      "Billing",
      { category: "accounts", symbol: "coin" },
    );
    record(
      d,
      "20:18",
      "wardcheck" + d,
      "ROUND",
      "Evening comfort round",
      "Water refreshed · Bedding checked",
      "Done",
      5,
      "Night ward",
      { ...care, symbol: "moon" },
    );
    record(
      d,
      "22:34",
      "monitor" + d,
      "BACKUP",
      "Daily backup verified",
      "Night desk · Restore check passed",
      "Verified",
      5,
      "Handover",
      { symbol: "done" },
    );
  }
  record(
    3,
    "08:24",
    "fridge3",
    "HOLD",
    "Vials moved to spare fridge",
    "Eli isolates the flagged batch",
    "Quarantined",
    4,
    "Deliveries",
    { symbol: "alert" },
  );
  record(
    3,
    "10:33",
    "fridge3",
    "SENSOR",
    "Faulty probe replaced",
    "Supplier sends replacement stock",
    "Replaced",
    4,
    "Deliveries",
    { symbol: "vial" },
  );
  record(
    3,
    "11:36",
    "fridge3",
    "RELEASE",
    "New batch logged",
    "Replacement delivery checked",
    "Closed",
    4,
    "Deliveries",
    { symbol: "done" },
  );
  record(
    0,
    "12:34",
    "carrier",
    "ESCAPE",
    "Bean slipped out",
    "Carrier latch opened · Doors secured",
    "Searching",
    3,
    "Reception",
    { pet: 2, symbol: "alert" },
  );
  record(
    0,
    "12:38",
    "carrier",
    "FOUND",
    "Bean found under a chair",
    "Rabbit back with Amal · Spare carrier issued",
    "Safe",
    3,
    "Reception",
    { pet: 2, symbol: "paw" },
  );
  record(
    1,
    "09:51",
    "consent",
    "CONSENT",
    "Otis · Consent received",
    "Alina confirms the estimate",
    "Signed",
    2,
    "Client care",
    { pet: 6, category: "operations" },
  );
  record(
    2,
    "13:40",
    "insurance",
    "INSURE",
    "Finn · Insurance claim filed",
    "Itemized surgical bill sent",
    "Submitted",
    6,
    "Billing",
    { pet: 11, category: "accounts" },
  );
  record(
    3,
    "12:17",
    "insurance",
    "QUERY",
    "Insurer requests records",
    "Finn · Procedure notes requested",
    "More information",
    1,
    "Billing",
    { pet: 11, symbol: "mail", category: "contact" },
  );
  record(
    4,
    "10:22",
    "insurance",
    "RESEND",
    "Finn · Notes sent",
    "Waiting for the insurer",
    "Pending",
    1,
    "Billing",
    { pet: 11, symbol: "mail", category: "contact" },
  );
  record(4, "12:36", "chip", "CHIP", "Coco · Chip unreadable", "Second scanner requested", "Retry", 3, "Exam 1", {
    ...care,
    pet: 22,
  });
  record(4, "12:43", "chip", "SCAN", "Coco · Chip matched", "Owner details confirmed", "Matched", 3, "Exam 1", {
    ...care,
    pet: 22,
    symbol: "done",
  });
  record(
    5,
    "11:42",
    "supplier",
    "RETURN",
    "Damaged parcel rejected",
    "Spare bandages · No charge",
    "Returned",
    4,
    "Deliveries",
    { symbol: "crate" },
  );
  record(
    6,
    "11:48",
    "supplier",
    "CREDIT",
    "Supplier credit received",
    "Replacement parcel confirmed",
    "Closed",
    4,
    "Deliveries",
    { symbol: "done" },
  );
  record(
    6,
    "17:55",
    "alarm",
    "ALARM",
    "Back door alarm",
    "Evening check interrupted",
    "Investigating",
    4,
    "Deliveries",
    { symbol: "alert" },
  );
  record(
    6,
    "18:04",
    "alarm",
    "SECURE",
    "Latch secured",
    "False alarm · All pets accounted for",
    "Closed",
    4,
    "Deliveries",
    { symbol: "done" },
  );
}
