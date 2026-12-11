//! Integration tests for `rete` 0.9 native multimodal `0x08` sections:
//! - Spatial WKB + 64-bit Hilbert packed static R-tree (`P_SPATIAL`)
//! - Quantized IVF Vector ANN (`P_VECTORS`, `SQ8` & `F32`, Cosine / L2 / Dot)
//!
//! Covers format-ID reservations, default-build byte-identity, `rete verify`
//! section BLAKE3 digest verification + tamper detection, in-RAM vs
//! `--memory-budget-mb 64` external build parity, 100% exact GeoSPARQL result
//! parity over 2,000 global geometries, high top-10 ANN recall over 1,000
//! 32-dim clustered embeddings, and `CountingReader` lazy range-read budgets.

use std::collections::{BTreeMap, BTreeSet};
use std::sync::{Arc, Mutex};

use rete_core::format::{
    assemble_dataset_with_opts_algo, verify, ByteRange, GraphLayout, RawQuad, Rete,
};
use rete_core::ingest::{assemble_dataset_opts, AssembleOptions};
use rete_core::query::{eval_query, QueryOutput};
use rete_core::range::{BytesReader, CountingReader, RangeReader};
use rete_core::v06::{self, kind, open, tag};
use rete_core::vector_index::{VectorIndexOptions, VectorMetric, VectorQuant};
use rete_core::{verify_ranged, PermSet, PyramidAlgo};

const RDF_TYPE: &str = "<http://www.w3.org/1999/02/22-rdf-syntax-ns#type>";
const RDFS_LABEL: &str = "<http://www.w3.org/2000/01/rdf-schema#label>";
const GEO_AS_WKT: &str = "<http://www.opengis.net/ont/geosparql#asWKT>";
const WKT_DT: &str = "<http://www.opengis.net/ont/geosparql#wktLiteral>";
const VEC_DT: &str = "<https://w3id.org/rete/ns#vector>";

/// Deterministic `SplitMix64` PRNG so every geometry and embedding dataset is
/// 100% reproducible across platforms and feature sets.
struct Rng64(u64);

impl Rng64 {
    fn new(seed: u64) -> Self {
        Self(seed)
    }

    fn next_u64(&mut self) -> u64 {
        self.0 = self.0.wrapping_add(0x9E37_79B9_7F4A_7C15);
        let mut z = self.0;
        z = (z ^ (z >> 30)).wrapping_mul(0xBF58_476D_1CE4_E5B9);
        z = (z ^ (z >> 27)).wrapping_mul(0x94D0_49BB_1331_11EB);
        z ^ (z >> 31)
    }

    /// Uniform in `[0.0, 1.0)`.
    fn unit(&mut self) -> f64 {
        ((self.next_u64() >> 11) as f64) * (1.0 / ((1u64 << 53) as f64))
    }

    /// Uniform in `[lo, hi)`.
    fn range(&mut self, lo: f64, hi: f64) -> f64 {
        lo + (hi - lo) * self.unit()
    }

    /// Symmetric triangular / Irwin-Hall bell noise in `[-scale, scale]`.
    fn bell(&mut self, scale: f64) -> f64 {
        let sum = self.unit() + self.unit() + self.unit() + self.unit();
        ((sum * 0.5) - 1.0) * scale
    }
}

/// Wraps `CountingReader<BytesReader>` to expose `CountingReader`'s atomic
/// request/byte counters AND record exact `(offset, len)` spans issued after a
/// checkpoint (e.g. after `open_ranged_lazy_with`), so tests can assert exact
/// per-section range behavior (`SPATIAL_DATA`, `VECTOR_DATA`, `DICT_DATA`).
struct SpanTracker {
    counting: CountingReader<BytesReader>,
    spans: Mutex<Vec<(u64, u64)>>,
    req_base: std::sync::atomic::AtomicU64,
    byte_base: std::sync::atomic::AtomicU64,
}

impl SpanTracker {
    fn new(bytes: &[u8]) -> Arc<Self> {
        Arc::new(Self {
            counting: CountingReader::new(BytesReader(Arc::from(bytes))),
            spans: Mutex::new(Vec::new()),
            req_base: std::sync::atomic::AtomicU64::new(0),
            byte_base: std::sync::atomic::AtomicU64::new(0),
        })
    }

    fn reset(&self) {
        self.spans.lock().unwrap().clear();
        self.req_base.store(
            self.counting.requests(),
            std::sync::atomic::Ordering::Relaxed,
        );
        self.byte_base.store(
            self.counting.bytes_read(),
            std::sync::atomic::Ordering::Relaxed,
        );
    }

    fn requests_since_reset(&self) -> u64 {
        self.counting
            .requests()
            .saturating_sub(self.req_base.load(std::sync::atomic::Ordering::Relaxed))
    }

    fn bytes_since_reset(&self) -> u64 {
        self.counting
            .bytes_read()
            .saturating_sub(self.byte_base.load(std::sync::atomic::Ordering::Relaxed))
    }

    fn spans(&self) -> Vec<(u64, u64)> {
        self.spans.lock().unwrap().clone()
    }

    /// Count `(requests_touching_range, overlapping_bytes)` inside `sec`.
    fn stats_in(&self, sec: ByteRange) -> (usize, u64) {
        let s0 = sec.offset;
        let s1 = sec.offset + sec.len;
        let mut reqs = 0usize;
        let mut bytes = 0u64;
        for (off, len) in self.spans() {
            let a = off.max(s0);
            let b = (off + len).min(s1);
            if b > a {
                reqs += 1;
                bytes += b - a;
            }
        }
        (reqs, bytes)
    }
}

impl RangeReader for SpanTracker {
    fn is_local(&self) -> bool {
        // Simulate a remote HTTP Range transport so the planner uses single-thread
        // batched range execution rather than local multi-thread scatter.
        false
    }

    fn len(&self) -> u64 {
        self.counting.len()
    }

    fn read_at(&self, offset: u64, len: u64) -> std::io::Result<Vec<u8>> {
        self.spans.lock().unwrap().push((offset, len));
        self.counting.read_at(offset, len)
    }

    fn read_many(&self, ranges: &[(u64, u64)]) -> std::io::Result<Vec<Vec<u8>>> {
        self.spans.lock().unwrap().extend_from_slice(ranges);
        self.counting.read_many(ranges)
    }

    fn read_many_scattered(&self, ranges: &[(u64, u64)]) -> std::io::Result<Vec<Vec<u8>>> {
        self.spans.lock().unwrap().extend_from_slice(ranges);
        self.counting.read_many_scattered(ranges)
    }
}

fn select_rows_sorted(rete: &Rete, sparql: &str) -> Vec<BTreeMap<String, String>> {
    match eval_query(rete, sparql).unwrap_or_else(|e| panic!("SPARQL failed: {e}\nquery: {sparql}"))
    {
        QueryOutput::Select(_vars, mut rows) => {
            rows.sort();
            rows
        }
        other => panic!("expected SELECT output, got {other:?}"),
    }
}

fn section_range(bytes: &[u8], k: u8) -> Option<ByteRange> {
    let r = rete_core::SliceReader::new(bytes);
    let (h, root) = open::read_front(&r).unwrap();
    root.section(k).and_then(|s| s.abs(&h).ok())
}

fn section_digest(bytes: &[u8], k: u8) -> Option<[u8; 16]> {
    let r = rete_core::SliceReader::new(bytes);
    let (_h, root) = open::read_front(&r).unwrap();
    root.section(k).map(|s| s.digest)
}

type DictChunkSpan = (u64, u64, u32, u32);

/// Byte range of dictionary section `si` (`0=shared, 1=subj, 2=obj, 3=pred`)
/// inside `DICT_DATA`, plus `shared_term_count` and exact per-chunk
/// `(abs_offset, stored_len, first_local_0based, end_local_0based)` entries
/// decoded from `DICT_LEAVES`.
fn dict_section_chunks(bytes: &[u8], si: usize) -> (ByteRange, u32, Vec<DictChunkSpan>) {
    let r = rete_core::SliceReader::new(bytes);
    let (h, root) = open::read_front(&r).unwrap();
    let dict_data = root.section(kind::DICT_DATA).unwrap().abs(&h).unwrap();
    let dict_roots = v06::decode_dict_root(root.unit(tag::DICT).unwrap(), h.version).unwrap();
    let shared_n = dict_roots[0].term_count;
    let sr = &dict_roots[si];
    let sec_range = ByteRange {
        offset: dict_data.offset + sr.data_off,
        len: sr.data_len,
    };
    let leaves_bytes = open::read_section(&r, &h, &root, kind::DICT_LEAVES)
        .unwrap()
        .unwrap_or_default();
    let mut raw_chunks: Vec<(u64, u64, u32)> = Vec::new();
    for (leaf_ref, _first_run, coff, _key) in &sr.leaves {
        let slice = &leaves_bytes[leaf_ref.off as usize..(leaf_ref.off + leaf_ref.len) as usize];
        let raw = if h.internal_codec == rete_core::CODEC_NONE {
            slice.to_vec()
        } else {
            use std::io::Read;
            let mut dec = ruzstd::decoding::StreamingDecoder::new(slice).unwrap();
            let mut out = Vec::new();
            dec.read_to_end(&mut out).unwrap();
            out
        };
        let entries = v06::decode_chunk_leaf(&raw, leaf_ref.n).unwrap();
        let mut rel = *coff;
        for c in entries {
            let abs_off = dict_data.offset + sr.data_off + rel;
            let start_id = (c.first_run as u32) * sr.restart_interval;
            raw_chunks.push((abs_off, c.clen, start_id));
            rel += c.clen;
        }
    }
    let mut chunks = Vec::with_capacity(raw_chunks.len());
    for i in 0..raw_chunks.len() {
        let (abs_off, clen, start_id) = raw_chunks[i];
        let end_id = if i + 1 < raw_chunks.len() {
            raw_chunks[i + 1].2
        } else {
            u32::try_from(sr.term_count).unwrap()
        };
        chunks.push((abs_off, clen, start_id, end_id));
    }
    (sec_range, u32::try_from(shared_n).unwrap(), chunks)
}

fn build_in_ram_v06(quads: Vec<RawQuad>, opts: &AssembleOptions<'_>) -> Vec<u8> {
    let (v05, _) = assemble_dataset_opts(quads, opts, |_, _| Vec::<u8>::new());
    rete_core::build_record::finish_in_ram_with(
        v05,
        None,
        v06::write::WriteOpts::default()
            .with_derive(Some(rete_core::derived::DeriveOpts::default())),
    )
    .unwrap()
}

#[cfg(not(target_arch = "wasm32"))]
fn build_external_64mb(
    quads: &[RawQuad],
    spatial_index: bool,
    vector_index: Option<VectorIndexOptions>,
) -> Vec<u8> {
    use rete_core::extbuild::{build_external, ExternalBuildOptions};
    static SEQ: std::sync::atomic::AtomicU64 = std::sync::atomic::AtomicU64::new(0);
    let seq = SEQ.fetch_add(1, std::sync::atomic::Ordering::Relaxed);
    let dir = std::env::temp_dir().join(format!(
        "rete-a4-multimodal-test-{}-{seq}",
        std::process::id()
    ));
    std::fs::create_dir_all(&dir).unwrap();
    let out = dir.join("out.rete");
    build_external(
        |visit| {
            for q in quads.iter().cloned() {
                visit(q)?;
            }
            Ok(())
        },
        &out,
        ExternalBuildOptions {
            memory_budget: 64 << 20, // --memory-budget-mb 64
            tmp_dir: Some(dir.clone()),
            perms: PermSet::ALL,
            schema: true,
            graphs: GraphLayout::Quad,
            spatial_index,
            vector_index,
            ..Default::default()
        },
    )
    .unwrap();
    let bytes = std::fs::read(&out).unwrap();
    let _ = std::fs::remove_dir_all(&dir);
    bytes
}

// ============================================================================
// 1. Format-ID Reservation, Default Build Byte-Identity & Tamper Verification
// ============================================================================

#[test]
fn format_constants_and_default_build_byte_identity() {
    // Exact central format-ID reservations required for clean 5-branch merge.
    assert_eq!(v06::P_SPATIAL, 1 << 8);
    assert_eq!(v06::P_SPATIAL, 256);
    assert_eq!(kind::SPATIAL_LEAVES, 10);
    assert_eq!(kind::name(kind::SPATIAL_LEAVES), "spatial-leaves");
    assert_eq!(kind::SPATIAL_DATA, 26);
    assert_eq!(kind::name(kind::SPATIAL_DATA), "spatial");
    assert_eq!(tag::SPATIAL, 10);

    assert_eq!(v06::P_VECTORS, 1 << 9);
    assert_eq!(v06::P_VECTORS, 512);
    assert_eq!(kind::VECTOR_LEAVES, 11);
    assert_eq!(kind::name(kind::VECTOR_LEAVES), "vector-leaves");
    assert_eq!(kind::VECTOR_DATA, 27);
    assert_eq!(kind::name(kind::VECTOR_DATA), "vector");
    assert_eq!(tag::VECTORS, 11);

    // Data sections 26 and 27 must precede CARD_ANNEX in kind::ORDER.
    let pos_spatial = kind::ORDER
        .iter()
        .position(|&k| k == kind::SPATIAL_DATA)
        .expect("SPATIAL_DATA in kind::ORDER");
    let pos_vector = kind::ORDER
        .iter()
        .position(|&k| k == kind::VECTOR_DATA)
        .expect("VECTOR_DATA in kind::ORDER");
    let pos_annex = kind::ORDER
        .iter()
        .position(|&k| k == kind::CARD_ANNEX)
        .expect("CARD_ANNEX in kind::ORDER");
    assert!(pos_spatial < pos_annex);
    assert!(pos_vector < pos_annex);

    // Default builds without `--spatial-index` / `--vector-index` must omit
    // P_SPATIAL | P_VECTORS and remain 100% byte-identical to pre-multimodal
    // builds even when the dataset contains both `geo:wktLiteral` and `ns#vector`.
    let quads: Vec<RawQuad> = vec![
        (
            "<http://ex.org/f1>".into(),
            GEO_AS_WKT.into(),
            format!("\"POINT(2.35 48.85)\"^^{WKT_DT}"),
            None,
        ),
        (
            "<http://ex.org/f1>".into(),
            "<http://ex.org/embedding>".into(),
            format!("\"[0.25, 0.5, -0.75]\"^^{VEC_DT}"),
            None,
        ),
    ];

    let (legacy_api_v05, _) = assemble_dataset_with_opts_algo(
        quads.clone(),
        true,
        false,
        None,
        PyramidAlgo::Louvain,
        |_, _| Vec::<u8>::new(),
    );
    let (opts_default_v05, _) =
        assemble_dataset_opts(quads.clone(), &AssembleOptions::legacy(), |_, _| {
            Vec::<u8>::new()
        });
    assert_eq!(
        legacy_api_v05, opts_default_v05,
        "default AssembleOptions 0x05 build must be 100% byte-identical"
    );
    let legacy_api_bytes = rete_core::build_record::finish_in_ram_with(
        legacy_api_v05,
        None,
        v06::write::WriteOpts::default()
            .with_derive(Some(rete_core::derived::DeriveOpts::default())),
    )
    .unwrap();
    let opts_default_bytes = build_in_ram_v06(quads.clone(), &AssembleOptions::legacy());
    assert_eq!(
        legacy_api_bytes, opts_default_bytes,
        "default 0x08 build must be 100% byte-identical"
    );

    let r = rete_core::SliceReader::new(&opts_default_bytes);
    let (h, root) = open::read_front(&r).unwrap();
    assert_eq!(h.presence & (v06::P_SPATIAL | v06::P_VECTORS), 0);
    assert!(root.unit(tag::SPATIAL).is_none());
    assert!(root.unit(tag::VECTORS).is_none());
    for k in [
        kind::SPATIAL_LEAVES,
        kind::SPATIAL_DATA,
        kind::VECTOR_LEAVES,
        kind::VECTOR_DATA,
    ] {
        assert!(root.section(k).is_none());
    }

    // Opt-in multimodal build: enable both sections simultaneously and check
    // BLAKE3 section digests + tamper detection for each of kinds 10, 11, 26, 27.
    let vec_opts = VectorIndexOptions::default();
    let both_bytes = build_in_ram_v06(
        quads,
        &AssembleOptions {
            with_pyramid: false,
            spatial_index: true,
            vector_index: Some(&vec_opts),
            ..AssembleOptions::sectioned()
        },
    );
    assert!(verify(&both_bytes).unwrap());
    assert!(verify_ranged(&rete_core::SliceReader::new(&both_bytes)).unwrap());

    for (k, expected_name) in [
        (kind::SPATIAL_LEAVES, "spatial-leaves"),
        (kind::SPATIAL_DATA, "spatial"),
        (kind::VECTOR_LEAVES, "vector-leaves"),
        (kind::VECTOR_DATA, "vector"),
    ] {
        let range = section_range(&both_bytes, k)
            .unwrap_or_else(|| panic!("expected section {expected_name} ({k})"));
        assert!(range.len > 0);
        let mut tampered = both_bytes.clone();
        tampered[range.offset as usize] ^= 0x5A;
        assert!(
            !verify(&tampered).unwrap(),
            "rete verify must reject tampered {expected_name}"
        );
        let bad = rete_core::file::verify_ranged_v06(
            &rete_core::SliceReader::new(&tampered),
            &tampered[..v06::HEADER_LEN],
            None,
        )
        .unwrap();
        assert_eq!(bad, vec![expected_name.to_string()]);
    }
}

// ============================================================================
// 2. Spatial WKB + Hilbert Packed Static R-Tree (2,000 Global Geometries)
// ============================================================================

/// Generate 2,000 scattered global geometries (`Point`, `Polygon`, `LineString`,
/// `MultiLineString`, `MultiPolygon`, including CRS84/EPSG:4326 prefixes and
/// antimeridian-straddling points near ±179.985°).
///
/// Polygons use 10-vertex rings (~240-byte WKT strings) so the 2,000 WKT
/// literals span multiple 64 KiB `DICT_DATA` object-only chunks and 32 Hilbert-
/// ordered `SPATIAL_DATA` tiles (`TILE_MAX_ENTRIES = 64`).
fn generate_global_spatial_dataset(n: usize) -> Vec<RawQuad> {
    let mut rng = Rng64::new(0x5A71_A109_2026_0004);
    let mut quads = Vec::with_capacity(n * 3);

    for i in 0..n {
        let subj = format!("<http://ex.org/feature/{i:04}>");
        quads.push((
            subj.clone(),
            RDF_TYPE.into(),
            "<http://ex.org/Feature>".into(),
            None,
        ));
        quads.push((
            subj.clone(),
            RDFS_LABEL.into(),
            format!("\"Global Feature #{i:04}\""),
            None,
        ));

        // Seed dedicated clusters around Paris (2.35, 48.85) and the Fiji
        // antimeridian (±179.985, -17.80) alongside globally scattered items so
        // 5 km haversine and regional polygon queries have rich boundary cases.
        let (cx, cy) = if i < 24 {
            // Within ~0..10 km of Paris (2.35, 48.85): 1 deg lat ≈ 111 km.
            (
                2.35 + rng.range(-0.08, 0.08),
                48.85 + rng.range(-0.06, 0.06),
            )
        } else if i < 40 {
            // Straddling ±180° near (-17.80) within ~0..8 km of (179.99, -17.80).
            let raw_lon = 179.99 + rng.range(-0.05, 0.05);
            let lon = if raw_lon > 180.0 {
                raw_lon - 360.0
            } else {
                raw_lon
            };
            (lon, -17.80 + rng.range(-0.04, 0.04))
        } else {
            (rng.range(-179.0, 179.0), rng.range(-74.0, 74.0))
        };

        let crs_prefix = match i % 9 {
            1 => "<http://www.opengis.net/def/crs/OGC/1.3/CRS84> ",
            2 => "<http://www.opengis.net/def/crs/EPSG/0/4326> ",
            _ => "",
        };

        let wkt_body = if i < 40 || i % 5 == 0 {
            // Point ( padded precision keeps realistic WKT literal footprint ).
            format!("POINT({cx:.7} {cy:.7})")
        } else if i % 5 == 1 || i % 5 == 2 {
            // 10-vertex convex decagon around (cx, cy), radius ~0.12°..0.45°.
            let rx = rng.range(0.08, 0.42);
            let ry = rng.range(0.08, 0.35);
            let mut ring = Vec::with_capacity(11);
            for k in 0..10 {
                let theta = (k as f64) * std::f64::consts::TAU / 10.0;
                let px = (cx + rx * theta.cos()).clamp(-179.95, 179.95);
                let py = (cy + ry * theta.sin()).clamp(-85.0, 85.0);
                ring.push(format!("{px:.6} {py:.6}"));
            }
            ring.push(ring[0].clone());
            format!("POLYGON(({}))", ring.join(", "))
        } else if i % 5 == 3 {
            // 6-vertex polyline.
            let mut pts = Vec::with_capacity(6);
            let mut px = cx;
            let mut py = cy;
            for _ in 0..6 {
                pts.push(format!("{px:.6} {py:.6}"));
                px = (px + rng.range(-0.18, 0.18)).clamp(-179.95, 179.95);
                py = (py + rng.range(-0.18, 0.18)).clamp(-85.0, 85.0);
            }
            if i % 10 == 3 {
                format!("LINESTRING({})", pts.join(", "))
            } else {
                let mid = 3;
                format!(
                    "MULTILINESTRING(({}), ({}))",
                    pts[..mid].join(", "),
                    pts[mid..].join(", ")
                )
            }
        } else {
            // MultiPolygon of two small boxes around (cx, cy).
            let d = rng.range(0.05, 0.20);
            let x0 = (cx - d).clamp(-179.9, 179.9);
            let x1 = (cx - d * 0.2).clamp(-179.9, 179.9);
            let x2 = (cx + d * 0.2).clamp(-179.9, 179.9);
            let x3 = (cx + d).clamp(-179.9, 179.9);
            let y0 = (cy - d).clamp(-85.0, 85.0);
            let y1 = (cy + d).clamp(-85.0, 85.0);
            format!(
                "MULTIPOLYGON((({x0:.6} {y0:.6}, {x1:.6} {y0:.6}, {x1:.6} {y1:.6}, {x0:.6} {y1:.6}, {x0:.6} {y0:.6})), \
                 (({x2:.6} {y0:.6}, {x3:.6} {y0:.6}, {x3:.6} {y1:.6}, {x2:.6} {y1:.6}, {x2:.6} {y0:.6})))"
            )
        };

        let lit = format!("\"{crs_prefix}{wkt_body}\"^^{WKT_DT}");
        quads.push((subj, GEO_AS_WKT.into(), lit, None));
    }
    quads
}

#[test]
fn spatial_2000_global_geometries_parity_and_range_budget() {
    let quads = generate_global_spatial_dataset(2_000);

    // (a) Unindexed baseline
    let baseline_bytes = build_in_ram_v06(
        quads.clone(),
        &AssembleOptions {
            with_pyramid: false,
            graph_layout: GraphLayout::Quad,
            spatial_index: false,
            ..AssembleOptions::sectioned()
        },
    );

    // (b) In-RAM `--spatial-index`
    let spatial_ram_bytes = build_in_ram_v06(
        quads.clone(),
        &AssembleOptions {
            with_pyramid: false,
            graph_layout: GraphLayout::Quad,
            spatial_index: true,
            ..AssembleOptions::sectioned()
        },
    );
    assert!(verify(&spatial_ram_bytes).unwrap());
    assert!(verify_ranged(&rete_core::SliceReader::new(&spatial_ram_bytes)).unwrap());

    // (c) Bounded external `--spatial-index --memory-budget-mb 64`
    #[cfg(not(target_arch = "wasm32"))]
    let spatial_ext_bytes = {
        let ext = build_external_64mb(&quads, true, None);
        assert!(verify(&ext).unwrap());
        assert!(verify_ranged(&rete_core::SliceReader::new(&ext)).unwrap());
        // Order-independent Hilbert sort + CRS table must yield byte-identical
        // SPATIAL_LEAVES and SPATIAL_DATA digests across in-RAM and external!
        assert_eq!(
            section_digest(&spatial_ram_bytes, kind::SPATIAL_LEAVES),
            section_digest(&ext, kind::SPATIAL_LEAVES),
            "in-RAM and --memory-budget-mb 64 SPATIAL_LEAVES digests must match"
        );
        assert_eq!(
            section_digest(&spatial_ram_bytes, kind::SPATIAL_DATA),
            section_digest(&ext, kind::SPATIAL_DATA),
            "in-RAM and --memory-budget-mb 64 SPATIAL_DATA digests must match"
        );
        ext
    };

    let baseline = Rete::open(&baseline_bytes).unwrap();
    assert!(!baseline.has_spatial_index());

    let indexed_ram = Rete::open(&spatial_ram_bytes).unwrap();
    assert!(indexed_ram.has_spatial_index());

    #[cfg(not(target_arch = "wasm32"))]
    let indexed_ext = Rete::open(&spatial_ext_bytes).unwrap();

    // Regional query window in Western Europe (~10° × 8° box, ~0.12% of globe).
    let europe_poly =
        "\"POLYGON((-1.0 44.0, 9.0 44.0, 9.0 52.0, -1.0 52.0, -1.0 44.0))\"^^<http://www.opengis.net/ont/geosparql#wktLiteral>";

    let q_within = format!(
        "PREFIX geof: <http://www.opengis.net/def/function/geosparql/>
         SELECT ?s ?label WHERE {{
             ?s a <http://ex.org/Feature> ;
                <http://www.w3.org/2000/01/rdf-schema#label> ?label ;
                <http://www.opengis.net/ont/geosparql#asWKT> ?geom .
             FILTER(geof:sfWithin(?geom, {europe_poly}))
         }}"
    );
    let q_intersects = format!(
        "PREFIX geof: <http://www.opengis.net/def/function/geosparql/>
         SELECT ?s ?label WHERE {{
             ?s a <http://ex.org/Feature> ;
                <http://www.w3.org/2000/01/rdf-schema#label> ?label ;
                <http://www.opengis.net/ont/geosparql#asWKT> ?geom .
             FILTER(geof:sfIntersects(?geom, {europe_poly}))
         }}"
    );
    let q_contains = format!(
        "PREFIX geof: <http://www.opengis.net/def/function/geosparql/>
         SELECT ?s ?label WHERE {{
             ?s a <http://ex.org/Feature> ;
                <http://www.w3.org/2000/01/rdf-schema#label> ?label ;
                <http://www.opengis.net/ont/geosparql#asWKT> ?geom .
             FILTER(geof:sfContains({europe_poly}, ?geom))
         }}"
    );
    let q_distance_paris = "PREFIX geof: <http://www.opengis.net/def/function/geosparql/>
         SELECT ?s ?geom WHERE {
             ?s <http://www.opengis.net/ont/geosparql#asWKT> ?geom .
             FILTER(geof:distance(
                 ?geom,
                 \"POINT(2.35 48.85)\"^^<http://www.opengis.net/ont/geosparql#wktLiteral>,
                 <http://www.opengis.net/def/uom/OGC/1.0/metre>
             ) < 5000)
         }";
    let q_distance_antimeridian = "PREFIX geof: <http://www.opengis.net/def/function/geosparql/>
         SELECT ?s ?geom WHERE {
             ?s <http://www.opengis.net/ont/geosparql#asWKT> ?geom .
             FILTER(geof:distance(
                 ?geom,
                 \"POINT(179.99 -17.80)\"^^<http://www.opengis.net/ont/geosparql#wktLiteral>,
                 <http://www.opengis.net/def/uom/OGC/1.0/metre>
             ) < 5000)
         }";

    // Magic properties: `fn#spatialIntersects`, `fn#spatialWithin`, `fn#spatialNear`.
    let q_magic_intersects = format!(
        "SELECT ?s ?label WHERE {{
             (?s ?geom) <https://w3id.org/rete/fn#spatialIntersects> {europe_poly} .
             ?s a <http://ex.org/Feature> ;
                <http://www.w3.org/2000/01/rdf-schema#label> ?label .
         }}"
    );
    let q_magic_within = format!(
        "SELECT ?s ?label WHERE {{
             (?s ?geom) <https://w3id.org/rete/fn#spatialWithin> {europe_poly} .
             ?s a <http://ex.org/Feature> ;
                <http://www.w3.org/2000/01/rdf-schema#label> ?label .
         }}"
    );
    let q_magic_near_paris = "SELECT ?s ?geom WHERE {
         (?s ?geom) <https://w3id.org/rete/fn#spatialNear> (
             \"POINT(2.35 48.85)\"^^<http://www.opengis.net/ont/geosparql#wktLiteral>
             5000
         ) .
     }";
    let q_distance_paris_le = "PREFIX geof: <http://www.opengis.net/def/function/geosparql/>
         SELECT ?s ?geom WHERE {
             ?s <http://www.opengis.net/ont/geosparql#asWKT> ?geom .
             FILTER(geof:distance(
                 ?geom,
                 \"POINT(2.35 48.85)\"^^<http://www.opengis.net/ont/geosparql#wktLiteral>,
                 <http://www.opengis.net/def/uom/OGC/1.0/metre>
             ) <= 5000)
         }";

    // 1. Assert 100% exact parity against unindexed GeoSPARQL across all queries!
    for (label, query) in [
        ("sfWithin", q_within.as_str()),
        ("sfIntersects", q_intersects.as_str()),
        ("sfContains", q_contains.as_str()),
        ("distance_paris_5km", q_distance_paris),
        ("distance_antimeridian_5km", q_distance_antimeridian),
    ] {
        let expected = select_rows_sorted(&baseline, query);
        assert!(
            !expected.is_empty(),
            "{label} should have non-empty ground-truth matches"
        );
        let got_ram = select_rows_sorted(&indexed_ram, query);
        assert_eq!(
            got_ram, expected,
            "100% exact parity failed on {label} (in-RAM)"
        );
        #[cfg(not(target_arch = "wasm32"))]
        {
            let got_ext = select_rows_sorted(&indexed_ext, query);
            assert_eq!(
                got_ext, expected,
                "100% exact parity failed on {label} (--memory-budget-mb 64)"
            );
        }
    }

    // Confirm antimeridian query actually matched points on BOTH sides of ±180°!
    let anti_rows = select_rows_sorted(&indexed_ram, q_distance_antimeridian);
    let has_east = anti_rows
        .iter()
        .any(|r| r["geom"].contains("POINT(179.") || r["geom"].contains("> POINT(179."));
    let has_west = anti_rows
        .iter()
        .any(|r| r["geom"].contains("POINT(-179.") || r["geom"].contains("> POINT(-179."));
    assert!(
        has_east && has_west,
        "antimeridian 5 km query must match points on both +179.9x and -179.9x: {anti_rows:?}"
    );

    // Magic-property parity against GeoSPARQL FILTER baselines.
    assert_eq!(
        select_rows_sorted(&indexed_ram, &q_magic_intersects),
        select_rows_sorted(&baseline, &q_intersects),
        "fn#spatialIntersects must match FILTER(geof:sfIntersects)"
    );
    assert_eq!(
        select_rows_sorted(&indexed_ram, &q_magic_within),
        select_rows_sorted(&baseline, &q_within),
        "fn#spatialWithin must match FILTER(geof:sfWithin)"
    );
    assert_eq!(
        select_rows_sorted(&indexed_ram, q_magic_near_paris),
        select_rows_sorted(&baseline, q_distance_paris_le),
        "fn#spatialNear must match FILTER(geof:distance <= 5000)"
    );

    // 2. Lazy RangeReader verification via `CountingReader`!
    let spatial_data_sec = section_range(&spatial_ram_bytes, kind::SPATIAL_DATA).unwrap();
    let (obj_dict_sec, shared_n, obj_chunks) = dict_section_chunks(&spatial_ram_bytes, 2);
    // Locate pure WKT object-only dictionary chunks (chunks containing ONLY
    // `geo:wktLiteral` terms, excluding the boundary chunk shared with
    // `<http://ex.org/Feature>` / `"Global Feature #..."` label strings).
    let wkt_chunk_indices: BTreeSet<usize> = {
        let dict = indexed_ram.dictionary();
        let mut wkt_ids = BTreeSet::new();
        for q in &quads {
            if q.1 == GEO_AS_WKT {
                let oid = dict.object_id(&q.2).unwrap();
                if oid > shared_n {
                    wkt_ids.insert(oid - shared_n - 1);
                }
            }
        }
        let mut set = BTreeSet::new();
        for (ci, &(_, _, lo, hi)) in obj_chunks.iter().enumerate() {
            if hi > lo && (lo..hi).all(|id| wkt_ids.contains(&id)) {
                set.insert(ci);
            }
        }
        set
    };
    assert!(
        wkt_chunk_indices.len() >= 4,
        "2,000 WKT literals should span >= 4 pure WKT object-only dict chunks, got {}",
        wkt_chunk_indices.len()
    );

    // Measure unindexed lazy range cost on `q_within` for comparison.
    let base_tracker = SpanTracker::new(&baseline_bytes);
    let base_lazy = Rete::open_ranged_lazy_with(base_tracker.clone(), 4096).unwrap();
    base_tracker.reset();
    let base_within_rows = select_rows_sorted(&base_lazy, &q_within);
    let base_query_bytes = base_tracker.bytes_since_reset();

    let q_distance_paris_ids = "PREFIX geof: <http://www.opengis.net/def/function/geosparql/>
         SELECT ?s WHERE {
             ?s <http://www.opengis.net/ont/geosparql#asWKT> ?geom .
             FILTER(geof:distance(
                 ?geom,
                 \"POINT(2.35 48.85)\"^^<http://www.opengis.net/ont/geosparql#wktLiteral>,
                 <http://www.opengis.net/def/uom/OGC/1.0/metre>
             ) < 5000)
         }";

    // Calling `fn#spatialIntersects` on an unindexed file must return a clear error.
    let no_idx_err = eval_query(&baseline, &q_magic_intersects)
        .unwrap_err()
        .to_string();
    assert!(no_idx_err.contains("--spatial-index"), "{no_idx_err}");

    // Now test lazy range queries on `--spatial-index` across all required forms!
    for (q_name, query, baseline_query, projects_labels) in [
        (
            "FILTER(geof:sfWithin)",
            q_within.as_str(),
            q_within.as_str(),
            true,
        ),
        (
            "FILTER(geof:sfIntersects)",
            q_intersects.as_str(),
            q_intersects.as_str(),
            true,
        ),
        (
            "fn#spatialIntersects",
            q_magic_intersects.as_str(),
            q_intersects.as_str(),
            true,
        ),
        (
            "FILTER(geof:distance < 5000)",
            q_distance_paris_ids,
            q_distance_paris_ids,
            false,
        ),
    ] {
        // Fresh lazy open per query so tile/chunk caches are completely cold!
        let tracker = SpanTracker::new(&spatial_ram_bytes);
        let lazy = Rete::open_ranged_lazy_with(tracker.clone(), 4096).unwrap();
        tracker.reset();

        let rows = select_rows_sorted(&lazy, query);
        assert!(!lazy.index_incomplete());
        assert_eq!(rows, select_rows_sorted(&baseline, baseline_query));

        let total_reqs = tracker.requests_since_reset();
        let total_bytes = tracker.bytes_since_reset();
        let (sp_reqs, sp_bytes) = tracker.stats_in(spatial_data_sec);
        let sp_pct = (sp_bytes as f64) * 100.0 / (spatial_data_sec.len as f64);
        let (_, obj_dict_bytes) = tracker.stats_in(obj_dict_sec);

        let mut unmatching_wkt_chunks_read = 0usize;
        for &ci in &wkt_chunk_indices {
            let (c_off, c_len, _, _) = obj_chunks[ci];
            let (_, bytes_in_chunk) = tracker.stats_in(ByteRange {
                offset: c_off,
                len: c_len,
            });
            if bytes_in_chunk > 0 {
                unmatching_wkt_chunks_read += 1;
            }
        }

        eprintln!(
            "[spatial lazy {q_name}] rows={} | total={} reqs ({} B vs unindexed {} B) | \
             SPATIAL_DATA={}/{} B ({sp_pct:.2}%, {sp_reqs} reqs) | \
             pure WKT dict chunks read={unmatching_wkt_chunks_read}/{} (obj_dict={obj_dict_bytes}/{} B)",
            rows.len(),
            total_reqs,
            total_bytes,
            base_query_bytes,
            sp_bytes,
            spatial_data_sec.len,
            wkt_chunk_indices.len(),
            obj_dict_sec.len,
        );

        assert!(
            sp_bytes > 0 && sp_pct < 10.0,
            "{q_name}: expected < 10% of SPATIAL_DATA ({} B), fetched {} B ({sp_pct:.2}%)",
            spatial_data_sec.len,
            sp_bytes
        );
        assert_eq!(
            unmatching_wkt_chunks_read, 0,
            "{q_name}: expected 0 unmatching WKT dictionary chunks read, got {unmatching_wkt_chunks_read}"
        );
        if !projects_labels {
            assert_eq!(
                obj_dict_bytes, 0,
                "{q_name}: subject-only projection must fetch 0 bytes from object-only dictionary"
            );
        }
    }
    assert_eq!(
        base_within_rows,
        select_rows_sorted(&indexed_ram, &q_within)
    );
}

// ============================================================================
// 3. Quantized IVF Vector ANN (1,000 32-Dim Clustered Embeddings)
// ============================================================================

struct VectorFixture {
    quads: Vec<RawQuad>,
    docs: Vec<(String, [f32; 32])>,
    queries: Vec<[f32; 32]>,
}

/// Generate 1,000 32-dim embeddings grouped around 20 cluster centroids (`50`
/// docs per cluster) plus 20 query vectors perturbed from the cluster centers.
fn generate_clustered_vector_dataset() -> VectorFixture {
    const DIM: usize = 32;
    const CLUSTERS: usize = 20;
    const PER_CLUSTER: usize = 50;

    let mut rng = Rng64::new(0x7EC7_0920_2600_0004);
    let mut centers = [[0.0f32; DIM]; CLUSTERS];
    for c in &mut centers {
        for x in c.iter_mut() {
            *x = rng.range(-1.0, 1.0) as f32;
        }
    }

    let mut quads = Vec::with_capacity(CLUSTERS * PER_CLUSTER * 3);
    let mut docs = Vec::with_capacity(CLUSTERS * PER_CLUSTER);

    for (ci, center) in centers.iter().enumerate() {
        for j in 0..PER_CLUSTER {
            let idx = ci * PER_CLUSTER + j;
            let subj = format!("<http://ex.org/doc/{idx:04}>");
            let mut v = [0.0f32; DIM];
            for (slot, &c_val) in v.iter_mut().zip(center.iter()) {
                *slot = c_val + (rng.bell(0.18) as f32);
            }
            let elems: Vec<String> = v.iter().map(|x| format!("{x:.6}")).collect();
            let vec_lit = format!("\"[{}]\"^^{VEC_DT}", elems.join(", "));

            quads.push((
                subj.clone(),
                RDF_TYPE.into(),
                "<http://ex.org/Document>".into(),
                None,
            ));
            quads.push((
                subj.clone(),
                RDFS_LABEL.into(),
                format!("\"Document {idx:04} (Cluster {ci:02})\""),
                None,
            ));
            quads.push((
                subj.clone(),
                "<http://ex.org/embedding>".into(),
                vec_lit,
                None,
            ));
            docs.push((subj, v));
        }
    }

    let mut queries = Vec::with_capacity(CLUSTERS);
    for center in &centers {
        let mut q = [0.0f32; DIM];
        for d in 0..DIM {
            q[d] = center[d] + (rng.bell(0.10) as f32);
        }
        queries.push(q);
    }

    VectorFixture {
        quads,
        docs,
        queries,
    }
}

fn format_query_vec(v: &[f32; 32]) -> String {
    let elems: Vec<String> = v.iter().map(|x| format!("{x:.6}")).collect();
    format!("[{}]", elems.join(", "))
}

fn exact_top_k(
    docs: &[(String, [f32; 32])],
    q: &[f32; 32],
    metric: VectorMetric,
    k: usize,
) -> Vec<String> {
    let q_norm = q.iter().map(|x| x * x).sum::<f32>().sqrt().max(1e-12);
    let mut scored: Vec<(f32, &str)> = docs
        .iter()
        .map(|(s, v)| {
            let score = match metric {
                VectorMetric::Cosine => {
                    let v_norm = v.iter().map(|x| x * x).sum::<f32>().sqrt().max(1e-12);
                    let dot: f32 = q.iter().zip(v.iter()).map(|(a, b)| a * b).sum();
                    dot / (q_norm * v_norm)
                }
                VectorMetric::L2 => {
                    // `VectorIndex` ranks higher score = better; for L2 it emits
                    // squared L2 distance in ascending distance order.
                    let d2: f32 = q
                        .iter()
                        .zip(v.iter())
                        .map(|(a, b)| {
                            let diff = a - b;
                            diff * diff
                        })
                        .sum();
                    -d2
                }
                VectorMetric::Dot => q.iter().zip(v.iter()).map(|(a, b)| a * b).sum(),
            };
            (score, s.as_str())
        })
        .collect();
    scored.sort_by(|a, b| b.0.total_cmp(&a.0).then_with(|| a.1.cmp(b.1)));
    scored
        .into_iter()
        .take(k)
        .map(|(_, s)| s.to_string())
        .collect()
}

#[test]
fn vector_ann_1000_clustered_32d_recall_and_nprobe_budget() {
    let fix = generate_clustered_vector_dataset();

    let configs = [
        ("sq8-cosine", VectorQuant::Sq8, VectorMetric::Cosine),
        ("f32-cosine", VectorQuant::F32, VectorMetric::Cosine),
        ("sq8-l2", VectorQuant::Sq8, VectorMetric::L2),
        ("f32-l2", VectorQuant::F32, VectorMetric::L2),
    ];

    for (name, quant, metric) in configs {
        let vopts = VectorIndexOptions {
            predicates: Vec::new(),
            metric,
            quant,
        };

        // In-RAM build
        let ram_bytes = build_in_ram_v06(
            fix.quads.clone(),
            &AssembleOptions {
                with_pyramid: false,
                graph_layout: GraphLayout::Quad,
                vector_index: Some(&vopts),
                ..AssembleOptions::sectioned()
            },
        );
        assert!(verify(&ram_bytes).unwrap(), "{name}: verify failed");
        assert!(
            verify_ranged(&rete_core::SliceReader::new(&ram_bytes)).unwrap(),
            "{name}: verify_ranged failed"
        );

        // External `--memory-budget-mb 64` build: verify digest parity!
        #[cfg(not(target_arch = "wasm32"))]
        {
            let ext_bytes = build_external_64mb(&fix.quads, false, Some(vopts.clone()));
            assert!(verify(&ext_bytes).unwrap(), "{name} ext: verify failed");
            assert_eq!(
                section_digest(&ram_bytes, kind::VECTOR_LEAVES),
                section_digest(&ext_bytes, kind::VECTOR_LEAVES),
                "{name}: in-RAM and --memory-budget-mb 64 VECTOR_LEAVES digests must match"
            );
            assert_eq!(
                section_digest(&ram_bytes, kind::VECTOR_DATA),
                section_digest(&ext_bytes, kind::VECTOR_DATA),
                "{name}: in-RAM and --memory-budget-mb 64 VECTOR_DATA digests must match"
            );
        }

        let rete = Rete::open(&ram_bytes).unwrap();
        assert!(rete.has_vector_index());
        let vi = rete.vector_index().unwrap();
        let k_parts = vi.root().n_partitions as usize;
        assert_eq!(vi.root().dim, 32);
        assert_eq!(vi.root().total_vectors, 1_000);
        // isqrt(1000) == 31 coarse IVF centroids.
        assert_eq!(k_parts, 31);

        // Evaluate top-10 recall across all 20 queries with:
        // (1) default nprobe (`min(31, max(4, isqrt(31))) == 5`)
        // (2) full nprobe (`31`) — testing raw quantization fidelity (`1.0` for F32, `>= 0.95` for SQ8)
        let mut hits_default_nprobe = 0usize;
        let mut hits_full_nprobe = 0usize;
        let total_truth = fix.queries.len() * 10;

        for (qi, qvec) in fix.queries.iter().enumerate() {
            let truth = exact_top_k(&fix.docs, qvec, metric, 10);
            let truth_set: BTreeSet<&str> = truth.iter().map(String::as_str).collect();
            let q_str = format_query_vec(qvec);

            // Alternate between `rete:nearest` and alias `vec:nearest`.
            let pred_iri = if qi % 2 == 0 {
                "<https://w3id.org/rete/fn#nearest>"
            } else {
                "<http://jena.apache.org/vec#nearest>"
            };

            let sparql_default = format!(
                "SELECT ?s ?score ?title WHERE {{
                     (?s ?score) {pred_iri} (\"{q_str}\" 10) .
                     ?s a <http://ex.org/Document> ;
                        <http://www.w3.org/2000/01/rdf-schema#label> ?title .
                 }}"
            );
            let rows_def = match eval_query(&rete, &sparql_default).unwrap() {
                QueryOutput::Select(_, rows) => rows,
                other => panic!("expected Select, got {other:?}"),
            };
            assert_eq!(rows_def.len(), 10);
            for map in &rows_def {
                assert!(map["title"].starts_with("\"Document "));
                assert!(map["score"].contains("http://www.w3.org/2001/XMLSchema#double"));
                if truth_set.contains(map["s"].as_str()) {
                    hits_default_nprobe += 1;
                }
            }

            let sparql_full = format!(
                "SELECT ?s ?score ?title WHERE {{
                     (?s ?score) <https://w3id.org/rete/fn#nearest> (\"{q_str}\" 10 {k_parts}) .
                     ?s a <http://ex.org/Document> ;
                        <http://www.w3.org/2000/01/rdf-schema#label> ?title .
                 }}"
            );
            let rows_full = match eval_query(&rete, &sparql_full).unwrap() {
                QueryOutput::Select(_, rows) => rows,
                other => panic!("expected Select, got {other:?}"),
            };
            assert_eq!(rows_full.len(), 10);
            for map in &rows_full {
                if truth_set.contains(map["s"].as_str()) {
                    hits_full_nprobe += 1;
                }
            }
        }

        let recall_default = (hits_default_nprobe as f64) / (total_truth as f64);
        let recall_full = (hits_full_nprobe as f64) / (total_truth as f64);

        // Lazy `CountingReader` verification: prove `VECTOR_DATA` fetches
        // strictly `nprobe` partitions out of `K = 31`!
        let vec_data_sec = section_range(&ram_bytes, kind::VECTOR_DATA).unwrap();
        let (obj_dict_sec, _, _) = dict_section_chunks(&ram_bytes, 2);
        let q0_str = format_query_vec(&fix.queries[0]);

        for &(label, nprobe_arg, expected_nprobe) in &[
            ("default-nprobe", "", 5usize),
            ("explicit-nprobe-4", " 4", 4usize),
        ] {
            let tracker = SpanTracker::new(&ram_bytes);
            let lazy = Rete::open_ranged_lazy_with(tracker.clone(), 4096).unwrap();
            tracker.reset();

            let q_lazy = format!(
                "SELECT ?s ?score ?title WHERE {{
                     (?s ?score) <https://w3id.org/rete/fn#nearest> (\"{q0_str}\" 10{nprobe_arg}) .
                     ?s a <http://ex.org/Document> ;
                        <http://www.w3.org/2000/01/rdf-schema#label> ?title .
                 }}"
            );
            let rows = match eval_query(&lazy, &q_lazy).unwrap() {
                QueryOutput::Select(_, rows) => rows,
                other => panic!("expected Select, got {other:?}"),
            };
            assert_eq!(rows.len(), 10);
            assert!(!lazy.index_incomplete());

            let (vd_reqs, vd_bytes) = tracker.stats_in(vec_data_sec);
            let (_, obj_bytes) = tracker.stats_in(obj_dict_sec);
            eprintln!(
                "[vector lazy {name} {label}] recall(def={recall_default:.3}, full={recall_full:.3}) | \
                 total={} reqs ({} B) | VECTOR_DATA={vd_reqs}/{k_parts} partitions ({vd_bytes}/{} B, {:.1}%) | \
                 obj_dict={obj_bytes}/{} B",
                tracker.requests_since_reset(),
                tracker.bytes_since_reset(),
                vec_data_sec.len,
                (vd_bytes as f64) * 100.0 / (vec_data_sec.len as f64),
                obj_dict_sec.len,
            );

            assert_eq!(
                vd_reqs, expected_nprobe,
                "{name} {label}: CountingReader must fetch exactly nprobe={expected_nprobe} partitions out of K={k_parts}, got {vd_reqs}"
            );
            assert!(
                (vd_bytes as f64) < (vec_data_sec.len as f64) * 0.30,
                "{name} {label}: expected < 30% of VECTOR_DATA, read {vd_bytes}/{} B",
                vec_data_sec.len
            );
        }

        match quant {
            VectorQuant::F32 => {
                assert!(
                    (recall_full - 1.0).abs() < 1e-9,
                    "{name}: F32 full-nprobe recall must be 1.0, got {recall_full}"
                );
                assert!(
                    recall_default >= 0.95,
                    "{name}: F32 default-nprobe recall must be >= 0.95, got {recall_default}"
                );
            }
            VectorQuant::Sq8 => {
                assert!(
                    recall_full >= 0.95,
                    "{name}: SQ8 full-nprobe recall must be >= 0.95, got {recall_full}"
                );
                assert!(
                    recall_default >= 0.95,
                    "{name}: SQ8 default-nprobe recall must be >= 0.95, got {recall_default}"
                );
            }
        }
    }

    // Also verify `--vector-predicate` indexing plain JSON string literals `"[...]"`,
    // plus bound-subject scoring (`VALUES ?s { ... } (?s ?score) fn:nearest ...`).
    let json_pred = "http://ex.org/jsonVec";
    let mut json_quads = Vec::new();
    for i in 0..40usize {
        let s = format!("<http://ex.org/jdoc/{i:02}>");
        let a = (i as f32) / 40.0;
        let b = 1.0 - a;
        json_quads.push((
            s,
            format!("<{json_pred}>"),
            format!("\"[{a:.4}, {b:.4}, 0.25, -0.25]\""),
            None,
        ));
    }
    let json_opts = VectorIndexOptions {
        predicates: vec![json_pred.to_string()],
        metric: VectorMetric::Cosine,
        quant: VectorQuant::Sq8,
    };
    let json_bytes = build_in_ram_v06(
        json_quads,
        &AssembleOptions {
            with_pyramid: false,
            vector_index: Some(&json_opts),
            ..AssembleOptions::sectioned()
        },
    );
    let json_rete = Rete::open(&json_bytes).unwrap();
    let bound_rows = select_rows_sorted(
        &json_rete,
        "SELECT ?s ?score WHERE {
             VALUES ?s { <http://ex.org/jdoc/01> <http://ex.org/jdoc/39> }
             (?s ?score) <https://w3id.org/rete/fn#nearest> (<http://ex.org/jsonVec> \"[1.0, 0.0, 0.25, -0.25]\" 1 8) .
         }",
    );
    assert_eq!(bound_rows.len(), 1);
    assert_eq!(bound_rows[0]["s"], "<http://ex.org/jdoc/39>");
}
