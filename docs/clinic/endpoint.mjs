import { federate } from "./index.js";
import { delta } from "./graph.mjs";

function binding(term) {
  if (term.kind === "iri") return { type: "uri", value: term.value };
  if (term.kind === "bnode") return { type: "bnode", value: term.value.replace(/^_:/, "") };
  const result = { type: "literal", value: term.value };
  if (term.lang) result["xml:lang"] = term.lang;
  else if (term.datatype) result.datatype = term.datatype;
  return result;
}

async function execute({ base, week, weekly }, query, split) {
  if (!week) throw new Error("Open a clinic week first");
  const { result, sources } = await federate(split ? await weekly() : [base, await delta(week)], query, {
    route: false,
    disjoint: !!split,
  });
  const counts = sources.map((s) => s.contributed);
  if (typeof result === "boolean") return { body: { head: {}, boolean: result }, counts };
  if (result.some(Array.isArray)) throw new Error("Use SELECT or ASK.");
  const vars = [...new Set(result.flatMap(Object.keys))];
  const bindings = result.map((row) =>
    Object.fromEntries(
      Object.entries(row)
        .filter(([, term]) => term)
        .map(([key, term]) => [key, binding(term)]),
    ),
  );
  return { body: { head: { vars }, results: { bindings } }, counts };
}

export function connectEndpoint(source, announce) {
  const sw = navigator.serviceWorker;
  const url = new URL("./endpoint-worker.js", location.href).href;
  const connected = () => sw?.controller?.scriptURL === url;
  const update = () => announce(connected());
  update();
  if (sw) {
    sw.addEventListener("message", async (event) => {
      if (event.data?.type !== "clover-select" || event.source?.scriptURL !== url) return;
      try {
        event.ports[0].postMessage(await execute(source(), event.data.query, event.data.weekly));
      } catch (error) {
        event.ports[0].postMessage({ error: error.message });
      }
    });
    sw.addEventListener("controllerchange", update);
    sw.register(url, { scope: "./" }).then(update, update);
  }
  return async (query, split = false) => {
    if (!connected()) return execute(source(), query, split);
    const response = await fetch(split ? "./sparql?source=weekly" : "./sparql", {
      method: "POST",
      headers: { "Content-Type": "application/sparql-query" },
      body: query,
    });
    if (!response.ok) throw new Error(await response.text());
    // During an upgrade the previous worker can still answer the base route.
    if (split && !response.headers.has("X-Clover-Weeks")) return execute(source(), query, true);
    return {
      body: await response.json(),
      counts: split
        ? JSON.parse(response.headers.get("X-Clover-Weeks"))
        : ["Base", "Delta"].map((key) => Number(response.headers.get("X-Clover-" + key))),
    };
  };
}
