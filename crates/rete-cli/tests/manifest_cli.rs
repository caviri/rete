//! `rete manifest` end-to-end: init/add/status, **pattern-level joins across
//! segments** (the property `federate`'s per-source UNION cannot provide),
//! tombstone deletes + re-adds (ordered fold), journal seal, and compact.

mod common;

use std::path::{Path, PathBuf};

use common::{build, json, rete, Fixture};

/// Build a `--no-pyramid` segment from inline N-Quads text.
fn segment(f: &Fixture, name: &str, nq: &str) -> PathBuf {
    let src = f.write(&format!("{name}.nq"), nq);
    let out = f.path(&format!("{name}.rete"));
    build(&src, &out, &["--no-pyramid"]);
    out
}

fn init(manifest: &PathBuf, base: &PathBuf) {
    let mut cmd = rete();
    cmd.args(["manifest", "init"])
        .arg(manifest)
        .arg(base)
        .assert()
        .success();
}

fn add(manifest: &PathBuf, adds: Option<&PathBuf>, dels: Option<&PathBuf>) {
    let mut cmd = rete();
    cmd.args(["manifest", "add"]).arg(manifest);
    if let Some(a) = adds {
        cmd.arg("--adds").arg(a);
    }
    if let Some(d) = dels {
        cmd.arg("--dels").arg(d);
    }
    cmd.assert().success();
}

fn select_values(manifest: &PathBuf, query: &str, var: &str) -> Vec<String> {
    let mut cmd = rete();
    cmd.args(["manifest", "query"])
        .arg(manifest)
        .arg(query)
        .arg("--json");
    let out = json(&mut cmd);
    out["results"]["bindings"]
        .as_array()
        .expect("bindings array")
        .iter()
        .map(|b| b[var]["value"].as_str().expect("bound value").to_string())
        .collect()
}

fn status_json(manifest: &PathBuf, count: bool) -> serde_json::Value {
    let mut cmd = rete();
    cmd.args(["manifest", "status"]).arg(manifest).arg("--json");
    if count {
        cmd.arg("--count");
    }
    json(&mut cmd)
}

/// A join whose two patterns live in DIFFERENT segments must resolve: the
/// manifest is one logical graph with one merged dictionary, not a UNION of
/// independently-queried sources.
#[test]
fn query_joins_across_segments() {
    let f = common::fixture();
    let base = segment(
        &f,
        "base",
        "<http://ex/a> <http://ex/knows> <http://ex/b> .\n",
    );
    let delta = segment(&f, "delta", "<http://ex/b> <http://ex/name> \"Bob\" .\n");
    let manifest = f.path("g.rete-manifest.json");
    init(&manifest, &base);
    add(&manifest, Some(&delta), None);

    let names = select_values(
        &manifest,
        "SELECT ?n WHERE { <http://ex/a> <http://ex/knows> ?x . ?x <http://ex/name> ?n }",
        "n",
    );
    assert_eq!(names, ["Bob"]);
    // The same query read from a file (`--query-file`).
    let qfile = f.write(
        "join.rq",
        "SELECT ?n WHERE { <http://ex/a> <http://ex/knows> ?x . ?x <http://ex/name> ?n }",
    );
    let mut cmd = rete();
    cmd.args(["manifest", "query"])
        .arg(&manifest)
        .arg("--query-file")
        .arg(&qfile)
        .arg("--json");
    assert_eq!(
        json(&mut cmd)["results"]["bindings"][0]["n"]["value"],
        "Bob"
    );

    let status = status_json(&manifest, true);
    assert_eq!(status["generation"], 2);
    assert_eq!(status["entries"], 2);
    assert_eq!(status["verified"], true);
    assert_eq!(status["visible_quads"], 2);
}

/// The ordered fold: an update is delete+insert in one entry; a LATER entry
/// re-adding a tombstoned quad wins over the older tombstone.
#[test]
fn tombstone_update_then_readd() {
    let f = common::fixture();
    let base = segment(
        &f,
        "base",
        "<http://ex/a> <http://ex/name> \"Old\" .\n\
         <http://ex/a> <http://ex/kind> <http://ex/T> .\n",
    );
    let old_name = segment(&f, "oldname", "<http://ex/a> <http://ex/name> \"Old\" .\n");
    let new_name = segment(&f, "newname", "<http://ex/a> <http://ex/name> \"New\" .\n");
    let manifest = f.path("g.rete-manifest.json");
    init(&manifest, &base);

    // Update = one entry that deletes the old value and adds the new one.
    add(&manifest, Some(&new_name), Some(&old_name));
    let q = "SELECT ?n WHERE { <http://ex/a> <http://ex/name> ?n } ORDER BY ?n";
    assert_eq!(select_values(&manifest, q, "n"), ["New"]);
    // The untouched quad is still visible.
    assert_eq!(status_json(&manifest, true)["visible_quads"], 2);

    // Re-add after delete: the same file that served as the tombstone now
    // serves as adds — a later log entry wins over the older tombstone.
    add(&manifest, Some(&old_name), None);
    assert_eq!(select_values(&manifest, q, "n"), ["New", "Old"]);
}

/// Named-graph quads survive the fold (RawQuad carries the graph).
#[test]
fn named_graphs_survive_the_fold() {
    let f = common::fixture();
    // The stock fixture holds 2 default-graph quads + 1 in a named graph.
    let manifest = f.path("g.rete-manifest.json");
    init(&manifest, &f.rete);
    assert_eq!(status_json(&manifest, true)["visible_quads"], 3);
    let names = select_values(
        &manifest,
        "SELECT ?n WHERE { GRAPH <http://example.test/people> { ?s <http://example.test/name> ?n } }",
        "n",
    );
    assert_eq!(names, ["Alice"]);
}

/// Seal nets the journal per quad (last op wins) into an adds segment and a
/// tombstone segment, appends ONE log entry, and truncates the journal.
#[test]
fn seal_nets_the_journal_into_segments() {
    let f = common::fixture();
    let base = segment(
        &f,
        "base",
        "<http://ex/a> <http://ex/name> \"Alice\" .\n\
         <http://ex/b> <http://ex/name> \"Bob\" .\n",
    );
    let manifest = f.path("g.rete-manifest.json");
    init(&manifest, &base);

    // The journal `rete serve` would have written: an insert, a delete, and
    // an insert that is deleted again within the same chunk (nets to a
    // harmless tombstone).
    let journal = f.write(
        "g.rete-manifest.json.changes",
        "+ <http://ex/c> <http://ex/name> \"Carol\" .\n\
         - <http://ex/a> <http://ex/name> \"Alice\" .\n\
         + <http://ex/d> <http://ex/name> \"Dave\" .\n\
         - <http://ex/d> <http://ex/name> \"Dave\" .\n",
    );

    let mut cmd = rete();
    cmd.args(["manifest", "seal"])
        .arg(&manifest)
        .assert()
        .success();

    // The journal was checkpointed: truncated, not deleted.
    assert_eq!(std::fs::read_to_string(&journal).unwrap(), "");
    let status = status_json(&manifest, true);
    assert_eq!(status["generation"], 2);
    assert_eq!(status["entries"], 2);
    assert_eq!(status["verified"], true);
    assert_eq!(status["visible_quads"], 2);

    let q = "SELECT ?n WHERE { ?s <http://ex/name> ?n } ORDER BY ?n";
    assert_eq!(select_values(&manifest, q, "n"), ["Bob", "Carol"]);

    // Sealing an empty journal is a no-op: no new generation.
    let mut cmd = rete();
    cmd.args(["manifest", "seal"])
        .arg(&manifest)
        .assert()
        .success();
    assert_eq!(status_json(&manifest, false)["generation"], 2);
}

/// Compact folds the whole log into one fresh `.rete`, resets the manifest to
/// a single entry, and is deterministic: compacting the same visible graph
/// again pins an identical content hash.
#[test]
fn compact_folds_to_one_deterministic_segment() {
    let f = common::fixture();
    let base = segment(
        &f,
        "base",
        "<http://ex/a> <http://ex/name> \"Alice\" .\n\
         <http://ex/b> <http://ex/name> \"Bob\" .\n",
    );
    let tomb = segment(&f, "tomb", "<http://ex/a> <http://ex/name> \"Alice\" .\n");
    let delta = segment(&f, "delta", "<http://ex/c> <http://ex/name> \"Carol\" .\n");
    let manifest = f.path("g.rete-manifest.json");
    init(&manifest, &base);
    add(&manifest, Some(&delta), Some(&tomb));

    let q = "SELECT ?n WHERE { ?s <http://ex/name> ?n } ORDER BY ?n";
    let before = select_values(&manifest, q, "n");
    assert_eq!(before, ["Bob", "Carol"]);

    let mut cmd = rete();
    cmd.args(["manifest", "compact"])
        .arg(&manifest)
        .assert()
        .success();

    let status = status_json(&manifest, true);
    assert_eq!(status["entries"], 1);
    assert_eq!(status["generation"], 3);
    assert_eq!(status["visible_quads"], 2);
    assert_eq!(select_values(&manifest, q, "n"), before);
    let pin1 = status["segments"][0]["blake3_16"]
        .as_str()
        .unwrap()
        .to_string();

    // The compacted artifact is a full, verifiable .rete.
    let compacted = f.path(status["segments"][0]["url"].as_str().unwrap());
    let mut cmd = rete();
    cmd.arg("verify").arg(&compacted).assert().success();

    // Same visible graph → byte-identical rebuild → identical pin.
    let mut cmd = rete();
    cmd.args(["manifest", "compact"])
        .arg(&manifest)
        .assert()
        .success();
    let status = status_json(&manifest, false);
    assert_eq!(status["segments"][0]["blake3_16"].as_str().unwrap(), pin1);
}

/// A segment that changed on disk after being pinned must fail loudly — a
/// silent partial/wrong answer is the one unacceptable outcome.
#[test]
fn drifted_segment_fails_status_and_query() {
    let f = common::fixture();
    let base = segment(&f, "base", "<http://ex/a> <http://ex/name> \"Alice\" .\n");
    let delta = segment(&f, "delta", "<http://ex/b> <http://ex/name> \"Bob\" .\n");
    let manifest = f.path("g.rete-manifest.json");
    init(&manifest, &base);
    add(&manifest, Some(&delta), None);

    // The segment is replaced AFTER being pinned: different content, same path.
    segment(
        &f,
        "delta",
        "<http://ex/z> <http://ex/name> \"Mallory\" .\n",
    );

    let mut cmd = rete();
    cmd.args(["manifest", "status"])
        .arg(&manifest)
        .assert()
        .failure();
    let mut cmd = rete();
    cmd.args(["manifest", "query"])
        .arg(&manifest)
        .arg("SELECT ?s WHERE { ?s ?p ?o }")
        .assert()
        .failure();
}

// ===========================================================================
// Version 2: a head over immutable revisions, concurrent writers
// ===========================================================================

use std::process::{Command as Proc, Stdio};

/// What a writer printed and how it ended.
struct Write {
    code: i32,
    json: serde_json::Value,
    stderr: String,
}

impl Write {
    fn status(&self) -> &str {
        self.json["status"].as_str().unwrap_or("")
    }
    fn revision(&self) -> String {
        self.json["revision"].as_str().unwrap().to_string()
    }
}

/// Run `rete manifest <args> --json` with extra environment and read the receipt.
fn write_with(env: &[(&str, &str)], args: &[&str]) -> Write {
    let mut cmd = Proc::new(env!("CARGO_BIN_EXE_rete"));
    cmd.arg("manifest").args(args).arg("--json");
    for (k, v) in env {
        cmd.env(k, v);
    }
    let out = cmd.output().unwrap();
    parse_write(out)
}

fn parse_write(out: std::process::Output) -> Write {
    Write {
        code: out.status.code().unwrap_or(-1),
        json: serde_json::from_slice(&out.stdout).unwrap_or(serde_json::Value::Null),
        stderr: String::from_utf8_lossy(&out.stderr).into_owned(),
    }
}

fn write(args: &[&str]) -> Write {
    write_with(&[], args)
}

fn s(p: &Path) -> &str {
    p.to_str().unwrap()
}

/// A version-2 manifest over one base segment.
fn init_v2(f: &Fixture, base_nq: &str) -> (PathBuf, String) {
    let base = segment(f, "base", base_nq);
    let manifest = f.path("g.rete-manifest.json");
    let w = write(&["init", s(&manifest), s(&base), "--manifest-version", "2"]);
    assert_eq!((w.code, w.status()), (0, "committed"), "{}", w.stderr);
    let rev = w.revision();
    (manifest, rev)
}

fn head_revision(manifest: &PathBuf) -> String {
    status_json(manifest, false)["revision"]
        .as_str()
        .unwrap()
        .to_string()
}

fn values_at(manifest: &PathBuf, revision: Option<&str>, query: &str, var: &str) -> Vec<String> {
    let mut cmd = rete();
    cmd.args(["manifest", "query"]).arg(manifest).arg(query);
    if let Some(r) = revision {
        cmd.args(["--revision", r]);
    }
    cmd.arg("--json");
    json(&mut cmd)["results"]["bindings"]
        .as_array()
        .unwrap()
        .iter()
        .map(|b| b[var]["value"].as_str().unwrap().to_string())
        .collect()
}

const NAMES: &str = "SELECT ?n WHERE { ?s <http://ex/name> ?n } ORDER BY ?n";

#[test]
fn v2_head_names_an_immutable_revision() {
    let f = common::fixture();
    let (manifest, r0) = init_v2(&f, "<http://ex/a> <http://ex/knows> <http://ex/b> .\n");
    let head: serde_json::Value =
        serde_json::from_str(&std::fs::read_to_string(&manifest).unwrap()).unwrap();
    assert_eq!(head["rete_manifest"], 2);
    assert_eq!(head["revision"], r0.as_str());
    assert_eq!(head["generation"], 1);

    let delta = segment(&f, "delta", "<http://ex/b> <http://ex/name> \"Bob\" .\n");
    let w = write(&["add", s(&manifest), "--adds", s(&delta)]);
    assert_eq!((w.code, w.status()), (0, "committed"), "{}", w.stderr);
    assert_eq!(w.json["generation"], 2);

    // The join across segments resolves, at the head and at the old revision.
    let q = "SELECT ?n WHERE { <http://ex/a> <http://ex/knows> ?x . ?x <http://ex/name> ?n }";
    assert_eq!(values_at(&manifest, None, q, "n"), ["Bob"]);
    assert!(values_at(&manifest, Some(&r0), q, "n").is_empty());

    let st = status_json(&manifest, true);
    assert_eq!(st["version"], 2);
    assert_eq!(st["parent"], r0.as_str());
    assert_eq!(st["verified"], true);
    assert_eq!(st["visible_quads"], 2);

    // A revision that is not what its id says is refused, not trusted.
    let rev_file = f.path(&format!(
        "g.rete-manifest.d/rev/{}.json",
        head_revision(&manifest)
    ));
    let text = std::fs::read_to_string(&rev_file).unwrap();
    std::fs::write(&rev_file, text.replace("\"append\"", "\"update\"")).unwrap();
    let mut cmd = rete();
    cmd.args(["manifest", "status"]).arg(&manifest);
    cmd.assert().failure();
}

#[test]
fn migrate_turns_version_1_into_version_2_and_old_writers_stop() {
    let f = common::fixture();
    let base = segment(&f, "base", "<http://ex/a> <http://ex/name> \"A\" .\n");
    let delta = segment(&f, "delta", "<http://ex/b> <http://ex/name> \"B\" .\n");
    let manifest = f.path("g.rete-manifest.json");
    init(&manifest, &base);
    add(&manifest, Some(&delta), None);
    assert_eq!(status_json(&manifest, false)["version"], 1);

    // Version-1 writes refuse the version-2 only flags.
    let w = write(&[
        "add",
        s(&manifest),
        "--adds",
        s(&delta),
        "--request-id",
        "x",
    ]);
    assert_eq!(w.code, 1, "{}", w.stderr);

    let w = write(&["migrate", s(&manifest)]);
    assert_eq!((w.code, w.status()), (0, "committed"), "{}", w.stderr);
    let st = status_json(&manifest, true);
    assert_eq!(
        (st["version"].as_u64(), st["generation"].as_u64()),
        (Some(2), Some(2))
    );
    assert_eq!(st["visible_quads"], 2);
    assert_eq!(values_at(&manifest, None, NAMES, "n"), ["A", "B"]);
    // Migrating twice is an error, not a second revision.
    assert_eq!(write(&["migrate", s(&manifest)]).code, 1);

    // The head is a version-2 document an older reader refuses.
    let text = std::fs::read_to_string(&manifest).unwrap();
    let err = rete_core::manifest::Manifest::parse(&text)
        .unwrap_err()
        .to_string();
    assert!(err.contains("version 2 not supported"), "{err}");

    // New writes now are conditional publications.
    let more = segment(&f, "more", "<http://ex/c> <http://ex/name> \"C\" .\n");
    let w = write(&["add", s(&manifest), "--adds", s(&more)]);
    assert_eq!((w.code, w.status()), (0, "committed"), "{}", w.stderr);
    assert_eq!(values_at(&manifest, None, NAMES, "n"), ["A", "B", "C"]);
}

/// Request ids: a retry after a lost answer is not a second commit.
#[test]
fn a_retry_returns_the_original_receipt_even_after_other_commits_and_a_compaction() {
    let f = common::fixture();
    let (manifest, r0) = init_v2(&f, "<http://ex/a> <http://ex/name> \"A\" .\n");
    let seg1 = segment(&f, "s1", "<http://ex/b> <http://ex/name> \"B\" .\n");
    let seg2 = segment(&f, "s2", "<http://ex/c> <http://ex/name> \"C\" .\n");

    let first = write(&[
        "add",
        s(&manifest),
        "--adds",
        s(&seg1),
        "--request-id",
        "job-1",
    ]);
    assert_eq!((first.code, first.status()), (0, "committed"));

    // Others commit, then the history is compacted: the receipt is still found.
    let o = write(&["add", s(&manifest), "--adds", s(&seg2)]);
    assert_eq!(o.code, 0);
    let c = write(&["compact", s(&manifest)]);
    assert_eq!((c.code, c.status()), (0, "committed"), "{}", c.stderr);
    assert_eq!(status_json(&manifest, false)["entries"], 1);

    let retry = write(&[
        "add",
        s(&manifest),
        "--adds",
        s(&seg1),
        "--request-id",
        "job-1",
        "--expected-revision",
        &r0,
    ]);
    assert_eq!(retry.code, 10, "{}", retry.stderr);
    assert_eq!(retry.status(), "already_committed");
    assert_eq!(retry.json["revision"], first.json["revision"]);
    assert_eq!(retry.json["generation"], first.json["generation"]);
    // Nothing was applied twice.
    assert_eq!(status_json(&manifest, false)["generation"], 4);
    assert_eq!(values_at(&manifest, None, NAMES, "n"), ["A", "B", "C"]);

    // The same id for a different operation is an error.
    let w = write(&[
        "add",
        s(&manifest),
        "--adds",
        s(&seg2),
        "--request-id",
        "job-1",
    ]);
    assert_eq!(w.code, 1);
    assert!(w.stderr.contains("different operation"), "{}", w.stderr);
    // So is an id that cannot be one.
    assert_eq!(
        write(&[
            "add",
            s(&manifest),
            "--adds",
            s(&seg2),
            "--request-id",
            "a b"
        ])
        .code,
        1
    );
}

/// The first row of the plan's table: an insert-only batch over insert-only
/// changes is rebased; duplicate quads collapse.
#[test]
fn insert_only_batches_rebase_over_inserts_and_compactions() {
    let f = common::fixture();
    let (manifest, r0) = init_v2(&f, "<http://ex/a> <http://ex/name> \"A\" .\n");
    let s1 = segment(&f, "s1", "<http://ex/b> <http://ex/name> \"B\" .\n");
    let s2 = segment(
        &f,
        "s2",
        "<http://ex/c> <http://ex/name> \"C\" .\n<http://ex/b> <http://ex/name> \"B\" .\n",
    );
    assert_eq!(write(&["add", s(&manifest), "--adds", s(&s1)]).code, 0);
    assert_eq!(write(&["compact", s(&manifest)]).code, 0);
    // s2 was computed against r0, before the insert and the compaction.
    let w = write(&[
        "add",
        s(&manifest),
        "--adds",
        s(&s2),
        "--expected-revision",
        &r0,
    ]);
    assert_eq!((w.code, w.status()), (0, "committed"), "{}", w.stderr);
    assert_eq!(w.json["rebased_over"], 2);
    assert_eq!(values_at(&manifest, None, NAMES, "n"), ["A", "B", "C"]);
}

/// Second row: two batches that both say `_:b0` do not become one node.
#[test]
fn blank_nodes_are_scoped_to_their_batch() {
    let f = common::fixture();
    let (manifest, r0) = init_v2(&f, "<http://ex/a> <http://ex/p> <http://ex/b> .\n");
    let s1 = segment(
        &f,
        "s1",
        "_:b0 <http://ex/tag> \"one\" .\n_:b0 <http://ex/size> \"1\" .\n",
    );
    let s2 = segment(&f, "s2", "_:b0 <http://ex/tag> \"two\" .\n");
    assert_eq!(write(&["add", s(&manifest), "--adds", s(&s1)]).code, 0);
    let w = write(&[
        "add",
        s(&manifest),
        "--adds",
        s(&s2),
        "--expected-revision",
        &r0,
    ]);
    assert_eq!(w.code, 0, "{}", w.stderr);

    let q = "SELECT ?s ?t WHERE { ?s <http://ex/tag> ?t } ORDER BY ?t";
    let nodes = values_at(&manifest, None, q, "s");
    assert_eq!(nodes.len(), 2);
    assert_ne!(
        nodes[0], nodes[1],
        "two batches, one `_:b0` each, must stay two nodes"
    );
    // Identity inside a batch is kept: the first node has both its properties.
    let both = "SELECT ?t ?z WHERE { ?s <http://ex/tag> ?t . ?s <http://ex/size> ?z }";
    assert_eq!(values_at(&manifest, None, both, "t"), ["one"]);

    // A retry of a batch with blank nodes is already committed, not a second node.
    let w = write(&["add", s(&manifest), "--adds", s(&s2), "--request-id", "dup"]);
    assert_eq!(w.code, 0);
    let again = write(&["add", s(&manifest), "--adds", s(&s2), "--request-id", "dup"]);
    assert_eq!((again.code, again.status()), (10, "already_committed"));
    assert_eq!(values_at(&manifest, None, q, "s").len(), 3);
}

/// Third row: replacement, deletion, graph clear, an unknown intervening
/// change: a conflict. Nothing is merged silently.
#[test]
fn deletes_and_replacements_conflict_when_the_head_moved() {
    let f = common::fixture();
    let (manifest, r0) = init_v2(
        &f,
        "<http://ex/a> <http://ex/status> \"open\" .\n<http://ex/b> <http://ex/status> \"open\" .\n",
    );
    let other = segment(&f, "other", "<http://ex/c> <http://ex/name> \"C\" .\n");
    let del = segment(&f, "del", "<http://ex/a> <http://ex/status> \"open\" .\n");
    assert_eq!(write(&["add", s(&manifest), "--adds", s(&other)]).code, 0);
    let before = head_revision(&manifest);

    // A delete based on r0 while an insert has landed since: conflict.
    let w = write(&[
        "add",
        s(&manifest),
        "--dels",
        s(&del),
        "--expected-revision",
        &r0,
    ]);
    assert_eq!((w.code, w.status()), (11, "conflict"), "{}", w.stderr);
    assert_eq!(w.json["expected"], r0.as_str());
    assert_eq!(w.json["current"], before.as_str());
    assert_eq!(
        head_revision(&manifest),
        before,
        "a conflict changes nothing"
    );

    // The same change based on the current head applies.
    let w = write(&[
        "add",
        s(&manifest),
        "--dels",
        s(&del),
        "--expected-revision",
        &before,
    ]);
    assert_eq!(w.code, 0, "{}", w.stderr);

    // A graph clear is a deletion too (every quad of the graph as tombstones).
    let clear = segment(&f, "clear", "<http://ex/b> <http://ex/status> \"open\" .\n");
    let w = write(&[
        "add",
        s(&manifest),
        "--dels",
        s(&clear),
        "--expected-revision",
        &r0,
    ]);
    assert_eq!(w.code, 11);

    // An insert based on an old revision is also refused when something in
    // between is of a kind this build cannot classify.
    let moved = head_revision(&manifest);
    let rev_path = f.path(&format!("g.rete-manifest.d/rev/{moved}.json"));
    let mut doc: serde_json::Value =
        serde_json::from_str(&std::fs::read_to_string(&rev_path).unwrap()).unwrap();
    doc["kind"] = "clear-graph".into();
    doc["parent"] = moved.clone().into();
    doc["generation"] = (doc["generation"].as_u64().unwrap() + 1).into();
    doc["request"]["id"] = "foreign-writer".into();
    let text = serde_json::to_string_pretty(&doc).unwrap() + "\n";
    let id = rete_core::manifest::revision_id(text.as_bytes());
    std::fs::write(f.path(&format!("g.rete-manifest.d/rev/{id}.json")), &text).unwrap();
    let head = rete_core::manifest::Head {
        name: "g".into(),
        revision: id.clone(),
        generation: doc["generation"].as_u64().unwrap(),
        url: format!("g.rete-manifest.d/rev/{id}.json"),
    };
    std::fs::write(&manifest, head.to_json_pretty()).unwrap();
    let more = segment(&f, "more", "<http://ex/d> <http://ex/name> \"D\" .\n");
    let w = write(&[
        "add",
        s(&manifest),
        "--adds",
        s(&more),
        "--expected-revision",
        &moved,
    ]);
    assert_eq!((w.code, w.status()), (11, "conflict"), "{}", w.stderr);
    // Based on the head as it is, an insert is fine.
    assert_eq!(
        write(&[
            "add",
            s(&manifest),
            "--adds",
            s(&more),
            "--expected-revision",
            &id
        ])
        .code,
        0
    );
}

/// Two editors replace the same old status with different values: the second
/// gets a conflict and the graph holds one replacement.
#[test]
fn two_editors_replacing_the_same_status_conflict() {
    let f = common::fixture();
    let (manifest, r0) = init_v2(&f, "<http://ex/a> <http://ex/status> \"open\" .\n");
    let old = segment(&f, "old", "<http://ex/a> <http://ex/status> \"open\" .\n");
    let new_a = segment(
        &f,
        "new_a",
        "<http://ex/a> <http://ex/status> \"closed\" .\n",
    );
    let new_b = segment(
        &f,
        "new_b",
        "<http://ex/a> <http://ex/status> \"blocked\" .\n",
    );

    let a = write(&[
        "add",
        s(&manifest),
        "--adds",
        s(&new_a),
        "--dels",
        s(&old),
        "--expected-revision",
        &r0,
    ]);
    let b = write(&[
        "add",
        s(&manifest),
        "--adds",
        s(&new_b),
        "--dels",
        s(&old),
        "--expected-revision",
        &r0,
    ]);
    assert_eq!((a.code, a.status()), (0, "committed"), "{}", a.stderr);
    assert_eq!((b.code, b.status()), (11, "conflict"), "{}", b.stderr);
    assert_eq!(
        values_at(
            &manifest,
            None,
            "SELECT ?v WHERE { <http://ex/a> <http://ex/status> ?v }",
            "v"
        ),
        ["closed"]
    );
}

/// Named graphs keep their boundaries through staging, scoping, and compaction.
#[test]
fn named_graph_boundaries_hold_in_version_2() {
    let f = common::fixture();
    let (manifest, _r0) = init_v2(
        &f,
        "<http://ex/a> <http://ex/p> \"x\" <http://ex/g1> .\n<http://ex/a> <http://ex/p> \"x\" <http://ex/g2> .\n",
    );
    let del = segment(
        &f,
        "del",
        "<http://ex/a> <http://ex/p> \"x\" <http://ex/g1> .\n",
    );
    let add = segment(&f, "add", "_:n <http://ex/p> \"y\" <http://ex/g2> .\n");
    assert_eq!(
        write(&["add", s(&manifest), "--adds", s(&add), "--dels", s(&del)]).code,
        0
    );
    let in_graph = |g: &str| {
        values_at(
            &manifest,
            None,
            &format!(
                "SELECT ?v WHERE {{ GRAPH <http://ex/{g}> {{ ?s <http://ex/p> ?v }} }} ORDER BY ?v"
            ),
            "v",
        )
    };
    assert!(in_graph("g1").is_empty(), "deleted from g1 only");
    assert_eq!(in_graph("g2"), ["x", "y"]);
    assert_eq!(write(&["compact", s(&manifest)]).code, 0);
    assert!(in_graph("g1").is_empty());
    assert_eq!(in_graph("g2"), ["x", "y"]);
}

/// A join across segments gives the same rows before and after compaction.
#[test]
fn cross_segment_join_before_and_after_compaction() {
    let f = common::fixture();
    let (manifest, _r0) = init_v2(&f, "<http://ex/a> <http://ex/knows> <http://ex/b> .\n");
    let d1 = segment(
        &f,
        "d1",
        "<http://ex/b> <http://ex/knows> <http://ex/c> .\n",
    );
    let d2 = segment(&f, "d2", "<http://ex/c> <http://ex/name> \"Carol\" .\n");
    assert_eq!(write(&["add", s(&manifest), "--adds", s(&d1)]).code, 0);
    assert_eq!(write(&["add", s(&manifest), "--adds", s(&d2)]).code, 0);
    let q = "SELECT ?n WHERE { <http://ex/a> <http://ex/knows> ?x . ?x <http://ex/knows> ?y . ?y <http://ex/name> ?n }";
    let before = head_revision(&manifest);
    assert_eq!(values_at(&manifest, None, q, "n"), ["Carol"]);
    let c = write(&["compact", s(&manifest)]);
    assert_eq!(c.code, 0, "{}", c.stderr);
    assert_eq!(status_json(&manifest, false)["entries"], 1);
    assert_eq!(values_at(&manifest, None, q, "n"), ["Carol"]);
    // The compaction keeps its parent and the old revision still answers.
    assert_eq!(status_json(&manifest, false)["parent"], before.as_str());
    assert_eq!(values_at(&manifest, Some(&before), q, "n"), ["Carol"]);
}

/// A reader that has the manifest open does not stop a replacement, and a
/// reader polling the head while writers commit never sees a torn document.
#[test]
fn replacing_the_head_while_another_process_has_it_open() {
    let f = common::fixture();
    let (manifest, _r0) = init_v2(&f, "<http://ex/a> <http://ex/name> \"A\" .\n");
    let held = std::fs::File::open(&manifest).unwrap();

    let stop = std::sync::Arc::new(std::sync::atomic::AtomicBool::new(false));
    let reader = {
        let (stop, manifest) = (stop.clone(), manifest.clone());
        std::thread::spawn(move || {
            let mut reads = 0u32;
            while !stop.load(std::sync::atomic::Ordering::SeqCst) {
                if let Ok(text) = std::fs::read_to_string(&manifest) {
                    rete_core::manifest::Head::parse(&text)
                        .unwrap_or_else(|e| panic!("torn head ({e}): {text:?}"));
                    reads += 1;
                }
            }
            reads
        })
    };
    for i in 0..6 {
        let seg = segment(
            &f,
            &format!("d{i}"),
            &format!("<http://ex/n{i}> <http://ex/name> \"N{i}\" .\n"),
        );
        let w = write(&["add", s(&manifest), "--adds", s(&seg)]);
        assert_eq!(w.code, 0, "{}", w.stderr);
    }
    stop.store(true, std::sync::atomic::Ordering::SeqCst);
    assert!(reader.join().unwrap() > 0);
    drop(held);
    assert_eq!(status_json(&manifest, false)["generation"], 7);
}

/// Wait until `n` writers have announced themselves at the barrier.
fn wait_ready(dir: &std::path::Path, n: usize) {
    for _ in 0..4000 {
        let ready = std::fs::read_dir(dir)
            .map(|d| {
                d.filter(|e| {
                    e.as_ref()
                        .unwrap()
                        .file_name()
                        .to_string_lossy()
                        .starts_with("ready-")
                })
                .count()
            })
            .unwrap_or(0);
        if ready >= n {
            return;
        }
        std::thread::sleep(std::time::Duration::from_millis(5));
    }
    panic!("writers never reached the barrier");
}

fn spawn_writer(env: &[(&str, &str)], args: &[&str]) -> std::process::Child {
    let mut cmd = Proc::new(env!("CARGO_BIN_EXE_rete"));
    cmd.arg("manifest").args(args).arg("--json");
    for (k, v) in env {
        cmd.env(k, v);
    }
    cmd.stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .spawn()
        .unwrap()
}

/// The release gate, for any store: `loc` is the manifest path or `s3://` URL,
/// `env` what the CLI needs to reach it.
///
/// Two independent writer processes start at the same revision and are held
/// at a barrier just before they publish. Both insert-only batches must
/// appear exactly once, a reader pinned to the starting revision must keep
/// its original result, and a retry after a lost response must return the
/// original receipt.
fn release_gate(f: &Fixture, loc: &str, env: &[(&str, &str)]) {
    let base = segment(f, "gbase", "<http://ex/a> <http://ex/name> \"A\" .\n");
    let w = write_with(env, &["init", loc, s(&base), "--manifest-version", "2"]);
    assert_eq!((w.code, w.status()), (0, "committed"), "{}", w.stderr);
    let r0 = w.revision();

    let s1 = segment(
        f,
        "gs1",
        "<http://ex/x1> <http://ex/name> \"one\" .\n_:b0 <http://ex/tag> \"one\" .\n",
    );
    let s2 = segment(
        f,
        "gs2",
        "<http://ex/x2> <http://ex/name> \"two\" .\n_:b0 <http://ex/tag> \"two\" .\n",
    );
    let barrier = f.path("barrier");
    std::fs::create_dir_all(&barrier).unwrap();
    let mut env_b: Vec<(&str, &str)> = env.to_vec();
    env_b.push(("RETE_MANIFEST_BARRIER", barrier.to_str().unwrap()));

    let a = spawn_writer(
        &env_b,
        &[
            "add",
            loc,
            "--adds",
            s(&s1),
            "--expected-revision",
            &r0,
            "--request-id",
            "gate-a",
        ],
    );
    let b = spawn_writer(
        &env_b,
        &[
            "add",
            loc,
            "--adds",
            s(&s2),
            "--expected-revision",
            &r0,
            "--request-id",
            "gate-b",
        ],
    );
    wait_ready(&barrier, 2);

    // Both are staged and about to move the head from r0. A reader pinned to
    // r0 sees the original graph now, and will after.
    let pinned = |loc: &str| {
        let mut cmd = Proc::new(env!("CARGO_BIN_EXE_rete"));
        cmd.args(["manifest", "query", loc, NAMES, "--revision", &r0, "--json"]);
        for (k, v) in env {
            cmd.env(k, v);
        }
        let out = cmd.output().unwrap();
        assert!(
            out.status.success(),
            "{}",
            String::from_utf8_lossy(&out.stderr)
        );
        let v: serde_json::Value = serde_json::from_slice(&out.stdout).unwrap();
        v["results"]["bindings"]
            .as_array()
            .unwrap()
            .iter()
            .map(|b| b["n"]["value"].as_str().unwrap().to_string())
            .collect::<Vec<_>>()
    };
    assert_eq!(pinned(loc), ["A"]);

    std::fs::write(barrier.join("go"), b"").unwrap();
    let (ra, rb) = (
        parse_write(a.wait_with_output().unwrap()),
        parse_write(b.wait_with_output().unwrap()),
    );
    assert_eq!((ra.code, ra.status()), (0, "committed"), "{}", ra.stderr);
    assert_eq!((rb.code, rb.status()), (0, "committed"), "{}", rb.stderr);
    // One of them lost the race and was rebased over the other.
    let rebased =
        ra.json["rebased_over"].as_u64().unwrap() + rb.json["rebased_over"].as_u64().unwrap();
    assert_eq!(
        rebased, 1,
        "exactly one writer rebases: {} / {}",
        ra.json, rb.json
    );
    let gens = [
        ra.json["generation"].as_u64().unwrap(),
        rb.json["generation"].as_u64().unwrap(),
    ];
    assert!(gens == [2, 3] || gens == [3, 2], "{gens:?}");

    let query = |q: &str, var: &str| -> Vec<String> {
        let mut cmd = Proc::new(env!("CARGO_BIN_EXE_rete"));
        cmd.args(["manifest", "query", loc, q, "--json"]);
        for (k, v) in env {
            cmd.env(k, v);
        }
        let out = cmd.output().unwrap();
        assert!(
            out.status.success(),
            "{}",
            String::from_utf8_lossy(&out.stderr)
        );
        let v: serde_json::Value = serde_json::from_slice(&out.stdout).unwrap();
        v["results"]["bindings"]
            .as_array()
            .unwrap()
            .iter()
            .map(|b| b[var]["value"].as_str().unwrap().to_string())
            .collect()
    };
    assert_eq!(
        query(NAMES, "n"),
        ["A", "one", "two"],
        "each batch exactly once"
    );
    let tags = query("SELECT ?s WHERE { ?s <http://ex/tag> ?t }", "s");
    assert_eq!(tags.len(), 2);
    assert_ne!(tags[0], tags[1], "two `_:b0` stayed two nodes");
    assert_eq!(
        pinned(loc),
        ["A"],
        "the pinned reader still sees its original result"
    );

    // A lost response: the writer commits and vanishes before it can report.
    let s3 = segment(f, "gs3", "<http://ex/x3> <http://ex/name> \"three\" .\n");
    let mut env_lost: Vec<(&str, &str)> = env.to_vec();
    env_lost.push(("RETE_MANIFEST_EXIT_AFTER_PUBLISH", "1"));
    let lost = write_with(
        &env_lost,
        &["add", loc, "--adds", s(&s3), "--request-id", "gate-lost"],
    );
    assert_eq!(lost.code, 70);
    assert!(lost.json.is_null(), "the answer was lost");
    let mut cmd = Proc::new(env!("CARGO_BIN_EXE_rete"));
    cmd.args(["manifest", "status", loc, "--json"]);
    for (k, v) in env {
        cmd.env(k, v);
    }
    let st: serde_json::Value = serde_json::from_slice(&cmd.output().unwrap().stdout).unwrap();
    let landed = st["revision"].as_str().unwrap().to_string();
    assert_eq!(st["generation"], 4);
    // Others commit and the log is compacted before the retry arrives.
    let s4 = segment(f, "gs4", "<http://ex/x4> <http://ex/name> \"four\" .\n");
    assert_eq!(write_with(env, &["add", loc, "--adds", s(&s4)]).code, 0);
    assert_eq!(write_with(env, &["compact", loc]).code, 0);
    let retry = write_with(
        env,
        &["add", loc, "--adds", s(&s3), "--request-id", "gate-lost"],
    );
    assert_eq!(
        (retry.code, retry.status()),
        (10, "already_committed"),
        "{}",
        retry.stderr
    );
    assert_eq!(retry.json["revision"], landed.as_str());
    assert_eq!(retry.json["generation"], 4);
    assert_eq!(query(NAMES, "n"), ["A", "four", "one", "three", "two"]);
}

#[test]
fn release_gate_on_local_disk() {
    let f = common::fixture();
    let manifest = f.path("gate.rete-manifest.json");
    release_gate(&f, s(&manifest), &[]);
}

/// The same gate against an S3-compatible store. Not run by default: it needs
/// a bucket and credentials, and it writes under `RETE_S3_TEST_PREFIX`.
///
/// ```text
/// RETE_S3_TEST_ENDPOINT=http://127.0.0.1:19000   # or the R2 S3 endpoint
/// RETE_S3_TEST_BUCKET=retetest
/// RETE_S3_TEST_PREFIX=manifest-tests/<unique>     # an isolated prefix you own
/// RETE_S3_TEST_ACCESS_KEY=...  RETE_S3_TEST_SECRET_KEY=...
/// cargo test -p rete-cli --test manifest_cli -- --ignored s3_
/// ```
///
/// Point it at an isolated prefix of a bucket you can afford to fill with
/// test objects; nothing is deleted afterwards.
#[test]
#[ignore = "needs an S3-compatible endpoint: see RETE_S3_TEST_* in the doc comment"]
fn s3_release_gate() {
    let Some(cfg) = S3Test::from_env() else {
        panic!("set RETE_S3_TEST_ENDPOINT, _BUCKET, _PREFIX, _ACCESS_KEY and _SECRET_KEY");
    };
    let f = common::fixture();
    let loc = cfg.url("gate.rete-manifest.json");
    release_gate(&f, &loc, &cfg.env());
}

/// Version 2 against S3 end to end: init, append, conflicts, compaction.
#[test]
#[ignore = "needs an S3-compatible endpoint: see RETE_S3_TEST_* in the s3_release_gate doc comment"]
fn s3_conditional_publication() {
    let cfg = S3Test::from_env().expect("RETE_S3_TEST_* variables");
    let env = cfg.env();
    let f = common::fixture();
    let loc = cfg.url("cond.rete-manifest.json");
    let base = segment(&f, "base", "<http://ex/a> <http://ex/status> \"open\" .\n");
    let w = write_with(&env, &["init", &loc, s(&base)]);
    assert_eq!((w.code, w.status()), (0, "committed"), "{}", w.stderr);
    let r0 = w.revision();
    // A second init must not replace the head (If-None-Match: *).
    let again = write_with(&env, &["init", &loc, s(&base)]);
    assert_eq!((again.code, again.status()), (11, "conflict"));

    let old = segment(&f, "old", "<http://ex/a> <http://ex/status> \"open\" .\n");
    let a = segment(&f, "a", "<http://ex/a> <http://ex/status> \"closed\" .\n");
    let b = segment(&f, "b", "<http://ex/a> <http://ex/status> \"blocked\" .\n");
    let wa = write_with(
        &env,
        &[
            "add",
            &loc,
            "--adds",
            s(&a),
            "--dels",
            s(&old),
            "--expected-revision",
            &r0,
        ],
    );
    let wb = write_with(
        &env,
        &[
            "add",
            &loc,
            "--adds",
            s(&b),
            "--dels",
            s(&old),
            "--expected-revision",
            &r0,
        ],
    );
    assert_eq!((wa.code, wb.code), (0, 11), "{} / {}", wa.stderr, wb.stderr);
    assert_eq!(write_with(&env, &["compact", &loc]).code, 0);
    let st = write_with(&env, &["status", &loc]);
    assert_eq!(st.json["entries"], 1);
}

struct S3Test {
    endpoint: String,
    bucket: String,
    prefix: String,
    access: String,
    secret: String,
}

impl S3Test {
    fn from_env() -> Option<S3Test> {
        let g = |k: &str| {
            std::env::var(format!("RETE_S3_TEST_{k}"))
                .ok()
                .filter(|v| !v.is_empty())
        };
        Some(S3Test {
            endpoint: g("ENDPOINT")?,
            bucket: g("BUCKET")?,
            prefix: g("PREFIX")?,
            access: g("ACCESS_KEY")?,
            secret: g("SECRET_KEY")?,
        })
    }
    /// A unique manifest name per run, so a rerun never meets old objects.
    fn url(&self, name: &str) -> String {
        let run = std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .unwrap()
            .as_nanos();
        let name = format!("{run:x}-{name}");
        format!(
            "s3://{}/{}/{name}",
            self.bucket,
            self.prefix.trim_matches('/')
        )
    }
    fn env(&self) -> Vec<(&str, &str)> {
        vec![
            ("RETE_S3_ENDPOINT", &self.endpoint),
            ("AWS_ACCESS_KEY_ID", &self.access),
            ("AWS_SECRET_ACCESS_KEY", &self.secret),
        ]
    }
}

/// A compaction is pinned to the revision it started from. If the head moves
/// while it builds, the proposal is dropped and it starts again on the new
/// revision; what it staged for the first try stays behind, unreferenced.
#[test]
fn compaction_starts_over_when_the_head_moves_during_the_build() {
    let f = common::fixture();
    let (manifest, _r0) = init_v2(&f, "<http://ex/a> <http://ex/name> \"A\" .\n");
    let d1 = segment(&f, "d1", "<http://ex/b> <http://ex/name> \"B\" .\n");
    assert_eq!(write(&["add", s(&manifest), "--adds", s(&d1)]).code, 0);
    let input = head_revision(&manifest);

    let barrier = f.path("barrier");
    std::fs::create_dir_all(&barrier).unwrap();
    let compacting = spawn_writer(
        &[("RETE_MANIFEST_BARRIER", barrier.to_str().unwrap())],
        &["compact", s(&manifest), "--no-pyramid"],
    );
    wait_ready(&barrier, 1);
    // The compaction has built and staged its proposal on `input`. Now the head moves.
    let d2 = segment(&f, "d2", "<http://ex/c> <http://ex/name> \"C\" .\n");
    let moved = write(&["add", s(&manifest), "--adds", s(&d2)]);
    assert_eq!(moved.code, 0, "{}", moved.stderr);
    std::fs::write(barrier.join("go"), b"").unwrap();
    let c = parse_write(compacting.wait_with_output().unwrap());
    assert_eq!((c.code, c.status()), (0, "committed"), "{}", c.stderr);
    assert_eq!(c.json["attempts"], 2, "the first proposal was dropped");

    let st = status_json(&manifest, true);
    assert_eq!(st["entries"], 1);
    assert_eq!(
        st["parent"], moved.json["revision"],
        "pinned to the revision it actually folded"
    );
    assert_ne!(st["parent"], input.as_str());
    assert_eq!(values_at(&manifest, None, NAMES, "n"), ["A", "B", "C"]);
    // Two compacted segments exist on disk; only one is referenced.
    let compacted = std::fs::read_dir(f.path("g.rete-manifest.d/seg"))
        .unwrap()
        .count();
    assert_eq!(compacted, 5, "base, d1, d2, and two compactions");
}
