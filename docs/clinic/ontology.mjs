import { config, events, line, seedQuads } from "./data.mjs";
import {
  catalog,
  rulesFor,
  datatype,
  descriptions,
  enumerated,
  family,
  links,
  local,
  prefixes,
  turtle,
} from "./vocabulary.mjs";
import { allowed, rules } from "./limits.mjs";
import { createTermMap } from "./term-map.mjs";

function reference(qname) {
  const [prefix, key] = qname.split(":");
  return `<a href="${prefixes[prefix] + key}" target="_blank" rel="noopener noreferrer">${qname} ↗</a>`;
}

export function indexFacts(changes) {
  const deleted = new Set(changes.deleted.map(line));
  const subjects = new Map(),
    triples = new Map(),
    byTarget = new Map();
  const add = (q) => {
    const id = family(q[0]),
      key = local(q[1]);
    if (!subjects.has(id)) subjects.set(id, new Set());
    subjects.get(id).add(q[0]);
    const field = id + "/" + key;
    if (!triples.has(field)) triples.set(field, []);
    triples.get(field).push(q);
  };
  for (const q of seedQuads) if (!deleted.has(line(q))) add(q);
  for (const q of changes.added) add(q);
  function matches({ from, key, to, value }) {
    const rows = triples.get(from + "/" + key) ?? [];
    if (to) {
      const edge = [from, key, to].join("/");
      if (!byTarget.has(edge))
        byTarget.set(
          edge,
          rows.filter((q) => family(q[2]) === to),
        );
      return byTarget.get(edge);
    }
    if (value !== undefined) return rows.filter((q) => q[2] === JSON.stringify(value));
    return rows;
  }
  return { count: (id) => subjects.get(id)?.size ?? 0, matches };
}

export function createOntology(root, inspect, openRules) {
  let current = "visit",
    index;
  const choices = new Map();
  if (!config) {
    for (const q of [...seedQuads, ...events.flatMap((e) => e.added)]) {
      const key = local(q[1]);
      if (!enumerated.has(key)) continue;
      const path = family(q[0]) + "/" + key;
      if (!choices.has(path)) choices.set(path, new Set());
      choices.get(path).add(JSON.parse(q[2]));
    }
  }
  root.innerHTML = `<div class="ont-head"><div><h2>Ontology explorer</h2><code>c: &lt;urn:clover:&gt;</code></div>
 <input type="search" aria-label="Find a class or predicate" placeholder="Find a class or predicate"></div>
 <div class="ont-head ontSummary"><p>${catalog.size} record types · ${Object.keys(descriptions).length} predicates · ${links.length} relationships · ${rules.length} SHACL shapes</p><a id="saveOntology" download="clover-vocabulary.ttl" title="Download the ontology in Turtle format">Download .ttl ↓</a></div>
 <div class="ontShortcuts"><button data-family="sample">Lab samples</button><button data-family="order">Drug purchases</button><button data-family="lot">Stock lots</button><button data-family="claim">Claims</button></div>
 <div id="typeSearch" hidden></div>
 <div id="typeInfo" aria-live="polite"></div>
 <div id="termNetwork"></div>
 <h4>Browse record types</h4><div id="families"></div><div id="terms"></div>`;
  const $ = (selector) => root.querySelector(selector);
  const search = $("input"),
    results = $("#typeSearch"),
    picker = $("#families"),
    terms = $("#terms"),
    info = $("#typeInfo");
  $("#saveOntology").href = URL.createObjectURL(new Blob([turtle()], { type: "text/turtle;charset=utf-8" }));
  const map = createTermMap($("#termNetwork"), select, show);
  const title = (id) => catalog.get(id).title;
  function show({ from = current, key, to, value }) {
    const matches = index.matches({ from, key, to, value });
    const field = catalog.get(from).fields.find((f) => f.key === key);
    const range = to ? title(to) : field.targets.map(title).join(" or ") || datatype(field);
    inspect(
      "c:" + key,
      descriptions[key] + " " + title(from) + " → " + range + " · " + matches.length + " matching triples",
      matches.map(line).join("\n") || "No matching facts at this point in the simulation.",
    );
  }
  function select(id) {
    current = id;
    search.value = "";
    results.hidden = true;
    draw();
    info.scrollIntoView({ block: "nearest" });
  }
  function typeButton(id) {
    return `<button data-family="${id}" aria-pressed="${current === id}">${title(id)} <b>${index.count(id)}</b></button>`;
  }
  function find() {
    const query = search.value
      .trim()
      .toLowerCase()
      .replace(/^(c:|urn:clover:)/, "");
    results.hidden = !query;
    if (!query) return;
    const hits = [];
    for (const { id, title, fields } of catalog.values()) {
      if ((title + " " + id).toLowerCase().includes(query)) hits.push(typeButton(id));
      for (const { key } of fields)
        if (key.toLowerCase().includes(query))
          hits.push(`<button data-field="${key}" data-from="${id}">${title} · <code>c:${key}</code></button>`);
    }
    results.innerHTML = hits.join("") || "No matching terms. Try patient or status.";
  }
  function enums(fields) {
    const group = document.createElement("div");
    for (const { key } of fields) {
      if (!enumerated.has(key)) continue;
      const rows = index.matches({ from: current, key });
      const known = allowed[key] ?? choices.get(current + "/" + key);
      if (!rows.length && !known) continue;
      const counts = new Map(Array.from(known ?? [], (v) => [v, 0]));
      for (const [, , term] of rows) {
        const value = JSON.parse(term);
        counts.set(value, (counts.get(value) ?? 0) + 1);
      }
      // Dates and audit prose can have hundreds of unique values. Keep
      // those available in the complete predicate view instead.
      if (counts.size > 35) continue;
      const block = document.createElement("div");
      block.className = "enum";
      block.innerHTML = `<code>c:${key}</code><div></div>`;
      for (const [value, n] of counts) {
        const b = document.createElement("button");
        b.dataset.field = key;
        b.dataset.value = value;
        b.style.setProperty("--ratio", (100 * n) / (rows.length || 1) + "%");
        const count = document.createElement("b");
        count.textContent = n;
        b.append(value, count);
        block.lastChild.append(b);
      }
      group.append(block);
    }
    if (!group.childElementCount) group.textContent = "No enumerated values in the current graph.";
    return group;
  }
  function draw() {
    const { id, title: label, description, fields, references } = catalog.get(current);
    const connections = links.filter((l) => l.from === current || l.to === current);
    const n = index.count(id);
    info.innerHTML = `<div class="ont-head"><h3>${label} <code>c:${id}*</code></h3><span>${n.toLocaleString()} ${n === 1 ? "record" : "records"} · ${fields.length} predicates</span></div><p>${description}</p>`;
    const checks = rulesFor(id);
    if (checks.length) {
      const button = document.createElement("button");
      button.className = "shapeJump";
      button.textContent = "SHACL · " + checks.length + " rules for " + label.toLowerCase() + " →";
      button.onclick = () => openRules(id);
      info.append(button);
    }
    map({ ...index, current, connections });
    picker.innerHTML = [...catalog.keys()].map(typeButton).join("");
    const pill = (key) =>
      `<button data-family="${key}" class="${key === id ? "origin" : ""}">${title(key)}</button>`;
    terms.innerHTML = `<div class="ont-head"><h3>${label} vocabulary</h3><code>c:${id}*</code></div>
      <p>Record types are inferred from clinic IDs. Counts reflect the current graph.</p>
      <div class="paths">${connections.map(({ from, key, to }) => `<div>${pill(from)}<button data-field="${key}" data-from="${from}" data-to="${to}">c:${key}</button>${pill(to)}</div>`).join("") || "This type has literal fields only."}</div>
      <h4>Enumerations · allowed and observed values</h4><div id="enumList"></div>
      <h4>Predicates · select for triples</h4>
      <div class="fields">${fields.map((f) => `<button data-field="${f.key}"><span><code>c:${f.key}</code><small>${f.targets.map(title).join(" / ") || datatype(f)} · ${index.matches({ from: id, key: f.key }).length}</small></span>${descriptions[f.key]}</button>`).join("")}</div>
      <h4>Related terms in other vocabularies</h4>
      <div class="related">${references.map(reference).join("")}</div>
      <p>Suggested references only. The clinic file makes no equivalence assertions.</p>`;
    $("#enumList").append(enums(fields));
    find();
  }
  root.addEventListener("click", (e) => {
    const button = e.target.closest("button");
    if (!button) return;
    const { family: id, field, from, to, value } = button.dataset;
    if (id) select(id);
    else if (field) {
      if (from && results.contains(button)) select(from);
      show({ from, key: field, to, value });
    }
  });
  search.oninput = find;
  search.onkeydown = (e) => {
    if (e.key === "Enter" && !results.hidden) results.querySelector("button")?.click();
  };
  return (changes, id) => {
    index = indexFacts(changes);
    if (id) {
      current = id;
      search.value = "";
    }
    draw();
  };
}
