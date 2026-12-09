//! The XPath F&O 3.1 math functions (`math:pi`, `math:sqrt`, …) and the
//! OpenMath content-dictionary IRIs that alias them and the SPARQL operators.
//!
//! F&O semantics: arguments read as `xsd:double`, `xsd:double` results, the
//! IEEE special cases, an unbound argument unbound and a non-numeric one a
//! type error. Every OpenMath alias answers as its target does.

use rete_core::{eval_query, QueryOutput, Rete, SparqlError};

const XSD: &str = "http://www.w3.org/2001/XMLSchema#";
const PREFIXES: &str = "\
PREFIX xsd: <http://www.w3.org/2001/XMLSchema#>
PREFIX math: <http://www.w3.org/2005/xpath-functions/math#>
PREFIX arith1: <http://www.openmath.org/cd/arith1#>
PREFIX transc1: <http://www.openmath.org/cd/transc1#>
PREFIX nums1: <http://www.openmath.org/cd/nums1#>
PREFIX rounding1: <http://www.openmath.org/cd/rounding1#>
PREFIX minmax1: <http://www.openmath.org/cd/minmax1#>
";

fn open(nt: &str) -> Rete {
    let quads = rete_core::ingest::parse_statements(nt, "nt").unwrap();
    let (image, _) = rete_core::ingest::assemble_dataset(quads, &[]);
    Rete::open(&image).unwrap()
}

fn query(rete: &Rete, q: &str) -> Result<Vec<Vec<Option<String>>>, SparqlError> {
    match eval_query(rete, &format!("{PREFIXES}{q}"))? {
        QueryOutput::Select(vars, rows) => Ok(rows
            .iter()
            .map(|r| vars.iter().map(|v| r.get(v).cloned()).collect())
            .collect()),
        other => panic!("expected SELECT, got {other:?}"),
    }
}

fn empty() -> Rete {
    open("<urn:a> <urn:p> \"1\" .\n")
}

/// One expression's value; `None` when it is an error (unbound).
fn val(expr: &str) -> Option<String> {
    let r = empty();
    let mut out = query(&r, &format!("SELECT ({expr} AS ?x) WHERE {{ }}")).unwrap();
    out.remove(0).remove(0)
}

fn double_term(lex: &str) -> Option<String> {
    Some(format!("\"{lex}\"^^<{XSD}double>"))
}

/// A double result as an `f64`.
fn num(expr: &str) -> f64 {
    let t = val(expr).unwrap_or_else(|| panic!("{expr} is unbound"));
    assert!(t.ends_with(&format!("^^<{XSD}double>")), "{expr}: {t}");
    let lex = t.split('"').nth(1).unwrap();
    match lex {
        "INF" => f64::INFINITY,
        "-INF" => f64::NEG_INFINITY,
        "NaN" => f64::NAN,
        l => l.parse().unwrap(),
    }
}

fn same(expr: &str, want: f64) {
    let got = num(expr);
    assert!(
        got == want || (got.is_nan() && want.is_nan()),
        "{expr}: got {got:e}, want {want:e}"
    );
}

#[test]
fn the_math_functions() {
    same("math:pi()", std::f64::consts::PI);
    same("math:exp(1)", 1f64.exp());
    same("math:exp(0)", 1.0);
    same("math:exp10(3)", 1000.0);
    same("math:exp10(-2)", 0.01);
    same("math:log(10)", 10f64.ln());
    same("math:log10(1000)", 3.0);
    same("math:pow(2, 10)", 1024.0);
    same("math:pow(2, 0.5)", 2f64.powf(0.5));
    same("math:sqrt(2)", 2f64.sqrt());
    same("math:sqrt(16)", 4.0);
    same("math:sin(1)", 1f64.sin());
    same("math:cos(1)", 1f64.cos());
    same("math:tan(1)", 1f64.tan());
    same("math:asin(0.5)", 0.5f64.asin());
    same("math:acos(0.5)", 0.5f64.acos());
    same("math:atan(1)", std::f64::consts::FRAC_PI_4);
    same("math:atan2(1, 1)", std::f64::consts::FRAC_PI_4);
    same("math:atan2(1, -1)", 1f64.atan2(-1.0));
}

#[test]
fn ieee_special_cases() {
    same("math:log(0)", f64::NEG_INFINITY);
    same("math:log(-1)", f64::NAN);
    same("math:log(math:exp(1e0) * 0e0 + 1e0 / 0e0)", f64::INFINITY);
    same("math:log10(0)", f64::NEG_INFINITY);
    same("math:log10(-1)", f64::NAN);
    same("math:sqrt(-1)", f64::NAN);
    same("math:sqrt(xsd:double(\"INF\"))", f64::INFINITY);
    same("math:exp(xsd:double(\"-INF\"))", 0.0);
    same("math:exp(xsd:double(\"INF\"))", f64::INFINITY);
    same("math:sin(xsd:double(\"INF\"))", f64::NAN);
    same("math:asin(2)", f64::NAN);
    same("math:acos(-2)", f64::NAN);
    same(
        "math:atan(xsd:double(\"INF\"))",
        std::f64::consts::FRAC_PI_2,
    );
    // pow: x^0 is 1 for any x, 1^y is 1 for any y.
    same("math:pow(xsd:double(\"NaN\"), 0)", 1.0);
    same("math:pow(1, xsd:double(\"NaN\"))", 1.0);
    same("math:pow(0e0, -1)", f64::INFINITY);
    same("math:pow(-0e0, -1)", f64::NEG_INFINITY);
    same("math:pow(-0e0, -2)", f64::INFINITY);
    same("math:pow(-8, 0.5)", f64::NAN);
    same("math:pow(-8, 2)", 64.0);
    same("math:pow(2, xsd:double(\"-INF\"))", 0.0);
    same("math:pow(-1, xsd:double(\"INF\"))", 1.0);
    // atan2 follows the signs of the zeros.
    same("math:atan2(0e0, -1)", std::f64::consts::PI);
    same("math:atan2(-0e0, -1)", -std::f64::consts::PI);
    same("math:atan2(0e0, 0e0)", 0.0);
    same("math:atan2(-0e0, 0e0)", -0.0);
    // The lexical forms.
    assert_eq!(val("math:log(0)"), double_term("-INF"));
    assert_eq!(val("math:log(-1)"), double_term("NaN"));
    assert_eq!(val("math:pow(2, 10)"), double_term("1.024E3"));
    assert_eq!(val("math:sqrt(16)"), double_term("4.0E0"));
}

#[test]
fn arguments_are_read_as_doubles_and_results_are_doubles() {
    for e in [
        "math:sqrt(4)",
        "math:sqrt(4.0)",
        "math:sqrt(4e0)",
        "math:sqrt(xsd:float(4))",
        "math:sqrt(\"4\"^^xsd:int)",
        "math:pow(2, 3.0)",
    ] {
        assert!(
            val(&format!("DATATYPE({e})")).unwrap().contains("#double>"),
            "{e}"
        );
    }
    // A decimal and an integer beyond a double's grain are read at double precision.
    same("math:sqrt(9007199254740993)", 9007199254740993f64.sqrt());
}

#[test]
fn an_unbound_argument_is_unbound_and_a_non_number_is_an_error() {
    let r = open("<urn:a> <urn:p> \"text\" .\n<urn:a> <urn:q> <urn:iri> .\n");
    let q = |expr: &str| {
        query(
            &r,
            &format!("SELECT ({expr} AS ?x) WHERE {{ <urn:a> <urn:p> ?s . <urn:a> <urn:q> ?i . OPTIONAL {{ <urn:a> <urn:none> ?u }} }}"),
        )
        .unwrap()[0][0]
            .clone()
    };
    assert_eq!(q("math:sqrt(?u)"), None);
    assert_eq!(q("math:pow(2, ?u)"), None);
    assert_eq!(q("math:sqrt(?s)"), None);
    assert_eq!(q("math:sqrt(\"4\")"), None);
    assert_eq!(q("math:sqrt(?i)"), None);
    assert_eq!(q("math:atan2(1, ?s)"), None);
    // A good value next to a bad one still works elsewhere in the row.
    assert_eq!(
        q("COALESCE(math:sqrt(?s), math:sqrt(9))"),
        double_term("3.0E0")
    );
}

#[test]
fn the_functions_read_variables() {
    let r = open(
        "<urn:a> <urn:v> \"4\"^^<http://www.w3.org/2001/XMLSchema#integer> .\n\
         <urn:b> <urn:v> \"2.25\"^^<http://www.w3.org/2001/XMLSchema#decimal> .\n\
         <urn:c> <urn:v> \"-1\"^^<http://www.w3.org/2001/XMLSchema#integer> .\n",
    );
    let out = query(
        &r,
        "SELECT ?v (math:sqrt(?v) AS ?r) WHERE { ?s <urn:v> ?v } ORDER BY ?v",
    )
    .unwrap();
    assert_eq!(out[0][1], double_term("NaN"));
    assert_eq!(out[1][1], double_term("1.5E0"));
    assert_eq!(out[2][1], double_term("2.0E0"));
    // In an aggregate.
    let out = query(
        &r,
        "SELECT (SUM(math:pow(?v, 2)) AS ?s) WHERE { ?s <urn:v> ?v }",
    )
    .unwrap();
    assert_eq!(out[0][0], double_term("2.20625E1"));
}

// --- OpenMath ------------------------------------------------------------------

/// Each alias against the expression it stands for.
#[test]
fn every_openmath_alias_answers_as_its_target() {
    let pairs = [
        ("arith1:plus(1, 2)", "1 + 2"),
        ("arith1:plus(1, 2, 3, 4)", "1 + 2 + 3 + 4"),
        ("arith1:plus(0.1, 0.2)", "0.1 + 0.2"),
        ("arith1:plus(1, 2.5, 1e0)", "1 + 2.5 + 1e0"),
        ("arith1:plus(7)", "7 + 0"),
        ("arith1:minus(5, 3)", "5 - 3"),
        ("arith1:minus(5, 3.5)", "5 - 3.5"),
        ("arith1:times(2, 3)", "2 * 3"),
        ("arith1:times(2, 3, 4)", "2 * 3 * 4"),
        ("arith1:times(1.5, 2)", "1.5 * 2"),
        ("arith1:times(7)", "7 * 1"),
        ("arith1:divide(1, 4)", "1 / 4"),
        ("arith1:divide(1, 3)", "1 / 3"),
        ("arith1:unary_minus(3)", "-(3)"),
        ("arith1:unary_minus(0.0e0)", "-(0.0e0)"),
        ("arith1:power(2, 10)", "math:pow(2, 10)"),
        ("arith1:abs(-5)", "ABS(-5)"),
        ("arith1:abs(-5.5)", "ABS(-5.5)"),
        ("arith1:abs(-5.5e0)", "ABS(-5.5e0)"),
        ("transc1:exp(1)", "math:exp(1)"),
        ("transc1:ln(10)", "math:log(10)"),
        ("transc1:sin(1)", "math:sin(1)"),
        ("transc1:cos(1)", "math:cos(1)"),
        ("transc1:tan(1)", "math:tan(1)"),
        ("transc1:arcsin(0.5)", "math:asin(0.5)"),
        ("transc1:arccos(0.5)", "math:acos(0.5)"),
        ("transc1:arctan(1)", "math:atan(1)"),
        ("nums1:pi()", "math:pi()"),
        ("rounding1:floor(-1.5)", "FLOOR(-1.5)"),
        ("rounding1:floor(2)", "FLOOR(2)"),
        ("rounding1:ceiling(1.2)", "CEIL(1.2)"),
        ("rounding1:ceiling(1.2e0)", "CEIL(1.2e0)"),
        ("rounding1:round(2.5)", "ROUND(2.5)"),
        ("rounding1:round(-2.5)", "ROUND(-2.5)"),
    ];
    for (alias, target) in pairs {
        let a = val(alias);
        assert!(a.is_some(), "{alias} is unbound");
        assert_eq!(a, val(target), "{alias} against {target}");
    }
    // An alias of an operator is exact too: no double on the way.
    assert_eq!(
        val("arith1:plus(9007199254740993, 1)"),
        Some(format!("\"9007199254740994\"^^<{XSD}integer>"))
    );
    assert_eq!(
        val("arith1:plus(0.1, 0.2)"),
        Some(format!("\"0.3\"^^<{XSD}decimal>"))
    );
    assert_eq!(
        val("arith1:times(0.25, 4)"),
        Some(format!("\"1.0\"^^<{XSD}decimal>"))
    );
}

#[test]
fn trunc_goes_toward_zero_and_keeps_the_type() {
    let dec = |l: &str| Some(format!("\"{l}\"^^<{XSD}decimal>"));
    let int = |l: &str| Some(format!("\"{l}\"^^<{XSD}integer>"));
    assert_eq!(val("rounding1:trunc(2.7)"), dec("2.0"));
    assert_eq!(val("rounding1:trunc(-2.7)"), dec("-2.0"));
    assert_eq!(val("rounding1:trunc(-0.5)"), dec("0.0"));
    assert_eq!(val("rounding1:trunc(7)"), int("7"));
    assert_eq!(
        val("rounding1:trunc(-9007199254740993)"),
        int("-9007199254740993")
    );
    assert_eq!(val("rounding1:trunc(2.7e0)"), double_term("2.0E0"));
    assert_eq!(val("rounding1:trunc(-2.7e0)"), double_term("-2.0E0"));
    assert_eq!(val("rounding1:trunc(\"2.7\")"), None);
}

#[test]
fn root_is_the_real_nth_root() {
    same("arith1:root(8, 3)", 2.0);
    same("arith1:root(-8, 3)", -2.0);
    same("arith1:root(16, 4)", 2.0);
    same("arith1:root(-16, 4)", f64::NAN);
    same("arith1:root(-4, 2)", f64::NAN);
    same("arith1:root(9, 2)", 3.0);
    same("arith1:root(1024, 10)", 2.0);
    same("arith1:root(2, 2)", 2f64.sqrt());
    same("arith1:root(0, 3)", 0.0);
    same("arith1:root(4, 0)", f64::NAN);
    same("arith1:root(8, 0.5)", 64.0);
    same("arith1:root(-8, 0.5)", f64::NAN);
    same("arith1:root(27, 3.0)", 3.0);
    assert_eq!(val("arith1:root(\"8\", 3)"), None);
}

#[test]
fn log_takes_the_base_first() {
    same("transc1:log(2, 8)", 3.0);
    same("transc1:log(10, 1000)", 3.0);
    same("transc1:log(3, 81)", 81f64.ln() / 3f64.ln());
    same("transc1:log(2, 0)", f64::NEG_INFINITY);
    same("transc1:log(2, -1)", f64::NAN);
    // The other order is a different number.
    same("transc1:log(8, 2)", 2f64.ln() / 8f64.ln());
}

#[test]
fn e_and_pi_are_constants() {
    same("nums1:e()", std::f64::consts::E);
    same("nums1:pi()", std::f64::consts::PI);
    same("transc1:ln(nums1:e())", 1.0);
}

#[test]
fn min_and_max_take_several_arguments_and_promote() {
    let int = |l: &str| Some(format!("\"{l}\"^^<{XSD}integer>"));
    let dec = |l: &str| Some(format!("\"{l}\"^^<{XSD}decimal>"));
    assert_eq!(val("minmax1:min(3, 1, 2)"), int("1"));
    assert_eq!(val("minmax1:max(3, 1, 2)"), int("3"));
    assert_eq!(val("minmax1:min(5)"), int("5"));
    // Promotion to the widest type: an integer among decimals is a decimal.
    assert_eq!(val("minmax1:min(3, 1.5, 2)"), dec("1.5"));
    assert_eq!(val("minmax1:max(3, 1.5, 2)"), dec("3.0"));
    assert_eq!(val("minmax1:max(1, 2.0e0)"), double_term("2.0E0"));
    assert_eq!(val("minmax1:min(1, 2.0e0)"), double_term("1.0E0"));
    assert_eq!(
        val("minmax1:max(9007199254740993, 9007199254740992)"),
        int("9007199254740993")
    );
    assert_eq!(val("minmax1:min(-1, -2.5, 0)"), dec("-2.5"));
    // A NaN makes the result NaN.
    assert_eq!(
        val("minmax1:max(1, xsd:double(\"NaN\"), 2)"),
        double_term("NaN")
    );
    // A non-number is an error.
    assert_eq!(val("minmax1:max(1, \"2\")"), None);
}

#[test]
fn a_wrong_argument_count_is_an_error_that_names_the_function() {
    let r = empty();
    for (call, name) in [
        ("arith1:plus()", "arith1#plus"),
        ("arith1:minus(1)", "arith1#minus"),
        ("arith1:minus(1, 2, 3)", "arith1#minus"),
        ("arith1:divide(1)", "arith1#divide"),
        ("arith1:unary_minus(1, 2)", "arith1#unary_minus"),
        ("arith1:power(1)", "arith1#power"),
        ("arith1:root(1)", "arith1#root"),
        ("transc1:log(2)", "transc1#log"),
        ("transc1:sin()", "transc1#sin"),
        ("nums1:pi(1)", "nums1#pi"),
        ("minmax1:min()", "minmax1#min"),
        ("math:sqrt()", "math#sqrt"),
        ("math:sqrt(1, 2)", "math#sqrt"),
        ("math:pow(1)", "math#pow"),
        ("math:pi(1)", "math#pi"),
        ("math:atan2(1)", "math#atan2"),
    ] {
        let err = query(&r, &format!("SELECT ({call} AS ?x) WHERE {{ }}"))
            .expect_err(call)
            .to_string();
        assert!(err.contains(name), "{call}: {err}");
        assert!(err.contains("argument"), "{call}: {err}");
    }
}

#[test]
fn an_unknown_symbol_is_an_unknown_function() {
    let r = empty();
    for call in [
        "<http://www.openmath.org/cd/arith1#nonesuch>(1)",
        "<http://www.openmath.org/cd/nosuchcd#plus>(1, 2)",
        "<http://www.openmath.org/cd/arith1>(1)",
        "<http://www.openmath.org/cd/arith1#gcd>(4, 6)",
        "<http://www.w3.org/2005/xpath-functions/math#sinh>(1)",
        "<http://www.w3.org/2005/xpath-functions/math#>(1)",
    ] {
        let err = query(&r, &format!("SELECT ({call} AS ?x) WHERE {{ }}")).expect_err(call);
        assert!(
            matches!(err, SparqlError::UnsupportedFunction(_)),
            "{call}: {err}"
        );
    }
}
