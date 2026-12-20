import { events, version, iri, staff, support } from "./data.mjs";
import { crew, roomName } from "./pixels.mjs";
import { dateLabel } from "./season.mjs";

// Stops are minutes of clinic time. More color range is reserved for the first
// few hours, when individual visits and handovers are easiest to distinguish.
const stops = [
  [0, "#ffd46b"],
  [60, "#ff9279"],
  [360, "#c19bff"],
  [1440, "#65c5ff"],
  [10080, "#537bb1"],
];
export const scale = stops.map(([, color]) => color).join(",");
export function shade(age) {
  if (age == null) return "#748399";
  for (let i = 1; i < stops.length; i++) {
    const [min, a] = stops[i - 1],
      [max, b] = stops[i];
    if (age > max) continue;
    const t = Math.max(0, (age - min) / (max - min));
    return (
      "#" +
      [1, 3, 5]
        .map((start) => {
          const channel = (color) => parseInt(color.slice(start, start + 2), 16);
          return Math.round(channel(a) * (1 - t) + channel(b) * t)
            .toString(16)
            .padStart(2, "0");
        })
        .join("")
    );
  }
  return stops.at(-1)[1];
}
const minutes = (e) => e.day * 1440 + Number(e.at.slice(0, 2)) * 60 + Number(e.at.slice(3));
export const staffName = (id) => staff[id] ?? support[id - 6]?.[0] ?? "Team";
export function activityClock() {
  let processed = 0,
    revision;
  const records = new Map(),
    people = new Map(),
    rooms = new Map(),
    cases = new Map();
  const sequence = iri("sequence");
  return (cursor) => {
    if (cursor < processed || version !== revision) {
      for (const map of [records, people, rooms, cases]) map.clear();
      processed = 0;
      revision = version;
    }
    for (; processed < cursor; processed++) {
      const event = events[processed];
      // The replay cursor itself is bookkeeping. Counting it would keep
      // the clinic and unrelated numeric literals permanently hot.
      for (const list of [event.added, event.deleted])
        for (const [subject, predicate, object] of list) {
          if (predicate === sequence) continue;
          records.set(subject, event);
          records.set(object, event);
        }
      const room = roomName(event);
      people.set(event.actor ?? staffName(crew(event).get(room)), event);
      rooms.set(room, event);
      if (event.visit) cases.set(event.visit, event);
    }
    const now = cursor ? minutes(events[cursor - 1]) : 0;
    const cache = new Map();
    function stamp(event) {
      if (!cache.has(event)) {
        const age = event ? now - minutes(event) : null;
        const elapsed =
          age === 0
            ? "now"
            : age < 60
              ? age + "m ago"
              : age < 1440
                ? Math.floor(age / 60) + "h ago"
                : Math.floor(age / 1440) + "d ago";
        const title = event
          ? "Last active " + dateLabel(event.day) + " " + event.at + " · " + elapsed
          : "No activity yet";
        cache.set(event, { color: shade(age), title, age, event });
      }
      return cache.get(event);
    }
    return {
      stamp,
      record: (token) => stamp(records.get(token)),
      scene: (col, value, event) =>
        stamp(
          col === 0
            ? people.get(value)
            : col === 1
              ? rooms.get(value)
              : col === 3 && event?.visit
                ? cases.get(event.visit)
                : event,
        ),
    };
  };
}
