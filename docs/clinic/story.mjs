import { events, seedQuads, iri, visits, simulation, version, staff, support } from "./data.mjs";
import { crew, roomName } from "./pixels.mjs";
import { dateLabel } from "./season.mjs";
import { staffName } from "./recency.mjs";
import { stream } from "./streams.mjs";

// This is the history of actions and their participants, including expired
// bookings. The separate database view describes the current RDF statements.
export const storyGroups = [
  { id: "people", title: "People", color: "#67d3ed", parts: ["Vets", "Team", "Owners"] },
  { id: "patient", title: "Patients", color: "#54dfba", parts: ["Dogs", "Cats", "Rabbits"] },
  { id: "places", title: "Clinic", color: "#c19dff", parts: ["Care", "Ward", "Front desk", "Back office"] },
  {
    id: "clinical",
    title: "Care events",
    color: "#65adff",
    parts: ["Intake", "Exams", "Treatments", "Surgery", "Stays", "Discharges"],
  },
  {
    id: "work",
    title: "Operations",
    color: "#f39ac7",
    parts: ["Calls", "Staff", "Decisions", "Payments", "Supplies", "Incidents"],
  },
  { id: "time", title: "Run history", color: "#ffbe77", parts: ["Days", "Sundays", "Holidays", "Bookings"] },
];
function eventPart(e) {
  if (e.kind === "EXAM") return "Exams";
  if (e.kind === "SURGERY") return "Surgery";
  if (["ROUND", "WARD"].includes(e.kind)) return "Stays";
  if (e.kind === "READY") return "Discharges";
  if (["UPDATE", "URGENT", "CREATE"].includes(e.kind)) return "Intake";
  if (["SHIFT", "NIGHT", "TRAIN", "COVER", "DISPUTE", "SICK"].includes(e.kind)) return "Staff";
  if (e.decision) return "Decisions";
  if (["BUY", "RETURN"].includes(e.kind)) return "Supplies";
  return { operations: "Treatments", contact: "Calls", accounts: "Payments", others: "Incidents" }[stream(e)];
}
function roomPart(name) {
  if (name === "Night ward") return "Ward";
  if (["Handover", "Deliveries"].includes(name)) return "Back office";
  if (["Billing", "Reception", "Client care"].includes(name)) return "Front desk";
  return "Care";
}
export function createStory() {
  let revision, cursor, latest;
  const meta = new Map(),
    facts = new Map(),
    prior = new Map();
  function node(token, name, part) {
    if (!meta.has(token)) meta.set(token, { name, part });
    return token;
  }
  function person(name) {
    return node("staff:" + name, name, staff.includes(name) ? "Vets" : "Team");
  }
  function room(name) {
    return node("room:" + name, name, roomPart(name));
  }
  function edge(a, verb, b, event) {
    const key = a + "|" + verb + "|" + b;
    facts.set(key, [a, iri(verb), b]);
    if (event) {
      meta.get(a).event = meta.get(b).event = event;
      latest.add(key);
    }
  }
  const owners = new Map();
  function pet(n) {
    const v = simulation?.pets[n] ?? visits[n];
    const id = node(iri("pet" + n), v.name, v.species + "s");
    const owner = owners.get(n) ?? { id: v.initialClient ?? v.client, name: v.initialOwner ?? v.owner };
    edge(id, "lives with", node(owner.id, owner.name, "Owners"));
    return id;
  }
  function init() {
    owners.clear();
    meta.clear();
    facts.clear();
    prior.clear();
    latest = new Set();
    cursor = 0;
    revision = version;
    const clinic = node("clinic", "Clover Vet", "Front desk");
    for (const name of [...staff, ...support.map((x) => x[0])]) edge(person(name), "works at", clinic);
    for (const [s, p, o] of seedQuads) {
      if (p === iri("name")) pet(Number(s.match(/pet(\d+)/)[1]));
      if (p === iri("roomName"))
        edge(clinic, "contains", room(JSON.parse(o) === "Ward" ? "Night ward" : JSON.parse(o)));
    }
  }
  return (end) => {
    if (version !== revision || end < cursor) init();
    for (; cursor < end; cursor++) {
      const e = events[cursor],
        where = roomName(e);
      latest = new Set();
      const day = node(
        "day" + e.day,
        dateLabel(e.day),
        e.rota?.closed && e.rota.closed !== "Sunday" ? "Holidays" : e.day % 7 === 6 ? "Sundays" : "Days",
      );
      const action = node("event" + cursor, dateLabel(e.day) + " " + e.at + " · " + e.title, eventPart(e));
      meta.get(action).detail = e.detail;
      edge(day, "includes", action, e);
      edge(person(e.actor ?? staffName(crew(e).get(where))), "performs", action, e);
      edge(action, "in", room(where), e);
      if (e.cause != null) edge(action, "caused by", "event" + e.cause, e);
      if (e.newOwner) {
        const { id } = e.newOwner;
        const petId = iri("pet" + e.patient),
          old = owners.get(e.patient)?.id ?? simulation.pets[e.patient].initialClient;
        facts.delete(petId + "|lives with|" + old);
        owners.set(e.patient, e.newOwner);
        pet(e.patient);
        edge(action, "places with", id, e);
      }
      const patient = e.added.find((q) => q[1] === iri("patient"))?.[2];
      const n = e.visit?.pet ?? e.visit?.i ?? (patient ? Number(patient.match(/pet(\d+)/)[1]) : undefined);
      if (n !== undefined) {
        edge(action, "for", pet(n), e);
        const profile = simulation?.pets[n] ?? visits[n];
        meta.get(owners.get(n)?.id ?? profile.initialClient ?? profile.client).event = e;
      }
      if (e.booking) edge(action, "updates", node(e.booking, "Booking · " + dateLabel(e.day), "Bookings"), e);
      const key =
        e.booking ??
        e.visit?.id ??
        e.added.find(([s]) => /^<urn:clover:(decision|incident|work|case)/.test(s))?.[0];
      if (key) {
        if (prior.has(key)) edge(action, "follows", prior.get(key), e);
        prior.set(key, action);
      }
    }
    return { meta, facts, latest };
  };
}
