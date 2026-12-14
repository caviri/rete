//! Integration test suite for format `0x09` shape-columnar subject storage,
//! `mode::BITPACK` Frame-of-Reference encoding, `2`-perm (`POS + OSP`) and
//! `3`-perm (`SPO + POS + OSP`) index deduplication, memory-bounded external
//! builds (`--memory-budget-mb 64`), and SPARQL BGP star-join execution.

use std::collections::BTreeSet;
use std::path::PathBuf;
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, Mutex};

use rete_core::build_record::finish_in_ram_with;
use rete_core::card::derive_card_streaming;
use rete_core::derived::DeriveOpts;
use rete_core::extbuild::{build_external, ExternalBuildOptions};
use rete_core::file::{verify_ranged_v06, CODEC_NONE};
use rete_core::ingest::{
    assemble_dataset_opts, AssembleOptions, GraphLayout, QuotedTripleSurface, RawQuad,
};
use rete_core::overlay::Delta;
use rete_core::query::{eval_query_with, QueryLimits};
use rete_core::v06::open::read_front;
use rete_core::v06::shape::{
    decode_col, encode_bitpack, encode_bitpack_with_width, encode_col, mode,
};
use rete_core::v06::write::WriteOpts;
use rete_core::v06::{
    check_dictionary, check_orders, check_shapes, decode_index_root, kind, tag, Header06,
    F_DERIVED, F_FEATURES, P_SHAPES, VERSION, VERSION_09,
};
use rete_core::write_opts::{
    set_shapes, set_write_options, write_options, ShapeOpts, WriteOptions,
};
use rete_core::{
    eval_query, verify, Header, IndexPermutation, PermSet, PyramidAlgo, PyramidLayout, QueryOpts,
    QueryOutput, RangeReader, Rete, SliceReader,
};

/// Serialize builds that touch process-wide `write_opts` globals.
static BUILD_LOCK: Mutex<()> = Mutex::new(());
static SCRATCH_SEQ: AtomicU64 = AtomicU64::new(0);

struct ScratchDir(PathBuf);

impl ScratchDir {
    fn new() -> Self {
        let id = SCRATCH_SEQ.fetch_add(1, Ordering::Relaxed);
        let p = std::env::temp_dir().join(format!("rete-shape09-test-{}-{id}", std::process::id()));
        let _ = std::fs::remove_dir_all(&p);
        std::fs::create_dir_all(&p).unwrap();
        ScratchDir(p)
    }
}

impl Drop for ScratchDir {
    fn drop(&mut self) {
        let _ = std::fs::remove_dir_all(&self.0);
    }
}

struct OwnedBytes {
    data: Vec<u8>,
    reads: AtomicU64,
}

impl RangeReader for OwnedBytes {
    fn len(&self) -> u64 {
        self.data.len() as u64
    }

    fn read_at(&self, offset: u64, len: u64) -> std::io::Result<Vec<u8>> {
        self.reads.fetch_add(1, Ordering::Relaxed);
        let start = usize::try_from(offset).unwrap_or(usize::MAX);
        let end = start.saturating_add(usize::try_from(len).unwrap_or(usize::MAX));
        self.data
            .get(start..end)
            .map(<[u8]>::to_vec)
            .ok_or_else(|| std::io::Error::new(std::io::ErrorKind::UnexpectedEof, "oob"))
    }

    fn concurrency(&self) -> usize {
        4
    }
}

fn open_lazy(bytes: &[u8]) -> Rete {
    let r = Arc::new(OwnedBytes {
        data: bytes.to_vec(),
        reads: AtomicU64::new(0),
    });
    Rete::open_ranged_lazy_with(r, 4096).unwrap()
}

const RDF_TYPE: &str = "<http://www.w3.org/1999/02/22-rdf-syntax-ns#type>";

fn iri(local: &str) -> String {
    format!("<http://ex/{local}>")
}

/// Rich multi-shape dataset with functional predicates, multi-valued predicates,
/// shared-variable coincidences, self-loops, blank nodes, quoted triples, and
/// named graphs.
fn rich_dataset(n: u32) -> Vec<RawQuad> {
    let mut quads = Vec::new();
    for i in 0..n {
        let s = if i % 29 == 0 {
            format!("_:b{i}")
        } else {
            iri(&format!("s/{i:05}"))
        };
        match i % 6 {
            0 | 1 => {
                quads.push((s.clone(), RDF_TYPE.into(), iri("KindA"), None));
                quads.push((s.clone(), iri("name"), format!("\"n{i}\""), None));
                quads.push((
                    s.clone(),
                    iri("val"),
                    format!("\"{}\"", 1000 + (i % 97)),
                    None,
                ));
                quads.push((
                    s.clone(),
                    iri("cites"),
                    iri(&format!("s/{:05}", (i * 7 + 3) % n)),
                    None,
                ));
                quads.push((s.clone(), iri("tag"), iri(&format!("t/{}", i % 11)), None));
                quads.push((
                    s.clone(),
                    iri("tag"),
                    iri(&format!("t/{}", (i + 4) % 11)),
                    None,
                ));
                if i % 12 == 0 {
                    quads.push((
                        s.clone(),
                        iri("tag"),
                        iri(&format!("t/{}", (i + 8) % 11)),
                        None,
                    ));
                }
            }
            2 | 3 => {
                quads.push((s.clone(), RDF_TYPE.into(), iri("KindB"), None));
                quads.push((s.clone(), iri("name"), format!("\"n{i}\""), None));
                quads.push((
                    s.clone(),
                    iri("val"),
                    format!("\"{}\"", 2000 + (i % 53)),
                    None,
                ));
                quads.push((s.clone(), iri("dept"), iri(&format!("d/{}", i % 7)), None));
            }
            4 => {
                quads.push((s.clone(), iri("name"), format!("\"n{i}\""), None));
                quads.push((
                    s.clone(),
                    iri("p_same_a"),
                    iri(&format!("v/{}", i % 13)),
                    None,
                ));
                quads.push((
                    s.clone(),
                    iri("p_same_b"),
                    iri(&format!(
                        "v/{}",
                        if i % 2 == 0 { i % 13 } else { (i + 1) % 13 }
                    )),
                    None,
                ));
            }
            _ => {
                quads.push((s.clone(), RDF_TYPE.into(), iri("KindC"), None));
                quads.push((
                    s.clone(),
                    iri("score"),
                    format!("\"{i}\"^^<http://www.w3.org/2001/XMLSchema#integer>"),
                    None,
                ));
                if i % 15 == 5 && !s.starts_with("_:") {
                    quads.push((s.clone(), iri("cites"), s.clone(), None));
                    quads.push((s, iri("name"), format!("\"self{i}\""), None));
                }
            }
        }
    }
    quads.push((
        "<< <http://ex/s/00001> <http://ex/name> \"n1\" >>".into(),
        iri("certainty"),
        "\"high\"".into(),
        None,
    ));
    quads.push((
        iri("claim/1"),
        iri("asserts"),
        "<< <http://ex/s/00002> <http://ex/name> \"n2\" >>".into(),
        None,
    ));
    for g in 0..8u32 {
        let gname = Some(iri(&format!("g/{g}")));
        for k in 0..25u32 {
            quads.push((
                iri(&format!("s/{:05}", (g * 17 + k) % n)),
                iri("inGraph"),
                format!("\"g{g}-k{k}\""),
                gname.clone(),
            ));
        }
    }
    quads
}

fn build_in_ram(
    quads: Vec<RawQuad>,
    perms: PermSet,
    shapes: Option<ShapeOpts>,
    derive: Option<DeriveOpts>,
    write_cfg: Option<WriteOptions>,
) -> Vec<u8> {
    let _g = BUILD_LOCK.lock().unwrap_or_else(|e| e.into_inner());
    let prev_w = write_options();
    if let Some(cfg) = write_cfg {
        set_write_options(cfg);
    }
    set_shapes(shapes);
    let opts = AssembleOptions {
        with_pyramid: false,
        with_text_index: false,
        text_index_scope: None,
        type_override: None,
        algo: PyramidAlgo::Louvain,
        perms,
        graph_layout: GraphLayout::Quad,
        pyramid_layout: PyramidLayout::CommunityOnly,
        label_index: false,
        schema: true,
        blobs: None,
        ..AssembleOptions::sectioned()
    };
    let (v05, _) = assemble_dataset_opts(quads, &opts, |_, _| {
        rete_core::ingest::DeferredMetadata::none()
    });
    let mut wo = WriteOpts::default().with_derive(derive);
    wo.shapes = shapes;
    let res = finish_in_ram_with(v05, None, wo).expect("in-RAM finish");
    set_shapes(None);
    set_write_options(prev_w);
    res
}

fn build_ext_64mb(
    quads: &[RawQuad],
    perms: PermSet,
    shapes: Option<ShapeOpts>,
    derive: Option<DeriveOpts>,
) -> Vec<u8> {
    let _g = BUILD_LOCK.lock().unwrap_or_else(|e| e.into_inner());
    let prev_w = write_options();
    set_shapes(shapes);
    let dir = ScratchDir::new();
    let out_path = dir.0.join("out.rete");
    build_external(
        |visit| {
            for q in quads {
                visit(q.clone())?;
            }
            Ok(())
        },
        &out_path,
        ExternalBuildOptions {
            resume: None,
            memory_budget: 64 << 20,
            tmp_dir: Some(dir.0.clone()),
            metadata: Box::new(|_| Vec::new()),
            build_info: Vec::new(),
            perms,
            label_index: false,
            schema: true,
            type_override: None,
            text_index: None,
            graphs: GraphLayout::Quad,
            input_memory: 0,
            card_from_image: None,
            derive,
            pyramid: None,
            types_pyramid: false,
            blobs: None,
            ..Default::default()
        },
    )
    .expect("external 64 MiB build");
    set_shapes(None);
    set_write_options(prev_w);
    std::fs::read(&out_path).unwrap()
}

fn canon_rows(rete: &Rete, sparql: &str, union_default: bool) -> Vec<String> {
    let out = eval_query_with(
        rete,
        sparql,
        QueryOpts {
            limits: QueryLimits::NONE,
            reason: false,
            union_default_graph: union_default,
            quoted_triple_syntax: QuotedTripleSurface::RdfStar,
        },
    )
    .unwrap_or_else(|e| panic!("SPARQL failed ({sparql}): {e}"));
    match out {
        QueryOutput::Select(_, rows) => {
            let mut norm: Vec<String> = rows.into_iter().map(|b| format!("{b:?}")).collect();
            if !sparql.contains("ORDER BY") {
                norm.sort();
            }
            norm
        }
        QueryOutput::Ask(b) => vec![b.to_string()],
        QueryOutput::Construct(mut t) => {
            t.sort();
            t.into_iter().map(|x| format!("{x:?}")).collect()
        }
        other => panic!("unexpected QueryOutput: {other:?}"),
    }
}

#[test]
fn default_0x08_build_is_byte_identical_and_untouched() {
    let quads = rich_dataset(300);
    let ram_a = build_in_ram(quads.clone(), PermSet::ALL, None, None, None);
    let ram_b = build_in_ram(quads.clone(), PermSet::ALL, None, None, None);
    let ext = build_ext_64mb(&quads, PermSet::ALL, None, None);

    assert_eq!(ram_a, ram_b, "0x08 in-RAM builds must be deterministic");
    assert_eq!(
        ram_a, ext,
        "0x08 in-RAM and external 64 MiB builds must remain 100% byte-identical"
    );
    assert_eq!(ram_a[4], VERSION);
    assert_eq!(&ram_a[ram_a.len() - 8..], b"\x08\0\0\0RETE");

    let reader = SliceReader::new(&ram_a);
    let (h, root) = read_front(&reader).unwrap();
    assert_eq!(h.version, 0x08);
    assert!(!h.has(P_SHAPES));
    assert!(root.unit(tag::SHAPES).is_none());
    assert!(root.section(kind::SHAPE_LEAVES).is_none());
    assert!(root.section(kind::SHAPE_DATA).is_none());
    assert!(verify(&ram_a).unwrap());
}

#[test]
fn reserved_0x09_constants_and_size_reduction_6_vs_3_vs_2_perms() {
    assert_eq!(VERSION_09, 0x09);
    assert_eq!(F_FEATURES, 0x80);
    assert_eq!(P_SHAPES, 1 << 12);
    assert_eq!(kind::SHAPE_LEAVES, 14);
    assert_eq!(kind::name(kind::SHAPE_LEAVES), "shape-leaves");
    assert_eq!(kind::SHAPE_DATA, 30);
    assert_eq!(kind::name(kind::SHAPE_DATA), "shape");
    assert_eq!(tag::SHAPES, 15);
    assert_eq!(PermSet::POS_OSP.bits(), 0b000110);

    let pos_tl = kind::ORDER
        .iter()
        .position(|&k| k == kind::TEXT2_LEAVES)
        .unwrap();
    let pos_sl = kind::ORDER
        .iter()
        .position(|&k| k == kind::SHAPE_LEAVES)
        .unwrap();
    let pos_lr = kind::ORDER
        .iter()
        .position(|&k| k == kind::LABEL_ROOT)
        .unwrap();
    assert!(
        pos_tl < pos_sl && pos_sl < pos_lr,
        "SHAPE_LEAVES must sit after TEXT2_LEAVES and before LABEL_ROOT"
    );
    let pos_sd = kind::ORDER
        .iter()
        .position(|&k| k == kind::SHAPE_DATA)
        .unwrap();
    let pos_ca = kind::ORDER
        .iter()
        .position(|&k| k == kind::CARD_ANNEX)
        .unwrap();
    assert!(
        pos_sd < pos_ca,
        "SHAPE_DATA must sit before CARD_ANNEX in kind::ORDER"
    );

    let w = WriteOptions {
        tile_budget: 4 * 1024,
        ..Default::default()
    };
    let quads = rich_dataset(1_800);

    let b08 = build_in_ram(quads.clone(), PermSet::ALL, None, None, Some(w));
    let b09_6 = build_in_ram(
        quads.clone(),
        PermSet::ALL,
        Some(ShapeOpts::default()),
        None,
        Some(w),
    );
    let b09_3 = build_in_ram(
        quads.clone(),
        PermSet::CORE,
        Some(ShapeOpts::default()),
        None,
        Some(w),
    );
    let b09_2 = build_in_ram(
        quads,
        PermSet::POS_OSP,
        Some(ShapeOpts::default().with_omit_spo(true)),
        None,
        Some(w),
    );

    println!(
        "sizes: 0x08(6p)={} B, 0x09(6p)={} B, 0x09(3p)={} B, 0x09(2p)={} B",
        b08.len(),
        b09_6.len(),
        b09_3.len(),
        b09_2.len()
    );
    assert!(
        b09_3.len() < b09_6.len(),
        "3-perm 0x09 ({} B) must be smaller than 6-perm 0x09 ({} B)",
        b09_3.len(),
        b09_6.len()
    );
    assert!(
        b09_2.len() < b09_3.len(),
        "2-perm 0x09 ({} B) must be smaller than 3-perm 0x09 ({} B)",
        b09_2.len(),
        b09_3.len()
    );
    assert!(
        b09_2.len() < b08.len(),
        "2-perm 0x09 ({} B) must be smaller than 6-perm 0x08 ({} B)",
        b09_2.len(),
        b08.len()
    );

    for (label, bytes, expected_perms) in [
        ("0x09-6p", &b09_6, PermSet::ALL),
        ("0x09-3p", &b09_3, PermSet::CORE),
        ("0x09-2p", &b09_2, PermSet::POS_OSP),
    ] {
        assert_eq!(bytes[4], VERSION_09, "{label}");
        assert_eq!(&bytes[bytes.len() - 8..], b"\x09\0\0\0RETE", "{label}");
        let reader = SliceReader::new(bytes);
        let (h, root) = read_front(&reader).unwrap();
        assert_eq!(h.version, VERSION_09, "{label}");
        assert!(h.has(P_SHAPES), "{label}");
        assert_eq!(h.perms(), expected_perms, "{label}");
        assert!(root.unit(tag::SHAPES).is_some(), "{label}");
        assert!(root.section(kind::SHAPE_LEAVES).is_some(), "{label}");
        assert!(root.section(kind::SHAPE_DATA).is_some(), "{label}");

        let idx_orders = decode_index_root(root.unit(tag::INDEX).unwrap()).unwrap();
        let stored_sis: Vec<usize> = idx_orders.iter().map(|o| o.si).collect();
        if expected_perms == PermSet::POS_OSP {
            assert_eq!(
                stored_sis,
                vec![
                    IndexPermutation::Pos.section_index(),
                    IndexPermutation::Osp.section_index()
                ],
                "2-perm 0x09 must store ONLY POS and OSP in INDEX_DATA"
            );
        }

        assert!(
            verify(bytes).unwrap(),
            "{label}: content hash verify failed"
        );
        let head = reader.read_at(0, 128).unwrap();
        assert!(
            verify_ranged_v06(&reader, &head, None).unwrap().is_empty(),
            "{label}: section digest check failed"
        );
        let (subjects, shape_bad) = check_shapes(&reader).unwrap();
        assert!(
            shape_bad.is_empty(),
            "{label}: check_shapes reported problems: {shape_bad:?}"
        );
        assert!(subjects > 0, "{label}");
        let (_, quad_bad) = check_orders(&reader).unwrap();
        assert!(quad_bad.is_empty(), "{label}: {quad_bad:?}");
        let (_, dict_bad) = check_dictionary(&reader).unwrap();
        assert!(dict_bad.is_empty(), "{label}: {dict_bad:?}");
    }
}

#[test]
fn in_ram_and_external_memory_budget_64mb_produce_identical_0x09_files() {
    let quads = rich_dataset(600);
    for (label, perms, so) in [
        ("6-perm", PermSet::ALL, ShapeOpts::default()),
        ("3-perm", PermSet::CORE, ShapeOpts::default()),
        (
            "2-perm",
            PermSet::POS_OSP,
            ShapeOpts::default().with_omit_spo(true),
        ),
    ] {
        let ram = build_in_ram(quads.clone(), perms, Some(so), None, None);
        let ext = build_ext_64mb(&quads, perms, Some(so), None);
        assert_eq!(
            ram, ext,
            "in-RAM and --memory-budget-mb 64 builds differed for 0x09 {label}"
        );
    }
}

#[test]
fn sparql_export_and_api_parity_across_0x08_and_0x09_6_3_2_perms() {
    let w = WriteOptions {
        tile_budget: 2 * 1024,
        ..Default::default()
    };
    let mut quads = rich_dataset(450);
    // Add an oversize subject so escape tiles (spanning multiple escape tiles
    // under small `tile_target`) are also exercised across 6, 3, and 2 perms!
    for j in 0..90u32 {
        quads.push((
            iri("s/oversize"),
            iri("name"),
            format!("\"over_name_{j}\""),
            None,
        ));
        quads.push((
            iri("s/oversize"),
            iri("tag"),
            iri(&format!("t/{}", j % 11)),
            None,
        ));
        quads.push((
            iri("s/oversize"),
            iri("cites"),
            iri(&format!("s/{:05}", j % 50)),
            None,
        ));
    }

    let shape_cfg = ShapeOpts {
        tile_budget: 512,
        ..ShapeOpts::default()
    };

    let b08 = build_in_ram(quads.clone(), PermSet::ALL, None, None, Some(w));
    let b09_6 = build_in_ram(quads.clone(), PermSet::ALL, Some(shape_cfg), None, Some(w));
    let b09_3 = build_in_ram(quads.clone(), PermSet::CORE, Some(shape_cfg), None, Some(w));
    let b09_2 = build_in_ram(
        quads,
        PermSet::POS_OSP,
        Some(shape_cfg.with_omit_spo(true)),
        None,
        Some(w),
    );

    let ref_rete = Rete::open(&b08).unwrap();
    let mut want_default_dump = ref_rete.dump(None);
    want_default_dump.sort();
    let want_g0_dump = {
        let mut v = ref_rete.dump(Some("<http://ex/g/0>"));
        v.sort();
        v
    };
    let want_schema = rete_core::schema_profile(&ref_rete);
    let (want_card, _) = derive_card_streaming(&ref_rete, Default::default(), &mut |_| ()).unwrap();

    let queries = [
        // Bound subject (s, ?, ?)
        "SELECT ?p ?o WHERE { <http://ex/s/00001> ?p ?o }",
        "SELECT ?p ?o WHERE { <http://ex/s/oversize> ?p ?o }",
        "SELECT ?p ?o WHERE { <http://ex/s/absent_99999> ?p ?o }",
        // Bound subject + predicate (s, p, ?)
        "SELECT ?o WHERE { <http://ex/s/00012> <http://ex/tag> ?o }",
        "SELECT ?o WHERE { <http://ex/s/oversize> <http://ex/tag> ?o }",
        // Bound subject + object (s, ?, o) and exact triple (s, p, o)
        "SELECT ?p WHERE { <http://ex/s/00001> ?p \"n1\" }",
        "ASK { <http://ex/s/00001> <http://ex/name> \"n1\" }",
        "ASK { <http://ex/s/00001> <http://ex/name> \"wrong\" }",
        // Full default-graph scan (?s, ?p, ?o)
        "SELECT (COUNT(*) AS ?c) WHERE { ?s ?p ?o }",
        "SELECT ?s ?p ?o WHERE { ?s ?p ?o }",
        // Multi-predicate subject star joins (2-way, 3-way, multi-valued, escaped)
        "SELECT ?s ?n ?v WHERE { ?s <http://ex/name> ?n ; <http://ex/val> ?v }",
        "SELECT ?s ?n ?t ?c WHERE { ?s <http://ex/name> ?n ; <http://ex/tag> ?t ; <http://ex/cites> ?c }",
        // Subject star with constant-object filter
        "SELECT ?s ?n ?v WHERE { ?s <http://ex/name> ?n ; <http://ex/val> ?v ; <http://www.w3.org/1999/02/22-rdf-syntax-ns#type> <http://ex/KindA> }",
        // Subject star with pinpoint constant-object seed
        "SELECT ?s ?v WHERE { ?s <http://ex/name> \"n1\" ; <http://ex/val> ?v }",
        // Subject star with shared variable across arms
        "SELECT ?s ?x WHERE { ?s <http://ex/p_same_a> ?x ; <http://ex/p_same_b> ?x }",
        // Subject star with duplicate predicate
        "SELECT ?s ?a ?b WHERE { ?s <http://ex/tag> ?a ; <http://ex/tag> ?b FILTER(STR(?a) < STR(?b)) }",
        // Subject star with self-loop
        "SELECT ?s ?n WHERE { ?s <http://ex/cites> ?s ; <http://ex/name> ?n }",
        // Subject star + downstream join hop
        "SELECT ?s ?peer ?pn WHERE { ?s <http://ex/name> ?n ; <http://ex/cites> ?peer . ?peer <http://ex/name> ?pn }",
        // Quoted triples
        "SELECT ?c WHERE { << <http://ex/s/00001> <http://ex/name> \"n1\" >> <http://ex/certainty> ?c }",
        // Named graphs
        "SELECT ?g ?s ?v WHERE { GRAPH ?g { ?s <http://ex/inGraph> ?v } }",
        "SELECT ?v WHERE { GRAPH <http://ex/g/2> { <http://ex/s/00034> <http://ex/inGraph> ?v } }",
    ];

    for (label, bytes) in [
        ("0x09-6p", &b09_6),
        ("0x09-3p", &b09_3),
        ("0x09-2p", &b09_2),
    ] {
        let (_, shape_problems) = check_shapes(&SliceReader::new(bytes.as_slice())).unwrap();
        assert!(shape_problems.is_empty(), "{label}: {shape_problems:?}");

        let resident = Rete::open(bytes).unwrap();
        let lazy = open_lazy(bytes);
        assert!(resident.shape_order().unwrap().unwrap().root().esc_subjects >= 1);

        for (mode_name, rete) in [("resident", &resident), ("lazy", &lazy)] {
            // 1. Export / dump / dump_each / dump_batch / query_batch parity:
            let mut got_dump = rete.dump(None);
            got_dump.sort();
            assert_eq!(
                got_dump, want_default_dump,
                "{label} ({mode_name}) dump(None)"
            );

            let mut got_each = Vec::new();
            rete.dump_each(None, |s, p, o| {
                got_each.push((s.to_string(), p.to_string(), o.to_string()));
            });
            got_each.sort();
            assert_eq!(
                got_each, want_default_dump,
                "{label} ({mode_name}) dump_each"
            );

            let mut batched = Vec::new();
            let mut cur = 0u32;
            loop {
                let (part, next, done) = rete.dump_batch(None, cur, 13);
                batched.extend(part);
                if done {
                    break;
                }
                assert!(next > cur);
                cur = next;
            }
            batched.sort();
            assert_eq!(
                batched, want_default_dump,
                "{label} ({mode_name}) dump_batch"
            );

            let mut qbatched = Vec::new();
            let mut qcur = 0u64;
            loop {
                let (part, next, done) = rete.query_batch(None, None, None, None, qcur, 19);
                qbatched.extend(part);
                if done {
                    break;
                }
                qcur = next;
            }
            qbatched.sort();
            assert_eq!(
                qbatched, want_default_dump,
                "{label} ({mode_name}) query_batch"
            );

            let mut got_g0 = rete.dump(Some("<http://ex/g/0>"));
            got_g0.sort();
            assert_eq!(
                got_g0, want_g0_dump,
                "{label} ({mode_name}) named graph dump"
            );

            // 2. Card derivation (`for_each_in_order(Spo, ...)`) & schema_profile:
            let got_schema = rete_core::schema_profile(rete);
            assert_eq!(
                got_schema, want_schema,
                "{label} ({mode_name}) schema_profile"
            );
            let (got_card, _) =
                derive_card_streaming(rete, Default::default(), &mut |_| ()).unwrap();
            assert_eq!(got_card.triple_count, want_card.triple_count, "{label}");
            assert_eq!(got_card.predicates, want_card.predicates, "{label}");
            assert_eq!(got_card.classes, want_card.classes, "{label}");

            // 3. 100% identical SPARQL results (default graph + union default graph):
            for q in queries {
                let want = canon_rows(&ref_rete, q, false);
                let got = canon_rows(rete, q, false);
                assert_eq!(got, want, "{label} ({mode_name}) mismatch on query: {q}");
            }
            let union_q = "SELECT (COUNT(*) AS ?c) WHERE { ?s ?p ?o }";
            assert_eq!(
                canon_rows(rete, union_q, true),
                canon_rows(&ref_rete, union_q, true),
                "{label} ({mode_name}) union-default-graph"
            );

            // 4. Streaming LIMIT over a multi-predicate star:
            let full_star: BTreeSet<String> = canon_rows(
                &ref_rete,
                "SELECT ?s ?n ?v WHERE { ?s <http://ex/name> ?n ; <http://ex/val> ?v }",
                false,
            )
            .into_iter()
            .collect();
            let lim_rows = canon_rows(
                rete,
                "SELECT ?s ?n ?v WHERE { ?s <http://ex/name> ?n ; <http://ex/val> ?v } LIMIT 10",
                false,
            );
            assert_eq!(lim_rows.len(), 10, "{label} ({mode_name}) LIMIT 10");
            for r in &lim_rows {
                assert!(
                    full_star.contains(r),
                    "{label} ({mode_name}) LIMIT row not in full star answer: {r}"
                );
            }
            assert!(
                !rete.index_incomplete(),
                "{label} ({mode_name}) reported incomplete index reads"
            );
        }
    }

    // 5. Delta overlay (`with_delta`) over 2-perm `0x09` vs `0x08`:
    let mut delta = Delta::new();
    delta.remove((
        "<http://ex/s/00001>".into(),
        "<http://ex/name>".into(),
        "\"n1\"".into(),
        None,
    ));
    delta.add((
        "<http://ex/s/00001>".into(),
        "<http://ex/name>".into(),
        "\"n1_edited\"".into(),
        None,
    ));
    delta.add((
        "<http://ex/s/brand_new>".into(),
        "<http://ex/name>".into(),
        "\"fresh\"".into(),
        None,
    ));
    delta.add((
        "<http://ex/s/brand_new>".into(),
        "<http://ex/val>".into(),
        "\"9999\"".into(),
        None,
    ));
    let d08 = Rete::open(&b08).unwrap().with_delta(&delta).unwrap();
    let d09_2 = open_lazy(&b09_2).with_delta(&delta).unwrap();
    for dq in [
        "SELECT ?p ?o WHERE { <http://ex/s/00001> ?p ?o }",
        "SELECT ?p ?o WHERE { <http://ex/s/brand_new> ?p ?o }",
        "SELECT ?s ?n ?v WHERE { ?s <http://ex/name> ?n ; <http://ex/val> ?v }",
        "SELECT (COUNT(*) AS ?c) WHERE { ?s ?p ?o }",
    ] {
        assert_eq!(
            canon_rows(&d09_2, dq, false),
            canon_rows(&d08, dq, false),
            "2-perm 0x09 with Delta mismatch on: {dq}"
        );
    }
    let mut dbatch_09 = Vec::new();
    let mut dcur = 0u32;
    loop {
        let (part, next, done) = d09_2.dump_batch(None, dcur, 25);
        dbatch_09.extend(part);
        if done {
            break;
        }
        dcur = next;
    }
    dbatch_09.sort();
    let mut dbatch_08 = d08.dump(None);
    dbatch_08.sort();
    assert_eq!(dbatch_09, dbatch_08, "2-perm 0x09 dump_batch with Delta");
}

#[test]
fn derived_iris_work_on_2_perm_0x09_without_spo() {
    let mut quads = Vec::new();
    for i in 0..2_500u32 {
        let a = format!("06{:07}", 100_000 + i);
        let b = format!("06{:07}", 500_000 + ((i * 13) % 2_500));
        let ci = format!("<https://w3id.org/oc/index/ci/{a}-{b}>");
        quads.push((
            ci.clone(),
            "<http://purl.org/spar/cito/hasCitingEntity>".into(),
            format!("<https://w3id.org/oc/meta/br/{a}>"),
            None,
        ));
        quads.push((
            ci,
            "<http://purl.org/spar/cito/hasCitedEntity>".into(),
            format!("<https://w3id.org/oc/meta/br/{b}>"),
            None,
        ));
    }
    let w = WriteOptions {
        dict_chunk_budget: 4 * 1024,
        ..Default::default()
    };
    let loose_derive = Some(DeriveOpts {
        min_permille: 0,
        min_bytes: 1,
    });
    let b08 = build_in_ram(quads.clone(), PermSet::ALL, None, loose_derive, Some(w));
    let b09_2 = build_in_ram(
        quads,
        PermSet::POS_OSP,
        Some(ShapeOpts::default().with_omit_spo(true)),
        loose_derive,
        Some(w),
    );
    let reader = SliceReader::new(b09_2.as_slice());
    let (h, _) = read_front(&reader).unwrap();
    assert!(h.has(P_SHAPES));
    assert_ne!(h.flags & F_DERIVED, 0);
    assert_eq!(h.perms(), PermSet::POS_OSP);

    let (_, dict_bad) = check_dictionary(&reader).unwrap();
    assert!(
        dict_bad.is_empty(),
        "check_dictionary must rebuild derived IRIs via ShapeOrder when SPO is omitted: {dict_bad:?}"
    );
    let (_, shape_bad) = check_shapes(&reader).unwrap();
    assert!(shape_bad.is_empty(), "{shape_bad:?}");

    let r08 = Rete::open(&b08).unwrap();
    let r09 = open_lazy(&b09_2);
    let mut d08 = r08.dump(None);
    let mut d09 = r09.dump(None);
    d08.sort();
    d09.sort();
    assert_eq!(d09, d08);
    let q = "SELECT ?ci ?b WHERE { ?ci <http://purl.org/spar/cito/hasCitingEntity> <https://w3id.org/oc/meta/br/060100042> ; <http://purl.org/spar/cito/hasCitedEntity> ?b }";
    assert_eq!(canon_rows(&r09, q, false), canon_rows(&r08, q, false));
}

#[test]
fn bitpack_roundtrip_all_widths_1_to_32_and_auto_selection() {
    for bw in 1..=32u8 {
        let max_delta: u32 = if bw == 32 { u32::MAX } else { (1u32 << bw) - 1 };
        let bases: &[u32] = if bw == 32 {
            &[0]
        } else {
            &[0, 17, u32::MAX - max_delta]
        };
        for &min_v in bases {
            for &len in &[0usize, 1, 3, 7, 8, 9, 15, 16, 17, 31, 32, 33, 129] {
                let mut vals = Vec::with_capacity(len);
                for i in 0..len {
                    let d = match i % 5 {
                        0 => 0,
                        1 => max_delta,
                        2 => max_delta / 2,
                        3 => ((i as u64 * 2_654_435_761) as u32) & max_delta,
                        _ => (i as u32) & max_delta,
                    };
                    vals.push(min_v + d);
                }
                let encoded = encode_bitpack_with_width(&vals, min_v, bw);
                assert_eq!(encoded[0], mode::BITPACK);
                let decoded = decode_col(&encoded, len, None)
                    .unwrap_or_else(|e| panic!("bw={bw} min_v={min_v} len={len}: {e}"));
                assert_eq!(decoded, vals, "bw={bw} min_v={min_v} len={len}");
            }
        }
    }

    let sample = vec![10_000u32, 10_019, 10_003, 10_031, 10_007, 10_022, 10_015];
    let raw_bp = encode_bitpack(&sample);
    assert_eq!(decode_col(&raw_bp, sample.len(), None).unwrap(), sample);
    let mut bad_pad = raw_bp.clone();
    *bad_pad.last_mut().unwrap() |= 0b1000_0000;
    assert!(
        decode_col(&bad_pad, sample.len(), None).is_err(),
        "non-zero trailing padding bits must be rejected"
    );

    assert!(decode_col(&[mode::BITPACK, 0, 0], 0, None).is_err());
    assert!(decode_col(&[mode::BITPACK, 0, 33], 0, None).is_err());

    let mut ovf = encode_bitpack_with_width(&[15], 0, 4);
    let mut crafted = vec![mode::BITPACK];
    rete_core::varint::write_uvarint(&mut crafted, u32::MAX as u64);
    crafted.extend_from_slice(&ovf[2..]);
    assert!(decode_col(&crafted, 1, None).is_err());
    ovf.push(0);
    assert!(decode_col(&ovf, 1, None).is_err());

    let spread_11bit: Vec<u32> = (0..512u32)
        .map(|i| 500_000 + ((i * 1_103 + 97) & 2047))
        .collect();
    let frame = encode_col(CODEC_NONE, &spread_11bit, None);
    assert_eq!(
        frame.bytes[0],
        mode::BITPACK,
        "encode_col must pick mode::BITPACK (6) on medium-spread integer columns"
    );
    assert!(
        frame.bytes.len() < spread_11bit.len() * 2,
        "11-bit bitpack ({} B) must beat 2-byte/3-byte varints ({} B)",
        frame.bytes.len(),
        spread_11bit.len() * 2
    );
    assert_eq!(
        decode_col(&frame.bytes, spread_11bit.len(), None).unwrap(),
        spread_11bit
    );
}

#[test]
fn header_and_version_validation_refuses_invalid_combinations() {
    assert!(PermSet::from_bits(0b000110).is_err());
    assert!(PermSet::from_bits_with_shapes(0b000110, false).is_err());
    assert_eq!(
        PermSet::from_bits_with_shapes(0b000110, true).unwrap(),
        PermSet::POS_OSP
    );

    let quads = rich_dataset(40);
    let b09_2 = build_in_ram(
        quads.clone(),
        PermSet::POS_OSP,
        Some(ShapeOpts::default().with_omit_spo(true)),
        None,
        None,
    );

    assert_eq!(b09_2[4], 0x09);
    let mut downgraded_08 = b09_2.clone();
    downgraded_08[4] = 0x08;
    assert!(Header06::from_bytes(&downgraded_08).is_err());
    assert!(Header::from_bytes(&downgraded_08).is_err());
    assert!(Rete::open(&downgraded_08).is_err());

    let mut no_flag_2p = b09_2.clone();
    let p = u16::from_le_bytes([no_flag_2p[78], no_flag_2p[79]]) & !P_SHAPES;
    no_flag_2p[78..80].copy_from_slice(&p.to_le_bytes());
    assert!(Header06::from_bytes(&no_flag_2p).is_err());
    assert!(Header::from_bytes(&no_flag_2p).is_err());

    let b08 = build_in_ram(quads, PermSet::ALL, None, None, None);
    let mut future = b08;
    future[4] = 0x0a;
    let err = Header::from_bytes(&future).unwrap_err().to_string();
    assert!(
        err.contains("0x0a") && err.contains("0x05..=0x09"),
        "unexpected error message: {err}"
    );
    assert!(eval_query(&Rete::open(&b09_2).unwrap(), "ASK { ?s ?p ?o }").is_ok());
}
