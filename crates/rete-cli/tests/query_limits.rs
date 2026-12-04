//! `rete sparql` limits: a query past one stops with a named error and exit 1;
//! under its limits it answers as without any.

mod common;

use predicates::prelude::*;

const QUERY: &str = "SELECT ?s ?p ?o WHERE { ?s ?p ?o }";

#[test]
fn a_limit_stops_the_query_with_its_name_and_exit_one() {
    let fixture = common::fixture();
    common::rete()
        .arg("sparql")
        .arg(&fixture.rete)
        .arg(QUERY)
        .args(["--max-result-rows", "0"])
        .assert()
        .code(1)
        .stderr(predicate::str::contains(
            "query budget exceeded: result rows",
        ));
    common::rete()
        .arg("sparql")
        .arg(&fixture.rete)
        .arg(QUERY)
        .args(["--timeout-s", "0"])
        .assert()
        .code(1)
        .stderr(predicate::str::contains(
            "query budget exceeded: elapsed time",
        ));
}

#[test]
fn a_query_under_its_limits_answers_as_without_any() {
    let fixture = common::fixture();
    let plain = common::rete()
        .arg("sparql")
        .arg(&fixture.rete)
        .arg(QUERY)
        .arg("--json")
        .output()
        .unwrap();
    assert!(plain.status.success());
    let limited = common::rete()
        .arg("sparql")
        .arg(&fixture.rete)
        .arg(QUERY)
        .arg("--json")
        .args(["--max-rows-held", "1000000", "--timeout-s", "600"])
        .args(["--max-fetch-mb", "1024", "--max-result-rows", "1000000"])
        .output()
        .unwrap();
    assert!(limited.status.success());
    assert_eq!(plain.stdout, limited.stdout);
}
