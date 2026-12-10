//! The overlay against a file built from scratch with the same visible quads:
//! every scan pattern on every permutation, and a corpus of SPARQL queries,
//! must answer the same. Random graphs and edits with fixed seeds.

use std::collections::BTreeSet;
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::Arc;

use super::{canonical_token, Delta};
use crate::file::Rete;
use crate::index::{GraphIndex, IndexPermutation, PermSet, ALL_PERMS};
use crate::ingest::{assemble_dataset_opts, AssembleOptions, GraphLayout, RawQuad};
use crate::reader::{BytesReader, RangeReader};
use crate::sparql::{eval_query, QueryOutput};
use crate::triples::Triple;
use crate::v06::write::{convert_image, WriteOpts};
use crate::write_opts::ClusterOpts;

const TYPE: &str = "<http://www.w3.org/1999/02/22-rdf-syntax-ns#type>";
const XSD: &str = "http://www.w3.org/2001/XMLSchema#";

/// splitmix64: a fixed seed gives the same graph on every platform.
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
    fn chance(&mut self, pct: u64) -> bool {
        self.next() % 100 < pct
    }
}

fn iri(s: &str) -> String {
    format!("<http://ex/{s}>")
}

/// `fresh` draws from names the base never uses.
fn node(rng: &mut Rng, fresh: bool) -> String {
    let i = rng.below(30) + if fresh { 1000 } else { 0 };
    if rng.chance(15) {
        format!("_:b{i}")
    } else {
        iri(&format!("n{i}"))
    }
}

fn pred(rng: &mut Rng, fresh: bool) -> String {
    if !fresh && rng.chance(12) {
        return TYPE.into();
    }
    iri(&format!("p{}", rng.below(6) + if fresh { 100 } else { 0 }))
}

fn object(rng: &mut Rng, fresh: bool) -> String {
    let off = if fresh { 1000 } else { 0 };
    match rng.below(11) {
        0..=4 => node(rng, fresh),
        5 => format!("\"v{}\"", rng.below(30) + off),
        6 => format!("\"v{}\"@en", rng.below(10) + off),
        7 => format!(
            "\"{}\"^^<{XSD}integer>",
            rng.below(50) as i64 - 10 + off as i64
        ),
        8 => format!("\"{}.5\"^^<{XSD}decimal>", rng.below(20) + off),
        9 => format!("\"{}\"^^<{XSD}string>", rng.below(30) + off),
        _ => format!(
            "<<{} <http://ex/p0> \"q{}\">>",
            iri(&format!("n{}", rng.below(5))),
            rng.below(4) + off
        ),
    }
}

fn graph(rng: &mut Rng, named: bool, fresh: bool) -> Option<String> {
    if !named || rng.chance(40) {
        return None;
    }
    Some(iri(&format!(
        "g{}",
        rng.below(4) + if fresh { 50 } else { 0 }
    )))
}

fn canon(q: &RawQuad) -> RawQuad {
    (
        canonical_token(q.0.clone()),
        canonical_token(q.1.clone()),
        canonical_token(q.2.clone()),
        q.3.clone().map(canonical_token),
    )
}

fn base_quads(rng: &mut Rng, n: usize, named: bool) -> Vec<RawQuad> {
    let mut v: Vec<RawQuad> = (0..n)
        .map(|_| {
            (
                node(rng, false),
                pred(rng, false),
                object(rng, false),
                graph(rng, named, false),
            )
        })
        .collect();
    // A quoted triple as a subject, and the term it quotes as data.
    v.push((
        "<<<http://ex/n1> <http://ex/p0> \"q1\">>".into(),
        iri("p5"),
        iri("n2"),
        None,
    ));
    v.push((iri("n1"), iri("p0"), "\"q1\"".into(), None));
    v.iter()
        .map(canon)
        .collect::<BTreeSet<_>>()
        .into_iter()
        .collect()
}

/// Random edits plus every case the brief names.
fn edits(rng: &mut Rng, base: &[RawQuad], named: bool) -> Delta {
    let mut d = Delta::new();
    let pick = |rng: &mut Rng| base[rng.below(base.len())].clone();
    for _ in 0..50 {
        let fresh = rng.chance(30);
        let (fs, fp, fo, fg) = (
            fresh && rng.chance(60),
            rng.chance(10),
            fresh && rng.chance(50),
            rng.chance(15),
        );
        d.add((
            node(rng, fs),
            pred(rng, fp),
            object(rng, fo),
            graph(rng, named, fg),
        ));
    }
    for _ in 0..35 {
        d.remove(pick(rng));
    }
    // Tombstones of quads the file does not hold.
    for _ in 0..8 {
        d.remove((node(rng, true), pred(rng, false), object(rng, false), None));
        d.remove((
            node(rng, false),
            pred(rng, false),
            object(rng, false),
            graph(rng, named, true),
        ));
    }
    // Every triple of one subject.
    let s = pick(rng).0;
    for q in base.iter().filter(|q| q.0 == s) {
        d.remove(q.clone());
    }
    // A duplicate of a file quad; a quad deleted then added again.
    d.add(pick(rng));
    let q = pick(rng);
    d.remove(q.clone());
    d.add(q);
    // A role a file term did not have: an object-only term as a subject, a
    // subject as an object.
    if let Some(o) = base
        .iter()
        .map(|q| q.2.clone())
        .find(|o| o.starts_with('<') && !base.iter().any(|q| &q.0 == o))
    {
        d.add((o, iri("p1"), iri("n3"), None));
    }
    if let Some(s) = base
        .iter()
        .map(|q| q.0.clone())
        .find(|s| !base.iter().any(|q| &q.2 == s))
    {
        d.add((iri("n4"), iri("p2"), s, None));
    }
    // A predicate the file uses only as a node, and a new one.
    d.add((iri("n5"), iri("n6"), iri("n7"), None));
    d.add((iri("n5"), iri("p105"), "\"new predicate\"".into(), None));
    // Quoted triples: a new one as an object, the file's as a subject.
    d.add((
        iri("n8"),
        iri("p3"),
        "<<<http://ex/n2> <http://ex/p0> \"q9\">>".into(),
        None,
    ));
    d.add((
        "<<<http://ex/n1> <http://ex/p0> \"q1\">>".into(),
        iri("p4"),
        "\"v7\"".into(),
        None,
    ));
    // Literals that sort between the file's.
    d.add((iri("n2"), iri("p3"), "\"v15a\"".into(), None));
    d.add((
        iri("n2"),
        iri("p3"),
        format!("\"7.25\"^^<{XSD}decimal>"),
        None,
    ));
    d.add((iri("n2"), iri("p3"), format!("\"x\"^^<{XSD}string>"), None));
    if named {
        // A new named graph, and one whose every quad is deleted.
        d.add((
            iri("n1"),
            iri("p1"),
            "\"in a new graph\"".into(),
            Some(iri("g99")),
        ));
        if let Some(g) = base.iter().find_map(|q| q.3.clone()) {
            for q in base.iter().filter(|q| q.3.as_ref() == Some(&g)) {
                d.remove(q.clone());
            }
        }
    }
    d
}

fn visible(base: &[RawQuad], d: &Delta) -> Vec<RawQuad> {
    let mut v: BTreeSet<RawQuad> = base.iter().map(canon).collect();
    for (q, present) in d.iter() {
        if present {
            v.insert(q.clone());
        } else {
            v.remove(q);
        }
    }
    v.into_iter().collect()
}

#[derive(Clone, Copy, Debug)]
struct Layout {
    graphs: GraphLayout,
    perms: PermSet,
    /// Convert to the current format (`0x08`), clustered or not; `None`
    /// keeps the assembled image.
    convert: Option<bool>,
    text: bool,
}

fn image(quads: Vec<RawQuad>, l: Layout) -> Vec<u8> {
    let mut o = AssembleOptions::sectioned();
    o.graph_layout = l.graphs;
    o.perms = l.perms;
    o.with_pyramid = false;
    o.with_text_index = l.text;
    let (img, _) = assemble_dataset_opts(quads, &o, |_, _| Vec::new());
    match l.convert {
        None => img,
        Some(cluster) => {
            let c = cluster.then(|| ClusterOpts {
                min_subjects: 2,
                ..ClusterOpts::default()
            });
            convert_image(&img, WriteOpts::default().with_cluster(c)).unwrap()
        }
    }
}

/// The file opened two ways: resident, and lazily over a reader.
fn opens(img: &[u8]) -> Vec<Rete> {
    let lazy = Rete::open_ranged_lazy(BytesReader(Arc::from(img))).unwrap();
    vec![Rete::open(img).unwrap(), lazy]
}

type Terms = (String, String, String);

/// A scan of `pat` (terms) in `perm` over graph `g`, decoded and sorted;
/// `None` when the index does not carry `perm`. Checks the stream is in
/// `perm`'s order (each triple once) when the index says it is.
fn scan(
    rete: &Rete,
    g: Option<&str>,
    pat: [Option<&str>; 3],
    perm: IndexPermutation,
) -> Option<Vec<Terms>> {
    let index = match g {
        None => rete.default_index(),
        Some(g) => match rete.graph_index(g) {
            Some(i) => i,
            None => return Some(Vec::new()),
        },
    };
    if !index.perms().contains(perm) {
        return None;
    }
    let d = rete.dictionary();
    let s = match pat[0] {
        Some(t) => match d.subject_id(t) {
            Some(id) => Some(id),
            None => return Some(Vec::new()),
        },
        None => None,
    };
    let p = match pat[1] {
        Some(t) => match d.predicate_id(t) {
            Some(id) => Some(id),
            None => return Some(Vec::new()),
        },
        None => None,
    };
    let o = match pat[2] {
        Some(t) => match d.object_id(t) {
            Some(id) => Some(id),
            None => return Some(Vec::new()),
        },
        None => None,
    };
    let pattern = (s, p, o);
    let rows: Vec<Triple> = index.scan_iter_in(pattern, perm, None).collect();
    if index.scan_is_ordered(perm, pattern) {
        let keys: Vec<Triple> = rows.iter().map(|&t| perm.forward(t)).collect();
        assert!(
            keys.windows(2).all(|w| w[0] < w[1]),
            "{perm:?} {pat:?} in {g:?}: not in order"
        );
    }
    let mut out: Vec<Terms> = rows
        .into_iter()
        .map(|(s, p, o)| {
            (
                d.subject_term(s).expect("subject decodes"),
                d.predicate_term(p).expect("predicate decodes"),
                d.object_term(o).expect("object decodes"),
            )
        })
        .collect();
    out.sort();
    let n = out.len();
    out.dedup();
    assert_eq!(n, out.len(), "{perm:?} {pat:?} in {g:?}: a triple twice");
    Some(out)
}

/// Every quad of the dataset through `for_each_quad`, sorted.
fn all_quads(rete: &Rete) -> Vec<RawQuad> {
    let mut v = Vec::new();
    rete.for_each_quad::<()>(&mut |q| {
        v.push(q);
        Ok(())
    })
    .unwrap();
    v.sort();
    v
}

fn check_scans(seed: u64, l: Layout, named: bool) {
    let mut rng = Rng(seed);
    let base = base_quads(&mut rng, 260, named);
    let delta = edits(&mut rng, &base, named);
    let want_quads = visible(&base, &delta);
    let base_img = image(base.clone(), l);
    let want_img = image(want_quads.clone(), l);
    let want = Rete::open(&want_img).unwrap();
    // Constants: terms of the file, of the edits, and one nobody holds.
    let mut sample: Vec<RawQuad> = Vec::new();
    for _ in 0..10 {
        sample.push(base[rng.below(base.len())].clone());
        sample.push(want_quads[rng.below(want_quads.len())].clone());
    }
    let edited: Vec<RawQuad> = delta.iter().map(|(q, _)| q.clone()).collect();
    for _ in 0..6 {
        sample.push(edited[rng.below(edited.len())].clone());
    }
    sample.push((iri("absent"), iri("absent"), iri("absent"), None));
    let mut graphs: BTreeSet<Option<String>> = base
        .iter()
        .chain(&want_quads)
        .map(|q| q.3.clone())
        .collect();
    graphs.insert(Some(iri("nograph")));
    for got in opens(&base_img) {
        let got = got.with_delta(&delta).unwrap();
        assert!(got.has_delta());
        assert_eq!(all_quads(&got), want_quads, "seed {seed} {l:?}: every quad");
        let mut names: Vec<&str> = got.graph_names();
        names.sort_unstable();
        let mut want_names = want.graph_names();
        want_names.sort_unstable();
        assert_eq!(names, want_names, "seed {seed} {l:?}: graph names");
        for g in &graphs {
            let g = g.as_deref();
            for q in &sample {
                for mask in 0..8u8 {
                    let pat = [
                        (mask & 1 != 0).then_some(q.0.as_str()),
                        (mask & 2 != 0).then_some(q.1.as_str()),
                        (mask & 4 != 0).then_some(q.2.as_str()),
                    ];
                    for perm in ALL_PERMS {
                        let (Some(a), Some(b)) =
                            (scan(&got, g, pat, perm), scan(&want, g, pat, perm))
                        else {
                            continue;
                        };
                        assert_eq!(a, b, "seed {seed} {l:?}: {perm:?} {pat:?} in {g:?}");
                    }
                }
            }
            let index = match g {
                None => Some(got.default_index()),
                Some(g) => got.graph_index(g),
            };
            // An untouched graph is the file's own (its forms are tested
            // with the file).
            if let Some(index) = index.filter(|i| g.is_none() || i.delta().is_some()) {
                check_index_forms(index, seed);
            }
        }
        // Visible membership, quad by quad.
        for q in base.iter().chain(&edited) {
            let v = want_quads.binary_search(q).is_ok();
            assert_eq!(
                got.contains_quad(&q.0, &q.1, &q.2, q.3.as_deref()),
                v,
                "seed {seed}: contains {q:?}"
            );
        }
        // The batched dump of the default graph.
        let mut cursor = 0;
        let mut batched = Vec::new();
        loop {
            let (rows, next, done) = got.dump_batch(None, cursor, 7);
            batched.extend(rows);
            cursor = next;
            if done {
                break;
            }
        }
        batched.sort();
        let mut dumped = want.dump(None);
        dumped.sort();
        assert_eq!(batched, dumped, "seed {seed} {l:?}: dump_batch");
        assert!(!got.index_incomplete());
        // Without the delta, the file again.
        let back = got.without_delta();
        assert!(!back.has_delta());
        assert_eq!(all_quads(&back), base.iter().map(canon).collect::<Vec<_>>());
    }
}

/// The other ways an index is read: the batched pull, the sorted streams,
/// the triple count. Compared with the plain scan of the same index.
fn check_index_forms(index: &GraphIndex, seed: u64) {
    let all: BTreeSet<Triple> = index.scan_iter((None, None, None)).collect();
    assert_eq!(
        index.triple_count() as usize,
        all.len(),
        "seed {seed}: count"
    );
    let mut cursor = 0;
    let mut pulled = BTreeSet::new();
    loop {
        let (rows, next, done) = index.scan_batch((None, None, None), cursor, 5);
        pulled.extend(rows);
        cursor = next;
        if done {
            break;
        }
    }
    assert_eq!(pulled, all, "seed {seed}: scan_batch");
    for &t in all.iter().take(5) {
        for col in 0..3 {
            let pat = match col {
                0 => (None, Some(t.1), None),
                1 => (Some(t.0), None, None),
                _ => (Some(t.0), Some(t.1), None),
            };
            if let Some(s) = index.scan_iter_sorted_on(pat, col) {
                let v: Vec<Triple> = s.collect();
                let key = |t: &Triple| [t.0, t.1, t.2][col];
                assert!(
                    v.windows(2).all(|w| key(&w[0]) <= key(&w[1])),
                    "seed {seed}: sorted on {col}"
                );
                let plain: BTreeSet<Triple> = index.scan_iter(pat).collect();
                assert_eq!(
                    v.iter().copied().collect::<BTreeSet<_>>(),
                    plain,
                    "seed {seed}: sorted set"
                );
            }
        }
    }
}

const LAYOUTS: [Layout; 5] = [
    Layout {
        graphs: GraphLayout::Quad,
        perms: PermSet::ALL,
        convert: Some(false),
        text: false,
    },
    Layout {
        graphs: GraphLayout::Quad,
        perms: PermSet::CORE,
        convert: Some(false),
        text: false,
    },
    Layout {
        graphs: GraphLayout::Quad,
        perms: PermSet::ALL,
        convert: Some(true),
        text: false,
    },
    Layout {
        graphs: GraphLayout::PerGraph,
        perms: PermSet::ALL,
        convert: None,
        text: false,
    },
    Layout {
        graphs: GraphLayout::Quad,
        perms: PermSet::ALL,
        convert: None,
        text: true,
    },
];

#[test]
fn every_scan_matches_a_rebuilt_file() {
    for (i, l) in LAYOUTS.iter().enumerate() {
        for seed in 0..4u64 {
            check_scans(seed * 31 + i as u64, *l, true);
            check_scans(seed * 31 + i as u64 + 1000, *l, false);
        }
    }
}

// ------------------------------------------------------ SPARQL harness ---

const PREFIXES: &str =
    "PREFIX : <http://ex/> PREFIX xsd: <http://www.w3.org/2001/XMLSchema#> PREFIX rdf: <http://www.w3.org/1999/02/22-rdf-syntax-ns#> ";

/// The corpus: `(ordered, query)`. An ordered query's rows are compared in
/// order (its ORDER BY keys are total); the others as multisets.
const CORPUS: &[(bool, &str)] = &[
    (false, "SELECT * WHERE { ?s ?p ?o }"),
    (false, "SELECT ?s ?o WHERE { ?s :p1 ?o }"),
    (false, "SELECT ?p ?o WHERE { :n1 ?p ?o }"),
    (false, "SELECT ?s ?p WHERE { ?s ?p :n2 }"),
    (false, "SELECT ?s ?a ?b WHERE { ?s :p1 ?a . ?s :p2 ?b }"),
    (false, "SELECT ?s ?a ?b ?c WHERE { ?s :p1 ?a . ?s :p2 ?b . ?s ?q ?c }"),
    (false, "SELECT ?a ?c WHERE { ?a :p1 ?b . ?b :p2 ?c }"),
    (false, "SELECT ?a ?d WHERE { ?a ?p ?b . ?b ?q ?c . ?c ?r ?d }"),
    (false, "SELECT ?s ?a ?b WHERE { ?s :p1 ?a OPTIONAL { ?s :p3 ?b } }"),
    (false, "SELECT ?s ?a ?b ?c WHERE { ?s :p1 ?a OPTIONAL { ?s :p3 ?b } OPTIONAL { ?b :p2 ?c } }"),
    (false, "SELECT ?s ?o WHERE { { ?s :p1 ?o } UNION { ?s :p105 ?o } UNION { ?s :n6 ?o } }"),
    (false, "SELECT ?s WHERE { ?s ?p ?o MINUS { ?s :p2 ?x } }"),
    (false, "SELECT ?s ?o WHERE { ?s ?p ?o FILTER(isNumeric(?o) && ?o > 5) }"),
    (false, "SELECT ?s ?o WHERE { ?s ?p ?o FILTER(isNumeric(?o) && ?o >= 7 && ?o < 7.5) }"),
    (false, "SELECT ?s ?o WHERE { ?s ?p ?o FILTER(isLiteral(?o) && CONTAINS(STR(?o), \"1\")) }"),
    (false, "SELECT ?s ?o WHERE { ?s ?p ?o FILTER(CONTAINS(?o, \"v1\")) }"),
    (false, "SELECT ?s ?o WHERE { ?s :p3 ?o FILTER(CONTAINS(?o, \"v15\")) }"),
    (false, "SELECT ?s ?o WHERE { ?s ?p ?o FILTER(isLiteral(?o) && STR(?o) >= \"v1\" && STR(?o) < \"v2\") }"),
    (false, "SELECT ?s ?o WHERE { ?s ?p ?o FILTER(?o > \"v1\" && ?o < \"v2\") }"),
    (false, "SELECT ?s ?o WHERE { ?s ?p ?o FILTER(lang(?o) = \"en\") }"),
    (false, "SELECT ?o WHERE { ?s ?p ?o FILTER(datatype(?o) = xsd:integer) }"),
    (false, "SELECT ?s ?o WHERE { ?s ?p ?o FILTER(isBlank(?s) || isBlank(?o)) }"),
    (false, "SELECT ?s ?x WHERE { ?s ?p ?x FILTER(isTriple(?x)) }"),
    (false, "SELECT ?s WHERE { ?s ?p <<:n1 :p0 \"q1\">> }"),
    (false, "SELECT ?q ?o WHERE { <<:n1 :p0 \"q1\">> ?q ?o }"),
    (false, "SELECT ?s ?x WHERE { ?s :p1 ?o BIND(STR(?o) AS ?x) }"),
    (false, "SELECT ?s ?o WHERE { VALUES ?s { :n1 :n2 :n1003 _:b1 } ?s ?p ?o }"),
    (false, "SELECT ?s ?n WHERE { { SELECT ?s (COUNT(*) AS ?n) WHERE { ?s ?p ?o } GROUP BY ?s } FILTER(?n > 2) }"),
    (false, "SELECT ?s WHERE { ?s :p1 ?o FILTER EXISTS { ?s :p2 ?x } }"),
    (false, "SELECT ?s WHERE { ?s :p1 ?o FILTER NOT EXISTS { ?s :p2 ?x } }"),
    (false, "SELECT DISTINCT ?p WHERE { ?s ?p ?o }"),
    (false, "SELECT DISTINCT ?s WHERE { ?s ?p ?o }"),
    (false, "SELECT ?p (COUNT(*) AS ?n) (COUNT(DISTINCT ?s) AS ?ds) WHERE { ?s ?p ?o } GROUP BY ?p"),
    (false, "SELECT ?p (MIN(?o) AS ?mn) (MAX(?o) AS ?mx) WHERE { ?s ?p ?o FILTER(isLiteral(?o)) } GROUP BY ?p"),
    (false, "SELECT ?s (SUM(?o) AS ?t) (AVG(?o) AS ?a) WHERE { ?s ?p ?o FILTER(isNumeric(?o)) } GROUP BY ?s"),
    (false, "SELECT (COUNT(*) AS ?n) WHERE { ?s ?p ?o }"),
    (false, "SELECT (COUNT(DISTINCT ?o) AS ?n) WHERE { ?s ?p ?o }"),
    (false, "SELECT ?a ?b WHERE { ?a :p1+ ?b }"),
    (false, "SELECT ?b WHERE { :n1 (:p1|:p2)* ?b }"),
    (false, "SELECT ?a ?b WHERE { ?a ^:p2/:p1 ?b }"),
    (false, "SELECT ?a ?b WHERE { ?a :p3? ?b }"),
    (false, "SELECT ?g ?s ?o WHERE { GRAPH ?g { ?s :p1 ?o } }"),
    (false, "SELECT ?g (COUNT(*) AS ?n) WHERE { GRAPH ?g { ?s ?p ?o } } GROUP BY ?g"),
    (false, "SELECT DISTINCT ?g WHERE { GRAPH ?g { ?s ?p ?o } }"),
    (false, "SELECT ?s ?o WHERE { GRAPH :g0 { ?s ?p ?o } }"),
    (false, "SELECT ?s ?o WHERE { GRAPH :g99 { ?s ?p ?o } }"),
    (false, "SELECT ?g ?o WHERE { ?s :p1 ?o . GRAPH ?g { ?s ?p ?x } }"),
    (false, "SELECT ?s ?o FROM :g1 WHERE { ?s ?p ?o }"),
    (false, "SELECT ?s ?o FROM :g1 FROM :g2 WHERE { ?s ?p ?o }"),
    (false, "SELECT ?g ?s FROM NAMED :g0 FROM NAMED :g99 WHERE { GRAPH ?g { ?s ?p ?o } }"),
    (false, "CONSTRUCT { ?o :back ?s } WHERE { ?s :p1 ?o }"),
    (false, "CONSTRUCT WHERE { ?s :p3 ?o }"),
    (false, "ASK { :n1 ?p ?o }"),
    (false, "ASK { ?s :p105 ?o }"),
    (false, "ASK { :n1003 ?p ?o }"),
    (false, "DESCRIBE :n1"),
    (true, "SELECT ?o WHERE { :n2 :p3 ?o } ORDER BY ?o"),
    (true, "SELECT DISTINCT ?o WHERE { ?s ?p ?o FILTER(isLiteral(?o)) } ORDER BY ?o"),
    (true, "SELECT DISTINCT ?o WHERE { ?s ?p ?o FILTER(isLiteral(?o)) } ORDER BY DESC(?o)"),
    (true, "SELECT DISTINCT ?o WHERE { ?s ?p ?o FILTER(isIRI(?o) || isBlank(?o)) } ORDER BY ?o"),
    (true, "SELECT DISTINCT ?s WHERE { ?s ?p ?o } ORDER BY ?s"),
    (true, "SELECT DISTINCT ?p WHERE { ?s ?p ?o } ORDER BY DESC(?p)"),
    (true, "SELECT DISTINCT ?o ?s WHERE { ?s :p1 ?o } ORDER BY ?o ?s LIMIT 7 OFFSET 2"),
    (true, "SELECT DISTINCT ?o WHERE { ?s ?p ?o FILTER(isNumeric(?o)) } ORDER BY ?o LIMIT 9"),
];

fn answer(rete: &Rete, q: &str, ordered: bool) -> Result<Vec<String>, String> {
    let text = format!("{PREFIXES}{q}");
    let out = eval_query(rete, &text).map_err(|e| e.to_string())?;
    assert!(!rete.index_incomplete(), "{q}: incomplete read");
    let mut rows: Vec<String> = match out {
        QueryOutput::Select(_, rows) => rows.into_iter().map(|b| format!("{b:?}")).collect(),
        QueryOutput::Ask(a) => vec![a.to_string()],
        QueryOutput::Construct(t) => t.into_iter().map(|t| format!("{t:?}")).collect(),
    };
    if !ordered {
        rows.sort();
    }
    Ok(rows)
}

fn check_queries(seed: u64, l: Layout) {
    let mut rng = Rng(seed);
    let base = base_quads(&mut rng, 300, true);
    let delta = edits(&mut rng, &base, true);
    let want_img = image(visible(&base, &delta), l);
    let want = Rete::open(&want_img).unwrap();
    let mut answered = 0;
    for got in opens(&image(base, l)) {
        let got = got.with_delta(&delta).unwrap();
        for &(ordered, q) in CORPUS {
            let a = answer(&got, q, ordered);
            assert_eq!(a, answer(&want, q, ordered), "seed {seed} {l:?}: {q}");
            answered += usize::from(a.is_ok_and(|rows| !rows.is_empty()));
        }
    }
    // The corpus means something on this data: nearly every query has rows.
    assert!(
        answered * 10 >= CORPUS.len() * 2 * 9,
        "seed {seed} {l:?}: only {answered} answers with rows"
    );
}

#[test]
fn every_query_matches_a_rebuilt_file() {
    for (i, l) in LAYOUTS.iter().enumerate() {
        for seed in 0..3u64 {
            check_queries(seed * 17 + i as u64 + 7, *l);
        }
    }
}

// --------------------------------------------------------- laziness ---

struct Counting {
    data: Arc<[u8]>,
    bytes: AtomicU64,
}

impl RangeReader for Counting {
    fn len(&self) -> u64 {
        self.data.len() as u64
    }
    fn read_at(&self, offset: u64, len: u64) -> std::io::Result<Vec<u8>> {
        self.bytes.fetch_add(len, Ordering::Relaxed);
        self.data
            .get(offset as usize..(offset + len) as usize)
            .map(<[u8]>::to_vec)
            .ok_or_else(|| std::io::Error::new(std::io::ErrorKind::UnexpectedEof, "oob"))
    }
}

/// A query on an edited file reads what the same query reads on the file:
/// a few tiles and dictionary chunks, not the file.
#[test]
fn an_edited_file_is_read_lazily() {
    let quads: Vec<RawQuad> = (0..40_000u32)
        .flat_map(|i| {
            let s = iri(&format!("s{i}"));
            [
                (s.clone(), iri("name"), format!("\"name {i}\""), None),
                (
                    s.clone(),
                    iri("next"),
                    iri(&format!("s{}", (i * 7 + 1) % 40_000)),
                    None,
                ),
                (s, iri("n"), format!("\"{i}\"^^<{XSD}integer>"), None),
            ]
        })
        .collect();
    let l = LAYOUTS[0];
    let img = image(quads, l);
    let reader = Arc::new(Counting {
        data: Arc::from(img.as_slice()),
        bytes: AtomicU64::new(0),
    });
    let rete = Rete::open_ranged_lazy_with(reader.clone(), 4096).unwrap();
    let mut delta = Delta::new();
    for i in 0..1000u32 {
        delta.add((iri(&format!("s{i}")), iri("tag"), format!("\"t{i}\""), None));
        delta.remove((
            iri(&format!("s{}", i + 5000)),
            iri("name"),
            format!("\"name {}\"", i + 5000),
            None,
        ));
    }
    let opened = reader.bytes.load(Ordering::Relaxed);
    let rete = rete.with_delta(&delta).unwrap();
    let q = format!("{PREFIXES}SELECT ?p ?o WHERE {{ :s5003 ?p ?o }}");
    let rows = match eval_query(&rete, &q).unwrap() {
        QueryOutput::Select(_, rows) => rows.len(),
        _ => unreachable!(),
    };
    assert_eq!(rows, 2, "name deleted, next and n left");
    let q = format!("{PREFIXES}SELECT ?o WHERE {{ :s7 ?p ?o }}");
    let rows = match eval_query(&rete, &q).unwrap() {
        QueryOutput::Select(_, rows) => rows.len(),
        _ => unreachable!(),
    };
    assert_eq!(rows, 4, "three in the file and one added");
    let read = reader.bytes.load(Ordering::Relaxed) - opened;
    eprintln!(
        "file {} B, open {opened} B, delta and two queries {read} B",
        img.len()
    );
    assert!(
        read * 10 < img.len() as u64,
        "read {read} B of a {} B file",
        img.len()
    );
}

/// A view reports its own size and identity: the count is the file's plus the
/// additions minus the deletions, in every layout, resident and lazy; the id
/// follows the set of edits (not their order), and no edits is the file.
#[test]
fn a_view_counts_and_names_itself() {
    for (i, l) in LAYOUTS.iter().enumerate() {
        let mut rng = Rng(0xC0FFEE + i as u64);
        let base = base_quads(&mut rng, 120, true);
        let img = image(base.clone(), *l);
        for file in opens(&img) {
            let (quads, terms, hash) = (
                file.header().quad_count,
                file.header().term_count,
                file.header().content_hash,
            );
            assert_eq!(file.view_id(), hash, "an unedited file is its own view");

            // Rows that differ from the file, as a sidecar stores them.
            let (mut d, mut gone, mut added) = (Delta::new(), 0u64, 0u64);
            for q in base.iter().step_by(7) {
                d.remove(q.clone());
                gone += 1;
            }
            for k in 0..10 {
                d.add((iri(&format!("new{k}")), iri("p0"), "\"fresh\"".into(), None));
                d.add((
                    iri("new"),
                    iri("p0"),
                    iri(&format!("o{k}")),
                    Some(iri("gNew")),
                ));
                added += 2;
            }
            let view = file.with_delta(&d).unwrap();
            assert_eq!(view.header().quad_count, quads + added - gone);
            assert_eq!(view.header().content_hash, hash, "the file's bytes' hash");
            assert!(view.header().term_count > terms, "new terms are counted");
            assert_ne!(view.view_id(), hash);
            // The count is what a walk of the visible quads finds.
            let mut walked = 0u64;
            view.for_each_quad::<()>(&mut |_| {
                walked += 1;
                Ok(())
            })
            .unwrap();
            assert_eq!(walked, view.header().quad_count);

            // The same edits recorded in another order are the same view.
            let mut again = Delta::new();
            let mut all: Vec<_> = d.iter().map(|(q, p)| (q.clone(), p)).collect();
            all.reverse();
            for (q, p) in all {
                again.set(q, p);
            }
            let id = view.view_id();
            let view = view.with_delta(&again).unwrap();
            assert_eq!(view.view_id(), id);
            // One more edit is another view; its undo is the first one again.
            let mut more = again.clone();
            more.add((iri("extra"), iri("p0"), "\"x\"".into(), None));
            let view = view.with_delta(&more).unwrap();
            assert_ne!(view.view_id(), id);
            assert_eq!(view.header().quad_count, quads + added - gone + 1);
            let view = view.with_delta(&again).unwrap();
            assert_eq!(view.view_id(), id);
            // No edits: the file, with its own header back.
            let back = view.with_delta(&Delta::new()).unwrap();
            assert_eq!(back.view_id(), hash);
            assert_eq!(back.header().quad_count, quads);
            assert_eq!(back.header().term_count, terms);
        }
    }
}
