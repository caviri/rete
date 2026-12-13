//! `AgeReader` against files made by the real `age` (committed fixtures, with
//! their TEST identity and passphrase), random ranges, and damaged files.
//! The fixtures: `tests/fixtures/age/` (made by `age` 1.2.1 from
//! `age-test.plain.bin`, a 195 KB .rete).

use std::io;
use std::sync::Arc;

use rete_core::age::{self, encrypt, AgeError, AgeReader, Identities, Recipients, CHUNK, CHUNK_CT};
use rete_core::{BytesReader, CountingReader, RangeReader, SliceReader};

const DIR: &str = concat!(env!("CARGO_MANIFEST_DIR"), "/tests/fixtures/age/");
const PASSPHRASE: &str = "rete-test-passphrase";

fn fixture(name: &str) -> Vec<u8> {
    std::fs::read(format!("{DIR}{name}")).unwrap()
}

fn test_identity() -> Identities {
    let mut ids = Identities::new();
    ids.add_identity_file(&String::from_utf8(fixture("test-identity.txt")).unwrap())
        .unwrap();
    ids
}

/// A tiny deterministic generator (xorshift64*), for ranges and fill bytes.
struct Rng(u64);
impl Rng {
    fn next(&mut self) -> u64 {
        self.0 ^= self.0 >> 12;
        self.0 ^= self.0 << 25;
        self.0 ^= self.0 >> 27;
        self.0.wrapping_mul(0x2545_F491_4F6C_DD1D)
    }
    fn below(&mut self, n: u64) -> u64 {
        self.next() % n
    }
}

fn fill_with(seed: u64) -> impl FnMut(&mut [u8]) -> io::Result<()> {
    let mut r = Rng(seed | 1);
    move |buf: &mut [u8]| {
        for b in buf {
            *b = r.next() as u8;
        }
        Ok(())
    }
}

fn data(n: usize, seed: u64) -> Vec<u8> {
    let mut r = Rng(seed | 1);
    (0..n).map(|_| r.next() as u8).collect()
}

const SK: [u8; 32] = [9; 32];

fn sk_ids() -> Identities {
    let mut ids = Identities::new();
    ids.add_secret_key(&age::encode_secret(&SK).unwrap())
        .unwrap();
    ids
}

fn to_sk() -> Recipients {
    let pk =
        age::parse_recipient(&age::recipient_of_secret(&age::encode_secret(&SK).unwrap()).unwrap())
            .unwrap();
    Recipients::X25519(vec![pk])
}

fn seal(plain: &[u8], seed: u64) -> Vec<u8> {
    let mut out = Vec::new();
    let mut fill = fill_with(seed);
    let n = encrypt(plain, &mut out, &to_sk(), &mut fill).unwrap();
    assert_eq!(n, plain.len() as u64);
    out
}

fn open<'a>(bytes: &'a [u8], ids: &Identities) -> Result<AgeReader<SliceReader<'a>>, AgeError> {
    AgeReader::open(SliceReader::new(bytes), ids)
}

fn read_all(r: &impl RangeReader) -> io::Result<Vec<u8>> {
    r.read_at(0, r.len())
}

#[test]
fn real_age_files_open_and_equal_the_plaintext() {
    let plain = fixture("age-test.plain.bin");
    let ct = fixture("age-test.x25519.rete.age");
    let r = open(&ct, &test_identity()).unwrap();
    assert_eq!(r.len(), plain.len() as u64);
    assert_eq!(read_all(&r).unwrap(), plain);

    let ct = fixture("age-test.scrypt.rete.age");
    let mut ids = Identities::new();
    ids.add_passphrase(PASSPHRASE.to_string());
    let r = open(&ct, &ids).unwrap();
    assert_eq!(read_all(&r).unwrap(), plain);
}

#[test]
fn a_thousand_random_ranges_equal_the_decrypted_file() {
    let plain = fixture("age-test.plain.bin");
    let ct = fixture("age-test.x25519.rete.age");
    let r = open(&ct, &test_identity()).unwrap();
    let n = plain.len() as u64;
    let c = CHUNK as u64;
    let mut ranges: Vec<(u64, u64)> = vec![
        (0, 1),
        (n - 1, 1),
        (0, n),
        (c - 1, 2),
        (c, 1),
        (2 * c - 1, 2),
        (2 * c, n - 2 * c),
        (c - 1, 1),
        (0, c),
        (c, c),
        (n, 0),
    ];
    let mut rng = Rng(0xA6E);
    while ranges.len() < 1011 {
        let off = rng.below(n);
        let len = rng.below((n - off).min(3 * c) + 1);
        ranges.push((off, len));
    }
    for (off, len) in ranges {
        let got = r.read_at(off, len).unwrap();
        assert_eq!(
            got,
            plain[off as usize..(off + len) as usize],
            "{off}+{len}"
        );
    }
    // Past the end is an error, not a short read.
    assert!(r.read_at(n - 1, 2).is_err());
    assert!(r.read_at(n + 1, 0).is_err());
    assert!(r.read_at(u64::MAX, 2).is_err());
    // A batch is the same bytes.
    let b = r.read_many(&[(0, 10), (c - 5, 10), (n - 3, 3)]).unwrap();
    assert_eq!(b[1], plain[c as usize - 5..c as usize + 5]);
}

#[test]
fn one_ciphertext_request_per_chunk_span() {
    let plain = data(CHUNK * 16 + 123, 5);
    let ct = seal(&plain, 1);
    let counting = Arc::new(CountingReader::new(SliceReader::new(&ct)));
    let r = AgeReader::open(counting.clone(), &sk_ids()).unwrap();
    // The open is the one first read: the header and 128 KiB of plaintext.
    let at_open = counting.requests();
    assert_eq!(at_open, 1, "open took {at_open} requests");
    assert!(r.resident_prefix() >= 2 * CHUNK as u64);
    // Inside the first read: free.
    assert_eq!(r.read_at(0, 2 * CHUNK as u64).unwrap(), plain[..2 * CHUNK]);
    assert_eq!(counting.requests(), at_open);
    // Four chunks in the middle: one request.
    let (off, len) = (5 * CHUNK as u64 + 10, 3 * CHUNK as u64 + 100);
    assert_eq!(
        r.read_at(off, len).unwrap(),
        plain[off as usize..(off + len) as usize]
    );
    assert_eq!(counting.requests(), at_open + 1);
    // The same again: the chunks are held.
    r.read_at(off, len).unwrap();
    assert_eq!(counting.requests(), at_open + 1);
    // Two far apart ranges in a batch: two spans, two requests.
    r.read_many(&[(9 * CHUNK as u64, 10), (13 * CHUNK as u64, 10)])
        .unwrap();
    assert_eq!(counting.requests(), at_open + 3);
    // The ciphertext asked for is the chunks, not more.
    let spent = counting.bytes_read();
    assert!(spent < ct.len() as u64, "{spent} of {}", ct.len());
}

#[test]
fn round_trips_around_the_chunk_size() {
    for n in [
        0,
        1,
        CHUNK - 1,
        CHUNK,
        CHUNK + 1,
        2 * CHUNK,
        2 * CHUNK + 1,
        3 * CHUNK - 1,
    ] {
        let plain = data(n, n as u64 + 3);
        let ct = seal(&plain, n as u64 + 11);
        let r = open(&ct, &sk_ids()).unwrap_or_else(|e| panic!("{n}: {e}"));
        assert_eq!(r.len(), n as u64);
        assert_eq!(read_all(&r).unwrap(), plain, "{n}");
        let chunks = (n / CHUNK).max(1) + usize::from(n % CHUNK != 0 && n > CHUNK);
        let _ = chunks;
    }
}

#[test]
fn a_passphrase_round_trip_and_the_wrong_one() {
    let plain = data(70_000, 8);
    let mut out = Vec::new();
    let mut fill = fill_with(77);
    encrypt(
        &plain[..],
        &mut out,
        &Recipients::Passphrase("correct horse".into()),
        &mut fill,
    )
    .unwrap();
    let mut ids = Identities::new();
    ids.add_passphrase("correct horse".into());
    assert_eq!(read_all(&open(&out, &ids).unwrap()).unwrap(), plain);
    let mut wrong = Identities::new();
    wrong.add_passphrase("battery staple".into());
    assert!(matches!(open(&out, &wrong), Err(AgeError::NoMatch(_))));
    // An identity cannot open a passphrase file, and says what is needed.
    let e = open(&out, &sk_ids()).err().unwrap();
    assert!(matches!(e, AgeError::NeedsPassphrase), "{e}");
}

#[test]
fn refusals_say_why() {
    let ct = fixture("age-test.x25519.rete.age");
    // No identity.
    let e = open(&ct, &Identities::new()).err().unwrap();
    assert!(matches!(e, AgeError::NeedsKey));
    assert!(e.to_string().contains("--identity"), "{e}");
    // A different identity.
    let e = open(&ct, &sk_ids()).err().unwrap();
    assert!(matches!(e, AgeError::NoMatch(_)), "{e}");
    // Armored.
    let armored = b"-----BEGIN AGE ENCRYPTED FILE-----\nYWdl\n-----END AGE ENCRYPTED FILE-----\n";
    let e = open(armored, &test_identity()).err().unwrap();
    assert!(matches!(e, AgeError::Armored), "{e}");
    assert!(e.to_string().contains("armored"), "{e}");
    // Not age at all.
    let e = open(&fixture("age-test.plain.bin"), &test_identity())
        .err()
        .unwrap();
    assert!(matches!(e, AgeError::Header(_)), "{e}");
    // An SSH recipient, by name.
    let ssh = b"age-encryption.org/v1\n-> ssh-ed25519 aaaaaa AAAA\nAAAA\n--- AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA\nxxxxxxxxxxxxxxxxxxxxxxxx";
    let e = open(ssh, &test_identity()).err().unwrap();
    assert!(
        matches!(&e, AgeError::Unsupported(n) if n.contains("ssh-ed25519")),
        "{e}"
    );
}

/// The offsets of a file made by [`seal`]: where the MAC line starts, the
/// header's end, and the payload's start.
fn layout(ct: &[u8]) -> (usize, usize, usize) {
    let mac_line = ct.windows(5).position(|w| w == b"\n--- ").unwrap() + 1;
    let header_end = mac_line + 4 + 43 + 1;
    (mac_line, header_end, header_end + 16)
}

fn swap_char(b: &mut u8) {
    *b = if *b == b'A' { b'B' } else { b'A' };
}

#[test]
fn damage_in_the_header_is_an_error_by_name() {
    let plain = data(CHUNK * 6 + 10, 21);
    let ct = seal(&plain, 31);
    let ids = sk_ids();
    let (mac_line, header_end, _) = layout(&ct);

    // The MAC: a different but valid character in the middle.
    let mut bad = ct.clone();
    swap_char(&mut bad[mac_line + 4 + 10]);
    assert!(matches!(open(&bad, &ids), Err(AgeError::Mac)));

    // The stanza share and body: a different valid character.
    let share_at = ct.windows(10).position(|w| w == b"-> X25519 ").unwrap() + 10;
    let mut bad = ct.clone();
    swap_char(&mut bad[share_at + 5]);
    assert!(matches!(open(&bad, &ids), Err(AgeError::NoMatch(_))));
    let body_at = share_at + 44;
    let mut bad = ct.clone();
    swap_char(&mut bad[body_at + 5]);
    assert!(matches!(open(&bad, &ids), Err(AgeError::NoMatch(_))));

    // Any single flipped bit anywhere in the header is an error, never a panic.
    for at in 0..header_end {
        for bit in [0u8, 3, 7] {
            let mut bad = ct.clone();
            bad[at] ^= 1 << bit;
            assert!(open(&bad, &ids).is_err(), "bit {bit} of header byte {at}");
        }
    }
}

#[test]
fn damage_in_each_chunk_names_the_chunk() {
    let plain = data(CHUNK * 5 + 777, 41);
    let ct = seal(&plain, 51);
    let ids = sk_ids();
    let (_, _, payload) = layout(&ct);
    let chunks = 6u64;
    for c in 0..chunks {
        let start = payload + c as usize * CHUNK_CT;
        for at in [start + 5, (start + CHUNK_CT - 1).min(ct.len() - 1)] {
            let mut bad = ct.clone();
            bad[at] ^= 0x01;
            // A chunk the open reads (the head, the last) fails at open; a
            // middle one fails when it is read. Both name the chunk.
            let err = match open(&bad, &ids) {
                Err(e) => e,
                Ok(r) => read_all(&r)
                    .expect_err("a damaged chunk must not decrypt")
                    .into_age(),
            };
            match err {
                AgeError::Chunk { index, .. } => assert_eq!(index, c, "flip at {at}"),
                e => panic!("chunk {c}: {e}"),
            }
        }
    }
}

trait IntoAge {
    fn into_age(self) -> AgeError;
}
impl IntoAge for io::Error {
    fn into_age(self) -> AgeError {
        // The reader reports a chunk failure as InvalidData holding the AgeError.
        match self.into_inner().map(|b| b.downcast::<AgeError>()) {
            Some(Ok(e)) => *e,
            _ => panic!("not an age error"),
        }
    }
}

/// Open, then authenticate the last chunk: what a reader that touches the
/// whole file does. `Rete` does not need the second step: it checks the length.
fn fails(bytes: &[u8], ids: &Identities) -> Option<AgeError> {
    match open(bytes, ids) {
        Err(e) => Some(e),
        Ok(r) => r.verify_last().err(),
    }
}

#[test]
fn truncation_at_and_between_chunk_edges_is_an_error() {
    let plain = data(CHUNK * 5 + 777, 61);
    let ct = seal(&plain, 71);
    let ids = sk_ids();
    let (_, header_end, payload) = layout(&ct);
    // At a chunk edge: the cut file ends on a chunk that was not the last, so
    // it does not authenticate as the last one.
    for k in 1..=5usize {
        let cut = payload + k * CHUNK_CT;
        let e = fails(&ct[..cut], &ids).expect("cut at an edge");
        assert!(matches!(e, AgeError::Chunk { .. }), "edge {k}: {e}");
    }
    // Between edges, and just inside the last chunk.
    for cut in [
        payload + CHUNK_CT + 100,
        payload + 3 * CHUNK_CT + 1,
        ct.len() - 1,
        ct.len() - 16,
        ct.len() - 17,
    ] {
        assert!(fails(&ct[..cut], &ids).is_some(), "cut at {cut}");
    }
    // Inside the nonce, before it, in the header, empty.
    for cut in [
        payload,
        payload + 1,
        payload - 1,
        header_end,
        header_end - 3,
        30,
        5,
        0,
    ] {
        assert!(fails(&ct[..cut], &ids).is_some(), "cut at {cut}");
    }
    // Garbage after the last chunk.
    let mut more = ct.clone();
    more.extend_from_slice(&[0u8; 40]);
    assert!(fails(&more, &ids).is_some());
    // A last chunk with nothing in it, after a full one: refused at open.
    let mut cut = ct[..payload + 5 * CHUNK_CT].to_vec();
    cut.extend_from_slice(&[0u8; 16]);
    let e = open(&cut, &ids).err().unwrap();
    assert!(matches!(e, AgeError::Payload(_)), "{e}");
}

#[test]
fn a_header_over_64_kib_is_refused() {
    // 600 stanzas of an unknown type, each ~110 bytes, past 64 KiB, then a MAC.
    let mut h = String::from("age-encryption.org/v1\n");
    let body = "A".repeat(43);
    while h.len() < 64 * 1024 + 1 {
        h.push_str(&format!(
            "-> grease-stanza-type {}\n{body}\n",
            "x".repeat(40)
        ));
    }
    h.push_str("--- AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA\n");
    let mut file = h.into_bytes();
    file.extend_from_slice(&[0u8; 200]);
    let e = open(&file, &test_identity()).err().unwrap();
    assert!(
        matches!(&e, AgeError::Header(m) if m.contains("64 KiB")),
        "{e}"
    );
    // Not even a MAC line, only stanzas: still refused, not read forever.
    let mut h = String::from("age-encryption.org/v1\n");
    while h.len() < 200 * 1024 {
        h.push_str(&format!(
            "-> grease-stanza-type {}\n{body}\n",
            "x".repeat(40)
        ));
    }
    let e = open(h.as_bytes(), &test_identity()).err().unwrap();
    assert!(matches!(e, AgeError::Header(_)), "{e}");
}

fn crafted(stanza: &str) -> Vec<u8> {
    let mut v = b"age-encryption.org/v1\n".to_vec();
    v.extend_from_slice(stanza.as_bytes());
    v.extend_from_slice(b"--- AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA\n");
    v.extend_from_slice(&[0u8; 16 + 64]);
    v
}

#[test]
fn scrypt_work_factor_23_and_an_all_zero_share_are_refused() {
    let salt = "A".repeat(22); // 16 zero bytes
    let body = "A".repeat(43); // 32 zero bytes
    let mut ids = Identities::new();
    ids.add_passphrase("x".into());
    let e = open(&crafted(&format!("-> scrypt {salt} 23\n{body}\n")), &ids)
        .err()
        .unwrap();
    assert!(matches!(e, AgeError::WorkFactor(23)), "{e}");
    assert!(e.to_string().contains("2^22"), "{e}");
    // Not a plain decimal.
    for wf in [
        "0",
        "018",
        "+18",
        "-1",
        "0x12",
        "18 ",
        "99999999999999999999",
    ] {
        let f = crafted(&format!("-> scrypt {salt} {wf}\n{body}\n"));
        assert!(open(&f, &ids).is_err(), "work factor {wf:?}");
    }
    // scrypt beside another stanza.
    let f = crafted(&format!(
        "-> scrypt {salt} 10\n{body}\n-> X25519 {body}\n{body}\n"
    ));
    assert!(matches!(open(&f, &ids), Err(AgeError::Header(_))));
    // A zero share (the identity element) gives an all-zero shared secret.
    let e = open(
        &crafted(&format!("-> X25519 {body}\n{body}\n")),
        &test_identity(),
    )
    .err()
    .unwrap();
    assert!(
        matches!(&e, AgeError::Header(m) if m.contains("all zero")),
        "{e}"
    );
}

#[test]
fn the_engine_opens_an_age_file_like_the_plain_one() {
    use rete_core::{eval_query, QueryOutput, Rete};
    let plain = fixture("age-test.plain.bin");
    let ct = fixture("age-test.x25519.rete.age");
    let q = "SELECT (COUNT(*) AS ?n) WHERE { ?s <http://example.org/next> ?o }";
    let want = {
        let r = Rete::open(&plain).unwrap();
        format!("{:?}", eval_query(&r, q).unwrap())
    };
    // Installed identities are process-wide: everything touching them is here.
    age::install_identities(None);
    let e = Rete::open(&ct).err().unwrap();
    assert!(e.to_string().contains("--identity"), "{e}");
    let e = Rete::open_ranged_lazy(BytesReader(Arc::from(&ct[..])))
        .err()
        .unwrap();
    assert!(e.to_string().contains("--identity"), "{e}");
    age::install_identities(Some(test_identity()));
    let eager = Rete::open(&ct).unwrap();
    assert_eq!(format!("{:?}", eval_query(&eager, q).unwrap()), want);
    let lazy = Rete::open_ranged_lazy(BytesReader(Arc::from(&ct[..]))).unwrap();
    let got = eval_query(&lazy, q).unwrap();
    assert!(matches!(got, QueryOutput::Select(..)));
    assert_eq!(format!("{got:?}"), want);
    // A file cut short: at a chunk edge, and inside a chunk. The engine opens
    // it by the .rete's own length check, and says the file is truncated.
    let payload_at = layout(&ct).2;
    for cut in [
        payload_at + CHUNK_CT,
        payload_at + 2 * CHUNK_CT,
        payload_at + CHUNK_CT + 1000,
        ct.len() - 100,
    ] {
        let part = ct[..cut].to_vec();
        let e = Rete::open_ranged_lazy(BytesReader(Arc::from(&part[..])))
            .err()
            .unwrap_or_else(|| panic!("cut at {cut} opened"));
        assert!(e.to_string().contains("truncated"), "cut at {cut}: {e}");
        assert!(Rete::open(&part).is_err(), "eager, cut at {cut}");
    }
    age::install_identities(None);
}
