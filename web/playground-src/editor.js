// ---------------------------------------------------------------------------
// PlaygroundEditor — a CodeMirror 6 wrapper for the playground's query/shape
// editors. Built on the bundled `window.CM` (web/playground-src/cm6.bundle.js).
//
// It mounts a CM6 editor over the original <textarea>, hides the textarea, and
// mirrors the document back into `textarea.value` on every change — so the rest
// of the app keeps reading `$("q").value` unchanged.
//
// Features: SPARQL/Turtle highlighting, keyword/schema/entity autocomplete, and
// an **IRI label decode** mode — true inline atomic chips: each recognised IRI
// gets a low-opacity pill, with a full-opacity human-label chip rendered inline
// to its right (a CM6 widget, not part of the document). Editing the IRI makes
// it stop matching, so the chip reverts to raw text ("autoformatting").
//
// IMPORTANT — it NEVER changes what a query does. Decoration widgets/marks are
// view-only; the query is always `view.state.doc` (mirrored to textarea.value).
//
// API (on window for the baked app.js):
//   PlaygroundEditor.enhance(id, lang, ctx)   // lang: "sparql" | "ttl" | "cypher" | "gql"
//   PlaygroundEditor.setText(id, text)
//   PlaygroundEditor.insert(id, text)         // insert at the cursor
//   PlaygroundEditor.setDecode(id, on) / toggleDecode(id)
//   PlaygroundEditor.editors                  // { id -> editor }
//
// ctx (all optional): {
//   schema:        () => ({ classes:[[iri,n]], relations:[[s,p,o,n]] }) | null,
//   searchEntities:(prefix) => [{ label, subject }],
//   labelHints:    () => ({ iri: label }) | null,
//   resolveLabels: (iris) => ({ iri: label }) | Promise<{ iri: label }>
//   cypherNames:   () => [{ name, kind, iri }]   // "cypher" and "gql" editors: the
//                  labels, relationship types and properties to complete
// }
// ---------------------------------------------------------------------------
;(function () {
  "use strict";

  const $ = (id) => document.getElementById(id);
  const shorten = (s, n) => { s = String(s); return s.length > n ? s.slice(0, n - 1) + "…" : s; };

  const EDITORS = {};

  const KEYWORD_INFO = {
    SELECT: "Project variables — the columns to return.",
    CONSTRUCT: "Build a new RDF graph from a template.",
    ASK: "Return true/false: does any solution exist?",
    DESCRIBE: "Return the triples that describe a resource.",
    WHERE: "The graph pattern to match.",
    PREFIX: "Declare a namespace abbreviation.",
    BASE: "Set the base IRI for relative references.",
    FILTER: "Keep only solutions where the expression is true.",
    OPTIONAL: "Left-join: include solutions even when this part is absent.",
    UNION: "Combine the solutions of two alternative patterns.",
    MINUS: "Remove solutions that match this pattern.",
    GRAPH: "Match inside a named graph.",
    SERVICE: "Delegate a sub-pattern to a remote endpoint (not supported here).",
    BIND: "Compute a value and bind it to a variable.",
    VALUES: "Supply an inline table of bindings.",
    DISTINCT: "Drop duplicate solutions.",
    REDUCED: "Permit (but don't require) duplicate removal.",
    ORDER: "ORDER BY — sort the solutions.",
    BY: "Used by ORDER BY / GROUP BY.",
    ASC: "Ascending sort order.",
    DESC: "Descending sort order.",
    GROUP: "GROUP BY — aggregate solutions into groups.",
    HAVING: "Filter groups after aggregation.",
    LIMIT: "Cap the number of solutions returned.",
    OFFSET: "Skip the first N solutions.",
    FROM: "Choose the default graph.",
    NAMED: "FROM NAMED — make a graph visible to GRAPH.",
    COUNT: "Aggregate: count solutions.",
    SUM: "Aggregate: sum a numeric expression.",
    AVG: "Aggregate: average a numeric expression.",
    MIN: "Aggregate: minimum value.",
    MAX: "Aggregate: maximum value.",
    SAMPLE: "Aggregate: any one value from the group.",
    GROUP_CONCAT: "Aggregate: join group values into one string.",
    STR: "The lexical string of a term.",
    STRLEN: "Length of a string.",
    UCASE: "Upper-case a string.",
    LCASE: "Lower-case a string.",
    CONTAINS: "True if a string contains a substring.",
    STRSTARTS: "True if a string starts with a prefix.",
    STRENDS: "True if a string ends with a suffix.",
    CONCAT: "Concatenate strings.",
    SUBSTR: "Extract a substring.",
    COALESCE: "First argument that is bound / not an error.",
    LANG: "Language tag of a literal.",
    DATATYPE: "Datatype IRI of a literal.",
    BOUND: "True if a variable is bound.",
    IRI: "Make an IRI from a string.",
    REGEX: "Match a string against a regular expression.",
    EXISTS: "True if a pattern has any solution.",
    NOT: "Negation (NOT EXISTS / NOT IN).",
    AS: "Name a computed value (expr AS ?var).",
    "MATH:PI": "The constant pi, an xsd:double. Needs PREFIX math: <http://www.w3.org/2005/xpath-functions/math#>.",
    "MATH:EXP": "e to the power x (xsd:double).",
    "MATH:EXP10": "10 to the power x (xsd:double).",
    "MATH:LOG": "Natural logarithm: log(0) is -INF, log(-1) is NaN.",
    "MATH:LOG10": "Base-10 logarithm.",
    "MATH:POW": "x to the power y (xsd:double).",
    "MATH:SQRT": "Square root; NaN for a negative number.",
    "MATH:SIN": "Sine, argument in radians.",
    "MATH:COS": "Cosine, argument in radians.",
    "MATH:TAN": "Tangent, argument in radians.",
    "MATH:ASIN": "Arc sine; NaN outside [-1, 1].",
    "MATH:ACOS": "Arc cosine; NaN outside [-1, 1].",
    "MATH:ATAN": "Arc tangent.",
    "MATH:ATAN2": "Angle of the point (x, y): atan2(y, x).",
    ABS: "Absolute value; the numeric type is kept.",
    CEIL: "Round up to a whole number; the type is kept.",
    FLOOR: "Round down to a whole number; the type is kept.",
    ROUND: "Round to the nearest whole number; the type is kept.",
    a: "Shorthand for rdf:type."
  };

  const SPARQL_COMPLETIONS = ["SELECT", "CONSTRUCT", "ASK", "DESCRIBE", "WHERE", "PREFIX",
    "FILTER", "OPTIONAL", "UNION", "MINUS", "GRAPH", "BIND", "VALUES", "DISTINCT",
    "ORDER BY", "ORDER BY DESC(", "GROUP BY", "HAVING", "LIMIT", "OFFSET", "FROM NAMED",
    "COUNT", "SUM", "AVG", "MIN", "MAX", "SAMPLE", "GROUP_CONCAT", "STR", "STRLEN", "UCASE",
    "LCASE", "CONTAINS", "STRSTARTS", "STRENDS", "CONCAT", "SUBSTR", "COALESCE", "LANG",
    "DATATYPE", "BOUND", "REGEX", "EXISTS", "NOT EXISTS", "AS", "ABS", "CEIL", "FLOOR", "ROUND",
    "math:pi()", "math:exp(", "math:exp10(", "math:log(", "math:log10(", "math:pow(", "math:sqrt(", "math:sin(", "math:cos(", "math:tan(", "math:asin(", "math:acos(", "math:atan(", "math:atan2("];
  const SQL_COMPLETIONS = ["SELECT", "FROM", "WHERE", "GROUP BY", "ORDER BY", "HAVING", "LIMIT", "JOIN", "LEFT JOIN",
    "ON", "AS", "AND", "OR", "NOT", "IN", "IS NULL", "IS NOT NULL", "LIKE", "ILIKE", "DISTINCT", "COUNT(*)", "UNNEST",
    "DESC", "ASC", "NULLS LAST", "CASE", "WHEN", "THEN", "ELSE", "END", "WITH", "UNION ALL", "DESCRIBE", "SUMMARIZE"];
  const TTL_COMPLETIONS = ["@prefix", "sh:NodeShape", "sh:PropertyShape", "sh:targetClass",
    "sh:targetSubjectsOf", "sh:targetObjectsOf", "sh:property", "sh:path", "sh:minCount",
    "sh:maxCount", "sh:datatype", "sh:class", "sh:nodeKind", "sh:pattern", "sh:message",
    "sh:severity", "sh:in", "sh:or", "sh:and", "sh:not", "xsd:integer", "xsd:double",
    "xsd:date", "xsd:boolean", "xsd:string"];

  // Cypher: the subset the playground's Cypher mode translates (rete_core::cypher),
  // plus the keywords it names in its errors, so they highlight as keywords.
  const CYPHER_COMPLETIONS = ["MATCH", "WHERE", "RETURN", "LIMIT", "AND", "OR"];
  const CYPHER_KEYWORDS = new Set(CYPHER_COMPLETIONS.concat(["OPTIONAL", "WITH", "AS",
    "ORDER", "BY", "SKIP", "DISTINCT", "CREATE", "MERGE", "SET", "DELETE", "DETACH", "UNWIND",
    "CONTAINS", "STARTS", "ENDS", "IN", "IS", "NOT", "NULL", "TRUE", "FALSE", "CALL", "YIELD",
    "UNION", "ASC", "DESC"]));
  // A small stream mode: a name after `:` is a label or relationship type, after
  // `.` a property; backticks quote a name or an IRI; `<…>` is an IRI.
  const cypherFamilyMode = (name, keywords) => ({
    name,
    startState: () => ({ after: "" }),
    token(stream, st) {
      if (stream.eatSpace()) return null;
      if (stream.match("//")) { stream.skipToEnd(); return "comment"; }
      if (stream.match(/^<[^>\s<]+>/)) { st.after = ""; return "atom"; }
      const ch = stream.peek();
      if (ch === '"' || ch === "'") {
        stream.next();
        let c, escaped = false;
        while ((c = stream.next()) != null) {
          if (c === ch && !escaped) break;
          escaped = !escaped && c === "\\";
        }
        st.after = "";
        return "string";
      }
      const nameTag = () => {
        const t = st.after === ":" ? "typeName" : st.after === "." ? "propertyName" : "variableName";
        st.after = "";
        return t;
      };
      if (ch === "`") {
        stream.next();
        while (!stream.eol()) {
          if (stream.next() === "`") {
            if (stream.peek() === "`") { stream.next(); continue; }
            break;
          }
        }
        return nameTag();
      }
      if (stream.match(/^\d+(\.\d+)?/)) { st.after = ""; return "number"; }
      if (stream.match(/^[A-Za-z_][A-Za-z0-9_]*/)) {
        if (st.after) return nameTag();
        return keywords.has(stream.current().toUpperCase()) ? "keyword" : "variableName";
      }
      const c = stream.next();
      st.after = c === ":" || c === "." ? c : "";
      return "-<>=!*+?&|~".includes(c) ? "operator" : "punctuation";
    }
  });
  const CYPHER_MODE = cypherFamilyMode("cypher", CYPHER_KEYWORDS);
  // GQL: what rete_core::gql reads, plus the words it names when it refuses.
  const GQL_COMPLETIONS = ["MATCH", "OPTIONAL MATCH", "WHERE", "RETURN", "ORDER BY", "LIMIT", "OFFSET",
    "GROUP BY", "LET", "FILTER", "UNION", "USE", "DISTINCT", "AS", "AND", "OR", "NOT", "count"];
  const GQL_KEYWORDS = new Set(GQL_COMPLETIONS.join(" ").toUpperCase().split(/\s+/).concat([
    "SKIP", "ASC", "DESC", "ALL", "XOR", "IN", "IS", "NULL", "TRUE", "FALSE", "STARTS", "ENDS", "WITH",
    "CONTAINS", "INSERT", "SET", "DELETE", "REMOVE", "NEXT", "CALL", "YIELD", "FOR", "CASE", "EXISTS",
    "CAST", "SHORTEST", "TRAIL", "ACYCLIC", "SIMPLE", "ANY", "EXCEPT", "INTERSECT", "OTHERWISE"]));
  const GQL_MODE = cypherFamilyMode("gql", GQL_KEYWORDS);

  // Built-in labels for ubiquitous vocabulary; per-dataset hints + live lookups
  // come from ctx.labelHints()/ctx.resolveLabels().
  const VOCAB = {
    "http://www.w3.org/1999/02/22-rdf-syntax-ns#type": "type",
    "http://www.w3.org/2000/01/rdf-schema#label": "label",
    "http://www.w3.org/2000/01/rdf-schema#subClassOf": "subclass of",
    "http://www.w3.org/2000/01/rdf-schema#subPropertyOf": "subproperty of",
    "http://www.w3.org/2000/01/rdf-schema#comment": "comment",
    "http://www.w3.org/2000/01/rdf-schema#domain": "domain",
    "http://www.w3.org/2000/01/rdf-schema#range": "range",
    "http://www.w3.org/2004/02/skos/core#prefLabel": "preferred label",
    "http://www.w3.org/2004/02/skos/core#altLabel": "alternative label",
    "http://www.w3.org/2004/02/skos/core#broader": "broader",
    "http://www.w3.org/2004/02/skos/core#narrower": "narrower",
    "http://xmlns.com/foaf/0.1/name": "name",
    "http://xmlns.com/foaf/0.1/gender": "gender",
    "http://purl.org/dc/terms/title": "title",
    "http://purl.org/dc/terms/date": "date",
    "http://purl.org/dc/terms/creator": "creator",
    "http://schema.org/description": "description",
    "http://schema.org/name": "name",
    "http://schema.org/image": "image",
    "http://www.w3.org/2002/07/owl#Class": "class",
    "http://www.opengis.net/ont/geosparql#asWKT": "geometry (WKT)",
    "http://www.opengis.net/ont/geosparql#hasGeometry": "has geometry",
    "http://purl.org/spar/cito/cites": "cites"
  };

  // prefix -> namespace, from PREFIX/@prefix declarations.
  function prefixMap(text) {
    const map = {};
    const re = /(?:PREFIX|@prefix)\s+([A-Za-z_][\w.-]*)?:\s*<([^>\s]*)>/gi;
    let m;
    while ((m = re.exec(text))) map[m[1] || ""] = m[2];
    return map;
  }
  function tokenIri(tokenText, prefixes) {
    const t = String(tokenText).trim();
    if (!t) return null;
    if (t[0] === "<") return t.replace(/^<|>$/g, "") || null;
    const i = t.indexOf(":");
    if (i < 0) return null;
    const ns = prefixes[t.slice(0, i)];
    return ns != null ? ns + t.slice(i + 1) : null;
  }
  function decodeLabel(ed, iri) {
    if (ed.labels.has(iri)) return ed.labels.get(iri);
    let lab = VOCAB[iri] || null;
    if (lab == null && ed.ctx.labelHints) {
      const h = ed.ctx.labelHints();
      if (h && h[iri] != null) lab = h[iri];
    }
    if (lab != null) { ed.labels.set(iri, lab); return lab; }
    return null;
  }

  // ---- CodeMirror glue (lazy: window.CM exists once the bundle has loaded) ----
  let CM = null;            // window.CM
  let bumpEffect = null;    // a StateEffect to force a decoration rebuild
  let LabelWidget = null;   // the inline label-chip widget class
  let highlightStyle = null;
  let baseTheme = null;

  function ensureCM() {
    if (CM) return true;
    if (!window.CM) return false;
    CM = window.CM;
    bumpEffect = CM.StateEffect.define();
    LabelWidget = class extends CM.WidgetType {
      constructor(label) { super(); this.label = label; }
      eq(o) { return o.label === this.label; }
      toDOM() { const s = document.createElement("span"); s.className = "cm-iri-chip"; s.textContent = this.label; return s; }
      ignoreEvent() { return true; }
    };
    const T = CM.tags;
    // Colors resolve through CSS variables (--cm-*, styles.css) so the editor
    // follows the light/dark theme without rebuilding the highlight style.
    highlightStyle = CM.HighlightStyle.define([
      { tag: T.keyword, color: "var(--cm-kw)", fontWeight: "700" },
      { tag: T.operatorKeyword, color: "var(--cm-kw)", fontWeight: "700" },
      { tag: T.string, color: "var(--cm-str)" },
      { tag: T.comment, color: "var(--cm-comment)", fontStyle: "italic" },
      { tag: T.number, color: "var(--cm-num)" },
      { tag: T.bool, color: "var(--cm-num)" },
      { tag: T.variableName, color: "var(--cm-num)" },
      { tag: T.atom, color: "var(--cm-iri)" },
      { tag: T.operator, color: "var(--muted)" },
      { tag: T.punctuation, color: "var(--muted)" },
      { tag: T.propertyName, color: "var(--cm-iri)" },
      { tag: T.typeName, color: "var(--cm-iri)" },
      { tag: T.namespace, color: "var(--cm-iri)" },
      { tag: T.labelName, color: "var(--cm-iri)" },
      { tag: [T.url, T.literal], color: "var(--cm-iri)" }
    ]);
    baseTheme = CM.EditorView.theme({
      "&": { fontSize: "13px", border: "1px solid var(--code-border)", borderRadius: "8px",
        background: "var(--code)", color: "var(--ink)", height: "100%" },
      "&.cm-focused": { outline: "none" },
      ".cm-scroller": { fontFamily: "'Cascadia Mono','SF Mono',Consolas,ui-monospace,monospace",
        lineHeight: "1.55", minHeight: "240px" },
      ".cm-content": { padding: "10px 4px", caretColor: "var(--ink)" },
      ".cm-gutters": { background: "rgba(20,125,105,.05)", color: "var(--muted)",
        border: "none", borderRight: "1px solid var(--code-border)" },
      ".cm-activeLine": { background: "rgba(20,125,105,.045)" },
      ".cm-activeLineGutter": { background: "rgba(20,125,105,.09)" },
      ".cm-selectionBackground, &.cm-focused .cm-selectionBackground": { background: "rgba(20,125,105,.18)" },
      ".cm-cursor": { borderLeftColor: "var(--ink)" },
      ".cm-tooltip": { border: "1px solid var(--line-strong)", borderRadius: "7px", background: "var(--surface)", boxShadow: "var(--shadow)" },
      ".cm-tooltip-autocomplete > ul": { fontFamily: "'Cascadia Mono','SF Mono',Consolas,ui-monospace,monospace", fontSize: "12.5px", maxHeight: "16em" },
      ".cm-tooltip-autocomplete > ul > li[aria-selected]": { background: "var(--tint-strong)", color: "var(--accent-dark)" },
      ".cm-completionDetail": { color: "var(--muted)", fontStyle: "normal", marginLeft: "1em" }
    });
    return true;
  }

  // SQL for the SQL tab: keywords, strings ('…', $$…$$), quoted names,
  // numbers, comments, and the rete_* functions.
  const SQL_KEYWORDS = new Set(("select from where group by order having limit offset join left right inner outer full " +
    "cross on as and or not in is null like ilike between case when then else end distinct union all intersect except " +
    "with values insert into create or replace table view drop describe summarize show asc desc nulls first last " +
    "count sum avg min max unnest over partition filter true false cast exists any lateral using natural pivot " +
    "unpivot qualify set delete update temp temporary recursive struct list").split(" "));
  const SQL_MODE = {
    name: "sql",
    startState: () => ({ block: false, str: null }),
    token(stream, st) {
      if (st.block) {
        if (stream.skipTo("*/")) { stream.match("*/"); st.block = false; } else stream.skipToEnd();
        return "comment";
      }
      if (st.str) {
        if (st.str === "'") {
          while (!stream.eol()) {
            if (stream.next() === "'") { if (stream.peek() === "'") stream.next(); else { st.str = null; break; } }
          }
        } else if (stream.skipTo(st.str)) { stream.match(st.str); st.str = null; } else stream.skipToEnd();
        return "string";
      }
      if (stream.eatSpace()) return null;
      if (stream.match("--")) { stream.skipToEnd(); return "comment"; }
      if (stream.match("/*")) { st.block = true; return "comment"; }
      if (stream.eat("'")) { st.str = "'"; return SQL_MODE.token(stream, st); }
      const dollar = stream.match(/^\$(?:[A-Za-z_]\w*)?\$/);
      if (dollar) { st.str = dollar[0]; return SQL_MODE.token(stream, st); }
      if (stream.eat('"')) { stream.match(/^(?:[^"]|"")*"?/); return "variable"; }
      if (stream.match(/^[0-9]+(?:\.[0-9]*)?(?:[eE][+-]?[0-9]+)?/)) return "number";
      const word = stream.match(/^[A-Za-z_][A-Za-z0-9_$]*/);
      if (word) {
        const w = word[0].toLowerCase();
        if (/^rete_/.test(w)) return "builtin";
        return SQL_KEYWORDS.has(w) ? "keyword" : "variable";
      }
      stream.next();
      return null;
    }
  };
  function langExtension(lang) {
    if (lang === "sql") return CM.StreamLanguage.define(SQL_MODE);
    return CM.StreamLanguage.define(lang === "ttl" ? CM.turtle : lang === "cypher" ? CYPHER_MODE : lang === "gql" ? GQL_MODE : CM.sparql);
  }

  // Build the decode decoration set: a low-opacity mark over each recognised IRI
  // + an inline label-chip widget to its right. Unknown IRIs kick a best-effort
  // (possibly async/remote) lookup, then a rebuild.
  const IRI_RE = /<[^>\s]+>|[A-Za-z_][\w.-]*:[A-Za-z_][\w.-]*/g;
  // Pure (no-CodeMirror) scan: find every IRI/prefixed-name in `text`, skip
  // PREFIX-declaration namespaces, and split into recognised (with a label) vs
  // unknown. Shared by the CM decoration builder and the unit test.
  function scanIris(text, ed) {
    const prefixes = prefixMap(text);
    const namespaces = new Set(Object.keys(prefixes).map((k) => prefixes[k]));
    const known = [], unknown = [];
    let m;
    IRI_RE.lastIndex = 0;
    while ((m = IRI_RE.exec(text))) {
      const from = m.index, to = from + m[0].length;
      const iri = tokenIri(m[0], prefixes);
      if (!iri || namespaces.has(iri)) continue;
      const lab = decodeLabel(ed, iri);
      if (lab) known.push({ from, to, iri, label: lab });
      else if (!ed.labels.has(iri) && !ed.pending.has(iri)) unknown.push(iri);
    }
    return { known, unknown };
  }
  function chipsFor(text, ctx) {
    return scanIris(String(text || ""), { labels: new Map(), pending: new Set(), ctx: ctx || {} });
  }
  function decodeDecorations(view, ed) {
    if (!ed.decode) return CM.Decoration.none;
    const { known, unknown } = scanIris(view.state.doc.toString(), ed);
    const decos = [];
    for (const k of known) {
      decos.push(CM.Decoration.mark({ class: "cm-iri-decoded" }).range(k.from, k.to));
      decos.push(CM.Decoration.widget({ widget: new LabelWidget(k.label), side: 1 }).range(k.to));
    }
    if (unknown.length && ed.ctx.resolveLabels) {
      const want = Array.from(new Set(unknown));
      want.forEach((i) => ed.pending.add(i));
      Promise.resolve(ed.ctx.resolveLabels(want)).then((got) => {
        let added = false;
        want.forEach((i) => { ed.pending.delete(i); const v = (got && got[i]) || null; ed.labels.set(i, v); if (v) added = true; });
        if (added && ed.decode && ed.view) ed.view.dispatch({ effects: bumpEffect.of(null) });
      }).catch(() => { want.forEach((i) => ed.pending.delete(i)); });
    }
    return CM.Decoration.set(decos, true);
  }

  function decodePlugin(ed) {
    return CM.ViewPlugin.fromClass(class {
      constructor(view) { this.decorations = decodeDecorations(view, ed); }
      update(u) {
        if (u.docChanged || u.viewportChanged ||
            u.transactions.some((tr) => tr.effects.some((e) => e.is(bumpEffect))))
          this.decorations = decodeDecorations(u.view, ed);
      }
    }, { decorations: (v) => v.decorations });
  }

  // Keyword + variable + schema + entity completions.
  function completionSource(ed) {
    return (context) => {
      const cypher = ed.lang === "cypher" || ed.lang === "gql";
      // A Cypher name is an identifier: `p:Per` completes `Per`, not `p:Per`.
      const word = context.matchBefore(cypher || ed.lang === "sql" ? /[A-Za-z0-9_]+/ : /[<A-Za-z0-9_?$:@/#.\-]+/);
      if (!word || (word.from === word.to && !context.explicit)) return null;
      const token = word.text;
      const tl = token.toLowerCase();
      const bare = tl.replace(/^</, "");
      const options = [];
      const seen = new Set();
      const add = (o) => { if (!seen.has(o.label)) { seen.add(o.label); options.push(o); } };
      if (ed.lang === "sql") {
        SQL_COMPLETIONS.forEach((text) => {
          if (text.toLowerCase().startsWith(tl) && text.toLowerCase() !== tl) add({ label: text, type: "keyword" });
        });
        let names = [];
        try { names = (ed.ctx.sqlNames && ed.ctx.sqlNames()) || []; } catch (_e) { names = []; }
        names.forEach((o) => { const l = String(o.label).toLowerCase(); if (l.startsWith(tl) && l !== tl) add(o); });
        if (!options.length) return null;
        return { from: word.from, options: options.slice(0, 30), validFor: /^[A-Za-z0-9_]*$/ };
      }
      const base = ed.lang === "sparql" ? SPARQL_COMPLETIONS : ed.lang === "gql" ? GQL_COMPLETIONS : cypher ? CYPHER_COMPLETIONS : TTL_COMPLETIONS;
      base.forEach((text) => {
        if (text.toLowerCase().startsWith(tl) && text.toLowerCase() !== tl)
          add({ label: text, type: "keyword", detail: KEYWORD_INFO[text.toUpperCase().replace(/\(\)?$/, "")] || "" });
      });
      if (ed.lang === "sparql") {
        const vars = new Set(ed.view.state.doc.toString().match(/[?$][A-Za-z_]\w*/g) || []);
        vars.forEach((v) => { if (v.toLowerCase().startsWith(tl) && v.toLowerCase() !== tl) add({ label: v, type: "variable" }); });
      }
      if (cypher) {
        // The dataset's own names, as the Cypher mode resolves them.
        let names = [];
        try { names = (ed.ctx.cypherNames && ed.ctx.cypherNames()) || []; } catch (_e) { names = []; }
        names.forEach((n) => {
          const nl = n.name.toLowerCase();
          if (nl !== tl && (nl.startsWith(tl) || (tl.length >= 2 && nl.includes(tl))))
            add({ label: n.name, type: n.kind === "label" ? "class" : "property", detail: n.kind, info: n.iri });
        });
        if (!options.length) return null;
        return { from: word.from, options: options.slice(0, 24), validFor: /^[A-Za-z0-9_]*$/ };
      }
      const schema = ed.ctx.schema && ed.ctx.schema();
      if (schema && bare.length >= 2) {
        (schema.classes || []).slice(0, 60).forEach((c) => {
          const iri = String(c[0]).replace(/^<|>$/g, "");
          if (iri.toLowerCase().includes(bare)) add({ label: "<" + iri + ">", displayLabel: shorten(iri, 46), type: "class", detail: "class" });
        });
        const preds = new Set();
        (schema.relations || []).forEach((r) => preds.add(String(r[1]).replace(/^<|>$/g, "")));
        Array.from(preds).slice(0, 80).forEach((p) => {
          if (p.toLowerCase().includes(bare)) add({ label: "<" + p + ">", displayLabel: shorten(p, 46), type: "property", detail: "predicate" });
        });
      }
      if (ed.ctx.searchEntities && /^[A-Za-z]/.test(token) && token.length >= 2) {
        let hits = [];
        try { hits = ed.ctx.searchEntities(token) || []; } catch (_e) { hits = []; }
        hits.slice(0, 6).forEach((h) => {
          const iri = String(h.subject).replace(/^<|>$/g, "");
          add({ label: "<" + iri + ">", displayLabel: shorten(h.label || iri, 44), type: "namespace", detail: shorten(iri, 38) });
        });
      }
      if (!options.length) return null;
      return { from: word.from, options: options.slice(0, 24), validFor: /^[<A-Za-z0-9_?$:@/#.\-]*$/ };
    };
  }

  function enhance(id, lang, ctx) {
    const ta = $(id);
    if (!ta || EDITORS[id] || !ensureCM()) return;
    const phone = !!(window.matchMedia && window.matchMedia("(max-width: 560px)").matches);
    const ed = { ta, lang, ctx: ctx || {}, labels: new Map(), pending: new Set(), decode: false, view: null,
      // Line wrapping lives in a Compartment so the ⤶ toolbar button can flip it
      // at runtime. Default: wrap on a phone (no sideways scroll to read a
      // PREFIX), horizontal scroll on desktop.
      wrapC: new CM.Compartment(), wrap: phone };
    const host = document.createElement("div");
    host.className = "cm-host";
    ta.parentNode.insertBefore(host, ta);
    ta.style.display = "none";
    ta.setAttribute("aria-hidden", "true");
    const extensions = [
      CM.lineNumbers(),
      CM.history(),
      CM.drawSelection(),
      CM.highlightActiveLine(),
      CM.highlightActiveLineGutter(),
      CM.bracketMatching(),
      CM.closeBrackets(),
      CM.indentOnInput(),
      CM.indentUnit.of("  "),
      langExtension(lang),
      CM.syntaxHighlighting(highlightStyle),
      CM.autocompletion({ override: [completionSource(ed)], icons: true, activateOnTyping: true }),
      decodePlugin(ed),
      // Reconfigurable line wrapping (toggled by the toolbar button).
      ed.wrapC.of(ed.wrap ? CM.EditorView.lineWrapping : []),
      // Phones: shrink the type — the editor is a contenteditable div (not a
      // form control), so a small font here doesn't trigger iOS's focus-zoom
      // the way a bare <input> does; 11px keeps the query compact on a phone.
      // Listed BEFORE baseTheme: for CM6 themes, earlier in the extension array
      // = higher precedence, so this fontSize beats baseTheme's 13px.
      ...(phone ? [CM.EditorView.theme({ "&": { fontSize: "11px" } })] : []),
      baseTheme,
      CM.keymap.of([].concat(CM.closeBracketsKeymap, CM.defaultKeymap, CM.historyKeymap, CM.completionKeymap, [CM.indentWithTab])),
      CM.EditorView.updateListener.of((u) => {
        if (!u.docChanged) return;
        const text = u.state.doc.toString();
        ed.ta.value = text;
        if (ed.ctx.onChange) { try { ed.ctx.onChange(text); } catch (_e) { /* never let a listener break editing */ } }
      })
    ];
    ed.view = new CM.EditorView({ doc: ta.value || "", extensions, parent: host });
    ed.refresh = () => { ed.ta.value = ed.view.state.doc.toString(); };
    EDITORS[id] = ed;
    return ed;
  }

  function setText(id, text) {
    const ed = EDITORS[id];
    if (!ed) { const ta = $(id); if (ta) ta.value = text || ""; return; }
    ed.view.dispatch({ changes: { from: 0, to: ed.view.state.doc.length, insert: text || "" } });
    ed.ta.value = text || "";
  }

  function insert(id, text) {
    const ed = EDITORS[id];
    if (!ed) return false;
    const sel = ed.view.state.selection.main;
    ed.view.dispatch({ changes: { from: sel.from, to: sel.to, insert: text }, selection: { anchor: sel.from + text.length } });
    ed.ta.value = ed.view.state.doc.toString();
    ed.view.focus();
    return true;
  }

  function setDecode(id, on) {
    const ed = EDITORS[id];
    if (!ed) return false;
    ed.decode = !!on;
    ed.view.dispatch({ effects: bumpEffect.of(null) });
    return ed.decode;
  }
  function toggleDecode(id) { const ed = EDITORS[id]; return ed ? setDecode(id, !ed.decode) : false; }

  // Line wrapping — reconfigure the wrap compartment in place (no editor rebuild).
  function setWrap(id, on) {
    const ed = EDITORS[id];
    if (!ed || !ed.wrapC) return false;
    ed.wrap = !!on;
    ed.view.dispatch({ effects: ed.wrapC.reconfigure(ed.wrap ? CM.EditorView.lineWrapping : []) });
    return ed.wrap;
  }
  function toggleWrap(id) { const ed = EDITORS[id]; return ed ? setWrap(id, !ed.wrap) : false; }
  function isWrapped(id) { const ed = EDITORS[id]; return ed ? !!ed.wrap : false; }

  // Drop every cached label (incl. negatives) and re-resolve — used when the
  // label predicate changes so live lookups run again against the new property.
  function clearLabels(id) {
    const ed = EDITORS[id];
    if (!ed) return;
    ed.labels.clear();
    ed.pending.clear();
    if (ed.decode) renderDecorations(ed);
  }

  window.PlaygroundEditor = { enhance, setText, insert, setDecode, toggleDecode, setWrap, toggleWrap, isWrapped, clearLabels, editors: EDITORS, KEYWORD_INFO, __chips: chipsFor };
})();
