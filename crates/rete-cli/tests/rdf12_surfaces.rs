//! RDF 1.2 and SPARQL 1.2 are the default reading everywhere in the CLI: files,
//! queries, updates, result formats. `--quoted-triple-syntax rdf-star` (and
//! `VERSION "1.1"` in a query) is the way back for files built the RDF-star way.

mod common;

use common::rete;

const TTL12: &str = concat!(
    "VERSION \"1.2\"\n",
    "@prefix : <http://ex/> .\n",
    ":a :b :c .\n",
    "<< :a :b :c >> :src :w1 .\n",
    ":a :b :d {| :src :w2 |} .\n",
    ":s :label \"abc\"@ar--rtl .\n",
    ":holder :states <<( :a :b :c )>> .\n",
);

fn build_ttl(
    dir: &tempfile::TempDir,
    name: &str,
    text: &str,
    extra: &[&str],
) -> std::path::PathBuf {
    let src = dir.path().join(format!("{name}.ttl"));
    std::fs::write(&src, text).unwrap();
    let out = dir.path().join(format!("{name}.rete"));
    common::build(&src, &out, extra);
    out
}

/// (stdout, stderr) of `rete sparql file query args…`, which must succeed.
fn sparql(file: &std::path::Path, query: &str, args: &[&str]) -> (String, String) {
    let out = rete()
        .arg("sparql")
        .arg(file)
        .arg(query)
        .args(args)
        .output()
        .unwrap();
    assert!(
        out.status.success(),
        "{query}: {}",
        String::from_utf8_lossy(&out.stderr)
    );
    (
        String::from_utf8(out.stdout).unwrap(),
        String::from_utf8(out.stderr).unwrap(),
    )
}

#[test]
fn sparql12_reifiers_and_annotations_are_the_default_query_reading() {
    let dir = tempfile::tempdir().unwrap();
    let f = build_ttl(&dir, "r12", TTL12, &[]);
    let p = "PREFIX : <http://ex/> ";
    // `<< s p o >>` finds the reifier's annotation.
    let (out, err) = sparql(
        &f,
        &format!("{p}SELECT ?w WHERE {{ << :a :b :c >> :src ?w }}"),
        &[],
    );
    assert!(out.contains("<http://ex/w1>"), "{out}");
    assert!(err.contains("1 solution"), "{err}");
    // So does the annotation syntax, on both annotated statements.
    let (out, _) = sparql(
        &f,
        &format!("{p}SELECT ?c ?w WHERE {{ :a :b ?c {{| :src ?w |}} }}"),
        &[],
    );
    assert!(
        out.contains("<http://ex/w1>") && out.contains("<http://ex/w2>"),
        "{out}"
    );
    // A named reifier is a variable like any other.
    let (out, _) = sparql(
        &f,
        &format!("{p}SELECT ?r WHERE {{ :a :b :d ~ ?r . ?r :src :w2 }}"),
        &[],
    );
    assert!(out.contains("?r=_:"), "{out}");
    // The RDF-star reading looks for a quoted triple as a subject: none here.
    let (_, err) = sparql(
        &f,
        &format!("{p}SELECT ?w WHERE {{ << :a :b :c >> :src ?w }}"),
        &["--quoted-triple-syntax", "rdf-star"],
    );
    assert!(err.contains("0 solution"), "{err}");
    // ... but a triple term is a triple term under both.
    let q = format!("{p}SELECT ?h WHERE {{ ?h :states <<( :a :b :c )>> }}");
    for args in [&[][..], &["--quoted-triple-syntax", "rdf-star"][..]] {
        let (out, _) = sparql(&f, &q, args);
        assert!(out.contains("<http://ex/holder>"), "{args:?}: {out}");
    }
    // A bad value is refused by name.
    let out = rete()
        .arg("sparql")
        .arg(&f)
        .arg("ASK {}")
        .args(["--quoted-triple-syntax", "turtle"])
        .output()
        .unwrap();
    assert!(!out.status.success());
}

#[test]
fn rdf_star_files_are_read_with_the_flag_or_version_1_1() {
    let dir = tempfile::tempdir().unwrap();
    let f = build_ttl(
        &dir,
        "star",
        "@prefix : <http://ex/> .\n<< :a :b :c >> :src :w1 .\n",
        &["--quoted-triple-syntax", "rdf-star"],
    );
    let q = "PREFIX : <http://ex/> SELECT ?w WHERE { << :a :b :c >> :src ?w }";
    // Default: a reifier pattern, which an RDF-star file does not hold.
    let (_, err) = sparql(&f, q, &[]);
    assert!(err.contains("0 solution"), "{err}");
    let (out, _) = sparql(&f, q, &["--quoted-triple-syntax", "rdf-star"]);
    assert!(out.contains("<http://ex/w1>"), "{out}");
    let (out, _) = sparql(&f, &format!("VERSION \"1.1\" {q}"), &[]);
    assert!(out.contains("<http://ex/w1>"), "{out}");
    // A `VERSION` after the prefixes counts too.
    let (out, _) = sparql(
        &f,
        "PREFIX : <http://ex/> VERSION \"1.1\" SELECT ?w WHERE { << :a :b :c >> :src ?w }",
        &[],
    );
    assert!(out.contains("<http://ex/w1>"), "{out}");
}

#[test]
fn results_carry_directions_and_triple_terms_the_sparql12_way() {
    let dir = tempfile::tempdir().unwrap();
    let f = build_ttl(&dir, "r12", TTL12, &[]);
    let p = "PREFIX : <http://ex/> ";
    let (out, _) = sparql(
        &f,
        &format!("{p}SELECT ?l (LANGDIR(?l) AS ?d) (LANG(?l) AS ?t) WHERE {{ :s :label ?l }}"),
        &["--json"],
    );
    let doc: serde_json::Value = serde_json::from_str(&out).unwrap();
    let b = &doc["results"]["bindings"][0];
    assert_eq!(b["l"]["xml:lang"], "ar", "{out}");
    assert_eq!(b["l"]["its:dir"], "rtl", "{out}");
    assert_eq!(b["d"]["value"], "rtl");
    assert_eq!(b["t"]["value"], "ar");
    let (out, _) = sparql(
        &f,
        &format!("{p}SELECT ?t WHERE {{ :holder :states ?t }}"),
        &["--json"],
    );
    let doc: serde_json::Value = serde_json::from_str(&out).unwrap();
    let t = &doc["results"]["bindings"][0]["t"];
    assert_eq!(t["type"], "triple", "{out}");
    assert_eq!(t["value"]["subject"]["value"], "http://ex/a");
    assert_eq!(t["value"]["predicate"]["type"], "uri");
    assert_eq!(t["value"]["object"]["value"], "http://ex/c");
    // The text renderer spells it the RDF 1.2 way.
    let (out, _) = sparql(
        &f,
        &format!("{p}SELECT ?t WHERE {{ :holder :states ?t }}"),
        &[],
    );
    assert!(
        out.contains("<<( <http://ex/a> <http://ex/b> <http://ex/c> )>>"),
        "{out}"
    );
    // CONSTRUCT prints it the same way.
    let (out, _) = sparql(
        &f,
        &format!("{p}CONSTRUCT {{ ?h :says ?t }} WHERE {{ ?h :states ?t }}"),
        &[],
    );
    assert!(
        out.contains("<<( <http://ex/a> <http://ex/b> <http://ex/c> )>>"),
        "{out}"
    );
}

#[test]
fn local_updates_read_sparql12_by_default() {
    let f = common::fixture();
    let update = |text: &str, extra: &[&str]| {
        rete()
            .args(["local", "update"])
            .arg(&f.rete)
            .arg(text)
            .args(extra)
            .assert()
            .success();
    };
    // A reified triple, a named reifier and a triple term in one request.
    update(
        "INSERT DATA { << <urn:a> <urn:p> 1 ~ <urn:r> >> <urn:says> <urn:b> . \
         <urn:h> <urn:states> <<( <urn:a> <urn:p> 1 )>> }",
        &[],
    );
    let q = |text: &str, extra: &[&str]| {
        let out = rete()
            .args(["local", "query"])
            .arg(&f.rete)
            .arg(text)
            .args(extra)
            .output()
            .unwrap();
        assert!(
            out.status.success(),
            "{}",
            String::from_utf8_lossy(&out.stderr)
        );
        String::from_utf8(out.stdout).unwrap()
    };
    let out = q("SELECT ?x WHERE { <urn:r> <urn:says> ?x }", &[]);
    assert!(out.contains("<urn:b>"), "{out}");
    let out = q(
        "SELECT ?x WHERE { << <urn:a> <urn:p> 1 >> <urn:says> ?x }",
        &[],
    );
    assert!(out.contains("<urn:b>"), "{out}");
    let out = q(
        "SELECT ?h WHERE { ?h <urn:states> <<( <urn:a> <urn:p> 1 )>> }",
        &[],
    );
    assert!(out.contains("<urn:h>"), "{out}");
    // The opt-out stores a quoted triple as the subject.
    update(
        "INSERT DATA { << <urn:c> <urn:p> 2 >> <urn:says> <urn:d> }",
        &["--quoted-triple-syntax", "rdf-star"],
    );
    let out = q(
        "SELECT ?x WHERE { << <urn:c> <urn:p> 2 >> <urn:says> ?x }",
        &["--quoted-triple-syntax", "rdf-star"],
    );
    assert!(out.contains("<urn:d>"), "{out}");
    let out = q(
        "SELECT ?x WHERE { << <urn:c> <urn:p> 2 >> <urn:says> ?x }",
        &[],
    );
    assert!(!out.contains("<urn:d>"), "{out}");
}

#[test]
fn rdfxml_1_2_is_read() {
    let dir = tempfile::tempdir().unwrap();
    let src = dir.path().join("x.rdf");
    std::fs::write(
        &src,
        concat!(
            "<?xml version=\"1.0\" encoding=\"UTF-8\"?>\n",
            "<rdf:RDF xmlns:rdf=\"http://www.w3.org/1999/02/22-rdf-syntax-ns#\" ",
            "xmlns:ex=\"http://ex/\" xmlns:its=\"http://www.w3.org/2005/11/its\" ",
            "rdf:version=\"1.2\" its:version=\"2.0\">\n",
            "  <rdf:Description rdf:about=\"http://ex/holder\">\n",
            "    <ex:states rdf:parseType=\"Triple\">\n",
            "      <rdf:Description rdf:about=\"http://ex/a\">",
            "<ex:b rdf:resource=\"http://ex/c\"/></rdf:Description>\n",
            "    </ex:states>\n",
            "    <ex:label xml:lang=\"ar\" its:dir=\"rtl\">abc</ex:label>\n",
            "  </rdf:Description>\n",
            "</rdf:RDF>\n"
        ),
    )
    .unwrap();
    let out = dir.path().join("x.rete");
    common::build(&src, &out, &[]);
    let (text, _) = sparql(
        &out,
        "SELECT ?t ?l WHERE { <http://ex/holder> <http://ex/states> ?t ; <http://ex/label> ?l }",
        &[],
    );
    assert!(
        text.contains("<<( <http://ex/a> <http://ex/b> <http://ex/c> )>>"),
        "{text}"
    );
    assert!(text.contains("\"abc\"@ar--rtl"), "{text}");
}
