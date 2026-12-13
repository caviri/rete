//! Sealed values: the construction that encrypts a stored file (`0x08`, header
//! flag [`crate::v06::F_FEATURES`], feature `seal-v1`). The blob section
//! ([`crate::blob`]) holds the items; this module is the whole of the crypto.
//!
//! One item is a 32-byte header and AES-256-GCM segments of 64 KiB:
//!
//! ```text
//! 0   4  magic "RSL1"
//! 4   1  version 1
//! 5   1  flags (0 in step 1)
//! 6   1  log2 of the segment size (16)
//! 7   1  slot
//! 8   8  plaintext length, u64 LE
//! 16  16 item salt
//! 32  .. segments: ciphertext (<= 65,536 B) || tag (16 B), n = max(1, ceil(len / 65,536))
//! ```
//!
//! - Item salt: `BLAKE3-keyed(K_salt, plaintext)[..16]`, with
//!   `K_salt = HKDF-SHA256(K, salt "rete/seal/v1", info "item-salt")`. The same
//!   plaintext under the same key always gives the same item, so a build is
//!   reproducible and equal files are one item.
//! - Item key: `HKDF-SHA256(ikm K, salt item salt, info "rete/seal/v1 item" || slot u8 || rel u64 LE)`,
//!   where `rel` is the item's offset in the blob section.
//! - Segment `i`: nonce = `i` as 11 bytes big-endian, then 1 byte that is 1 for
//!   the last segment and 0 for the others; associated data = the 32 header
//!   bytes || `rel` u64 LE.
//! - Key id: `HKDF-SHA256(ikm K, salt "rete/seal/v1", info "kid")[..8]`.

use std::collections::HashMap;
use std::sync::{Mutex, OnceLock};

use aes_gcm::aead::{Aead, KeyInit, Payload};
use aes_gcm::{Aes256Gcm, Nonce};
use hkdf::Hkdf;
use sha2::Sha256;

/// Datatype of a sealed reference term.
pub const SEALED_DT: &str = "https://w3id.org/rete/ns#sealed";
/// `fn:isSealed(?x)`.
pub const FN_IS_SEALED: &str = "https://w3id.org/rete/fn#isSealed";
/// The feature name a sealed file lists (`F_FEATURES` root unit).
pub const FEATURE: &str = "seal-v1";
/// The scheme name in the seal section.
pub const SCHEME: &str = "rete-seal-v1";

/// Item magic.
pub const MAGIC: [u8; 4] = *b"RSL1";
/// Item header length.
pub const HEADER_LEN: usize = 32;
/// log2 of the segment size.
pub const SEGMENT_LOG2: u8 = 16;
/// Plaintext bytes per segment.
pub const SEGMENT: usize = 1 << SEGMENT_LOG2;
/// GCM tag length.
pub const TAG_LEN: usize = 16;

const HKDF_SALT: &[u8] = b"rete/seal/v1";
const ITEM_INFO: &[u8] = b"rete/seal/v1 item";

/// Why a sealed item or key did not open.
#[derive(Debug, Clone, PartialEq, Eq, thiserror::Error)]
pub enum SealError {
    /// The key file is not 32 raw bytes or 64 hex characters.
    #[error("seal key: expected 32 raw bytes or 64 hex characters")]
    KeyFormat,
    /// The stored bytes are shorter than a header, or not the length the header says.
    #[error("sealed item truncated or the wrong length")]
    Length,
    /// The first four bytes are not `RSL1`.
    #[error("sealed item: bad magic")]
    Magic,
    /// A header field this reader does not know.
    #[error("sealed item: {0}")]
    Header(&'static str),
    /// The slot in the header is not the slot asked for.
    #[error("sealed item: slot {found}, expected {expected}")]
    Slot {
        /// Slot in the item.
        found: u8,
        /// Slot of the key given.
        expected: u8,
    },
    /// A segment's tag failed: wrong key, a moved item, or damaged bytes.
    #[error("sealed item: segment {0} failed to open (wrong key, moved item, or damaged bytes)")]
    Segment(u64),
}

/// A 32-byte sealing key. Never printed. `Copy` so a build option holding one
/// stays `Copy` like the rest of them.
#[derive(Clone, Copy, PartialEq, Eq)]
pub struct SealKey([u8; 32]);

impl std::fmt::Debug for SealKey {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        write!(f, "SealKey(kid {})", self.kid_hex())
    }
}

fn hex(b: &[u8]) -> String {
    b.iter().map(|x| format!("{x:02x}")).collect()
}

fn unhex(s: &str) -> Option<Vec<u8>> {
    let b = s.as_bytes();
    if !b.len().is_multiple_of(2) {
        return None;
    }
    b.chunks(2)
        .map(|p| {
            let hi = (p[0] as char).to_digit(16)?;
            let lo = (p[1] as char).to_digit(16)?;
            Some((hi * 16 + lo) as u8)
        })
        .collect()
}

impl SealKey {
    /// A key from 32 bytes.
    pub fn from_bytes(b: [u8; 32]) -> Self {
        SealKey(b)
    }

    /// A key from a key file's bytes: 64 hex characters with an optional
    /// trailing newline, or exactly 32 raw bytes.
    pub fn from_file_bytes(b: &[u8]) -> Result<Self, SealError> {
        let t = b
            .strip_suffix(b"\r\n")
            .or_else(|| b.strip_suffix(b"\n"))
            .unwrap_or(b);
        if t.len() == 64 {
            if let Some(v) = std::str::from_utf8(t).ok().and_then(unhex) {
                let mut k = [0u8; 32];
                k.copy_from_slice(&v);
                return Ok(SealKey(k));
            }
        }
        if b.len() == 32 {
            let mut k = [0u8; 32];
            k.copy_from_slice(b);
            return Ok(SealKey(k));
        }
        Err(SealError::KeyFormat)
    }

    /// The key as 64 hex characters, as `rete keygen --seal` prints it.
    pub fn to_hex(&self) -> String {
        hex(&self.0)
    }

    fn hkdf(&self, salt: &[u8], info: &[u8], out: &mut [u8]) {
        Hkdf::<Sha256>::new(Some(salt), &self.0)
            .expand(info, out)
            .expect("HKDF output length is at most 255 * 32");
    }

    /// The key id: `HKDF(K, salt "rete/seal/v1", info "kid")[..8]`.
    pub fn kid(&self) -> [u8; 8] {
        let mut k = [0u8; 8];
        self.hkdf(HKDF_SALT, b"kid", &mut k);
        k
    }

    /// [`kid`](Self::kid) as 16 hex characters.
    pub fn kid_hex(&self) -> String {
        hex(&self.kid())
    }

    /// `K_salt`, the BLAKE3 key of the item salts.
    pub fn salt_key(&self) -> [u8; 32] {
        let mut k = [0u8; 32];
        self.hkdf(HKDF_SALT, b"item-salt", &mut k);
        k
    }

    /// The key of the keyed BLAKE3 that digests a sealed build's inputs
    /// (`HKDF(K, salt "rete/seal/v1", info "input-digest")`, 32 bytes).
    pub fn input_digest_key(&self) -> [u8; 32] {
        let mut k = [0u8; 32];
        self.hkdf(HKDF_SALT, b"input-digest", &mut k);
        k
    }

    /// The item salt of `plaintext`: keyed BLAKE3, first 16 bytes. It is also
    /// the content key the builds dedup on; no unkeyed hash of a sealed
    /// plaintext exists anywhere.
    pub fn item_salt(&self, plaintext: &[u8]) -> [u8; 16] {
        let h = blake3::keyed_hash(&self.salt_key(), plaintext);
        let mut s = [0u8; 16];
        s.copy_from_slice(&h.as_bytes()[..16]);
        s
    }

    /// The key of one item: unique per content and per position.
    pub fn item_key(&self, salt: &[u8; 16], slot: u8, rel: u64) -> [u8; 32] {
        let mut info = Vec::with_capacity(ITEM_INFO.len() + 9);
        info.extend_from_slice(ITEM_INFO);
        info.push(slot);
        info.extend_from_slice(&rel.to_le_bytes());
        let mut k = [0u8; 32];
        self.hkdf(salt, &info, &mut k);
        k
    }
}

/// Segments of an item with `len` plaintext bytes: `max(1, ceil(len / 65,536))`.
pub fn segment_count(len: u64) -> u64 {
    len.div_ceil(SEGMENT as u64).max(1)
}

/// Stored length of an item with `len` plaintext bytes; `None` on overflow.
pub fn stored_len(len: u64) -> Option<u64> {
    segment_count(len)
        .checked_mul(TAG_LEN as u64)?
        .checked_add(len)?
        .checked_add(HEADER_LEN as u64)
}

/// The parsed 32-byte item header.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct ItemHeader {
    /// Slot of the key.
    pub slot: u8,
    /// Plaintext length.
    pub len: u64,
    /// The item salt.
    pub salt: [u8; 16],
}

impl ItemHeader {
    /// The 32 header bytes.
    pub fn to_bytes(&self) -> [u8; HEADER_LEN] {
        let mut b = [0u8; HEADER_LEN];
        b[0..4].copy_from_slice(&MAGIC);
        b[4] = 1;
        b[5] = 0;
        b[6] = SEGMENT_LOG2;
        b[7] = self.slot;
        b[8..16].copy_from_slice(&self.len.to_le_bytes());
        b[16..32].copy_from_slice(&self.salt);
        b
    }

    /// Parse the first 32 bytes of an item; every field is untrusted.
    pub fn parse(b: &[u8]) -> Result<Self, SealError> {
        let h = b.get(..HEADER_LEN).ok_or(SealError::Length)?;
        if h[0..4] != MAGIC {
            return Err(SealError::Magic);
        }
        if h[4] != 1 {
            return Err(SealError::Header("unknown version"));
        }
        if h[5] != 0 {
            return Err(SealError::Header("unknown flags"));
        }
        if h[6] != SEGMENT_LOG2 {
            return Err(SealError::Header("unknown segment size"));
        }
        let mut salt = [0u8; 16];
        salt.copy_from_slice(&h[16..32]);
        Ok(ItemHeader {
            slot: h[7],
            len: u64::from_le_bytes(h[8..16].try_into().expect("8 bytes")),
            salt,
        })
    }
}

fn nonce(i: u64, last: bool) -> [u8; 12] {
    let mut n = [0u8; 12];
    n[3..11].copy_from_slice(&i.to_be_bytes());
    n[11] = u8::from(last);
    n
}

fn aad(header: &[u8], rel: u64) -> Vec<u8> {
    let mut a = Vec::with_capacity(HEADER_LEN + 8);
    a.extend_from_slice(header);
    a.extend_from_slice(&rel.to_le_bytes());
    a
}

/// Encrypt `plaintext` as the item at offset `rel` of the blob section.
pub fn seal_item(key: &SealKey, slot: u8, rel: u64, plaintext: &[u8]) -> Vec<u8> {
    let head = ItemHeader {
        slot,
        len: plaintext.len() as u64,
        salt: key.item_salt(plaintext),
    }
    .to_bytes();
    let ik = key.item_key(
        &ItemHeader::parse(&head).expect("own header").salt,
        slot,
        rel,
    );
    let cipher = Aes256Gcm::new_from_slice(&ik).expect("32-byte key");
    let ad = aad(&head, rel);
    let n = segment_count(plaintext.len() as u64);
    let mut out = Vec::with_capacity(HEADER_LEN + plaintext.len() + TAG_LEN * n as usize);
    out.extend_from_slice(&head);
    for i in 0..n {
        let lo = (i as usize) * SEGMENT;
        let seg = &plaintext[lo.min(plaintext.len())..(lo + SEGMENT).min(plaintext.len())];
        let ct = cipher
            .encrypt(
                Nonce::from_slice(&nonce(i, i + 1 == n)),
                Payload { msg: seg, aad: &ad },
            )
            .expect("AES-GCM encryption of a segment cannot fail");
        out.extend_from_slice(&ct);
    }
    out
}

/// Decrypt the item stored at offset `rel`. `stored` is the whole item.
pub fn open_item(key: &SealKey, slot: u8, rel: u64, stored: &[u8]) -> Result<Vec<u8>, SealError> {
    let head = ItemHeader::parse(stored)?;
    if head.slot != slot {
        return Err(SealError::Slot {
            found: head.slot,
            expected: slot,
        });
    }
    open_with_item_key(&key.item_key(&head.salt, slot, rel), rel, stored)
}

/// Decrypt an item with its item key (what a key server hands out in place of
/// `K`). Checks the length against the header before allocating anything.
pub fn open_with_item_key(
    item_key: &[u8; 32],
    rel: u64,
    stored: &[u8],
) -> Result<Vec<u8>, SealError> {
    let head = ItemHeader::parse(stored)?;
    if stored_len(head.len) != Some(stored.len() as u64) {
        return Err(SealError::Length);
    }
    let cipher = Aes256Gcm::new_from_slice(item_key).expect("32-byte key");
    let ad = aad(&stored[..HEADER_LEN], rel);
    let n = segment_count(head.len);
    let mut out = Vec::with_capacity(head.len as usize);
    let mut at = HEADER_LEN;
    for i in 0..n {
        let plain = if i + 1 == n {
            head.len as usize - (n as usize - 1) * SEGMENT
        } else {
            SEGMENT
        };
        let seg = &stored[at..at + plain + TAG_LEN];
        at += plain + TAG_LEN;
        let pt = cipher
            .decrypt(
                Nonce::from_slice(&nonce(i, i + 1 == n)),
                Payload { msg: seg, aad: &ad },
            )
            .map_err(|_| SealError::Segment(i))?;
        out.extend_from_slice(&pt);
    }
    Ok(out)
}

/// One slot of the seal section: a slot number and the key id it takes.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Slot {
    /// Slot number.
    pub slot: u8,
    /// Key id, 16 hex characters.
    pub kid: String,
}

/// The seal section (front kind 9): one JSON object. Step 1 writes slot 0.
pub fn section_json(slots: &[Slot]) -> Vec<u8> {
    let mut s = String::new();
    s.push_str(&format!(
        "{{\"scheme\":\"{SCHEME}\",\"aead\":\"AES-256-GCM\",\"kdf\":\"HKDF-SHA256\",\"segment\":{SEGMENT},\"slots\":["
    ));
    for (i, sl) in slots.iter().enumerate() {
        if i > 0 {
            s.push(',');
        }
        s.push_str(&format!("{{\"slot\":{},\"kid\":\"{}\"}}", sl.slot, sl.kid));
    }
    s.push_str("]}");
    s.into_bytes()
}

/// Parse the seal section; refuses another scheme, cipher, KDF or segment size.
pub fn parse_section(b: &[u8]) -> Result<Vec<Slot>, &'static str> {
    let v: serde_json::Value =
        serde_json::from_slice(b).map_err(|_| "the seal section is not JSON")?;
    let field = |k: &str| v.get(k).and_then(|x| x.as_str());
    if field("scheme") != Some(SCHEME) {
        return Err("the seal section names another scheme");
    }
    if field("aead") != Some("AES-256-GCM") || field("kdf") != Some("HKDF-SHA256") {
        return Err("the seal section names another cipher or KDF");
    }
    if v.get("segment").and_then(|x| x.as_u64()) != Some(SEGMENT as u64) {
        return Err("the seal section names another segment size");
    }
    let slots = v
        .get("slots")
        .and_then(|x| x.as_array())
        .ok_or("the seal section has no slots")?;
    let mut out = Vec::with_capacity(slots.len());
    for s in slots {
        let slot = s
            .get("slot")
            .and_then(|x| x.as_u64())
            .and_then(|x| u8::try_from(x).ok())
            .ok_or("a seal slot is not a number")?;
        let kid = s
            .get("kid")
            .and_then(|x| x.as_str())
            .filter(|k| k.len() == 16 && unhex(k).is_some())
            .ok_or("a seal slot has no key id")?;
        out.push(Slot {
            slot,
            kid: kid.to_string(),
        });
    }
    Ok(out)
}

// ---------------------------------------------------------------------------
// Reference terms
// ---------------------------------------------------------------------------

const SEALED_TAIL: &str = "\"^^<https://w3id.org/rete/ns#sealed>";

/// A sealed reference term, parsed: `"<slot>:<rel>:<len>:<mime>"^^rete:sealed`.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct SealedRef {
    /// Slot of the key.
    pub slot: u8,
    /// Offset of the item in the blob section.
    pub rel: u64,
    /// Plaintext length.
    pub len: u64,
    /// Sniffed MIME type of the plaintext.
    pub mime: String,
}

impl SealedRef {
    /// The N-Triples literal token.
    pub fn token(&self) -> String {
        format!(
            "\"{}:{}:{}:{}{SEALED_TAIL}",
            self.slot, self.rel, self.len, self.mime
        )
    }

    /// Parse a literal token; `None` unless it is a sealed reference.
    pub fn parse_token(t: &str) -> Option<Self> {
        let body = t.strip_prefix('"')?.strip_suffix(SEALED_TAIL)?;
        let mut it = body.splitn(4, ':');
        Some(SealedRef {
            slot: it.next()?.parse().ok()?,
            rel: it.next()?.parse().ok()?,
            len: it.next()?.parse().ok()?,
            mime: it.next()?.to_string(),
        })
    }

    /// Bytes the item takes in the blob section.
    pub fn stored_len(&self) -> Option<u64> {
        stored_len(self.len)
    }
}

/// Is this term token a sealed reference?
pub fn is_sealed_token(t: &str) -> bool {
    t.ends_with(SEALED_TAIL)
}

// ---------------------------------------------------------------------------
// Keys given to a reader
// ---------------------------------------------------------------------------

/// The keys a process opens files with (`rete ... --key FILE`). Files opened
/// after [`install_keys`] attach them to their slots.
#[derive(Debug, Clone)]
pub struct Installed {
    /// The keys.
    pub keys: Vec<SealKey>,
    /// Refuse a file none of whose slots a key matches (and a key that matches
    /// no slot), by name.
    pub strict: bool,
}

static INSTALLED: OnceLock<Mutex<Option<Installed>>> = OnceLock::new();

fn installed_cell() -> &'static Mutex<Option<Installed>> {
    INSTALLED.get_or_init(|| Mutex::new(None))
}

/// Set the keys every file opened from now on is given.
pub fn install_keys(i: Option<Installed>) {
    *installed_cell().lock().unwrap_or_else(|e| e.into_inner()) = i;
}

/// The installed keys, if any.
pub fn installed_keys() -> Option<Installed> {
    installed_cell()
        .lock()
        .unwrap_or_else(|e| e.into_inner())
        .clone()
}

static OPEN_ERROR: OnceLock<Mutex<Option<String>>> = OnceLock::new();

fn error_cell() -> &'static Mutex<Option<String>> {
    OPEN_ERROR.get_or_init(|| Mutex::new(None))
}

/// Remember the first sealed item that failed to open in this process: the
/// answer path has no error channel, so the CLI asks at the end
/// ([`take_open_error`]).
pub fn note_open_error(msg: String) {
    let mut g = error_cell().lock().unwrap_or_else(|e| e.into_inner());
    if g.is_none() {
        *g = Some(msg);
    }
}

/// The first failure noted, once.
pub fn take_open_error() -> Option<String> {
    error_cell()
        .lock()
        .unwrap_or_else(|e| e.into_inner())
        .take()
}

/// The keys of a store by slot, after matching key ids against the file's slots.
/// With `strict`, a key that matches no slot is an error naming its kid.
pub fn match_keys(
    slots: &[Slot],
    keys: &[SealKey],
    strict: bool,
) -> Result<HashMap<u8, SealKey>, String> {
    let mut out = HashMap::new();
    for k in keys {
        let kid = k.kid_hex();
        match slots.iter().find(|s| s.kid == kid) {
            Some(s) => {
                out.insert(s.slot, *k);
            }
            None if strict => {
                return Err(format!(
                    "the key with id {kid} matches no slot of this file (slots: {})",
                    if slots.is_empty() {
                        "none, the file is not sealed".to_string()
                    } else {
                        slots
                            .iter()
                            .map(|s| format!("{} = {}", s.slot, s.kid))
                            .collect::<Vec<_>>()
                            .join(", ")
                    }
                ))
            }
            None => {}
        }
    }
    Ok(out)
}

#[cfg(test)]
mod tests {
    use super::*;
    use sha2::Digest;

    pub(crate) fn key() -> SealKey {
        SealKey::from_bytes(*b"0123456789abcdef0123456789abcdef")
    }

    fn data(n: usize) -> Vec<u8> {
        (0..n)
            .map(|i| (i.wrapping_mul(7).wrapping_add(3)) as u8)
            .collect()
    }

    const SIZES: [usize; 7] = [0, 1, 65_535, 65_536, 65_537, 3 * 65_536 + 5, 2 * 65_536];

    #[test]
    fn round_trips_at_every_boundary() {
        let k = key();
        for &n in &SIZES {
            let p = data(n);
            let s = seal_item(&k, 0, 4096, &p);
            assert_eq!(s.len() as u64, stored_len(n as u64).unwrap(), "n={n}");
            assert_eq!(open_item(&k, 0, 4096, &s).unwrap(), p, "n={n}");
        }
    }

    #[test]
    fn same_input_and_key_give_the_same_bytes() {
        let k = key();
        let p = data(70_000);
        assert_eq!(seal_item(&k, 0, 17, &p), seal_item(&k, 0, 17, &p));
        // another position is another item
        assert_ne!(
            seal_item(&k, 0, 17, &p)[32..],
            seal_item(&k, 0, 18, &p)[32..]
        );
        // another key is another item, with another kid
        let k2 = SealKey::from_bytes([9; 32]);
        assert_ne!(seal_item(&k2, 0, 17, &p), seal_item(&k, 0, 17, &p));
        assert_ne!(k.kid(), k2.kid());
    }

    #[test]
    fn a_flipped_bit_in_any_part_fails() {
        let k = key();
        let p = data(2 * 65_536 + 10);
        let s = seal_item(&k, 0, 100, &p);
        let n = s.len();
        // magic, version, flags, log2, slot, length, salt, each segment's
        // first and last byte, each tag
        let seg = SEGMENT + TAG_LEN;
        let mut spots: Vec<usize> = (0..HEADER_LEN).collect();
        for i in 0..3 {
            let lo = HEADER_LEN + i * seg;
            spots.push(lo);
            spots.push((lo + seg - 1).min(n - 1));
            spots.push((lo + seg - TAG_LEN).min(n - 1));
        }
        for at in spots {
            for bit in [0u8, 7] {
                let mut bad = s.clone();
                bad[at] ^= 1 << bit;
                assert!(open_item(&k, 0, 100, &bad).is_err(), "byte {at} bit {bit}");
            }
        }
    }

    #[test]
    fn a_swapped_segment_fails() {
        let k = key();
        let s = seal_item(&k, 0, 0, &data(3 * 65_536));
        let seg = SEGMENT + TAG_LEN;
        let (a, b) = (HEADER_LEN, HEADER_LEN + seg);
        let mut bad = s.clone();
        bad[a..a + seg].copy_from_slice(&s[b..b + seg]);
        bad[b..b + seg].copy_from_slice(&s[a..a + seg]);
        assert_eq!(open_item(&k, 0, 0, &bad), Err(SealError::Segment(0)));
    }

    #[test]
    fn a_truncated_last_segment_fails() {
        let k = key();
        let p = data(2 * 65_536);
        let s = seal_item(&k, 0, 0, &p);
        // dropped whole last segment, with the header length cut to match
        let seg = SEGMENT + TAG_LEN;
        let mut bad = s[..s.len() - seg].to_vec();
        bad[8..16].copy_from_slice(&(65_536u64).to_le_bytes());
        assert_eq!(open_item(&k, 0, 0, &bad), Err(SealError::Segment(0)));
        // cut bytes: the length no longer matches
        assert_eq!(
            open_item(&k, 0, 0, &s[..s.len() - 1]),
            Err(SealError::Length)
        );
        // anything shorter than a header
        for n in 0..HEADER_LEN {
            assert!(open_item(&k, 0, 0, &s[..n]).is_err());
        }
    }

    #[test]
    fn an_item_moved_to_another_rel_fails() {
        let k = key();
        let s = seal_item(&k, 0, 100, &data(1000));
        assert_eq!(open_item(&k, 0, 101, &s), Err(SealError::Segment(0)));
        assert_eq!(open_item(&k, 0, 0, &s), Err(SealError::Segment(0)));
    }

    #[test]
    fn a_wrong_key_fails_and_is_told_apart_by_kid() {
        let k = key();
        let other = SealKey::from_bytes([1; 32]);
        let s = seal_item(&k, 0, 0, b"secret");
        assert_eq!(open_item(&other, 0, 0, &s), Err(SealError::Segment(0)));
        assert_ne!(k.kid_hex(), other.kid_hex());
        let slots = [Slot {
            slot: 0,
            kid: k.kid_hex(),
        }];
        assert!(match_keys(&slots, std::slice::from_ref(&k), true)
            .unwrap()
            .contains_key(&0));
        let e = match_keys(&slots, std::slice::from_ref(&other), true).unwrap_err();
        assert!(e.contains(&other.kid_hex()), "{e}");
        assert!(match_keys(&slots, &[other], false).unwrap().is_empty());
    }

    #[test]
    fn a_wrong_slot_is_named() {
        let k = key();
        let s = seal_item(&k, 3, 0, b"x");
        assert_eq!(
            open_item(&k, 0, 0, &s),
            Err(SealError::Slot {
                found: 3,
                expected: 0
            })
        );
        assert_eq!(open_item(&k, 3, 0, &s).unwrap(), b"x");
    }

    #[test]
    fn a_huge_length_in_the_header_does_not_allocate() {
        let k = key();
        let mut s = seal_item(&k, 0, 0, b"x");
        s[8..16].copy_from_slice(&u64::MAX.to_le_bytes());
        assert_eq!(open_item(&k, 0, 0, &s), Err(SealError::Length));
    }

    #[test]
    fn the_item_key_opens_an_item_without_k() {
        let k = key();
        let s = seal_item(&k, 0, 500, &data(70_000));
        let h = ItemHeader::parse(&s).unwrap();
        let ik = k.item_key(&h.salt, 0, 500);
        assert_eq!(open_with_item_key(&ik, 500, &s).unwrap(), data(70_000));
    }

    #[test]
    fn key_files_read_as_hex_or_raw() {
        let raw = *b"0123456789abcdef0123456789abcdef";
        let hexs = key().to_hex();
        assert_eq!(SealKey::from_file_bytes(&raw).unwrap(), key());
        assert_eq!(SealKey::from_file_bytes(hexs.as_bytes()).unwrap(), key());
        let nl = format!("{hexs}\n");
        assert_eq!(SealKey::from_file_bytes(nl.as_bytes()).unwrap(), key());
        let crlf = format!("{hexs}\r\n");
        assert_eq!(SealKey::from_file_bytes(crlf.as_bytes()).unwrap(), key());
        // 32 raw bytes that end in a newline are still raw
        let mut raw_nl = [7u8; 32];
        raw_nl[31] = b'\n';
        assert_eq!(
            SealKey::from_file_bytes(&raw_nl).unwrap(),
            SealKey::from_bytes(raw_nl)
        );
        for bad in [&b""[..], b"short", &[b'z'; 64][..], &[1u8; 33][..]] {
            assert_eq!(SealKey::from_file_bytes(bad), Err(SealError::KeyFormat));
        }
    }

    #[test]
    fn the_section_and_the_token_round_trip() {
        let slots = vec![Slot {
            slot: 0,
            kid: key().kid_hex(),
        }];
        assert_eq!(parse_section(&section_json(&slots)).unwrap(), slots);
        assert!(parse_section(b"{}").is_err());
        assert!(parse_section(b"nope").is_err());
        let r = SealedRef {
            slot: 0,
            rel: 12,
            len: 34,
            mime: "image/jpeg".into(),
        };
        assert!(is_sealed_token(&r.token()));
        assert_eq!(SealedRef::parse_token(&r.token()), Some(r));
        assert_eq!(
            SealedRef::parse_token("\"x\"^^<http://example.org/dt>"),
            None
        );
    }

    #[test]
    fn known_answers_match_the_vectors_file() {
        let v: serde_json::Value =
            serde_json::from_str(include_str!("../tests/data/seal_vectors.json")).unwrap();
        let k = SealKey::from_file_bytes(v["key"].as_str().unwrap().as_bytes()).unwrap();
        assert_eq!(hex(&k.kid()), v["kid"].as_str().unwrap());
        assert_eq!(hex(&k.salt_key()), v["salt_key"].as_str().unwrap());
        for t in v["items"].as_array().unwrap() {
            let slot = t["slot"].as_u64().unwrap() as u8;
            let rel = t["rel"].as_u64().unwrap();
            let p = vector_plaintext(&t["plaintext"]);
            let s = seal_item(&k, slot, rel, &p);
            let h = ItemHeader::parse(&s).unwrap();
            let name = t["name"].as_str().unwrap();
            assert_eq!(hex(&h.salt), t["item_salt"].as_str().unwrap(), "{name}");
            assert_eq!(
                hex(&k.item_key(&h.salt, slot, rel)),
                t["item_key"].as_str().unwrap(),
                "{name}"
            );
            assert_eq!(s.len() as u64, t["stored_len"].as_u64().unwrap(), "{name}");
            assert_eq!(
                hex(sha2::Sha256::digest(&s).as_slice()),
                t["stored_sha256"].as_str().unwrap(),
                "{name}"
            );
            if let Some(full) = t.get("stored").and_then(|x| x.as_str()) {
                assert_eq!(hex(&s), full, "{name}");
            }
            assert_eq!(open_item(&k, slot, rel, &s).unwrap(), p, "{name}");
        }
    }

    fn vector_plaintext(p: &serde_json::Value) -> Vec<u8> {
        match p.get("hex").and_then(|x| x.as_str()) {
            Some(h) => unhex(h).unwrap(),
            None => {
                // byte i = (i * 7 + 3) mod 256
                let n = p["pattern_len"].as_u64().unwrap() as usize;
                (0..n).map(|i| ((i * 7 + 3) % 256) as u8).collect()
            }
        }
    }

    /// `RETE_SEAL_VECTORS_OUT=path cargo test -p rete-core seal::tests::write_vectors`
    /// writes the vectors file the Python check reads.
    #[test]
    fn write_vectors() {
        let Ok(path) = std::env::var("RETE_SEAL_VECTORS_OUT") else {
            return;
        };
        let k = SealKey::from_bytes(
            unhex("000102030405060708090a0b0c0d0e0f101112131415161718191a1b1c1d1e1f")
                .unwrap()
                .try_into()
                .unwrap(),
        );
        let small = b"sealed value: hello".to_vec();
        let cases: Vec<(&str, u8, u64, serde_json::Value, Vec<u8>)> = vec![
            (
                "small",
                0,
                1234,
                serde_json::json!({"hex": hex(&small)}),
                small,
            ),
            (
                "two-segments",
                0,
                987_654,
                serde_json::json!({"pattern_len": 65_536 + 100}),
                data(65_536 + 100),
            ),
            (
                "one-full-segment",
                0,
                0,
                serde_json::json!({"pattern_len": 65_536}),
                data(65_536),
            ),
            ("empty", 0, 77, serde_json::json!({"hex": ""}), Vec::new()),
        ];
        let mut items = Vec::new();
        for (name, slot, rel, pj, p) in cases {
            let s = seal_item(&k, slot, rel, &p);
            let h = ItemHeader::parse(&s).unwrap();
            let mut o = serde_json::json!({
                "name": name,
                "slot": slot,
                "rel": rel,
                "plaintext": pj,
                "item_salt": hex(&h.salt),
                "item_key": hex(&k.item_key(&h.salt, slot, rel)),
                "stored_len": s.len(),
                "stored_sha256": hex(sha2::Sha256::digest(&s).as_slice()),
            });
            if s.len() < 1024 {
                o["stored"] = serde_json::json!(hex(&s));
            }
            items.push(o);
        }
        let v = serde_json::json!({
            "about": "rete sealed values, known answers; checked by scripts/check_vectors.py from DESIGN-sealed.md alone",
            "key": k.to_hex(),
            "kid": hex(&k.kid()),
            "salt_key": hex(&k.salt_key()),
            "items": items,
        });
        std::fs::write(path, serde_json::to_string_pretty(&v).unwrap() + "\n").unwrap();
    }
}
