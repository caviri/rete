use super::*;
use crate::file::Rete;
use crate::sparql::QueryOutput;

const FIXTURE: &str = r#"
@prefix ex: <http://ex/> .
@prefix schema: <http://schema.org/> .
ex:alice a ex:Person ; ex:name "Alice" ; ex:age 34 ; ex:knows ex:bob, ex:carol .
ex:bob   a ex:Person ; ex:name "Bob"   ; ex:age 28 ; ex:knows ex:carol .
ex:carol a ex:Person ; ex:name "Carol" ; ex:worksFor ex:acme ; ex:dependsOn ex:acme .
ex:acme  a ex:Company ; ex:name "Acme" .
"#;

fn fixture() -> Rete {
    file(FIXTURE)
}

fn file(ttl: &str) -> Rete {
    let quads = crate::ingest::parse_statements(ttl, "ttl").unwrap();
    let (image, _) = crate::ingest::assemble_dataset_quad(quads, &[]);
    let bytes = crate::build_record::finish_in_ram(image, None).unwrap();
    Rete::open(&bytes).unwrap()
}

fn vocab() -> Vocabulary {
    Vocabulary::new(
        ["<http://ex/Person>", "<http://ex/Company>"],
        [
            "<http://ex/knows>",
            "<http://ex/name>",
            "<http://ex/age>",
            "<http://ex/worksFor>",
            "<http://ex/dependsOn>",
            "<http://www.w3.org/1999/02/22-rdf-syntax-ns#type>",
        ],
    )
}

fn sparql(q: &str) -> String {
    gql_to_sparql_with(&vocab(), q).unwrap_or_else(|e| panic!("{q}\n→ {e}"))
}

/// The rows of a GQL query, each column as its N-Triples term ("" = NULL).
fn rows(rete: &Rete, q: &str) -> (Vec<String>, Vec<Vec<String>>) {
    let out = eval_gql(rete, q).unwrap_or_else(|e| {
        let s = gql_to_sparql(rete, q).unwrap_or_default();
        panic!("{q}\n→ {e}\nSPARQL:\n{s}")
    });
    match out {
        QueryOutput::Select(vars, bindings) => {
            let rows = bindings
                .iter()
                .map(|b| {
                    vars.iter()
                        .map(|v| b.get(v).cloned().unwrap_or_default())
                        .collect()
                })
                .collect();
            (vars, rows)
        }
        other => panic!("expected SELECT rows, got {other:?}"),
    }
}

fn col(rete: &Rete, q: &str) -> Vec<String> {
    let (_, r) = rows(rete, q);
    r.into_iter().map(|mut row| row.remove(0)).collect()
}

fn sorted(mut v: Vec<String>) -> Vec<String> {
    v.sort();
    v
}

// ------------------------------------------------------------ translation

#[test]
fn label_edge_and_property_become_triples() {
    let s = sparql("MATCH (p:Person)-[:knows]->(f) WHERE p.age > 30 RETURN p.name, f");
    assert!(
        s.contains("?p <http://www.w3.org/1999/02/22-rdf-syntax-ns#type> <http://ex/Person> ."),
        "{s}"
    );
    assert!(s.contains("?p <http://ex/knows> ?f ."), "{s}");
    // Required: the WHERE rejects a missing age.
    assert!(s.contains("?p <http://ex/age> ?p_age ."), "{s}");
    assert!(!s.contains("OPTIONAL { ?p <http://ex/age>"), "{s}");
    // Returned only: a missing name is NULL.
    assert!(
        s.contains("OPTIONAL { ?p <http://ex/name> ?p_name . }"),
        "{s}"
    );
    assert!(s.contains("FILTER((?p_age > 30))"), "{s}");
    assert!(s.starts_with("SELECT ?p_name ?f WHERE {"), "{s}");
}

#[test]
fn names_match_case_and_separators_loosely() {
    let s = sparql("MATCH (a)-[:KNOWS]->(b)-[:DEPENDS_ON]->(c) RETURN c");
    assert!(
        s.contains("<http://ex/knows>") && s.contains("<http://ex/dependsOn>"),
        "{s}"
    );
}

#[test]
fn unknown_and_ambiguous_names_are_errors() {
    let e = gql_to_sparql_with(&vocab(), "MATCH (n:Nope) RETURN n").unwrap_err();
    assert!(matches!(e, GqlError::Name(_)), "{e}");
    let two = Vocabulary::new(
        Vec::<String>::new(),
        ["<http://ex/name>", "<http://schema.org/name>"],
    );
    let e = gql_to_sparql_with(&two, "MATCH (n) RETURN n.name").unwrap_err();
    let msg = e.to_string();
    assert!(
        msg.contains("http://ex/name") && msg.contains("http://schema.org/name"),
        "{msg}"
    );
    // Backticks pick one.
    let s = gql_to_sparql_with(&two, "MATCH (n) RETURN n.`schema:name` AS name").unwrap();
    assert!(s.contains("<http://schema.org/name>"), "{s}");
}

#[test]
fn written_iris_need_no_vocabulary() {
    let empty = Vocabulary::default();
    let s = gql_to_sparql_with(
        &empty,
        "MATCH (n:`http://ex/Person`)-[:<http://ex/knows>]->(m) RETURN m",
    )
    .unwrap();
    assert!(
        s.contains("<http://ex/Person>") && s.contains("<http://ex/knows>"),
        "{s}"
    );
}

#[test]
fn quantifiers_become_property_paths() {
    assert!(sparql("MATCH (a)-[:knows]->+(b) RETURN b").contains("?a (<http://ex/knows>)+ ?b ."));
    assert!(sparql("MATCH (a)-[:knows]->*(b) RETURN b").contains("(<http://ex/knows>)* ?b"));
    assert!(sparql("MATCH (a)-[:knows*]->(b) RETURN b").contains("(<http://ex/knows>)+ ?b"));
    let s = sparql("MATCH (a)-[:knows]->{2,3}(b) RETURN b");
    assert!(
        s.contains("((<http://ex/knows>)/(<http://ex/knows>)|(<http://ex/knows>)/(<http://ex/knows>)/(<http://ex/knows>))")
            || s.contains("(((<http://ex/knows>)/(<http://ex/knows>))|((<http://ex/knows>)/(<http://ex/knows>)/(<http://ex/knows>)))"),
        "{s}"
    );
    assert!(sparql("MATCH (a)<-[:knows]-(b) RETURN b").contains("?b <http://ex/knows> ?a ."));
    assert!(sparql("MATCH (a)-[:knows]-(b) RETURN b").contains("UNION"));
}

#[test]
fn aggregates_group_by_the_other_columns() {
    let s = sparql(
        "MATCH (p:Person)-[:knows]->(f) RETURN p.name AS who, count(f) AS friends ORDER BY friends DESC LIMIT 5",
    );
    assert!(
        s.contains("SELECT ?who (COUNT(?f) AS ?friends) WHERE"),
        "{s}"
    );
    assert!(
        s.contains("BIND(?p_name AS ?who)") && s.contains("GROUP BY ?who"),
        "{s}"
    );
    assert!(
        s.contains("ORDER BY DESC(?friends)") && s.ends_with("LIMIT 5"),
        "{s}"
    );
}

#[test]
fn unsupported_gql_says_so() {
    for q in [
        "MATCH p = (a)-[:knows]->(b) RETURN p",
        "MATCH ANY SHORTEST (a)-[:knows]->+(b) RETURN b",
        "MATCH TRAIL (a)-[:knows]->+(b) RETURN b",
        "INSERT (:Person {name: 'x'})",
        "MATCH (a)-[e:knows]->(b) RETURN e",
        "MATCH (a)-[e:knows]->(b) RETURN e.since",
        "MATCH (a)-[:knows {since: 2020}]->(b) RETURN b",
        "MATCH (n) RETURN labels(n)",
        "MATCH (n) WITH n RETURN n",
    ] {
        match gql_to_sparql_with(&vocab(), q) {
            Err(GqlError::Unsupported(_)) => {}
            other => panic!("{q}: expected Unsupported, got {other:?}"),
        }
    }
}

#[test]
fn syntax_errors_carry_an_offset() {
    match gql_to_sparql_with(&vocab(), "MATCH (n RETURN n") {
        Err(GqlError::Syntax { offset, .. }) => assert_eq!(offset, 9),
        other => panic!("{other:?}"),
    }
}

#[test]
fn strings_are_escaped() {
    let s = sparql(r#"MATCH (n {name: 'say "hi"\n'}) RETURN n"#);
    assert!(s.contains(r#"?n <http://ex/name> "say \"hi\"\n" ."#), "{s}");
}

// ---------------------------------------------------------- against a file

#[test]
fn reads_its_names_from_the_file() {
    let rete = fixture();
    let v = Vocabulary::from_rete(&rete);
    assert!(v.classes().any(|c| c == "http://ex/Person"), "{v:?}");
    assert!(v.predicates().any(|p| p == "http://ex/knows"), "{v:?}");
}

#[test]
fn match_return_order() {
    let rete = fixture();
    assert_eq!(
        col(&rete, "MATCH (p:Person) RETURN p.name ORDER BY p.name"),
        ["\"Alice\"", "\"Bob\"", "\"Carol\""]
    );
}

#[test]
fn where_on_a_property() {
    let rete = fixture();
    assert_eq!(
        col(&rete, "MATCH (p:Person) WHERE p.age > 30 RETURN p.name"),
        ["\"Alice\""]
    );
}

#[test]
fn missing_property_is_null() {
    let rete = fixture();
    let (cols, r) = rows(
        &rete,
        "MATCH (p:Person) RETURN p.name, p.age ORDER BY p.name",
    );
    assert_eq!(cols, ["p_name", "p_age"]);
    assert_eq!(r[2], ["\"Carol\"".to_string(), String::new()]);
}

#[test]
fn count_per_group() {
    let rete = fixture();
    let (_, r) = rows(
        &rete,
        "MATCH (p:Person)-[:knows]->(f) RETURN p.name AS who, count(f) AS n ORDER BY n DESC",
    );
    assert_eq!(r[0][0], "\"Alice\"");
    assert!(r[0][1].starts_with("\"2\""), "{r:?}");
    assert_eq!(r.len(), 2);
}

#[test]
fn optional_match_keeps_the_row() {
    let rete = fixture();
    let (_, r) = rows(
        &rete,
        "MATCH (p:Person) OPTIONAL MATCH (p)-[:worksFor]->(c) RETURN p.name, c.name ORDER BY p.name",
    );
    assert_eq!(r.len(), 3);
    assert_eq!(r[0][1], "");
    assert_eq!(r[2][1], "\"Acme\"");
}

#[test]
fn bounded_and_unbounded_paths() {
    let rete = fixture();
    let reach = sorted(col(
        &rete,
        "MATCH (a {name: 'Alice'})-[:knows]->{1,2}(x) RETURN DISTINCT x.name",
    ));
    assert_eq!(reach, ["\"Bob\"", "\"Carol\""]);
    let cy = sorted(col(
        &rete,
        "MATCH (a)-[:KNOWS*]->(b) WHERE a = <http://ex/alice> RETURN DISTINCT b",
    ));
    assert_eq!(cy, ["<http://ex/bob>", "<http://ex/carol>"]);
}

#[test]
fn edge_variable_gives_the_predicate() {
    let rete = fixture();
    let (_, r) = rows(
        &rete,
        "MATCH (a)-[e]->(b:Company) RETURN a.name, type(e) AS t ORDER BY t",
    );
    assert_eq!(
        r,
        [
            ["\"Carol\"".to_string(), "<http://ex/dependsOn>".to_string()],
            ["\"Carol\"".to_string(), "<http://ex/worksFor>".to_string()],
        ]
    );
}

#[test]
fn let_and_filter() {
    let rete = fixture();
    assert_eq!(
        col(
            &rete,
            "MATCH (p:Person) LET n = upper(p.name) FILTER n STARTS WITH 'A' RETURN n"
        ),
        ["\"ALICE\""]
    );
}

#[test]
fn union_of_two_matches() {
    let rete = fixture();
    let all = sorted(col(
        &rete,
        "MATCH (p:Person) RETURN p.name AS n UNION MATCH (c:Company) RETURN c.`ex:name` AS n",
    ));
    assert_eq!(all.len(), 4, "{all:?}");
}

#[test]
fn a_bare_node_is_every_node() {
    let rete = fixture();
    // alice, bob, carol, acme, and the two classes (objects of rdf:type).
    let (_, r) = rows(&rete, "MATCH (n) RETURN count(*) AS c");
    assert!(r[0][0].starts_with("\"6\""), "{r:?}");
    let (_, r) = rows(&rete, "MATCH (n) WHERE n = <http://ex/acme> RETURN n");
    assert_eq!(r, [["<http://ex/acme>".to_string()]]);
}

#[test]
fn ambiguity_in_a_real_file() {
    // ex:name and schema:name both end in "name".
    let rete = file(&format!(
        "{FIXTURE}\n<http://ex/acme> <http://schema.org/name> \"Acme Corp\" .\n"
    ));
    let e = eval_gql(&rete, "MATCH (c:Company) RETURN c.name").unwrap_err();
    assert!(matches!(e, GqlError::Name(_)), "{e}");
    assert_eq!(
        col(&rete, "MATCH (c:Company) RETURN c.`schema:name`"),
        ["\"Acme Corp\""]
    );
}

#[test]
fn is_null_in_and_label_disjunction() {
    let rete = fixture();
    assert_eq!(
        col(&rete, "MATCH (p:Person) WHERE p.age IS NULL RETURN p.name"),
        ["\"Carol\""]
    );
    assert_eq!(
        sorted(col(
            &rete,
            "MATCH (p:Person) WHERE p.name IN ['Bob', 'Carol'] RETURN p.name"
        )),
        ["\"Bob\"", "\"Carol\""]
    );
    let (_, r) = rows(&rete, "MATCH (x:Person|Company) RETURN count(*) AS c");
    assert!(r[0][0].starts_with("\"4\""), "{r:?}");
}

#[test]
fn either_direction() {
    let rete = fixture();
    assert_eq!(
        sorted(col(
            &rete,
            "MATCH (a)-[:knows]-(b {name: 'Bob'}) RETURN DISTINCT a.name"
        )),
        ["\"Alice\"", "\"Carol\""]
    );
}

#[test]
fn computed_group_key() {
    let rete = fixture();
    let (cols, r) = rows(
        &rete,
        "MATCH (p:Person)-[:knows]->(f) RETURN upper(p.name) AS u, count(*) AS c GROUP BY u ORDER BY u",
    );
    assert_eq!(cols, ["u", "c"]);
    assert_eq!(r[0][0], "\"ALICE\"");
    assert_eq!(r[1][0], "\"BOB\"");
}

#[test]
fn use_a_named_graph() {
    let quads = crate::ingest::parse_statements(
        "<http://ex/a> <http://ex/knows> <http://ex/b> <http://ex/g1> .\n\
         <http://ex/c> <http://ex/knows> <http://ex/d> <http://ex/g2> .\n",
        "nq",
    )
    .unwrap();
    let (image, _) = crate::ingest::assemble_dataset_quad(quads, &[]);
    let rete = Rete::open(&crate::build_record::finish_in_ram(image, None).unwrap()).unwrap();
    assert_eq!(
        col(&rete, "USE <http://ex/g2> MATCH (x)-[:knows]->(y) RETURN x"),
        ["<http://ex/c>"]
    );
}

#[test]
fn an_anonymous_node_alone_is_every_node() {
    let rete = fixture();
    let (_, r) = rows(&rete, "MATCH () RETURN count(*) AS c");
    assert!(r[0][0].starts_with("\"6\""), "{r:?}");
}

// ---------------------------------------------------- the feature cases

use super::cases::{render, Expect, CASES};

#[test]
fn every_case_behaves_as_documented() {
    let rete = fixture();
    let mut failures = Vec::new();
    for c in CASES {
        let tag = format!("{}: {}", c.feature, c.query);
        let verdict: Result<(), String> = (|| match &c.expect {
            Expect::Ok { has, rows: want } => {
                let s = gql_to_sparql(&rete, c.query).map_err(|e| format!("{e}"))?;
                if !s.contains(has) {
                    return Err(format!(
                        "SPARQL lacks {has:?}:
{s}"
                    ));
                }
                let out = eval_gql(&rete, c.query).map_err(|e| {
                    format!(
                        "{e}
{s}"
                    )
                })?;
                if let (Some(n), QueryOutput::Select(_, got)) = (want, &out) {
                    if got.len() != *n {
                        return Err(format!(
                            "{} rows, wanted {n}
{s}",
                            got.len()
                        ));
                    }
                }
                Ok(())
            }
            Expect::Refused { says } => match gql_to_sparql(&rete, c.query) {
                Err(GqlError::Unsupported(m)) if m.contains(says) => Ok(()),
                other => Err(format!("wanted a refusal saying {says:?}, got {other:?}")),
            },
        })();
        if let Err(why) = verdict {
            failures.push(format!(
                "{tag}
  {why}"
            ));
        }
    }
    assert!(
        failures.is_empty(),
        "{} case(s) failed:
{}",
        failures.len(),
        failures.join(
            "
"
        )
    );
}

const MATRIX_DOC: &str = concat!(env!("CARGO_MANIFEST_DIR"), "/../../docs/gql.md");
const START: &str = "<!-- gql-matrix:start (generated by cargo test -p rete-core gql::tests::matrix_in_docs_is_current; do not edit) -->";
const END: &str = "<!-- gql-matrix:end -->";

#[test]
fn matrix_in_docs_is_current() {
    let doc = std::fs::read_to_string(MATRIX_DOC).unwrap();
    let doc = doc.replace("\r\n", "\n");
    let (head, rest) = doc
        .split_once("<!-- gql-matrix:start")
        .expect("docs/gql.md needs the gql-matrix:start marker");
    let (_, tail) = rest
        .split_once(END)
        .expect("docs/gql.md needs the gql-matrix:end marker");
    let want = format!("{head}{START}\n\n{}\n{END}{tail}", render());
    if std::env::var_os("RETE_UPDATE_GQL_MATRIX").is_some() {
        std::fs::write(MATRIX_DOC, &want).unwrap();
    } else {
        assert!(
            doc == want,
            "docs/gql.md's feature table is stale: run \
             RETE_UPDATE_GQL_MATRIX=1 cargo test -p rete-core --lib gql::tests::matrix"
        );
    }
}

// ------------------------------------------------- options and the engine

#[test]
fn limits_apply_to_a_gql_query() {
    let rete = fixture();
    let opts = crate::QueryOpts {
        limits: crate::QueryLimits {
            max_result_rows: Some(1),
            ..Default::default()
        },
        ..Default::default()
    };
    match eval_gql_with(&rete, "MATCH (p:Person) RETURN p", opts) {
        Err(GqlError::Sparql(crate::SparqlError::Budget(_))) => {}
        other => panic!("expected a result-row budget error, got {other:?}"),
    }
    // Under the limit the same query runs.
    let ok = crate::QueryOpts {
        limits: crate::QueryLimits {
            max_result_rows: Some(3),
            ..Default::default()
        },
        ..Default::default()
    };
    assert!(eval_gql_with(&rete, "MATCH (p:Person) RETURN p", ok).is_ok());
}

#[test]
fn the_sparql_means_the_same_under_both_readings_of_quoted_triples() {
    use crate::ingest::QuotedTripleSurface::{Rdf12, RdfStar};
    let rete = fixture();
    for c in CASES {
        if !matches!(c.expect, Expect::Ok { .. }) {
            continue;
        }
        let run = |surface| {
            let opts = crate::QueryOpts {
                quoted_triple_syntax: surface,
                ..Default::default()
            };
            match eval_gql_with(&rete, c.query, opts).unwrap() {
                QueryOutput::Select(vars, rows) => {
                    let mut r: Vec<Vec<String>> = rows
                        .iter()
                        .map(|b| {
                            vars.iter()
                                .map(|v| b.get(v).cloned().unwrap_or_default())
                                .collect()
                        })
                        .collect();
                    r.sort();
                    (vars, r)
                }
                other => panic!("{other:?}"),
            }
        };
        assert_eq!(run(Rdf12), run(RdfStar), "{}: {}", c.feature, c.query);
    }
}

#[test]
fn the_sparql_never_spells_a_quoted_triple_or_a_version() {
    // The text is read under the file's quoted-triple setting; it must not
    // depend on it.
    let rete = fixture();
    for c in CASES {
        if let Expect::Ok { .. } = c.expect {
            let s = gql_to_sparql(&rete, c.query).unwrap();
            assert!(
                !s.contains("<<") && !s.contains("VERSION") && !s.contains("{|"),
                "{}: {s}",
                c.feature
            );
        }
    }
}

#[test]
fn names_resolve_and_fail_like_the_cypher_front_end() {
    use crate::cypher::{cypher_to_sparql_with, CypherNames};
    let classes = ["http://ex/Person", "http://schema.org/Organization"];
    let preds = [
        "http://ex/name",
        "http://schema.org/name",
        "http://ex/knows",
        "http://ex/dependsOn",
    ];
    let cy = CypherNames::from_vocabulary(classes, preds);
    let gql = Vocabulary::new(classes, preds);
    // Same IRI for the same bare name, by the same rules.
    for (c, g) in [
        (
            "MATCH (p:person)-[:DEPENDS_ON]->(q) RETURN q",
            "MATCH (p:person)-[:DEPENDS_ON]->(q) RETURN q",
        ),
        (
            "MATCH (p:Organization) RETURN p",
            "MATCH (p:Organization) RETURN p",
        ),
    ] {
        let (cs, gs) = (
            cypher_to_sparql_with(c, &cy).unwrap(),
            gql_to_sparql_with(&gql, g).unwrap(),
        );
        for iri in [
            "http://ex/Person",
            "http://ex/dependsOn",
            "http://schema.org/Organization",
        ] {
            assert_eq!(cs.contains(iri), gs.contains(iri), "{iri}\n{cs}\n{gs}");
        }
    }
    // The same words when it fails.
    let cy_err = |q: &str| cypher_to_sparql_with(q, &cy).unwrap_err().to_string();
    let gq_err = |q: &str| gql_to_sparql_with(&gql, q).unwrap_err().to_string();
    for (cq, gq, words) in [
        (
            "MATCH (p:Persn) RETURN p",
            "MATCH (p:Persn) RETURN p",
            "no label named `Persn`",
        ),
        (
            "MATCH (p) WHERE p.name = 'x' RETURN p",
            "MATCH (p) RETURN p.name",
            "could mean",
        ),
        (
            "MATCH (a)-[:knws]->(b) RETURN b",
            "MATCH (a)-[:knws]->(b) RETURN b",
            "named `knws`",
        ),
    ] {
        let (c, g) = (cy_err(cq), gq_err(gq));
        assert!(c.contains(words) && g.contains(words), "{c}\n{g}");
    }
    // An empty vocabulary asks for an IRI in the same words.
    let none = Vocabulary::default();
    let e = gql_to_sparql_with(&none, "MATCH (p:Person) RETURN p")
        .unwrap_err()
        .to_string();
    assert!(e.contains("lists no classes"), "{e}");
}

#[test]
fn a_human_label_names_an_opaque_iri() {
    let v = Vocabulary::new(
        ["http://www.wikidata.org/entity/Q5"],
        ["http://www.wikidata.org/prop/direct/P106"],
    )
    .with_labels([
        ("http://www.wikidata.org/entity/Q5", "human"),
        ("http://www.wikidata.org/prop/direct/P106", "occupation"),
    ]);
    let s = gql_to_sparql_with(&v, "MATCH (h:human)-[:occupation]->(o) RETURN o").unwrap();
    assert!(
        s.contains("<http://www.wikidata.org/entity/Q5>")
            && s.contains("<http://www.wikidata.org/prop/direct/P106>"),
        "{s}"
    );
}

// ------------------------------------------------ three-valued logic, by hand

#[test]
fn a_missing_property_is_unknown_not_false() {
    let rete = fixture();
    // Carol has no age: `NOT (age > 30)` is unknown for her, so she is out,
    // as in GQL; Bob (28) is in.
    assert_eq!(
        col(&rete, "MATCH (p:Person) WHERE NOT p.age > 30 RETURN p.name"),
        ["\"Bob\""]
    );
    // `IS NULL OR …` keeps her.
    assert_eq!(
        sorted(col(
            &rete,
            "MATCH (p:Person) WHERE p.age IS NULL OR p.age > 30 RETURN p.name"
        )),
        ["\"Alice\"", "\"Carol\""]
    );
    // An OR across two properties: either may be missing.
    assert_eq!(
        sorted(col(
            &rete,
            "MATCH (p:Person) WHERE p.age > 30 OR p.name = 'Carol' RETURN p.name"
        )),
        ["\"Alice\"", "\"Carol\""]
    );
}

#[test]
fn aggregates_over_nothing_and_over_missing_values() {
    let rete = fixture();
    // No match: one row with a zero count, as in GQL.
    let (_, r) = rows(
        &rete,
        "MATCH (p:Person) WHERE p.age > 100 RETURN count(*) AS c",
    );
    assert_eq!(r.len(), 1);
    assert!(r[0][0].starts_with("\"0\""), "{r:?}");
    // count(x) skips NULLs; count(*) does not.
    let (_, r) = rows(
        &rete,
        "MATCH (p:Person) RETURN count(p.age) AS with_age, count(*) AS all",
    );
    assert!(
        r[0][0].starts_with("\"2\"") && r[0][1].starts_with("\"3\""),
        "{r:?}"
    );
}

#[test]
fn distinct_order_offset_and_limit_compose() {
    let rete = fixture();
    assert_eq!(
        col(
            &rete,
            "MATCH (p:Person)-[:knows]->(f) RETURN DISTINCT f.name ORDER BY f.name DESC OFFSET 1 LIMIT 1"
        ),
        ["\"Bob\""]
    );
}

#[test]
fn a_string_with_a_quote_cannot_break_out_of_the_query() {
    let rete = fixture();
    // The text is a literal, not SPARQL: it matches nothing and runs fine.
    let q = "MATCH (p:Person) WHERE p.name = '\" } UNION { ?s ?p ?o } #' RETURN p";
    assert!(col(&rete, q).is_empty());
    let s = gql_to_sparql(&rete, q).unwrap();
    assert!(s.contains(r#"\" } UNION { ?s ?p ?o } #"#), "{s}");
}
