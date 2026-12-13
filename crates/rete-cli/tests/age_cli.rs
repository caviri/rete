//! Whole-file encryption through the CLI: keys, encrypt, decrypt, a build that
//! encrypts, and the same queries on a plain file and on its `.age` form,
//! local and over HTTP (the requests are counted at the server).

mod common;

use std::io::{Read, Write};
use std::net::TcpListener;
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex};

use common::rete;

const PASS_VAR: &str = "RETE_TEST_AGE_PASSPHRASE";

/// `n` statements with text, enough for a file of several 64 KiB chunks.
fn wordy_source(n: usize) -> String {
    (0..n)
        .map(|i| {
            format!(
                "<http://example.test/s{i}> <http://example.test/p{}> \"value {i} {}\" .\n\
                 <http://example.test/s{i}> <http://example.test/next> <http://example.test/s{}> .\n",
                i % 7,
                "lorem ipsum dolor sit amet ".repeat(2) + &i.to_string(),
                (i * 13 + 5) % n
            )
        })
        .collect()
}

struct Keys {
    identity: PathBuf,
    recipient: String,
}

fn keygen(dir: &Path, name: &str) -> Keys {
    let out = rete().args(["keygen", "--age"]).output().unwrap();
    assert!(out.status.success());
    let text = String::from_utf8(out.stdout).unwrap();
    let recipient = text
        .lines()
        .find_map(|l| l.strip_prefix("# public key: "))
        .unwrap()
        .to_string();
    let identity = dir.join(name);
    std::fs::write(&identity, &text).unwrap();
    Keys {
        identity,
        recipient,
    }
}

fn stdout(cmd: &mut assert_cmd::Command) -> Vec<u8> {
    let out = cmd.output().unwrap();
    assert!(
        out.status.success(),
        "{}",
        String::from_utf8_lossy(&out.stderr)
    );
    out.stdout
}

fn stderr_of_failure(cmd: &mut assert_cmd::Command) -> String {
    let out = cmd.output().unwrap();
    assert!(!out.status.success(), "should have failed");
    String::from_utf8_lossy(&out.stderr).into_owned()
}

#[derive(Default)]
struct Seen {
    requests: usize,
    bytes: usize,
}

/// A range host over `data` that counts what it serves. One thread per
/// connection, `Connection: close`.
fn serve_counting(data: Vec<u8>, name: &str) -> (String, Arc<Mutex<Seen>>) {
    let listener = TcpListener::bind("127.0.0.1:0").unwrap();
    let url = format!("http://{}/{name}", listener.local_addr().unwrap());
    let seen = Arc::new(Mutex::new(Seen::default()));
    let log = seen.clone();
    let data = Arc::new(data);
    std::thread::spawn(move || {
        for stream in listener.incoming() {
            let Ok(mut stream) = stream else { continue };
            let (log, data) = (log.clone(), data.clone());
            std::thread::spawn(move || {
                let mut request = Vec::new();
                let mut byte = [0u8; 1];
                while !request.ends_with(b"\r\n\r\n") {
                    if stream.read(&mut byte).unwrap_or(0) == 0 {
                        return;
                    }
                    request.push(byte[0]);
                }
                let text = String::from_utf8_lossy(&request).to_string();
                let total = data.len();
                if text.starts_with("HEAD") {
                    let h = format!(
                        "HTTP/1.1 200 OK\r\nContent-Length: {total}\r\nAccept-Ranges: bytes\r\nConnection: close\r\n\r\n"
                    );
                    let _ = stream.write_all(h.as_bytes());
                    return;
                }
                let range = text.lines().find_map(|l| {
                    l.to_ascii_lowercase()
                        .strip_prefix("range: bytes=")
                        .map(|v| v.trim().to_string())
                });
                let Some(range) = range else {
                    let h = format!(
                        "HTTP/1.1 200 OK\r\nContent-Length: {total}\r\nConnection: close\r\n\r\n"
                    );
                    let _ = stream.write_all(h.as_bytes());
                    let _ = stream.write_all(&data);
                    return;
                };
                let (start, end) = range.split_once('-').unwrap();
                let start: usize = start.parse().unwrap();
                let end: usize = end.parse::<usize>().unwrap().min(total - 1);
                let body = &data[start..=end];
                {
                    let mut s = log.lock().unwrap();
                    s.requests += 1;
                    s.bytes += body.len();
                }
                let h = format!(
                    "HTTP/1.1 206 Partial Content\r\nContent-Range: bytes {start}-{end}/{total}\r\nContent-Length: {}\r\nConnection: close\r\n\r\n",
                    body.len()
                );
                let _ = stream.write_all(h.as_bytes());
                let _ = stream.write_all(body);
            });
        }
    });
    (url, seen)
}

const QUERIES: &[&str] = &[
    "SELECT (COUNT(*) AS ?n) WHERE { ?s ?p ?o }",
    "SELECT ?o WHERE { <http://example.test/s17> <http://example.test/p3> ?o }",
    "SELECT ?s WHERE { ?s <http://example.test/p2> ?o . FILTER(CONTAINS(?o, \"value 1234 \")) } ORDER BY ?s",
    "SELECT ?a ?b WHERE { <http://example.test/s5> <http://example.test/next> ?a . ?a <http://example.test/next> ?b }",
    "ASK { <http://example.test/s9> ?p ?o }",
];

#[test]
fn keygen_prints_age_keygens_format() {
    let out = rete().args(["keygen", "--age"]).output().unwrap();
    assert!(out.status.success());
    let text = String::from_utf8(out.stdout).unwrap();
    let lines: Vec<&str> = text.lines().collect();
    assert_eq!(lines.len(), 3, "{text}");
    assert!(lines[0].starts_with("# created: 20") && lines[0].ends_with('Z'));
    let public = lines[1].strip_prefix("# public key: age1").unwrap();
    assert_eq!(public.len(), 58);
    assert!(lines[2].starts_with("AGE-SECRET-KEY-1"));
    assert_eq!(
        rete_core::age::recipient_of_secret(lines[2]).unwrap(),
        format!("age1{public}")
    );
    // Two runs differ.
    let again = rete().args(["keygen", "--age"]).output().unwrap().stdout;
    assert_ne!(again, text.as_bytes());
    // Both kinds at once is a usage error.
    assert!(!rete()
        .args(["keygen", "--age", "--seal"])
        .output()
        .unwrap()
        .status
        .success());
}

#[test]
fn encrypt_decrypt_and_queries_equal_plain_local() {
    let dir = tempfile::tempdir().unwrap();
    let d = dir.path();
    let src = d.join("data.nt");
    std::fs::write(&src, wordy_source(12_000)).unwrap();
    let plain = d.join("data.rete");
    common::build(&src, &plain, &["--no-pyramid"]);
    let plain_bytes = std::fs::read(&plain).unwrap();
    assert!(
        plain_bytes.len() > 4 * 65_536,
        "{} bytes",
        plain_bytes.len()
    );

    let keys = keygen(d, "id.txt");
    let enc = d.join("data.rete.age");
    rete()
        .arg("encrypt")
        .arg(&plain)
        .args(["-r", &keys.recipient, "-o"])
        .arg(&enc)
        .assert()
        .success();
    let enc_bytes = std::fs::read(&enc).unwrap();
    assert!(enc_bytes.starts_with(b"age-encryption.org/v1\n"));
    // ciphertext = plaintext + 16 per 64 KiB chunk + the header.
    assert!(enc_bytes.len() < plain_bytes.len() + plain_bytes.len() / 4000 + 400);

    // Decrypting gives the .rete back, byte for byte.
    let back = d.join("back.rete");
    rete()
        .arg("decrypt")
        .arg(&enc)
        .arg("--identity")
        .arg(&keys.identity)
        .arg("-o")
        .arg(&back)
        .assert()
        .success();
    assert_eq!(std::fs::read(&back).unwrap(), plain_bytes);

    // The same queries, byte-identical output, on the plain file and the age one.
    for q in QUERIES {
        let a = stdout(rete().arg("sparql").arg(&plain).arg(q).arg("--json"));
        let b = stdout(
            rete()
                .arg("sparql")
                .arg(&enc)
                .arg(q)
                .arg("--json")
                .arg("--identity")
                .arg(&keys.identity),
        );
        assert_eq!(
            String::from_utf8_lossy(&a),
            String::from_utf8_lossy(&b),
            "{q}"
        );
        assert!(!a.is_empty());
    }
    // The same with the lazy open (a file this small is read whole otherwise).
    for q in QUERIES {
        let a = stdout(rete().arg("sparql").arg(&plain).arg(q).arg("--json"));
        let b = stdout(
            rete()
                .env("RETE_LOCAL_LAZY_ABOVE_MB", "0")
                .arg("sparql")
                .arg(&enc)
                .arg(q)
                .arg("--json")
                .arg("--identity")
                .arg(&keys.identity),
        );
        assert_eq!(a, b, "lazy: {q}");
    }
    // The flag also works before the subcommand's own arguments, and on other commands.
    let a = stdout(rete().arg("stats").arg(&plain));
    let b = stdout(
        rete()
            .arg("stats")
            .arg(&enc)
            .arg("--identity")
            .arg(&keys.identity),
    );
    // (The first line names the file and its size on disk, which differ.)
    let body = |v: &[u8]| {
        String::from_utf8_lossy(v)
            .split_once('\n')
            .unwrap()
            .1
            .to_string()
    };
    assert_eq!(body(&a), body(&b));

    // Refusals say why.
    let e = stderr_of_failure(rete().arg("sparql").arg(&enc).arg(QUERIES[0]));
    assert!(
        e.contains("age-encrypted") && e.contains("--identity"),
        "{e}"
    );
    let other = keygen(d, "other.txt");
    let e = stderr_of_failure(
        rete()
            .arg("sparql")
            .arg(&enc)
            .arg(QUERIES[0])
            .arg("--identity")
            .arg(&other.identity),
    );
    assert!(e.contains("no identity or passphrase"), "{e}");
    // A truncated file fails at open, by name.
    let cut = d.join("cut.rete.age");
    std::fs::write(&cut, &enc_bytes[..enc_bytes.len() - 20]).unwrap();
    let e = stderr_of_failure(
        rete()
            .arg("sparql")
            .arg(&cut)
            .arg(QUERIES[0])
            .arg("--identity")
            .arg(&keys.identity),
    );
    assert!(e.contains("age payload chunk"), "{e}");
    // Armored is refused with the reason.
    let arm = d.join("arm.age");
    std::fs::write(
        &arm,
        "-----BEGIN AGE ENCRYPTED FILE-----\nAAAA\n-----END AGE ENCRYPTED FILE-----\n",
    )
    .unwrap();
    let e = stderr_of_failure(rete().arg("sparql").arg(&arm).arg(QUERIES[0]));
    assert!(e.contains("armored"), "{e}");
    // A command that edits in place refuses an age file, and leaves it as it was.
    let e = stderr_of_failure(
        rete()
            .arg("recard")
            .arg(&enc)
            .arg("--in-place")
            .arg("--identity")
            .arg(&keys.identity),
    );
    assert!(
        e.contains("age-encrypted") && e.contains("rete decrypt"),
        "{e}"
    );
    assert_eq!(std::fs::read(&enc).unwrap(), enc_bytes);
    // A plain file is not "decrypted".
    let e = stderr_of_failure(rete().arg("decrypt").arg(&plain).arg("-o").arg(d.join("x")));
    assert!(e.contains("not age-encrypted"), "{e}");
    // encrypt refuses an age file.
    let e = stderr_of_failure(
        rete()
            .arg("encrypt")
            .arg(&enc)
            .args(["-r", &keys.recipient, "-o"])
            .arg(d.join("twice.age")),
    );
    assert!(e.contains("already age-encrypted"), "{e}");
}

#[test]
fn a_build_that_encrypts_leaves_no_plain_file() {
    let dir = tempfile::tempdir().unwrap();
    let d = dir.path();
    let src = d.join("data.nt");
    std::fs::write(&src, wordy_source(300)).unwrap();
    let keys = keygen(d, "id.txt");
    let enc = d.join("out.rete.age");
    rete()
        .arg("build")
        .arg(&src)
        .arg("-o")
        .arg(&enc)
        .args(["--encrypt-to", &keys.recipient, "--no-pyramid"])
        .assert()
        .success();
    let left: Vec<_> = std::fs::read_dir(d)
        .unwrap()
        .map(|e| e.unwrap().file_name().to_string_lossy().into_owned())
        .collect();
    assert!(
        !left
            .iter()
            .any(|n| n.contains("plain") || n.ends_with(".part")),
        "{left:?}"
    );
    let plain = d.join("p.rete");
    common::build(&src, &plain, &["--no-pyramid"]);
    let q = QUERIES[0];
    let a = stdout(rete().arg("sparql").arg(&plain).arg(q).arg("--json"));
    let b = stdout(
        rete()
            .arg("sparql")
            .arg(&enc)
            .arg(q)
            .arg("--json")
            .arg("--identity")
            .arg(&keys.identity),
    );
    assert_eq!(a, b);
    // A bad recipient fails before any work, and leaves nothing.
    let e = stderr_of_failure(
        rete()
            .arg("build")
            .arg(&src)
            .arg("-o")
            .arg(d.join("bad.age"))
            .args(["--encrypt-to", "age1notakey"]),
    );
    assert!(e.contains("age1notakey"), "{e}");
    assert!(!d.join("bad.age").exists());
}

#[test]
fn a_passphrase_file_and_a_sealed_file_inside_age() {
    let dir = tempfile::tempdir().unwrap();
    let d = dir.path();
    let src = d.join("data.nt");
    std::fs::write(&src, wordy_source(200)).unwrap();
    let enc = d.join("pw.rete.age");
    rete()
        .env(PASS_VAR, "correct horse battery")
        .arg("build")
        .arg(&src)
        .arg("-o")
        .arg(&enc)
        .args(["--encrypt-passphrase-env", PASS_VAR, "--no-pyramid"])
        .assert()
        .success();
    let q = QUERIES[0];
    let ok = stdout(
        rete()
            .env(PASS_VAR, "correct horse battery")
            .arg("sparql")
            .arg(&enc)
            .arg(q)
            .args(["--json", "--passphrase-env", PASS_VAR]),
    );
    assert!(
        String::from_utf8_lossy(&ok).contains("\"400\""),
        "{}",
        String::from_utf8_lossy(&ok)
    );
    let e = stderr_of_failure(
        rete()
            .env(PASS_VAR, "wrong")
            .arg("sparql")
            .arg(&enc)
            .arg(q)
            .args(["--passphrase-env", PASS_VAR]),
    );
    assert!(e.contains("wrong passphrase"), "{e}");
    let e = stderr_of_failure(rete().arg("sparql").arg(&enc).arg(q));
    assert!(e.contains("passphrase"), "{e}");
    let e = stderr_of_failure(
        rete()
            .env_remove(PASS_VAR)
            .arg("sparql")
            .arg(&enc)
            .arg(q)
            .args(["--passphrase-env", PASS_VAR]),
    );
    assert!(e.contains("not set"), "{e}");

    // A sealed build inside an age file needs both, and they compose.
    let key = d.join("seal.key");
    std::fs::write(&key, stdout(rete().args(["keygen", "--seal"]))).unwrap();
    let keys = keygen(d, "id.txt");
    let b64 = d.join("b.nt");
    std::fs::write(
        &b64,
        "<urn:a> <urn:blob> \"c2VjcmV0IHBheWxvYWQ=\"^^<http://www.w3.org/2001/XMLSchema#base64Binary> .\n",
    )
    .unwrap();
    let sealed_age = d.join("sealed.rete.age");
    rete()
        .arg("build")
        .arg(&b64)
        .arg("-o")
        .arg(&sealed_age)
        .arg("--seal-key")
        .arg(&key)
        .args(["--encrypt-to", &keys.recipient, "--no-pyramid"])
        .assert()
        .success();
    let q = "SELECT ?o WHERE { <urn:a> <urn:blob> ?o }";
    let both = stdout(
        rete()
            .arg("sparql")
            .arg(&sealed_age)
            .arg(q)
            .arg("--identity")
            .arg(&keys.identity)
            .arg("--key")
            .arg(&key),
    );
    assert!(String::from_utf8_lossy(&both).contains("c2VjcmV0IHBheWxvYWQ="));
    let only_age = stdout(
        rete()
            .arg("sparql")
            .arg(&sealed_age)
            .arg(q)
            .arg("--identity")
            .arg(&keys.identity),
    );
    assert!(!String::from_utf8_lossy(&only_age).contains("c2VjcmV0IHBheWxvYWQ="));
}

#[test]
fn queries_over_http_equal_plain_and_the_requests_are_counted() {
    let dir = tempfile::tempdir().unwrap();
    let d = dir.path();
    let src = d.join("data.nt");
    std::fs::write(&src, wordy_source(12_000)).unwrap();
    let plain = d.join("data.rete");
    common::build(&src, &plain, &["--no-pyramid"]);
    let keys = keygen(d, "id.txt");
    let enc = d.join("data.rete.age");
    rete()
        .arg("encrypt")
        .arg(&plain)
        .args(["-r", &keys.recipient, "-o"])
        .arg(&enc)
        .assert()
        .success();
    let plain_bytes = std::fs::read(&plain).unwrap();
    let enc_bytes = std::fs::read(&enc).unwrap();
    eprintln!(
        "file: plain {} bytes, age {} bytes ({} chunks)",
        plain_bytes.len(),
        enc_bytes.len(),
        plain_bytes.len().div_ceil(65_536)
    );
    let (purl, pseen) = serve_counting(plain_bytes, "data.rete");
    let (aurl, aseen) = serve_counting(enc_bytes, "data.rete.age");
    for q in QUERIES {
        for seen in [&pseen, &aseen] {
            *seen.lock().unwrap() = Seen::default();
        }
        // A file under 8 MiB is otherwise fetched whole, which counts nothing useful.
        let a = stdout(
            rete()
                .env("RETE_HTTP_WHOLE_MB", "0")
                .arg("sparql-url")
                .arg(&purl)
                .arg(q)
                .arg("--json"),
        );
        let b = stdout(
            rete()
                .env("RETE_HTTP_WHOLE_MB", "0")
                .arg("sparql-url")
                .arg(&aurl)
                .arg(q)
                .arg("--json")
                .arg("--identity")
                .arg(&keys.identity),
        );
        assert_eq!(
            String::from_utf8_lossy(&a),
            String::from_utf8_lossy(&b),
            "{q}"
        );
        let (p, a) = (pseen.lock().unwrap(), aseen.lock().unwrap());
        eprintln!(
            "requests plain {:>3} / {:>8} B   age {:>3} / {:>8} B   {}",
            p.requests,
            p.bytes,
            a.requests,
            a.bytes,
            &q[..q.len().min(60)]
        );
        // The age file asks for the chunks the plain file's blocks cover, and the open's
        // last-chunk check: a handful more requests at most.
        assert!(a.requests <= p.requests + 3, "{q}");
        assert!(a.bytes <= p.bytes + p.bytes / 4 + 3 * 65_552 + 8192, "{q}");
    }
    // Without the identity: by name.
    let e = stderr_of_failure(rete().arg("sparql-url").arg(&aurl).arg(QUERIES[0]));
    assert!(e.contains("--identity"), "{e}");
}
