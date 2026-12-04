//! `rete federate` keeps a SELECT a bag (a source's own repeated rows survive),
//! decides the same row from several sources by DISTINCT / `--disjoint` / the
//! largest count, and bounds the federation as a whole with the query limits.

mod common;

use predicates::prelude::*;

const NAME: &str = "<http://xmlns.com/foaf/0.1/name>";
const Q: &str = "SELECT ?name WHERE { ?p <http://xmlns.com/foaf/0.1/name> ?name }";

struct Files {
    fx: common::Fixture,
    paths: Vec<std::path::PathBuf>,
}

/// One `.rete` per entry: the names its people carry (one `foaf:name` triple
/// each, a subject of its own, so equal names are different triples).
fn files(sources: &[&[&str]]) -> Files {
    let fx = common::fixture();
    let mut paths = Vec::new();
    for (i, names) in sources.iter().enumerate() {
        let nt: String = names
            .iter()
            .enumerate()
            .map(|(j, n)| format!("<http://s{i}/{j}> {NAME} \"{n}\" .\n"))
            .collect();
        let nt = fx.write(&format!("s{i}.nt"), nt);
        let out = fx.path(&format!("s{i}.rete"));
        common::build(&nt, &out, &["--no-pyramid"]);
        paths.push(out);
    }
    Files { fx, paths }
}

impl Files {
    fn cmd(&self, query: &str, extra: &[&str]) -> assert_cmd::Command {
        let mut c = common::rete();
        c.arg("federate")
            .args(&self.paths)
            .args(["--query", query, "--json"])
            .args(extra);
        c
    }

    fn names(&self, query: &str, extra: &[&str]) -> Vec<String> {
        let _ = &self.fx;
        let v = common::json(&mut self.cmd(query, extra));
        v["results"]["bindings"]
            .as_array()
            .unwrap()
            .iter()
            .map(|b| b["name"]["value"].as_str().unwrap().to_string())
            .collect()
    }

    fn counts(&self, query: &str, extra: &[&str]) -> Vec<(String, usize)> {
        let mut m = std::collections::BTreeMap::new();
        for n in self.names(query, extra) {
            *m.entry(n).or_insert(0usize) += 1;
        }
        m.into_iter().collect()
    }
}

fn c(name: &str, n: usize) -> (String, usize) {
    (name.to_string(), n)
}

#[test]
fn one_source_answers_as_the_direct_query() {
    let f = files(&[&["Ana", "Ana", "Bo"]]);
    let direct = common::json(
        common::rete()
            .arg("sparql")
            .arg(&f.paths[0])
            .arg(Q)
            .arg("--json"),
    );
    let direct = direct["results"]["bindings"].as_array().unwrap().len();
    assert_eq!(direct, 3);
    assert_eq!(f.names(Q, &[]).len(), 3);
}

#[test]
fn a_sources_own_duplicates_are_kept_and_the_same_row_follows_the_flags() {
    let f = files(&[&["Ana", "Ana", "Bo"], &["Ana", "Ana", "Ana", "Cy"]]);
    // Default: the largest count over the sources.
    assert_eq!(f.counts(Q, &[]), [c("Ana", 3), c("Bo", 1), c("Cy", 1)]);
    // --disjoint: a plain bag union.
    assert_eq!(
        f.counts(Q, &["--disjoint"]),
        [c("Ana", 5), c("Bo", 1), c("Cy", 1)]
    );
    // DISTINCT: a set, with or without the flag.
    let d = Q.replace("SELECT", "SELECT DISTINCT");
    for extra in [&[][..], &["--disjoint"][..]] {
        assert_eq!(f.counts(&d, extra), [c("Ana", 1), c("Bo", 1), c("Cy", 1)]);
    }
}

#[test]
fn order_by_and_limit_cut_the_merged_bag() {
    let f = files(&[&["Ana", "Ana", "Cy"], &["Ana", "Bo"]]);
    let q = format!("{Q} ORDER BY ?name LIMIT 3");
    assert_eq!(f.names(&q, &[]), ["Ana", "Ana", "Bo"]);
    assert_eq!(f.names(&q, &["--disjoint"]), ["Ana", "Ana", "Ana"]);
}

#[test]
fn a_result_limit_applies_to_the_merged_count_with_the_sparql_error_and_exit_code() {
    // Two rows per source, so each is under 3; the merge holds four.
    let f = files(&[&["Ana", "Bo"], &["Cy", "Di"]]);
    f.cmd(Q, &["--max-result-rows", "3"])
        .assert()
        .code(1)
        .stderr(predicate::str::contains(
            "query budget exceeded: result rows 4 > limit 3",
        ));
    f.cmd(Q, &["--max-result-rows", "4"]).assert().success();
    f.cmd(Q, &["--max-rows-held", "3"])
        .assert()
        .code(1)
        .stderr(predicate::str::contains(
            "query budget exceeded: intermediate rows",
        ));
}

#[test]
fn a_zero_timeout_stops_the_federation_and_no_limit_changes_nothing() {
    let f = files(&[&["Ana", "Bo"], &["Cy", "Di"]]);
    f.cmd(Q, &["--timeout-s", "0"])
        .assert()
        .code(1)
        .stderr(predicate::str::contains(
            "query budget exceeded: elapsed time",
        ));
    let plain = f.names(Q, &[]);
    let limited = f.names(
        Q,
        &[
            "--timeout-s",
            "600",
            "--max-result-rows",
            "1000",
            "--max-rows-held",
            "1000",
            "--max-fetch-mb",
            "1000",
        ],
    );
    assert_eq!(plain, limited);
    assert_eq!(plain.len(), 4);
}
