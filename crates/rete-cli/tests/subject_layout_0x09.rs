//! `--subject-layout shape` (format 0x09 prototype, experimental) through the
//! CLI: `build` in RAM and `convert` of a 0x08 file write the shape order,
//! `verify` checks it against SPO, a 0x09 file converted again keeps it, the
//! answers do not change, and the memory-bounded paths refuse the switch by
//! name.

mod common;

use std::path::Path;

use common::{json, rete};

/// Three record kinds, a few rare predicates, one big subject and a named
/// graph.
fn nquads() -> String {
    let mut s = String::new();
    for i in 0..3_000u64 {
        let subj = format!("<http://ex/r/{:06}>", (i * 7919) % 100_003);
        let class = ["A", "B", "C"][(i % 3) as usize];
        s.push_str(&format!(
            "{subj} <http://www.w3.org/1999/02/22-rdf-syntax-ns#type> <http://ex/C{class}> .\n"
        ));
        s.push_str(&format!("{subj} <http://ex/name> \"n{i}\" .\n"));
        if i % 3 != 2 {
            s.push_str(&format!(
                "{subj} <http://ex/v> <http://ex/o/{}> .\n",
                i % 50
            ));
        }
        if i % 3 == 1 {
            for k in 0..(1 + i % 4) {
                s.push_str(&format!(
                    "{subj} <http://ex/cites> <http://ex/o/{}> .\n",
                    (i + k) % 60
                ));
            }
        }
        if i % 500 == 7 {
            s.push_str(&format!("{subj} <http://ex/rare/{i}> \"x\" .\n"));
        }
        if i % 10 == 0 {
            s.push_str(&format!(
                "{subj} <http://ex/name> \"g{i}\" <http://ex/g> .\n"
            ));
        }
    }
    for k in 0..4_000u64 {
        s.push_str(&format!("<http://ex/big> <http://ex/item> \"{k}\" .\n"));
    }
    s
}

fn rows(f: &Path, q: &str) -> Vec<String> {
    let v = json(rete().arg("sparql").arg(f).arg(q).arg("--json"));
    let mut r: Vec<String> = v["results"]["bindings"]
        .as_array()
        .unwrap()
        .iter()
        .map(|b| b.to_string())
        .collect();
    r.sort();
    r
}

fn version(f: &Path) -> u8 {
    std::fs::read(f).unwrap()[4]
}

#[test]
fn build_and_convert_write_the_shape_order_and_verify_checks_it() {
    let dir = tempfile::tempdir().unwrap();
    let src = dir.path().join("t.nq");
    std::fs::write(&src, nquads()).unwrap();
    // Small tiles: the big subject goes to the escape region.
    let tiles = ("RETE_TILE_KIB", "4");
    let build = |name: &str, extra: &[&str]| {
        let out = dir.path().join(name);
        rete()
            .env(tiles.0, tiles.1)
            .env("RETE_BUILD_RECORD", "reproducible")
            .env("SOURCE_DATE_EPOCH", "1700000000")
            .arg("build")
            .arg(&src)
            .arg("-o")
            .arg(&out)
            .arg("--no-pyramid")
            .args(extra)
            .assert()
            .success();
        out
    };
    let convert = |from: &Path, name: &str, extra: &[&str]| {
        let out = dir.path().join(name);
        rete()
            .env(tiles.0, tiles.1)
            .arg("convert")
            .arg(from)
            .arg("-o")
            .arg(&out)
            .arg("--no-card-costs")
            .args(extra)
            .assert()
            .success();
        out
    };
    let plain = build("plain.rete", &[]);
    let spo = build("spo.rete", &["--subject-layout", "spo"]);
    let shaped = build("shaped.rete", &["--subject-layout", "shape"]);
    let converted = convert(&plain, "converted.rete", &["--subject-layout", "shape"]);
    let again = convert(&shaped, "again.rete", &[]);
    assert_eq!(version(&plain), 0x08);
    assert!(
        std::fs::read(&plain).unwrap() == std::fs::read(&spo).unwrap(),
        "`--subject-layout spo` is the default"
    );
    for f in [&shaped, &converted, &again] {
        assert_eq!(version(f), 0x09, "{f:?}");
        let out = rete().arg("verify").arg(f).output().unwrap();
        let text = String::from_utf8_lossy(&out.stdout);
        assert!(
            out.status.success() && text.contains("shape order") && text.contains("0x09"),
            "{f:?}: {text}{}",
            String::from_utf8_lossy(&out.stderr)
        );
    }
    rete()
        .args(["verify", "--section", "shape"])
        .arg(&shaped)
        .assert()
        .success();
    let info = rete().arg("info").arg(&shaped).output().unwrap();
    let info = String::from_utf8_lossy(&info.stdout);
    assert!(
        info.contains("shape order (experimental)") && info.contains("shape order  :"),
        "{info}"
    );
    let qs = [
        "SELECT ?s ?p ?o WHERE { ?s ?p ?o }",
        "SELECT ?g ?s ?p ?o WHERE { GRAPH ?g { ?s ?p ?o } }",
        "SELECT ?p ?o WHERE { <http://ex/big> ?p ?o }",
        "SELECT ?c (COUNT(*) AS ?n) WHERE { ?s a ?c } GROUP BY ?c",
    ];
    for q in qs {
        let want = rows(&plain, q);
        assert!(!want.is_empty(), "{q}");
        for f in [&shaped, &converted, &again] {
            assert_eq!(rows(f, q), want, "{q} on {f:?}");
        }
    }

    // A flipped byte in the shape order: verify fails.
    let mut b = std::fs::read(&shaped).unwrap();
    let h = rete_core::v06::Header06::from_bytes(&b).unwrap();
    let r = rete_core::SliceReader::new(&b);
    let (_, root) = rete_core::v06::open::read_front(&r).unwrap();
    let sec = root
        .section(rete_core::v06::kind::SHAPE_DATA)
        .unwrap()
        .abs(&h)
        .unwrap();
    b[(sec.offset + sec.len / 2) as usize] ^= 0x10;
    let bad = dir.path().join("bad.rete");
    std::fs::write(&bad, b).unwrap();
    let out = rete().arg("verify").arg(&bad).output().unwrap();
    assert!(!out.status.success());
    assert!(
        String::from_utf8_lossy(&out.stderr).contains("shape"),
        "{}",
        String::from_utf8_lossy(&out.stderr)
    );
}

#[test]
fn the_memory_bounded_paths_refuse_the_switch() {
    let dir = tempfile::tempdir().unwrap();
    let src = dir.path().join("t.nq");
    std::fs::write(&src, nquads()).unwrap();
    let out = rete()
        .arg("build")
        .arg(&src)
        .arg("-o")
        .arg(dir.path().join("x.rete"))
        .args(["--subject-layout", "shape", "--memory-budget-mb", "64"])
        .output()
        .unwrap();
    let err = String::from_utf8_lossy(&out.stderr);
    assert!(
        !out.status.success() && err.contains("not yet supported with --memory-budget-mb"),
        "{err}"
    );
    assert!(!dir.path().join("x.rete").exists());
}
