//! Fixtures and helpers shared by the query-limit tests (`query_limits.rs`,
//! `query_limits_cooperative.rs`): the two shapes that exhausted memory before
//! limits existed.

#![allow(dead_code)]

use rete_core::ingest::{assemble_dataset_with_opts, RawQuad};
use rete_core::{eval_query_with, QueryLimits, QueryOpts, QueryOutput, Rete, SparqlError};

pub const P: &str = "PREFIX ex: <http://ex/> ";

pub fn iri(s: &str) -> String {
    format!("<http://ex/{s}>")
}

pub fn open(quads: Vec<RawQuad>) -> Rete {
    let (bytes, _) = assemble_dataset_with_opts(quads, false, false, None, |_, _| Vec::new());
    Rete::open(&bytes).unwrap()
}

pub fn limited(limits: QueryLimits) -> QueryOpts {
    QueryOpts {
        limits,
        ..QueryOpts::default()
    }
}

pub fn rows_limit(n: u64) -> QueryOpts {
    limited(QueryLimits {
        max_rows_held: Some(n),
        ..QueryLimits::NONE
    })
}

pub fn run(rete: &Rete, q: &str, opts: QueryOpts) -> Result<QueryOutput, SparqlError> {
    eval_query_with(rete, &format!("{P}{q}"), opts)
}

pub fn count(out: QueryOutput) -> usize {
    match out {
        QueryOutput::Select(_, rows) => rows.len(),
        other => panic!("{other:?}"),
    }
}

pub fn exceeded(r: Result<QueryOutput, SparqlError>) -> rete_core::BudgetExceeded {
    match r {
        Err(SparqlError::Budget(e)) => e,
        Err(e) => panic!("another error: {e}"),
        Ok(_) => panic!("the query finished inside its limit"),
    }
}

/// Designs evaluated against targets, and measurements of (design, target).
pub fn shape1() -> Vec<RawQuad> {
    let (designs, targets, measures) = (300, 20, 1300);
    let mut q: Vec<RawQuad> = Vec::new();
    for d in 0..designs {
        for t in 0..targets {
            q.push((
                iri(&format!("d{d}")),
                iri("evaluatedAgainst"),
                iri(&format!("t{t}")),
                None,
            ));
        }
    }
    for e in 0..measures {
        let m = iri(&format!("e{e}"));
        q.push((
            m.clone(),
            iri("ofDesign"),
            iri(&format!("d{}", e % designs)),
            None,
        ));
        q.push((m.clone(), iri("metric"), "\"kd\"".into(), None));
        q.push((
            m.clone(),
            iri("target"),
            iri(&format!("t{}", (e * 7) % targets)),
            None,
        ));
        q.push((m, iri("valueNum"), format!("\"{e}\""), None));
    }
    q
}

pub const SHAPE1: &str = "SELECT (COUNT(*) AS ?n) WHERE { \
    ?design ex:evaluatedAgainst ?t . \
    ?e ex:ofDesign ?design ; ex:metric \"kd\" ; ex:target ?t ; ex:valueNum ?v }";

/// Records with a title each; three of them part of a container with a title.
pub fn shape2() -> Vec<RawQuad> {
    let mut q: Vec<RawQuad> = Vec::new();
    for i in 0..6000 {
        q.push((
            iri(&format!("c{i}")),
            iri("title"),
            format!("\"title {i}\""),
            None,
        ));
        q.push((
            iri(&format!("c{i}")),
            iri("year"),
            format!("\"{}\"", 1900 + i % 120),
            None,
        ));
    }
    for i in 0..3 {
        q.push((
            iri(&format!("c{i}")),
            iri("isPartOf"),
            iri(&format!("c{}", 100 + i)),
            None,
        ));
    }
    q
}

pub const SHAPE2: &str = "SELECT ?c ?p ?t WHERE { VALUES ?c { ex:c0 ex:c1 ex:c2 } \
    OPTIONAL { ?c ex:isPartOf ?p } OPTIONAL { ?p ex:title ?t } }";

pub fn only_row(out: QueryOutput) -> String {
    match out {
        QueryOutput::Select(_, rows) => {
            assert_eq!(rows.len(), 1);
            format!("{:?}", rows[0])
        }
        other => panic!("{other:?}"),
    }
}
