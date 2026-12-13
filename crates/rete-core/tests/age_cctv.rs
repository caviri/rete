//! The C2SP CCTV age test vectors (X25519, scrypt, header parsing, STREAM),
//! vendored in `tests/fixtures/age/cctv` (see SOURCE.md there). Each file is a
//! header of `key: value` lines, an empty line, then the age file.
//!
//! Every vector must end the way `expect` says, by the same class, and a
//! `success` vector must release the plaintext whose SHA-256 is `payload`.

use std::io::Read;
use std::path::PathBuf;

use rete_core::age::{AgeError, AgeReader, Identities};
use rete_core::{RangeReader, SliceReader};
use sha2::{Digest, Sha256};

struct Vector {
    name: String,
    expect: String,
    payload: Option<String>,
    identities: Vec<String>,
    passphrases: Vec<String>,
    armored: bool,
    file: Vec<u8>,
}

fn load(path: &PathBuf) -> Vector {
    let raw = std::fs::read(path).unwrap();
    let split = raw
        .windows(2)
        .position(|w| w == b"\n\n")
        .expect("a vector has an empty line after its header");
    let head = String::from_utf8_lossy(&raw[..split]).into_owned();
    let mut body = raw[split + 2..].to_vec();
    let mut v = Vector {
        name: path.file_name().unwrap().to_string_lossy().into_owned(),
        expect: String::new(),
        payload: None,
        identities: vec![],
        passphrases: vec![],
        armored: false,
        file: vec![],
    };
    let mut compressed = false;
    for line in head.lines() {
        let Some((k, val)) = line.split_once(": ") else {
            continue;
        };
        match k {
            "expect" => v.expect = val.to_string(),
            "payload" => v.payload = Some(val.to_string()),
            "identity" => v.identities.push(val.to_string()),
            "passphrase" => v.passphrases.push(val.to_string()),
            "armored" => v.armored = val == "yes",
            "compressed" => compressed = val == "zlib",
            _ => {}
        }
    }
    if compressed {
        let mut out = Vec::new();
        flate2::read::ZlibDecoder::new(&body[..])
            .read_to_end(&mut out)
            .unwrap();
        body = out;
    }
    v.file = body;
    v
}

fn hex(b: &[u8]) -> String {
    b.iter().map(|x| format!("{x:02x}")).collect()
}

fn run(v: &Vector) -> Result<Vec<u8>, AgeError> {
    let mut ids = Identities::new();
    for i in &v.identities {
        ids.add_secret_key(i).expect("a vector's identity parses");
    }
    for p in &v.passphrases {
        ids.add_passphrase(p.clone());
    }
    let r = AgeReader::open(SliceReader::new(&v.file), &ids)?;
    // Read it in odd pieces too: the same bytes must come out.
    let n = r.len();
    let whole = r.read_at(0, n)?;
    let mut again = Vec::new();
    let mut at = 0;
    while at < n {
        let take = (n - at).min(70_001);
        again.extend(r.read_at(at, take)?);
        at += take;
    }
    assert_eq!(whole, again, "{}: piecewise read differs", v.name);
    Ok(whole)
}

#[test]
fn cctv_vectors() {
    let dir = PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("tests/fixtures/age/cctv");
    let mut files: Vec<_> = std::fs::read_dir(&dir)
        .unwrap()
        .map(|e| e.unwrap().path())
        .filter(|p| p.file_name().is_some_and(|n| n != "SOURCE.md"))
        .collect();
    files.sort();
    assert!(files.len() > 100, "the vectors are missing");
    let (mut ok, mut failed) = (0, Vec::new());
    for path in &files {
        let v = load(path);
        let got = run(&v);
        let verdict = if v.armored {
            // Armor is refused whatever the vector says: range reads cannot use it.
            match &got {
                Err(_) => Ok(()),
                Ok(_) => Err("an armored file was opened".to_string()),
            }
        } else {
            match (&got, v.expect.as_str()) {
                (Ok(plain), "success") => match &v.payload {
                    Some(h) if *h != hex(&Sha256::digest(plain)) => {
                        Err("plaintext hash differs".to_string())
                    }
                    _ => Ok(()),
                },
                (Err(e), "success") => Err(format!("should open, got: {e}")),
                (Ok(_), want) => Err(format!("should fail ({want}) but opened")),
                (Err(e), want) if e.class() == want => Ok(()),
                (Err(e), want) => Err(format!("wanted {want}, got {} ({e})", e.class())),
            }
        };
        match verdict {
            Ok(()) => ok += 1,
            Err(why) => failed.push(format!("{}: {why}", v.name)),
        }
    }
    eprintln!("{ok} of {} vectors agree", files.len());
    assert!(
        failed.is_empty(),
        "vectors that disagree:\n{}",
        failed.join("\n")
    );
}
