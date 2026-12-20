import { iso, workingDay } from "./season.mjs";

export function createAccounts(s) {
  const { api, pick, on, emit, note, init } = s;
  const costs = [2, 12, 16, 9, 5, 10, 4];
  const orders = new Set();
  const drug = (i) => s.extended && [1, 3].includes(i);
  const bins = api.supplies.map((name, i) => {
    const n = [38, 12, 9, 6, 9, 6, 10][i],
      expiry = i === 3 ? 6 : 24 + i * 4;
    const lot = "lot" + i + "a";
    init("sku" + i, { stock: n, ...(s.extended ? { productKind: drug(i) ? "Medicine" : "Supply" } : {}) });
    init(lot, { item: "sku" + i, remaining: n, expires: iso(expiry) });
    return [{ lot, n, expiry }];
  });
  const stock = (i) => bins[i].reduce((sum, b) => sum + b.n, 0);
  init("supplier0", { vendor: "Alpine Vet Supply", leadDays: 2, terms: "Pay on delivery" });
  if (s.extended)
    init("supplier1", { vendor: "Clover Veterinary Pharmacy", leadDays: 2, terms: "Pay on delivery" });
  let taxDue = 0;
  function consume(i) {
    const batch = bins[i].find((b) => b.n > 0 && b.expiry > s.day);
    if (!batch) return { item: null, records: {} };
    batch.n--;
    return { item: batch.lot, records: { [batch.lot]: { remaining: batch.n }, ["sku" + i]: { stock: stock(i) } } };
  }
  function supply() {
    const { day, rota } = s;
    bins.forEach((items, i) => {
      for (const b of items)
        if (b.n && b.expiry <= day) {
          const count = b.n;
          b.n = 0;
          note(
            "EXPIRE",
            api.supplies[i] + " · Expired",
            count + " units discarded · " + b.lot,
            10,
            "Deliveries",
            "alert",
            { records: { [b.lot]: { remaining: 0 }, ["sku" + i]: { stock: stock(i) } } },
          );
        }
      if (rota.closed || orders.has(i) || stock(i) > [34, 8, 3, 3, 8, 2, 10][i]) return;
      orders.add(i);
      const id = "order" + day + "i" + i,
        lot = "lot" + day + "i" + i,
        qty = [78, 16, 9, 6, 16, 6, 24][i];
      const cost = qty * costs[i],
        delayed = rota.blocked === "SUPPLY" || pick("ship" + i, 100) < 22;
      const due = workingDay(day + (delayed ? 4 : 2), true);
      const cause = note(
        "ORDER",
        api.supplies[i] + (drug(i) ? " · Pharmacy order" : " · Order placed"),
        qty + " units · " + (drug(i) ? "CHF " + cost + " · " : "") + (delayed ? "Backorder · " : "") + iso(due),
        10,
        "Deliveries",
        "crate",
        {
          cause: s.decision,
          records: {
            [id]: {
              item: "sku" + i,
              quantity: qty,
              costCHF: cost,
              day: iso(day),
              supplier: drug(i) ? "supplier1" : "supplier0",
              ...(drug(i) ? { unitPriceCHF: costs[i], purchaseKind: "Medicine" } : {}),
              expected: iso(due),
              orderState: delayed ? "Delayed" : "In transit",
            },
          },
        },
      );
      on(
        490 + pick("drop" + i, 146),
        () => {
          orders.delete(i);
          const expiry = due + 28 + pick("expiry" + i, 53);
          items.push({ lot, n: qty, expiry });
          items.sort((a, b) => a.expiry - b.expiry);
          emit(
            "BUY",
            api.supplies[i] + " × " + qty,
            (drug(i) ? "Pharmacy delivery · " : "Delivered · ") + lot + " · CHF " + cost,
            10,
            {
              cause,
              amount: -cost,
              records: {
                [id]: { orderState: "Delivered", lot, ...(drug(i) ? { deliveredOn: iso(due) } : {}) },
                [lot]: {
                  item: "sku" + i,
                  remaining: qty,
                  expires: iso(expiry),
                  ...(drug(i) ? { receivedUnits: qty, receivedOn: iso(due) } : {}),
                },
                ["sku" + i]: { stock: stock(i) },
              },
            },
          );
        },
        due,
      );
    });
  }
  function invoice(v, cause, nights) {
    const { day } = s,
      id = "invoice" + v.i,
      client = v.client,
      customer = s.owners.get(client);
    const consult = v.fee,
      lab = v.lab ? 54 : 0,
      stay = nights * (v.icu ? 210 : 95),
      supplies = v.procedure.includes("unavailable") ? 0 : (costs[v.sku] + (costs[v.extraSupply] ?? 0)) * 2;
    const net = consult + lab + stay + supplies;
    const tax = Math.round(net * 0.08),
      fee = net + tax;
    taxDue += tax;
    const insured = customer.insured === "Covered" && (v.lab || v.surgery || nights > 0);
    const cover = insured ? Math.floor(fee * 0.6) : 0;
    const deferred =
      pick("defer" + v.i, 100) < (s.mode === "crisis" ? 78 : Math.max(8, 100 - customer.reliability));
    const paid = deferred ? 0 : fee - cover;
    let due = fee - paid;
    s.balance += due;
    const details =
      "Consult " + consult + " · Lab " + lab + " · Supplies " + supplies + " · Ward " + stay + " · Tax " + tax;
    const causeId = emit(
      due ? "INVOICE" : "PAY",
      v.name + " · CHF " + fee + (due ? " billed" : " paid"),
      details,
      s.min >= 1140 ? 17 : 7,
      {
        visit: v,
        cause,
        amount: paid,
        records: {
          [id]: {
            client,
            visit: v.id,
            billedCHF: fee,
            balanceCHF: due,
            consultCHF: consult,
            labCHF: lab,
            wardCHF: stay,
            suppliesCHF: supplies,
            taxCHF: tax,
            collection: due ? "Open" : "Paid",
          },
          ...(paid
            ? {
                ["payment" + v.i]: {
                  invoice: id,
                  day: iso(day),
                  method: pick("payment" + v.i, 4) ? "Card" : "Cash",
                  paidCHF: paid,
                },
              }
            : {}),
          ...(insured
            ? { ["claim" + v.i]: { invoice: id, client, claimCHF: cover, claimState: "Submitted" } }
            : {}),
        },
      },
    );
    if (!due) return;
    const thread = "threadBill" + v.i;
    function settle(value, method, cause, claim) {
      due -= value;
      s.balance -= value;
      const records = {
        [id]: { balanceCHF: due, collection: due ? "Part paid" : "Paid" },
        ["payment" + v.i + (claim ? "claim" : "late")]: { day: iso(s.day), method, paidCHF: value, invoice: id },
      };
      if (claim) records["claim" + v.i] = { claimState: "Approved" };
      return emit("PAY", v.name + " · " + method, "CHF " + value + " received · CHF " + due + " due", 7, {
        amount: value,
        visit: v,
        cause,
        records,
      });
    }
    function collect(n, previous) {
      const d = s.day;
      const last = n === 3;
      const reason = last ? "Referred to collections" : n === 1 ? "Payment reminder" : "Final reminder";
      const call = n !== 1 || customer.contactPreference === "Phone",
        missed = call && pick("answer" + v.i, 100) > customer.reliability;
      const trigger = note(
        last ? "COLLECT" : "OVERDUE",
        v.name + " · " + reason,
        (missed ? "No answer" : v.owner) + " · CHF " + due,
        7,
        "Billing",
        call ? "phone" : "mail",
        {
          cause: previous,
          visit: v,
          category: last ? "accounts" : "contact",
          records: {
            [thread]: { subject: "Open invoice", client },
            [id]: { collection: reason },
            [(call ? "call" : "email") + "bill" + v.i + "r" + n]: {
              thread,
              invoice: id,
              client,
              day: iso(d),
              at: api.clock(s.min),
              channel: call ? "Phone" : "Email",
              direction: "Outbound",
              subject: missed ? "No answer" : reason,
            },
          },
        },
      );
      const success =
        !missed && pick("settle" + v.i, 100) < (s.mode === "crisis" ? 17 : customer.reliability - 18);
      if (success) on(824, () => settle(due, "Bank transfer", trigger, false), workingDay(d + 1, true));
      else if (last)
        on(
          925,
          () => {
            s.balance -= due;
            note("WRITEOFF", v.name + " · Bad debt", "CHF " + due + " written off", 7, "Billing", "paper", {
              cause: trigger,
              visit: v,
              category: "accounts",
              records: { [id]: { balanceCHF: 0, collection: "Written off", writtenOffCHF: due } },
            });
            due = 0;
          },
          workingDay(d + 14, true),
        );
      else on(890, () => collect(n + 1, trigger), workingDay(d + 7, true));
    }
    if (insured)
      on(
        705,
        () => {
          const success = pick("approve" + v.i, 100) < 83;
          const action = success
            ? settle(cover, "Insurance", causeId, true)
            : note("DENIED", v.name + " · Claim denied", "Client liable for CHF " + due, 7, "Billing", "alert", {
                cause: causeId,
                visit: v,
                category: "accounts",
                records: { ["claim" + v.i]: { claimState: "Denied" } },
              });
          if (due) on(890, () => collect(1, action), workingDay(s.day + 3, true));
        },
        workingDay(day + 4 + pick("reviewBill" + v.i, 6), true),
      );
    else on(890, () => collect(1, causeId), workingDay(day + 4, true));
  }
  function complain(v, cause) {
    const key = "case" + v.i;
    s.reputation = Math.max(0, s.reputation - 2);
    const opened = note(
      "CLAIM",
      v.owner + " · Waiting complaint",
      v.wait + " min · " + v.name,
      8,
      "Client care",
      "alert",
      {
        cause,
        visit: v,
        category: "contact",
        records: {
          [key]: {
            visit: v.id,
            client: v.client,
            issue: "Waiting time",
            caseState: "Open",
            assignedTo: "vet" + s.rota.lead,
          },
        },
      },
    );
    on(
      680,
      () => {
        const amount = v.wait >= 40 ? 20 : 0;
        s.reputation = Math.min(100, s.reputation + 1);
        note(
          "RESOLVE",
          v.name + (amount ? " · Goodwill payment" : " · Apology accepted"),
          "Case resolved · " + v.owner,
          7,
          "Billing",
          amount ? "coin" : "done",
          {
            cause: opened,
            visit: v,
            amount: -amount,
            category: amount ? "accounts" : "contact",
            records: {
              [key]: {
                caseState: "Resolved",
                resolution: amount ? "Goodwill payment" : "Apology",
                costCHF: amount,
              },
            },
          },
        );
      },
      workingDay(s.day + 1),
    );
  }
  function start() {
    const { day, rota } = s;
    on(460, supply);
    on(1390, () => {
      const overtime = s.minutes.reduce((sum, min, i) => sum + Math.max(0, min - s.team[i].contract), 0);
      const wages = rota.closed
        ? 585
        : 740 + rota.dayTeam.reduce((sum, id) => sum + Math.round(s.team[id].contract * 0.48), 0);
      const surcharge = Math.round(overtime * 1.5);
      note(
        "WAGES",
        "Payroll · CHF " + (wages + surcharge),
        overtime + " min overtime · CHF " + surcharge + " premium",
        17,
        "Billing",
        "coin",
        {
          amount: -wages - surcharge,
          category: "accounts",
          cause: s.decision,
          records: {
            ["payroll" + day]: {
              day: iso(day),
              baseCHF: wages,
              overtimeMinutes: overtime,
              costCHF: wages + surcharge,
            },
          },
        },
      );
      note("BILLS", "Power and laundry", "Utilities and linen", 17, "Billing", "coin", {
        amount: -68,
        category: "accounts",
      });
      if (iso(day).endsWith("-01")) {
        for (const [kind, title, cost] of [
          ["RENT", "Monthly rent", s.mode === "crisis" ? 7200 : 3600],
          ["COVER", "Insurance premium", 570],
          ["TAX", "Prior sales tax", taxDue],
        ])
          note(kind, title, "CHF " + cost, 17, "Billing", "coin", { amount: -cost, category: "accounts" });
        taxDue = 0;
        note("DEPRECIATE", "Equipment depreciation", "CHF 300 · Non-cash expense", 17, "Billing", "paper", {
          category: "accounts",
          records: { ["payroll" + day]: { depreciationCHF: 300 } },
        });
      }
    });
  }
  return { consume, invoice, complain, start };
}
