import { capacity, shapes, rules } from "./limits.mjs";
import { catalog, rulesFor, local } from "./vocabulary.mjs";
import { events, simulation, seedQuads } from "./data.mjs";

const $ = (id) => document.getElementById(id);
const put = (id, value) => ($(id).textContent = value);
const count = (n) => n.toLocaleString();

export function home(week, store) {
  const { cursor, changes } = week;
  put("homeBase", count(seedQuads.length));
  put("homeTotal", count(seedQuads.length + changes.added.length - changes.deleted.length));
  put("homeStore", store);
  put("homeAdds", "+" + count(changes.added.length));
  put("homeRemoves", "−" + count(changes.deleted.length));
  const e = events[Math.max(0, cursor - 1)];
  put("homeEvent", cursor ? "Event " + count(cursor) + " of " + count(events.length) : "Preview the first update");
  put("homeAction", e.at + " · " + e.title);
  const example = $("homeTriples");
  example.replaceChildren();
  for (const [group, sign] of [
    ["deleted", "−"],
    ["added", "+"],
  ]) {
    const rows = e[group].filter((q) => local(q[1]) !== "sequence");
    for (const [s, p, o] of rows.slice(0, 3)) {
      const line = document.createElement("span");
      line.className = sign === "+" ? "insert" : "remove";
      line.textContent =
        sign +
        " c:" +
        local(s) +
        "  c:" +
        local(p) +
        "  " +
        (o.startsWith("<") ? "c:" + local(o) : o.split("^^")[0]) +
        "\n";
      example.append(line);
    }
    if (rows.length > 3) example.append("  … " + (rows.length - 3) + " more\n");
  }
  if (!example.childNodes.length) example.textContent = "Only the event counter changed.";
}

function syntax(source) {
  const pre = document.createElement("pre");
  for (const token of source.split(/("(?:[^"\\]|\\.)*"|(?:sh|c|xsd):\w+)/g)) {
    if (!/^(sh:|c:|xsd:|")/.test(token)) {
      pre.append(token);
      continue;
    }
    const span = document.createElement("span");
    span.className = token.startsWith("sh:") ? "keyword" : token.startsWith('"') ? "literal" : "term";
    span.textContent = token;
    pre.append(span);
  }
  return pre;
}

export function createRuleBrowser(openType) {
  const types = $("shapeType"),
    search = $("shapeSearch"),
    list = $("shapeRows");
  const related = new Map(rules.map((r) => [r, []]));
  for (const { id, title } of [...catalog.values()].sort((a, b) => a.title.localeCompare(b.title))) {
    const group = rulesFor(id);
    if (!group.length) continue;
    types.add(new Option(title, id));
    for (const r of group) related.get(r).push(id);
  }
  $("shapeText").textContent = shapes;
  $("downloadShapes").href = URL.createObjectURL(new Blob([shapes], { type: "text/turtle" }));
  function draw() {
    const needle = search.value.trim().toLowerCase();
    const matches = rules.filter(
      (r) =>
        (!types.value || related.get(r).includes(types.value)) &&
        [
          r.title,
          r.summary,
          r.id,
          ...r.fields.map((k) => "c:" + k),
          ...related.get(r).map((id) => catalog.get(id).title),
        ]
          .join(" ")
          .toLowerCase()
          .includes(needle),
    );
    put("ruleCount", matches.length + " of " + rules.length + " shapes");
    list.replaceChildren();
    if (!matches.length) list.textContent = "No matching shapes. Try another term or select all record types.";
    for (const rule of matches) {
      const row = document.createElement("details");
      row.innerHTML =
        "<summary><b>" + rule.title + "</b><code>c:" + rule.id + "</code></summary><p>" + rule.summary + "</p>";
      const links = document.createElement("div");
      for (const id of related.get(rule)) {
        const button = document.createElement("button");
        button.textContent = catalog.get(id).title + " →";
        button.onclick = () => openType(id);
        links.append(button);
      }
      row.append(links, syntax(rule.source));
      row.open = matches.length === 1;
      list.append(row);
    }
  }
  types.onchange = draw;
  search.oninput = draw;
  draw();
  let previous;
  return (week, id) => {
    if (id) {
      search.value = "";
      types.value = id;
      draw();
    }
    if (previous === week) return;
    previous = week;
    const e = events[week.cursor - 1],
      hospital = simulation?.hospital;
    put(
      "limitInfo",
      "Event " +
        count(week.cursor) +
        " · " +
        (hospital
          ? "SHACL checks changes before each save. Validate the complete graph here, including the base file and local edits."
          : "Check this snapshot against the clinic rules. Hospital runs also check changes before each save."),
    );
    put("bedsUsed", hospital ? (e?.wardState?.length ?? 0) + " / " + capacity.beds : "—");
    put("icuUsed", hospital ? (e?.icu ?? 0) + " / " + capacity.icu : "—");
    put("queueUsed", hospital ? (e?.waiting ?? 0) + " / " + capacity.queue : "—");
    put("vetLimit", capacity.vetMinutes + " min");
    delete $("shapeReport").dataset.valid;
    put("shapeReport", "Snapshot not checked yet");
  };
}
