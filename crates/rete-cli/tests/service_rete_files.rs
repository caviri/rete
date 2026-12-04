//! `SERVICE <x>` over `.rete` files through the CLI: a file behind a local
//! range server, a local file by mapping and by `file:` IRI (and refused
//! without the flag), and a SPARQL endpoint on the same host that must not be
//! taken for a file.

mod common;

use std::io::{Read as _, Write as _};
use std::net::TcpListener;
use std::sync::{Arc, Mutex};

use predicates::prelude::*;

const A_NQ: &str = concat!(
    "<http://ex/person/1> <http://ex/name> \"Ann\" .\n",
    "<http://ex/person/2> <http://ex/name> \"Bob\" .\n",
    "<http://ex/person/3> <http://ex/name> \"Cy\" .\n",
);
const B_NQ: &str = concat!(
    "<http://ex/zzz> <http://ex/filler> \"f\" .\n",
    "<http://ex/person/1> <http://ex/wrote> <http://ex/work/a> .\n",
    "<http://ex/person/3> <http://ex/wrote> <http://ex/work/c> .\n",
    "<http://ex/person/7> <http://ex/wrote> <http://ex/work/d> .\n",
);

struct Host {
    base: String,
    log: Arc<Mutex<Vec<String>>>,
}

/// One host: `/b.rete` is a range-capable file, `/sparql` a SPARQL endpoint
/// (POST answers a fixed result, anything else is 405).
fn host(file: Vec<u8>) -> Host {
    let listener = TcpListener::bind("127.0.0.1:0").unwrap();
    let base = format!("http://{}", listener.local_addr().unwrap());
    let log = Arc::new(Mutex::new(Vec::new()));
    let seen = log.clone();
    std::thread::spawn(move || {
        for stream in listener.incoming() {
            let Ok(mut stream) = stream else { continue };
            let (file, seen) = (file.clone(), seen.clone());
            std::thread::spawn(move || {
                let mut req = Vec::new();
                let mut byte = [0u8; 1];
                while !req.ends_with(b"\r\n\r\n") {
                    if stream.read(&mut byte).unwrap_or(0) == 0 {
                        return;
                    }
                    req.push(byte[0]);
                }
                let text = String::from_utf8_lossy(&req).to_string();
                let first = text.lines().next().unwrap_or("").to_string();
                seen.lock().unwrap().push(first.clone());
                let (method, path) = {
                    let mut it = first.split_whitespace();
                    (
                        it.next().unwrap_or("").to_string(),
                        it.next().unwrap_or("").to_string(),
                    )
                };
                if path.starts_with("/sparql") {
                    if method == "POST" {
                        let len = text
                            .lines()
                            .find_map(|l| {
                                l.to_ascii_lowercase()
                                    .strip_prefix("content-length:")
                                    .map(|v| v.trim().parse::<usize>().unwrap_or(0))
                            })
                            .unwrap_or(0);
                        let mut body = vec![0u8; len];
                        let _ = stream.read_exact(&mut body);
                        let json = r#"{"head":{"vars":["w"]},"results":{"bindings":[{"w":{"type":"uri","value":"http://ex/work/endpoint"}}]}}"#;
                        let _ = stream.write_all(
                            format!(
                                "HTTP/1.1 200 OK\r\nContent-Type: application/sparql-results+json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{json}",
                                json.len()
                            )
                            .as_bytes(),
                        );
                    } else {
                        let _ = stream.write_all(
                            b"HTTP/1.1 405 Method Not Allowed\r\nContent-Length: 0\r\nConnection: close\r\n\r\n",
                        );
                    }
                    return;
                }
                if path != "/b.rete" {
                    let _ = stream.write_all(
                        b"HTTP/1.1 404 Not Found\r\nContent-Length: 0\r\nConnection: close\r\n\r\n",
                    );
                    return;
                }
                let total = file.len();
                if method == "HEAD" {
                    let _ = stream.write_all(
                        format!("HTTP/1.1 200 OK\r\nContent-Length: {total}\r\nAccept-Ranges: bytes\r\nConnection: close\r\n\r\n")
                            .as_bytes(),
                    );
                    return;
                }
                let range = text.lines().find_map(|l| {
                    l.to_ascii_lowercase()
                        .strip_prefix("range: bytes=")
                        .map(|v| v.trim().to_string())
                });
                if let Some(r) = range {
                    let (a, b) = r.split_once('-').unwrap();
                    let a: usize = a.parse().unwrap();
                    let b: usize = b.parse::<usize>().unwrap().min(total - 1);
                    let body = &file[a..=b];
                    let _ = stream.write_all(
                        format!("HTTP/1.1 206 Partial Content\r\nContent-Range: bytes {a}-{b}/{total}\r\nContent-Length: {}\r\nConnection: close\r\n\r\n", body.len())
                            .as_bytes(),
                    );
                    let _ = stream.write_all(body);
                } else {
                    let _ = stream.write_all(
                        format!("HTTP/1.1 200 OK\r\nContent-Length: {total}\r\nConnection: close\r\n\r\n")
                            .as_bytes(),
                    );
                    let _ = stream.write_all(&file);
                }
            });
        }
    });
    Host { base, log }
}

struct Files {
    fixture: common::Fixture,
    a: std::path::PathBuf,
    b: std::path::PathBuf,
}

fn files() -> Files {
    let fixture = common::fixture();
    let a_nq = fixture.write("a.nq", A_NQ);
    let b_nq = fixture.write("b.nq", B_NQ);
    let (a, b) = (fixture.path("a.rete"), fixture.path("b.rete"));
    common::build(&a_nq, &a, &["--no-pyramid"]);
    common::build(&b_nq, &b, &["--no-pyramid"]);
    Files { fixture, a, b }
}

fn rows(v: &serde_json::Value) -> Vec<String> {
    let mut out: Vec<String> = v["results"]["bindings"]
        .as_array()
        .unwrap()
        .iter()
        .map(|b| {
            let mut cells: Vec<String> = b
                .as_object()
                .unwrap()
                .iter()
                .map(|(k, t)| format!("{k}={}", t["value"].as_str().unwrap()))
                .collect();
            cells.sort();
            cells.join(" ")
        })
        .collect();
    out.sort();
    out
}

fn join_query(iri: &str) -> String {
    format!("SELECT ?n ?w WHERE {{ ?p <http://ex/name> ?n . SERVICE <{iri}> {{ ?p <http://ex/wrote> ?w }} }}")
}

const EXPECTED: [&str; 2] = ["n=Ann w=http://ex/work/a", "n=Cy w=http://ex/work/c"];

#[test]
fn sparql_joins_a_file_over_http_ranges() {
    let f = files();
    let h = host(std::fs::read(&f.b).unwrap());
    let q = join_query(&format!("{}/b.rete", h.base));
    let out = common::json(common::rete().arg("sparql").arg(&f.a).arg(&q).arg("--json"));
    assert_eq!(rows(&out), EXPECTED);
    let log = h.log.lock().unwrap().clone();
    assert!(
        log.iter().all(|l| !l.starts_with("POST")),
        "a file must not receive the SPARQL protocol: {log:?}"
    );
    eprintln!("requests for the file: {}", log.len());
    assert!(log.len() <= 6, "{log:?}");
}

#[test]
fn sparql_url_joins_a_file_over_http_ranges() {
    let f = files();
    let ha = host(std::fs::read(&f.a).unwrap());
    let hb = host(std::fs::read(&f.b).unwrap());
    let q = join_query(&format!("{}/b.rete", hb.base));
    let out = common::json(
        common::rete()
            .arg("sparql-url")
            .arg(format!("{}/b.rete", ha.base))
            .arg(&q)
            .arg("--json"),
    );
    assert_eq!(rows(&out), EXPECTED);
}

#[test]
fn a_local_file_needs_a_name_for_it_or_the_flag() {
    let f = files();
    // By mapping: the IRI is only a name.
    let q = join_query("urn:works");
    let out = common::json(
        common::rete()
            .arg("sparql")
            .arg(&f.a)
            .arg(&q)
            .arg("--service-file")
            .arg(format!("urn:works={}", f.b.display()))
            .arg("--json"),
    );
    assert_eq!(rows(&out), EXPECTED);

    // A `file:` IRI is refused unless allowed.
    let iri = format!("file://{}", f.b.display());
    let q = join_query(&iri);
    common::rete()
        .arg("sparql")
        .arg(&f.a)
        .arg(&q)
        .assert()
        .failure()
        .stderr(predicate::str::contains("--allow-local-service"));
    let out = common::json(
        common::rete()
            .arg("sparql")
            .arg(&f.a)
            .arg(&q)
            .arg("--allow-local-service")
            .arg("--json"),
    );
    assert_eq!(rows(&out), EXPECTED);
    // SILENT turns the refusal into the empty solution: every outer row.
    let silent = q.replace("SERVICE <", "SERVICE SILENT <");
    let out = common::json(
        common::rete()
            .arg("sparql")
            .arg(&f.a)
            .arg(&silent)
            .arg("--json"),
    );
    assert_eq!(rows(&out).len(), 3);
    drop(f.fixture);
}

#[test]
fn a_bad_mapping_is_a_usage_error() {
    let f = files();
    common::rete()
        .arg("sparql")
        .arg(&f.a)
        .arg("SELECT * WHERE { ?s ?p ?o }")
        .args(["--service-file", "no-equals-sign"])
        .assert()
        .failure()
        .stderr(predicate::str::contains("IRI=PATH"));
}

#[test]
fn an_endpoint_on_the_same_host_is_still_an_endpoint() {
    let f = files();
    let h = host(std::fs::read(&f.b).unwrap());
    let q = format!(
        "SELECT ?w WHERE {{ SERVICE <{}/sparql> {{ ?p <http://ex/wrote> ?w }} }}",
        h.base
    );
    let out = common::json(common::rete().arg("sparql").arg(&f.a).arg(&q).arg("--json"));
    assert_eq!(rows(&out), ["w=http://ex/work/endpoint"]);
    let log = h.log.lock().unwrap().clone();
    let posts = log.iter().filter(|l| l.starts_with("POST")).count();
    let probes = log.len() - posts;
    eprintln!("endpoint: {posts} POST, {probes} probe request(s): {log:?}");
    assert_eq!(posts, 1);
    // The reader's own length probe (HEAD, then a GET when HEAD is refused),
    // once per process.
    assert!(probes <= 3, "{log:?}");
}

#[test]
fn a_named_rete_that_is_not_one_is_an_error_not_a_post() {
    let f = files();
    let h = host(std::fs::read(&f.a.with_extension("nq")).unwrap_or_default());
    // `/b.rete` here holds N-Quads text, not a graph.
    let q = format!(
        "SELECT ?w WHERE {{ SERVICE <{}/b.rete> {{ ?p <http://ex/wrote> ?w }} }}",
        h.base
    );
    common::rete()
        .arg("sparql")
        .arg(&f.a)
        .arg(&q)
        .assert()
        .failure()
        .stderr(predicate::str::contains("b.rete"));
    assert!(h
        .log
        .lock()
        .unwrap()
        .iter()
        .all(|l| !l.starts_with("POST")));
}
