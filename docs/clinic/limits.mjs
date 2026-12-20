// Fictional operating limits. Generate the SHACL Core graphs from the same
// policy the scheduler uses for admission and resource allocation.
export const capacity = Object.freeze({ beds: 4, icu: 1, vetMinutes: 600, queue: 12 });
const ranges = {
  bed: [1, capacity.beds],
  activeBeds: [0, capacity.beds],
  activeICU: [0, capacity.icu],
  waitingCount: [0, capacity.queue],
  conflicts: [0, 0],
  workMinutes: [0, capacity.vetMinutes],
  stock: [0],
  remaining: [0],
  ageMonths: [0],
  energy: [0, 100],
  morale: [0, 100],
  reputation: [0, 100],
  billedCHF: [0],
  balanceCHF: [0],
  paidCHF: [0],
  waitMinutes: [0],
  durationMinutes: [1],
};
const header = `@prefix c: <urn:clover:> .
@prefix sh: <http://www.w3.org/ns/shacl#> .
@prefix xsd: <http://www.w3.org/2001/XMLSchema#> .
`;
// Keep the shapes, inspector and pre-commit projection in sync. Each definition
// describes the predicates that select records and the fields SHACL checks.
export const rules = [];
export const allowed = {
  specimen: ["Blood", "Urine", "Skin swab", "Ear swab"],
  sampleState: ["Collected", "Processing", "Analyzed"],
  productKind: ["Medicine", "Supply"],
  purchaseKind: ["Medicine"],
  status: ["Scheduled", "Checked in", "In consult", "Treated", "Recovery", "Complete"],
  triage: ["Critical", "Urgent", "Scheduled", "Routine"],
  species: ["Dog", "Cat", "Rabbit"],
  temperament: ["Calm", "Curious", "Nervous"],
  health: [
    "Well",
    "Monitored",
    "Chronic",
    "Recovering",
    "Under review",
    "Referred",
    "Improving",
    "Complication",
    "Deceased",
  ],
  contactPreference: ["Phone", "Email"],
  insured: ["Covered", "Self-pay"],
  bookingState: ["Confirmed", "Rescheduled", "Cancelled", "Attended", "No-show", "Postponed", "Referred"],
  labState: ["Pending", "Reported"],
  finding: ["Within range", "Abnormal"],
  channel: ["Phone", "Email"],
  direction: ["Inbound", "Outbound"],
  claimState: ["Submitted", "Approved", "Denied"],
  method: ["Card", "Cash", "Insurance", "Bank transfer", "TWINT"],
  orderState: ["In transit", "Delayed", "Delivered"],
  period: ["Day", "On call", "Night"],
  unit: ["Ward", "Intensive care"],
  entryMode: ["Paper", "Synced"],
  site: ["Clover", "Riverside"],
};
const one = "sh:minCount 1";
const link = "sh:nodeKind sh:IRI";
const text = "sh:datatype xsd:string ; sh:minLength 1";
const date = 'sh:pattern "^[0-9]{4}-(0[1-9]|1[0-2])-(0[1-9]|[12][0-9]|3[01])$"';
const clock = 'sh:pattern "^([01][0-9]|2[0-3]):[0-5][0-9]$"';
const integer = (min = 0, max) =>
  "sh:datatype xsd:integer ; sh:minInclusive " + min + (max === undefined ? "" : " ; sh:maxInclusive " + max);
const required = (constraint) => one + " ; " + constraint;
const choices = (key) => "sh:in (" + allowed[key].map((v) => JSON.stringify(v)).join(" ") + ")";
const label = (key) => key.replace(/([a-z])([A-Z])/g, "$1 $2").replace(/^./, (c) => c.toUpperCase());
function define(id, title, summary, targets, fields = {}, extra = "", reverse = false) {
  const predicates = targets.split(" ");
  const target = reverse ? "sh:targetObjectsOf" : "sh:targetSubjectsOf";
  const properties = Object.entries(fields).map(
    ([key, constraint]) => "sh:property [ sh:path c:" + key + " ; sh:maxCount 1 ; " + constraint + " ]",
  );
  const source =
    "c:" +
    id +
    " a sh:NodeShape ;\n  " +
    [target + " " + predicates.map((k) => "c:" + k).join(", "), ...properties, extra]
      .filter(Boolean)
      .join(" ;\n  ") +
    " .\n";
  rules.push({
    id,
    title,
    summary,
    targets: predicates,
    fields: [...new Set([...predicates, ...Object.keys(fields)])],
    source,
  });
}
for (const [key, [min, max]] of Object.entries(ranges)) {
  define(
    key + "Shape",
    label(key),
    max === undefined ? "One integer, at least " + min + "." : "One integer from " + min + " to " + max + ".",
    key,
    { [key]: integer(min, max) },
  );
}
define("statusShape", "Visit status", "Use one of the six stages from scheduling to completion.", "status", {
  status: choices("status"),
});
export const transitionShapes = header + rules.map((rule) => rule.source).join("");
const slots = { occupant: "bed", treating: "vet", assisting: "nurse", activeVisit: "room" };
for (const [key, resource] of Object.entries(slots)) {
  define(
    key + "Shape",
    label(resource) + " availability",
    "A " + resource + " can serve only one active visit.",
    key,
    { [key]: link },
  );
  define(
    key + "Unique",
    "One " + resource + " per visit",
    "The same visit cannot occupy two resources of this kind.",
    key,
    {},
    "sh:property [ sh:path [ sh:inversePath c:" + key + " ] ; sh:maxCount 1 ]",
    true,
  );
}
define(
  "InvoiceShape",
  "Invoice balance",
  "A bill needs a visit and an outstanding balance no higher than the total.",
  "billedCHF balanceCHF",
  { billedCHF: one, balanceCHF: required("sh:lessThanOrEquals c:billedCHF"), visit: required(link) },
);
define("VisitShape", "Visit record", "Each visit needs a patient, a vet and a status.", "status triage", {
  status: one,
  patient: required(link),
  vet: required(link),
  time: clock,
  checkedOut: clock,
  entryMode: choices("entryMode"),
  site: choices("site"),
});
define("IntakeShape", "Triage and wait", "Assign a priority and record the wait at intake.", "triage", {
  triage: choices("triage"),
  waitMinutes: one,
  assignedNurse: link,
});
define(
  "PatientShape",
  "Patient identity",
  "A registered animal needs a name, species, breed and responsible client.",
  "species name",
  {
    name: required(text),
    species: required(choices("species")),
    breed: required(text),
    client: required(link),
    temperament: choices("temperament"),
    parent: link,
  },
);
define(
  "LifeShape",
  "Patient history",
  "Death must follow birth or occur on the same day. A death date requires the deceased status.",
  "birthDate deathDate",
  {
    birthDate: required(date + " ; sh:lessThanOrEquals c:deathDate"),
    deathDate: date,
    health: required(choices("health")),
  },
  'sh:or ( [ sh:property [ sh:path c:health ; sh:hasValue "Deceased" ] ; sh:property [ sh:path c:deathDate ; sh:minCount 1 ] ] [ sh:not [ sh:property [ sh:path c:health ; sh:hasValue "Deceased" ] ] ; sh:property [ sh:path c:deathDate ; sh:maxCount 0 ] ] )',
);
define(
  "ClientShape",
  "Client preferences",
  "Reliability is a percentage. Waiting tolerance cannot be negative.",
  "clientName",
  {
    clientName: text,
    reliability: integer(0, 100),
    patience: integer(),
    insured: choices("insured"),
    contactPreference: choices("contactPreference"),
  },
);
define(
  "BookingShape",
  "Booking and attendance",
  "An appointment needs a patient and day. An attended booking must identify the resulting visit.",
  "bookingState",
  {
    patient: required(link),
    day: required(text),
    time: clock,
    bookingState: choices("bookingState"),
    visit: link,
  },
  'sh:or ( [ sh:not [ sh:property [ sh:path c:bookingState ; sh:hasValue "Attended" ] ] ] [ sh:property [ sh:path c:visit ; sh:minCount 1 ] ] )',
);
define(
  "LabShape",
  "Laboratory report",
  "Pending tests have no finding. Reported tests need a finding, a patient and a visit.",
  "labState finding",
  {
    test: required(text),
    patient: required(link),
    visit: required(link),
    labState: required(choices("labState")),
    finding: choices("finding"),
  },
  'sh:or ( [ sh:property [ sh:path c:labState ; sh:hasValue "Pending" ] ; sh:property [ sh:path c:finding ; sh:maxCount 0 ] ] [ sh:property [ sh:path c:labState ; sh:hasValue "Reported" ] ; sh:property [ sh:path c:finding ; sh:minCount 1 ] ] )',
);
define(
  "StayShape",
  "Hospital stay",
  "A stay needs a bed, room, visit and patient. Discharge cannot precede admission.",
  "admitted discharged",
  {
    admitted: required(date + " ; sh:lessThanOrEquals c:discharged"),
    discharged: date,
    patient: required(link),
    visit: required(link),
    bed: one,
    room: required(link),
    condition: required(text),
  },
);
define("UnitShape", "Bed type", "Each ward or intensive care bed needs a number.", "unit", {
  bed: one,
  unit: choices("unit"),
});
define(
  "CapacityShape",
  "Intensive care occupancy",
  "ICU patients are included in total occupied beds.",
  "activeICU",
  { activeBeds: one, activeICU: "sh:lessThanOrEquals c:activeBeds" },
);
define("ShiftShape", "Shift coverage", "Each shift needs a date, a period and one lead vet.", "period", {
  period: choices("period"),
  day: required(text),
  lead: required(link),
});
define("ContractShape", "Contract hours", "Contracted shift minutes must fit within a day.", "contractMinutes", {
  contractMinutes: integer(1, 1440),
});
define(
  "PayrollShape",
  "Payroll",
  "Base pay cannot exceed total cost. Overtime and depreciation cannot be negative.",
  "baseCHF overtimeMinutes",
  {
    baseCHF: required(integer() + " ; sh:lessThanOrEquals c:costCHF"),
    overtimeMinutes: required(integer()),
    costCHF: required(integer()),
    depreciationCHF: integer(),
    day: required(text),
  },
);
define(
  "MessageShape",
  "Calls and email",
  "Messages need a channel, direction, subject, date and local time.",
  "channel direction",
  {
    channel: required(choices("channel")),
    direction: required(choices("direction")),
    subject: required(text),
    day: required(text),
    at: required(clock),
    thread: link,
  },
);
define(
  "LotShape",
  "Inventory lot",
  "Each lot identifies its product, remaining stock and expiry date.",
  "expires remaining",
  { expires: required(date), remaining: one, item: required(link) },
);
define(
  "OrderShape",
  "Purchase order",
  "Purchase at least one unit and record the price, product and order date.",
  "quantity orderState",
  {
    quantity: required(integer(1)),
    costCHF: required(integer()),
    item: required(link),
    day: required(text + " ; sh:lessThanOrEquals c:expected"),
    expected: date,
    orderState: choices("orderState"),
    lot: link,
    supplier: link,
  },
  'sh:or ( [ sh:not [ sh:property [ sh:path c:orderState ; sh:hasValue "Delivered" ] ] ] [ sh:property [ sh:path c:lot ; sh:minCount 1 ] ] )',
);
define(
  "SupplierShape",
  "Delivery terms",
  "Supplier lead times cannot be negative. Name and terms are required.",
  "leadDays",
  { leadDays: integer(), vendor: required(text), terms: required(text) },
);
const charges = ["consultCHF", "labCHF", "wardCHF", "suppliesCHF", "taxCHF"];
define(
  "ChargesShape",
  "Itemized bill",
  "Include all five charges. Each must be nonnegative and no higher than the invoice total.",
  charges.join(" "),
  {
    billedCHF: one,
    ...Object.fromEntries(charges.map((k) => [k, required(integer() + " ; sh:lessThanOrEquals c:billedCHF")])),
  },
);
define(
  "WriteOffShape",
  "Bad debt",
  "A write-off must be positive, fit the invoice and leave no balance.",
  "writtenOffCHF",
  {
    writtenOffCHF: integer(1) + " ; sh:lessThanOrEquals c:billedCHF",
    billedCHF: one,
    balanceCHF: "sh:hasValue 0",
  },
);
define("PaymentShape", "Payment receipt", "Record a positive payment, its date, method and invoice.", "paidCHF", {
  paidCHF: integer(1),
  day: required(text),
  invoice: required(link),
  method: required(choices("method")),
});
define(
  "ClaimShape",
  "Insurance claim",
  "A claim needs a positive amount, a client, an invoice and a valid review state.",
  "claimCHF claimState",
  {
    claimCHF: required(integer(1)),
    client: required(link),
    invoice: required(link),
    claimState: required(choices("claimState")),
  },
);
define("RefundShape", "Refund", "Return a positive amount against a specific invoice.", "refundCHF", {
  refundCHF: integer(1),
  invoice: required(link),
});
define(
  "SampleShape",
  "Specimen collection",
  "Every sample needs a barcode, specimen type, collector, patient, visit and collection time.",
  "barcode specimen sampleState collectedAt",
  {
    barcode: required('sh:pattern "^CV-[0-9]{5,}$"'),
    specimen: required(choices("specimen")),
    sampleState: required(choices("sampleState")),
    visit: required(link),
    patient: required(link),
    collectedBy: required(link),
    day: required(date),
    collectedAt: required(clock + " ; sh:lessThanOrEquals c:receivedAt"),
  },
);
define(
  "ChainShape",
  "Sample timeline",
  "Lab receipt must precede analysis. Only analyzed samples have a completion time.",
  "sampleState receivedAt analyzedAt",
  {
    sampleState: required(choices("sampleState")),
    receivedAt: clock + " ; sh:lessThanOrEquals c:analyzedAt",
    analyzedAt: clock,
  },
  `sh:or (
 [ sh:property [ sh:path c:sampleState ; sh:hasValue "Collected" ] ; sh:property [ sh:path c:receivedAt ; sh:maxCount 0 ] ; sh:property [ sh:path c:analyzedAt ; sh:maxCount 0 ] ]
 [ sh:property [ sh:path c:sampleState ; sh:hasValue "Processing" ] ; sh:property [ sh:path c:receivedAt ; sh:minCount 1 ] ; sh:property [ sh:path c:analyzedAt ; sh:maxCount 0 ] ]
 [ sh:property [ sh:path c:sampleState ; sh:hasValue "Analyzed" ] ; sh:property [ sh:path c:receivedAt ; sh:minCount 1 ] ; sh:property [ sh:path c:analyzedAt ; sh:minCount 1 ] ] )`,
);
define("SampleRequestShape", "Sample request", "Link a specimen to one test and its request status.", "sample", {
  sample: link,
  test: required(text),
  labState: one,
});
define(
  "ProductShape",
  "Pharmacy catalog",
  "Distinguish medicines from supplies and track units in stock.",
  "productKind",
  { productKind: choices("productKind"), product: required(text), stock: one },
);
define(
  "PharmacyShape",
  "Medicine purchase",
  "Medicine orders need a supplier, expected date and positive unit price. A delivery must include its lot and receipt date.",
  "purchaseKind unitPriceCHF deliveredOn",
  {
    purchaseKind: required(choices("purchaseKind")),
    supplier: required(link),
    orderState: one,
    expected: required(date),
    day: required(date + " ; sh:lessThanOrEquals c:deliveredOn"),
    unitPriceCHF: required(integer(1) + " ; sh:lessThanOrEquals c:costCHF"),
    deliveredOn: date,
    lot: link,
  },
  'sh:or ( [ sh:property [ sh:path c:orderState ; sh:hasValue "Delivered" ] ; sh:property [ sh:path c:deliveredOn ; sh:minCount 1 ] ; sh:property [ sh:path c:lot ; sh:minCount 1 ] ] [ sh:not [ sh:property [ sh:path c:orderState ; sh:hasValue "Delivered" ] ] ; sh:property [ sh:path c:deliveredOn ; sh:maxCount 0 ] ; sh:property [ sh:path c:lot ; sh:maxCount 0 ] ] )',
);
define(
  "MedicineLotShape",
  "Drug batch receipt",
  "A batch must arrive before expiry. Remaining stock cannot exceed the received quantity.",
  "receivedUnits receivedOn",
  {
    receivedUnits: required(integer(1)),
    receivedOn: required(date + " ; sh:lessThan c:expires"),
    remaining: required("sh:lessThanOrEquals c:receivedUnits"),
    expires: required(date),
  },
);
define(
  "DispenseShape",
  "Medicine issue",
  "A dispensed lot must identify the medicine and the visit’s patient.",
  "medicineLot",
  { medicineLot: link, medicine: required(link), patient: required(link) },
);
// Multi-hop checks follow the actual specimen or stock lot, including when it
// was created in an earlier event or arrived with the opening stock.
const paths = new Map();
function linked(id, title, summary, via, pairs) {
  paths.set("<urn:clover:" + via + ">", new Set(Object.keys(pairs).map((k) => "<urn:clover:" + k + ">")));
  const fields = Object.fromEntries(Object.values(pairs).map((key) => [key, required(link)]));
  const constraints = Object.entries(pairs)
    .map(([key, match]) => "sh:property [ sh:path ( c:" + via + " c:" + key + " ) ; sh:equals c:" + match + " ]")
    .join(" ;\n  ");
  define(id, title, summary, via, { [via]: link, ...fields }, constraints);
}
linked(
  "SpecimenMatchShape",
  "Specimen identity",
  "The patient and visit on the lab request must match the specimen.",
  "sample",
  { patient: "patient", visit: "visit" },
);
linked("StockMatchShape", "Stock traceability", "The lot must hold the product ordered or used.", "lot", {
  item: "item",
});
linked(
  "DrugMatchShape",
  "Medicine traceability",
  "The medicine issued to a patient must match the product in its lot.",
  "medicineLot",
  { item: "medicine" },
);
const beds = Array.from({ length: capacity.beds }, (_, i) => "bed" + (i + 1));
define(
  "WardShape",
  "Registered beds",
  "Only registered beds may have occupants.",
  "occupant",
  {},
  "sh:in (" + beds.map((id) => "c:" + id).join(" ") + ")",
);
export const shapes = header + rules.map((rule) => rule.source).join("");
// Playback scopes IDs by event. Match registered beds with that suffix.
const checks = shapes.replace(
  rules.find((rule) => rule.id === "WardShape").source,
  `c:WardShape a sh:NodeShape ; sh:targetSubjectsOf c:occupant ;
 sh:pattern "^urn:clover:(${beds.join("|")})-at-[0-9]+$" .\n`,
);
const iri = (key) => "<urn:clover:" + key + ">";
const guarded = new Set(rules.flatMap((r) => r.fields).map(iri));
const assignments = new Set(Object.keys(slots).map(iri));

// Reconstruct the small part of the RDF state needed for cross-event rules.
// Stable IDs within an instant expose double bookings in either direction.
// Distinct IDs across instants allow a bed to be used again after discharge.
export function createValidator() {
  const records = new Map(),
    active = new Map();
  let first,
    cursor = 0;
  function apply(event, i, rows) {
    const changed = new Set();
    let moved = false;
    function update(q, remove) {
      const [s, p] = q;
      if (!guarded.has(p)) return;
      const key = q.join(" ");
      if (assignments.has(p)) {
        moved = true;
        if (remove) active.delete(key);
        else active.set(key, q);
      } else {
        changed.add(s);
        if (!records.has(s)) records.set(s, new Map());
        const facts = records.get(s);
        if (remove) facts.delete(key);
        else facts.set(key, q);
      }
    }
    for (const q of event.deleted) update(q, true);
    for (const q of event.added) update(q, false);
    if (!rows) return;
    const at = (id) => id.slice(0, -1) + "-at-" + i + ">";
    for (const id of changed) {
      for (const [s, p, o] of records.get(id).values()) {
        const follow = paths.get(p);
        if (follow && o.startsWith("<")) {
          rows.push(at(s) + " " + p + " " + at(o) + " .");
          if (!changed.has(o)) {
            for (const [, path, value] of records.get(o)?.values() ?? [])
              if (follow.has(path)) rows.push(at(o) + " " + path + " " + value + " .");
          }
        } else rows.push(at(s) + " " + p + " " + o + " .");
      }
    }
    if (moved)
      for (const [s, p, o] of active.values())
        rows.push(at(s) + " " + p + " " + (o.startsWith("<") ? at(o) : o) + " .");
  }
  return async function validateWindow(engine, events, start, end, seed = []) {
    if (first !== events[0] || start < cursor) {
      first = events[0];
      cursor = 0;
      records.clear();
      active.clear();
      apply({ deleted: [], added: seed }, -1);
    }
    while (cursor < start) {
      apply(events[cursor], cursor);
      cursor++;
    }
    const rows = [];
    while (cursor < end) {
      apply(events[cursor], cursor, rows);
      cursor++;
    }
    if (!rows.length) return;
    const graph = await engine.open(await engine.build(rows.join("\n") + "\n", "nt"));
    const report = graph.shacl(checks);
    if (!report.conforms) throw new Error("SHACL stopped the update · " + JSON.stringify(report.results[0]));
  };
}
