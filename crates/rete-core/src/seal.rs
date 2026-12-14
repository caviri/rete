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
//!
//! **Sealed literals** (feature `seal-literals-v1`, step 3) are items with flags
//! bit0 set. Their plaintext is `u32 LE token length || N-Triples token || zero
//! padding to a multiple of 32`, the dictionary term is
//! `"<slot>:<rel>:<padded len>:literal"^^rete:sealed`, and the **blind index**
//! (data kind 31, [`SealIndex`]) maps the item salt of a value to its term id, so
//! a constant in a query is found without decrypting a column.

use std::collections::{BTreeMap, HashMap};
use std::sync::{Arc, Mutex, OnceLock};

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
/// The feature name a file with sealed literals lists next to [`FEATURE`]: a
/// reader that only knows `seal-v1` refuses the file by this name.
pub const FEATURE_LITERALS: &str = "seal-literals-v1";
/// The scheme name in the seal section.
pub const SCHEME: &str = "rete-seal-v1";
/// Item flags bit0: the plaintext is a padded N-Triples literal token, not a file.
pub const FLAG_LITERAL: u8 = 1;
/// The MIME field of the term of a sealed literal.
pub const LITERAL_MIME: &str = "literal";
/// Sealed literal plaintexts are padded to a multiple of this many bytes.
pub const LITERAL_PAD: usize = 32;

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
    /// The plaintext of a sealed literal is not `length || token || zeros`.
    #[error("sealed literal: {0}")]
    Literal(&'static str),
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
    /// Item flags: 0 a file, [`FLAG_LITERAL`] a padded literal token.
    pub flags: u8,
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
        b[5] = self.flags;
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
        if h[5] & !FLAG_LITERAL != 0 {
            return Err(SealError::Header("unknown flags"));
        }
        if h[6] != SEGMENT_LOG2 {
            return Err(SealError::Header("unknown segment size"));
        }
        let mut salt = [0u8; 16];
        salt.copy_from_slice(&h[16..32]);
        Ok(ItemHeader {
            flags: h[5],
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

/// Encrypt `plaintext` as the file item at offset `rel` of the blob section.
pub fn seal_item(key: &SealKey, slot: u8, rel: u64, plaintext: &[u8]) -> Vec<u8> {
    seal_item_flags(key, slot, 0, rel, plaintext)
}

/// [`seal_item`] with item `flags` ([`FLAG_LITERAL`] for a sealed literal, whose
/// plaintext comes from [`literal_plaintext`]).
pub fn seal_item_flags(key: &SealKey, slot: u8, flags: u8, rel: u64, plaintext: &[u8]) -> Vec<u8> {
    let head = ItemHeader {
        flags,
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

/// What the seal section says besides the key ids: which predicates a build
/// sealed under which slot, and where the remaining base64 values went. The
/// predicates are structure, visible in the file anyway; recording them lets
/// `merge` and `repyramid` seal a rebuilt file the way the first build did.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct SectionInfo {
    /// The key slots.
    pub slots: Vec<Slot>,
    /// `(predicate token, slot)`, sorted by predicate.
    pub predicates: Vec<(String, u8)>,
    /// The slot of the base64 values no `--seal-predicate` covers; `None` seals none.
    pub base64: Option<u8>,
}

/// The seal section (front kind 9): one JSON object. Step 1 writes slot 0.
pub fn section_json(slots: &[Slot]) -> Vec<u8> {
    section_json_with(slots, &[], Some(0))
}

/// [`section_json`] with the step-3 fields. They are written only when they
/// differ from step 1's (no sealed predicates, base64 in slot 0), so a file that
/// only seals base64 under one key keeps step 1's bytes.
pub fn section_json_with(
    slots: &[Slot],
    predicates: &[(String, u8)],
    base64: Option<u8>,
) -> Vec<u8> {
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
    s.push(']');
    if !predicates.is_empty() || base64 != Some(0) {
        let mut ps: Vec<&(String, u8)> = predicates.iter().collect();
        ps.sort();
        s.push_str(",\"predicates\":[");
        for (i, (p, slot)) in ps.iter().enumerate() {
            if i > 0 {
                s.push(',');
            }
            let p = serde_json::to_string(p).expect("a string serializes");
            s.push_str(&format!("[{p},{slot}]"));
        }
        s.push_str("],\"base64\":");
        match base64 {
            Some(b) => s.push_str(&b.to_string()),
            None => s.push_str("null"),
        }
    }
    s.push('}');
    s.into_bytes()
}

/// Parse the seal section; refuses another scheme, cipher, KDF or segment size.
pub fn parse_section(b: &[u8]) -> Result<Vec<Slot>, &'static str> {
    parse_section_info(b).map(|i| i.slots)
}

/// [`parse_section`] with the sealed predicates and the base64 slot.
pub fn parse_section_info(b: &[u8]) -> Result<SectionInfo, &'static str> {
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
    let slot_of = |x: &serde_json::Value| x.as_u64().and_then(|n| u8::try_from(n).ok());
    let mut predicates = Vec::new();
    if let Some(ps) = v.get("predicates") {
        for p in ps
            .as_array()
            .ok_or("the seal section's predicates are not a list")?
        {
            let pair = p.as_array().filter(|a| a.len() == 2);
            let (Some(name), Some(slot)) = (
                pair.and_then(|a| a[0].as_str()),
                pair.and_then(|a| slot_of(&a[1])),
            ) else {
                return Err("a sealed predicate is not [iri, slot]");
            };
            predicates.push((name.to_string(), slot));
        }
    }
    let base64 = match v.get("base64") {
        None => Some(0),
        Some(serde_json::Value::Null) => None,
        Some(x) => Some(slot_of(x).ok_or("the seal section's base64 slot is not a number")?),
    };
    Ok(SectionInfo {
        slots: out,
        predicates,
        base64,
    })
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

    /// Is this the reference of a sealed literal (`:literal`) rather than a file?
    pub fn is_literal(&self) -> bool {
        self.mime == LITERAL_MIME
    }

    /// The item flags this term says its item has.
    pub fn flags(&self) -> u8 {
        if self.is_literal() {
            FLAG_LITERAL
        } else {
            0
        }
    }
}

// ---------------------------------------------------------------------------
// Sealed literals
// ---------------------------------------------------------------------------

/// The plaintext of a sealed literal: `u32 LE token length || token || zeros`,
/// up to a multiple of [`LITERAL_PAD`] bytes. The padding blurs the length to
/// steps of 32 bytes.
pub fn literal_plaintext(token: &str) -> Vec<u8> {
    let n = 4 + token.len();
    let padded = n.div_ceil(LITERAL_PAD) * LITERAL_PAD;
    let mut p = Vec::with_capacity(padded);
    p.extend_from_slice(&(token.len() as u32).to_le_bytes());
    p.extend_from_slice(token.as_bytes());
    p.resize(padded, 0);
    p
}

/// The token a sealed literal's plaintext holds. Refuses a length that does not
/// fit, padding that is not zeros or not the shortest, and a token that is not
/// UTF-8.
pub fn parse_literal_plaintext(p: &[u8]) -> Result<&str, SealError> {
    let head: [u8; 4] = p
        .get(..4)
        .and_then(|h| h.try_into().ok())
        .ok_or(SealError::Literal("shorter than its length field"))?;
    let n = u32::from_le_bytes(head) as usize;
    let end = n
        .checked_add(4)
        .filter(|&e| e <= p.len())
        .ok_or(SealError::Literal("the token is longer than the item"))?;
    if end.div_ceil(LITERAL_PAD) * LITERAL_PAD != p.len() {
        return Err(SealError::Literal("the padding is not the shortest"));
    }
    if p[end..].iter().any(|&b| b != 0) {
        return Err(SealError::Literal("the padding is not zeros"));
    }
    std::str::from_utf8(&p[4..end]).map_err(|_| SealError::Literal("the token is not UTF-8"))
}

/// The item salt of the literal `token` under `key`: what the blind index is
/// searched with.
pub fn literal_salt(key: &SealKey, token: &str) -> [u8; 16] {
    key.item_salt(&literal_plaintext(token))
}

/// The reference term of a sealed literal item at `rel` holding `token`.
pub fn literal_ref(slot: u8, rel: u64, token: &str) -> SealedRef {
    SealedRef {
        slot,
        rel,
        len: literal_plaintext(token).len() as u64,
        mime: LITERAL_MIME.to_string(),
    }
}

// ---------------------------------------------------------------------------
// What a build seals
// ---------------------------------------------------------------------------

/// What `rete build` seals, and under which keys: key slots, the predicates
/// whose literal objects are sealed, and the slot of the remaining base64
/// values. [`SealPlan::single`] is step 1's `--seal-key FILE`.
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct SealPlan {
    keys: BTreeMap<u8, SealKey>,
    /// `<iri>` token of a predicate, and its slot.
    predicates: BTreeMap<String, u8>,
    base64: Option<u8>,
}

impl SealPlan {
    /// Step 1: every canonical base64Binary literal under `key`, slot 0.
    pub fn single(key: SealKey) -> Self {
        SealPlan {
            keys: BTreeMap::from([(0, key)]),
            predicates: BTreeMap::new(),
            base64: Some(0),
        }
    }

    /// An empty plan; add keys with [`with_key`](Self::with_key).
    pub fn new() -> Self {
        SealPlan::default()
    }

    /// Give slot `slot` the key `key`. A slot given twice, or one key in two
    /// slots, is an error.
    pub fn with_key(mut self, slot: u8, key: SealKey) -> Result<Self, String> {
        if self.keys.contains_key(&slot) {
            return Err(format!("slot {slot} is given two keys"));
        }
        if let Some((s, _)) = self.keys.iter().find(|(_, k)| **k == key) {
            return Err(format!(
                "slots {s} and {slot} are given the same key (id {}): each slot needs its own",
                key.kid_hex()
            ));
        }
        self.keys.insert(slot, key);
        Ok(self)
    }

    /// Seal the literal objects of `predicate` (an IRI, with or without `<>`) under `slot`.
    pub fn seal_predicate(mut self, predicate: &str, slot: u8) -> Result<Self, String> {
        let iri = predicate
            .strip_prefix('<')
            .and_then(|p| p.strip_suffix('>'))
            .unwrap_or(predicate);
        if iri.is_empty() || iri.contains(|c: char| c.is_whitespace() || c == '<' || c == '>') {
            return Err(format!("--seal-predicate: {predicate:?} is not an IRI"));
        }
        let token = format!("<{iri}>");
        match self.predicates.insert(token.clone(), slot) {
            Some(old) if old != slot => Err(format!(
                "--seal-predicate: {iri} is given slots {old} and {slot}"
            )),
            _ => Ok(self),
        }
    }

    /// Put the base64 values no sealed predicate covers in `slot`, or leave them in clear.
    pub fn base64_slot(mut self, slot: Option<u8>) -> Self {
        self.base64 = slot;
        self
    }

    /// Check the plan: every slot a predicate or the base64 setting names has a
    /// key, and the plan seals something.
    pub fn validate(&self) -> Result<(), String> {
        if self.keys.is_empty() {
            return Err("no seal key".into());
        }
        for (p, s) in &self.predicates {
            if !self.keys.contains_key(s) {
                return Err(format!(
                    "--seal-predicate {p}=...: slot {s} has no --seal-key"
                ));
            }
        }
        if let Some(b) = self.base64 {
            if !self.keys.contains_key(&b) {
                return Err(format!("--seal-base64 {b}: slot {b} has no --seal-key"));
            }
        }
        if self.predicates.is_empty() && self.base64.is_none() {
            return Err(
                "the seal plan seals nothing: give --seal-predicate, or --seal-base64 SLOT".into(),
            );
        }
        for slot in self.keys.keys() {
            let used = self.base64 == Some(*slot) || self.predicates.values().any(|s| s == slot);
            if !used {
                return Err(format!(
                    "--seal-key {slot}=...: nothing is sealed under slot {slot} (no --seal-predicate for it, and --seal-base64 does not name it)"
                ));
            }
        }
        Ok(())
    }

    /// The key of `slot`.
    pub fn key(&self, slot: u8) -> Option<&SealKey> {
        self.keys.get(&slot)
    }

    /// Every `(slot, key)`, by slot.
    pub fn keys(&self) -> impl Iterator<Item = (u8, &SealKey)> {
        self.keys.iter().map(|(s, k)| (*s, k))
    }

    /// The slot that seals the literals of the predicate token `p` (`<iri>`).
    pub fn slot_of_predicate(&self, p: &str) -> Option<u8> {
        self.predicates.get(p).copied()
    }

    /// The slot of the base64 values no predicate covers.
    pub fn base64(&self) -> Option<u8> {
        self.base64
    }

    /// Does the plan seal the literals of some predicates (feature `seal-literals-v1`)?
    pub fn has_predicates(&self) -> bool {
        !self.predicates.is_empty()
    }

    /// Does `t` (a quoted triple) name a sealed predicate? Its text would hold
    /// the value in clear.
    pub fn quoted_names_sealed_predicate(&self, t: &str) -> bool {
        self.predicates.keys().any(|p| t.contains(p.as_str()))
    }

    /// The key slots with their key ids, for the seal section.
    pub fn slots(&self) -> Vec<Slot> {
        self.keys
            .iter()
            .map(|(s, k)| Slot {
                slot: *s,
                kid: k.kid_hex(),
            })
            .collect()
    }

    /// The seal section's bytes for this plan.
    pub fn section(&self) -> Vec<u8> {
        let ps: Vec<(String, u8)> = self
            .predicates
            .iter()
            .map(|(p, s)| (p.clone(), *s))
            .collect();
        section_json_with(&self.slots(), &ps, self.base64)
    }

    /// The plan a library caller describes as one string, as the browser and
    /// Python builders take it. Either one key (64 hex characters: step 1, slot 0,
    /// every base64 value), or a JSON object
    /// `{"keys": {"0": "<hex>", "1": "<hex>"}, "predicates": {"<iri>": 1},
    /// "base64": 0}`. `base64` is a slot number or `null`; left out it is slot 0
    /// when the keys are slot 0 alone and no predicate is sealed, else none. The
    /// plan is validated.
    pub fn from_spec(spec: &str) -> Result<Self, String> {
        let t = spec.trim();
        if !t.starts_with('{') {
            let key = SealKey::from_file_bytes(t.as_bytes()).map_err(|e| e.to_string())?;
            return Ok(SealPlan::single(key));
        }
        let v: serde_json::Value =
            serde_json::from_str(t).map_err(|e| format!("seal plan: not JSON: {e}"))?;
        let slot_of = |x: &serde_json::Value, what: &str| -> Result<u8, String> {
            x.as_u64()
                .and_then(|n| u8::try_from(n).ok())
                .ok_or_else(|| format!("seal plan: {what} is not a slot number from 0 to 255"))
        };
        let mut plan = SealPlan::new();
        let keys = v
            .get("keys")
            .and_then(|k| k.as_object())
            .ok_or("seal plan: `keys` is an object of slot to key")?;
        for (slot, key) in keys {
            let slot: u8 = slot.parse().map_err(|_| {
                format!("seal plan: key slot {slot:?} is not a number from 0 to 255")
            })?;
            let hex = key
                .as_str()
                .ok_or("seal plan: a key is 64 hex characters")?;
            let key = SealKey::from_file_bytes(hex.as_bytes())
                .map_err(|e| format!("seal plan: key of slot {slot}: {e}"))?;
            plan = plan.with_key(slot, key)?;
        }
        let mut only_zero = keys.len() == 1 && keys.contains_key("0");
        if let Some(ps) = v.get("predicates") {
            let ps = ps
                .as_object()
                .ok_or("seal plan: `predicates` is an object of IRI to slot")?;
            only_zero &= ps.is_empty();
            for (iri, slot) in ps {
                plan = plan.seal_predicate(iri, slot_of(slot, iri)?)?;
            }
        }
        let base64 = match v.get("base64") {
            None => only_zero.then_some(0),
            Some(serde_json::Value::Null) => None,
            Some(x) => Some(slot_of(x, "`base64`")?),
        };
        let plan = plan.base64_slot(base64);
        plan.validate()?;
        Ok(plan)
    }

    /// The key of the lowest slot: it keys the digests of a sealed build's inputs
    /// ([`SealKey::input_digest_key`]).
    pub fn first_key(&self) -> Option<&SealKey> {
        self.keys.values().next()
    }

    /// The key that keys the digests of a sealed build's inputs: the lowest
    /// slot's [`SealKey::input_digest_key`].
    pub fn input_digest_key(&self) -> Option<[u8; 32]> {
        self.first_key().map(SealKey::input_digest_key)
    }

    /// A short, stable line naming the plan without a key: slots with their key
    /// ids, the predicates, the base64 slot. Goes into build fingerprints.
    pub fn describe(&self) -> String {
        let mut s = String::new();
        for (slot, k) in &self.keys {
            s.push_str(&format!("{slot}={} ", k.kid_hex()));
        }
        for (p, slot) in &self.predicates {
            s.push_str(&format!("{p}={slot} "));
        }
        s.push_str(&format!("base64={:?}", self.base64));
        s
    }

    /// The plan a file's seal section describes, with the keys given for its
    /// slots. Every slot needs its key.
    pub fn from_section(info: &SectionInfo, keys: &[SealKey]) -> Result<Self, String> {
        let mut plan = SealPlan::new();
        for sl in &info.slots {
            let key = keys.iter().find(|k| k.kid_hex() == sl.kid).ok_or_else(|| {
                format!(
                    "slot {} (key id {}) has no key: give it with --key FILE",
                    sl.slot, sl.kid
                )
            })?;
            plan = plan.with_key(sl.slot, *key)?;
        }
        for (p, s) in &info.predicates {
            plan = plan.seal_predicate(p, *s)?;
        }
        Ok(plan.base64_slot(info.base64))
    }
}

// ---------------------------------------------------------------------------
// The blind index
// ---------------------------------------------------------------------------

const INDEX_MAGIC: [u8; 4] = *b"RSI1";
/// Bytes of one index entry: item salt (16) and object id (u32 LE).
pub const INDEX_ENTRY: usize = 20;
const INDEX_DIR_ENTRY: usize = 16;
/// Entries read in one request once a binary search has narrowed to this many.
const INDEX_WINDOW: u64 = 192;

/// The blind index (`0x08` data kind 31), as a build writes it: per slot, the
/// sorted `(item salt, object id)` of its sealed literals.
///
/// ```text
/// 0   4  magic "RSI1"
/// 4   1  version 1
/// 5   1  n, the number of slots listed (ascending slot numbers)
/// 6   2  zero
/// 8   16 x n  directory: slot u8, 3 zero bytes, count u32 LE, offset u64 LE
///             (from the start of the section to the slot's first entry)
/// ..  20 x count per slot, sorted by salt: salt (16) || object id u32 LE
/// ```
pub fn encode_index(entries: &mut [(u8, [u8; 16], u32)]) -> Vec<u8> {
    entries.sort_unstable();
    let mut counts: Vec<(u8, u32)> = Vec::new();
    for e in entries.iter() {
        match counts.last_mut() {
            Some(last) if last.0 == e.0 => last.1 += 1,
            _ => counts.push((e.0, 1)),
        }
    }
    let mut out = index_head(&counts);
    out.reserve(entries.len() * INDEX_ENTRY);
    for (_, salt, id) in entries.iter() {
        out.extend_from_slice(salt);
        out.extend_from_slice(&id.to_le_bytes());
    }
    out
}

/// The header and directory of an index whose slots hold these many entries
/// (`(slot, count)`, ascending slots): what [`encode_index`] writes before the
/// entries. A build that streams its sorted entries to a file writes this first.
pub fn index_head(counts: &[(u8, u32)]) -> Vec<u8> {
    let head = 8 + INDEX_DIR_ENTRY * counts.len();
    let mut out = Vec::with_capacity(head);
    out.extend_from_slice(&INDEX_MAGIC);
    out.push(1);
    out.push(counts.len() as u8);
    out.extend_from_slice(&[0, 0]);
    let mut at = head as u64;
    for (slot, n) in counts {
        out.push(*slot);
        out.extend_from_slice(&[0, 0, 0]);
        out.extend_from_slice(&n.to_le_bytes());
        out.extend_from_slice(&at.to_le_bytes());
        at += u64::from(*n) * INDEX_ENTRY as u64;
    }
    out
}

/// The blind index of a finished dictionary: for each of `slots`, the sealed
/// literals it holds, found by a range scan (the tokens that begin `"<slot>:`) of the
/// object terms, each with the item salt `salt_at(rel)` reads from its item's
/// header. `None` when no slot holds a sealed literal. The scan reads only the
/// run of those terms, so a build pays for the sealed literals, not the file.
pub fn build_index(
    dict: &crate::Dictionary,
    slots: &[u8],
    salt_at: impl FnMut(u64) -> Result<[u8; 16], String>,
) -> Result<Option<Vec<u8>>, String> {
    let mut entries: Vec<(u8, [u8; 16], u32)> = Vec::new();
    scan_sealed_literals(dict, slots, salt_at, |slot, salt, oid| {
        entries.push((slot, salt, oid));
        Ok(())
    })?;
    if entries.is_empty() {
        return Ok(None);
    }
    Ok(Some(encode_index(&mut entries)))
}

/// The scan behind [`build_index`]: `sink(slot, item salt, object id)` for every
/// sealed literal of `slots`, in dictionary order. It holds nothing itself, so a
/// build that must stay in its memory budget feeds an external sort with it.
pub fn scan_sealed_literals(
    dict: &crate::Dictionary,
    slots: &[u8],
    mut salt_at: impl FnMut(u64) -> Result<[u8; 16], String>,
    mut sink: impl FnMut(u8, [u8; 16], u32) -> Result<(), String>,
) -> Result<(), String> {
    let mut failed: Option<String> = None;
    for &slot in slots {
        // Two bounds that are themselves well-formed typed literals (an unclosed
        // quote would sort as text), either side of every `"<slot>:<rel>...` token.
        let (lo, hi) = (format!("\"{slot}:\"^^<>"), format!("\"{slot};\"^^<>"));
        dict.for_each_object_between(&lo, &hi, |oid, tok| {
            if failed.is_some() {
                return;
            }
            let Some(r) = SealedRef::parse_token(tok) else {
                return;
            };
            if r.slot != slot || !r.is_literal() {
                return;
            }
            if let Err(e) = salt_at(r.rel).and_then(|salt| sink(slot, salt, oid)) {
                failed = Some(e);
            }
        })
        .ok_or("the dictionary could not be read for the seal index")?;
    }
    failed.map_or(Ok(()), Err)
}

/// The item salt in the 32-byte header at the start of a stored item.
pub fn salt_of_stored(item_head: &[u8]) -> Result<[u8; 16], String> {
    ItemHeader::parse(item_head)
        .map(|h| h.salt)
        .map_err(|e| e.to_string())
}

/// One slot of an opened index.
#[derive(Debug, Clone, Copy)]
struct IndexSlot {
    slot: u8,
    count: u64,
    offset: u64,
}

/// The blind index of an open file, read by range.
#[derive(Clone)]
pub struct SealIndex {
    reader: Arc<dyn crate::reader::RangeReader + Send + Sync>,
    base: u64,
    slots: Arc<Vec<IndexSlot>>,
}

impl std::fmt::Debug for SealIndex {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("SealIndex")
            .field("slots", &self.slots.len())
            .finish()
    }
}

impl SealIndex {
    /// Open the section at absolute `base`, `len` bytes. Every field is
    /// untrusted: the directory must be ascending and inside the section.
    pub fn open(
        reader: Arc<dyn crate::reader::RangeReader + Send + Sync>,
        base: u64,
        len: u64,
    ) -> Result<Self, &'static str> {
        let bad = "the seal index is damaged";
        if len < 8 {
            return Err(bad);
        }
        let head = reader.read_at(base, 8).map_err(|_| bad)?;
        if head.get(..4) != Some(&INDEX_MAGIC[..]) || head.get(4) != Some(&1) {
            return Err("the seal index has another magic or version");
        }
        let n = *head.get(5).ok_or(bad)? as u64;
        let dir_len = INDEX_DIR_ENTRY as u64 * n;
        if 8 + dir_len > len {
            return Err(bad);
        }
        let dir = if n == 0 {
            Vec::new()
        } else {
            reader.read_at(base + 8, dir_len).map_err(|_| bad)?
        };
        let mut slots = Vec::new();
        let mut at = 8 + dir_len;
        for d in dir.chunks_exact(INDEX_DIR_ENTRY) {
            let slot = d[0];
            let count = u32::from_le_bytes(d[4..8].try_into().map_err(|_| bad)?) as u64;
            let offset = u64::from_le_bytes(d[8..16].try_into().map_err(|_| bad)?);
            let end = count
                .checked_mul(INDEX_ENTRY as u64)
                .and_then(|b| offset.checked_add(b))
                .ok_or(bad)?;
            // ascending, packed one after the other, inside the section
            if slots.last().is_some_and(|l: &IndexSlot| l.slot >= slot)
                || d[1..4] != [0, 0, 0]
                || offset != at
                || end > len
            {
                return Err(bad);
            }
            at = end;
            slots.push(IndexSlot {
                slot,
                count,
                offset,
            });
        }
        if at != len {
            return Err(bad);
        }
        Ok(SealIndex {
            reader,
            base,
            slots: Arc::new(slots),
        })
    }

    /// Does the index list entries of `slot`?
    pub fn has_slot(&self, slot: u8) -> bool {
        self.slots.iter().any(|s| s.slot == slot)
    }

    /// The object id of the sealed literal with item salt `salt` in `slot`: a
    /// binary search over the sorted entries, then one read of the window it
    /// narrows to. `Ok(None)`: no such value.
    pub fn lookup(&self, slot: u8, salt: &[u8; 16]) -> std::io::Result<Option<u32>> {
        let Some(s) = self.slots.iter().find(|s| s.slot == slot) else {
            return Ok(None);
        };
        let at = |i: u64| self.base + s.offset + i * INDEX_ENTRY as u64;
        let (mut lo, mut hi) = (0u64, s.count);
        while hi - lo > INDEX_WINDOW {
            let mid = lo + (hi - lo) / 2;
            let e = self.reader.read_at(at(mid), 16)?;
            if e.as_slice() < &salt[..] {
                lo = mid + 1;
            } else {
                hi = mid;
            }
        }
        if hi == lo {
            return Ok(None);
        }
        let win = self
            .reader
            .read_at(at(lo), (hi - lo) * INDEX_ENTRY as u64)?;
        for e in win.chunks_exact(INDEX_ENTRY) {
            if e[..16] == salt[..] {
                return Ok(Some(u32::from_le_bytes([e[16], e[17], e[18], e[19]])));
            }
        }
        Ok(None)
    }

    /// Every entry, in file order, for `verify`: `(slot, salt, object id)`.
    pub fn entries(&self) -> std::io::Result<Vec<(u8, [u8; 16], u32)>> {
        let mut out = Vec::new();
        for s in self.slots.iter() {
            let bytes = self
                .reader
                .read_at(self.base + s.offset, s.count * INDEX_ENTRY as u64)?;
            for e in bytes.chunks_exact(INDEX_ENTRY) {
                let mut salt = [0u8; 16];
                salt.copy_from_slice(&e[..16]);
                out.push((
                    s.slot,
                    salt,
                    u32::from_le_bytes([e[16], e[17], e[18], e[19]]),
                ));
            }
        }
        Ok(out)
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
    fn a_literal_item_pads_to_32_and_round_trips() {
        let k = key();
        for tok in [
            "\"\"",
            "\"a\"",
            "\"user3@example.org\"",
            "\"caf\u{e9}\"@fr",
            // 4 + 28 = 32: no padding; one more byte: a whole block of padding
            "\"abcdefghijklmnopqrstuvwxyz\"",
            "\"abcdefghijklmnopqrstuvwxyz1\"",
        ] {
            let p = literal_plaintext(tok);
            assert_eq!(p.len() % LITERAL_PAD, 0, "{tok}");
            assert!(p.len() >= 32 && p.len() < tok.len() + 4 + 32, "{tok}");
            assert_eq!(parse_literal_plaintext(&p).unwrap(), tok);
            let s = seal_item_flags(&k, 1, FLAG_LITERAL, 64, &p);
            assert_eq!(ItemHeader::parse(&s).unwrap().flags, FLAG_LITERAL);
            assert_eq!(open_item(&k, 1, 64, &s).unwrap(), p);
            // the flag is authenticated: a literal item read as a file fails
            let mut as_file = s.clone();
            as_file[5] = 0;
            assert_eq!(open_item(&k, 1, 64, &as_file), Err(SealError::Segment(0)));
            // flags the reader does not know are refused
            let mut bad = s.clone();
            bad[5] = 2;
            assert_eq!(
                open_item(&k, 1, 64, &bad),
                Err(SealError::Header("unknown flags"))
            );
        }
        // lengths are blurred to steps of 32
        assert_eq!(
            literal_plaintext("\"a\"").len(),
            literal_plaintext("\"abcdefghijklmnopqrstuvwx\"").len()
        );
        // the term
        let r = literal_ref(1, 64, "\"a\"");
        assert!(r.is_literal() && r.len == 32 && r.flags() == FLAG_LITERAL);
        assert_eq!(
            r.token(),
            "\"1:64:32:literal\"^^<https://w3id.org/rete/ns#sealed>"
        );
        assert_eq!(SealedRef::parse_token(&r.token()), Some(r));
        // a file and a literal with the same plaintext bytes are two kinds
        let f = seal_item(&k, 1, 0, &literal_plaintext("\"a\""));
        assert_eq!(ItemHeader::parse(&f).unwrap().flags, 0);
    }

    #[test]
    fn the_blind_index_finds_what_it_lists_and_refuses_damage() {
        let k = key();
        let mut entries: Vec<(u8, [u8; 16], u32)> = Vec::new();
        for i in 0..1000u32 {
            entries.push((1, literal_salt(&k, &format!("\"v{i}\"")), i + 1));
        }
        entries.push((3, literal_salt(&k, "\"x\""), 7));
        let bytes = encode_index(&mut entries.clone());
        let len = bytes.len() as u64;
        let r: Arc<dyn crate::reader::RangeReader + Send + Sync> =
            Arc::new(crate::reader::BytesReader(Arc::from(bytes.clone())));
        let ix = SealIndex::open(r, 0, len).unwrap();
        assert!(ix.has_slot(1) && ix.has_slot(3) && !ix.has_slot(2));
        assert_eq!(format!("{ix:?}"), "SealIndex { slots: 2 }");
        for i in [0u32, 1, 499, 998, 999] {
            assert_eq!(
                ix.lookup(1, &literal_salt(&k, &format!("\"v{i}\"")))
                    .unwrap(),
                Some(i + 1)
            );
        }
        assert_eq!(ix.lookup(1, &literal_salt(&k, "\"nope\"")).unwrap(), None);
        // the same value in another slot is another entry; an absent slot has none
        assert_eq!(ix.lookup(3, &literal_salt(&k, "\"x\"")).unwrap(), Some(7));
        assert_eq!(ix.lookup(1, &literal_salt(&k, "\"x\"")).unwrap(), None);
        assert_eq!(ix.lookup(2, &literal_salt(&k, "\"x\"")).unwrap(), None);
        // sorted by salt within a slot
        let all = ix.entries().unwrap();
        assert_eq!(all.len(), 1001);
        assert!(all.windows(2).all(|w| (w[0].0, w[0].1) < (w[1].0, w[1].1)));
        // every damaged directory is refused or harmless: never a panic
        for at in 0..(8 + 2 * INDEX_DIR_ENTRY) {
            for bit in 0..8u8 {
                let mut b = bytes.clone();
                b[at] ^= 1 << bit;
                let r: Arc<dyn crate::reader::RangeReader + Send + Sync> =
                    Arc::new(crate::reader::BytesReader(Arc::from(b)));
                if let Ok(ix) = SealIndex::open(r, 0, len) {
                    let _ = ix.lookup(1, &literal_salt(&k, "\"v5\""));
                    let _ = ix.entries();
                }
            }
        }
        // short, and cut
        for n in 0..bytes.len().min(80) {
            let r: Arc<dyn crate::reader::RangeReader + Send + Sync> =
                Arc::new(crate::reader::BytesReader(Arc::from(bytes[..n].to_vec())));
            assert!(SealIndex::open(r, 0, n as u64).is_err(), "{n}");
        }
        // an empty index: no slots
        let none = encode_index(&mut []);
        let r: Arc<dyn crate::reader::RangeReader + Send + Sync> =
            Arc::new(crate::reader::BytesReader(Arc::from(none.clone())));
        let ix = SealIndex::open(r, 0, none.len() as u64).unwrap();
        assert!(!ix.has_slot(0) && ix.entries().unwrap().is_empty());
    }

    #[test]
    fn the_section_records_the_plan_and_step_1_files_keep_their_bytes() {
        let slots = vec![
            Slot {
                slot: 0,
                kid: key().kid_hex(),
            },
            Slot {
                slot: 4,
                kid: SealKey::from_bytes([1; 32]).kid_hex(),
            },
        ];
        // step 1: slot 0, base64 in it: no extra fields
        let one = section_json(&slots[..1]);
        assert!(!String::from_utf8(one.clone())
            .unwrap()
            .contains("predicates"));
        let i = parse_section_info(&one).unwrap();
        assert_eq!((i.base64, i.predicates.len()), (Some(0), 0));
        // step 3
        let preds = vec![
            ("<http://b/x>".to_string(), 4u8),
            ("<http://a/y>".to_string(), 0),
        ];
        let j = section_json_with(&slots, &preds, None);
        let i = parse_section_info(&j).unwrap();
        assert_eq!(i.slots, slots);
        assert_eq!(i.base64, None);
        assert_eq!(
            i.predicates,
            vec![
                ("<http://a/y>".to_string(), 0),
                ("<http://b/x>".to_string(), 4)
            ]
        );
        assert_eq!(parse_section(&j).unwrap(), slots);
        for bad in [
            &br#"{"scheme":"rete-seal-v1","aead":"AES-256-GCM","kdf":"HKDF-SHA256","segment":65536,"slots":[],"predicates":[["a"]]}"#[..],
            br#"{"scheme":"rete-seal-v1","aead":"AES-256-GCM","kdf":"HKDF-SHA256","segment":65536,"slots":[],"predicates":[["a",300]]}"#,
            br#"{"scheme":"rete-seal-v1","aead":"AES-256-GCM","kdf":"HKDF-SHA256","segment":65536,"slots":[],"predicates":5}"#,
            br#"{"scheme":"rete-seal-v1","aead":"AES-256-GCM","kdf":"HKDF-SHA256","segment":65536,"slots":[],"base64":"x"}"#,
        ] {
            assert!(parse_section_info(bad).is_err(), "{}", String::from_utf8_lossy(bad));
        }
    }

    #[test]
    fn a_plan_checks_its_slots_and_rebuilds_from_the_section() {
        let (a, b) = (key(), SealKey::from_bytes([1; 32]));
        let ok = SealPlan::new()
            .with_key(0, a)
            .unwrap()
            .with_key(1, b)
            .unwrap()
            .seal_predicate("http://ex/p", 1)
            .unwrap()
            .base64_slot(Some(0));
        ok.validate().unwrap();
        assert_eq!(ok.slot_of_predicate("<http://ex/p>"), Some(1));
        assert_eq!(ok.slot_of_predicate("<http://ex/q>"), None);
        // a slot given twice, one key in two slots, a predicate in two slots
        assert!(SealPlan::new()
            .with_key(0, a)
            .unwrap()
            .with_key(0, b)
            .is_err());
        assert!(SealPlan::new()
            .with_key(0, a)
            .unwrap()
            .with_key(1, a)
            .is_err());
        assert!(ok.clone().seal_predicate("http://ex/p", 0).is_err());
        assert!(ok.clone().seal_predicate("not an iri", 0).is_err());
        // a predicate for a slot without a key; a key that seals nothing; nothing at all
        let missing = SealPlan::new()
            .with_key(0, a)
            .unwrap()
            .seal_predicate("http://ex/p", 3)
            .unwrap();
        assert!(missing.validate().unwrap_err().contains("slot 3"));
        let idle = SealPlan::new()
            .with_key(0, a)
            .unwrap()
            .with_key(1, b)
            .unwrap()
            .seal_predicate("http://ex/p", 1)
            .unwrap();
        assert!(idle.validate().unwrap_err().contains("slot 0"));
        assert!(SealPlan::new().with_key(0, a).unwrap().validate().is_err());
        SealPlan::single(a).validate().unwrap();
        // the section round-trips into the same plan, given the keys
        let info = parse_section_info(&ok.section()).unwrap();
        assert_eq!(SealPlan::from_section(&info, &[b, a]).unwrap(), ok);
        let e = SealPlan::from_section(&info, &[a]).unwrap_err();
        assert!(e.contains(&b.kid_hex()), "{e}");
    }

    #[test]
    fn a_plan_reads_from_one_string_and_describes_itself_without_keys() {
        let (a, b) = (key(), SealKey::from_bytes([1; 32]));
        let (ha, hb) = (a.to_hex(), b.to_hex());
        // one key is step 1, and so is a lone slot-0 key in JSON without `base64`
        assert_eq!(
            SealPlan::from_spec(&format!(" {ha}\n")).unwrap(),
            SealPlan::single(a)
        );
        let lone = format!(r#"{{"keys": {{"0": "{ha}"}}}}"#);
        assert_eq!(SealPlan::from_spec(&lone).unwrap(), SealPlan::single(a));
        // two slots, predicates with and without <>, base64 left out: none
        let two = format!(
            r#"{{"keys": {{"0": "{ha}", "1": "{hb}"}}, "predicates": {{"http://ex/p": 1, "<http://ex/q>": 0}}}}"#
        );
        let p = SealPlan::from_spec(&two).unwrap();
        assert_eq!(p.base64(), None);
        assert!(p.has_predicates());
        assert_eq!(p.slot_of_predicate("<http://ex/p>"), Some(1));
        assert_eq!(p.slot_of_predicate("<http://ex/q>"), Some(0));
        assert_eq!(p.keys().map(|(s, _)| s).collect::<Vec<_>>(), vec![0, 1]);
        assert_eq!((p.key(0), p.key(1), p.key(2)), (Some(&a), Some(&b), None));
        assert_eq!(p.first_key(), Some(&a));
        assert_eq!(p.input_digest_key(), Some(a.input_digest_key()));
        assert_eq!(SealPlan::new().input_digest_key(), None);
        assert!(p.quoted_names_sealed_predicate("<< <http://ex/s> <http://ex/p> \"x\" >>"));
        assert!(!p.quoted_names_sealed_predicate("<< <http://ex/s> <http://ex/r> \"x\" >>"));
        // an explicit base64 slot, and null
        let with = format!(
            r#"{{"keys": {{"0": "{ha}", "1": "{hb}"}}, "predicates": {{"http://ex/p": 1}}, "base64": 0}}"#
        );
        assert_eq!(SealPlan::from_spec(&with).unwrap().base64(), Some(0));
        let null = format!(
            r#"{{"keys": {{"0": "{ha}"}}, "predicates": {{"http://ex/p": 0}}, "base64": null}}"#
        );
        assert_eq!(SealPlan::from_spec(&null).unwrap().base64(), None);
        // the description names slots by key id, never the key
        let d = SealPlan::from_spec(&with).unwrap().describe();
        assert_eq!(
            d,
            format!(
                "0={} 1={} <http://ex/p>=1 base64=Some(0)",
                a.kid_hex(),
                b.kid_hex()
            )
        );
        assert!(!d.contains(&ha) && !d.contains(&hb));
        // and so does its Debug form
        let dbg = format!("{p:?}");
        assert!(dbg.contains(&a.kid_hex()) && !dbg.contains(&ha) && !dbg.contains(&hb));
        // every malformed spec is refused by name
        for (spec, says) in [
            ("zz".to_string(), "key"),
            ("{nope".to_string(), "not JSON"),
            ("{}".to_string(), "`keys`"),
            (r#"{"keys": [1]}"#.to_string(), "`keys`"),
            (format!(r#"{{"keys": {{"x": "{ha}"}}}}"#), "\"x\""),
            (format!(r#"{{"keys": {{"300": "{ha}"}}}}"#), "\"300\""),
            (r#"{"keys": {"0": 5}}"#.to_string(), "64 hex"),
            (r#"{"keys": {"0": "abc"}}"#.to_string(), "slot 0"),
            (
                format!(r#"{{"keys": {{"0": "{ha}", "1": "{ha}"}}}}"#),
                "same key",
            ),
            (
                format!(r#"{{"keys": {{"0": "{ha}"}}, "predicates": []}}"#),
                "`predicates`",
            ),
            (
                format!(r#"{{"keys": {{"0": "{ha}"}}, "predicates": {{"http://ex/p": 300}}}}"#),
                "http://ex/p",
            ),
            (
                format!(r#"{{"keys": {{"0": "{ha}"}}, "predicates": {{"http://ex/p": "0"}}}}"#),
                "http://ex/p",
            ),
            (
                format!(r#"{{"keys": {{"0": "{ha}"}}, "predicates": {{"not an iri": 0}}}}"#),
                "not an IRI",
            ),
            (
                format!(r#"{{"keys": {{"0": "{ha}"}}, "base64": "x"}}"#),
                "`base64`",
            ),
            (
                format!(r#"{{"keys": {{"0": "{ha}"}}, "base64": null}}"#),
                "seals nothing",
            ),
            (
                format!(r#"{{"keys": {{"0": "{ha}"}}, "base64": 2}}"#),
                "slot 2 has no",
            ),
            (
                format!(r#"{{"keys": {{"0": "{ha}", "1": "{hb}"}}}}"#),
                "seals nothing",
            ),
        ] {
            let e = SealPlan::from_spec(&spec).unwrap_err();
            assert!(e.contains(says), "{spec}: {e}");
        }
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
            let flags = t.get("flags").and_then(|x| x.as_u64()).unwrap_or(0) as u8;
            let p = match t.get("literal").and_then(|x| x.as_str()) {
                Some(tok) => literal_plaintext(tok),
                None => vector_plaintext(&t["plaintext"]),
            };
            let s = seal_item_flags(&k, slot, flags, rel, &p);
            let h = ItemHeader::parse(&s).unwrap();
            assert_eq!(h.flags, flags);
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
            if let Some(tok) = t.get("literal").and_then(|x| x.as_str()) {
                assert_eq!(hex(&p), t["padded_plaintext"].as_str().unwrap(), "{name}");
                assert_eq!(
                    parse_literal_plaintext(&open_item(&k, slot, rel, &s).unwrap()).unwrap(),
                    tok
                );
            }
        }
        // the blind index: entries in any order, the bytes sorted by (slot, salt)
        let ix = &v["index"];
        let mut entries: Vec<(u8, [u8; 16], u32)> = ix["entries"]
            .as_array()
            .unwrap()
            .iter()
            .map(|e| {
                (
                    e["slot"].as_u64().unwrap() as u8,
                    unhex(e["salt"].as_str().unwrap())
                        .unwrap()
                        .try_into()
                        .unwrap(),
                    e["id"].as_u64().unwrap() as u32,
                )
            })
            .collect();
        assert_eq!(
            hex(&encode_index(&mut entries)),
            ix["bytes"].as_str().unwrap()
        );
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
        std::fs::write(
            path,
            serde_json::to_string_pretty(&vectors()).unwrap() + "\n",
        )
        .unwrap();
    }

    #[test]
    fn the_vectors_file_is_what_this_code_writes() {
        let file: serde_json::Value =
            serde_json::from_str(include_str!("../tests/data/seal_vectors.json")).unwrap();
        assert!(
            vectors() == file,
            "tests/data/seal_vectors.json is stale: rewrite it with write_vectors"
        );
    }

    /// The known answers: seal_vectors.json.
    fn vectors() -> serde_json::Value {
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
        // sealed literals: flags 1, the plaintext from the token
        let literal_cases: [(&str, u8, u64, &str); 4] = [
            ("literal-plain", 1, 4096, "\"user3@example.org\""),
            (
                "literal-typed",
                2,
                7,
                "\"42\"^^<http://www.w3.org/2001/XMLSchema#integer>",
            ),
            ("literal-lang-utf8", 1, 100, "\"caf\u{e9} \\\"d\\\"\"@fr"),
            ("literal-pad-exact", 0, 0, "\"abcdefghijklmnopqrstuvwxyz\""),
        ];
        for (name, slot, rel, tok) in literal_cases {
            let plain = literal_plaintext(tok);
            let s = seal_item_flags(&k, slot, FLAG_LITERAL, rel, &plain);
            let h = ItemHeader::parse(&s).unwrap();
            items.push(serde_json::json!({
                "name": name,
                "slot": slot,
                "flags": 1,
                "rel": rel,
                "literal": tok,
                "padded_plaintext": hex(&plain),
                "item_salt": hex(&h.salt),
                "item_key": hex(&k.item_key(&h.salt, slot, rel)),
                "stored_len": s.len(),
                "stored_sha256": hex(sha2::Sha256::digest(&s).as_slice()),
                "stored": hex(&s),
            }));
        }
        let tokens = [
            (1u8, "\"b\"", 9u32),
            (0, "\"a\"", 3),
            (1, "\"a\"", 4_000_000_000),
            (1, "\"c\"", 1),
        ];
        let mut index_entries: Vec<(u8, [u8; 16], u32)> = tokens
            .iter()
            .map(|(s, t, id)| (*s, k.item_salt(&literal_plaintext(t)), *id))
            .collect();
        let index_json: Vec<_> = tokens
            .iter()
            .zip(&index_entries)
            .map(|((s, t, id), (_, salt, _))| {
                serde_json::json!({"slot": s, "token": t, "salt": hex(salt), "id": id})
            })
            .collect();
        let index_bytes = encode_index(&mut index_entries);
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
        serde_json::json!({
            "about": "rete sealed values, known answers; checked by scripts/check_vectors.py from DESIGN-sealed.md alone",
            "key": k.to_hex(),
            "kid": hex(&k.kid()),
            "salt_key": hex(&k.salt_key()),
            "items": items,
            "index": {"entries": index_json, "bytes": hex(&index_bytes)},
        })
    }
}
