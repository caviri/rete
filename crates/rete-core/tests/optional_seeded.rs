//! `OPTIONAL { ?c :isPartOf ?p } OPTIONAL { ?p :title ?t }`: the second OPTIONAL
//! joins on a variable only the first may bind, and the nested spelling puts a
//! whole OPTIONAL on the right. Both used to evaluate the right side whole (every
//! title in the file) for three left rows. The left rows now seed the right side.

use std::sync::{Arc, Mutex};

use rete_core::bgp::with_forced_plan;
use rete_core::ingest::{assemble_dataset_opts, AssembleOptions, RawQuad};
use rete_core::{eval_query, QueryOutput, RangeReader, Rete};

const P: &str = "PREFIX : <http://ex/> ";

fn iri(s: &str) -> String {
    format!("<http://ex/{s}>")
}

fn quads(containers: usize) -> Vec<RawQuad> {
    let mut q: Vec<RawQuad> = Vec::new();
    for i in 0..containers {
        q.push((
            iri(&format!("p{i}")),
            iri("title"),
            format!("\"Container {i}\""),
            None,
        ));
    }
    // Works 0..9: 0-7 are part of a container, 8 has none, 9 is part of one
    // without a title.
    for j in 0..8 {
        q.push((
            iri(&format!("c{j}")),
            iri("isPartOf"),
            iri(&format!("p{}", j * 7)),
            None,
        ));
    }
    q.push((iri("c8"), iri("title"), "\"Work 8\"".into(), None));
    q.push((iri("c9"), iri("isPartOf"), iri("untitled"), None));
    q
}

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

fn rows(rete: &Rete, q: &str) -> Vec<String> {
    let QueryOutput::Select(_, rows) = eval_query(rete, &format!("{P}{q}")).unwrap() else {
        panic!("not a SELECT");
    };
    let mut v: Vec<String> = rows.iter().map(|b| format!("{b:?}")).collect();
    v.sort();
    v
}

const CHAIN: &str = "SELECT ?c ?p ?t WHERE { VALUES ?c { :c1 :c2 :c3 } \
     OPTIONAL { ?c :isPartOf ?p } OPTIONAL { ?p :title ?t } }";
const NESTED: &str = "SELECT ?c ?p ?t WHERE { VALUES ?c { :c1 :c2 :c3 } \
     OPTIONAL { ?c :isPartOf ?p . OPTIONAL { ?p :title ?t } } }";
/// Work 8 has no container: `?p` is unbound on its row, which is then
/// compatible with every title, as SPARQL says.
const UNBOUND: &str = "SELECT ?c ?p ?t WHERE { VALUES ?c { :c1 :c8 :c9 } \
     OPTIONAL { ?c :isPartOf ?p } OPTIONAL { ?p :title ?t } }";

#[test]
fn the_left_rows_seed_an_optional_on_a_variable_another_optional_binds() {
    let (bytes, _) = assemble_dataset_opts(quads(4000), &AssembleOptions::sectioned(), |_, _| {
        Vec::new()
    });
    let whole = with_forced_plan(f64::MAX, 16.0, f64::MAX, f64::MAX, || {
        let r = Rete::open(&bytes).unwrap();
        [CHAIN, NESTED, UNBOUND].map(|q| rows(&r, q))
    });
    for (q, w) in [CHAIN, NESTED, UNBOUND].iter().zip(&whole) {
        let c = Arc::new(Counting(Arc::new(bytes.clone()), Mutex::new(0)));
        let r = Rete::open_ranged_lazy_with(Shared(c.clone()), 4096).unwrap();
        let seeded = with_forced_plan(0.0, 16.0, f64::MAX, f64::MAX, || rows(&r, q));
        assert_eq!(&seeded, w, "{q}");
    }
    // Chain and nested: three rows, three titles.
    assert_eq!(whole[0].len(), 3);
    assert_eq!(whole[1].len(), 3);
    // Work 8 meets all 4000 titles, work 9 keeps `?p` and no title, work 1 one, and work 8 its own title.
    assert_eq!(whole[2].len(), 1 + 4001 + 1);
}

#[test]
fn a_seeded_optional_reads_a_fraction_of_the_whole_scan() {
    let (bytes, _) =
        assemble_dataset_opts(quads(300_000), &AssembleOptions::sectioned(), |_, _| {
            Vec::new()
        });
    for q in [CHAIN, NESTED] {
        let read = |floor: f64| {
            let c = Arc::new(Counting(Arc::new(bytes.clone()), Mutex::new(0)));
            let r = Rete::open_ranged_lazy_with(Shared(c.clone()), 4096).unwrap();
            let out = with_forced_plan(floor, 16.0, f64::MAX, f64::MAX, || rows(&r, q));
            let n = *c.1.lock().unwrap();
            (out, n)
        };
        let (whole, whole_bytes) = read(f64::MAX);
        let (seeded, seeded_bytes) = read(0.0);
        assert_eq!(seeded, whole, "{q}");
        eprintln!("{q}: whole {whole_bytes} bytes, seeded {seeded_bytes}");
        assert!(
            seeded_bytes * 2 < whole_bytes,
            "{q}: {seeded_bytes} against {whole_bytes}"
        );
    }
}
