//! The postings text index (section kind 12): what it stores, what it costs a
//! remote reader, and that it answers like the word index and like a scan.
//!
//! * the section round-trips: hits, positions, statistics, scope;
//! * BM25 against a hand-computed case;
//! * accent folding on and off, recorded in the index and applied to the query;
//! * a lazy file reads only the queried property's run of a posting, and the
//!   positions only for a phrase;
//! * named graphs: a literal found in the index is looked up in the graph being
//!   evaluated, so one that is in another graph answers nothing there;
//! * limits stop the new loops;
//! * `CONTAINS` pruning returns the rows of a scan.

use std::collections::BTreeSet;
use std::sync::{Arc, Mutex};

use rete_core::guard::cooperative_scope;
use rete_core::ingest::{assemble_dataset_with_opts, RawQuad};
use rete_core::text_index2::{
    analyze, bm25, dequantize_len, fold_accents, idf, quantize_len, Text2Builder,
};
use rete_core::{
    eval_query, eval_query_with, Budget, QueryLimits, QueryOpts, QueryOutput, RangeReader, Rete,
    SparqlError, TextIndex, TextIndexGraphs, TextIndexScope,
};

const PREFIXES: &str = "PREFIX schema: <https://schema.org/> \
                        PREFIX text: <http://jena.apache.org/text#> \
                        PREFIX ex: <http://ex/> ";
const NAME: &str = "<https://schema.org/name>";
const DESC: &str = "<https://schema.org/description>";

fn iri(s: &str) -> String {
    format!("<http://ex/{s}>")
}

fn lit(s: &str) -> String {
    format!("\"{s}\"")
}

fn build(quads: Vec<RawQuad>, scope: TextIndexScope) -> Vec<u8> {
    assemble_dataset_with_opts(quads, false, Some(scope), None, |_, _| Vec::new()).0
}

type Table = (Vec<String>, Vec<Vec<Option<String>>>);

fn select(rete: &Rete, q: &str) -> Result<Table, SparqlError> {
    match eval_query(rete, &format!("{PREFIXES}{q}"))? {
        QueryOutput::Select(vars, rows) => {
            let rows = rows
                .iter()
                .map(|b| vars.iter().map(|v| b.get(v).cloned()).collect())
                .collect();
            Ok((vars, rows))
        }
        other => panic!("{other:?}"),
    }
}

fn first_column(rete: &Rete, q: &str) -> BTreeSet<String> {
    select(rete, q)
        .unwrap_or_else(|e| panic!("{q}: {e}"))
        .1
        .into_iter()
        .filter_map(|r| r[0].clone())
        .collect()
}

// ---------------------------------------------------------------------------
// The section
// ---------------------------------------------------------------------------

#[test]
fn the_section_round_trips_hits_positions_and_statistics() {
    let scope = TextIndexScope::default().with_positions(true);
    let mut b = Text2Builder::new(scope.clone());
    // (predicate, object id, text)
    b.add_literal(1, 10, "data science and data");
    b.add_literal(1, 11, "science");
    b.add_literal(2, 10, "data");
    b.add_literal(2, 12, "x"); // no word: not indexed
    let bytes = b.build(rete_core::CODEC_NONE);
    let ti = TextIndex::from_section(&bytes, rete_core::CODEC_NONE).unwrap();
    assert!(ti.is_postings());
    assert_eq!(ti.scope(), &scope);
    let stats = ti.stats().unwrap();
    assert_eq!((stats.literals, stats.tokens), (4 - 1, 4 + 1 + 1));
    assert_eq!(stats.totals(Some(1)), (2, 5));
    assert_eq!(stats.totals(Some(2)), (1, 1));

    let hits = ti.lit_hits("data", None);
    let got: Vec<(u32, u32, u32, u8)> = hits.iter().map(|h| (h.p, h.o, h.tf, h.qlen)).collect();
    assert_eq!(got, [(1, 10, 2, 4), (2, 10, 1, 1)]);
    // One property's run only.
    let hits = ti.lit_hits("data", Some(2));
    assert_eq!(hits.len(), 1);
    assert_eq!((hits[0].p, hits[0].o), (2, 10));
    // Positions: "data science and data" -> data at 0 and 3.
    let pos = ti.positions("data", Some(&[1]));
    assert_eq!(pos.len(), 1);
    assert_eq!(pos[0].positions, [0, 3]);
    // Prefix and substring merge the words' hits per literal.
    let hits = ti.lit_hits_prefix("sci", 10, None).unwrap();
    assert_eq!(hits.len(), 2);
    assert_eq!(hits[0].tf, 1);
    assert!(ti.lit_hits_prefix("s", 0, None).is_none());
    let hits = ti.lit_hits_substring("enc", 10, None).unwrap();
    assert_eq!(hits.len(), 2);
    assert!(ti.lit_hits("absent", None).is_empty());

    // Without positions the same hits, and no positions to give.
    let mut b = Text2Builder::new(TextIndexScope::default());
    b.add_literal(1, 10, "data science and data");
    let plain =
        TextIndex::from_section(&b.build(rete_core::CODEC_NONE), rete_core::CODEC_NONE).unwrap();
    assert_eq!(plain.lit_hits("data", None).len(), 1);
    assert!(plain.positions("data", None).is_empty());
}

#[test]
fn lengths_quantise_and_never_decrease() {
    let mut last = 0.0;
    for n in 1..5000usize {
        let q = quantize_len(n);
        let d = dequantize_len(q);
        assert!(d >= last, "{n}: {d} < {last}");
        last = d;
        if n <= 160 {
            assert_eq!(d, n as f64);
        } else {
            // Eight steps an octave: at most 9% under the length.
            assert!(d <= n as f64 && n as f64 / d <= 1.1, "{n} -> {d}");
        }
    }
}

#[test]
fn accents_fold_the_way_the_index_says() {
    assert_eq!(
        fold_accents("Andalucía Ærø Straße"),
        "Andalucia AEro Strasse"
    );
    assert_eq!(fold_accents("plain"), "plain");
    // A decomposed accent is a letter and a combining mark: dropped.
    assert_eq!(fold_accents("cafe\u{301}"), "cafe");
    assert_eq!(analyze("Andalucía", true), ["andalucia"]);
    assert_eq!(analyze("Andalucía", false), ["andalucía"]);
}

// ---------------------------------------------------------------------------
// BM25
// ---------------------------------------------------------------------------

/// Three names under one property: A "data science data" (3 words), B
/// "science" (1), C "graph theory of data" (4). Searching `data`: N = 3
/// literals, df = 2, mean length 8/3.
///
/// ```text
/// idf        = ln(1 + (3 - 2 + 0.5) / (2 + 0.5)) = ln 1.6 = 0.4700036
/// A: tf 2, dl 3: 2 × 2.2 / (2 + 1.2 × (0.25 + 0.75 × 3 / (8/3))) = 4.4 / 3.3125 = 1.3283019
///    score = 0.4700036 × 1.3283019 = 0.6243067
/// C: tf 1, dl 4: 1 × 2.2 / (1 + 1.2 × (0.25 + 0.75 × 4 / (8/3))) = 2.2 / 2.65 = 0.8301887
///    score = 0.4700036 × 0.8301887 = 0.3901917
/// ```
#[test]
fn bm25_matches_a_hand_computed_case() {
    let quads = vec![
        (iri("a"), NAME.into(), lit("data science data"), None),
        (iri("b"), NAME.into(), lit("science"), None),
        (iri("c"), NAME.into(), lit("graph theory of data"), None),
    ];
    for scope in [
        TextIndexScope::default(),
        TextIndexScope::default().with_positions(true),
    ] {
        let bytes = build(quads.clone(), scope);
        let rete = Rete::open(&bytes).unwrap();
        let (_, rows) = select(
            &rete,
            "SELECT ?s ?sc WHERE { (?s ?sc) text:query (schema:name \"data\") }",
        )
        .unwrap();
        let score = |s: &str| -> f64 {
            let row = rows
                .iter()
                .find(|r| r[0].as_deref() == Some(s))
                .unwrap_or_else(|| panic!("{s} not found"));
            let t = row[1].as_deref().unwrap();
            t.trim_start_matches('"')
                .split('"')
                .next()
                .unwrap()
                .parse()
                .unwrap()
        };
        assert_eq!(rows.len(), 2);
        assert!(
            (score("<http://ex/a>") - 0.6243067).abs() < 2e-6,
            "got {}",
            score("<http://ex/a>")
        );
        assert!((score("<http://ex/c>") - 0.3901917).abs() < 2e-6);
        // Best first.
        assert_eq!(rows[0][0].as_deref(), Some("<http://ex/a>"));
        // The same numbers from the public formula.
        let n = 3;
        let want = bm25(idf(2, n), 2.0, quantize_len(3), 8.0 / 3.0);
        assert!((score("<http://ex/a>") - want).abs() < 2e-6);
    }
}

/// With a property the statistics are the property's, not the file's: another
/// property with long literals must not change a name's score.
#[test]
fn a_property_scores_with_its_own_statistics() {
    let mut quads = vec![
        (iri("a"), NAME.into(), lit("data science data"), None),
        (iri("b"), NAME.into(), lit("science"), None),
        (iri("c"), NAME.into(), lit("graph theory of data"), None),
    ];
    let q = "SELECT ?s ?sc WHERE { (?s ?sc) text:query (schema:name \"data\") }";
    let before = {
        let rete = Rete::open(&build(quads.clone(), TextIndexScope::default())).unwrap();
        select(&rete, q).unwrap().1
    };
    for i in 0..50 {
        quads.push((
            iri(&format!("d{i}")),
            DESC.into(),
            lit(&format!(
                "a very long description of the data item number {i} that goes on and on and on"
            )),
            None,
        ));
    }
    let rete = Rete::open(&build(quads, TextIndexScope::default())).unwrap();
    assert_eq!(select(&rete, q).unwrap().1, before);
}

// ---------------------------------------------------------------------------
// Accent folding, end to end
// ---------------------------------------------------------------------------

#[test]
fn andalucia_finds_andalucia_only_when_the_index_folds() {
    let quads = vec![
        (iri("x"), NAME.into(), lit("Región de Andalucía"), None),
        (iri("y"), NAME.into(), lit("Andalusia"), None),
    ];
    let q = |w: &str| format!("SELECT ?s WHERE {{ ?s text:query \"{w}\" }}");
    let plain = Rete::open(&build(quads.clone(), TextIndexScope::default())).unwrap();
    assert!(first_column(&plain, &q("andalucia")).is_empty());
    assert_eq!(first_column(&plain, &q("Andalucía")).len(), 1);

    let folded = Rete::open(&build(
        quads,
        TextIndexScope::default().with_fold_accents(true),
    ))
    .unwrap();
    assert!(folded.text_index_scope().unwrap().fold_accents);
    for w in ["andalucia", "Andalucía", "ANDALUCIA", "region", "Región"] {
        assert_eq!(
            first_column(&folded, &q(w)),
            BTreeSet::from([iri("x")]),
            "{w}"
        );
    }
    // A phrase, a prefix and `rete search` fold too.
    assert_eq!(
        first_column(&folded, &q("\\\"region de andalucia\\\"")).len(),
        1
    );
    assert_eq!(first_column(&folded, &q("andaluc*")).len(), 1);
    assert_eq!(folded.text_search(&["andalucia"], None, 0), [iri("x")]);
    // CONTAINS is the exact function it always was: the index only prunes.
    let rows = first_column(
        &folded,
        "SELECT ?s WHERE { ?s schema:name ?n FILTER(CONTAINS(?n, \"Andalucía\")) }",
    );
    assert_eq!(rows, BTreeSet::from([iri("x")]));
    let rows = first_column(
        &folded,
        "SELECT ?s WHERE { ?s schema:name ?n FILTER(CONTAINS(?n, \"andalucia\")) }",
    );
    assert!(rows.is_empty());
}

// ---------------------------------------------------------------------------
// Positions
// ---------------------------------------------------------------------------

/// Reads every range of a lazy file and counts the bytes.
struct Counting(Arc<Vec<u8>>, Mutex<(u64, usize)>, Mutex<Vec<(u64, u64)>>);

impl RangeReader for Counting {
    fn len(&self) -> u64 {
        self.0.len() as u64
    }
    fn read_at(&self, offset: u64, len: u64) -> std::io::Result<Vec<u8>> {
        {
            let mut c = self.1.lock().unwrap();
            c.0 += len;
            c.1 += 1;
        }
        self.2.lock().unwrap().push((offset, len));
        self.0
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

fn lazy(bytes: &[u8]) -> (Rete, Arc<Counting>) {
    let c = Arc::new(Counting(
        Arc::new(bytes.to_vec()),
        Mutex::new((0, 0)),
        Mutex::new(Vec::new()),
    ));
    let r = Rete::open_ranged_lazy_with(Shared(c.clone()), 4096).unwrap();
    (r, c)
}

fn bytes_read(bytes: &[u8], q: &str) -> (usize, u64) {
    let (rete, c) = lazy(bytes);
    let n = select(&rete, q).unwrap().1.len();
    let read = c.1.lock().unwrap().0;
    (n, read)
}

/// Phrases with and without positions answer alike; a term query on a file with
/// positions does not pay for them.
#[test]
fn phrases_agree_with_and_without_positions_and_terms_do_not_read_them() {
    let mut quads: Vec<RawQuad> = Vec::new();
    for i in 0..4000u32 {
        let name = match i % 4 {
            0 => format!("data science number {i}"),
            1 => format!("science of data number {i}"),
            2 => format!("big data and science {i}"),
            _ => format!("data data science science {i}"),
        };
        quads.push((iri(&format!("s{i}")), NAME.into(), lit(&name), None));
    }
    let with = build(
        quads.clone(),
        TextIndexScope::default().with_positions(true),
    );
    let without = build(quads.clone(), TextIndexScope::default());
    assert!(with.len() > without.len(), "positions take room");
    let (a, b) = (Rete::open(&with).unwrap(), Rete::open(&without).unwrap());
    for q in [
        "\\\"data science\\\"",
        "\\\"science data\\\"",
        "\\\"data data science\\\"",
        "\\\"big data and science\\\"",
        "\\\"data science\\\" NOT big",
    ] {
        let query = format!("SELECT ?s WHERE {{ ?s text:query \"{q}\" }}");
        let (x, y) = (first_column(&a, &query), first_column(&b, &query));
        assert_eq!(x, y, "{q}");
        assert!(!x.is_empty() || q.contains("science data"), "{q}");
    }
    // Brute force for one of them.
    let want: BTreeSet<String> = (0..4000u32)
        .filter(|i| matches!(i % 4, 0 | 3))
        .map(|i| iri(&format!("s{i}")))
        .collect();
    let got = first_column(
        &a,
        "SELECT ?s WHERE { ?s text:query \"\\\"data science\\\"\" }",
    );
    assert_eq!(got, want);

    // Reads: a term query reads the same on either file (the positions are a
    // separate part of the posting); a phrase on the file without positions
    // reads the literals, and on the file with them reads positions instead.
    let term = "SELECT ?s WHERE { ?s text:query (schema:name \"number\") }";
    let (n1, r1) = bytes_read(&with, term);
    let (n2, r2) = bytes_read(&without, term);
    assert_eq!(n1, n2);
    // The whole table is small here; the posting bodies are the same bytes.
    assert!(
        r1 <= r2 + r2 / 5 + 4096,
        "a term query read {r1} bytes of the file with positions, {r2} without"
    );
    let phrase = "SELECT ?s WHERE { ?s text:query (schema:name \"\\\"big data and\\\"\") }";
    let (n1, _) = bytes_read(&with, phrase);
    let (n2, _) = bytes_read(&without, phrase);
    assert_eq!((n1, n2), (1000, 1000));
}

// ---------------------------------------------------------------------------
// A lazy file reads one property's run
// ---------------------------------------------------------------------------

#[test]
fn a_property_query_reads_only_that_propertys_run_of_the_posting() {
    let mut quads: Vec<RawQuad> = Vec::new();
    for i in 0..8_000u32 {
        quads.push((
            iri(&format!("n{i}")),
            NAME.into(),
            lit(&format!("common word {i}")),
            None,
        ));
    }
    for i in 0..3u32 {
        quads.push((
            iri(&format!("d{i}")),
            DESC.into(),
            lit(&format!("a common note {i}")),
            None,
        ));
    }
    let bytes = build(quads, TextIndexScope::default());
    let on_desc = "SELECT ?s WHERE { ?s text:query (schema:description \"common\") }";
    let on_name = "SELECT ?s WHERE { ?s text:query (schema:name \"common\") }";
    // The postings blob of the section: what a query reads of it is what the
    // run costs (the token table and the rest of the file are read either way).
    let h = rete_core::Header::from_bytes(&bytes).unwrap();
    let (off, len) = h.text_index_payload();
    let base = TextIndex::postings_base(&bytes[off as usize..]).unwrap() as u64;
    let (lo, hi) = (off + base, off + len);
    let in_postings = |c: &Counting| -> u64 {
        c.2.lock()
            .unwrap()
            .iter()
            .map(|&(o, l)| (o + l).min(hi).saturating_sub(o.max(lo)))
            .sum()
    };
    let run = |q: &str| {
        let (rete, c) = lazy(&bytes);
        let n = select(&rete, q).unwrap().1.len();
        (n, in_postings(&c))
    };
    let (n_desc, p_desc) = run(on_desc);
    assert_eq!(n_desc, 3);
    let (n_name, p_name) = run(on_name);
    assert_eq!(n_name, 8_000);
    // The `common` posting is 8,003 hits of ~5 bytes. The description run is
    // three of them: the head read (4 KiB at most) covers it, and the name run
    // is read whole.
    assert!(
        p_desc <= 4096,
        "the description run read {p_desc} bytes of postings"
    );
    assert!(
        p_name > 20_000,
        "the name run read {p_name} bytes of postings"
    );
}

// ---------------------------------------------------------------------------
// Named graphs
// ---------------------------------------------------------------------------

fn graph_quads() -> Vec<RawQuad> {
    vec![
        (iri("e1"), NAME.into(), lit("alpha beta"), None),
        (iri("e2"), NAME.into(), lit("gamma"), None),
        (
            iri("p1"),
            NAME.into(),
            lit("alpha created"),
            Some(iri("g1")),
        ),
        (
            iri("p2"),
            NAME.into(),
            lit("delta created"),
            Some(iri("g2")),
        ),
    ]
}

#[test]
fn a_literal_is_looked_up_in_the_graph_being_evaluated() {
    let all = TextIndexScope::from_options(
        TextIndexGraphs::All,
        Vec::<String>::new(),
        Vec::<String>::new(),
    )
    .unwrap();
    for positions in [false, true] {
        let rete =
            Rete::open(&build(graph_quads(), all.clone().with_positions(positions))).unwrap();
        // The default graph: only its own subjects, though the index saw all.
        assert_eq!(
            first_column(&rete, "SELECT ?s WHERE { ?s text:query \"alpha\" }"),
            BTreeSet::from([iri("e1")])
        );
        assert!(first_column(&rete, "SELECT ?s WHERE { ?s text:query \"created\" }").is_empty());
        // Inside GRAPH, the graph's.
        assert_eq!(
            first_column(
                &rete,
                "SELECT ?s WHERE { GRAPH ex:g1 { ?s text:query \"alpha\" } }"
            ),
            BTreeSet::from([iri("p1")])
        );
        assert_eq!(
            first_column(
                &rete,
                "SELECT ?s WHERE { GRAPH ?g { ?s text:query \"created\" } }"
            ),
            BTreeSet::from([iri("p1"), iri("p2")])
        );
        // `rete search` finds named-graph subjects too under `all`.
        assert_eq!(
            rete.text_search(&["created"], None, 0),
            [iri("p1"), iri("p2")]
        );
    }
    // A default-scope index names no named-graph literal: an error, not zero rows.
    let rete = Rete::open(&build(graph_quads(), TextIndexScope::default())).unwrap();
    match select(
        &rete,
        "SELECT ?s WHERE { GRAPH ex:g1 { ?s text:query \"alpha\" } }",
    ) {
        Err(SparqlError::TextQuery(m)) => assert!(m.contains("--text-index-graphs all"), "{m}"),
        other => panic!("{other:?}"),
    }
}

// ---------------------------------------------------------------------------
// Limits
// ---------------------------------------------------------------------------

fn many() -> Vec<u8> {
    let q: Vec<RawQuad> = (0..20_000)
        .map(|i| {
            (
                iri(&format!("s{i}")),
                NAME.into(),
                lit(&format!("common word {i}")),
                None,
            )
        })
        .collect();
    build(q, TextIndexScope::default())
}

fn limited(l: QueryLimits) -> QueryOpts {
    QueryOpts {
        limits: l,
        ..QueryOpts::default()
    }
}

#[test]
fn limits_stop_the_new_loops() {
    let bytes = many();
    for cooperative in [false, true] {
        cooperative_scope(cooperative, || {
            let rete = Rete::open(&bytes).unwrap();
            // Rows held: an unranked and a ranked query over 20,000 subjects.
            for q in [
                "SELECT ?s WHERE { ?s text:query \"common\" }",
                "SELECT ?s ?sc WHERE { (?s ?sc) text:query \"common\" }",
                "SELECT ?s ?l WHERE { (?s ?sc ?l) text:query \"common\" }",
            ] {
                let l = QueryLimits {
                    max_rows_held: Some(1_000),
                    ..QueryLimits::NONE
                };
                match eval_query_with(&rete, &format!("{PREFIXES}{q}"), limited(l)) {
                    Err(SparqlError::Budget(e)) => assert_eq!(e.budget, Budget::IntermediateRows),
                    Err(e) => panic!("{q}: another error: {e}"),
                    Ok(_) => panic!("{q}: finished inside its limit"),
                }
            }
            // A spent clock stops it before it answers.
            let l = QueryLimits {
                timeout: Some(std::time::Duration::ZERO),
                ..QueryLimits::NONE
            };
            let q = format!("{PREFIXES}SELECT ?s ?sc WHERE {{ (?s ?sc) text:query \"common\" }}");
            if let Ok(QueryOutput::Select(_, rows)) = eval_query_with(&rete, &q, limited(l)) {
                panic!("the zero timeout let {} rows through", rows.len());
            }
        });
    }
    // Bytes fetched: a lazy file with no allowance cannot read the posting.
    let (rete, _) = lazy(&bytes);
    let l = QueryLimits {
        max_fetch_bytes: Some(0),
        ..QueryLimits::NONE
    };
    let q = format!("{PREFIXES}SELECT ?s WHERE {{ ?s text:query \"common\" }}");
    match eval_query_with(&rete, &q, limited(l)) {
        Err(SparqlError::Budget(e)) => assert_eq!(e.budget, Budget::FetchedBytes),
        Err(e) => panic!("another error: {e}"),
        Ok(_) => panic!("finished inside its limit"),
    }
}

// ---------------------------------------------------------------------------
// CONTAINS pruning
// ---------------------------------------------------------------------------

#[test]
fn contains_pruning_returns_the_rows_of_a_scan() {
    let mut quads: Vec<RawQuad> = Vec::new();
    for i in 0..600u32 {
        quads.push((
            iri(&format!("s{i}")),
            NAME.into(),
            lit(&format!("Alpha Beta {} gamma-{}", i % 13, i % 7)),
            None,
        ));
        quads.push((
            iri(&format!("s{i}")),
            DESC.into(),
            lit(&format!("Notes on beta number {}", i % 11)),
            None,
        ));
    }
    quads.push((iri("x"), NAME.into(), lit("Región Éxito"), None));
    let scan = {
        let (b, _) =
            assemble_dataset_with_opts(quads.clone(), false, None, None, |_, _| Vec::new());
        Rete::open(&b).unwrap()
    };
    let scopes = [
        TextIndexScope::default(),
        TextIndexScope::default()
            .with_positions(true)
            .with_fold_accents(true),
        TextIndexScope::default().words(),
        TextIndexScope::from_options(
            TextIndexGraphs::Default,
            Vec::<String>::new(),
            ["https://schema.org/description"],
        )
        .unwrap(),
    ];
    for scope in scopes {
        let rete = Rete::open(&build(quads.clone(), scope.clone())).unwrap();
        for needle in [
            "Beta 1", "beta", "gamma-3", "Alpha", "ta 4 gam", "Región", "regi", "eta num",
        ] {
            for pattern in ["?s schema:name ?o", "?s schema:description ?o", "?s ?p ?o"] {
                let q =
                    format!("SELECT ?s WHERE {{ {pattern} FILTER(CONTAINS(?o, \"{needle}\")) }}");
                assert_eq!(
                    first_column(&rete, &q),
                    first_column(&scan, &q),
                    "{scope:?}: {q}"
                );
            }
        }
    }
}
