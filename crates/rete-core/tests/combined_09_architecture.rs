//! Cross-feature integration test suite for the unified `rete` 0.9 format &
//! physical encoding architecture (`feat/0.9-format-encoding-architecture`).
//!
//! Verifies:
//! 1. The Master Binary Constant Table in `rete_core::v06` (version bytes,
//!    header flags, `presence` bits, front/data `kind`s and `kind::ORDER`,
//!    unit-root `tag`s, `CODEC_FSST_ZSTD = 2`, and header byte 77 `id_widths`).
//! 2. A single `.rete` file built with **all** 0.9 sections combined
//!    (`--typed-values`, `--dict-codec fsst --dict-chunk-kib 4`,
//!    `--spatial-index`, `--vector-index`, `--csr`, `--blobs`, `--blobs-dir`,
//!    quoted triple terms + `--elide-triple-term-strings`, and
//!    `--subject-layout shape --permutations 2`) across BOTH in-RAM and
//!    `--memory-budget-mb 64` external builds:
//!    - passes `verify`, `verify_ranged`, and `v06::parts::from_v06` ->
//!      `v06::write::assemble` round-trip verification;
//!    - answers SPARQL numeric `FILTER` / `ORDER BY` / `MIN` & `MAX` aggregates,
//!      GeoSPARQL (`geof:sfIntersects`, `geof:sfWithin`, `geof:distance`),
//!      vector ANN (`fn#nearest`), 64-bit & 32-bit paged CSR (`edges::csr_u64`,
//!      `edges::csr`), RDF-star / RDF 1.2 `SUBJECT` / `PREDICATE` / `OBJECT` /
//!      `TRIPLE` / `isTRIPLE`, multi-predicate `ShapeOrder` star joins (with
//!      `SPO` completely omitted), batched columnar scanning, and streamable
//!      blobs identically to a baseline `0x08` 6-permutation file.

use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, Mutex};

use rete_core::blob::{b64_encode_into, FILE_DT};
use rete_core::build_record::finish_in_ram_with;
use rete_core::columnar::{
    scan_class_columns, ColData, ColFilter, ColFilterOp, ColType, ProjectedCol, TextMode,
};
use rete_core::csr_section::CsrBuildOpts;
use rete_core::derived::DeriveOpts;
use rete_core::edges::{self, CsrOpts, Direction, EdgeSpec, IdSpace};
use rete_core::extbuild::{build_external, ExternalBuildOptions};
use rete_core::ingest::{try_assemble_dataset_opts, AssembleOptions, GraphLayout, RawQuad};
use rete_core::v06::open::read_front;
use rete_core::v06::write::WriteOpts;
use rete_core::v06::{
    self, id_widths_for, id_widths_valid, kind, role_is_u64, tag, F_BLOBS, F_FEATURES, F_KNOWN,
    F_QUOTED, P_CSR, P_SHAPES, P_SPATIAL, P_TRIPLE_TERMS, P_VALUES, P_VECTORS, VERSION, VERSION_09,
};
use rete_core::vector_index::{VectorIndexOptions, VectorMetric, VectorQuant};
use rete_core::write_opts::{self, DictCodec, ShapeOpts, WriteOptions};
use rete_core::{
    eval_query, verify, verify_ranged, BytesReader, CountingReader, PermSet, QueryOutput, Rete,
    SliceReader, CODEC_FSST_ZSTD,
};

static BUILD_LOCK: Mutex<()> = Mutex::new(());
static TEMP_SEQ: AtomicU64 = AtomicU64::new(0);

const RDF_TYPE: &str = "<http://www.w3.org/1999/02/22-rdf-syntax-ns#type>";
const RDFS_LABEL: &str = "<http://www.w3.org/2000/01/rdf-schema#label>";
const GEO_AS_WKT: &str = "<http://www.opengis.net/ont/geosparql#asWKT>";
const WKT_DT: &str = "http://www.opengis.net/ont/geosparql#wktLiteral";
const VEC_DT: &str = "https://w3id.org/rete/ns#vector";
const XSD: &str = "http://www.w3.org/2001/XMLSchema#";

struct TempDir(PathBuf);

impl TempDir {
    fn new(label: &str) -> Self {
        let id = TEMP_SEQ.fetch_add(1, Ordering::Relaxed);
        let dir = std::env::temp_dir().join(format!(
            "rete-combined09-{label}-{}-{id}",
            std::process::id()
        ));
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

/// RAII guard restoring process-wide `write_opts` globals even on panic.
struct ProcessWriteGuard {
    prev_opts: WriteOptions,
    prev_codec: DictCodec,
    prev_typed: bool,
    prev_shapes: Option<ShapeOpts>,
    prev_elide_tt: bool,
}

impl ProcessWriteGuard {
    fn new(
        dict_codec: DictCodec,
        dict_chunk_bytes: usize,
        typed_values: bool,
        shapes: Option<ShapeOpts>,
        elide_tt: bool,
    ) -> Self {
        let prev_opts = write_opts::write_options();
        let prev_codec = write_opts::dict_codec();
        let prev_typed = write_opts::typed_values();
        let prev_shapes = write_opts::shapes();
        let prev_elide_tt = write_opts::elide_triple_term_strings();

        let mut next = prev_opts;
        next.dict_chunk_budget = dict_chunk_bytes;
        write_opts::set_write_options(next);
        write_opts::set_dict_codec(dict_codec);
        write_opts::set_typed_values(typed_values);
        write_opts::set_shapes(shapes);
        write_opts::set_elide_triple_term_strings(elide_tt);

        Self {
            prev_opts,
            prev_codec,
            prev_typed,
            prev_shapes,
            prev_elide_tt,
        }
    }
}

impl Drop for ProcessWriteGuard {
    fn drop(&mut self) {
        write_opts::set_write_options(self.prev_opts);
        write_opts::set_dict_codec(self.prev_codec);
        write_opts::set_typed_values(self.prev_typed);
        write_opts::set_shapes(self.prev_shapes);
        write_opts::set_elide_triple_term_strings(self.prev_elide_tt);
    }
}

fn select_sorted(rete: &Rete, sparql: &str) -> Vec<Vec<(String, String)>> {
    match eval_query(rete, sparql).unwrap_or_else(|e| panic!("SPARQL failed `{sparql}`: {e}")) {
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
        other => panic!("expected Select for `{sparql}`, got {other:?}"),
    }
}

fn select_ordered(rete: &Rete, sparql: &str) -> Vec<Vec<(String, String)>> {
    match eval_query(rete, sparql).unwrap_or_else(|e| panic!("SPARQL failed `{sparql}`: {e}")) {
        QueryOutput::Select(vars, rows) => rows
            .into_iter()
            .map(|b| {
                vars.iter()
                    .filter_map(|v| b.get(v).map(|val| (v.clone(), val.clone())))
                    .collect()
            })
            .collect(),
        other => panic!("expected Select for `{sparql}`, got {other:?}"),
    }
}

fn make_unit_vec16(cluster: usize, idx: usize) -> Vec<f32> {
    let mut v = vec![0.02f32; 16];
    let primary = cluster % 16;
    let secondary = (cluster * 3 + 5) % 16;
    v[primary] = 1.0;
    v[secondary] = 0.25 + ((idx % 7) as f32) * 0.01;
    let norm: f32 = v.iter().map(|x| x * x).sum::<f32>().sqrt();
    for x in &mut v {
        *x /= norm;
    }
    v
}

fn fmt_vec_json(v: &[f32]) -> String {
    let parts: Vec<String> = v.iter().map(|x| format!("{x:.6}")).collect();
    format!("[{}]", parts.join(","))
}

/// Build a unified dataset exercising every 0.9 subsystem simultaneously.
fn build_multimodal_dataset(assets_dir: &Path) -> (Vec<RawQuad>, Vec<u8>, Vec<f32>) {
    // Write a 24 KiB PNG-headed binary file for `--blobs-dir` (`ns#file`) ingestion.
    let mut png_bytes = vec![0x89, b'P', b'N', b'G', 0x0D, 0x0A, 0x1A, 0x0A];
    for i in 0..(24 * 1024) {
        png_bytes.push(((i * 37 + 11) & 0xFF) as u8);
    }
    std::fs::write(assets_dir.join("sensor.png"), &png_bytes).unwrap();

    // Also include an inline base64 JPEG blob (>= 16 KiB) for `--blobs`.
    let mut jpg_bytes = vec![0xFF, 0xD8, 0xFF, 0xE0];
    for i in 0..(18 * 1024) {
        jpg_bytes.push(((i * 53 + 7) & 0xFF) as u8);
    }
    let mut jpg_b64 = String::new();
    b64_encode_into(&jpg_bytes, &mut jpg_b64);

    let n = 180usize;
    let mut quads: Vec<RawQuad> = Vec::new();
    let target_vec = make_unit_vec16(3, 0);

    for i in 0..n {
        let s = format!("<http://ex/station/{i:04}>");
        let cat = match i % 3 {
            0 => "<http://ex/CatA>",
            1 => "<http://ex/CatB>",
            _ => "<http://ex/CatC>",
        };
        quads.push((
            s.clone(),
            RDF_TYPE.into(),
            "<http://ex/Station>".into(),
            None,
        ));
        quads.push((s.clone(), "<http://ex/category>".into(), cat.into(), None));
        quads.push((
            s.clone(),
            RDFS_LABEL.into(),
            format!("\"Station {i:04} telemetry node\""),
            None,
        ));
        quads.push((
            s.clone(),
            "<http://ex/code>".into(),
            format!("\"ST-{i:04}\""),
            None,
        ));
        // Typed numeric & datetime literals (`P_VALUES` + columnar scanner).
        quads.push((
            s.clone(),
            "<http://ex/rank>".into(),
            format!("\"{}\"^^<{XSD}integer>", (i as i64) * 5 - 100),
            None,
        ));
        let temp_tenths = 150 + (i as i64) * 3;
        quads.push((
            s.clone(),
            "<http://ex/reading>".into(),
            format!(
                "\"{}.{}\"^^<{XSD}decimal>",
                temp_tenths / 10,
                temp_tenths % 10
            ),
            None,
        ));
        quads.push((
            s.clone(),
            "<http://ex/recordedAt>".into(),
            format!("\"2026-06-{:02}T12:00:00Z\"^^<{XSD}dateTime>", (i % 28) + 1),
            None,
        ));

        // Node-to-node directed edges (`P_CSR` + `ShapeOrder` star joins).
        let next1 = format!("<http://ex/station/{:04}>", (i + 1) % n);
        let next2 = format!("<http://ex/station/{:04}>", (i + 7) % n);
        quads.push((s.clone(), "<http://ex/linksTo>".into(), next1.clone(), None));
        if i % 2 == 0 {
            quads.push((s.clone(), "<http://ex/backupFor>".into(), next2, None));
        }

        // Spatial WKT geometries (`P_SPATIAL`): cluster first 15 stations in Paris
        // `[2.30..2.40, 48.80..48.90]`, spread the rest elsewhere in Europe/Americas.
        let (lon, lat) = if i < 15 {
            (2.31 + (i as f64) * 0.004, 48.82 + (i as f64) * 0.004)
        } else {
            (-70.0 + (i as f64) * 0.7, -20.0 + ((i % 45) as f64) * 1.1)
        };
        quads.push((
            s.clone(),
            GEO_AS_WKT.into(),
            format!("\"POINT({lon:.5} {lat:.5})\"^^<{WKT_DT}>"),
            None,
        ));

        // 16-dim unit embedding vectors (`P_VECTORS`).
        let vec_vals = if i == 42 {
            target_vec.clone()
        } else {
            make_unit_vec16(i % 8, i)
        };
        quads.push((
            s.clone(),
            "<http://ex/embedding>".into(),
            format!("\"{}\"^^<{VEC_DT}>", fmt_vec_json(&vec_vals)),
            None,
        ));

        // Quoted triple terms (`P_TRIPLE_TERMS` + `0x09` Group 4 string elision),
        // including nested quoted triple annotations on every 15th station.
        if i % 10 == 0 {
            let qt = format!("<<{s} <http://ex/linksTo> {next1}>>");
            quads.push((
                qt.clone(),
                "<http://ex/confidence>".into(),
                format!("\"0.{:02}\"^^<{XSD}decimal>", 80 + (i / 10)),
                None,
            ));
            quads.push((
                format!("<http://ex/claim/{i:04}>"),
                "<http://www.w3.org/1999/02/22-rdf-syntax-ns#reifies>".into(),
                qt.clone(),
                None,
            ));
            if i % 30 == 0 {
                let nested = format!("<<{qt} <http://ex/verifiedBy> <http://ex/auditor/{i:04}>>>");
                quads.push((
                    nested,
                    "<http://ex/auditStamp>".into(),
                    "\"approved\"".into(),
                    None,
                ));
            }
        }

        // Named-graph provenance quad (verifies `QUAD_DATA` coexists cleanly and
        // does not leak into default-graph `P_CSR`).
        if i % 20 == 0 {
            quads.push((
                s.clone(),
                "<http://ex/ extraNote>".replace(' ', ""),
                format!("\"named-{i}\""),
                Some("<http://ex/graph/meta>".into()),
            ));
        }
    }

    // Attach external file (`--blobs-dir`) and inline base64 file (`--blobs`), each twice to test dedup.
    for idx in [0usize, 1usize] {
        let s = format!("<http://ex/station/{idx:04}>");
        quads.push((
            s.clone(),
            "<http://ex/diagram>".into(),
            format!("\"sensor.png\"^^<{FILE_DT}>"),
            None,
        ));
        quads.push((
            s,
            "<http://ex/snapshot>".into(),
            format!("\"{jpg_b64}\"^^<{XSD}base64Binary>"),
            None,
        ));
    }

    (quads, png_bytes, target_vec)
}

#[test]
fn master_binary_constant_table_is_intact() {
    assert_eq!(VERSION, 0x08);
    assert_eq!(VERSION_09, 0x09);
    for v in 0x06..=0x09 {
        assert!(v06::reads(v), "v06::reads must accept 0x{v:02x}");
    }
    assert!(!v06::reads(0x05));
    assert!(!v06::reads(0x0A));

    // Header flags (`F_FEATURES = 0x80` preserved from #639; `0x09` shapes use `P_SHAPES`)
    assert_eq!(F_FEATURES, 0x80);
    assert_eq!(F_KNOWN, 0xFF);

    // Presence bits
    assert_eq!(P_VALUES, 1 << 7);
    assert_eq!(P_SPATIAL, 1 << 8);
    assert_eq!(P_VECTORS, 1 << 9);
    assert_eq!(P_CSR, 1 << 10);
    assert_eq!(P_TRIPLE_TERMS, 1 << 11);
    assert_eq!(P_SHAPES, 1 << 12);

    // Front section kinds (< 16, before DICT_DATA = 16)
    assert_eq!(kind::SEAL, 9);
    assert_eq!(kind::VALUES_LEAVES, 10);
    assert_eq!(kind::SPATIAL_LEAVES, 11);
    assert_eq!(kind::VECTOR_LEAVES, 12);
    assert_eq!(kind::CSR_LEAVES, 13);
    assert_eq!(kind::SHAPE_LEAVES, 14);
    assert_eq!(kind::name(kind::SEAL), "seal");
    assert_eq!(kind::name(kind::VALUES_LEAVES), "values-leaves");
    assert_eq!(kind::name(kind::SPATIAL_LEAVES), "spatial-leaves");
    assert_eq!(kind::name(kind::VECTOR_LEAVES), "vector-leaves");
    assert_eq!(kind::name(kind::CSR_LEAVES), "csr-leaves");
    assert_eq!(kind::name(kind::SHAPE_LEAVES), "shape-leaves");

    // Data section kinds (>= 16, after BLOB_DATA = 24 and before CARD_ANNEX = 22)
    assert_eq!(kind::VALUES_DATA, 25);
    assert_eq!(kind::SPATIAL_DATA, 26);
    assert_eq!(kind::VECTOR_DATA, 27);
    assert_eq!(kind::CSR_DATA, 28);
    assert_eq!(kind::TRIPLE_TERMS_DATA, 29);
    assert_eq!(kind::SHAPE_DATA, 30);
    assert_eq!(kind::name(kind::VALUES_DATA), "values");
    assert_eq!(kind::name(kind::SPATIAL_DATA), "spatial");
    assert_eq!(kind::name(kind::VECTOR_DATA), "vector");
    assert_eq!(kind::name(kind::CSR_DATA), "csr");
    assert_eq!(kind::name(kind::TRIPLE_TERMS_DATA), "triple-terms");
    assert_eq!(kind::name(kind::SHAPE_DATA), "shape");
    // the blind index of sealed literals (feature `seal-literals-v1`)
    assert_eq!(kind::SEAL_INDEX, 31);
    assert_eq!(kind::name(kind::SEAL_INDEX), "seal-index");

    // Verify exact ordering invariants in `kind::ORDER`.
    let pos_of = |k: u8| {
        kind::ORDER
            .iter()
            .position(|&x| x == k)
            .unwrap_or_else(|| panic!("kind {k} missing from kind::ORDER"))
    };
    let label_root_pos = pos_of(kind::LABEL_ROOT);
    let dict_data_pos = pos_of(kind::DICT_DATA);
    assert!(label_root_pos < dict_data_pos);
    for fk in [
        kind::VALUES_LEAVES,
        kind::SPATIAL_LEAVES,
        kind::VECTOR_LEAVES,
        kind::CSR_LEAVES,
        kind::SHAPE_LEAVES,
    ] {
        assert!(kind::is_front(fk));
        assert!(
            pos_of(fk) < label_root_pos,
            "front kind {} must appear before LABEL_ROOT in kind::ORDER",
            kind::name(fk)
        );
    }
    let blob_pos = pos_of(kind::BLOB_DATA);
    let annex_pos = pos_of(kind::CARD_ANNEX);
    assert_eq!(kind::ORDER.len(), 30);
    assert_eq!(annex_pos, kind::ORDER.len() - 1, "CARD_ANNEX must be last");
    // the seal index sits right after the files its items live in
    assert!(!kind::is_front(kind::SEAL_INDEX));
    assert_eq!(pos_of(kind::SEAL_INDEX), blob_pos + 1);
    let data_chain = [
        kind::VALUES_DATA,
        kind::SPATIAL_DATA,
        kind::VECTOR_DATA,
        kind::CSR_DATA,
        kind::TRIPLE_TERMS_DATA,
        kind::SHAPE_DATA,
    ];
    let mut prev = blob_pos;
    for dk in data_chain {
        assert!(!kind::is_front(dk));
        let p = pos_of(dk);
        assert!(
            p > prev && p < annex_pos,
            "data kind {} out of order in kind::ORDER",
            kind::name(dk)
        );
        prev = p;
    }

    // Unit-root tags
    assert_eq!(tag::FEATURES, 9);
    assert_eq!(tag::VALUES, 10);
    assert_eq!(tag::SPATIAL, 11);
    assert_eq!(tag::VECTORS, 12);
    assert_eq!(tag::CSR, 13);
    assert_eq!(tag::TRIPLE_TERMS, 14);
    assert_eq!(tag::SHAPES, 15);

    // Dictionary FSST codec & header byte 77 `id_widths`
    assert_eq!(CODEC_FSST_ZSTD, 2);
    assert_eq!(id_widths_for([100, 200, 10, 1]).unwrap(), 0);
    let hybrid = id_widths_for([100, 5_000_000_000, 10, 0]).unwrap();
    assert_eq!(hybrid, 0b0000_0100);
    assert!(id_widths_valid(hybrid));
    assert!(!role_is_u64(hybrid, 0));
    assert!(role_is_u64(hybrid, 1));
    assert!(!id_widths_valid(0b0000_0010));
    assert!(!id_widths_valid(0b0000_0011));
}

#[test]
fn combined_all_five_slices_in_one_rete_file_ram_and_ext64() {
    let _serial = BUILD_LOCK.lock().unwrap_or_else(|e| e.into_inner());
    let tmp = TempDir::new("all5");
    let assets_dir = tmp.path().join("assets");
    std::fs::create_dir_all(&assets_dir).unwrap();

    let (quads, png_bytes, target_vec) = build_multimodal_dataset(&assets_dir);

    // 1. Build baseline default `0x08` 6-permutation file (oracle for query & CSR parity;
    // uses `--blobs` + `--blobs-dir` so `ns#file` tokens rewrite to identical `ns#blob` terms).
    let baseline_bytes = {
        let _g = ProcessWriteGuard::new(DictCodec::Default, 64 * 1024, false, None, false);
        let opts = AssembleOptions {
            with_pyramid: false,
            graph_layout: GraphLayout::Quad,
            blobs: Some(16 * 1024),
            blobs_dir: Some(&assets_dir),
            ..AssembleOptions::sectioned()
        };
        let (v05, _) =
            try_assemble_dataset_opts(quads.clone(), &opts, |_, _| Vec::<u8>::new()).unwrap();
        finish_in_ram_with(
            v05,
            None,
            WriteOpts::default().with_derive(Some(DeriveOpts::default())),
        )
        .unwrap()
    };
    assert!(verify(&baseline_bytes).unwrap());
    let baseline = Rete::open(&baseline_bytes).unwrap();

    // 2. Build combined `0x09` file with ALL 5 architecture slices active at once,
    // both in-RAM and via `--memory-budget-mb 64` external build!
    let vec_opts = VectorIndexOptions {
        metric: VectorMetric::Cosine,
        quant: VectorQuant::Sq8,
        predicates: vec!["http://ex/embedding".to_string()],
    };
    let csr_opts = CsrBuildOpts {
        reverse: true,
        ..Default::default()
    };
    let shape_opts = ShapeOpts::default().with_omit_spo(true);

    let (ram_bytes, ext_bytes) = {
        let _g = ProcessWriteGuard::new(DictCodec::Fsst, 4 * 1024, true, Some(shape_opts), true);

        let aopts = AssembleOptions {
            with_pyramid: false,
            perms: PermSet::POS_OSP,
            graph_layout: GraphLayout::Quad,
            blobs: Some(16 * 1024),
            blobs_dir: Some(&assets_dir),
            spatial_index: true,
            vector_index: Some(&vec_opts),
            csr: Some(csr_opts),
            ..AssembleOptions::sectioned()
        };
        let (v05, _) =
            try_assemble_dataset_opts(quads.clone(), &aopts, |_, _| Vec::<u8>::new()).unwrap();
        let ram = finish_in_ram_with(
            v05,
            None,
            WriteOpts::default()
                .with_derive(Some(DeriveOpts::default()))
                .with_shapes(Some(shape_opts))
                .with_typed_values(true)
                .with_elide_triple_term_strings(true)
                .with_csr(Some(csr_opts)),
        )
        .unwrap();

        let ext_out = tmp.path().join("combined-ext64.rete");
        let ext_tmp = tmp.path().join("ext-spill");
        std::fs::create_dir_all(&ext_tmp).unwrap();
        build_external(
            |visit| {
                for q in quads.iter().cloned() {
                    visit(q)?;
                }
                Ok(())
            },
            &ext_out,
            ExternalBuildOptions {
                memory_budget: 64 << 20,
                tmp_dir: Some(ext_tmp),
                perms: PermSet::POS_OSP,
                schema: true,
                graphs: GraphLayout::Quad,
                derive: Some(DeriveOpts::default()),
                blobs: Some(16 * 1024),
                blobs_dir: Some(assets_dir.clone()),
                spatial_index: true,
                vector_index: Some(vec_opts.clone()),
                csr: Some(csr_opts),
                ..Default::default()
            },
        )
        .unwrap();
        let ext = std::fs::read(&ext_out).unwrap();
        (ram, ext)
    };

    for (mode_name, bytes) in [("in-RAM", &ram_bytes), ("ext-64MB", &ext_bytes)] {
        // Structural, section-order, and BLAKE3 digest verification.
        assert!(verify(bytes).unwrap(), "{mode_name}: verify failed");
        assert!(
            verify_ranged(&SliceReader::new(bytes)).unwrap(),
            "{mode_name}: verify_ranged failed"
        );

        let (h, root) = read_front(&SliceReader::new(bytes)).unwrap();
        assert_eq!(h.version, VERSION_09, "{mode_name}: expected 0x09");
        assert!(h.has(P_SHAPES), "{mode_name}: missing P_SHAPES");
        assert_ne!(h.flags & F_BLOBS, 0, "{mode_name}: missing F_BLOBS");
        assert_ne!(h.flags & F_QUOTED, 0, "{mode_name}: missing F_QUOTED");
        assert_eq!(
            h.perm_mask,
            PermSet::POS_OSP.bits(),
            "{mode_name}: expected 2-perm POS+OSP mask 0b000110"
        );
        assert_eq!(
            h.dict_codec, CODEC_FSST_ZSTD,
            "{mode_name}: expected FSST dictionary codec"
        );
        assert_eq!(h.id_widths, 0, "{mode_name}: small graph uses u32 IDs");
        for (bit, bname) in [
            (P_VALUES, "P_VALUES"),
            (P_SPATIAL, "P_SPATIAL"),
            (P_VECTORS, "P_VECTORS"),
            (P_CSR, "P_CSR"),
            (P_TRIPLE_TERMS, "P_TRIPLE_TERMS"),
            (P_SHAPES, "P_SHAPES"),
        ] {
            assert!(h.has(bit), "{mode_name}: missing presence bit {bname}");
        }

        // Verify every unit root and every front/data section is present and strictly ordered.
        for u_tag in [
            tag::DICT,
            tag::INDEX,
            tag::QUAD,
            tag::VALUES,
            tag::SPATIAL,
            tag::VECTORS,
            tag::CSR,
            tag::TRIPLE_TERMS,
            tag::SHAPES,
        ] {
            assert!(
                root.unit(u_tag).is_some(),
                "{mode_name}: missing unit root tag {u_tag}"
            );
        }
        for s_kind in [
            kind::VALUES_LEAVES,
            kind::SPATIAL_LEAVES,
            kind::VECTOR_LEAVES,
            kind::CSR_LEAVES,
            kind::SHAPE_LEAVES,
            kind::BLOB_DATA,
            kind::VALUES_DATA,
            kind::SPATIAL_DATA,
            kind::VECTOR_DATA,
            kind::CSR_DATA,
            kind::TRIPLE_TERMS_DATA,
            kind::SHAPE_DATA,
        ] {
            assert!(
                root.section(s_kind).is_some(),
                "{mode_name}: missing section kind {} ({s_kind})",
                kind::name(s_kind)
            );
        }
        let order_positions: Vec<usize> = root
            .sections
            .iter()
            .map(|s| {
                kind::ORDER
                    .iter()
                    .position(|&k| k == s.kind)
                    .expect("known section kind")
            })
            .collect();
        for w in order_positions.windows(2) {
            assert!(
                w[0] < w[1],
                "{mode_name}: root.sections violates kind::ORDER"
            );
        }

        // Verify `v06::parts::from_v06` -> `v06::write::assemble` lossless round-trip!
        let parts = v06::parts::from_v06(&SliceReader::new(bytes)).unwrap();
        let mut roundtrip = std::io::Cursor::new(Vec::new());
        v06::write::assemble(
            &parts,
            &SliceReader::new(bytes),
            &mut roundtrip,
            WriteOpts::default().with_derive(None),
        )
        .unwrap();
        let rt_bytes = roundtrip.into_inner();
        assert!(
            verify(&rt_bytes).unwrap(),
            "{mode_name}: roundtrip verify failed"
        );

        // Open lazily over a CountingReader (exercising cold HTTP-Range-style faulting).
        let reader = Arc::new(CountingReader::new(BytesReader(Arc::from(
            bytes.as_slice(),
        ))));
        let rete = Rete::open_ranged_lazy_with(reader, 4096).unwrap();
        assert!(rete.typed_values().is_some());
        assert!(rete.has_spatial_index());
        assert!(rete.has_vector_index());
        assert!(rete.has_csr());
        assert!(rete.shape_order().is_some());
        assert!(rete.dictionary().triple_terms().is_some());
        assert!(
            rete.dictionary()
                .triple_terms()
                .unwrap()
                .root()
                .has_any_elided(),
            "{mode_name}: expected elided Group 4 triple-term strings"
        );

        // (A) SPARQL numeric FILTER + ORDER BY + MIN/MAX aggregates (`P_VALUES` pushdown).
        let q_numeric = "PREFIX xsd: <http://www.w3.org/2001/XMLSchema#>
            SELECT ?s ?reading ?rank WHERE {
                ?s <http://ex/reading> ?reading ;
                   <http://ex/rank> ?rank .
                FILTER(?reading >= 35.0 && ?reading <= 42.0 && ?rank > 200)
            }
            ORDER BY DESC(?reading) ?s";
        let num_rows = select_ordered(&rete, q_numeric);
        assert!(!num_rows.is_empty());
        assert_eq!(
            num_rows,
            select_ordered(&baseline, q_numeric),
            "{mode_name}: numeric filter parity"
        );

        let q_agg = "SELECT (MIN(?reading) AS ?minR) (MAX(?reading) AS ?maxR) (MIN(?rank) AS ?minK) (MAX(?rank) AS ?maxK)
            WHERE {
                ?s <http://ex/reading> ?reading ;
                   <http://ex/rank> ?rank .
            }";
        assert_eq!(
            select_sorted(&rete, q_agg),
            select_sorted(&baseline, q_agg),
            "{mode_name}: MIN/MAX aggregate parity"
        );

        // (B) GeoSPARQL spatial queries (`P_SPATIAL` Hilbert R-tree).
        let q_geo_box = "PREFIX geof: <http://www.opengis.net/def/function/geosparql/>
            SELECT ?s ?label WHERE {
                ?s <http://www.opengis.net/ont/geosparql#asWKT> ?g ;
                   <http://www.w3.org/2000/01/rdf-schema#label> ?label .
                FILTER(geof:sfIntersects(
                    ?g,
                    \"POLYGON((2.29 48.80, 2.41 48.80, 2.41 48.91, 2.29 48.91, 2.29 48.80))\"^^<http://www.opengis.net/ont/geosparql#wktLiteral>
                ))
            }";
        let geo_rows = select_sorted(&rete, q_geo_box);
        assert_eq!(
            geo_rows.len(),
            15,
            "{mode_name}: expected 15 Paris stations"
        );
        assert_eq!(
            geo_rows,
            select_sorted(&baseline, q_geo_box),
            "{mode_name}: GeoSPARQL sfIntersects parity"
        );

        let q_geo_dist = "PREFIX geof: <http://www.opengis.net/def/function/geosparql/>
            SELECT ?s WHERE {
                ?s <http://www.opengis.net/ont/geosparql#asWKT> ?g .
                FILTER(geof:distance(
                    ?g,
                    \"POINT(2.33 48.84)\"^^<http://www.opengis.net/ont/geosparql#wktLiteral>,
                    <http://www.opengis.net/def/uom/OGC/1.0/metre>
                ) < 4000)
            }";
        let dist_rows = select_sorted(&rete, q_geo_dist);
        assert!(!dist_rows.is_empty());
        assert_eq!(
            dist_rows,
            select_sorted(&baseline, q_geo_dist),
            "{mode_name}: GeoSPARQL geof:distance parity"
        );

        // (C) Quantized IVF Vector ANN (`P_VECTORS`) joined with `ShapeOrder` attributes.
        let q_vec = format!(
            "SELECT ?s ?score ?code WHERE {{
                (?s ?score) <https://w3id.org/rete/fn#nearest> (\"{}\" 5) .
                ?s a <http://ex/Station> ;
                   <http://ex/code> ?code .
            }}",
            fmt_vec_json(&target_vec)
        );
        let vec_rows = select_ordered(&rete, &q_vec);
        assert_eq!(vec_rows.len(), 5, "{mode_name}: expected top-5 ANN hits");
        assert!(
            vec_rows.iter().any(|r| r
                .iter()
                .any(|(k, v)| k == "s" && v == "<http://ex/station/0042>")),
            "{mode_name}: station/0042 must appear in top-5 nearest results, got {vec_rows:?}"
        );

        // (D) 64-bit & 32-bit Paged CSR (`P_CSR`, `edges::csr_u64` & `edges::csr`).
        for dir in [Direction::Out, Direction::In] {
            for ids in [IdSpace::Dense, IdSpace::Dictionary] {
                let copts = CsrOpts {
                    ids,
                    direction: dir,
                    simple: false,
                };
                let csr64 = edges::csr_u64(&rete, &EdgeSpec::new(), copts).unwrap();
                let base64 = edges::csr_u64(&baseline, &EdgeSpec::new(), copts).unwrap();
                assert!(csr64.rows_in_index_order);
                assert_eq!(csr64.node_count, base64.node_count);
                assert_eq!(csr64.indptr, base64.indptr);
                assert_eq!(csr64.indices, base64.indices);
                assert_eq!(csr64.nodes, base64.nodes);

                let csr32 = edges::csr(&rete, &EdgeSpec::new(), copts).unwrap();
                let base32 = edges::csr(&baseline, &EdgeSpec::new(), copts).unwrap();
                assert_eq!(csr32.indptr, base32.indptr);
                assert_eq!(csr32.indices, base32.indices);
            }
        }

        // (E) Quoted triple terms & `SUBJECT` / `PREDICATE` / `OBJECT` / `TRIPLE` / `isTRIPLE`
        // (`P_TRIPLE_TERMS` with `0x09` Group 4 string elision!).
        let q_tt = "SELECT ?claim ?sub ?pred ?obj ?conf WHERE {
                ?claim <http://www.w3.org/1999/02/22-rdf-syntax-ns#reifies> ?qt .
                ?qt <http://ex/confidence> ?conf .
                FILTER(isTRIPLE(?qt))
                BIND(SUBJECT(?qt) AS ?sub)
                BIND(PREDICATE(?qt) AS ?pred)
                BIND(OBJECT(?qt) AS ?obj)
                FILTER(TRIPLE(?sub, ?pred, ?obj) = ?qt)
            }";
        let tt_rows = select_sorted(&rete, q_tt);
        assert_eq!(tt_rows.len(), 18, "{mode_name}: expected 18 reified claims");
        assert_eq!(
            tt_rows,
            select_sorted(&baseline, q_tt),
            "{mode_name}: quoted triple-term SPARQL parity"
        );

        let q_nested_tt = "SELECT ?outer ?innerSub ?stamp WHERE {
                ?outer <http://ex/auditStamp> ?stamp .
                FILTER(isTRIPLE(?outer))
                BIND(SUBJECT(?outer) AS ?inner)
                FILTER(isTRIPLE(?inner))
                BIND(SUBJECT(?inner) AS ?innerSub)
            }";
        let nested_rows = select_sorted(&rete, q_nested_tt);
        assert_eq!(nested_rows.len(), 6);
        assert_eq!(
            nested_rows,
            select_sorted(&baseline, q_nested_tt),
            "{mode_name}: nested triple-term reconstruction parity"
        );

        // (F) Multi-predicate `ShapeOrder` star join (`SPO` is omitted under `--permutations 2`!).
        let q_star = "SELECT ?s ?code ?rank ?target ?label WHERE {
                ?s a <http://ex/Station> ;
                   <http://ex/category> <http://ex/CatB> ;
                   <http://ex/code> ?code ;
                   <http://ex/rank> ?rank ;
                   <http://ex/linksTo> ?target ;
                   <http://www.w3.org/2000/01/rdf-schema#label> ?label .
                FILTER(?rank >= 100 && ?rank <= 300)
            }";
        let star_rows = select_sorted(&rete, q_star);
        assert!(!star_rows.is_empty());
        assert_eq!(
            star_rows,
            select_sorted(&baseline, q_star),
            "{mode_name}: ShapeOrder star-join parity"
        );

        // Named-graph queries still work seamlessly alongside `0x09` default-graph shape order.
        let q_named = "SELECT ?s ?note WHERE {
                GRAPH <http://ex/graph/meta> { ?s <http://ex/extraNote> ?note }
            }";
        let named_rows = select_sorted(&rete, q_named);
        assert_eq!(named_rows.len(), 9);
        assert_eq!(named_rows, select_sorted(&baseline, q_named));

        // (G) Batched columnar scanner with projection & numeric filter pushdown.
        let dict = rete.dictionary();
        let station_cid = dict.object_id("<http://ex/Station>").unwrap();
        let code_pid = dict.predicate_id("<http://ex/code>").unwrap();
        let rank_pid = dict.predicate_id("<http://ex/rank>").unwrap();
        let cols = [
            ProjectedCol::Predicate {
                pred_id: code_pid,
                col_type: ColType::Utf8,
                required: true,
            },
            ProjectedCol::Predicate {
                pred_id: rank_pid,
                col_type: ColType::Int64,
                required: true,
            },
        ];
        let filters = [ColFilter::int(rank_pid, ColFilterOp::Ge, 600)];
        let mut total_col_rows = 0usize;
        for batch in scan_class_columns(
            &rete,
            Some(station_cid),
            &cols,
            &filters,
            None,
            TextMode::Lexical,
        ) {
            total_col_rows += batch.num_rows;
            if let ColData::Int64(ref vals) = batch.columns[1].data {
                for &v in vals.iter().take(batch.num_rows) {
                    assert!(v >= 600);
                }
            } else {
                panic!("expected Int64 column");
            }
        }
        // `rank = i * 5 - 100 >= 600` <=> `i >= 140`, for `i in 140..180` => 40 rows.
        assert_eq!(total_col_rows, 40, "{mode_name}: columnar filter row count");

        // (H) Streamable blobs (`BlobStore::read_slice`, `fn#blobSize`, `fn#blobType`).
        let q_blob = "SELECT (<https://w3id.org/rete/fn#blobType>(?d) AS ?mime)
                             (<https://w3id.org/rete/fn#blobSize>(?d) AS ?sz)
                      WHERE { <http://ex/station/0000> <http://ex/diagram> ?d }";
        let blob_rows = select_sorted(&rete, q_blob);
        assert_eq!(blob_rows.len(), 1);
        assert!(blob_rows[0]
            .iter()
            .any(|(k, v)| k == "mime" && v.contains("image/png")));
        assert!(blob_rows[0]
            .iter()
            .any(|(k, v)| k == "sz" && v.contains(&png_bytes.len().to_string())));

        let refs = rete.dictionary().stored_blob_refs();
        assert_eq!(
            refs.len(),
            2,
            "{mode_name}: duplicate PNG and JPEG attachments must deduplicate to 2 stored blobs"
        );
        let png_ref = refs
            .iter()
            .find(|r| r.len == png_bytes.len() as u64)
            .expect("PNG BlobRef present");
        let slice = rete
            .dictionary()
            .blobs()
            .unwrap()
            .read_slice(png_ref.rel, png_ref.len, 100, 512)
            .unwrap();
        assert_eq!(slice, &png_bytes[100..612]);
        assert!(!rete.index_incomplete());
    }
}
