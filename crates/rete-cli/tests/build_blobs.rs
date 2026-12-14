//! `rete build --blobs[=MIN]`: the blob section (format `0x08`, data kind 24).
//!
//! Both builds write it, and write the same file: the in-RAM build (streaming
//! N-Quads and parsed Turtle alike) and `--memory-budget-mb`, byte for byte
//! apart from the build record, which names the entry point. Without the flag
//! neither writes one. The record keeps the threshold, a resumed build gives
//! the uninterrupted file, and a resume with another threshold is refused.
//! `repyramid` keeps the section; `merge` and `RETE_WRITE_FORMAT=5` cannot.

mod common;

use std::path::{Path, PathBuf};
use std::process::Output;

use common::rete;
use rete_core::blob::b64_encode_into;

const B64: &str = "http://www.w3.org/2001/XMLSchema#base64Binary";
const FN: &str = "https://w3id.org/rete/fn#";

/// `n` bytes after `magic`, pseudo-random: as incompressible as a real JPEG,
/// so the inline build pays for its base64.
fn payload(magic: &[u8], n: usize, seed: u8) -> Vec<u8> {
    let mut b = magic.to_vec();
    let mut x = 0x9E37_79B9_7F4A_7C15u64 ^ u64::from(seed);
    while b.len() < n {
        x ^= x << 13;
        x ^= x >> 7;
        x ^= x << 17;
        b.push(x as u8);
    }
    b
}

fn b64(bytes: &[u8]) -> String {
    let mut s = String::new();
    b64_encode_into(bytes, &mut s);
    s
}

/// Pictures above and below the default threshold, one stored twice, one in a
/// named graph, and ordinary triples around them.
fn nquads() -> String {
    let mut s = String::new();
    for i in 0..24u8 {
        let subject = format!("<http://ex/item{i}>");
        let size = match i % 4 {
            0 => 300,
            1 => 20_000,
            2 => 40_000 + usize::from(i) * 101,
            _ => 17_000,
        };
        let pic = payload(&[0xFF, 0xD8, 0xFF, 0xE0], size, i);
        s.push_str(&format!(
            "{subject} <http://ex/picture> \"{}\"^^<{B64}> .\n",
            b64(&pic)
        ));
        s.push_str(&format!(
            "{subject} <http://www.w3.org/2000/01/rdf-schema#label> \"Item number {i}\" .\n"
        ));
        s.push_str(&format!(
            "{subject} <http://ex/next> <http://ex/item{}> .\n",
            (i + 1) % 24
        ));
    }
    // the picture of item1, again: stored once
    let again = payload(&[0xFF, 0xD8, 0xFF, 0xE0], 20_000, 1);
    s.push_str(&format!(
        "<http://ex/copy> <http://ex/picture> \"{}\"^^<{B64}> .\n",
        b64(&again)
    ));
    // a model in a named graph
    let glb = payload(b"glTF\x02\0\0\0", 50_000, 9);
    s.push_str(&format!(
        "<http://ex/model> <http://ex/mesh> \"{}\"^^<{B64}> <http://ex/g1> .\n",
        b64(&glb)
    ));
    s
}

/// The same triples, default graph only, as Turtle (the in-RAM build's other
/// path: parsed into a vector, not streamed).
fn turtle() -> String {
    nquads()
        .lines()
        .filter(|l| !l.contains("<http://ex/g1>"))
        .map(|l| format!("{l}\n"))
        .collect()
}

struct Case {
    dir: tempfile::TempDir,
}

impl Case {
    fn new() -> Case {
        let dir = tempfile::tempdir().unwrap();
        std::fs::write(dir.path().join("in.nq"), nquads()).unwrap();
        std::fs::write(dir.path().join("in.ttl"), turtle()).unwrap();
        std::fs::write(dir.path().join("in.nt"), turtle()).unwrap();
        std::fs::create_dir(dir.path().join("tmp")).unwrap();
        Case { dir }
    }

    fn p(&self, name: &str) -> PathBuf {
        self.dir.path().join(name)
    }

    fn tmp(&self) -> String {
        self.p("tmp").to_string_lossy().into_owned()
    }

    fn build(&self, input: &str, out: &str, extra: &[&str]) -> Output {
        let mut c = rete();
        c.env("RETE_BUILD_RECORD", "reproducible")
            .env("SOURCE_DATE_EPOCH", "1700000000")
            .env_remove("RETE_WRITE_FORMAT")
            .arg("build")
            .arg(self.p(input))
            .arg("-o")
            .arg(self.p(out))
            .args(extra);
        c.output().unwrap()
    }

    fn ok(&self, input: &str, out: &str, extra: &[&str]) -> Vec<u8> {
        let o = self.build(input, out, extra);
        assert!(o.status.success(), "{extra:?}: {}", stderr(&o));
        std::fs::read(self.p(out)).unwrap()
    }
}

fn stderr(o: &Output) -> String {
    String::from_utf8_lossy(&o.stderr).into_owned()
}

/// The file without its build record (outside the content hash).
fn plain(bytes: &[u8]) -> Vec<u8> {
    rete_core::attach_build_info(bytes, &[]).unwrap()
}

fn flags(bytes: &[u8]) -> u64 {
    u64::from(rete_core::v06::Header06::from_bytes(bytes).unwrap().flags)
}

fn has_blobs(bytes: &[u8]) -> bool {
    flags(bytes) & u64::from(rete_core::v06::F_BLOBS) != 0
}

/// The build record's `params`.
fn params(file: &Path) -> serde_json::Value {
    let bytes = std::fs::read(file).unwrap();
    let record = rete_core::file::read_build_info(&bytes)
        .unwrap()
        .expect("a build record");
    let v: serde_json::Value = serde_json::from_slice(&record).unwrap();
    v["params"].clone()
}

/// `SELECT` through the CLI: each row's bindings, in variable order.
fn select(file: &Path, q: &str) -> Vec<String> {
    let out = rete()
        .arg("sparql")
        .arg(file)
        .arg(q)
        .arg("--json")
        .output()
        .unwrap();
    assert!(out.status.success(), "{q}: {}", stderr(&out));
    let v: serde_json::Value = serde_json::from_slice(&out.stdout).unwrap();
    let vars: Vec<&str> = v["head"]["vars"]
        .as_array()
        .unwrap()
        .iter()
        .map(|x| x.as_str().unwrap())
        .collect();
    v["results"]["bindings"]
        .as_array()
        .unwrap()
        .iter()
        .map(|b| {
            vars.iter()
                .map(|k| b[*k]["value"].as_str().unwrap_or("").to_string())
                .collect::<Vec<_>>()
                .join("\t")
        })
        .collect()
}

#[test]
fn both_builds_write_the_same_blob_section() {
    let case = Case::new();
    let tmp = case.tmp();
    for (input, name) in [("in.nq", "streamed N-Quads"), ("in.ttl", "parsed Turtle")] {
        let ram = case.ok(input, "ram.rete", &["--no-pyramid", "--blobs"]);
        let bounded = case.ok(
            input,
            "bounded.rete",
            &["--blobs", "--memory-budget-mb", "64", "--tmp-dir", &tmp],
        );
        assert!(has_blobs(&ram) && has_blobs(&bounded), "{name}: F_BLOBS");
        assert!(
            plain(&ram) == plain(&bounded),
            "{name}: the in-RAM build differs from the bounded build"
        );
        rete()
            .arg("verify")
            .arg(case.p("ram.rete"))
            .assert()
            .success();
        // 18 distinct pictures of 16 KiB or more, plus the model in .nq: far
        // less than their base64 in a dictionary.
        let plain_build = case.ok(input, "inline.rete", &["--no-pyramid"]);
        assert!(!has_blobs(&plain_build), "{name}: off by default");
        assert!(
            plain_build.len() > ram.len(),
            "{name}: inline {} vs stored {}",
            plain_build.len(),
            ram.len()
        );
        // The answers are the same literals.
        let q = "SELECT ?s ?d WHERE { ?s <http://ex/picture> ?d } ORDER BY ?s";
        assert_eq!(
            select(&case.p("ram.rete"), q),
            select(&case.p("inline.rete"), q),
            "{name}: answers"
        );
    }
    // The N-Triples spelling of the Turtle input is streamed: the same file
    // as the parsed one.
    let ttl = case.ok("in.ttl", "ttl.rete", &["--no-pyramid", "--blobs"]);
    let nt = case.ok("in.nt", "nt.rete", &["--no-pyramid", "--blobs"]);
    assert!(
        plain(&ttl)[..] == plain(&nt)[..],
        "streamed vs parsed in-RAM build"
    );
}

#[test]
fn the_threshold_is_the_flags_and_the_record_keeps_it() {
    let case = Case::new();
    case.ok("in.nq", "default.rete", &["--no-pyramid", "--blobs"]);
    case.ok("in.nq", "low.rete", &["--no-pyramid", "--blobs=100"]);
    case.ok("in.nq", "off.rete", &["--no-pyramid"]);
    assert_eq!(params(&case.p("default.rete"))["blobs"], 16384);
    assert_eq!(params(&case.p("low.rete"))["blobs"], 100);
    assert!(params(&case.p("off.rete")).get("blobs").is_none());

    let refs = |file: &str| {
        select(
            &case.p(file),
            &format!("SELECT ?s ?r WHERE {{ ?s <http://ex/picture> ?d BIND(<{FN}blobRef>(?d) AS ?r) FILTER(BOUND(?r)) }}"),
        )
        .len()
    };
    // 300-byte pictures: stored at 100, inline at 16 KiB.
    assert_eq!(refs("default.rete"), 19);
    assert_eq!(refs("low.rete"), 25);
    assert_eq!(refs("off.rete"), 0);

    // A value needs `=`; zero is no threshold.
    let o = case.build("in.nq", "x.rete", &["--blobs=0"]);
    assert!(!o.status.success());
}

#[test]
fn the_legacy_format_refuses_the_section() {
    let case = Case::new();
    let tmp = case.tmp();
    for extra in [
        &["--blobs"][..],
        &["--blobs", "--memory-budget-mb", "64", "--tmp-dir", &tmp][..],
    ] {
        let o = rete()
            .env("RETE_WRITE_FORMAT", "5")
            .arg("build")
            .arg(case.p("in.nq"))
            .arg("-o")
            .arg(case.p("old.rete"))
            .args(extra)
            .output()
            .unwrap();
        assert!(!o.status.success(), "{extra:?}");
        assert!(
            stderr(&o).contains("needs the 0x08 format"),
            "{}",
            stderr(&o)
        );
        assert!(!case.p("old.rete").exists());
    }
}

#[test]
fn a_resumed_build_with_blobs_is_the_uninterrupted_one() {
    let case = Case::new();
    let tmp = case.tmp();
    let args = |out: &str, extra: &[&str]| -> Vec<String> {
        let mut a: Vec<String> = [
            "build",
            "in.nq",
            "-o",
            out,
            "--memory-budget-mb",
            "64",
            "--tmp-dir",
            &tmp,
        ]
        .iter()
        .map(|s| s.to_string())
        .collect();
        if !extra.iter().any(|e| e.starts_with("--blobs")) {
            a.push("--blobs".into());
        }
        a.extend(extra.iter().map(|s| s.to_string()));
        a
    };
    let run = |a: Vec<String>, failpoint: Option<&str>| {
        let mut c = rete();
        c.current_dir(case.dir.path())
            .args(a)
            .env("RETE_TEST_CHUNK_BYTES", "1500")
            .env("RETE_TEST_RUN_ROWS", "20");
        match failpoint {
            Some(f) => c.env("RETE_TEST_FAILPOINT", f),
            None => c.env_remove("RETE_TEST_FAILPOINT"),
        };
        c.output().unwrap()
    };
    let whole = run(args("whole.rete", &[]), None);
    assert!(whole.status.success(), "{}", stderr(&whole));
    let whole = std::fs::read(case.p("whole.rete")).unwrap();
    assert!(has_blobs(&whole));

    for point in [
        "in:chunk@2",
        "after:chunking@1",
        "after:chunked",
        "after:merged",
    ] {
        let out = format!("resumed-{}.rete", point.replace([':', '@'], "-"));
        let stopped = run(args(&out, &[]), Some(point));
        assert_eq!(
            stopped.status.code(),
            Some(75),
            "{point}: {}",
            stderr(&stopped)
        );
        // Another threshold is another build.
        let other = run(args(&out, &["--resume", "--blobs=100"]), None);
        assert_eq!(other.status.code(), Some(1), "{point}: {}", stderr(&other));
        assert!(
            stderr(&other).contains("option blobs differs"),
            "{}",
            stderr(&other)
        );
        let resumed = run(args(&out, &["--resume"]), None);
        assert!(resumed.status.success(), "{point}: {}", stderr(&resumed));
        let got = std::fs::read(case.p(&out)).unwrap();
        assert!(
            plain(&got) == plain(&whole),
            "{point}: resumed file differs"
        );
    }
}

#[test]
fn repyramid_keeps_the_section_and_merge_inlines_it() {
    let case = Case::new();
    let built = case.ok("in.nq", "built.rete", &["--blobs=100"]);
    assert!(has_blobs(&built));
    let o = rete()
        .arg("repyramid")
        .arg(case.p("built.rete"))
        .arg("-o")
        .arg(case.p("re.rete"))
        .output()
        .unwrap();
    assert!(o.status.success(), "{}", stderr(&o));
    let re = std::fs::read(case.p("re.rete")).unwrap();
    assert!(has_blobs(&re), "repyramid keeps the blob section");
    assert_eq!(params(&case.p("re.rete"))["blobs"], 100);

    let o = rete()
        .arg("merge")
        .arg(case.p("built.rete"))
        .arg("-o")
        .arg(case.p("merged.rete"))
        .args(["--tmp-dir", &case.tmp()])
        .output()
        .unwrap();
    assert!(o.status.success(), "{}", stderr(&o));
    assert!(stderr(&o).contains("blob section"), "{}", stderr(&o));
    let merged = std::fs::read(case.p("merged.rete")).unwrap();
    assert!(!has_blobs(&merged));
    let q = "SELECT ?s ?d WHERE { ?s <http://ex/picture> ?d } ORDER BY ?s";
    assert_eq!(
        select(&case.p("merged.rete"), q),
        select(&case.p("built.rete"), q)
    );
}

/// The card describes the input: a stored file counts as the
/// `xsd:base64Binary` literal it reads back as, never as its reference term.
#[test]
fn the_card_counts_stored_files_as_base64() {
    let case = Case::new();
    let tmp = case.tmp();
    for (out, extra) in [
        ("card-ram.rete", &["--no-pyramid"][..]),
        (
            "card-ext.rete",
            &["--memory-budget-mb", "64", "--tmp-dir", &tmp][..],
        ),
    ] {
        let mut args = vec!["--blobs", "--card", "--title", "Pictures"];
        args.extend_from_slice(extra);
        case.ok("in.nq", out, &args);
        let o = rete()
            .arg("card")
            .arg("--json")
            .arg(case.p(out))
            .output()
            .unwrap();
        assert!(o.status.success(), "{}", stderr(&o));
        let card = String::from_utf8(o.stdout).unwrap();
        assert!(
            !card.contains("w3id.org/rete/ns#blob"),
            "{out}: reference spelling in the card"
        );
        assert!(
            card.contains("XMLSchema#base64Binary"),
            "{out}: base64Binary counted"
        );
    }
}

#[test]
fn blobs_dir_ingests_files_rejects_traversal_and_streams_via_rete_blob() {
    let dir = tempfile::tempdir().unwrap();
    let assets = dir.path().join("assets");
    std::fs::create_dir_all(assets.join("sub")).unwrap();

    // Multi-chunk (> 256 KiB) JPEG + duplicate copy + small PNG.
    let big_jpg = payload(&[0xFF, 0xD8, 0xFF, 0xE0], 310_000, 7);
    let tiny_png = payload(b"\x89PNG\r\n\x1a\n", 128, 3);
    std::fs::write(assets.join("photo.jpg"), &big_jpg).unwrap();
    std::fs::write(assets.join("sub").join("dup.jpg"), &big_jpg).unwrap();
    std::fs::write(assets.join("icon.png"), &tiny_png).unwrap();
    std::fs::write(dir.path().join("secret.bin"), b"top-secret").unwrap();

    let file_dt = rete_core::blob::FILE_DT;
    let nt = format!(
        "<http://ex/p1> <http://ex/asset> \"photo.jpg\"^^<{file_dt}> .\n\
         <http://ex/p2> <http://ex/asset> \"sub/dup.jpg\"^^<{file_dt}> .\n\
         <http://ex/p3> <http://ex/asset> \"icon.png\"^^<{file_dt}> .\n"
    );
    let nt_path = dir.path().join("assets.nt");
    std::fs::write(&nt_path, &nt).unwrap();

    // Build both in-RAM and with `--memory-budget-mb 64`: byte-identical!
    let ram_out = dir.path().join("ram.rete");
    let ext_out = dir.path().join("ext.rete");
    let tmp = dir.path().join("tmp");
    std::fs::create_dir_all(&tmp).unwrap();

    let o_ram = rete()
        .arg("build")
        .arg(&nt_path)
        .arg("-o")
        .arg(&ram_out)
        .arg("--no-pyramid")
        .arg("--blobs-dir")
        .arg(&assets)
        .output()
        .unwrap();
    assert!(o_ram.status.success(), "{}", stderr(&o_ram));

    let o_ext = rete()
        .arg("build")
        .arg(&nt_path)
        .arg("-o")
        .arg(&ext_out)
        .args(["--memory-budget-mb", "64", "--tmp-dir"])
        .arg(&tmp)
        .arg("--blobs-dir")
        .arg(&assets)
        .output()
        .unwrap();
    assert!(o_ext.status.success(), "{}", stderr(&o_ext));
    assert!(
        plain(&std::fs::read(&ram_out).unwrap()) == plain(&std::fs::read(&ext_out).unwrap()),
        "in-RAM and external --blobs-dir must write identical sections"
    );

    // Path traversal (`../secret.bin`) MUST be refused cleanly!
    let bad_nt = dir.path().join("bad.nt");
    std::fs::write(
        &bad_nt,
        format!("<http://ex/evil> <http://ex/asset> \"../secret.bin\"^^<{file_dt}> .\n"),
    )
    .unwrap();
    let bad_out = dir.path().join("bad.rete");
    let o_bad = rete()
        .arg("build")
        .arg(&bad_nt)
        .arg("-o")
        .arg(&bad_out)
        .arg("--no-pyramid")
        .arg("--blobs-dir")
        .arg(&assets)
        .output()
        .unwrap();
    assert!(!o_bad.status.success(), "path traversal must fail");
    assert!(
        stderr(&o_bad).contains("path traversal") || stderr(&o_bad).contains("blobs-dir"),
        "{}",
        stderr(&o_bad)
    );
    assert!(!bad_out.exists());

    // `rete blob <file> --list` lists the 2 deduplicated stored blobs.
    let list_out = rete()
        .arg("blob")
        .arg(&ram_out)
        .arg("--list")
        .output()
        .unwrap();
    assert!(list_out.status.success(), "{}", stderr(&list_out));
    let list_text = String::from_utf8(list_out.stdout).unwrap();
    let lines: Vec<&str> = list_text.lines().collect();
    assert_eq!(lines.len(), 2, "expected 2 deduplicated blobs: {list_text}");
    let first_cols: Vec<&str> = lines[0].split('\t').collect();
    let jpg_hash_prefix = &first_cols[0][..10];
    let jpg_blob_ref = first_cols[3];
    assert_eq!(first_cols[1], big_jpg.len().to_string());
    assert_eq!(first_cols[2], "image/jpeg");

    // Extract full blob by hash prefix via `rete blob <file> <hash-prefix> -o ...`.
    let extracted_full = dir.path().join("full.jpg");
    let o_full = rete()
        .arg("blob")
        .arg(&ram_out)
        .arg(jpg_hash_prefix)
        .arg("-o")
        .arg(&extracted_full)
        .output()
        .unwrap();
    assert!(o_full.status.success(), "{}", stderr(&o_full));
    assert_eq!(std::fs::read(&extracted_full).unwrap(), big_jpg);

    // Stream a sub-slice across the 256 KiB chunk boundary over an HTTP `Range` URL!
    let url = common::serve(std::fs::read(&ram_out).unwrap(), common::RangeMode::Honor);
    let slice_path = dir.path().join("slice.bin");
    let (off, len) = (260_000usize, 8_192usize);
    let o_slice = rete()
        .args([
            "blob",
            &url,
            jpg_blob_ref,
            "--offset",
            &off.to_string(),
            "--length",
            &len.to_string(),
            "-o",
        ])
        .arg(&slice_path)
        .output()
        .unwrap();
    assert!(o_slice.status.success(), "{}", stderr(&o_slice));
    assert_eq!(
        std::fs::read(&slice_path).unwrap(),
        &big_jpg[off..off + len]
    );
    assert!(
        stderr(&o_slice).contains("range request(s)"),
        "{}",
        stderr(&o_slice)
    );
}
