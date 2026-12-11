//! Integration tests for `rete` 0.9:
//! 1. Per-role `id_widths_for` ceiling fix & `Dictionary` unified `u64` node-space
//!    (`term_count() -> u64`, `base_node_count_u64() -> u64`, `> 2^32` mapping).
//! 2. Real header byte 77 (`id_widths`) hybrid `u64` term-ID reader & writer
//!    (`id64::TripleBlock64`, `Tile64`, `Index64`, sparse `u64` dictionary chunks,
//!    `verify`, `check_dictionary`, pattern scans, and SPARQL `SELECT` / `COUNT`
//!    across IDs `> 5_000_000_000`), plus corrupt width-bit rejection.
//! 3. Structured `(SubjectId, PredicateId, ObjectId)` `TRIPLE_TERMS_DATA`
//!    (`kind = 29`, `tag = 13`, `P_TRIPLE_TERMS = 1 << 11`) round-trip, integer
//!    `Val::Id`-space SPARQL acceleration (`SUBJECT`, `PREDICATE`, `OBJECT`,
//!    `TRIPLE`, `isTRIPLE`, reifiers, nested triple terms), non-quoted `0x08`
//!    byte-identity, and `0x09` Group 4 dictionary chunk string elision.

use std::sync::Arc;

use rete_core::chunk_cache::ChunkCache;
use rete_core::dict::{ChunkedSection, SectionChunk, SectionMeta};
use rete_core::dictionary::Dictionary;
use rete_core::id64::{
    build_hybrid_v06, SparseChunkSpec, Tile64, TripleBlock64, TripleBlock64Builder,
};
use rete_core::ingest::{assemble_dataset_opts, AssembleOptions, RawQuad};
use rete_core::reader::{BytesReader, SliceReader};
use rete_core::term_order::{GroupCounts, TermOrder};
use rete_core::v06::open::V06File;
use rete_core::v06::write::{convert_image, WriteOpts};
use rete_core::v06::{
    id_widths_for, id_widths_valid, kind, role_is_u64, tag, Header06, P_TRIPLE_TERMS, VERSION,
    VERSION_09,
};
use rete_core::varint::write_uvarint;
use rete_core::PermSet;
use rete_core::{eval_query, verify, QueryOutput, Rete};

fn encode_front_coded(terms: &[&str], ri: u32) -> Vec<u8> {
    let ri = ri.max(1) as usize;
    let mut out = Vec::new();
    let mut prev: &[u8] = &[];
    for (i, t) in terms.iter().enumerate() {
        let tb = t.as_bytes();
        let shared = if i % ri == 0 {
            0
        } else {
            prev.iter()
                .zip(tb.iter())
                .take_while(|(a, b)| a == b)
                .count()
        };
        let suf = &tb[shared..];
        write_uvarint(&mut out, shared as u64);
        write_uvarint(&mut out, suf.len() as u64);
        out.extend_from_slice(suf);
        prev = tb;
    }
    out
}

fn select_sorted(rete: &Rete, query: &str) -> Vec<Vec<(String, String)>> {
    match eval_query(rete, query).unwrap_or_else(|e| panic!("query failed `{query}`: {e}")) {
        QueryOutput::Select(vars, rows) => {
            let mut out: Vec<Vec<(String, String)>> = rows
                .into_iter()
                .map(|b| {
                    vars.iter()
                        .filter_map(|v| b.get(v).map(|val| (v.clone(), val.clone())))
                        .collect()
                })
                .collect();
            out.sort();
            out
        }
        other => panic!("expected Select for `{query}`, got {other:?}"),
    }
}

// ===========================================================================
// Part A: Per-role `id_widths_for`, corrupt byte-77 rejection & `u64` Dictionary
// ===========================================================================

#[test]
fn per_role_id_widths_and_corrupt_slot_rejection() {
    // 3B subjects + 3B objects = 6B total terms (> u32::MAX), yet every per-role
    // 1-based ID fits in u32 -> `id_widths == 0`!
    assert_eq!(
        id_widths_for([3_000_000_000, 3_000_000_000, 500, 0]).unwrap(),
        0,
        "per-role IDs <= u32::MAX must keep u32 widths even when total terms > 4.29B"
    );
    assert_eq!(
        id_widths_for([
            u32::MAX as u64,
            u32::MAX as u64,
            u32::MAX as u64,
            u32::MAX as u64
        ])
        .unwrap(),
        0
    );

    // Hybrid: 3B subjects (u32), 5B objects (u64 -> slot 1 = 0b01 << 2 = 0b0000_0100).
    let w_obj64 = id_widths_for([3_000_000_000, 5_000_000_000, 500, 0]).unwrap();
    assert_eq!(w_obj64, 0b0000_0100);
    assert!(id_widths_valid(w_obj64));
    assert!(!role_is_u64(w_obj64, 0));
    assert!(role_is_u64(w_obj64, 1));
    assert!(!role_is_u64(w_obj64, 2));
    assert!(!role_is_u64(w_obj64, 3));

    // Individual and combined role slots.
    assert_eq!(
        id_widths_for([5_000_000_000, 10, 5, 0]).unwrap(),
        0b0000_0001
    );
    assert_eq!(
        id_widths_for([10, 10, 5_000_000_000, 0]).unwrap(),
        0b0001_0000
    );
    assert_eq!(
        id_widths_for([10, 10, 5, 5_000_000_000]).unwrap(),
        0b0100_0000
    );
    assert_eq!(
        id_widths_for([5_000_000_000, 5_000_000_000, 5_000_000_000, 5_000_000_000]).unwrap(),
        0b0101_0101
    );

    // Build a minimal valid Header06 and verify byte 77 rejects 0b10 and 0b11 in
    // every 2-bit slot with "corrupt term-id widths", while accepting all 16
    // combinations of 0b00 / 0b01!
    let plain_v5 = assemble_dataset_opts(
        vec![(
            "<http://ex/a>".into(),
            "<http://ex/p>".into(),
            "<http://ex/b>".into(),
            None,
        )],
        &{
            let mut o = AssembleOptions::sectioned();
            o.with_pyramid = false;
            o
        },
        |_, _| Vec::new(),
    )
    .0;
    let base_v6 = convert_image(&plain_v5, WriteOpts::default()).unwrap();

    for mask in 0u8..=u8::MAX {
        let mut hdr_bytes = base_v6[..128].to_vec();
        hdr_bytes[77] = mask;
        let expect_valid = (mask & 0b1010_1010) == 0;
        assert_eq!(id_widths_valid(mask), expect_valid);
        match Header06::from_bytes(&hdr_bytes) {
            Ok(h) => {
                assert!(expect_valid, "expected mask {mask:#010b} to be rejected");
                assert_eq!(h.id_widths, mask);
            }
            Err(e) => {
                assert!(!expect_valid, "valid mask {mask:#010b} rejected: {e}");
                assert!(
                    e.to_string().contains("corrupt term-id widths"),
                    "unexpected error message for {mask:#010b}: {e}"
                );
            }
        }
    }
}

#[test]
fn dictionary_term_count_and_unified_node_space_cross_u32_boundary_without_overflow() {
    // Construct a sparse 64-bit Dictionary with:
    //   S  = 1_500_000_000 shared terms
    //   Su = 2_000_000_000 subject-only terms  (SubjectId max = 3.5B <= u32::MAX)
    //   Oo = 3_800_000_000 object-only terms   (ObjectId  max = 5.3B >  u32::MAX)
    //   P  =           500 predicate terms
    // Total terms = 7_300_000_500 (> 2^32); unified base nodes = 7_300_000_000!
    let cache = ChunkCache::unlimited_arc();
    let ri = 16u32;

    let make_sparse_section =
        |si: u8, count: u64, anchor_id: u64, anchor_term: &'static str, group_idx: usize| {
            let run = (anchor_id - 1) / (ri as u64);
            let offset_in_chunk = ((anchor_id - 1) % (ri as u64)) as usize;
            let mut terms_owned = Vec::with_capacity(offset_in_chunk + 1);
            for k in 0..offset_in_chunk {
                terms_owned.push(format!("<http://ex/sec{si}/pad{k:02}>"));
            }
            terms_owned.push(anchor_term.to_string());
            let refs: Vec<&str> = terms_owned.iter().map(String::as_str).collect();
            let raw = Arc::new(encode_front_coded(&refs, ri));

            let c0_raw = Arc::new(encode_front_coded(&["<http://ex/0000>"], ri));
            let chunks = vec![
                SectionChunk::new_u64(0, Vec::new(), 0),
                SectionChunk::new_u64(run, refs[0].as_bytes().to_vec(), 0),
            ];
            let loader = Box::new(move |ci: usize| match ci {
                0 => Some((*c0_raw).clone()),
                1 => Some((*raw).clone()),
                _ => None,
            });
            let mut groups = GroupCounts::default();
            groups.0[group_idx] = count;
            ChunkedSection::from_parts(
                SectionMeta {
                    term_count: u32::try_from(count).unwrap_or(u32::MAX),
                    restart_interval: ri,
                    restart_offsets: Vec::new(),
                },
                chunks,
                Some(loader),
                cache.clone(),
                si,
            )
            .with_term_count_u64(count)
            .with_order(TermOrder::Sparql)
            .with_groups(groups)
        };

    let s_cnt = 1_500_000_000u64;
    let su_cnt = 2_000_000_000u64;
    let oo_cnt = 3_800_000_000u64;
    let p_cnt = 500u64;

    let sec0 = make_sparse_section(0, s_cnt, s_cnt, "<http://ex/sec0/shared_top>", 1);
    let sec1 = make_sparse_section(1, su_cnt, su_cnt, "<http://ex/sec1/subj_top>", 1);
    let sec2 = make_sparse_section(2, oo_cnt, 3_500_000_042, "<http://ex/sec2/z_obj_5b>", 1);
    let sec3 = make_sparse_section(3, p_cnt, 42, "<http://ex/sec3/pred42>", 1);

    let dict = Dictionary::from_chunked_sections([sec0, sec1, sec2, sec3]);

    // No u32 wrap or panic!
    assert_eq!(dict.term_count(), 7_300_000_500);
    assert_eq!(dict.base_node_count_u64(), 7_300_000_000);
    assert_eq!(dict.node_count_u64(), 7_300_000_000);

    // Shared top ID: sid = 1_500_000_000, oid = 1_500_000_000 -> node = 1_499_999_999.
    let shared_node = dict.subject_id_to_node_u64(s_cnt);
    assert_eq!(shared_node, s_cnt - 1);
    assert_eq!(dict.object_id_to_node_u64(s_cnt), shared_node);
    assert_eq!(
        dict.node_to_term_u64(shared_node).as_deref(),
        Some("<http://ex/sec0/shared_top>")
    );
    assert_eq!(
        dict.term_to_node_u64("<http://ex/sec0/shared_top>"),
        Some(shared_node)
    );

    // Subject-only top ID: sid = S + Su = 3_500_000_000 -> node = 3_499_999_999.
    let sid_top = s_cnt + su_cnt;
    let subj_node = dict.subject_id_to_node_u64(sid_top);
    assert_eq!(subj_node, sid_top - 1);
    assert_eq!(dict.node_as_subject_id_u64(subj_node), Some(sid_top));
    assert_eq!(dict.node_as_object_id_u64(subj_node), None);
    assert_eq!(
        dict.node_to_term_u64(subj_node).as_deref(),
        Some("<http://ex/sec1/subj_top>")
    );

    // Object-only 64-bit ID: local = 3_500_000_042 -> oid = S + local = 5_000_000_042
    // -> unified node = oid - 1 + Su = 7_000_000_041 (> 2^32!).
    let oid_high = s_cnt + 3_500_000_042;
    assert_eq!(oid_high, 5_000_000_042);
    let obj_node = dict.object_id_to_node_u64(oid_high);
    assert_eq!(obj_node, 7_000_000_041);
    assert_eq!(dict.node_as_object_id_u64(obj_node), Some(oid_high));
    assert_eq!(dict.node_as_subject_id_u64(obj_node), None);
    assert_eq!(
        dict.node_to_term_u64(obj_node).as_deref(),
        Some("<http://ex/sec2/z_obj_5b>")
    );
    assert_eq!(
        dict.term_to_node_u64("<http://ex/sec2/z_obj_5b>"),
        Some(obj_node)
    );
}

// ===========================================================================
// Part B: Real Header Byte 77 (`id_widths`) Hybrid `u64` Reader & Writer
// ===========================================================================

#[test]
fn tile64_grouped_delta_varint_roundtrip_above_u32_max() {
    let triples = vec![
        (1, 2, 5_000_000_001),
        (1, 2, 5_000_000_042),
        (1, 9, 6_123_456_789),
        (4_500_000_100, 2, 17),
        (4_500_000_100, 4_300_000_005, 8_000_000_000),
    ];
    let mut b = TripleBlock64Builder::new();
    for &t in &triples {
        b.push(t);
    }
    let bytes = b.build();
    let blk = TripleBlock64::parse(&bytes).unwrap();
    assert_eq!(blk.scan(None, None, None).collect::<Vec<_>>(), triples);

    let dir = blk.group_directory();
    assert_eq!(
        blk.scan_from(&dir, 1, Some(2), None).collect::<Vec<_>>(),
        vec![(1, 2, 5_000_000_001), (1, 2, 5_000_000_042)]
    );
    assert_eq!(
        blk.scan_from(&dir, 4_500_000_100, None, None)
            .collect::<Vec<_>>(),
        vec![
            (4_500_000_100, 2, 17),
            (4_500_000_100, 4_300_000_005, 8_000_000_000),
        ]
    );

    let tile_desc = Tile64 {
        min_a: 1,
        max_a: 4_500_000_100,
        syn: (2, 4_300_000_005, 17, 8_000_000_000),
        offset: 0,
        clen: bytes.len() as u64,
    };
    assert!(tile_desc.syn_admits(Some(2), Some(5_000_000_042)));
    assert!(!tile_desc.syn_admits(Some(1), None));
}

#[test]
fn hybrid_v06_u64_object_ids_above_5b_verify_scan_and_sparql_roundtrip() {
    // Hybrid `v06` file (`id_widths = 0b0000_0100`):
    // - Shared (`si = 0`): 2 terms (`S = 2`):
    //     sid/oid 1 -> `<http://ex/alice>`
    //     sid/oid 2 -> `<http://ex/bob>`
    // - Subject-only (`si = 1`): 1 term (`Su = 1`):
    //     sid 3 -> `<http://ex/carol>`
    // - Object-only (`si = 2`): `term_count = 5_000_000_041` (`S + Oo = 5_000_000_043 > u32::MAX`!),
    //   using 2 sparse chunks (`restart_interval = 4`):
    //     chunk 0 (`first_run = 0`): local IDs 1..=2 (`oid = 3, 4`)
    //     chunk 1 (`first_run = 1_250_000_009`): local IDs `5_000_000_037 ..= 5_000_000_041`,
    //       so `local = 5_000_000_040` has `ObjectId = S + local = 5_000_000_042`!
    //       and `local = 5_000_000_041` has `ObjectId = 5_000_000_043`!
    // - Predicates (`si = 3`): 2 terms (`P = 2`):
    //     pid 1 -> `<http://ex/knows>`
    //     pid 2 -> `<http://ex/tag>`
    let ri = 4u32;

    let sec0 = (
        ri,
        vec![SparseChunkSpec {
            first_run: 0,
            terms: vec!["<http://ex/alice>".into(), "<http://ex/bob>".into()],
        }],
    );
    let sec1 = (
        ri,
        vec![SparseChunkSpec {
            first_run: 0,
            terms: vec!["<http://ex/carol>".into()],
        }],
    );

    let high_run = 1_250_000_009u64; // first local ID = high_run * 4 + 1 = 5_000_000_037
    let sec2 = (
        ri,
        vec![
            SparseChunkSpec {
                first_run: 0,
                terms: vec!["<http://ex/low0>".into(), "<http://ex/low1>".into()],
            },
            SparseChunkSpec {
                first_run: high_run,
                terms: vec![
                    "<http://ex/z_item_37>".into(),
                    "<http://ex/z_item_38>".into(),
                    "<http://ex/z_item_39>".into(),
                    "<http://ex/z_target_5000000042>".into(), // ObjectId = 5_000_000_042!
                    "\"high-literal-5000000043\"".into(),     // ObjectId = 5_000_000_043!
                ],
            },
        ],
    );
    let sec3 = (
        ri,
        vec![SparseChunkSpec {
            first_run: 0,
            terms: vec!["<http://ex/knows>".into(), "<http://ex/tag>".into()],
        }],
    );

    let oid_42 = 2 + (high_run * 4 + 4);
    assert_eq!(oid_42, 5_000_000_042);
    let oid_lit = oid_42 + 1;
    assert_eq!(oid_lit, 5_000_000_043);

    let spo_triples = vec![
        (1, 1, 2),       // alice knows bob
        (1, 2, oid_42),  // alice tag <http://ex/z_target_5000000042>
        (2, 2, oid_42),  // bob   tag <http://ex/z_target_5000000042>
        (2, 2, oid_lit), // bob   tag "high-literal-5000000043"
        (3, 1, 1),       // carol knows alice
        (3, 2, 3),       // carol tag <http://ex/low0>
    ];

    let bytes = build_hybrid_v06([sec0, sec1, sec2, sec3], &spo_triples, PermSet::ALL, 0).unwrap();

    // 1. Header byte 77 is hybrid `0b0000_0100` (u32 subjects & predicates, u64 objects).
    let hdr = Header06::from_bytes(&bytes).unwrap();
    assert_eq!(hdr.version, VERSION);
    assert_eq!(hdr.id_widths, 0b0000_0100);
    assert_eq!(hdr.quad_count, 6);

    // 2. Container & dictionary verification (`rete verify` + `check_dictionary`).
    assert!(
        verify(&bytes).unwrap(),
        "hybrid u64 file must pass verify()"
    );
    let (_, problems) = rete_core::v06::check_dictionary(&SliceReader::new(&bytes)).unwrap();
    assert!(
        problems.is_empty(),
        "check_dictionary problems: {problems:?}"
    );

    // 3. Test BOTH resident `Rete::open` and lazy ranged `Rete::open_ranged_lazy`!
    let resident = Rete::open(&bytes).unwrap();
    let lazy = Rete::open_ranged_lazy(BytesReader(Arc::from(bytes.as_slice()))).unwrap();

    for (mode, rete) in [("resident", &resident), ("lazy", &lazy)] {
        assert!(rete.index64().is_some(), "{mode}: expected Index64");
        let dict = rete.dictionary();
        assert_eq!(
            dict.object_id_u64("<http://ex/z_target_5000000042>"),
            Some(5_000_000_042),
            "{mode}"
        );
        assert_eq!(
            dict.object_term_u64(5_000_000_042).as_deref(),
            Some("<http://ex/z_target_5000000042>"),
            "{mode}"
        );

        // Pattern scan API (`rete.query`).
        let all_triples = rete.query(None, None, None);
        assert_eq!(all_triples.len(), 6, "{mode}");
        let by_high_obj = rete.query(None, None, Some("<http://ex/z_target_5000000042>"));
        assert_eq!(
            by_high_obj,
            vec![
                (
                    "<http://ex/alice>".into(),
                    "<http://ex/tag>".into(),
                    "<http://ex/z_target_5000000042>".into()
                ),
                (
                    "<http://ex/bob>".into(),
                    "<http://ex/tag>".into(),
                    "<http://ex/z_target_5000000042>".into()
                ),
            ],
            "{mode}"
        );

        // SPARQL COUNT(*).
        let cnt = select_sorted(rete, "SELECT (COUNT(*) AS ?c) WHERE { ?s ?p ?o }");
        assert_eq!(
            cnt,
            vec![vec![(
                "c".into(),
                "\"6\"^^<http://www.w3.org/2001/XMLSchema#integer>".into()
            )]],
            "{mode}"
        );

        // SPARQL bound high-ID lookup + join across >5B object ID!
        let who_tagged = select_sorted(
            rete,
            "PREFIX ex: <http://ex/> \
             SELECT ?s WHERE { ?s ex:tag ex:z_target_5000000042 } ORDER BY ?s",
        );
        assert_eq!(
            who_tagged,
            vec![
                vec![("s".into(), "<http://ex/alice>".into())],
                vec![("s".into(), "<http://ex/bob>".into())],
            ],
            "{mode}"
        );

        // Multi-pattern BGP join sharing variable `?hi` bound to ID 5_000_000_042!
        let joined = select_sorted(
            rete,
            "PREFIX ex: <http://ex/> \
             SELECT ?a ?b ?hi WHERE { \
               ?a ex:knows ?b . \
               ?a ex:tag ?hi . \
               ?b ex:tag ?hi \
             }",
        );
        assert_eq!(
            joined,
            vec![vec![
                ("a".into(), "<http://ex/alice>".into()),
                ("b".into(), "<http://ex/bob>".into()),
                ("hi".into(), "<http://ex/z_target_5000000042>".into()),
            ]],
            "{mode}"
        );

        // Property path `+` over 64-bit index (`carol -> alice -> bob`) joined with >5B literal!
        let path_join = select_sorted(
            rete,
            "PREFIX ex: <http://ex/> \
             SELECT ?end ?lit WHERE { \
               ex:carol ex:knows+ ?end . \
               ?end ex:tag ?lit . \
               FILTER(isLITERAL(?lit)) \
             }",
        );
        assert_eq!(
            path_join,
            vec![vec![
                ("end".into(), "<http://ex/bob>".into()),
                ("lit".into(), "\"high-literal-5000000043\"".into()),
            ]],
            "{mode}"
        );
    }
}

// ===========================================================================
// Part C: Non-Quoted `0x08` Byte-Identity, Structured `TRIPLE_TERMS_DATA`,
//         Integer-Space SPARQL Acceleration & `0x09` Group 4 String Elision
// ===========================================================================

#[test]
fn non_quoted_0x08_build_is_100_percent_byte_identical() {
    let mut quads = Vec::new();
    for i in 0..80 {
        quads.push((
            format!("<http://ex/s{i:03}>"),
            "<http://ex/p>".to_string(),
            format!("\"val-{i}\""),
            None,
        ));
        quads.push((
            format!("<http://ex/s{i:03}>"),
            "<http://ex/next>".to_string(),
            format!("<http://ex/s{:03}>", (i + 1) % 80),
            None,
        ));
    }
    let mut ao = AssembleOptions::sectioned();
    ao.with_pyramid = false;
    let v5 = assemble_dataset_opts(quads, &ao, |_, _| Vec::new()).0;

    let default_bytes = convert_image(&v5, WriteOpts::default()).unwrap();
    let without_tt = convert_image(
        &v5,
        WriteOpts::default().with_structured_triple_terms(false),
    )
    .unwrap();

    assert_eq!(
        default_bytes, without_tt,
        "default 0x08 build without quoted triples must emit 100% identical bytes"
    );
    let h = Header06::from_bytes(&default_bytes).unwrap();
    assert_eq!(h.version, VERSION);
    assert_eq!(h.id_widths, 0);
    assert!(!h.has(P_TRIPLE_TERMS));
}

fn quoted_fixture_quads() -> Vec<RawQuad> {
    const REIFIES: &str = "<http://www.w3.org/1999/02/22-rdf-syntax-ns#reifies>";
    let mut q: Vec<RawQuad> = Vec::new();

    // Base asserted statements.
    q.push((
        "<http://ex/a>".into(),
        "<http://ex/b>".into(),
        "<http://ex/c>".into(),
        None,
    ));
    q.push((
        "<http://ex/s>".into(),
        "<http://ex/p>".into(),
        "<http://ex/o>".into(),
        None,
    ));

    // 1. Shared triple term (appears in BOTH subject and object position -> section 0!).
    let tt_shared = "<<<http://ex/a> <http://ex/b> <http://ex/c>>>";
    q.push((
        tt_shared.into(),
        "<http://ex/confidence>".into(),
        "\"0.95\"^^<http://www.w3.org/2001/XMLSchema#decimal>".into(),
        None,
    ));
    q.push(("_:r1".into(), REIFIES.into(), tt_shared.into(), None));
    q.push((
        "_:r1".into(),
        "<http://ex/source>".into(),
        "<http://ex/s1>".into(),
        None,
    ));

    // 2. Subject-only nested triple term (RDF-star `<< << :a :b :c >> :p :o >>` -> section 1!).
    let tt_nested_subj = format!("<<{tt_shared} <http://ex/p> <http://ex/o>>>");
    q.push((
        tt_nested_subj,
        "<http://ex/meta>".into(),
        "\"nested-subj\"".into(),
        None,
    ));

    // 3. Object-only nested RDF 1.2 triple term (`<<( :s :p <<( :a :b :c )>> )>>` -> section 2!),
    //    plus a 3-level nested triple term with UNASSERTED inner terms!
    let tt_nested_obj = format!("<<<http://ex/s> <http://ex/p> {tt_shared}>>");
    q.push((
        "<http://ex/claim_nested>".into(),
        "<http://ex/states>".into(),
        tt_nested_obj,
        None,
    ));
    let unasserted_inner = "<<<http://ex/ghost_s> <http://ex/ghost_p> \"ghost literal\"@en>>";
    let tt_deep_unasserted =
        format!("<<<http://ex/s> <http://ex/outer_unasserted_p> {unasserted_inner}>>");
    q.push((
        "<http://ex/claim_deep>".into(),
        "<http://ex/states>".into(),
        tt_deep_unasserted,
        None,
    ));

    // 4. Bulk triple terms (1,200 across sections 1 and 2, > 128 KiB of Group 4
    //    `<<...>>` strings so Group 4 occupies its own 64 KiB dictionary chunks!).
    for i in 0..1200 {
        let s = format!("<http://example.org/resource/entity/item-{i:05}>");
        let o = format!("\"payload-value-for-quoted-triple-item-{i:05}\"");
        q.push((s.clone(), "<http://ex/val>".into(), o.clone(), None));
        let tt = format!("<<{s} <http://ex/val> {o}>>");
        if i % 2 == 0 {
            let r = format!("_:reif{i:05}");
            q.push((r.clone(), REIFIES.into(), tt, None));
            q.push((
                r,
                "<http://ex/source>".into(),
                "<http://ex/s1>".into(),
                None,
            ));
        } else {
            q.push((
                tt,
                "<http://ex/rank>".into(),
                format!("\"{i}\"^^<http://www.w3.org/2001/XMLSchema#integer>"),
                None,
            ));
        }
    }
    q
}

#[test]
fn structured_triple_terms_and_0x09_group4_elision_roundtrip_and_accelerate_sparql() {
    let mut ao = AssembleOptions::sectioned();
    ao.with_pyramid = false;
    let v5 = assemble_dataset_opts(quoted_fixture_quads(), &ao, |_, _| Vec::new()).0;

    let baseline_bytes = convert_image(
        &v5,
        WriteOpts::default().with_structured_triple_terms(false),
    )
    .unwrap();
    let structured_08_bytes = convert_image(&v5, WriteOpts::default()).unwrap();
    let elided_09_bytes = convert_image(
        &v5,
        WriteOpts::default().with_elide_triple_term_strings(true),
    )
    .unwrap();

    // Verify reserved format IDs and container headers!
    assert_eq!(P_TRIPLE_TERMS, 1 << 11);
    assert_eq!(kind::TRIPLE_TERMS_DATA, 29);
    assert_eq!(kind::name(kind::TRIPLE_TERMS_DATA), "triple-terms");
    assert_eq!(tag::TRIPLE_TERMS, 13);

    let h_base = Header06::from_bytes(&baseline_bytes).unwrap();
    assert_eq!(h_base.version, VERSION);
    assert!(!h_base.has(P_TRIPLE_TERMS));

    let h_08 = Header06::from_bytes(&structured_08_bytes).unwrap();
    assert_eq!(h_08.version, VERSION);
    assert!(h_08.has(P_TRIPLE_TERMS));

    let h_09 = Header06::from_bytes(&elided_09_bytes).unwrap();
    assert_eq!(h_09.version, VERSION_09);
    assert!(h_09.has(P_TRIPLE_TERMS));
    assert!(
        elided_09_bytes.len() < structured_08_bytes.len(),
        "0x09 Group 4 string elision must shrink DICT_DATA ({} vs {})",
        elided_09_bytes.len(),
        structured_08_bytes.len()
    );

    // Inspect `elided_09` parts: confirm Group 4 chunks actually have `clen == 0`
    // in all three node sections (0 = shared, 1 = subject-only, 2 = object-only)!
    let parts_09 = rete_core::v06::parts::from_v06(&SliceReader::new(&elided_09_bytes)).unwrap();
    assert!(parts_09.triple_terms_root.is_some());
    assert!(parts_09.triple_terms_data.is_some_and(|r| r.len > 0));
    for si in 0..3 {
        assert!(
            parts_09.dict[si].chunks.iter().any(|(c, _)| c.clen == 0),
            "expected elided Group 4 chunk (clen == 0) in node section {si}"
        );
    }

    // Confirm a `0x08` header stamped on elided Group 4 chunks is cleanly refused!
    {
        let mut forged = elided_09_bytes.clone();
        let mut fh = Header06::from_bytes(&forged).unwrap();
        fh.version = VERSION;
        fh.content_hash = rete_core::v06::content_hash(&fh);
        forged[..128].copy_from_slice(&fh.to_bytes());
        let len = forged.len();
        forged[len - 8..].copy_from_slice(&rete_core::v06::footer(VERSION));
        let r: Arc<dyn rete_core::RangeReader + Send + Sync> =
            Arc::new(BytesReader(Arc::from(forged.as_slice())));
        let vf = V06File::open(r, &forged).unwrap();
        let err = match vf.triple_terms() {
            Ok(_) => panic!("0x08 reader must reject elided triple-term chunks"),
            Err(e) => e,
        };
        assert!(
            err.to_string()
                .contains("elided triple-term dictionary chunks require format 0x09"),
            "unexpected error: {err}"
        );
    }

    // Both `structured_08` and `elided_09` must pass `verify()` AND `check_dictionary()`!
    for (label, b) in [
        ("baseline_08", &baseline_bytes),
        ("structured_08", &structured_08_bytes),
        ("elided_09", &elided_09_bytes),
    ] {
        assert!(verify(b).unwrap(), "{label} failed verify()");
        let (checked_terms, problems) =
            rete_core::v06::check_dictionary(&SliceReader::new(b)).unwrap();
        assert!(
            problems.is_empty(),
            "{label} check_dictionary problems: {problems:?}"
        );
        assert_eq!(checked_terms, h_base.term_count, "{label}");
    }

    // Open all 3 variants in resident AND lazy modes and verify full dictionary
    // bijection (`id <-> term`), prefix lookup, dump_iter, and SPARQL parity!
    let r_base = Rete::open(&baseline_bytes).unwrap();
    let want_nodes: Vec<String> = (0..r_base.dictionary().node_count_u64())
        .map(|n| r_base.dictionary().node_to_term_u64(n).unwrap())
        .collect();
    let mut want_dump: Vec<_> = r_base.dump_iter(None).collect();
    want_dump.sort();

    let mut queries = vec![
        // 1. Deconstruct all triple terms via SUBJECT / PREDICATE / OBJECT + isTRIPLE
        "SELECT ?s ?p ?o WHERE { \
           ?x ?rel ?t . FILTER(isTRIPLE(?t)) \
           BIND(SUBJECT(?t) AS ?s) \
           BIND(PREDICATE(?t) AS ?p) \
           BIND(OBJECT(?t) AS ?o) \
         }",
        // 2. Nested object triple term `<<( :s :p <<( :a :b :c )>> )>>`
        "PREFIX ex: <http://ex/> \
         SELECT ?inner_s ?inner_p ?inner_o WHERE { \
           ex:claim_nested ex:states ?outer . \
           BIND(OBJECT(?outer) AS ?inner) \
           FILTER(isTRIPLE(?inner)) \
           BIND(SUBJECT(?inner) AS ?inner_s) \
           BIND(PREDICATE(?inner) AS ?inner_p) \
           BIND(OBJECT(?inner) AS ?inner_o) \
         }",
        // 3. Nested subject triple term (`<< << :a :b :c >> :p :o >>`)
        "PREFIX ex: <http://ex/> \
         SELECT ?a ?b ?c ?v WHERE { \
           ?outer ex:meta ?v . \
           FILTER(isTRIPLE(?outer) && isTRIPLE(SUBJECT(?outer))) \
           BIND(SUBJECT(SUBJECT(?outer)) AS ?a) \
           BIND(PREDICATE(SUBJECT(?outer)) AS ?b) \
           BIND(OBJECT(SUBJECT(?outer)) AS ?c) \
         }",
        // 4. Deeply nested unasserted inner terms (`ghost_s`, `ghost_p`, `"ghost literal"@en`)
        "PREFIX ex: <http://ex/> \
         SELECT ?gs ?gp ?go WHERE { \
           ex:claim_deep ex:states ?outer . \
           BIND(OBJECT(?outer) AS ?inner) \
           BIND(SUBJECT(?inner) AS ?gs) \
           BIND(PREDICATE(?inner) AS ?gp) \
           BIND(OBJECT(?inner) AS ?go) \
         }",
        // 5. Construct stored triple terms via `TRIPLE(?s, ?p, ?o)` and join in ID space!
        "PREFIX ex: <http://ex/> \
         PREFIX rdf: <http://www.w3.org/1999/02/22-rdf-syntax-ns#> \
         SELECT ?s ?v ?src WHERE { \
           ?s ex:val ?v . \
           BIND(TRIPLE(?s, ex:val, ?v) AS ?tt) \
           ?r rdf:reifies ?tt ; ex:source ?src \
         }",
        // 6. Construct a fresh unstored triple term via `TRIPLE(...)` and inspect parts
        "PREFIX ex: <http://ex/> \
         SELECT ?fresh (SUBJECT(?fresh) AS ?fs) (OBJECT(?fresh) AS ?fo) WHERE { \
           BIND(TRIPLE(ex:fresh_s, ex:fresh_p, \"fresh\") AS ?fresh) \
         }",
        // 7. Invalid `TRIPLE("lit", ...)` returns unbound (type error)
        "PREFIX ex: <http://ex/> \
         SELECT (BOUND(?bad) AS ?is_bound) WHERE { \
           BIND(TRIPLE(\"not-a-subject\", ex:p, ex:o) AS ?bad) \
         }",
        // 8. Aggregate over `SUBJECT(?t)` in integer ID space
        "SELECT (COUNT(DISTINCT SUBJECT(?t)) AS ?distinct_s) WHERE { \
           ?r <http://www.w3.org/1999/02/22-rdf-syntax-ns#reifies> ?t \
         }",
    ];
    if cfg!(feature = "rdf12-turtle") {
        // 9. RDF 1.2 annotation / reifier join `{| :source :s1 |}` (`QuotedToken`)
        queries.push(
            "VERSION \"1.2\" PREFIX ex: <http://ex/> \
             SELECT (COUNT(*) AS ?n) WHERE { \
               ?s ?p ?o {| ex:source ex:s1 |} \
             }",
        );
    }
    let want_answers: Vec<_> = queries.iter().map(|q| select_sorted(&r_base, q)).collect();

    for (label, b) in [
        ("structured_08", &structured_08_bytes),
        ("elided_09", &elided_09_bytes),
    ] {
        let resident = Rete::open(b).unwrap();
        let lazy = Rete::open_ranged_lazy(BytesReader(Arc::from(b.as_slice()))).unwrap();
        for (mode, rete) in [("resident", &resident), ("lazy", &lazy)] {
            let dict = rete.dictionary();
            assert!(dict.triple_terms().is_some(), "{label}/{mode}");
            assert_eq!(
                dict.node_count_u64(),
                want_nodes.len() as u64,
                "{label}/{mode}"
            );
            for (node, want_term) in want_nodes.iter().enumerate() {
                let node64 = node as u64;
                let got = dict.node_to_term_u64(node64).unwrap_or_else(|| {
                    panic!("{label}/{mode}: failed to decode node {node64} ({want_term})")
                });
                assert_eq!(&got, want_term, "{label}/{mode} node {node64}");
                assert_eq!(
                    dict.term_to_node_u64(want_term),
                    Some(node64),
                    "{label}/{mode} lookup `{want_term}`"
                );
            }

            let want_pref = r_base
                .dictionary()
                .quoted_triples_with_prefix("<<<http://ex/a> ", usize::MAX);
            let got_pref = dict.quoted_triples_with_prefix("<<<http://ex/a> ", usize::MAX);
            assert_eq!(got_pref, want_pref, "{label}/{mode} prefix range");

            let mut dump: Vec<_> = rete.dump_iter(None).collect();
            dump.sort();
            assert_eq!(dump, want_dump, "{label}/{mode} dump_iter");

            for (qi, q) in queries.iter().enumerate() {
                let got = select_sorted(rete, q);
                assert_eq!(got, want_answers[qi], "{label}/{mode} query #{qi}: {q}");
            }
        }
    }

    // Prove integer `Val::Id` execution avoids touching/decompressing Group 4
    // dictionary string chunks: on a cold lazy open of `structured_08`, an
    // integer-only `COUNT` query exercising `isTRIPLE`, `SUBJECT`, `PREDICATE`,
    // `OBJECT`, and `TRIPLE(?s, ?p, ?o)` faults zero Group 4 dictionary chunks
    // (fewer `decoded_bytes` than `baseline_08`, which must fault and decode
    // every Group 4 chunk)!
    let int_only_query = "PREFIX ex: <http://ex/> \
        PREFIX rdf: <http://www.w3.org/1999/02/22-rdf-syntax-ns#> \
        SELECT (COUNT(*) AS ?c) WHERE { \
          ?r rdf:reifies ?tt . \
          FILTER(isTRIPLE(?tt)) \
          BIND(SUBJECT(?tt) AS ?s) \
          BIND(PREDICATE(?tt) AS ?p) \
          BIND(OBJECT(?tt) AS ?o) \
          FILTER(TRIPLE(?s, ?p, ?o) = ?tt) \
        }";
    let lazy_base =
        Rete::open_ranged_lazy(BytesReader(Arc::from(baseline_bytes.as_slice()))).unwrap();
    let lazy_08 =
        Rete::open_ranged_lazy(BytesReader(Arc::from(structured_08_bytes.as_slice()))).unwrap();
    let lazy_09 =
        Rete::open_ranged_lazy(BytesReader(Arc::from(elided_09_bytes.as_slice()))).unwrap();

    let ans_base = select_sorted(&lazy_base, int_only_query);
    let ans_08 = select_sorted(&lazy_08, int_only_query);
    let ans_09 = select_sorted(&lazy_09, int_only_query);
    assert_eq!(ans_08, ans_base);
    assert_eq!(ans_09, ans_base);
    assert_eq!(
        ans_08,
        vec![vec![(
            "c".into(),
            "\"601\"^^<http://www.w3.org/2001/XMLSchema#integer>".into()
        )]]
    );

    let base_dict_bytes = lazy_base.dict_cache_stats().decoded_bytes;
    let accel_08_dict_bytes = lazy_08.dict_cache_stats().decoded_bytes;
    let accel_09_dict_bytes = lazy_09.dict_cache_stats().decoded_bytes;
    assert!(
        accel_08_dict_bytes < base_dict_bytes,
        "expected structured_08 integer-ID path to fault fewer dictionary bytes than baseline \
         (structured_08={accel_08_dict_bytes}, baseline={base_dict_bytes})"
    );
    assert!(
        accel_09_dict_bytes < base_dict_bytes,
        "expected elided_09 integer-ID path to fault fewer dictionary bytes than baseline \
         (elided_09={accel_09_dict_bytes}, baseline={base_dict_bytes})"
    );
}

#[test]
fn multi_role_u64_subjects_predicates_objects_roundtrip() {
    // All three triple roles exceed `u32::MAX` (`id_widths = 0b0001_0101`):
    //   SubjectId   > 4_500_000_000
    //   PredicateId > 4_300_000_000
    //   ObjectId    > 6_200_000_000
    let ri = 4u32;
    let s_run = 1_125_000_002u64; // local 4_500_000_009
    let p_run = 1_075_000_001u64; // local 4_300_000_005
    let o_run = 1_550_000_003u64; // local 6_200_000_013

    let sec0 = (
        ri,
        vec![SparseChunkSpec {
            first_run: 0,
            terms: vec!["<http://ex/shared0>".into()],
        }],
    );
    let sec1 = (
        ri,
        vec![
            SparseChunkSpec {
                first_run: 0,
                terms: vec!["<http://ex/s_low>".into()],
            },
            SparseChunkSpec {
                first_run: s_run,
                terms: vec!["<http://ex/z_subj_4_5b>".into()],
            },
        ],
    );
    let sec2 = (
        ri,
        vec![
            SparseChunkSpec {
                first_run: 0,
                terms: vec!["<http://ex/o_low>".into()],
            },
            SparseChunkSpec {
                first_run: o_run,
                terms: vec!["<http://ex/z_obj_6_2b>".into()],
            },
        ],
    );
    let sec3 = (
        ri,
        vec![
            SparseChunkSpec {
                first_run: 0,
                terms: vec!["<http://ex/p_low>".into()],
            },
            SparseChunkSpec {
                first_run: p_run,
                terms: vec!["<http://ex/z_pred_4_3b>".into()],
            },
        ],
    );

    let sid_hi = 1 + (s_run * 4 + 1);
    let pid_hi = p_run * 4 + 1;
    let oid_hi = 1 + (o_run * 4 + 1);
    assert!(sid_hi > u32::MAX as u64);
    assert!(pid_hi > u32::MAX as u64);
    assert!(oid_hi > u32::MAX as u64);

    let triples = vec![(sid_hi, pid_hi, oid_hi), (1, 1, oid_hi)];
    let bytes = build_hybrid_v06([sec0, sec1, sec2, sec3], &triples, PermSet::ALL, 0).unwrap();

    let h = Header06::from_bytes(&bytes).unwrap();
    assert_eq!(h.id_widths, 0b0001_0101);
    assert!(verify(&bytes).unwrap());
    let (_, probs) = rete_core::v06::check_dictionary(&SliceReader::new(&bytes)).unwrap();
    assert!(probs.is_empty(), "{probs:?}");

    let rete = Rete::open(&bytes).unwrap();
    let rows = select_sorted(
        &rete,
        "PREFIX ex: <http://ex/> \
         SELECT ?s ?p ?o WHERE { ?s ?p ?o . FILTER(?p = ex:z_pred_4_3b) }",
    );
    assert_eq!(
        rows,
        vec![vec![
            ("s".into(), "<http://ex/z_subj_4_5b>".into()),
            ("p".into(), "<http://ex/z_pred_4_3b>".into()),
            ("o".into(), "<http://ex/z_obj_6_2b>".into()),
        ]]
    );
}
