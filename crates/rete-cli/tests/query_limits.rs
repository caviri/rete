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

/// The same graph in each generation a remote file can be in: many tiles and
/// dictionary chunks, so a query has to read after the open.
fn generations() -> Vec<(&'static str, Vec<u8>)> {
    use rete_core::ingest::{assemble_dataset_with_opts, RawQuad};
    use rete_core::term_order::{with_builder_order, TermOrder};
    use rete_core::v06::write::{convert_image, WriteOpts};
    use rete_core::v06::VERSION_06;

    let node = |n: u32| format!("<http://ex/n/{:08x}/{n:05}>", n.wrapping_mul(0x9E37_79B9));
    let quads = || -> Vec<RawQuad> {
        let mut q = Vec::new();
        for i in 0..30_000u32 {
            for o in [(i * 7 + 1) % 30_000, (i * 13 + 5) % 30_000] {
                q.push((node(i), "<http://ex/knows>".into(), node(o), None));
            }
            q.push((
                node(i),
                "<http://ex/name>".into(),
                format!("\"p{i}\""),
                None,
            ));
        }
        q
    };
    let five = |order| {
        with_builder_order(order, || {
            assemble_dataset_with_opts(quads(), false, false, None, |_, _| Vec::new()).0
        })
    };
    let six = WriteOpts {
        version: VERSION_06,
        ..WriteOpts::default()
    };
    vec![
        ("0x05", five(TermOrder::Sparql)),
        (
            "0x06",
            convert_image(&five(TermOrder::Bytewise), six).unwrap(),
        ),
        (
            "current",
            convert_image(&five(TermOrder::Sparql), WriteOpts::default()).unwrap(),
        ),
    ]
}

#[test]
fn a_fetch_limit_stops_a_remote_file_of_every_generation() {
    let mut missed = Vec::new();
    for (generation, image) in generations() {
        let url = common::serve(image, common::RangeMode::Honor);
        for (what, query) in [
            ("a scan", "SELECT ?s ?o WHERE { ?s <http://ex/knows> ?o }"),
            (
                "a join",
                "SELECT ?s ?n WHERE { ?s <http://ex/knows> ?o . ?o <http://ex/name> ?n }",
            ),
        ] {
            let out = common::rete()
                .arg("sparql-url")
                .arg(&url)
                .arg(query)
                .args(["--max-fetch-mb", "0"])
                .output()
                .unwrap();
            let stderr = String::from_utf8_lossy(&out.stderr);
            if out.status.code() != Some(1) || !stderr.contains("query budget exceeded: bytes") {
                missed.push(format!(
                    "{generation} / {what}: exit {:?}, {} bytes out, stderr: {}",
                    out.status.code(),
                    out.stdout.len(),
                    stderr.lines().last().unwrap_or("")
                ));
            }
        }
    }
    assert!(missed.is_empty(), "not stopped:\n{}", missed.join("\n"));
}
