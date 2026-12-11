//! The blob section (`crate::blob`): big `xsd:base64Binary` literals are stored
//! once as raw bytes, the answers are the literals of the input, and
//! `fn:blobRef` gives the byte range a client reads without the engine. Both
//! builds write it when asked (`blobs: Some(min)`), and neither does otherwise.

use std::sync::Arc;

use rete_core::blob::{b64_encode_into, BlobRef};
use rete_core::extbuild::{build_external, ExternalBuildOptions};
use rete_core::ingest::RawQuad;
use rete_core::{eval_query, QueryOutput, RangeReader, Rete};

const B64: &str = "http://www.w3.org/2001/XMLSchema#base64Binary";
const FN: &str = "https://w3id.org/rete/fn#";

struct VecReader(Vec<u8>);

impl RangeReader for VecReader {
    fn len(&self) -> u64 {
        self.0.len() as u64
    }
    fn read_at(&self, offset: u64, len: u64) -> std::io::Result<Vec<u8>> {
        let (s, e) = (offset as usize, (offset + len) as usize);
        self.0
            .get(s..e)
            .map(<[u8]>::to_vec)
            .ok_or_else(|| std::io::Error::other("out of range"))
    }
}

fn payload(magic: &[u8], n: usize, seed: u8) -> Vec<u8> {
    let mut b = magic.to_vec();
    b.extend((0..n - magic.len()).map(|i| (i as u8).wrapping_mul(31).wrapping_add(seed)));
    b
}

fn literal(bytes: &[u8]) -> String {
    let mut s = String::from("\"");
    b64_encode_into(bytes, &mut s);
    s.push_str(&format!("\"^^<{B64}>"));
    s
}

fn select(rete: &Rete, q: &str) -> Vec<std::collections::BTreeMap<String, String>> {
    match eval_query(rete, q).unwrap() {
        QueryOutput::Select(_, rows) => rows,
        other => panic!("{other:?}"),
    }
}

fn unquote(t: &str) -> &str {
    let t = t.strip_prefix('"').unwrap();
    &t[..t.find('"').unwrap()]
}

struct Fixture {
    jpeg: Vec<u8>,
    glb: Vec<u8>,
    small: Vec<u8>,
    jl: String,
    gl: String,
    sl: String,
    quads: Vec<RawQuad>,
}

fn fixture() -> Fixture {
    let jpeg = payload(&[0xFF, 0xD8, 0xFF, 0xE0], 40_000, 1);
    let glb = payload(b"glTF\x02\0\0\0", 70_001, 2);
    let small = payload(&[0x89, b'P', b'N', b'G', b'\r', b'\n', 0x1a, b'\n'], 300, 3);
    let (jl, gl, sl) = (literal(&jpeg), literal(&glb), literal(&small));
    let data = "<http://ex/data>".to_string();
    let quads: Vec<RawQuad> = vec![
        ("<http://ex/a>".into(), data.clone(), jl.clone(), None),
        // the same picture twice: stored once
        ("<http://ex/b>".into(), data.clone(), jl.clone(), None),
        ("<http://ex/m>".into(), data.clone(), gl.clone(), None),
        ("<http://ex/s>".into(), data.clone(), sl.clone(), None),
        (
            "<http://ex/a>".into(),
            "<http://ex/title>".into(),
            "\"a photo of a heron\"".into(),
            None,
        ),
    ];
    Fixture {
        jpeg,
        glb,
        small,
        jl,
        gl,
        sl,
        quads,
    }
}

/// The memory-bounded build of the fixture, with `blobs` as its threshold.
fn external(quads: &[RawQuad], blobs: Option<usize>, tag: &str) -> Vec<u8> {
    let dir = std::env::temp_dir().join(format!("rete-blob-section-{tag}-{}", std::process::id()));
    std::fs::create_dir_all(&dir).unwrap();
    let out = dir.join("out.rete");
    build_external(
        |visit| {
            for q in quads.iter().cloned() {
                visit(q)?;
            }
            Ok(())
        },
        &out,
        ExternalBuildOptions {
            resume: None,
            memory_budget: 0,
            tmp_dir: Some(dir.clone()),
            text_index: Some(rete_core::TextIndexScope::default()),
            blobs,
            ..Default::default()
        },
    )
    .unwrap();
    let bytes = std::fs::read(&out).unwrap();
    let _ = std::fs::remove_dir_all(&dir);
    bytes
}

/// The in-memory build of the fixture, finished to `0x08` as `rete build` does.
fn in_ram(quads: &[RawQuad], blobs: Option<usize>) -> Vec<u8> {
    let scope = rete_core::TextIndexScope::default();
    let opts = rete_core::ingest::AssembleOptions {
        with_pyramid: false,
        with_text_index: true,
        text_index_scope: Some(&scope),
        blobs,
        ..rete_core::ingest::AssembleOptions::sectioned()
    };
    let (image, _) =
        rete_core::ingest::assemble_dataset_opts(quads.to_vec(), &opts, |_, _| Vec::<u8>::new());
    rete_core::build_record::finish_in_ram(image, None).unwrap()
}

#[test]
fn the_external_build_stores_files_when_asked() {
    let f = fixture();
    check_stored(
        &f,
        &external(&f.quads, Some(rete_core::blob::DEFAULT_MIN), "ext"),
    );
}

#[test]
fn the_in_ram_build_stores_files_when_asked() {
    let f = fixture();
    check_stored(&f, &in_ram(&f.quads, Some(rete_core::blob::DEFAULT_MIN)));
}

/// Without the option, neither build writes the section: every literal stays
/// in the dictionary and the answers are the same.
#[test]
fn no_blob_section_unless_asked() {
    let f = fixture();
    for bytes in [external(&f.quads, None, "off"), in_ram(&f.quads, None)] {
        let rete = Rete::open(&bytes).unwrap();
        let v = rete.v06().expect("0x08");
        assert!(v.section(rete_core::v06::kind::BLOB_DATA).is_none());
        assert_eq!(v.h.flags & rete_core::v06::F_BLOBS, 0);
        let rows = select(
            &rete,
            &format!(
                "SELECT ?d (<{FN}blobRef>(?d) AS ?r) WHERE {{ <http://ex/m> <http://ex/data> ?d }}"
            ),
        );
        assert_eq!(rows[0]["d"], f.gl);
        assert!(!rows[0].contains_key("r"));
    }
}

/// The layout the bindings and the browser write (`AssembleOptions::bindings`)
/// carries the section too, and their build record keeps the threshold under
/// the key the CLI uses. Without the option the preset is byte-identical to
/// the positional entry point every binding used before.
#[test]
fn the_bindings_layout_stores_files_and_records_the_threshold() {
    use rete_core::build_record as br;
    let f = fixture();
    let bindings = |blobs: Option<usize>| {
        let opts = rete_core::ingest::AssembleOptions {
            blobs,
            ..rete_core::ingest::AssembleOptions::bindings()
        };
        let (image, stats) =
            rete_core::ingest::assemble_dataset_opts(f.quads.clone(), &opts, |_, _| Vec::new());
        let record = br::to_json(
            &br::Record {
                front_end: br::front_end::PYTHON.into(),
                front_end_version: "test".into(),
                options: br::Options {
                    command: "build".into(),
                    blobs: blobs.map(|n| n as u64),
                    ..Default::default()
                },
                ..Default::default()
            },
            Some(&stats),
        );
        br::finish_in_ram(image, Some(&record)).unwrap()
    };
    let on = bindings(Some(rete_core::blob::DEFAULT_MIN));
    check_stored(&f, &on);
    let record: serde_json::Value =
        serde_json::from_slice(&rete_core::read_build_info(&on).unwrap().unwrap()).unwrap();
    assert_eq!(
        record["params"]["blobs"],
        serde_json::json!(rete_core::blob::DEFAULT_MIN)
    );

    let off = bindings(None);
    let record: serde_json::Value =
        serde_json::from_slice(&rete_core::read_build_info(&off).unwrap().unwrap()).unwrap();
    assert!(record["params"].get("blobs").is_none());
    let (image, _) = rete_core::ingest::assemble_dataset_quad(f.quads.clone(), &[]);
    let (preset, _) = rete_core::ingest::assemble_dataset_opts(
        f.quads.clone(),
        &rete_core::ingest::AssembleOptions::bindings(),
        |_, _| Vec::new(),
    );
    assert_eq!(
        image, preset,
        "bindings() is the positional entry point's layout"
    );
}

/// A lower threshold takes the small file too.
#[test]
fn the_threshold_is_the_options() {
    let f = fixture();
    let bytes = in_ram(&f.quads, Some(100));
    let rete = Rete::open(&bytes).unwrap();
    let rows = select(
        &rete,
        &format!("SELECT (<{FN}blobRef>(?d) AS ?r) WHERE {{ <http://ex/s> <http://ex/data> ?d }}"),
    );
    assert!(
        rows[0].contains_key("r"),
        "the 300-byte file is stored at a 100-byte threshold"
    );
}

/// Two MPEG audio frames with the header `h`, `len` bytes each, then zeros up
/// to `n` bytes.
fn mpeg(h: [u8; 4], len: usize, n: usize) -> Vec<u8> {
    let mut b = vec![0u8; n];
    b[..4].copy_from_slice(&h);
    b[len..len + 4].copy_from_slice(&h);
    b
}

/// blobType names an MP3 by two frames in a row, inline or stored, and random
/// bytes that start like one frame header are no MP3.
#[test]
fn an_mp3_is_audio_inline_and_stored() {
    // MPEG-2.5 layer II, 160 kbit/s at 8 kHz, padded: the longest frame, 2,881 bytes
    let inline = mpeg([0xFF, 0xE5, 0xEA, 0], 2_881, 6_000);
    // MPEG-1 layer III, 128 kbit/s at 44.1 kHz: 417 bytes
    let stored = mpeg([0xFF, 0xFB, 0x90, 0], 417, 20_000);
    let mut one = payload(&[0xFF, 0xFB, 0x90, 0x00], 20_000, 7);
    one[417] = 0;
    let data = "<http://ex/data>".to_string();
    let quads: Vec<RawQuad> = [("i", &inline), ("s", &stored), ("x", &one)]
        .into_iter()
        .map(|(s, b)| (format!("<http://ex/{s}>"), data.clone(), literal(b), None))
        .collect();
    let bytes = in_ram(&quads, Some(10_000));
    let rete = Rete::open(&bytes).unwrap();
    let q = format!(
        "SELECT ?s (<{FN}blobType>(?d) AS ?t) (<{FN}blobRef>(?d) AS ?r) \
         WHERE {{ ?s <http://ex/data> ?d }} ORDER BY ?s"
    );
    let rows = select(&rete, &q);
    let got: Vec<(&str, &str, bool)> = rows
        .iter()
        .map(|r| (r["s"].as_str(), unquote(&r["t"]), r.contains_key("r")))
        .collect();
    assert_eq!(
        got,
        [
            ("<http://ex/i>", "audio/mpeg", false),
            ("<http://ex/s>", "audio/mpeg", true),
            ("<http://ex/x>", "application/octet-stream", true),
        ]
    );
    assert!(unquote(&rows[1]["r"]).ends_with("type=audio/mpeg"));
}

fn check_stored(f: &Fixture, bytes: &[u8]) {
    let (jpeg, glb, small) = (&f.jpeg, &f.glb, &f.small);
    let (jl, gl, sl) = (&f.jl, &f.gl, &f.sl);
    let bytes = bytes.to_vec();
    assert!(rete_core::verify(&bytes).unwrap(), "content hash");
    // The two files are in the file once each, not three times as base64.
    assert!(
        bytes.len() < jpeg.len() + glb.len() + 8_000,
        "file is {} bytes",
        bytes.len()
    );

    for rete in [
        Rete::open(&bytes).unwrap(),
        Rete::open_ranged_lazy(Arc::new(VecReader(bytes.clone()))).unwrap(),
    ] {
        let v = rete.v06().expect("0x08");
        assert!(v.section(rete_core::v06::kind::BLOB_DATA).is_some());

        // Answers are the input's literals.
        assert_ne!(v.h.flags & rete_core::v06::F_BLOBS, 0);
        let rows = select(
            &rete,
            "SELECT ?s ?d WHERE { ?s <http://ex/data> ?d } ORDER BY ?s",
        );
        let got: Vec<(&str, &str)> = rows
            .iter()
            .map(|r| (r["s"].as_str(), r["d"].as_str()))
            .collect();
        assert_eq!(
            got,
            vec![
                ("<http://ex/a>", jl.as_str()),
                ("<http://ex/b>", jl.as_str()),
                ("<http://ex/m>", gl.as_str()),
                ("<http://ex/s>", sl.as_str()),
            ]
        );
        let mut dump: Vec<String> = rete.dump(None).into_iter().map(|t| t.2).collect();
        dump.sort();
        assert!(dump.contains(jl) && dump.contains(gl) && dump.contains(sl));
        match eval_query(
            &rete,
            "CONSTRUCT { ?s <http://ex/copy> ?d } WHERE { ?s <http://ex/data> ?d }",
        )
        .unwrap()
        {
            QueryOutput::Construct(ts) => assert!(ts.iter().any(|t| &t.2 == gl)),
            other => panic!("{other:?}"),
        }

        // STR / DATATYPE see the literal.
        let rows = select(
            &rete,
            "SELECT (DATATYPE(?d) AS ?t) (STRLEN(STR(?d)) AS ?n) WHERE { <http://ex/m> <http://ex/data> ?d }",
        );
        assert_eq!(rows[0]["t"], format!("<{B64}>"));
        assert_eq!(
            unquote(&rows[0]["n"]),
            (glb.len().div_ceil(3) * 4).to_string()
        );

        // The functions, and the raw bytes at the range blobRef gives.
        let q = format!(
            "SELECT ?s (<{FN}blobSize>(?d) AS ?n) (<{FN}blobType>(?d) AS ?t) (<{FN}blobRef>(?d) AS ?r) \
             WHERE {{ ?s <http://ex/data> ?d }} ORDER BY ?s"
        );
        let rows = select(&rete, &q);
        let want = [
            (jpeg, "image/jpeg"),
            (jpeg, "image/jpeg"),
            (glb, "model/gltf-binary"),
            (small, "image/png"),
        ];
        for (row, (b, mime)) in rows.iter().zip(want) {
            assert_eq!(unquote(&row["n"]), b.len().to_string());
            assert_eq!(unquote(&row["t"]), mime);
            if b.len() < 16 * 1024 {
                assert!(!row.contains_key("r"), "an inline literal has no range");
                continue;
            }
            let r = unquote(&row["r"]);
            let kv: std::collections::HashMap<&str, &str> =
                r.split('&').filter_map(|p| p.split_once('=')).collect();
            let (off, len): (usize, usize) =
                (kv["off"].parse().unwrap(), kv["len"].parse().unwrap());
            assert_eq!(&bytes[off..off + len], b.as_slice());
            assert_eq!(kv["type"], mime);
        }
        // a and b share one stored copy
        assert_eq!(rows[0]["r"], rows[1]["r"]);

        // The reference spelling never reaches an answer or the text index.
        let rows = select(
            &rete,
            "SELECT ?s WHERE { ?s ?p ?o FILTER(CONTAINS(STR(?o), \"w3id.org/rete/ns#blob\")) }",
        );
        assert!(rows.is_empty());
        let rows = select(
            &rete,
            "SELECT ?o WHERE { ?s <http://ex/title> ?o FILTER(CONTAINS(?o, \"heron\")) }",
        );
        assert_eq!(rows.len(), 1);
    }
    assert!(BlobRef::parse_token(jl).is_none());
}
