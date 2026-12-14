use std::collections::{BTreeMap, BTreeSet};
use std::io;
use std::sync::Arc;
use std::time::Instant;

use anyhow::{Context, Result};
use rete_core::build_record::finish_in_ram_with;
use rete_core::index::PermSet;
use rete_core::ingest::{
    assemble_dataset_opts, parse_turtle, AssembleOptions, GraphLayout, RawQuad,
};
use rete_core::reader::{CountingReader, RangeReader, SliceReader};
use rete_core::reason::reason;
use rete_core::shacl::{validate_shacl, DataGraph, ReteGraph, Severity, ShaclError, ShaclShapes};
use rete_core::sparql::{
    eval_query, eval_query_reasoned, eval_sparql, eval_sparql_reasoned, QueryOutput,
};
use rete_core::v06::write::WriteOpts;
use rete_core::write_opts::ShapeOpts;
use rete_core::{read_schema_coherence_ranged, verify, verify_ranged, Binding, Rete};

use crate::harness::{RunMode, SuiteCtx, SuiteReport};

const OWL_EQUIVALENT_CLASS: &str = "<http://www.w3.org/2002/07/owl#equivalentClass>";
const OWL_EQUIVALENT_PROP: &str = "<http://www.w3.org/2002/07/owl#equivalentProperty>";
const RDFS_SUBCLASS_OF: &str = "<http://www.w3.org/2000/01/rdf-schema#subClassOf>";
const RDFS_SUBPROPERTY_OF: &str = "<http://www.w3.org/2000/01/rdf-schema#subPropertyOf>";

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

fn build_rete_bytes(quads: &[RawQuad], layout: LayoutKind, with_pyramid: bool) -> Result<Vec<u8>> {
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

type MatrixCell = (String, Rete, Option<Arc<CountingReader<RemoteMemReader>>>);

fn open_matrix(
    quads: &[RawQuad],
    with_pyramid: bool,
    rep: &mut SuiteReport,
) -> Result<Vec<MatrixCell>> {
    let mut out = Vec::with_capacity(6);
    for layout in LayoutKind::ALL {
        let bytes = build_rete_bytes(quads, layout, with_pyramid)?;
        rep.check(verify(&bytes).unwrap_or(false), || {
            format!("verify failed for {}", layout.label())
        });
        let slice_reader = SliceReader::new(&bytes);
        rep.check(verify_ranged(&slice_reader).unwrap_or(false), || {
            format!("verify_ranged failed for {}", layout.label())
        });
        if matches!(layout, LayoutKind::V09Shape2) {
            rep.check_eq(bytes[4], 0x09, "0x09 version byte");
        } else {
            rep.check_eq(bytes[4], 0x08, "0x08 version byte");
        }

        let resident = Rete::open(&bytes)
            .with_context(|| format!("resident open failed for {}", layout.label()))?;
        out.push((format!("{}-resident", layout.label()), resident, None));

        let shared: Arc<[u8]> = Arc::from(bytes);
        let counter = Arc::new(CountingReader::new(RemoteMemReader(shared)));
        let lazy = Rete::open_ranged_lazy_with(Arc::clone(&counter), 4096)
            .with_context(|| format!("lazy open failed for {}", layout.label()))?;
        out.push((format!("{}-lazy", layout.label()), lazy, Some(counter)));
    }
    Ok(out)
}

fn triples_to_quads(triples: &[(String, String, String)]) -> Vec<RawQuad> {
    triples
        .iter()
        .map(|(s, p, o)| (s.clone(), p.clone(), o.clone(), None))
        .collect()
}

/// Expand `owl:equivalentClass` into mutual `rdfs:subClassOf` and
/// `owl:equivalentProperty` into mutual `rdfs:subPropertyOf` so both the
/// forward-chaining `reason()` closure and the OWL 2 QL query rewriter see the
/// equivalence axioms directly.
fn expand_equivalence_axioms(
    triples: &[(String, String, String)],
) -> Vec<(String, String, String)> {
    let mut set: BTreeSet<(String, String, String)> = triples.iter().cloned().collect();
    for (s, p, o) in triples {
        if p == OWL_EQUIVALENT_CLASS {
            set.insert((s.clone(), RDFS_SUBCLASS_OF.to_string(), o.clone()));
            set.insert((o.clone(), RDFS_SUBCLASS_OF.to_string(), s.clone()));
        } else if p == OWL_EQUIVALENT_PROP {
            set.insert((s.clone(), RDFS_SUBPROPERTY_OF.to_string(), o.clone()));
            set.insert((o.clone(), RDFS_SUBPROPERTY_OF.to_string(), s.clone()));
        }
    }
    set.into_iter().collect()
}

fn canonical_rows(vars: &[String], bindings: &[Binding]) -> Vec<Vec<(String, String)>> {
    let mut rows: Vec<Vec<(String, String)>> = bindings
        .iter()
        .map(|b| {
            let mut row = Vec::new();
            for v in vars {
                if let Some(val) = b.get(v) {
                    row.push((v.clone(), val.clone()));
                }
            }
            row
        })
        .collect();
    rows.sort();
    rows
}

fn canonical_output(out: &QueryOutput) -> String {
    match out {
        QueryOutput::Select(vars, solutions) => {
            let rows = canonical_rows(vars, solutions);
            format!("SELECT:{vars:?}:{rows:?}")
        }
        QueryOutput::Ask(b) => format!("ASK:{b}"),
        QueryOutput::Construct(ts) => {
            let mut sorted = ts.clone();
            sorted.sort();
            sorted.dedup();
            format!("CONSTRUCT:{sorted:?}")
        }
        other => format!("OTHER:{other:?}"),
    }
}

fn run_owl2_ql_and_rdfs_matrix(ctx: &SuiteCtx, rep: &mut SuiteReport) -> Result<()> {
    // Rich ontology covering:
    // 1. Deep 5-level subClassOf chain: Intern < JuniorEng < Engineer < Staff < Agent
    // 2. Diamond subClassOf: ResearchLead < Scientist, ResearchLead < Manager, both < Professional < Agent
    // 3. Cyclic subClassOf equivalence: Author < Creator < Author, plus 3-cycle CycA < CycB < CycC < CycA
    // 4. owl:equivalentClass: Monograph == Book, Book < Publication < Work
    // 5. subPropertyOf chain & diamond:
    //    firstAuthored < wrote, leadSupervised < mentors & leadSupervised < supervises, both < guides
    // 6. Cyclic subPropertyOf & owl:equivalentProperty:
    //    cites < references < cites, coWrote === collaboratedOn
    // 7. rdfs:domain & rdfs:range interacting with subPropertyOf & subClassOf:
    //    publishedIn domain Paper, range Venue; Paper < Publication; journalPublishedIn < publishedIn
    // 8. owl:inverseOf (both directions + subproperties + self-inverse symmetric role):
    //    wrote inverseOf writtenBy; peerOf inverseOf peerOf (symmetric in QL!)
    let extra_instances: usize = match ctx.mode {
        RunMode::Fast => 12,
        RunMode::Standard => 36,
        RunMode::Soak => 120,
    };

    let mut ttl = String::from(
        r#"
        @prefix : <http://ex/> .
        @prefix rdf: <http://www.w3.org/1999/02/22-rdf-syntax-ns#> .
        @prefix rdfs: <http://www.w3.org/2000/01/rdf-schema#> .
        @prefix owl: <http://www.w3.org/2002/07/owl#> .

        # Deep subClassOf chain
        :Intern rdfs:subClassOf :JuniorEng .
        :JuniorEng rdfs:subClassOf :Engineer .
        :Engineer rdfs:subClassOf :Staff .
        :Staff rdfs:subClassOf :Agent .

        # Diamond subClassOf
        :ResearchLead rdfs:subClassOf :Scientist , :Manager .
        :Scientist rdfs:subClassOf :Professional .
        :Manager rdfs:subClassOf :Professional .
        :Professional rdfs:subClassOf :Agent .

        # Cyclic subClassOf (2-cycle and 3-cycle)
        :Author rdfs:subClassOf :Creator .
        :Creator rdfs:subClassOf :Author .
        :CycA rdfs:subClassOf :CycB .
        :CycB rdfs:subClassOf :CycC .
        :CycC rdfs:subClassOf :CycA .

        # owl:equivalentClass
        :Monograph owl:equivalentClass :Book .
        :Book rdfs:subClassOf :Publication .
        :Paper rdfs:subClassOf :Publication .
        :Publication rdfs:subClassOf :Work .

        # subPropertyOf chains & diamonds & cycles
        :firstAuthored rdfs:subPropertyOf :wrote .
        :ghostAuthored rdfs:subPropertyOf :firstAuthored .
        :leadSupervised rdfs:subPropertyOf :mentors , :supervises .
        :mentors rdfs:subPropertyOf :guides .
        :supervises rdfs:subPropertyOf :guides .
        :cites rdfs:subPropertyOf :references .
        :references rdfs:subPropertyOf :cites .
        :coWrote owl:equivalentProperty :collaboratedOn .
        :collaboratedOn rdfs:subPropertyOf :interactsWith .

        # domain & range
        :publishedIn rdfs:domain :Paper ; rdfs:range :Venue .
        :journalPublishedIn rdfs:subPropertyOf :publishedIn .
        :Venue rdfs:subClassOf :Organization .
        :guides rdfs:domain :MentorRole ; rdfs:range :MenteeRole .

        # owl:inverseOf (both declared directions + symmetric self-inverse)
        :wrote owl:inverseOf :writtenBy .
        :authoredByPrimary rdfs:subPropertyOf :writtenBy .
        :peerOf owl:inverseOf :peerOf .

        # ABox assertions
        :alice a :Intern .
        :bob a :ResearchLead , :Author .
        :carol a :Creator , :CycB .
        :dave a :Monograph .
        :eve :ghostAuthored :paper1 .
        :paper2 :authoredByPrimary :frank .
        :paper1 :journalPublishedIn :nature .
        :paper2 :cites :paper1 .
        :paper3 :references :paper2 .
        :bob :leadSupervised :alice .
        :alice :coWrote :carol .
        :frank :peerOf :eve .
        "#,
    );

    for i in 0..extra_instances {
        match i % 4 {
            0 => ttl.push_str(&format!(
                "<http://ex/u{i}> a <http://ex/Intern> ; <http://ex/firstAuthored> <http://ex/w{i}> .\n"
            )),
            1 => ttl.push_str(&format!(
                "<http://ex/u{i}> a <http://ex/ResearchLead> ; <http://ex/leadSupervised> <http://ex/u{}> .\n",
                i.saturating_sub(1)
            )),
            2 => ttl.push_str(&format!(
                "<http://ex/w{i}> <http://ex/journalPublishedIn> <http://ex/v{}> ; <http://ex/authoredByPrimary> <http://ex/u{i}> .\n",
                i % 5
            )),
            _ => ttl.push_str(&format!(
                "<http://ex/u{i}> a <http://ex/CycA> ; <http://ex/peerOf> <http://ex/u{}> .\n",
                i.saturating_sub(2)
            )),
        }
    }

    let raw_triples = parse_turtle(&ttl).context("parse QL ontology turtle")?;
    let base_triples = expand_equivalence_axioms(&raw_triples);

    // Compute the forward-chaining deductive closure via `reason()` and materialize it.
    let reasoning = reason(&base_triples);
    rep.check(reasoning.inconsistencies.is_empty(), || {
        format!(
            "expected coherent QL ontology, got {:?}",
            reasoning.inconsistencies
        )
    });
    rep.check(!reasoning.inferred.is_empty(), || {
        "expected non-empty inferred triple set".to_string()
    });

    let mut closed_triples = base_triples.clone();
    closed_triples.extend(reasoning.inferred.iter().cloned());
    closed_triples.sort();
    closed_triples.dedup();

    let closed_bytes = build_rete_bytes(
        &triples_to_quads(&closed_triples),
        LayoutKind::V08Perm6,
        false,
    )?;
    let closed_rete = Rete::open(&closed_bytes)?;

    let raw_matrix = open_matrix(&triples_to_quads(&base_triples), false, rep)?;
    rep.matrix_runs += raw_matrix.len();

    let queries: &[(&str, &str)] = &[
        (
            "deep_subclass_agent",
            "SELECT DISTINCT ?x WHERE { ?x a <http://ex/Agent> }",
        ),
        (
            "diamond_professional",
            "SELECT DISTINCT ?x WHERE { ?x a <http://ex/Professional> }",
        ),
        (
            "cyclic_2_author",
            "SELECT DISTINCT ?x WHERE { ?x a <http://ex/Author> }",
        ),
        (
            "cyclic_2_creator",
            "SELECT DISTINCT ?x WHERE { ?x a <http://ex/Creator> }",
        ),
        (
            "cyclic_3_cyca",
            "SELECT DISTINCT ?x WHERE { ?x a <http://ex/CycA> }",
        ),
        (
            "cyclic_3_cycc",
            "SELECT DISTINCT ?x WHERE { ?x a <http://ex/CycC> }",
        ),
        (
            "equiv_class_book",
            "SELECT DISTINCT ?x WHERE { ?x a <http://ex/Book> }",
        ),
        (
            "equiv_class_monograph",
            "SELECT DISTINCT ?x WHERE { ?x a <http://ex/Monograph> }",
        ),
        (
            "domain_range_work",
            "SELECT DISTINCT ?w WHERE { ?w a <http://ex/Work> }",
        ),
        (
            "range_subclass_org",
            "SELECT DISTINCT ?o WHERE { ?o a <http://ex/Organization> }",
        ),
        (
            "domain_subprop_mentor",
            "SELECT DISTINCT ?m ?e WHERE { ?m a <http://ex/MentorRole> . ?m <http://ex/guides> ?e . ?e a <http://ex/MenteeRole> }",
        ),
        (
            "subprop_diamond_guides",
            "SELECT DISTINCT ?s ?o WHERE { ?s <http://ex/guides> ?o }",
        ),
        (
            "cyclic_subprop_cites",
            "SELECT DISTINCT ?a ?b WHERE { ?a <http://ex/cites> ?b }",
        ),
        (
            "equiv_prop_cowrote",
            "SELECT DISTINCT ?a ?b WHERE { ?a <http://ex/collaboratedOn> ?b }",
        ),
        (
            "inverse_wrote",
            "SELECT DISTINCT ?author ?work WHERE { ?author <http://ex/wrote> ?work }",
        ),
        (
            "inverse_written_by",
            "SELECT DISTINCT ?work ?author WHERE { ?work <http://ex/writtenBy> ?author }",
        ),
        (
            "self_inverse_peer",
            "SELECT DISTINCT ?a ?b WHERE { ?a <http://ex/peerOf> ?b }",
        ),
        (
            "multi_join_author_org",
            "SELECT DISTINCT ?author ?venue WHERE { ?author <http://ex/wrote> ?paper . ?paper <http://ex/publishedIn> ?venue . ?venue a <http://ex/Organization> }",
        ),
        (
            "optional_and_filter",
            "SELECT DISTINCT ?u ?w WHERE { ?u a <http://ex/Staff> OPTIONAL { ?u <http://ex/wrote> ?w } FILTER(CONTAINS(STR(?u), \"ex/\")) }",
        ),
        (
            "union_and_minus",
            "SELECT DISTINCT ?x WHERE { { ?x a <http://ex/Scientist> } UNION { ?x a <http://ex/Engineer> } MINUS { ?x a <http://ex/CycC> } }",
        ),
        (
            "ask_entailed_eve_wrote",
            "ASK WHERE { <http://ex/eve> <http://ex/wrote> <http://ex/paper1> }",
        ),
        (
            "ask_entailed_frank_wrote",
            "ASK WHERE { <http://ex/frank> <http://ex/wrote> <http://ex/paper2> }",
        ),
        (
            "construct_entailed_works",
            "CONSTRUCT { ?author <http://ex/createdWork> ?w } WHERE { ?author <http://ex/wrote> ?w . ?w a <http://ex/Publication> }",
        ),
    ];

    for (qname, sparql) in queries {
        rep.cases += 1;
        let want_out = eval_query(&closed_rete, sparql)
            .with_context(|| format!("closed eval_query failed on {qname}"))?;
        let want_sig = canonical_output(&want_out);

        let is_select = sparql.trim_start().starts_with("SELECT");
        let want_select = if is_select {
            let (vars, sols) = eval_sparql(&closed_rete, sparql)?;
            Some(canonical_rows(&vars, &sols))
        } else {
            None
        };

        for (cell_label, rete, counter) in &raw_matrix {
            let got_out = eval_query_reasoned(rete, sparql)
                .with_context(|| format!("eval_query_reasoned failed on {qname} ({cell_label})"))?;
            rep.check_eq(
                canonical_output(&got_out),
                want_sig.clone(),
                &format!("QL query {qname} [{cell_label}]"),
            );

            if let Some(want_rows) = &want_select {
                let (gvars, gsols) = eval_sparql_reasoned(rete, sparql)?;
                let got_rows = canonical_rows(&gvars, &gsols);
                rep.check_eq(
                    got_rows,
                    want_rows.clone(),
                    &format!("eval_sparql_reasoned {qname} [{cell_label}]"),
                );
            }
            if let Some(c) = counter {
                rep.check(c.requests() > 0 && c.bytes_read() > 0, || {
                    format!("lazy reader recorded 0 reads on {cell_label}")
                });
            }
        }
    }

    // Also test OWL 2 QL existential restrictions (`A ⊑ ∃P` and inverse `A ⊑ ∃P⁻`),
    // which answer queries with purely existential (undistinguished, single-use) variables!
    rep.cases += 1;
    let ex_ttl = r#"
        @prefix : <http://ex/> .
        @prefix rdfs: <http://www.w3.org/2000/01/rdf-schema#> .
        @prefix owl: <http://www.w3.org/2002/07/owl#> .

        :PhdStudent rdfs:subClassOf :GradStudent .
        :GradStudent rdfs:subClassOf [
            a owl:Restriction ;
            owl:onProperty :hasAdvisor ;
            owl:someValuesFrom :Professor
        ] .
        :advises owl:inverseOf :hasAdvisor .
        :linus a :PhdStudent .
        :ada :hasAdvisor :turing .
    "#;
    let ex_quads = triples_to_quads(&parse_turtle(ex_ttl)?);
    let ex_matrix = open_matrix(&ex_quads, false, rep)?;
    rep.matrix_runs += ex_matrix.len();
    for (cell_label, rete, _) in &ex_matrix {
        let (vars, sols) = eval_sparql_reasoned(
            rete,
            "SELECT DISTINCT ?s WHERE { ?s <http://ex/hasAdvisor> ?someone }",
        )?;
        let rows = canonical_rows(&vars, &sols);
        rep.check_eq(
            rows.len(),
            2,
            &format!("existential forward restriction count [{cell_label}]"),
        );

        // Inverse existential: `?advisor :advises ?s` where `?advisor` is undistinguished
        let (ivars, isols) = eval_sparql_reasoned(
            rete,
            "SELECT DISTINCT ?s WHERE { ?who <http://ex/advises> ?s }",
        )?;
        let irows = canonical_rows(&ivars, &isols);
        rep.check_eq(
            irows.len(),
            2,
            &format!("existential inverse restriction count [{cell_label}]"),
        );
    }

    Ok(())
}

fn run_owl_rl_materialization_and_coherence(rep: &mut SuiteReport) -> Result<()> {
    rep.cases += 1;
    // Test SymmetricProperty, TransitiveProperty (chains + cycles), functional properties,
    // disjoint classes, sameAs/differentFrom, owl:Nothing, and schema pyramid T-Box coherence!
    let rl_ttl = r#"
        @prefix : <http://ex/> .
        @prefix rdf: <http://www.w3.org/1999/02/22-rdf-syntax-ns#> .
        @prefix rdfs: <http://www.w3.org/2000/01/rdf-schema#> .
        @prefix owl: <http://www.w3.org/2002/07/owl#> .

        :ancestorOf a owl:TransitiveProperty ;
            rdfs:subPropertyOf :kinOf .
        :kinOf a owl:SymmetricProperty .
        :locatedIn a owl:TransitiveProperty .
        :contains owl:inverseOf :locatedIn .

        :n1 :ancestorOf :n2 .
        :n2 :ancestorOf :n3 .
        :n3 :ancestorOf :n4 .

        # Cyclic transitive graph must terminate cleanly at fixpoint
        :c1 :locatedIn :c2 .
        :c2 :locatedIn :c3 .
        :c3 :locatedIn :c1 .

        # Functional property reconciled via owl:sameAs (MUST NOT be flagged incoherent)
        :birthMother a owl:FunctionalProperty .
        :child1 :birthMother :momA , :momB .
        :momA owl:sameAs :momB .
    "#;
    let base = parse_turtle(rl_ttl)?;
    let r = reason(&base);
    rep.check(r.inconsistencies.is_empty(), || {
        format!(
            "expected coherent OWL-RL graph, got {:?}",
            r.inconsistencies
        )
    });

    let has_inf = |s: &str, p: &str, o: &str| -> bool {
        r.inferred
            .contains(&(s.to_string(), p.to_string(), o.to_string()))
    };
    // Transitive 3-hop closure
    rep.check(
        has_inf("<http://ex/n1>", "<http://ex/ancestorOf>", "<http://ex/n4>"),
        || "missing transitive n1 ancestorOf n4".to_string(),
    );
    // Transitive -> subPropertyOf -> SymmetricProperty cascade!
    rep.check(
        has_inf("<http://ex/n4>", "<http://ex/kinOf>", "<http://ex/n1>"),
        || "missing transitive+subprop+symmetric cascade n4 kinOf n1".to_string(),
    );
    // Cyclic transitive + inverseOf closure
    rep.check(
        has_inf("<http://ex/c1>", "<http://ex/contains>", "<http://ex/c2>"),
        || "missing cyclic transitive+inverse c1 contains c2".to_string(),
    );

    // Materialize into .rete across all 6 matrix layouts and verify SPARQL agrees!
    let mut full = base.clone();
    full.extend(r.inferred);
    let rl_matrix = open_matrix(&triples_to_quads(&full), false, rep)?;
    rep.matrix_runs += rl_matrix.len();
    for (label, rete, _) in &rl_matrix {
        let (_, sols) = eval_sparql(
            rete,
            "SELECT DISTINCT ?x ?y WHERE { ?x <http://ex/ancestorOf> ?y }",
        )?;
        // n1->{n2,n3,n4} (3) + n2->{n3,n4} (2) + n3->{n4} (1) = 6 pairs
        rep.check_eq(
            sols.len(),
            6,
            &format!("transitive ancestor pairs [{label}]"),
        );

        let (_, ksols) = eval_sparql(
            rete,
            "SELECT DISTINCT ?x WHERE { <http://ex/n4> <http://ex/kinOf> ?x }",
        )?;
        // n4 is kinOf n1, n2, n3
        rep.check_eq(
            ksols.len(),
            3,
            &format!("symmetric kinOf from n4 [{label}]"),
        );
    }

    // Incoherent A-Box detection: exercise all 4 inconsistency kinds simultaneously
    rep.cases += 1;
    let bad_ttl = r#"
        @prefix : <http://ex/> .
        @prefix rdfs: <http://www.w3.org/2000/01/rdf-schema#> .
        @prefix owl: <http://www.w3.org/2002/07/owl#> .

        :Mammal owl:disjointWith :Reptile .
        :Bat rdfs:subClassOf :Mammal .
        :platypus a :Bat , :Reptile .

        :x owl:sameAs :y ; owl:differentFrom :y .

        :primaryId a owl:FunctionalProperty .
        :user1 :primaryId "id-1" , "id-2" .

        :ghost a owl:Nothing .
    "#;
    let bad_r = reason(&parse_turtle(bad_ttl)?);
    let kinds: BTreeSet<&str> = bad_r.inconsistencies.iter().map(|i| i.kind).collect();
    for expected_kind in [
        "disjoint-classes",
        "sameas-differentfrom",
        "functional-property",
        "owl-nothing",
    ] {
        rep.check(kinds.contains(expected_kind), || {
            format!("missing expected inconsistency kind {expected_kind}, got {kinds:?}")
        });
    }

    // Tier-0 Schema Pyramid T-Box Coherence (`owl:equivalentClass` + `owl:disjointWith` + `subclass-cycle`)
    rep.cases += 1;
    let tbox_ttl = r#"
        @prefix : <http://ex/> .
        @prefix rdfs: <http://www.w3.org/2000/01/rdf-schema#> .
        @prefix owl: <http://www.w3.org/2002/07/owl#> .

        :EqLeft owl:equivalentClass :EqRight .
        :EqLeft rdfs:subClassOf :BranchA .
        :EqRight rdfs:subClassOf :BranchB .
        :BranchA owl:disjointWith :BranchB .
        :DoomedSub rdfs:subClassOf :EqLeft .

        :Loop1 rdfs:subClassOf :Loop2 .
        :Loop2 rdfs:subClassOf :Loop1 .

        :i1 a :EqLeft .
        :i2 a :EqRight .
        :i3 a :BranchA .
        :i4 a :BranchB .
        :i5 a :DoomedSub .
        :i6 a :Loop1 .
        :i7 a :Loop2 .
    "#;
    let tbox_bytes = build_rete_bytes(
        &triples_to_quads(&parse_turtle(tbox_ttl)?),
        LayoutKind::V08Perm6,
        true,
    )?;
    let reader = SliceReader::new(&tbox_bytes);
    let tbox_issues = read_schema_coherence_ranged(&reader)?
        .context("expected schema pyramid coherence report")?;
    let tbox_kinds: BTreeSet<&str> = tbox_issues.iter().map(|i| i.kind).collect();
    rep.check(tbox_kinds.contains("subclass-cycle"), || {
        format!("expected subclass-cycle in TBox coherence, got {tbox_issues:?}")
    });
    rep.check(tbox_kinds.contains("unsatisfiable-class"), || {
        format!("expected unsatisfiable-class via owl:equivalentClass, got {tbox_issues:?}")
    });

    Ok(())
}

fn comprehensive_shacl_shapes_turtle() -> &'static str {
    r#"
    @prefix : <http://ex/> .
    @prefix rdf: <http://www.w3.org/1999/02/22-rdf-syntax-ns#> .
    @prefix rdfs: <http://www.w3.org/2000/01/rdf-schema#> .
    @prefix owl: <http://www.w3.org/2002/07/owl#> .
    @prefix xsd: <http://www.w3.org/2001/XMLSchema#> .
    @prefix sh: <http://www.w3.org/ns/shacl#> .

    # 1. Main EmployeeShape targeting :Employee (and subclasses like :SeniorEmployee),
    #    testing closed + ignoredProperties, cardinalities, datatypes, nodeKinds,
    #    numeric ranges, string constraints, value sets, property pairs, nested sh:node,
    #    qualifiedValueShape, and severities.
    :EmployeeShape a sh:NodeShape ;
        sh:targetClass :Employee ;
        sh:closed true ;
        sh:ignoredProperties ( rdf:type :internalNote :mentor :teamLead :reviewer :peer :stepA :altA :altB ) ;
        sh:property [
            sh:path :empCode ;
            sh:minCount 1 ;
            sh:maxCount 1 ;
            sh:datatype xsd:string ;
            sh:minLength 6 ;
            sh:maxLength 10 ;
            sh:pattern "^emp-[0-9]{2,6}$" ;
            sh:flags "i" ;
            sh:message "Employee code must match EMP-digits"
        ] ;
        sh:property [
            sh:path :age ;
            sh:minCount 1 ;
            sh:maxCount 1 ;
            sh:datatype xsd:integer ;
            sh:minInclusive 18 ;
            sh:maxInclusive 75 ;
            sh:minExclusive 17 ;
            sh:maxExclusive 76
        ] ;
        sh:property [
            sh:path :status ;
            sh:in ( "ACTIVE" "LEAVE" "SABBATICAL" )
        ] ;
        sh:property [
            sh:path :orgTag ;
            sh:hasValue "RETE-CORP"
        ] ;
        sh:property [
            sh:path :bio ;
            sh:languageIn ( "en" "fr" "de" ) ;
            sh:uniqueLang true ;
            sh:severity sh:Warning ;
            sh:message "Bio language must be unique and in en/fr/de"
        ] ;
        sh:property [
            sh:path :homepage ;
            sh:nodeKind sh:IRI ;
            sh:severity sh:Info
        ] ;
        sh:property [
            sh:path :badgeBnode ;
            sh:nodeKind sh:BlankNode
        ] ;
        sh:property [
            sh:path :contactRef ;
            sh:nodeKind sh:BlankNodeOrIRI
        ] ;
        sh:property [
            sh:path :rawLiteral ;
            sh:nodeKind sh:Literal
        ] ;
        sh:property [
            sh:path :dept ;
            sh:class :Department ;
            sh:node :DepartmentNodeShape
        ] ;
        sh:property [
            sh:path :primaryEmail ;
            sh:equals :verifiedEmail ;
            sh:disjoint :backupEmail
        ] ;
        sh:property [
            sh:path :verifiedEmail ;
            sh:maxCount 2
        ] ;
        sh:property [
            sh:path :backupEmail ;
            sh:maxCount 2
        ] ;
        sh:property [
            sh:path :minBand ;
            sh:lessThan :maxBand ;
            sh:lessThanOrEquals :currentBand
        ] ;
        sh:property [
            sh:path :maxBand ;
            sh:maxCount 1
        ] ;
        sh:property [
            sh:path :currentBand ;
            sh:maxCount 1
        ] ;
        sh:property [
            sh:path :credential ;
            sh:qualifiedValueShape :PrimaryCredShape ;
            sh:qualifiedValueShapesDisjoint true ;
            sh:qualifiedMinCount 1 ;
            sh:qualifiedMaxCount 1
        ] ;
        sh:property [
            sh:path :credential ;
            sh:qualifiedValueShape :SecondaryCredShape ;
            sh:qualifiedValueShapesDisjoint true ;
            sh:qualifiedMinCount 1 ;
            sh:qualifiedMaxCount 2
        ] .

    :DepartmentNodeShape a sh:NodeShape ;
        sh:property [
            sh:path :deptCode ;
            sh:minCount 1 ;
            sh:pattern "^D-[A-Z]+$"
        ] .

    :PrimaryCredShape a sh:NodeShape ;
        sh:property [
            sh:path :credTier ;
            sh:hasValue "PRIMARY"
        ] .

    :SecondaryCredShape a sh:NodeShape ;
        sh:property [
            sh:path :credTier ;
            sh:hasValue "SECONDARY"
        ] .

    # 2. Target variants: targetNode, targetSubjectsOf, targetObjectsOf, implicit rdfs:Class
    :SpecificAuditNodeShape a sh:NodeShape ;
        sh:targetNode :auditSeed ;
        sh:and (
            [ sh:property [ sh:path :score ; sh:minInclusive 50 ] ]
            [ sh:property [ sh:path :score ; sh:maxInclusive 100 ] ]
        ) ;
        sh:or (
            [ sh:property [ sh:path :clearance ; sh:hasValue "L2" ] ]
            [ sh:property [ sh:path :clearance ; sh:hasValue "L3" ] ]
        ) ;
        sh:not [
            sh:property [ sh:path :revoked ; sh:hasValue true ]
        ] ;
        sh:xone (
            [ sh:property [ sh:path :track ; sh:hasValue "IC" ] ]
            [ sh:property [ sh:path :track ; sh:hasValue "MGR" ] ]
        ) .

    :SubjectTargetShape a sh:PropertyShape ;
        sh:targetSubjectsOf :submittedReport ;
        sh:path :submittedReport ;
        sh:nodeKind sh:IRI .

    :ObjectTargetShape a sh:NodeShape ;
        sh:targetObjectsOf :submittedReport ;
        sh:property [
            sh:path :reportTitle ;
            sh:minCount 1 ;
            sh:minLength 3
        ] .

    :Project a rdfs:Class , sh:NodeShape ;
        sh:property [
            sh:path :budget ;
            sh:minCount 1 ;
            sh:minExclusive 0
        ] .

    # Deactivated shape MUST be ignored even if impossible
    :DisabledImpossibleShape a sh:NodeShape ;
        sh:targetClass :Employee ;
        sh:deactivated true ;
        sh:property [
            sh:path :nonExistentMandatory ;
            sh:minCount 99
        ] .

    # 3. Complex SHACL Property Paths:
    #    - sequence: ( :stepA :stepB )
    #    - alternative: [ sh:alternativePath ( :altA :altB ) ]
    #    - inverse: [ sh:inversePath :assignedTo ]
    #    - general inverse of sequence: [ sh:inversePath ( :parentUnit :subUnit ) ]
    #    - zeroOrMore: [ sh:zeroOrMorePath :chainNext ]
    #    - oneOrMore: [ sh:oneOrMorePath :chainNext ]
    #    - zeroOrOne: [ sh:zeroOrOnePath :optHop ]
    :PathHarnessShape a sh:NodeShape ;
        sh:targetClass :PathProbe ;
        sh:property [
            sh:path ( :stepA :stepB ) ;
            sh:minCount 1 ;
            sh:datatype xsd:integer ;
            sh:minInclusive 10
        ] ;
        sh:property [
            sh:path [ sh:alternativePath ( :altA :altB ) ] ;
            sh:minCount 2 ;
            sh:in ( "OK-A" "OK-B" )
        ] ;
        sh:property [
            sh:path [ sh:inversePath :assignedTo ] ;
            sh:minCount 1 ;
            sh:class :Task
        ] ;
        sh:property [
            sh:path [ sh:inversePath ( :parentUnit :subUnit ) ] ;
            sh:minCount 1 ;
            sh:nodeKind sh:IRI
        ] ;
        sh:property [
            sh:path [ sh:oneOrMorePath :chainNext ] ;
            sh:minCount 2 ;
            sh:nodeKind sh:IRI
        ] ;
        sh:property [
            sh:path [ sh:zeroOrMorePath :chainNext ] ;
            sh:minCount 3 ;
            sh:nodeKind sh:IRI
        ] ;
        sh:property [
            sh:path [ sh:zeroOrOnePath :optHop ] ;
            sh:maxCount 2 ;
            sh:nodeKind sh:IRI
        ] .
    "#
}

fn run_shacl_core_matrix(rep: &mut SuiteReport) -> Result<()> {
    // Verify invalid shapes Turtle & malformed list errors are cleanly reported
    rep.cases += 1;
    rep.check(
        matches!(
            ShaclShapes::parse_turtle("@prefix sh: <http://www.w3.org/ns/shacl#> . [ unclosed"),
            Err(ShaclError::Parse(_))
        ),
        || "expected ShaclError::Parse on invalid Turtle".to_string(),
    );

    let shapes = ShaclShapes::parse_turtle(comprehensive_shacl_shapes_turtle())
        .context("parse comprehensive SHACL shapes")?;

    // --- PART 1: 100% Conforming Data Graph ---
    rep.cases += 1;
    let conforming_ttl = r#"
        @prefix : <http://ex/> .
        @prefix rdfs: <http://www.w3.org/2000/01/rdf-schema#> .
        @prefix xsd: <http://www.w3.org/2001/XMLSchema#> .

        :SeniorEmployee rdfs:subClassOf :Employee .
        :EngineeringDept rdfs:subClassOf :Department .

        :deptEng a :EngineeringDept ;
            :deptCode "D-ENG" .

        :credP1 :credTier "PRIMARY" .
        :credS1 :credTier "SECONDARY" .

        :empAlice a :SeniorEmployee ;
            :empCode "emp-4201" ;
            :age 34 ;
            :status "ACTIVE" ;
            :orgTag "RETE-CORP" ;
            :bio "Distributed graph storage architect"@en , "Architecte de graphes"@fr ;
            :homepage <https://example.org/alice> ;
            :badgeBnode _:badge1 ;
            :contactRef _:contact1 ;
            :rawLiteral "verified-literal" ;
            :dept :deptEng ;
            :primaryEmail "alice@ex.org" ;
            :verifiedEmail "alice@ex.org" ;
            :backupEmail "alice.backup@ex.org" ;
            :minBand 3 ;
            :currentBand 4 ;
            :maxBand 6 ;
            :credential :credP1 , :credS1 ;
            :internalNote "allowed by sh:ignoredProperties" .

        :auditSeed
            :score 88 ;
            :clearance "L3" ;
            :revoked false ;
            :track "IC" .

        :reporter1 :submittedReport :rep2026 .
        :rep2026 :reportTitle "Annual Graph Audit" .

        :projApollo a :Project ;
            :budget 250000 .

        # PathProbe conforming graph
        :probe1 a :PathProbe ;
            :stepA :mid1 ;
            :altA "OK-A" ;
            :altB "OK-B" ;
            :chainNext :hop1 ;
            :optHop :optTarget .
        :mid1 :stepB 25 .
        :hop1 :chainNext :hop2 .
        :task1 a :Task ; :assignedTo :probe1 .
        :rootOrg :parentUnit :div1 .
        :div1 :subUnit :probe1 .
    "#;

    let conforming_triples = parse_turtle(conforming_ttl)?;
    let eager_ok = validate_shacl(
        &DataGraph::from_triples(conforming_triples.clone()),
        &shapes,
    );
    rep.check(eager_ok.conforms && eager_ok.results.is_empty(), || {
        format!(
            "expected conforming graph to pass SHACL, got {:?}",
            eager_ok.results
        )
    });

    let ok_matrix = open_matrix(&triples_to_quads(&conforming_triples), false, rep)?;
    rep.matrix_runs += ok_matrix.len();
    for (label, rete, _) in &ok_matrix {
        let rg = ReteGraph::new(rete);
        let got = validate_shacl(&rg, &shapes);
        rep.check_eq(
            got,
            eager_ok.clone(),
            &format!("conforming SHACL [{label}]"),
        );
    }

    // --- PART 2: Non-Conforming Data Graph Triggering Every Constraint Family ---
    rep.cases += 1;
    let violating_ttl = r#"
        @prefix : <http://ex/> .
        @prefix rdfs: <http://www.w3.org/2000/01/rdf-schema#> .
        @prefix xsd: <http://www.w3.org/2001/XMLSchema#> .

        :SeniorEmployee rdfs:subClassOf :Employee .

        # Bad department: neither typed :Department nor valid :deptCode
        :badDept :deptCode "bad-lower" .

        :credOnlySecondary :credTier "SECONDARY" .

        :empBad a :SeniorEmployee ;
            # Pattern + minLength failure ("x-1" length 3 < 6, fails regex)
            :empCode "x-1" ;
            # Age 80 violates maxInclusive 75 & maxExclusive 76
            :age 80 ;
            # Status not in ("ACTIVE" "LEAVE" "SABBATICAL")
            :status "TERMINATED" ;
            # Missing :orgTag "RETE-CORP" (hasValue violation)
            # Bio has duplicate @en (uniqueLang) + disallowed @es (languageIn) -> Warning severity!
            :bio "One"@en , "Two"@en , "Tres"@es ;
            # homepage is literal instead of sh:IRI -> Info severity!
            :homepage "not-an-iri" ;
            # badgeBnode is IRI instead of sh:BlankNode
            :badgeBnode <http://ex/notBlank> ;
            # contactRef is literal instead of sh:BlankNodeOrIRI
            :contactRef "not-bnode-or-iri" ;
            # rawLiteral is IRI instead of sh:Literal
            :rawLiteral <http://ex/notLiteral> ;
            # dept fails sh:class :Department AND sh:node :DepartmentNodeShape
            :dept :badDept ;
            # primaryEmail != verifiedEmail (equals) AND overlaps backupEmail (disjoint)
            :primaryEmail "same@ex.org" ;
            :verifiedEmail "other@ex.org" ;
            :backupEmail "same@ex.org" ;
            # minBand 7 is not < maxBand 5 (lessThan) and not <= currentBand 6 (lessThanOrEquals)
            :minBand 7 ;
            :currentBand 6 ;
            :maxBand 5 ;
            # Missing PRIMARY credential -> QualifiedMinCountConstraintComponent
            :credential :credOnlySecondary ;
            # Unexpected property on closed shape -> ClosedConstraintComponent
            :roguePredicate "forbidden" .

        # Second employee missing mandatory minCount properties & exceeding maxCount
        :empCounts a :Employee ;
            :empCode "EMP-1001" , "EMP-1002" ;
            :orgTag "RETE-CORP" .

        # Logical combinator violations on :auditSeed:
        # - score 40 violates sh:and
        # - clearance "L1" violates sh:or
        # - revoked true violates sh:not
        # - track has BOTH "IC" and "MGR" -> 2 conforming branches != 1, violates sh:xone!
        :auditSeed
            :score 40 ;
            :clearance "L1" ;
            :revoked true ;
            :track "IC" , "MGR" .

        # TargetSubjectsOf & TargetObjectsOf violations
        :reporterBad :submittedReport "literal-instead-of-iri" .
        :repShort :reportTitle "no" .
        :reporterOk :submittedReport :repShort .

        # Implicit rdfs:Class target violation (budget <= 0)
        :projZero a :Project ;
            :budget 0 .

        # Complex property path violations on :probeBad
        :probeBad a :PathProbe ;
            :stepA :midBad ;
            :altA "WRONG" ;
            :optHop :o1 , :o2 .
        :midBad :stepB 3 .
    "#;

    let violating_triples = parse_turtle(violating_ttl)?;
    let eager_bad = validate_shacl(&DataGraph::from_triples(violating_triples.clone()), &shapes);
    rep.check(!eager_bad.conforms, || {
        "expected non-conforming report".to_string()
    });

    // Count constraint components hit and verify every single targeted family fired!
    let mut by_component: BTreeMap<&str, usize> = BTreeMap::new();
    let mut by_severity: BTreeMap<String, usize> = BTreeMap::new();
    for r in &eager_bad.results {
        let short = r
            .source_constraint_component
            .rsplit('#')
            .next()
            .unwrap_or(&r.source_constraint_component);
        *by_component.entry(short).or_insert(0) += 1;
        *by_severity.entry(r.severity.iri()).or_insert(0) += 1;
    }

    let expected_components = [
        "MinCountConstraintComponent",
        "MaxCountConstraintComponent",
        "MinLengthConstraintComponent",
        "PatternConstraintComponent",
        "MaxInclusiveConstraintComponent",
        "MaxExclusiveConstraintComponent",
        "InConstraintComponent",
        "HasValueConstraintComponent",
        "LanguageInConstraintComponent",
        "UniqueLangConstraintComponent",
        "NodeKindConstraintComponent",
        "ClassConstraintComponent",
        "NodeConstraintComponent",
        "EqualsConstraintComponent",
        "DisjointConstraintComponent",
        "LessThanConstraintComponent",
        "LessThanOrEqualsConstraintComponent",
        "QualifiedMinCountConstraintComponent",
        "ClosedConstraintComponent",
        "AndConstraintComponent",
        "OrConstraintComponent",
        "NotConstraintComponent",
        "XoneConstraintComponent",
        "MinExclusiveConstraintComponent",
        "MinInclusiveConstraintComponent",
    ];
    for comp in expected_components {
        rep.check(by_component.get(comp).copied().unwrap_or(0) > 0, || {
            format!("expected SHACL violation for {comp}, got map {by_component:?}")
        });
    }

    // Verify all 3 severities (Violation, Warning, Info) are present in the results
    rep.check(
        by_severity
            .get(&Severity::Violation.iri())
            .copied()
            .unwrap_or(0)
            > 0,
        || "missing sh:Violation results".to_string(),
    );
    rep.check(
        by_severity.get(&Severity::Warning.iri()).copied().unwrap_or(0) == 2,
        || format!("expected exactly 2 sh:Warning results (languageIn + uniqueLang), got {by_severity:?}"),
    );
    rep.check(
        by_severity.get(&Severity::Info.iri()).copied().unwrap_or(0) == 1,
        || format!("expected exactly 1 sh:Info result (homepage nodeKind), got {by_severity:?}"),
    );

    // Verify JSON & Turtle report serialization round-trip
    let json_text = eager_bad.to_json();
    let json_val: serde_json::Value = serde_json::from_str(&json_text)?;
    rep.check_eq(
        json_val["conforms"].as_bool(),
        Some(false),
        "SHACL JSON conforms=false",
    );
    rep.check_eq(
        json_val["results"].as_array().map(Vec::len),
        Some(eager_bad.results.len()),
        "SHACL JSON result count",
    );
    let ttl_report = eager_bad.to_turtle();
    let report_triples =
        parse_turtle(&ttl_report).context("SHACL to_turtle must parse as valid Turtle")?;
    rep.check(report_triples.len() > eager_bad.results.len() * 4, || {
        "SHACL Turtle report has unexpectedly few triples".to_string()
    });

    // Cross-check ReteGraph across all 6 format/open modes (`0x08` 6-perm, `0x08` 3-perm, `0x09` shape 2-perm x resident/lazy)!
    let bad_matrix = open_matrix(&triples_to_quads(&violating_triples), false, rep)?;
    rep.matrix_runs += bad_matrix.len();
    for (label, rete, _) in &bad_matrix {
        let rg = ReteGraph::new(rete);
        let got = validate_shacl(&rg, &shapes);
        rep.check_eq(
            got.conforms,
            false,
            &format!("non-conforming SHACL conforms flag [{label}]"),
        );
        rep.check_eq(
            got.results.len(),
            eager_bad.results.len(),
            &format!("non-conforming SHACL exact violation count [{label}]"),
        );
        rep.check_eq(
            got,
            eager_bad.clone(),
            &format!("non-conforming SHACL full report equality [{label}]"),
        );
    }

    // --- PART 3: Recursive SHACL Shape Guard (`RecursiveConstraintComponent`) ---
    rep.cases += 1;
    let rec_shapes = ShaclShapes::parse_turtle(
        r#"
        @prefix : <http://ex/> .
        @prefix sh: <http://www.w3.org/ns/shacl#> .
        :RecShape a sh:NodeShape ;
            sh:targetNode :n1 ;
            sh:property :RecShape .
        "#,
    )?;
    let rec_data =
        DataGraph::from_triples(parse_turtle("@prefix : <http://ex/> . :n1 :next :n1 .")?);
    let rec_rep = validate_shacl(&rec_data, &rec_shapes);
    rep.check(!rec_rep.conforms, || {
        "recursive shape cycle must not silently conform".to_string()
    });
    rep.check(
        rec_rep.results.iter().any(|r| {
            r.source_constraint_component
                .ends_with("RecursiveConstraintComponent")
        }),
        || {
            format!(
                "expected RecursiveConstraintComponent, got {:?}",
                rec_rep.results
            )
        },
    );

    Ok(())
}

pub fn run(ctx: &SuiteCtx) -> Result<SuiteReport> {
    let t0 = Instant::now();
    let mut rep = SuiteReport::new("reasoning_and_shacl");

    run_owl2_ql_and_rdfs_matrix(ctx, &mut rep)?;
    run_owl_rl_materialization_and_coherence(&mut rep)?;
    run_shacl_core_matrix(&mut rep)?;

    rep.elapsed_ms = t0.elapsed().as_millis();
    rep.notes.push(format!(
        "Verified OWL 2 QL query rewriting, OWL-RL fixpoint + TBox/ABox coherence, and SHACL Core across {} matrix runs",
        rep.matrix_runs
    ));
    Ok(rep)
}
