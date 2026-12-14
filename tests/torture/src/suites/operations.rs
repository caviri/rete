//! Exhaustive SPARQL 1.1 & 1.2 Operator Torture Suite (`operations`).
//!
//! Executes 380+ distinct SPARQL queries across `StorageMatrix` (all active
//! physical format & lazy-cache configurations) and cross-checks standard
//! SPARQL 1.1 / 1.2 queries against an in-memory Oxigraph 0.5 `Store`:
//! 1. Declarative `.slt` files under `tests/torture/cases/*.slt`.
//! 2. XSD Numeric Tower (`i64`/`i128` boundaries, all 12 XSD integer subtypes,
//!    38-digit `xsd:decimal` rounding & 34-digit division, `f32`/`f64` type
//!    promotion, `-0.0`/`+0.0`, `NaN`, `±INF`, division by zero, `ABS`,
//!    `CEIL`, `FLOOR`, `ROUND`, left-associative subtraction).
//! 3. All 14 XPath `math:*` functions & all 24 OpenMath CD symbols.
//! 4. Full 3×3 Kleene three-valued logic truth tables (`&&`, `||`, `!`), `IN`,
//!    `NOT IN`, `IF`, `COALESCE`, `BOUND`, `sameTerm`, XSD casts, term
//!    constructors/inspectors, and RDF 1.2 triple terms (`TRIPLE`, `isTRIPLE`,
//!    `SUBJECT`, `PREDICATE`, `OBJECT`).
//! 5. Unicode strings (`🦀`, combining accents `e\u{0301}`, CJK, Arabic RTL),
//!    SPARQL 1.2 directional tags (`LANGDIR`, `STRLANGDIR`, `hasLANG`,
//!    `hasLANGDIR`), `REGEX` (`i`, `m`, `s`, `x`, `q`) & `REPLACE`,
//!    cryptographic hashes verified against RustCrypto (`md-5`, `sha1`, `sha2`),
//!    and non-deterministic built-ins (`RAND`, `UUID`, `STRUUID`, `BNODE`).
//! 6. Dates, leap years (2000 leap century vs 1900 non-leap century), timezone
//!    offsets, W3C 14-hour unzoned vs zoned boundary (`13h59m` indeterminate vs
//!    `14h01m` determinate), XSD durations (`dayTimeDuration`,
//!    `yearMonthDuration`, `duration`), and component extractors.
//! 7. Relational algebra, GeoSPARQL 2D (`geof:*`), Geo3D (`geo3:*`), Blobs
//!    (`fn#blobSize`, `fn#blobType`, `fn#blobRef`), and seeded randomized
//!    differential SPARQL queries against Oxigraph 0.5.

use std::time::Instant;

use anyhow::{Context, Result};
use md5::Md5;
use rand::rngs::StdRng;
use rand::{Rng, SeedableRng};
use rete_core::blob::b64_encode_into;
use rete_core::ingest::{parse_trig_surface, QuotedTripleSurface, RawQuad};
use sha1::Sha1;
use sha2::{Digest, Sha256, Sha384, Sha512};

use crate::harness::{RunMode, SuiteCtx, SuiteReport};
use crate::matrix::{NormalizedOutput, StorageMatrix};
use crate::slt::run_slt_file;

const XSD: &str = "http://www.w3.org/2001/XMLSchema#";

fn expect_single_cell(
    matrix: &StorageMatrix,
    label: &str,
    sparql: &str,
    want: Option<&str>,
    check_oxi: bool,
    report: &mut SuiteReport,
) {
    if let Some(out) = matrix.assert_query(label, sparql, false, check_oxi, report) {
        match out {
            NormalizedOutput::Select { rows, .. } => {
                report.check_eq(rows.len(), 1, &format!("{label}: row count"));
                if let Some(first) = rows.first() {
                    let got = first.first().and_then(|c| c.as_deref());
                    report.check_eq(got, want, label);
                }
            }
            other => report.fail(format!("{label}: expected 1-row SELECT, got {other:?}")),
        }
    }
}

fn expect_bool_expr(
    matrix: &StorageMatrix,
    label: &str,
    expr: &str,
    want: Option<bool>,
    check_oxi: bool,
    report: &mut SuiteReport,
) {
    let sparql = format!(
        "PREFIX xsd: <{XSD}>\nPREFIX math: <http://www.w3.org/2005/xpath-functions/math#>\nSELECT ({expr} AS ?r) WHERE {{}}"
    );
    let expected_tok = want.map(|b| {
        if b {
            "\"true\"^^<http://www.w3.org/2001/XMLSchema#boolean>"
        } else {
            "\"false\"^^<http://www.w3.org/2001/XMLSchema#boolean>"
        }
    });
    expect_single_cell(matrix, label, &sparql, expected_tok, check_oxi, report);
}

fn build_rich_ops_dataset() -> Result<Vec<RawQuad>> {
    let trig = r#"
VERSION "1.2"
@prefix : <http://ex/> .
@prefix rdf: <http://www.w3.org/1999/02/22-rdf-syntax-ns#> .
@prefix rdfs: <http://www.w3.org/2000/01/rdf-schema#> .
@prefix xsd: <http://www.w3.org/2001/XMLSchema#> .
@prefix geo: <http://www.opengis.net/ont/geosparql#> .
@prefix geo3: <https://w3id.org/rete/geo3#> .

# Typed numeric entities spanning integer subtypes, decimals, floats, doubles
:n1 a :Item ; :idx 1 ; :val 10 ; :dec 1.25 ; :flt "2.5"^^xsd:float ; :dbl "4.0E0"^^xsd:double ; :grp :gA ; :label "Alpha 🦀" .
:n2 a :Item ; :idx 2 ; :val -20 ; :dec -3.75 ; :flt "-1.5"^^xsd:float ; :dbl "-2.0E0"^^xsd:double ; :grp :gA ; :label "Beta cafe\u0301" ; :opt "present-2" .
:n3 a :Item ; :idx 3 ; :val 30 ; :dec 0.50 ; :flt "0.0"^^xsd:float ; :dbl "0.5E0"^^xsd:double ; :grp :gB ; :label "Gamma 日本語" ; :opt "present-3" .
:n4 a :Item ; :idx 4 ; :val 40 ; :dec 10.0 ; :flt "4.25"^^xsd:float ; :dbl "8.0E0"^^xsd:double ; :grp :gB ; :label "مرحبا"@ar--rtl .
:n5 a :Item ; :idx 5 ; :val 0 ; :dec 0.0 ; :flt "-0.0"^^xsd:float ; :dbl "-0.0E0"^^xsd:double ; :grp :gC ; :label "Hello"@en--ltr .

# Blank nodes for mixed-type ORDER BY and BNODE / isBLANK checks
_:blankA a :Anon ; :score 5 .
_:blankB a :Anon ; :score 15 .

# Cyclic & multi-relation graph for property paths & relational algebra
:v1 :edge :v2 ; :alt :v3 ; :weight 10 .
:v2 :edge :v3 , :v4 ; :weight 20 .
:v3 :edge :v1 ; :meta :v5 ; :weight 30 .
:v4 :edge :v5 ; :weight 40 .
:v5 :alt :v1 ; :weight 50 .

# RDF 1.2 annotations and triple terms
:v1 :edge :v2 ~ :reif1 {| :confidence 0.9 ; :source "sensor" |} .
:reif2 rdf:reifies <<( :v4 :edge :v5 )>> ; :confidence 0.7 ; :source "manual" .

# GeoSPARQL 2D & 3D geometries
:placeParis geo:asWKT "POINT(2.3522 48.8566)"^^geo:wktLiteral ;
            :box3d "BOX3D(0 0 0, 10 10 10)"^^xsd:string .
:placeBox   geo:asWKT "POLYGON((2.0 48.5, 2.7 48.5, 2.7 49.1, 2.0 49.1, 2.0 48.5))"^^geo:wktLiteral ;
            :box3d "BOX3D(2 2 2, 5 5 5)"^^xsd:string .
:placeLyon  geo:asWKT "POINT(4.8357 45.7640)"^^geo:wktLiteral ;
            :box3d "BOX3D(10 0 0, 20 10 10)"^^xsd:string .

GRAPH <http://ex/named1> {
    :n1 :tag "hot" ; :rank 100 .
    :n2 :tag "warm" ; :rank 200 .
}

GRAPH <http://ex/named2> {
    :n2 :tag "cold" ; :rank 250 .
    :n3 :tag "hot" ; :rank 300 .
}
"#;
    let mut quads = parse_trig_surface(trig, QuotedTripleSurface::Rdf12)
        .map_err(|e| anyhow::anyhow!("parse rich_ops trig: {e}"))?;

    // Emit 18 additional RDF 1.2 reified triple terms so Group 4 spans multiple
    // 16-term runs and exercises `0x09` Group 4 chunk string elision cleanly.
    for k in 0..18 {
        let qt = format!(
            "<<{s} <http://ex/claim> <http://ex/target/{k:02}>>>",
            s = "<http://ex/v1>"
        );
        quads.push((
            format!("<http://ex/claimReif/{k:02}>"),
            "<http://www.w3.org/1999/02/22-rdf-syntax-ns#reifies>".into(),
            qt,
            None,
        ));
    }

    // Attach an 18 KiB PNG-headed xsd:base64Binary literal to exercise BlobSize / BlobType / BlobRef
    // across `0x08` inline and `0x09` `BLOB_DATA` configurations!
    let mut png = vec![0x89, b'P', b'N', b'G', 0x0D, 0x0A, 0x1A, 0x0A];
    for i in 0..(18 * 1024) {
        png.push(((i * 31 + 17) & 0xFF) as u8);
    }
    let mut b64 = String::new();
    b64_encode_into(&png, &mut b64);
    quads.push((
        "<http://ex/blobHolder>".into(),
        "<http://ex/payload>".into(),
        format!("\"{b64}\"^^<{XSD}base64Binary>"),
        None,
    ));

    Ok(quads)
}

fn run_numeric_tower_tests(matrix: &StorageMatrix, report: &mut SuiteReport) {
    // 1. All 12 derived XSD integer subtypes promote to xsd:integer in arithmetic
    let subtypes = [
        ("byte", "120", true),
        ("short", "-32000", true),
        ("int", "2000000000", true),
        ("long", "9000000000000000000", true),
        ("unsignedByte", "250", true),
        ("unsignedShort", "65000", true),
        ("unsignedInt", "4000000000", true),
        ("unsignedLong", "18000000000000000000", false),
        ("positiveInteger", "77", true),
        ("nonNegativeInteger", "0", true),
        ("negativeInteger", "-88", true),
        ("nonPositiveInteger", "0", true),
    ];
    for (sub, lex, check_oxi) in subtypes {
        let want_val: i128 = lex.parse::<i128>().unwrap() + 5;
        let q = format!("PREFIX xsd: <{XSD}>\nSELECT (\"{lex}\"^^xsd:{sub} + 5 AS ?v) WHERE {{}}");
        let want_tok = format!("\"{want_val}\"^^<{XSD}integer>");
        expect_single_cell(
            matrix,
            &format!("numeric:subtype_{sub}"),
            &q,
            Some(&want_tok),
            check_oxi,
            report,
        );
    }

    // 2. i64 and i128 boundary arithmetic & left-associative subtraction (`10 - 3 - 2 = 5`)
    let int_cases: &[(&str, &str, Option<&str>, bool)] = &[
        (
            "i64_max_add_1",
            "9223372036854775807 + 1",
            Some("\"9223372036854775808\"^^<http://www.w3.org/2001/XMLSchema#integer>"),
            false,
        ),
        (
            "i64_min_sub_1",
            "-9223372036854775808 - 1",
            Some("\"-9223372036854775809\"^^<http://www.w3.org/2001/XMLSchema#integer>"),
            false,
        ),
        (
            "i128_max_exact",
            "\"170141183460469231731687303715884105726\"^^xsd:integer + 1",
            Some("\"170141183460469231731687303715884105727\"^^<http://www.w3.org/2001/XMLSchema#integer>"),
            false,
        ),
        (
            "i128_max_overflow",
            "\"170141183460469231731687303715884105727\"^^xsd:integer + 1",
            None,
            true,
        ),
        (
            "i128_min_overflow",
            "\"-170141183460469231731687303715884105728\"^^xsd:integer - 1",
            None,
            true,
        ),
        (
            "left_assoc_sub",
            "10 - 3 - 2",
            Some("\"5\"^^<http://www.w3.org/2001/XMLSchema#integer>"),
            true,
        ),
        (
            "left_assoc_div",
            "100 / 10 / 2",
            Some("\"5.0\"^^<http://www.w3.org/2001/XMLSchema#decimal>"),
            false,
        ),
        (
            "unary_plus_minus",
            "+42 + (-12)",
            Some("\"30\"^^<http://www.w3.org/2001/XMLSchema#integer>"),
            true,
        ),
    ];
    for &(name, expr, want, oxi) in int_cases {
        let q = format!("PREFIX xsd: <{XSD}>\nSELECT ({expr} AS ?v) WHERE {{}}");
        expect_single_cell(matrix, &format!("numeric:{name}"), &q, want, oxi, report);
    }

    // 3. 38-digit decimal precision, rounding ties-to-even, and division by zero
    let dec_cases: &[(&str, &str, Option<&str>, bool)] = &[
        (
            "dec_38_scale_add",
            "\"0.00000000000000000000000000000000000001\"^^xsd:decimal + \"0.00000000000000000000000000000000000002\"^^xsd:decimal",
            Some("\"0.00000000000000000000000000000000000003\"^^<http://www.w3.org/2001/XMLSchema#decimal>"),
            false,
        ),
        (
            "dec_div_2_by_3_34digits",
            "2 / 3",
            Some("\"0.6666666666666666666666666666666667\"^^<http://www.w3.org/2001/XMLSchema#decimal>"),
            false,
        ),
        (
            "dec_div_zero",
            "1.5 / 0.0",
            None,
            true,
        ),
        (
            "int_div_zero",
            "42 / 0",
            None,
            true,
        ),
        (
            "round_pos_half",
            "ROUND(3.5)",
            Some("\"4.0\"^^<http://www.w3.org/2001/XMLSchema#decimal>"),
            true,
        ),
        (
            "round_neg_half",
            "ROUND(-0.5)",
            Some("\"0.0\"^^<http://www.w3.org/2001/XMLSchema#decimal>"),
            false,
        ),
        (
            "abs_neg_dec",
            "ABS(-99.75)",
            Some("\"99.75\"^^<http://www.w3.org/2001/XMLSchema#decimal>"),
            true,
        ),
        (
            "ceil_pos_dec",
            "CEIL(1.01)",
            Some("\"2.0\"^^<http://www.w3.org/2001/XMLSchema#decimal>"),
            true,
        ),
        (
            "floor_pos_dec",
            "FLOOR(1.99)",
            Some("\"1.0\"^^<http://www.w3.org/2001/XMLSchema#decimal>"),
            true,
        ),
    ];
    for &(name, expr, want, oxi) in dec_cases {
        let q = format!("PREFIX xsd: <{XSD}>\nSELECT ({expr} AS ?v) WHERE {{}}");
        expect_single_cell(matrix, &format!("numeric:{name}"), &q, want, oxi, report);
    }

    // 4. Pairwise type promotion ladder across 4 numeric types (16 combinations!)
    let ladder = [
        ("integer", "\"2\"^^xsd:integer", 0),
        ("decimal", "\"2.5\"^^xsd:decimal", 1),
        ("float", "\"1.5\"^^xsd:float", 2),
        ("double", "\"3.0E0\"^^xsd:double", 3),
    ];
    let dt_names = ["integer", "decimal", "float", "double"];
    for &(na, la, ra) in &ladder {
        for &(nb, lb, rb) in &ladder {
            let want_dt = format!("<{XSD}{}>", dt_names[ra.max(rb)]);
            let q =
                format!("PREFIX xsd: <{XSD}>\nSELECT (DATATYPE({la} + {lb}) AS ?dt) WHERE {{}}");
            expect_single_cell(
                matrix,
                &format!("numeric:promo_add_{na}_{nb}"),
                &q,
                Some(&want_dt),
                true,
                report,
            );
        }
    }

    // 5. IEEE-754 float/double edge cases: -0.0, +0.0, NaN, ±INF
    let ieee_bools: &[(&str, &str, Option<bool>, bool)] = &[
        ("neg_zero_eq_pos_zero_f32", "\"-0.0\"^^xsd:float = \"0.0\"^^xsd:float", Some(true), true),
        ("neg_zero_not_sameterm_f32", "sameTerm(\"-0.0\"^^xsd:float, \"0.0\"^^xsd:float)", Some(false), true),
        ("nan_f32_neq_self", "\"NaN\"^^xsd:float != \"NaN\"^^xsd:float", Some(true), true),
        ("nan_f32_eq_self_false", "\"NaN\"^^xsd:float = \"NaN\"^^xsd:float", Some(false), true),
        ("nan_gt_zero_false", "\"NaN\"^^xsd:double > 0", Some(false), false),
        ("nan_le_self_false", "\"NaN\"^^xsd:double <= \"NaN\"^^xsd:double", Some(false), false),
        ("inf_plus_neg_inf_is_nan", "((\"INF\"^^xsd:double + \"-INF\"^^xsd:double) != (\"INF\"^^xsd:double + \"-INF\"^^xsd:double))", Some(true), true),
        ("zero_div_zero_double_is_nan", "((0.0e0 / 0.0e0) != (0.0e0 / 0.0e0))", Some(true), true),
        ("atan2_signed_neg_zero", "math:atan2(\"-0.0\"^^xsd:double, -1.0e0) < -3.0e0", Some(true), false),
        ("atan2_signed_pos_zero", "math:atan2(\"0.0\"^^xsd:double, -1.0e0) > 3.0e0", Some(true), false),
    ];
    for &(name, expr, want, oxi) in ieee_bools {
        expect_bool_expr(matrix, &format!("ieee:{name}"), expr, want, oxi, report);
    }
}

fn run_math_and_openmath_tests(matrix: &StorageMatrix, report: &mut SuiteReport) {
    // Cover all 14 XPath `math:*` functions
    let xpath_checks: &[(&str, &str, bool)] = &[
        (
            "math_pi",
            "ABS(math:pi() - 3.141592653589793e0) < 1e-12",
            true,
        ),
        ("math_exp_0", "ABS(math:exp(0) - 1.0e0) < 1e-12", true),
        (
            "math_exp_1",
            "ABS(math:exp(1) - 2.718281828459045e0) < 1e-12",
            true,
        ),
        (
            "math_exp_neg_inf",
            "math:exp(\"-INF\"^^xsd:double) = 0.0e0",
            true,
        ),
        ("math_exp10_4", "math:exp10(4) = 1.0e4", true),
        ("math_log_1", "math:log(1) = 0.0e0", true),
        (
            "math_log_0_neg_inf",
            "math:log(0) = \"-INF\"^^xsd:double",
            true,
        ),
        ("math_log_neg_nan", "math:log(-1) != math:log(-1)", true),
        (
            "math_log10_1000",
            "ABS(math:log10(1000) - 3.0e0) < 1e-12",
            true,
        ),
        (
            "math_pow_nan_0",
            "math:pow(\"NaN\"^^xsd:double, 0) = 1.0e0",
            true,
        ),
        (
            "math_pow_1_nan",
            "math:pow(1, \"NaN\"^^xsd:double) = 1.0e0",
            true,
        ),
        ("math_pow_3_4", "math:pow(3, 4) = 81.0e0", true),
        ("math_sqrt_144", "math:sqrt(144) = 12.0e0", true),
        ("math_sqrt_neg_nan", "math:sqrt(-4) != math:sqrt(-4)", true),
        ("math_sin_0", "math:sin(0) = 0.0e0", true),
        (
            "math_cos_pi",
            "ABS(math:cos(math:pi()) + 1.0e0) < 1e-12",
            true,
        ),
        (
            "math_tan_pi4",
            "ABS(math:tan(math:pi() / 4) - 1.0e0) < 1e-12",
            true,
        ),
        (
            "math_asin_half",
            "ABS(math:asin(0.5) - (math:pi() / 6)) < 1e-12",
            true,
        ),
        (
            "math_asin_oob_nan",
            "math:asin(2.0) != math:asin(2.0)",
            true,
        ),
        (
            "math_acos_half",
            "ABS(math:acos(0.5) - (math:pi() / 3)) < 1e-12",
            true,
        ),
        (
            "math_atan_1",
            "ABS(math:atan(1) - (math:pi() / 4)) < 1e-12",
            true,
        ),
        (
            "math_atan2_y_x",
            "ABS(math:atan2(0.0e0, 1.0e0)) < 1e-12",
            true,
        ),
    ];
    for &(name, expr, _oxi) in xpath_checks {
        expect_bool_expr(
            matrix,
            &format!("xpath:{name}"),
            expr,
            Some(true),
            false,
            report,
        );
    }

    // Cover EVERY OpenMath CD symbol in `sparql/lower.rs` (`arith1`, `transc1`, `nums1`, `rounding1`, `minmax1`)
    let om_checks: &[(&str, &str)] = &[
        ("om_arith1_plus_fold", "<http://www.openmath.org/cd/arith1#plus>(1, 2, 3, 4) = 10"),
        ("om_arith1_plus_unary", "<http://www.openmath.org/cd/arith1#plus>(7) = 7"),
        ("om_arith1_times_fold", "<http://www.openmath.org/cd/arith1#times>(2, 3, 5) = 30"),
        ("om_arith1_minus", "<http://www.openmath.org/cd/arith1#minus>(20, 8) = 12"),
        ("om_arith1_divide", "<http://www.openmath.org/cd/arith1#divide>(15, 2) = 7.5"),
        ("om_arith1_unary_minus", "<http://www.openmath.org/cd/arith1#unary_minus>(19) = -19"),
        ("om_arith1_power", "<http://www.openmath.org/cd/arith1#power>(2, 8) = 256.0e0"),
        ("om_arith1_root_even", "<http://www.openmath.org/cd/arith1#root>(81, 4) = 3.0e0"),
        ("om_arith1_root_odd_neg", "<http://www.openmath.org/cd/arith1#root>(-32, 5) = -2.0e0"),
        ("om_arith1_root_even_neg_nan", "<http://www.openmath.org/cd/arith1#root>(-16, 2) != <http://www.openmath.org/cd/arith1#root>(-16, 2)"),
        ("om_arith1_abs", "<http://www.openmath.org/cd/arith1#abs>(-55) = 55"),
        ("om_transc1_exp", "ABS(<http://www.openmath.org/cd/transc1#exp>(0) - 1.0e0) < 1e-12"),
        ("om_transc1_ln", "ABS(<http://www.openmath.org/cd/transc1#ln>(<http://www.openmath.org/cd/nums1#e>()) - 1.0e0) < 1e-12"),
        ("om_transc1_log_base2", "<http://www.openmath.org/cd/transc1#log>(2, 256) = 8.0e0"),
        ("om_transc1_log_base10", "<http://www.openmath.org/cd/transc1#log>(10, 1000) = 3.0e0"),
        ("om_transc1_sin", "ABS(<http://www.openmath.org/cd/transc1#sin>(0)) < 1e-12"),
        ("om_transc1_cos", "ABS(<http://www.openmath.org/cd/transc1#cos>(0) - 1.0e0) < 1e-12"),
        ("om_transc1_tan", "ABS(<http://www.openmath.org/cd/transc1#tan>(0)) < 1e-12"),
        ("om_transc1_arcsin", "ABS(<http://www.openmath.org/cd/transc1#arcsin>(0)) < 1e-12"),
        ("om_transc1_arccos", "ABS(<http://www.openmath.org/cd/transc1#arccos>(1)) < 1e-12"),
        ("om_transc1_arctan", "ABS(<http://www.openmath.org/cd/transc1#arctan>(1) - (<http://www.openmath.org/cd/nums1#pi>() / 4)) < 1e-12"),
        ("om_rounding1_floor", "<http://www.openmath.org/cd/rounding1#floor>(-1.2) = -2.0"),
        ("om_rounding1_ceiling", "<http://www.openmath.org/cd/rounding1#ceiling>(-1.2) = -1.0"),
        ("om_rounding1_round", "<http://www.openmath.org/cd/rounding1#round>(2.5) = 3.0"),
        ("om_rounding1_trunc_pos", "<http://www.openmath.org/cd/rounding1#trunc>(2.9) = 2.0"),
        ("om_rounding1_trunc_neg", "<http://www.openmath.org/cd/rounding1#trunc>(-2.9) = -2.0"),
        ("om_minmax1_min", "<http://www.openmath.org/cd/minmax1#min>(5, -3, 1.5, 9) = -3.0"),
        ("om_minmax1_max", "<http://www.openmath.org/cd/minmax1#max>(5, -3, 12.25, 9) = 12.25"),
    ];
    for &(name, expr) in om_checks {
        expect_bool_expr(
            matrix,
            &format!("openmath:{name}"),
            expr,
            Some(true),
            false,
            report,
        );
    }
}

fn run_kleene_and_cast_tests(matrix: &StorageMatrix, report: &mut SuiteReport) {
    // Full 3x3 Kleene truth tables for `&&` (9 cases), `||` (9 cases), and `!` (3 cases) = 21 queries!
    let vals: &[(&str, &str, Option<bool>)] = &[
        ("T", "true", Some(true)),
        ("F", "false", Some(false)),
        ("E", "(1 / 0 > 0)", None),
    ];

    for &(ln, le, lv) in vals {
        let not_want = lv.map(|b| !b);
        expect_bool_expr(
            matrix,
            &format!("kleene:not_{ln}"),
            &format!("!({le})"),
            not_want,
            true,
            report,
        );

        for &(rn, re, rv) in vals {
            let and_want = match (lv, rv) {
                (Some(false), _) | (_, Some(false)) => Some(false),
                (Some(true), Some(true)) => Some(true),
                _ => None,
            };
            expect_bool_expr(
                matrix,
                &format!("kleene:and_{ln}_{rn}"),
                &format!("({le}) && ({re})"),
                and_want,
                true,
                report,
            );

            let or_want = match (lv, rv) {
                (Some(true), _) | (_, Some(true)) => Some(true),
                (Some(false), Some(false)) => Some(false),
                _ => None,
            };
            expect_bool_expr(
                matrix,
                &format!("kleene:or_{ln}_{rn}"),
                &format!("({le}) || ({re})"),
                or_want,
                true,
                report,
            );
        }
    }

    // Effective Boolean Value (EBV) rules & XSD casts & IN/NOT IN/COALESCE/IF/sameTerm
    let ebv_and_casts: &[(&str, &str, Option<bool>, bool)] = &[
        ("ebv_empty_str_false", "!(\"\")", Some(true), true),
        ("ebv_nonempty_str_true", "!(!(\"abc\"))", Some(true), true),
        ("ebv_zero_int_false", "!(0)", Some(true), true),
        ("ebv_nonzero_int_true", "!(!(42))", Some(true), true),
        ("ebv_nan_false", "!(\"NaN\"^^xsd:double)", Some(true), true),
        ("ebv_iri_error", "!(<http://ex/n1>)", None, true),
        ("in_empty_list", "1 IN ()", Some(false), true),
        ("not_in_empty_list", "1 NOT IN ()", Some(true), true),
        (
            "not_in_hit_is_false",
            "2 NOT IN (1, 1 / 0, 2)",
            Some(false),
            true,
        ),
        ("not_in_miss_with_err", "9 NOT IN (1, 1 / 0, 2)", None, true),
        ("coalesce_all_err", "COALESCE(1 / 0, ?x) = 1", None, true),
        ("sameterm_int_vs_dec", "sameTerm(1, 1.0)", Some(false), true),
        ("eq_int_vs_dec", "1 = 1.0", Some(true), true),
        ("eq_str_vs_int_false", "\"2020\" = 2020", Some(false), true),
        ("lt_str_vs_int_err", "\"2020\" < 2020", None, true),
        ("bool_lt_true", "false < true", Some(true), false),
        (
            "iri_le_self_err",
            "<http://ex/a> <= <http://ex/a>",
            None,
            false,
        ),
        (
            "cast_float_from_str",
            "xsd:float(\"2.5\") = \"2.5\"^^xsd:float",
            Some(true),
            true,
        ),
        (
            "cast_double_from_int",
            "xsd:double(8) = 8.0e0",
            Some(true),
            true,
        ),
        (
            "cast_int_from_bool_true",
            "xsd:integer(true) = 1",
            Some(true),
            true,
        ),
        (
            "cast_int_from_bool_false",
            "xsd:integer(false) = 0",
            Some(true),
            true,
        ),
        (
            "cast_dec_from_float",
            "xsd:decimal(\"1.5\"^^xsd:float) = 1.5",
            Some(true),
            true,
        ),
        (
            "cast_bool_invalid_str",
            "xsd:boolean(\"maybe\")",
            None,
            true,
        ),
        (
            "cast_double_inf",
            "xsd:double(\"INF\") = \"INF\"^^xsd:double",
            Some(true),
            true,
        ),
    ];
    for &(name, expr, want, oxi) in ebv_and_casts {
        expect_bool_expr(matrix, &format!("cast_ebv:{name}"), expr, want, oxi, report);
    }
}

fn run_strings_unicode_hashes_and_rdf12_tests(matrix: &StorageMatrix, report: &mut SuiteReport) {
    // 1. Cross-check MD5, SHA1, SHA256, SHA384, SHA512 against RustCrypto crates across ASCII & Unicode!
    let hash_inputs = ["", "rete-0.9", "🦀 Rust café مرحبا 日本語"];
    for (idx, text) in hash_inputs.iter().enumerate() {
        let want_md5 = format!("\"{:x}\"", Md5::digest(text.as_bytes()));
        let want_sha1 = format!("\"{:x}\"", Sha1::digest(text.as_bytes()));
        let want_sha256 = format!("\"{:x}\"", Sha256::digest(text.as_bytes()));
        let want_sha384 = format!("\"{:x}\"", Sha384::digest(text.as_bytes()));
        let want_sha512 = format!("\"{:x}\"", Sha512::digest(text.as_bytes()));

        for (fn_name, want) in [
            ("MD5", want_md5),
            ("SHA1", want_sha1),
            ("SHA256", want_sha256),
            ("SHA384", want_sha384),
            ("SHA512", want_sha512),
        ] {
            let q = format!("SELECT ({fn_name}(\"{text}\") AS ?h) WHERE {{}}");
            expect_single_cell(
                matrix,
                &format!("hash:{fn_name}_{idx}"),
                &q,
                Some(&want),
                true,
                report,
            );
        }
    }

    // 2. Unicode, language preservation, SUBSTR 2/3-arg, REPLACE with flags, REGEX flags, SPARQL 1.2 dir tags
    let str_cases: &[(&str, &str, Option<&str>, bool)] = &[
        (
            "substr_2arg_emoji",
            "SELECT (SUBSTR(\"🦀Rust\", 2) AS ?s) WHERE {}",
            Some("\"Rust\""),
            true,
        ),
        (
            "substr_lang_preserved",
            "SELECT (SUBSTR(\"bonjour\"@fr, 1, 3) AS ?s) WHERE {}",
            Some("\"bon\"@fr"),
            true,
        ),
        (
            "ucase_lang_preserved",
            "SELECT (UCASE(\"straße\"@de) AS ?s) WHERE {}",
            Some("\"STRASSE\"@de"),
            true,
        ),
        (
            "lcase_arabic_noop",
            "SELECT (LCASE(\"مرحبا\"@ar) AS ?s) WHERE {}",
            Some("\"مرحبا\"@ar"),
            true,
        ),
        (
            "strbefore_lang_preserved",
            "SELECT (STRBEFORE(\"alpha-beta\"@en, \"-\") AS ?s) WHERE {}",
            Some("\"alpha\"@en"),
            true,
        ),
        (
            "strafter_no_match_empty",
            "SELECT (STRAFTER(\"alpha\"@en, \"z\") AS ?s) WHERE {}",
            Some("\"\""),
            true,
        ),
        (
            "strstarts_incompatible_lang_err",
            "SELECT (STRSTARTS(\"chat\"@fr, \"ch\"@en) AS ?s) WHERE {}",
            None,
            true,
        ),
        (
            "replace_4arg_case_insensitive",
            "SELECT (REPLACE(\"Foo foo FOO\", \"foo\", \"bar\", \"i\") AS ?s) WHERE {}",
            Some("\"bar bar bar\""),
            true,
        ),
        (
            "replace_escaped_dot",
            "SELECT (REPLACE(\"a.b.c\", \"\\\\.\", \"-\") AS ?s) WHERE {}",
            Some("\"a-b-c\""),
            true,
        ),
        (
            "regex_flag_x_whitespace_and_comment",
            "SELECT (REGEX(\"foobar\", \"foo   bar  # free-spacing comment\", \"x\") AS ?ok) WHERE {}",
            Some("\"true\"^^<http://www.w3.org/2001/XMLSchema#boolean>"),
            true,
        ),
        (
            "regex_flag_q_literal_metachars",
            "SELECT (REGEX(\"price is a.b*c+ [ok\", \"a.b*c+ [ok\", \"q\") AS ?ok) WHERE {}",
            Some("\"true\"^^<http://www.w3.org/2001/XMLSchema#boolean>"),
            true,
        ),
        (
            "regex_flag_qi_case_insensitive_literal",
            "SELECT (REGEX(\"Price [A.B]\", \"[a.b]\", \"qi\") AS ?ok) WHERE {}",
            Some("\"true\"^^<http://www.w3.org/2001/XMLSchema#boolean>"),
            true,
        ),
        (
            "replace_flag_q_literal_metachars",
            "SELECT (REPLACE(\"cost a+b [x]\", \"a+b [x]\", \"OK\", \"q\") AS ?s) WHERE {}",
            Some("\"cost OK\""),
            true,
        ),
        (
            "replace_flag_qi_literal_metachars",
            "SELECT (REPLACE(\"Cost [A+B]\", \"[a+b]\", \"OK\", \"qi\") AS ?s) WHERE {}",
            Some("\"Cost OK\""),
            true,
        ),
        // W3C XPath F&O 3.0 §5.6.3 mandates literal `$` in replacement when `q` is set
        // (Oxigraph 0.5 omits `NoExpand` and expands `$1` to empty string, so `check_oxi = false`).
        (
            "replace_flag_q_literal_dollar",
            "SELECT (REPLACE(\"cost a+b\", \"a+b\", \"$1.00\", \"q\") AS ?s) WHERE {}",
            Some("\"cost $1.00\""),
            false,
        ),
        (
            "replace_flag_qi_literal_dollar",
            "SELECT (REPLACE(\"Cost [A+B]\", \"[a+b]\", \"$1\", \"qi\") AS ?s) WHERE {}",
            Some("\"Cost $1\""),
            false,
        ),
        (
            "encode_for_uri_rfc3986_unreserved",
            "SELECT (ENCODE_FOR_URI(\"A-Z_0.9~!\") AS ?s) WHERE {}",
            Some("\"A-Z_0.9~%21\""),
            true,
        ),
        (
            "concat_same_lang",
            "SELECT (CONCAT(\"bon\"@fr, \"jour\"@fr) AS ?s) WHERE {}",
            Some("\"bonjour\"@fr"),
            true,
        ),
        (
            "concat_mixed_lang_drops_tag",
            "SELECT (CONCAT(\"hello\"@en, \" \" , \"monde\"@fr) AS ?s) WHERE {}",
            Some("\"hello monde\""),
            true,
        ),
        (
            "sparql12_dir_datatype",
            "VERSION \"1.2\"\nSELECT (DATATYPE(STRLANGDIR(\"مرحبا\", \"ar\", \"rtl\")) AS ?dt) WHERE {}",
            Some("<http://www.w3.org/1999/02/22-rdf-syntax-ns#dirLangString>"),
            true,
        ),
        (
            "sparql12_bad_dir_unbound",
            "VERSION \"1.2\"\nSELECT (STRLANGDIR(\"hi\", \"en\", \"diagonal\") AS ?v) WHERE {}",
            None,
            true,
        ),
        (
            "non_det_rand_range",
            "PREFIX xsd: <http://www.w3.org/2001/XMLSchema#>\nSELECT (DATATYPE(RAND()) = xsd:double && RAND() >= 0.0e0 && RAND() < 1.0e0 AS ?ok) WHERE {}",
            Some("\"true\"^^<http://www.w3.org/2001/XMLSchema#boolean>"),
            true,
        ),
        (
            "non_det_uuid_shape",
            "SELECT (isIRI(UUID()) && STRSTARTS(STR(UUID()), \"urn:uuid:\") && UUID() != UUID() AS ?ok) WHERE {}",
            Some("\"true\"^^<http://www.w3.org/2001/XMLSchema#boolean>"),
            true,
        ),
        (
            "non_det_struuid_shape",
            "SELECT (STRLEN(STRUUID()) = 36 && REGEX(STRUUID(), \"^[0-9a-f-]{36}$\", \"i\") AS ?ok) WHERE {}",
            Some("\"true\"^^<http://www.w3.org/2001/XMLSchema#boolean>"),
            true,
        ),
        (
            "non_det_bnode_0arg",
            "SELECT (isBLANK(BNODE()) && BNODE() != BNODE() AS ?ok) WHERE {}",
            Some("\"true\"^^<http://www.w3.org/2001/XMLSchema#boolean>"),
            true,
        ),
    ];
    for &(name, q, want, oxi) in str_cases {
        expect_single_cell(matrix, &format!("strings:{name}"), q, want, oxi, report);
    }
}

fn run_temporal_and_duration_tests(matrix: &StorageMatrix, report: &mut SuiteReport) {
    // Leap years, timezone offsets, W3C 14-hour indeterminacy boundary, and XSD durations!
    let temporal_cases: &[(&str, &str, Option<bool>, bool)] = &[
        // 2000 was divisible by 400 -> valid leap day!
        (
            "leap_2000_valid",
            "\"2000-02-29T12:00:00Z\"^^xsd:dateTime < \"2000-03-01T00:00:00Z\"^^xsd:dateTime",
            Some(true),
            true,
        ),
        // 1900 was divisible by 100, not 400 -> NOT a leap year -> ill-typed literal -> `<` errors!
        (
            "non_leap_1900_ill_typed",
            "\"1900-02-29T12:00:00Z\"^^xsd:dateTime < \"1900-03-01T00:00:00Z\"^^xsd:dateTime",
            None,
            true,
        ),
        // Extreme valid XSD timezones (+14:00 and -14:00): 28 hours apart on the wall clock, same UTC instant!
        (
            "extreme_tz_plus14_minus14_same_instant",
            "\"2026-05-02T04:00:00+14:00\"^^xsd:dateTime = \"2026-05-01T00:00:00-14:00\"^^xsd:dateTime",
            Some(true),
            true,
        ),
        // W3C 14-hour unzoned vs zoned boundary:
        // 13h 59m apart => indeterminate (error -> None)!
        (
            "w3c_14h_indeterminate_13h59m",
            "\"2026-06-01T00:00:00Z\"^^xsd:dateTime < \"2026-06-01T13:59:00\"^^xsd:dateTime",
            None,
            false,
        ),
        // Strictly > 14h apart (14h 01m) => determinate `<` = true!
        (
            "w3c_14h_determinate_14h01m_lt",
            "\"2026-06-01T00:00:00Z\"^^xsd:dateTime < \"2026-06-01T14:01:00\"^^xsd:dateTime",
            Some(true),
            true,
        ),
        (
            "w3c_14h_determinate_neg_14h01m_gt",
            "\"2026-06-02T00:00:00Z\"^^xsd:dateTime > \"2026-06-01T09:59:00\"^^xsd:dateTime",
            Some(true),
            true,
        ),
        // Negative/BCE year ordering
        (
            "bce_year_ordering",
            "\"-0044-03-15\"^^xsd:date < \"0014-08-19\"^^xsd:date",
            Some(true),
            false,
        ),
        // Duration comparisons & timezone extraction as xsd:dayTimeDuration
        (
            "timezone_returns_neg_daytime_duration",
            "TIMEZONE(\"2026-06-01T10:00:00-05:30\"^^xsd:dateTime) = \"-PT5H30M\"^^xsd:dayTimeDuration",
            Some(true),
            true,
        ),
        (
            "timezone_z_is_pt0s",
            "TIMEZONE(\"2026-06-01T10:00:00Z\"^^xsd:dateTime) = \"PT0S\"^^xsd:dayTimeDuration",
            Some(true),
            true,
        ),
        (
            "daytime_duration_ordering",
            "\"-P1DT2H\"^^xsd:dayTimeDuration < \"PT30M\"^^xsd:dayTimeDuration && \"PT90M\"^^xsd:dayTimeDuration = \"PT1H30M\"^^xsd:dayTimeDuration",
            Some(true),
            false,
        ),
        (
            "yearmonth_duration_ordering",
            "\"P2Y\"^^xsd:yearMonthDuration = \"P24M\"^^xsd:yearMonthDuration && \"P1Y11M\"^^xsd:yearMonthDuration < \"P2Y\"^^xsd:yearMonthDuration",
            Some(true),
            false,
        ),
        (
            "duration_32d_gt_1m_determinate",
            "\"P32D\"^^xsd:duration > \"P1M\"^^xsd:duration",
            Some(true),
            false,
        ),
        (
            "duration_27d_lt_1m_determinate",
            "\"P27D\"^^xsd:duration < \"P1M\"^^xsd:duration",
            Some(true),
            false,
        ),
        (
            "fractional_seconds_extractor",
            "SECONDS(\"2026-06-01T10:20:30.250Z\"^^xsd:dateTime) = 30.25",
            Some(true),
            true,
        ),
    ];
    for &(name, expr, want, oxi) in temporal_cases {
        expect_bool_expr(matrix, &format!("temporal:{name}"), expr, want, oxi, report);
    }
}

fn run_geo_blob_and_algebra_tests(matrix: &StorageMatrix, report: &mut SuiteReport) {
    // 1. GeoSPARQL 2D (`geof:sfContains`, `sfWithin`, `sfIntersects`, `sfDisjoint`, `sfEquals`, `distance`, `envelope`)
    let geo_queries: &[(&str, &str, Option<&str>)] = &[
        (
            "geo_sf_contains",
            "PREFIX : <http://ex/>\nPREFIX geo: <http://www.opengis.net/ont/geosparql#>\nPREFIX geof: <http://www.opengis.net/def/function/geosparql/>\nSELECT (geof:sfContains(?box, ?pt) AS ?r) WHERE { :placeBox geo:asWKT ?box . :placeParis geo:asWKT ?pt }",
            Some("\"true\"^^<http://www.w3.org/2001/XMLSchema#boolean>"),
        ),
        (
            "geo_sf_within",
            "PREFIX : <http://ex/>\nPREFIX geo: <http://www.opengis.net/ont/geosparql#>\nPREFIX geof: <http://www.opengis.net/def/function/geosparql/>\nSELECT (geof:sfWithin(?pt, ?box) AS ?r) WHERE { :placeBox geo:asWKT ?box . :placeParis geo:asWKT ?pt }",
            Some("\"true\"^^<http://www.w3.org/2001/XMLSchema#boolean>"),
        ),
        (
            "geo_sf_intersects",
            "PREFIX : <http://ex/>\nPREFIX geo: <http://www.opengis.net/ont/geosparql#>\nPREFIX geof: <http://www.opengis.net/def/function/geosparql/>\nSELECT (geof:sfIntersects(?box, ?pt) AS ?r) WHERE { :placeBox geo:asWKT ?box . :placeParis geo:asWKT ?pt }",
            Some("\"true\"^^<http://www.w3.org/2001/XMLSchema#boolean>"),
        ),
        (
            "geo_sf_disjoint",
            "PREFIX : <http://ex/>\nPREFIX geo: <http://www.opengis.net/ont/geosparql#>\nPREFIX geof: <http://www.opengis.net/def/function/geosparql/>\nSELECT (geof:sfDisjoint(?box, ?lyon) AS ?r) WHERE { :placeBox geo:asWKT ?box . :placeLyon geo:asWKT ?lyon }",
            Some("\"true\"^^<http://www.w3.org/2001/XMLSchema#boolean>"),
        ),
        (
            "geo_sf_equals",
            "PREFIX : <http://ex/>\nPREFIX geo: <http://www.opengis.net/ont/geosparql#>\nPREFIX geof: <http://www.opengis.net/def/function/geosparql/>\nSELECT (geof:sfEquals(?pt, ?pt) AS ?r) WHERE { :placeParis geo:asWKT ?pt }",
            Some("\"true\"^^<http://www.w3.org/2001/XMLSchema#boolean>"),
        ),
        (
            "geo_distance_paris_lyon",
            "PREFIX : <http://ex/>\nPREFIX geo: <http://www.opengis.net/ont/geosparql#>\nPREFIX geof: <http://www.opengis.net/def/function/geosparql/>\nSELECT (geof:distance(?p, ?l, <http://www.opengis.net/def/uom/OGC/1.0/metre>) > 380000 && geof:distance(?p, ?l, <http://www.opengis.net/def/uom/OGC/1.0/metre>) < 410000 AS ?r) WHERE { :placeParis geo:asWKT ?p . :placeLyon geo:asWKT ?l }",
            Some("\"true\"^^<http://www.w3.org/2001/XMLSchema#boolean>"),
        ),
        (
            "geo_envelope",
            "PREFIX : <http://ex/>\nPREFIX geo: <http://www.opengis.net/ont/geosparql#>\nPREFIX geof: <http://www.opengis.net/def/function/geosparql/>\nSELECT (DATATYPE(geof:envelope(?box)) AS ?dt) WHERE { :placeBox geo:asWKT ?box }",
            Some("<http://www.opengis.net/ont/geosparql#wktLiteral>"),
        ),
        // 2. Geo3D (`geo3:contains3D`, `within3D`, `adjacent3D`, `distance3D`)
        (
            "geo3_contains_within",
            "PREFIX : <http://ex/>\nPREFIX geo3f: <https://w3id.org/rete/geo3/function/>\nSELECT (geo3f:contains3D(?outer, ?inner) && geo3f:within3D(?inner, ?outer) AS ?r) WHERE { :placeParis :box3d ?outer . :placeBox :box3d ?inner }",
            Some("\"true\"^^<http://www.w3.org/2001/XMLSchema#boolean>"),
        ),
        (
            "geo3_adjacent_and_distance",
            "PREFIX : <http://ex/>\nPREFIX geo3f: <https://w3id.org/rete/geo3/function/>\nSELECT (geo3f:adjacent3D(?a, ?b) && geo3f:distance3D(?a, ?b) = 0.0e0 AS ?r) WHERE { :placeParis :box3d ?a . :placeLyon :box3d ?b }",
            Some("\"true\"^^<http://www.w3.org/2001/XMLSchema#boolean>"),
        ),
        // 3. Blob inspection built-ins (`fn#blobSize`, `fn#blobType`)
        (
            "blob_size_and_mime",
            "PREFIX : <http://ex/>\nSELECT (<https://w3id.org/rete/fn#blobType>(?b) = \"image/png\" && <https://w3id.org/rete/fn#blobSize>(?b) = 18440 AS ?r) WHERE { :blobHolder :payload ?b }",
            Some("\"true\"^^<http://www.w3.org/2001/XMLSchema#boolean>"),
        ),
    ];
    for &(name, q, want) in geo_queries {
        expect_single_cell(matrix, &format!("ext:{name}"), q, want, false, report);
    }

    // 4. Programmatic relational algebra, mixed-type ORDER BY (UNDEF < Blank < IRI < Literal < Triple),
    //    subqueries, aggregates, property paths, named graphs — cross-checked against Oxigraph!
    let algebra_queries: &[(&str, &str, bool, bool)] = &[
        (
            "mixed_order_undef_blank_iri_lit",
            "PREFIX : <http://ex/>\nSELECT (COUNT(?v) AS ?boundCount) WHERE {\n  { SELECT ?v WHERE {\n      { ?v a :Anon }\n      UNION { VALUES ?v { UNDEF :n1 \"lit\" 42 } }\n    } ORDER BY ASC(?v) LIMIT 6\n  }\n}",
            true,
            true,
        ),
        (
            "mixed_order_sequence_parity",
            "PREFIX : <http://ex/>\nSELECT ?tag ?v WHERE {\n  VALUES (?tag ?v) {\n    (\"u\" UNDEF)\n    (\"i\" <http://ex/a>)\n    (\"s\" \"alpha\")\n  }\n} ORDER BY ASC(?v)",
            true,
            true,
        ),
        (
            "mixed_order_intra_literal_rete",
            "PREFIX : <http://ex/>\nSELECT ?tag ?v WHERE {\n  VALUES (?tag ?v) {\n    (\"s\" \"alpha\")\n    (\"n\" 10)\n    (\"b\" true)\n  }\n} ORDER BY ASC(?v)",
            true,
            false,
        ),
        (
            "nested_optional_double_filter",
            "PREFIX : <http://ex/>\nSELECT ?x ?opt ?tag WHERE {\n  ?x a :Item .\n  OPTIONAL {\n    ?x :opt ?opt .\n    OPTIONAL { GRAPH <http://ex/named1> { ?x :tag ?tag . FILTER(?tag = \"warm\") } }\n    FILTER(STRSTARTS(?opt, \"present\"))\n  }\n}",
            false,
            true,
        ),
        (
            "minus_vs_not_exists_shared_and_disjoint",
            "PREFIX : <http://ex/>\nSELECT ?x WHERE {\n  ?x a :Item ; :val ?v .\n  FILTER(?v > 0)\n  MINUS { GRAPH <http://ex/named1> { ?x :tag \"hot\" } }\n  FILTER NOT EXISTS { GRAPH <http://ex/named2> { ?x :rank 999 } }\n}",
            false,
            true,
        ),
        (
            "group_by_expr_and_having_avg",
            "PREFIX : <http://ex/>\nSELECT ?grp (COUNT(?x) AS ?c) (SUM(?val) AS ?s) (AVG(?dec) AS ?a) (MIN(?flt) AS ?mi) (MAX(?dbl) AS ?ma) WHERE {\n  ?x a :Item ; :grp ?grp ; :val ?val ; :dec ?dec ; :flt ?flt ; :dbl ?dbl .\n} GROUP BY ?grp HAVING (COUNT(?x) >= 1) ORDER BY ?grp",
            true,
            true,
        ),
        (
            "cyclic_path_combo_star_inv_neg",
            "PREFIX : <http://ex/>\nSELECT DISTINCT ?src ?dst WHERE {\n  ?src (:edge|:alt)+ ?mid .\n  ?mid !(:weight) ?dst .\n}",
            false,
            true,
        ),
        (
            "construct_from_named_graphs",
            "PREFIX : <http://ex/>\nCONSTRUCT { ?x :mergedRank ?r } WHERE {\n  GRAPH ?g { ?x :rank ?r . FILTER(?r >= 200) }\n}",
            false,
            true,
        ),
        (
            "ask_correlated_subquery",
            "PREFIX : <http://ex/>\nASK {\n  ?x a :Item ; :val ?v .\n  { SELECT (MAX(?w) AS ?maxW) WHERE { ?y :weight ?w } }\n  FILTER(?v + 20 >= ?maxW)\n}",
            false,
            true,
        ),
    ];
    for &(name, q, ordered, oxi) in algebra_queries {
        matrix.assert_query(&format!("algebra:{name}"), q, ordered, oxi, report);
    }
}

/// Deterministic seeded random SPARQL query generator (`ctx.seed`) verifying
/// 100% differential agreement across all `StorageMatrix` formats + Oxigraph 0.5!
fn run_seeded_differential_fuzzer(
    matrix: &StorageMatrix,
    ctx: &SuiteCtx,
    report: &mut SuiteReport,
) {
    let mut rng = StdRng::seed_from_u64(ctx.seed);
    let count = match ctx.mode {
        RunMode::Fast => 60,
        RunMode::Standard => 120,
        RunMode::Soak => 300,
    };

    let thresholds = [-25i32, -10, 0, 5, 15, 25, 35, 50];
    let groups = ["<http://ex/gA>", "<http://ex/gB>", "<http://ex/gC>"];
    let path_ops = [
        ":edge",
        ":edge+",
        ":edge*",
        "(:edge|:alt)+",
        "^:edge",
        ":edge/:edge",
    ];

    for i in 0..count {
        let case_name = format!("fuzz_ops:seed_{:x}_{i:03}", ctx.seed);
        if !ctx.matches_filter(&case_name) {
            continue;
        }
        let kind = rng.gen_range(0..6);
        let (sparql, ordered) = match kind {
            0 => {
                // Star BGP + numeric arithmetic FILTER + OPTIONAL
                let lo = thresholds[rng.gen_range(0..thresholds.len())];
                let hi = lo + rng.gen_range(10..60);
                let mult = rng.gen_range(1..5);
                (
                    format!(
                        "PREFIX : <http://ex/>\nSELECT ?x ?val ?opt (?val * {mult} + 3 AS ?calc) WHERE {{\n  ?x a :Item ; :val ?val ; :dec ?dec .\n  OPTIONAL {{ ?x :opt ?opt }}\n  FILTER(?val >= {lo} && ?val <= {hi})\n}} ORDER BY ?x"
                    ),
                    true,
                )
            }
            1 => {
                // MINUS vs UNION over groups
                let g1 = groups[rng.gen_range(0..groups.len())];
                let g2 = groups[rng.gen_range(0..groups.len())];
                (
                    format!(
                        "PREFIX : <http://ex/>\nSELECT DISTINCT ?x ?v WHERE {{\n  {{ ?x :grp {g1} ; :val ?v }} UNION {{ ?x a :Item ; :val ?v . FILTER(?v >= 0) }}\n  MINUS {{ ?x :grp {g2} }}\n}}"
                    ),
                    false,
                )
            }
            2 => {
                // GROUP BY + aggregates + HAVING
                let min_sum = thresholds[rng.gen_range(0..thresholds.len())];
                (
                    format!(
                        "PREFIX : <http://ex/>\nSELECT ?g (COUNT(?x) AS ?n) (SUM(?v) AS ?sv) (MIN(?d) AS ?md) (MAX(?d) AS ?xd) WHERE {{\n  ?x a :Item ; :grp ?g ; :val ?v ; :dec ?d .\n}} GROUP BY ?g HAVING (SUM(?v) >= {min_sum}) ORDER BY ?g"
                    ),
                    true,
                )
            }
            3 => {
                // Cyclic property paths + weight filter
                let p = path_ops[rng.gen_range(0..path_ops.len())];
                let min_w = rng.gen_range(10..45);
                (
                    format!(
                        "PREFIX : <http://ex/>\nSELECT DISTINCT ?a ?b ?w WHERE {{\n  ?a {p} ?b .\n  ?b :weight ?w .\n  FILTER(?w >= {min_w})\n}}"
                    ),
                    false,
                )
            }
            4 => {
                // Named graph join + COALESCE + IF
                let cutoff = rng.gen_range(100..300);
                (
                    format!(
                        "PREFIX : <http://ex/>\nSELECT ?x ?g (IF(?r >= {cutoff}, \"high\", \"low\") AS ?tier) WHERE {{\n  ?x a :Item .\n  GRAPH ?g {{ ?x :rank ?r }}\n}}"
                    ),
                    false,
                )
            }
            _ => {
                // Subquery + ORDER BY + LIMIT + OFFSET
                let lim = rng.gen_range(1..5);
                let off = rng.gen_range(0..3);
                (
                    format!(
                        "PREFIX : <http://ex/>\nSELECT ?x ?idx ?label WHERE {{\n  ?x a :Item ; :idx ?idx ; :label ?label .\n}} ORDER BY DESC(?idx) LIMIT {lim} OFFSET {off}"
                    ),
                    true,
                )
            }
        };

        matrix.assert_query(&case_name, &sparql, ordered, true, report);
    }
}

pub fn run(ctx: &SuiteCtx) -> Result<SuiteReport> {
    let t0 = Instant::now();
    let mut report = SuiteReport::new("operations");

    // 1. Execute all declarative `.slt` test files under `tests/torture/cases/*.slt`.
    let cases_dir = ctx.repo_root.join("tests/torture/cases");
    let mut slt_paths = Vec::new();
    for entry in std::fs::read_dir(&cases_dir)
        .with_context(|| format!("read_dir {}", cases_dir.display()))?
    {
        let entry = entry?;
        let path = entry.path();
        if path.extension().and_then(|s| s.to_str()) == Some("slt") {
            slt_paths.push(path);
        }
    }
    slt_paths.sort();

    let mut slt_queries = 0usize;
    for path in &slt_paths {
        slt_queries += run_slt_file(path, ctx, &mut report)?;
    }
    report.note(format!(
        "executed {} declarative SLT queries across {} .slt file(s)",
        slt_queries,
        slt_paths.len()
    ));

    // 2. Build the unified programmatic torture dataset across StorageMatrix + Oxigraph 0.5.
    let quads = build_rich_ops_dataset()?;
    let matrix = StorageMatrix::build("operations:rich", &quads, ctx.mode, &mut report)?;

    let before_prog = report.cases;
    run_numeric_tower_tests(&matrix, &mut report);
    run_math_and_openmath_tests(&matrix, &mut report);
    run_kleene_and_cast_tests(&matrix, &mut report);
    run_strings_unicode_hashes_and_rdf12_tests(&matrix, &mut report);
    run_temporal_and_duration_tests(&matrix, &mut report);
    run_geo_blob_and_algebra_tests(&matrix, &mut report);
    run_seeded_differential_fuzzer(&matrix, ctx, &mut report);
    let prog_queries = report.cases - before_prog;

    report.note(format!(
        "executed {prog_queries} programmatic + seeded differential queries across {} StorageMatrix format(s) + Oxigraph 0.5",
        matrix.instances.len()
    ));

    report.elapsed_ms = t0.elapsed().as_millis();
    Ok(report)
}
