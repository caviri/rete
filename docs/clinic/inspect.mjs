import { events, iri, line } from "./data.mjs";
import { dateLabel } from "./season.mjs";
import { roomName, crew } from "./pixels.mjs";
import { staffName } from "./recency.mjs";

const $ = (id) => document.getElementById(id);
function element(tag, style, value) {
  const node = document.createElement(tag);
  node.className = style;
  if (value != null) node.textContent = value;
  return node;
}
function button(label, action, style = "") {
  const b = element("button", style, label);
  b.onclick = action;
  return b;
}
const short = (token) => token.replace(/^<urn:clover:(.+)>$/, "$1").replace(/^"(.*)"(?:\^\^<.*>)?$/, "$1");
function field(parent, label, value, style = "") {
  if (value == null || value === "") return;
  const item = element("div", style);
  item.append(element("small", "", label), element("strong", "", value));
  parent.append(item);
}
function section(title) {
  const header = element("div", "inspectBar");
  header.append(element("h3", "", title));
  $("body").append(header);
  return header;
}
function codeBlock(source, title) {
  const bar = section(title);
  const copy = button("Copy", async () => {
    try {
      await navigator.clipboard.writeText(source);
      copy.textContent = "Copied";
    } catch {
      const range = document.createRange();
      range.selectNodeContents(pre);
      getSelection().removeAllRanges();
      getSelection().addRange(range);
      copy.textContent = "Selected";
    }
  });
  bar.append(copy);
  const pre = element("pre", "source");
  let mode = "";
  for (const row of source.split("\n")) {
    const keyword = row.match(/^(INSERT|DELETE) DATA/);
    if (keyword) mode = keyword[1] === "INSERT" ? "plus" : "minus";
    const span = element("span", "statement " + mode);
    if (keyword) span.append(element("b", "", keyword[0]), row.slice(keyword[0].length));
    else {
      const parts = row.match(/^(\s*)(<[^>]+>) (<[^>]+>) (.+?)( \.)$/);
      if (parts) {
        const [, pad, s, p, o, dot] = parts;
        span.append(
          pad,
          element("span", "subject", s),
          " ",
          element("span", "predicate", p),
          " ",
          element("span", o.startsWith("<") ? "subject" : o.includes("^^") ? "number" : "literal", o),
          dot,
        );
      } else span.textContent = row;
    }
    pre.append(span);
  }
  $("body").append(pre);
}

function eventPanel(e, sample, network, inspect) {
  const stats = element("div", "inspectStats");
  const idx = events.indexOf(e);
  const room = idx >= 0 ? roomName(e) : null;
  field(stats, "When", dateLabel(e.day ?? 0) + " · " + e.at);
  if (room) {
    field(stats, "Room", room);
    field(stats, "Staff", e.actor ?? staffName(crew(e).get(room)));
  }
  if (e.visit) {
    field(stats, "Patient", [e.visit.name, e.visit.breed].filter(Boolean).join(" · "));
    field(stats, "Client", e.visit.owner);
    field(stats, "Visit", e.visit.reason);
  }
  if (e.waiting != null) {
    field(stats, "Waiting", e.waiting);
    field(stats, "Beds occupied", e.wardState.length + " / 4");
    field(stats, "Outstanding", "CHF " + e.balance);
    if (e.visit?.wait != null) field(stats, "Patient wait", e.visit.wait + " min");
  }
  if (e.amount)
    field(stats, "Cash movement", (e.amount > 0 ? "+" : "") + e.amount + " CHF", e.amount > 0 ? "plus" : "minus");
  const timing = sample(idx + 1);
  if (timing) {
    field(stats, "Save", timing.save.toFixed(2) + " ms");
    if (timing.build != null) field(stats, "Rebuild", timing.build.toFixed(2) + " ms");
    field(stats, "Graph after save", timing.triples.toLocaleString() + " triples");
  }
  $("body").append(stats);
  if (e.cause != null) {
    const prior = events[e.cause];
    $("body").append(
      button(
        "Caused by · " + dateLabel(prior.day) + " " + prior.at + " · " + prior.title + " ↗",
        () => inspect(prior),
        "lastEvent",
      ),
    );
  }
  if (!e.added) return;
  const targets = new Set(
    [...e.added, ...(e.deleted ?? [])]
      .filter((q) => q[1] !== iri("sequence") && !q[0].startsWith("<urn:clover:audit"))
      .map((q) => q[0]),
  );
  const changes = element("div", "changes");
  const bar = section("Record changes");
  bar.append(
    element("strong", "plus", "+" + e.added.length + " added"),
    element("strong", "minus", "−" + (e.deleted?.length ?? 0) + " removed"),
  );
  for (const [s, p, old] of e.deleted ?? []) {
    if (p === iri("sequence")) continue;
    const next = e.added.find((q) => q[0] === s && q[1] === p);
    const change = element("div", "changeLine");
    change.append(
      element("span", "subject", short(s)),
      element("span", "predicate", short(p)),
      element("del", "minus", short(old)),
      " → ",
      element("strong", next ? "plus" : "minus", next ? short(next[2]) : "removed"),
    );
    changes.append(change);
  }
  const links = element("div", "recordLinks");
  for (const token of targets) {
    if (network.has(token)) links.append(button(short(token) + " ↗", () => network.inspect(token)));
    if (links.childElementCount === 10) break;
  }
  if (links.childElementCount) changes.append(links);
  if (changes.childElementCount) $("body").append(changes);
}

function nodePanel({ node, story, lookup, open }, inspect) {
  const { token, links, activity } = node;
  const outgoing = links.filter((q) => q[0] === token),
    incoming = links.filter((q) => q[2] === token);
  const stats = element("div", "inspectStats");
  field(stats, "Section", node.group.title + " · " + node.part.title);
  field(stats, "Predicates", new Set(links.map((q) => q[1])).size);
  field(stats, "Neighbors", new Set(links.map((q) => (q[0] === token ? q[2] : q[0]))).size);
  $("body").append(stats);
  if (!story) $("body").append(element("code", "token", token));
  if (activity.event)
    $("body").append(
      button("Last event · " + activity.event.title + " ↗", () => inspect(activity.event), "lastEvent"),
    );
  const bar = section("Connections");
  const table = element("div", "edgesList");
  $("body").append(table);
  const filters = [];
  function display(selected, rows) {
    for (const filter of filters) filter.setAttribute("aria-pressed", filter === selected);
    table.replaceChildren();
    let shown = 0;
    const more = button("Show more", draw);
    function draw() {
      more.remove();
      for (const [s, p, o] of rows.slice(shown, shown + 60)) {
        const out = s === token,
          peer = out ? o : s;
        const b = button("", () => open(peer), "edgeRow");
        b.append(
          element("b", out ? "plus" : "number", out ? "OUT →" : "IN ←"),
          element("span", "predicate", short(p)),
        );
        const value = element("span", peer.startsWith('"') ? "literal" : "subject", lookup(peer).label);
        if (!story && short(peer) !== lookup(peer).label) value.append(element("small", "", short(peer)));
        b.append(value, element("span", "go", "↗"));
        table.append(b);
        shown++;
      }
      if (shown < rows.length) table.append(more);
    }
    draw();
  }
  for (const [label, rows] of [
    ["All", links],
    ["In", incoming],
    ["Out", outgoing],
  ]) {
    const filter = button(label + " " + rows.length, () => display(filter, rows));
    filter.disabled = !rows.length;
    filters.push(filter);
    bar.append(filter);
  }
  display(filters[0], links);
  if (!story) {
    const reveal = button(
      "Show RDF",
      () => {
        reveal.remove();
        codeBlock(links.map(line).join("\n"), "Connected triples");
        $("body").lastChild.scrollIntoView({ block: "nearest" });
      },
      "reveal",
    );
    $("body").append(reveal);
  }
}

export function createInspector(pause, inspect, sample, network) {
  const dialog = $("detail"),
    body = $("body");
  const stack = [];
  const back = button("← Back", () => {
    stack.pop();
    draw(stack.at(-1));
  });
  $("detailTitle").before(back);
  $("closeDetail").onclick = () => dialog.close();
  dialog.onclose = () => {
    // A keyboard activation can reopen the inspector before the queued close event.
    if (dialog.open) return;
    stack.length = 0;
    body.replaceChildren();
  };
  function draw({ title, subtitle, source, info, scroll }) {
    back.hidden = stack.length < 2;
    const { event, node, story } = info;
    dialog.style.setProperty("--highlight", node?.color ?? "#6ee6c5");
    $("detailTitle").textContent = title;
    const index = event ? events.indexOf(event) : -1;
    const kind = node
      ? story
        ? "Simulation node"
        : "Database node"
      : event
        ? event.kind +
          (index >= 0 ? "  /  Event " + (index + 1) + "  /  Week " + (1 + Math.floor(event.day / 7)) : "  /  Base")
        : "Clinic records";
    body.replaceChildren(element("div", "inspectKind", kind), element("p", "inspectSummary", subtitle));
    if (node) nodePanel(info, inspect);
    else {
      if (event) eventPanel(event, sample, network(), inspect);
      if (source)
        codeBlock(source, event?.deleted ? "SPARQL update" : source.includes("<urn:") ? "RDF triples" : "Details");
    }
    if (!dialog.open) dialog.showModal();
    dialog.scrollTop = scroll;
    $("closeDetail").focus({ preventScroll: true });
  }
  return (title, subtitle, source, info = {}) => {
    pause();
    if (!dialog.open) stack.length = 0;
    if (stack.length) stack.at(-1).scroll = dialog.scrollTop;
    stack.push({ title, subtitle, source, info, scroll: 0 });
    draw(stack.at(-1));
  };
}
