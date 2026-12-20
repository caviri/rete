// Calendar runs are deterministic. A committed decision is an RDF fact, so
// the same seed and the same decisions reconstruct the exact event prefix.
export const modes = {
  normal: "Normal",
  chaos: "Chaotic",
  nights: "Emergency nights",
  crisis: "Financial crisis",
  outbreak: "Outbreak",
  network: "Multi-clinic",
  stress: "Stress test",
  sandbox: "Sandbox",
};
export function options(search = "") {
  const params = new URLSearchParams(search);
  const months = Number(params.get("months"));
  if (![1, 2, 3, 6, 12].includes(months)) return null;
  const mode = Object.hasOwn(modes, params.get("mode")) ? params.get("mode") : "normal";
  const seed = Number(params.get("seed") ?? 42);
  return {
    months,
    mode,
    hospital2: params.get("engine") === "hospital2",
    legacy: params.get("engine") === "legacy",
    seed: Number.isSafeInteger(seed) && seed >= 0 && seed <= 9999999 ? seed : 42,
  };
}
const dateAt = (day) => new Date(Date.UTC(2026, 5, 8 + day));
export const iso = (day) => dateAt(day).toISOString().slice(0, 10);
const format = new Intl.DateTimeFormat("en-GB", { timeZone: "UTC", day: "numeric", month: "short" });
export const dateLabel = (day) => format.format(dateAt(day));
// Canton of Zurich, covering the entire selectable simulation horizon.
// https://www.zh.ch/de/wirtschaft-arbeit/arbeitsbedingungen/arbeitsssicherheit-gesundheitsschutz/arbeits-ruhezeiten/feiertage.html
const holidays = new Map([
  ["2026-08-01", "Swiss National Day"],
  ["2026-12-25", "Christmas Day"],
  ["2026-12-26", "St Stephen’s Day"],
  ["2027-01-01", "New Year’s Day"],
  ["2027-03-26", "Good Friday"],
  ["2027-03-29", "Easter Monday"],
  ["2027-05-01", "Labour Day"],
  ["2027-05-06", "Ascension Day"],
  ["2027-05-17", "Whit Monday"],
]);
export const closure = (day) => holidays.get(iso(day)) ?? (dateAt(day).getUTCDay() === 0 ? "Sunday" : null);
export function workingDay(day, bank = false) {
  while (closure(day) || (bank && dateAt(day).getUTCDay() === 6)) day++;
  return day;
}

export const emergencies = [
  [
    "SICK",
    "A vet calls in sick",
    "Relief shift",
    "Pay CHF 240. Keep all bookings.",
    240,
    "Overtime",
    "Redistribute cases. The team loses energy.",
    60,
    "Postpone",
    "Keep the team rested. Two bookings move to tomorrow.",
  ],
  [
    "POWER",
    "Power cut in surgery",
    "Rent generator",
    "Pay CHF 180 to keep the theatre open.",
    180,
    "Move cases",
    "Use the dental suite. Allow extra time.",
    40,
    "Close theatre",
    "Delay two visits until tomorrow.",
  ],
  [
    "SUPPLY",
    "Delivery cancelled",
    "Express courier",
    "Pay CHF 140 for a same-day delivery.",
    140,
    "Borrow supplies",
    "Pay CHF 35 and return supplies next week.",
    35,
    "Conserve stock",
    "Hold two appointments until tomorrow.",
  ],
  [
    "LEAK",
    "Water leak in Exam 1",
    "Call a plumber",
    "Pay CHF 210 to reopen today.",
    210,
    "Share rooms",
    "Use Exam 2 with an overtime shift.",
    55,
    "Close room",
    "Move two visits to tomorrow.",
  ],
  [
    "ABSENCE",
    "A nurse needs urgent leave",
    "Arrange cover",
    "Pay CHF 160 to cover the shift.",
    160,
    "Split the shift",
    "Pay CHF 45 and use more team energy.",
    45,
    "Reduce hours",
    "Two bookings move to tomorrow.",
  ],
];
export const conditions = [
  "Routine check",
  "Skin review",
  "Dental check",
  "Booster",
  "Ear check",
  "Weight check",
  "Paw check",
  "Recovery check",
];
export const procedures = [
  "Physical exam",
  "Skin exam",
  "Oral exam",
  "Vaccination",
  "Ear care",
  "Weight review",
  "Bandage change",
  "Recovery check",
];
export const fees = [110, 128, 148, 96, 105, 82, 125, 95];
export const surnames = [
  "Silva",
  "Kuhn",
  "Ng",
  "Martin",
  "Amir",
  "Rossi",
  "Meier",
  "Costa",
  "Bauer",
  "Frey",
  "Singh",
  "Park",
];
export const names = [
  "Miso",
  "Bowie",
  "Ari",
  "Honey",
  "Otto",
  "Willow",
  "Taro",
  "Zola",
  "Pepper",
  "Pico",
  "Kiki",
  "Rex",
  "Finn",
  "Sky",
  "Nori",
  "Biscuit",
];
export function generate(config, choices, api) {
  const { mode, seed, months } = config;
  const { staff, facts, clock, templates, resources, support, iri } = api;
  const length = (Date.UTC(2026, 5 + months, 8) - Date.UTC(2026, 5, 8)) / 86400000;
  const weekdays = Array.from({ length }, (_, day) =>
    dateAt(day).toLocaleDateString("en-US", { timeZone: "UTC", weekday: "long" }),
  );
  const opening = mode === "crisis" ? 3200 : 18000;
  const base = [
    ...resources.filter((q) => q[1] !== iri("onDuty") && q[1] !== iri("shift")),
    ...facts("clinic", { onDuty: "vet5", shift: "Night" }),
    ...facts("clinic", { run: [months, mode, seed, "v4"].join("-"), cashCHF: opening, reputation: 80 }),
  ];
  const pets = templates.map((v, i) => {
    const temperament = ["Curious", "Nervous", "Calm"][i % 3];
    base.push(
      ...v.profile,
      ...facts("pet" + i, {
        temperament,
        ageMonths: 12 + i * 4,
        allergy: i % 8 === 0 ? "Recorded" : "None recorded",
        health: i % 6 === 0 ? "Chronic" : "Well",
      }),
    );
    return { ...v, pet: i, temperament, age: 12 + i * 4, health: i % 6 === 0 ? "Chronic" : "Well", last: -100 };
  });
  const team = staff.map((name, i) => ({
    name,
    energy: 94,
    morale: 85,
    skill: ["Dental", "Surgery", "General", "General", "Emergency", "Emergency"][i],
    shifts: 0,
  }));
  for (const [i, person] of team.entries())
    base.push(...facts("vet" + i, { energy: 94, morale: 85, skill: person.skill }));
  const events = [],
    visits = [],
    starts = [],
    balances = [],
    queue = [],
    pending = [],
    ward = new Map();
  const stock = resources.filter((q) => q[1] === iri("stock")).map((q) => Number(q[2].split('"')[1]));
  let cash = opening,
    reputation = 80,
    balance = 0,
    day,
    rota,
    nextPet = templates.length,
    lastDuty = 5,
    oldShift = "Night",
    failure = false;
  // Independent, addressable draws keep unrelated outcomes stable after a choice.
  function pick(slot, max) {
    let n = Math.imul(seed + 1, 16807) ^ Math.imul(day + 11, 48271) ^ Math.imul(slot + 7, 69621);
    n = Math.imul(n ^ (n >>> 16), 0x45d9f3b);
    return ((n ^ (n >>> 16)) >>> 0) % max;
  }
  const clamp = (x) => Math.max(0, Math.min(100, x));
  function emit(min, kind, title, detail, actor, props = {}) {
    const { added = [], deleted = [], amount = 0, reason = detail, visit, ...rest } = props;
    const index = events.length;
    if (amount) {
      deleted.push(...facts("clinic", { cashCHF: cash }));
      cash += amount;
      added.push(...facts("clinic", { cashCHF: cash }));
    }
    const at = clock(min);
    const actorName = actor === -1 ? "Manager" : actor < 6 ? staff[actor] : support[actor - 6][0];
    const audit = {
      actor: actorName,
      at,
      day: iso(day),
      topic: kind,
      summary: title,
      reason,
      ...(amount ? { changeCHF: amount } : {}),
      ...(visit ? { patient: "pet" + visit.pet } : {}),
    };
    added.push(...facts("audit" + index, audit), ...facts("clinic", { sequence: String(index + 1) }));
    deleted.push(...facts("clinic", { sequence: String(index) }));
    const e = {
      day,
      at,
      kind,
      title,
      detail,
      actor: actorName,
      reason,
      amount,
      added,
      deleted,
      visit,
      rota,
      worker: actor < 0 ? 15 : actor,
      cash,
      balance,
      reputation,
      team: team.map((p) => ({ ...p })),
      inCare: new Map(ward),
      ...rest,
    };
    events.push(e);
    return e;
  }
  function note(min, kind, title, detail, actor, place, symbol, props = {}) {
    return emit(min, kind, title, detail, actor, { place, symbol, category: "others", ...props });
  }
  function change(id, key, old, value) {
    return { deleted: facts(id, { [key]: old }), added: facts(id, { [key]: value }) };
  }
  function status(v, state) {
    return facts(v.id, { status: state });
  }
  function newPet(i) {
    const n = nextPet++,
      source = templates[pick(300 + i, templates.length)];
    const client = n % 5 === 0 ? "client" + (n % 35) : "client" + n;
    const owner =
      n % 5 === 0 ? templates[n % 35].owner : "A. " + surnames[pick(400 + i, surnames.length)] + " " + n;
    const name = names[pick(200 + i, names.length)] + " " + n;
    const temperament = ["Curious", "Nervous", "Calm"][n % 3];
    const v = {
      pet: n,
      walkIn: true,
      name,
      species: source.species,
      breed: source.breed,
      kg: source.kg,
      age: 6 + (n % 44),
      health: "Well",
      client,
      owner,
      temperament,
      last: -100,
    };
    pets.push(v);
    return v;
  }
  function consult(pet, min, slot, vet, night, reason, fresh = false, booking = null) {
    const index = visits.length,
      id = "visit" + index,
      invoice = "invoice" + index;
    const type = pick(slot + 50, conditions.length);
    const follow = pet.last >= 0 && reason.includes("follow-up");
    const surgery = !night && !follow && slot === 1 && day % 4 === 1 && rota.blocked !== "POWER";
    const room = night
      ? "Emergency"
      : surgery
        ? "Surgery A"
        : type === 2
          ? "Dental suite"
          : rota.blocked === "LEAK"
            ? "Exam 2"
            : "Exam " + ((slot % 2) + 1);
    const procedure = night
      ? "Emergency assessment"
      : surgery
        ? "Day surgery"
        : follow
          ? "Recovery check"
          : procedures[type];
    const fee = night ? 295 : surgery ? 480 : follow ? 95 : fees[type];
    const sku = surgery ? 2 : night ? 6 : follow ? 0 : [0, 0, 0, 1, 4, 0, 6, 0][type];
    const v = {
      ...pet,
      i: index,
      id,
      day,
      time: clock(min),
      walkIn: fresh,
      room,
      vet: staff[vet],
      reason: night ? "Emergency" : surgery ? "Day surgery" : follow ? "Follow-up" : conditions[type],
      procedure,
      fee,
      sku,
      surgery,
    };
    visits.push(v);
    const patient = "pet" + pet.pet;
    const profile = fresh
      ? [
          ...facts(patient, {
            name: v.name,
            species: v.species,
            breed: v.breed,
            client: v.client,
            temperament: v.temperament,
            ageMonths: v.age,
            health: v.health,
          }),
          ...(Number(v.client.slice(6)) >= 35 ? facts(v.client, { clientName: v.owner }) : []),
        ]
      : [];
    const common = { visit: v, reason, booking, offline: day % 14 === 3 && !night };
    emit(
      min,
      night ? "URGENT" : fresh ? "CREATE" : "UPDATE",
      v.name + (fresh ? " registered" : " checked in"),
      v.owner + " · " + v.reason,
      min >= 1140 ? 16 : 6,
      {
        ...common,
        deleted: booking ? facts(booking, { bookingState: "Rescheduled" }) : [],
        added: [
          ...profile,
          ...(booking ? facts(booking, { bookingState: "Attended", visit: id }) : []),
          ...facts(id, {
            patient,
            day: iso(day),
            time: v.time,
            reason: v.reason,
            vet: "vet" + vet,
            status: "Checked in",
            site: mode === "network" && slot % 2 ? "Riverside" : "Clover",
          }),
        ],
      },
    );
    const kg = Math.max(0.5, Number(v.kg) + (pick(slot + 150, 5) - 2) * 0.1).toFixed(1);
    pet.kg = kg;
    pet.last = day;
    ward.set(v, room);
    emit(min + 7, "EXAM", v.name + " · " + kg + " kg", v.vet + " · " + room + " · " + v.temperament, vet, {
      ...common,
      added: facts(id, { status: "In consult", weightKg: kg, room: "room" + api.rooms.indexOf(room) }),
      deleted: status(v, "Checked in"),
    });
    const old = pet.health;
    pet.health = surgery || night ? "Recovering" : old === "Chronic" ? "Chronic" : follow ? "Well" : "Monitored";
    const next = surgery ? "Recovery" : "Treated";
    if (stock[sku] === 0) throw new Error("Insufficient stock");
    const before = stock[sku]--;
    emit(
      min + 18,
      surgery ? "SURGERY" : "CARE",
      v.name + " · " + procedure,
      room + " · " + api.supplies[sku] + " −1",
      vet,
      {
        ...common,
        added: [
          ...status(v, next),
          ...facts(id, { procedure, item: "sku" + sku }),
          ...facts("sku" + sku, { stock: before - 1 }),
          ...facts(patient, { health: pet.health }),
        ],
        deleted: [
          ...status(v, "In consult"),
          ...facts("sku" + sku, { stock: before }),
          ...facts(patient, { health: old }),
        ],
      },
    );
    if (!follow && (night || surgery || pet.health === "Chronic" || type === 6)) {
      queue.push({ pet, due: day + (night ? 2 : 7), reason: v.name + " · " + procedure + " follow-up" });
    }
    if (surgery || night) {
      v.bed = ward.size;
      ward.set(v, "Night ward");
      emit(
        min + 25,
        "WARD",
        v.name + " stays overnight",
        "Recovery · discharge review tomorrow",
        min >= 1140 ? 11 : rota.blocked === "ABSENCE" ? 13 : 9,
        {
          ...common,
          added: facts("recovery" + index, {
            patient,
            visit: id,
            bed: v.bed,
            admitted: iso(day),
            condition: "Resting",
            room: "room6",
          }),
        },
      );
    } else ward.delete(v);
    const unpaid = pick(slot + 180, 100) < (mode === "crisis" ? 62 : 12);
    if (unpaid) {
      balance += fee;
      balances.push({ v, invoice, fee, due: workingDay(day + 3) });
    }
    const payment = unpaid
      ? []
      : facts("payment" + index, { invoice, method: slot % 2 ? "Cash" : "Card", paidCHF: fee, day: iso(day) });
    emit(
      min + 30,
      unpaid ? "INVOICE" : "PAY",
      v.name + (unpaid ? " · Invoice due" : " · Payment received"),
      v.owner + " · CHF " + fee,
      min >= 1140 ? 17 : 7,
      {
        ...common,
        amount: unpaid ? 0 : fee,
        added: [
          ...status(v, v.bed ? "Recovery" : "Complete"),
          ...facts(invoice, { visit: id, client: v.client, billedCHF: fee, balanceCHF: unpaid ? fee : 0 }),
          ...payment,
        ],
        deleted: status(v, next),
      },
    );
  }

  for (day = 0; day < length; day++) {
    starts.push(events.length);
    const closed = closure(day);
    const night = 4 + (day % 2);
    // Rested staff rotate into the next shift. Fatigue changes tomorrow's roster.
    const ranked = [0, 1, 2, 3].sort(
      (a, b) => team[b].energy - team[a].energy || team[b].morale - team[a].morale || a - b,
    );
    const lead = ranked[0],
      second = ranked[1];
    rota = { closed, lead, second: closed ? lead : second, night, spare: ranked[2], off: ranked[3], blocked: "" };
    const shifts = (min, id, period) => {
      const prior = lastDuty;
      const deleted = facts("clinic", { onDuty: "vet" + prior, shift: oldShift });
      const added = [
        ...facts("clinic", { shift: period, onDuty: "vet" + id }),
        ...facts("shift" + day + period.replaceAll(" ", ""), { period, lead: "vet" + id, day: iso(day) }),
      ];
      oldShift = period;
      lastDuty = id;
      emit(min, "SHIFT", period + " shift · " + staff[id], "Handover from " + staff[prior], id, {
        added,
        deleted,
      });
    };
    shifts(435, lead, closed ? "On call" : "Day");
    if (closed)
      note(
        440,
        closed === "Sunday" ? "SUNDAY" : "HOLIDAY",
        closed + " · Emergency service",
        "Routine visits resume " + dateLabel(workingDay(day + 1)) + " · Ward staffed",
        6,
        "Reception",
        "moon",
        {
          added: facts("calendar" + day, {
            day: iso(day),
            service: "Emergency and ward",
            observance: closed,
            nextOpen: iso(workingDay(day + 1)),
          }),
        },
      );
    let delayed = 0,
      overtime = 0;
    const frequency = mode === "chaos" ? 2 : mode === "sandbox" ? 3 : 7;
    const incident = !closed && day % frequency === 0;
    if (incident) {
      const caseId = "decision" + day;
      const type = day === 0 ? 0 : pick(90, emergencies.length);
      const [kind, title, first, a, amount, secondChoice, b, secondAmount, last, c] = emergencies[type];
      const info = type === 0 ? staff[second] + " is unavailable." : title + ".";
      note(448, kind, title, info + " A decision is needed.", 6, "Reception", "alert", {
        added: facts(caseId, { issue: title, day: iso(day), caseState: "Open" }),
      });
      const options = [
        { label: first, detail: a, cost: amount },
        { label: secondChoice, detail: b, cost: secondAmount },
        { label: last, detail: c, cost: 0 },
      ];
      const recommended = cash < 1500 ? 2 : team[lead].energy < 62 ? 0 : 1;
      const choice = choices[day] ?? recommended;
      const answer = options[choice];
      rota = { ...rota, blocked: choice ? kind : "", second: type === 0 ? (choice ? lead : ranked[2]) : second };
      if (type === 0) rota.sick = second;
      delayed = choice === 2 ? 2 : 0;
      overtime = choice === 1 ? 18 : 0;
      const before = reputation;
      reputation = clamp(reputation + (choice === 2 ? -6 : choice === 0 ? 2 : 0));
      note(452, "DECIDE", answer.label, answer.detail, -1, "Handover", "paper", {
        decision: { title, info, options, recommended, choice },
        amount: -answer.cost,
        reason: title,
        added: [
          ...facts(caseId, { choice, action: answer.label, caseState: "Assigned", costCHF: answer.cost }),
          ...facts("clinic", { reputation }),
        ],
        deleted: [...facts(caseId, { caseState: "Open" }), ...facts("clinic", { reputation: before })],
      });
      if (kind === "SUPPLY" && choice === 1)
        pending.push({
          due: workingDay(day + 7),
          kind: "RETURN",
          detail: "Return borrowed supplies",
          amount: -35,
        });
      pending.push({
        due: workingDay(day + 1),
        kind: "RESOLVE",
        caseId,
        detail: title + " · " + answer.label,
        amount: 0,
      });
    }
    for (const p of pending.filter((p) => p.due === day)) {
      if (p.clientCase) {
        note(456, "REFUND", "Complaint resolved", p.detail, 7, "Billing", "coin", {
          visit: p.visit,
          amount: p.amount,
          category: "accounts",
          ...change(p.clientCase, "caseState", "Open", "Closed"),
        });
        continue;
      }
      const state = p.caseId ? change(p.caseId, "caseState", "Assigned", "Closed") : {};
      note(
        456,
        p.kind,
        p.kind === "RESOLVE" ? "Incident closed" : "Loan returned",
        p.detail,
        10,
        "Deliveries",
        "done",
        { ...state, amount: p.amount },
      );
    }
    for (const [v] of ward) {
      ward.delete(v);
      emit(
        459,
        "READY",
        v.name + " · Discharged",
        "Overnight observation complete",
        rota.blocked === "ABSENCE" ? 13 : 9,
        {
          visit: v,
          deleted: [...facts("recovery" + v.i, { condition: "Resting" }), ...status(v, "Recovery")],
          added: [
            ...facts("recovery" + v.i, { condition: "Discharged", discharged: iso(day) }),
            ...status(v, "Complete"),
          ],
        },
      );
    }
    const load = mode === "stress" ? 19 : mode === "outbreak" ? 8 : mode === "nights" ? 3 : 4 + pick(20, 3);
    const count = closed ? 0 : Math.max(3, load - (reputation < 50 ? 1 : 0));
    for (let i = 0; !closed && i < stock.length; i++) {
      if (stock[i] >= count + 3 + 4 * (workingDay(day + 1) - day - 1)) continue;
      const qty = mode === "stress" ? 80 : 32;
      const cost = qty * [1, 3, 4, 3, 1, 2, 2][i];
      const before = stock[i];
      stock[i] += qty;
      emit(462, "BUY", api.supplies[i] + " × " + qty, "Reorder at " + before + " units · CHF " + cost, 10, {
        amount: -cost,
        added: [
          ...facts("order" + day + "i" + i, { item: "sku" + i, quantity: qty, costCHF: cost, day: iso(day) }),
          ...facts("sku" + i, { stock: stock[i] }),
        ],
        deleted: facts("sku" + i, { stock: before }),
      });
    }
    if (!closed && day % 7 === 1) {
      const v = pets[pick(80, pets.length)];
      note(465, "BIRTHDAY", v.name + " · Birthday", v.owner + " · Birthday card sent", 8, "Client care", "heart", {
        category: "contact",
        ...change("pet" + v.pet, "ageMonths", v.age, v.age + 12),
      });
      v.age += 12;
    }
    // Longer stories re-use the same records over several shifts.
    if (!closed && day % 14 === 3) {
      const key = "incident" + day;
      note(
        468,
        "OUTAGE",
        "Reception PC offline",
        "Paper forms until the evening repair",
        10,
        "Reception",
        "alert",
        {
          offline: true,
          added: facts(key, {
            equipment: "Reception PC",
            opened: iso(day),
            assignedTo: "support4",
            incidentState: "Open",
          }),
        },
      );
    }
    if (!closed && day % 7 === 2) {
      const dayCourse = ["Client handover", "Equipment safety", "Patient records", "Invoice review"][
        Math.floor(day / 7) % 4
      ];
      note(469, "TRAIN", dayCourse + " workshop", "Alex · Val covers reception · CHF 95", 6, "Handover", "paper", {
        amount: -95,
        added: [
          ...facts("hr" + day, {
            employee: "support0",
            summary: dayCourse,
            work: "work" + day,
            day: iso(day),
            at: "07:49",
            outcome: "Attended",
          }),
          ...facts("work" + day, { workState: "Complete" }),
        ],
      });
    }
    if (day === 9 || day === 23 || day === 37) {
      const outcome = day === 9 ? "Filed" : day === 23 ? "Hearing" : "Settled";
      note(
        470,
        "DISPUTE",
        "Dismissal complaint · " + outcome,
        "Robin · " + (day === 9 ? "Case opened by HR" : day === 23 ? "Mediation meeting" : "Settlement paid"),
        15,
        "Handover",
        "paper",
        {
          amount: day === 37 ? -850 : 0,
          added: [
            ...facts("hr" + day + "d", {
              employee: "support8",
              summary: "Contested dismissal",
              work: "workDismissal",
              day: iso(day),
              at: "07:50",
              outcome,
            }),
            ...facts("workDismissal", { workState: outcome }),
          ],
          deleted: day === 9 ? [] : facts("workDismissal", { workState: day === 23 ? "Filed" : "Hearing" }),
        },
      );
    }
    const firstVisit = visits.length;
    // Reserve an existing patient before allocating the other slots. A
    // cancellation releases the final slot for the wait list or a walk-in.
    const reservation =
      !closed && (day % 7 === 0 || day % 7 === 4)
        ? pets.find((p) => p.last < day - 2 && !queue.some((x) => x.pet === p))
        : null;
    const booking = "booking" + day;
    const cancel = day % 7 === 4;
    const beforeTime = "14:00";
    const revised = clock(480 + (count - 1) * Math.floor(614 / count));
    function call(min, kind, subject, detail, added, deleted = []) {
      note(min, kind, subject, detail, 6, "Reception", "phone", {
        category: "contact",
        booking,
        added: [
          ...added,
          ...facts("call" + day + kind, {
            booking,
            subject,
            channel: "Phone",
            direction: "Inbound",
            patient: "pet" + reservation.pet,
            day: iso(day),
            at: clock(min),
          }),
        ],
        deleted,
      });
    }
    if (reservation) {
      call(
        471,
        "BOOK",
        reservation.name + " booked · " + beforeTime,
        reservation.owner + " · Phone confirmation",
        facts(booking, {
          patient: "pet" + reservation.pet,
          day: iso(day),
          time: beforeTime,
          bookingState: "Confirmed",
        }),
      );
    }
    if (closed) {
      const patient = newPet(62);
      note(573, "CALL", "Emergency line · " + patient.name, closed + " · On the way", 6, "Reception", "phone", {
        category: "contact",
      });
      consult(patient, 600, 62, lead, true, closed + " emergency service", true);
    }

    const booked = new Set(reservation && !cancel ? [reservation.pet] : []);
    for (let slot = 0; slot < count; slot++) {
      const minute = 480 + slot * Math.floor(614 / count);
      if (slot === 1 && reservation) {
        const old = facts(booking, { time: beforeTime, bookingState: "Confirmed" });
        if (cancel)
          call(
            minute - 1,
            "CANCEL",
            reservation.name + " · Visit cancelled",
            reservation.owner + " · Transport fell through · " + beforeTime + " released",
            facts(booking, { bookingState: "Cancelled" }),
            old,
          );
        else
          call(
            minute - 1,
            "REBOOK",
            reservation.name + " · " + beforeTime + " → " + revised,
            reservation.owner + " · Work shift changed",
            facts(booking, { time: revised, bookingState: "Rescheduled" }),
            old,
          );
      }
      const reserved = reservation && !cancel && slot === count - 1;
      const waiting = reserved ? -1 : queue.findIndex((x) => x.due <= day && !booked.has(x.pet.pet));
      const scheduled = waiting >= 0 ? queue.splice(waiting, 1)[0] : null;
      let v = reserved ? reservation : scheduled?.pet;
      if (!v && mode !== "stress" && slot !== count - 1) {
        const offset = pick(70 + slot, pets.length);
        for (let i = 0; i < pets.length; i++) {
          const candidate = pets[(offset + i) % pets.length];
          if (!booked.has(candidate.pet) && candidate.last < day - 12 && !queue.some((x) => x.pet === candidate)) {
            v = candidate;
            break;
          }
        }
      }
      if (slot < delayed) {
        v ??= pets.find((p) => !booked.has(p.pet) && p.last < day - 1 && !queue.some((x) => x.pet === p));
        if (v) {
          queue.push({ pet: v, due: workingDay(day + 1), reason: "Rebooked after " + rota.blocked });
          booked.add(v.pet);
          note(
            minute,
            "DELAY",
            v.name + " moved to " + dateLabel(workingDay(day + 1)),
            v.owner + " · " + rota.blocked,
            6,
            "Reception",
            "phone",
            {
              category: "contact",
              added: facts("call" + day + "s" + slot, {
                channel: "Phone",
                direction: "Outbound",
                subject: "Reschedule",
                patient: "pet" + v.pet,
                day: iso(day),
                at: clock(minute),
              }),
            },
          );
          continue;
        }
      }
      const fresh = !v;
      v ??= newPet(slot);
      booked.add(v.pet);
      const vet = slot % 2 ? rota.second : lead;
      consult(
        v,
        minute,
        slot,
        vet,
        false,
        reserved
          ? "Owner changed work shift"
          : (scheduled?.reason ?? (mode === "outbreak" ? "Outbreak intake" : "Daily bookings")),
        fresh,
        reserved ? booking : null,
      );
    }
    const caller = visits[firstVisit];
    if (!closed && caller && day % 5 === 2) {
      const key = "case" + day;
      note(
        1101,
        "CLAIM",
        caller.owner + " · Complaint",
        "Long wait at check-in · manager review requested",
        8,
        "Client care",
        "phone",
        {
          category: "contact",
          visit: caller,
          added: facts(key, { client: caller.client, issue: "Waiting time", caseState: "Open", visit: caller.id }),
        },
      );
      pending.push({
        due: workingDay(day + 2),
        kind: "REFUND",
        clientCase: key,
        visit: caller,
        detail: caller.owner + " · Goodwill credit",
        amount: -20,
      });
    }
    if (!closed && day % 14 === 3)
      note(
        1102,
        "REPAIR",
        "Reception PC restored",
        "Paper records reconciled · CHF 110",
        10,
        "Reception",
        "done",
        { amount: -110, ...change("incident" + day, "incidentState", "Open", "Closed") },
      );
    if (!closed && mode === "network" && caller)
      note(
        1103,
        "REFER",
        "Riverside referral · " + caller.name,
        "Consultation summary sent to the partner clinic",
        8,
        "Client care",
        "mail",
        {
          category: "contact",
          visit: caller,
          added: facts("email" + day + "r", {
            channel: "Email",
            direction: "Outbound",
            subject: "Referral to Riverside",
            patient: "pet" + caller.pet,
            day: iso(day),
            at: "18:23",
          }),
        },
      );
    for (const bill of balances
      .filter((b) => b.due === day)
      .sort((a, b) => Number(!!a.reminded) - Number(!!b.reminded))) {
      const { v, invoice, fee } = bill;
      if (!bill.reminded) {
        note(1105, "OVERDUE", v.name + " · Payment reminder", v.owner + " · CHF " + fee, 7, "Billing", "mail", {
          category: "contact",
          visit: v,
          added: facts("email" + v.i, {
            invoice,
            channel: "Email",
            direction: "Outbound",
            subject: "Payment reminder",
            patient: "pet" + v.pet,
            day: iso(day),
            at: "18:25",
          }),
        });
        bill.reminded = true;
        bill.due = workingDay(day + 2, true);
      } else if (pick(v.i + 400, 100) < (mode === "crisis" ? 40 : 84)) {
        balance -= fee;
        emit(1106, "PAY", "Transfer received · " + v.name, "Overdue invoice settled · CHF " + fee, 7, {
          visit: v,
          amount: fee,
          added: [
            ...facts(invoice, { balanceCHF: 0 }),
            ...facts("payment" + v.i, { invoice, method: "Bank transfer", paidCHF: fee, day: iso(day) }),
          ],
          deleted: facts(invoice, { balanceCHF: fee }),
        });
      } else bill.due = workingDay(day + 7, true);
    }
    const expenses = [
      ["WAGES", closed ? "On-call payroll" : "Daily payroll", closed ? 310 : mode === "stress" ? 950 : 370],
      ["BILLS", "Power and laundry", 48],
    ];
    if (dateAt(day).getUTCDate() === 1)
      expenses.push(
        ["RENT", "Monthly rent", mode === "crisis" ? 4800 : 2500],
        ["COVER", "Insurance premium", 380],
      );
    for (const [kind, title, cost] of expenses)
      note(1110, kind, title, "Accounts · CHF " + cost, 7, "Billing", "coin", {
        amount: -cost,
        category: "accounts",
      });
    shifts(1140, night, "Night");
    const emergenciesTonight = mode === "nights" ? 3 : pick(77, 100) < (mode === "chaos" ? 70 : 27) ? 1 : 0;
    for (let i = 0; i < emergenciesTonight; i++) {
      const v = newPet(i + 80);
      note(
        1160 + i * 60,
        "CALL",
        "Emergency call · " + v.name,
        v.owner + " · On the way",
        night,
        "Client care",
        "phone",
        { category: "contact" },
      );
      consult(v, 1175 + i * 60, 30 + i, night, true, "Night triage", true);
    }
    for (const [v] of ward)
      emit(1365, "ROUND", v.name + " · Bed " + v.bed + " checked", "Overnight observation · Resting", night, {
        visit: v,
        added: facts("round" + v.i, {
          visit: v.id,
          patient: "pet" + v.pet,
          assignedTo: "vet" + night,
          condition: "Resting",
          day: iso(day),
        }),
      });
    const updated = [],
      removed = [];
    for (const [id, p] of team.entries()) {
      const working = [lead, rota.second, night].includes(id);
      const before = { energy: p.energy, morale: p.morale };
      if (working) p.shifts++;
      p.energy = clamp(
        p.energy + (working ? -(id === night ? 8 + 4 * emergenciesTonight : 12 + count + overtime) : 19),
      );
      p.morale = clamp(p.morale + (working ? (p.energy < 40 ? -5 : overtime ? -3 : 1) : 2));
      removed.push(...facts("vet" + id, before));
      updated.push(...facts("vet" + id, { energy: p.energy, morale: p.morale }));
    }
    failure = cash < 0;
    emit(
      1410,
      "NIGHT",
      failure ? "Clinic insolvent" : "Night rounds complete",
      failure ? "Cash below zero · Operations suspended" : staff[night] + " · " + ward.size + " overnight",
      night,
      { added: updated, deleted: removed },
    );
    if (failure) break;
  }
  starts.push(events.length);
  return { events, visits, starts, days: weekdays.slice(0, starts.length - 1), base, pets, opening, failure };
}
