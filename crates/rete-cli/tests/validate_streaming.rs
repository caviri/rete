//! `rete validate` reads its input once and holds nothing that grows with it.
//!
//! What these pin: the report is the one `validate` always printed (text, the
//! IRI warning, the errors and their hints), the named graphs are counted
//! exactly whether the count fits the memory budget or spills to disk, and a
//! modest input stays inside a small peak RSS, which the old
//! collect-every-quad implementation did not (about 220 bytes per statement).

mod common;

use common::{fixture, rete};

const NQ: &str = concat!(
    "<http://example.org/a> <http://example.org/p> <http://example.org/b> <http://example.org/g1> .\n",
    "<http://example.org/a> <http://example.org/p> <http://example.org/c> <http://example.org/g1> .\n",
    "<http://example.org/a> <http://example.org/p> <http://example.org/d> <http://example.org/g2> .\n",
    "<http://example.org/a> <http://example.org/p> <http://example.org/e> .\n",
    "_:x <http://example.org/p> \"v\" _:g3 .\n",
);

fn run(args: &[&str]) -> (bool, String, String) {
    let out = rete().arg("validate").args(args).output().unwrap();
    (
        out.status.success(),
        String::from_utf8_lossy(&out.stdout).into_owned(),
        String::from_utf8_lossy(&out.stderr).into_owned(),
    )
}

#[test]
fn report_is_unchanged() {
    let f = fixture();
    let nq = f.write("g.nq", NQ);
    let (ok, out, err) = run(&[nq.to_str().unwrap()]);
    assert!(ok, "{err}");
    assert_eq!(
        out,
        "valid: 5 statement(s) — 1 in the default graph, 3 named graph(s)\n"
    );
    assert_eq!(err, "");

    let nt = f.write(
        "i.nt",
        "<http://example.org/bad id> <http://example.org/p> <http://example.org/b> .\n\
         <http://example.org/a> <http://example.org/p> <http://example.org/b> .\n",
    );
    let (ok, out, err) = run(&[nt.to_str().unwrap()]);
    assert!(ok);
    assert_eq!(
        out,
        "valid: 2 statement(s) — 2 in the default graph, 0 named graph(s)\n"
    );
    assert!(
        err.starts_with("warning: 1 statement(s) carry an invalid IRI (1 IRI occurrence(s))."),
        "{err}"
    );
}

#[test]
fn errors_still_name_the_line_and_carry_their_hints() {
    let f = fixture();
    let bad = f.write(
        "bad.nt",
        "<http://example.org/a> <http://example.org/p> <http://example.org/b> .\n\
         <http://example.org/a> <http://example.org/p> .\n",
    );
    let (ok, _, err) = run(&[bad.to_str().unwrap()]);
    assert!(!ok);
    assert!(err.contains("line 2: bad object"), "{err}");

    let ttl = f.write(
        "tt.ttl",
        "@prefix ex: <http://example.org/> .\n\
         ex:s ex:says <<( ex:a ex:p ex:b )>> .\n\
         ex:c ex:p\n\
         oops oops\n",
    );
    let (ok, _, err) = run(&[ttl.to_str().unwrap(), "--quoted-triple-syntax", "rdf-star"]);
    assert!(!ok);
    assert!(err.contains("Parser error at line"), "{err}");
    assert!(err.contains("hint: this input contains `<<(`"), "{err}");
    // Without the opt-out the same file is RDF 1.2 and carries no such hint.
    let (ok, _, err) = run(&[ttl.to_str().unwrap()]);
    assert!(!ok);
    assert!(!err.contains("hint: this input contains"), "{err}");

    let owl = f.write(
        "o.owl",
        "<?xml version=\"1.0\"?>\n<Ontology xmlns=\"http://www.w3.org/2002/07/owl#\" \
         ontologyIRI=\"http://example.org/o\">\n  <Declaration><Class IRI=\"#A\"/></Declaration>\n\
         </Ontology>\n",
    );
    let (ok, _, err) = run(&[owl.to_str().unwrap(), "--format", "rdfxml"]);
    assert!(!ok);
    assert!(err.contains("hint: this looks like OWL/XML"), "{err}");
}

#[test]
fn rdf12_reifier_warning_and_counts_follow_the_surface() {
    let f = fixture();
    let ttl = f.write(
        "r.ttl",
        "@prefix ex: <http://example.org/> .\n<< ex:a ex:p ex:b >> ex:conf \"0.9\" .\n",
    );
    let (ok, out, err) = run(&[ttl.to_str().unwrap()]);
    assert!(ok);
    assert!(out.starts_with("valid: 2 statement(s)"), "{out}");
    assert!(err.contains("read as an RDF 1.2 reifier"), "{err}");
    let (ok, out, err) = run(&[ttl.to_str().unwrap(), "--quoted-triple-syntax", "rdf-star"]);
    assert!(ok);
    assert!(out.starts_with("valid: 1 statement(s)"), "{out}");
    assert_eq!(err, "");
}

#[test]
fn many_named_graphs_are_counted_exactly_past_the_budget() {
    let f = fixture();
    let mut nq = String::new();
    for i in 0..30_000u32 {
        // Each graph twice, so a duplicate must not count.
        for _ in 0..2 {
            nq.push_str(&format!(
                "<http://example.org/s> <http://example.org/p> \"{i}\" <http://example.org/graph/{i}> .\n"
            ));
        }
    }
    let path = f.write("many.nq", nq);
    let spill = f.path("spill");
    std::fs::create_dir(&spill).unwrap();
    // A budget of 0 gives the counter its smallest set, so 30,000 names spill.
    let (ok, out, err) = run(&[
        path.to_str().unwrap(),
        "--memory-budget-mb",
        "0",
        "--tmp-dir",
        spill.to_str().unwrap(),
    ]);
    assert!(ok, "{err}");
    assert_eq!(
        out,
        "valid: 60000 statement(s) — 0 in the default graph, 30000 named graph(s)\n"
    );
    // Same answer without the spill, and the spill directory is left empty.
    let (ok, out2, _) = run(&[path.to_str().unwrap()]);
    assert!(ok);
    assert_eq!(out, out2);
    assert_eq!(std::fs::read_dir(&spill).unwrap().count(), 0);
}

#[test]
fn peak_memory_does_not_grow_with_the_input() {
    let f = fixture();
    // 600,000 statements, about 60 MB of N-Triples. Collecting them as Strings
    // took roughly 130 MB; streaming takes a few.
    let mut nt = String::new();
    for i in 0..120_000u32 {
        for p in 0..5 {
            nt.push_str(&format!(
                "<http://example.org/resource/{i}> <http://example.org/p{p}> \"value number {i} of some length\"@en .\n"
            ));
        }
    }
    let path = f.write("big.nt", nt);
    let out = rete()
        .args(["validate", path.to_str().unwrap(), "--progress", "json"])
        .output()
        .unwrap();
    assert!(out.status.success());
    let stdout = String::from_utf8_lossy(&out.stdout);
    assert!(stdout.starts_with("valid: 600000 statement(s)"), "{stdout}");
    let done = String::from_utf8_lossy(&out.stderr)
        .lines()
        .filter_map(|l| serde_json::from_str::<serde_json::Value>(l).ok())
        .find(|v| v["event"] == "done")
        .expect("a done event");
    assert_eq!(done["statements"], 600_000);
    // Not every platform reports a peak: only judge one that does.
    if let Some(peak) = done["peak_rss_bytes"].as_u64() {
        assert!(
            peak < 48 << 20,
            "validate held {} MiB for 600k statements",
            peak >> 20
        );
    }
}
