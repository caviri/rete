use std::collections::BTreeMap;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, Mutex};
use std::time::Instant;

use crate::harness::{RunMode, SuiteCtx, SuiteReport};
use rete_core::build_record::finish_in_ram_with;
use rete_core::derived::DeriveOpts;
use rete_core::extbuild::{build_external, ExternalBuildOptions};
use rete_core::format::{verify, GraphLayout, RawQuad, Rete};
use rete_core::ingest::{assemble_dataset_opts, AssembleOptions};
use rete_core::query::{eval_query, QueryOutput, SparqlError};
use rete_core::range::{BytesReader, CountingReader};
use rete_core::v06::open::read_front;
use rete_core::v06::write::WriteOpts;
use rete_core::v06::{kind, tag, P_SHAPES, P_SPATIAL, VERSION, VERSION_09};
use rete_core::write_opts::{self, ShapeOpts};
use rete_core::{verify_ranged, PermSet, SliceReader};

static WRITE_OPTS_LOCK: Mutex<()> = Mutex::new(());
static TEMP_SEQ: AtomicU64 = AtomicU64::new(0);

const RDF_TYPE: &str = "<http://www.w3.org/1999/02/22-rdf-syntax-ns#type>";
const RDFS_LABEL: &str = "<http://www.w3.org/2000/01/rdf-schema#label>";
const GEO_AS_WKT: &str = "<http://www.opengis.net/ont/geosparql#asWKT>";
const WKT_DT: &str = "http://www.opengis.net/ont/geosparql#wktLiteral";
const WKT3_DT: &str = "https://w3id.org/rete/geo3#wktLiteral3D";
const BOX3D_DT: &str = "https://w3id.org/rete/geo3#box3dLiteral";
const WGS_LAT: &str = "<http://www.w3.org/2003/01/geo/wgs84_pos#lat>";
const WGS_LONG: &str = "<http://www.w3.org/2003/01/geo/wgs84_pos#long>";
const XSD_DOUBLE: &str = "http://www.w3.org/2001/XMLSchema#double";
const XSD_BOOLEAN: &str = "http://www.w3.org/2001/XMLSchema#boolean";
const UOM_METRE: &str = "http://www.opengis.net/def/uom/OGC/1.0/metre";
const UOM_DEGREE: &str = "http://www.opengis.net/def/uom/OGC/1.0/degree";

/// Mean Earth radius in metres used by `rete_core::geo` haversine distance.
const EARTH_R_M: f64 = 6_371_008.8;

struct TempDir(PathBuf);

impl TempDir {
    fn new(tag: &str) -> Self {
        let id = TEMP_SEQ.fetch_add(1, Ordering::Relaxed);
        let dir = std::env::temp_dir().join(format!(
            "rete-torture-geo-{tag}-{}-{id}",
            std::process::id()
        ));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).expect("create temp dir");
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

struct ShapesGuard(Option<ShapeOpts>);

impl ShapesGuard {
    fn set(next: Option<ShapeOpts>) -> Self {
        let prev = write_opts::shapes();
        write_opts::set_shapes(next);
        Self(prev)
    }
}

impl Drop for ShapesGuard {
    fn drop(&mut self) {
        write_opts::set_shapes(self.0);
    }
}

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

    fn unit(&mut self) -> f64 {
        ((self.next_u64() >> 11) as f64) * (1.0 / ((1u64 << 53) as f64))
    }

    fn range(&mut self, lo: f64, hi: f64) -> f64 {
        lo + (hi - lo) * self.unit()
    }
}

fn should_run(ctx: &SuiteCtx, case_name: &str) -> bool {
    match &ctx.filter {
        Some(f) if !f.is_empty() => {
            case_name.contains(f.as_str()) || "geosparql".contains(f.as_str())
        }
        _ => true,
    }
}

fn wkt_lit(wkt: &str) -> String {
    format!("\"{wkt}\"^^<{WKT_DT}>")
}

fn unquote_lex(tok: &str) -> &str {
    if let Some(rest) = tok.strip_prefix('"') {
        if let Some(end) = rest.rfind('"') {
            return &rest[..end];
        }
    }
    tok
}

fn parse_double_token(tok: &str) -> Option<f64> {
    unquote_lex(tok).parse::<f64>().ok()
}

fn select_sorted(rete: &Rete, sparql: &str) -> anyhow::Result<Vec<BTreeMap<String, String>>> {
    match eval_query(rete, sparql)? {
        QueryOutput::Select(_, mut rows) => {
            rows.sort();
            Ok(rows)
        }
        other => anyhow::bail!("expected Select output, got {other:?}"),
    }
}

/// Case 1: All 7 OGC WKT/WKB geometry types (`POINT`, `LINESTRING`, `POLYGON` convex / concave L-shape /
/// interior donut hole, `MULTIPOINT` both forms, `MULTILINESTRING`, `MULTIPOLYGON`, `GEOMETRYCOLLECTION`),
/// 3D `POINT Z` + `geo3:*` AABB 3D functions, CRS URI prefixes (`CRS84`, `EPSG:4326`), `wgs84:lat`/`long`,
/// and malformed WKT strings (never panics; clean unbound in `BIND` / `false` in `FILTER`).
fn case_geometry_types_holes_crs_3d_and_malformed(
    _ctx: &SuiteCtx,
    rep: &mut SuiteReport,
) -> anyhow::Result<()> {
    rep.cases += 1;

    let donut = "POLYGON((0 0, 20 0, 20 20, 0 20, 0 0), (6 6, 14 6, 14 14, 6 14, 6 6))";
    let concave_l = "POLYGON((0 0, 10 0, 10 4, 4 4, 4 10, 0 10, 0 0))";
    let convex_box = "POLYGON((0 0, 10 0, 10 10, 0 10, 0 0))";
    let multi_pt_a = "MULTIPOINT(1 1, 10 10)";
    let multi_pt_b = "MULTIPOINT((1 1), (10 10))";
    let multi_ls = "MULTILINESTRING((0 0, 5 5), (15 15, 25 25))";
    let multi_poly =
        "MULTIPOLYGON(((0 0, 4 0, 4 4, 0 4, 0 0)), ((30 30, 35 30, 35 35, 30 35, 30 30)))";
    let geom_coll = "GEOMETRYCOLLECTION(POINT(2 2), LINESTRING(0 0, 4 4))";

    let malformed_wkts = [
        "",
        "FOO(1 2)",
        "POINT(a b)",
        "POINT(NaN 1)",
        "POINT(1 Inf)",
        "POINT(9.9.9 1.0)",
        "POINT(1 2) trailing_garbage",
        "POLYGON((0 0, 1 0))",
        "POLYGON((0 0, 1 0, 1 1",
        "MULTIPOINT((1 2), (3))",
    ];

    let mut quads: Vec<RawQuad> = vec![
        (
            "<http://ex/g/pt>".into(),
            GEO_AS_WKT.into(),
            wkt_lit("POINT(3 3)"),
            None,
        ),
        (
            "<http://ex/g/pt_hole>".into(),
            GEO_AS_WKT.into(),
            wkt_lit("POINT(10 10)"),
            None,
        ),
        (
            "<http://ex/g/pt_hole_edge>".into(),
            GEO_AS_WKT.into(),
            wkt_lit("POINT(6 10)"),
            None,
        ),
        (
            "<http://ex/g/pt_outside>".into(),
            GEO_AS_WKT.into(),
            wkt_lit("POINT(25 25)"),
            None,
        ),
        (
            "<http://ex/g/pt_z>".into(),
            GEO_AS_WKT.into(),
            wkt_lit("POINT Z (3 3 999.5)"),
            None,
        ),
        (
            "<http://ex/g/pt_crs84>".into(),
            GEO_AS_WKT.into(),
            wkt_lit("<http://www.opengis.net/def/crs/OGC/1.3/CRS84> POINT(3 3)"),
            None,
        ),
        (
            "<http://ex/g/pt_epsg4326>".into(),
            GEO_AS_WKT.into(),
            wkt_lit("<http://www.opengis.net/def/crs/EPSG/0/4326> POINT(3 3)"),
            None,
        ),
        (
            "<http://ex/g/pt_empty>".into(),
            GEO_AS_WKT.into(),
            wkt_lit("POINT EMPTY"),
            None,
        ),
        (
            "<http://ex/g/ls_in_l>".into(),
            GEO_AS_WKT.into(),
            wkt_lit("LINESTRING(1 1, 1 9)"),
            None,
        ),
        (
            "<http://ex/g/ls_mouth_cross>".into(),
            GEO_AS_WKT.into(),
            wkt_lit("LINESTRING(1 9, 9 1)"),
            None,
        ),
        (
            "<http://ex/g/donut>".into(),
            GEO_AS_WKT.into(),
            wkt_lit(donut),
            None,
        ),
        (
            "<http://ex/g/concave_l>".into(),
            GEO_AS_WKT.into(),
            wkt_lit(concave_l),
            None,
        ),
        (
            "<http://ex/g/convex>".into(),
            GEO_AS_WKT.into(),
            wkt_lit(convex_box),
            None,
        ),
        (
            "<http://ex/g/mpt_a>".into(),
            GEO_AS_WKT.into(),
            wkt_lit(multi_pt_a),
            None,
        ),
        (
            "<http://ex/g/mpt_b>".into(),
            GEO_AS_WKT.into(),
            wkt_lit(multi_pt_b),
            None,
        ),
        (
            "<http://ex/g/mls>".into(),
            GEO_AS_WKT.into(),
            wkt_lit(multi_ls),
            None,
        ),
        (
            "<http://ex/g/mpoly>".into(),
            GEO_AS_WKT.into(),
            wkt_lit(multi_poly),
            None,
        ),
        (
            "<http://ex/g/gcoll>".into(),
            GEO_AS_WKT.into(),
            wkt_lit(geom_coll),
            None,
        ),
        // wgs84:lat / wgs84:long triples paired with WKT
        (
            "<http://ex/g/pt_crs84>".into(),
            WGS_LAT.into(),
            format!("\"3.0\"^^<{XSD_DOUBLE}>"),
            None,
        ),
        (
            "<http://ex/g/pt_crs84>".into(),
            WGS_LONG.into(),
            format!("\"3.0\"^^<{XSD_DOUBLE}>"),
            None,
        ),
        // 3D geo3 literals
        (
            "<http://ex/g3/origin>".into(),
            "<http://ex/geom3>".into(),
            format!("\"POINT Z(0 0 0)\"^^<{WKT3_DT}>"),
            None,
        ),
        (
            "<http://ex/g3/target>".into(),
            "<http://ex/geom3>".into(),
            format!("\"POINT Z(3 4 12)\"^^<{WKT3_DT}>"),
            None,
        ),
        (
            "<http://ex/g3/outer_box>".into(),
            "<http://ex/geom3>".into(),
            format!("\"BOX3D(0 0 0, 10 10 10)\"^^<{BOX3D_DT}>"),
            None,
        ),
        (
            "<http://ex/g3/inner_box>".into(),
            "<http://ex/geom3>".into(),
            format!("\"POLYHEDRALSURFACE Z(((2 2 2, 4 2 2, 4 4 5)))\"^^<{WKT3_DT}>"),
            None,
        ),
        (
            "<http://ex/g3/gap_box>".into(),
            "<http://ex/geom3>".into(),
            format!("\"BOX3D(0 0 12.5, 5 5 15)\"^^<{BOX3D_DT}>"),
            None,
        ),
    ];

    for (mi, bad) in malformed_wkts.iter().enumerate() {
        quads.push((
            format!("<http://ex/g/malformed_{mi:02}>"),
            GEO_AS_WKT.into(),
            wkt_lit(bad),
            None,
        ));
    }

    // Build BOTH unindexed and `--spatial-index` (in-RAM & extbuild) to verify malformed WKT
    // and all 7 OGC types never panic in WKB encoding/indexing or query evaluation!
    let plain_bytes = {
        let _lock = WRITE_OPTS_LOCK.lock().unwrap_or_else(|e| e.into_inner());
        let _sg = ShapesGuard::set(None);
        let (v05, _) = assemble_dataset_opts(
            quads.clone(),
            &AssembleOptions {
                with_pyramid: false,
                spatial_index: false,
                ..AssembleOptions::sectioned()
            },
            |_, _| Vec::new(),
        );
        finish_in_ram_with(v05, None, WriteOpts::default())?
    };
    let idx_bytes = {
        let _lock = WRITE_OPTS_LOCK.lock().unwrap_or_else(|e| e.into_inner());
        let _sg = ShapesGuard::set(None);
        let (v05, _) = assemble_dataset_opts(
            quads.clone(),
            &AssembleOptions {
                with_pyramid: false,
                spatial_index: true,
                ..AssembleOptions::sectioned()
            },
            |_, _| Vec::new(),
        );
        finish_in_ram_with(v05, None, WriteOpts::default())?
    };
    let ext_tmp = TempDir::new("types-ext");
    let ext_out = ext_tmp.path().join("out.rete");
    {
        let _lock = WRITE_OPTS_LOCK.lock().unwrap_or_else(|e| e.into_inner());
        let _sg = ShapesGuard::set(None);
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
                tmp_dir: Some(ext_tmp.path().to_path_buf()),
                spatial_index: true,
                ..Default::default()
            },
        )?;
    }
    let ext_bytes = std::fs::read(&ext_out)?;
    rep.matrix_runs += 3;

    rep.check(verify(&plain_bytes)?, || "plain types verify".into());
    rep.check(verify(&idx_bytes)?, || "indexed types verify".into());
    rep.check(verify(&ext_bytes)?, || "ext indexed types verify".into());

    for (cfg_name, bytes) in [
        ("unindexed", &plain_bytes),
        ("spatial_ram", &idx_bytes),
        ("spatial_ext", &ext_bytes),
    ] {
        let rete = Rete::open(bytes)?;

        // 1. Interior hole (donut) topology checks!
        // `pt_hole` = POINT(10 10) sits strictly inside the hole (6..14, 6..14) of `donut` (0..20, 0..20).
        let q_donut = "PREFIX geof: <http://www.opengis.net/def/function/geosparql/>
            SELECT (geof:sfWithin(?holePt, ?donut) AS ?holeWithin)
                   (geof:sfIntersects(?holePt, ?donut) AS ?holeInter)
                   (geof:sfDisjoint(?holePt, ?donut) AS ?holeDisjoint)
                   (geof:sfContains(?donut, ?holePt) AS ?donutContainsHolePt)
                   (geof:sfWithin(?solidPt, ?donut) AS ?solidWithin)
                   (geof:sfContains(?donut, ?solidPt) AS ?donutContainsSolidPt)
                   (geof:sfWithin(?edgePt, ?donut) AS ?holeEdgeWithin)
                   (geof:sfWithin(?convex, ?donut) AS ?engulfingBoxWithinDonut)
            WHERE {
                <http://ex/g/donut> <http://www.opengis.net/ont/geosparql#asWKT> ?donut .
                <http://ex/g/pt_hole> <http://www.opengis.net/ont/geosparql#asWKT> ?holePt .
                <http://ex/g/pt> <http://www.opengis.net/ont/geosparql#asWKT> ?solidPt .
                <http://ex/g/pt_hole_edge> <http://www.opengis.net/ont/geosparql#asWKT> ?edgePt .
                <http://ex/g/convex> <http://www.opengis.net/ont/geosparql#asWKT> ?convex .
            }";
        let rows = select_sorted(&rete, q_donut)?;
        rep.check_eq(rows.len(), 1, &format!("{cfg_name}: donut query row"));
        let r = &rows[0];
        let b_true = format!("\"true\"^^<{XSD_BOOLEAN}>");
        let b_false = format!("\"false\"^^<{XSD_BOOLEAN}>");
        rep.check_eq(
            r.get("holeWithin"),
            Some(&b_false),
            &format!("{cfg_name}: point inside hole is NOT sfWithin"),
        );
        rep.check_eq(
            r.get("holeInter"),
            Some(&b_false),
            &format!("{cfg_name}: point inside hole does NOT sfIntersects"),
        );
        rep.check_eq(
            r.get("holeDisjoint"),
            Some(&b_true),
            &format!("{cfg_name}: point inside hole IS sfDisjoint"),
        );
        rep.check_eq(
            r.get("donutContainsHolePt"),
            Some(&b_false),
            &format!("{cfg_name}: donut does NOT sfContains hole point"),
        );
        rep.check_eq(
            r.get("solidWithin"),
            Some(&b_true),
            &format!("{cfg_name}: annulus point IS sfWithin donut"),
        );
        rep.check_eq(
            r.get("donutContainsSolidPt"),
            Some(&b_true),
            &format!("{cfg_name}: donut sfContains annulus point"),
        );
        rep.check_eq(
            r.get("holeEdgeWithin"),
            Some(&b_true),
            &format!("{cfg_name}: hole boundary point IS sfWithin donut"),
        );
        rep.check_eq(
            r.get("engulfingBoxWithinDonut"),
            Some(&b_false),
            &format!("{cfg_name}: box overlapping void is NOT sfWithin donut"),
        );

        // 2. Concave L-shape polygon: arm segment `(1 1 -> 1 9)` is within, mouth-crossing `(1 9 -> 9 1)` is NOT within!
        let q_concave = "PREFIX geof: <http://www.opengis.net/def/function/geosparql/>
            SELECT (geof:sfWithin(?inArm, ?l) AS ?armWithin)
                   (geof:sfWithin(?mouthCross, ?l) AS ?mouthWithin)
                   (geof:sfIntersects(?mouthCross, ?l) AS ?mouthIntersects)
                   (geof:sfDisjoint(\"POINT(7 7)\"^^<http://www.opengis.net/ont/geosparql#wktLiteral>, ?l) AS ?cutoutDisjoint)
            WHERE {
                <http://ex/g/concave_l> <http://www.opengis.net/ont/geosparql#asWKT> ?l .
                <http://ex/g/ls_in_l> <http://www.opengis.net/ont/geosparql#asWKT> ?inArm .
                <http://ex/g/ls_mouth_cross> <http://www.opengis.net/ont/geosparql#asWKT> ?mouthCross .
            }";
        let lc = &select_sorted(&rete, q_concave)?[0];
        rep.check_eq(
            lc.get("armWithin"),
            Some(&b_true),
            &format!("{cfg_name}: arm linestring within concave L"),
        );
        rep.check_eq(
            lc.get("mouthWithin"),
            Some(&b_false),
            &format!("{cfg_name}: mouth-spanning linestring NOT within concave L"),
        );
        rep.check_eq(
            lc.get("mouthIntersects"),
            Some(&b_true),
            &format!("{cfg_name}: mouth-spanning linestring intersects concave L"),
        );
        rep.check_eq(
            lc.get("cutoutDisjoint"),
            Some(&b_true),
            &format!("{cfg_name}: point in L cutout is sfDisjoint"),
        );

        // 3. MultiPoint both forms (`sfEquals`), CRS84 / EPSG:4326 / POINT Z planar equality,
        // MultiPolygon island membership, MultiLineString intersection, and `geof:envelope`!
        let q_multi = "PREFIX geof: <http://www.opengis.net/def/function/geosparql/>
            SELECT (geof:sfEquals(?mptA, ?mptB) AS ?mptEq)
                   (geof:sfEquals(?pt, ?ptZ) AS ?ptZEq)
                   (geof:sfEquals(?pt, ?ptCrs84) AS ?crs84Eq)
                   (geof:sfEquals(?pt, ?ptEpsg) AS ?epsgEq)
                   (geof:sfWithin(\"POINT(32 32)\"^^<http://www.opengis.net/ont/geosparql#wktLiteral>, ?mpoly) AS ?island2Within)
                   (geof:sfDisjoint(\"POINT(15 15)\"^^<http://www.opengis.net/ont/geosparql#wktLiteral>, ?mpoly) AS ?betweenIslandsDisjoint)
                   (geof:sfIntersects(?mls, ?donut) AS ?mlsInterDonut)
                   (geof:envelope(?mls) AS ?mlsEnv)
                   (geof:sfIntersects(?gcoll, ?donut) AS ?gcollRel)
                   (geof:envelope(?gcoll) AS ?gcollEnv)
            WHERE {
                <http://ex/g/mpt_a> <http://www.opengis.net/ont/geosparql#asWKT> ?mptA .
                <http://ex/g/mpt_b> <http://www.opengis.net/ont/geosparql#asWKT> ?mptB .
                <http://ex/g/pt> <http://www.opengis.net/ont/geosparql#asWKT> ?pt .
                <http://ex/g/pt_z> <http://www.opengis.net/ont/geosparql#asWKT> ?ptZ .
                <http://ex/g/pt_crs84> <http://www.opengis.net/ont/geosparql#asWKT> ?ptCrs84 .
                <http://ex/g/pt_epsg4326> <http://www.opengis.net/ont/geosparql#asWKT> ?ptEpsg .
                <http://ex/g/mpoly> <http://www.opengis.net/ont/geosparql#asWKT> ?mpoly .
                <http://ex/g/mls> <http://www.opengis.net/ont/geosparql#asWKT> ?mls .
                <http://ex/g/donut> <http://www.opengis.net/ont/geosparql#asWKT> ?donut .
                <http://ex/g/gcoll> <http://www.opengis.net/ont/geosparql#asWKT> ?gcoll .
            }";
        let mr = &select_sorted(&rete, q_multi)?[0];
        rep.check_eq(
            mr.get("mptEq"),
            Some(&b_true),
            &format!("{cfg_name}: MULTIPOINT forms equal"),
        );
        rep.check_eq(
            mr.get("ptZEq"),
            Some(&b_true),
            &format!("{cfg_name}: POINT vs POINT Z equal in 2D"),
        );
        rep.check_eq(
            mr.get("crs84Eq"),
            Some(&b_true),
            &format!("{cfg_name}: CRS84 prefix accepted"),
        );
        rep.check_eq(
            mr.get("epsgEq"),
            Some(&b_true),
            &format!("{cfg_name}: EPSG:4326 lon/lat policy"),
        );
        rep.check_eq(
            mr.get("island2Within"),
            Some(&b_true),
            &format!("{cfg_name}: MultiPolygon island 2 within"),
        );
        rep.check_eq(
            mr.get("betweenIslandsDisjoint"),
            Some(&b_true),
            &format!("{cfg_name}: MultiPolygon water disjoint"),
        );
        rep.check_eq(
            mr.get("mlsInterDonut"),
            Some(&b_true),
            &format!("{cfg_name}: MultiLineString intersects"),
        );
        rep.check_eq(
            mr.get("mlsEnv").map(String::as_str),
            Some("\"POLYGON((0 0, 25 0, 25 25, 0 25, 0 0))\"^^<http://www.opengis.net/ont/geosparql#wktLiteral>"),
            &format!("{cfg_name}: geof:envelope(MultiLineString)"),
        );
        // GeometryCollection relation is undefined (unbound in projection), while envelope works!
        rep.check(!mr.contains_key("gcollRel"), || {
            format!("{cfg_name}: GeometryCollection relation must yield unbound (None)")
        });
        rep.check_eq(
            mr.get("gcollEnv").map(String::as_str),
            Some("\"POLYGON((0 0, 4 0, 4 4, 0 4, 0 0))\"^^<http://www.opengis.net/ont/geosparql#wktLiteral>"),
            &format!("{cfg_name}: geof:envelope(GeometryCollection)"),
        );

        // 4. `wgs84:lat` / `wgs84:long` join with `geo:asWKT`!
        let q_wgs = "PREFIX geof: <http://www.opengis.net/def/function/geosparql/>
            SELECT ?s ?lat ?lon WHERE {
                ?s <http://www.w3.org/2003/01/geo/wgs84_pos#lat> ?lat ;
                   <http://www.w3.org/2003/01/geo/wgs84_pos#long> ?lon ;
                   <http://www.opengis.net/ont/geosparql#asWKT> ?g .
                FILTER(?lat > 2.5 && ?lon < 3.5 && geof:sfWithin(?g, \"POLYGON((0 0, 5 0, 5 5, 0 5, 0 0))\"^^<http://www.opengis.net/ont/geosparql#wktLiteral>))
            }";
        let wgs_rows = select_sorted(&rete, q_wgs)?;
        rep.check_eq(
            wgs_rows.len(),
            1,
            &format!("{cfg_name}: wgs84:lat/long + WKT join"),
        );

        // 5. Malformed WKT strings: BIND produces unbound (not panic!), FILTER eliminates cleanly!
        let q_bad_bind = "PREFIX geof: <http://www.opengis.net/def/function/geosparql/>
            SELECT ?s (geof:sfIntersects(?g, \"POINT(0 0)\"^^<http://www.opengis.net/ont/geosparql#wktLiteral>) AS ?rel)
                      (geof:envelope(?g) AS ?env)
                      (geof:distance(?g, \"POINT(0 0)\"^^<http://www.opengis.net/ont/geosparql#wktLiteral>, <http://www.opengis.net/def/uom/OGC/1.0/metre>) AS ?dist)
            WHERE {
                ?s <http://www.opengis.net/ont/geosparql#asWKT> ?g .
                FILTER(STRSTARTS(STR(?s), \"http://ex/g/malformed_\"))
            }";
        let bad_rows = select_sorted(&rete, q_bad_bind)?;
        rep.check_eq(
            bad_rows.len(),
            malformed_wkts.len(),
            &format!("{cfg_name}: malformed WKT subjects scanned cleanly"),
        );
        for br in &bad_rows {
            rep.check(
                !br.contains_key("rel") && !br.contains_key("env") && !br.contains_key("dist"),
                || format!("{cfg_name}: malformed WKT must leave rel/env/dist unbound: {br:?}"),
            );
        }

        // 6. 3D `geo3:*` extension functions (`distance3D`, `contains3D`, `within3D`, `adjacent3D`)!
        let q_3d = "PREFIX geo3f: <https://w3id.org/rete/geo3/function/>
            SELECT (geo3f:distance3D(?o, ?t) AS ?d13)
                   (geo3f:contains3D(?outer, ?inner) AS ?c3d)
                   (geo3f:within3D(?inner, ?outer) AS ?w3d)
                   (geo3f:adjacent3D(?outer, ?gap, 0) AS ?adj0)
                   (geo3f:adjacent3D(?outer, ?gap, 3.0) AS ?adj3)
            WHERE {
                <http://ex/g3/origin> <http://ex/geom3> ?o .
                <http://ex/g3/target> <http://ex/geom3> ?t .
                <http://ex/g3/outer_box> <http://ex/geom3> ?outer .
                <http://ex/g3/inner_box> <http://ex/geom3> ?inner .
                <http://ex/g3/gap_box> <http://ex/geom3> ?gap .
            }";
        let r3 = &select_sorted(&rete, q_3d)?[0];
        let d13 = r3
            .get("d13")
            .and_then(|s| parse_double_token(s))
            .unwrap_or(-1.0);
        rep.check((d13 - 13.0).abs() < 1e-9, || {
            format!("{cfg_name}: geo3:distance3D(0,0,0 -> 3,4,12) expected 13.0, got {d13}")
        });
        rep.check_eq(
            r3.get("c3d"),
            Some(&b_true),
            &format!("{cfg_name}: geo3:contains3D"),
        );
        rep.check_eq(
            r3.get("w3d"),
            Some(&b_true),
            &format!("{cfg_name}: geo3:within3D"),
        );
        rep.check_eq(
            r3.get("adj0"),
            Some(&b_false),
            &format!("{cfg_name}: geo3:adjacent3D gap=0"),
        );
        rep.check_eq(
            r3.get("adj3"),
            Some(&b_true),
            &format!("{cfg_name}: geo3:adjacent3D gap=3.0"),
        );
    }

    // 7. Unimplemented OGC functions must return explicit `SparqlError::UnsupportedFunction` (never silent wrong result).
    let unimplemented_geof = [
        "http://www.opengis.net/def/function/geosparql/sfTouches",
        "http://www.opengis.net/def/function/geosparql/sfCrosses",
        "http://www.opengis.net/def/function/geosparql/sfOverlaps",
        "http://www.opengis.net/def/function/geosparql/centroid",
        "http://www.opengis.net/def/function/geosparql/buffer",
        "http://www.opengis.net/def/function/geosparql/convexHull",
        "http://www.opengis.net/def/function/geosparql/boundary",
        "http://www.opengis.net/def/function/geosparql/union",
        "http://www.opengis.net/def/function/geosparql/intersection",
        "http://www.opengis.net/def/function/geosparql/difference",
        "http://www.opengis.net/def/function/geosparql/symDifference",
    ];
    let r_plain = Rete::open(&plain_bytes)?;
    for fn_iri in unimplemented_geof {
        let q = format!(
            "SELECT (<{fn_iri}>(\"POINT(0 0)\"^^<{WKT_DT}>, \"POINT(1 1)\"^^<{WKT_DT}>) AS ?x) WHERE {{}}"
        );
        match eval_query(&r_plain, &q) {
            Err(SparqlError::UnsupportedFunction(got_iri)) => {
                rep.check_eq(
                    got_iri.as_str(),
                    fn_iri,
                    "unimplemented geof function explicitly rejected by IRI",
                );
            }
            other => {
                rep.check(false, || {
                    format!("expected UnsupportedFunction({fn_iri}), got {other:?}")
                });
            }
        }
    }

    Ok(())
}

/// Case 2: Spherical Haversine & Planar Degree `geof:distance` Torture:
/// - Equator 1° longitude (`POINT(0 0)` to `POINT(1 0)`) in metres & km (`d / 1000.0`) & degrees
/// - North Pole `POINT(0 90)` vs `POINT(180 90)` == 0m
/// - South Pole `POINT(-90 -90)` vs `POINT(90 -90)` == 0m
/// - ±180° Antimeridian `POINT(179.9 0)` to `POINT(-179.9 0)` (~22.239 km)
/// - Antipodal points `POINT(0 0)` to `POINT(180 0)` & `POINT(0 90)` to `POINT(0 -90)` (~20,015.114 km)
/// - Identical points & point-inside-polygon == 0m
/// - Unknown UOM IRI -> clean unbound
fn case_spherical_and_planar_distance(
    _ctx: &SuiteCtx,
    rep: &mut SuiteReport,
) -> anyhow::Result<()> {
    rep.cases += 1;

    let quads: Vec<RawQuad> = vec![(
        "<http://ex/anchor>".into(),
        GEO_AS_WKT.into(),
        wkt_lit("POINT(0 0)"),
        None,
    )];
    let bytes = {
        let _lock = WRITE_OPTS_LOCK.lock().unwrap_or_else(|e| e.into_inner());
        let _sg = ShapesGuard::set(None);
        let (v05, _) = assemble_dataset_opts(
            quads,
            &AssembleOptions {
                with_pyramid: false,
                ..AssembleOptions::sectioned()
            },
            |_, _| Vec::new(),
        );
        finish_in_ram_with(v05, None, WriteOpts::default())?
    };
    let rete = Rete::open(&bytes)?;

    let deg1_equator_m = 2.0 * std::f64::consts::PI * EARTH_R_M / 360.0; // 111_195.079734...
    let antimeridian_02_m = 0.2 * deg1_equator_m; // 22_239.015946...
    let antipodal_m = std::f64::consts::PI * EARTH_R_M; // 20_015_114.442...

    let metric_cases: &[(&str, &str, &str, &str, f64, f64)] = &[
        (
            "equator_1deg_m",
            "POINT(0 0)",
            "POINT(1 0)",
            UOM_METRE,
            deg1_equator_m,
            1e-3,
        ),
        (
            "equator_1deg_deg",
            "POINT(0 0)",
            "POINT(1 0)",
            UOM_DEGREE,
            1.0,
            1e-9,
        ),
        (
            "north_pole_0_vs_180",
            "POINT(0 90)",
            "POINT(180 90)",
            UOM_METRE,
            0.0,
            1e-6,
        ),
        (
            "south_pole_m90_vs_90",
            "POINT(-90 -90)",
            "POINT(90 -90)",
            UOM_METRE,
            0.0,
            1e-6,
        ),
        (
            "antimeridian_02deg_m",
            "POINT(179.9 0)",
            "POINT(-179.9 0)",
            UOM_METRE,
            antimeridian_02_m,
            1e-3,
        ),
        (
            "antipodal_equator_m",
            "POINT(0 0)",
            "POINT(180 0)",
            UOM_METRE,
            antipodal_m,
            1e-2,
        ),
        (
            "antipodal_poles_m",
            "POINT(0 90)",
            "POINT(0 -90)",
            UOM_METRE,
            antipodal_m,
            1e-2,
        ),
        (
            "identical_point_m",
            "POINT(13.405 52.52)",
            "POINT(13.405 52.52)",
            UOM_METRE,
            0.0,
            1e-12,
        ),
        (
            "identical_point_deg",
            "POINT(13.405 52.52)",
            "POINT(13.405 52.52)",
            UOM_DEGREE,
            0.0,
            1e-12,
        ),
        (
            "point_inside_poly_zero",
            "POINT(5 5)",
            "POLYGON((0 0, 10 0, 10 10, 0 10, 0 0))",
            UOM_METRE,
            0.0,
            1e-12,
        ),
        (
            "3_4_5_planar_deg",
            "POINT(0 0)",
            "LINESTRING(3 4, 3 10)",
            UOM_DEGREE,
            5.0,
            1e-9,
        ),
    ];

    for &(label, g1, g2, uom, want, tol) in metric_cases {
        let q = format!(
            "PREFIX geof: <http://www.opengis.net/def/function/geosparql/>
             SELECT (geof:distance(\"{g1}\"^^<{WKT_DT}>, \"{g2}\"^^<{WKT_DT}>, <{uom}>) AS ?d)
                    (geof:distance(\"{g1}\"^^<{WKT_DT}>, \"{g2}\"^^<{WKT_DT}>, <{uom}>) / 1000.0 AS ?dkm)
             WHERE {{ <http://ex/anchor> <http://www.opengis.net/ont/geosparql#asWKT> ?a }}"
        );
        let rows = select_sorted(&rete, &q)?;
        let got = rows
            .first()
            .and_then(|r| r.get("d"))
            .and_then(|s| parse_double_token(s));
        rep.check(got.is_some_and(|v| (v - want).abs() <= tol), || {
            format!("geof:distance({label}): got {got:?}, want {want} (±{tol})")
        });
        let got_km = rows
            .first()
            .and_then(|r| r.get("dkm"))
            .and_then(|s| parse_double_token(s));
        rep.check(
            got_km.is_some_and(|v| (v - want / 1000.0).abs() <= (tol / 1000.0).max(1e-6)),
            || {
                format!(
                    "geof:distance km({label}): got {got_km:?}, want {}",
                    want / 1000.0
                )
            },
        );
    }

    // Unknown UOM IRI yields clean unbound (type error), never panic.
    let bad_uom_rows = select_sorted(
        &rete,
        &format!(
            "PREFIX geof: <http://www.opengis.net/def/function/geosparql/>
             SELECT (geof:distance(\"POINT(0 0)\"^^<{WKT_DT}>, \"POINT(1 0)\"^^<{WKT_DT}>, <http://example.org/uom/furlong>) AS ?d)
             WHERE {{ <http://ex/anchor> <http://www.opengis.net/ont/geosparql#asWKT> ?a }}"
        ),
    )?;
    rep.check_eq(bad_uom_rows.len(), 1, "bad UOM query returns 1 row");
    rep.check(!bad_uom_rows[0].contains_key("d"), || {
        "unknown UOM IRI must leave ?d unbound".into()
    });

    Ok(())
}

/// Generate a rich global spatial dataset (`Fast = 220`, `Standard = 600`, `Soak = 2000`)
/// spanning multiple `SPATIAL_DATA` Hilbert tiles (`TILE_MAX_ENTRIES = 64`) and multiple
/// dictionary chunks, with seeded clusters around Paris, Tokyo, Antimeridian Fiji, North Pole,
/// Equator, New York, and scattered global points, polygons (convex, concave, with holes),
/// polylines, multipoints, multilinestrings, and multipolygons.
fn generate_differential_spatial_dataset(n: usize, seed: u64) -> Vec<RawQuad> {
    let mut rng = Rng64::new(seed ^ 0x5A71_A109_2026);
    let mut quads = Vec::with_capacity(n * 5);

    for i in 0..n {
        let subj = format!("<http://ex.org/feat/{i:04}>");
        let cat = match i % 3 {
            0 => "<http://ex.org/City>",
            1 => "<http://ex.org/Sensor>",
            _ => "<http://ex.org/Zone>",
        };
        quads.push((subj.clone(), RDF_TYPE.into(), cat.into(), None));
        // Pad label text slightly so dictionary spans multiple chunks even at 220 features!
        quads.push((
            subj.clone(),
            RDFS_LABEL.into(),
            format!(
                "\"Spatial Feature #{i:04} regional telemetry catalog record {:016x}\"",
                rng.next_u64()
            ),
            None,
        ));

        let (cx, cy) = if i < 16 {
            // Cluster 0: Paris (2.35, 48.85)
            (
                2.35 + rng.range(-0.07, 0.07),
                48.85 + rng.range(-0.05, 0.05),
            )
        } else if i < 30 {
            // Cluster 1: Fiji Antimeridian (±179.98, -17.80)
            let raw_lon = 179.98 + rng.range(-0.06, 0.06);
            let lon = if raw_lon > 180.0 {
                raw_lon - 360.0
            } else {
                raw_lon
            };
            (lon, -17.80 + rng.range(-0.04, 0.04))
        } else if i < 40 {
            // Cluster 2: Near North Pole (any lon, 89.96..89.999)
            (rng.range(-180.0, 180.0), rng.range(89.96, 89.999))
        } else if i < 54 {
            // Cluster 3: Tokyo (139.75, 35.68)
            (
                139.75 + rng.range(-0.08, 0.08),
                35.68 + rng.range(-0.06, 0.06),
            )
        } else if i < 66 {
            // Cluster 4: Equator / Gulf of Guinea (0.0, 0.0)
            (rng.range(-0.15, 0.15), rng.range(-0.15, 0.15))
        } else {
            // Global scatter
            (rng.range(-178.0, 178.0), rng.range(-72.0, 72.0))
        };

        quads.push((
            subj.clone(),
            WGS_LAT.into(),
            format!("\"{cy:.6}\"^^<{XSD_DOUBLE}>"),
            None,
        ));
        quads.push((
            subj.clone(),
            WGS_LONG.into(),
            format!("\"{cx:.6}\"^^<{XSD_DOUBLE}>"),
            None,
        ));

        let crs_prefix = match i % 11 {
            1 => "<http://www.opengis.net/def/crs/OGC/1.3/CRS84> ",
            2 => "<http://www.opengis.net/def/crs/EPSG/0/4326> ",
            _ => "",
        };

        let wkt_body = if i < 66 || i % 7 == 0 {
            format!("POINT({cx:.7} {cy:.7})")
        } else if i % 7 == 1 {
            // 10-vertex convex decagon (~250 B WKT)
            let rx = rng.range(0.08, 0.35);
            let ry = rng.range(0.08, 0.30);
            let mut ring = Vec::with_capacity(11);
            for k in 0..10 {
                let theta = (k as f64) * std::f64::consts::TAU / 10.0;
                let px = (cx + rx * theta.cos()).clamp(-179.95, 179.95);
                let py = (cy + ry * theta.sin()).clamp(-85.0, 85.0);
                ring.push(format!("{px:.6} {py:.6}"));
            }
            ring.push(ring[0].clone());
            format!("POLYGON(({}))", ring.join(", "))
        } else if i % 7 == 2 {
            // Donut polygon with interior hole!
            let r_out = 0.25;
            let r_in = 0.09;
            let x0 = (cx - r_out).clamp(-179.9, 179.9);
            let x1 = (cx + r_out).clamp(-179.9, 179.9);
            let y0 = (cy - r_out).clamp(-85.0, 85.0);
            let y1 = (cy + r_out).clamp(-85.0, 85.0);
            let hx0 = (cx - r_in).clamp(-179.8, 179.8);
            let hx1 = (cx + r_in).clamp(-179.8, 179.8);
            let hy0 = (cy - r_in).clamp(-84.9, 84.9);
            let hy1 = (cy + r_in).clamp(-84.9, 84.9);
            format!(
                "POLYGON(({x0:.6} {y0:.6}, {x1:.6} {y0:.6}, {x1:.6} {y1:.6}, {x0:.6} {y1:.6}, {x0:.6} {y0:.6}), \
                 ({hx0:.6} {hy0:.6}, {hx1:.6} {hy0:.6}, {hx1:.6} {hy1:.6}, {hx0:.6} {hy1:.6}, {hx0:.6} {hy0:.6}))"
            )
        } else if i % 7 == 3 {
            // 6-vertex LineString
            let mut pts = Vec::with_capacity(6);
            let (mut px, mut py) = (cx, cy);
            for _ in 0..6 {
                pts.push(format!("{px:.6} {py:.6}"));
                px = (px + rng.range(-0.15, 0.15)).clamp(-179.95, 179.95);
                py = (py + rng.range(-0.15, 0.15)).clamp(-85.0, 85.0);
            }
            format!("LINESTRING({})", pts.join(", "))
        } else if i % 7 == 4 {
            // MultiPoint
            let dx = rng.range(0.02, 0.12);
            let dy = rng.range(0.02, 0.12);
            format!(
                "MULTIPOINT(({cx:.6} {cy:.6}), ({:.6} {:.6}))",
                (cx + dx).clamp(-179.95, 179.95),
                (cy + dy).clamp(-85.0, 85.0)
            )
        } else if i % 7 == 5 {
            // MultiLineString
            let d = 0.12;
            format!(
                "MULTILINESTRING(({:.6} {:.6}, {cx:.6} {cy:.6}), ({cx:.6} {cy:.6}, {:.6} {:.6}))",
                (cx - d).clamp(-179.9, 179.9),
                (cy - d).clamp(-85.0, 85.0),
                (cx + d).clamp(-179.9, 179.9),
                (cy + d).clamp(-85.0, 85.0)
            )
        } else {
            // MultiPolygon
            let d = 0.14;
            let x0 = (cx - d).clamp(-179.9, 179.9);
            let x1 = (cx - 0.03).clamp(-179.9, 179.9);
            let x2 = (cx + 0.03).clamp(-179.9, 179.9);
            let x3 = (cx + d).clamp(-179.9, 179.9);
            let y0 = (cy - d).clamp(-85.0, 85.0);
            let y1 = (cy + d).clamp(-85.0, 85.0);
            format!(
                "MULTIPOLYGON((({x0:.6} {y0:.6}, {x1:.6} {y0:.6}, {x1:.6} {y1:.6}, {x0:.6} {y1:.6}, {x0:.6} {y0:.6})), \
                 (({x2:.6} {y0:.6}, {x3:.6} {y0:.6}, {x3:.6} {y1:.6}, {x2:.6} {y1:.6}, {x2:.6} {y0:.6})))"
            )
        };

        quads.push((
            subj,
            GEO_AS_WKT.into(),
            format!("\"{crs_prefix}{wkt_body}\"^^<{WKT_DT}>"),
            None,
        ));
    }
    quads
}

/// Case 3: Differential Spatial Index Oracle across 4 physical configurations
/// (`0x08` unindexed, `0x08` `--spatial-index` in-RAM, `0x08` `--spatial-index` `extbuild`,
/// `0x09` `--spatial-index` shape 2-perm `POS+OSP`), each opened BOTH resident & lazy `CountingReader`
/// (8 matrix handles), running 44+ spatial queries, asserting 100% identical result sets AND
/// lazy byte-fetch savings over unindexed scan!
fn case_differential_spatial_index_oracle(
    ctx: &SuiteCtx,
    rep: &mut SuiteReport,
) -> anyhow::Result<()> {
    rep.cases += 1;

    let n_features = match ctx.mode {
        // 220 > 200 features -> ceil(220 / 64) = 4 Hilbert SPATIAL_DATA tiles even in Fast mode!
        RunMode::Fast => 220usize,
        RunMode::Standard => 600usize,
        RunMode::Soak => 2_000usize,
    };
    let quads = generate_differential_spatial_dataset(n_features, ctx.seed);

    let (bytes_unindexed, bytes_08_ram, bytes_08_ext, bytes_09_shape) = {
        let _lock = WRITE_OPTS_LOCK.lock().unwrap_or_else(|e| e.into_inner());

        // 1. Unindexed `0x08`
        let unidx = {
            let _sg = ShapesGuard::set(None);
            let (v05, _) = assemble_dataset_opts(
                quads.clone(),
                &AssembleOptions {
                    with_pyramid: false,
                    graph_layout: GraphLayout::Quad,
                    spatial_index: false,
                    ..AssembleOptions::sectioned()
                },
                |_, _| Vec::new(),
            );
            finish_in_ram_with(
                v05,
                None,
                WriteOpts::default().with_derive(Some(DeriveOpts::default())),
            )?
        };

        // 2. `--spatial-index` `0x08` in-RAM
        let idx_ram = {
            let _sg = ShapesGuard::set(None);
            let (v05, _) = assemble_dataset_opts(
                quads.clone(),
                &AssembleOptions {
                    with_pyramid: false,
                    graph_layout: GraphLayout::Quad,
                    spatial_index: true,
                    ..AssembleOptions::sectioned()
                },
                |_, _| Vec::new(),
            );
            finish_in_ram_with(
                v05,
                None,
                WriteOpts::default().with_derive(Some(DeriveOpts::default())),
            )?
        };

        // 3. `--spatial-index` `0x08` `extbuild` (`--memory-budget-mb 64`)
        let idx_ext = {
            let _sg = ShapesGuard::set(None);
            let tmp = TempDir::new("diff-ext08");
            let out = tmp.path().join("ext08.rete");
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
                    perms: PermSet::ALL,
                    schema: true,
                    graphs: GraphLayout::Quad,
                    spatial_index: true,
                    ..Default::default()
                },
            )?;
            std::fs::read(&out)?
        };

        // 4. `--spatial-index` `0x09` shape 2-perm (`POS + OSP`, `omit_spo = true`)
        let idx_09 = {
            let shape_opts = ShapeOpts::default().with_omit_spo(true);
            let _sg = ShapesGuard::set(Some(shape_opts));
            let (v05, _) = assemble_dataset_opts(
                quads.clone(),
                &AssembleOptions {
                    with_pyramid: false,
                    perms: PermSet::POS_OSP,
                    graph_layout: GraphLayout::Quad,
                    spatial_index: true,
                    ..AssembleOptions::sectioned()
                },
                |_, _| Vec::new(),
            );
            finish_in_ram_with(
                v05,
                None,
                WriteOpts::default()
                    .with_derive(Some(DeriveOpts::default()))
                    .with_shapes(Some(shape_opts)),
            )?
        };

        (unidx, idx_ram, idx_ext, idx_09)
    };

    // Structural & header verification across all 4 physical images!
    for (name, img, want_ver, want_spatial, want_shape) in [
        ("unindexed_0x08", &bytes_unindexed, VERSION, false, false),
        ("spatial_0x08_ram", &bytes_08_ram, VERSION, true, false),
        ("spatial_0x08_ext", &bytes_08_ext, VERSION, true, false),
        (
            "spatial_0x09_shape2p",
            &bytes_09_shape,
            VERSION_09,
            true,
            true,
        ),
    ] {
        rep.check(verify(img)?, || format!("{name}: verify failed"));
        rep.check(verify_ranged(&SliceReader::new(img))?, || {
            format!("{name}: verify_ranged failed")
        });
        let (h, root) = read_front(&SliceReader::new(img))?;
        rep.check_eq(h.version, want_ver, &format!("{name}: format version"));
        rep.check_eq(
            h.has(P_SPATIAL),
            want_spatial,
            &format!("{name}: P_SPATIAL"),
        );
        rep.check_eq(h.has(P_SHAPES), want_shape, &format!("{name}: P_SHAPES"));
        if want_spatial {
            rep.check(
                root.unit(tag::SPATIAL).is_some()
                    && root.section(kind::SPATIAL_LEAVES).is_some()
                    && root.section(kind::SPATIAL_DATA).is_some(),
                || format!("{name}: missing spatial unit/sections"),
            );
        }
        if want_shape {
            rep.check_eq(
                h.perm_mask,
                PermSet::POS_OSP.bits(),
                &format!("{name}: 2-perm POS+OSP mask"),
            );
        }
    }

    // Order-independent Hilbert sort: `SPATIAL_LEAVES` and `SPATIAL_DATA` digests must match
    // between in-RAM `0x08` and `extbuild` `0x08`!
    let (_, root_ram) = read_front(&SliceReader::new(&bytes_08_ram))?;
    let (_, root_ext) = read_front(&SliceReader::new(&bytes_08_ext))?;
    rep.check_eq(
        root_ram.section(kind::SPATIAL_DATA).map(|s| s.digest),
        root_ext.section(kind::SPATIAL_DATA).map(|s| s.digest),
        "SPATIAL_DATA digest parity between in-RAM and extbuild",
    );
    rep.check_eq(
        root_ram.section(kind::SPATIAL_LEAVES).map(|s| s.digest),
        root_ext.section(kind::SPATIAL_LEAVES).map(|s| s.digest),
        "SPATIAL_LEAVES digest parity between in-RAM and extbuild",
    );

    // Open all 4 physical configurations in BOTH resident and lazy modes (8 handles total).
    let open_pair = |bytes: &[u8]| -> anyhow::Result<(Rete, Rete)> {
        let res = Rete::open(bytes)?;
        let cr = Arc::new(CountingReader::new(BytesReader(Arc::from(bytes))));
        let lazy = Rete::open_ranged_lazy_with(cr, 4096)?;
        Ok((res, lazy))
    };
    let (oracle_res, oracle_lazy) = open_pair(&bytes_unindexed)?;
    let (ram08_res, ram08_lazy) = open_pair(&bytes_08_ram)?;
    let (ext08_res, ext08_lazy) = open_pair(&bytes_08_ext)?;
    let (shp09_res, shp09_lazy) = open_pair(&bytes_09_shape)?;
    rep.matrix_runs += 8;

    // Build 42+ differential GeoSPARQL queries:
    // - 32 `FILTER(geof:...)` queries evaluated across ALL 8 handles (unindexed + 3 indexed × res/lazy)
    // - 12 `fn#spatial*` magic-predicate queries evaluated across all 6 indexed handles AND compared
    //   against their exact semantic `FILTER(geof:...)` equivalent on the unindexed oracle!
    let windows = [
        ("paris_tight", "POLYGON((2.20 48.75, 2.50 48.75, 2.50 48.95, 2.20 48.95, 2.20 48.75))"),
        ("western_europe", "POLYGON((-5.0 42.0, 12.0 42.0, 12.0 54.0, -5.0 54.0, -5.0 42.0))"),
        ("tokyo_bay", "POLYGON((139.50 35.50, 140.00 35.50, 140.00 35.90, 139.50 35.90, 139.50 35.50))"),
        ("equator_box", "POLYGON((-1.0 -1.0, 1.0 -1.0, 1.0 1.0, -1.0 1.0, -1.0 -1.0))"),
        ("fiji_east", "POLYGON((179.80 -18.00, 180.00 -18.00, 180.00 -17.60, 179.80 -17.60, 179.80 -18.00))"),
        ("fiji_west", "POLYGON((-180.00 -18.00, -179.80 -18.00, -179.80 -17.60, -180.00 -17.60, -180.00 -18.00))"),
        ("arctic_cap", "POLYGON((-180.0 89.90, 180.0 89.90, 180.0 90.0, -180.0 90.0, -180.0 89.90))"),
        // Paris donut window with an inner hole around central Paris!
        (
            "paris_donut",
            "POLYGON((2.20 48.75, 2.50 48.75, 2.50 48.95, 2.20 48.95, 2.20 48.75), \
             (2.33 48.83, 2.37 48.83, 2.37 48.87, 2.33 48.87, 2.33 48.83))",
        ),
    ];

    let mut filter_queries: Vec<(String, String)> = Vec::new();
    for (wname, poly) in windows {
        // 1. sfIntersects + class/label star join (exercises ShapeOrder on 0x09 too!)
        filter_queries.push((
            format!("intersects_{wname}"),
            format!(
                "PREFIX geof: <http://www.opengis.net/def/function/geosparql/>
                 SELECT ?s ?label WHERE {{
                     ?s <http://www.opengis.net/ont/geosparql#asWKT> ?g ;
                        <http://www.w3.org/2000/01/rdf-schema#label> ?label .
                     FILTER(geof:sfIntersects(?g, \"{poly}\"^^<{WKT_DT}>))
                 }}"
            ),
        ));
        // 2. sfWithin + rdf:type City/Sensor filter
        filter_queries.push((
            format!("within_{wname}"),
            format!(
                "PREFIX geof: <http://www.opengis.net/def/function/geosparql/>
                 SELECT ?s WHERE {{
                     ?s <http://www.opengis.net/ont/geosparql#asWKT> ?g .
                     FILTER(geof:sfWithin(?g, \"{poly}\"^^<{WKT_DT}>))
                 }}"
            ),
        ));
        // 3. sfContains (reversed operand order!)
        filter_queries.push((
            format!("contains_{wname}"),
            format!(
                "PREFIX geof: <http://www.opengis.net/def/function/geosparql/>
                 SELECT ?s WHERE {{
                     ?s <http://www.opengis.net/ont/geosparql#asWKT> ?g .
                     FILTER(geof:sfContains(\"{poly}\"^^<{WKT_DT}>, ?g))
                 }}"
            ),
        ));
    }

    // Distance queries (Paris, Tokyo, Antimeridian ±180°, North Pole 90°, Equator, planar degree)
    // + sfDisjoint + sfEquals + wgs84 star join!
    let extra_filter_queries = [
        (
            "dist_paris_6km",
            format!(
                "PREFIX geof: <http://www.opengis.net/def/function/geosparql/>
                 SELECT ?s WHERE {{
                     ?s <http://www.opengis.net/ont/geosparql#asWKT> ?g .
                     FILTER(geof:distance(?g, \"POINT(2.35 48.85)\"^^<{WKT_DT}>, <{UOM_METRE}>) <= 6000)
                 }}"
            ),
        ),
        (
            "dist_tokyo_8km_star",
            format!(
                "PREFIX geof: <http://www.opengis.net/def/function/geosparql/>
                 SELECT ?s ?lat ?lon WHERE {{
                     ?s a <http://ex.org/Sensor> ;
                        <http://www.w3.org/2003/01/geo/wgs84_pos#lat> ?lat ;
                        <http://www.w3.org/2003/01/geo/wgs84_pos#long> ?lon ;
                        <http://www.opengis.net/ont/geosparql#asWKT> ?g .
                     FILTER(geof:distance(?g, \"POINT(139.75 35.68)\"^^<{WKT_DT}>, <{UOM_METRE}>) < 8000)
                 }}"
            ),
        ),
        (
            "dist_antimeridian_fiji_7km",
            format!(
                "PREFIX geof: <http://www.opengis.net/def/function/geosparql/>
                 SELECT ?s ?g WHERE {{
                     ?s <http://www.opengis.net/ont/geosparql#asWKT> ?g .
                     FILTER(geof:distance(?g, \"POINT(179.99 -17.80)\"^^<{WKT_DT}>, <{UOM_METRE}>) <= 7000)
                 }}"
            ),
        ),
        (
            "dist_north_pole_6km",
            format!(
                "PREFIX geof: <http://www.opengis.net/def/function/geosparql/>
                 SELECT ?s WHERE {{
                     ?s <http://www.opengis.net/ont/geosparql#asWKT> ?g .
                     FILTER(geof:distance(?g, \"POINT(-120.0 90.0)\"^^<{WKT_DT}>, <{UOM_METRE}>) <= 6000)
                 }}"
            ),
        ),
        (
            "dist_equator_15km",
            format!(
                "PREFIX geof: <http://www.opengis.net/def/function/geosparql/>
                 SELECT ?s WHERE {{
                     ?s <http://www.opengis.net/ont/geosparql#asWKT> ?g .
                     FILTER(geof:distance(?g, \"POINT(0.0 0.0)\"^^<{WKT_DT}>, <{UOM_METRE}>) <= 15000)
                 }}"
            ),
        ),
        (
            "dist_planar_degree_paris",
            format!(
                "PREFIX geof: <http://www.opengis.net/def/function/geosparql/>
                 SELECT ?s WHERE {{
                     ?s <http://www.opengis.net/ont/geosparql#asWKT> ?g .
                     FILTER(geof:distance(?g, \"POINT(2.35 48.85)\"^^<{WKT_DT}>, <{UOM_DEGREE}>) < 0.08)
                 }}"
            ),
        ),
        (
            "disjoint_globe_hemisphere",
            format!(
                "PREFIX geof: <http://www.opengis.net/def/function/geosparql/>
                 SELECT (COUNT(?s) AS ?cnt) WHERE {{
                     ?s <http://www.opengis.net/ont/geosparql#asWKT> ?g .
                     FILTER(geof:sfDisjoint(?g, \"POLYGON((-180 -90, 0 -90, 0 90, -180 90, -180 -90))\"^^<{WKT_DT}>))
                 }}"
            ),
        ),
        (
            "equals_self_join_feat0000",
            "PREFIX geof: <http://www.opengis.net/def/function/geosparql/>
             SELECT ?s WHERE {
                 <http://ex.org/feat/0000> <http://www.opengis.net/ont/geosparql#asWKT> ?target .
                 ?s <http://www.opengis.net/ont/geosparql#asWKT> ?g .
                 FILTER(geof:sfEquals(?g, ?target))
             }"
            .to_string(),
        ),
        (
            "envelope_area_filter",
            format!(
                "PREFIX geof: <http://www.opengis.net/def/function/geosparql/>
                 SELECT ?s WHERE {{
                     ?s <http://www.opengis.net/ont/geosparql#asWKT> ?g .
                     BIND(geof:envelope(?g) AS ?env)
                     FILTER(geof:sfWithin(?env, \"POLYGON((2.0 48.0, 3.0 48.0, 3.0 49.5, 2.0 49.5, 2.0 48.0))\"^^<{WKT_DT}>))
                 }}"
            ),
        ),
    ];
    for (k, v) in extra_filter_queries {
        filter_queries.push((k.to_string(), v));
    }

    let all_eight: &[(&str, &Rete)] = &[
        ("unindexed_0x08_lazy", &oracle_lazy),
        ("spatial_0x08_ram_res", &ram08_res),
        ("spatial_0x08_ram_lazy", &ram08_lazy),
        ("spatial_0x08_ext_res", &ext08_res),
        ("spatial_0x08_ext_lazy", &ext08_lazy),
        ("spatial_0x09_shape_res", &shp09_res),
        ("spatial_0x09_shape_lazy", &shp09_lazy),
    ];

    let mut non_empty_queries = 0usize;
    for (q_label, sparql) in &filter_queries {
        let want = select_sorted(&oracle_res, sparql)?;
        if !want.is_empty() {
            non_empty_queries += 1;
        }
        for &(cfg_name, rete) in all_eight {
            let got = select_sorted(rete, sparql)?;
            rep.check_eq(
                &got,
                &want,
                &format!("differential GeoSPARQL `{q_label}` on {cfg_name}"),
            );
        }
    }
    rep.check(non_empty_queries >= 28, || {
        format!("expected >= 28 non-empty spatial queries, got {non_empty_queries}")
    });

    // Magic spatial properties (`fn#spatialIntersects`, `fn#spatialWithin`, `fn#spatialNear`,
    // including 4-arg numeric BBox, `"BOX(...)"` string, predicate-scoped, and antimeridian/pole radius!)
    // compared against exact unindexed GeoSPARQL `FILTER` oracle across all 6 indexed handles!
    let magic_pairs: Vec<(&str, String, String)> = vec![
        (
            "magic_intersects_paris",
            format!(
                "SELECT ?s ?label WHERE {{
                     (?s ?g) <https://w3id.org/rete/fn#spatialIntersects> \"POLYGON((2.20 48.75, 2.50 48.75, 2.50 48.95, 2.20 48.95, 2.20 48.75))\"^^<{WKT_DT}> .
                     ?s <http://www.w3.org/2000/01/rdf-schema#label> ?label .
                 }}"
            ),
            format!(
                "PREFIX geof: <http://www.opengis.net/def/function/geosparql/>
                 SELECT ?s ?label WHERE {{
                     ?s <http://www.opengis.net/ont/geosparql#asWKT> ?g ;
                        <http://www.w3.org/2000/01/rdf-schema#label> ?label .
                     FILTER(geof:sfIntersects(?g, \"POLYGON((2.20 48.75, 2.50 48.75, 2.50 48.95, 2.20 48.95, 2.20 48.75))\"^^<{WKT_DT}>))
                 }}"
            ),
        ),
        (
            "magic_within_paris",
            format!(
                "SELECT ?s WHERE {{
                     ?s <https://w3id.org/rete/fn#spatialWithin> \"POLYGON((2.20 48.75, 2.50 48.75, 2.50 48.95, 2.20 48.95, 2.20 48.75))\"^^<{WKT_DT}> .
                 }}"
            ),
            format!(
                "PREFIX geof: <http://www.opengis.net/def/function/geosparql/>
                 SELECT ?s WHERE {{
                     ?s <http://www.opengis.net/ont/geosparql#asWKT> ?g .
                     FILTER(geof:sfWithin(?g, \"POLYGON((2.20 48.75, 2.50 48.75, 2.50 48.95, 2.20 48.95, 2.20 48.75))\"^^<{WKT_DT}>))
                 }}"
            ),
        ),
        (
            "magic_intersects_4arg_bbox_tokyo",
            "SELECT ?s WHERE {
                 ?s <https://w3id.org/rete/fn#spatialIntersects> (139.50 35.50 140.00 35.90) .
             }"
            .into(),
            format!(
                "PREFIX geof: <http://www.opengis.net/def/function/geosparql/>
                 SELECT ?s WHERE {{
                     ?s <http://www.opengis.net/ont/geosparql#asWKT> ?g .
                     FILTER(geof:sfIntersects(?g, \"POLYGON((139.50 35.50, 140.00 35.50, 140.00 35.90, 139.50 35.90, 139.50 35.50))\"^^<{WKT_DT}>))
                 }}"
            ),
        ),
        (
            "magic_within_box_text_equator",
            "SELECT ?s WHERE {
                 ?s <https://w3id.org/rete/fn#spatialWithin> \"BOX(-1.0 -1.0, 1.0 1.0)\" .
             }"
            .into(),
            format!(
                "PREFIX geof: <http://www.opengis.net/def/function/geosparql/>
                 SELECT ?s WHERE {{
                     ?s <http://www.opengis.net/ont/geosparql#asWKT> ?g .
                     FILTER(geof:sfWithin(?g, \"POLYGON((-1.0 -1.0, 1.0 -1.0, 1.0 1.0, -1.0 1.0, -1.0 -1.0))\"^^<{WKT_DT}>))
                 }}"
            ),
        ),
        (
            "magic_pred_scoped_paris",
            format!(
                "SELECT ?s WHERE {{
                     ?s <https://w3id.org/rete/fn#spatialWithin> ({GEO_AS_WKT} \"POLYGON((2.20 48.75, 2.50 48.75, 2.50 48.95, 2.20 48.95, 2.20 48.75))\"^^<{WKT_DT}>) .
                 }}"
            ),
            format!(
                "PREFIX geof: <http://www.opengis.net/def/function/geosparql/>
                 SELECT ?s WHERE {{
                     ?s <http://www.opengis.net/ont/geosparql#asWKT> ?g .
                     FILTER(geof:sfWithin(?g, \"POLYGON((2.20 48.75, 2.50 48.75, 2.50 48.95, 2.20 48.95, 2.20 48.75))\"^^<{WKT_DT}>))
                 }}"
            ),
        ),
        (
            "magic_near_paris_6km",
            format!(
                "SELECT ?s ?g WHERE {{
                     (?s ?g) <https://w3id.org/rete/fn#spatialNear> (\"POINT(2.35 48.85)\"^^<{WKT_DT}> 6000) .
                 }}"
            ),
            format!(
                "PREFIX geof: <http://www.opengis.net/def/function/geosparql/>
                 SELECT ?s ?g WHERE {{
                     ?s <http://www.opengis.net/ont/geosparql#asWKT> ?g .
                     FILTER(geof:distance(?g, \"POINT(2.35 48.85)\"^^<{WKT_DT}>, <{UOM_METRE}>) <= 6000)
                 }}"
            ),
        ),
        (
            "magic_near_antimeridian_7km",
            format!(
                "SELECT ?s ?g WHERE {{
                     (?s ?g) <https://w3id.org/rete/fn#spatialNear> (\"POINT(179.99 -17.80)\"^^<{WKT_DT}> 7000) .
                 }}"
            ),
            format!(
                "PREFIX geof: <http://www.opengis.net/def/function/geosparql/>
                 SELECT ?s ?g WHERE {{
                     ?s <http://www.opengis.net/ont/geosparql#asWKT> ?g .
                     FILTER(geof:distance(?g, \"POINT(179.99 -17.80)\"^^<{WKT_DT}>, <{UOM_METRE}>) <= 7000)
                 }}"
            ),
        ),
        (
            "magic_near_north_pole_6km",
            format!(
                "SELECT ?s WHERE {{
                     ?s <https://w3id.org/rete/fn#spatialNear> (\"POINT(45.0 90.0)\"^^<{WKT_DT}> 6000) .
                 }}"
            ),
            format!(
                "PREFIX geof: <http://www.opengis.net/def/function/geosparql/>
                 SELECT ?s WHERE {{
                     ?s <http://www.opengis.net/ont/geosparql#asWKT> ?g .
                     FILTER(geof:distance(?g, \"POINT(45.0 90.0)\"^^<{WKT_DT}>, <{UOM_METRE}>) <= 6000)
                 }}"
            ),
        ),
        (
            "magic_within_paris_donut_hole",
            format!(
                "SELECT ?s WHERE {{
                     ?s <https://w3id.org/rete/fn#spatialWithin> \"POLYGON((2.20 48.75, 2.50 48.75, 2.50 48.95, 2.20 48.95, 2.20 48.75), (2.33 48.83, 2.37 48.83, 2.37 48.87, 2.33 48.87, 2.33 48.83))\"^^<{WKT_DT}> .
                 }}"
            ),
            format!(
                "PREFIX geof: <http://www.opengis.net/def/function/geosparql/>
                 SELECT ?s WHERE {{
                     ?s <http://www.opengis.net/ont/geosparql#asWKT> ?g .
                     FILTER(geof:sfWithin(?g, \"POLYGON((2.20 48.75, 2.50 48.75, 2.50 48.95, 2.20 48.95, 2.20 48.75), (2.33 48.83, 2.37 48.83, 2.37 48.87, 2.33 48.87, 2.33 48.83))\"^^<{WKT_DT}>))
                 }}"
            ),
        ),
    ];

    let indexed_six: &[(&str, &Rete)] = &[
        ("spatial_0x08_ram_res", &ram08_res),
        ("spatial_0x08_ram_lazy", &ram08_lazy),
        ("spatial_0x08_ext_res", &ext08_res),
        ("spatial_0x08_ext_lazy", &ext08_lazy),
        ("spatial_0x09_shape_res", &shp09_res),
        ("spatial_0x09_shape_lazy", &shp09_lazy),
    ];

    for (m_label, magic_q, filter_q) in &magic_pairs {
        let want = select_sorted(&oracle_res, filter_q)?;
        for &(cfg_name, rete) in indexed_six {
            let got = select_sorted(rete, magic_q)?;
            rep.check_eq(
                &got,
                &want,
                &format!("magic spatial `{m_label}` on {cfg_name}"),
            );
        }
    }

    // Also test `fn#spatialNear` with distance output variable `(?s ?g ?dist)` + limit `5`:
    let q_near_ranked = format!(
        "SELECT ?s ?dist WHERE {{
             (?s ?g ?dist) <https://w3id.org/rete/fn#spatialNear> (\"POINT(2.35 48.85)\"^^<{WKT_DT}> 12000 5) .
         }}"
    );
    for &(cfg_name, rete) in indexed_six {
        let rows = match eval_query(rete, &q_near_ranked)? {
            QueryOutput::Select(_, r) => r,
            other => anyhow::bail!("expected Select, got {other:?}"),
        };
        rep.check(!rows.is_empty() && rows.len() <= 5, || {
            format!(
                "{cfg_name}: spatialNear limit=5 returned {} rows",
                rows.len()
            )
        });
        let mut prev_d = -1.0f64;
        for row in &rows {
            let d = row
                .get("dist")
                .and_then(|s| parse_double_token(s))
                .unwrap_or(-1.0);
            rep.check(
                (0.0..=12_000.0).contains(&d) && d >= prev_d - 1e-9,
                || format!("{cfg_name}: spatialNear distances must be ascending in [0, 12000]: prev={prev_d}, cur={d}"),
            );
            prev_d = d;
        }
    }

    // Calling `fn#spatialIntersects` on the unindexed `0x08` file must fail cleanly naming `--spatial-index`.
    let unidx_magic_err = eval_query(&oracle_res, &magic_pairs[0].1);
    rep.check(
        unidx_magic_err
            .as_ref()
            .is_err_and(|e| e.to_string().contains("--spatial-index")),
        || format!("expected --spatial-index error on unindexed file, got {unidx_magic_err:?}"),
    );

    // Cold lazy `CountingReader` byte-budget check: selective regional queries on `--spatial-index`
    // (`0x08` and `0x09`) MUST fetch strictly fewer bytes than unindexed lazy scan!
    let selective_queries = [
        (
            "cold_paris_within",
            format!(
                "PREFIX geof: <http://www.opengis.net/def/function/geosparql/>
                 SELECT ?s WHERE {{
                     ?s <http://www.opengis.net/ont/geosparql#asWKT> ?g .
                     FILTER(geof:sfWithin(?g, \"POLYGON((2.25 48.78, 2.45 48.78, 2.45 48.92, 2.25 48.92, 2.25 48.78))\"^^<{WKT_DT}>))
                 }}"
            ),
        ),
        (
            "cold_tokyo_distance_5km",
            format!(
                "PREFIX geof: <http://www.opengis.net/def/function/geosparql/>
                 SELECT ?s WHERE {{
                     ?s <http://www.opengis.net/ont/geosparql#asWKT> ?g .
                     FILTER(geof:distance(?g, \"POINT(139.75 35.68)\"^^<{WKT_DT}>, <{UOM_METRE}>) < 5000)
                 }}"
            ),
        ),
    ];

    let measure_cold_bytes =
        |bytes: &[u8], q: &str| -> anyhow::Result<(u64, Vec<BTreeMap<String, String>>)> {
            let cr = Arc::new(CountingReader::new(BytesReader(Arc::from(bytes))));
            let lazy = Rete::open_ranged_lazy_with(cr.clone(), 4096)?;
            let before = cr.bytes_read();
            let rows = select_sorted(&lazy, q)?;
            Ok((cr.bytes_read() - before, rows))
        };

    for (sq_name, sq) in &selective_queries {
        let (unidx_bytes_read, want_rows) = measure_cold_bytes(&bytes_unindexed, sq)?;
        let (idx08_bytes_read, got08_rows) = measure_cold_bytes(&bytes_08_ram, sq)?;
        let (idx09_bytes_read, got09_rows) = measure_cold_bytes(&bytes_09_shape, sq)?;

        rep.check_eq(
            &got08_rows,
            &want_rows,
            &format!("{sq_name}: cold lazy 0x08 result"),
        );
        rep.check_eq(
            &got09_rows,
            &want_rows,
            &format!("{sq_name}: cold lazy 0x09 result"),
        );
        rep.check(
            idx08_bytes_read < unidx_bytes_read,
            || {
                format!(
                    "{sq_name}: expected spatial 0x08 lazy bytes ({idx08_bytes_read} B) < unindexed ({unidx_bytes_read} B)"
                )
            },
        );
        rep.check(
            idx09_bytes_read < unidx_bytes_read,
            || {
                format!(
                    "{sq_name}: expected spatial 0x09 lazy bytes ({idx09_bytes_read} B) < unindexed ({unidx_bytes_read} B)"
                )
            },
        );
    }

    // Total queries verified in differential suite >= 44!
    let total_diff_queries = filter_queries.len() + magic_pairs.len() + 1 + selective_queries.len();
    rep.check(total_diff_queries >= 40, || {
        format!("expected >= 40 differential spatial queries, ran {total_diff_queries}")
    });

    Ok(())
}

pub fn run(ctx: &SuiteCtx) -> anyhow::Result<SuiteReport> {
    let t0 = Instant::now();
    let mut rep = SuiteReport::new("geosparql");

    if should_run(ctx, "geometry_types_holes_crs_3d_and_malformed") {
        case_geometry_types_holes_crs_3d_and_malformed(ctx, &mut rep)?;
    }
    if should_run(ctx, "spherical_and_planar_distance") {
        case_spherical_and_planar_distance(ctx, &mut rep)?;
    }
    if should_run(ctx, "differential_spatial_index_oracle") {
        case_differential_spatial_index_oracle(ctx, &mut rep)?;
    }

    rep.elapsed_ms = t0.elapsed().as_millis();
    rep.notes.push(format!(
        "geosparql torture completed in {:?} mode (seed={:#x})",
        ctx.mode, ctx.seed
    ));
    Ok(rep)
}
