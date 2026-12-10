//! `a - b - c`, `a / b / c`, `a - b + c` and `a / b * c` group from the left
//! (SPARQL 1.1 §A.8: `AdditiveExpression` and `MultiplicativeExpression` are
//! left-associative), in every place an expression goes, in a query and in an
//! update's WHERE, on the plain path and on the SPARQL 1.2 front end (a
//! reifier in the query makes the text go through it).
//!
//! The grammar `spargebra` 0.3.5 and 0.4.6 ship parses these chains from the
//! right: `10 - 3 - 2` is `10 - (3 - 2)`, which is 9. rete reads queries with
//! its own copy of the 0.3.5 grammar, fixed (`sparql/parser03.rs`).

use rete_core::{eval_query, QueryOutput, Rete};
use spargebra::algebra::{Expression, GraphPattern};
use spargebra::GraphUpdateOperation;

/// `(expression, value)`: integers first, then the same shapes with decimals.
const CASES: &[(&str, f64)] = &[
    ("10 - 3 - 2", 5.0),
    ("8 / 2 * 2", 8.0),
    ("1 - 2 + 3", 2.0),
    ("100 / 10 / 5", 2.0),
    ("2 - -3", 5.0),
    ("2 -3", -1.0),
    ("2 - 3 * 4 - 5", -15.0),
    ("2 * 3 + 4 * 5", 26.0),
    ("(10 - 3) - 2", 5.0),
    ("10 - (3 - 2)", 9.0),
    ("8 / (2 * 2)", 2.0),
    ("(8 / 2) * 2", 8.0),
    ("2 * (3 + 4)", 14.0),
    ("-(2 + 3)", -5.0),
    ("1 - 2 - 3 - 4", -8.0),
    ("2 * 3 * 4 / 6 / 2", 2.0),
    ("10 - 3 + 2 - 1", 8.0),
    ("(1 + 2) * (3 + 4) - 5", 16.0),
    ("10.0 - 3.0 - 2.0", 5.0),
    ("8.0 / 2.0 * 2.0", 8.0),
    ("1.5 - 2.5 + 3.5", 2.5),
    ("2.0 - -3.0", 5.0),
    ("2.5 -3.5", -1.0),
    ("(10.0 - 3.0) - 2.0", 5.0),
    ("10.0 - (3.0 - 2.0)", 9.0),
    ("8.0 / (2.0 * 2.0)", 2.0),
    ("1.0 - 2.0 - 3.0 - 4.0", -8.0),
];

fn open(nt: &str) -> Rete {
    let quads = rete_core::ingest::parse_statements(nt, "nt").unwrap();
    let (image, _) = rete_core::ingest::assemble_dataset(quads, &[]);
    Rete::open(&image).unwrap()
}

const DATA: &str = "\
<urn:s1> <urn:v> \"1\"^^<http://www.w3.org/2001/XMLSchema#integer> .
<urn:s2> <urn:v> \"2\"^^<http://www.w3.org/2001/XMLSchema#integer> .
<urn:s3> <urn:v> \"3\"^^<http://www.w3.org/2001/XMLSchema#integer> .
";

fn rows(r: &Rete, q: &str) -> Vec<Vec<Option<String>>> {
    match eval_query(r, q).unwrap_or_else(|e| panic!("{q}: {e}")) {
        QueryOutput::Select(vars, rows) => rows
            .iter()
            .map(|row| vars.iter().map(|v| row.get(v).cloned()).collect())
            .collect(),
        other => panic!("expected SELECT, got {other:?}"),
    }
}

fn number(term: &Option<String>) -> f64 {
    let t = term.as_ref().expect("bound");
    t.split('"').nth(1).unwrap().parse().unwrap()
}

#[test]
fn select_expression_and_bind() {
    let r = open(DATA);
    for (e, want) in CASES {
        let q = format!("SELECT ({e} AS ?r) WHERE {{ }}");
        assert_eq!(number(&rows(&r, &q)[0][0]), *want, "SELECT {e}");
        let q = format!("SELECT ?r WHERE {{ <urn:s1> <urn:v> ?v BIND({e} AS ?r) }}");
        assert_eq!(number(&rows(&r, &q)[0][0]), *want, "BIND {e}");
        let q = format!("SELECT ?r WHERE {{ <urn:s1> <urn:v> ?v BIND(({e}) AS ?r) }}");
        assert_eq!(number(&rows(&r, &q)[0][0]), *want, "BIND (({e}))");
    }
}

#[test]
fn filter_having_and_aggregate_arguments() {
    let r = open(DATA);
    for (e, want) in CASES {
        // FILTER keeps the row exactly when the value is the right one.
        let q = format!("SELECT ?v WHERE {{ <urn:s1> <urn:v> ?v FILTER({e} = {want:?}) }}");
        assert_eq!(rows(&r, &q).len(), 1, "FILTER {e}");
        let q = format!("SELECT ?v WHERE {{ <urn:s1> <urn:v> ?v FILTER({e} != {want:?}) }}");
        assert_eq!(rows(&r, &q).len(), 0, "FILTER != {e}");
        // HAVING.
        let q =
            format!("SELECT (COUNT(*) AS ?c) WHERE {{ ?s <urn:v> ?v }} HAVING (({e}) = {want:?})");
        assert_eq!(rows(&r, &q).len(), 1, "HAVING {e}");
        // An aggregate's argument: three rows, each the value.
        let q = format!("SELECT (SUM({e}) AS ?t) WHERE {{ ?s <urn:v> ?v }}");
        assert_eq!(number(&rows(&r, &q)[0][0]), want * 3.0, "SUM({e})");
        // A GROUP BY key.
        let q = format!("SELECT ?k WHERE {{ ?s <urn:v> ?v }} GROUP BY ({e} AS ?k)");
        let out = rows(&r, &q);
        assert_eq!(out.len(), 1, "GROUP BY {e}");
        assert_eq!(number(&out[0][0]), *want, "GROUP BY {e}");
    }
}

/// An expression with a variable, so that the order tells the groupings
/// apart: `?v - 3 - ?v - ?v` is `-?v - 3` (falling), where the right grouping
/// gives `?v - 3` (rising).
#[test]
fn order_by_and_variables() {
    let r = open(DATA);
    let order = |dir: &str| -> Vec<f64> {
        rows(
            &r,
            &format!("SELECT ?v WHERE {{ ?s <urn:v> ?v }} ORDER BY {dir}(?v - 3 - ?v - ?v)"),
        )
        .iter()
        .map(|row| number(&row[0]))
        .collect()
    };
    assert_eq!(order("ASC"), [3.0, 2.0, 1.0]);
    assert_eq!(order("DESC"), [1.0, 2.0, 3.0]);
    let q = "SELECT ?v WHERE { ?s <urn:v> ?v } ORDER BY ((?v - 3 - ?v - ?v))";
    assert_eq!(number(&rows(&r, q)[0][0]), 3.0);
    let q = "SELECT (SUM(?v - 3 - ?v) AS ?t) WHERE { ?s <urn:v> ?v }";
    assert_eq!(number(&rows(&r, q)[0][0]), -9.0);
    let q = "SELECT (?v - ?v - ?v AS ?r) WHERE { <urn:s2> <urn:v> ?v }";
    assert_eq!(number(&rows(&r, q)[0][0]), -2.0);
}

/// A reifier in the query sends the text through the SPARQL 1.2 front end,
/// which reads it with `spargebra` 0.4 and prints it back. The printed text
/// must keep the grouping.
#[test]
fn the_sparql_12_front_end_keeps_the_grouping() {
    let r = open(
        "<urn:a> <urn:p> <urn:b> .\n\
         <urn:a> <urn:v> \"1\"^^<http://www.w3.org/2001/XMLSchema#integer> .\n",
    );
    for (e, want) in CASES {
        let q = format!(
            "SELECT ?r WHERE {{ BIND({e} AS ?r) OPTIONAL {{ <urn:a> <urn:p> <urn:b> ~ ?x }} }}"
        );
        let out = match eval_query(&r, &q) {
            Ok(QueryOutput::Select(v, rows)) => rows
                .iter()
                .map(|row| row.get(&v[0]).cloned())
                .collect::<Vec<_>>(),
            // Without the `rdf12-turtle` feature the reifier is not read.
            Err(_) => return,
            Ok(_) => panic!(),
        };
        assert_eq!(number(&out[0]), *want, "{e}");
        let q = format!(
            "SELECT ?v WHERE {{ <urn:a> <urn:v> ?v OPTIONAL {{ <urn:a> <urn:p> <urn:b> ~ ?x }} FILTER({e} = {want:?}) }}"
        );
        assert_eq!(rows(&r, &q).len(), 1, "FILTER {e}");
    }
}

// --- updates -------------------------------------------------------------------------

/// The value of an arithmetic expression tree of number literals.
fn eval(e: &Expression) -> f64 {
    match e {
        Expression::Literal(l) => l.value().parse().unwrap(),
        Expression::Add(a, b) => eval(a) + eval(b),
        Expression::Subtract(a, b) => eval(a) - eval(b),
        Expression::Multiply(a, b) => eval(a) * eval(b),
        Expression::Divide(a, b) => eval(a) / eval(b),
        Expression::UnaryMinus(a) => -eval(a),
        Expression::UnaryPlus(a) => eval(a),
        // The parser wraps a parenthesised `+ - * /` in a one-argument COALESCE.
        Expression::Coalesce(v) if v.len() == 1 => eval(&v[0]),
        other => panic!("{other}"),
    }
}

fn first_extend(p: &GraphPattern) -> Option<&Expression> {
    match p {
        GraphPattern::Extend { expression, .. } => Some(expression),
        GraphPattern::Join { left, right } => first_extend(left).or_else(|| first_extend(right)),
        GraphPattern::Filter { inner, .. } | GraphPattern::Project { inner, .. } => {
            first_extend(inner)
        }
        _ => None,
    }
}

#[test]
fn an_updates_where_groups_from_the_left() {
    use rete_core::ingest::QuotedTripleSurface;
    for surface in [QuotedTripleSurface::Rdf12, QuotedTripleSurface::RdfStar] {
        for (e, want) in CASES {
            let u = format!(
                "DELETE {{ ?s <urn:r> ?r }} INSERT {{ ?s <urn:r> ?r }} WHERE {{ ?s <urn:v> ?v BIND({e} AS ?r) }}"
            );
            let parsed =
                rete_core::parse_update(&u, surface).unwrap_or_else(|x| panic!("{u}: {x}"));
            let GraphUpdateOperation::DeleteInsert { pattern, .. } = &parsed.operations[0] else {
                panic!("not a DELETE/INSERT");
            };
            let ex = first_extend(pattern).expect("BIND");
            assert_eq!(eval(ex), *want, "{e}");
        }
    }
}

/// The same chains, with a reifier in the update so that it goes through the
/// front end.
#[test]
fn an_updates_where_through_the_front_end() {
    use rete_core::ingest::QuotedTripleSurface;
    for (e, want) in CASES {
        let u = format!(
            "INSERT {{ ?s <urn:r> ?r }} WHERE {{ ?s <urn:p> <urn:b> ~ ?x . ?s <urn:v> ?v BIND({e} AS ?r) }}"
        );
        let Ok(parsed) = rete_core::parse_update(&u, QuotedTripleSurface::Rdf12) else {
            return; // no `rdf12-turtle`
        };
        let GraphUpdateOperation::DeleteInsert { pattern, .. } = &parsed.operations[0] else {
            panic!("not a DELETE/INSERT");
        };
        assert_eq!(eval(first_extend(pattern).expect("BIND")), *want, "{e}");
    }
}
