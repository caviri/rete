//! Integration tests for `rete` 0.9:
//! - On-Disk Paged CSR Adjacency Section (`P_CSR = 1 << 10`, `CSR_LEAVES = 12`,
//!   `CSR_DATA = 28`, `tag::CSR = 12`) in forward and forward+reverse modes,
//!   across in-RAM and `--memory-budget-mb 64` external builds.
//! - `rete_core::verify` / `verify_ranged_v06` section digest verification and
//!   default `0x08` build byte-identity invariance when `--csr` / `--blobs-dir`
//!   are omitted.
//! - `edges::csr` & `edges::csr_u64` (`Csr64`) exact parity against tile-derived
//!   CSR (dense & dictionary IDs, `Out` & `In`, simple & multigraph), plus
//!   out-of-core single-page `PagedCsr` streaming over `CountingReader` and
//!   `QueryLimits` `max_fetch_bytes` enforcement.
//! - Streamable `BlobStore::read_slice` & `BlobStore::copy_to` (`256 KiB` chunks)
//!   and non-base64 `--blobs-dir` external file attachment (`ns#file` -> `ns#blob`)
//!   with BLAKE3-128 deduplication and strict path-traversal security rejection.

use std::collections::BTreeMap;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::Arc;

use rete_core::blob::{b64_encode_into, stored_blobs, BlobRef, FILE_DT, STREAM_CHUNK_BYTES};
use rete_core::csr_section::{for_each_csr_page, CsrBuildOpts};
use rete_core::edges::{
    self, Csr, Csr64, CsrOpts, Direction, EdgeError, EdgeSpec, GraphScope, IdSpace,
};
use rete_core::extbuild::{build_external, ExternalBuildOptions};
use rete_core::ingest::{
    assemble_dataset_opts, assemble_dataset_streaming_opts, try_assemble_dataset_opts,
    AssembleOptions, RawQuad,
};
use rete_core::{
    eval_query, Budget, CountingReader, QueryLimits, QueryOutput, RangeReader, Rete, SliceReader,
};

const FN: &str = "https://w3id.org/rete/fn#";
const B64: &str = "http://www.w3.org/2001/XMLSchema#base64Binary";

struct TempDir(PathBuf);

impl TempDir {
    fn new(tag: &str) -> Self {
        static SEQ: AtomicU64 = AtomicU64::new(0);
        let n = SEQ.fetch_add(1, Ordering::Relaxed);
        let dir = std::env::temp_dir().join(format!("rete-a5-{tag}-{}-{n}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        Self(dir)
    }

    fn path(&self) -> &Path {
        &self.0
    }
}

impl Drop for TempDir {
    fn drop(&mut self) {
        let _ = std::fs::remove_dir_all(&self.0);
    }
}

#[derive(Clone)]
struct VecReader(Arc<Vec<u8>>);

impl RangeReader for VecReader {
    fn len(&self) -> u64 {
        self.0.len() as u64
    }

    fn read_at(&self, offset: u64, len: u64) -> std::io::Result<Vec<u8>> {
        let start = usize::try_from(offset)
            .map_err(|_| std::io::Error::new(std::io::ErrorKind::InvalidInput, "offset"))?;
        let end = start
            .checked_add(
                usize::try_from(len)
                    .map_err(|_| std::io::Error::new(std::io::ErrorKind::InvalidInput, "len"))?,
            )
            .ok_or_else(|| std::io::Error::new(std::io::ErrorKind::InvalidInput, "end"))?;
        self.0
            .get(start..end)
            .map(<[u8]>::to_vec)
            .ok_or_else(|| std::io::Error::new(std::io::ErrorKind::UnexpectedEof, "out of bounds"))
    }
}

/// Build a synthetic multi-predicate RDF dataset with IRI nodes, blank nodes,
/// subject-only nodes, object-only nodes, isolated literal-only subjects,
/// parallel edges across predicates, and named-graph quads (which must NOT
/// leak into the default-graph `P_CSR` section).
fn sample_graph_quads(n_vertices: usize, fanout: usize) -> Vec<RawQuad> {
    let mut quads = Vec::new();
    for u in 0..n_vertices {
        let s = if u.is_multiple_of(17) {
            format!("_:b{u}")
        } else {
            format!("<http://ex/node/{u:05}>")
        };
        // Literal attribute on every 3rd node (must be pruned from CSR).
        if u.is_multiple_of(3) {
            quads.push((
                s.clone(),
                "<http://ex/label>".into(),
                format!("\"Node {u}\"@en"),
                None,
            ));
            quads.push((
                s.clone(),
                "<http://ex/score>".into(),
                format!("\"{u}\"^^<http://www.w3.org/2001/XMLSchema#integer>"),
                None,
            ));
        }
        // Isolated literal-only subject (must NOT appear in dense node_map).
        if u.is_multiple_of(29) {
            quads.push((
                format!("<http://ex/lit_only/{u:05}>"),
                "<http://ex/note>".into(),
                "\"only literal\"".into(),
                None,
            ));
        }
        let deg = (u % (fanout + 1)).max(1);
        for k in 0..deg {
            let v = (u.wrapping_mul(131).wrapping_add(k * 97 + 7)) % n_vertices;
            let o = if v.is_multiple_of(17) {
                format!("_:b{v}")
            } else if v.is_multiple_of(23) {
                // Object-only sink leaf node
                format!("<http://ex/sink/{v:05}>")
            } else {
                format!("<http://ex/node/{v:05}>")
            };
            let p = if k.is_multiple_of(2) {
                "<http://ex/links>"
            } else {
                "<http://ex/cites>"
            };
            quads.push((s.clone(), p.into(), o.clone(), None));
            // Add occasional parallel edge under a second predicate to exercise `simple: true`.
            if u.is_multiple_of(19) && k == 0 {
                quads.push((s.clone(), "<http://ex/also>".into(), o, None));
            }
        }
        // Named-graph edge (must not pollute default-graph CSR).
        if u.is_multiple_of(11) {
            quads.push((
                s,
                "<http://ex/links>".into(),
                format!("<http://ex/named_only/{u:05}>"),
                Some("<http://ex/g1>".into()),
            ));
        }
    }
    quads
}

fn build_in_ram(quads: &[RawQuad], csr: Option<CsrBuildOpts>) -> Vec<u8> {
    let opts = AssembleOptions {
        with_pyramid: false,
        graph_layout: rete_core::ingest::GraphLayout::Quad,
        csr,
        ..AssembleOptions::sectioned()
    };
    let (img, _) = assemble_dataset_opts(quads.to_vec(), &opts, |_, _| Vec::<u8>::new());
    rete_core::build_record::finish_in_ram(img, None).unwrap()
}

fn build_ext_64mb(quads: &[RawQuad], csr: Option<CsrBuildOpts>, tag: &str) -> Vec<u8> {
    let tmp = TempDir::new(tag);
    let out = tmp.path().join("out.rete");
    build_external(
        |visit| {
            for q in quads.iter().cloned() {
                visit(q)?;
            }
            Ok(())
        },
        &out,
        ExternalBuildOptions {
            memory_budget: 64 << 20,
            tmp_dir: Some(tmp.path().to_path_buf()),
            schema: true,
            csr,
            ..Default::default()
        },
    )
    .unwrap();
    std::fs::read(&out).unwrap()
}

fn assert_bytes_eq(a: &[u8], b: &[u8], ctx: &str) {
    if a != b {
        let diff_at = a.iter().zip(b.iter()).position(|(x, y)| x != y);
        panic!(
            "{ctx}: byte mismatch (len {} vs {}, first diff at {:?})",
            a.len(),
            b.len(),
            diff_at
        );
    }
}

fn assert_csr_equal(a: &Csr, b: &Csr, ctx: &str) {
    assert_eq!(a.ids, b.ids, "{ctx}: ids");
    assert_eq!(a.direction, b.direction, "{ctx}: direction");
    assert_eq!(a.node_count, b.node_count, "{ctx}: node_count");
    assert_eq!(a.nodes, b.nodes, "{ctx}: nodes");
    assert_eq!(a.indptr, b.indptr, "{ctx}: indptr");
    // Within each row, neighbors are sorted in dense CSR; compare row slices sorted
    // in case tile-derived multigraph order across predicates differs before `simple`.
    for r in 0..a.node_count as usize {
        let mut ra = a.indices[a.indptr[r] as usize..a.indptr[r + 1] as usize].to_vec();
        let mut rb = b.indices[b.indptr[r] as usize..b.indptr[r + 1] as usize].to_vec();
        ra.sort_unstable();
        rb.sort_unstable();
        assert_eq!(ra, rb, "{ctx}: row {r} neighbors mismatch");
    }
}

fn assert_csr64_matches_csr32(c64: &Csr64, c32: &Csr, ctx: &str) {
    assert_eq!(c64.ids, c32.ids, "{ctx}: ids");
    assert_eq!(c64.direction, c32.direction, "{ctx}: direction");
    assert_eq!(c64.node_count, c32.node_count, "{ctx}: node_count");
    assert_eq!(c64.indptr, c32.indptr, "{ctx}: indptr");
    match c32.ids {
        IdSpace::Dense => assert_eq!(
            c64.nodes.as_deref(),
            Some(c32.nodes.as_slice()),
            "{ctx}: dense nodes"
        ),
        IdSpace::Dictionary => assert!(c64.nodes.is_none(), "{ctx}: dictionary nodes must be None"),
    }
    for r in 0..c32.node_count as usize {
        let mut r64 = c64.indices[c64.indptr[r] as usize..c64.indptr[r + 1] as usize].to_vec();
        let mut r32: Vec<u64> = c32.indices[c32.indptr[r] as usize..c32.indptr[r + 1] as usize]
            .iter()
            .map(|&x| u64::from(x))
            .collect();
        r64.sort_unstable();
        r32.sort_unstable();
        assert_eq!(r64, r32, "{ctx}: row {r} u64 vs u32 neighbors");
    }
}

#[test]
fn reserved_format_constants_and_default_build_byte_identity() {
    assert_eq!(rete_core::v06::P_CSR, 1 << 10);
    assert_eq!(rete_core::v06::P_CSR, 1024);
    assert_eq!(rete_core::v06::kind::CSR_LEAVES, 12);
    assert_eq!(
        rete_core::v06::kind::name(rete_core::v06::kind::CSR_LEAVES),
        "csr-leaves"
    );
    assert_eq!(rete_core::v06::kind::CSR_DATA, 28);
    assert_eq!(
        rete_core::v06::kind::name(rete_core::v06::kind::CSR_DATA),
        "csr"
    );
    assert_eq!(rete_core::v06::tag::CSR, 12);
    assert_eq!(rete_core::v06::F_BLOBS, 0x40);
    assert_eq!(rete_core::v06::kind::BLOB_DATA, 24);

    // CSR_DATA must precede CARD_ANNEX in kind::ORDER.
    let order = rete_core::v06::kind::ORDER;
    let csr_pos = order
        .iter()
        .position(|&k| k == rete_core::v06::kind::CSR_DATA)
        .expect("CSR_DATA in kind::ORDER");
    let annex_pos = order
        .iter()
        .position(|&k| k == rete_core::v06::kind::CARD_ANNEX)
        .expect("CARD_ANNEX in kind::ORDER");
    assert!(
        csr_pos < annex_pos,
        "CSR_DATA must be placed before CARD_ANNEX"
    );

    // Default builds without `--csr` / `--blobs-dir` emit no P_CSR / F_BLOBS bits
    // and match between in-RAM and external builds byte-for-byte.
    let quads = sample_graph_quads(120, 4);
    let ram = build_in_ram(&quads, None);
    let ext = build_ext_64mb(&quads, None, "default-plain");
    assert_bytes_eq(
        &ram,
        &ext,
        "default in-RAM and external 0x08 builds must match byte-for-byte",
    );
    let (h, root) = rete_core::v06::open::read_front(&SliceReader::new(&ram)).unwrap();
    assert_eq!(h.presence & rete_core::v06::P_CSR, 0);
    assert_eq!(h.flags & rete_core::v06::F_BLOBS, 0);
    assert!(root.unit(rete_core::v06::tag::CSR).is_none());
    assert!(root.section(rete_core::v06::kind::CSR_LEAVES).is_none());
    assert!(root.section(rete_core::v06::kind::CSR_DATA).is_none());
}

#[test]
fn paged_csr_in_ram_and_external_parity_and_verify() {
    let quads = sample_graph_quads(400, 6);
    let baseline_bytes = build_in_ram(&quads, None);
    let baseline = Rete::open(&baseline_bytes).unwrap();
    assert!(!baseline.has_csr());

    for (label, csr_opt) in [
        ("forward", CsrBuildOpts::forward()),
        ("both", CsrBuildOpts::both()),
    ] {
        let ram_bytes = build_in_ram(&quads, Some(csr_opt));
        let ext_bytes = build_ext_64mb(&quads, Some(csr_opt), &format!("csr-{label}"));

        // In-RAM and `--memory-budget-mb 64` external builds produce byte-identical files!
        assert_bytes_eq(
            &ram_bytes,
            &ext_bytes,
            &format!(
                "{label}: in-RAM and --memory-budget-mb 64 external CSR builds must be byte-identical"
            ),
        );

        // Full content-hash and per-section BLAKE3 digest verification (`rete verify`).
        assert!(
            rete_core::verify(&ram_bytes).unwrap(),
            "{label}: verify content hash"
        );
        let reader = SliceReader::new(&ram_bytes);
        let head = &ram_bytes[..rete_core::HEADER_LEN];
        let bad = rete_core::file::verify_ranged_v06(&reader, head, None).unwrap();
        assert!(bad.is_empty(), "{label}: section digest failures: {bad:?}");
        let bad_csr =
            rete_core::file::verify_ranged_v06(&reader, head, Some(rete_core::v06::kind::CSR_DATA))
                .unwrap();
        assert!(bad_csr.is_empty(), "{label}: CSR_DATA digest check");

        // Corrupting 1 byte in CSR_DATA must be caught by section verification.
        let (h, root) = rete_core::v06::open::read_front(&reader).unwrap();
        assert_ne!(h.presence & rete_core::v06::P_CSR, 0);
        assert!(root.unit(rete_core::v06::tag::CSR).is_some());
        assert!(root.section(rete_core::v06::kind::CSR_LEAVES).is_some());
        let csr_sec = root
            .section(rete_core::v06::kind::CSR_DATA)
            .expect("CSR_DATA present")
            .abs(&h)
            .unwrap();
        let mut tampered = ram_bytes.clone();
        tampered[csr_sec.offset as usize] ^= 0xFF;
        let bad_tampered = rete_core::file::verify_ranged_v06(
            &SliceReader::new(&tampered),
            &tampered[..rete_core::HEADER_LEN],
            None,
        )
        .unwrap();
        assert!(
            bad_tampered.iter().any(|s| s == "csr"),
            "{label}: tampering CSR_DATA must be caught, got {bad_tampered:?}"
        );

        // Open both eagerly and lazily and test exact parity of `edges::csr` & `edges::csr_u64`
        // against the tile-derived baseline across all option combinations.
        for (open_mode, rete) in [
            ("eager", Rete::open(&ram_bytes).unwrap()),
            (
                "lazy",
                Rete::open_ranged_lazy(Arc::new(VecReader(Arc::new(ram_bytes.clone())))).unwrap(),
            ),
        ] {
            assert!(rete.has_csr());
            let pcsr = rete.paged_csr().expect("PagedCsr handle");
            assert_eq!(pcsr.has_reverse(), csr_opt.reverse);

            let default_spec = EdgeSpec {
                predicates: Vec::new(),
                graph: GraphScope::Default,
                with_predicate: false,
                limits: QueryLimits::NONE,
            };

            for ids in [IdSpace::Dense, IdSpace::Dictionary] {
                for direction in [Direction::Out, Direction::In] {
                    for simple in [false, true] {
                        let opts = CsrOpts {
                            ids,
                            direction,
                            simple,
                        };
                        let ctx =
                            format!("{label}/{open_mode}/{ids:?}/{direction:?}/simple={simple}");
                        let want32 = edges::csr(&baseline, &default_spec, opts).unwrap();
                        let got32 = edges::csr(&rete, &default_spec, opts).unwrap();
                        assert_csr_equal(&got32, &want32, &ctx);
                        if direction == Direction::Out || csr_opt.reverse {
                            assert!(got32.rows_in_index_order, "{ctx}: rows_in_index_order");
                        }

                        // Direct zero-intermediate-vec `Csr64` (`edges::csr_u64`) parity,
                        // both with `P_CSR` (`rete`) and without `P_CSR` (`baseline`).
                        let base64 = edges::csr_u64(&baseline, &default_spec, opts).unwrap();
                        let got64 = edges::csr_u64(&rete, &default_spec, opts).unwrap();
                        assert_csr64_matches_csr32(&base64, &want32, &format!("{ctx}/base64"));
                        assert_csr64_matches_csr32(&got64, &want32, &format!("{ctx}/got64"));
                    }
                }
            }
        }
    }
}

#[test]
fn paged_csr_single_page_streaming_fetches_only_touched_pages() {
    // Build a graph large enough to span multiple ~64 KiB CSR vertex pages:
    // ~5,000 vertices x ~12 edges = ~60,000 edges (> 240 KiB of indices -> multiple pages).
    let quads = sample_graph_quads(5_000, 22);
    let bytes = Arc::new(build_in_ram(&quads, Some(CsrBuildOpts::both())));
    let counting = Arc::new(CountingReader::new(VecReader(bytes.clone())));
    let rete = Rete::open_ranged_lazy(counting.clone()).unwrap();

    let pcsr = rete.paged_csr().expect("PagedCsr present");
    let fwd_pages = pcsr.page_count(Direction::Out).unwrap();
    let rev_pages = pcsr.page_count(Direction::In).unwrap();
    assert!(
        fwd_pages >= 4 && rev_pages >= 4,
        "expected multi-page CSR, got fwd={fwd_pages}, rev={rev_pages}"
    );

    let csr_sec = rete
        .v06()
        .unwrap()
        .section(rete_core::v06::kind::CSR_DATA)
        .unwrap();

    // 1. Partial vertex-range walk `[10, 25)` must fetch ONLY 1 leaf + 1 CSR_DATA page,
    //    never reading the whole `CSR_DATA` section or any `INDEX_DATA` tiles!
    let before_bytes = counting.bytes_read();
    let before_reqs = counting.requests();
    let mut visited_pages = 0usize;
    pcsr.for_each_page_in(
        Direction::Out,
        10..25,
        QueryLimits::NONE,
        |v_range, page_indptr, page_indices| {
            visited_pages += 1;
            assert!(v_range.start <= 10 && v_range.end >= 25);
            assert_eq!(
                page_indptr.len(),
                (v_range.end - v_range.start) as usize + 1
            );
            assert_eq!(*page_indptr.last().unwrap() as usize, page_indices.len());
            Ok(())
        },
    )
    .unwrap();
    assert_eq!(visited_pages, 1, "small vertex window should touch 1 page");
    let delta_bytes = counting.bytes_read() - before_bytes;
    let delta_reqs = counting.requests() - before_reqs;
    assert!(
        delta_bytes < csr_sec.len / 3,
        "partial walk fetched {delta_bytes} B out of {} B CSR_DATA (expected single page!)",
        csr_sec.len
    );
    assert!(
        delta_reqs <= 2,
        "expected <= 2 range reads (leaf + 1 page), got {delta_reqs}"
    );

    // Single-vertex random-access lookup `pcsr.neighbors` matches full `edges::csr`.
    let full = edges::csr(
        &rete,
        &EdgeSpec::default(),
        CsrOpts {
            ids: IdSpace::Dense,
            direction: Direction::Out,
            simple: false,
        },
    )
    .unwrap();
    for probe_v in [0u32, 17, 512, pcsr.n_nodes() - 1] {
        let got = pcsr
            .neighbors(Direction::Out, probe_v, QueryLimits::NONE)
            .unwrap();
        let want = &full.indices
            [full.indptr[probe_v as usize] as usize..full.indptr[probe_v as usize + 1] as usize];
        assert_eq!(got, want, "neighbors({probe_v}) mismatch");
    }

    // 2. Full streaming walk via `for_each_csr_page` reconstructs the exact degree sum
    //    and every row's adjacency list in both Out and In directions.
    for dir in [Direction::Out, Direction::In] {
        let want = edges::csr(
            &rete,
            &EdgeSpec::default(),
            CsrOpts {
                ids: IdSpace::Dense,
                direction: dir,
                simple: false,
            },
        )
        .unwrap();
        let mut seen_vertices = 0u32;
        let mut seen_edges = 0u64;
        for_each_csr_page(&rete, dir, QueryLimits::NONE, |vr, ptr, idx| {
            assert_eq!(vr.start, seen_vertices);
            for local in 0..(vr.end - vr.start) as usize {
                let v = vr.start as usize + local;
                let got_row = &idx[ptr[local] as usize..ptr[local + 1] as usize];
                let want_row = &want.indices[want.indptr[v] as usize..want.indptr[v + 1] as usize];
                assert_eq!(got_row, want_row, "{dir:?} vertex {v}");
            }
            seen_vertices = vr.end;
            seen_edges += idx.len() as u64;
            Ok(())
        })
        .unwrap();
        assert_eq!(seen_vertices, pcsr.n_nodes());
        assert_eq!(seen_edges, pcsr.n_edges());
    }

    // 3. `QueryLimits::max_fetch_bytes` is strictly enforced during `for_each_csr_page`.
    let tight = QueryLimits {
        max_fetch_bytes: Some(16),
        ..QueryLimits::NONE
    };
    let err = for_each_csr_page(&rete, Direction::Out, tight, |_, _, _| Ok(())).unwrap_err();
    match err {
        EdgeError::Budget(b) => assert_eq!(b.budget, Budget::FetchedBytes),
        other => panic!("expected FetchedBytes budget error, got {other:?}"),
    }
}

fn payload(magic: &[u8], len: usize, seed: u8) -> Vec<u8> {
    let mut out = magic.to_vec();
    let mut x = 0xD6E8_FEB8_6659_FD93u64 ^ u64::from(seed);
    while out.len() < len {
        x ^= x << 13;
        x ^= x >> 7;
        x ^= x << 17;
        out.push(x as u8);
    }
    out
}

fn select_rows(rete: &Rete, sparql: &str) -> Vec<BTreeMap<String, String>> {
    match eval_query(rete, sparql).unwrap() {
        QueryOutput::Select(_, rows) => rows,
        other => panic!("expected Select, got {other:?}"),
    }
}

fn unquote_lit(tok: &str) -> &str {
    let body = tok.strip_prefix('"').unwrap();
    &body[..body.find('"').unwrap()]
}

#[test]
fn blobs_dir_dedup_sparql_functions_and_chunked_range_streaming() {
    let ws = TempDir::new("blobs-dir");
    let assets = ws.path().join("assets");
    std::fs::create_dir_all(assets.join("nested")).unwrap();

    // Multi-chunk (> 2 * 256 KiB = ~600 KiB) PNG file to exercise 256 KiB chunked streaming!
    let big_png = payload(
        b"\x89PNG\r\n\x1a\n",
        (STREAM_CHUNK_BYTES as usize * 2) + 77_777,
        11,
    );
    // Small 48-byte JPEG (stored even below 16 KiB because `ns#file` always attaches!).
    let tiny_jpg = payload(&[0xFF, 0xD8, 0xFF, 0xE0], 48, 22);

    std::fs::write(assets.join("hero.png"), &big_png).unwrap();
    // Exact duplicate bytes under a second path -> must deduplicate by BLAKE3-128!
    std::fs::write(assets.join("nested").join("hero_copy.png"), &big_png).unwrap();
    std::fs::write(assets.join("thumb.jpg"), &tiny_jpg).unwrap();

    let quads: Vec<RawQuad> = vec![
        (
            "<http://ex/item1>".into(),
            "<http://ex/media>".into(),
            format!("\"hero.png\"^^<{FILE_DT}>"),
            None,
        ),
        (
            "<http://ex/item2>".into(),
            "<http://ex/media>".into(),
            format!("\"nested/hero_copy.png\"^^<{FILE_DT}>"),
            None,
        ),
        (
            "<http://ex/item3>".into(),
            "<http://ex/media>".into(),
            format!("\"thumb.jpg\"^^<{FILE_DT}>"),
            None,
        ),
    ];

    // 1. In-RAM (`try_assemble_dataset_opts`), 2-pass streaming (`assemble_dataset_streaming_opts`),
    //    and external `--memory-budget-mb 64` (`build_external`) MUST produce byte-identical files!
    let opts = AssembleOptions {
        with_pyramid: false,
        graph_layout: rete_core::ingest::GraphLayout::Quad,
        blobs_dir: Some(&assets),
        ..AssembleOptions::sectioned()
    };
    let (img_ram, _) =
        try_assemble_dataset_opts(quads.clone(), &opts, |_, _| Vec::<u8>::new()).unwrap();
    let bytes_ram = rete_core::build_record::finish_in_ram(img_ram, None).unwrap();

    let (img_stream, _) = assemble_dataset_streaming_opts(
        |visit| {
            for q in quads.iter().cloned() {
                visit(q);
            }
            Ok(())
        },
        &opts,
        |_, _, _| Vec::<u8>::new(),
    )
    .unwrap();
    let bytes_stream = rete_core::build_record::finish_in_ram(img_stream, None).unwrap();
    assert_bytes_eq(
        &bytes_ram,
        &bytes_stream,
        "in-RAM vs 2-pass streaming --blobs-dir",
    );

    let out_ext = ws.path().join("ext.rete");
    build_external(
        |visit| {
            for q in quads.iter().cloned() {
                visit(q)?;
            }
            Ok(())
        },
        &out_ext,
        ExternalBuildOptions {
            memory_budget: 64 << 20,
            tmp_dir: Some(ws.path().to_path_buf()),
            schema: true,
            blobs_dir: Some(assets.clone()),
            ..Default::default()
        },
    )
    .unwrap();
    let bytes_ext = std::fs::read(&out_ext).unwrap();
    assert_bytes_eq(
        &bytes_ram,
        &bytes_ext,
        "in-RAM vs external --blobs-dir must be byte-identical",
    );
    assert!(rete_core::verify(&bytes_ram).unwrap());

    // Deduplication check: `big_png` (~600 KiB) is stored ONCE, not twice!
    assert!(
        bytes_ram.len() < big_png.len() + tiny_jpg.len() + 16_384,
        "duplicate external file was not deduplicated: file len {} vs payload {}",
        bytes_ram.len(),
        big_png.len() + tiny_jpg.len()
    );

    // Open lazily over `CountingReader` to verify SPARQL `blobSize`/`blobType`/`blobRef`
    // and chunked `BlobStore::read_slice` / `BlobStore::copy_to`.
    let counting = Arc::new(CountingReader::new(VecReader(Arc::new(bytes_ram.clone()))));
    let rete = Rete::open_ranged_lazy(counting.clone()).unwrap();

    // `stored_blobs` lists the 2 distinct blobs without reading `BLOB_DATA`.
    let listed = stored_blobs(&rete);
    assert_eq!(listed.len(), 2);
    assert_eq!(listed[0].len, big_png.len() as u64);
    assert_eq!(listed[0].mime, "image/png");
    assert_eq!(listed[1].len, tiny_jpg.len() as u64);
    assert_eq!(listed[1].mime, "image/jpeg");

    // SPARQL `fn#blobSize`, `fn#blobType`, `fn#blobRef` work identically to `--blobs`.
    let q = format!(
        "SELECT ?s (<{FN}blobSize>(?d) AS ?sz) (<{FN}blobType>(?d) AS ?ty) (<{FN}blobRef>(?d) AS ?ref) \
         WHERE {{ ?s <http://ex/media> ?d }} ORDER BY ?s"
    );
    let rows = select_rows(&rete, &q);
    assert_eq!(rows.len(), 3);
    assert_eq!(unquote_lit(&rows[0]["sz"]), big_png.len().to_string());
    assert_eq!(unquote_lit(&rows[0]["ty"]), "image/png");
    assert_eq!(
        rows[0]["ref"], rows[1]["ref"],
        "item1 and item2 share one deduplicated blobRef"
    );
    assert_eq!(unquote_lit(&rows[2]["sz"]), tiny_jpg.len().to_string());
    assert_eq!(unquote_lit(&rows[2]["ty"]), "image/jpeg");

    // Expansion boundary: `SELECT ?d` expands back to canonical `xsd:base64Binary`.
    let thumb_rows = select_rows(
        &rete,
        "SELECT ?d WHERE { <http://ex/item3> <http://ex/media> ?d }",
    );
    let mut want_b64 = String::from("\"");
    b64_encode_into(&tiny_jpg, &mut want_b64);
    want_b64.push_str(&format!("\"^^<{B64}>"));
    assert_eq!(thumb_rows[0]["d"], want_b64);

    // Chunked `BlobStore::copy_to` across multiple 256 KiB chunks!
    let store = rete.dictionary().blobs().expect("BlobStore present");
    let hero_ref: &BlobRef = &listed[0];
    let reqs_before = counting.requests();
    let mut copied_buf = Vec::new();
    let n_copied = store
        .copy_to(hero_ref.rel, hero_ref.len, &mut copied_buf)
        .unwrap();
    let copy_reqs = counting.requests() - reqs_before;
    assert_eq!(n_copied, big_png.len() as u64);
    assert_eq!(copied_buf, big_png);
    assert_eq!(
        copy_reqs, 3,
        "~600 KiB blob must stream in ceil(len / 256 KiB) = 3 range chunks"
    );

    // `BlobStore::read_slice` across a 256 KiB chunk boundary!
    let slice_off = STREAM_CHUNK_BYTES - 500;
    let slice_len = 2_500u64;
    let reqs_before = counting.requests();
    let bytes_before = counting.bytes_read();
    let slice = store
        .read_slice(hero_ref.rel, hero_ref.len, slice_off, slice_len)
        .unwrap();
    assert_eq!(
        slice,
        &big_png[slice_off as usize..(slice_off + slice_len) as usize]
    );
    assert_eq!(
        counting.bytes_read() - bytes_before,
        slice_len,
        "read_slice must fetch only the requested slice bytes"
    );
    assert_eq!(counting.requests() - reqs_before, 1);

    // Out-of-bounds `read_slice` is rejected cleanly.
    assert!(store
        .read_slice(hero_ref.rel, hero_ref.len, hero_ref.len - 10, 11)
        .is_err());
    assert!(store.read_slice(store.len(), 16, 0, 4).is_err());
}

#[test]
fn blobs_dir_rejects_path_traversal_and_escapes() {
    let ws = TempDir::new("blobs-sec");
    let allowed = ws.path().join("allowed");
    std::fs::create_dir_all(allowed.join("sub")).unwrap();
    let secret = ws.path().join("secret.bin");
    std::fs::write(&secret, b"TOP_SECRET_OUTSIDE_BLOBS_DIR").unwrap();
    std::fs::write(allowed.join("ok.bin"), b"inside").unwrap();

    let mut bad_cases: Vec<(&str, String)> = vec![
        ("parent_dotdot_slash", "../secret.bin".into()),
        ("parent_dotdot_backslash", "..\\secret.bin".into()),
        ("nested_dotdot", "sub/../../secret.bin".into()),
        ("leading_slash", "/secret.bin".into()),
        ("leading_backslash", "\\secret.bin".into()),
        ("drive_colon", "C:secret.bin".into()),
        ("absolute_path", secret.to_string_lossy().replace('\\', "/")),
        ("directory_target", "sub".into()),
        ("empty_path", String::new()),
    ];

    // If the OS / privilege level permits creating a symlink inside `allowed` pointing
    // outside to `secret.bin`, test that symlink escape is rejected too!
    #[cfg(unix)]
    {
        let link = allowed.join("escape_link.bin");
        if std::os::unix::fs::symlink(&secret, &link).is_ok() {
            bad_cases.push(("unix_symlink_escape", "escape_link.bin".into()));
        }
    }
    #[cfg(windows)]
    {
        let link = allowed.join("escape_link.bin");
        if std::os::windows::fs::symlink_file(&secret, &link).is_ok() {
            bad_cases.push(("windows_symlink_escape", "escape_link.bin".into()));
        }
    }

    for (case_name, rel_lex) in &bad_cases {
        let escaped = rete_core::terms::escape_literal(rel_lex);
        let quads: Vec<RawQuad> = vec![(
            "<http://ex/s>".into(),
            "<http://ex/file>".into(),
            format!("\"{escaped}\"^^<{FILE_DT}>"),
            None,
        )];
        let opts = AssembleOptions {
            with_pyramid: false,
            blobs_dir: Some(&allowed),
            ..AssembleOptions::sectioned()
        };

        // 1. In-RAM `try_assemble_dataset_opts` rejects cleanly.
        let err1 = try_assemble_dataset_opts(quads.clone(), &opts, |_, _| Vec::<u8>::new())
            .expect_err(case_name);
        let msg1 = err1.to_string();
        assert!(
            msg1.contains("ns#file") || msg1.contains("blobs-dir"),
            "{case_name}: expected named security error, got: {msg1}"
        );

        // 2. Streaming 2-pass `assemble_dataset_streaming_opts` rejects cleanly.
        let err2 = assemble_dataset_streaming_opts(
            |visit| {
                for q in quads.iter().cloned() {
                    visit(q);
                }
                Ok(())
            },
            &opts,
            |_, _, _| Vec::<u8>::new(),
        )
        .expect_err(case_name);
        let msg2 = err2.to_string();
        assert!(
            msg2.contains("ns#file") || msg2.contains("blobs-dir"),
            "{case_name}: streaming error: {msg2}"
        );

        // 3. External `--memory-budget-mb` `build_external` rejects cleanly and writes no output.
        let out_ext = ws.path().join(format!("bad-{case_name}.rete"));
        let err3 = build_external(
            |visit| {
                for q in quads.iter().cloned() {
                    visit(q)?;
                }
                Ok(())
            },
            &out_ext,
            ExternalBuildOptions {
                memory_budget: 64 << 20,
                tmp_dir: Some(ws.path().to_path_buf()),
                blobs_dir: Some(allowed.clone()),
                ..Default::default()
            },
        )
        .expect_err(case_name);
        let msg3 = err3.to_string();
        assert!(
            msg3.contains("ns#file") || msg3.contains("blobs-dir"),
            "{case_name}: extbuild error: {msg3}"
        );
        assert!(
            !out_ext.exists(),
            "{case_name}: refused build must not leave an output .rete file"
        );
    }
}
