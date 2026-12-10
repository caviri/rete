//! `<< <s> <p> ?o >> <q> ?x`: the quoted triples that start with `<s> <p>` are
//! one run of dictionary ids, so the query looks that run up instead of reading
//! every `<q>` triple and filtering.
//!
//! Two things are pinned. The dictionary property: in a file of every term
//! order and builder, the nodes found for a prefix are exactly the quoted
//! triples whose token starts with it, nothing more and nothing less. And the
//! query: the rows are those of the plan that scans and filters, in the RDF-star
//! spelling and in the SPARQL 1.2 reifier spelling, and the lookup reads a
//! fraction of the bytes.

#![cfg(feature = "rdf12-turtle")]

use std::sync::{Arc, Mutex};

use rete_core::bgp::with_forced_plan;
use rete_core::extbuild::{build_external, ExternalBuildOptions};
use rete_core::ingest::{assemble_dataset_opts, AssembleOptions, RawQuad};
use rete_core::term_order::{with_builder_order, TermOrder};
use rete_core::v06::write::{convert_image, WriteOpts};
use rete_core::{eval_query, QueryOutput, RangeReader, Rete};

const SUBJECTS: usize = 40;
const PREDICATES: usize = 4;
const OBJECTS: usize = 6;
const REIFIES: &str = "<http://www.w3.org/1999/02/22-rdf-syntax-ns#reifies>";

fn iri(kind: &str, n: usize) -> String {
    format!("<http://ex/{kind}{n}>")
}

fn object(o: usize) -> String {
    match o {
        0 => "\"plain\"".into(),
        1 => "\"with space and \\\"quote\\\"\"".into(),
        2 => "\"tagged\"@en".into(),
        3 => "\"7\"^^<http://www.w3.org/2001/XMLSchema#integer>".into(),
        4 => "_:o".into(),
        _ => iri("o", o),
    }
}

fn token(s: usize, p: usize, o: usize) -> String {
    format!("<<{} {} {}>>", iri("s", s), iri("p", p), object(o))
}

/// Every combination is a statement; each has annotations (the quoted triple
/// as a subject, the RDF-star data) and some are reified (`rdf:reifies`, the
/// RDF 1.2 data), plus a second annotation predicate that no query asks about.
fn quads(bulk: usize) -> Vec<RawQuad> {
    let mut q: Vec<RawQuad> = Vec::new();
    for s in 0..SUBJECTS {
        for p in 0..PREDICATES {
            for o in 0..OBJECTS {
                let t = token(s, p, o);
                q.push((iri("s", s), iri("p", p), object(o), None));
                q.push((
                    t.clone(),
                    "<http://ex/q>".into(),
                    format!("\"a{s}-{p}-{o}\""),
                    None,
                ));
                if (s + p + o) % 3 == 0 {
                    q.push((t.clone(), "<http://ex/other>".into(), iri("s", s), None));
                    q.push((
                        iri("r", s * 100 + p * 10 + o),
                        REIFIES.into(),
                        t.clone(),
                        None,
                    ));
                    q.push((
                        iri("r", s * 100 + p * 10 + o),
                        "<http://ex/qr>".into(),
                        format!("\"r{s}-{p}-{o}\""),
                        None,
                    ));
                }
            }
        }
    }
    // A statement quoted inside another, and quoted triples about other
    // subjects, so the prefix of one is not the prefix of all.
    let inner = token(3, 1, 5);
    q.push((
        format!("<<{} <http://ex/p1> {}>>", iri("s", 3), iri("s", 4)),
        "<http://ex/q>".into(),
        "\"nested subject\"".into(),
        None,
    ));
    q.push((
        format!("<<{inner} <http://ex/p1> {}>>", iri("s", 4)),
        "<http://ex/q>".into(),
        "\"quoted subject of a quoted triple\"".into(),
        None,
    ));
    // `<s1>` is a prefix of `<s10>` as text, not as a token.
    for k in 0..bulk {
        q.push((
            iri("b", k),
            "<http://ex/q>".into(),
            format!("\"{k}\""),
            None,
        ));
    }
    q
}

fn sectioned(order: TermOrder, quads: Vec<RawQuad>) -> Vec<u8> {
    let mut o = AssembleOptions::sectioned();
    o.with_pyramid = false;
    with_builder_order(order, || {
        assemble_dataset_opts(quads, &o, |_, _| Vec::new()).0
    })
}

fn external(quads: &[RawQuad], tag: &str) -> Vec<u8> {
    static N: std::sync::atomic::AtomicUsize = std::sync::atomic::AtomicUsize::new(0);
    let n = N.fetch_add(1, std::sync::atomic::Ordering::Relaxed);
    let dir = std::env::temp_dir().join(format!(
        "rete-quoted-prefix-{}-{tag}-{n}",
        std::process::id()
    ));
    std::fs::create_dir_all(&dir).unwrap();
    let out = dir.join("out.rete");
    build_external(
        |visit| {
            for q in quads.iter().cloned() {
                visit(q)?;
            }
            Ok(())
        },
        &out,
        ExternalBuildOptions {
            resume: None,
            memory_budget: 0,
            tmp_dir: Some(dir.clone()),
            ..Default::default()
        },
    )
    .unwrap();
    let bytes = std::fs::read(&out).unwrap();
    let _ = std::fs::remove_dir_all(&dir);
    bytes
}

/// Every file the lookup has to hold on: the two term orders, the formats
/// built from each, and the memory-bounded builder.
fn files(bulk: usize) -> Vec<(&'static str, Vec<u8>)> {
    let q = quads(bulk);
    let bytewise = sectioned(TermOrder::Bytewise, q.clone());
    let sparql = sectioned(TermOrder::Sparql, q.clone());
    let v = |version| {
        convert_image(
            &bytewise,
            WriteOpts {
                version,
                ..WriteOpts::default()
            },
        )
        .unwrap()
    };
    vec![
        ("0x05 byte order", bytewise.clone()),
        ("0x05 SPARQL order", sparql.clone()),
        ("0x06", v(rete_core::v06::VERSION_06)),
        ("0x07", v(rete_core::v06::VERSION_07)),
        (
            "0x08",
            convert_image(&sparql, WriteOpts::default()).unwrap(),
        ),
        ("memory-bounded build", external(&q, "ext")),
    ]
}

fn run_rows(rete: &Rete, q: &str) -> Vec<String> {
    let QueryOutput::Select(_, rows) = eval_query(rete, q).unwrap_or_else(|e| panic!("{q}: {e}"))
    else {
        panic!("not a SELECT: {q}");
    };
    let mut v: Vec<String> = rows.iter().map(|b| format!("{b:?}")).collect();
    v.sort();
    v
}

#[test]
fn the_triples_with_a_prefix_are_found_in_every_file() {
    let prefixes = [
        format!("<<{} {} ", iri("s", 3), iri("p", 1)),
        format!("<<{} ", iri("s", 3)),
        // `<s1>` is a prefix of `<s10>` as text: the closing `>` ends it.
        format!("<<{} ", iri("s", 1)),
        format!("<<{} {} ", iri("s", 39), iri("p", 3)),
        // a subject that is itself a quoted triple
        format!("<<{} ", token(3, 1, 5)),
        // nothing starts with these
        format!("<<{} ", iri("zz", 1)),
        format!("<<{} {} ", iri("s", 3), iri("nope", 1)),
        "<<".to_string(),
    ];
    for (name, bytes) in files(500) {
        let rete = Rete::open(&bytes).unwrap();
        let dict = rete.dictionary();
        // The truth: every node, decoded.
        let all: Vec<(u32, String)> = (0..dict.node_count())
            .filter_map(|n| dict.node_term(n).map(|t| (n, t)))
            .collect();
        for prefix in &prefixes {
            let mut want: Vec<u32> = all
                .iter()
                .filter(|(_, t)| t.starts_with(prefix.as_str()) && t.ends_with(">>"))
                .map(|(n, _)| *n)
                .collect();
            want.sort_unstable();
            let mut got = dict
                .quoted_triples_with_prefix(prefix, usize::MAX)
                .unwrap_or_else(|| panic!("{name}: no answer for {prefix}"));
            got.sort_unstable();
            assert_eq!(got, want, "{name}: {prefix}");
            if want.len() > 1 {
                // More than the cap: no answer, not a partial one.
                assert_eq!(
                    dict.quoted_triples_with_prefix(prefix, want.len() - 1),
                    None,
                    "{name}: {prefix}"
                );
            }
        }
        // The two sections the nodes come from both hold some.
        let hit = dict
            .quoted_triples_with_prefix(&format!("<<{} ", iri("s", 3)), usize::MAX)
            .unwrap();
        assert!(hit.len() > OBJECTS, "{name}: {}", hit.len());
    }
}

/// A reader that counts what it is asked for.
struct Counting {
    data: Arc<Vec<u8>>,
    bytes: Mutex<u64>,
    reads: Mutex<u64>,
}

impl RangeReader for Counting {
    fn len(&self) -> u64 {
        self.data.len() as u64
    }
    fn read_at(&self, offset: u64, len: u64) -> std::io::Result<Vec<u8>> {
        *self.bytes.lock().unwrap() += len;
        *self.reads.lock().unwrap() += 1;
        self.data
            .get(offset as usize..(offset + len) as usize)
            .map(<[u8]>::to_vec)
            .ok_or_else(|| std::io::Error::other("out of range"))
    }
}

struct Shared(Arc<Counting>);

impl RangeReader for Shared {
    fn len(&self) -> u64 {
        self.0.len()
    }
    fn read_at(&self, offset: u64, len: u64) -> std::io::Result<Vec<u8>> {
        self.0.read_at(offset, len)
    }
}

fn counted(bytes: &[u8]) -> (Rete, Arc<Counting>) {
    let c = Arc::new(Counting {
        data: Arc::new(bytes.to_vec()),
        bytes: Mutex::new(0),
        reads: Mutex::new(0),
    });
    let rete = Rete::open_ranged_lazy_with(Shared(c.clone()), 4096).unwrap();
    (rete, c)
}

const STAR: &str = "VERSION \"1.1\" SELECT ?o ?x WHERE { \
     << <http://ex/s3> <http://ex/p1> ?o >> <http://ex/q> ?x }";
const STAR_SUBJECT_ONLY: &str = "VERSION \"1.1\" SELECT ?p ?o ?x WHERE { \
     << <http://ex/s3> ?p ?o >> <http://ex/q> ?x }";
const REIFIER: &str = "VERSION \"1.2\" SELECT ?o ?x WHERE { \
     << <http://ex/s3> <http://ex/p1> ?o >> <http://ex/qr> ?x }";

#[test]
fn the_lookup_returns_the_rows_of_the_scan_in_both_spellings() {
    for (name, bytes) in files(500) {
        let rete = Rete::open(&bytes).unwrap();
        for (q, n) in [
            (STAR, OBJECTS),
            (STAR_SUBJECT_ONLY, PREDICATES * OBJECTS),
            (REIFIER, 2),
        ] {
            // No pushdown: the floor is above anything this file holds.
            let scan = with_forced_plan(f64::MAX, 16.0, f64::MAX, f64::MAX, || run_rows(&rete, q));
            // Every scan is a lookup.
            let seek = with_forced_plan(0.0, 1.0, f64::MAX, f64::MAX, || run_rows(&rete, q));
            assert_eq!(seek, scan, "{name}: {q}");
            assert!(scan.len() >= n, "{name}: {} rows of {q}", scan.len());
        }
    }
}

#[cfg(feature = "compression")]
#[test]
fn the_lookup_reads_a_fraction_of_the_scan() {
    let (_, bytes) = files(30_000)
        .into_iter()
        .find(|(n, _)| *n == "0x08")
        .unwrap();
    let (scan_rete, scan_reads) = counted(&bytes);
    let scan = with_forced_plan(f64::MAX, 16.0, f64::MAX, f64::MAX, || {
        run_rows(&scan_rete, STAR)
    });
    let (seek_rete, seek_reads) = counted(&bytes);
    let seek = with_forced_plan(0.0, 1.0, f64::MAX, f64::MAX, || run_rows(&seek_rete, STAR));
    assert_eq!(seek, scan);
    let (sb, kb) = (
        *scan_reads.bytes.lock().unwrap(),
        *seek_reads.bytes.lock().unwrap(),
    );
    let (sr, kr) = (
        *scan_reads.reads.lock().unwrap(),
        *seek_reads.reads.lock().unwrap(),
    );
    eprintln!("scan {sr} reads, {sb} bytes; lookup {kr} reads, {kb} bytes");
    assert!(kb * 2 < sb, "the lookup read {kb} bytes, the scan {sb}");
}
