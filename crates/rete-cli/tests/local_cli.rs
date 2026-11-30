mod common;

#[test]
fn embedded_handle_reads_fresh_commits_and_pinned_snapshots() {
    let f = common::fixture();
    let a = rete_cli::LocalGraph::open(&f.rete).unwrap();
    let b = rete_cli::LocalGraph::open(&f.rete).unwrap();
    let earlier = a.snapshot().unwrap();
    let ask = "ASK { GRAPH <urn:g> { <urn:a> <urn:p> 1 } }";
    b.update("INSERT DATA { GRAPH <urn:g> { <urn:a> <urn:p> 1 } }")
        .unwrap();
    assert!(matches!(
        rete_core::eval_query(&earlier, ask).unwrap(),
        rete_core::QueryOutput::Ask(false)
    ));
    assert!(matches!(
        a.query(ask).unwrap(),
        rete_core::QueryOutput::Ask(true)
    ));
    let bad = "INSERT DATA { <urn:bad> <urn:p> 1 }; LOAD <urn:unsupported>";
    assert!(a.update(bad).is_err());
    assert!(matches!(
        a.query("ASK { <urn:bad> ?p ?o }").unwrap(),
        rete_core::QueryOutput::Ask(false)
    ));
}

#[test]
fn inserts_scope_blank_nodes_per_request() {
    let f = common::fixture();
    for n in ["1", "2"] {
        rete()
            .args(["local", "update"])
            .arg(&f.rete)
            .arg(format!("INSERT DATA {{ _:same <urn:n> {n} }}"))
            .assert()
            .success();
    }
    let result = common::json(
        rete()
            .args(["local", "query"])
            .arg(&f.rete)
            .args(["SELECT DISTINCT ?s WHERE { ?s <urn:n> ?n }", "--json"]),
    );
    assert_eq!(result["results"]["bindings"].as_array().unwrap().len(), 2);
}

use common::{fixture, json, rete};
use std::process::Command;

#[test]
fn abrupt_writer_exit_recovers_only_committed_edits() {
    // Re-enter this test in a child so exit bypasses all SQLite destructors.
    const CHILD: &str = "RETE_TEST_CRASH_BASE";
    if let Some(base) = std::env::var_os(CHILD) {
        let mut sidecar = base.clone();
        sidecar.push(".sqlite");
        // Keep a connection open so the committed WAL outlives update().
        let db = rusqlite::Connection::open(std::path::PathBuf::from(sidecar)).unwrap();
        db.query_row("PRAGMA journal_mode=WAL", [], |r| r.get::<_, String>(0))
            .unwrap();
        rete_cli::LocalGraph::open(std::path::PathBuf::from(base))
            .unwrap()
            .update("INSERT DATA { <urn:kept> <urn:p> 1 }")
            .unwrap();
        db.execute_batch("BEGIN IMMEDIATE; DELETE FROM quad_edits")
            .unwrap();
        std::process::exit(67);
    }
    let f = fixture();
    let status = Command::new(std::env::current_exe().unwrap())
        .args([
            "--exact",
            "abrupt_writer_exit_recovers_only_committed_edits",
        ])
        .env(CHILD, &f.rete)
        .status()
        .unwrap();
    assert_eq!(status.code(), Some(67));
    let result = json(
        rete()
            .args(["local", "query"])
            .arg(&f.rete)
            .args(["ASK { <urn:kept> <urn:p> 1 }", "--json"]),
    );
    assert_eq!(result["boolean"], true);
}

#[test]
fn reader_and_export_see_committed_state_while_writer_holds_lock() {
    let f = fixture();
    let graph = rete_cli::LocalGraph::open(&f.rete).unwrap();
    graph
        .update("INSERT DATA { GRAPH <urn:g> { <urn:a> <urn:p> 1 } }")
        .unwrap();
    let db = rusqlite::Connection::open(f.path("minimal.rete.sqlite")).unwrap();
    db.execute_batch("BEGIN IMMEDIATE; DELETE FROM quad_edits")
        .unwrap();
    let ask = "ASK { GRAPH <urn:g> { <urn:a> <urn:p> 1 } }";
    assert!(matches!(
        graph.query(ask).unwrap(),
        rete_core::QueryOutput::Ask(true)
    ));
    let published = f.path("published.rete");
    rete()
        .args(["local", "snapshot"])
        .arg(&f.rete)
        .arg("-o")
        .arg(&published)
        .assert()
        .success();
    let result = json(rete().arg("sparql").arg(&published).args([ask, "--json"]));
    assert_eq!(result["boolean"], true);
    rete()
        .args(["local", "snapshot"])
        .arg(&f.rete)
        .arg("-o")
        .arg(&f.rete)
        .assert()
        .failure();
}

#[test]
fn changed_base_cannot_receive_old_edits() {
    let f = fixture();
    let graph = rete_cli::LocalGraph::open(&f.rete).unwrap();
    graph.update("INSERT DATA { <urn:a> <urn:p> 1 }").unwrap();
    let other = f.write("different.nt", "<urn:d> <urn:p> <urn:b> .");
    common::build(&other, &f.rete, &["--no-pyramid"]);
    assert!(graph
        .update("CLEAR ALL")
        .unwrap_err()
        .to_string()
        .contains("different base"));
}

#[test]
fn simultaneous_first_writers_initialize_one_sidecar() {
    let f = fixture();
    let writers: Vec<_> = (0..4)
        .map(|i| {
            Command::new(env!("CARGO_BIN_EXE_rete"))
                .args(["local", "update"])
                .arg(&f.rete)
                .arg(format!(
                    "INSERT DATA {{ <urn:worker:{i}> <urn:done> true }}"
                ))
                .spawn()
                .unwrap()
        })
        .collect();
    for mut writer in writers {
        assert!(writer.wait().unwrap().success());
    }
    let result = json(
        rete()
            .args(["local", "query"])
            .arg(&f.rete)
            .args(["SELECT ?worker WHERE { ?worker <urn:done> true }", "--json"]),
    );
    assert_eq!(result["results"]["bindings"].as_array().unwrap().len(), 4);
}

#[test]
fn independent_processes_increment_one_counter() {
    let f = fixture();
    let base = std::fs::read(&f.rete).unwrap();
    rete()
        .args(["local", "update"])
        .arg(&f.rete)
        .arg("INSERT DATA { <urn:a> <urn:n> 10 }")
        .assert()
        .success();
    let increment = "DELETE { <urn:a> <urn:n> ?old } INSERT { <urn:a> <urn:n> ?new }
                     WHERE { <urn:a> <urn:n> ?old . BIND(?old + 1 AS ?new) }";
    let writers: Vec<_> = (0..2)
        .map(|_| {
            Command::new(env!("CARGO_BIN_EXE_rete"))
                .args(["local", "update"])
                .arg(&f.rete)
                .arg(increment)
                .spawn()
                .unwrap()
        })
        .collect();
    for mut writer in writers {
        assert!(writer.wait().unwrap().success());
    }
    let result = json(
        rete()
            .args(["local", "query"])
            .arg(&f.rete)
            .args(["SELECT ?n WHERE { <urn:a> <urn:n> ?n }", "--json"]),
    );
    let values = result["results"]["bindings"].as_array().unwrap();
    assert_eq!(values.len(), 1);
    assert_eq!(values[0]["n"]["value"], "12");
    assert_eq!(std::fs::read(&f.rete).unwrap(), base);
}

#[test]
fn failed_request_rolls_back_earlier_operations() {
    let f = fixture();
    rete()
        .args(["local", "update"])
        .arg(&f.rete)
        .arg("INSERT DATA { GRAPH <urn:g> { <urn:a> <urn:p> 1 } }; LOAD <urn:unsupported>")
        .assert()
        .failure()
        .stderr(predicates::str::contains("LOAD is not supported"));
    let result = json(
        rete()
            .args(["local", "query"])
            .arg(&f.rete)
            .args(["ASK { GRAPH <urn:g> { <urn:a> <urn:p> 1 } }", "--json"]),
    );
    assert_eq!(result["boolean"], false);
}
