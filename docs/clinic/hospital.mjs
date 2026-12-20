import { closure, iso, workingDay, dateLabel, names, surnames, emergencies } from "./season.mjs";
import { capacity } from "./limits.mjs";
import { createCare } from "./care.mjs";
import { createAccounts } from "./accounts.mjs";

const clamp = (x) => Math.max(0, Math.min(100, x));
const staffId = (i) => (i < 6 ? "vet" + i : "support" + (i - 6));
const givenNames = [
  "Emma",
  "Luca",
  "Eva",
  "Mia",
  "Ben",
  "Noah",
  "Alva",
  "Lara",
  "Nora",
  "Sami",
  "Anna",
  "Leo",
  "Lina",
  "Robin",
  "Ji",
  "Ada",
  "Ines",
  "Max",
  "Jonas",
  "Liv",
  "Maya",
  "Milan",
  "Oliver",
  "Sofia",
];
const stamp = (day) => new Date(iso(day));
export function generateHospital(config, choices, api) {
  const { months, seed, mode } = config;
  const { templates, staff, support, resources, facts, iri, clock } = api;
  const length = (Date.UTC(2026, 5 + months, 8) - Date.UTC(2026, 5, 8)) / 86400000;
  const events = [],
    visits = [],
    pets = [],
    starts = [],
    days = [],
    base = [],
    agenda = Array.from({ length }, () => []);
  const opening = mode === "crisis" ? 3900 : 32000;
  const s = {
    extended: !config.hospital2,
    api,
    mode,
    day: 0,
    min: 435,
    visits,
    pets,
    events,
    waiting: [],
    active: new Map(),
    ward: new Map(),
    queue: [],
    cash: opening,
    balance: 0,
    reputation: 80,
    opening,
    staffId,
    owners: new Map(),
  };
  // State is functional by subject and predicate. Replacing or clearing a
  // property always retracts its exact old RDF term in the same transaction.
  const values = new Map();
  function patch(id, props, added, deleted) {
    for (const [key, value] of Object.entries(props)) {
      if (value === undefined) continue;
      const path = id + "/" + key;
      const prior = values.get(path);
      if (prior === value || (!values.has(path) && value === null)) continue;
      if (prior !== undefined) deleted.push(...facts(id, { [key]: prior }));
      if (value === null) values.delete(path);
      else {
        values.set(path, value);
        added.push(...facts(id, { [key]: value }));
      }
    }
  }
  function init(id, props) {
    patch(id, props, base, []);
  }
  for (const q of resources) {
    if (q[0] === iri("clinic")) continue;
    if (q[1] === iri("stock")) continue;
    base.push(q);
  }
  init("clinic", {
    sequence: "0",
    cashCHF: opening,
    reputation: 80,
    run: [months, mode, seed, s.extended ? "hospital3" : "hospital2"].join("-"),
    onDuty: "vet5",
    shift: "Night",
    activeBeds: 0,
    activeICU: 0,
    waitingCount: 0,
    conflicts: 0,
  });
  const team = staff.map((name, i) => ({
    name,
    energy: 94,
    morale: 86,
    shifts: 0,
    minutes: 0,
    skill: ["Dental", "Surgery", "General", "General", "Emergency", "Emergency"][i],
    style: ["Thorough", "Decisive", "Patient", "Efficient", "Thorough", "Decisive"][i],
    contract: [390, 360, 420, 390, 360, 390][i],
  }));
  for (const [i, p] of team.entries())
    init("vet" + i, {
      skill: p.skill,
      energy: p.energy,
      morale: p.morale,
      style: p.style,
      contractMinutes: p.contract,
      workMinutes: 0,
    });
  for (const [i] of support.entries())
    if (i !== 8)
      init("support" + i, {
        contractMinutes: i >= 9 ? 360 : 450,
        style: ["Organized", "Patient", "Direct"][i % 3],
      });
  for (let n = 1; n <= capacity.beds; n++) init("bed" + n, { bed: n, unit: n === 1 ? "Intensive care" : "Ward" });
  // Draws use the date, seed and purpose, so a management choice cannot
  // change the prefix already stored in the browser.
  function pick(key, max) {
    let x = Math.imul(0x9e3779b1, seed + 1) ^ Math.imul(s.day + 1, 0x85ebca6b);
    for (const c of String(key)) x = Math.imul(x ^ c.charCodeAt(0), 16777619);
    x = Math.imul(x ^ (x >>> 16), 0x7feb352d);
    return ((x ^ (x >>> 15)) >>> 0) % max;
  }
  function on(min, fn, day = s.day) {
    if (day >= length) return;
    if (day < s.day || (day === s.day && min < s.min) || min < 0 || min > 1439)
      throw Error("Invalid hospital event time " + [day, min, s.day, s.min]);
    const list = agenda[day];
    let i = list.length;
    while (i && list[i - 1].min > min) i--;
    list.splice(i, 0, { min, fn });
  }
  function emit(kind, title, detail, worker, props = {}) {
    const { day, min, rota } = s;
    const { records = {}, amount = 0, cause, visit: v, patient, ...extra } = props;
    const at = clock(min),
      index = events.length;
    const actor = worker < 0 ? "Manager" : worker < 6 ? staff[worker] : support[worker - 6][0];
    const added = [],
      deleted = [];
    s.cash += amount;
    const active = [...s.active.keys()],
      beds = [...s.ward.keys()];
    const conflicts = (lists) => lists.length - new Set(lists).size;
    const clashes =
      conflicts(beds.map((v) => v.bed)) +
      conflicts(active.map((v) => v.vet)) +
      conflicts(active.map((v) => v.room)) +
      conflicts(active.map((v) => v.nurse));
    const icu = beds.filter((v) => v.icu).length;
    if (clashes || beds.length > capacity.beds || icu > capacity.icu || s.waiting.length > capacity.queue)
      throw Error("Hospital capacity exceeded");
    for (const [id, fields] of Object.entries(records)) patch(id, fields, added, deleted);
    patch(
      "clinic",
      {
        cashCHF: s.cash,
        reputation: s.reputation,
        sequence: String(index + 1),
        activeBeds: beds.length,
        activeICU: icu,
        waitingCount: s.waiting.length,
        conflicts: clashes,
      },
      added,
      deleted,
    );
    const petId = patient ?? v?.pet;
    added.push(
      ...facts("audit" + index, {
        actor,
        day: iso(day),
        at,
        topic: kind,
        summary: title,
        reason: extra.reason ?? detail,
        ...(amount ? { changeCHF: amount } : {}),
        ...(petId != null ? { patient: "pet" + petId } : {}),
        ...(cause != null ? { causedBy: "audit" + cause } : {}),
      }),
    );
    const event = {
      index,
      at,
      day,
      kind,
      title,
      detail,
      worker: worker < 0 ? 15 : worker,
      actor,
      visit: v,
      patient: petId,
      amount,
      added,
      deleted,
      cause,
      rota,
      team: s.roster,
      inCare: new Map([...s.active, ...beds.map((b) => [b, "Night ward"])]),
      cash: s.cash,
      balance: s.balance,
      reputation: s.reputation,
      waiting: s.waiting.length,
      icu,
      wardState: [...s.ward.values()].map((h) => ({ bed: h.v.bed, condition: h.state, next: h.review })),
      ...extra,
    };
    events.push(event);
    return index;
  }
  function note(kind, title, detail, worker, place, symbol, props = {}) {
    return emit(kind, title, detail, worker, { place, symbol, category: "others", ...props });
  }
  function owner(id, name) {
    if (!s.owners.has(id))
      s.owners.set(id, {
        clientName: name,
        patience: 15 + pick("patience" + id, 50),
        insured: pick("insurance" + id, 100) < 38 ? "Covered" : "Self-pay",
        contactPreference: pick("contact" + id, 2) ? "Phone" : "Email",
        reliability: 68 + pick("reliability" + id, 32),
      });
    return s.owners.get(id);
  }
  function profile(p) {
    return {
      name: p.name,
      breed: p.breed,
      species: p.species,
      client: p.client,
      ageMonths: p.age,
      birthDate: p.birthDate,
      temperament: p.temperament,
      health: p.health,
      allergy: p.allergy,
    };
  }
  function born(age, key) {
    const d = stamp(s.day);
    d.setUTCDate(1 + pick("dob" + key, 28));
    if (d > stamp(s.day)) d.setUTCMonth(d.getUTCMonth() - 1);
    d.setUTCMonth(d.getUTCMonth() - age);
    return d.toISOString().slice(0, 10);
  }
  function register(source, client, name, age, birthDate, walkIn) {
    const id = pets.length,
      p = {
        pet: id,
        name,
        species: source.species,
        breed: source.breed,
        kg: age ? source.kg : "0.3",
        age,
        birthDate,
        walkIn,
        client,
        initialClient: client,
        initialOwner: s.owners.get(client).clientName,
        owner: s.owners.get(client).clientName,
        temperament: ["Calm", "Nervous", "Curious"][pick("temper" + id, 3)],
        health: id % 6 === 0 && age > 36 ? "Chronic" : "Well",
        allergy: id % 8 === 0 ? "Recorded" : "None recorded",
        last: -100,
      };
    pets.push(p);
    return p;
  }
  for (const [i, v] of templates.entries()) {
    owner(v.client, v.owner);
    const age = 10 + pick("age" + i, 130);
    const p = register(v, v.client, v.name, age, born(age, i), false);
    init("pet" + i, profile(p));
    init(p.client, s.owners.get(p.client));
  }
  function ownerName(id) {
    return (
      givenNames[pick("first" + id, givenNames.length)] + " " + surnames[pick("surname" + id, surnames.length)]
    );
  }
  function newPet(parent) {
    const id = pets.length,
      existing = parent || pick("household" + id, 5) === 0;
    const client = parent?.client ?? (existing ? "client" + pick("owner" + id, 35) : "client" + id);
    const source = parent ?? templates[pick("breed" + id, templates.length)];
    const age = parent ? 0 : 4 + pick("age" + id, 135);
    if (!existing) owner(client, ownerName(id));
    const p = register(
      source,
      client,
      names[pick("name" + id, names.length)] + " " + s.owners.get(client).clientName.split(" ").at(-1),
      age,
      parent ? iso(s.day) : born(age, id),
      true,
    );
    return {
      p,
      records: {
        ["pet" + id]: { ...profile(p), ...(parent ? { parent: "pet" + parent.pet } : {}) },
        ...(!existing ? { [client]: s.owners.get(client) } : {}),
      },
    };
  }
  Object.assign(s, { pick, on, emit, note, init, newPet, team, owner, profile });
  const economy = createAccounts(s),
    care = createCare(s, economy);
  let lastDuty = 5,
    failure = false;
  const weekday = new Intl.DateTimeFormat("en-US", { timeZone: "UTC", weekday: "long" });
  for (let day = 0; day < length; day++) {
    s.day = day;
    s.min = 435;
    starts.push(events.length);
    days.push(weekday.format(stamp(day)));
    const closed = closure(day),
      night = 4 + (day % 2);
    const ranked = [0, 1, 2, 3].sort(
      (a, b) => team[b].energy - team[a].energy || team[b].morale - team[a].morale || a - b,
    );
    const [lead, second, spare, off] = ranked;
    const rota = {
      lead,
      second: closed ? lead : second,
      spare,
      off,
      night,
      closed,
      blocked: "",
      dayTeam: closed ? [lead] : ranked.slice(0, 3),
    };
    s.rota = rota;
    s.roster = team.map((p) => ({ ...p, minutes: 0 }));
    s.decision = undefined;
    s.delay = 0;
    function shift(id, period) {
      const prior = lastDuty;
      lastDuty = id;
      emit("SHIFT", period + " shift · " + staff[id], "Handover from " + staff[prior], id, {
        records: {
          clinic: { onDuty: "vet" + id, shift: period },
          ...(period === "Night" ? {} : Object.fromEntries(team.map((_, i) => [staffId(i), { workMinutes: 0 }]))),
          ["shift" + day + period.replaceAll(" ", "")]: { day: iso(day), period, lead: "vet" + id },
        },
      });
    }
    shift(lead, closed ? "On call" : "Day");
    if (closed) {
      s.min = 440;
      note(
        closed === "Sunday" ? "SUNDAY" : "HOLIDAY",
        closed + " · Emergency service",
        "Routine visits resume " + dateLabel(workingDay(day + 1)),
        6,
        "Reception",
        "moon",
        {
          records: {
            ["calendar" + day]: {
              day: iso(day),
              observance: closed,
              service: "Emergency and ward",
              nextOpen: iso(workingDay(day + 1)),
            },
          },
        },
      );
    }
    if (!closed && (day === 0 || pick("incident", 100) < (mode === "chaos" ? 51 : mode === "sandbox" ? 35 : 16))) {
      const type = day === 0 ? 0 : pick("fault", emergencies.length);
      const [kind, title, a, b, c, d, e, f, g, h] = emergencies[type];
      const info = type === 0 ? staff[second] + " is unavailable." : title + ".",
        key = "decision" + day;
      const options = [
        { label: a, detail: b, cost: c },
        { label: d, detail: e, cost: f },
        { label: g, detail: h, cost: 0 },
      ];
      const recommended = s.cash < 1800 ? 2 : team[lead].energy < 65 ? 0 : 1;
      const choice = choices[day] ?? recommended,
        answer = options[choice];
      s.min = 448;
      const cause = note(kind, title, info, 6, "Reception", "alert", {
        records: { [key]: { issue: title, day: iso(day), caseState: "Open" } },
      });
      s.min = 452;
      s.rota = { ...rota, blocked: choice ? kind : "" };
      if (kind === "SICK") {
        s.rota.sick = second;
        s.rota.second = spare;
        s.rota.dayTeam = choice === 1 ? [lead] : choice === 2 ? [lead, spare] : [lead, spare, off];
        if (choice === 1) s.rota.second = lead;
      }
      s.delay = choice === 2 ? 2 : 0;
      s.reputation = clamp(s.reputation + (choice === 2 ? -4 : choice === 0 ? 2 : 0));
      s.decision = note("DECIDE", answer.label, answer.detail, -1, "Handover", "paper", {
        cause,
        decision: { title, info, options, recommended, choice },
        amount: -answer.cost,
        records: { [key]: { choice, action: answer.label, costCHF: answer.cost, caseState: "Assigned" } },
      });
      const trigger = s.decision;
      on(
        456,
        () =>
          note("RESOLVE", "Incident closed", title + " · " + answer.label, 10, "Deliveries", "done", {
            cause: trigger,
            records: { [key]: { caseState: "Closed" } },
          }),
        workingDay(day + 1),
      );
      if (kind === "SUPPLY" && choice === 1)
        on(
          460,
          () =>
            note("RETURN", "Borrowed supplies returned", "Replacement stock · CHF 35", 10, "Deliveries", "crate", {
              cause: trigger,
              amount: -35,
            }),
          workingDay(day + 7),
        );
    }
    const date = iso(day);
    on(462, () => {
      const updates = {};
      for (const p of pets) {
        if (day === 0 || p.dead || date.slice(-2) !== p.birthDate.slice(-2) || date === p.birthDate) continue;
        p.age++;
        const id = "pet" + p.pet;
        if (p.age % 12 === 0)
          note(
            "BIRTHDAY",
            p.name + " · Birthday",
            p.owner + " · " + p.age / 12 + " years",
            8,
            "Client care",
            "heart",
            { patient: p.pet, category: "contact", records: { [id]: { ageMonths: p.age } } },
          );
        else updates[id] = { ageMonths: p.age };
      }
      if (Object.keys(updates).length)
        note(
          "AGE",
          "Patient register updated",
          Object.keys(updates).length + " monthly age changes",
          6,
          "Reception",
          "paper",
          { records: updates },
        );
    });
    if (day === 12)
      on(743, () => {
        const p = pets.find(
          (p) => !p.dead && !p.inpatient && !p.pending && p.pet < 35 && p.client === "client" + p.pet,
        );
        if (!p) return;
        const client = "client" + ((p.pet + 1) % 35);
        p.client = client;
        p.owner = s.owners.get(client).clientName;
        note("ADOPT", p.name + " · Adoption finalized", "New owner · " + p.owner, 8, "Client care", "heart", {
          newOwner: { id: client, name: p.owner },
          patient: p.pet,
          records: { ["pet" + p.pet]: { client } },
        });
      });
    if (!closed && day % 21 === 4)
      on(726, () => {
        const parent = pets.find(
          (p) => p.age >= 24 && !p.dead && !p.inpatient && !p.pending && p.species === "Cat",
        );
        if (!parent) return;
        const { p, records } = newPet(parent);
        const cause = note(
          "BIRTH",
          "Kitten registered · " + p.name,
          parent.name + " · Same household",
          8,
          "Client care",
          "heart",
          { patient: p.pet, records },
        );
        on(
          799,
          () => {
            if (p.dead || p.inpatient || p.pending) return;
            const client = "client" + p.pet;
            const next = owner(client, ownerName(p.pet));
            p.client = client;
            p.owner = next.clientName;
            note("ADOPT", p.name + " · Adopted", "New owner · " + p.owner, 8, "Client care", "heart", {
              newOwner: { id: client, name: p.owner },
              cause,
              patient: p.pet,
              records: { [client]: next, ["pet" + p.pet]: { client } },
            });
          },
          workingDay(day + 60),
        );
      });
    if (!closed && day % 14 === 3) {
      on(468, () => {
        const cause = emit("OUTAGE", "Reception PC offline", "Start paper intake", 10, {
          offline: true,
          records: {
            ["incident" + day]: {
              equipment: "Reception PC",
              opened: date,
              assignedTo: "support4",
              incidentState: "Open",
            },
          },
        });
        on(928, () =>
          emit("REPAIR", "Reception PC restored", "Synchronize paper forms", 10, {
            cause,
            records: { ["incident" + day]: { incidentState: "Restored", downtimeMinutes: 460 } },
          }),
        );
      });
    }
    if (!closed && day % 7 === 2)
      on(469, () =>
        note("TRAIN", "Handling workshop", "Alex · Val covers reception", 6, "Handover", "paper", {
          amount: -95,
          records: {
            ["hr" + day]: {
              employee: "support0",
              day: date,
              at: "07:49",
              summary: "Handling workshop",
              outcome: "Attended",
            },
          },
        }),
      );
    if ([9, 23, 37].includes(day))
      on(470, () => {
        const state = day === 9 ? "Filed" : day === 23 ? "Hearing" : "Settled";
        note("DISPUTE", "Dismissal complaint · " + state, "Robin · HR mediation", 15, "Handover", "paper", {
          amount: day === 37 ? -850 : 0,
          records: {
            ["hr" + day + "d"]: {
              employee: "support8",
              summary: "Contested dismissal",
              work: "workDismissal",
              day: date,
              at: "07:50",
              outcome: state,
            },
            workDismissal: { workState: state },
          },
        });
      });
    economy.start();
    care.start();
    on(1140, () => shift(night, "Night"));
    on(1410, () => {
      const records = {};
      for (const [id, p] of team.entries()) {
        const working = s.rota.dayTeam.includes(id) || id === night;
        p.minutes = s.minutes[id];
        if (working) p.shifts++;
        const extra = Math.max(0, p.minutes - p.contract);
        p.energy = clamp(p.energy + (working ? -Math.round(5 + p.minutes / 45 + extra / 9) : 25));
        p.morale = clamp(p.morale + (working ? (extra || p.energy < 40 ? -4 : 1) : 4));
        records["vet" + id] = { energy: p.energy, morale: p.morale, workMinutes: p.minutes };
      }
      s.roster = team.map((p) => ({ ...p }));
      failure = s.cash < 0;
      emit(
        "NIGHT",
        failure ? "Clinic insolvent" : "Night rounds complete",
        failure ? "Cash below zero · Operations suspended" : staff[night] + " · " + s.ward.size + " overnight",
        night,
        { records },
      );
    });
    while (agenda[day].length) {
      const job = agenda[day].shift();
      s.min = job.min;
      job.fn();
    }
    if (s.active.size || s.waiting.length) throw Error("Unfinished shift " + day);
    if (failure) break;
  }
  starts.push(events.length);
  return { base, events, visits, pets, starts, days, opening, failure, hospital: true };
}
