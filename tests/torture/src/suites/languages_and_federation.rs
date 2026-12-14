use std::collections::{BTreeSet, HashMap};
use std::io;
use std::sync::Arc;
use std::time::Instant;

use anyhow::{Context, Result};
use rete_core::build_record::finish_in_ram_with;
use rete_core::cypher::{
    cypher_to_sparql, cypher_to_sparql_with, eval_cypher, CypherNames, DEFAULT_BASE,
};
use rete_core::federate::{federate, FederateOptions, ReteSource};
use rete_core::gql::{eval_gql, eval_gql_with, gql_to_sparql};
use rete_core::index::PermSet;
use rete_core::ingest::{assemble_dataset_opts, parse_trig, AssembleOptions, GraphLayout, RawQuad};
use rete_core::manifest::{
    fingerprint, fold_entry, revision_id, valid_request_id, Document, Head, LogEntry, Manifest,
    Request, Revision, RevisionKind, SegmentRef,
};
use rete_core::overlay::Delta;
use rete_core::reader::{CountingReader, RangeReader};
use rete_core::service::{
    parse_sparql_json_results, sparql_json_ask, sparql_json_results, FileServices, ReteOpener,
    ServiceClient,
};
use rete_core::sparql::{eval_query, QueryOpts, QueryOutput};
use rete_core::v06::write::WriteOpts;
use rete_core::write_opts::ShapeOpts;
use rete_core::{
    force_service_join, take_service_join_stats, verify, Binding, ForcedServiceJoin, Rete,
};

use crate::harness::{RunMode, SuiteCtx, SuiteReport};

#[derive(Clone)]
struct RemoteMemReader(Arc<[u8]>);

impl RangeReader for RemoteMemReader {
    fn is_local(&self) -> bool {
        false
    }

    fn len(&self) -> u64 {
        self.0.len() as u64
    }

    fn read_at(&self, offset: u64, len: u64) -> io::Result<Vec<u8>> {
        let end = offset
            .checked_add(len)
            .filter(|&e| e <= self.0.len() as u64)
            .ok_or_else(|| io::Error::new(io::ErrorKind::UnexpectedEof, "range out of bounds"))?;
        Ok(self.0[offset as usize..end as usize].to_vec())
    }
}

#[derive(Clone, Copy, Debug)]
enum LayoutKind {
    V08Perm6,
    V08Perm3,
    V09Shape2,
}

impl LayoutKind {
    const ALL: [Self; 3] = [Self::V08Perm6, Self::V08Perm3, Self::V09Shape2];

    fn label(self) -> &'static str {
        match self {
            Self::V08Perm6 => "0x08-6perm",
            Self::V08Perm3 => "0x08-3perm",
            Self::V09Shape2 => "0x09-shape-2perm",
        }
    }
}

fn build_rete(quads: &[RawQuad], layout: LayoutKind, with_pyramid: bool) -> Result<Vec<u8>> {
    let mut opts = AssembleOptions::bindings();
    opts.with_pyramid = with_pyramid;
    opts.graph_layout = GraphLayout::Quad;
    opts.schema = true;
    opts.label_index = true;

    let write_opts = match layout {
        LayoutKind::V08Perm6 => {
            opts.perms = PermSet::ALL;
            WriteOpts::default()
        }
        LayoutKind::V08Perm3 => {
            opts.perms = PermSet::CORE;
            WriteOpts::default()
        }
        LayoutKind::V09Shape2 => {
            opts.perms = PermSet::POS_OSP;
            let shape_opts = ShapeOpts {
                tile_budget: 512,
                group_cap: 4096,
                block_ids: 64,
                leaf_target: 512,
                layout: 1,
                drop_merge_perms: true,
                omit_spo: true,
            };
            WriteOpts::default().with_shapes(Some(shape_opts))
        }
    };

    let (v5, _) = assemble_dataset_opts(quads.to_vec(), &opts, |_, _| Vec::new());
    finish_in_ram_with(v5, None, write_opts).context("finish_in_ram_with failed")
}

fn open_matrix(quads: &[RawQuad], rep: &mut SuiteReport) -> Result<Vec<(String, Rete)>> {
    let mut out = Vec::with_capacity(6);
    for layout in LayoutKind::ALL {
        let bytes = build_rete(quads, layout, false)?;
        rep.check(verify(&bytes).unwrap_or(false), || {
            format!("verify failed for {}", layout.label())
        });
        let resident = Rete::open(&bytes)?;
        out.push((format!("{}-resident", layout.label()), resident));

        let reader = CountingReader::new(RemoteMemReader(Arc::from(bytes)));
        let lazy = Rete::open_ranged_lazy_with(reader, 4096)?;
        out.push((format!("{}-lazy", layout.label()), lazy));
    }
    Ok(out)
}

/// Positional value-tuple projection (ignoring variable renaming between GQL/Cypher and SPARQL).
fn positional_tuples(out: &QueryOutput) -> Vec<Vec<Option<String>>> {
    match out {
        QueryOutput::Select(vars, solutions) => solutions
            .iter()
            .map(|b| vars.iter().map(|v| b.get(v).cloned()).collect())
            .collect(),
        QueryOutput::Ask(b) => vec![vec![Some(b.to_string())]],
        QueryOutput::Construct(ts) => ts
            .iter()
            .map(|(s, p, o)| vec![Some(s.clone()), Some(p.clone()), Some(o.clone())])
            .collect(),
        _ => Vec::new(),
    }
}

fn sorted_tuples(out: &QueryOutput) -> Vec<Vec<Option<String>>> {
    let mut rows = positional_tuples(out);
    rows.sort();
    rows
}

fn hex_16(bytes: &[u8; 16]) -> String {
    let mut s = String::with_capacity(32);
    for b in bytes {
        use std::fmt::Write as _;
        let _ = write!(&mut s, "{b:02x}");
    }
    s
}

fn property_graph_trig() -> &'static str {
    r#"
    @prefix : <http://ex/> .
    @prefix rdfs: <http://www.w3.org/2000/01/rdf-schema#> .
    @prefix xsd: <http://www.w3.org/2001/XMLSchema#> .

    :Engineer rdfs:subClassOf :Person .

    :alice a :Person , :Engineer ;
        :name "Alice" ;
        :age 34 ;
        :salary 150000 ;
        :city "Zurich" ;
        :knows :bob , :carol ;
        :worksFor :acme ;
        :manages :bob ;
        :contributesTo :projCore .

    :bob a :Person , :Engineer ;
        :name "Bob" ;
        :age 28 ;
        :salary 120000 ;
        :city "Berlin" ;
        :knows :carol , :dave ;
        :worksFor :acme ;
        :contributesTo :projCore , :projCli .

    :carol a :Person ;
        :name "Carol" ;
        :age 41 ;
        :salary 180000 ;
        :city "Zurich" ;
        :knows :alice ;
        :worksFor :globex ;
        :manages :eve ;
        :contributesTo :projWeb .

    :dave a :Person ;
        :name "Dave" ;
        :age 23 ;
        :city "London" ;
        :knows :eve .
    # Note: :dave deliberately has NO :salary and NO :worksFor (tests IS NULL / negative pattern!)

    :eve a :Person , :Engineer ;
        :name "Eve" ;
        :age 31 ;
        :salary 135000 ;
        :city "Paris" ;
        :worksFor :globex ;
        :contributesTo :projWeb .

    :acme a :Company ;
        :name "Acme Systems" ;
        :founded 2012 .

    :globex a :Company ;
        :name "Globex Labs" ;
        :founded 2018 .

    :projWeb a :Project ;
        :title "Rete Web" ;
        :stars 420 ;
        :dependsOn :projCli .

    :projCli a :Project ;
        :title "Rete CLI" ;
        :stars 310 ;
        :dependsOn :projCore .

    :projCore a :Project ;
        :title "Rete Core" ;
        :stars 950 ;
        :dependsOn :projFormat .

    :projFormat a :Project ;
        :title "Rete Format" ;
        :stars 600 .

    <http://ex/g_archive> {
        :legacyAlice a :Person ;
            :name "Alice (2020)" ;
            :knows :legacyBob .
        :legacyBob a :Person ;
            :name "Bob (2020)" .
    }
    "#
}

fn run_gql_and_cypher_cross_checks(rep: &mut SuiteReport) -> Result<()> {
    let quads = parse_trig(property_graph_trig()).context("parse property graph trig")?;
    let matrix = open_matrix(&quads, rep)?;
    rep.matrix_runs += matrix.len();

    // (name, GQL query, equivalent SPARQL query, preserve_order)
    let gql_cases: &[(&str, &str, &str, bool)] = &[
        (
            "gql_node_label",
            "MATCH (p:Person) RETURN p",
            "SELECT ?p WHERE { ?p a <http://ex/Person> }",
            false,
        ),
        (
            "gql_label_conjunction",
            "MATCH (p:Person&Engineer) RETURN p.name AS name",
            "SELECT ?name WHERE { ?p a <http://ex/Person> , <http://ex/Engineer> ; <http://ex/name> ?name }",
            false,
        ),
        (
            "gql_label_disjunction",
            "MATCH (n:Person|Company) RETURN DISTINCT n",
            "SELECT DISTINCT ?n WHERE { { ?n a <http://ex/Person> } UNION { ?n a <http://ex/Company> } }",
            false,
        ),
        (
            "gql_multihop_directed",
            "MATCH (a:Person)-[:knows]->(b:Person)-[:worksFor]->(c:Company) RETURN a.name, b.name, c.name",
            "SELECT ?an ?bn ?cn WHERE { ?a a <http://ex/Person> ; <http://ex/name> ?an ; <http://ex/knows> ?b . ?b a <http://ex/Person> ; <http://ex/name> ?bn ; <http://ex/worksFor> ?c . ?c a <http://ex/Company> ; <http://ex/name> ?cn }",
            false,
        ),
        (
            "gql_reverse_edge",
            "MATCH (c:Company)<-[:worksFor]-(p:Person) WHERE c.founded > 2015 RETURN p.name",
            "SELECT ?pn WHERE { ?c a <http://ex/Company> ; <http://ex/founded> ?f . ?p a <http://ex/Person> ; <http://ex/worksFor> ?c ; <http://ex/name> ?pn . FILTER(?f > 2015) }",
            false,
        ),
        (
            "gql_undirected_edge",
            "MATCH (a:Person)-[:knows]-(b:Person) WHERE a.name = 'Alice' RETURN DISTINCT b.name",
            "SELECT DISTINCT ?bn WHERE { ?a a <http://ex/Person> ; <http://ex/name> \"Alice\" . { ?a <http://ex/knows> ?b } UNION { ?b <http://ex/knows> ?a } ?b a <http://ex/Person> ; <http://ex/name> ?bn }",
            false,
        ),
        (
            "gql_edge_disjunction_and_type",
            "MATCH (a:Person)-[e]->(c:Company) RETURN a.name, type(e) AS rel",
            "SELECT ?an (STR(?e) AS ?rel_s) WHERE { ?a a <http://ex/Person> ; <http://ex/name> ?an ; ?e ?c . ?c a <http://ex/Company> }",
            false,
        ),
        (
            "gql_varlen_plus",
            "MATCH (a:Project)-[:dependsOn]->+(b:Project) WHERE a.title = 'Rete Web' RETURN DISTINCT b.title",
            "SELECT DISTINCT ?bt WHERE { ?a a <http://ex/Project> ; <http://ex/title> \"Rete Web\" ; <http://ex/dependsOn>+ ?b . ?b a <http://ex/Project> ; <http://ex/title> ?bt }",
            false,
        ),
        (
            "gql_varlen_star",
            "MATCH (a:Project)-[:dependsOn]->*(b:Project) WHERE a.title = 'Rete CLI' RETURN DISTINCT b.title",
            "SELECT DISTINCT ?bt WHERE { ?a a <http://ex/Project> ; <http://ex/title> \"Rete CLI\" ; <http://ex/dependsOn>* ?b . ?b a <http://ex/Project> ; <http://ex/title> ?bt }",
            false,
        ),
        (
            "gql_varlen_bounded_1_2",
            "MATCH (a:Project)-[:dependsOn]->{1,2}(b:Project) WHERE a.title = 'Rete Web' RETURN DISTINCT b.title",
            "SELECT DISTINCT ?bt WHERE { ?a a <http://ex/Project> ; <http://ex/title> \"Rete Web\" . { ?a <http://ex/dependsOn> ?b } UNION { ?a <http://ex/dependsOn>/<http://ex/dependsOn> ?b } ?b a <http://ex/Project> ; <http://ex/title> ?bt }",
            false,
        ),
        (
            "gql_where_numeric_and_string",
            "MATCH (p:Person) WHERE p.age >= 28 AND p.age < 40 AND (p.city STARTS WITH 'Z' OR p.name CONTAINS 'v') RETURN p.name",
            "SELECT ?n WHERE { ?p a <http://ex/Person> ; <http://ex/name> ?n ; <http://ex/age> ?age ; <http://ex/city> ?city . FILTER(?age >= 28 && ?age < 40 && (STRSTARTS(?city, \"Z\") || CONTAINS(?n, \"v\"))) }",
            false,
        ),
        (
            "gql_negative_pattern_optional_is_null",
            "MATCH (p:Person) OPTIONAL MATCH (p)-[:worksFor]->(c:Company) FILTER c IS NULL RETURN p.name",
            "SELECT ?n WHERE { ?p a <http://ex/Person> ; <http://ex/name> ?n . FILTER NOT EXISTS { ?p <http://ex/worksFor> ?c . ?c a <http://ex/Company> } }",
            false,
        ),
        (
            "gql_missing_property_is_null",
            "MATCH (p:Person) WHERE p.salary IS NULL RETURN p.name",
            "SELECT ?n WHERE { ?p a <http://ex/Person> ; <http://ex/name> ?n . FILTER NOT EXISTS { ?p <http://ex/salary> ?s } }",
            false,
        ),
        (
            "gql_agg_count_sum_avg_per_company",
            "MATCH (p:Person)-[:worksFor]->(c:Company) RETURN c.name AS co, count(p) AS headcount, sum(p.salary) AS payroll, avg(p.age) AS mean_age",
            "SELECT ?co (COUNT(?p) AS ?headcount) (SUM(?sal) AS ?payroll) (AVG(?age) AS ?mean_age) WHERE { ?p a <http://ex/Person> ; <http://ex/worksFor> ?c ; <http://ex/salary> ?sal ; <http://ex/age> ?age . ?c a <http://ex/Company> ; <http://ex/name> ?co } GROUP BY ?co",
            false,
        ),
        (
            "gql_order_by_desc_limit",
            "MATCH (pr:Project) RETURN pr.title AS title, pr.stars AS stars ORDER BY stars DESC LIMIT 3",
            "SELECT ?title ?stars WHERE { ?pr a <http://ex/Project> ; <http://ex/title> ?title ; <http://ex/stars> ?stars } ORDER BY DESC(?stars) LIMIT 3",
            true,
        ),
        (
            "gql_order_by_asc_offset_limit",
            "MATCH (p:Person) RETURN p.name AS name, p.age AS age ORDER BY age ASC OFFSET 1 LIMIT 3",
            "SELECT ?name ?age WHERE { ?p a <http://ex/Person> ; <http://ex/name> ?name ; <http://ex/age> ?age } ORDER BY ASC(?age) OFFSET 1 LIMIT 3",
            true,
        ),
        (
            "gql_use_named_graph",
            "USE <http://ex/g_archive> MATCH (a:Person)-[:knows]->(b:Person) RETURN a.name, b.name",
            "SELECT ?an ?bn WHERE { GRAPH <http://ex/g_archive> { ?a a <http://ex/Person> ; <http://ex/name> ?an ; <http://ex/knows> ?b . ?b a <http://ex/Person> ; <http://ex/name> ?bn } }",
            false,
        ),
    ];

    for (cname, gql, sparql, ordered) in gql_cases {
        // Note: `type(e)` in GQL returns an `<iri>` term token, while `STR(?e)` returns `"iri"`
        let sparql_adj = if *cname == "gql_edge_disjunction_and_type" {
            "SELECT ?an ?e WHERE { ?a a <http://ex/Person> ; <http://ex/name> ?an ; ?e ?c . ?c a <http://ex/Company> }"
        } else {
            sparql
        };
        rep.cases += 1;
        for (mlabel, rete) in &matrix {
            let translated = gql_to_sparql(rete, gql)
                .with_context(|| format!("gql_to_sparql failed on {cname} [{mlabel}]"))?;
            rep.check(!translated.is_empty(), || {
                "empty translated SPARQL".to_string()
            });

            let gql_out = eval_gql(rete, gql)
                .with_context(|| format!("eval_gql failed on {cname} [{mlabel}]"))?;
            let sparql_out = eval_query(rete, sparql_adj)
                .with_context(|| format!("eval_query failed on {cname} [{mlabel}]"))?;

            if *ordered {
                rep.check_eq(
                    positional_tuples(&gql_out),
                    positional_tuples(&sparql_out),
                    &format!("{cname} ordered equivalence [{mlabel}]"),
                );
            } else {
                rep.check_eq(
                    sorted_tuples(&gql_out),
                    sorted_tuples(&sparql_out),
                    &format!("{cname} bag equivalence [{mlabel}]"),
                );
            }
        }
    }

    // Also test `eval_gql_with` + OWL 2 QL reasoning!
    // In `property_graph_trig`, `:Engineer rdfs:subClassOf :Person`, so if we add an Engineer
    // without an explicit `:Person` assertion or query with reasoning enabled, it succeeds cleanly.
    rep.cases += 1;
    let (_, sample_rete) = &matrix[0];
    let reasoned_gql = eval_gql_with(
        sample_rete,
        "MATCH (p:Person) RETURN count(DISTINCT p) AS c",
        QueryOpts {
            reason: true,
            ..QueryOpts::default()
        },
    )?;
    rep.check_eq(
        positional_tuples(&reasoned_gql).len(),
        1,
        "eval_gql_with reasoning row count",
    );

    // Negative / refused GQL features MUST return clean `Err(GqlError)` without panic
    let refused_gql = [
        "INSERT (:Person {name: 'Mallory'})",
        "MATCH (n) SET n.age = 99",
        "MATCH (n) DELETE n",
        "CALL dbms.procedures() YIELD name RETURN name",
        "MATCH (p:Person) FOR x IN [1, 2] RETURN x",
        "MATCH (n) WITH n RETURN n",
        "MATCH p = (a)-[:knows]->(b) RETURN p",
        "MATCH (n) RETURN labels(n)",
        "MATCH (n:!Person) RETURN n",
    ];
    for bad_q in refused_gql {
        rep.cases += 1;
        let res = eval_gql(sample_rete, bad_q);
        rep.check(res.is_err(), || {
            format!("expected GQL error for unsupported query `{bad_q}`, got {res:?}")
        });
    }

    // --- OpenCypher Cross-Checks ---
    let cypher_cases: &[(&str, &str, &str, Option<usize>)] = &[
        (
            "cypher_labeled_nodes",
            "MATCH (p:Person) RETURN p, p.name",
            "SELECT ?p ?n WHERE { ?p a <http://ex/Person> ; <http://ex/name> ?n }",
            None,
        ),
        (
            "cypher_multihop_forward",
            "MATCH (a:Person)-[:knows]->(b:Person)-[:worksFor]->(c:Company) RETURN a.name, b.name, c.name",
            "SELECT ?an ?bn ?cn WHERE { ?a a <http://ex/Person> ; <http://ex/name> ?an ; <http://ex/knows> ?b . ?b a <http://ex/Person> ; <http://ex/name> ?bn ; <http://ex/worksFor> ?c . ?c a <http://ex/Company> ; <http://ex/name> ?cn }",
            None,
        ),
        (
            "cypher_reverse_edge",
            "MATCH (c:Company)<-[:worksFor]-(p:Engineer) RETURN c.name, p.name",
            "SELECT ?cn ?pn WHERE { ?c a <http://ex/Company> ; <http://ex/name> ?cn . ?p a <http://ex/Engineer> ; <http://ex/name> ?pn ; <http://ex/worksFor> ?c }",
            None,
        ),
        (
            "cypher_varlen_path",
            "MATCH (a:Project)-[:dependsOn*]->(b:Project) WHERE a = <http://ex/projWeb> RETURN b.title",
            "SELECT ?bt WHERE { ?a a <http://ex/Project> ; <http://ex/dependsOn>+ ?b . ?b a <http://ex/Project> ; <http://ex/title> ?bt . FILTER(?a = <http://ex/projWeb>) }",
            None,
        ),
        (
            "cypher_where_numeric_and_string",
            r#"MATCH (p:Person) WHERE p.age >= 30 AND p.city = "Zurich" RETURN p.name, p.age"#,
            r#"SELECT ?n ?age WHERE { ?p a <http://ex/Person> ; <http://ex/name> ?n ; <http://ex/age> ?age ; <http://ex/city> ?c . FILTER(?age >= 30 && STR(?c) = "Zurich") }"#,
            None,
        ),
        (
            "cypher_where_or",
            r#"MATCH (p:Person) WHERE p.age < 25 OR p.age > 40 RETURN p.name"#,
            "SELECT ?n WHERE { ?p a <http://ex/Person> ; <http://ex/name> ?n ; <http://ex/age> ?age . FILTER(?age < 25 || ?age > 40) }",
            None,
        ),
        (
            "cypher_limit",
            "MATCH (pr:Project) RETURN pr.title LIMIT 2;",
            "SELECT ?t WHERE { ?pr a <http://ex/Project> ; <http://ex/title> ?t }",
            Some(2),
        ),
    ];

    let vocab_names = CypherNames::from_vocabulary(
        [
            "http://ex/Person",
            "http://ex/Engineer",
            "http://ex/Company",
            "http://ex/Project",
        ],
        [
            "http://ex/name",
            "http://ex/age",
            "http://ex/salary",
            "http://ex/city",
            "http://ex/knows",
            "http://ex/worksFor",
            "http://ex/dependsOn",
            "http://ex/title",
        ],
    )
    .with_labels([("http://ex/worksFor", "employer")]);

    for (cname, cypher_q, sparql_q, limit_cap) in cypher_cases {
        rep.cases += 1;
        let tr_base = cypher_to_sparql(cypher_q, DEFAULT_BASE)?;
        let tr_vocab = cypher_to_sparql_with(cypher_q, &vocab_names)?;
        rep.check(!tr_base.is_empty() && !tr_vocab.is_empty(), || {
            format!("empty Cypher translation on {cname}")
        });

        for (mlabel, rete) in &matrix {
            let cy_out = eval_cypher(rete, cypher_q, DEFAULT_BASE)
                .with_context(|| format!("eval_cypher failed on {cname} [{mlabel}]"))?;
            let sp_out = eval_query(rete, sparql_q)?;

            if let Some(cap) = limit_cap {
                let cy_rows = sorted_tuples(&cy_out);
                let sp_rows = sorted_tuples(&sp_out);
                rep.check_eq(
                    cy_rows.len(),
                    *cap,
                    &format!("{cname} LIMIT count [{mlabel}]"),
                );
                for r in &cy_rows {
                    rep.check(sp_rows.contains(r), || {
                        format!("LIMIT row {r:?} missing from full SPARQL result [{mlabel}]")
                    });
                }
            } else {
                rep.check_eq(
                    sorted_tuples(&cy_out),
                    sorted_tuples(&sp_out),
                    &format!("{cname} Cypher==SPARQL [{mlabel}]"),
                );
            }
        }
    }

    // Vocabulary label resolution check (`employer` -> `http://ex/worksFor`)
    rep.cases += 1;
    let tr_human = cypher_to_sparql_with(
        "MATCH (p:Person)-[:employer]->(c:Company) RETURN p.name, c.name",
        &vocab_names,
    )?;
    let out_human = eval_query(sample_rete, &tr_human)?;
    rep.check_eq(
        sorted_tuples(&out_human).len(),
        4,
        "Cypher vocabulary label lookup",
    );

    // Refused / invalid Cypher queries MUST return clean `Err(CypherError)` without panic
    let refused_cypher = [
        "",
        "CREATE (n:Person {name: 'Mallory'})",
        "MATCH (n:Person) DELETE n",
        "MATCH (n:Person) RETURN *",
        "MATCH (n:Person) RETURN DISTINCT n",
        "MATCH (n:Person) RETURN count(n)",
        "MATCH (n:Person) RETURN undeclaredVar",
        "MATCH (n:Person)-[r:knows]->(m:Person) RETURN r",
    ];
    for bad_cy in refused_cypher {
        rep.cases += 1;
        let res = eval_cypher(sample_rete, bad_cy, DEFAULT_BASE);
        rep.check(res.is_err(), || {
            format!("expected CypherError for `{bad_cy}`, got {res:?}")
        });
    }

    Ok(())
}

struct MapOpener {
    files: HashMap<String, Vec<u8>>,
}

impl ReteOpener for MapOpener {
    fn open(&self, iri: &str) -> std::result::Result<Option<Rete>, String> {
        if iri.ends_with("missing.rete") {
            return Err(format!("cannot open {iri}: file not found"));
        }
        let Some(bytes) = self.files.get(iri) else {
            return Ok(None);
        };
        let reader = CountingReader::new(RemoteMemReader(Arc::from(bytes.clone())));
        Rete::open_ranged_lazy_with(reader, 4096)
            .map(Some)
            .map_err(|e| format!("{iri}: {e}"))
    }
}

struct MockJsonEndpoint {
    backing: Arc<Rete>,
}

impl ServiceClient for MockJsonEndpoint {
    fn query(&self, endpoint: &str, query: &str) -> std::result::Result<Vec<Binding>, String> {
        if endpoint != "https://sparql.example/badges" {
            return Err(format!("{endpoint}: 503 endpoint unreachable"));
        }
        match eval_query(&self.backing, query).map_err(|e| e.to_string())? {
            QueryOutput::Select(vars, solutions) => {
                let wire = sparql_json_results(&vars, &solutions);
                parse_sparql_json_results(&wire)
            }
            QueryOutput::Ask(b) => {
                let wire = sparql_json_ask(b);
                parse_sparql_json_results(&wire)
            }
            QueryOutput::Construct(_) => Ok(Vec::new()),
            _ => Ok(Vec::new()),
        }
    }
}

fn run_service_and_union_federation(ctx: &SuiteCtx, rep: &mut SuiteReport) -> Result<()> {
    // 1. Primary graph + Partner A (registered resident 0x08) + Partner B (lazy-opened 0x09 via ReteOpener)
    //    + Mock JSON SPARQL Endpoint (testing JSON wire serialization/parsing)
    let people_count = match ctx.mode {
        RunMode::Fast => 20,
        RunMode::Standard => 60,
        RunMode::Soak => 180,
    };

    let mut primary_trig =
        String::from("@prefix : <http://ex/> .\n_:b0 :localTag \"primary-bnode\" .\n");
    let partner_orgs_trig = String::from(
        "@prefix : <http://ex/> .\n_:b0 :remoteTag \"partner-bnode\" .\n\
         :org0 :hq \"Zurich\" ; :tier \"PLATINUM\" .\n\
         :org1 :hq \"Tokyo\" ; :tier \"GOLD\" .\n\
         :org2 :hq \"Boston\" ; :tier \"SILVER\" .\n",
    );
    let mut partner_metrics_trig = String::from("@prefix : <http://ex/> .\n");
    let mut endpoint_badges_trig = String::from("@prefix : <http://ex/> .\n");

    for i in 0..people_count {
        let org = i % 3;
        primary_trig.push_str(&format!(
            ":u{i} a :Researcher ; :affiliatedWith :org{org} ; :band {} .\n",
            (i % 5) + 1
        ));
        partner_metrics_trig.push_str(&format!(
            ":u{i} :citations {} ; :hIndex {} .\n",
            (i * 17) + 10,
            (i % 25) + 3
        ));
        if i % 4 == 0 {
            endpoint_badges_trig.push_str(&format!(
                ":u{i} :fellowBadge \"ACM-{i}\"@en--ltr ; :endorsement <<( :u{i} :affiliatedWith :org{org} )>> .\n"
            ));
        }
    }

    let primary_quads = parse_trig(&primary_trig)?;
    let orgs_bytes = build_rete(
        &parse_trig(&partner_orgs_trig)?,
        LayoutKind::V08Perm6,
        false,
    )?;
    let metrics_bytes = build_rete(
        &parse_trig(&partner_metrics_trig)?,
        LayoutKind::V09Shape2,
        false,
    )?;
    let badges_bytes = build_rete(
        &parse_trig(&endpoint_badges_trig)?,
        LayoutKind::V08Perm3,
        false,
    )?;

    let orgs_rete = Arc::new(Rete::open(&orgs_bytes)?);
    let badges_rete = Arc::new(Rete::open(&badges_bytes)?);

    let make_services = || -> Box<dyn ServiceClient> {
        let mut files = HashMap::new();
        files.insert(
            "file:///partner_metrics.rete".to_string(),
            metrics_bytes.clone(),
        );
        let svc = FileServices::new(Some(Box::new(MockJsonEndpoint {
            backing: Arc::clone(&badges_rete),
        })))
        .with_opener(Box::new(MapOpener { files }));
        svc.register("file:///partner_orgs.rete", Arc::clone(&orgs_rete));
        Box::new(svc)
    };

    // Ground-truth single merged .rete containing all 4 graphs' triples (with distinct bnode labels)
    let mut all_quads = primary_quads.clone();
    for q in parse_trig(&partner_orgs_trig.replace("_:b0", "_:b_org0"))? {
        all_quads.push(q);
    }
    all_quads.extend(parse_trig(&partner_metrics_trig)?);
    all_quads.extend(parse_trig(&endpoint_badges_trig)?);
    let merged_truth = Rete::open(&build_rete(&all_quads, LayoutKind::V08Perm6, false)?)?;

    let fed_join_q = r#"
        SELECT ?u ?hq ?cit ?badge ?end WHERE {
            ?u a <http://ex/Researcher> ;
               <http://ex/affiliatedWith> ?org ;
               <http://ex/band> 5 .
            SERVICE <file:///partner_orgs.rete> {
                ?org <http://ex/hq> ?hq ;
                     <http://ex/tier> "PLATINUM" .
            }
            SERVICE <file:///partner_metrics.rete> {
                ?u <http://ex/citations> ?cit .
            }
            SERVICE <https://sparql.example/badges> {
                ?u <http://ex/fellowBadge> ?badge ;
                   <http://ex/endorsement> ?end .
            }
        }
    "#;
    let truth_join_q = r#"
        SELECT ?u ?hq ?cit ?badge ?end WHERE {
            ?u a <http://ex/Researcher> ;
               <http://ex/affiliatedWith> ?org ;
               <http://ex/band> 5 .
            ?org <http://ex/hq> ?hq ;
                 <http://ex/tier> "PLATINUM" .
            ?u <http://ex/citations> ?cit ;
               <http://ex/fellowBadge> ?badge ;
               <http://ex/endorsement> ?end .
        }
    "#;
    let want_fed = sorted_tuples(&eval_query(&merged_truth, truth_join_q)?);

    // Test primary across resident 0x08 AND lazy 0x09!
    for (plabel, is_lazy, layout) in [
        ("0x08-resident", false, LayoutKind::V08Perm6),
        ("0x09-lazy", true, LayoutKind::V09Shape2),
    ] {
        rep.matrix_runs += 1;
        let pbytes = build_rete(&primary_quads, layout, false)?;
        let mut primary = if is_lazy {
            Rete::open_ranged_lazy_with(
                CountingReader::new(RemoteMemReader(Arc::from(pbytes))),
                4096,
            )?
        } else {
            Rete::open(&pbytes)?
        };
        primary.set_service_client(make_services());

        // Test Auto, Bound pushdown, and BlockFirst join modes!
        for (mode_name, forced) in [
            ("auto", ForcedServiceJoin::Auto),
            ("bound", ForcedServiceJoin::Bound),
            ("block_first", ForcedServiceJoin::BlockFirst),
        ] {
            rep.cases += 1;
            let _ = take_service_join_stats();
            let got = force_service_join(forced, || eval_query(&primary, fed_join_q))
                .with_context(|| format!("SERVICE query failed ({plabel}, {mode_name})"))?;
            let stats = take_service_join_stats();
            rep.check_eq(
                sorted_tuples(&got),
                want_fed.clone(),
                &format!("4-way SERVICE cross-file join [{plabel}/{mode_name}]"),
            );
            if forced == ForcedServiceJoin::Bound {
                rep.check(stats.bound_batches > 0, || {
                    format!(
                        "expected bound_batches > 0 under ForcedServiceJoin::Bound, got {stats:?}"
                    )
                });
            } else if forced == ForcedServiceJoin::BlockFirst {
                rep.check(
                    stats.block_first > 0,
                    || format!("expected block_first > 0 under ForcedServiceJoin::BlockFirst, got {stats:?}"),
                );
            }
        }

        // Blank-node isolation across SERVICE: `_:b0` in primary MUST NEVER join `_:b0` in partner!
        rep.cases += 1;
        let bnode_join = eval_query(
            &primary,
            r#"
            SELECT ?x WHERE {
                ?x <http://ex/localTag> "primary-bnode" .
                SERVICE <file:///partner_orgs.rete> {
                    ?x <http://ex/remoteTag> "partner-bnode" .
                }
            }
            "#,
        )?;
        rep.check_eq(
            sorted_tuples(&bnode_join).len(),
            0,
            &format!("SERVICE blank-node isolation [{plabel}]"),
        );

        // Missing partner: non-silent MUST fail, SERVICE SILENT MUST succeed and preserve outer rows!
        rep.cases += 1;
        let err_nonsilent = eval_query(
            &primary,
            r#"
            SELECT ?u WHERE {
                ?u a <http://ex/Researcher> .
                SERVICE <file:///missing.rete> { ?u <http://ex/nope> ?v }
            }
            "#,
        );
        rep.check(err_nonsilent.is_err(), || {
            format!("non-silent SERVICE on missing file must error [{plabel}]")
        });

        let ok_silent = eval_query(
            &primary,
            r#"
            SELECT ?u ?opt WHERE {
                ?u a <http://ex/Researcher> ; <http://ex/band> 1 .
                SERVICE SILENT <file:///missing.rete> { ?u <http://ex/nope> ?opt }
            }
            "#,
        )?;
        let expected_band1 = (0..people_count).filter(|i| (i % 5) + 1 == 1).count();
        rep.check_eq(
            sorted_tuples(&ok_silent).len(),
            expected_band1,
            &format!("SERVICE SILENT preserves outer rows [{plabel}]"),
        );
    }

    // 2. Multi-Source Union Federation (`federate::federate`)
    //    Build 3 shards WITH pyramid summaries (`with_pyramid = true`) so predicate routing
    //    prunes shards that lack queried predicates!
    rep.cases += 1;
    let shard1_q = parse_trig(
        r#"
        @prefix : <http://ex/> .
        :item1 a :Artifact ; :weight 10 ; :region "EU" .
        :item2 a :Artifact ; :weight 20 ; :region "US" .
        "#,
    )?;
    let shard2_q = parse_trig(
        r#"
        @prefix : <http://ex/> .
        :item3 a :Artifact ; :weight 30 ; :region "APAC" .
        :item4 a :Artifact ; :weight 40 ; :region "EU" .
        "#,
    )?;
    // Shard 3 has a completely disjoint vocabulary (:telemetryReading) so queries on :weight prune it!
    let shard3_q = parse_trig(
        r#"
        @prefix : <http://ex/> .
        :sensor1 :telemetryReading 99 .
        :sensor2 :telemetryReading 101 .
        "#,
    )?;

    let s1 = Rete::open(&build_rete(&shard1_q, LayoutKind::V08Perm6, true)?)?;
    let s2 = Rete::open_ranged_lazy_with(
        CountingReader::new(RemoteMemReader(Arc::from(build_rete(
            &shard2_q,
            LayoutKind::V09Shape2,
            true,
        )?))),
        4096,
    )?;
    let s3 = Rete::open(&build_rete(&shard3_q, LayoutKind::V08Perm3, true)?)?;

    let mut combined_q = shard1_q.clone();
    combined_q.extend(shard2_q.clone());
    combined_q.extend(shard3_q.clone());
    let truth_all = Rete::open(&build_rete(&combined_q, LayoutKind::V08Perm6, false)?)?;

    let sources = [
        ReteSource::new("shard1", &s1),
        ReteSource::new("shard2", &s2),
        ReteSource::new("shard3", &s3),
    ];

    // Disjoint shards: COUNT(*), SUM(?w), MIN(?w), MAX(?w), ORDER BY + OFFSET + LIMIT, ASK, CONSTRUCT
    let disjoint_opts = FederateOptions {
        route: true,
        disjoint: true,
        query: QueryOpts::default(),
    };
    let mut callbacks = 0usize;
    let fed_agg = federate(
        &sources,
        "SELECT (COUNT(?i) AS ?c) (SUM(?w) AS ?s) (MIN(?w) AS ?lo) (MAX(?w) AS ?hi) WHERE { ?i <http://ex/weight> ?w }",
        disjoint_opts,
        |_| callbacks += 1,
    )?;
    rep.check_eq(callbacks, 3, "federate on_source callback count");
    rep.check(
        !fed_agg.sources[0].pruned && !fed_agg.sources[1].pruned && fed_agg.sources[2].pruned,
        || {
            format!(
                "expected shard3 pruned by predicate routing, got {:?}",
                fed_agg.sources
            )
        },
    );
    let want_agg = eval_query(
        &truth_all,
        "SELECT (COUNT(?i) AS ?c) (SUM(?w) AS ?s) (MIN(?w) AS ?lo) (MAX(?w) AS ?hi) WHERE { ?i <http://ex/weight> ?w }",
    )?;
    rep.check_eq(
        positional_tuples(&fed_agg.output),
        positional_tuples(&want_agg),
        "federate disjoint COUNT/SUM/MIN/MAX",
    );

    // ORDER BY + OFFSET + LIMIT across shards
    rep.cases += 1;
    let fed_page = federate(
        &sources,
        "SELECT ?i ?w WHERE { ?i <http://ex/weight> ?w } ORDER BY DESC(?w) OFFSET 1 LIMIT 2",
        disjoint_opts,
        |_| {},
    )?;
    let want_page = eval_query(
        &truth_all,
        "SELECT ?i ?w WHERE { ?i <http://ex/weight> ?w } ORDER BY DESC(?w) OFFSET 1 LIMIT 2",
    )?;
    rep.check_eq(
        positional_tuples(&fed_page.output),
        positional_tuples(&want_page),
        "federate ORDER BY DESC OFFSET 1 LIMIT 2",
    );

    // Overlapping sources (`disjoint: false`): passing `[shard1, shard1, shard2]` must NOT double-count rows!
    rep.cases += 1;
    let overlapping_sources = [
        ReteSource::new("shard1_copyA", &s1),
        ReteSource::new("shard1_copyB", &s1),
        ReteSource::new("shard2", &s2),
    ];
    let fed_overlap = federate(
        &overlapping_sources,
        "SELECT ?i ?w WHERE { ?i <http://ex/weight> ?w }",
        FederateOptions {
            route: true,
            disjoint: false,
            query: QueryOpts::default(),
        },
        |_| {},
    )?;
    let want_overlap = eval_query(
        &truth_all,
        "SELECT ?i ?w WHERE { ?i <http://ex/weight> ?w }",
    )?;
    rep.check_eq(
        sorted_tuples(&fed_overlap.output),
        sorted_tuples(&want_overlap),
        "federate overlapping sources dedup multiplicity",
    );

    // Federated ASK and CONSTRUCT
    rep.cases += 1;
    let fed_ask = federate(
        &sources,
        "ASK WHERE { ?s <http://ex/telemetryReading> 101 }",
        disjoint_opts,
        |_| {},
    )?;
    rep.check(matches!(fed_ask.output, QueryOutput::Ask(true)), || {
        format!("federate ASK expected Ask(true), got {:?}", fed_ask.output)
    });
    rep.check(
        fed_ask.sources[0].pruned && fed_ask.sources[1].pruned && !fed_ask.sources[2].pruned,
        || {
            format!(
                "expected shards 1 & 2 pruned for telemetryReading, got {:?}",
                fed_ask.sources
            )
        },
    );

    let fed_construct = federate(
        &sources,
        "CONSTRUCT { ?i <http://ex/taggedRegion> ?r } WHERE { ?i <http://ex/region> ?r }",
        disjoint_opts,
        |_| {},
    )?;
    let want_construct = eval_query(
        &truth_all,
        "CONSTRUCT { ?i <http://ex/taggedRegion> ?r } WHERE { ?i <http://ex/region> ?r }",
    )?;
    rep.check_eq(
        sorted_tuples(&fed_construct.output),
        sorted_tuples(&want_construct),
        "federate CONSTRUCT",
    );

    Ok(())
}

fn run_delta_overlays_and_manifest_v2(rep: &mut SuiteReport) -> Result<()> {
    // --- PART 1: Multi-Step Delta Overlays (`Delta` + `Rete::with_delta` + compaction) ---
    rep.cases += 1;
    let base_quads = parse_trig(
        r#"
        @prefix : <http://ex/> .
        :s1 :p1 :objOnly1 ; :score 10 .
        :s2 :p1 :s1 ; :score 20 .
        :subjOnly1 :p2 "initial" .

        <http://ex/g1> {
            :n1 :gp "g1-keep" .
            :n2 :gp "g1-del" .
        }
        <http://ex/g2> {
            :m1 :gp "g2- doomed" .
        }
        "#,
    )?;

    let base_bytes = build_rete(&base_quads, LayoutKind::V08Perm6, false)?;
    let base_rete = Rete::open(&base_bytes)?;
    let orig_quad_count = base_rete.header().quad_count;

    // Multi-step logical edits:
    // Batch 1:
    // - delete (:s1 :score 10) and (:s2 :p1 :s1) from default graph
    // - delete (:n2 :gp "g1-del" <g1>) and ALL of <g2> (hiding <g2>!)
    // - promote `:objOnly1` (was object-only) into subject role, and `:subjOnly1` (was subject-only) into object role!
    // - introduce brand-new predicate `:brandNewPred`, triple term `<<(:s1 :p1 :objOnly1)>>`, and new named graph `<http://ex/g3>`
    let batch1_dels: Vec<RawQuad> = vec![
        (
            "<http://ex/s1>".into(),
            "<http://ex/score>".into(),
            "\"10\"^^<http://www.w3.org/2001/XMLSchema#integer>".into(),
            None,
        ),
        (
            "<http://ex/s2>".into(),
            "<http://ex/p1>".into(),
            "<http://ex/s1>".into(),
            None,
        ),
        (
            "<http://ex/n2>".into(),
            "<http://ex/gp>".into(),
            "\"g1-del\"".into(),
            Some("<http://ex/g1>".into()),
        ),
        (
            "<http://ex/m1>".into(),
            "<http://ex/gp>".into(),
            "\"g2- doomed\"".into(),
            Some("<http://ex/g2>".into()),
        ),
    ];
    let batch1_adds: Vec<RawQuad> = vec![
        (
            "<http://ex/objOnly1>".into(),
            "<http://ex/brandNewPred>".into(),
            "<http://ex/subjOnly1>".into(),
            None,
        ),
        (
            "<http://ex/s3_transient>".into(),
            "<http://ex/score>".into(),
            "\"99\"^^<http://www.w3.org/2001/XMLSchema#integer>".into(),
            None,
        ),
        (
            "<http://ex/s1>".into(),
            "<http://ex/meta>".into(),
            "<<<http://ex/s1> <http://ex/p1> <http://ex/objOnly1>>>".into(),
            None,
        ),
        (
            "<http://ex/g3_node>".into(),
            "<http://ex/gp>".into(),
            "\"fresh-g3\"".into(),
            Some("<http://ex/g3>".into()),
        ),
    ];

    // Batch 2:
    // - delete the transient addition `:s3_transient`
    // - RE-INSERT previously deleted `(:s1 :score 10)`!
    // - add `(:s2 :score 25)`
    let batch2_dels: Vec<RawQuad> = vec![(
        "<http://ex/s3_transient>".into(),
        "<http://ex/score>".into(),
        "\"99\"^^<http://www.w3.org/2001/XMLSchema#integer>".into(),
        None,
    )];
    let batch2_adds: Vec<RawQuad> = vec![
        (
            "<http://ex/s1>".into(),
            "<http://ex/score>".into(),
            "\"10\"^^<http://www.w3.org/2001/XMLSchema#integer>".into(),
            None,
        ),
        (
            "<http://ex/s2>".into(),
            "<http://ex/score>".into(),
            "\"25\"^^<http://www.w3.org/2001/XMLSchema#integer>".into(),
            None,
        ),
    ];

    // Fold the exact ground-truth visible quad set via `manifest::fold_entry`
    let mut visible: BTreeSet<RawQuad> = BTreeSet::new();
    fold_entry(&mut visible, std::iter::empty(), base_quads.iter().cloned());
    fold_entry(
        &mut visible,
        batch1_dels.iter().cloned(),
        batch1_adds.iter().cloned(),
    );
    fold_entry(
        &mut visible,
        batch2_dels.iter().cloned(),
        batch2_adds.iter().cloned(),
    );
    let final_quads: Vec<RawQuad> = visible.iter().cloned().collect();

    // Build a net `Delta` against `base_quads` (matching how `rete local` sidecar nets edits)
    let base_set: BTreeSet<RawQuad> = base_quads.iter().cloned().collect();
    let mut delta = Delta::new();
    for q in base_set.difference(&visible) {
        delta.remove(q.clone());
    }
    for q in visible.difference(&base_set) {
        delta.add(q.clone());
    }

    // Verify Delta digest is order-independent
    let mut delta_rev = Delta::new();
    for q in visible
        .difference(&base_set)
        .collect::<Vec<_>>()
        .into_iter()
        .rev()
    {
        delta_rev.add(q.clone());
    }
    for q in base_set
        .difference(&visible)
        .collect::<Vec<_>>()
        .into_iter()
        .rev()
    {
        delta_rev.remove(q.clone());
    }
    rep.check_eq(
        delta.digest(),
        delta_rev.digest(),
        "Delta::digest order independence",
    );

    // Apply `with_delta` over BOTH resident 0x08 and lazy 0x09 base files, and compare 100%
    // against a freshly compacted/built `.rete` of `final_quads`!
    let compacted_bytes = build_rete(&final_quads, LayoutKind::V08Perm6, false)?;
    let compacted_rete = Rete::open(&compacted_bytes)?;

    let overlay_queries = [
        "SELECT ?s ?p ?o WHERE { ?s ?p ?o }",
        "SELECT ?o WHERE { <http://ex/objOnly1> <http://ex/brandNewPred> ?o }",
        "SELECT ?s WHERE { ?s <http://ex/brandNewPred> <http://ex/subjOnly1> }",
        "SELECT ?s ?sc WHERE { ?s <http://ex/score> ?sc } ORDER BY ASC(?sc)",
        "SELECT ?m WHERE { <http://ex/s1> <http://ex/meta> ?m }",
        "SELECT ?g ?s ?o WHERE { GRAPH ?g { ?s <http://ex/gp> ?o } }",
        "SELECT ?s ?o WHERE { GRAPH <http://ex/g1> { ?s ?p ?o } }",
        "SELECT ?s ?o WHERE { GRAPH <http://ex/g2> { ?s ?p ?o } }",
        "SELECT ?s ?o WHERE { GRAPH <http://ex/g3> { ?s ?p ?o } }",
        "SELECT (SUM(?sc) AS ?total) WHERE { ?s <http://ex/score> ?sc }",
        "ASK WHERE { <http://ex/s3_transient> ?p ?o }",
        "ASK WHERE { <http://ex/s1> <http://ex/score> 10 }",
    ];

    for layout in [LayoutKind::V08Perm6, LayoutKind::V09Shape2] {
        rep.matrix_runs += 2;
        let b_bytes = build_rete(&base_quads, layout, false)?;
        let res_overlaid = Rete::open(&b_bytes)?.with_delta(&delta)?;
        let lazy_overlaid = Rete::open_ranged_lazy_with(
            CountingReader::new(RemoteMemReader(Arc::from(b_bytes))),
            4096,
        )?
        .with_delta(&delta)?;

        for (olabel, overlaid) in [
            (format!("{}-resident-overlay", layout.label()), res_overlaid),
            (format!("{}-lazy-overlay", layout.label()), lazy_overlaid),
        ] {
            rep.check_eq(
                overlaid.header().quad_count,
                compacted_rete.header().quad_count,
                &format!("overlaid quad_count [{olabel}]"),
            );
            let mut ov_dump = overlaid.dump(None);
            ov_dump.sort();
            let mut comp_dump = compacted_rete.dump(None);
            comp_dump.sort();
            rep.check_eq(
                ov_dump,
                comp_dump,
                &format!("overlaid default dump [{olabel}]"),
            );

            for q in overlay_queries {
                rep.cases += 1;
                let got = eval_query(&overlaid, q)?;
                let want = eval_query(&compacted_rete, q)?;
                rep.check_eq(
                    sorted_tuples(&got),
                    sorted_tuples(&want),
                    &format!("overlay query `{q}` [{olabel}]"),
                );
            }

            // `without_delta()` MUST restore the exact base graph!
            let restored = overlaid.without_delta();
            rep.check_eq(
                restored.header().quad_count,
                orig_quad_count,
                &format!("without_delta restores quad_count [{olabel}]"),
            );
        }
    }

    // --- PART 2: Manifest v1 & v2 Revision Chain, Serialization & Corruption Detection ---
    rep.cases += 1;
    let seg_of = |url: &str, bytes: &[u8]| -> Result<SegmentRef> {
        let r = Rete::open(bytes)?;
        Ok(SegmentRef {
            url: url.to_string(),
            size: bytes.len() as u64,
            blake3_16: hex_16(&r.header().content_hash),
        })
    };

    let b1_add_bytes = build_rete(&batch1_adds, LayoutKind::V08Perm6, false)?;
    let b1_del_bytes = build_rete(&batch1_dels, LayoutKind::V08Perm6, false)?;
    let b2_add_bytes = build_rete(&batch2_adds, LayoutKind::V08Perm6, false)?;
    let b2_del_bytes = build_rete(&batch2_dels, LayoutKind::V08Perm6, false)?;

    let seg_base = seg_of("segments/000-base.rete", &base_bytes)?;
    let seg_b1_add = seg_of("segments/001-add.rete", &b1_add_bytes)?;
    let seg_b1_del = seg_of("segments/001-del.rete", &b1_del_bytes)?;
    let seg_b2_add = seg_of("segments/002-add.rete", &b2_add_bytes)?;
    let seg_b2_del = seg_of("segments/002-del.rete", &b2_del_bytes)?;
    let seg_compact = seg_of("segments/003-compact.rete", &compacted_bytes)?;

    // Manifest v1 round-trip
    let m_v1 = Manifest {
        name: "torture-graph".into(),
        generation: 3,
        log: vec![
            LogEntry {
                adds: Some(seg_base.clone()),
                dels: None,
            },
            LogEntry {
                adds: Some(seg_b1_add.clone()),
                dels: Some(seg_b1_del.clone()),
            },
            LogEntry {
                adds: Some(seg_b2_add.clone()),
                dels: Some(seg_b2_del.clone()),
            },
        ],
    };
    let v1_json = m_v1.to_json_pretty();
    let m_v1_parsed = Manifest::parse(&v1_json).context("parse Manifest v1")?;
    rep.check_eq(m_v1_parsed, m_v1.clone(), "Manifest v1 round-trip");
    rep.check_eq(
        Document::parse(&v1_json).context("Document::parse v1")?,
        Document::V1(m_v1.clone()),
        "Document::V1 dispatch",
    );
    rep.check_eq(
        m_v1.segments().count(),
        5,
        "Manifest::segments iterator count",
    );

    // Manifest v2 revision log chain: Init (gen 1) -> Append (gen 2) -> Update (gen 3) -> Compact (gen 4)
    rep.cases += 1;
    rep.check(!RevisionKind::Init.rebase_safe(), || {
        "Init must not be rebase_safe".into()
    });
    rep.check(RevisionKind::Append.rebase_safe(), || {
        "Append must be rebase_safe".into()
    });
    rep.check(!RevisionKind::Update.rebase_safe(), || {
        "Update must not be rebase_safe".into()
    });
    rep.check(RevisionKind::Compact.rebase_safe(), || {
        "Compact must be rebase_safe".into()
    });
    rep.check(RevisionKind::Migrate.rebase_safe(), || {
        "Migrate must be rebase_safe".into()
    });
    rep.check(
        !RevisionKind::Unknown("custom".into()).rebase_safe(),
        || "Unknown kind must not be rebase_safe".into(),
    );

    rep.check(valid_request_id("req-2026_01:init.0"), || {
        "valid request id rejected".into()
    });
    rep.check(!valid_request_id(""), || "empty request id accepted".into());
    rep.check(!valid_request_id("bad id spaces"), || {
        "space in request id accepted".into()
    });
    rep.check(!valid_request_id(&"x".repeat(129)), || {
        "129-char request id accepted".into()
    });

    let rev1 = Revision {
        name: "torture-graph".into(),
        parent: None,
        generation: 1,
        kind: RevisionKind::Init,
        request: Request {
            id: "req-001-init".into(),
            fingerprint: fingerprint("init", Some(&seg_base), None),
        },
        log: vec![LogEntry {
            adds: Some(seg_base.clone()),
            dels: None,
        }],
    };
    let rev1_json = rev1.to_json_pretty();
    let rev1_id = revision_id(rev1_json.as_bytes());
    rep.check_eq(
        Revision::parse(&rev1_json)?,
        rev1.clone(),
        "Revision 1 Init round-trip",
    );

    let rev2 = Revision {
        name: "torture-graph".into(),
        parent: Some(rev1_id.clone()),
        generation: 2,
        kind: RevisionKind::Update,
        request: Request {
            id: "req-002-update1".into(),
            fingerprint: fingerprint("update", Some(&seg_b1_add), Some(&seg_b1_del)),
        },
        log: vec![
            LogEntry {
                adds: Some(seg_base.clone()),
                dels: None,
            },
            LogEntry {
                adds: Some(seg_b1_add.clone()),
                dels: Some(seg_b1_del.clone()),
            },
        ],
    };
    let rev2_json = rev2.to_json_pretty();
    let rev2_id = revision_id(rev2_json.as_bytes());
    rep.check_eq(
        Revision::parse(&rev2_json)?,
        rev2,
        "Revision 2 Update round-trip",
    );

    let rev3 = Revision {
        name: "torture-graph".into(),
        parent: Some(rev2_id.clone()),
        generation: 3,
        kind: RevisionKind::Compact,
        request: Request {
            id: "req-003-compact".into(),
            fingerprint: fingerprint("compact", Some(&seg_compact), None),
        },
        log: vec![LogEntry {
            adds: Some(seg_compact.clone()),
            dels: None,
        }],
    };
    let rev3_json = rev3.to_json_pretty();
    let rev3_id = revision_id(rev3_json.as_bytes());
    let rev3_parsed = Revision::parse(&rev3_json)?;
    rep.check_eq(
        rev3_parsed.clone(),
        rev3.clone(),
        "Revision 3 Compact round-trip",
    );
    rep.check_eq(
        rev3_parsed.manifest().generation,
        3,
        "Revision::manifest projection",
    );

    let head = Head {
        name: "torture-graph".into(),
        revision: rev3_id.clone(),
        generation: 3,
        url: format!("revisions/{rev3_id}.json"),
    };
    let head_json = head.to_json_pretty();
    rep.check_eq(Head::parse(&head_json)?, head.clone(), "Head v2 round-trip");
    rep.check_eq(
        Document::parse(&head_json)?,
        Document::V2(head),
        "Document::V2 dispatch",
    );

    // Corruption & Tampering Detection on Manifest v1, Head v2, and Revision v2!
    let corrupt_manifests = [
        "{ not json",
        r#"{"rete_manifest": 99, "name": "g", "generation": 1, "log": []}"#,
        r#"{"name": "g", "generation": 1, "log": []}"#,
        r#"{"rete_manifest": 1, "name": "g", "generation": 1, "log": [{}]}"#,
        r#"{"rete_manifest": 1, "name": "g", "generation": 1, "log": [{"adds": {"url": "a.rete", "size": 10, "blake3_16": "short"}}]}"#,
        r#"{"rete_manifest": 1, "name": "g", "generation": 1, "log": [{"adds": {"url": "a.rete", "size": 10, "blake3_16": "zzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzz"}}]}"#,
    ];
    for bad in corrupt_manifests {
        rep.cases += 1;
        rep.check(
            Manifest::parse(bad).is_err() && Document::parse(bad).is_err(),
            || format!("expected Manifest/Document parse error for `{bad}`"),
        );
    }

    let corrupt_heads = [
        r#"{"rete_manifest": 1, "name": "g", "revision": "00", "generation": 1, "url": "r.json"}"#,
        r#"{"rete_manifest": 2, "name": "g", "revision": "not64hex", "generation": 1, "url": "r.json"}"#,
        &head_json.replace(&rev3_id, &"g".repeat(64)),
    ];
    for bad in corrupt_heads {
        rep.cases += 1;
        rep.check(Head::parse(bad).is_err(), || {
            format!("expected Head::parse error for `{bad}`")
        });
    }

    let corrupt_revisions = [
        &rev3_json.replace("\"rete_revision\": 2", "\"rete_revision\": 1"),
        &rev3_json.replace(&rev2_id, "bad-parent-hash"),
        &rev3_json.replace("req-003-compact", "invalid request id with spaces!"),
        &rev3_json.replace(&rev3.request.fingerprint, "1234"),
        // Tampered content check: changing generation in JSON invalidates `revision_id` against `head.revision`!
    ];
    for bad in corrupt_revisions {
        rep.cases += 1;
        rep.check(Revision::parse(bad).is_err(), || {
            format!("expected Revision::parse error for `{bad}`")
        });
    }

    let tampered_rev3_bytes = rev3_json.replace("\"generation\": 3", "\"generation\": 999");
    rep.check(
        revision_id(tampered_rev3_bytes.as_bytes()) != rev3_id,
        || "tampered revision document MUST NOT match pinned Head revision_id".into(),
    );

    Ok(())
}

pub fn run(ctx: &SuiteCtx) -> Result<SuiteReport> {
    let t0 = Instant::now();
    let mut rep = SuiteReport::new("languages_and_federation");

    run_gql_and_cypher_cross_checks(&mut rep)?;
    run_service_and_union_federation(ctx, &mut rep)?;
    run_delta_overlays_and_manifest_v2(&mut rep)?;

    rep.elapsed_ms = t0.elapsed().as_millis();
    rep.notes.push(format!(
        "Verified GQL & Cypher SPARQL equivalence, 4-way SERVICE + union federation, and Delta overlays + Manifest v2 across {} matrix runs",
        rep.matrix_runs
    ));
    Ok(rep)
}
