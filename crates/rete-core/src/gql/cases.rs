//! The feature cases: one list that the tests run and the documentation's
//! feature table is generated from (`docs/gql.md`, between the
//! `gql-matrix` markers). A feature is "supported" only if a case here
//! translates and, where it says how many rows, returns them from the fixture
//! file; a feature is "refused" only if a case here is refused with the words
//! it names. Add a case, run `RETE_UPDATE_GQL_MATRIX=1 cargo test -p rete-core
//! --lib gql::tests::matrix`, and the page follows.

use std::fmt::Write as _;

/// What a case must do.
pub(super) enum Expect {
    /// Translates; the SPARQL contains `has`; with `rows`, it runs on the
    /// fixture and returns that many rows.
    Ok {
        has: &'static str,
        rows: Option<usize>,
    },
    /// Refused as unsupported, with a message containing `says`.
    Refused { says: &'static str },
}

pub(super) struct Case {
    pub group: &'static str,
    pub feature: &'static str,
    pub query: &'static str,
    pub expect: Expect,
    /// One line for the table: how it is read, or why it is refused.
    pub note: &'static str,
}

const fn ok(
    group: &'static str,
    feature: &'static str,
    query: &'static str,
    has: &'static str,
    rows: Option<usize>,
    note: &'static str,
) -> Case {
    Case {
        group,
        feature,
        query,
        expect: Expect::Ok { has, rows },
        note,
    }
}

const fn no(
    group: &'static str,
    feature: &'static str,
    query: &'static str,
    says: &'static str,
    note: &'static str,
) -> Case {
    Case {
        group,
        feature,
        query,
        expect: Expect::Refused { says },
        note,
    }
}

const S: &str = "Statements";
const P: &str = "Patterns";
const E: &str = "Expressions";
const F: &str = "Functions";
const R: &str = "RETURN and what follows it";
const U: &str = "Combining queries";
const W: &str = "Writes and schema";

pub(super) const CASES: &[Case] = &[
    // ----------------------------------------------------------- statements
    ok(S, "`MATCH`", "MATCH (p:Person) RETURN p", "?p <http://www.w3.org/1999/02/22-rdf-syntax-ns#type> <http://ex/Person>", Some(3), "a basic graph pattern"),
    ok(S, "several `MATCH` statements", "MATCH (p:Person) MATCH (p)-[:knows]->(f) RETURN p, f", "?p <http://ex/knows> ?f", Some(3), "joined on the shared variables"),
    ok(S, "`OPTIONAL MATCH`", "MATCH (p:Person) OPTIONAL MATCH (p)-[:worksFor]->(c) RETURN p, c", "OPTIONAL {", Some(3), "an `OPTIONAL` block; no match leaves the column NULL"),
    ok(S, "`LET`", "MATCH (p:Person) LET n = upper(p.name) RETURN n", "BIND(", Some(3), "`BIND`"),
    ok(S, "`FILTER` statement", "MATCH (p:Person) FILTER p.age > 30 RETURN p", "FILTER(", Some(1), "`FILTER`, wherever it stands between statements"),
    ok(S, "`USE` a graph", "USE <http://ex/g> MATCH (a)-[:knows]->(b) RETURN a", "GRAPH <http://ex/g> {", None, "`GRAPH <iri> { … }`; the graph is named by its IRI"),
    no(S, "`FOR` (list iteration)", "MATCH (p:Person) FOR x IN [1, 2] RETURN x", "FOR is not supported", "RDF has no list values to iterate"),
    no(S, "`WITH` and `NEXT` (chained queries)", "MATCH (n) WITH n RETURN n", "WITH is not supported", "chain `MATCH`, `LET` and `FILTER` before one `RETURN`"),
    no(S, "`CALL` and `YIELD`", "CALL foo() YIELD x RETURN x", "CALL is not supported", "there are no procedures over a file"),
    no(S, "query parameters", "MATCH (n {name: $x}) RETURN n", "query parameters", "write the value in the query"),
    // -------------------------------------------------------------- patterns
    ok(P, "node label", "MATCH (n:Person) RETURN n", "<http://ex/Person>", Some(3), "`rdf:type` (or the type predicate the file was built with)"),
    ok(P, "label conjunction `A&B`", "MATCH (n:Person&Company) RETURN n", "<http://ex/Company>", Some(0), "both types"),
    ok(P, "label disjunction `A|B`", "MATCH (n:Person|Company) RETURN n", "UNION", Some(4), "either type"),
    ok(P, "node with no label", "MATCH (n) WHERE n = <http://ex/acme> RETURN n", "FILTER(", Some(1), "every subject and non-literal object; give it a label, an edge or a property to make it cheap"),
    ok(P, "edge, forward, reverse and either way", "MATCH (a)-[:knows]-(b) RETURN a, b", "UNION", Some(6), "`-[:p]->`, `<-[:p]-`, `-[:p]-`, `~[:p]~`"),
    ok(P, "edge label disjunction", "MATCH (a)-[:knows|worksFor]->(b) RETURN b", "|", Some(4), "a property-path alternative"),
    ok(P, "edge variable and `type(e)`", "MATCH (a)-[e]->(b:Company) RETURN type(e) AS t", "FILTER(!isLiteral(", Some(2), "`?a ?e ?b`; the variable is the predicate"),
    ok(P, "quantifier `+` and `*`", "MATCH (a)-[:knows]->+(b) RETURN DISTINCT b", "+ ?b", Some(2), "a property path: one row per pair of end nodes"),
    ok(P, "quantifier `?`", "MATCH (a)-[:knows]->?(b) RETURN b", "?", None, "zero or one step"),
    ok(P, "quantifier `{m,n}`", "MATCH (a)-[:knows]->{1,2}(b) RETURN b", "/", None, "one row per walk, up to 16 steps"),
    ok(P, "quantifier `{m,}` and Cypher's `*m..n`", "MATCH (a)-[:knows*1..2]->(b) RETURN b", "/", None, "as `{m,n}`"),
    ok(P, "property map `{k: v}`", "MATCH (n {name: 'Alice'}) RETURN n", "\"Alice\"", Some(1), "a triple with a literal object"),
    ok(P, "`WHERE` inside a node", "MATCH (n:Person WHERE n.age > 30) RETURN n", "FILTER(", Some(1), "a `FILTER`"),
    ok(P, "several paths", "MATCH (a)-[:knows]->(b), (b)-[:worksFor]->(c) RETURN c", "?b <http://ex/worksFor> ?c", Some(2), "joined on shared variables"),
    no(P, "label negation `!A`", "MATCH (n:!Person) RETURN n", "label negation", "no negation over classes"),
    no(P, "label wildcard `%`", "MATCH (n:%) RETURN n", "label wildcard", "leave the label out"),
    no(P, "mixed `&` and `|` in one label expression", "MATCH (n:Person&Company|Person) RETURN n", "mixing & and |", "write one operator"),
    no(P, "edge with two labels `A&B`", "MATCH (a)-[:knows&worksFor]->(b) RETURN b", "an edge with two labels", "a triple has one predicate"),
    no(P, "path variable `p = …`", "MATCH p = (a)-[:knows]->(b) RETURN p", "path variables", "property paths do not return the path"),
    no(P, "path modes `TRAIL`, `ACYCLIC`, `SIMPLE`", "MATCH TRAIL (a)-[:knows]->+(b) RETURN b", "path modes", "no walk is ever returned to filter"),
    no(P, "search prefixes `ANY`, `ALL SHORTEST`, …", "MATCH ANY SHORTEST (a)-[:knows]->+(b) RETURN b", "search prefixes", "`->+` already answers reachability, like `ANY`"),
    no(P, "parenthesized path pattern `((a)-[]->(b)){n}`", "MATCH ((a)-[:knows]->(b)){2} RETURN b", "parenthesized path patterns", "quantify a single edge"),
    no(P, "edge properties `[e {k: v}]`, `e.k`", "MATCH (a)-[:knows {since: 2020}]->(b) RETURN b", "edge", "a triple has no properties of its own"),
    no(P, "returning an edge", "MATCH (a)-[e:knows]->(b) RETURN e", "edge", "a triple has no identity; `type(e)` is its predicate"),
    // ----------------------------------------------------------- expressions
    ok(E, "`AND`, `OR`, `XOR`, `NOT`", "MATCH (p:Person) WHERE p.age > 20 AND NOT p.age > 30 RETURN p", "&&", Some(1), "`&&`, `||`, `!`"),
    ok(E, "comparisons", "MATCH (p:Person) WHERE p.age >= 28 RETURN p", ">=", Some(2), "RDF term comparison: `n.name = 'Ada'` does not match `\"Ada\"@en`"),
    ok(E, "`IS NULL`, `IS NOT NULL`", "MATCH (p:Person) WHERE p.age IS NULL RETURN p", "!BOUND(", Some(1), "`BOUND`: a property the node lacks is NULL"),
    ok(E, "`IN [ … ]`", "MATCH (p:Person) WHERE p.name IN ['Bob', 'Carol'] RETURN p", " IN (", Some(2), "a list literal after `IN` only"),
    ok(E, "`STARTS WITH`, `ENDS WITH`, `CONTAINS`", "MATCH (p:Person) WHERE p.name CONTAINS 'ar' RETURN p", "CONTAINS(", Some(1), "on the lexical form"),
    ok(E, "arithmetic `+ - * /`", "MATCH (p:Person) RETURN p.age + 1 AS next", "+ 1", Some(3), "SPARQL arithmetic"),
    ok(E, "string concatenation `||`", "MATCH (p:Person) RETURN p.name || '!' AS s", "CONCAT(", Some(3), "`CONCAT`"),
    ok(E, "typed literals `DATE`, `DATETIME`", "MATCH (p:Person) WHERE p.age > 0 RETURN DATE '2020-01-02' AS d", "XMLSchema#date", Some(2), "an `xsd` typed literal"),
    ok(E, "`<iri>` as a value", "MATCH (n) WHERE n = <http://ex/acme> RETURN n", "<http://ex/acme>", Some(1), "an extension: an IRI is a value in RDF"),
    no(E, "`CASE`", "MATCH (n) RETURN CASE WHEN true THEN 1 END", "CASE is not supported", "use `coalesce`, or SPARQL `IF`"),
    no(E, "`EXISTS { … }` predicate", "MATCH (n) WHERE EXISTS { MATCH (n)-[:knows]->(m) } RETURN n", "EXISTS is not supported", "use `OPTIONAL MATCH` and `IS NOT NULL`, or SPARQL `FILTER EXISTS`"),
    no(E, "`CAST`", "MATCH (n) RETURN CAST(n.age AS STRING)", "CAST is not supported", "RDF values carry their datatype already"),
    no(E, "modulo `%`", "MATCH (p:Person) RETURN p.age % 2", "modulo", "SPARQL has no modulo operator"),
    no(E, "list values and `IN` over a variable", "MATCH (n) RETURN [1, 2]", "list values", "RDF has no list values"),
    no(E, "`IS TYPED`, `IS DIRECTED`, `IS LABELED`, …", "MATCH (n) WHERE n IS LABELED Person RETURN n", "not supported", "only `IS [NOT] NULL`"),
    // ------------------------------------------------------------- functions
    ok(F, "`count(*)`, `count(x)`", "MATCH (p:Person) RETURN count(*) AS c", "COUNT(*)", Some(1), "`COUNT`"),
    ok(F, "`count(DISTINCT x)`", "MATCH (p:Person)-[:knows]->(f) RETURN count(DISTINCT f) AS c", "COUNT(DISTINCT", Some(1), "`COUNT(DISTINCT …)`"),
    ok(F, "`sum`, `avg`, `min`, `max`", "MATCH (p:Person) RETURN sum(p.age) AS s, avg(p.age) AS a, min(p.age) AS lo, max(p.age) AS hi", "SUM(", Some(1), "the other `RETURN` columns are the `GROUP BY` keys"),
    ok(F, "`upper`, `lower`, `char_length`, `trim`, `ltrim`, `rtrim`, `left`, `right`, `substring`", "MATCH (p:Person) RETURN left(p.name, 2) AS l", "SUBSTR(", Some(3), "SPARQL string functions"),
    ok(F, "`abs`, `ceil`, `floor`, `round`", "MATCH (p:Person) RETURN abs(p.age) AS a", "ABS(", Some(3), "SPARQL numeric functions"),
    ok(F, "`coalesce`", "MATCH (p:Person) RETURN coalesce(p.age, 0) AS a", "COALESCE(", Some(3), "`COALESCE`"),
    ok(F, "`element_id`, `str`, `lang`", "MATCH (p:Person) RETURN element_id(p) AS id", "STR(", Some(3), "the IRI as a string; the lexical form; the language tag"),
    no(F, "`labels()`", "MATCH (n) RETURN labels(n)", "labels() is not supported", "match the class instead: `(n:Person)`"),
    no(F, "`collect_list`, `size`, `path_length`, `nodes`, `edges`, …", "MATCH (n) RETURN collect_list(n)", "function collect_list() is not supported", "no list values, no paths"),
    // ----------------------------------------------------------------- return
    ok(R, "`RETURN` items and `AS`", "MATCH (p:Person) RETURN p.name AS who", "AS ?who", Some(3), "a column `n.name` is named `n_name`; `AS` picks the name"),
    ok(R, "`RETURN DISTINCT`", "MATCH (p:Person)-[:knows]->(f) RETURN DISTINCT f", "SELECT DISTINCT", Some(2), "`SELECT DISTINCT`"),
    ok(R, "`RETURN *`", "MATCH (a)-[:knows]->(b) RETURN *", "SELECT", Some(3), "every variable of the pattern"),
    ok(R, "`GROUP BY`", "MATCH (p:Person)-[:knows]->(f) RETURN upper(p.name) AS u, count(*) AS c GROUP BY u", "GROUP BY", Some(2), "without it, the non-aggregate columns are the keys"),
    ok(R, "`ORDER BY`", "MATCH (p:Person) RETURN p.name ORDER BY p.name DESC", "ORDER BY DESC(", Some(3), "`ASC` / `DESC`"),
    ok(R, "`OFFSET`, `SKIP`", "MATCH (p:Person) RETURN p.name ORDER BY p.name OFFSET 1", "OFFSET 1", Some(2), "`OFFSET`"),
    ok(R, "`LIMIT`", "MATCH (p:Person) RETURN p.name LIMIT 2", "LIMIT 2", Some(2), "`LIMIT`"),
    no(R, "`NULLS FIRST`, `NULLS LAST`", "MATCH (p:Person) RETURN p.name ORDER BY p.name NULLS FIRST", "NULLS FIRST", "SPARQL puts unbound first"),
    no(R, "`KEEP` (path-pattern keep clause)", "MATCH (a)-[:knows]->(b) KEEP ALL RETURN b", "KEEP is not supported", "no path modes"),
    // ----------------------------------------------------------------- union
    ok(U, "`UNION`", "MATCH (p:Person) RETURN p.name AS n UNION MATCH (c:Company) RETURN c.name AS n", "UNION", Some(4), "`UNION` removes duplicates"),
    ok(U, "`UNION ALL`", "MATCH (p:Person) RETURN p.name AS n UNION ALL MATCH (c:Company) RETURN c.name AS n", "UNION", Some(4), "keeps them"),
    no(U, "`EXCEPT`, `INTERSECT`, `OTHERWISE`", "MATCH (p:Person) RETURN p EXCEPT MATCH (c:Company) RETURN c", "EXCEPT between queries is not supported", "write SPARQL `MINUS` or `FILTER NOT EXISTS`"),
    // ---------------------------------------------------------------- writes
    no(W, "`INSERT`", "INSERT (:Person {name: 'x'})", "INSERT: a .rete file is read-only", "a `.rete` file is immutable"),
    no(W, "`SET`", "MATCH (n) SET n.x = 1", "SET: a .rete file is read-only", "as above"),
    no(W, "`REMOVE`", "MATCH (n) REMOVE n.x", "REMOVE: a .rete file is read-only", "as above"),
    no(W, "`DELETE`, `DETACH DELETE`", "MATCH (n) DELETE n", "DELETE: a .rete file is read-only", "as above"),
    no(W, "`CREATE`, `MERGE`", "CREATE (:Person)", "CREATE: a .rete file is read-only", "as above"),
];

/// Where rete's reading of GQL differs from the standard's, and why.
pub(super) const DEVIATIONS: &[&str] = &[
    "**Nodes are RDF terms.** A node is an IRI or a blank node, an edge is a triple whose object is not a literal, and a property is a triple whose object is a literal. `MATCH (n)` is every subject and every non-literal object, so the classes of an `rdf:type` triple are nodes too.",
    "**A property can have several values.** A node with two `name` triples gives two rows. A property graph allows one value per key.",
    "**A missing property is NULL; a NULL column is absent from the row.** A client sees an unbound variable, as in SPARQL.",
    "**Unbounded quantifiers answer reachability.** `->+` and `->*` give one row per pair of end nodes, however many paths join them, which is the standard's `ANY` and not its default of every path. A bounded `{m,n}` gives one row per walk, as the standard does, up to 16 steps.",
    "**Values compare as RDF terms.** `n.name = 'Ada'` does not match `\"Ada\"@en`; `str(n.name) = 'Ada'` does. Numbers of different datatypes compare by value, as in SPARQL.",
    "**Names come from the file.** A label is looked up among the file's classes and an edge label or property among its predicates, by the IRI's local name, case and punctuation ignored. A standard-conforming graph has declared labels; an RDF file does not, and the lookup says what it found when it is ambiguous or empty.",
    "**Column names.** `RETURN n.name` is a column `n_name`, not `n.name`; `AS` picks any name.",
    "**`type(e)` and `element_id(n)`** are not in the standard under those names; they give an edge's predicate and a node's IRI.",
    "**Graphs are named by IRI.** `USE <http://…>` replaces the standard's catalog graph names.",
    "**A result is a table, not a graph.** `RETURN` of a whole node gives its IRI or blank node label.",
    "**`ORDER BY` follows SPARQL's term order**, with unbound first; `NULLS FIRST` and `NULLS LAST` are refused rather than ignored.",
    "**Statements run in the order written, as one query.** `LET` and `FILTER` between `MATCH` statements are joined and filtered together by the SPARQL planner, which may reorder them; the answer is the same set of rows.",
];

/// The feature table as Markdown, from [`CASES`].
pub(super) fn render() -> String {
    let supported = CASES
        .iter()
        .filter(|c| matches!(c.expect, Expect::Ok { .. }))
        .count();
    let refused = CASES.len() - supported;
    let mut out = String::new();
    let _ = writeln!(
        out,
        "{supported} features are supported and {refused} are refused, each by name. \
         Every row is a test: the query shown is translated (and, for a supported feature, run \
         on a small graph) and a refused one must fail with the words in the last column.\n"
    );
    let mut groups: Vec<&str> = Vec::new();
    for c in CASES {
        if !groups.contains(&c.group) {
            groups.push(c.group);
        }
    }
    for g in groups {
        let _ = writeln!(out, "### {g}\n");
        let _ = writeln!(out, "| Feature | Example | Status | Reading |");
        let _ = writeln!(out, "|---|---|---|---|");
        for c in CASES.iter().filter(|c| c.group == g) {
            let status = match c.expect {
                Expect::Ok { .. } => "supported",
                Expect::Refused { .. } => "refused",
            };
            let q = c.query.replace('|', "\\|").replace('\n', " ");
            let _ = writeln!(
                out,
                "| {} | `{q}` | {status} | {} |",
                c.feature.replace('|', "\\|"),
                c.note.replace('|', "\\|")
            );
        }
        let _ = writeln!(out);
    }
    let _ = writeln!(out, "### Where rete's reading differs from the standard\n");
    for d in DEVIATIONS {
        let _ = writeln!(out, "- {d}");
    }
    out
}
