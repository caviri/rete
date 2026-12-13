//! `rete build --seal-key FILE`: sealed values (format `0x08`, feature
//! `seal-v1`, items in the blob section).
//!
//! Both builds write the same file, and the same file twice. Nothing of a
//! sealed value is in the output or in the spill. With the key the answers are
//! those of an unsealed build; without it they are `rete:sealed` terms.

mod common;

use std::path::{Path, PathBuf};
use std::process::Output;

use common::rete;
use rete_core::blob::b64_encode_into;
use rete_core::seal::SealKey;

const B64: &str = "http://www.w3.org/2001/XMLSchema#base64Binary";
const FN: &str = "https://w3id.org/rete/fn#";
const SEALED: &str = "https://w3id.org/rete/ns#sealed";

const KEY_HEX: &str = "00112233445566778899aabbccddeeff00112233445566778899aabbccddeeff";
const OTHER_HEX: &str = "ffeeddccbbaa99887766554433221100ffeeddccbbaa99887766554433221100";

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

/// Values of every size, from empty to three segments, one stored twice, one in
/// a named graph, and ordinary triples around them.
fn nquads() -> String {
    let mut s = String::new();
    let sizes = [0usize, 3, 300, 20_000, 65_536, 70_000, 17_000, 40_000];
    for i in 0..16u8 {
        let size = sizes[usize::from(i) % sizes.len()];
        let pic = if size == 0 {
            Vec::new()
        } else {
            payload(&[0xFF, 0xD8, 0xFF, 0xE0], size, i)
        };
        s.push_str(&format!(
            "<http://ex/item{i}> <http://ex/picture> \"{}\"^^<{B64}> .\n",
            b64(&pic)
        ));
        s.push_str(&format!(
            "<http://ex/item{i}> <http://www.w3.org/2000/01/rdf-schema#label> \"Item number {i}\" .\n"
        ));
        s.push_str(&format!(
            "<http://ex/item{i}> <http://ex/next> <http://ex/item{}> .\n",
            (i + 1) % 16
        ));
    }
    // item 3's picture again: one item
    let again = payload(&[0xFF, 0xD8, 0xFF, 0xE0], 20_000, 3);
    s.push_str(&format!(
        "<http://ex/copy> <http://ex/picture> \"{}\"^^<{B64}> .\n",
        b64(&again)
    ));
    let glb = payload(b"glTF\x02\0\0\0", 50_000, 9);
    s.push_str(&format!(
        "<http://ex/model> <http://ex/mesh> \"{}\"^^<{B64}> <http://ex/g1> .\n",
        b64(&glb)
    ));
    s
}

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
        std::fs::write(dir.path().join("k.key"), format!("{KEY_HEX}\n")).unwrap();
        std::fs::write(dir.path().join("other.key"), OTHER_HEX).unwrap();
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

    fn key(&self) -> String {
        self.p("k.key").to_string_lossy().into_owned()
    }
}

fn stderr(o: &Output) -> String {
    String::from_utf8_lossy(&o.stderr).into_owned()
}

fn plain(bytes: &[u8]) -> Vec<u8> {
    rete_core::attach_build_info(bytes, &[]).unwrap()
}

fn flags(bytes: &[u8]) -> u8 {
    rete_core::v06::Header06::from_bytes(bytes).unwrap().flags
}

fn has_seal(bytes: &[u8]) -> bool {
    flags(bytes) & rete_core::v06::F_FEATURES != 0 && flags(bytes) & rete_core::v06::F_BLOBS != 0
}

fn params(file: &Path) -> serde_json::Value {
    let bytes = std::fs::read(file).unwrap();
    let record = rete_core::file::read_build_info(&bytes)
        .unwrap()
        .expect("a build record");
    let v: serde_json::Value = serde_json::from_slice(&record).unwrap();
    v["params"].clone()
}

fn sparql(file: &Path, q: &str, extra: &[&str]) -> Output {
    rete()
        .arg("sparql")
        .arg(file)
        .arg(q)
        .arg("--json")
        .args(extra)
        .output()
        .unwrap()
}

/// `SELECT` through the CLI: each row's bindings, tab-joined.
fn select(file: &Path, q: &str, extra: &[&str]) -> Vec<String> {
    let out = sparql(file, q, extra);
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

const PICS: &str = "SELECT ?s ?d WHERE { ?s <http://ex/picture> ?d } ORDER BY ?s";

#[test]
fn both_builds_write_the_same_file_and_the_same_file_twice() {
    let case = Case::new();
    let tmp = case.tmp();
    let key = case.key();
    for (input, name) in [("in.nq", "streamed N-Quads"), ("in.ttl", "parsed Turtle")] {
        let ram = case.ok(input, "ram.rete", &["--no-pyramid", "--seal-key", &key]);
        let again = case.ok(input, "ram2.rete", &["--no-pyramid", "--seal-key", &key]);
        assert!(ram == again, "{name}: the same input and key, another file");
        let bounded = case.ok(
            input,
            "bounded.rete",
            &[
                "--seal-key",
                &key,
                "--memory-budget-mb",
                "64",
                "--tmp-dir",
                &tmp,
            ],
        );
        let bounded2 = case.ok(
            input,
            "bounded2.rete",
            &[
                "--seal-key",
                &key,
                "--memory-budget-mb",
                "64",
                "--tmp-dir",
                &tmp,
            ],
        );
        assert!(
            bounded == bounded2,
            "{name}: the bounded build is not reproducible"
        );
        assert!(has_seal(&ram) && has_seal(&bounded), "{name}: flags");
        assert!(
            plain(&ram) == plain(&bounded),
            "{name}: the in-RAM build differs from the bounded build"
        );
        rete()
            .arg("verify")
            .arg(case.p("ram.rete"))
            .assert()
            .success();
    }
    let ttl = case.ok("in.ttl", "ttl.rete", &["--no-pyramid", "--seal-key", &key]);
    let nt = case.ok("in.nt", "nt.rete", &["--no-pyramid", "--seal-key", &key]);
    assert!(plain(&ttl) == plain(&nt), "streamed vs parsed in-RAM build");
}

#[test]
fn the_record_names_the_key_id_and_never_the_key() {
    let case = Case::new();
    let key = case.key();
    case.ok("in.nq", "a.rete", &["--no-pyramid", "--seal-key", &key]);
    let kid = SealKey::from_file_bytes(KEY_HEX.as_bytes())
        .unwrap()
        .kid_hex();
    let p = params(&case.p("a.rete"));
    assert_eq!(p["seal"][0]["slot"], 0);
    assert_eq!(p["seal"][0]["kid"], kid.as_str());
    let bytes = std::fs::read(case.p("a.rete")).unwrap();
    let raw: Vec<u8> = (0..32)
        .map(|i| u8::from_str_radix(&KEY_HEX[2 * i..2 * i + 2], 16).unwrap())
        .collect();
    assert!(!bytes.windows(32).any(|w| w == raw.as_slice()));
    assert!(!String::from_utf8_lossy(&bytes).contains(KEY_HEX));
    // inputs carry the keyed digest only
    let raw_rec = rete_core::file::read_build_info(&bytes).unwrap().unwrap();
    let v: serde_json::Value = serde_json::from_slice(&raw_rec).unwrap();
    let inp = &v["inputs"][0];
    assert!(inp.get("blake3").is_none(), "{inp}");
    assert_eq!(
        inp["blake3_keyed"].as_str().map(str::len),
        Some(64),
        "{inp}"
    );
    // an unsealed build says nothing
    case.ok("in.nq", "b.rete", &["--no-pyramid"]);
    assert!(params(&case.p("b.rete")).get("seal").is_none());
    assert!(!has_seal(&std::fs::read(case.p("b.rete")).unwrap()));
    // `rete info` names the feature
    let o = rete().arg("info").arg(case.p("a.rete")).output().unwrap();
    assert!(
        String::from_utf8_lossy(&o.stdout).contains("required features: seal-v1"),
        "{}",
        String::from_utf8_lossy(&o.stdout)
    );
}

#[test]
fn answers_with_the_key_are_those_of_an_unsealed_build() {
    let case = Case::new();
    let tmp = case.tmp();
    let key = case.key();
    case.ok("in.nq", "open.rete", &["--no-pyramid"]);
    case.ok("in.nq", "ram.rete", &["--no-pyramid", "--seal-key", &key]);
    case.ok(
        "in.nq",
        "bounded.rete",
        &[
            "--seal-key",
            &key,
            "--memory-budget-mb",
            "64",
            "--tmp-dir",
            &tmp,
        ],
    );
    let want = select(&case.p("open.rete"), PICS, &[]);
    assert_eq!(want.len(), 17);
    for f in ["ram.rete", "bounded.rete"] {
        assert_eq!(select(&case.p(f), PICS, &["--key", &key]), want, "{f}");
        // without the key: sealed terms, the datatype says so
        let rows = select(&case.p(f), PICS, &[]);
        assert_eq!(rows.len(), want.len());
        assert!(rows.iter().all(|r| !r.contains("/9j/")), "{f}: {rows:?}");
        let dts = select(
            &case.p(f),
            "SELECT DISTINCT (DATATYPE(?d) AS ?t) WHERE { ?s <http://ex/picture> ?d }",
            &[],
        );
        assert_eq!(dts, vec![SEALED.to_string()], "{f}");
        let dts = select(
            &case.p(f),
            "SELECT DISTINCT (DATATYPE(?d) AS ?t) WHERE { ?s <http://ex/picture> ?d }",
            &["--key", &key],
        );
        assert_eq!(dts, vec![B64.to_string()], "{f}");
    }
    // size, type, a range, and the test, with and without the key
    let q = format!(
        "SELECT ?s ?n ?t ?x WHERE {{ ?s <http://ex/picture> ?d \
         BIND(<{FN}blobSize>(?d) AS ?n) BIND(<{FN}blobType>(?d) AS ?t) \
         BIND(<{FN}isSealed>(?d) AS ?x) }} ORDER BY ?s"
    );
    let open = select(&case.p("open.rete"), &q, &[]);
    let with = select(&case.p("ram.rete"), &q, &["--key", &key]);
    let without = select(&case.p("ram.rete"), &q, &[]);
    assert_eq!(with, without);
    for (a, b) in open.iter().zip(&with) {
        let (a, b): (Vec<&str>, Vec<&str>) = (a.split('\t').collect(), b.split('\t').collect());
        assert_eq!(a[..3], b[..3], "size and type agree with an unsealed build");
        assert_eq!((a[3], b[3]), ("false", "true"));
    }
    let refs = select(
        &case.p("ram.rete"),
        &format!(
            "SELECT ?r WHERE {{ <http://ex/item3> <http://ex/picture> ?d BIND(<{FN}blobRef>(?d) AS ?r) }}"
        ),
        &[],
    );
    assert_eq!(refs.len(), 1);
    assert!(
        refs[0].contains("&seal=rsl1&slot=0&rel=") && refs[0].starts_with("off="),
        "{refs:?}"
    );
    // STR of a sealed value: the base64 with the key
    let q = "SELECT ?s (STR(?d) AS ?l) WHERE { ?s <http://ex/picture> ?d } ORDER BY ?s";
    assert_eq!(
        select(&case.p("ram.rete"), q, &["--key", &key]),
        select(&case.p("open.rete"), q, &[])
    );
}

#[test]
fn export_needs_the_key_or_says_so() {
    let case = Case::new();
    let key = case.key();
    case.ok("in.nq", "open.rete", &["--no-pyramid"]);
    case.ok(
        "in.nq",
        "sealed.rete",
        &["--no-pyramid", "--seal-key", &key],
    );
    let export = |f: &str, extra: &[&str]| {
        rete()
            .arg("export")
            .arg(case.p(f))
            .args(["--format", "nq"])
            .args(extra)
            .output()
            .unwrap()
    };
    let sorted = |o: &Output| {
        let mut l: Vec<String> = String::from_utf8_lossy(&o.stdout)
            .lines()
            .map(String::from)
            .collect();
        l.sort();
        l
    };
    let o = export("sealed.rete", &[]);
    assert!(!o.status.success());
    let kid = SealKey::from_file_bytes(KEY_HEX.as_bytes())
        .unwrap()
        .kid_hex();
    assert!(
        stderr(&o).contains("sealed values") && stderr(&o).contains(&kid),
        "{}",
        stderr(&o)
    );
    assert!(o.stdout.is_empty());
    let o = export("sealed.rete", &["--allow-sealed"]);
    assert!(o.status.success(), "{}", stderr(&o));
    assert!(String::from_utf8_lossy(&o.stdout).contains(SEALED));
    let o = export("sealed.rete", &["--key", &key]);
    assert!(o.status.success(), "{}", stderr(&o));
    assert_eq!(sorted(&o), sorted(&export("open.rete", &[])));
}

#[test]
fn the_wrong_key_and_a_key_for_nothing_are_refused_by_id() {
    let case = Case::new();
    let key = case.key();
    let other = case.p("other.key").to_string_lossy().into_owned();
    case.ok(
        "in.nq",
        "sealed.rete",
        &["--no-pyramid", "--seal-key", &key],
    );
    case.ok("in.nq", "open.rete", &["--no-pyramid"]);
    let other_kid = SealKey::from_file_bytes(OTHER_HEX.as_bytes())
        .unwrap()
        .kid_hex();
    for (file, why) in [("sealed.rete", "wrong key"), ("open.rete", "not sealed")] {
        let o = sparql(&case.p(file), PICS, &["--key", &other]);
        assert!(!o.status.success(), "{why}");
        assert!(stderr(&o).contains(&other_kid), "{why}: {}", stderr(&o));
    }
    // a bad key file
    std::fs::write(case.p("bad.key"), "not a key").unwrap();
    let o = sparql(
        &case.p("sealed.rete"),
        PICS,
        &["--key", &case.p("bad.key").to_string_lossy()],
    );
    assert!(!o.status.success() && stderr(&o).contains("32 raw bytes or 64 hex"));
}

#[test]
fn verify_opens_every_item_with_the_key() {
    let case = Case::new();
    let key = case.key();
    case.ok(
        "in.nq",
        "sealed.rete",
        &["--no-pyramid", "--seal-key", &key],
    );
    let o = rete()
        .arg("verify")
        .arg(case.p("sealed.rete"))
        .args(["--key", &key])
        .output()
        .unwrap();
    assert!(o.status.success(), "{}", stderr(&o));
    let out = String::from_utf8_lossy(&o.stdout);
    assert!(out.contains("sealed item(s) open"), "{out}");
    // 16 distinct sizes minus duplicates, plus the model: at least a dozen
    assert!(!out.contains("and the 0 sealed"), "{out}");
}

/// Plaintext that is easy to find: a marker, its base64, its BLAKE3 as hex and
/// as raw bytes.
struct Marker {
    plain: Vec<u8>,
    needles: Vec<(String, Vec<u8>)>,
}

impl Marker {
    fn new() -> Marker {
        let plain = b"RETE-SEAL-MARKER: the plaintext that must never be written down".to_vec();
        let b = b64(&plain);
        let h = blake3::hash(&plain);
        let hex = h.to_hex().to_string();
        let needles = vec![
            ("marker".to_string(), plain.clone()),
            ("marker (prefix)".into(), plain[..24].to_vec()),
            ("base64".into(), b.clone().into_bytes()),
            ("base64 (prefix)".into(), b.as_bytes()[..32].to_vec()),
            ("blake3 hex".into(), hex.clone().into_bytes()),
            ("blake3 hex (16 B)".into(), hex.as_bytes()[..32].to_vec()),
            ("blake3 raw".into(), h.as_bytes().to_vec()),
            ("blake3 raw (16 B)".into(), h.as_bytes()[..16].to_vec()),
        ];
        Marker { plain, needles }
    }

    /// The unkeyed BLAKE3 of a whole input file, hex and raw, joins the needles:
    /// the build record must not hold it.
    fn add_input(&mut self, bytes: &[u8]) {
        let h = blake3::hash(bytes);
        let hex = h.to_hex().to_string();
        self.needles
            .push(("input blake3 hex".into(), hex.clone().into_bytes()));
        self.needles.push((
            "input blake3 hex (16 B)".into(),
            hex.as_bytes()[..32].to_vec(),
        ));
        self.needles
            .push(("input blake3 raw".into(), h.as_bytes().to_vec()));
    }

    fn nquads(&self) -> String {
        let mut s = String::new();
        for i in 0..40 {
            s.push_str(&format!(
                "<http://ex/s{i}> <http://ex/p> \"v{i}\" .\n<http://ex/s{i}> <http://ex/q> <http://ex/s{}> .\n",
                (i + 1) % 40
            ));
        }
        s.push_str(&format!(
            "<http://ex/x> <http://ex/secret> \"{}\"^^<{B64}> .\n",
            b64(&self.plain)
        ));
        // the same bytes again, and another value, so there is a dedup and a second item
        s.push_str(&format!(
            "<http://ex/y> <http://ex/secret> \"{}\"^^<{B64}> .\n",
            b64(&self.plain)
        ));
        s.push_str(&format!(
            "<http://ex/z> <http://ex/secret> \"{}\"^^<{B64}> .\n",
            b64(b"another sealed value, also small")
        ));
        s
    }

    /// Needles found in any file under `root`, or in `bytes`.
    fn found_in_tree(&self, root: &Path) -> Vec<String> {
        let mut hits = Vec::new();
        let mut stack = vec![root.to_path_buf()];
        while let Some(d) = stack.pop() {
            for e in std::fs::read_dir(&d).unwrap() {
                let p = e.unwrap().path();
                if p.is_dir() {
                    stack.push(p);
                } else {
                    let b = std::fs::read(&p).unwrap();
                    for h in self.found_in(&b) {
                        hits.push(format!("{h} in {}", p.display()));
                    }
                }
            }
        }
        hits
    }

    fn found_in(&self, bytes: &[u8]) -> Vec<String> {
        self.needles
            .iter()
            .filter(|(_, n)| bytes.windows(n.len()).any(|w| w == n.as_slice()))
            .map(|(name, _)| name.clone())
            .collect()
    }
}

#[test]
fn no_plaintext_reaches_the_output_or_the_spill() {
    let mut m = Marker::new();
    let case = Case::new();
    std::fs::write(case.p("m.nq"), m.nquads()).unwrap();
    m.add_input(&std::fs::read(case.p("m.nq")).unwrap());
    // The record of an unsealed build does hold the digest: the search can see it.
    let open_build = case.ok("m.nq", "unsealed.rete", &["--no-pyramid"]);
    assert!(
        m.found_in(&open_build)
            .contains(&"input blake3 hex".to_string()),
        "the control record holds the input digest"
    );
    let key = case.key();
    let tmp = case.tmp();

    // The search can find something: an unsealed blob build leaves the marker
    // in its spill, raw.
    let run = |extra: &[&str], out: &str, failpoint: Option<&str>| {
        let mut c = rete();
        c.current_dir(case.dir.path())
            .args([
                "build",
                "m.nq",
                "-o",
                out,
                "--memory-budget-mb",
                "64",
                "--tmp-dir",
                &tmp,
            ])
            .args(extra)
            .env("RETE_TEST_CHUNK_BYTES", "1500")
            .env("RETE_TEST_RUN_ROWS", "20");
        match failpoint {
            Some(f) => c.env("RETE_TEST_FAILPOINT", f),
            None => c.env_remove("RETE_TEST_FAILPOINT"),
        };
        c.output().unwrap()
    };
    let control = run(&["--blobs=1"], "control.rete", Some("after:chunked"));
    assert_eq!(control.status.code(), Some(75), "{}", stderr(&control));
    let found = m.found_in_tree(&case.p("tmp"));
    assert!(
        found.iter().any(|h| h.starts_with("marker in")),
        "the control spill holds the marker: {found:?}"
    );
    std::fs::remove_dir_all(case.p("tmp")).unwrap();
    std::fs::create_dir(case.p("tmp")).unwrap();

    // Sealed: stopped after the chunks and their blobs are on disk.
    for point in ["after:chunking@1", "after:chunked", "after:merged"] {
        let stopped = run(&["--seal-key", &key], "stopped.rete", Some(point));
        assert_eq!(
            stopped.status.code(),
            Some(75),
            "{point}: {}",
            stderr(&stopped)
        );
        let spill = m.found_in_tree(&case.p("tmp"));
        assert!(
            spill.is_empty(),
            "{point}: plaintext in the spill: {spill:?}"
        );
        std::fs::remove_dir_all(case.p("tmp")).unwrap();
        std::fs::create_dir(case.p("tmp")).unwrap();
    }
    // Finished, both builds.
    let o = run(&["--seal-key", &key], "bounded.rete", None);
    assert!(o.status.success(), "{}", stderr(&o));
    let ram = case.ok("m.nq", "ram.rete", &["--seal-key", &key]);
    let ram_np = case.ok(
        "m.nq",
        "ram-np.rete",
        &[
            "--seal-key",
            &key,
            "--no-pyramid",
            "--card",
            "--label-index",
            "--text-index",
        ],
    );
    for (name, bytes) in [
        ("bounded", std::fs::read(case.p("bounded.rete")).unwrap()),
        ("ram", ram),
        ("ram with card, labels and text index", ram_np),
    ] {
        assert!(
            m.found_in(&bytes).is_empty(),
            "{name}: plaintext in the output: {:?}",
            m.found_in(&bytes)
        );
    }
    // The leftover directory of the finished build holds nothing either.
    assert!(m.found_in_tree(&case.p("tmp")).is_empty());
}

#[test]
fn a_value_that_cannot_be_sealed_stops_the_build_with_the_count_and_the_subject() {
    let case = Case::new();
    let tmp = case.tmp();
    let key = case.key();
    let good = b64(b"fine");
    let mut s = String::new();
    s.push_str(&format!(
        "<http://ex/ok> <http://ex/p> \"{good}\"^^<{B64}> .\n"
    ));
    // no padding
    s.push_str(&format!(
        "<http://ex/first> <http://ex/p> \"{}\"^^<{B64}> .\n",
        &good[..good.len() - 1]
    ));
    // stray bits in the last character
    s.push_str(&format!(
        "<http://ex/second> <http://ex/p> \"QR==\"^^<{B64}> .\n"
    ));
    // not base64
    s.push_str(&format!(
        "<http://ex/third> <http://ex/p> \"!!!!\"^^<{B64}> .\n"
    ));
    std::fs::write(case.p("bad.nt"), &s).unwrap();
    for extra in [
        &["--no-pyramid"][..],
        &["--memory-budget-mb", "64", "--tmp-dir", &tmp][..],
    ] {
        let mut a = vec!["--seal-key", &key];
        a.extend_from_slice(extra);
        let o = case.build("bad.nt", "bad.rete", &a);
        assert!(!o.status.success(), "{extra:?}");
        let e = stderr(&o);
        assert!(
            e.contains("3 xsd:base64Binary literal(s) cannot be sealed"),
            "{e}"
        );
        assert!(e.contains("<http://ex/first>"), "{e}");
        assert!(!case.p("bad.rete").exists(), "no file is left");
    }
    // a literal inside a quoted triple is part of the term and stays in clear
    std::fs::write(
        case.p("quoted.nt"),
        format!("<<<http://ex/a> <http://ex/p> \"{good}\"^^<{B64}>>> <http://ex/says> <http://ex/b> .\n"),
    )
    .unwrap();
    let o = case.build(
        "quoted.nt",
        "quoted.rete",
        &["--seal-key", &key, "--no-pyramid"],
    );
    assert!(!o.status.success());
    assert!(
        stderr(&o).contains("inside a quoted triple"),
        "{}",
        stderr(&o)
    );
    // without --seal-key neither is a problem
    assert!(case
        .build("bad.nt", "ok.rete", &["--no-pyramid"])
        .status
        .success());
}

#[test]
fn the_legacy_format_refuses_sealing() {
    let case = Case::new();
    let tmp = case.tmp();
    let key = case.key();
    for extra in [
        &["--seal-key", &key][..],
        &[
            "--seal-key",
            &key,
            "--memory-budget-mb",
            "64",
            "--tmp-dir",
            &tmp,
        ][..],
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
fn a_resumed_sealed_build_is_the_uninterrupted_one() {
    let case = Case::new();
    let tmp = case.tmp();
    let key = case.key();
    let other = case.p("other.key").to_string_lossy().into_owned();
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
        if !extra.contains(&"--seal-key") {
            a.extend(["--seal-key".to_string(), key.clone()]);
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
    assert!(has_seal(&whole));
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
        // Another key is another build.
        let wrong = run(args(&out, &["--resume", "--seal-key", &other]), None);
        assert_eq!(wrong.status.code(), Some(1), "{point}: {}", stderr(&wrong));
        assert!(
            stderr(&wrong).contains("option seal differs"),
            "{}",
            stderr(&wrong)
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
fn repyramid_and_merge_need_the_key_and_keep_the_seal() {
    let case = Case::new();
    let key = case.key();
    case.ok("in.nq", "open.rete", &["--no-pyramid"]);
    case.ok(
        "in.nq",
        "sealed.rete",
        &["--no-pyramid", "--seal-key", &key],
    );
    let kid = SealKey::from_file_bytes(KEY_HEX.as_bytes())
        .unwrap()
        .kid_hex();

    // repyramid rebuilds from the values
    let o = rete()
        .arg("repyramid")
        .arg(case.p("sealed.rete"))
        .arg("-o")
        .arg(case.p("re.rete"))
        .output()
        .unwrap();
    assert!(!o.status.success());
    assert!(
        stderr(&o).contains(&kid) && stderr(&o).contains("--key"),
        "{}",
        stderr(&o)
    );
    assert!(!case.p("re.rete").exists());
    let o = rete()
        .arg("repyramid")
        .arg(case.p("sealed.rete"))
        .arg("-o")
        .arg(case.p("re.rete"))
        .args(["--key", &key])
        .output()
        .unwrap();
    assert!(o.status.success(), "{}", stderr(&o));
    let re = std::fs::read(case.p("re.rete")).unwrap();
    assert!(has_seal(&re), "repyramid keeps the seal");
    assert_eq!(
        select(&case.p("re.rete"), PICS, &["--key", &key]),
        select(&case.p("open.rete"), PICS, &[])
    );

    // merge re-seals
    let merge = |extra: &[&str]| {
        rete()
            .arg("merge")
            .arg(case.p("sealed.rete"))
            .arg("-o")
            .arg(case.p("merged.rete"))
            .args(["--tmp-dir", &case.tmp()])
            .args(extra)
            .output()
            .unwrap()
    };
    let o = merge(&[]);
    assert!(!o.status.success());
    assert!(stderr(&o).contains(&kid), "{}", stderr(&o));
    assert!(!case.p("merged.rete").exists());
    let o = merge(&["--key", &key]);
    assert!(o.status.success(), "{}", stderr(&o));
    let merged = std::fs::read(case.p("merged.rete")).unwrap();
    assert!(has_seal(&merged));
    assert_eq!(
        select(&case.p("merged.rete"), PICS, &["--key", &key]),
        select(&case.p("open.rete"), PICS, &[])
    );

    // convert (format 0x08 to 0x08) copies the section as it is
    let o = rete()
        .arg("convert")
        .arg(case.p("sealed.rete"))
        .arg("-o")
        .arg(case.p("conv.rete"))
        .output()
        .unwrap();
    assert!(o.status.success(), "{}", stderr(&o));
    let conv = std::fs::read(case.p("conv.rete")).unwrap();
    assert!(has_seal(&conv));
    assert_eq!(
        select(&case.p("conv.rete"), PICS, &["--key", &key]),
        select(&case.p("open.rete"), PICS, &[])
    );

    // recard copies the sections and the seal with them, and needs no key
    case.ok(
        "in.nq",
        "carded.rete",
        &[
            "--no-pyramid",
            "--seal-key",
            &key,
            "--card",
            "--title",
            "Pictures",
        ],
    );
    let o = rete()
        .arg("recard")
        .arg(case.p("carded.rete"))
        .arg("-o")
        .arg(case.p("recard.rete"))
        .arg("--keep-curated")
        .output()
        .unwrap();
    assert!(o.status.success(), "{}", stderr(&o));
    let rc = std::fs::read(case.p("recard.rete")).unwrap();
    assert!(has_seal(&rc), "recard keeps the seal");
    assert_eq!(
        select(&case.p("recard.rete"), PICS, &["--key", &key]),
        select(&case.p("open.rete"), PICS, &[])
    );
}

#[test]
fn keygen_prints_a_usable_key() {
    let a = rete().args(["keygen", "--seal"]).output().unwrap();
    let b = rete().args(["keygen", "--seal"]).output().unwrap();
    assert!(a.status.success());
    let (a, b) = (
        String::from_utf8(a.stdout).unwrap(),
        String::from_utf8(b.stdout).unwrap(),
    );
    assert_eq!(a.trim().len(), 64);
    assert!(a.trim().bytes().all(|c| c.is_ascii_hexdigit()));
    assert_ne!(a, b);
    SealKey::from_file_bytes(a.as_bytes()).unwrap();
    assert!(!rete().arg("keygen").output().unwrap().status.success());
}

/// A sealed item whose bytes changed does not open: the run fails, naming the
/// item, and the answer holds the sealed term, never other bytes.
#[test]
fn a_damaged_item_fails_the_run_by_name() {
    let case = Case::new();
    let key = case.key();
    let bytes = case.ok(
        "in.nq",
        "sealed.rete",
        &["--no-pyramid", "--seal-key", &key],
    );
    let r = rete_core::SliceReader::new(&bytes);
    let (h, root) = rete_core::v06::open::read_front(&r).unwrap();
    let blob = root
        .section(rete_core::v06::kind::BLOB_DATA)
        .unwrap()
        .abs(&h)
        .unwrap();
    let mut bad = bytes.clone();
    // inside the second item's ciphertext
    bad[blob.offset as usize + 60] ^= 0x01;
    std::fs::write(case.p("bad.rete"), &bad).unwrap();
    let o = sparql(&case.p("bad.rete"), PICS, &["--key", &key]);
    assert!(!o.status.success());
    assert!(
        stderr(&o).contains("sealed item at slot 0 offset"),
        "{}",
        stderr(&o)
    );
    let out = String::from_utf8_lossy(&o.stdout);
    assert!(
        out.contains(SEALED),
        "the damaged value stays a sealed term"
    );
    // verify with the key names it too
    let v = rete()
        .arg("verify")
        .arg(case.p("bad.rete"))
        .args(["--key", &key])
        .output()
        .unwrap();
    assert!(!v.status.success());
}
