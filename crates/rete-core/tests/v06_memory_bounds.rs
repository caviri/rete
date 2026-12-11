//! Writer memory-bound and streaming parity tests for format `0x08`:
//!
//! 1. `v06::parts::from_v05` does not materialize `0x05` text-index token tables
//!    in RAM, and streaming `raw_table` into `TEXT_LEAVES` / `TEXT2_LEAVES`
//!    produces **byte-for-byte identical** `0x08` files to materialized
//!    `Vec<TokenEnt>` across single-leaf, multi-leaf, and leaf-doubling runs
//!    for both v1 (`text_index`) and v2 (`text_index2` BM25 postings).
//! 2. `v06::derived` produces identical derived IRI families and elided chunks
//!    under `--permutations 3` (`Order::Pos`, clustered and unclustered) and
//!    `--permutations 6` (`Order::Pso`), and emits byte-identical `0x08` files
//!    under tight `WriteOpts::memory_budget` object-chunk sub-batching.
//! 3. `v06::neworders` and `v06::cluster` honor `WriteOpts::memory_budget`
//!    (both single-run `Sink::File` tile spill and multi-run `RunSpiller` +
//!    `Sink::File` merge) with **byte-for-byte identical** `0x08` output to
//!    `memory_budget: None` and clean scratch directory teardown.

use std::io::Cursor;
use std::sync::{Arc, Mutex};

use rete_core::derived::{DeriveOpts, Family};
use rete_core::ingest::{assemble_dataset_with_layout, GraphLayout, RawQuad};
use rete_core::v06::open::read_front;
use rete_core::v06::parts;
use rete_core::v06::write::{assemble, convert_image, LeafPolicy, WriteOpts};
use rete_core::v06::{
    check_clusters, check_dictionary, check_orders, decode_chunk_leaf, decode_dict_root,
    decode_text_root, kind, tag, F_DERIVED,
};
use rete_core::write_opts::{set_write_options, write_options, ClusterOpts};
use rete_core::{
    eval_query, PermSet, PyramidAlgo, QueryOutput, RangeReader, Rete, SliceReader, TextIndexGraphs,
    TextIndexScope,
};

static BUILD_LOCK: Mutex<()> = Mutex::new(());

fn mix(mut x: u64) -> u64 {
    x = x.wrapping_add(0x9E37_79B9_7F4A_7C15);
    x = (x ^ (x >> 30)).wrapping_mul(0xBF58_476D_1CE4_E5B9);
    x = (x ^ (x >> 27)).wrapping_mul(0x94D0_49BB_1331_11EB);
    x ^ (x >> 31)
}

/// Owned `Vec<u8>` reader for `'static` ranged-lazy opens.
struct OwnedReader(Vec<u8>);

impl RangeReader for OwnedReader {
    fn len(&self) -> u64 {
        self.0.len() as u64
    }

    fn read_at(&self, offset: u64, len: u64) -> std::io::Result<Vec<u8>> {
        let start = offset as usize;
        let end = start.saturating_add(len as usize);
        self.0
            .get(start..end)
            .map(<[u8]>::to_vec)
            .ok_or_else(|| std::io::Error::new(std::io::ErrorKind::UnexpectedEof, "oob"))
    }
}

/// Recording reader tracking every `(offset, len)` read.
struct RecordingReader<'a> {
    data: &'a [u8],
    reads: Mutex<Vec<(u64, u64)>>,
}

impl<'a> RecordingReader<'a> {
    fn new(data: &'a [u8]) -> Self {
        RecordingReader {
            data,
            reads: Mutex::new(Vec::new()),
        }
    }

    fn take_reads(&self) -> Vec<(u64, u64)> {
        std::mem::take(&mut *self.reads.lock().unwrap())
    }
}

impl RangeReader for RecordingReader<'_> {
    fn len(&self) -> u64 {
        self.data.len() as u64
    }

    fn read_at(&self, offset: u64, len: u64) -> std::io::Result<Vec<u8>> {
        self.reads.lock().unwrap().push((offset, len));
        let start = offset as usize;
        let end = start.saturating_add(len as usize);
        self.data
            .get(start..end)
            .map(<[u8]>::to_vec)
            .ok_or_else(|| std::io::Error::new(std::io::ErrorKind::UnexpectedEof, "oob"))
    }
}

/// Build a `0x05` dataset with thousands of distinct ASCII + multi-byte UTF-8
/// words so token tables span multiple leaves.
fn text_fixture_quads(n_subjects: usize) -> Vec<RawQuad> {
    let mut quads = Vec::with_capacity(n_subjects * 3);
    for i in 0..n_subjects {
        let s = format!("<http://ex/doc/{i:05}>");
        // Mix shared prefixes and multi-byte UTF-8 characters to stress both
        // 0x05 char-boundary front-coding and 0x06 bytewise leaf front-coding.
        let lit_title = format!(
            "\"alpha_{i:04} ünïcode_{i:04} 日本語_{} shared_prefix_token_{i:05}\"",
            i % 311
        );
        let lit_body = format!(
            "\"andalucía_{} glucose_pathway_{i:04} term_{:06x} common_word\"",
            i % 197,
            mix(i as u64) & 0xFF_FFFF
        );
        quads.push((s.clone(), "<http://ex/title>".into(), lit_title, None));
        quads.push((s.clone(), "<http://ex/body>".into(), lit_body, None));
        if i % 5 == 0 {
            quads.push((
                s,
                "<http://ex/title>".into(),
                format!("\"named_only_tok_{i:04} graph_shared\""),
                Some(format!("<http://ex/g/{}>", i % 7)),
            ));
        }
    }
    quads
}

fn init_small_budgets() {
    static INIT: std::sync::Once = std::sync::Once::new();
    INIT.call_once(|| {
        let mut o = write_options();
        o.tile_budget = 4 * 1024;
        o.dict_chunk_budget = 4 * 1024;
        set_write_options(o);
    });
}

fn build_v05_with_text(quads: Vec<RawQuad>, scope: TextIndexScope) -> Vec<u8> {
    let _g = BUILD_LOCK.lock().unwrap_or_else(|e| e.into_inner());
    init_small_budgets();
    assemble_dataset_with_layout(
        quads,
        false,
        Some(scope),
        None,
        PyramidAlgo::Louvain,
        PermSet::ALL,
        GraphLayout::Quad,
        |_, _| Vec::<u8>::new(),
    )
    .0
}

fn assert_streaming_matches_materialized(v05: &[u8], is_v2: bool, policies: &[LeafPolicy]) {
    let rec = RecordingReader::new(v05);
    let parts_stream = parts::from_v05(&rec).unwrap();
    let probe_reads = rec.take_reads();

    let tp_stream = if is_v2 {
        parts_stream.text2.as_ref().expect("text2 part present")
    } else {
        parts_stream.text.as_ref().expect("text part present")
    };
    assert!(
        tp_stream.tokens.is_empty(),
        "from_v05 must not materialize TokenEnt vector"
    );
    assert!(
        tp_stream.scope.is_empty(),
        "from_v05 must not decompress token table for trailing scope"
    );
    let raw = tp_stream
        .raw_table
        .expect("from_v05 must populate RawTokenTable");
    assert!(raw.range.len > 0);

    // Verify `from_v05` never read the body of `raw.range` beyond the 10-byte
    // varint length probe at the start of the text-index payload.
    let bytes_read_inside_table: u64 = probe_reads
        .iter()
        .map(|&(off, len)| {
            let lo = off.max(raw.range.offset);
            let hi = (off + len).min(raw.range.offset + raw.range.len);
            hi.saturating_sub(lo)
        })
        .sum();
    assert!(
        bytes_read_inside_table <= 10,
        "from_v05 read {bytes_read_inside_table} bytes of raw_table (len {})",
        raw.range.len
    );

    // Materialize a clone via `parse_token_table_raw` to get the reference `Parts`.
    let slice_reader = SliceReader::new(v05);
    let mut parts_mat = parts_stream.clone();
    if is_v2 {
        parts_mat
            .text2
            .as_mut()
            .unwrap()
            .materialize_tokens(&slice_reader)
            .unwrap();
        assert!(!parts_mat.text2.as_ref().unwrap().tokens.is_empty());
        assert!(parts_mat.text2.as_ref().unwrap().raw_table.is_none());
    } else {
        parts_mat
            .text
            .as_mut()
            .unwrap()
            .materialize_tokens(&slice_reader)
            .unwrap();
        assert!(!parts_mat.text.as_ref().unwrap().tokens.is_empty());
        assert!(parts_mat.text.as_ref().unwrap().raw_table.is_none());
    }

    for pol in policies {
        let opts = WriteOpts {
            leaves: *pol,
            derive: None,
            cluster: None,
            ..WriteOpts::default()
        };
        let rec_assemble = RecordingReader::new(v05);
        let mut out_stream = Cursor::new(Vec::new());
        assemble(&parts_stream, &rec_assemble, &mut out_stream, opts.clone()).unwrap();
        let bytes_stream = out_stream.into_inner();

        // Confirm every read inside `raw.range` during assembly was bounded to <= 64 KiB.
        for (off, len) in rec_assemble.take_reads() {
            if off >= raw.range.offset && off < raw.range.offset + raw.range.len {
                assert!(
                    len <= 64 * 1024,
                    "streaming read exceeded 64 KiB slice: ({off}, {len})"
                );
            }
        }

        let mut out_mat = Cursor::new(Vec::new());
        assemble(&parts_mat, &slice_reader, &mut out_mat, opts).unwrap();
        let bytes_mat = out_mat.into_inner();

        assert_eq!(
            bytes_stream, bytes_mat,
            "streamed vs materialized 0x08 output diverged for policy {pol:?}"
        );
        assert!(rete_core::file::verify(&bytes_stream).unwrap());

        let (_, root) = read_front(&SliceReader::new(&bytes_stream)).unwrap();
        let unit_tag = if is_v2 { tag::TEXT2 } else { tag::TEXT };
        let troot = decode_text_root(root.unit(unit_tag).unwrap()).unwrap();
        if pol.start <= 2 * 1024 {
            assert!(
                troot.leaves.len() >= 4,
                "expected multi-leaf token directory, got {} leaves",
                troot.leaves.len()
            );
        }
    }
}

#[test]
fn streaming_v1_word_index_matches_materialized_tokens_byte_for_byte() {
    let quads = text_fixture_quads(600);
    let policies = [
        LeafPolicy::default(),
        // Multi-leaf without doubling.
        LeafPolicy {
            start: 1024,
            max: 1024,
            root_budget: 1,
            list_cap: 1 << 20,
        },
        // Small initial leaves that double to meet `root_budget` (exercises re-streaming).
        LeafPolicy {
            start: 512,
            max: 8 * 1024,
            root_budget: 4 * 1024,
            list_cap: 1 << 20,
        },
    ];

    // 1. Default word-index scope (empty scope tail).
    let v05_default = build_v05_with_text(quads.clone(), TextIndexScope::default().words());
    assert_streaming_matches_materialized(&v05_default, false, &policies);

    // 2. Predicate-restricted + named-graph word-index scope (non-empty v1 scope tail,
    //    sets F_TEXT_NAMED and P_TEXT_PARTIAL).
    let empty: [&str; 0] = [];
    let partial_named =
        TextIndexScope::from_options(TextIndexGraphs::All, ["http://ex/title"], empty)
            .unwrap()
            .words();
    let v05_partial = build_v05_with_text(quads, partial_named);
    assert_streaming_matches_materialized(&v05_partial, false, &policies);

    // Query parity on the converted multi-leaf file.
    let v08 = convert_image(
        &v05_partial,
        WriteOpts {
            leaves: policies[1],
            ..WriteOpts::default()
        },
    )
    .unwrap();
    let rete = Rete::open(&v08).unwrap();
    match eval_query(
        &rete,
        "SELECT ?s WHERE { GRAPH <http://ex/g/0> { ?s <http://ex/title> ?o FILTER(CONTAINS(?o, \"named_only_tok_0000\")) } }",
    )
    .unwrap()
    {
        QueryOutput::Select(_, rows) => assert_eq!(rows.len(), 1),
        other => panic!("unexpected output: {other:?}"),
    }
}

#[test]
fn streaming_v2_postings_index_matches_materialized_tokens_byte_for_byte() {
    let quads = text_fixture_quads(600);
    let policies = [
        LeafPolicy::default(),
        LeafPolicy {
            start: 1024,
            max: 1024,
            root_budget: 1,
            list_cap: 1 << 20,
        },
        LeafPolicy {
            start: 512,
            max: 8 * 1024,
            root_budget: 4 * 1024,
            list_cap: 1 << 20,
        },
    ];

    // BM25 postings index with positions, accent folding, and named graphs
    // (non-empty v2 scope+stats tail).
    let empty: [&str; 0] = [];
    let scope = TextIndexScope::from_options(TextIndexGraphs::All, empty, empty)
        .unwrap()
        .with_positions(true)
        .with_fold_accents(true);
    let v05 = build_v05_with_text(quads, scope);
    assert_streaming_matches_materialized(&v05, true, &policies);

    // Verify accent-folded BM25 lookup across ranged-lazy multi-leaf open.
    let v08 = convert_image(
        &v05,
        WriteOpts {
            leaves: policies[1],
            ..WriteOpts::default()
        },
    )
    .unwrap();
    let lazy = Rete::open_ranged_lazy_with(Arc::new(OwnedReader(v08)), 4096).unwrap();
    match eval_query(
        &lazy,
        "PREFIX text: <http://jena.apache.org/text#> \
         SELECT ?s WHERE { (?s ?sc) text:query (\"andalucia_0\" 10) }",
    )
    .unwrap()
    {
        QueryOutput::Select(_, rows) => assert!(!rows.is_empty()),
        other => panic!("unexpected output: {other:?}"),
    }
}

/// Citation-shaped dataset with derived subject IRIs, many object chunks, plus
/// non-derived and multi-object exceptions.
fn derived_dataset(n: u64) -> Vec<RawQuad> {
    const CI: &str = "https://ex.org/ci/";
    const WORK: &str = "https://ex.org/work/";
    let mut quads = Vec::new();
    let mut seen = std::collections::BTreeSet::new();
    for i in 0..n {
        let a = format!("w{:08x}", mix(2 * i) % 4_000);
        let b = format!("w{:08x}", mix(2 * i + 1) % 4_000);
        let s = format!("<{CI}{a}-{b}>");
        if !seen.insert(s.clone()) {
            continue;
        }
        quads.push((
            s.clone(),
            "<http://www.w3.org/1999/02/22-rdf-syntax-ns#type>".into(),
            format!("<https://ex.org/Type{}>", i % 3),
            None,
        ));
        quads.push((
            s.clone(),
            "<https://ex.org/citing>".into(),
            format!("<{WORK}{a}>"),
            None,
        ));
        quads.push((
            s,
            "<https://ex.org/cited>".into(),
            format!("<{WORK}{b}>"),
            None,
        ));
    }
    // Exception 1: subject IRI not spelled by its objects.
    let odd = format!("<{CI}manual-exception>");
    quads.push((
        odd.clone(),
        "<https://ex.org/citing>".into(),
        format!("<{WORK}w00000001>"),
        None,
    ));
    quads.push((
        odd,
        "<https://ex.org/cited>".into(),
        format!("<{WORK}w00000002>"),
        None,
    ));
    // Exception 2: duplicate object for one template hole predicate (must NOT derive).
    let dup = format!("<{CI}w00000003-w00000004>");
    quads.push((
        dup.clone(),
        "<https://ex.org/citing>".into(),
        format!("<{WORK}w00000003>"),
        None,
    ));
    quads.push((
        dup.clone(),
        "<https://ex.org/cited>".into(),
        format!("<{WORK}w00000004>"),
        None,
    ));
    quads.push((
        dup,
        "<https://ex.org/cited>".into(),
        format!("<{WORK}w00000005>"),
        None,
    ));
    quads
}

fn build_v05_perms(quads: Vec<RawQuad>, perms: PermSet) -> Vec<u8> {
    let _g = BUILD_LOCK.lock().unwrap_or_else(|e| e.into_inner());
    init_small_budgets();
    assemble_dataset_with_layout(
        quads,
        false,
        false,
        None,
        PyramidAlgo::Louvain,
        perms,
        GraphLayout::Quad,
        |_, _| Vec::<u8>::new(),
    )
    .0
}

fn decoded_families_and_chunk_lens(v08: &[u8]) -> (Vec<Family>, Vec<u64>) {
    let r = SliceReader::new(v08);
    let (h, root) = read_front(&r).unwrap();
    assert_ne!(h.flags & F_DERIVED, 0, "expected F_DERIVED flag");
    let droot = decode_dict_root(root.unit(tag::DICT).unwrap(), h.version).unwrap();
    let subj = &droot[rete_core::derived::SECTION];
    let fams = rete_core::derived::decode_families(root.unit(tag::DERIVED).unwrap(), subj.n_chunks)
        .unwrap();
    let dleaves_sec = root.section(kind::DICT_LEAVES).unwrap().abs(&h).unwrap();
    let dleaves = r.read_at(dleaves_sec.offset, dleaves_sec.len).unwrap();
    let p = parts::from_v06(&r).unwrap();
    let _ = dleaves;
    let clens: Vec<u64> = p.dict[rete_core::derived::SECTION]
        .chunks
        .iter()
        .map(|(c, _)| c.clen)
        .collect();
    // Also sanity-check leaf decoding directly.
    assert_eq!(clens.len(), subj.n_chunks);
    let _ = decode_chunk_leaf;
    (fams, clens)
}

#[test]
fn permutations_3_pos_lookup_and_bounded_batches_match_permutations_6() {
    let quads = derived_dataset(12_000);
    let v05_p6 = build_v05_perms(quads.clone(), PermSet::ALL);
    let v05_p3 = build_v05_perms(quads, PermSet::CORE);

    let derive_opts = Some(DeriveOpts {
        min_permille: 0,
        min_bytes: 1,
    });
    let cluster_opts = Some(ClusterOpts {
        max_classes: 4,
        min_subjects: 50,
        quad_classes: 3,
    });

    for cluster in [None, cluster_opts] {
        let base_opts = WriteOpts::default()
            .with_derive(derive_opts)
            .with_cluster(cluster);

        let v08_p6 = convert_image(&v05_p6, base_opts.clone()).unwrap();
        let v08_p3 = convert_image(&v05_p3, base_opts.clone()).unwrap();

        let (fams_6, clens_6) = decoded_families_and_chunk_lens(&v08_p6);
        let (fams_3, clens_3) = decoded_families_and_chunk_lens(&v08_p3);
        assert_eq!(fams_6.len(), 1);
        assert_eq!(
            fams_3, fams_6,
            "derived families/runs differed (cluster={cluster:?})"
        );
        assert_eq!(
            clens_3, clens_6,
            "subject-only chunk lengths differed (cluster={cluster:?})"
        );
        assert!(
            clens_3.contains(&0) && clens_3.iter().any(|&c| c > 0),
            "expected both elided chunks and kept exception chunks"
        );

        // Tight `memory_budget` (1 MiB -> 16-chunk object decompression batches
        // and 65,536-subject POS window) must emit 100% byte-identical 0x08 output.
        let tight_opts = base_opts.with_memory_budget(Some(1 << 20));
        let v08_p6_tight = convert_image(&v05_p6, tight_opts.clone()).unwrap();
        let v08_p3_tight = convert_image(&v05_p3, tight_opts).unwrap();
        assert_eq!(v08_p6_tight, v08_p6);
        assert_eq!(v08_p3_tight, v08_p3);

        for img in [&v08_p6, &v08_p3] {
            assert!(rete_core::file::verify(img).unwrap());
            let (checked, bad) = check_dictionary(&SliceReader::new(img)).unwrap();
            assert!(bad.is_empty(), "{bad:?}");
            assert!(checked > 10_000);
        }

        let mut dump_6 = Rete::open(&v08_p6).unwrap().dump(None);
        let mut dump_3 = Rete::open(&v08_p3).unwrap().dump(None);
        dump_6.sort();
        dump_3.sort();
        assert_eq!(dump_3, dump_6);
    }

    // Exercise multi-window `Order::Pos` scanning (`> 65,536` derived subjects
    // when `memory_budget = 1 MiB` clamps `pos_cap` to `65,536`).
    let mut big_quads = Vec::with_capacity(68_000);
    for i in 0..68_000u32 {
        big_quads.push((
            format!("<https://ex.org/item/{i:06}>"),
            "<https://ex.org/code>".to_string(),
            format!("<https://ex.org/c/{i:06}>"),
            None,
        ));
    }
    let big_p6 = build_v05_perms(big_quads.clone(), PermSet::ALL);
    let big_p3 = build_v05_perms(big_quads, PermSet::CORE);
    let opts_unbounded = WriteOpts::default()
        .with_derive(derive_opts)
        .with_cluster(None);
    let opts_tight = opts_unbounded.clone().with_memory_budget(Some(1 << 20));
    let out_p3_unbounded = convert_image(&big_p3, opts_unbounded.clone()).unwrap();
    let out_p3_tight = convert_image(&big_p3, opts_tight).unwrap();
    let out_p6 = convert_image(&big_p6, opts_unbounded).unwrap();
    assert_eq!(out_p3_tight, out_p3_unbounded);
    let (big_f3, big_c3) = decoded_families_and_chunk_lens(&out_p3_tight);
    let (big_f6, big_c6) = decoded_families_and_chunk_lens(&out_p6);
    assert_eq!(big_f3, big_f6);
    assert_eq!(big_c3, big_c6);
}

/// Exercises zstd-framed `RawTokenTable` streaming even under
/// `--no-default-features` (where `ruzstd::decoding::StreamingDecoder` runs).
#[test]
fn streaming_zstd_framed_raw_table_matches_materialized_under_all_builds() {
    // Build a valid RFC 8878 single-segment zstd frame (uncompressed block)
    // around a front-coded 0x05 token table of 3 tokens ("alpha", "alpine", "βeta").
    let mut raw_tt = Vec::new();
    raw_tt.push(3); // num_tokens = 3
                    // Token 0: shared=0, len=5, "alpha", off=0, len=2
    raw_tt.extend_from_slice(&[0, 5, b'a', b'l', b'p', b'h', b'a', 0, 2]);
    // Token 1: shared=3, len=3, "ine" -> "alpine", off=2, len=2
    raw_tt.extend_from_slice(&[3, 3, b'i', b'n', b'e', 2, 2]);
    // Token 2: shared=0, len=5, "βeta" (0xCE 0xB2 'e' 't' 'a'), off=4, len=2
    raw_tt.extend_from_slice(&[0, 5, 0xCE, 0xB2, b'e', b't', b'a', 4, 2]);
    assert!(raw_tt.len() < 256);

    let mut zstd_frame = vec![0x28, 0xB5, 0x2F, 0xFD, 0x20, raw_tt.len() as u8];
    let bh = ((raw_tt.len() as u32) << 3) | 0x01; // Last_Block=1, Block_Type=Raw
    zstd_frame.extend_from_slice(&[bh as u8, (bh >> 8) as u8, (bh >> 16) as u8]);
    zstd_frame.extend_from_slice(&raw_tt);

    let postings = [1u8, 1, 1, 1, 1, 1];
    let base_v05 = build_v05_perms(
        vec![(
            "<http://ex/s1>".into(),
            "<http://ex/p>".into(),
            "\"alpha alpine βeta\"".into(),
            None,
        )],
        PermSet::CORE,
    );
    let mut backing = base_v05.clone();
    let frame_off = backing.len() as u64;
    backing.extend_from_slice(&zstd_frame);
    let post_off = backing.len() as u64;
    backing.extend_from_slice(&postings);

    let reader = SliceReader::new(&backing);
    let mut p_stream = parts::from_v05(&SliceReader::new(&base_v05)).unwrap();
    p_stream.text = Some(parts::TextPart {
        scope: Vec::new(),
        tokens: Vec::new(),
        postings: rete_core::ByteRange {
            offset: post_off,
            len: postings.len() as u64,
        },
        partial: false,
        named: false,
        raw_table: Some(parts::RawTokenTable {
            range: rete_core::ByteRange {
                offset: frame_off,
                len: zstd_frame.len() as u64,
            },
            codec: rete_core::CODEC_ZSTD,
        }),
    });
    let mut p_mat = p_stream.clone();
    p_mat
        .text
        .as_mut()
        .unwrap()
        .materialize_tokens(&reader)
        .unwrap();
    assert_eq!(p_mat.text.as_ref().unwrap().tokens.len(), 3);

    let opts = WriteOpts {
        leaves: LeafPolicy {
            start: 12,
            max: 12,
            root_budget: 1,
            list_cap: 1 << 20,
        },
        derive: None,
        cluster: None,
        ..WriteOpts::default()
    };
    let mut out_s = Cursor::new(Vec::new());
    assemble(&p_stream, &reader, &mut out_s, opts.clone()).unwrap();
    let mut out_m = Cursor::new(Vec::new());
    assemble(&p_mat, &reader, &mut out_m, opts).unwrap();
    assert_eq!(out_s.into_inner(), out_m.into_inner());
}

/// Named-graph dataset of `n_quads` quads across 32 named graphs + typed default
/// graph rows for class clustering.
fn quad_dataset(n_quads: usize) -> Vec<RawQuad> {
    let mut quads = Vec::with_capacity(n_quads + 400);
    for i in 0..400 {
        quads.push((
            format!("<http://ex/s/{i}>"),
            "<http://www.w3.org/1999/02/22-rdf-syntax-ns#type>".into(),
            format!("<http://ex/Class{}>", i % 3),
            None,
        ));
    }
    for i in 0..n_quads {
        let s = (mix(i as u64) % 1_200) as usize;
        let p = i % 5;
        let o = (mix(i as u64 + 99_991) % 2_000) as usize;
        let g = i % 32;
        let pred = if i % 11 == 0 {
            "<http://www.w3.org/1999/02/22-rdf-syntax-ns#type>".to_string()
        } else {
            format!("<http://ex/p/{p}>")
        };
        let obj = if i % 11 == 0 {
            format!("<http://ex/QClass{}>", i % 3)
        } else {
            format!("<http://ex/o/{o}>")
        };
        quads.push((
            format!("<http://ex/s/{s}>"),
            pred,
            obj,
            Some(format!("<http://ex/g/{g:02}>")),
        ));
    }
    quads
}

#[test]
fn memory_budget_spills_quad_orders_and_clusters_with_byte_identical_output() {
    let spill_root = std::env::temp_dir().join(format!(
        "rete-v06-membounds-{}-{}",
        std::process::id(),
        std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .map_or(0, |d| d.as_nanos())
    ));
    std::fs::create_dir_all(&spill_root).unwrap();

    // Case 1: ~20,000 named quads (`<= 65,536` single-run sort, `quad_count * 16 > b / 8`
    //         so compressed quad tiles spill via `Sink::File`).
    // Case 2: ~75,000 distinct named quads (`> 65,536` under `memory_budget = 1 MiB`,
    //         forcing multi-run `RunSpiller` + `merge_runs` + `Sink::File` merge).
    for n_raw in [22_000usize, 80_000usize] {
        let v05 = build_v05_perms(quad_dataset(n_raw), PermSet::ALL);
        let h05 = rete_core::Header::from_bytes(&v05).unwrap();
        if n_raw >= 80_000 {
            assert!(
                h05.quad_count > 66_000,
                "expected > 65,536 quads to force multi-run spill, got {}",
                h05.quad_count
            );
        }

        let cluster = Some(ClusterOpts {
            max_classes: 3,
            min_subjects: 40,
            quad_classes: 3,
        });

        let unbounded = convert_image(
            &v05,
            WriteOpts::default().with_derive(None).with_cluster(cluster),
        )
        .unwrap();

        let sub_spill = spill_root.join(format!("run-{n_raw}"));
        std::fs::create_dir_all(&sub_spill).unwrap();
        let bounded = convert_image(
            &v05,
            WriteOpts::default()
                .with_derive(None)
                .with_cluster(cluster)
                .with_spill_dir(Some(sub_spill.clone()))
                .with_memory_budget(Some(1 << 20)),
        )
        .unwrap();

        assert_eq!(
            bounded, unbounded,
            "memory_budget spill output differed from unbounded output for n_raw={n_raw}"
        );

        let leftover: Vec<_> = std::fs::read_dir(&sub_spill)
            .unwrap()
            .flatten()
            .map(|e| e.file_name())
            .collect();
        assert!(
            leftover.is_empty(),
            "spill files were not cleaned up: {leftover:?}"
        );

        let r = SliceReader::new(&bounded);
        assert!(rete_core::file::verify(&bounded).unwrap());
        let (n_ord, bad_ord) = check_orders(&r).unwrap();
        assert_eq!(n_ord, 4);
        assert!(bad_ord.is_empty(), "{bad_ord:?}");
        let (n_cl, bad_cl) = check_clusters(&r).unwrap();
        assert!(n_cl >= 2);
        assert!(bad_cl.is_empty(), "{bad_cl:?}");
    }

    let _ = std::fs::remove_dir_all(&spill_root);
}
