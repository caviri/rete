# GQL

GQL (ISO/IEC 39075:2024) is the ISO query language for property graphs, the
standard version of Cypher's `MATCH`. Rete reads its read-only part: a GQL
query is translated to SPARQL and run by the same engine, so it gets the same
indexes, lazy range reads, limits and options as the SPARQL it becomes.

```text
MATCH (p:Person)-[:knows]->(f:Person)
WHERE p.age > 30
RETURN p.name AS who, count(f) AS friends
ORDER BY friends DESC
LIMIT 10
```

Most clients run it, and every one can show the SPARQL first:

| Where | Run | Translation only |
|---|---|---|
| CLI | `rete gql graph.rete "MATCH …"` (a path or an `https://` URL) | `rete gql graph.rete "MATCH …" --to-sparql` (or `--explain`) |
| Python | `g.gql("MATCH …")`, `g.gql_df(…)` | `g.gql_to_sparql(…)` |
| JavaScript | `g.gql("MATCH …")`, `g.gqlRows(…)` | `g.gqlToSparql(…)` |
| R | `rete_gql(g, "MATCH …")` | `rete_gql_to_sparql(g, …)` |
| Java | `rete.gql(file, "MATCH …")`, `rete.gql("MATCH …")` on an open file | `rete.gqlToSparql(…)` |
| Claude Desktop | the `gql_query` tool | the answer's `sparql` |
| rete-server | `POST /api/gql`, the `gql_query` MCP tool | the answer's `sparql` |
| Playground | the GQL tab, the `run_gql` WebMCP tool | the box under the editor |
| Rust | `rete_core::eval_gql(&rete, q)` | `rete_core::gql_to_sparql(&rete, q)` |

Results are the same rows a SPARQL `SELECT` gives, one column per `RETURN`
item. Every option of a SPARQL query applies: `--entail` / `reason`,
`--union-default-graph`, the limits (`--max-result-rows`, `--timeout-s`, …),
`--quoted-triple-syntax`, `SERVICE` files and the memory budget. A query past a
limit stops with the same named error. The SPARQL it emits has no quoted
triples, so it reads the same under the RDF 1.2 default and under
`rdf-star`.

The DuckDB extension and the Retelens browser extension do not take GQL. The
extension in DuckDB is a table function inside SQL, and a GQL query's columns
are not known until it is translated, which a table function needs up front.
Retelens's console is a SPARQL box over the file on the page; a GQL tab there
would need its own names and examples, and the playground already has them.

## RDF as a property graph

A node is an IRI or a blank node. An edge is a triple whose object is not a
literal. A property is a triple whose object is a literal.

| GQL | SPARQL |
|---|---|
| `(n:Person)` | `?n rdf:type <…Person>` |
| `(n:Person&Agent)`, `(n:Person\|Agent)` | both types; either type |
| `(a)-[:knows]->(b)`, `(a)<-[:knows]-(b)` | `?a <…knows> ?b`, `?b <…knows> ?a` |
| `(a)-[:knows]-(b)` | either direction |
| `(a)-[e]->(b)` | `?a ?e ?b` with `?b` not a literal; `type(e)` is the predicate |
| `-[:knows]->{1,3}`, `->+`, `->*`, `-[:knows*]->` | property paths |
| `(n {name: 'Ada'})` | `?n <…name> "Ada"` |
| `n.name` | `OPTIONAL { ?n <…name> ?n_name }` |
| `OPTIONAL MATCH …` | `OPTIONAL { … }` |
| `LET x = …`, `FILTER …` | `BIND`, `FILTER` |
| `USE <http://example.org/g> MATCH …` | `GRAPH <http://example.org/g> { … }` |

A property the node does not have is NULL, as in GQL. A column `n.name` is
named `n_name`. Use `AS` to pick a column name.

A property with several values gives one row per value. RDF allows this, and a
property graph does not.

A node pattern with nothing else on it, as in `MATCH (n) RETURN n`, lists every
subject and every non-literal object. Even with a `LIMIT`, that reads the whole
index. Give the node a label, an edge or a property to make it cheap.
`WHERE n = <iri>` is answered with one lookup.

## Names

You don't configure anything per dataset. Each bare name is looked up in the
file:

- A label (`:Person`) is matched against the classes in the file's schema
  section.
- An edge label or a property (`:knows`, `.name`) is matched against the
  file's predicates.

The match is on the IRI's local name, the part after the last `#` or `/`. An
exact match is tried first. If there is none, case and punctuation are
ignored, so `:KNOWS` finds `knows` and `:DEPENDS_ON` finds `dependsOn`. Where
a vocabulary also gives human labels (the playground has them for datasets
whose IRIs are opaque, like Wikidata's `P106`), a label such as `occupation`
names the IRI.

If a name matches nothing, or matches more than one IRI, the query fails and
the error lists what it found. A file that has both `ex:name` and
`schema:name` can't answer `n.name`. Write the one you mean in backticks:

```text
MATCH (c:`http://schema.org/Organization`) RETURN c.`schema:name`
```

A backticked name with a `:` is used as written, or as a prefixed name when the
prefix is one of `rdf`, `rdfs`, `owl`, `xsd`, `skos`, `dc`, `dcterms`/`dct`,
`foaf`, `schema`, `prov`, `dcat`, `void`, `sh`, `geo`, `wd` or `wdt`.
`<http://…>` also works anywhere a name or a value goes.

Bare names are resolved against the default graph's classes and the file's
predicates. A class used only inside named graphs needs its IRI written out.

[Cypher](compatibility.md#could-it-speak-cypher-too) (`rete cypher`, the
playground's Cypher tab) resolves a bare name with the same routine, and
reports an unknown or ambiguous one in the same words: ``no label named
`Persn` in this file's schema (did you mean: Person)``. The two languages keep
their own parsers, because their grammars differ (Cypher's `[:R*]` and `:A:B`,
GQL's label expressions and quantifiers), but a name never means one thing in
one tab and another in the other.

## What is supported

The table below is generated from the test cases, so it cannot drift from what
the translator does. A feature is listed as supported only when its example
translates and runs on a small graph; it is listed as refused only when the
example fails with an error that names it. Anything else fails with a syntax
error or an unsupported-feature error.

The cases run on a graph of a few people and a company, so a row says that the
translation is right for its shape, not that every dataset answers fast: a
query that reads a whole relation reads it.

<!-- gql-matrix:start (generated by cargo test -p rete-core gql::tests::matrix_in_docs_is_current; do not edit) -->

45 features are supported and 30 are refused, each by name. Every row is a test: the query shown is translated (and, for a supported feature, run on a small graph) and a refused one must fail with an error that names it.

### Statements

| Feature | Example | Status | Reading |
|---|---|---|---|
| `MATCH` | `MATCH (p:Person) RETURN p` | supported | a basic graph pattern |
| several `MATCH` statements | `MATCH (p:Person) MATCH (p)-[:knows]->(f) RETURN p, f` | supported | joined on the shared variables |
| `OPTIONAL MATCH` | `MATCH (p:Person) OPTIONAL MATCH (p)-[:worksFor]->(c) RETURN p, c` | supported | an `OPTIONAL` block; no match leaves the column NULL |
| `LET` | `MATCH (p:Person) LET n = upper(p.name) RETURN n` | supported | `BIND` |
| `FILTER` statement | `MATCH (p:Person) FILTER p.age > 30 RETURN p` | supported | `FILTER`, wherever it stands between statements |
| `USE` a graph | `USE <http://ex/g> MATCH (a)-[:knows]->(b) RETURN a` | supported | `GRAPH <iri> { … }`; the graph is named by its IRI |
| `FOR` (list iteration) | `MATCH (p:Person) FOR x IN [1, 2] RETURN x` | refused | RDF has no list values to iterate |
| `WITH` and `NEXT` (chained queries) | `MATCH (n) WITH n RETURN n` | refused | chain `MATCH`, `LET` and `FILTER` before one `RETURN` |
| `CALL` and `YIELD` | `CALL foo() YIELD x RETURN x` | refused | there are no procedures over a file |
| query parameters | `MATCH (n {name: $x}) RETURN n` | refused | write the value in the query |

### Patterns

| Feature | Example | Status | Reading |
|---|---|---|---|
| node label | `MATCH (n:Person) RETURN n` | supported | `rdf:type` (or the type predicate the file was built with) |
| label conjunction `A&B` | `MATCH (n:Person&Company) RETURN n` | supported | both types |
| label disjunction `A\|B` | `MATCH (n:Person\|Company) RETURN n` | supported | either type |
| node with no label | `MATCH (n) WHERE n = <http://ex/acme> RETURN n` | supported | every subject and non-literal object; give it a label, an edge or a property to make it cheap |
| edge, forward, reverse and either way | `MATCH (a)-[:knows]-(b) RETURN a, b` | supported | `-[:p]->`, `<-[:p]-`, `-[:p]-`, `~[:p]~` |
| edge label disjunction | `MATCH (a)-[:knows\|worksFor]->(b) RETURN b` | supported | a property-path alternative |
| edge variable and `type(e)` | `MATCH (a)-[e]->(b:Company) RETURN type(e) AS t` | supported | `?a ?e ?b`; the variable is the predicate |
| quantifier `+` and `*` | `MATCH (a)-[:knows]->+(b) RETURN DISTINCT b` | supported | a property path: one row per pair of end nodes |
| quantifier `?` | `MATCH (a)-[:knows]->?(b) RETURN b` | supported | zero or one step |
| quantifier `{m,n}` | `MATCH (a)-[:knows]->{1,2}(b) RETURN b` | supported | one row per walk, up to 16 steps |
| quantifier `{m,}` and Cypher's `*m..n` | `MATCH (a)-[:knows*1..2]->(b) RETURN b` | supported | as `{m,n}` |
| property map `{k: v}` | `MATCH (n {name: 'Alice'}) RETURN n` | supported | a triple with a literal object |
| `WHERE` inside a node | `MATCH (n:Person WHERE n.age > 30) RETURN n` | supported | a `FILTER` |
| several paths | `MATCH (a)-[:knows]->(b), (b)-[:worksFor]->(c) RETURN c` | supported | joined on shared variables |
| label negation `!A` | `MATCH (n:!Person) RETURN n` | refused | no negation over classes |
| label wildcard `%` | `MATCH (n:%) RETURN n` | refused | leave the label out |
| mixed `&` and `\|` in one label expression | `MATCH (n:Person&Company\|Person) RETURN n` | refused | write one operator |
| edge with two labels `A&B` | `MATCH (a)-[:knows&worksFor]->(b) RETURN b` | refused | a triple has one predicate |
| path variable `p = …` | `MATCH p = (a)-[:knows]->(b) RETURN p` | refused | property paths do not return the path |
| path modes `TRAIL`, `ACYCLIC`, `SIMPLE` | `MATCH TRAIL (a)-[:knows]->+(b) RETURN b` | refused | no walk is ever returned to filter |
| search prefixes `ANY`, `ALL SHORTEST`, … | `MATCH ANY SHORTEST (a)-[:knows]->+(b) RETURN b` | refused | `->+` already answers reachability, like `ANY` |
| parenthesized path pattern `((a)-[]->(b)){n}` | `MATCH ((a)-[:knows]->(b)){2} RETURN b` | refused | quantify a single edge |
| edge properties `[e {k: v}]`, `e.k` | `MATCH (a)-[:knows {since: 2020}]->(b) RETURN b` | refused | a triple has no properties of its own |
| returning an edge | `MATCH (a)-[e:knows]->(b) RETURN e` | refused | a triple has no identity; `type(e)` is its predicate |

### Expressions

| Feature | Example | Status | Reading |
|---|---|---|---|
| `AND`, `OR`, `XOR`, `NOT` | `MATCH (p:Person) WHERE p.age > 20 AND NOT p.age > 30 RETURN p` | supported | `&&`, `\|\|`, `!` |
| comparisons | `MATCH (p:Person) WHERE p.age >= 28 RETURN p` | supported | RDF term comparison: `n.name = 'Ada'` does not match `"Ada"@en` |
| `IS NULL`, `IS NOT NULL` | `MATCH (p:Person) WHERE p.age IS NULL RETURN p` | supported | `BOUND`: a property the node lacks is NULL |
| `IN [ … ]` | `MATCH (p:Person) WHERE p.name IN ['Bob', 'Carol'] RETURN p` | supported | a list literal after `IN` only |
| `STARTS WITH`, `ENDS WITH`, `CONTAINS` | `MATCH (p:Person) WHERE p.name CONTAINS 'ar' RETURN p` | supported | on the lexical form |
| arithmetic `+ - * /` | `MATCH (p:Person) RETURN p.age + 1 AS next` | supported | SPARQL arithmetic |
| string concatenation `\|\|` | `MATCH (p:Person) RETURN p.name \|\| '!' AS s` | supported | `CONCAT` |
| typed literals `DATE`, `DATETIME` | `MATCH (p:Person) WHERE p.age > 0 RETURN DATE '2020-01-02' AS d` | supported | an `xsd` typed literal |
| `<iri>` as a value | `MATCH (n) WHERE n = <http://ex/acme> RETURN n` | supported | an extension: an IRI is a value in RDF |
| `CASE` | `MATCH (n) RETURN CASE WHEN true THEN 1 END` | refused | use `coalesce`, or SPARQL `IF` |
| `EXISTS { … }` predicate | `MATCH (n) WHERE EXISTS { MATCH (n)-[:knows]->(m) } RETURN n` | refused | use `OPTIONAL MATCH` and `IS NOT NULL`, or SPARQL `FILTER EXISTS` |
| `CAST` | `MATCH (n) RETURN CAST(n.age AS STRING)` | refused | RDF values carry their datatype already |
| modulo `%` | `MATCH (p:Person) RETURN p.age % 2` | refused | SPARQL has no modulo operator |
| list values and `IN` over a variable | `MATCH (n) RETURN [1, 2]` | refused | RDF has no list values |
| `IS TYPED`, `IS DIRECTED`, `IS LABELED`, … | `MATCH (n) WHERE n IS LABELED Person RETURN n` | refused | only `IS [NOT] NULL` |

### Functions

| Feature | Example | Status | Reading |
|---|---|---|---|
| `count(*)`, `count(x)` | `MATCH (p:Person) RETURN count(*) AS c` | supported | `COUNT` |
| `count(DISTINCT x)` | `MATCH (p:Person)-[:knows]->(f) RETURN count(DISTINCT f) AS c` | supported | `COUNT(DISTINCT …)` |
| `sum`, `avg`, `min`, `max` | `MATCH (p:Person) RETURN sum(p.age) AS s, avg(p.age) AS a, min(p.age) AS lo, max(p.age) AS hi` | supported | the other `RETURN` columns are the `GROUP BY` keys |
| `upper`, `lower`, `char_length`, `trim`, `ltrim`, `rtrim`, `left`, `right`, `substring` | `MATCH (p:Person) RETURN left(p.name, 2) AS l` | supported | SPARQL string functions |
| `abs`, `ceil`, `floor`, `round` | `MATCH (p:Person) RETURN abs(p.age) AS a` | supported | SPARQL numeric functions |
| `coalesce` | `MATCH (p:Person) RETURN coalesce(p.age, 0) AS a` | supported | `COALESCE` |
| `element_id`, `str`, `lang` | `MATCH (p:Person) RETURN element_id(p) AS id` | supported | the IRI as a string; the lexical form; the language tag |
| `labels()` | `MATCH (n) RETURN labels(n)` | refused | match the class instead: `(n:Person)` |
| `collect_list`, `size`, `path_length`, `nodes`, `edges`, … | `MATCH (n) RETURN collect_list(n)` | refused | no list values, no paths |

### RETURN and what follows it

| Feature | Example | Status | Reading |
|---|---|---|---|
| `RETURN` items and `AS` | `MATCH (p:Person) RETURN p.name AS who` | supported | a column `n.name` is named `n_name`; `AS` picks the name |
| `RETURN DISTINCT` | `MATCH (p:Person)-[:knows]->(f) RETURN DISTINCT f` | supported | `SELECT DISTINCT` |
| `RETURN *` | `MATCH (a)-[:knows]->(b) RETURN *` | supported | every variable of the pattern |
| `GROUP BY` | `MATCH (p:Person)-[:knows]->(f) RETURN upper(p.name) AS u, count(*) AS c GROUP BY u` | supported | without it, the non-aggregate columns are the keys |
| `ORDER BY` | `MATCH (p:Person) RETURN p.name ORDER BY p.name DESC` | supported | `ASC` / `DESC` |
| `OFFSET`, `SKIP` | `MATCH (p:Person) RETURN p.name ORDER BY p.name OFFSET 1` | supported | `OFFSET` |
| `LIMIT` | `MATCH (p:Person) RETURN p.name LIMIT 2` | supported | `LIMIT` |
| `NULLS FIRST`, `NULLS LAST` | `MATCH (p:Person) RETURN p.name ORDER BY p.name NULLS FIRST` | refused | SPARQL puts unbound first |
| `KEEP` (path-pattern keep clause) | `MATCH (a)-[:knows]->(b) KEEP ALL RETURN b` | refused | no path modes |

### Combining queries

| Feature | Example | Status | Reading |
|---|---|---|---|
| `UNION` | `MATCH (p:Person) RETURN p.name AS n UNION MATCH (c:Company) RETURN c.name AS n` | supported | `UNION` removes duplicates |
| `UNION ALL` | `MATCH (p:Person) RETURN p.name AS n UNION ALL MATCH (c:Company) RETURN c.name AS n` | supported | keeps them |
| `EXCEPT`, `INTERSECT`, `OTHERWISE` | `MATCH (p:Person) RETURN p EXCEPT MATCH (c:Company) RETURN c` | refused | write SPARQL `MINUS` or `FILTER NOT EXISTS` |

### Writes and schema

| Feature | Example | Status | Reading |
|---|---|---|---|
| `INSERT` | `INSERT (:Person {name: 'x'})` | refused | a `.rete` file is immutable |
| `SET` | `MATCH (n) SET n.x = 1` | refused | as above |
| `REMOVE` | `MATCH (n) REMOVE n.x` | refused | as above |
| `DELETE`, `DETACH DELETE` | `MATCH (n) DELETE n` | refused | as above |
| `CREATE`, `MERGE` | `CREATE (:Person)` | refused | as above |

### Where rete's reading differs from the standard

- **Nodes are RDF terms.** A node is an IRI or a blank node, an edge is a triple whose object is not a literal, and a property is a triple whose object is a literal. `MATCH (n)` is every subject and every non-literal object, so the classes of an `rdf:type` triple are nodes too.
- **A property can have several values.** A node with two `name` triples gives two rows. A property graph allows one value per key.
- **A missing property is NULL; a NULL column is absent from the row.** A client sees an unbound variable, as in SPARQL.
- **Unbounded quantifiers answer reachability.** `->+` and `->*` give one row per pair of end nodes, however many paths join them, which is the standard's `ANY` and not its default of every path. A bounded `{m,n}` gives one row per walk, as the standard does, up to 16 steps.
- **Values compare as RDF terms.** `n.name = 'Ada'` does not match `"Ada"@en`; `str(n.name) = 'Ada'` does. Numbers of different datatypes compare by value, as in SPARQL.
- **Names come from the file.** A label is looked up among the file's classes and an edge label or property among its predicates, by the IRI's local name, case and punctuation ignored. A standard-conforming graph has declared labels; an RDF file does not, and the lookup says what it found when it is ambiguous or empty.
- **Column names.** `RETURN n.name` is a column `n_name`, not `n.name`; `AS` picks any name.
- **`type(e)` and `element_id(n)`** are not in the standard under those names; they give an edge's predicate and a node's IRI.
- **Graphs are named by IRI.** `USE <http://…>` replaces the standard's catalog graph names.
- **A result is a table, not a graph.** `RETURN` of a whole node gives its IRI or blank node label.
- **`ORDER BY` follows SPARQL's term order**, with unbound first; `NULLS FIRST` and `NULLS LAST` are refused rather than ignored.
- **Statements run in the order written, as one query.** `LET` and `FILTER` between `MATCH` statements are joined and filtered together by the SPARQL planner, which may reorder them; the answer is the same set of rows.

<!-- gql-matrix:end -->

An unbounded quantifier (`+`, `*`) answers reachability. You get one row per
pair of end nodes, like GQL's `ANY`, however many paths join them. A bounded
quantifier (`{1,3}`) gives one row per walk.

Values compare as RDF terms. `n.name = 'Ada'` does not match `"Ada"@en`. Write
`str(n.name) = 'Ada'` to compare the text alone.

## In the playground

The GQL tab sits next to SPARQL, Cypher and SQL. It is the SPARQL console in
another language: the query is translated in your browser, the SPARQL it ran is
shown under the editor and can be opened in the SPARQL console, and the result
goes through the same outputs, Cancel and History. The names under the editor
come from the dataset's schema, and the example chips are built from it: the
biggest class, a count, a property, the busiest relationship, the most linked
node, a reachability query and a two-step path. An error says what it could not
resolve and what the file has. A link keeps the query
(`#dataset=scholar&mode=gql&gq=MATCH …`), History reopens a run in the tab,
and the `run_gql` WebMCP tool runs a query for an agent and shows it in the
page.

## Cypher

[`rete cypher`](compatibility.md#could-it-speak-cypher-too) is the older, smaller
subset: it has no aggregates, `OPTIONAL MATCH` or `ORDER BY`. It stays, for
`--base` names and for the Cypher tab. For anything GQL does not cover, write
SPARQL: see [SPARQL support](sparql.md).
