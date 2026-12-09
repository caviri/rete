mod common;

use predicates::prelude::*;

#[test]
fn top_level_help_and_version_are_stable() {
    let output = common::rete().arg("--help").output().unwrap();
    assert!(output.status.success());
    let help = String::from_utf8(output.stdout).unwrap();
    let commands = [
        "build",
        "validate",
        "info",
        "stats",
        "verify",
        "search",
        "card",
        "card-url",
        "recard",
        "graphs",
        "export",
        "repyramid",
        "query",
        "why",
        "summary",
        "communities",
        "predicates",
        "schema",
        "reach",
        "bgp",
        "reason",
        "shacl",
        "shacl-url",
        "cost",
        "progressive",
        "sparql",
        "serve",
        "gql",
        "cypher",
        "summary-url",
        "query-url",
        "federate",
        "sparql-url",
        "why-url",
        "manifest",
    ];
    let mut previous = 0;
    for command in commands {
        let needle = format!("\n  {command}");
        let position = help
            .find(&needle)
            .unwrap_or_else(|| panic!("missing command `{command}` in:\n{help}"));
        assert!(position >= previous, "`{command}` is out of enum order");
        previous = position;
    }

    common::rete()
        .arg("--version")
        .assert()
        .success()
        .stdout(format!("rete {}\n", env!("CARGO_PKG_VERSION")));
}

#[test]
fn release_critical_subcommand_help_keeps_required_flags() {
    for (command, required) in [
        ("build", "--output"),
        ("sparql", "--json"),
        ("serve", "--bind"),
        ("shacl", "--shapes"),
        ("reason", "--url"),
        ("federate", "--query"),
    ] {
        common::rete()
            .args([command, "--help"])
            .assert()
            .success()
            .stdout(predicate::str::contains(required));
    }
}

/// A small remote file is fetched whole by the open and its bytes count against
/// `--max-fetch-mb`: the help says so on the command and on the flag, and the
/// behaviour is the one the help describes (`query_limits.rs` stops it).
#[test]
fn sparql_url_help_says_a_small_file_is_fetched_whole_and_counted() {
    for command in ["sparql-url", "sparql", "federate"] {
        let out = common::rete().args([command, "--help"]).output().unwrap();
        let help = String::from_utf8(out.stdout).unwrap();
        let flag = help.split("--max-fetch-mb <MIB>").nth(1).unwrap_or("");
        assert!(
            flag.contains("up to 8 MiB") && flag.contains("fetched whole by the open"),
            "{command}: the flag's help says nothing of a small file:\n{flag}"
        );
        assert!(flag.contains("count those bytes"), "{command}");
    }
    common::rete()
        .args(["sparql-url", "--help"])
        .assert()
        .success()
        .stdout(predicate::str::contains("8 MiB"))
        .stdout(predicate::str::contains("count against `--max-fetch-mb`"));
}
