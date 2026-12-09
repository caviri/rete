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

fn count(f: &common::Fixture, query: &str) -> usize {
    let result = json(
        rete()
            .args(["local", "query"])
            .arg(&f.rete)
            .args([query, "--json"]),
    );
    result["results"]["bindings"].as_array().unwrap().len()
}

fn ask(f: &common::Fixture, query: &str) -> bool {
    json(
        rete()
            .args(["local", "query"])
            .arg(&f.rete)
            .args([query, "--json"]),
    )["boolean"]
        .as_bool()
        .unwrap()
}

fn update(f: &common::Fixture, text: &str) {
    rete()
        .args(["local", "update"])
        .arg(&f.rete)
        .arg(text)
        .assert()
        .success();
}

#[test]
fn named_graphs_stay_separate_through_edits() {
    let f = fixture();
    update(
        &f,
        "INSERT DATA { <urn:a> <urn:p> 1 . GRAPH <urn:g> { <urn:a> <urn:p> 1 } }",
    );
    // Deleting from the default graph leaves the named copy, and the reverse.
    update(&f, "DELETE DATA { <urn:a> <urn:p> 1 }");
    assert!(!ask(&f, "ASK { <urn:a> <urn:p> 1 }"));
    assert!(ask(&f, "ASK { GRAPH <urn:g> { <urn:a> <urn:p> 1 } }"));
    // A base quad in a named graph can be removed and the edit survives reopening.
    assert!(ask(
        &f,
        "ASK { GRAPH <http://example.test/people> { ?s ?p ?o } }"
    ));
    update(&f, "CLEAR GRAPH <http://example.test/people>");
    assert!(!ask(
        &f,
        "ASK { GRAPH <http://example.test/people> { ?s ?p ?o } }"
    ));
    assert!(ask(
        &f,
        "ASK { <http://example.test/alice> <http://example.test/knows> ?o }"
    ));
    update(&f, "INSERT DATA { GRAPH <urn:h> { <urn:b> <urn:p> 2 } }");
    update(
        &f,
        "DELETE { GRAPH ?g { ?s <urn:p> ?o } } WHERE { GRAPH ?g { ?s <urn:p> ?o } }",
    );
    assert_eq!(
        count(&f, "SELECT * WHERE { GRAPH ?g { ?s <urn:p> ?o } }"),
        0
    );
}

#[test]
fn blank_labels_are_scoped_to_their_insert_operation() {
    let f = fixture();
    // One request, two operations, one label: two nodes. Inside one operation
    // the label is one node.
    update(
        &f,
        "INSERT DATA { _:x <urn:a> 1 . _:x <urn:b> 2 }; INSERT DATA { _:x <urn:a> 3 }",
    );
    assert_eq!(count(&f, "SELECT DISTINCT ?s WHERE { ?s <urn:a> ?o }"), 2);
    assert_eq!(
        count(&f, "SELECT ?s WHERE { ?s <urn:a> ?o . ?s <urn:b> ?q }"),
        1
    );
}

#[test]
fn reader_refuses_a_replaced_base() {
    let f = fixture();
    update(&f, "INSERT DATA { <urn:a> <urn:p> 1 }");
    let other = f.write("different.nt", "<urn:d> <urn:p> <urn:b> .");
    common::build(&other, &f.rete, &["--no-pyramid"]);
    rete()
        .args(["local", "query"])
        .arg(&f.rete)
        .arg("ASK { ?s ?p ?o }")
        .assert()
        .failure()
        .stderr(predicates::str::contains("different base"));
}

/// The edit limit is named in the message, and the way out works: the
/// snapshot compiles the edits (the CLI's side of the `EditLimit` error kind).
#[test]
fn the_edit_limit_names_the_way_out_on_the_command_line() {
    let f = fixture();
    rete()
        .env("RETE_LOCAL_MAX_EDITS", "1")
        .args(["local", "update"])
        .arg(&f.rete)
        .arg("INSERT DATA { <urn:a> <urn:p> 1 . <urn:b> <urn:p> 2 }")
        .assert()
        .failure()
        .stderr(predicates::str::contains("more than 1 edited quads"))
        .stderr(predicates::str::contains("rete local snapshot"));
    update(&f, "INSERT DATA { <urn:a> <urn:p> 1 . <urn:b> <urn:p> 2 }");
    rete()
        .env("RETE_LOCAL_MAX_EDITS", "1")
        .args(["local", "query"])
        .arg(&f.rete)
        .arg("ASK { ?s ?p ?o }")
        .assert()
        .failure()
        .stderr(predicates::str::contains("rete local snapshot"));
    let out = f.path("compiled.rete");
    rete()
        .env("RETE_LOCAL_MAX_EDITS", "1")
        .args(["local", "snapshot"])
        .arg(&f.rete)
        .arg("-o")
        .arg(&out)
        .assert()
        .success();
}

#[test]
fn many_writers_increment_without_losing_updates() {
    let f = fixture();
    update(&f, "INSERT DATA { <urn:a> <urn:n> 10 }");
    let increment = "DELETE { <urn:a> <urn:n> ?old } INSERT { <urn:a> <urn:n> ?new }
                     WHERE { <urn:a> <urn:n> ?old . BIND(?old + 1 AS ?new) }";
    let writers: Vec<_> = (0..8)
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
    assert!(ask(&f, "ASK { <urn:a> <urn:n> 18 }"));
    assert_eq!(count(&f, "SELECT ?n WHERE { <urn:a> <urn:n> ?n }"), 1);
}

#[test]
fn embedded_export_writes_a_new_standalone_file() {
    let f = fixture();
    let graph = rete_cli::LocalGraph::open(&f.rete).unwrap();
    graph.update("INSERT DATA { <urn:a> <urn:p> 1 }").unwrap();
    let out = f.path("out.rete");
    graph.export(&out).unwrap();
    assert!(graph.export(&out).is_err(), "never overwrites");
    let result = json(
        rete()
            .arg("sparql")
            .arg(&out)
            .args(["ASK { <urn:a> <urn:p> 1 }", "--json"]),
    );
    assert_eq!(result["boolean"], true);
}

/// Every quad, sorted, as `local query` sees it or as `sparql` sees a file.
fn all_rows(command: &mut assert_cmd::Command) -> Vec<String> {
    let result = json(command);
    let mut rows: Vec<String> = result["results"]["bindings"]
        .as_array()
        .unwrap()
        .iter()
        .map(|b| b.to_string())
        .collect();
    rows.sort();
    rows
}

#[test]
fn snapshot_compiles_what_queries_see() {
    let f = fixture();
    update(
        &f,
        "VERSION \"1.1\" INSERT DATA { <urn:a> <urn:p> 1 . <urn:a> <urn:p> \"x\"@en .
                       << <urn:a> <urn:p> 1 >> <urn:says> <urn:b> .
                       GRAPH <urn:g> { <urn:a> <urn:p> 2 } }",
    );
    update(
        &f,
        "DELETE DATA { <http://example.test/bob> <http://example.test/name> \"Bob\"@en }",
    );
    update(&f, "CLEAR GRAPH <http://example.test/people>");
    update(&f, "INSERT DATA { GRAPH <urn:h> { <urn:c> <urn:p> 3 } }");
    let every = "SELECT ?g ?s ?p ?o WHERE { { ?s ?p ?o } UNION { GRAPH ?g { ?s ?p ?o } } }";
    let edited = all_rows(
        rete()
            .args(["local", "query"])
            .arg(&f.rete)
            .args([every, "--json"]),
    );
    assert_eq!(edited.len(), 6, "{edited:#?}");
    let out = f.path("compiled.rete");
    rete()
        .args(["local", "snapshot"])
        .arg(&f.rete)
        .arg("-o")
        .arg(&out)
        .assert()
        .success();
    let compiled = all_rows(rete().arg("sparql").arg(&out).args([every, "--json"]));
    assert_eq!(edited, compiled);
}

#[test]
fn receipts_and_error_kinds_let_bindings_tell_failures_apart() {
    use rete_cli::{local_error_kind, LocalErrorKind};
    let f = fixture();
    let graph = rete_cli::LocalGraph::open(&f.rete).unwrap();
    let r = graph
        .update_receipt("INSERT DATA { <urn:a> <urn:p> 1, 2 }")
        .unwrap();
    assert_eq!((r.inserted, r.deleted), (2, 0));
    // A no-op insert changes nothing.
    let r = graph
        .update_receipt("INSERT DATA { <urn:a> <urn:p> 1 }")
        .unwrap();
    assert_eq!(r.changes(), 0);
    let r = graph
        .update_receipt("DELETE WHERE { <urn:a> <urn:p> ?o }")
        .unwrap();
    assert_eq!((r.inserted, r.deleted), (0, 2));

    let bad = graph.update("INSERT DATA {").unwrap_err();
    assert_eq!(local_error_kind(&bad), LocalErrorKind::Rejected);
    assert!(bad.to_string().starts_with("parse:"), "{bad}");

    // Another connection holds the write lock past the 5 s wait.
    let db = rusqlite::Connection::open(f.path("minimal.rete.sqlite")).unwrap();
    db.execute_batch("BEGIN IMMEDIATE").unwrap();
    let busy = graph
        .update("INSERT DATA { <urn:b> <urn:p> 1 }")
        .unwrap_err();
    assert_eq!(local_error_kind(&busy), LocalErrorKind::Busy, "{busy:#}");
    db.execute_batch("ROLLBACK").unwrap();

    let other = f.write("different.nt", "<urn:d> <urn:p> <urn:b> .");
    common::build(&other, &f.rete, &["--no-pyramid"]);
    let replaced = graph.update("CLEAR ALL").unwrap_err();
    assert_eq!(local_error_kind(&replaced), LocalErrorKind::Other);
}
