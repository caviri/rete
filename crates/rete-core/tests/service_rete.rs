//! `SERVICE <x> { … }` where `<x>` is a `.rete` file: joins across two files
//! with different dictionaries, in both directions, with the semantics SERVICE
//! carries (SILENT, OPTIONAL, FILTER), the query's limits, and the reads a
//! bound join costs.

use std::collections::BTreeSet;
use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::{Arc, Mutex};

use rete_core::ingest::{assemble_dataset_with_opts, RawQuad};
use rete_core::{
    eval_query_with, force_service_join, take_service_join_stats, Binding, BlockCacheReader,
    Budget, BytesReader, CountingReader, FileServices, ForcedServiceJoin, QueryLimits, QueryOpts,
    QueryOutput, Rete, ReteOpener, ServiceClient, SparqlError,
};

const P: &str = "PREFIX ex: <http://ex/> ";
const B: &str = "http://files.test/b.rete";

fn iri(s: &str) -> String {
    format!("<http://ex/{s}>")
}

fn lit(s: &str) -> String {
    format!("\"{s}\"")
}

fn build(quads: Vec<RawQuad>) -> Vec<u8> {
    assemble_dataset_with_opts(quads, false, false, None, |_, _| Vec::new()).0
}

fn q(s: &str, p: &str, o: &str) -> RawQuad {
    (s.to_string(), iri(p), o.to_string(), None)
}

/// File A: people and their names. Person `n` is `ex:person/n`.
fn people() -> Vec<RawQuad> {
    let mut v = vec![
        q(&iri("person/1"), "name", &lit("Ann")),
        q(&iri("person/2"), "name", &lit("Bob")),
        q(&iri("person/3"), "name", &lit("Cy")),
        q(&iri("person/4"), "name", &lit("Di")),
        q(&iri("person/9"), "name", &lit("Zed")), // absent from B
        q("_:x", "name", &lit("Anon")),
    ];
    v.push(q(&iri("person/1"), "code", &lit("c1")));
    v
}

/// File B: who wrote what, with titles; different terms before and between
/// the shared ones, so the ids of the same IRI differ from A's.
fn works() -> Vec<RawQuad> {
    let mut v = Vec::new();
    for i in 0..30 {
        v.push(q(
            &iri(&format!("zzz/{i}")),
            "filler",
            &lit(&format!("f{i}")),
        ));
    }
    v.push(q(&iri("person/1"), "wrote", &iri("work/a")));
    v.push(q(&iri("person/1"), "wrote", &iri("work/b")));
    v.push(q(&iri("person/3"), "wrote", &iri("work/c")));
    v.push(q(&iri("person/7"), "wrote", &iri("work/d"))); // not in A
    v.push(q(&iri("work/a"), "title", &lit("Alpha")));
    v.push(q(&iri("work/b"), "title", &lit("Beta")));
    v.push(q(&iri("work/c"), "title", &lit("Gamma")));
    v.push(q("_:x", "wrote", &iri("work/e"))); // same label as in A
    v.push(q(&iri("person/1"), "code", &lit("c1")));
    v
}

/// Counts opens, serves files by IRI, refuses others.
struct Files {
    files: Vec<(String, Vec<u8>)>,
    opens: Arc<AtomicUsize>,
    endpoints: Vec<String>,
}

impl ReteOpener for Files {
    fn open(&self, iri: &str) -> Result<Option<Rete>, String> {
        self.opens.fetch_add(1, Ordering::SeqCst);
        if self.endpoints.iter().any(|e| e == iri) {
            return Ok(None);
        }
        match self.files.iter().find(|(i, _)| i == iri) {
            Some((_, bytes)) => Rete::open_ranged_lazy_with(
                BlockCacheReader::new(BytesReader(Arc::from(bytes.clone())), 4096),
                rete_core::HEADER_LEN as u64,
            )
            .map(Some)
            .map_err(|e| format!("{iri}: {e}")),
            None => Err(format!("{iri}: no such file")),
        }
    }
}

struct Endpoint {
    seen: Mutex<Vec<String>>,
}

struct EndpointHandle(Arc<Endpoint>);

impl ServiceClient for EndpointHandle {
    fn query(&self, endpoint: &str, _q: &str) -> Result<Vec<Binding>, String> {
        self.0.seen.lock().unwrap().push(endpoint.to_string());
        let mut b = Binding::new();
        b.insert("w".into(), "<http://ex/work/endpoint>".into());
        Ok(vec![b])
    }
}

fn a_with(files: Vec<(String, Vec<u8>)>) -> (Rete, Arc<AtomicUsize>) {
    let opens = Arc::new(AtomicUsize::new(0));
    let mut a = Rete::open(&build(people())).unwrap();
    a.set_service_client(Box::new(FileServices::new(None).with_opener(Box::new(
        Files {
            files,
            opens: opens.clone(),
            endpoints: vec![],
        },
    ))));
    (a, opens)
}

fn a_over_b() -> Rete {
    a_with(vec![(B.to_string(), build(works()))]).0
}

fn rows(rete: &Rete, query: &str) -> Result<BTreeSet<String>, SparqlError> {
    rows_with(rete, query, QueryOpts::default())
}

fn rows_with(rete: &Rete, query: &str, opts: QueryOpts) -> Result<BTreeSet<String>, SparqlError> {
    let [auto, bound, block] = [
        ForcedServiceJoin::Auto,
        ForcedServiceJoin::Bound,
        ForcedServiceJoin::BlockFirst,
    ]
    .map(|mode| force_service_join(mode, || rows_one(rete, query, opts)));
    let first = auto.is_ok();
    assert!(
        bound.is_ok() == first && block.is_ok() == first,
        "strategies disagree on success: {auto:?} / {bound:?} / {block:?}"
    );
    if first {
        assert_eq!(auto.as_ref().unwrap(), bound.as_ref().unwrap());
        assert_eq!(auto.as_ref().unwrap(), block.as_ref().unwrap());
    }
    auto
}

fn rows_one(rete: &Rete, query: &str, opts: QueryOpts) -> Result<BTreeSet<String>, SparqlError> {
    match eval_query_with(rete, &format!("{P}{query}"), opts)? {
        QueryOutput::Select(vars, rows) => Ok(rows
            .iter()
            .map(|r| {
                vars.iter()
                    .map(|v| r.get(v).map_or("-", |s| s.as_str()))
                    .collect::<Vec<_>>()
                    .join(" ")
            })
            .collect()),
        other => panic!("{other:?}"),
    }
}

fn set(items: &[&str]) -> BTreeSet<String> {
    items.iter().map(|s| s.to_string()).collect()
}

/// The same query over both files merged, no SERVICE: the ground truth.
fn merged_truth(query: &str) -> BTreeSet<String> {
    let mut all = people();
    all.extend(works().into_iter().filter(|(s, ..)| !s.starts_with("_:")));
    all.retain(|(s, ..)| !s.starts_with("_:"));
    let rete = Rete::open(&build(all)).unwrap();
    rows(&rete, query).unwrap()
}

#[test]
fn outer_bindings_join_the_file() {
    let a = a_over_b();
    let got = rows(
        &a,
        &format!("SELECT ?n ?w WHERE {{ ?p ex:name ?n . SERVICE <{B}> {{ ?p ex:wrote ?w }} }}"),
    )
    .unwrap();
    assert_eq!(
        got,
        set(&[
            "\"Ann\" <http://ex/work/a>",
            "\"Ann\" <http://ex/work/b>",
            "\"Cy\" <http://ex/work/c>",
        ])
    );
    // A file this small is not worth probing (its block weighs less than one
    // lookup): the block is evaluated first, and forced bound gives the same
    // rows (`rows` ran all three).
    let st = take_service_join_stats();
    assert!(st.block_first >= 1 && st.bound_batches >= 1, "{st:?}");
    // The same answer as the one graph holding both files' triples.
    let truth = merged_truth("SELECT ?n ?w WHERE { ?p ex:name ?n . ?p ex:wrote ?w }");
    assert_eq!(got, truth);
}

#[test]
fn a_small_outer_side_is_looked_up_not_scanned() {
    let a = a_over_b();
    // One outer row (Ann) against four `wrote` triples: a bound join.
    let got = rows(
        &a,
        &format!("SELECT ?w WHERE {{ ?p ex:name \"Ann\" . SERVICE <{B}> {{ ?p ex:wrote ?w }} }}"),
    )
    .unwrap();
    assert_eq!(got, set(&["<http://ex/work/a>", "<http://ex/work/b>"]));
    let st = take_service_join_stats();
    assert!(st.bound_batches >= 1, "{st:?}");
}

#[test]
fn the_service_block_may_come_first() {
    let a = a_over_b();
    let got = rows(
        &a,
        &format!("SELECT ?n ?w WHERE {{ SERVICE <{B}> {{ ?p ex:wrote ?w }} ?p ex:name ?n }}"),
    )
    .unwrap();
    assert_eq!(
        got,
        merged_truth("SELECT ?n ?w WHERE { ?p ex:wrote ?w . ?p ex:name ?n }")
    );
    assert_eq!(got.len(), 3);
}

#[test]
fn a_block_of_several_patterns_joins_inside_the_file() {
    let a = a_over_b();
    let got = rows(
        &a,
        &format!(
            "SELECT ?n ?t WHERE {{ ?p ex:name ?n . SERVICE <{B}> {{ ?p ex:wrote ?w . ?w ex:title ?t }} }}"
        ),
    )
    .unwrap();
    assert_eq!(
        got,
        set(&["\"Ann\" \"Alpha\"", "\"Ann\" \"Beta\"", "\"Cy\" \"Gamma\""])
    );
    let st = take_service_join_stats();
    assert!(st.bound_batches >= 1, "{st:?}");
}

#[test]
fn optional_service_keeps_rows_the_file_does_not_answer() {
    let a = a_over_b();
    let got = rows(
        &a,
        &format!(
            "SELECT ?n ?w WHERE {{ ?p ex:name ?n . OPTIONAL {{ SERVICE <{B}> {{ ?p ex:wrote ?w }} }} }}"
        ),
    )
    .unwrap();
    assert_eq!(
        got,
        set(&[
            "\"Ann\" <http://ex/work/a>",
            "\"Ann\" <http://ex/work/b>",
            "\"Bob\" -",
            "\"Cy\" <http://ex/work/c>",
            "\"Di\" -",
            "\"Zed\" -",  // person/9 is not in B's dictionary at all
            "\"Anon\" -", // a blank node never joins
        ])
    );
}

#[test]
fn filters_see_variables_from_both_files() {
    let a = a_over_b();
    let got = rows(
        &a,
        &format!(
            "SELECT ?n ?t WHERE {{ ?p ex:name ?n . SERVICE <{B}> {{ ?p ex:wrote ?w . ?w ex:title ?t }} \
             FILTER(?n != \"Cy\" && STRSTARTS(?t, \"B\")) }}"
        ),
    )
    .unwrap();
    assert_eq!(got, set(&["\"Ann\" \"Beta\""]));
}

#[test]
fn blank_nodes_of_two_files_do_not_join() {
    let a = a_over_b();
    // `_:x` is named in both files; they are two nodes.
    let outer_first = rows(
        &a,
        &format!("SELECT ?n ?w WHERE {{ ?p ex:name ?n . SERVICE <{B}> {{ ?p ex:wrote ?w }} }}"),
    )
    .unwrap();
    assert!(
        !outer_first.iter().any(|r| r.contains("Anon")),
        "{outer_first:?}"
    );
    let service_first = rows(
        &a,
        &format!("SELECT ?n ?w WHERE {{ SERVICE <{B}> {{ ?p ex:wrote ?w }} ?p ex:name ?n }}"),
    )
    .unwrap();
    assert!(
        !service_first.iter().any(|r| r.contains("Anon")),
        "{service_first:?}"
    );
    // A blank node coming back from the file does not equal the outer one.
    let back = rows(
        &a,
        &format!(
            "SELECT ?n WHERE {{ ?o ex:name ?n . FILTER(isBlank(?o)) \
             SERVICE <{B}> {{ ?b ex:wrote <http://ex/work/e> }} FILTER(?o = ?b) }}"
        ),
    )
    .unwrap();
    assert!(back.is_empty(), "{back:?}");
}

#[test]
fn a_term_the_file_lacks_matches_nothing() {
    let a = a_over_b();
    let got = rows(
        &a,
        &format!("SELECT ?w WHERE {{ ?p ex:name \"Zed\" . SERVICE <{B}> {{ ?p ex:wrote ?w }} }}"),
    )
    .unwrap();
    assert!(got.is_empty());
    // A constant of the block the file lacks: empty, not an error.
    let got = rows(
        &a,
        &format!("SELECT ?p WHERE {{ ?p ex:name ?n . SERVICE <{B}> {{ ?p ex:nosuch ?w }} }}"),
    )
    .unwrap();
    assert!(got.is_empty());
}

#[test]
fn a_named_graph_of_the_file_is_addressed_with_graph() {
    let mut b = works();
    b.push((
        iri("person/2"),
        iri("wrote"),
        iri("work/g"),
        Some("<http://ex/g1>".into()),
    ));
    let (a, _) = a_with(vec![(B.to_string(), build(b))]);
    // The default graph of the file does not hold it.
    let plain = rows(
        &a,
        &format!("SELECT ?n ?w WHERE {{ ?p ex:name ?n . SERVICE <{B}> {{ ?p ex:wrote ?w }} }}"),
    )
    .unwrap();
    assert!(!plain.iter().any(|r| r.contains("Bob")), "{plain:?}");
    // The union-default toggle of the outer query is not the file's.
    let union = rows_with(
        &a,
        &format!("SELECT ?n ?w WHERE {{ ?p ex:name ?n . SERVICE <{B}> {{ ?p ex:wrote ?w }} }}"),
        QueryOpts {
            union_default_graph: true,
            ..QueryOpts::default()
        },
    )
    .unwrap();
    assert!(!union.iter().any(|r| r.contains("Bob")), "{union:?}");
    // GRAPH inside the block addresses it.
    let named = rows(
        &a,
        &format!(
            "SELECT ?n ?w WHERE {{ ?p ex:name ?n . SERVICE <{B}> {{ GRAPH <http://ex/g1> {{ ?p ex:wrote ?w }} }} }}"
        ),
    )
    .unwrap();
    assert_eq!(named, set(&["\"Bob\" <http://ex/work/g>"]));
    // A GRAPH block is not one BGP: evaluated whole and joined.
    assert!(take_service_join_stats().not_pushable >= 1);
    let var = rows(
        &a,
        &format!(
            "SELECT ?g ?w WHERE {{ ?p ex:name \"Bob\" . SERVICE <{B}> {{ GRAPH ?g {{ ?p ex:wrote ?w }} }} }}"
        ),
    )
    .unwrap();
    assert_eq!(var, set(&["<http://ex/g1> <http://ex/work/g>"]));
}

#[test]
fn silent_turns_a_missing_file_into_the_empty_solution() {
    let (a, _) = a_with(vec![]);
    let q = |silent: &str| {
        format!(
            "SELECT ?n ?w WHERE {{ ?p ex:name ?n . SERVICE {silent} <http://files.test/none.rete> {{ ?p ex:wrote ?w }} }}"
        )
    };
    let got = rows(&a, &q("SILENT")).unwrap();
    assert_eq!(got.len(), 6, "every outer row, ?w unbound: {got:?}");
    assert!(got.iter().all(|r| r.ends_with(" -")));
    match rows(&a, &q("")) {
        Err(SparqlError::Service(e)) => assert!(e.contains("none.rete"), "{e}"),
        other => panic!("{other:?}"),
    }
    // First in the group too.
    let first = rows(
        &a,
        "SELECT ?w WHERE { SERVICE SILENT <http://files.test/none.rete> { ?p ex:wrote ?w } }",
    )
    .unwrap();
    assert_eq!(first, set(&["-"]));
}

#[test]
fn a_truncated_file_is_an_error_or_silent_never_fewer_rows() {
    let full = build(works());
    let cut = full[..full.len() * 3 / 5].to_vec();
    let (a, _) = a_with(vec![(B.to_string(), cut)]);
    let q = |silent: &str| {
        format!(
            "SELECT ?n ?w WHERE {{ ?p ex:name ?n . SERVICE {silent} <{B}> {{ ?p ex:wrote ?w }} }}"
        )
    };
    let silent = rows(&a, &q("SILENT")).unwrap();
    assert_eq!(silent.len(), 6);
    assert!(silent.iter().all(|r| r.ends_with(" -")), "{silent:?}");
    assert!(matches!(rows(&a, &q("")), Err(SparqlError::Service(_))));
}

#[test]
fn a_service_inside_a_file_block_is_refused() {
    let a = a_over_b();
    let nested = format!(
        "SELECT ?w WHERE {{ SERVICE <{B}> {{ SERVICE <http://other/sparql> {{ ?p ex:wrote ?w }} }} }}"
    );
    assert!(matches!(rows(&a, &nested), Err(SparqlError::Service(_))));
    let silent = nested.replace("SERVICE <http", "SERVICE SILENT <http");
    assert_eq!(rows(&a, &silent).unwrap(), set(&["-"]));
}

#[test]
fn an_endpoint_is_not_mistaken_for_a_file_and_the_verdict_is_cached() {
    let endpoint = Arc::new(Endpoint {
        seen: Mutex::new(Vec::new()),
    });
    let opens = Arc::new(AtomicUsize::new(0));
    let mut a = Rete::open(&build(people())).unwrap();
    a.set_service_client(Box::new(
        FileServices::new(Some(Box::new(EndpointHandle(endpoint.clone())))).with_opener(Box::new(
            Files {
                files: vec![(B.to_string(), build(works()))],
                opens: opens.clone(),
                endpoints: vec!["http://remote.test/sparql".to_string()],
            },
        )),
    ));
    let q = "SELECT ?w WHERE { SERVICE <http://remote.test/sparql> { ?p ex:wrote ?w } }";
    for _ in 0..3 {
        assert_eq!(
            rows_one(&a, q, QueryOpts::default()).unwrap(),
            set(&["<http://ex/work/endpoint>"])
        );
    }
    assert_eq!(endpoint.seen.lock().unwrap().len(), 3);
    assert_eq!(opens.load(Ordering::SeqCst), 1, "one probe, then cached");
    // A file in the same session still resolves, once.
    for _ in 0..3 {
        rows(
            &a,
            &format!(
                "SELECT ?w WHERE {{ ?p ex:name \"Ann\" . SERVICE <{B}> {{ ?p ex:wrote ?w }} }}"
            ),
        )
        .unwrap();
    }
    assert_eq!(opens.load(Ordering::SeqCst), 2);
}

#[test]
fn an_open_graph_can_be_registered_under_an_iri() {
    let services = FileServices::new(None);
    services.register("urn:other", Arc::new(Rete::open(&build(works())).unwrap()));
    let mut a = Rete::open(&build(people())).unwrap();
    a.set_service_client(Box::new(services));
    let got = rows(
        &a,
        "SELECT ?w WHERE { ?p ex:name \"Cy\" . SERVICE <urn:other> { ?p ex:wrote ?w } }",
    )
    .unwrap();
    assert_eq!(got, set(&["<http://ex/work/c>"]));
}

#[test]
fn the_files_reads_count_against_the_querys_limits() {
    let mut big = works();
    for i in 0..4000 {
        big.push(q(
            &iri(&format!("person/{}", 1000 + i)),
            "wrote",
            &iri(&format!("work/x{i}")),
        ));
    }
    let image = build(big);
    let query =
        format!("SELECT ?n ?w WHERE {{ ?p ex:name ?n . SERVICE <{B}> {{ ?p ex:wrote ?w }} }}");
    let tiny = QueryOpts {
        limits: QueryLimits {
            max_fetch_bytes: Some(1),
            ..QueryLimits::NONE
        },
        ..QueryOpts::default()
    };
    // Under each strategy, on a cold file (a warm cache would read nothing).
    for mode in [
        ForcedServiceJoin::Auto,
        ForcedServiceJoin::Bound,
        ForcedServiceJoin::BlockFirst,
    ] {
        let (a, _) = a_with(vec![(B.to_string(), image.clone())]);
        match force_service_join(mode, || rows_one(&a, &query, tiny)) {
            Err(SparqlError::Budget(e)) => assert_eq!(e.budget, Budget::FetchedBytes, "{mode:?}"),
            other => panic!("{mode:?}: {other:?}"),
        }
    }
    let (a, _) = a_with(vec![(B.to_string(), image)]);
    // A block evaluated whole holds its rows against the same budget.
    let held = QueryOpts {
        limits: QueryLimits {
            max_rows_held: Some(100),
            ..QueryLimits::NONE
        },
        ..QueryOpts::default()
    };
    let whole = format!("SELECT ?w WHERE {{ SERVICE <{B}> {{ ?p ex:wrote ?w }} }}");
    match rows_with(&a, &whole, held) {
        Err(SparqlError::Budget(e)) => assert_eq!(e.budget, Budget::IntermediateRows),
        other => panic!("{other:?}"),
    }
    // Under generous limits the same query answers.
    let ok = QueryOpts {
        limits: QueryLimits {
            max_fetch_bytes: Some(1 << 30),
            max_rows_held: Some(1 << 30),
            ..QueryLimits::NONE
        },
        ..QueryOpts::default()
    };
    assert_eq!(rows_with(&a, &query, ok).unwrap().len(), 3);
}

/// The reads of a bound join: a few outer rows against a big file touch the
/// tiles that hold their terms, not the file.
#[test]
fn a_bound_join_reads_the_matching_tiles_not_the_file() {
    let n: usize = 200_000;
    let mut big: Vec<RawQuad> = Vec::new();
    for i in 0..n {
        big.push(q(
            &iri(&format!("person/{i}")),
            "wrote",
            &iri(&format!("work/{i}")),
        ));
    }
    let image = build(big);
    let counter = Arc::new(CountingReader::new(BytesReader(Arc::from(image.clone()))));

    let mut outer: Vec<RawQuad> = Vec::new();
    let picks: Vec<usize> = (0..20).map(|k| k * 9_900 + 17).collect();
    for &i in &picks {
        outer.push(q(
            &iri(&format!("person/{i}")),
            "name",
            &lit(&format!("N{i}")),
        ));
    }
    // Each outer row: one person the file holds, plus one it does not.
    outer.push(q(&iri("person/none"), "name", &lit("none")));
    let mut a = Rete::open(&build(outer)).unwrap();
    let remote = Rete::open_ranged_lazy_with(
        BlockCacheReader::new(counter.clone(), 4096),
        rete_core::HEADER_LEN as u64,
    )
    .unwrap();
    let services = FileServices::new(None);
    services.register("urn:big", Arc::new(remote));
    a.set_service_client(Box::new(services));

    let opened = counter.bytes_read();
    let query = "SELECT ?n ?w WHERE { ?p ex:name ?n . SERVICE <urn:big> { ?p ex:wrote ?w } }";
    let got = rows_one(&a, query, QueryOpts::default()).unwrap();
    assert_eq!(got.len(), picks.len());
    let st = take_service_join_stats();
    assert!(st.bound_batches >= 1 && st.block_first == 0, "{st:?}");
    let used = counter.bytes_read() - opened;
    let whole = image.len() as u64;
    eprintln!(
        "bound join: file {whole} B, open {opened} B, query {used} B in {} requests",
        counter.requests()
    );
    assert!(
        // Tiles are stored compressed by default and plain without that
        // feature, which is 6x the bytes: the bound stays loose enough for
        // both, and far under what scanning the block would read.
        used * 3 < whole,
        "the bound join read {used} of {whole} bytes"
    );
    assert!(counter.requests() < 100, "{} requests", counter.requests());
}

/// A block with a constant is selective on its own: against a larger outer
/// side it is evaluated first, once, and hash-joined. (Estimates come from the tile
/// directory, so "larger" is relative to a tile's worth of triples.)
#[test]
fn a_selective_block_is_evaluated_before_a_larger_outer_side() {
    let mut big: Vec<RawQuad> = Vec::new();
    for i in 0..60_000 {
        big.push(q(
            &iri(&format!("person/{i}")),
            "wrote",
            &iri(&format!("work/{i}")),
        ));
    }
    let image = build(big);
    let mut outer: Vec<RawQuad> = Vec::new();
    for i in 0..6000 {
        outer.push(q(
            &iri(&format!("person/{}", i * 10)),
            "name",
            &lit(&format!("N{i}")),
        ));
    }
    let mut a = Rete::open(&build(outer)).unwrap();
    let services = FileServices::new(None);
    services.register(
        "urn:big",
        Arc::new(
            Rete::open_ranged_lazy_with(
                BlockCacheReader::new(BytesReader(Arc::from(image)), 4096),
                rete_core::HEADER_LEN as u64,
            )
            .unwrap(),
        ),
    );
    a.set_service_client(Box::new(services));
    let got = rows_one(
        &a,
        "SELECT ?n WHERE { ?p ex:name ?n . SERVICE <urn:big> { ?p ex:wrote <http://ex/work/4200> } }",
        QueryOpts::default(),
    )
    .unwrap();
    assert_eq!(got, set(&["\"N420\""]));
    let st = take_service_join_stats();
    assert_eq!((st.block_first, st.bound_batches), (1, 0), "{st:?}");
}
