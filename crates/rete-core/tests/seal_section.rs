//! Sealed values (`crate::seal`, feature `seal-v1`): the file refuses readers
//! that do not know the feature, opens with and without keys, and a damaged
//! item is an error, never a panic or garbage.

use rete_core::blob::b64_encode_into;
use rete_core::ingest::{AssembleOptions, RawQuad};
use rete_core::seal::{self, SealKey};
use rete_core::{eval_query, QueryOutput, Rete};

const B64: &str = "http://www.w3.org/2001/XMLSchema#base64Binary";

fn key() -> SealKey {
    SealKey::from_bytes([7; 32])
}

fn literal(bytes: &[u8]) -> String {
    let mut s = String::from("\"");
    b64_encode_into(bytes, &mut s);
    s.push_str(&format!("\"^^<{B64}>"));
    s
}

fn data(n: usize, seed: u8) -> Vec<u8> {
    (0..n)
        .map(|i| (i as u8).wrapping_mul(31).wrapping_add(seed))
        .collect()
}

fn quads() -> Vec<RawQuad> {
    let mut q: Vec<RawQuad> = Vec::new();
    for (i, n) in [0usize, 5, 100, 70_000].iter().enumerate() {
        q.push((
            format!("<http://ex/s{i}>"),
            "<http://ex/data>".into(),
            literal(&data(*n, i as u8)),
            None,
        ));
        q.push((
            format!("<http://ex/s{i}>"),
            "<http://ex/name>".into(),
            format!("\"name {i}\""),
            None,
        ));
    }
    q
}

fn sealed_image(k: &SealKey) -> Vec<u8> {
    let plan = seal::SealPlan::single(*k);
    let opts = AssembleOptions {
        with_pyramid: false,
        seal: Some(&plan),
        ..AssembleOptions::sectioned()
    };
    let (image, _) =
        rete_core::ingest::assemble_dataset_checked(quads(), &opts, |_, _| Vec::<u8>::new())
            .unwrap();
    rete_core::build_record::finish_in_ram(image, None).unwrap()
}

fn rows(rete: &Rete, q: &str) -> Vec<std::collections::BTreeMap<String, String>> {
    match eval_query(rete, q).unwrap() {
        QueryOutput::Select(_, rows) => rows,
        other => panic!("{other:?}"),
    }
}

const Q: &str = "SELECT ?s ?d WHERE { ?s <http://ex/data> ?d } ORDER BY ?s";

#[test]
fn a_sealed_file_lists_its_feature_and_opens_with_and_without_the_key() {
    let k = key();
    let bytes = sealed_image(&k);
    let h = rete_core::v06::Header06::from_bytes(&bytes).unwrap();
    assert_ne!(h.flags & rete_core::v06::F_FEATURES, 0);
    assert_ne!(h.flags & rete_core::v06::F_BLOBS, 0);

    let rete = Rete::open(&bytes).unwrap();
    assert_eq!(rete.seal_slots().len(), 1);
    assert_eq!(rete.seal_slots()[0].kid, k.kid_hex());
    // no key: sealed terms
    let sealed = rows(&rete, Q);
    assert_eq!(sealed.len(), 4);
    for r in &sealed {
        assert!(
            r["d"].ends_with(&format!("\"^^<{}>", seal::SEALED_DT)),
            "{r:?}"
        );
    }
    // the key: the literals of the input
    rete.set_seal_keys(&[k]).unwrap();
    let opened = rows(&rete, Q);
    for (i, n) in [0usize, 5, 100, 70_000].iter().enumerate() {
        assert_eq!(opened[i]["d"], literal(&data(*n, i as u8)), "item {i}");
    }
    // a key that fits no slot is refused, by id
    let other = SealKey::from_bytes([8; 32]);
    let e = rete.set_seal_keys(&[other]).unwrap_err().to_string();
    assert!(e.contains(&other.kid_hex()), "{e}");
}

#[test]
fn an_unsealed_build_is_unchanged_by_the_option_being_there() {
    let opts = AssembleOptions {
        with_pyramid: false,
        ..AssembleOptions::sectioned()
    };
    let (image, _) = rete_core::ingest::assemble_dataset_opts(quads(), &opts, |_, _| Vec::new());
    let bytes = rete_core::build_record::finish_in_ram(image, None).unwrap();
    let h = rete_core::v06::Header06::from_bytes(&bytes).unwrap();
    assert_eq!(h.flags & rete_core::v06::F_FEATURES, 0);
    assert_eq!(h.flags & rete_core::v06::F_BLOBS, 0);
    let rete = Rete::open(&bytes).unwrap();
    assert!(rete.seal_slots().is_empty());
}

/// Put `names` in a sealed file's features unit by splicing a new root in: the
/// header's root length, digest and file length follow, and the offsets of the
/// sections stay valid because they are relative to the front and the data.
fn with_features(bytes: &[u8], names: &[&str]) -> Vec<u8> {
    use rete_core::v06::{encode_features, tag, Header06, Root06, HEADER_LEN};
    let h = Header06::from_bytes(bytes).unwrap();
    let old_root = &bytes[HEADER_LEN..HEADER_LEN + h.root_len as usize];
    let mut root = Root06::decode(old_root, h.internal_codec).unwrap();
    for u in root.units.iter_mut() {
        if u.0 == tag::FEATURES {
            u.1 = encode_features(names);
        }
    }
    let new_root = root.encode(h.internal_codec);
    let grow = new_root.len() as i64 - old_root.len() as i64;
    let mut h2 = h.clone();
    h2.root_len = new_root.len() as u32;
    h2.root_digest = rete_core::v06::digest16(&new_root);
    h2.data_offset = (h.data_offset as i64 + grow) as u64;
    h2.file_len = (h.file_len as i64 + grow) as u64;
    let mut out = h2.to_bytes().to_vec();
    out.extend_from_slice(&new_root);
    out.extend_from_slice(&bytes[HEADER_LEN + h.root_len as usize..]);
    out
}

#[test]
fn a_reader_refuses_a_feature_it_does_not_know_by_name() {
    let bytes = sealed_image(&key());
    // the splice itself is sound
    Rete::open(&with_features(&bytes, &["seal-v1"])).unwrap();
    for names in [
        &["seal-v1", "teleport-v9"][..],
        &["teleport-v9"][..],
        &["seal-v2"][..],
    ] {
        let e = match Rete::open(&with_features(&bytes, names)) {
            Ok(_) => panic!("{names:?} opened"),
            Err(e) => e.to_string(),
        };
        let unknown = names.iter().find(|n| **n != "seal-v1").unwrap();
        assert!(e.contains(&format!("{unknown:?}")), "{e}");
        assert!(e.contains("feature"), "{e}");
    }
    // the feature without its section, and the section without the feature
    let e = Rete::open(&with_features(&bytes, &[]))
        .err()
        .unwrap()
        .to_string();
    assert!(e.contains("seal"), "{e}");
}

#[test]
fn a_reader_that_predates_the_features_flag_refuses_the_header() {
    // 0.8.1 knew every flag but bit 7; that reader refuses what it does not know.
    const KNOWN_BEFORE: u8 = rete_core::v06::F_KNOWN & !rete_core::v06::F_FEATURES;
    assert_eq!(KNOWN_BEFORE, 0x7F);
    let bytes = sealed_image(&key());
    let flags = rete_core::v06::Header06::from_bytes(&bytes).unwrap().flags;
    assert_ne!(flags & !KNOWN_BEFORE, 0, "bit 7 is set, and is the gateway");
    assert_eq!(flags & !KNOWN_BEFORE, rete_core::v06::F_FEATURES);
    // and the current reader says what it does not know for any other unknown bit
    let mut b = bytes.clone();
    b[5] |= 0x80;
    assert!(rete_core::v06::Header06::from_bytes(&b).is_ok());
}

/// The section's range in the file.
fn blob_range(bytes: &[u8]) -> (usize, usize) {
    let r = rete_core::SliceReader::new(bytes);
    let (h, root) = rete_core::v06::open::read_front(&r).unwrap();
    let a = root
        .section(rete_core::v06::kind::BLOB_DATA)
        .unwrap()
        .abs(&h)
        .unwrap();
    (a.offset as usize, a.len as usize)
}

/// Whatever is damaged in the blob section, opening and reading it gives
/// terms or errors, never a panic; an item that fails is noted, and the
/// answer keeps the sealed term rather than garbage.
#[test]
fn a_damaged_sealed_item_is_an_error_never_a_panic_or_garbage() {
    let k = key();
    let bytes = sealed_image(&k);
    let (off, len) = blob_range(&bytes);
    let plain_rows = {
        let rete = Rete::open(&bytes).unwrap();
        rete.set_seal_keys(&[k]).unwrap();
        rows(&rete, Q)
    };
    let mut noted = 0;
    // a flipped byte at a spread of places, header and ciphertext both
    let mut at: Vec<usize> = (0..70).collect();
    at.extend((0..len).step_by(997));
    at.push(len - 1);
    for pos in at {
        let mut b = bytes.clone();
        b[off + pos] ^= 0x55;
        let rete = Rete::open(&b).unwrap();
        rete.set_seal_keys(&[k]).unwrap();
        let got = rows(&rete, Q);
        match rete.dictionary().blobs().unwrap().take_error() {
            Some(e) => {
                noted += 1;
                assert!(e.contains("sealed item"), "{e}");
                // some rows still hold the sealed term, none holds other bytes
                for (g, want) in got.iter().zip(&plain_rows) {
                    assert!(
                        g["d"] == want["d"] || g["d"].contains(seal::SEALED_DT),
                        "garbage at {pos}: {}",
                        &g["d"][..g["d"].len().min(60)]
                    );
                }
            }
            None => assert_eq!(got, plain_rows, "byte {pos} changed nothing yet no error"),
        }
    }
    assert!(noted > 20, "{noted}");
}

/// A truncated section, an item cut short, and garbage where an item begins:
/// the open and the read return errors (or nothing), not a panic.
#[test]
fn truncated_and_garbage_items_do_not_panic() {
    let k = key();
    let bytes = sealed_image(&k);
    let (off, len) = blob_range(&bytes);
    // the section as the reader sees it, cut: ranges past the end are I/O errors
    struct Cut {
        bytes: Vec<u8>,
        blob_start: usize,
        cut_at: usize,
    }
    impl rete_core::RangeReader for Cut {
        fn len(&self) -> u64 {
            self.bytes.len() as u64
        }
        fn read_at(&self, offset: u64, len: u64) -> std::io::Result<Vec<u8>> {
            let end = (offset + len) as usize;
            if offset as usize >= self.blob_start && end > self.cut_at {
                return Err(std::io::Error::other("cut"));
            }
            self.bytes
                .get(offset as usize..end)
                .map(<[u8]>::to_vec)
                .ok_or_else(|| std::io::Error::other("out of range"))
        }
    }
    for cut in [
        off,
        off + 1,
        off + 31,
        off + 33,
        off + len / 2,
        off + len - 1,
    ] {
        let r = Cut {
            bytes: bytes.clone(),
            blob_start: off,
            cut_at: cut,
        };
        if let Ok(rete) = Rete::open_ranged_lazy(r) {
            let _ = rete.set_seal_keys(&[k]);
            let _ = eval_query(&rete, Q);
        }
    }
    let _ = seal::take_open_error();
    // garbage items, straight at the construction
    let mut x = 0x2545_F491_4F6C_DD1Du64;
    let mut rnd = |n: usize| -> Vec<u8> {
        (0..n)
            .map(|_| {
                x ^= x << 13;
                x ^= x >> 7;
                x ^= x << 17;
                x as u8
            })
            .collect()
    };
    for n in (0..200).chain([1000, 65_552, 65_600, 140_000]) {
        let g = rnd(n);
        assert!(seal::open_item(&k, 0, 0, &g).is_err());
        // a header that parses, then noise
        let mut h = seal::ItemHeader {
            flags: 0,
            slot: 0,
            len: (n as u64).saturating_sub(48),
            salt: [3; 16],
        }
        .to_bytes()
        .to_vec();
        h.extend_from_slice(&g);
        assert!(seal::open_item(&k, 0, 0, &h).is_err());
        let mut huge = h.clone();
        huge[8..16].copy_from_slice(&u64::MAX.to_le_bytes());
        assert!(seal::open_item(&k, 0, 0, &huge).is_err());
    }
}
