//! Exact SPARQL arithmetic (SPARQL 1.1 §17.3, XPath F&O numeric promotion),
//! issue #617: `+ - * /`, `SUM`, `AVG`, `ABS` / `CEIL` / `FLOOR` / `ROUND`,
//! the numeric casts, comparison and `ORDER BY` keep a number's type and never
//! pass through an `f64` unless an operand is a float or a double.
//!
//! Integers are `i128`: a result beyond about ±1.7e38 is an error (unbound),
//! never a wrapped or rounded integer. Decimals are exact for `+ - *` while
//! their digits fit 38, and a quotient has 34 significant digits.

use rete_core::{eval_query, QueryOutput, Rete};

const XSD: &str = "http://www.w3.org/2001/XMLSchema#";

fn lit(lex: &str, ty: &str) -> String {
    format!("\"{lex}\"^^<{XSD}{ty}>")
}

fn open(nt: &str) -> Rete {
    let quads = rete_core::ingest::parse_statements(nt, "nt").unwrap();
    let (image, _) = rete_core::ingest::assemble_dataset(quads, &[]);
    Rete::open(&image).unwrap()
}

fn empty() -> Rete {
    open("<urn:a> <urn:p> \"1\" .\n")
}

fn rows(rete: &Rete, q: &str) -> Vec<Vec<Option<String>>> {
    match eval_query(rete, q).unwrap() {
        QueryOutput::Select(vars, rows) => rows
            .iter()
            .map(|r| vars.iter().map(|v| r.get(v).cloned()).collect())
            .collect(),
        other => panic!("expected SELECT, got {other:?}"),
    }
}

/// The value of one expression, or `None` when it is an error.
fn val(expr: &str) -> Option<String> {
    let r = empty();
    let mut out = rows(
        &r,
        &format!("PREFIX xsd: <{XSD}> SELECT ({expr} AS ?x) WHERE {{ }}"),
    );
    assert_eq!(out.len(), 1, "{expr}");
    out.remove(0).remove(0)
}

fn dt(expr: &str) -> String {
    val(&format!("DATATYPE({expr})")).unwrap_or_default()
}

fn int(lex: &str) -> Option<String> {
    Some(lit(lex, "integer"))
}
fn dec(lex: &str) -> Option<String> {
    Some(lit(lex, "decimal"))
}
fn dbl(lex: &str) -> Option<String> {
    Some(lit(lex, "double"))
}

#[test]
fn the_issue_617_repro() {
    // 0.25 * 4: a decimal, not an integer.
    assert_eq!(val("0.25 * 4"), dec("1.0"));
    assert_eq!(val("DATATYPE(0.25 * 4)"), Some(format!("<{XSD}decimal>")));
    // 1.5e0 * 2: a double.
    assert_eq!(val("1.5e0 * 2"), dbl("3.0E0"));
    assert_eq!(val("DATATYPE(1.5e0 * 2)"), Some(format!("<{XSD}double>")));
    // Beyond 2^53, exact.
    assert_eq!(val("9007199254740993 + 0"), int("9007199254740993"));
    assert_eq!(val("9007199254740993 - 1"), int("9007199254740992"));
    // A product beyond 128 bits is an error: no saturated, wrapped or
    // rounded number.
    assert_eq!(val("123456789012345678901 * 98765432109876543210"), None);
    // The same product within 128 bits is exact.
    assert_eq!(
        val("123456789012345678 * 987654321098765432"),
        int("121932631137021794322511812221002896")
    );
    // A quotient has 34 digits, not 15.
    assert_eq!(val("1.0 / 3"), dec("0.3333333333333333333333333333333333"));
}

#[test]
fn numeric_type_promotion() {
    let cases = [
        ("1 + 2", "integer"),
        ("1 - 2", "integer"),
        ("2 * 3", "integer"),
        ("1 / 2", "decimal"),
        ("4 / 2", "decimal"),
        ("1 + 2.5", "decimal"),
        ("2.5 * 2", "decimal"),
        ("1.5 + 1.5", "decimal"),
        ("xsd:float(1) + 2", "float"),
        ("xsd:float(1) + 2.5", "float"),
        ("xsd:float(1) + xsd:float(2)", "float"),
        ("xsd:float(1) + 2e0", "double"),
        ("1 + 2e0", "double"),
        ("1.5 + 2e0", "double"),
        ("2e0 * 2e0", "double"),
        ("\"3\"^^xsd:int + \"4\"^^xsd:short", "integer"),
        ("\"3\"^^xsd:byte * \"4\"^^xsd:long", "integer"),
        ("\"3\"^^xsd:nonNegativeInteger - 5", "integer"),
        ("\"3\"^^xsd:int / \"2\"^^xsd:int", "decimal"),
    ];
    for (expr, ty) in cases {
        assert_eq!(dt(expr), format!("<{XSD}{ty}>"), "{expr}");
    }
}

#[test]
fn derived_integer_types_are_read_as_integers() {
    assert_eq!(val("\"3\"^^xsd:int + \"4\"^^xsd:short"), int("7"));
    let r = open(&format!(
        "<urn:a> <urn:p> {} .\n<urn:a> <urn:q> {} .\n",
        lit("100", "int"),
        lit("-7", "byte")
    ));
    let out = rows(
        &r,
        "SELECT (?p * ?q AS ?x) (DATATYPE(?p * ?q) AS ?t) WHERE { <urn:a> <urn:p> ?p ; <urn:q> ?q }",
    );
    assert_eq!(out[0][0], int("-700"));
    assert_eq!(out[0][1], Some(format!("<{XSD}integer>")));
}

#[test]
fn decimals_are_exact() {
    assert_eq!(val("0.1 + 0.2"), dec("0.3"));
    assert_eq!(val("(0.1 + 0.2) = 0.3"), Some(lit("true", "boolean")));
    assert_eq!(val("0.3 - 0.1"), dec("0.2"));
    assert_eq!(val("1.1 * 1.1"), dec("1.21"));
    assert_eq!(val("0.1 * 3"), dec("0.3"));
    // More digits than a double holds.
    assert_eq!(
        val("12345678901234567890.123456789 + 1"),
        dec("12345678901234567891.123456789")
    );
    assert_eq!(val("10.0 / 4"), dec("2.5"));
    assert_eq!(val("1 / 8"), dec("0.125"));
    assert_eq!(val("2 / 3"), dec("0.6666666666666666666666666666666667"));
    assert_eq!(val("-2 / 3"), dec("-0.6666666666666666666666666666666667"));
    assert_eq!(
        val("(1 / 3) * 3"),
        dec("0.9999999999999999999999999999999999")
    );
    // A decimal needing more than 38 digits is rounded, not rejected.
    assert_eq!(
        val("(1 / 3) * (1 / 3)"),
        dec("0.11111111111111111111111111111111108889")
    );
    assert_eq!(
        val("(1 / 3) + 100000000"),
        dec("100000000.333333333333333333333333333333")
    );
}

#[test]
fn division_by_zero() {
    assert_eq!(val("1 / 0"), None);
    assert_eq!(val("1.5 / 0"), None);
    assert_eq!(val("1 / 0.0"), None);
    assert_eq!(val("0 / 0"), None);
    // IEEE for float and double.
    assert_eq!(val("1e0 / 0"), dbl("INF"));
    assert_eq!(val("-1e0 / 0"), dbl("-INF"));
    assert_eq!(val("0e0 / 0"), dbl("NaN"));
    assert_eq!(val("xsd:float(1) / 0"), Some(lit("INF", "float")));
}

#[test]
fn integers_do_not_wrap_or_saturate() {
    let max = "170141183460469231731687303715884105727";
    assert_eq!(val(&format!("{max} + 0")), int(max));
    assert_eq!(val(&format!("{max} + 1")), None);
    assert_eq!(val(&format!("-{max} - 2")), None);
    assert_eq!(val(&format!("{max} * 2")), None);
    // Past 2^63, the old saturation point.
    assert_eq!(
        val("9223372036854775807 * 9223372036854775807"),
        int("85070591730234615847396907784232501249")
    );
    assert_eq!(val("9223372036854775807 + 1"), int("9223372036854775808"));
    assert_eq!(val("-9223372036854775808 - 1"), int("-9223372036854775809"));
    // An integer literal past an i128 is an error operand, not a double.
    assert_eq!(val("1000000000000000000000000000000000000000 + 1"), None);
}

#[test]
fn unary_minus_keeps_type_and_negative_zero() {
    assert_eq!(val("-(3)"), int("-3"));
    assert_eq!(val("-(2.5)"), dec("-2.5"));
    assert_eq!(val("-(0.0e0)"), dbl("-0.0E0"));
    assert_eq!(val("- (9007199254740993)"), int("-9007199254740993"));
}

#[test]
fn rounding_functions_keep_the_type() {
    assert_eq!(val("ABS(-5)"), int("5"));
    assert_eq!(val("ABS(-5.5)"), dec("5.5"));
    assert_eq!(val("ABS(-5.5e0)"), dbl("5.5E0"));
    assert_eq!(val("CEIL(1.2)"), dec("2.0"));
    assert_eq!(val("CEIL(-1.2)"), dec("-1.0"));
    assert_eq!(val("FLOOR(1.8)"), dec("1.0"));
    assert_eq!(val("FLOOR(-1.2)"), dec("-2.0"));
    assert_eq!(val("ROUND(2.5)"), dec("3.0"));
    assert_eq!(val("ROUND(-2.5)"), dec("-2.0"));
    assert_eq!(val("ROUND(2.4)"), dec("2.0"));
    assert_eq!(val("ROUND(2.5e0)"), dbl("3.0E0"));
    assert_eq!(val("ROUND(-2.5e0)"), dbl("-2.0E0"));
    assert_eq!(val("CEIL(7)"), int("7"));
    assert_eq!(val("FLOOR(9007199254740993)"), int("9007199254740993"));
    assert_eq!(val("ABS(-9007199254740993)"), int("9007199254740993"));
    assert_eq!(val("ROUND(xsd:float(2.5))"), Some(lit("3.0E0", "float")));
}

#[test]
fn casts_are_exact() {
    assert_eq!(
        val("xsd:integer(\"123456789012345678901234567890\")"),
        int("123456789012345678901234567890")
    );
    assert_eq!(val("xsd:integer(2.9)"), int("2"));
    assert_eq!(val("xsd:integer(-2.9)"), int("-2"));
    assert_eq!(
        val("xsd:integer(9007199254740993)"),
        int("9007199254740993")
    );
    assert_eq!(val("xsd:integer(1e3)"), int("1000"));
    assert_eq!(val("xsd:integer(xsd:double(\"NaN\"))"), None);
    assert_eq!(val("xsd:integer(\"1.5\")"), None);
    assert_eq!(val("xsd:decimal(\"1.50\")"), dec("1.5"));
    assert_eq!(val("xsd:decimal(0.1e0)"), dec("0.1"));
    assert_eq!(val("xsd:decimal(7)"), dec("7.0"));
    assert_eq!(
        val("xsd:decimal(\"12345678901234567890.5\")"),
        dec("12345678901234567890.5")
    );
    assert_eq!(val("xsd:decimal(xsd:double(\"INF\"))"), None);
    assert_eq!(val("xsd:double(\"1.5\")"), dbl("1.5E0"));
    assert_eq!(val("xsd:double(3)"), dbl("3.0E0"));
    assert_eq!(val("xsd:double(0.1)"), dbl("1.0E-1"));
    assert_eq!(val("xsd:float(\"1.5\")"), Some(lit("1.5E0", "float")));
    assert_eq!(val("xsd:string(1.5e0)"), Some("\"1.5\"".into()));
    assert_eq!(val("xsd:string(1000e0)"), Some("\"1000\"".into()));
    assert_eq!(val("xsd:string(1e7)"), Some("\"1.0E7\"".into()));
    assert_eq!(val("xsd:string(2.50)"), Some("\"2.5\"".into()));
    assert_eq!(val("xsd:string(007)"), Some("\"7\"".into()));
    assert_eq!(val("xsd:boolean(0.0)"), Some(lit("false", "boolean")));
    assert_eq!(
        val("xsd:boolean(9007199254740993)"),
        Some(lit("true", "boolean"))
    );
}

const BIG: &str = "\
<urn:s> <urn:v> \"9007199254740993\"^^<http://www.w3.org/2001/XMLSchema#integer> .
<urn:s> <urn:v> \"9007199254740992\"^^<http://www.w3.org/2001/XMLSchema#integer> .
<urn:s> <urn:v> \"9007199254740994\"^^<http://www.w3.org/2001/XMLSchema#integer> .
<urn:s> <urn:v> \"-9007199254740993\"^^<http://www.w3.org/2001/XMLSchema#integer> .
<urn:s> <urn:v> \"-9007199254740992\"^^<http://www.w3.org/2001/XMLSchema#integer> .
";

#[test]
fn big_integers_sum_compare_and_sort_exactly() {
    let r = open(BIG);
    // SUM of integers is an integer, exact.
    assert_eq!(
        rows(&r, "SELECT (SUM(?v) AS ?x) WHERE { <urn:s> <urn:v> ?v }")[0][0],
        int("9007199254740994")
    );
    // Sum of the three positives: 27021597764222979, beyond a double's grain.
    assert_eq!(
        rows(
            &r,
            "SELECT (SUM(?v) AS ?x) WHERE { <urn:s> <urn:v> ?v FILTER(?v > 0) }"
        )[0][0],
        int("27021597764222979")
    );
    // Comparison is exact: 2^53 + 1 is not 2^53, and is greater.
    let cmp = |a: &str, op: &str, b: &str| val(&format!("{a} {op} {b}"));
    let t = Some(lit("true", "boolean"));
    assert_eq!(
        cmp("9007199254740993", "=", "9007199254740992"),
        Some(lit("false", "boolean"))
    );
    assert_eq!(cmp("9007199254740993", ">", "9007199254740992"), t);
    assert_eq!(cmp("9007199254740993", "!=", "9007199254740992"), t);
    assert_eq!(cmp("-9007199254740993", "<", "-9007199254740992"), t);
    assert_eq!(cmp("9007199254740993", "=", "9007199254740993.0"), t);
    // ORDER BY and MIN / MAX are exact too.
    let asc: Vec<_> = rows(&r, "SELECT ?v WHERE { <urn:s> <urn:v> ?v } ORDER BY ?v")
        .into_iter()
        .map(|r| r[0].clone().unwrap())
        .collect();
    let lexes: Vec<String> = asc
        .iter()
        .map(|t| t.split('"').nth(1).unwrap().to_string())
        .collect();
    assert_eq!(
        lexes,
        [
            "-9007199254740993",
            "-9007199254740992",
            "9007199254740992",
            "9007199254740993",
            "9007199254740994"
        ]
    );
    let desc = rows(
        &r,
        "SELECT ?v WHERE { <urn:s> <urn:v> ?v } ORDER BY DESC(?v) LIMIT 2",
    );
    assert!(desc[0][0].as_ref().unwrap().contains("9007199254740994"));
    assert!(desc[1][0].as_ref().unwrap().contains("9007199254740993"));
    let mm = rows(
        &r,
        "SELECT (MIN(?v) AS ?lo) (MAX(?v) AS ?hi) WHERE { <urn:s> <urn:v> ?v }",
    );
    assert_eq!(mm[0][0], int("-9007199254740993"));
    assert_eq!(mm[0][1], int("9007199254740994"));
    // Arithmetic on stored values, through the variable fast path.
    let out = rows(
        &r,
        "SELECT (?v + 0 AS ?x) WHERE { <urn:s> <urn:v> ?v FILTER(?v = 9007199254740993) }",
    );
    assert_eq!(out[0][0], int("9007199254740993"));
}

const MIXED: &str = "\
<urn:a> <urn:g> \"i\" .
<urn:a> <urn:n> \"1\"^^<http://www.w3.org/2001/XMLSchema#integer> .
<urn:b> <urn:g> \"i\" .
<urn:b> <urn:n> \"2\"^^<http://www.w3.org/2001/XMLSchema#integer> .
<urn:c> <urn:g> \"i\" .
<urn:c> <urn:n> \"4\"^^<http://www.w3.org/2001/XMLSchema#integer> .
<urn:d> <urn:g> \"d\" .
<urn:d> <urn:n> \"0.1\"^^<http://www.w3.org/2001/XMLSchema#decimal> .
<urn:e> <urn:g> \"d\" .
<urn:e> <urn:n> \"0.2\"^^<http://www.w3.org/2001/XMLSchema#decimal> .
<urn:f> <urn:g> \"m\" .
<urn:f> <urn:n> \"1\"^^<http://www.w3.org/2001/XMLSchema#integer> .
<urn:h> <urn:g> \"m\" .
<urn:h> <urn:n> \"0.5\"^^<http://www.w3.org/2001/XMLSchema#decimal> .
<urn:j> <urn:g> \"x\" .
<urn:j> <urn:n> \"1.5\"^^<http://www.w3.org/2001/XMLSchema#double> .
<urn:k> <urn:g> \"x\" .
<urn:k> <urn:n> \"1\"^^<http://www.w3.org/2001/XMLSchema#integer> .
<urn:l> <urn:g> \"f\" .
<urn:l> <urn:n> \"1.5\"^^<http://www.w3.org/2001/XMLSchema#float> .
<urn:m> <urn:g> \"f\" .
<urn:m> <urn:n> \"1\"^^<http://www.w3.org/2001/XMLSchema#integer> .
";

#[test]
fn aggregates_follow_the_promotion() {
    let r = open(MIXED);
    let q = "PREFIX xsd: <http://www.w3.org/2001/XMLSchema#> SELECT ?g (SUM(?n) AS ?s) (AVG(?n) AS ?a) WHERE { ?x <urn:g> ?g ; <urn:n> ?n } GROUP BY ?g ORDER BY ?g";
    let out = rows(&r, q);
    let by = |g: &str| {
        out.iter()
            .find(|r| r[0].as_deref() == Some(&format!("\"{g}\"")))
            .unwrap()
            .clone()
    };
    // Integers: SUM an integer, AVG a decimal.
    assert_eq!(by("i")[1], int("7"));
    assert_eq!(by("i")[2], dec("2.333333333333333333333333333333333"));
    // Decimals: exact.
    assert_eq!(by("d")[1], dec("0.3"));
    assert_eq!(by("d")[2], dec("0.15"));
    // Integer and decimal: a decimal.
    assert_eq!(by("m")[1], dec("1.5"));
    assert_eq!(by("m")[2], dec("0.75"));
    // A double among integers: a double.
    assert_eq!(by("x")[1], dbl("2.5E0"));
    assert_eq!(by("x")[2], dbl("1.25E0"));
    // A float among integers: a float.
    assert_eq!(by("f")[1], Some(lit("2.5E0", "float")));
    // Empty groups: SUM is the integer 0.
    let empty = rows(
        &r,
        "SELECT (SUM(?n) AS ?s) (AVG(?n) AS ?a) WHERE { ?x <urn:none> ?n }",
    );
    assert_eq!(empty[0][0], int("0"));
    assert_eq!(empty[0][1], int("0"));
    // COUNT is an integer.
    assert_eq!(
        rows(&r, "SELECT (COUNT(*) AS ?c) WHERE { ?x <urn:n> ?n }")[0][0],
        int("11")
    );
    // A non-number makes SUM an error, as before.
    let r2 = open("<urn:a> <urn:n> \"x\" .\n<urn:a> <urn:n> \"1\"^^<http://www.w3.org/2001/XMLSchema#integer> .\n");
    assert_eq!(
        rows(&r2, "SELECT (SUM(?n) AS ?s) WHERE { ?x <urn:n> ?n }")[0][0],
        None
    );
}

#[test]
fn sum_of_integers_past_a_double_is_exact_and_overflow_is_an_error() {
    let mut nt = String::new();
    for (i, v) in ["170141183460469231731687303715884105727", "1"]
        .iter()
        .enumerate()
    {
        nt.push_str(&format!("<urn:s{i}> <urn:v> {} .\n", lit(v, "integer")));
    }
    let r = open(&nt);
    // 2^127 - 1 plus 1 does not fit: the aggregate is an error.
    assert_eq!(
        rows(&r, "SELECT (SUM(?v) AS ?s) WHERE { ?x <urn:v> ?v }")[0][0],
        None
    );
    // The same values, one at a time, are exact.
    assert_eq!(
        rows(
            &r,
            "SELECT (SUM(?v) AS ?s) WHERE { ?x <urn:v> ?v FILTER(?v < 10) }"
        )[0][0],
        int("1")
    );
}

/// The variable fast path (`?a op ?b`, read as numbers) and the general path
/// (operands as terms: a constant, a BIND, a nested call) give one answer.
#[test]
fn the_fast_paths_agree_with_the_general_path() {
    let values = [
        ("1", "integer"),
        ("-7", "integer"),
        ("9007199254740993", "integer"),
        ("2.5", "decimal"),
        ("0.1", "decimal"),
        ("-0.2", "decimal"),
        ("12345678901234567890.5", "decimal"),
        ("1.5", "double"),
        ("1.0E20", "double"),
        ("0", "double"),
        ("2.5", "float"),
        ("3", "int"),
    ];
    let mut nt = String::new();
    for (i, (l, t)) in values.iter().enumerate() {
        nt.push_str(&format!("<urn:s{i}> <urn:v> {} .\n", lit(l, t)));
    }
    let r = open(&nt);
    let term = |l: &str, t: &str| lit(l, t);
    for (la, ta) in values {
        for (lb, tb) in values {
            for op in ["+", "-", "*", "/"] {
                let (a, b) = (term(la, ta), term(lb, tb));
                // General: both operands constants.
                let general =
                    rows(&r, &format!("SELECT ({a} {op} {b} AS ?x) WHERE {{ }}"))[0][0].clone();
                // Fast: both read from variables bound by the pattern.
                let fast = rows(
                    &r,
                    &format!(
                        "SELECT (?a {op} ?b AS ?x) WHERE {{ ?s1 <urn:v> ?a . ?s2 <urn:v> ?b \
                         FILTER(sameTerm(?a, {a}) && sameTerm(?b, {b})) }}"
                    ),
                );
                let fast = fast[0][0].clone();
                // Through BIND, which hands the second operand over as a term.
                let bound = rows(
                    &r,
                    &format!(
                        "SELECT (?a {op} ?c AS ?x) WHERE {{ BIND({a} AS ?a) BIND({b} AS ?c) }}"
                    ),
                )[0][0]
                    .clone();
                assert_eq!(general, fast, "{la} {ta} {op} {lb} {tb}");
                assert_eq!(general, bound, "{la} {ta} {op} {lb} {tb}");
            }
        }
    }
}

/// A grouped SUM / AVG folded on several threads is the single fold.
#[test]
fn threaded_sums_equal_the_single_fold() {
    use rete_core::query::set_query_threads;
    let mut nt = String::new();
    for i in 0..3000u64 {
        let g = i % 7;
        nt.push_str(&format!(
            "<urn:s{i}> <urn:g> \"{g}\" .\n<urn:s{i}> <urn:i> {} .\n<urn:s{i}> <urn:d> {} .\n<urn:s{i}> <urn:f> {} .\n",
            lit(&(9007199254740993u64 + i).to_string(), "integer"),
            lit(&format!("{}.{:02}", i, i % 100), "decimal"),
            lit(&format!("{}.5", i), "double"),
        ));
    }
    let r = open(&nt);
    let q = "SELECT ?g (SUM(?i) AS ?si) (AVG(?i) AS ?ai) (SUM(?d) AS ?sd) (AVG(?d) AS ?ad) (SUM(?f) AS ?sf) \
             WHERE { ?s <urn:g> ?g ; <urn:i> ?i ; <urn:d> ?d ; <urn:f> ?f } GROUP BY ?g ORDER BY ?g";
    set_query_threads(1);
    let one = rows(&r, q);
    set_query_threads(4);
    let four = rows(&r, q);
    set_query_threads(0);
    assert_eq!(one.len(), 7);
    assert_eq!(one, four);
    // And the integer sums are the real ones.
    let g0: u64 = (0..3000u64)
        .filter(|i| i % 7 == 0)
        .map(|i| 9007199254740993 + i)
        .sum();
    assert_eq!(one[0][1], int(&g0.to_string()));
}

/// `a - b - c` and `a / b * c` are left-associative (SPARQL 1.1 grammar).
/// `spargebra` 0.3.5 and 0.4.6 parse the chain right-recursively, so rete
/// reads queries with its own fixed copy of the 0.3.5 grammar
/// (`sparql/parser03.rs`); `sparql_grouping.rs` covers every place an
/// expression goes.
#[test]
fn operator_chains_are_left_associative() {
    // Integers.
    assert_eq!(val("10 - 3 - 2"), int("5"));
    assert_eq!(val("1 - 2 + 3"), int("2"));
    assert_eq!(val("8 / 2 * 2"), dec("8.0"));
    assert_eq!(val("100 / 10 / 5"), dec("2.0"));
    assert_eq!(val("2 - -3"), int("5"));
    assert_eq!(val("2 -3"), int("-1"));
    assert_eq!(val("2 * 3 + 4 * 5"), int("26"));
    assert_eq!(val("(10 - 3) - 2"), int("5"));
    assert_eq!(val("10 - (3 - 2)"), int("9"));
    assert_eq!(val("8 / (2 * 2)"), dec("2.0"));
    // Decimals.
    assert_eq!(val("10.0 - 3.0 - 2.0"), dec("5.0"));
    assert_eq!(val("1.5 - 2.5 + 3.5"), dec("2.5"));
    assert_eq!(val("2.5 -3.5"), dec("-1.0"));
    assert_eq!(val("10.0 - (3.0 - 2.0)"), dec("9.0"));
    assert_eq!(val("2.0 - -3.0"), dec("5.0"));
    assert_eq!(val("0.3 - 0.1 - 0.1"), dec("0.1"));
}
