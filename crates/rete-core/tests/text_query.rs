//! `text:query`: full-text search inside SPARQL, Jena's property function.
//!
//! The answers are held against a brute-force scan: every literal of a small
//! generated graph is tokenized with the index's tokenizer and each query is
//! decided on its words, with no index and no query parser involved. The rest
//! pin the forms, the score, the planner (a join is seeded by the hits, not
//! scanned), the errors and the query limits.

use std::collections::BTreeSet;
use std::sync::{Arc, Mutex};
use std::time::Duration;

use rete_core::guard::cooperative_scope;
use rete_core::ingest::{assemble_dataset_with_opts, RawQuad};
use rete_core::overlay::Delta;
use rete_core::text_index::tokenize;
use rete_core::{
    eval_query, eval_query_with, Budget, QueryLimits, QueryOpts, QueryOutput, RangeReader, Rete,
    SparqlError, TextIndexGraphs, TextIndexScope,
};

const PREFIXES: &str = "PREFIX schema: <https://schema.org/> \
                        PREFIX text: <http://jena.apache.org/text#> \
                        PREFIX ex: <http://ex/> ";
const NAME: &str = "<https://schema.org/name>";
const DESC: &str = "<https://schema.org/description>";
const TYPE: &str = "<http://www.w3.org/1999/02/22-rdf-syntax-ns#type>";

struct Rng(u64);

impl Rng {
    fn next(&mut self) -> u64 {
        self.0 = self.0.wrapping_add(0x9E37_79B9_7F4A_7C15);
        let mut z = self.0;
        z = (z ^ (z >> 30)).wrapping_mul(0xBF58_476D_1CE4_E5B9);
        z = (z ^ (z >> 27)).wrapping_mul(0x94D0_49BB_1331_11EB);
        z ^ (z >> 31)
    }
    fn below(&mut self, n: usize) -> usize {
        (self.next() % n as u64) as usize
    }
}

const WORDS: &[&str] = &[
    "data",
    "science",
    "graph",
    "biology",
    "chemistry",
    "physics",
    "institute",
    "open",
    "research",
    "labs",
    "datastore",
    "database",
    "network",
    "systems",
];

fn iri(s: &str) -> String {
    format!("<http://ex/{s}>")
}

/// One literal of one subject: what the oracle reads.
#[derive(Clone)]
struct Doc {
    subject: String,
    pred: &'static str,
    text: String,
}

/// Organizations and people, each with a name and a description made of random
/// words, plus a few fixed entities the tests name.
fn graph() -> (Vec<RawQuad>, Vec<Doc>) {
    let mut rng = Rng(7);
    let mut docs: Vec<Doc> = Vec::new();
    let mut quads: Vec<RawQuad> = Vec::new();
    let mut add = |s: &str, class: &str, name: String, desc: String| {
        let s = iri(s);
        quads.push((
            s.clone(),
            TYPE.into(),
            format!("<https://schema.org/{class}>"),
            None,
        ));
        for (pred, text) in [(NAME, name), (DESC, desc)] {
            quads.push((s.clone(), pred.into(), format!("\"{text}\""), None));
            docs.push(Doc {
                subject: s.clone(),
                pred: if pred == NAME { NAME } else { DESC },
                text,
            });
        }
    };
    let make = |rng: &mut Rng, n: usize| -> String {
        (0..n)
            .map(|_| WORDS[rng.below(WORDS.len())])
            .collect::<Vec<_>>()
            .join(" ")
    };
    for i in 0..300 {
        let (name, desc) = (make(&mut rng, 2), make(&mut rng, 6));
        add(
            &format!("o{i}"),
            if i % 3 == 0 { "Person" } else { "Organization" },
            name,
            desc,
        );
    }
    // Fixed entities: the best and a weaker match for "data science", and a
    // subject whose NAME has nothing of it but whose description does.
    add(
        "best",
        "Organization",
        "Data Science Data Science".into(),
        "zzz".into(),
    );
    add("weak", "Organization", "Data".into(), "zzz".into());
    add(
        "desc-only",
        "Organization",
        "Quiet Place".into(),
        "all about data science".into(),
    );
    // Words split across two literals of one subject: a subject-level AND would
    // match it, a literal-level one must not.
    let s = iri("split");
    quads.push((s.clone(), NAME.into(), "\"zebra\"".into(), None));
    quads.push((s.clone(), DESC.into(), "\"quokka\"".into(), None));
    docs.push(Doc {
        subject: s.clone(),
        pred: NAME,
        text: "zebra".into(),
    });
    docs.push(Doc {
        subject: s,
        pred: DESC,
        text: "quokka".into(),
    });
    (quads, docs)
}

fn build(quads: Vec<RawQuad>, scope: Option<TextIndexScope>) -> Vec<u8> {
    assemble_dataset_with_opts(quads, false, scope, None, |_, _| Vec::new()).0
}

/// The index layouts every query test runs against: the word index of 0.4.0 to
/// 0.7 (subject ids, the literals read to verify) and the postings index, alone
/// and with positions and accent folding.
fn variants() -> Vec<(&'static str, TextIndexScope)> {
    vec![
        ("words", TextIndexScope::default().words()),
        ("postings", TextIndexScope::default()),
        ("positions", TextIndexScope::default().with_positions(true)),
        (
            "positions+fold",
            TextIndexScope::default()
                .with_positions(true)
                .with_fold_accents(true),
        ),
    ]
}

thread_local! {
    static VARIANT: std::cell::Cell<usize> = const { std::cell::Cell::new(0) };
}

/// Run a test body once per layout; a failure names the layout.
fn for_each_variant(body: fn()) {
    for i in 0..variants().len() {
        VARIANT.with(|v| v.set(i));
        let name = variants()[i].0;
        if let Err(e) = std::panic::catch_unwind(body) {
            eprintln!("layout `{name}` failed");
            std::panic::resume_unwind(e);
        }
    }
}

fn indexed() -> &'static (Vec<u8>, Vec<Doc>) {
    static F: [std::sync::OnceLock<(Vec<u8>, Vec<Doc>)>; 4] = [
        std::sync::OnceLock::new(),
        std::sync::OnceLock::new(),
        std::sync::OnceLock::new(),
        std::sync::OnceLock::new(),
    ];
    let i = VARIANT.with(std::cell::Cell::get);
    F[i].get_or_init(|| {
        let (q, docs) = graph();
        (build(q, Some(variants()[i].1.clone())), docs)
    })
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

fn subjects(rete: &Rete, q: &str) -> BTreeSet<String> {
    let (_, rows) = select(rete, q).unwrap_or_else(|e| panic!("{q}: {e}"));
    rows.into_iter().filter_map(|r| r[0].clone()).collect()
}

fn words(text: &str) -> Vec<String> {
    tokenize(text).collect()
}

/// Subjects with a literal (of `pred`, or any) that `ok` accepts.
fn oracle(docs: &[Doc], pred: Option<&str>, ok: impl Fn(&[String]) -> bool) -> BTreeSet<String> {
    docs.iter()
        .filter(|d| pred.is_none_or(|p| d.pred == p))
        .filter(|d| ok(&words(&d.text)))
        .map(|d| d.subject.clone())
        .collect()
}

fn esc(q: &str) -> String {
    q.replace('"', "\\\"")
}

fn has(w: &[String], t: &str) -> bool {
    w.iter().any(|x| x == t)
}

fn phrase(w: &[String], p: &[&str]) -> bool {
    w.windows(p.len())
        .any(|win| win.iter().zip(p).all(|(a, b)| a == b))
}

#[test]
fn every_form_of_the_property_function() {
    for_each_variant(every_form_of_the_property_function_body);
}

fn every_form_of_the_property_function_body() {
    let (bytes, docs) = indexed();
    let rete = Rete::open(bytes).unwrap();
    let want = oracle(docs, None, |w| has(w, "data"));
    assert!(want.len() > 20);

    // ?s text:query "q"
    assert_eq!(
        subjects(&rete, "SELECT ?s WHERE { ?s text:query \"data\" }"),
        want
    );
    // (prop "q"), (prop "q" limit), ("q" limit)
    let names = oracle(docs, Some(NAME), |w| has(w, "data"));
    assert_eq!(
        subjects(
            &rete,
            "SELECT ?s WHERE { ?s text:query (schema:name \"data\") }"
        ),
        names
    );
    let (_, rows) = select(
        &rete,
        "SELECT ?s WHERE { ?s text:query (schema:name \"data\" 5) }",
    )
    .unwrap();
    assert_eq!(rows.len(), 5);
    let (_, rows) = select(&rete, "SELECT ?s WHERE { ?s text:query (\"data\" 7) }").unwrap();
    assert_eq!(rows.len(), 7);
    // (?s ?score)
    let (vars, rows) = select(
        &rete,
        "SELECT ?s ?score WHERE { (?s ?score) text:query \"data\" }",
    )
    .unwrap();
    assert_eq!(vars, ["s", "score"]);
    assert_eq!(rows.len(), want.len());
    assert!(rows.iter().all(|r| r[1]
        .as_deref()
        .is_some_and(|s| s.ends_with("XMLSchema#double>"))));
    // (?s ?score ?literal): one row per matching literal.
    let (_, rows) = select(
        &rete,
        "SELECT ?s ?score ?l WHERE { (?s ?score ?l) text:query \"data\" }",
    )
    .unwrap();
    let literals = docs.iter().filter(|d| has(&words(&d.text), "data")).count();
    assert_eq!(rows.len(), literals);
    assert!(rows.iter().all(|r| r[2]
        .as_deref()
        .is_some_and(|l| words(l).contains(&"data".into()))));
    // A constant subject is a membership test.
    assert_eq!(
        subjects(
            &rete,
            "SELECT ?x WHERE { ex:best text:query \"data\" . BIND(1 AS ?x) }"
        )
        .len(),
        1
    );
    assert!(select(
        &rete,
        "SELECT ?x WHERE { ex:split text:query \"data\" . BIND(1 AS ?x) }"
    )
    .unwrap()
    .1
    .is_empty());
}

#[test]
fn boolean_phrase_and_prefix_queries_agree_with_a_scan() {
    for_each_variant(boolean_phrase_and_prefix_queries_agree_with_a_scan_body);
}

fn boolean_phrase_and_prefix_queries_agree_with_a_scan_body() {
    let (bytes, docs) = indexed();
    let rete = Rete::open(bytes).unwrap();
    type Check = fn(&[String]) -> bool;
    let cases: Vec<(&str, Check)> = vec![
        ("data AND science", |w| has(w, "data") && has(w, "science")),
        ("data science", |w| has(w, "data") || has(w, "science")),
        ("data OR graph", |w| has(w, "data") || has(w, "graph")),
        ("data NOT science", |w| has(w, "data") && !has(w, "science")),
        ("data -science", |w| has(w, "data") && !has(w, "science")),
        ("data AND NOT science", |w| {
            has(w, "data") && !has(w, "science")
        }),
        ("+data science", |w| has(w, "data")),
        ("\"data science\"", |w| phrase(w, &["data", "science"])),
        ("\"science data\"", |w| phrase(w, &["science", "data"])),
        ("data*", |w| w.iter().any(|x| x.starts_with("data"))),
        ("DATA", |w| has(w, "data")),
        ("(data OR graph) AND science", |w| {
            (has(w, "data") || has(w, "graph")) && has(w, "science")
        }),
        ("data AND (science OR physics) NOT labs", |w| {
            has(w, "data") && (has(w, "science") || has(w, "physics")) && !has(w, "labs")
        }),
        ("data-science", |w| phrase(w, &["data", "science"])),
        ("a data", |w| has(w, "data")),
        ("sci* AND data", |w| {
            has(w, "data") && w.iter().any(|x| x.starts_with("sci"))
        }),
    ];
    for (q, ok) in cases {
        let want = oracle(docs, None, ok);
        assert!(!want.is_empty(), "the fixture answers nothing for {q}");
        let query = format!("SELECT ?s WHERE {{ ?s text:query \"{}\" }}", esc(q));
        assert_eq!(subjects(&rete, &query), want, "{q}");
        // The same through a property: only that property's literals count.
        let want = oracle(docs, Some(NAME), ok);
        let query = format!(
            "SELECT ?s WHERE {{ ?s text:query (schema:name \"{}\") }}",
            esc(q)
        );
        assert_eq!(subjects(&rete, &query), want, "name: {q}");
    }
    // Words in two literals of one subject do not make an AND match.
    assert!(!subjects(
        &rete,
        "SELECT ?s WHERE { ?s text:query \"zebra AND quokka\" }"
    )
    .contains("<http://ex/split>"));
    assert!(subjects(
        &rete,
        "SELECT ?s WHERE { ?s text:query \"zebra OR quokka\" }"
    )
    .contains("<http://ex/split>"));
}

#[test]
fn a_property_keeps_out_a_subject_whose_other_property_has_the_word() {
    for_each_variant(a_property_keeps_out_a_subject_whose_other_property_has_the_word_body);
}

fn a_property_keeps_out_a_subject_whose_other_property_has_the_word_body() {
    let (bytes, _) = indexed();
    let rete = Rete::open(bytes).unwrap();
    let any = subjects(&rete, "SELECT ?s WHERE { ?s text:query \"all about\" }");
    assert!(any.contains("<http://ex/desc-only>"));
    let by_name = subjects(
        &rete,
        "SELECT ?s WHERE { ?s text:query (schema:name \"about\") }",
    );
    assert!(by_name.is_empty());
    let by_desc = subjects(
        &rete,
        "SELECT ?s WHERE { ?s text:query (schema:description \"about\") }",
    );
    assert!(by_desc.contains("<http://ex/desc-only>"));
    // A property the file never uses has no literal to match.
    assert!(select(
        &rete,
        "SELECT ?s WHERE { ?s text:query (schema:alternateName \"data\") }"
    )
    .unwrap()
    .1
    .is_empty());
}

fn scores(rete: &Rete, q: &str) -> Vec<(String, f64)> {
    let (_, rows) = select(rete, q).unwrap();
    rows.into_iter()
        .map(|r| {
            let s = r[1].clone().unwrap();
            let n: f64 = s.split('"').nth(1).unwrap().parse().unwrap();
            (r[0].clone().unwrap(), n)
        })
        .collect()
}

#[test]
fn the_score_orders_rows_and_a_limit_keeps_the_best() {
    for_each_variant(the_score_orders_rows_and_a_limit_keeps_the_best_body);
}

fn the_score_orders_rows_and_a_limit_keeps_the_best_body() {
    let (bytes, _) = indexed();
    let rete = Rete::open(bytes).unwrap();
    let all = scores(
        &rete,
        "SELECT ?s ?score WHERE { (?s ?score) text:query \"data science\" }",
    );
    assert!(all.len() > 50);
    assert!(
        all.windows(2).all(|w| w[0].1 >= w[1].1),
        "rows come best first"
    );
    assert_eq!(all[0].0, "<http://ex/best>");
    let pos = |s: &str| all.iter().position(|(x, _)| x == s).unwrap();
    // Both words twice beats one word once; a literal with both beats one with one.
    assert!(pos("<http://ex/best>") < pos("<http://ex/weak>"));
    assert!(all[pos("<http://ex/weak>")].1 > 0.0);
    // ORDER BY agrees with the natural order, and LIMIT keeps its head.
    let sorted = scores(
        &rete,
        "SELECT ?s ?score WHERE { (?s ?score) text:query \"data science\" } \
         ORDER BY DESC(?score) ?s",
    );
    assert_eq!(sorted, all);
    let top = scores(
        &rete,
        "SELECT ?s ?score WHERE { (?s ?score) text:query (\"data science\" 5) }",
    );
    assert_eq!(top, all[..5]);
    // A prefix and a phrase score too.
    assert!(!scores(
        &rete,
        "SELECT ?s ?score WHERE { (?s ?score) text:query \"\\\"data science\\\" OR sci*\" }"
    )
    .is_empty());
}

#[test]
fn a_bound_subject_is_tested_not_searched() {
    for_each_variant(a_bound_subject_is_tested_not_searched_body);
}

fn a_bound_subject_is_tested_not_searched_body() {
    let (bytes, docs) = indexed();
    let rete = Rete::open(bytes).unwrap();
    let values = ["o1", "o2", "o3", "o4", "o5", "o6", "best", "split"];
    let list = values
        .iter()
        .map(|v| format!("ex:{v}"))
        .collect::<Vec<_>>()
        .join(" ");
    let want: BTreeSet<String> = oracle(docs, None, |w| has(w, "data"))
        .into_iter()
        .filter(|s| values.iter().any(|v| *s == iri(v)))
        .collect();
    assert!(want.len() >= 2);
    for q in [
        format!("SELECT ?s WHERE {{ VALUES ?s {{ {list} }} ?s text:query \"data\" }}"),
        format!("SELECT ?s WHERE {{ ?s text:query \"data\" . VALUES ?s {{ {list} }} }}"),
        format!(
            "SELECT ?s WHERE {{ VALUES ?s {{ {list} }} ?s text:query (schema:name \"data\") }}"
        ),
    ] {
        let got = subjects(&rete, &q);
        if q.contains("schema:name") {
            let by_name: BTreeSet<String> = oracle(docs, Some(NAME), |w| has(w, "data"))
                .into_iter()
                .filter(|s| values.iter().any(|v| *s == iri(v)))
                .collect();
            assert_eq!(got, by_name, "{q}");
        } else {
            assert_eq!(got, want, "{q}");
        }
    }
    // The score of a tested subject is the score it has in the whole search.
    let whole = scores(
        &rete,
        "SELECT ?s ?score WHERE { (?s ?score) text:query \"data\" }",
    );
    let part = scores(
        &rete,
        &format!(
            "SELECT ?s ?score WHERE {{ VALUES ?s {{ {list} }} (?s ?score) text:query \"data\" }}"
        ),
    );
    for (s, v) in &part {
        let (_, w) = whole.iter().find(|(x, _)| x == s).unwrap();
        assert_eq!(v, w, "{s}");
    }
    // Two text queries on one subject.
    let both = subjects(
        &rete,
        "SELECT ?s WHERE { ?s text:query \"data\" . ?s text:query \"science\" }",
    );
    let both_want = oracle(docs, None, |w| has(w, "data"))
        .intersection(&oracle(docs, None, |w| has(w, "science")))
        .cloned()
        .collect::<BTreeSet<_>>();
    assert_eq!(both, both_want);
}

#[test]
fn the_join_with_other_patterns_matches_a_scan() {
    for_each_variant(the_join_with_other_patterns_matches_a_scan_body);
}

fn the_join_with_other_patterns_matches_a_scan_body() {
    let (bytes, docs) = indexed();
    let rete = Rete::open(bytes).unwrap();
    let orgs: BTreeSet<String> = (0..300)
        .filter(|i| i % 3 != 0)
        .map(|i| iri(&format!("o{i}")))
        .chain(["best", "weak", "desc-only", "split"].map(iri))
        .collect();
    let want: BTreeSet<String> = oracle(docs, None, |w| has(w, "data") && has(w, "science"))
        .into_iter()
        .filter(|s| orgs.contains(s))
        .collect();
    assert!(want.len() > 5);
    let q = "SELECT ?o WHERE { (?o ?score) text:query (schema:name \"data AND science\") . \
             ?o a schema:Organization } ORDER BY DESC(?score) LIMIT 1000";
    let by_name: BTreeSet<String> =
        oracle(docs, Some(NAME), |w| has(w, "data") && has(w, "science"))
            .into_iter()
            .filter(|s| orgs.contains(s))
            .collect();
    assert_eq!(subjects(&rete, q), by_name);
    // The pattern written first, and an OPTIONAL after it.
    let q = "SELECT ?o ?d WHERE { ?o a schema:Organization . ?o text:query \"data AND science\" . \
             OPTIONAL { ?o schema:description ?d } }";
    let (_, rows) = select(&rete, q).unwrap();
    let got: BTreeSet<String> = rows.iter().map(|r| r[0].clone().unwrap()).collect();
    assert_eq!(got, want);
    assert!(rows.iter().all(|r| r[1].is_some()));
}

/// Counts the bytes a lazy file asks for.
struct Counting(Arc<Vec<u8>>, Mutex<u64>);

impl RangeReader for Counting {
    fn len(&self) -> u64 {
        self.0.len() as u64
    }
    fn read_at(&self, offset: u64, len: u64) -> std::io::Result<Vec<u8>> {
        *self.1.lock().unwrap() += len;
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

/// Many organizations, a few of which mention a rare word.
fn big() -> Vec<u8> {
    big_with(TextIndexScope::default())
}

fn big_with(scope: TextIndexScope) -> Vec<u8> {
    let mut q: Vec<RawQuad> = Vec::new();
    for i in 0..250_000u32 {
        let s = iri(&format!("org{i:05}"));
        q.push((
            s.clone(),
            TYPE.into(),
            "<https://schema.org/Organization>".into(),
            None,
        ));
        let name = if i % 50_000 == 7 {
            format!("\"Quokka Lab {i}\"")
        } else {
            format!("\"Organization group {}\"", i % 40)
        };
        q.push((s, NAME.into(), name, None));
    }
    build(q, Some(scope))
}

fn lazy(bytes: &[u8]) -> (Rete, Arc<Counting>) {
    let c = Arc::new(Counting(Arc::new(bytes.to_vec()), Mutex::new(0)));
    let r = Rete::open_ranged_lazy_with(Shared(c.clone()), 4096).unwrap();
    (r, c)
}

fn read_by(bytes: &[u8], q: &str) -> (usize, u64) {
    let (rete, c) = lazy(bytes);
    let n = select(&rete, q).unwrap().1.len();
    let read = *c.1.lock().unwrap();
    (n, read)
}

#[test]
fn hits_seed_the_join_and_the_type_pattern_is_not_scanned() {
    let bytes = big();
    let (hits, via_text) = read_by(
        &bytes,
        "SELECT ?o WHERE { ?o text:query \"quokka\" . ?o a schema:Organization }",
    );
    assert_eq!(hits, 5);
    // The same join with the hits spelled out by hand is the cost of probing;
    // scanning the type pattern is the cost the join must stay far under.
    let (n, scan) = read_by(&bytes, "SELECT ?o WHERE { ?o a schema:Organization }");
    assert_eq!(n, 250_000);
    let (_, text_only) = read_by(&bytes, "SELECT ?o WHERE { ?o text:query \"quokka\" }");
    assert!(
        via_text < text_only + scan / 3,
        "the join read {via_text} bytes, the text query alone {text_only}, a scan of the type pattern {scan}"
    );
    // The lazy file answers as the resident one does.
    let mem = Rete::open(&bytes).unwrap();
    let q = "SELECT ?o ?score ?l WHERE { (?o ?score ?l) text:query (schema:name \"quokka lab\") . \
             ?o a schema:Organization }";
    let mut a = select(&mem, q).unwrap().1;
    let (lz, _) = lazy(&bytes);
    let mut b = select(&lz, q).unwrap().1;
    a.sort();
    b.sort();
    assert_eq!(a, b);
    assert_eq!(a.len(), 5);
}

#[test]
fn a_lazy_file_reads_only_the_queried_postings_and_candidates() {
    // The word index holds subject ids: a posting and the subjects' terms. The
    // postings index holds literals, so the subjects come from the object-
    // leading permutation: its tiles are read too, which on a file this small
    // is a large share (the next test measures it on a bigger one).
    // `(scope, num, den)`: the query may read at most num/den of the file.
    for (scope, num, den) in [
        (TextIndexScope::default().words(), 1u64, 4u64),
        (TextIndexScope::default(), 2u64, 3u64),
    ] {
        let bytes = big_with(scope);
        let (n, read) = read_by(&bytes, "SELECT ?s WHERE { ?s text:query \"quokka\" }");
        assert_eq!(n, 5);
        assert!(
            read * den < bytes.len() as u64 * num,
            "read {read} of {} bytes",
            bytes.len()
        );
        let (n, read) = read_by(
            &bytes,
            "SELECT ?s ?sc WHERE { (?s ?sc) text:query (schema:name \"quokka\") }",
        );
        assert_eq!(n, 5);
        assert!(
            read * den < bytes.len() as u64 * num,
            "read {read} of {} bytes",
            bytes.len()
        );
    }
}

fn error_of(rete: &Rete, q: &str) -> String {
    match select(rete, q) {
        Err(SparqlError::TextQuery(m)) => m,
        Err(e) => panic!("another error for {q}: {e}"),
        Ok(r) => panic!("{q} answered {} rows instead of failing", r.1.len()),
    }
}

#[test]
fn a_file_without_an_index_says_how_to_build_one() {
    let (q, _) = graph();
    let bytes = build(q, None);
    let rete = Rete::open(&bytes).unwrap();
    let e = error_of(&rete, "SELECT ?s WHERE { ?s text:query \"data\" }");
    assert!(
        e.contains("no text index") && e.contains("--text-index"),
        "{e}"
    );
}

#[test]
fn a_property_or_graph_outside_the_scope_is_an_error_not_zero_rows() {
    let (mut q, _) = graph();
    q.push((
        iri("g-only"),
        NAME.into(),
        "\"graphword\"".into(),
        Some(iri("g1")),
    ));
    let none: [&str; 0] = [];
    // Only names indexed.
    let only_names = TextIndexScope::from_options(TextIndexGraphs::Default, [NAME], none).unwrap();
    let rete = Rete::open(&build(q.clone(), Some(only_names))).unwrap();
    let e = error_of(
        &rete,
        "SELECT ?s WHERE { ?s text:query (schema:description \"data\") }",
    );
    assert!(
        e.contains("does not cover") && e.contains("description"),
        "{e}"
    );
    assert!(!subjects(
        &rete,
        "SELECT ?s WHERE { ?s text:query (schema:name \"data\") }"
    )
    .is_empty());
    // Without a property the covered predicates are searched.
    assert!(!subjects(&rete, "SELECT ?s WHERE { ?s text:query \"data\" }").is_empty());

    // A default-graph index asked inside GRAPH, over FROM, or over GRAPH ?g.
    let rete = Rete::open(&build(q.clone(), Some(TextIndexScope::default()))).unwrap();
    for query in [
        "SELECT ?s WHERE { GRAPH ex:g1 { ?s text:query \"graphword\" } }",
        "SELECT ?s WHERE { GRAPH ?g { ?s text:query \"graphword\" } }",
        "SELECT ?s FROM ex:g1 WHERE { ?s text:query \"graphword\" }",
    ] {
        let e = error_of(&rete, query);
        assert!(
            e.contains("default graph") && e.contains("--text-index-graphs all"),
            "{query}: {e}"
        );
    }
    // An index over every graph answers them, each in its own graph.
    let all = TextIndexScope::from_options(TextIndexGraphs::All, none, none).unwrap();
    let rete = Rete::open(&build(q, Some(all))).unwrap();
    let one: BTreeSet<String> = [iri("g-only")].into();
    assert_eq!(
        subjects(
            &rete,
            "SELECT ?s WHERE { GRAPH ex:g1 { ?s text:query \"graphword\" } }"
        ),
        one
    );
    assert_eq!(
        subjects(
            &rete,
            "SELECT ?s WHERE { GRAPH ?g { ?s text:query \"graphword\" } }"
        ),
        one
    );
    // The default graph does not hold it, though the index saw its word.
    assert!(subjects(&rete, "SELECT ?s WHERE { ?s text:query \"graphword\" }").is_empty());
    // And a word of the default graph is not found inside the named graph.
    assert!(subjects(
        &rete,
        "SELECT ?s WHERE { GRAPH ex:g1 { ?s text:query \"quokka\" } }"
    )
    .is_empty());
}

#[test]
fn an_edited_view_is_refused() {
    let (bytes, _) = indexed();
    let rete = Rete::open(bytes).unwrap();
    let mut delta = Delta::new();
    delta.add((iri("new"), NAME.into(), "\"data lake\"".into(), None));
    let edited = rete.with_delta(&delta).unwrap();
    let e = error_of(&edited, "SELECT ?s WHERE { ?s text:query \"data\" }");
    assert!(e.contains("edited view"), "{e}");
    // Without the edits the same file answers again.
    let back = edited.without_delta();
    assert!(!subjects(&back, "SELECT ?s WHERE { ?s text:query \"data\" }").is_empty());
}

#[test]
fn malformed_arguments_and_unsupported_syntax_are_named() {
    let (bytes, _) = indexed();
    let rete = Rete::open(bytes).unwrap();
    for (q, what) in [
        ("?s text:query (1 2 3 4)", "accepted forms"),
        ("?s text:query ?q", "string literal"),
        ("?s text:query (schema:name ?q)", "string literal"),
        ("?s text:query (schema:name \"x\" 0)", "positive integer"),
        (
            "?s text:query (schema:name \"x\" \"y\" 3)",
            "accepted forms",
        ),
        ("(?s 7) text:query \"data\"", "variable"),
        ("(?s ?s) text:query \"data\"", "different variables"),
        ("(?s ?a ?b ?c) text:query \"data\"", "1 to 3 elements"),
        ("?s text:query \"data~\"", "fuzzy"),
        ("?s text:query \"data~2\"", "fuzzy"),
        ("?s text:query \"data^3\"", "boosts"),
        ("?s text:query \"name:data\"", "field syntax"),
        ("?s text:query \"[a TO z]\"", "range"),
        ("?s text:query \"*ata\"", "wildcards"),
        ("?s text:query \"da*a\"", "wildcards"),
        ("?s text:query \"d?ta\"", "? wildcard"),
        ("?s text:query \"NOT data\"", "NOT"),
        ("?s text:query \"-data\"", "NOT"),
        ("?s text:query \"x\"", "no indexable word"),
        ("?s text:query \"data AND\"", "needs a word"),
        ("?s text:query \"(data\"", "not closed"),
    ] {
        let e = match select(&rete, &format!("SELECT ?s WHERE {{ {q} }}")) {
            Err(SparqlError::TextQuery(m)) => m,
            Err(e) => panic!("{q}: another error: {e}"),
            Ok(_) => panic!("{q}: answered"),
        };
        assert!(e.starts_with("text:query: "), "{q}: {e}");
        assert!(e.contains(what), "{q}: {e}");
    }
}

#[test]
fn a_prefix_that_matches_too_many_words_is_refused_not_truncated() {
    let mut q: Vec<RawQuad> = Vec::new();
    for i in 0..1100 {
        q.push((
            iri(&format!("s{i}")),
            NAME.into(),
            format!("\"w{i:04}\""),
            None,
        ));
    }
    let rete = Rete::open(&build(q, Some(TextIndexScope::default()))).unwrap();
    let e = error_of(&rete, "SELECT ?s WHERE { ?s text:query \"w*\" }");
    assert!(e.contains("matches more than 1024"), "{e}");
    assert_eq!(
        subjects(&rete, "SELECT ?s WHERE { ?s text:query \"w00*\" }").len(),
        100
    );
}

/// Random queries over the fixture, each with its meaning written out as a
/// closure over a literal's words, against the same graph scanned by hand.
#[test]
fn random_queries_equal_a_brute_force_scan() {
    for_each_variant(random_queries_equal_a_brute_force_scan_body);
}

fn random_queries_equal_a_brute_force_scan_body() {
    let (bytes, docs) = indexed();
    let rete = Rete::open(bytes).unwrap();
    let mut rng = Rng(99);
    let w = |rng: &mut Rng| WORDS[rng.below(WORDS.len())];
    for round in 0..60 {
        let (a, b, c) = (w(&mut rng), w(&mut rng), w(&mut rng));
        let stem = &a[..3];
        type Check = Box<dyn Fn(&[String]) -> bool>;
        let (query, ok): (String, Check) = match round % 8 {
            0 => (format!("{a} AND {b}"), {
                let (a, b) = (a.to_string(), b.to_string());
                Box::new(move |w| has(w, &a) && has(w, &b))
            }),
            1 => (format!("{a} OR {b}"), {
                let (a, b) = (a.to_string(), b.to_string());
                Box::new(move |w| has(w, &a) || has(w, &b))
            }),
            2 => (format!("{a} NOT {b}"), {
                let (a, b) = (a.to_string(), b.to_string());
                Box::new(move |w| has(w, &a) && !has(w, &b))
            }),
            3 => (format!("\\\"{a} {b}\\\""), {
                let (a, b) = (a.to_string(), b.to_string());
                Box::new(move |w| phrase(w, &[&a, &b]))
            }),
            4 => (format!("{stem}*"), {
                let s = stem.to_string();
                Box::new(move |w| w.iter().any(|x| x.starts_with(&s)))
            }),
            5 => (format!("+{a} {b}"), {
                let a = a.to_string();
                Box::new(move |w| has(w, &a))
            }),
            6 => (format!("({a} OR {b}) AND {c}"), {
                let (a, b, c) = (a.to_string(), b.to_string(), c.to_string());
                Box::new(move |w| (has(w, &a) || has(w, &b)) && has(w, &c))
            }),
            _ => (format!("{a} AND {b} AND NOT {c}"), {
                let (a, b, c) = (a.to_string(), b.to_string(), c.to_string());
                Box::new(move |w| has(w, &a) && has(w, &b) && !has(w, &c))
            }),
        };
        for (pred, args) in [
            (None, String::new()),
            (Some(NAME), "schema:name ".to_string()),
        ] {
            let want = oracle(docs, pred, &ok);
            let q = if args.is_empty() {
                format!("SELECT ?s WHERE {{ ?s text:query \"{query}\" }}")
            } else {
                format!("SELECT ?s WHERE {{ ?s text:query ({args}\"{query}\") }}")
            };
            assert_eq!(subjects(&rete, &q), want, "{q}");
        }
    }
}

// --- query limits -----------------------------------------------------------

fn limited(l: QueryLimits) -> QueryOpts {
    QueryOpts {
        limits: l,
        ..QueryOpts::default()
    }
}

fn many() -> Vec<u8> {
    let q: Vec<RawQuad> = (0..20_000)
        .map(|i| {
            (
                iri(&format!("s{i}")),
                NAME.into(),
                format!("\"common word {i}\""),
                None,
            )
        })
        .collect();
    build(q, Some(TextIndexScope::default()))
}

#[test]
fn the_row_limit_stops_a_ranked_text_query_in_both_modes() {
    let bytes = many();
    for cooperative in [false, true] {
        cooperative_scope(cooperative, || {
            let rete = Rete::open(&bytes).unwrap();
            let q = format!("{PREFIXES} SELECT ?s ?sc WHERE {{ (?s ?sc) text:query \"common\" }}");
            let l = QueryLimits {
                max_rows_held: Some(2_000),
                ..QueryLimits::NONE
            };
            match eval_query_with(&rete, &q, limited(l)) {
                Err(SparqlError::Budget(e)) => {
                    assert_eq!(e.budget, Budget::IntermediateRows);
                    assert!(e.reached > 2_000, "{e}");
                }
                Err(e) => panic!("another error: {e}"),
                Ok(_) => panic!("the query finished inside its limit"),
            }
            // The same handle answers without it, and under a roomy one.
            for opts in [
                QueryOpts::default(),
                limited(QueryLimits {
                    max_rows_held: Some(1_000_000),
                    ..QueryLimits::NONE
                }),
            ] {
                match eval_query_with(&rete, &q, opts).unwrap() {
                    QueryOutput::Select(_, rows) => assert_eq!(rows.len(), 20_000),
                    other => panic!("{other:?}"),
                }
            }
            // A limit in the property function keeps the ranking under a small budget.
            let top =
                format!("{PREFIXES} SELECT ?s WHERE {{ (?s ?sc) text:query (\"common\" 10) }}");
            let l = QueryLimits {
                max_rows_held: Some(5_000),
                ..QueryLimits::NONE
            };
            assert!(eval_query_with(&rete, &top, limited(l)).is_ok());
        });
    }
}

#[test]
fn the_fetch_and_time_limits_stop_a_lazy_text_query() {
    let bytes = many();
    let q = format!("{PREFIXES} SELECT ?s ?sc WHERE {{ (?s ?sc) text:query \"common\" }}");
    let (rete, _) = lazy(&bytes);
    let l = QueryLimits {
        max_fetch_bytes: Some(0),
        ..QueryLimits::NONE
    };
    match eval_query_with(&rete, &q, limited(l)) {
        Err(SparqlError::Budget(e)) => assert_eq!(e.budget, Budget::FetchedBytes),
        Err(e) => panic!("another error: {e}"),
        Ok(_) => panic!("the query finished inside its limit"),
    }
    // An already-spent clock stops the verification loop before it answers.
    let rete = Rete::open(&bytes).unwrap();
    let l = QueryLimits {
        timeout: Some(Duration::ZERO),
        ..QueryLimits::NONE
    };
    if let Ok(QueryOutput::Select(_, rows)) = eval_query_with(&rete, &q, limited(l)) {
        panic!("the zero timeout let {} rows through", rows.len());
    }
}

#[test]
fn from_and_the_union_default_graph_follow_the_index_scope() {
    let (mut q, _) = graph();
    q.push((
        iri("g-only"),
        NAME.into(),
        "\"graphword\"".into(),
        Some(iri("g1")),
    ));
    let none: [&str; 0] = [];
    let run =
        |rete: &Rete, opts: QueryOpts, query: &str| -> Result<BTreeSet<String>, SparqlError> {
            match eval_query_with(rete, &format!("{PREFIXES}{query}"), opts)? {
                QueryOutput::Select(_, rows) => {
                    Ok(rows.iter().filter_map(|b| b.get("s").cloned()).collect())
                }
                other => panic!("{other:?}"),
            }
        };
    let union = QueryOpts {
        union_default_graph: true,
        ..QueryOpts::default()
    };
    let all = TextIndexScope::from_options(TextIndexGraphs::All, none, none).unwrap();
    let rete = Rete::open(&build(q.clone(), Some(all))).unwrap();
    let one: BTreeSet<String> = [iri("g-only")].into();
    let from = "SELECT ?s FROM ex:g1 WHERE { ?s text:query \"graphword\" }";
    assert_eq!(run(&rete, QueryOpts::default(), from).unwrap(), one);
    let word = "SELECT ?s WHERE { ?s text:query \"graphword\" }";
    assert_eq!(run(&rete, union, word).unwrap(), one);
    // The union holds the default graph's subjects too.
    let both = run(
        &rete,
        union,
        "SELECT ?s WHERE { ?s text:query \"quokka OR graphword\" }",
    )
    .unwrap();
    assert!(
        both.contains(&iri("split")) && both.contains(&iri("g-only")),
        "{both:?}"
    );
    // An index over the default graph only cannot answer either.
    let rete = Rete::open(&build(q, Some(TextIndexScope::default()))).unwrap();
    for (opts, query) in [(union, word), (QueryOpts::default(), from)] {
        match run(&rete, opts, query) {
            Err(SparqlError::TextQuery(m)) => assert!(m.contains("--text-index-graphs all"), "{m}"),
            other => panic!("{query}: {other:?}"),
        }
    }
}
