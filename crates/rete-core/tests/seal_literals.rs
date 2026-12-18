//! Sealed literals (feature `seal-literals-v1`): the literal objects of chosen
//! predicates, each slot under its own key. With the keys the file answers like
//! the plain one; without them the values are `rete:sealed` terms; a damaged
//! item, a damaged index and a wrong key are errors by name, never a panic.

use std::collections::BTreeMap;

use rete_core::blob::b64_encode_into;
use rete_core::ingest::{AssembleOptions, RawQuad};
use rete_core::seal::{self, SealKey, SealPlan};
use rete_core::{eval_query, QueryOutput, Rete};

const B64: &str = "http://www.w3.org/2001/XMLSchema#base64Binary";
const XSD_INT: &str = "http://www.w3.org/2001/XMLSchema#integer";
const FN: &str = "https://w3id.org/rete/fn#";
const EMAIL: &str = "http://ex/email";
const AGE: &str = "http://ex/age";
const DIAG: &str = "http://ex/diagnosis";

fn k(n: u8) -> SealKey {
    SealKey::from_bytes([n; 32])
}

fn plan() -> SealPlan {
    SealPlan::new()
        .with_key(0, k(7))
        .unwrap()
        .with_key(1, k(8))
        .unwrap()
        .with_key(2, k(9))
        .unwrap()
        .seal_predicate(EMAIL, 1)
        .unwrap()
        .seal_predicate(AGE, 2)
        .unwrap()
        .seal_predicate(DIAG, 2)
        .unwrap()
        .base64_slot(Some(0))
}

fn photo(i: usize) -> String {
    let bytes: Vec<u8> = [&[0xFF, 0xD8, 0xFF][..], &vec![i as u8; 40 + i][..]].concat();
    let mut s = String::from("\"");
    b64_encode_into(&bytes, &mut s);
    s.push_str(&format!("\"^^<{B64}>"));
    s
}

fn quads() -> Vec<RawQuad> {
    let mut q: Vec<RawQuad> = Vec::new();
    let mut add = |s: String, p: &str, o: String| q.push((s, format!("<{p}>"), o, None));
    for i in 0..30usize {
        let s = format!("<http://ex/s{i}>");
        add(s.clone(), "http://ex/name", format!("\"Name {i}\""));
        // 12 distinct addresses over 30 people: equal values are one term
        add(s.clone(), EMAIL, format!("\"user{}@example.org\"", i % 12));
        add(s.clone(), AGE, format!("\"{}\"^^<{XSD_INT}>", 20 + i % 7));
        // a language-tagged value, and one that is also a value in clear
        let d = if i % 5 == 0 {
            "\"yes\"".to_string()
        } else {
            format!("\"diag {}\"@en", i % 4)
        };
        add(s.clone(), DIAG, d);
        add(s.clone(), "http://ex/flag", "\"yes\"".to_string());
        add(s.clone(), "http://ex/photo", photo(i % 9));
        add(
            s,
            "http://ex/knows",
            format!("<http://ex/s{}>", (i + 1) % 30),
        );
    }
    // a value with an escaped quote and a non-ASCII letter, and a long one
    add(
        "<http://ex/odd>".into(),
        EMAIL,
        "\"a \\\"quoted\\\" caf\u{e9}\"".to_string(),
    );
    add(
        "<http://ex/odd>".into(),
        DIAG,
        format!("\"{}\"", "long ".repeat(200)),
    );
    q
}

fn build(seal: Option<&SealPlan>) -> Vec<u8> {
    let opts = AssembleOptions {
        with_pyramid: false,
        seal,
        ..AssembleOptions::sectioned()
    };
    let (image, _) =
        rete_core::ingest::assemble_dataset_checked(quads(), &opts, |_, _| Vec::<u8>::new())
            .unwrap();
    rete_core::build_record::finish_in_ram(image, None).unwrap()
}

type Rows = Vec<BTreeMap<String, String>>;

fn rows(rete: &Rete, q: &str) -> Rows {
    match eval_query(rete, q) {
        Ok(QueryOutput::Select(_, rows)) => rows,
        other => panic!("{q}: {other:?}"),
    }
}

/// Both files, the sealed one with the keys of `slots`.
fn open_pair(slots: &[u8]) -> (Rete, Rete, Vec<u8>) {
    let plain = Rete::open(&build(None)).unwrap();
    let bytes = build(Some(&plan()));
    let sealed = Rete::open(&bytes).unwrap();
    let keys: Vec<SealKey> = slots.iter().map(|s| k(7 + s)).collect();
    if !keys.is_empty() {
        sealed.set_seal_keys(&keys).unwrap();
    }
    // `Rete::open` borrows `bytes`' contents only while opening
    (plain, sealed, bytes)
}

const QUERIES: &[&str] = &[
    "SELECT ?s ?e WHERE { ?s <http://ex/email> ?e }",
    "SELECT ?s ?e WHERE { ?s <http://ex/email> ?e } ORDER BY ?e ?s",
    "SELECT ?s ?e WHERE { ?s <http://ex/email> ?e } ORDER BY DESC(?e) ?s LIMIT 7",
    "SELECT ?s WHERE { ?s <http://ex/email> \"user3@example.org\" }",
    "SELECT ?s ?n WHERE { ?s <http://ex/email> \"user3@example.org\" ; <http://ex/name> ?n }",
    "SELECT ?s WHERE { ?s <http://ex/email> \"nobody@example.org\" }",
    "SELECT ?s WHERE { ?s <http://ex/email> ?e FILTER(?e = \"user5@example.org\") }",
    "SELECT ?s WHERE { ?s <http://ex/email> ?e FILTER(CONTAINS(?e, \"user1\")) }",
    "SELECT ?s WHERE { ?s <http://ex/email> ?e FILTER(REGEX(?e, \"^user(2|9)@\")) }",
    "SELECT ?s WHERE { ?s <http://ex/email> ?e FILTER(STRSTARTS(?e, \"a \")) }",
    "SELECT ?e (COUNT(?s) AS ?n) WHERE { ?s <http://ex/email> ?e } GROUP BY ?e ORDER BY ?e",
    "SELECT ?a (COUNT(?s) AS ?n) WHERE { ?s <http://ex/age> ?a } GROUP BY ?a ORDER BY ?a",
    "SELECT (SUM(?a) AS ?t) (MIN(?a) AS ?lo) (MAX(?a) AS ?hi) (AVG(?a) AS ?m) WHERE { ?s <http://ex/age> ?a }",
    "SELECT ?s ?a WHERE { ?s <http://ex/age> ?a FILTER(?a > 24) } ORDER BY ?a ?s",
    "SELECT ?s ?a WHERE { ?s <http://ex/age> ?a } ORDER BY DESC(?a) ?s LIMIT 5",
    "SELECT ?s (?a + 1 AS ?b) WHERE { ?s <http://ex/age> ?a FILTER(?a = 22) } ORDER BY ?s",
    "SELECT ?s ?d WHERE { ?s <http://ex/diagnosis> ?d } ORDER BY ?d ?s",
    "SELECT ?s WHERE { ?s <http://ex/diagnosis> \"yes\" }",
    "SELECT ?s WHERE { ?s <http://ex/flag> \"yes\" }",
    "SELECT ?s WHERE { ?s <http://ex/diagnosis> \"diag 1\"@en }",
    "SELECT ?s (LANG(?d) AS ?l) (DATATYPE(?a) AS ?t) WHERE { ?s <http://ex/diagnosis> ?d ; <http://ex/age> ?a } ORDER BY ?s LIMIT 12",
    "SELECT ?s (STR(?e) AS ?x) (STRLEN(?e) AS ?n) (UCASE(?e) AS ?u) WHERE { ?s <http://ex/email> ?e } ORDER BY ?s LIMIT 6",
    "SELECT ?e WHERE { <http://ex/odd> <http://ex/email> ?e }",
    "SELECT ?d WHERE { <http://ex/odd> <http://ex/diagnosis> ?d }",
    "SELECT DISTINCT ?e WHERE { ?s <http://ex/email> ?e } ORDER BY ?e",
    "SELECT ?s ?t WHERE { ?s <http://ex/name> ?n OPTIONAL { ?s <http://ex/email> ?t } } ORDER BY ?s",
    "SELECT ?s WHERE { ?s <http://ex/name> ?n FILTER EXISTS { ?s <http://ex/email> ?e } } ORDER BY ?s",
    "SELECT ?s WHERE { ?s <http://ex/name> ?n FILTER NOT EXISTS { ?s <http://ex/diagnosis> \"yes\" } } ORDER BY ?s",
    // a join on a sealed value: two people share an address
    "SELECT ?a ?b WHERE { ?a <http://ex/email> ?e . ?b <http://ex/email> ?e FILTER(?a != ?b) } ORDER BY ?a ?b",
    "SELECT ?s ?o WHERE { ?s <http://ex/knows> ?o . ?o <http://ex/email> \"user4@example.org\" } ORDER BY ?s",
    "SELECT ?s ?e WHERE { ?s ?p ?e FILTER(?e = \"user7@example.org\") } ORDER BY ?s",
    "SELECT (COUNT(*) AS ?n) WHERE { ?s <http://ex/email> ?e }",
    "SELECT ?p (COUNT(?o) AS ?n) WHERE { ?s ?p ?o } GROUP BY ?p ORDER BY ?p",
    "SELECT ?s WHERE { VALUES ?e { \"user1@example.org\" \"user11@example.org\" } ?s <http://ex/email> ?e } ORDER BY ?s",
    "SELECT ?s (IF(?e = \"user0@example.org\", \"first\", \"other\") AS ?k) WHERE { ?s <http://ex/email> ?e } ORDER BY ?s LIMIT 14",
];

#[test]
fn with_every_key_the_sealed_file_answers_like_the_plain_one() {
    let (plain, sealed, _bytes) = open_pair(&[0, 1, 2]);
    for q in QUERIES {
        let (mut want, mut got) = (rows(&plain, q), rows(&sealed, q));
        if !q.contains("ORDER BY") {
            // no order asked for: the ids, so the order of rows, differ
            want.sort();
            got.sort();
        }
        assert!(!want.is_empty() || q.contains("nobody"), "{q}: no rows");
        assert_eq!(got, want, "{q}");
    }
    assert!(sealed.dictionary().blobs().unwrap().take_error().is_none());
    // the photos (sealed files, slot 0) read back as the same base64 literals
    let q = "SELECT ?s ?p WHERE { ?s <http://ex/photo> ?p } ORDER BY ?s";
    assert_eq!(rows(&sealed, q), rows(&plain, q));
}

#[test]
fn a_constant_is_found_through_the_blind_index_without_decrypting_the_column() {
    let (plain, sealed, _bytes) = open_pair(&[1, 2]);
    let q = "SELECT ?s WHERE { ?s <http://ex/email> \"user3@example.org\" } ORDER BY ?s";
    let got = rows(&sealed, q);
    assert_eq!(got, rows(&plain, q));
    assert_eq!(got.len(), 3, "30 people over 12 addresses: users 3, 15, 27");
    // the dictionary resolves the constant to the sealed term, not to a term in clear
    let d = sealed.dictionary();
    let node = d
        .node_of_term("\"user3@example.org\"")
        .expect("the blind index finds it");
    let term = d.node_term(node).unwrap();
    assert_eq!(term, "\"user3@example.org\"", "the output shows the value");
    let b = d.blobs().unwrap();
    assert!(b.index().is_some());
    assert!(d.node_of_sealed_literal("\"user3@example.org\"").is_some());
    assert!(d.node_of_sealed_literal("\"nobody@example.org\"").is_none());
    assert!(b.take_error().is_none());
    // the same text in clear under another predicate is a different term
    let yes_sealed = rows(
        &sealed,
        "SELECT ?s WHERE { ?s <http://ex/diagnosis> \"yes\" } ORDER BY ?s",
    );
    let yes_plain = rows(
        &plain,
        "SELECT ?s WHERE { ?s <http://ex/diagnosis> \"yes\" } ORDER BY ?s",
    );
    assert_eq!(yes_sealed, yes_plain);
    assert_eq!(yes_sealed.len(), 6);
}

#[test]
fn without_the_key_a_sealed_literal_is_a_rete_sealed_term() {
    let (plain, sealed, _bytes) = open_pair(&[]);
    // counts, subject joins, OPTIONAL and EXISTS work on terms
    for q in [
        "SELECT (COUNT(*) AS ?n) WHERE { ?s <http://ex/email> ?e }",
        "SELECT ?s WHERE { ?s <http://ex/name> ?n FILTER EXISTS { ?s <http://ex/email> ?e } } ORDER BY ?s",
        "SELECT ?s ?n WHERE { ?s <http://ex/knows> ?o . ?s <http://ex/name> ?n } ORDER BY ?s",
        "SELECT ?p (COUNT(?o) AS ?n) WHERE { ?s ?p ?o } GROUP BY ?p ORDER BY ?p",
        "SELECT (COUNT(DISTINCT ?e) AS ?n) WHERE { ?s <http://ex/email> ?e }",
    ] {
        assert_eq!(rows(&sealed, q), rows(&plain, q), "{q}");
    }
    let q = format!(
        "SELECT ?s ?e (<{FN}isSealed>(?e) AS ?x) (DATATYPE(?e) AS ?t) WHERE {{ ?s <http://ex/email> ?e }} ORDER BY ?s"
    );
    let r = rows(&sealed, &q);
    assert_eq!(r.len(), 31, "30 people and the odd one");
    for row in &r {
        assert!(
            row["e"].starts_with('"') && row["e"].contains(":literal\"^^<"),
            "{row:?}"
        );
        assert!(!row["e"].contains("user"), "{row:?}");
        assert_eq!(
            row["x"],
            "\"true\"^^<http://www.w3.org/2001/XMLSchema#boolean>"
        );
        assert_eq!(row["t"], format!("<{}>", seal::SEALED_DT));
    }
    // a function or comparison on a sealed term is a type error: no rows
    for q in [
        "SELECT ?s WHERE { ?s <http://ex/email> ?e FILTER(CONTAINS(?e, \"user\")) }",
        "SELECT ?s WHERE { ?s <http://ex/age> ?a FILTER(?a > 24) }",
        "SELECT ?s WHERE { ?s <http://ex/email> ?e FILTER(?e = \"user5@example.org\") }",
        "SELECT ?s WHERE { ?s <http://ex/email> \"user3@example.org\" }",
    ] {
        assert!(rows(&sealed, q).is_empty(), "{q}");
    }
    // the blob functions are unbound for a literal: it is not a file
    let q = format!(
        "SELECT ?s (<{FN}blobSize>(?e) AS ?n) (<{FN}blobType>(?e) AS ?t) WHERE {{ ?s <http://ex/email> ?e }} LIMIT 3"
    );
    for row in rows(&sealed, &q) {
        assert!(!row.contains_key("n") && !row.contains_key("t"), "{row:?}");
    }
    // the plain values reach no answer
    let all = rows(&sealed, "SELECT ?s ?p ?o WHERE { ?s ?p ?o }");
    assert!(all.iter().all(|r| !r["o"].contains("example.org")));
}

#[test]
fn a_key_opens_its_slot_only() {
    // slot 1 (emails): emails read, ages and diagnoses stay sealed
    let (plain, sealed, _bytes) = open_pair(&[1]);
    let q = "SELECT ?s ?e WHERE { ?s <http://ex/email> ?e } ORDER BY ?s";
    assert_eq!(rows(&sealed, q), rows(&plain, q));
    let ages = rows(&sealed, "SELECT ?a WHERE { ?s <http://ex/age> ?a }");
    assert!(ages.iter().all(|r| r["a"].contains(":literal\"^^<")));
    assert!(rows(
        &sealed,
        "SELECT ?s WHERE { ?s <http://ex/age> ?a FILTER(?a > 24) }"
    )
    .is_empty());
    // slots 0 and 2 without slot 1
    let (_, sealed, _bytes) = open_pair(&[0, 2]);
    let q = "SELECT ?s ?a WHERE { ?s <http://ex/age> ?a } ORDER BY ?a ?s";
    assert_eq!(rows(&sealed, q).len(), 30);
    assert!(rows(&sealed, q)[0]["a"].contains(XSD_INT));
    let e = rows(&sealed, "SELECT ?e WHERE { ?s <http://ex/email> ?e }");
    assert!(e.iter().all(|r| r["e"].contains(":literal\"^^<")));
}

#[test]
fn a_wrong_key_and_a_key_for_no_slot_are_refused_by_id() {
    let bytes = build(Some(&plan()));
    let sealed = Rete::open(&bytes).unwrap();
    let other = k(99);
    let e = sealed.set_seal_keys(&[other]).unwrap_err().to_string();
    assert!(e.contains(&other.kid_hex()), "{e}");
    // a key given for the wrong slot's values: the kid names the slot it opens
    sealed.set_seal_keys(&[k(8)]).unwrap();
    let slots = sealed.seal_slots();
    assert_eq!(slots.len(), 3);
    assert_eq!(slots[1].kid, k(8).kid_hex());
}

#[test]
fn the_file_lists_both_features_and_the_index_stands_with_its_feature() {
    let bytes = build(Some(&plan()));
    let r = rete_core::SliceReader::new(&bytes);
    let (_, root) = rete_core::v06::open::read_front(&r).unwrap();
    let names = root.features().unwrap();
    assert_eq!(names, ["seal-v1", "seal-literals-v1"]);
    assert!(root.section(rete_core::v06::kind::SEAL_INDEX).is_some());
    // a file that seals only base64 lists seal-v1 alone and has no index
    let only_b64 = SealPlan::single(k(7));
    let bytes = build(Some(&only_b64));
    let r = rete_core::SliceReader::new(&bytes);
    let (_, root) = rete_core::v06::open::read_front(&r).unwrap();
    assert_eq!(root.features().unwrap(), ["seal-v1"]);
    assert!(root.section(rete_core::v06::kind::SEAL_INDEX).is_none());
    // the seal section records the plan
    let info = Rete::open(&build(Some(&plan())))
        .unwrap()
        .seal_info()
        .unwrap();
    assert_eq!(info.base64, Some(0));
    assert_eq!(
        info.predicates,
        vec![
            (format!("<{AGE}>"), 2),
            (format!("<{DIAG}>"), 2),
            (format!("<{EMAIL}>"), 1)
        ]
    );
}

#[test]
fn the_same_input_and_keys_give_the_same_bytes() {
    assert!(build(Some(&plan())) == build(Some(&plan())));
}

/// The memory-bounded build (`rete build --memory-budget-mb`) of the same
/// statements under `seal`.
fn build_external(seal: Option<SealPlan>, tag: &str) -> Vec<u8> {
    let dir = std::env::temp_dir().join(format!("rete-seal-literals-{tag}-{}", std::process::id()));
    std::fs::create_dir_all(&dir).unwrap();
    let out = dir.join("out.rete");
    rete_core::extbuild::build_external(
        |visit| {
            for q in quads() {
                visit(q)?;
            }
            Ok(())
        },
        &out,
        rete_core::extbuild::ExternalBuildOptions {
            resume: None,
            memory_budget: 0,
            tmp_dir: Some(dir.clone()),
            seal,
            ..Default::default()
        },
    )
    .unwrap();
    let bytes = std::fs::read(&out).unwrap();
    let _ = std::fs::remove_dir_all(&dir);
    bytes
}

#[test]
fn the_memory_bounded_build_seals_like_the_in_ram_one() {
    let plain = Rete::open(&build(None)).unwrap();
    let bytes = build_external(Some(plan()), "ext");
    // no sealed value is in the file in clear
    for v in ["user3@example.org", "diag 1", "long long long"] {
        assert!(
            !bytes.windows(v.len()).any(|w| w == v.as_bytes()),
            "{v} is in the file"
        );
    }
    // without the keys: terms, and no value reaches an answer
    let locked = Rete::open(&bytes).unwrap();
    assert_eq!(
        locked.seal_info().unwrap().predicates,
        vec![
            (format!("<{AGE}>"), 2),
            (format!("<{DIAG}>"), 2),
            (format!("<{EMAIL}>"), 1)
        ]
    );
    let all = rows(&locked, "SELECT ?s ?p ?o WHERE { ?s ?p ?o }");
    assert!(all.iter().all(|r| !r["o"].contains("example.org")));
    // with them: the answers of the plain file, the constants through the index
    let sealed = Rete::open(&bytes).unwrap();
    sealed.set_seal_keys(&[k(7), k(8), k(9)]).unwrap();
    for q in QUERIES {
        let (mut want, mut got) = (rows(&plain, q), rows(&sealed, q));
        if !q.contains("ORDER BY") {
            want.sort();
            got.sort();
        }
        assert_eq!(got, want, "{q}");
    }
    let b = sealed.dictionary().blobs().unwrap();
    assert!(b.index().is_some());
    assert!(b.take_error().is_none());
    let c = sealed.verify_sealed();
    assert!(c.failed.is_empty(), "{:?}", c.failed);
}

/// The section's absolute range.
fn range(bytes: &[u8], kind: u8) -> (usize, usize) {
    let r = rete_core::SliceReader::new(bytes);
    let (h, root) = rete_core::v06::open::read_front(&r).unwrap();
    let a = root.section(kind).unwrap().abs(&h).unwrap();
    (a.offset as usize, a.len as usize)
}

#[test]
fn verify_opens_every_literal_and_checks_the_index() {
    let (_, sealed, _bytes) = open_pair(&[0, 1, 2]);
    let c = sealed.verify_sealed();
    assert!(c.failed.is_empty(), "{:?}", c.failed);
    // 12 emails + the odd one, 7 ages, 4 + 1 diagnoses + yes + the long one, 9 photos
    assert!(c.opened >= 12 + 7 + 5 + 9, "{}", c.opened);
    // without keys the items are skipped, the index still reads
    let none = Rete::open(&build(Some(&plan()))).unwrap();
    let c = none.verify_sealed();
    assert!(c.failed.is_empty(), "{:?}", c.failed);
    assert_eq!(c.opened, 0);
    assert!(c.skipped > 0);
}

#[test]
fn a_damaged_literal_item_is_an_error_by_name_and_keeps_the_sealed_term() {
    let bytes = build(Some(&plan()));
    let (off, len) = range(&bytes, rete_core::v06::kind::BLOB_DATA);
    let q = "SELECT ?s ?e WHERE { ?s <http://ex/email> ?e } ORDER BY ?s";
    let good = {
        let rete = Rete::open(&bytes).unwrap();
        rete.set_seal_keys(&[k(8)]).unwrap();
        rows(&rete, q)
    };
    let mut noted = 0;
    for pos in (0..len).step_by(61) {
        let mut b = bytes.clone();
        b[off + pos] ^= 0x01;
        let rete = Rete::open(&b).unwrap();
        rete.set_seal_keys(&[k(8)]).unwrap();
        let got = rows(&rete, q);
        match rete.dictionary().blobs().unwrap().take_error() {
            Some(e) => {
                noted += 1;
                assert!(e.contains("sealed item"), "{e}");
                for (g, w) in got.iter().zip(&good) {
                    assert!(
                        g["e"] == w["e"] || g["e"].contains(seal::SEALED_DT),
                        "garbage at {pos}: {}",
                        g["e"]
                    );
                }
            }
            None => assert_eq!(got, good, "byte {pos}"),
        }
    }
    assert!(noted > 10, "{noted}");
    let _ = seal::take_open_error();
}

#[test]
fn a_damaged_or_truncated_index_is_refused_or_harmless_never_a_panic() {
    let bytes = build(Some(&plan()));
    let (off, len) = range(&bytes, rete_core::v06::kind::SEAL_INDEX);
    // the index starts with its magic, then the directory
    assert_eq!(&bytes[off..off + 4], b"RSI1");
    let q = "SELECT ?s WHERE { ?s <http://ex/email> \"user3@example.org\" }";
    for pos in 0..len.min(400) {
        for bit in [0u8, 3, 7] {
            let mut b = bytes.clone();
            b[off + pos] ^= 1 << bit;
            if let Ok(rete) = Rete::open(&b) {
                let _ = rete.set_seal_keys(&[k(8)]);
                let _ = eval_query(&rete, q);
                let _ = rete.verify_sealed();
            }
        }
    }
    // cut: a reader that cannot read past the index end
    struct Cut {
        bytes: Vec<u8>,
        from: usize,
    }
    impl rete_core::RangeReader for Cut {
        fn len(&self) -> u64 {
            self.bytes.len() as u64
        }
        fn read_at(&self, offset: u64, len: u64) -> std::io::Result<Vec<u8>> {
            let end = (offset + len) as usize;
            if end > self.from && offset as usize + 1 > self.from {
                return Err(std::io::Error::other("cut"));
            }
            self.bytes
                .get(offset as usize..end)
                .map(<[u8]>::to_vec)
                .ok_or_else(|| std::io::Error::other("out of range"))
        }
    }
    for from in [off, off + 5, off + 8, off + 40, off + len / 2] {
        let r = Cut {
            bytes: bytes.clone(),
            from,
        };
        if let Ok(rete) = Rete::open_ranged_lazy(r) {
            let _ = rete.set_seal_keys(&[k(8)]);
            let _ = eval_query(&rete, q);
        }
    }
}

#[test]
fn a_literal_plaintext_with_bad_padding_is_refused() {
    let mut p = seal::literal_plaintext("\"abc\"");
    assert_eq!(p.len(), 32);
    assert_eq!(seal::parse_literal_plaintext(&p).unwrap(), "\"abc\"");
    // a dirty pad byte, a longer pad, a length that does not fit, bad UTF-8
    p[31] = 1;
    assert!(seal::parse_literal_plaintext(&p).is_err());
    let mut long = seal::literal_plaintext("\"abc\"");
    long.extend_from_slice(&[0; 32]);
    assert!(seal::parse_literal_plaintext(&long).is_err());
    let mut over = seal::literal_plaintext("\"abc\"");
    over[..4].copy_from_slice(&1000u32.to_le_bytes());
    assert!(seal::parse_literal_plaintext(&over).is_err());
    let mut huge = seal::literal_plaintext("\"abc\"");
    huge[..4].copy_from_slice(&u32::MAX.to_le_bytes());
    assert!(seal::parse_literal_plaintext(&huge).is_err());
    let mut bad = seal::literal_plaintext("\"abc\"");
    bad[5] = 0xFF;
    assert!(seal::parse_literal_plaintext(&bad).is_err());
    assert!(seal::parse_literal_plaintext(b"abc").is_err());
}

#[test]
fn a_sealed_predicate_with_an_iri_object_is_refused_by_name() {
    let mut q = quads();
    q.push((
        "<http://ex/who>".into(),
        format!("<{EMAIL}>"),
        "<mailto:who@example.org>".into(),
        None,
    ));
    let opts = AssembleOptions {
        with_pyramid: false,
        seal: Some(&plan()),
        ..AssembleOptions::sectioned()
    };
    let e = rete_core::ingest::assemble_dataset_checked(q, &opts, |_, _| Vec::<u8>::new())
        .unwrap_err()
        .to_string();
    assert!(e.contains(&format!("<{EMAIL}>")), "{e}");
    assert!(e.contains("<http://ex/who>"), "{e}");
    assert!(e.contains("only literals can be sealed"), "{e}");
    // a quoted triple that names a sealed predicate would keep its value in clear
    let mut q = quads();
    q.push((
        format!("<<<http://ex/a> <{EMAIL}> \"a@b.org\">>"),
        "<http://ex/says>".into(),
        "<http://ex/b>".into(),
        None,
    ));
    let e = rete_core::ingest::assemble_dataset_checked(q, &opts, |_, _| Vec::<u8>::new())
        .unwrap_err()
        .to_string();
    assert!(e.contains("inside a quoted triple"), "{e}");
}

#[test]
fn a_non_canonical_base64_value_of_a_sealed_predicate_is_sealed_as_a_literal() {
    let p = SealPlan::new()
        .with_key(1, k(8))
        .unwrap()
        .seal_predicate("http://ex/blob", 1)
        .unwrap();
    let lit = format!("\"QR==\"^^<{B64}>"); // stray bits: not canonical
    let q: Vec<RawQuad> = vec![(
        "<http://ex/s>".into(),
        "<http://ex/blob>".into(),
        lit.clone(),
        None,
    )];
    let opts = AssembleOptions {
        with_pyramid: false,
        seal: Some(&p),
        ..AssembleOptions::sectioned()
    };
    let (image, _) =
        rete_core::ingest::assemble_dataset_checked(q, &opts, |_, _| Vec::<u8>::new()).unwrap();
    let bytes = rete_core::build_record::finish_in_ram(image, None).unwrap();
    let rete = Rete::open(&bytes).unwrap();
    rete.set_seal_keys(&[k(8)]).unwrap();
    let r = rows(
        &rete,
        "SELECT ?o WHERE { <http://ex/s> <http://ex/blob> ?o }",
    );
    assert_eq!(r[0]["o"], lit, "the original spelling comes back");
}

#[test]
fn a_swapped_index_entry_never_gives_a_wrong_row_and_is_damage() {
    let plain = Rete::open(&build(None)).unwrap();
    let bytes = build(Some(&plan()));
    let (off, _) = range(&bytes, rete_core::v06::kind::SEAL_INDEX);
    // the directory's first slot is slot 1 (emails): count at 4, offset at 8
    assert_eq!(bytes[off + 8], 1);
    let first = u64::from_le_bytes(bytes[off + 16..off + 24].try_into().unwrap()) as usize;
    let mut bad = bytes.clone();
    // swap the object ids of the first two entries
    for i in 0..4 {
        bad.swap(off + first + 16 + i, off + first + 20 + 16 + i);
    }
    let rete = Rete::open(&bad).unwrap();
    rete.set_seal_keys(&[k(8)]).unwrap();
    let mut empty = 0;
    for i in 0..12 {
        let q = format!(
            "SELECT ?s WHERE {{ ?s <http://ex/email> \"user{i}@example.org\" }} ORDER BY ?s"
        );
        let got = rows(&rete, &q);
        if got.is_empty() {
            empty += 1;
        } else {
            assert_eq!(got, rows(&plain, &q), "{q}: a wrong row");
        }
    }
    assert_eq!(empty, 2, "the two swapped values find nothing");
    let e = rete
        .dictionary()
        .blobs()
        .unwrap()
        .take_error()
        .expect("damage is noted");
    assert!(e.contains("seal index"), "{e}");
    // verify says so too
    let c = rete.verify_sealed();
    assert!(
        c.failed.iter().any(|f| f.contains("seal index")),
        "{:?}",
        c.failed
    );
    let _ = seal::take_open_error();
}
