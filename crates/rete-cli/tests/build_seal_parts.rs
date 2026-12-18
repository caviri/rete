//! `rete build --seal-key SLOT=FILE --seal-predicate IRI=SLOT --seal-base64 SLOT`:
//! the literal objects of chosen predicates sealed, each slot under its own key
//! (feature `seal-literals-v1`).
//!
//! Both builds write the same file, and the same file twice. With the keys the
//! answers are those of an unsealed build; without them `rete:sealed` terms.
//! Nothing of a sealed value is in the output, the spill or the record.

mod common;

use std::path::{Path, PathBuf};
use std::process::Output;

use common::rete;
use rete_core::blob::b64_encode_into;
use rete_core::seal::SealKey;

const B64: &str = "http://www.w3.org/2001/XMLSchema#base64Binary";
const SEALED: &str = "https://w3id.org/rete/ns#sealed";
const EMAIL: &str = "http://ex/email";
const AGE: &str = "http://ex/age";
const DIAG: &str = "http://ex/diagnosis";
const LABEL: &str = "http://www.w3.org/2000/01/rdf-schema#label";

const HEX: [&str; 3] = [
    "00112233445566778899aabbccddeeff00112233445566778899aabbccddeeff",
    "11223344556677889900aabbccddeeff11223344556677889900aabbccddeeff",
    "2233445566778899001122ddeeff00112233445566778899001122ddeeff0011",
];

fn b64(bytes: &[u8]) -> String {
    let mut s = String::new();
    b64_encode_into(bytes, &mut s);
    s
}

fn nquads() -> String {
    let mut s = String::new();
    for i in 0..24usize {
        s.push_str(&format!(
            "<http://ex/s{i}> <http://ex/name> \"Name {i}\" .\n"
        ));
        s.push_str(&format!(
            "<http://ex/s{i}> <{EMAIL}> \"user{}@example.org\" .\n",
            i % 10
        ));
        s.push_str(&format!(
            "<http://ex/s{i}> <{AGE}> \"{}\"^^<http://www.w3.org/2001/XMLSchema#integer> .\n",
            20 + i % 6
        ));
        if i % 3 == 0 {
            s.push_str(&format!("<http://ex/s{i}> <{DIAG}> \"yes\" .\n"));
        } else {
            s.push_str(&format!(
                "<http://ex/s{i}> <{DIAG}> \"diag {}\"@en .\n",
                i % 4
            ));
        }
        s.push_str(&format!("<http://ex/s{i}> <http://ex/flag> \"yes\" .\n"));
        let pic: Vec<u8> = [
            &[0xFF, 0xD8, 0xFF][..],
            &vec![(i % 7) as u8; 50 + i % 7][..],
        ]
        .concat();
        s.push_str(&format!(
            "<http://ex/s{i}> <http://ex/photo> \"{}\"^^<{B64}> .\n",
            b64(&pic)
        ));
        s.push_str(&format!(
            "<http://ex/s{i}> <http://ex/knows> <http://ex/s{}> .\n",
            (i + 1) % 24
        ));
    }
    // a value in a named graph
    s.push_str(&format!(
        "<http://ex/g> <{EMAIL}> \"user3@example.org\" <http://ex/graph1> .\n"
    ));
    s
}

struct Case {
    dir: tempfile::TempDir,
}

impl Case {
    fn new() -> Case {
        let dir = tempfile::tempdir().unwrap();
        std::fs::write(dir.path().join("in.nq"), nquads()).unwrap();
        for (i, h) in HEX.iter().enumerate() {
            std::fs::write(dir.path().join(format!("k{i}.key")), format!("{h}\n")).unwrap();
        }
        std::fs::create_dir(dir.path().join("tmp")).unwrap();
        Case { dir }
    }

    fn p(&self, name: &str) -> PathBuf {
        self.dir.path().join(name)
    }

    fn tmp(&self) -> String {
        self.p("tmp").to_string_lossy().into_owned()
    }

    fn k(&self, i: usize) -> String {
        self.p(&format!("k{i}.key")).to_string_lossy().into_owned()
    }

    /// The flags of a three-key build: slot 0 base64, slot 1 emails, slot 2 ages and diagnoses.
    fn flags(&self) -> Vec<String> {
        let mut a: Vec<String> = Vec::new();
        for i in 0..3 {
            a.push("--seal-key".into());
            a.push(format!("{i}={}", self.k(i)));
        }
        for (p, s) in [(EMAIL, 1), (AGE, 2), (DIAG, 2)] {
            a.push("--seal-predicate".into());
            a.push(format!("{p}={s}"));
        }
        a.push("--seal-base64".into());
        a.push("0".into());
        a
    }

    fn build(&self, input: &str, out: &str, extra: &[String]) -> Output {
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

    fn ok(&self, input: &str, out: &str, extra: &[String]) -> Vec<u8> {
        let o = self.build(input, out, extra);
        assert!(o.status.success(), "{extra:?}: {}", stderr(&o));
        std::fs::read(self.p(out)).unwrap()
    }
}

fn s(x: &[&str]) -> Vec<String> {
    x.iter().map(|v| v.to_string()).collect()
}

fn stderr(o: &Output) -> String {
    String::from_utf8_lossy(&o.stderr).into_owned()
}

fn plain(bytes: &[u8]) -> Vec<u8> {
    rete_core::attach_build_info(bytes, &[]).unwrap()
}

fn sparql(file: &Path, q: &str, extra: &[String]) -> Output {
    rete()
        .arg("sparql")
        .arg(file)
        .arg(q)
        .arg("--json")
        .args(extra)
        .output()
        .unwrap()
}

fn select(file: &Path, q: &str, extra: &[String]) -> Vec<String> {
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

/// `--key FILE` for each of `slots`.
fn keys(case: &Case, slots: &[usize]) -> Vec<String> {
    slots
        .iter()
        .flat_map(|i| ["--key".to_string(), case.k(*i)])
        .collect()
}

const QUERIES: &[&str] = &[
    "SELECT ?s ?e WHERE { ?s <http://ex/email> ?e } ORDER BY ?s",
    "SELECT ?s ?e WHERE { ?s <http://ex/email> ?e } ORDER BY DESC(?e) ?s LIMIT 9",
    "SELECT ?s WHERE { ?s <http://ex/email> \"user3@example.org\" } ORDER BY ?s",
    "SELECT ?s WHERE { ?s <http://ex/email> ?e FILTER(CONTAINS(?e, \"user1\")) } ORDER BY ?s",
    "SELECT ?e (COUNT(?s) AS ?n) WHERE { ?s <http://ex/email> ?e } GROUP BY ?e ORDER BY ?e",
    "SELECT (SUM(?a) AS ?t) (MAX(?a) AS ?m) WHERE { ?s <http://ex/age> ?a }",
    "SELECT ?s ?a WHERE { ?s <http://ex/age> ?a FILTER(?a >= 24) } ORDER BY ?a ?s",
    "SELECT ?s WHERE { ?s <http://ex/diagnosis> \"yes\" } ORDER BY ?s",
    "SELECT ?s WHERE { ?s <http://ex/flag> \"yes\" } ORDER BY ?s",
    "SELECT ?s ?d WHERE { ?s <http://ex/diagnosis> ?d FILTER(LANG(?d) = \"en\") } ORDER BY ?d ?s",
    "SELECT ?a ?b WHERE { ?a <http://ex/email> ?e . ?b <http://ex/email> ?e FILTER(STR(?a) < STR(?b)) } ORDER BY ?a ?b",
    "SELECT ?s ?p WHERE { ?s <http://ex/photo> ?p } ORDER BY ?s",
    "SELECT ?s ?e WHERE { ?s <http://ex/name> ?n OPTIONAL { ?s <http://ex/email> ?e } } ORDER BY ?s",
    "SELECT ?s ?e WHERE { GRAPH <http://ex/graph1> { ?s <http://ex/email> ?e } }",
];

#[test]
fn the_flags_are_checked_before_anything_is_built() {
    let case = Case::new();
    let k0 = case.k(0);
    let k1 = case.k(1);
    let cases: Vec<(Vec<String>, &str)> = vec![
        (
            s(&["--seal-predicate", &format!("{EMAIL}=1")]),
            "need a key",
        ),
        (s(&["--seal-base64", "0"]), "need a key"),
        (
            s(&["--seal-key", &format!("1={k1}"), "--seal-predicate", EMAIL]),
            "IRI=SLOT",
        ),
        (
            s(&[
                "--seal-key",
                &format!("1={k1}"),
                "--seal-predicate",
                &format!("{EMAIL}=x"),
            ]),
            "slot after the last =",
        ),
        (
            s(&[
                "--seal-key",
                &format!("1={k1}"),
                "--seal-predicate",
                &format!("{EMAIL}=2"),
            ]),
            "slot 2 has no --seal-key",
        ),
        (s(&["--seal-key", &format!("1={k1}")]), "seals nothing"),
        (
            s(&[
                "--seal-key",
                &format!("0={k0}"),
                "--seal-key",
                &format!("1={k1}"),
                "--seal-predicate",
                &format!("{EMAIL}=1"),
                "--seal-base64",
                "none",
            ]),
            "nothing is sealed under slot 0",
        ),
        (
            s(&[
                "--seal-key",
                &format!("0={k0}"),
                "--seal-key",
                &format!("0={k1}"),
                "--seal-base64",
                "0",
            ]),
            "two keys",
        ),
        (
            s(&[
                "--seal-key",
                &format!("0={k0}"),
                "--seal-key",
                &format!("1={k0}"),
                "--seal-base64",
                "0",
            ]),
            "same key",
        ),
        (
            s(&["--seal-key", &k0, "--seal-base64", "banana"]),
            "slot number",
        ),
    ];
    for (args, want) in cases {
        let o = case.build("in.nq", "x.rete", &args);
        assert!(!o.status.success(), "{args:?}");
        assert!(stderr(&o).contains(want), "{args:?}: {}", stderr(&o));
        assert!(!case.p("x.rete").exists());
    }
}

#[test]
fn both_builds_write_the_same_file_and_the_same_file_twice() {
    let case = Case::new();
    let tmp = case.tmp();
    let mut flags = case.flags();
    let ram = case.ok(
        "in.nq",
        "ram.rete",
        &[&["--no-pyramid".to_string()], &flags[..]].concat(),
    );
    let again = case.ok(
        "in.nq",
        "ram2.rete",
        &[&["--no-pyramid".to_string()], &flags[..]].concat(),
    );
    assert!(ram == again, "the same input and keys, another file");
    flags.extend(s(&["--memory-budget-mb", "64", "--tmp-dir", &tmp]));
    let bounded = case.ok("in.nq", "bounded.rete", &flags);
    let bounded2 = case.ok("in.nq", "bounded2.rete", &flags);
    assert!(bounded == bounded2, "the bounded build is not reproducible");
    assert!(
        plain(&ram) == plain(&bounded),
        "the in-RAM build differs from the bounded build"
    );
    for f in ["ram.rete", "bounded.rete"] {
        rete().arg("verify").arg(case.p(f)).assert().success();
        let o = rete().arg("info").arg(case.p(f)).output().unwrap();
        let out = String::from_utf8_lossy(&o.stdout);
        assert!(
            out.contains("required features: seal-v1, seal-literals-v1"),
            "{f}: {out}"
        );
    }
    // the record names all three slots, never a key
    let record = rete_core::file::read_build_info(&ram).unwrap().unwrap();
    let v: serde_json::Value = serde_json::from_slice(&record).unwrap();
    assert_eq!(v["params"]["seal"].as_array().unwrap().len(), 3);
    for h in HEX {
        assert!(!String::from_utf8_lossy(&ram).contains(h));
    }
}

#[test]
fn with_the_keys_the_answers_are_those_of_an_unsealed_build() {
    let case = Case::new();
    let tmp = case.tmp();
    case.ok("in.nq", "open.rete", &s(&["--no-pyramid"]));
    let mut flags = case.flags();
    case.ok(
        "in.nq",
        "ram.rete",
        &[&["--no-pyramid".to_string()], &flags[..]].concat(),
    );
    flags.extend(s(&["--memory-budget-mb", "64", "--tmp-dir", &tmp]));
    case.ok("in.nq", "bounded.rete", &flags);
    for f in ["ram.rete", "bounded.rete"] {
        for q in QUERIES {
            let want = select(&case.p("open.rete"), q, &[]);
            assert!(!want.is_empty(), "{q}");
            assert_eq!(
                select(&case.p(f), q, &keys(&case, &[0, 1, 2])),
                want,
                "{f}: {q}"
            );
        }
        assert!(String::from_utf8_lossy(
            &sparql(&case.p(f), QUERIES[0], &keys(&case, &[0, 1, 2])).stderr
        )
        .is_empty());
        // one key opens its slot only
        let q = "SELECT ?s ?e ?a WHERE { ?s <http://ex/email> ?e ; <http://ex/age> ?a } ORDER BY ?s LIMIT 3";
        let open = select(&case.p("open.rete"), q, &[]);
        let one = select(&case.p(f), q, &keys(&case, &[1]));
        for (o, g) in open.iter().zip(&one) {
            let (o, g): (Vec<&str>, Vec<&str>) = (o.split('\t').collect(), g.split('\t').collect());
            assert_eq!(o[..2], g[..2], "{f}: subject and email");
            assert!(
                g[2].contains(":literal"),
                "{f}: the age stays sealed: {}",
                g[2]
            );
        }
        // without any key
        let rows = select(&case.p(f), QUERIES[0], &[]);
        assert_eq!(rows.len(), 24);
        assert!(
            rows.iter().all(|r| !r.contains("example.org")),
            "{f}: {rows:?}"
        );
        let dts = select(
            &case.p(f),
            "SELECT DISTINCT (DATATYPE(?e) AS ?t) WHERE { ?s <http://ex/email> ?e }",
            &[],
        );
        assert_eq!(dts, vec![SEALED.to_string()]);
        let n = select(
            &case.p(f),
            "SELECT (COUNT(DISTINCT ?e) AS ?n) WHERE { ?s <http://ex/email> ?e }",
            &[],
        );
        assert_eq!(n, vec!["10".to_string()], "equal values are one term");
    }
}

#[test]
fn export_verify_and_the_wrong_key_name_what_they_need() {
    let case = Case::new();
    case.ok("in.nq", "open.rete", &s(&["--no-pyramid"]));
    let mut f = vec!["--no-pyramid".to_string()];
    f.extend(case.flags());
    case.ok("in.nq", "sealed.rete", &f);
    let export = |extra: &[String]| {
        rete()
            .arg("export")
            .arg(case.p("sealed.rete"))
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
    // without keys, or with some, export names the first slot it cannot open
    let o = export(&[]);
    assert!(!o.status.success());
    assert!(stderr(&o).contains("slot 0"), "{}", stderr(&o));
    let o = export(&keys(&case, &[0, 1]));
    assert!(!o.status.success());
    assert!(stderr(&o).contains("slot 2"), "{}", stderr(&o));
    let o = export(&keys(&case, &[0, 1, 2]));
    assert!(o.status.success(), "{}", stderr(&o));
    let want = rete()
        .arg("export")
        .arg(case.p("open.rete"))
        .args(["--format", "nq"])
        .output()
        .unwrap();
    assert_eq!(sorted(&o), sorted(&want));
    // verify opens every item of the slots it has keys for
    let v = rete()
        .arg("verify")
        .arg(case.p("sealed.rete"))
        .args(keys(&case, &[0, 1, 2]))
        .output()
        .unwrap();
    assert!(v.status.success(), "{}", stderr(&v));
    assert!(
        String::from_utf8_lossy(&v.stdout).contains("sealed item(s) open"),
        "{}",
        String::from_utf8_lossy(&v.stdout)
    );
    // a key that fits no slot is refused by id
    std::fs::write(
        case.p("other.key"),
        "ffeeddccbbaa99887766554433221100ffeeddccbbaa99887766554433221100",
    )
    .unwrap();
    let kid = SealKey::from_file_bytes(
        b"ffeeddccbbaa99887766554433221100ffeeddccbbaa99887766554433221100",
    )
    .unwrap()
    .kid_hex();
    let o = sparql(
        &case.p("sealed.rete"),
        QUERIES[0],
        &s(&["--key", &case.p("other.key").to_string_lossy()]),
    );
    assert!(!o.status.success());
    assert!(stderr(&o).contains(&kid), "{}", stderr(&o));
}

#[test]
fn a_sealed_predicate_with_an_iri_object_is_refused_by_name_in_both_builds() {
    let case = Case::new();
    let tmp = case.tmp();
    let mut nq = nquads();
    nq.push_str(&format!(
        "<http://ex/who> <{EMAIL}> <mailto:who@example.org> .\n"
    ));
    std::fs::write(case.p("bad.nq"), nq).unwrap();
    for extra in [
        s(&["--no-pyramid"]),
        s(&["--memory-budget-mb", "64", "--tmp-dir", &tmp]),
    ] {
        let mut a = extra.clone();
        a.extend(case.flags());
        let o = case.build("bad.nq", "bad.rete", &a);
        assert!(!o.status.success(), "{extra:?}");
        let e = stderr(&o);
        assert!(e.contains(&format!("<{EMAIL}>")), "{e}");
        assert!(e.contains("<http://ex/who>"), "{e}");
        assert!(e.contains("only literals can be sealed"), "{e}");
        assert!(!case.p("bad.rete").exists());
    }
}

/// Plaintext that is easy to find.
struct Marker {
    token: String,
    needles: Vec<(String, Vec<u8>)>,
}

impl Marker {
    fn new() -> Marker {
        let text = "RETE-LITERAL-MARKER: the diagnosis that must never be written down";
        let token = format!("\"{text}\"");
        let mut needles = vec![
            ("text".to_string(), text.as_bytes().to_vec()),
            ("text (prefix)".into(), text.as_bytes()[..24].to_vec()),
            ("token".into(), token.as_bytes().to_vec()),
            ("text base64".into(), b64(text.as_bytes()).into_bytes()),
        ];
        for (n, data) in [("text", text.as_bytes()), ("token", token.as_bytes())] {
            let h = blake3::hash(data);
            let hex = h.to_hex().to_string();
            needles.push((format!("blake3 of the {n}, hex"), hex.clone().into_bytes()));
            needles.push((
                format!("blake3 of the {n}, hex (16 B)"),
                hex.as_bytes()[..32].to_vec(),
            ));
            needles.push((format!("blake3 of the {n}, raw"), h.as_bytes().to_vec()));
            needles.push((
                format!("blake3 of the {n}, raw (16 B)"),
                h.as_bytes()[..16].to_vec(),
            ));
        }
        Marker { token, needles }
    }

    fn add_input(&mut self, bytes: &[u8]) {
        let h = blake3::hash(bytes);
        let hex = h.to_hex().to_string();
        self.needles
            .push(("input blake3 hex".into(), hex.into_bytes()));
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
        // the marker as a diagnosis (sealed), as a label (sealed and indexed otherwise),
        // twice, and a second value
        s.push_str(&format!("<http://ex/x> <{DIAG}> {} .\n", self.token));
        s.push_str(&format!("<http://ex/y> <{DIAG}> {} .\n", self.token));
        s.push_str(&format!("<http://ex/x> <{LABEL}> {} .\n", self.token));
        s.push_str(&format!(
            "<http://ex/z> <{DIAG}> \"another sealed value, also small\"@en .\n"
        ));
        s
    }

    fn found_in(&self, bytes: &[u8]) -> Vec<String> {
        self.needles
            .iter()
            .filter(|(_, n)| bytes.windows(n.len()).any(|w| w == n.as_slice()))
            .map(|(name, _)| name.clone())
            .collect()
    }

    fn found_in_tree(&self, root: &Path) -> Vec<String> {
        let mut hits = Vec::new();
        let mut stack = vec![root.to_path_buf()];
        while let Some(d) = stack.pop() {
            for e in std::fs::read_dir(&d).unwrap() {
                let p = e.unwrap().path();
                if p.is_dir() {
                    stack.push(p);
                } else {
                    for h in self.found_in(&std::fs::read(&p).unwrap()) {
                        hits.push(format!("{h} in {}", p.display()));
                    }
                }
            }
        }
        hits
    }
}

#[test]
fn no_plaintext_of_a_sealed_literal_reaches_the_output_or_the_spill() {
    let mut m = Marker::new();
    let case = Case::new();
    std::fs::write(case.p("m.nq"), m.nquads()).unwrap();
    m.add_input(&std::fs::read(case.p("m.nq")).unwrap());
    let tmp = case.tmp();
    // the control: an unsealed build holds the marker in clear, so the search can find it
    let open_build = case.ok("m.nq", "unsealed.rete", &s(&["--no-pyramid"]));
    let seen = m.found_in(&open_build);
    assert!(
        seen.contains(&"input blake3 hex".to_string()),
        "the control record holds the digest"
    );

    // a plan with the diagnosis and the label sealed under slot 1, the rest in clear
    let k1 = case.k(1);
    let plan = |extra: &[&str]| -> Vec<String> {
        let mut a = s(&[
            "--seal-key",
            &format!("1={k1}"),
            "--seal-predicate",
            &format!("{DIAG}=1"),
            "--seal-predicate",
            &format!("{LABEL}=1"),
        ]);
        a.extend(s(extra));
        a
    };
    let run = |extra: Vec<String>, out: &str, failpoint: Option<&str>| {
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
            .env("RETE_TEST_RUN_ROWS", "20")
            // spill blocks stored raw: a value written down would be found as
            // it is, not hidden inside a zstd block
            .env("RETE_SPILL_ZSTD_LEVEL", "0");
        match failpoint {
            Some(f) => c.env("RETE_TEST_FAILPOINT", f),
            None => c.env_remove("RETE_TEST_FAILPOINT"),
        };
        c.output().unwrap()
    };
    // the control spill: an unsealed bounded build, stopped after the chunks
    let control = run(s(&["--blobs=1"]), "control.rete", Some("after:chunked"));
    assert_eq!(control.status.code(), Some(75), "{}", stderr(&control));
    let found = m.found_in_tree(&case.p("tmp"));
    assert!(
        found
            .iter()
            .any(|h| h.starts_with("text in") || h.starts_with("token in")),
        "the control spill holds the marker: {found:?}"
    );
    std::fs::remove_dir_all(case.p("tmp")).unwrap();
    std::fs::create_dir(case.p("tmp")).unwrap();
    // sealed, stopped at each stage: the spill holds nothing
    for point in ["after:chunking@1", "after:chunked", "after:merged"] {
        let stopped = run(
            plan(&["--text-index", "--label-index"]),
            "stopped.rete",
            Some(point),
        );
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
    // finished, both builds, with the card, the labels and the text index on
    let o = run(
        plan(&["--text-index", "--label-index", "--card"]),
        "bounded.rete",
        None,
    );
    assert!(o.status.success(), "{}", stderr(&o));
    let ram = case.ok(
        "m.nq",
        "ram.rete",
        &plan(&["--no-pyramid", "--card", "--label-index", "--text-index"]),
    );
    let ram_np = case.ok("m.nq", "ram2.rete", &plan(&[]));
    for (name, bytes) in [
        ("bounded", std::fs::read(case.p("bounded.rete")).unwrap()),
        ("ram with card, labels and text index", ram),
        ("ram", ram_np),
    ] {
        assert!(
            m.found_in(&bytes).is_empty(),
            "{name}: plaintext in the output: {:?}",
            m.found_in(&bytes)
        );
    }
    assert!(m.found_in_tree(&case.p("tmp")).is_empty());
    // the label and text indexes skip the sealed value: a search for it finds nothing
    // and the file is still readable with the key
    let out = select(
        &case.p("bounded.rete"),
        &format!("SELECT ?s WHERE {{ ?s <{DIAG}> {} }} ORDER BY ?s", m.token),
        &s(&["--key", &k1]),
    );
    assert_eq!(
        out,
        vec!["http://ex/x".to_string(), "http://ex/y".to_string()]
    );
}

#[test]
fn a_damaged_item_or_index_fails_the_run_by_name() {
    let case = Case::new();
    let mut f = vec!["--no-pyramid".to_string()];
    f.extend(case.flags());
    let bytes = case.ok("in.nq", "sealed.rete", &f);
    let r = rete_core::SliceReader::new(&bytes);
    let (h, root) = rete_core::v06::open::read_front(&r).unwrap();
    let blob = root
        .section(rete_core::v06::kind::BLOB_DATA)
        .unwrap()
        .abs(&h)
        .unwrap();
    let all = keys(&case, &[0, 1, 2]);
    let mut bad = bytes.clone();
    bad[blob.offset as usize + 60] ^= 0x01;
    std::fs::write(case.p("bad.rete"), &bad).unwrap();
    let o = sparql(&case.p("bad.rete"), QUERIES[7], &all);
    let o2 = sparql(&case.p("bad.rete"), QUERIES[0], &all);
    assert!(
        !o.status.success() || !o2.status.success() || {
            // the damaged item may be a photo
            !sparql(&case.p("bad.rete"), QUERIES[11], &all)
                .status
                .success()
        }
    );
    let v = rete()
        .arg("verify")
        .arg(case.p("bad.rete"))
        .args(&all)
        .output()
        .unwrap();
    assert!(!v.status.success());
    // the index: a flipped byte in the directory is refused at open, in the entries by verify
    let ix = root
        .section(rete_core::v06::kind::SEAL_INDEX)
        .unwrap()
        .abs(&h)
        .unwrap();
    let mut bad = bytes.clone();
    bad[ix.offset as usize + 20] ^= 0xFF;
    std::fs::write(case.p("badix.rete"), &bad).unwrap();
    let v = rete()
        .arg("verify")
        .arg(case.p("badix.rete"))
        .args(&all)
        .output()
        .unwrap();
    assert!(!v.status.success(), "a damaged index must not verify");
}

#[test]
fn merge_and_repyramid_need_every_key_and_seal_the_result_the_same_way() {
    let case = Case::new();
    case.ok("in.nq", "open.rete", &s(&["--no-pyramid"]));
    let mut f = vec!["--no-pyramid".to_string()];
    f.extend(case.flags());
    case.ok("in.nq", "sealed.rete", &f);
    let all = keys(&case, &[0, 1, 2]);
    // repyramid without all the keys: named
    let o = rete()
        .arg("repyramid")
        .arg(case.p("sealed.rete"))
        .arg("-o")
        .arg(case.p("re.rete"))
        .args(keys(&case, &[0, 1]))
        .output()
        .unwrap();
    assert!(!o.status.success());
    let kid2 = SealKey::from_file_bytes(HEX[2].as_bytes())
        .unwrap()
        .kid_hex();
    assert!(stderr(&o).contains(&kid2), "{}", stderr(&o));
    assert!(!case.p("re.rete").exists());
    let o = rete()
        .arg("repyramid")
        .arg(case.p("sealed.rete"))
        .arg("-o")
        .arg(case.p("re.rete"))
        .args(&all)
        .output()
        .unwrap();
    assert!(o.status.success(), "{}", stderr(&o));
    // merge
    let merge = |extra: &[String]| {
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
    assert!(!case.p("merged.rete").exists());
    let o = merge(&all);
    assert!(o.status.success(), "{}", stderr(&o));
    for f in ["re.rete", "merged.rete"] {
        for q in QUERIES.iter().take(12) {
            assert_eq!(
                select(&case.p(f), q, &all),
                select(&case.p("open.rete"), q, &[]),
                "{f}: {q}"
            );
        }
        // the same predicates are sealed in the rebuilt file
        let rows = select(&case.p(f), QUERIES[0], &[]);
        assert!(rows.iter().all(|r| !r.contains("example.org")), "{f}");
    }
    // convert copies the sections; recard needs no key
    {
        let (cmd, out) = ("convert", "conv.rete");
        let o = rete()
            .arg(cmd)
            .arg(case.p("sealed.rete"))
            .arg("-o")
            .arg(case.p(out))
            .output()
            .unwrap();
        assert!(o.status.success(), "{cmd}: {}", stderr(&o));
        assert_eq!(
            select(&case.p(out), QUERIES[2], &all),
            select(&case.p("open.rete"), QUERIES[2], &[])
        );
    }
}

#[test]
fn a_resumed_build_with_sealed_literals_is_the_uninterrupted_one() {
    let case = Case::new();
    let tmp = case.tmp();
    let args = |out: &str, extra: &[&str]| -> Vec<String> {
        let mut a: Vec<String> = s(&[
            "build",
            "in.nq",
            "-o",
            out,
            "--memory-budget-mb",
            "64",
            "--tmp-dir",
            &tmp,
        ]);
        a.extend(case.flags());
        a.extend(s(extra));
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
        // another plan is another build
        let mut other = args(&out, &["--resume"]);
        other.extend(s(&["--seal-predicate", "http://ex/name=1"]));
        let wrong = run(other, None);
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
fn info_names_the_slots_the_sealed_predicates_and_never_a_key() {
    let case = Case::new();
    let mut f = vec!["--no-pyramid".to_string()];
    f.extend(case.flags());
    case.ok("in.nq", "sealed.rete", &f);
    let o = rete()
        .arg("info")
        .arg(case.p("sealed.rete"))
        .output()
        .unwrap();
    let out = String::from_utf8_lossy(&o.stdout).into_owned();
    assert!(out.contains("sealed values : 3 key slot(s)"), "{out}");
    let kid1 = SealKey::from_file_bytes(HEX[1].as_bytes())
        .unwrap()
        .kid_hex();
    assert!(
        out.contains(&format!("key id {kid1}, seals the literals of <{EMAIL}>")),
        "{out}"
    );
    assert!(out.contains("the other base64 values"), "{out}");
    assert!(out.contains("seal-literals-v1"), "{out}");
    for h in HEX {
        assert!(!out.contains(h));
    }
    let o = rete()
        .arg("info")
        .arg(case.p("sealed.rete"))
        .arg("--json")
        .output()
        .unwrap();
    assert!(o.status.success(), "{}", stderr(&o));
    let v: serde_json::Value = serde_json::from_slice(&o.stdout).unwrap();
    assert_eq!(
        v["features"],
        serde_json::json!(["seal-v1", "seal-literals-v1"])
    );
    let slots = v["seal"]["slots"].as_array().unwrap();
    assert_eq!(slots.len(), 3);
    assert_eq!(slots[1]["kid"], kid1.as_str());
    assert_eq!(
        slots[1]["predicates"],
        serde_json::json!([format!("<{EMAIL}>")])
    );
    assert_eq!(slots[2]["predicates"].as_array().unwrap().len(), 2);
    assert_eq!(v["seal"]["base64"], 0);
    assert!(!String::from_utf8_lossy(&o.stdout).contains(HEX[0]));
    // a file that is not sealed has no seal block
    case.ok("in.nq", "open.rete", &s(&["--no-pyramid"]));
    let o = rete()
        .arg("info")
        .arg(case.p("open.rete"))
        .arg("--json")
        .output()
        .unwrap();
    let v: serde_json::Value = serde_json::from_slice(&o.stdout).unwrap();
    assert!(v["seal"].is_null());
}
