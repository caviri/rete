//! Query limits when a check cannot unwind.
//!
//! `wasm32` is built with `panic = abort`, so there a check that finds a budget
//! spent only *marks* the query stopped and every loop that builds rows leaves
//! (`rete_core::guard`, "Two ways to stop"). This file runs each limit both ways
//! on a native target (`cooperative_scope`) and holds them to the same contract:
//! the same error, no partial answer, no more reading once stopped. It also pins
//! the streamed-rows path, which used to hold rows without counting them.

#[path = "support/limit_shapes.rs"]
mod shapes;

use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::Arc;
use std::time::Duration;

use rete_core::guard::{cooperative_scope, set_clock};
use rete_core::ingest::assemble_dataset_with_opts;
use rete_core::{
    eval_query_with, eval_select_rows_streaming, BlockCacheReader, Budget, BytesReader,
    CountingReader, QueryLimits, QueryOpts, RowSink, SparqlError,
};
use shapes::*;

/// Both ways a limit can stop a query.
fn both_ways(mut f: impl FnMut(bool)) {
    for cooperative in [false, true] {
        cooperative_scope(cooperative, || f(cooperative));
    }
}

#[test]
fn every_limit_stops_the_query_the_same_way_in_both_modes() {
    let mut seen: Vec<Vec<(Budget, u64, String)>> = Vec::new();
    both_ways(|_| {
        let mut got = Vec::new();
        let mut note = |e: rete_core::BudgetExceeded| {
            assert!(e.reached > e.limit || e.budget == Budget::ElapsedMs, "{e}");
            let text = SparqlError::Budget(e).to_string();
            got.push((
                e.budget,
                e.limit,
                text.split(" > ").next().unwrap().to_string(),
            ));
        };

        let two_stars = open(shape1());
        note(exceeded(run(&two_stars, SHAPE1, rows_limit(5_000))));
        // The same handle answers without a limit afterwards, and under a roomy one.
        assert!(only_row(run(&two_stars, SHAPE1, QueryOpts::default()).unwrap()).contains("1300"));
        assert!(only_row(run(&two_stars, SHAPE1, rows_limit(1_000_000)).unwrap()).contains("1300"));

        let titles = open(shape2());
        let sort = "SELECT ?c ?t WHERE { ?c ex:title ?t } ORDER BY ?t";
        note(exceeded(run(&titles, sort, rows_limit(2_000))));
        let distinct = "SELECT DISTINCT ?t WHERE { ?c ex:title ?t }";
        note(exceeded(run(&titles, distinct, rows_limit(2_000))));
        let groups = "SELECT ?t (COUNT(?c) AS ?n) WHERE { ?c ex:title ?t } GROUP BY ?t";
        note(exceeded(run(&titles, groups, rows_limit(2_000))));
        let optional = open(shape2());
        note(exceeded(run(&optional, SHAPE2, rows_limit(1_000))));

        let results = limited(QueryLimits {
            max_result_rows: Some(100),
            ..QueryLimits::NONE
        });
        note(exceeded(run(
            &titles,
            "SELECT ?c ?t WHERE { ?c ex:title ?t }",
            results,
        )));

        let (bytes, _) =
            assemble_dataset_with_opts(shape2(), false, false, None, |_, _| Vec::new());
        let cold = rete_core::Rete::open_ranged_lazy_with(
            BlockCacheReader::new(BytesReader(Arc::from(bytes)), 4096),
            rete_core::HEADER_LEN as u64,
        )
        .unwrap();
        let fetch = limited(QueryLimits {
            max_fetch_bytes: Some(2_048),
            ..QueryLimits::NONE
        });
        note(exceeded(run(
            &cold,
            "SELECT ?c ?t WHERE { ?c ex:title ?t }",
            fetch,
        )));

        let zero = limited(QueryLimits {
            timeout: Some(Duration::ZERO),
            ..QueryLimits::NONE
        });
        note(exceeded(run(&two_stars, SHAPE1, zero)));
        seen.push(got);
    });
    assert_eq!(seen[0], seen[1], "native and cooperative disagree");
    assert_eq!(seen[0].len(), 8);
}

/// A sink that only counts, as the browser's does once its page is full.
struct Counting {
    handed: usize,
}

impl RowSink for Counting {
    fn wanted(&self) -> usize {
        10
    }
    fn due(&mut self) -> bool {
        false
    }
    fn rows(&mut self, _: &[String], rows: Vec<rete_core::Binding>, _: usize) {
        self.handed += rows.len();
    }
}

/// The streamed-rows path (`query_rows_stream`, `queryRows({onRows})`) collected
/// every row without counting any against `max_rows_held`.
#[test]
fn the_streamed_rows_path_counts_the_rows_it_holds() {
    let titles = open(shape2());
    let q = format!("{P}SELECT ?c ?t WHERE {{ ?c ex:title ?t }}");
    both_ways(|cooperative| {
        let mut sink = Counting { handed: 0 };
        match eval_select_rows_streaming(&titles, &q, rows_limit(500), &mut sink) {
            Err(SparqlError::Budget(e)) => {
                assert_eq!((e.budget, e.limit), (Budget::IntermediateRows, 500));
            }
            Err(e) => panic!("cooperative={cooperative}: another error: {e}"),
            Ok(rows) => panic!(
                "cooperative={cooperative}: {} rows were held under a limit of 500",
                rows.len()
            ),
        }
        // Under its limit it streams as before, and its handle is the whole result.
        let mut sink = Counting { handed: 0 };
        let rows = eval_select_rows_streaming(&titles, &q, rows_limit(100_000), &mut sink)
            .unwrap_or_else(|e| panic!("cooperative={cooperative}: {e}"));
        assert_eq!(rows.len(), 6_000);
        assert!(
            (1..=10).contains(&sink.handed),
            "{} rows handed over",
            sink.handed
        );
        // And the result limit holds it too.
        let capped = limited(QueryLimits {
            max_result_rows: Some(100),
            ..QueryLimits::NONE
        });
        let mut sink = Counting { handed: 0 };
        match eval_select_rows_streaming(&titles, &q, capped, &mut sink) {
            Err(SparqlError::Budget(e)) => assert_eq!(e.budget, Budget::ResultRows),
            other => panic!("{:?}", other.map(|r| r.len())),
        }
    });
}

/// Once the fetch limit is crossed a stopped query asks its reader for nothing
/// more: it does not drain the file to the end before reporting.
#[test]
fn a_stopped_query_reads_no_more_of_the_file() {
    // Scrambled subjects, so that no two neighbours share a dictionary chunk.
    let big: Vec<_> = (0..20_000u32)
        .flat_map(|i| {
            let s = format!("<http://ex/n{:08x}/{i}>", i.wrapping_mul(0x9E37_79B9));
            [
                (s.clone(), iri("title"), format!("\"title {i}\""), None),
                (s, iri("year"), format!("\"{}\"", 1900 + i % 120), None),
            ]
        })
        .collect();
    let (bytes, _) = assemble_dataset_with_opts(big, false, false, None, |_, _| Vec::new());
    let pulled = |limits: QueryLimits, cooperative: bool| -> u64 {
        let counted = Arc::new(CountingReader::new(BytesReader(Arc::from(bytes.clone()))));
        let rete = rete_core::Rete::open_ranged_lazy_with(
            BlockCacheReader::new(counted.clone(), 4096),
            rete_core::HEADER_LEN as u64,
        )
        .unwrap();
        let opened = counted.bytes_read();
        let q = format!("{P}SELECT ?c ?t ?y WHERE {{ ?c ex:title ?t . ?c ex:year ?y }}");
        let r = cooperative_scope(cooperative, || eval_query_with(&rete, &q, limited(limits)));
        assert_eq!(r.is_err(), !limits.is_unlimited(), "{r:?}");
        counted.bytes_read() - opened
    };
    let whole = pulled(QueryLimits::NONE, false);
    assert!(whole > 100_000, "the fixture is too small to tell: {whole}");
    for cooperative in [false, true] {
        let stopped = pulled(
            QueryLimits {
                max_fetch_bytes: Some(20_000),
                ..QueryLimits::NONE
            },
            cooperative,
        );
        assert!(
            stopped < whole / 2,
            "cooperative={cooperative}: pulled {stopped} of {whole} bytes after a limit of 20000"
        );
    }
}

static NOW: AtomicU64 = AtomicU64::new(0);

/// A clock that moves 10 ms each time it is read.
fn fake_clock() -> f64 {
    NOW.fetch_add(10, Ordering::SeqCst) as f64
}

/// A time limit reads the clock it is given (`wasm32-unknown-unknown` has none of
/// its own), polled as the query runs.
#[test]
fn a_deadline_reads_the_clock_it_was_given() {
    let rete = open(shape1());
    set_clock(Some(fake_clock));
    let outcomes: Vec<_> = [false, true]
        .into_iter()
        .map(|cooperative| {
            let opts = limited(QueryLimits {
                timeout: Some(Duration::from_millis(100)),
                ..QueryLimits::NONE
            });
            let r = cooperative_scope(cooperative, || run(&rete, SHAPE1, opts));
            exceeded(r)
        })
        .collect();
    set_clock(None);
    for e in outcomes {
        assert_eq!((e.budget, e.limit), (Budget::ElapsedMs, 100));
        assert!(e.reached > 100, "{e}");
    }
}
