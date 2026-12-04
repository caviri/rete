//! Query limits (rows held, bytes fetched, wall clock, result rows): a query
//! that runs past one stops with a named [`SparqlError::Budget`], never a partial
//! result, and a query under its limits answers exactly as without any.
//!
//! The two fixtures are the shapes that exhausted memory before limits existed:
//! two star patterns sharing TWO variables, and an OPTIONAL whose join variable
//! is bound only inside another OPTIONAL.

use std::sync::Arc;
use std::time::Duration;

use rete_core::ingest::{assemble_dataset_with_opts, RawQuad};
use rete_core::{
    eval_query_with, eval_select_rows, BlockCacheReader, Budget, BytesReader, QueryLimits,
    QueryOpts, QueryOutput, Rete, SparqlError,
};

const P: &str = "PREFIX ex: <http://ex/> ";

fn iri(s: &str) -> String {
    format!("<http://ex/{s}>")
}

fn open(quads: Vec<RawQuad>) -> Rete {
    let (bytes, _) = assemble_dataset_with_opts(quads, false, false, None, |_, _| Vec::new());
    Rete::open(&bytes).unwrap()
}

fn limited(limits: QueryLimits) -> QueryOpts {
    QueryOpts {
        limits,
        ..QueryOpts::default()
    }
}

fn rows_limit(n: u64) -> QueryOpts {
    limited(QueryLimits {
        max_rows_held: Some(n),
        ..QueryLimits::NONE
    })
}

fn run(rete: &Rete, q: &str, opts: QueryOpts) -> Result<QueryOutput, SparqlError> {
    eval_query_with(rete, &format!("{P}{q}"), opts)
}

fn count(out: QueryOutput) -> usize {
    match out {
        QueryOutput::Select(_, rows) => rows.len(),
        other => panic!("{other:?}"),
    }
}

fn exceeded(r: Result<QueryOutput, SparqlError>) -> rete_core::BudgetExceeded {
    match r {
        Err(SparqlError::Budget(e)) => e,
        Err(e) => panic!("another error: {e}"),
        Ok(_) => panic!("the query finished inside its limit"),
    }
}

/// Designs evaluated against targets, and measurements of (design, target).
fn shape1() -> Vec<RawQuad> {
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

const SHAPE1: &str = "SELECT (COUNT(*) AS ?n) WHERE { \
    ?design ex:evaluatedAgainst ?t . \
    ?e ex:ofDesign ?design ; ex:metric \"kd\" ; ex:target ?t ; ex:valueNum ?v }";

/// Records with a title each; three of them part of a container with a title.
fn shape2() -> Vec<RawQuad> {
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

const SHAPE2: &str = "SELECT ?c ?p ?t WHERE { VALUES ?c { ex:c0 ex:c1 ex:c2 } \
    OPTIONAL { ?c ex:isPartOf ?p } OPTIONAL { ?p ex:title ?t } }";

fn only_row(out: QueryOutput) -> String {
    match out {
        QueryOutput::Select(_, rows) => {
            assert_eq!(rows.len(), 1);
            format!("{:?}", rows[0])
        }
        other => panic!("{other:?}"),
    }
}

#[test]
fn two_stars_sharing_two_variables_stop_at_the_row_limit() {
    let rete = open(shape1());
    // The first hash join meets every measurement of a design with every
    // target the design was evaluated against, 26,000 rows for 1,300 answers.
    let e = exceeded(run(&rete, SHAPE1, rows_limit(5_000)));
    assert_eq!(e.budget, Budget::IntermediateRows);
    assert_eq!(e.limit, 5_000);
    assert!(e.reached > 5_000, "{e}");
    let msg = SparqlError::Budget(e).to_string();
    assert!(
        msg.starts_with("query budget exceeded: intermediate rows ")
            && msg.contains("> limit 5,000"),
        "{msg}"
    );
    // The same handle answers the same query without a limit afterwards.
    let answer = only_row(run(&rete, SHAPE1, QueryOpts::default()).unwrap());
    assert!(answer.contains("1300"), "{answer}");
}

#[test]
fn an_optional_bound_only_in_another_optional_stops_at_the_row_limit() {
    let rete = open(shape2());
    // `?p` comes from the first OPTIONAL, so the second is not probed per row:
    // it scans every title in the file (6,000 rows) for three answers.
    let e = exceeded(run(&rete, SHAPE2, rows_limit(1_000)));
    assert_eq!(e.budget, Budget::IntermediateRows);
    assert!(e.reached > 1_000, "{e}");
    assert_eq!(count(run(&rete, SHAPE2, QueryOpts::default()).unwrap()), 3);
}

#[test]
fn a_query_under_its_limits_answers_as_without_any() {
    let generous = QueryLimits {
        max_rows_held: Some(1_000_000),
        max_fetch_bytes: Some(1 << 30),
        timeout: Some(Duration::from_secs(600)),
        max_result_rows: Some(1_000_000),
    };
    let rete = open(shape1());
    let want = only_row(run(&rete, SHAPE1, QueryOpts::default()).unwrap());
    assert_eq!(
        only_row(run(&rete, SHAPE1, limited(generous)).unwrap()),
        want
    );

    let rete = open(shape2());
    for q in [
        SHAPE2,
        "SELECT ?c ?t WHERE { ?c ex:title ?t } ORDER BY ?t",
        "SELECT DISTINCT ?y WHERE { ?c ex:year ?y }",
        "SELECT ?y (COUNT(?c) AS ?n) WHERE { ?c ex:year ?y } GROUP BY ?y",
    ] {
        let want = format!("{:?}", run(&rete, q, QueryOpts::default()).unwrap());
        let got = format!("{:?}", run(&rete, q, limited(generous)).unwrap());
        assert_eq!(got, want, "{q}");
    }
}

#[test]
fn a_sort_and_a_distinct_set_count_against_the_row_limit() {
    let rete = open(shape2());
    let sort = "SELECT ?c ?t WHERE { ?c ex:title ?t } ORDER BY ?t";
    assert_eq!(
        exceeded(run(&rete, sort, rows_limit(2_000))).budget,
        Budget::IntermediateRows
    );
    let distinct = "SELECT DISTINCT ?t WHERE { ?c ex:title ?t }";
    assert_eq!(
        exceeded(run(&rete, distinct, rows_limit(2_000))).budget,
        Budget::IntermediateRows
    );
}

#[test]
fn the_result_limit_names_the_rows_reached() {
    let rete = open(shape2());
    let q = "SELECT ?c ?t WHERE { ?c ex:title ?t }";
    let opts = limited(QueryLimits {
        max_result_rows: Some(100),
        ..QueryLimits::NONE
    });
    let e = exceeded(run(&rete, q, opts));
    assert_eq!(
        (e.budget, e.limit, e.reached),
        (Budget::ResultRows, 100, 6_000)
    );
    assert_eq!(
        SparqlError::Budget(e).to_string(),
        "query budget exceeded: result rows 6,000 > limit 100"
    );
    // A result handle is held to the same limit.
    match eval_select_rows(&rete, &format!("{P}{q}"), opts) {
        Err(SparqlError::Budget(e)) => assert_eq!(e.budget, Budget::ResultRows),
        other => panic!("{other:?}"),
    }
}

#[test]
fn a_deadline_stops_the_query_without_waiting_for_it() {
    let rete = open(shape1());
    // A zero allowance has passed at the first check; nothing sleeps.
    let opts = limited(QueryLimits {
        timeout: Some(Duration::ZERO),
        ..QueryLimits::NONE
    });
    let started = std::time::Instant::now();
    let e = exceeded(run(&rete, SHAPE1, opts));
    assert_eq!((e.budget, e.limit), (Budget::ElapsedMs, 0));
    assert!(e.reached >= 1);
    assert!(started.elapsed() < Duration::from_secs(10));
    assert!(SparqlError::Budget(e)
        .to_string()
        .contains(" ms > limit 0 ms"));
}

#[test]
fn a_fetch_limit_counts_the_bytes_a_lazy_open_reads() {
    let (bytes, _) = assemble_dataset_with_opts(shape2(), false, false, None, |_, _| Vec::new());
    let lazy = Rete::open_ranged_lazy_with(
        BlockCacheReader::new(BytesReader(Arc::from(bytes)), 4096),
        rete_core::HEADER_LEN as u64,
    )
    .unwrap();
    let q = "SELECT ?c ?t WHERE { ?c ex:title ?t }";
    let want = count(run(&lazy, q, QueryOpts::default()).unwrap());
    assert_eq!(want, 6_000);

    // A cold handle, so the query has to read.
    let (bytes, _) = assemble_dataset_with_opts(shape2(), false, false, None, |_, _| Vec::new());
    let cold = Rete::open_ranged_lazy_with(
        BlockCacheReader::new(BytesReader(Arc::from(bytes)), 4096),
        rete_core::HEADER_LEN as u64,
    )
    .unwrap();
    let opts = limited(QueryLimits {
        max_fetch_bytes: Some(2_048),
        ..QueryLimits::NONE
    });
    let e = exceeded(run(&cold, q, opts));
    assert_eq!((e.budget, e.limit), (Budget::FetchedBytes, 2_048));
    assert!(e.reached > 2_048, "{e}");
}

#[test]
fn a_stopped_query_leaves_the_thread_unlimited() {
    let rete = open(shape2());
    let q = "SELECT ?c ?t WHERE { ?c ex:title ?t } ORDER BY ?t";
    exceeded(run(&rete, q, rows_limit(10)));
    // No limit is left armed on this thread, and nested limits restore.
    assert_eq!(count(run(&rete, q, QueryOpts::default()).unwrap()), 6_000);
    assert_eq!(count(run(&rete, q, rows_limit(1_000_000)).unwrap()), 6_000);
}
