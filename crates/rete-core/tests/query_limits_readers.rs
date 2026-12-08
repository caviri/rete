//! `max_fetch_bytes` trips on every way a file is read, not on some of them.
//!
//! One table: each file generation (0x05, 0x06, the current one) opened lazily
//! through each reader stack a front end builds (a block cache over a memory
//! reader, over a recording network-shaped reader, with a tiny cache cap, and
//! the CLI's stack with a counting reader between), asked the queries that read
//! the index (a full scan, a join that probes scattered tiles, a lookup that
//! faults dictionary chunks). A limit of zero bytes must stop each cold query
//! with [`Budget::FetchedBytes`], and a generous one must answer exactly as
//! without limits.

use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};
use std::time::Duration;

use rete_core::ingest::{assemble_dataset_with_opts, RawQuad};
use rete_core::term_order::{with_builder_order, TermOrder};
use rete_core::v06::write::{convert_image, WriteOpts};
use rete_core::v06::VERSION_06;
use rete_core::{
    eval_query_with, BlockCacheReader, Budget, BytesReader, CountingReader, QueryLimits, QueryOpts,
    QueryOutput, RangeReader, Rete, SparqlError,
};

fn node(n: u32) -> String {
    format!(
        "<http://ex/n/{:08x}/{:08x}/{n:05}>",
        n.wrapping_mul(0x9E37_79B9),
        n.wrapping_mul(0x85EB_CA6B) ^ 0x5151_5151
    )
}

/// Many tiles and many dictionary chunks (scrambled IRIs): the same graph in
/// the three generations a reader meets.
const PEOPLE: u32 = 30_000;

fn quads() -> Vec<RawQuad> {
    let (knows, name) = ("<http://ex/knows>", "<http://ex/name>");
    let mut q: Vec<RawQuad> = Vec::new();
    for i in 0..PEOPLE {
        for o in [(i * 7 + 1) % PEOPLE, (i * 13 + 5) % PEOPLE] {
            q.push((node(i), knows.into(), node(o), None));
        }
        q.push((node(i), name.into(), format!("\"person {i}\""), None));
    }
    q
}

/// The `0x05` image of the graph, its dictionary in `order`.
fn five(order: TermOrder) -> Vec<u8> {
    with_builder_order(order, || {
        assemble_dataset_with_opts(quads(), false, false, None, |_, _| Vec::new()).0
    })
}

fn images() -> &'static [(&'static str, Vec<u8>)] {
    static IMAGES: std::sync::OnceLock<Vec<(&'static str, Vec<u8>)>> = std::sync::OnceLock::new();
    IMAGES.get_or_init(build_images)
}

fn build_images() -> Vec<(&'static str, Vec<u8>)> {
    // `0x06` is written in the byte order of its terms, the current generation in
    // SPARQL order; a `0x05` file is read either way.
    let six = WriteOpts {
        version: VERSION_06,
        ..WriteOpts::default()
    };
    vec![
        ("0x05", five(TermOrder::Sparql)),
        (
            "0x06",
            convert_image(&five(TermOrder::Bytewise), six).unwrap(),
        ),
        (
            "current",
            convert_image(&five(TermOrder::Sparql), WriteOpts::default()).unwrap(),
        ),
    ]
}

/// A reader shaped like a network one: not local, a fan-out, every range
/// recorded, and `read_many_scattered` at its default.
struct Net {
    data: Arc<[u8]>,
    reads: Mutex<u64>,
    fail: AtomicBool,
}

impl RangeReader for Net {
    fn len(&self) -> u64 {
        self.data.len() as u64
    }
    fn is_local(&self) -> bool {
        false
    }
    fn concurrency(&self) -> usize {
        4
    }
    fn read_at(&self, offset: u64, len: u64) -> std::io::Result<Vec<u8>> {
        if self.fail.load(Ordering::Relaxed) {
            return Err(std::io::Error::other("down"));
        }
        *self.reads.lock().unwrap() += 1;
        self.data
            .get(offset as usize..(offset + len) as usize)
            .map(<[u8]>::to_vec)
            .ok_or_else(|| std::io::Error::new(std::io::ErrorKind::UnexpectedEof, "oob"))
    }
}

type Open = fn(&[u8]) -> Rete;

fn net(image: &[u8]) -> Net {
    Net {
        data: Arc::from(image),
        reads: Mutex::new(0),
        fail: AtomicBool::new(false),
    }
}

fn cache_over_memory(image: &[u8]) -> Rete {
    let r = BlockCacheReader::new(BytesReader(Arc::from(image)), 4096);
    Rete::open_ranged_lazy(Arc::new(r)).unwrap()
}

fn cache_over_net(image: &[u8]) -> Rete {
    let r = BlockCacheReader::new(net(image), 4096);
    Rete::open_ranged_lazy(Arc::new(r)).unwrap()
}

fn tiny_cache_cap(image: &[u8]) -> Rete {
    let r = BlockCacheReader::new(net(image), 4096).with_cache_cap(16 << 10);
    Rete::open_ranged_lazy(Arc::new(r)).unwrap()
}

/// What the CLI builds: a counting reader under the block cache.
fn cli_stack(image: &[u8]) -> Rete {
    let r = BlockCacheReader::new(Arc::new(CountingReader::new(net(image))), 4096);
    Rete::open_ranged_lazy(Arc::new(r)).unwrap()
}

/// `RETE_BLOCK_KB=0`: no block cache, every read goes to the reader.
fn no_cache(image: &[u8]) -> Rete {
    Rete::open_ranged_lazy(Arc::new(CountingReader::new(net(image)))).unwrap()
}

fn stacks() -> Vec<(&'static str, Open)> {
    vec![
        ("cache over memory", cache_over_memory as Open),
        ("cache over network reader", cache_over_net),
        ("cache with a tiny cap", tiny_cache_cap),
        ("the CLI's stack", cli_stack),
        ("no cache", no_cache),
    ]
}

fn queries() -> Vec<(&'static str, String)> {
    vec![
        (
            "a full scan",
            "SELECT ?s ?o WHERE { ?s <http://ex/knows> ?o }".into(),
        ),
        (
            "a join",
            "SELECT ?s ?n WHERE { ?s <http://ex/knows> ?o . ?o <http://ex/name> ?n }".into(),
        ),
        (
            "a lookup by object",
            "SELECT ?s WHERE { ?s <http://ex/name> \"person 15007\" }".into(),
        ),
        (
            "a join through one subject",
            format!(
                "SELECT ?o ?n WHERE {{ {} <http://ex/knows> ?o . ?o <http://ex/name> ?n }}",
                node(PEOPLE / 2 + 7)
            ),
        ),
    ]
}

fn with(limits: QueryLimits) -> QueryOpts {
    QueryOpts {
        limits,
        ..QueryOpts::default()
    }
}

fn rows(out: QueryOutput) -> Vec<String> {
    match out {
        QueryOutput::Select(_, rows) => {
            let mut v: Vec<String> = rows.iter().map(|b| format!("{b:?}")).collect();
            v.sort();
            v
        }
        other => panic!("{other:?}"),
    }
}

#[test]
fn a_zero_fetch_limit_stops_a_cold_query_on_every_reader_path() {
    let mut missed: Vec<String> = Vec::new();
    for (generation, image) in images() {
        for (stack, open) in stacks() {
            for (what, q) in queries() {
                let rete = open(image);
                let zero = with(QueryLimits {
                    max_fetch_bytes: Some(0),
                    ..QueryLimits::NONE
                });
                match eval_query_with(&rete, &q, zero) {
                    Err(SparqlError::Budget(e)) if e.budget == Budget::FetchedBytes => {}
                    other => missed.push(format!(
                        "{generation} / {stack} / {what}: {}",
                        match other {
                            Ok(_) => "finished".to_string(),
                            Err(e) => e.to_string(),
                        }
                    )),
                }
            }
        }
    }
    assert!(
        missed.is_empty(),
        "a fetch limit of 0 did not stop:\n{}",
        missed.join("\n")
    );
}

#[test]
fn a_generous_fetch_limit_answers_as_without_limits_on_every_reader_path() {
    for (generation, image) in images() {
        let resident = Rete::open(image).unwrap();
        for (stack, open) in stacks() {
            for (what, q) in queries() {
                let want = rows(eval_query_with(&resident, &q, QueryOpts::default()).unwrap());
                let rete = open(image);
                let opts = with(QueryLimits {
                    max_fetch_bytes: Some(1 << 30),
                    timeout: Some(Duration::from_secs(600)),
                    ..QueryLimits::NONE
                });
                let got = eval_query_with(&rete, &q, opts)
                    .unwrap_or_else(|e| panic!("{generation} / {stack} / {what}: {e}"));
                assert_eq!(rows(got), want, "{generation} / {stack} / {what}");
            }
        }
    }
}

/// The other operations that read a lazily opened file: the edge projection, a
/// federation across sources, and a `SERVICE` to a `.rete` file. Each must see
/// the bytes its reads fetch, whatever the generation and the reader stack.
#[test]
fn a_zero_fetch_limit_stops_the_other_operations_that_read_a_file() {
    use rete_core::edges::{edges, EdgeError, EdgeSpec, IdSpace};
    use rete_core::{
        federate, FederateError, FederateOptions, FederationSource, FileServices, ReteOpener,
        ReteSource,
    };

    let zero = QueryLimits {
        max_fetch_bytes: Some(0),
        ..QueryLimits::NONE
    };
    let roomy = QueryLimits {
        max_fetch_bytes: Some(1 << 30),
        ..QueryLimits::NONE
    };
    // The file a SERVICE block reads, opened on a given reader stack.
    struct Opens(Open, Vec<u8>);
    impl ReteOpener for Opens {
        fn open(&self, _: &str) -> Result<Option<Rete>, String> {
            Ok(Some((self.0)(&self.1)))
        }
    }
    let ask = |name: &str| format!("SELECT ?s ?o WHERE {{ ?s <http://ex/{name}> ?o }}");

    let mut missed: Vec<String> = Vec::new();
    for (generation, image) in images() {
        for (stack, open) in stacks() {
            // The edge projection.
            let rete = open(image);
            match edges(&rete, &EdgeSpec::new().limits(zero), IdSpace::Dense) {
                Err(EdgeError::Budget(e)) if e.budget == Budget::FetchedBytes => {}
                other => missed.push(format!(
                    "{generation} / {stack} / edges: {:?}",
                    other.map(|e| e.src.len())
                )),
            }
            let rete = open(image);
            let all = edges(&rete, &EdgeSpec::new().limits(roomy), IdSpace::Dense).unwrap();
            assert!(!all.src.is_empty(), "{generation} / {stack}: no edges");

            // A federation: the bytes the source reads count against the whole.
            let rete = open(image);
            let sources = [ReteSource::new("a", &rete)];
            let opts = |limits| FederateOptions {
                query: QueryOpts {
                    limits,
                    ..QueryOpts::default()
                },
                ..FederateOptions::default()
            };
            match federate(&sources, &ask("knows"), opts(zero), |_| {}) {
                Err(FederateError::Budget(e)) if e.budget == Budget::FetchedBytes => {}
                other => missed.push(format!(
                    "{generation} / {stack} / federate: {:?}",
                    other.map(|o| o.output)
                )),
            }
            let rete = open(image);
            let sources = [ReteSource::new("a", &rete)];
            federate(&sources, &ask("knows"), opts(roomy), |_| {}).unwrap();
            let _ = sources[0].name();

            // A SERVICE block over the file, from a small in-memory graph.
            let mut outer = Rete::open(
                &assemble_dataset_with_opts(
                    vec![(node(7), "<http://ex/ref>".into(), node(7), None)],
                    false,
                    false,
                    None,
                    |_, _| Vec::new(),
                )
                .0,
            )
            .unwrap();
            outer.set_service_client(Box::new(
                FileServices::new(None).with_opener(Box::new(Opens(open, image.clone()))),
            ));
            let q = format!(
                "SELECT ?o WHERE {{ ?s <http://ex/ref> ?x . SERVICE <http://files.test/f.rete> {{ ?x <http://ex/knows> ?o }} }}"
            );
            match eval_query_with(&outer, &q, with(zero)) {
                Err(SparqlError::Budget(e)) if e.budget == Budget::FetchedBytes => {}
                other => missed.push(format!(
                    "{generation} / {stack} / service: {}",
                    match other {
                        Ok(_) => "finished".into(),
                        Err(e) => e.to_string(),
                    }
                )),
            }
            eval_query_with(&outer, &q, with(roomy))
                .unwrap_or_else(|e| panic!("{generation} / {stack} / service: {e}"));
        }
    }
    assert!(
        missed.is_empty(),
        "a fetch limit of 0 did not stop:\n{}",
        missed.join("\n")
    );
}
