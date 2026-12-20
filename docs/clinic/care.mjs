import { workingDay, iso, dateLabel, conditions, procedures, fees } from "./season.mjs";
import { capacity } from "./limits.mjs";

const diagnoses = [
  "Routine screening",
  "Skin irritation",
  "Dental disease",
  "Preventive care",
  "Ear inflammation",
  "Weight concern",
  "Paw injury",
  "Post-treatment review",
];
const priority = ["Critical", "Urgent", "Scheduled", "Routine"];
export function createCare(s, accounts) {
  const { pick, on, emit, note, api, queue, ward, waiting, active, team, staffId } = s;
  const { staff, rooms, clock } = api;
  const busy = new Map();
  const available = (p) =>
    !p.dead && !p.inpatient && !p.pending && !Array.from(active.keys()).some((v) => v.pet === p.pet);
  function bookReview(p, days, cause) {
    if (!p.dead && !queue.some((x) => x.p === p))
      queue.push({ p, due: workingDay(s.day + days), follow: true, cause });
  }
  function updateOwner(h, detail, cause) {
    const { v } = h;
    const missed = pick("miss" + v.i + "-" + s.min, 100) > s.owners.get(v.client).reliability;
    const thread = "threadWard" + v.i;
    const first = note(
      "CALL",
      v.name + (missed ? " · No answer" : " · Family update"),
      v.owner + " · " + detail,
      8,
      "Client care",
      "phone",
      {
        category: "contact",
        visit: v,
        cause,
        records: {
          [thread]: { subject: "Inpatient updates", client: v.client },
          ["callWard" + v.i + "x" + s.day + "m" + s.min]: {
            day: iso(s.day),
            at: clock(s.min),
            client: v.client,
            patient: "pet" + v.pet,
            channel: "Phone",
            direction: "Outbound",
            subject: missed ? "No answer" : detail,
            thread,
          },
        },
      },
    );
    if (missed)
      on(s.min + 14, () =>
        note("EMAIL", v.name + " · Update sent", detail, 8, "Client care", "mail", {
          visit: v,
          cause: first,
          category: "contact",
          records: {
            ["emailWard" + v.i + "x" + s.day + "m" + s.min]: {
              channel: "Email",
              day: iso(s.day),
              at: clock(s.min),
              subject: detail,
              thread,
              client: v.client,
              patient: "pet" + v.pet,
              direction: "Outbound",
            },
          },
        }),
      );
  }
  function review(h) {
    const { p, v } = h;
    if (!ward.has(v)) return;
    const nights = s.day - v.day;
    const worsening = nights < 4 && pick("setback" + v.i, 100) < (v.icu ? 26 : 9);
    const died = v.icu && pick("outcome" + v.i, 100) < (s.mode === "outbreak" ? 12 : 5);
    if (!died && (worsening || s.day < h.until)) {
      if (worsening) h.until = Math.max(s.day + 1, h.until);
      h.state = worsening ? "Complication" : "Improving";
      h.review = s.day + 1;
      h.last = note(
        worsening ? "COMPLICATION" : "OBSERVE",
        v.name + " · " + h.state,
        "Bed " + v.bed + " · Another night of monitoring",
        s.rota.lead,
        "Night ward",
        worsening ? "alert" : "heart",
        {
          category: "operations",
          visit: v,
          cause: h.last,
          records: { ["recovery" + v.i]: { condition: h.state }, ["pet" + p.pet]: { health: h.state } },
        },
      );
      p.health = h.state;
      updateOwner(h, h.state + " · Review tomorrow", h.last);
      return;
    }
    ward.delete(v);
    p.inpatient = false;
    p.dead = died;
    if (died) {
      const index = queue.findIndex((x) => x.p === p);
      if (index >= 0) queue.splice(index, 1);
    }
    p.health = died ? "Deceased" : p.chronic ? "Chronic" : "Recovering";
    const condition = died ? "Died" : "Discharged";
    const cause = emit(
      died ? "LOSS" : "READY",
      v.name + " · " + condition,
      nights + " night(s) · " + (died ? "Family contacted" : "Home care and follow-up arranged"),
      s.rota.lead,
      {
        visit: v,
        cause: h.last,
        ...(died ? { place: "Night ward", symbol: "heart" } : {}),
        records: {
          ["bed" + v.bed]: { occupant: null },
          ["recovery" + v.i]: { condition, discharged: iso(s.day) },
          [v.id]: { status: "Complete", checkedOut: clock(s.min) },
          ["pet" + v.pet]: { health: p.health, ...(died ? { deathDate: iso(s.day) } : {}) },
        },
      },
    );
    updateOwner(h, died ? "Bereavement support" : "Discharge instructions", cause);
    if (!died) bookReview(p, 3, cause);
    accounts.invoice(v, cause, nights);
  }
  function admit(v, p, critical, cause) {
    const beds = new Set([...ward.keys()].map((v) => v.bed));
    const all = Array.from({ length: capacity.beds }, (_, i) => i + 1);
    const intensive = all.slice(0, capacity.icu);
    const bed = (critical ? intensive : [...all.slice(capacity.icu), ...intensive]).find((n) => !beds.has(n));
    if (!bed) return false;
    v.bed = bed;
    v.icu = critical;
    p.inpatient = true;
    const h = {
      p,
      v,
      state: critical ? "Intensive care" : "Resting",
      review: s.day + 1,
      until: s.day + 1 + pick("stay" + v.i, critical ? 3 : 2),
    };
    ward.set(v, h);
    h.last = emit(
      "WARD",
      v.name + " · Bed " + bed,
      h.state + " · Review " + dateLabel(h.review),
      s.min >= 1140 ? 11 : 9,
      {
        visit: v,
        cause,
        records: {
          ["recovery" + v.i]: {
            patient: "pet" + p.pet,
            visit: v.id,
            bed,
            admitted: iso(s.day),
            condition: h.state,
            room: "room6",
          },
          ["bed" + bed]: { occupant: v.id },
          [v.id]: { status: "Recovery" },
        },
      },
    );
    return true;
  }
  function round() {
    for (const h of ward.values()) {
      const { v } = h;
      const night = s.min >= 1140;
      h.last = emit(
        "ROUND",
        v.name + " · Bed " + v.bed + " checked",
        h.state + " · " + (night ? "Night" : "Day") + " observation",
        night ? s.rota.night : s.rota.lead,
        {
          visit: v,
          cause: h.last,
          records: {
            ["round" + v.i + "x" + s.day + "m" + s.min]: {
              visit: v.id,
              patient: "pet" + v.pet,
              assignedTo: staffId(night ? s.rota.night : s.rota.lead),
              condition: h.state,
              day: iso(s.day),
            },
          },
        },
      );
    }
  }
  function release(v, p, cause, admission) {
    active.delete(v);
    const changes = {
      ["room" + rooms.indexOf(v.room)]: { activeVisit: null },
      [staffId(v.doctor)]: { treating: null },
      [staffId(v.nurse)]: { assisting: null },
    };
    const done = emit(
      "CARE",
      v.name + " · " + v.procedure + " complete",
      v.vet + " · " + v.duration + " min · Room turned over",
      v.doctor,
      { visit: v, cause, records: { ...changes, [v.id]: { status: "Treated", durationMinutes: v.duration } } },
    );
    if (admission && admit(v, p, v.priority === 0, done)) return;
    const refer = admission || (s.mode === "network" && v.site === "Riverside" && v.lab);
    const next = refer
      ? note(
          "REFER",
          v.name + " · Referral",
          admission ? "No suitable bed · Transfer to partner hospital" : "Riverside case notes shared",
          8,
          "Client care",
          "mail",
          {
            category: "contact",
            visit: v,
            cause: done,
            records: {
              ["emailReferral" + v.i]: {
                patient: "pet" + p.pet,
                client: p.client,
                subject: "Hospital referral",
                direction: "Outbound",
                channel: "Email",
                day: iso(s.day),
                at: clock(s.min),
              },
            },
          },
        )
      : done;
    if (admission) p.health = "Referred";
    const check = note(
      "CHECKOUT",
      v.name + " · " + (admission ? "Transferred" : "Home"),
      p.owner + " · " + (admission ? "Partner team notified" : "Visit summary handed over"),
      s.min >= 1140 ? 16 : 6,
      "Reception",
      "done",
      {
        visit: v,
        cause: next,
        category: "operations",
        records: {
          [v.id]: { status: "Complete", checkedOut: clock(s.min) },
          ["pet" + p.pet]: { health: p.health },
        },
      },
    );
    if (!v.follow && (p.chronic || v.lab || v.priority < 2 || v.type === 6))
      bookReview(p, v.priority < 2 ? 2 : 7, check);
    accounts.invoice(v, check, 0);
  }
  function treat(r, doctor, nurse, room, duration) {
    const { p, records } = r,
      i = s.visits.length;
    const time = s.min,
      wait = time - r.arrival;
    const v = {
      ...p,
      i,
      id: "visit" + i,
      pet: p.pet,
      day: s.day,
      time: clock(r.arrival),
      walkIn: r.registered || !!records,
      vet: staff[doctor],
      doctor,
      nurse,
      room,
      duration,
      priority: r.priority,
      reason: r.reason,
      procedure: r.procedure,
      sku: r.sku,
      surgery: r.surgery,
      follow: r.follow,
      type: r.type,
      lab: r.lab,
      fee: r.fee,
      site: s.mode === "network" && i % 3 === 1 ? "Riverside" : "Clover",
      wait,
    };
    s.visits.push(v);
    p.last = s.day;
    const emergency = r.priority < 2,
      offline = s.day % 14 === 3 && time < 928;
    const check = emit(
      emergency ? "URGENT" : records ? "CREATE" : "UPDATE",
      p.name + " · " + v.reason,
      p.owner + " · Waited " + wait + " min",
      time >= 1140 ? 16 : 6,
      {
        visit: v,
        offline,
        cause: r.cause,
        booking: r.booking,
        records: {
          ...records,
          ...(r.booking ? { [r.booking]: { bookingState: "Attended", visit: v.id } } : {}),
          [v.id]: {
            patient: "pet" + p.pet,
            day: iso(s.day),
            time: v.time,
            reason: v.reason,
            status: "Checked in",
            site: v.site,
            vet: staffId(doctor),
            triage: priority[v.priority],
            waitMinutes: wait,
            ...(offline ? { entryMode: "Paper" } : {}),
          },
        },
      },
    );
    const start = time + 2,
      end = start + duration;
    s.minutes[doctor] += duration + 5;
    s.roster = s.roster.map((person, n) => (n === doctor ? { ...person, minutes: s.minutes[doctor] } : person));
    busy.set("vet" + doctor, end + 3);
    busy.set("nurse" + nurse, end + 3);
    busy.set(room, end + (r.surgery ? 18 : 5));
    let prior = check;
    on(start, () => {
      active.set(v, room);
      p.pending = false;
      p.kg = Math.max(0.2, +p.kg + (pick("kg" + i, 5) - 2) / 10).toFixed(1);
      prior = emit(
        "EXAM",
        p.name + " · " + p.kg + " kg",
        v.vet + " · " + room + " · " + api.support[nurse - 6][0],
        doctor,
        {
          visit: v,
          cause: prior,
          records: {
            [v.id]: {
              status: "In consult",
              weightKg: p.kg,
              room: "room" + rooms.indexOf(room),
              assignedNurse: staffId(nurse),
            },
            ["room" + rooms.indexOf(room)]: { activeVisit: v.id },
            [staffId(doctor)]: { treating: v.id, workMinutes: s.minutes[doctor] },
            [staffId(nurse)]: { assisting: v.id },
          },
        },
      );
    });
    if (v.lab) {
      const sample = "sample" + i;
      const specimen = v.type === 1 ? "Skin swab" : v.type === 4 ? "Ear swab" : v.type === 5 ? "Urine" : "Blood";
      const test = specimen === "Blood" ? "Screening panel" : specimen === "Urine" ? "Urinalysis" : "Cytology";
      const barcode = "CV-" + String(i + 1).padStart(5, "0");
      on(start + 6, () => {
        prior = note(
          "SAMPLE",
          p.name + (s.extended ? " · " + specimen + " collected" : " · Specimen logged"),
          s.extended ? barcode + " · " + test : "Awaiting laboratory results",
          nurse,
          room,
          "vial",
          {
            category: "operations",
            visit: v,
            cause: prior,
            records: {
              ["lab" + i]: {
                visit: v.id,
                patient: "pet" + p.pet,
                test: s.extended ? test : "Screening panel",
                labState: "Pending",
                ...(s.extended ? { sample } : {}),
              },
              ...(s.extended
                ? {
                    [sample]: {
                      barcode,
                      specimen,
                      patient: "pet" + p.pet,
                      visit: v.id,
                      collectedBy: staffId(nurse),
                      day: iso(s.day),
                      collectedAt: clock(s.min),
                      sampleState: "Collected",
                    },
                  }
                : {}),
            },
          },
        );
      });
      if (s.extended)
        on(start + 9, () => {
          prior = note(
            "ACCESSION",
            p.name + " · Sample received",
            barcode + " · " + specimen + " · " + test,
            nurse,
            room,
            "vial",
            {
              visit: v,
              category: "operations",
              cause: prior,
              records: { [sample]: { receivedAt: clock(s.min), sampleState: "Processing" } },
            },
          );
        });
      on(start + Math.floor(duration * 0.48), () => {
        v.flagged = pick("panel" + i, 100) < (s.mode === "outbreak" ? 65 : 23);
        const result = v.flagged ? "Abnormal" : "Within range";
        prior = note(
          "RESULT",
          p.name + " · " + result,
          (s.extended ? barcode + " · " + test + " · " : "Screening panel · ") +
            (v.flagged ? "Extra review" : "Report filed"),
          doctor,
          room,
          "paper",
          {
            visit: v,
            category: "operations",
            cause: prior,
            records: {
              ["lab" + i]: { labState: "Reported", finding: result },
              ...(s.extended ? { [sample]: { sampleState: "Analyzed", analyzedAt: clock(s.min) } } : {}),
            },
          },
        );
      });
    }
    on(start + Math.floor(duration * 0.57), () => {
      const diagnosis = v.flagged
        ? "Abnormal screen"
        : emergency
          ? "Acute illness"
          : r.surgery
            ? "Surgical case"
            : r.follow
              ? "Recovery review"
              : diagnoses[r.type];
      if (!emergency && !r.surgery && v.flagged && pick("chronic" + v.i, 100) < 20) p.chronic = true;
      p.health =
        emergency || r.surgery
          ? "Recovering"
          : v.flagged
            ? "Under review"
            : p.chronic
              ? "Chronic"
              : r.follow
                ? "Well"
                : "Monitored";
      const { item, records: usage } = accounts.consume(v.sku);
      if (!item) v.procedure = "Assessment · supply unavailable";
      prior = emit(
        r.surgery && item ? "SURGERY" : "CARE",
        p.name + " · " + v.procedure,
        diagnosis + " · " + (item ? api.supplies[v.sku] : "Arrange resupply"),
        doctor,
        {
          visit: v,
          cause: prior,
          records: {
            ...usage,
            [v.id]: {
              procedure: v.procedure,
              diagnosis,
              ...(item
                ? {
                    item: "sku" + v.sku,
                    lot: item,
                    ...((s.extended ? [1, 3] : [1, 3, 4]).includes(v.sku)
                      ? { medicine: "sku" + v.sku, ...(s.extended ? { medicineLot: item } : {}) }
                      : {}),
                  }
                : {}),
            },
            ["pet" + p.pet]: { health: p.health },
          },
        },
      );
      if (s.extended && item && r.surgery) {
        const { item: lot, records } = accounts.consume(3);
        if (lot) {
          v.extraSupply = 3;
          prior = note(
            "DISPENSE",
            p.name + " · Pharmacy issue",
            api.supplies[3] + " · " + lot,
            nurse,
            room,
            "vial",
            {
              category: "operations",
              visit: v,
              cause: prior,
              records: { ...records, [v.id]: { medicine: "sku3", medicineLot: lot } },
            },
          );
        } else {
          prior = note(
            "STOCKOUT",
            p.name + " · Pharmacy stockout",
            api.supplies[3] + " · Review requested",
            nurse,
            room,
            "alert",
            { category: "operations", visit: v, cause: prior },
          );
        }
      }
      if (!item) {
        v.fee = 65;
        v.surgery = false;
        bookReview(p, 1, prior);
      }
    });
    on(end, () => release(v, p, prior, emergency || v.surgery || (v.flagged && pick("watch" + i, 4) === 0)));
    if (wait > s.owners.get(v.client).patience) accounts.complain(v, check);
    if (offline)
      on(Math.max(end, 929), () =>
        note("SYNC", v.name + " · Paper entry synced", "Reception restored", 6, "Reception", "done", {
          cause: check,
          visit: v,
          records: { [v.id]: { entryMode: "Synced" } },
        }),
      );
  }
  function reject(r, why) {
    r.p.pending = false;
    const transfer = r.priority < 2;
    const cause = note(
      transfer ? "REFER" : "DELAY",
      r.p.name + (transfer ? " · Partner referral" : " · Rebooked"),
      why,
      6,
      "Reception",
      "phone",
      {
        category: "contact",
        patient: r.p.pet,
        cause: r.cause,
        booking: r.booking,
        records: {
          ...r.records,
          ...(r.booking ? { [r.booking]: { bookingState: transfer ? "Referred" : "Postponed" } } : {}),
        },
      },
    );
    if (!transfer) queue.push({ p: r.p, due: workingDay(s.day + 1), follow: r.follow, cause, booking: r.booking });
  }
  function dispatch() {
    const t = s.min;
    waiting.sort((a, b) => a.priority - b.priority || a.arrival - b.arrival);
    for (const r of [...waiting]) {
      const night = t >= 1140,
        shift = night ? [s.rota.night] : s.rota.dayTeam;
      const doctors = shift.filter((id) => !r.surgery || team[id].skill === "Surgery");
      const nurses = night ? [11] : s.rota.blocked === "ABSENCE" ? [13] : [9, 13];
      const places =
        r.priority < 2
          ? ["Emergency"]
          : r.surgery
            ? [s.rota.blocked === "POWER" ? "Dental suite" : "Surgery A"]
            : r.type === 2
              ? ["Dental suite"]
              : s.rota.blocked === "LEAK"
                ? ["Exam 2"]
                : ["Exam 1", "Exam 2"];
      const free = (key) => (busy.get(key) ?? 0) <= t;
      const room = places.find(free),
        nurse = nurses.find((n) => free("nurse" + n));
      const score = (id) =>
        s.minutes[id] +
        (s.minutes[id] > team[id].contract ? 90 : 0) +
        (team[id].skill === (r.type === 2 ? "Dental" : "General") ? -65 : 0) -
        team[id].energy;
      const doctor = doctors
        .filter((id) => free("vet" + id) && s.minutes[id] + r.duration + 15 <= capacity.vetMinutes)
        .sort((a, b) => score(a) - score(b))[0];
      const duration = r.duration + (team[doctor]?.style === "Thorough" ? 6 : 0);
      const timeout = t - r.arrival >= (r.priority === 0 ? 10 : r.priority === 1 ? 36 : 85);
      const tooLate = t + duration + 3 > (night ? 1370 : 1138);
      if (!timeout && !tooLate && doctors.length && (!room || doctor == null || nurse == null)) continue;
      waiting.splice(waiting.indexOf(r), 1);
      if (timeout || tooLate || !doctors.length)
        reject(
          r,
          !doctors.length
            ? "Specialist unavailable"
            : tooLate
              ? "Shift ends before treatment"
              : "Team or room at capacity",
        );
      else treat(r, doctor, nurse, room, duration);
    }
    if (waiting.length && s.retry !== t + 3) {
      s.retry = t + 3;
      on(t + 3, () => {
        if (s.retry === s.min) {
          s.retry = null;
          dispatch();
        }
      });
    }
  }
  function request(slot, selected, urgent = false) {
    const day = s.day;
    let { p, booking, cause, follow = false } = selected ?? {};
    const key = day + "x" + slot;
    if (p && !available(p)) throw Error("Unavailable patient in the appointment queue");
    if (!p && !urgent) {
      const eligible = (p) => available(p) && p.age > 1 && p.last < day - 21 && !queue.some((x) => x.p === p);
      if (pick("repeat" + key, 100) < 72 || slot < s.delay) {
        const people = s.pets.filter(eligible);
        p = people[pick("return" + key, people.length || 1)];
      }
    }
    if (p && slot < s.delay) {
      const due = workingDay(day + 1);
      const moved = note(
        "DELAY",
        p.name + " moved to " + dateLabel(due),
        p.owner + " · " + s.rota.blocked,
        6,
        "Reception",
        "phone",
        {
          cause: s.decision,
          patient: p.pet,
          category: "contact",
          records: {
            ["callMove" + key]: {
              channel: "Phone",
              direction: "Outbound",
              subject: "Reschedule",
              patient: "pet" + p.pet,
              day: iso(day),
              at: clock(s.min),
            },
          },
        },
      );
      queue.push({ p, due, follow, cause: moved });
      return;
    }
    if (
      !selected?.replacement &&
      p &&
      !booking &&
      !urgent &&
      !follow &&
      pick("show" + key, 100) > s.owners.get(p.client).reliability + 4
    ) {
      const missed = note(
        "NOSHOW",
        p.name + " · No-show",
        "Text reminder unanswered · Slot released",
        6,
        "Reception",
        "phone",
        {
          patient: p.pet,
          category: "contact",
          cause,
          records: {
            ["bookingMiss" + key]: {
              patient: "pet" + p.pet,
              day: iso(day),
              time: clock(s.min),
              bookingState: "No-show",
            },
          },
        },
      );
      on(s.min + 8, () => {
        const next = note(
          "WAITLIST",
          "Standby client accepted",
          "Reception fills the gap",
          6,
          "Reception",
          "phone",
          { category: "contact", cause: missed },
        );
        request(100 + slot, { cause: next, replacement: true });
      });
      return;
    }
    const fresh = p ? null : s.newPet();
    p ??= fresh.p;
    p.pending = true;
    p.chronic ??= p.health === "Chronic";
    const type = follow ? 7 : pick("type" + key, 7);
    const surgery =
      !(s.rota.blocked === "POWER" && s.delay) &&
      !urgent &&
      !follow &&
      !booking &&
      slot === 3 &&
      pick("surgery", 100) < 56 &&
      s.rota.dayTeam.includes(1);
    const lab = surgery || urgent || s.mode === "outbreak" || pick("lab" + key, 100) < 17;
    const rank = urgent ? (pick("critical" + key, 100) < 20 ? 0 : 1) : follow ? 2 : pick("priority" + key, 2) + 2;
    const duration =
      (surgery ? (s.rota.blocked === "POWER" ? 91 : 76) : urgent ? 31 : follow ? 13 : type === 2 ? 33 : 17) +
      pick("duration" + key, surgery ? 40 : 14) +
      (lab ? 10 : 0) +
      (p.temperament === "Nervous" ? 5 : 0);
    if (booking && selected?.due != null)
      cause = note("CONFIRM", p.name + " · Replacement slot", clock(s.min), 6, "Reception", "phone", {
        booking,
        patient: p.pet,
        cause,
        category: "contact",
        records: { [booking]: { bookingState: "Rescheduled", time: clock(s.min), day: iso(day) } },
      });
    const r = {
      p,
      booking,
      records: fresh?.records,
      follow,
      type,
      surgery,
      lab,
      priority: rank,
      duration,
      arrival: s.min,
      cause: cause ?? s.decision,
      reason: urgent ? "Emergency" : surgery ? "Day surgery" : follow ? "Follow-up" : conditions[type],
      procedure: urgent
        ? "Emergency assessment"
        : surgery
          ? "Day surgery"
          : follow
            ? "Recovery check"
            : procedures[type],
      fee: urgent ? 275 : surgery ? 485 : follow ? 85 : fees[type],
      sku: surgery ? 2 : urgent ? 6 : follow ? 0 : [0, 0, 0, 1, 4, 0, 6][type],
    };
    if (waiting.length === capacity.queue) {
      reject(r, "Waiting area full");
      return;
    }
    waiting.push(r);
    if (urgent || waiting.length > 1 || s.active.size || s.rota.blocked === "SICK") {
      r.cause = note(
        "TRIAGE",
        p.name + " · " + priority[rank],
        waiting.length + " waiting · " + r.reason,
        s.min >= 1140 ? 11 : 9,
        urgent ? "Emergency" : "Reception",
        urgent ? "alert" : "paper",
        { patient: p.pet, cause: r.cause, category: "operations", records: r.records },
      );
      r.registered = !!r.records;
      r.records = undefined;
    }
    on(s.min + 1, dispatch);
  }

  function start() {
    const { day, rota } = s;
    s.minutes = team.map((p, i) =>
      rota.dayTeam.includes(i) ? (rota.closed ? 35 : 65) : i === rota.night ? 35 : 0,
    );
    busy.clear();
    s.retry = null;
    for (const h of ward.values()) on(480 + pick("review" + h.v.i, 300), () => review(h));
    on(830, round);
    on(1380, round);
    const load = rota.closed
      ? 0
      : s.mode === "stress"
        ? 32
        : s.mode === "nights"
          ? 8
          : s.mode === "outbreak"
            ? 19
            : 13 + pick("load", 7);
    const count = Math.max(0, load - (s.reputation < 50 ? 3 : 0));
    const eligible =
      !rota.closed && [0, 4].includes(day % 7)
        ? s.pets.filter((p) => available(p) && p.age >= 2 && p.last < day - 3 && !queue.some((x) => x.p === p))
        : [];
    const reserved = eligible[pick("booked", eligible.length || 1)];
    const booking = "booking" + day,
      cancel = day % 7 === 4;
    const updated = 1000 + pick("booking", 60);
    let first, changed;
    function call(kind, summary, state, time, cause) {
      const subject = reserved.name + " · " + summary;
      return note(kind, subject, reserved.owner + " · " + state, 6, "Reception", "phone", {
        cause,
        booking,
        patient: reserved.pet,
        category: "contact",
        records: {
          [booking]: { patient: "pet" + reserved.pet, day: iso(day), time, bookingState: state },
          ["thread" + day]: { client: reserved.client, subject: "Booking change" },
          ["call" + day + kind]: {
            channel: "Phone",
            direction: "Inbound",
            day: iso(day),
            at: clock(s.min),
            patient: "pet" + reserved.pet,
            client: reserved.client,
            thread: "thread" + day,
            subject,
            booking,
          },
        },
      });
    }
    if (reserved) {
      reserved.pending = true;
      on(471, () => {
        first = call("BOOK", "Booked 14:00", "Confirmed", "14:00");
      });
      on(552 + pick("reschedule", 122), () => {
        changed = cancel
          ? call("CANCEL", "Transport fell through", "Cancelled", null, first)
          : call("REBOOK", "14:00 → " + clock(updated), "Rescheduled", clock(updated), first);
        if (cancel) reserved.pending = false;
      });
    }
    for (let slot = 0; slot < count; slot++) {
      const target = reserved && slot === count - 1;
      const min = target
        ? cancel
          ? 840
          : updated
        : 480 + Math.floor((slot * 565) / count) + pick("arrival" + slot, 25);
      on(min, () => {
        if (target && !cancel) {
          reserved.pending = false;
          request(slot, { p: reserved, booking, cause: changed });
          return;
        }
        const idx = queue.findIndex((x) => x.due <= day && available(x.p));
        const next = idx < 0 ? {} : queue.splice(idx, 1)[0];
        if (target)
          next.cause = note("WAITLIST", "Cancelled slot filled", "14:00 · Standby list", 6, "Reception", "phone", {
            cause: changed,
            category: "contact",
          });
        request(slot, next);
      });
    }
    function emergency(min, slot) {
      let cause;
      on(min - 12, () => {
        cause = note(
          "CALL",
          "Emergency line · En route",
          "Arrival expected around " + clock(min),
          min >= 1152 ? 16 : 6,
          "Client care",
          "phone",
          { category: "contact" },
        );
      });
      on(min, () => request(slot, { cause }, true));
    }
    if (rota.closed || pick("urgent", 100) < (s.mode === "chaos" ? 80 : 37))
      emergency(535 + pick("unscheduled", 470), 66);
    const arrivals = s.mode === "nights" ? 3 : pick("night", 100) < (s.mode === "chaos" ? 75 : 38) ? 1 : 0;
    for (let i = 0; i < arrivals; i++)
      emergency(arrivals === 3 ? 1152 + i * 69 + pick("eta" + i, 9) : 1152 + pick("eta", 132), 70 + i);
  }
  return { start };
}
