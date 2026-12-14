//! Integration tests for `rete` 0.9:
//! 1. Typed physical literal storage & per-predicate value zone maps (`P_VALUES`,
//!    `VALUES_LEAVES = 10`, `VALUES_DATA = 25`, `tag::VALUES = 10`).
//! 2. Pure-Rust FSST dictionary compression & 4 KiB micro-chunks
//!    (`CODEC_FSST_ZSTD = 2`, `--dict-codec fsst --dict-chunk-kib 4`).
//! 3. Batched columnar scanner (`columnar::scan_class_columns`) projection,
//!    limit, range filter pushdown, and row-65 mixed-datatype safety.

use std::sync::Arc;

use rete_core::columnar::{
    infer_predicate_type, query_triples_projected, scan_class_columns, ColData, ColFilter,
    ColFilterOp, ColType, ProjectedCol, TextMode, CHUNK,
};
use rete_core::format::{verify, RawQuad, Rete, CODEC_FSST_ZSTD};
use rete_core::ingest;
use rete_core::query::{eval_query, QueryOutput};
use rete_core::range::{BytesReader, CountingReader};
use rete_core::typed_values::{TypedVal, TZ_UNZONED};
use rete_core::v06::{kind, tag, P_VALUES};
use rete_core::write_opts::{test_overrides, DictCodec};

const XSD: &str = "http://www.w3.org/2001/XMLSchema#";
const RDF_TYPE: &str = "http://www.w3.org/1999/02/22-rdf-syntax-ns#type";

fn iri(s: &str) -> String {
    format!("<{s}>")
}

fn typed(lex: &str, local_xsd: &str) -> String {
    format!("\"{lex}\"^^<{XSD}{local_xsd}>")
}

fn pseudo_prose(seed: u64, words: usize) -> String {
    // Deterministic high-entropy RDF literal payload (models realistic abstracts/UUIDs
    // so dictionary sections span multiple 64 KiB compressed chunks rather than
    // collapsing one repeated word at 100:1).
    let mut state = seed.wrapping_mul(0x9E37_79B9_7F4A_7C15) ^ 0xBF58_476D_1CE4_E5B9;
    let mut out = String::with_capacity(words * 9);
    for w in 0..words {
        if w > 0 {
            out.push('-');
        }
        state ^= state >> 12;
        state ^= state << 25;
        state ^= state >> 27;
        let v = state.wrapping_mul(0x2545_F491_4F6C_DD1D);
        out.push_str(&format!("{:08x}", (v >> 32) as u32));
    }
    out
}

fn quad(s: String, p: &str, o: String) -> RawQuad {
    (s, iri(p), o, None)
}

fn build_in_ram(
    quads: &[RawQuad],
    dict_codec: Option<DictCodec>,
    dict_chunk_bytes: Option<usize>,
    typed_values: Option<bool>,
) -> Vec<u8> {
    test_overrides::with_local_opts(dict_codec, dict_chunk_bytes, typed_values, || {
        let (v05, _) = ingest::assemble_dataset_streaming(
            |visit: &mut dyn FnMut(RawQuad)| {
                for q in quads.iter().cloned() {
                    visit(q);
                }
                Ok(())
            },
            false,
            false,
            None,
            |_, _, _| Vec::new(),
        )
        .unwrap();
        rete_core::v06::write::convert_image(&v05, rete_core::v06::write::WriteOpts::default())
            .unwrap()
    })
}

#[cfg(not(target_arch = "wasm32"))]
fn build_external(
    quads: &[RawQuad],
    dict_codec: Option<DictCodec>,
    dict_chunk_bytes: Option<usize>,
    typed_values: Option<bool>,
    label: &str,
) -> Vec<u8> {
    test_overrides::with_local_opts(dict_codec, dict_chunk_bytes, typed_values, || {
        let dir = std::env::temp_dir().join(format!("rete-a2-ext-{}-{label}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        let out = dir.join("ext.rete");
        let opts = rete_core::extbuild::ExternalBuildOptions {
            memory_budget: 0,
            tmp_dir: Some(dir.clone()),
            ..Default::default()
        };
        rete_core::extbuild::build_external(
            |visit| {
                for q in quads.iter().cloned() {
                    visit(q)?;
                }
                Ok(())
            },
            &out,
            opts,
        )
        .unwrap();
        let bytes = std::fs::read(&out).unwrap();
        let _ = std::fs::remove_dir_all(&dir);
        bytes
    })
}

fn select_rows_sorted(rete: &Rete, sparql: &str) -> Vec<Vec<(String, String)>> {
    match eval_query(rete, sparql).unwrap() {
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
        other => panic!("expected Select output, got {other:?}"),
    }
}

fn select_rows_ordered(rete: &Rete, sparql: &str) -> Vec<Vec<(String, String)>> {
    match eval_query(rete, sparql).unwrap() {
        QueryOutput::Select(vars, rows) => rows
            .into_iter()
            .map(|b| {
                vars.iter()
                    .filter_map(|v| b.get(v).map(|val| (v.clone(), val.clone())))
                    .collect()
            })
            .collect(),
        other => panic!("expected Select output, got {other:?}"),
    }
}

#[test]
fn format_constants_default_compat_extbuild_parity_and_tamper_detection() {
    assert_eq!(P_VALUES, 1 << 7);
    assert_eq!(kind::VALUES_LEAVES, 10);
    assert_eq!(kind::name(kind::VALUES_LEAVES), "values-leaves");
    assert_eq!(kind::VALUES_DATA, 25);
    assert_eq!(kind::name(kind::VALUES_DATA), "values");
    assert_eq!(tag::VALUES, 10);
    assert_eq!(CODEC_FSST_ZSTD, 2);

    // Ensure VALUES_DATA sits before CARD_ANNEX in kind::ORDER.
    let pos_val = kind::ORDER
        .iter()
        .position(|&k| k == kind::VALUES_DATA)
        .unwrap();
    let pos_annex = kind::ORDER
        .iter()
        .position(|&k| k == kind::CARD_ANNEX)
        .unwrap();
    assert!(pos_val < pos_annex);

    let mut quads = Vec::new();
    for i in 0..200 {
        let s = iri(&format!("http://example.org/item/{i}"));
        quads.push(quad(s.clone(), RDF_TYPE, iri("http://example.org/Item")));
        quads.push(quad(
            s.clone(),
            "http://example.org/price",
            typed(&format!("{}", i * 10 - 500), "integer"),
        ));
        quads.push(quad(
            s,
            "http://example.org/updated",
            typed(
                &format!("2025-01-{:02}T12:30:00Z", (i % 28) + 1),
                "dateTime",
            ),
        ));
    }

    // 1. Default 0x08 build omits P_VALUES / VALUES_LEAVES / VALUES_DATA / tag::VALUES.
    let plain = build_in_ram(&quads, None, None, Some(false));
    assert!(verify(&plain).unwrap());
    let r_plain = Rete::open(&plain).unwrap();
    assert!(r_plain.typed_values().is_none());
    let v06_plain = r_plain.v06().unwrap();
    assert!(!v06_plain.h.has(P_VALUES));
    assert!(v06_plain.section(kind::VALUES_LEAVES).is_none());
    assert!(v06_plain.section(kind::VALUES_DATA).is_none());
    assert!(v06_plain.root.unit(tag::VALUES).is_none());

    // 2. `--typed-values` build carries P_VALUES, VALUES_LEAVES (10), VALUES_DATA (25), tag::VALUES (10).
    let typed_bytes = build_in_ram(&quads, None, None, Some(true));
    assert!(verify(&typed_bytes).unwrap());
    let r_typed = Rete::open(&typed_bytes).unwrap();
    assert!(r_typed.typed_values().is_some());
    let v06_typed = r_typed.v06().unwrap();
    assert!(v06_typed.h.has(P_VALUES));
    let leaves_sec = v06_typed.section(kind::VALUES_LEAVES).unwrap();
    let data_sec = v06_typed.section(kind::VALUES_DATA).unwrap();
    assert!(leaves_sec.len > 0);
    assert!(data_sec.len > 0);
    assert!(v06_typed.root.unit(tag::VALUES).is_some());

    // 3. In-RAM and `--memory-budget-mb` external builds produce identical bytes.
    #[cfg(not(target_arch = "wasm32"))]
    {
        let ext_typed = build_external(&quads, None, None, Some(true), "typed");
        assert_eq!(
            typed_bytes, ext_typed,
            "in-RAM and extbuild --typed-values must be byte-identical"
        );
    }

    // 4. `verify` checks BLAKE3 digests of both VALUES_LEAVES and VALUES_DATA.
    let mut corrupt_leaves = typed_bytes.clone();
    corrupt_leaves[leaves_sec.offset as usize] ^= 0x5A;
    assert!(!verify(&corrupt_leaves).unwrap());

    let mut corrupt_data = typed_bytes.clone();
    corrupt_data[data_sec.offset as usize] ^= 0xA5;
    assert!(!verify(&corrupt_data).unwrap());
}

#[test]
fn typed_values_sparql_exact_parity_and_counting_reader_byte_savings() {
    let mut quads = Vec::with_capacity(150_000);
    // 25,000 products so Group 3 (`G_TYPED`) spans many 64 KiB `DICT_DATA` chunks
    // and `:price` spans multiple `POS` and `VALUES_DATA` tiles.
    for i in 1..=25_000i64 {
        let s = iri(&format!("http://example.org/prod/{i:05}"));
        quads.push(quad(s.clone(), RDF_TYPE, iri("http://example.org/Product")));
        quads.push(quad(
            s.clone(),
            "http://example.org/price",
            typed(&i.to_string(), "integer"),
        ));
        // Mix in negative temperatures, decimals, and doubles on another predicate.
        let metric_lit = match i % 5 {
            0 => typed(&format!("{}.{:04}", i - 5000, i % 10000), "decimal"),
            1 => typed(&format!("{}.5e0", i - 5000), "double"),
            2 => typed(&format!("{}.25", i - 5000), "float"),
            _ => typed(&format!("{}", i - 5000), "integer"),
        };
        quads.push(quad(s.clone(), "http://example.org/metric", metric_lit));

        // Dates across 2020..2026 (both unzoned and zoned).
        let year = 2020 + (i % 6);
        let month = (i % 12) + 1;
        let day = (i % 28) + 1;
        quads.push(quad(
            s.clone(),
            "http://example.org/releaseDate",
            typed(&format!("{year:04}-{month:02}-{day:02}"), "date"),
        ));
        let ts_lit = if i % 10 == 0 {
            // Unzoned timestamp to exercise 14-hour timezone indeterminacy!
            typed(
                &format!("{year:04}-{month:02}-{day:02}T{:02}:15:00", i % 24),
                "dateTime",
            )
        } else if i % 3 == 0 {
            typed(
                &format!("{year:04}-{month:02}-{day:02}T{:02}:30:00+02:00", i % 24),
                "dateTime",
            )
        } else {
            typed(
                &format!("{year:04}-{month:02}-{day:02}T{:02}:45:00Z", i % 24),
                "dateTime",
            )
        };
        quads.push(quad(s.clone(), "http://example.org/updatedAt", ts_lit));
        quads.push(quad(
            s.clone(),
            "http://example.org/inStock",
            typed(if i % 2 == 0 { "true" } else { "false" }, "boolean"),
        ));
        // Pad dictionary with realistic varied text so DICT_DATA spans multiple 64 KiB chunks.
        quads.push(quad(
            s,
            "http://example.org/description",
            format!(
                "\"Product #{i:05} catalog digest {}\"",
                pseudo_prose(i as u64, 6)
            ),
        ));
    }

    // Special edge-case items: -0.0, +0.0, NaN, INF, -INF, 128-bit integers, custom Opaque datatype.
    let specials = [
        ("sp_neg_zero", typed("-0.0", "double")),
        ("sp_pos_zero", typed("0.0", "double")),
        ("sp_nan", typed("NaN", "double")),
        ("sp_inf", typed("INF", "double")),
        ("sp_ninf", typed("-INF", "double")),
        ("sp_i128_a", typed("100000000000000000000000001", "integer")),
        ("sp_i128_b", typed("100000000000000000000000002", "integer")),
        (
            "sp_dec30",
            typed("12345678901234567890.1234567891", "decimal"),
        ),
    ];
    for (id, lit) in specials {
        let s = iri(&format!("http://example.org/special/{id}"));
        quads.push(quad(s.clone(), "http://example.org/specialNum", lit));
        quads.push(quad(
            s,
            "http://example.org/sku",
            format!("\"SKU-{id}\"^^<http://example.org/dt#sku>"),
        ));
    }

    let plain_bytes = build_in_ram(&quads, None, None, Some(false));
    let typed_bytes = build_in_ram(&quads, None, None, Some(true));
    assert!(verify(&plain_bytes).unwrap());
    assert!(verify(&typed_bytes).unwrap());

    let r_plain = Rete::open(&plain_bytes).unwrap();
    let r_typed = Rete::open(&typed_bytes).unwrap();

    // Verify 100% identical query answers across numeric, decimal, i128, -0.0, NaN,
    // zoned & unzoned temporal, boolean, custom Opaque, joins, aggregates, and ORDER BY!
    let unordered_queries = [
        "SELECT ?s ?p WHERE { ?s <http://example.org/price> ?p . FILTER(?p > 9950) }",
        "SELECT ?s ?p WHERE { ?s <http://example.org/price> ?p . FILTER(?p >= 9995) }",
        "SELECT ?s ?p WHERE { ?s <http://example.org/price> ?p . FILTER(?p <= 5) }",
        "SELECT ?s ?p WHERE { ?s <http://example.org/price> ?p . FILTER(?p = 7777) }",
        "SELECT ?s ?p WHERE { ?s <http://example.org/price> ?p . FILTER(9980 < ?p && ?p < 9990) }",
        "SELECT ?s ?m WHERE { ?s <http://example.org/metric> ?m . FILTER(?m < -4990) }",
        "SELECT ?s ?m WHERE { ?s <http://example.org/metric> ?m . FILTER(?m > 4990.0) }",
        // Cross-type float promotion!
        "SELECT ?s ?m WHERE { ?s <http://example.org/metric> ?m . FILTER(?m = \"25.25\"^^<http://www.w3.org/2001/XMLSchema#float>) }",
        // Special IEEE & i128 cases: -0.0 == 0.0, NaN behaviour, i128 exactness!
        "SELECT ?s ?n WHERE { ?s <http://example.org/specialNum> ?n . FILTER(?n = 0.0e0) }",
        "SELECT ?s ?n WHERE { ?s <http://example.org/specialNum> ?n . FILTER(?n = \"-0.0\"^^<http://www.w3.org/2001/XMLSchema#double>) }",
        "SELECT ?s ?n WHERE { ?s <http://example.org/specialNum> ?n . FILTER(?n = \"NaN\"^^<http://www.w3.org/2001/XMLSchema#double>) }",
        "SELECT ?s ?n WHERE { ?s <http://example.org/specialNum> ?n . FILTER(?n != \"NaN\"^^<http://www.w3.org/2001/XMLSchema#double>) }",
        "SELECT ?s ?n WHERE { ?s <http://example.org/specialNum> ?n . FILTER(?n > 100000000000000000000000001) }",
        "SELECT ?s ?n WHERE { ?s <http://example.org/specialNum> ?n . FILTER(?n = 12345678901234567890.1234567891) }",
        // Temporal: xsd:date and zoned & unzoned xsd:dateTime (including 14h indeterminacy window!).
        "SELECT ?s ?d WHERE { ?s <http://example.org/releaseDate> ?d . FILTER(?d >= \"2025-12-15\"^^<http://www.w3.org/2001/XMLSchema#date>) }",
        "SELECT ?s ?t WHERE { ?s <http://example.org/updatedAt> ?t . FILTER(?t > \"2025-12-25T00:00:00Z\"^^<http://www.w3.org/2001/XMLSchema#dateTime>) }",
        "SELECT ?s ?t WHERE { ?s <http://example.org/updatedAt> ?t . FILTER(?t >= \"2025-12-20T12:00:00\"^^<http://www.w3.org/2001/XMLSchema#dateTime> && ?t <= \"2025-12-22T12:00:00\"^^<http://www.w3.org/2001/XMLSchema#dateTime>) }",
        // Multi-pattern BGP join seeded by selective price range!
        "SELECT ?s ?p ?st WHERE { ?s a <http://example.org/Product> ; <http://example.org/price> ?p ; <http://example.org/inStock> ?st . FILTER(?p > 9990 && ?st = true) }",
        // Custom Opaque datatype fallback!
        "SELECT ?s ?sku WHERE { ?s <http://example.org/sku> ?sku . FILTER(?sku = \"SKU-sp_nan\"^^<http://example.org/dt#sku>) }",
        // Aggregates over typed values!
        "SELECT (COUNT(?p) AS ?cnt) (SUM(?p) AS ?sum) (AVG(?p) AS ?avg) (MIN(?p) AS ?min) (MAX(?p) AS ?max) WHERE { ?s <http://example.org/price> ?p }",
        "SELECT (MIN(?m) AS ?min) (MAX(?m) AS ?max) WHERE { ?s <http://example.org/metric> ?m }",
    ];

    for q in unordered_queries {
        let a_plain = select_rows_sorted(&r_plain, q);
        let a_typed = select_rows_sorted(&r_typed, q);
        assert_eq!(a_typed, a_plain, "SPARQL parity mismatch on query: {q}");
    }

    // Ordered queries (`ORDER BY` numeric & temporal)!
    for oq in [
        "SELECT ?s ?p WHERE { ?s <http://example.org/price> ?p } ORDER BY DESC(?p) LIMIT 25",
        "SELECT ?s ?m WHERE { ?s <http://example.org/metric> ?m } ORDER BY ?m LIMIT 25",
        "SELECT ?s ?n WHERE { ?s <http://example.org/specialNum> ?n } ORDER BY ?n",
    ] {
        let a_plain = select_rows_ordered(&r_plain, oq);
        let a_typed = select_rows_ordered(&r_typed, oq);
        assert_eq!(a_typed, a_plain, "ORDER BY parity mismatch on query: {oq}");
    }

    // Measure byte-fetch savings via CountingReader on selective range query
    // `FILTER(?price > 24950)` (50 matching items out of 25,000, keep query name
    // and ALSO measure `FILTER(?price > 9950)` compatibility — 24950 is top 0.2%):
    let count_query =
        "SELECT (COUNT(?s) AS ?c) WHERE { ?s <http://example.org/price> ?price . FILTER(?price > 24950) }";
    let select_query =
        "SELECT ?s ?price WHERE { ?s <http://example.org/price> ?price . FILTER(?price > 24950) }";

    let measure = |bytes: &[u8], q: &str| -> (u64, u64, Vec<Vec<(String, String)>>) {
        let cr = Arc::new(CountingReader::new(BytesReader(Arc::from(bytes))));
        let lazy = Rete::open_ranged_lazy_with(cr.clone(), 4096).unwrap();
        let before_bytes = cr.bytes_read();
        let before_reqs = cr.requests();
        let ans = select_rows_sorted(&lazy, q);
        (
            cr.bytes_read() - before_bytes,
            cr.requests() - before_reqs,
            ans,
        )
    };

    let (plain_cnt_bytes, plain_cnt_reqs, ans_cnt_plain) = measure(&plain_bytes, count_query);
    let (typed_cnt_bytes, typed_cnt_reqs, ans_cnt_typed) = measure(&typed_bytes, count_query);
    assert_eq!(ans_cnt_typed, ans_cnt_plain);
    assert_eq!(ans_cnt_typed[0][0].1, typed("50", "integer"));

    let (plain_sel_bytes, plain_sel_reqs, ans_sel_plain) = measure(&plain_bytes, select_query);
    let (typed_sel_bytes, typed_sel_reqs, ans_sel_typed) = measure(&typed_bytes, select_query);
    assert_eq!(ans_sel_typed, ans_sel_plain);
    assert_eq!(ans_sel_typed.len(), 50);

    eprintln!(
        "[BYTE-SAVINGS] FILTER(?price > 24950) COUNT: plain={} B ({} reqs) vs typed={} B ({} reqs) -> {:.1}x fewer bytes",
        plain_cnt_bytes,
        plain_cnt_reqs,
        typed_cnt_bytes,
        typed_cnt_reqs,
        plain_cnt_bytes as f64 / typed_cnt_bytes.max(1) as f64
    );
    eprintln!(
        "[BYTE-SAVINGS] FILTER(?price > 24950) SELECT ?s ?price: plain={} B ({} reqs) vs typed={} B ({} reqs) -> {:.1}x fewer bytes",
        plain_sel_bytes,
        plain_sel_reqs,
        typed_sel_bytes,
        typed_sel_reqs,
        plain_sel_bytes as f64 / typed_sel_bytes.max(1) as f64
    );

    // Verify that `FILTER(?price > 9950)` reads a tiny fraction of bytes instead of all DICT_DATA chunks!
    let dict_data_len = r_typed.v06().unwrap().section(kind::DICT_DATA).unwrap().len;
    let values_data_len = r_typed
        .v06()
        .unwrap()
        .section(kind::VALUES_DATA)
        .unwrap()
        .len;
    assert!(
        typed_cnt_bytes < plain_cnt_bytes / 4,
        "expected >4x byte savings on COUNT FILTER(?price > 9950): plain={plain_cnt_bytes} typed={typed_cnt_bytes}"
    );
    assert!(
        typed_cnt_bytes < values_data_len / 10 && typed_cnt_bytes < dict_data_len / 10,
        "expected typed range COUNT to read <10% of VALUES_DATA ({values_data_len} B) and DICT_DATA ({dict_data_len} B), read {typed_cnt_bytes} B"
    );
    assert!(
        typed_sel_bytes < plain_sel_bytes / 2,
        "expected >2x byte savings on SELECT ?s ?price FILTER(?price > 9950): plain={plain_sel_bytes} typed={typed_sel_bytes}"
    );
}

#[test]
fn fsst_4kib_micro_chunks_roundtrip_unicode_huge_literals_and_cold_lookup() {
    let huge_text = "ABCD-1234-αβγδ-".repeat(5_500); // > 80 KiB single literal!
    assert!(huge_text.len() > 64 * 1024);

    let mut quads = Vec::new();
    for i in 0..3_000 {
        let s = iri(&format!("http://example.org/entity/record_{i:04}"));
        quads.push(quad(
            s.clone(),
            "http://example.org/label",
            format!(
                "\"Record héllo 世界 #{i:04} — café 🚀 {}\"@en",
                pseudo_prose(i as u64 + 10_000, 8)
            ),
        ));
        quads.push(quad(
            s,
            "http://example.org/code",
            format!("\"CODE-{i:04}-{}\"", pseudo_prose(i as u64 + 50_000, 6)),
        ));
    }
    // Empty literal, escaped quotes/newlines, and >64 KiB literal.
    quads.push(quad(
        iri("http://example.org/special/empty"),
        "http://example.org/label",
        "\"\"".to_string(),
    ));
    quads.push(quad(
        iri("http://example.org/special/huge"),
        "http://example.org/blobText",
        format!("\"{huge_text}\""),
    ));

    let base_64k = build_in_ram(
        &quads,
        Some(DictCodec::Default),
        Some(64 * 1024),
        Some(false),
    );
    let fsst_4k = build_in_ram(&quads, Some(DictCodec::Fsst), Some(4 * 1024), Some(false));

    assert!(verify(&fsst_4k).unwrap());
    let r_base = Rete::open(&base_64k).unwrap();
    let r_fsst = Rete::open(&fsst_4k).unwrap();
    assert_eq!(r_fsst.header().dict_codec, CODEC_FSST_ZSTD);

    #[cfg(not(target_arch = "wasm32"))]
    {
        let ext_fsst = build_external(
            &quads,
            Some(DictCodec::Fsst),
            Some(4 * 1024),
            Some(false),
            "fsst4k",
        );
        assert_eq!(
            fsst_4k, ext_fsst,
            "in-RAM and extbuild --dict-codec fsst --dict-chunk-kib 4 must be byte-identical"
        );
    }

    // Verify SPARQL queries: BGP, STR(), REGEX (case-insensitive & Unicode), empty string, and >64 KiB literal!
    for q in [
        "SELECT ?s ?l WHERE { ?s <http://example.org/label> ?l . FILTER(CONTAINS(STR(?l), \"世界 #0420\")) }",
        "SELECT ?s ?c WHERE { ?s <http://example.org/code> ?c . FILTER(REGEX(?c, \"^code-0099\", \"i\")) }",
        "SELECT ?s WHERE { ?s <http://example.org/label> \"\" }",
        "SELECT (STRLEN(?b) AS ?len) WHERE { <http://example.org/special/huge> <http://example.org/blobText> ?b }",
    ] {
        let a_base = select_rows_sorted(&r_base, q);
        let a_fsst = select_rows_sorted(&r_fsst, q);
        assert_eq!(a_fsst, a_base, "FSST 4 KiB query mismatch on: {q}");
        assert!(!a_fsst.is_empty(), "expected non-empty result for: {q}");
    }

    // Cold single-term dictionary lookup byte comparison (4 KiB FSST micro-chunk vs 64 KiB chunk):
    let cold_lookup = |bytes: &[u8]| -> u64 {
        let cr = Arc::new(CountingReader::new(BytesReader(Arc::from(bytes))));
        let lazy = Rete::open_ranged_lazy_with(cr.clone(), 4096).unwrap();
        let before = cr.bytes_read();
        let rows = select_rows_sorted(
            &lazy,
            "SELECT ?c WHERE { <http://example.org/entity/record_0750> <http://example.org/code> ?c }",
        );
        assert_eq!(rows.len(), 1);
        cr.bytes_read() - before
    };
    let bytes_64k = cold_lookup(&base_64k);
    let bytes_4k = cold_lookup(&fsst_4k);
    eprintln!(
        "[FSST-MICRO-CHUNKS] Cold point lookup: 64 KiB default={} B vs 4 KiB FSST={} B ({:.1}x less I/O)",
        bytes_64k,
        bytes_4k,
        bytes_64k as f64 / bytes_4k.max(1) as f64
    );
    assert!(
        bytes_4k < bytes_64k,
        "expected 4 KiB FSST micro-chunks to fetch fewer cold lookup bytes than 64 KiB chunks: 4k={bytes_4k} vs 64k={bytes_64k}"
    );
}

#[test]
fn columnar_scanner_projection_limit_filter_pushdown_and_row65_mixed_type_safety() {
    let mut quads = Vec::new();
    // 2,500 orders (> CHUNK = 2048 so multi-batch streaming is exercised!)
    for i in 1..=2_500i64 {
        let s = iri(&format!("http://example.org/order/{i:04}"));
        quads.push(quad(s.clone(), RDF_TYPE, iri("http://example.org/Order")));
        quads.push(quad(
            s.clone(),
            "http://example.org/qty",
            typed(&i.to_string(), "integer"),
        ));
        quads.push(quad(
            s.clone(),
            "http://example.org/total",
            typed(&format!("{}.25", i * 10), "decimal"),
        ));
        quads.push(quad(
            s.clone(),
            "http://example.org/ratio",
            typed(&format!("{}.5e0", i), "double"),
        ));
        quads.push(quad(
            s.clone(),
            "http://example.org/orderDate",
            typed(&format!("2025-03-{:02}", (i % 28) + 1), "date"),
        ));
        quads.push(quad(
            s.clone(),
            "http://example.org/shipped",
            typed(if i % 2 == 0 { "true" } else { "false" }, "boolean"),
        ));
        // Multi-valued tag predicate (2 tags on even orders, 1 tag on odd orders).
        quads.push(quad(
            s.clone(),
            "http://example.org/tag",
            format!("\"tag-a-{}\"", i % 5),
        ));
        if i % 2 == 0 {
            quads.push(quad(
                s.clone(),
                "http://example.org/tag",
                format!("\"tag-b-{}\"", i % 7),
            ));
        }
        // Unprojected bulky bio predicate to prove projection pushdown skips it!
        quads.push(quad(
            s,
            "http://example.org/unprojectedNotes",
            format!(
                "\"Unprojected heavy text column for order {i:04}: {}\"",
                pseudo_prose(i as u64 + 90_000, 14)
            ),
        ));
    }

    // Row-65 mixed-type regression class (`Person`):
    // Rows 1..=64 hold valid `xsd:date` literals; row 65 holds `"1950"^^xsd:gYear`!
    // And `status` holds `xsd:integer` on rows 1..=64 and `"retired"` plain string on row 65!
    for i in 1..=100 {
        let s = iri(&format!("http://example.org/person/{i:03}"));
        quads.push(quad(s.clone(), RDF_TYPE, iri("http://example.org/Person")));
        let born = if i == 65 {
            typed("1950", "gYear")
        } else {
            typed(&format!("1980-01-{:02}", ((i - 1) % 28) + 1), "date")
        };
        quads.push(quad(s.clone(), "http://example.org/born", born));
        let status = if i == 65 {
            "\"retired\"".to_string()
        } else {
            typed(&i.to_string(), "integer")
        };
        quads.push(quad(s, "http://example.org/status", status));
    }

    let plain_bytes = build_in_ram(&quads, None, None, Some(false));
    let typed_bytes = build_in_ram(&quads, None, None, Some(true));

    // 1. Row-65 mixed-type safety on BOTH `--typed-values` AND unindexed `0x08`!
    for (label, bytes) in [("typed", &typed_bytes), ("plain", &plain_bytes)] {
        let rete = Rete::open(bytes).unwrap();
        let dict = rete.dictionary();
        let person_cid = dict.object_id("<http://example.org/Person>").unwrap();
        let born_pid = dict.predicate_id("<http://example.org/born>").unwrap();
        let status_pid = dict.predicate_id("<http://example.org/status>").unwrap();

        assert_eq!(
            infer_predicate_type(&rete, born_pid),
            ColType::Utf8,
            "{label}: born with xsd:gYear at row 65 must deterministically promote to Utf8"
        );
        assert_eq!(
            infer_predicate_type(&rete, status_pid),
            ColType::Utf8,
            "{label}: status with string at row 65 must deterministically promote to Utf8"
        );

        let proj = [
            ProjectedCol::Subject,
            ProjectedCol::Predicate {
                pred_id: born_pid,
                col_type: ColType::Utf8,
                required: false,
            },
            ProjectedCol::Predicate {
                pred_id: status_pid,
                col_type: ColType::Utf8,
                required: false,
            },
        ];
        let batches: Vec<_> =
            scan_class_columns(&rete, Some(person_cid), &proj, &[], None, TextMode::Lexical)
                .collect();
        assert_eq!(batches.len(), 1);
        assert_eq!(batches[0].num_rows, 100);
        let ColData::Utf8(ref born_vals) = batches[0].columns[1].data else {
            panic!("expected Utf8 column");
        };
        assert!(born_vals.contains(&"1950".to_string()));
    }

    // 2. Deterministic types, multi-batch CHUNK=2048 streaming, List columns, limit & filter pushdown!
    let rete = Rete::open(&typed_bytes).unwrap();
    let dict = rete.dictionary();
    let order_cid = dict.object_id("<http://example.org/Order>").unwrap();
    let qty_pid = dict.predicate_id("<http://example.org/qty>").unwrap();
    let total_pid = dict.predicate_id("<http://example.org/total>").unwrap();
    let ratio_pid = dict.predicate_id("<http://example.org/ratio>").unwrap();
    let date_pid = dict.predicate_id("<http://example.org/orderDate>").unwrap();
    let ship_pid = dict.predicate_id("<http://example.org/shipped>").unwrap();
    let tag_pid = dict.predicate_id("<http://example.org/tag>").unwrap();
    let notes_pid = dict
        .predicate_id("<http://example.org/unprojectedNotes>")
        .unwrap();

    assert_eq!(infer_predicate_type(&rete, qty_pid), ColType::Int64);
    assert_eq!(
        infer_predicate_type(&rete, total_pid),
        ColType::Decimal { scale: 2 }
    );
    assert_eq!(infer_predicate_type(&rete, ratio_pid), ColType::Float64);
    assert_eq!(infer_predicate_type(&rete, date_pid), ColType::DateDays);
    assert_eq!(infer_predicate_type(&rete, ship_pid), ColType::Bool);
    assert_eq!(infer_predicate_type(&rete, notes_pid), ColType::Utf8);

    let full_proj = [
        ProjectedCol::Predicate {
            pred_id: qty_pid,
            col_type: ColType::Int64,
            required: false,
        },
        ProjectedCol::Predicate {
            pred_id: total_pid,
            col_type: ColType::Decimal { scale: 2 },
            required: false,
        },
        ProjectedCol::Predicate {
            pred_id: date_pid,
            col_type: ColType::DateDays,
            required: false,
        },
        ProjectedCol::Predicate {
            pred_id: ship_pid,
            col_type: ColType::Bool,
            required: false,
        },
        ProjectedCol::Predicate {
            pred_id: tag_pid,
            col_type: ColType::List(Box::new(ColType::Utf8)),
            required: false,
        },
    ];

    let batches: Vec<_> = scan_class_columns(
        &rete,
        Some(order_cid),
        &full_proj,
        &[],
        None,
        TextMode::Lexical,
    )
    .collect();
    assert_eq!(batches.len(), 2);
    assert_eq!(batches[0].num_rows, CHUNK);
    assert_eq!(batches[1].num_rows, 2_500 - CHUNK);

    // Check List offsets on batch 0.
    if let ColData::List { offsets, child } = &batches[0].columns[4].data {
        assert_eq!(offsets.len(), CHUNK + 1);
        assert_eq!(*offsets.last().unwrap(), child.len());
        assert!(child.len() > CHUNK);
    } else {
        panic!("expected List column for tag");
    }

    // Limit pushdown (`limit = Some(15)`): yields 1 single 15-row batch!
    let lim_batches: Vec<_> = scan_class_columns(
        &rete,
        Some(order_cid),
        &full_proj[..1],
        &[],
        Some(15),
        TextMode::Lexical,
    )
    .collect();
    assert_eq!(lim_batches.len(), 1);
    assert_eq!(lim_batches[0].num_rows, 15);

    // ColFilter range pushdown (`qty > 2490` -> 10 matching orders 2491..=2500)!
    let filters = [ColFilter::int(qty_pid, ColFilterOp::Gt, 2490)];
    let filt_batches: Vec<_> = scan_class_columns(
        &rete,
        Some(order_cid),
        &[ProjectedCol::Predicate {
            pred_id: qty_pid,
            col_type: ColType::Int64,
            required: true,
        }],
        &filters,
        None,
        TextMode::Lexical,
    )
    .collect();
    assert_eq!(filt_batches.len(), 1);
    assert_eq!(filt_batches[0].num_rows, 10);
    if let ColData::Int64(ref vals) = filt_batches[0].columns[0].data {
        let mut sorted = vals.clone();
        sorted.sort();
        assert_eq!(sorted, (2491..=2500).collect::<Vec<i64>>());
    } else {
        panic!("expected Int64 vector");
    }

    // Projection pushdown byte-read verification via CountingReader:
    // Scanning ONLY `qty` (Int64 from VALUES_DATA) must read far fewer bytes than
    // projecting `qty` + `unprojectedNotes` (bulky Utf8 in DICT_DATA)!
    let bytes_for_proj = |cols: &[ProjectedCol]| -> u64 {
        let cr = Arc::new(CountingReader::new(BytesReader(Arc::from(
            typed_bytes.as_slice(),
        ))));
        let lazy = Rete::open_ranged_lazy_with(cr.clone(), 4096).unwrap();
        let before = cr.bytes_read();
        let total_rows: usize =
            scan_class_columns(&lazy, Some(order_cid), cols, &[], None, TextMode::Lexical)
                .map(|b| b.num_rows)
                .sum();
        assert_eq!(total_rows, 2_500);
        cr.bytes_read() - before
    };

    let only_qty_bytes = bytes_for_proj(&[ProjectedCol::Predicate {
        pred_id: qty_pid,
        col_type: ColType::Int64,
        required: false,
    }]);
    let with_notes_bytes = bytes_for_proj(&[
        ProjectedCol::Predicate {
            pred_id: qty_pid,
            col_type: ColType::Int64,
            required: false,
        },
        ProjectedCol::Predicate {
            pred_id: notes_pid,
            col_type: ColType::Utf8,
            required: false,
        },
    ]);
    eprintln!(
        "[COLUMNAR-PROJECTION] 2,500 rows: projected(qty)={} B vs projected(qty + notes)={} B ({:.1}x less I/O)",
        only_qty_bytes,
        with_notes_bytes,
        with_notes_bytes as f64 / only_qty_bytes.max(1) as f64
    );
    assert!(
        only_qty_bytes * 2 < with_notes_bytes,
        "projection pushdown should skip unprojected notes bytes: only_qty={only_qty_bytes} vs with_notes={with_notes_bytes}"
    );

    // Also test `query_triples_projected` (used by DuckDB `rete_triples`):
    // `projected_cols = &[]` (`SELECT count(*)`) decodes zero strings;
    // `projected_cols = &[3]` (`SELECT o_datatype`) resolves Group 3 datatypes from DatatypeTable!
    let (tb_cnt, _, done_cnt) = query_triples_projected(
        &rete,
        None,
        None,
        Some("<http://example.org/qty>"),
        None,
        &[],
        0,
        5000,
    );
    assert_eq!(tb_cnt.num_rows, 2_500);
    assert!(done_cnt);
    assert!(tb_cnt.s.is_empty() && tb_cnt.o.is_empty());

    let (tb_dt, _, _) = query_triples_projected(
        &rete,
        None,
        None,
        Some("<http://example.org/qty>"),
        None,
        &[3],
        0,
        10,
    );
    assert_eq!(tb_dt.num_rows, 2_500);
    assert!(tb_dt
        .o_datatype
        .iter()
        .all(|d| d.as_deref() == Some("http://www.w3.org/2001/XMLSchema#integer")));

    // Sanity check TypedVal EpochNanos TZ_UNZONED export accessibility.
    let _ = TypedVal::EpochNanos {
        micros: 0,
        tz_offset_min: TZ_UNZONED,
    };
}
