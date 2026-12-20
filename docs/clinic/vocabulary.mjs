import { rules, allowed } from "./limits.mjs";
import { ns } from "./data.mjs";

// A catalog of the simulator's record shapes, independent of which events
// have happened so far. The source graphs don't assert rdf:type.
export const catalog = new Map();
function record(id, title, description, literals, relations = {}, references = []) {
  const fields = literals.split(" ").map((key) => ({ key, targets: [] }));
  for (const [key, range] of Object.entries(relations)) fields.push({ key, targets: range.split(" ") });
  catalog.set(id, { id, title, description, fields, references });
}

record(
  "visit",
  "Visit",
  "A patient’s appointment, from scheduling or emergency arrival through treatment and checkout. Follow the incoming links to see billing and follow-up care.",
  "day time reason status weightKg procedure checkedOut entryMode delayMinutes site",
  { patient: "pet", vet: "vet", room: "room", item: "sku", medicine: "sku" },
  ["schema:Event", "schema:MedicalProcedure"],
);
record(
  "pet",
  "Patient",
  "An animal’s persistent record. Repeat visits, calls and hospital stays refer to this same patient.",
  "name species breed temperament ageMonths allergy health",
  { client: "client" },
  ["schema:name"],
);
record(
  "booking",
  "Booking",
  "An appointment request that can move to a new time or be cancelled. When the patient arrives, the booking links to the visit.",
  "day time bookingState",
  { patient: "pet", visit: "visit" },
  ["schema:Reservation"],
);
record(
  "recovery",
  "Inpatient stay",
  "A patient’s recovery record after treatment. Longer stays include a bed assignment and admission and discharge dates.",
  "condition bed admitted discharged",
  { visit: "visit", patient: "pet", room: "room", assignedTo: "support" },
  ["schema:Event"],
);
record(
  "round",
  "Ward round",
  "A dated check on the ward or an individual inpatient. The team can record a report or the animal’s condition.",
  "day report condition",
  { vet: "vet", room: "room", patient: "pet", visit: "visit", assignedTo: "vet" },
  ["schema:Action"],
);
record(
  "room",
  "Room",
  "A location in the clinic where staff examine, treat or monitor patients.",
  "roomName",
  {},
  ["schema:Room"],
);
record(
  "client",
  "Client",
  "The person responsible for a patient. A client can receive messages, pay bills and raise a complaint.",
  "clientName",
  {},
  ["schema:Person", "vcard:Individual"],
);
record(
  "call",
  "Call",
  "A phone conversation with a client. Booking changes and payment reminders can point back to the relevant record.",
  "channel direction subject day at",
  { client: "client", patient: "pet", assignedTo: "support vet", invoice: "invoice", booking: "booking" },
  ["schema:CommunicateAction", "vcard:hasTelephone"],
);
record(
  "email",
  "Email",
  "An incoming or outgoing message about patient care, a complaint or an invoice.",
  "channel direction subject day at",
  { client: "client", patient: "pet", assignedTo: "support", invoice: "invoice" },
  ["schema:EmailMessage"],
);
record(
  "case",
  "Complaint",
  "A client’s concern about a visit, with its current state and any recorded resolution.",
  "issue caseState resolution",
  { client: "client", visit: "visit", assignedTo: "vet" },
  ["schema:Action"],
);
record(
  "invoice",
  "Invoice",
  "The bill for a visit. Its balance changes as payments arrive, even when the payment is recorded in a later week.",
  "billedCHF balanceCHF collection",
  { visit: "visit", client: "client" },
  ["schema:Invoice"],
);
record(
  "payment",
  "Payment",
  "A successful transfer against an invoice. The day records when money arrived and can differ from the visit date.",
  "day method paidCHF",
  { invoice: "invoice" },
  ["schema:PayAction"],
);
record(
  "attempt",
  "Card attempt",
  "An attempted card charge and its result. A failed attempt leaves the invoice outstanding.",
  "result attemptCHF",
  { client: "client", visit: "visit" },
  ["schema:PayAction"],
);
record(
  "refund",
  "Refund",
  "Money returned to a client against a previous invoice.",
  "refundCHF",
  { invoice: "invoice" },
  ["schema:Invoice"],
);
record(
  "sku",
  "Supply",
  "A stock item such as medication or clinical supplies. Orders replenish its quantity and treatments consume it.",
  "product stock",
  {},
  ["schema:Product"],
);
record(
  "order",
  "Order",
  "A purchase of supplies for the clinic, including the quantity received and total cost.",
  "vendor quantity costCHF day",
  { item: "sku" },
  ["schema:Order"],
);
record(
  "vet",
  "Vet",
  "A veterinarian who treats patients, leads shifts and checks the ward. Calendar runs also track skill, energy and morale.",
  "vetName skill energy morale",
  {},
  ["schema:Person", "vcard:Individual"],
);
record(
  "support",
  "Staff",
  "A member of the support team who can handle calls, look after patients and carry out operational tasks.",
  "staffName role",
  {},
  ["schema:Person", "org:Role", "vcard:Individual"],
);
record(
  "shift",
  "Shift",
  "A period of duty with a lead veterinarian. Previous shifts remain available after handover.",
  "day period",
  { lead: "vet" },
  ["schema:Event"],
);
record(
  "hr",
  "Staff case",
  "A personnel matter such as training, sick leave or a dismissal dispute. Activities and outcomes record how the case progresses.",
  "workState summary day at outcome",
  { employee: "support", work: "work" },
  ["schema:Action"],
);
record(
  "work",
  "Work item",
  "The current state of a recurring operational task or staff matter. Dated records preserve individual actions.",
  "workState",
  {},
  ["schema:Action"],
);
record(
  "task",
  "Activity",
  "One action on a work item or staff case, with a time, responsible worker and outcome.",
  "topic summary day at area outcome temperatureC costCHF",
  { work: "work hr", assignedTo: "support", patient: "pet", client: "client", employee: "support" },
  ["schema:Action"],
);
record(
  "incident",
  "Incident",
  "An equipment failure or interruption, from the initial report to repair. It can affect the way a visit is recorded.",
  "equipment opened incidentState downtimeMinutes",
  { assignedTo: "support", visit: "visit" },
  ["schema:Event"],
);
record(
  "clinic",
  "Clinic",
  "The simulation’s shared state, including the current shift and replay position. Calendar runs also track cash and reputation.",
  "sequence shift run cashCHF reputation",
  { onDuty: "vet" },
  ["schema:VeterinaryCare", "org:Organization"],
);
record(
  "calendar",
  "Service calendar",
  "A Sunday or holiday that changes opening hours. It describes the available service and the next routine opening.",
  "day service observance nextOpen",
  {},
  ["schema:OpeningHoursSpecification"],
);
record(
  "decision",
  "Decision",
  "A management issue and the response chosen by the simulator or operator, with its cost and case status.",
  "issue day caseState choice action costCHF",
  {},
  ["schema:ChooseAction"],
);
record(
  "audit",
  "Audit entry",
  "A timestamped account of one calendar event. It preserves the actor, reason and cash movement when a record later changes.",
  "actor at day topic summary reason changeCHF",
  { patient: "pet" },
  ["schema:Action"],
);

record(
  "bed",
  "Hospital bed",
  "One numbered space. Bed 1 can provide intensive care. A current occupant links to a single visit.",
  "bed unit",
  { occupant: "visit" },
  ["schema:BedDetails"],
);
record(
  "lot",
  "Stock batch",
  "Items from one delivery, used in expiry order and removed when expired.",
  "remaining expires",
  { item: "sku" },
  ["schema:Product"],
);
record(
  "supplier",
  "Supplier",
  "Supply contract for replenishment and delivery terms.",
  "vendor leadDays terms",
  {},
  ["schema:Organization"],
);
record(
  "lab",
  "Lab request",
  "A specimen and its report, linked to the visit that ordered it.",
  "test labState finding",
  { visit: "visit", patient: "pet" },
  ["schema:MedicalTest"],
);
record(
  "claim",
  "Insurance claim",
  "The share requested from an insurer. A declined claim returns to client collection.",
  "claimCHF claimState",
  { client: "client", invoice: "invoice" },
  ["schema:Invoice"],
);
record(
  "thread",
  "Conversation",
  "Related calls and messages about the same booking, patient or account.",
  "subject",
  { client: "client" },
  ["schema:Conversation"],
);
record(
  "payroll",
  "Daily costs",
  "Daily payroll and non-cash expenses posted at month-end.",
  "day baseCHF overtimeMinutes costCHF depreciationCHF",
  {},
  ["schema:MonetaryAmount"],
);
record(
  "sample",
  "Lab sample",
  "A barcoded specimen collected by a nurse and tracked through receipt and analysis. The lab request links the result back to this sample.",
  "barcode specimen day collectedAt receivedAt analyzedAt sampleState",
  { visit: "visit", patient: "pet", collectedBy: "support" },
  ["schema:MedicalTest"],
);
function extend(id, literals, targets = {}) {
  const fields = catalog.get(id).fields;
  for (const key of literals.split(" ").filter(Boolean)) fields.push({ key, targets: [] });
  for (const [key, to] of Object.entries(targets)) fields.push({ key, targets: [to] });
}
extend("lab", "", { sample: "sample" });
extend("visit", "", { medicineLot: "lot" });
extend("sku", "productKind");
extend("order", "purchaseKind unitPriceCHF deliveredOn");
extend("lot", "receivedUnits receivedOn");
extend("clinic", "activeBeds activeICU waitingCount conflicts");
extend("vet", "style contractMinutes workMinutes", { treating: "visit" });
extend("support", "style contractMinutes", { assisting: "visit" });
extend("room", "", { activeVisit: "visit" });
extend("pet", "birthDate deathDate", { parent: "pet" });
extend("client", "patience insured contactPreference reliability");
extend("audit", "", { causedBy: "audit" });
extend("order", "expected orderState", { lot: "lot", supplier: "supplier" });
extend("visit", "triage waitMinutes diagnosis durationMinutes", { assignedNurse: "support", lot: "lot" });
extend("invoice", "consultCHF labCHF suppliesCHF wardCHF taxCHF writtenOffCHF");
extend("case", "costCHF");
for (const id of ["email", "call"]) extend(id, "", { thread: "thread" });
export const descriptions = {
  sample: "The physical specimen used for this test.",
  specimen: "The type of specimen collected for analysis.",
  collectedBy: "The nurse who collected and labeled the sample.",
  barcode: "The unique sample identifier used at collection and in the lab.",
  collectedAt: "Local time when the nurse collected the specimen.",
  receivedAt: "Local time when the laboratory accepted the sample.",
  analyzedAt: "Local time when the lab completed its analysis.",
  sampleState: "Progress from collection through processing to analysis.",
  medicineLot: "The exact stock batch used for the medicine issued during this visit.",
  productKind: "Distinguishes medicines from other clinical supplies.",
  purchaseKind: "Marks a pharmacy order for medicines.",
  unitPriceCHF: "Supplier price for one unit in Swiss francs.",
  deliveredOn: "The date the pharmacy order arrived and was paid.",
  receivedUnits: "Original number of units received into this drug lot.",
  receivedOn: "Date this medicine batch entered stock.",
  activeBeds: "Occupied ward beds at this point in the run.",
  activeICU: "Number of intensive care admissions still in the ward.",
  waitingCount: "Patients in the triage queue.",
  conflicts: "Simultaneous double bookings of staff, beds or rooms.",
  style: "Work style used when allocating time or duties.",
  contractMinutes: "Regular paid minutes on a scheduled shift.",
  workMinutes: "Clinical work and turnover time assigned so far today, in minutes.",
  unit: "Ward capability of the bed.",
  birthDate: "Date of birth used to advance age.",
  deathDate: "Date the patient died.",
  parent: "The registered parent of this newborn.",
  patience: "Wait in minutes before the client raises a complaint.",
  insured: "Whether the household has insurance.",
  contactPreference: "Preferred channel for communication.",
  reliability: "Index of the likelihood of answering calls, attending and paying.",
  remaining: "Unused units in this batch.",
  expires: "First date on which this batch cannot be used.",
  leadDays: "Contracted delivery delay in days.",
  terms: "When the supplier is paid.",
  causedBy: "Earlier event that led to this action.",
  supplier: "The supplier responsible for fulfillment.",
  expected: "Expected delivery date.",
  orderState: "Current shipping stage.",
  thread: "Communication history this message belongs to.",
  triage: "Priority assigned at intake.",
  waitMinutes: "Minutes from arrival until care team assignment.",
  assignedNurse: "Nurse assigned to this encounter.",
  activeVisit: "Visit occupying the room now.",
  treating: "Patient encounter currently assigned to a vet.",
  assisting: "Appointment the nurse is assisting with.",
  diagnosis: "Fictional assessment for this episode.",
  lot: "Batch received or used.",
  durationMinutes: "Clinical time taken in minutes.",
  consultCHF: "Consultation or procedure fee in CHF.",
  labCHF: "Laboratory charges in CHF.",
  suppliesCHF: "Materials billed in CHF.",
  wardCHF: "Hospital bed charges in CHF.",
  taxCHF: "Illustrative tax component in CHF.",
  writtenOffCHF: "Uncollectible balance posted as a loss.",
  test: "Laboratory panel ordered.",
  labState: "Progress of the laboratory request.",
  finding: "Reported screening result.",
  occupant: "Current visit occupying a bed.",
  baseCHF: "Regular shift pay before overtime.",
  overtimeMinutes: "Total minutes worked above individual shift contracts.",
  claimCHF: "Amount submitted for reimbursement.",
  claimState: "Insurer response.",
  depreciationCHF: "Non-cash wear on equipment in CHF.",

  name: "The patient’s given name.",
  species: "The animal’s species.",
  breed: "Breed recorded on the patient profile.",
  client: "The client responsible for this patient, conversation or transaction.",
  temperament: "The animal’s usual behavior during handling.",
  ageMonths: "The patient’s recorded age in months.",
  allergy: "Whether the patient file contains an allergy alert.",
  health: "The patient’s latest recorded health state.",
  clientName: "The client’s full name.",
  patient: "The animal this record concerns.",
  day: "The weekday in a classic week or calendar date in a longer run.",
  time: "Scheduled appointment time in local clinic time.",
  reason: "The purpose of a visit or the reason an action was taken.",
  vet: "The veterinarian responsible for the visit or round.",
  status: "Current step in the visit, from scheduling through completion.",
  weightKg: "Patient weight recorded in kilograms.",
  room: "Where the care or ward check takes place.",
  procedure: "Treatment performed during the visit.",
  item: "The supply used in treatment or replenished by an order.",
  checkedOut: "Local time the patient checked out.",
  entryMode: "How the visit was recorded during an outage or after synchronization.",
  medicine: "The stock item used as medication.",
  delayMinutes: "Change to the planned appointment time in minutes.",
  site: "Clinic branch providing the service.",
  staffName: "The support worker’s name.",
  role: "The worker’s responsibility within the team.",
  vetName: "The veterinarian’s display name.",
  energy: "Current energy level in the simulation.",
  morale: "Current staff morale score.",
  skill: "Veterinary specialty or area of practice.",
  roomName: "The name used for this location on the clinic floor.",
  product: "The stock item’s display name.",
  stock: "Units currently in stock.",
  sequence: "Number of committed simulation events, stored as text for replay.",
  onDuty: "The veterinarian currently leading the shift.",
  shift: "The clinic’s current duty period.",
  run: "Duration, mode, seed and simulation version used to generate this run.",
  cashCHF: "Cash available to the clinic in Swiss francs.",
  reputation: "The clinic’s current reputation score.",
  workState: "Latest stage or outcome of a work item or personnel matter.",
  topic: "Event category used in the simulation log.",
  summary: "Short description of the action taken.",
  work: "The operational or personnel record updated by this action.",
  at: "Local time the event took place.",
  area: "Clinic area where the activity happened.",
  assignedTo: "Team member responsible for follow-up.",
  outcome: "Result recorded at the time of the action.",
  temperatureC: "Measured temperature in degrees Celsius.",
  visit: "The appointment associated with this record.",
  result: "Outcome of the card transaction.",
  attemptCHF: "Amount the client tried to pay in Swiss francs.",
  billedCHF: "Original amount billed in Swiss francs.",
  balanceCHF: "Amount still outstanding in Swiss francs.",
  collection: "Current progress in collecting an overdue balance.",
  channel: "Communication medium used to reach the client.",
  direction: "Whether the contact was incoming or outgoing.",
  subject: "Subject of the conversation or message.",
  equipment: "Equipment affected by the incident.",
  opened: "When the interruption was first reported.",
  incidentState: "Current state of the interruption or repair.",
  downtimeMinutes: "Duration of the interruption in minutes.",
  employee: "Staff member affected by the case.",
  invoice: "The bill associated with a payment, refund or message.",
  method: "How a payment was received.",
  paidCHF: "Amount received in Swiss francs.",
  issue: "Problem raised by a client or by clinic operations.",
  caseState: "Current stage of the complaint or management decision.",
  resolution: "How the team resolved the complaint.",
  vendor: "Supplier fulfilling the order.",
  quantity: "Number of units ordered.",
  costCHF: "Cost of the action or purchase in Swiss francs.",
  lead: "Veterinarian leading this duty period.",
  period: "Duty period recorded at handover.",
  report: "Notes from a ward check.",
  condition: "The patient’s recovery state.",
  bed: "Assigned inpatient bed number.",
  admitted: "Date of admission to the ward.",
  discharged: "Date the patient left the ward.",
  booking: "The appointment request discussed in this contact.",
  refundCHF: "Amount returned to the client in Swiss francs.",
  actor: "Display name of the person who performed the action.",
  changeCHF: "Signed change in the clinic’s cash balance in Swiss francs.",
  choice: "Zero-based index of the selected response.",
  action: "Description of the chosen response.",
  bookingState: "Current status of the appointment request.",
  service: "Level of care available on the closure date.",
  observance: "Sunday or holiday affecting service.",
  nextOpen: "Next date for routine appointments.",
};
const integers = new Set(
  "receivedUnits unitPriceCHF activeBeds activeICU waitingCount conflicts contractMinutes workMinutes patience reliability remaining leadDays waitMinutes durationMinutes consultCHF labCHF wardCHF suppliesCHF taxCHF writtenOffCHF baseCHF overtimeMinutes claimCHF depreciationCHF ageMonths delayMinutes energy morale stock cashCHF reputation temperatureC attemptCHF billedCHF balanceCHF paidCHF quantity costCHF downtimeMinutes bed refundCHF changeCHF choice".split(
    " ",
  ),
);
export const enumerated = new Set(
  "specimen sampleState productKind purchaseKind triage unit insured labState finding diagnosis claimState orderState style species status method shift day direction channel role incidentState caseState bookingState service reason procedure condition area workState topic collection entryMode period temperament allergy health skill result site".split(
    " ",
  ),
);
for (const key of Object.keys(allowed)) enumerated.add(key);
export function rulesFor(id) {
  const keys = new Set(catalog.get(id).fields.map((f) => f.key));
  return rules.filter((r) => r.targets.some((t) => keys.has(t)));
}
export const local = (term) => term.slice(ns.length + 1, -1);
const recordPrefixes = [...catalog.keys()];
export function family(term) {
  const id = local(term);
  return recordPrefixes.find((prefix) => id.startsWith(prefix));
}
export const datatype = (field) => (field.targets.length ? "IRI" : integers.has(field.key) ? "integer" : "string");
export const links = [...catalog.values()].flatMap(({ id: from, fields }) =>
  fields.flatMap(({ key, targets }) => targets.map((to) => ({ from, key, to }))),
);

// Separate class IRIs from the simulator's record identifiers and predicates.
// domainIncludes and rangeIncludes let a property apply to alternative types.
export const prefixes = {
  c: ns,
  type: ns + "type:",
  rdf: "http://www.w3.org/1999/02/22-rdf-syntax-ns#",
  rdfs: "http://www.w3.org/2000/01/rdf-schema#",
  xsd: "http://www.w3.org/2001/XMLSchema#",
  schema: "https://schema.org/",
  vcard: "https://www.w3.org/2006/vcard/ns#",
  org: "https://www.w3.org/ns/org#",
};
export function turtle() {
  const rows = Object.entries(prefixes).map(([name, uri]) => "@prefix " + name + ": <" + uri + "> .");
  const properties = new Map();
  for (const { id, title, description, fields, references } of catalog.values()) {
    rows.push(
      "",
      "type:" + id + " a rdfs:Class",
      "  ; rdfs:label " + JSON.stringify(title) + "@en",
      "  ; rdfs:comment " + JSON.stringify(description) + "@en",
      "  ; rdfs:seeAlso " + [...references, ...rulesFor(id).map((r) => "c:" + r.id)].join(", ") + " .",
    );
    for (const field of fields) {
      const { key, targets } = field;
      if (!properties.has(key)) properties.set(key, { domains: [], ranges: new Set() });
      const { domains, ranges } = properties.get(key);
      domains.push("type:" + id);
      if (targets.length) for (const target of targets) ranges.add("type:" + target);
      else ranges.add("xsd:" + datatype(field));
    }
  }
  for (const [key, { domains, ranges }] of properties) {
    rows.push(
      "",
      "c:" + key + " a rdf:Property",
      "  ; rdfs:label " + JSON.stringify(key) + "@en",
      "  ; rdfs:comment " + JSON.stringify(descriptions[key]) + "@en",
      "  ; schema:domainIncludes " + domains.join(", "),
      "  ; schema:rangeIncludes " + [...ranges].join(", ") + " .",
    );
  }
  return rows.join("\n") + "\n";
}
